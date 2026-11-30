/**
 * Fork (FORK.md 1.49): a change of direction reaches every agent and the work in flight.
 *
 * When a message of the owner is judged (core brief-gate.ts, PIVOT_JUDGE_INSTRUCTIONS) to change a
 * standing direction, the platform
 *  (i)  records it as a standing decision in STANDING.md, replacing the entry it supersedes (one
 *       key holds one line, so the old direction cannot survive beside the new one), keeps the old
 *       text on the change row, and writes a note to the knowledge vault when the Space has one;
 *  (ii) finds the open briefs and the runs in flight that rest on what changed (the same judge
 *       call; with no readable list every open brief is flagged, nothing is stopped);
 *  (iii) holds only the expensive and outward next steps of that work (briefs.ts briefToolHold and
 *       the hand-off gate) and raises ONE card listing it, with a recommended action per item
 *       (continue / adapt / drop, default adapt). Nothing is cancelled without his tap, and he can
 *       undo the whole reading ("not a change of direction"), which puts the old decision back.
 * Low confidence, a timeout or an error = a normal message.
 */
import { randomUUID } from "node:crypto";
import type { DirectionChangeAction, DirectionChangeBlock } from "@rakazo/contracts";
import type { PivotWorkCandidate } from "@rakazo/core";
import { ACTIVE_RUN_STATUSES, decidePivot, pivotJudgeInput } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { readMessageBlocks } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { knowledgeConfig, knowledgeVaultForSpace } from "../knowledge-vault/config.js";
import { indexVaultNoteNow } from "../knowledge-vault/indexer.js";
import type { VaultLock, WriteContext } from "../knowledge-vault/write.js";
import {
  appendToNote,
  createNote,
  createVaultLock,
  postgresVaultLock,
  todayIn,
} from "../knowledge-vault/write.js";
import { resolveRuleScope } from "../memory/agent-standing.js";
import type {
  MessageRuleState,
  RuleStep,
  RuleWrite,
  ScopeOutcome,
} from "../memory/message-rule.js";
import { bindScope, decideScopeOnce, withMessageRule } from "../memory/message-rule.js";
import type { RuleScopeDecision } from "../memory/rule-scope.js";
import {
  parseStandingOrders,
  STANDING_ORDERS_PATH,
  setStandingOrder,
} from "../memory/standing-orders.js";
import type { BriefDeps, BriefPromptState, BriefRun, StandingAccess } from "./briefs.js";
import {
  briefText,
  directionChangeBlock,
  isChangeCard,
  messageText,
  postBriefCardMessage,
  replaceBriefRow,
  resetBriefHoldCache,
  updateCard,
} from "./briefs.js";
import type { BriefConfig } from "./config.js";
import { briefConfig } from "./config.js";
import type { JudgeOptions } from "./judge.js";
import { judgeDirectionChange } from "./judge.js";
import type { BriefRow, BriefStore, ChangeRow, StoredChangeItem } from "./store.js";
import { createBriefStore } from "./store.js";

const processLock = createVaultLock();

async function userToday(prisma: PrismaClient, userId: string): Promise<string> {
  let timeZone: string | null | undefined;
  try {
    timeZone = (await prisma.user.findUnique({ where: { id: userId }, select: { timezone: true } }))
      ?.timezone;
  } catch {
    // The date falls back to UTC.
  }
  return todayIn(timeZone);
}

/** Writes (or appends to) a vault note when this Space has a vault; undefined otherwise. */
export async function writeVaultNote(
  prisma: PrismaClient,
  input: {
    spaceId: string;
    userId: string;
    path: string;
    title: string;
    content: string;
    author: string;
  },
  config: BriefConfig = briefConfig(),
): Promise<string | undefined> {
  const knowledge = knowledgeConfig();
  const root = knowledge.path;
  if (
    !root ||
    !config.vault ||
    !knowledge.write ||
    !knowledgeVaultForSpace(input.spaceId, knowledge)
  )
    return undefined;
  const crossProcess = postgresVaultLock(
    prisma as unknown as Parameters<typeof postgresVaultLock>[0],
  );
  const lock: VaultLock = (key, fn) => processLock(key, () => crossProcess(key, fn));
  const context: WriteContext = {
    root,
    lock,
    author: input.author,
    today: await userToday(prisma, input.userId),
  };
  let written: string;
  try {
    written = (
      await createNote(context, { path: input.path, title: input.title, content: input.content })
    ).path;
  } catch {
    // The note exists: the change is added to it as a dated section; nothing is overwritten.
    written = (await appendToNote(context, { path: input.path, content: input.content })).path;
  }
  void indexVaultNoteNow(prisma, input.spaceId, written).catch(() => undefined);
  return written;
}

/** A locked brand kit is also a note in the vault, so every agent's search finds it. */
export async function writeBrandKitNote(
  prisma: PrismaClient,
  row: BriefRow,
  config: BriefConfig = briefConfig(),
): Promise<void> {
  const path = await writeVaultNote(
    prisma,
    {
      spaceId: row.spaceId,
      userId: row.userId,
      path: `decisions/brand-kit-${
        row.title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, 40) || "brand"
      }`,
      title: `Brand kit: ${row.title}`,
      content: `Approved by the owner (brief ${row.id}, v${row.version}).\n\n${briefText(row, 4_000)}`,
      author: "platform (brief lock)",
    },
    config,
  );
  if (path) await createBriefStore(prisma).update(row.id, { vaultPath: path });
}

async function workCandidates(
  prisma: PrismaClient,
  store: BriefStore,
  run: BriefRun,
  config: BriefConfig,
): Promise<{
  candidates: PivotWorkCandidate[];
  byKey: Map<string, Omit<StoredChangeItem, "id" | "recommended">>;
}> {
  const candidates: PivotWorkCandidate[] = [];
  const byKey = new Map<string, Omit<StoredChangeItem, "id" | "recommended">>();
  const since = new Date(Date.now() - config.liveHours * 3_600_000);
  const briefs = await store.openInSpace(run.spaceId, since);
  const botIds = new Set(briefs.map((row) => row.botId));
  const underBrief = new Set(briefs.flatMap((row) => row.runIds));
  const runs = await prisma.run.findMany({
    where: {
      spaceId: run.spaceId,
      status: { in: [...ACTIVE_RUN_STATUSES] },
      id: { not: run.id },
      trigger: { in: ["user", "follow_up", "bot_message", "routine"] },
    },
    orderBy: { createdAt: "desc" },
    take: 12,
    select: {
      id: true,
      botId: true,
      threadId: true,
      sourceMessage: { select: { id: true, role: true, blocks: true } },
    },
  });
  for (const row of runs) botIds.add(row.botId);
  const bots = new Map(
    (
      await prisma.bot.findMany({
        where: { id: { in: [...botIds] }, spaceId: run.spaceId },
        select: { id: true, name: true },
      })
    ).map((bot) => [bot.id, bot.name]),
  );
  for (const row of briefs) {
    const key = `W${candidates.length + 1}`;
    const agent = bots.get(row.botId);
    candidates.push({
      key,
      type: "brief",
      title: row.title,
      summary: [row.goal, row.audience ? `Audience: ${row.audience}` : "", row.mustHaves.join("; ")]
        .filter(Boolean)
        .join(" "),
      agent,
    });
    byKey.set(key, {
      type: "brief",
      refId: row.id,
      threadId: row.threadId,
      botId: row.botId,
      title: row.title,
      ...(agent ? { agent } : {}),
    });
  }
  for (const row of runs) {
    if (underBrief.has(row.id) || candidates.length >= 20 || !row.sourceMessage) continue;
    const blocks = readMessageBlocks(row.sourceMessage as never).blocks as Array<
      Record<string, unknown>
    >;
    const text =
      messageText(blocks) ||
      blocks
        .map((block) => (block.kind === "bot_message_received" ? String(block.text ?? "") : ""))
        .join(" ")
        .trim();
    if (!text) continue;
    const key = `W${candidates.length + 1}`;
    const agent = bots.get(row.botId);
    const title = text.replace(/\s+/g, " ").slice(0, 100);
    candidates.push({ key, type: "run", title, summary: text.slice(0, 400), agent });
    byKey.set(key, {
      type: "run",
      refId: row.id,
      threadId: row.threadId,
      botId: row.botId,
      title,
      ...(agent ? { agent } : {}),
    });
  }
  return { candidates, byKey };
}

/**
 * Reads one message of the owner for a change of direction and acts on it. Returns what the
 * run's prompt says, or undefined when the message is a normal message. Never throws.
 */
export async function detectDirectionChange(
  deps: BriefDeps,
  run: BriefRun,
  input: {
    store: BriefStore;
    text: string;
    sourceMessageId: string;
    recent: Array<{ role: "person" | "agent"; text: string }>;
    standing: StandingAccess;
    config?: BriefConfig | undefined;
    judge?: typeof judgeDirectionChange | undefined;
    judgeOptions?: JudgeOptions | undefined;
    /** Fork (FORK.md 1.62) test seam: for whom a change with no affected work holds. */
    scopeJudge?: Parameters<typeof resolveRuleScope>[0]["judge"];
    lease?: unknown;
  },
): Promise<BriefPromptState["pivot"]> {
  const config = input.config ?? briefConfig();
  if (!config.pivot) return undefined;
  const { store } = input;
  const known = await store.changeOfMessage(input.sourceMessageId);
  if (known)
    return known.status === "undone"
      ? undefined
      : {
          changeId: known.id,
          key: known.key,
          statement: known.statement,
          ...(known.previous ? { previous: known.previous } : {}),
          affected: known.items.length,
          ...(await scopedPivotFields(deps.prisma, known)),
        };
  const doc = await input.standing.read();
  const entries = parseStandingOrders(doc.content);
  const { candidates, byKey } = await workCandidates(deps.prisma, store, run, config);
  // With nothing standing and nothing open there is nothing to supersede and nothing to protect.
  if (!entries.length && !candidates.length) return undefined;
  const judged = await (input.judge ?? judgeDirectionChange)(
    pivotJudgeInput({
      message: input.text,
      recent: input.recent,
      standing: entries.map((entry) => ({ key: entry.key, kind: entry.kind, text: entry.text })),
      work: candidates,
      maxBytes: config.pivotMaxInputBytes,
    }),
    config,
    input.judgeOptions,
  );
  const decision = decidePivot({
    judged: judged.answer,
    standingKeys: entries.map((entry) => entry.key),
    work: candidates,
    minConfidence: config.pivotMinConfidence,
  });
  // Verdict and timing only: never the message.
  getLogger().info("direction.judged", {
    "run.id": run.id,
    "direction.change": decision.pivot,
    "direction.basis": decision.basis,
    "direction.confidence": decision.confidence ?? 0,
    "direction.affected": decision.affected?.length ?? 0,
    "direction.flagged_all": decision.flaggedAll === true,
    "direction.judge_ms": judged.ms,
    "direction.judge_model": judged.model ?? "",
  });
  if (!decision.pivot || !decision.key || !decision.statement) return undefined;
  // Fork (FORK.md 1.64, live 1130f D1/D2/D4): the agent's own standing_set call reads the same
  // message. Both steps are bound to ONE rule decision of this message (memory/message-rule.ts):
  // they record one at a time, the second sees what the first wrote or removed.
  return withMessageRule(input.sourceMessageId, (state) =>
    recordDirectionChange(deps, run, input, { doc, entries, byKey, decision, config }, state),
  );
}

type PivotInput = Parameters<typeof detectDirectionChange>[2];

/** What standing_set already did for this message (this process's notes, else the run's revisions). */
async function priorRuleSteps(
  prisma: PrismaClient,
  run: BriefRun,
  state: MessageRuleState,
): Promise<{ written: RuleWrite[]; removed: Set<string> }> {
  if (state.written.size || state.removed.size)
    return { written: [...state.written.values()], removed: state.removed };
  // Another process ran the agent's tool call (a resumed run): its commits name the run.
  try {
    const revisions = await prisma.memoryRevision.findMany({
      where: {
        sourceRunId: run.id,
        document: { spaceId: run.spaceId, path: STANDING_ORDERS_PATH },
      },
      orderBy: { revision: "asc" },
      select: {
        documentId: true,
        revision: true,
        content: true,
        document: { select: { scope: true, botId: true } },
      },
    });
    const byDoc = new Map<string, typeof revisions>();
    for (const row of revisions)
      byDoc.set(row.documentId, [...(byDoc.get(row.documentId) ?? []), row]);
    const written: RuleWrite[] = [];
    const removed = new Set<string>();
    for (const [documentId, rows] of byDoc) {
      const first = rows[0]!;
      const last = rows[rows.length - 1]!;
      const before =
        first.revision > 1
          ? ((
              await prisma.memoryRevision.findFirst({
                where: { documentId, revision: first.revision - 1 },
                select: { content: true },
              })
            )?.content ?? "")
          : "";
      const was = new Map(parseStandingOrders(before).map((entry) => [entry.key, entry.text]));
      const now = new Map(
        parseStandingOrders(last.content).map((entry) => [entry.key, entry.text]),
      );
      const own = first.document.scope === "bot" && first.document.botId;
      for (const [key, text] of now)
        if (was.get(key) !== text)
          written.push(
            own
              ? { key, scope: "agent", botIds: [first.document.botId!] }
              : { key, scope: "space", botIds: [] },
          );
      for (const key of was.keys()) if (!now.has(key)) removed.add(key);
    }
    return { written, removed };
  } catch {
    return { written: [], removed: new Set() };
  }
}

/** The scope standing_set's writes of this message imply (any Space write = the Space). */
async function scopeOfWrites(
  prisma: PrismaClient,
  run: BriefRun,
  writes: readonly RuleWrite[],
): Promise<ScopeOutcome> {
  if (writes.some((write) => write.scope === "space"))
    return { scope: "space", botIds: [], names: [], unsure: false, basis: "existing", ms: 0 };
  const ids = [...new Set(writes.flatMap((write) => write.botIds))];
  const names = await prisma.bot
    .findMany({
      where: { id: { in: ids }, spaceId: run.spaceId },
      select: { id: true, name: true },
    })
    .then((rows) => ids.map((id) => rows.find((row) => row.id === id)?.name ?? "").filter(Boolean))
    .catch(() => [] as string[]);
  return {
    scope: ids.length > 1 ? "group" : "agent",
    botIds: ids,
    names,
    unsure: false,
    basis: "existing",
    ms: 0,
  };
}

/**
 * Fork (FORK.md 1.64): records the change of ONE message under its one rule decision.
 *  - A rule standing_set removed for this message is not read back as a new rule (D4).
 *  - The scope is the message's: the one standing_set decided, or where its writes went, or (a
 *    Space entry replaced) the Space, or the scope judge now. It never widens later (D1).
 *  - Only work of the agents inside that scope can be held or listed on the card (D1).
 *  - When standing_set already wrote the rule, no second entry is written (D2).
 */
async function recordDirectionChange(
  deps: BriefDeps,
  run: BriefRun,
  input: PivotInput,
  judged: {
    doc: { content: string; revision: number };
    entries: ReturnType<typeof parseStandingOrders>;
    byKey: Map<string, Omit<StoredChangeItem, "id" | "recommended">>;
    decision: ReturnType<typeof decidePivot>;
    config: BriefConfig;
  },
  state: MessageRuleState,
): Promise<BriefPromptState["pivot"]> {
  const { doc, entries, byKey, decision, config } = judged;
  const { store } = input;
  const key = decision.key ?? "";
  const statement = decision.statement ?? "";
  // A step of this message that ran before (another attempt) already recorded it.
  const known = await store.changeOfMessage(input.sourceMessageId);
  if (known)
    return known.status === "undone"
      ? undefined
      : {
          changeId: known.id,
          key: known.key,
          statement: known.statement,
          affected: known.items.length,
          ...(await scopedPivotFields(deps.prisma, known)),
        };
  const prior = await priorRuleSteps(deps.prisma, run, state);
  // D4: removing a rule removes it. The judge reads "undo that rule" as the rule turned around
  // ("... may ... again"); the agent already removed the entry, so nothing new is recorded.
  if (prior.removed.has(key) || (decision.replacesKey && prior.removed.has(decision.replacesKey))) {
    getLogger().info("direction.removal_only", {
      "run.id": run.id,
      "direction.removed": prior.removed.size,
    });
    return undefined;
  }

  // The one scope of this message.
  const replacesSpace = Boolean(
    decision.replacesKey && entries.some((entry) => entry.key === decision.replacesKey),
  );
  // A key that already lives in this agent's own list stays there (as in standing_set: changing
  // or removing an existing key acts where the key is; no scope judge for it).
  const ownKeys = input.standing.agent
    ? new Set(
        parseStandingOrders(
          (
            await input.standing
              .agent(run.botId)
              .read()
              .catch(() => ({ content: "" }))
          ).content,
        ).map((entry) => entry.key),
      )
    : new Set<string>();
  const replacesOwn =
    !replacesSpace &&
    (ownKeys.has(key) || Boolean(decision.replacesKey && ownKeys.has(decision.replacesKey)));
  let bound: { decision: ScopeOutcome; first: boolean; by: RuleStep } | undefined;
  if (state.scope) bound = await decideScopeOnce(state, "direction_change", () => state.scope!);
  else if (replacesOwn) {
    const self = await deps.prisma.bot
      .findFirst({ where: { id: run.botId, spaceId: run.spaceId }, select: { name: true } })
      .catch(() => null);
    const mine: ScopeOutcome = {
      scope: "agent",
      botIds: [run.botId],
      names: self ? [self.name] : [],
      unsure: false,
      basis: "existing",
      ms: 0,
    };
    bindScope(state, "direction_change", mine);
    bound = { decision: mine, first: true, by: "direction_change" };
  } else if (prior.written.length) {
    const fromWrites = await scopeOfWrites(deps.prisma, run, prior.written);
    bindScope(state, "standing_set", fromWrites);
    bound = { decision: fromWrites, first: false, by: "standing_set" };
  } else if (replacesSpace || entries.some((entry) => entry.key === key) || !input.standing.agent) {
    // A Space entry he changes stays the Space's (as in standing_set); no agent lists = as before.
    const space: ScopeOutcome = {
      scope: "space",
      botIds: [],
      names: [],
      unsure: false,
      basis: "existing",
      ms: 0,
    };
    bindScope(state, "direction_change", space);
    bound = { decision: space, first: true, by: "direction_change" };
  } else {
    const self = await deps.prisma.bot
      .findFirst({
        where: { id: run.botId, spaceId: run.spaceId },
        select: { id: true, name: true },
      })
      .catch(() => null);
    bound = await decideScopeOnce(state, "direction_change", () =>
      self
        ? resolveRuleScope({
            prisma: deps.prisma,
            spaceId: run.spaceId,
            userId: run.userId,
            self,
            ownerWords: input.text,
            rule: { kind: "decision", key, text: statement },
            runId: run.id,
            via: "direction_change",
            judge: input.scopeJudge,
          })
        : Promise.resolve<ScopeOutcome>({
            scope: "space",
            botIds: [],
            names: [],
            unsure: false,
            basis: "existing",
            ms: 0,
          }),
    );
  }
  const scope = bound.decision;
  const scoped = scope.scope !== "space";
  // Told to him once, by the step that made the decision.
  const unsure = scope.unsure && bound.first && bound.by === "direction_change";
  // A rule kept for some agents replaces nothing in the Space's list.
  const previous = scoped
    ? null
    : (entries.find((entry) => entry.key === decision.replacesKey)?.text ?? null);
  // Fork (FORK.md 1.57, live D20): the judge thinks for seconds while the run goes on; a brief the
  // agent replaced meanwhile (its new version already follows his message) is re-read here and
  // left off the card, so the card never recommends adapting a brief that no longer exists.
  const replacedMeanwhile = new Set<string>();
  for (const work of byKey.values()) {
    if (work.type !== "brief") continue;
    const now = await store.get(work.refId).catch(() => undefined);
    if (!now || now.state === "superseded") replacedMeanwhile.add(work.refId);
  }
  if (replacedMeanwhile.size)
    getLogger().info("direction.rebriefed_before_card", {
      "run.id": run.id,
      "direction.replaced_briefs": replacedMeanwhile.size,
    });
  const judgedItems: StoredChangeItem[] = (decision.affected ?? []).flatMap((entry) => {
    const work = byKey.get(entry.key);
    if (!work || replacedMeanwhile.has(work.refId)) return [];
    return [
      {
        ...work,
        id: entry.key,
        // Nothing is dropped on the judge's word alone: "drop" is only ever a recommendation.
        recommended: entry.action,
        ...(entry.reason ? { reason: entry.reason } : {}),
      },
    ];
  });
  // D1: a rule for some agents touches only their work; another agent's brief is never held.
  const items = scoped
    ? judgedItems.filter((item) => scope.botIds.includes(item.botId))
    : judgedItems;
  if (items.length < judgedItems.length)
    getLogger().info("direction.out_of_scope", {
      "run.id": run.id,
      "direction.scope": scope.scope,
      "direction.left_out": judgedItems.length - items.length,
    });
  // D2: the agent's own standing_set already saved this message's rule: one entry per rule.
  const alreadySaved = prior.written.length > 0;
  if (scoped && !items.length)
    return recordScopedChange(
      deps,
      run,
      input,
      decision,
      scope,
      { unsure, write: !alreadySaved },
      state,
    );

  const change: ChangeRow = {
    id: randomUUID(),
    spaceId: run.spaceId,
    botId: run.botId,
    userId: run.userId,
    threadId: run.threadId,
    runId: run.id,
    sourceMessageId: input.sourceMessageId,
    messageId: null,
    key,
    statement,
    previous: alreadySaved ? null : previous,
    replacedKey: alreadySaved || scoped ? null : (decision.replacesKey ?? null),
    confidence: decision.confidence ?? null,
    items,
    status: items.length ? "pending" : "decided",
    vaultPath: null,
    inboxItemId: null,
    decisionId: null,
    decidedAt: null,
    createdAt: new Date(),
    ...(scoped ? { scope: scope.scope, scopeBotIds: scope.botIds } : {}),
  };
  // Another attempt of the same run already recorded this message's change.
  if (!(await store.insertChange(change))) {
    const again = await store.changeOfMessage(input.sourceMessageId);
    return again && again.status !== "undone"
      ? {
          changeId: again.id,
          key: again.key,
          statement: again.statement,
          affected: again.items.length,
          ...(await scopedPivotFields(deps.prisma, again)),
        }
      : undefined;
  }

  // (i) the standing decision, replacing the superseded entry in place (unless already saved).
  const today = await userToday(deps.prisma, run.userId);
  let recorded = alreadySaved;
  if (!alreadySaved && scoped) {
    let count = 0;
    for (const botId of scope.botIds) {
      const own = input.standing.agent?.(botId);
      if (own && (await writeStandingDecision(own, key, statement, today))) count += 1;
    }
    recorded = count > 0;
  } else if (!alreadySaved) {
    for (let attempt = 0; attempt < 2 && !recorded; attempt += 1) {
      const current = attempt === 0 ? doc : await input.standing.read();
      const edit = setStandingOrder(
        current.content,
        { kind: "decision", key, text: statement },
        today,
      );
      if ("error" in edit) {
        getLogger().warn("direction.standing_refused", { "direction.id": change.id });
        break;
      }
      if (edit.action === "unchanged") {
        recorded = true;
        break;
      }
      try {
        await input.standing.commit(edit.content, current.revision);
        recorded = true;
      } catch (error) {
        if (attempt === 1)
          getLogger().warn("direction.standing_commit_failed", {
            error: String(error).slice(0, 200),
          });
      }
    }
  }
  if (!alreadySaved && recorded)
    state.pivot = {
      key,
      scope: scope.scope,
      botIds: scope.botIds,
      changeId: change.id,
      created: !previous,
      claimed: false,
    };

  // (iii) hold the expensive and outward steps of the affected briefs until he chooses.
  for (const item of items)
    if (item.type === "brief") await store.update(item.refId, { holdChangeId: change.id });
  // Fork (FORK.md 1.58, live 1129g D22): a brief replaced between the re-read above and the
  // change's insert is taken off it now (a later replacement does it in its own transaction).
  for (const item of items) {
    if (item.type !== "brief") continue;
    const now = await store.get(item.refId).catch(() => undefined);
    if (!now || now.state === "superseded") {
      await store.update(item.refId, { holdChangeId: null }).catch(() => undefined);
      await replaceBriefRow(deps, item.refId, undefined);
    }
  }
  resetBriefHoldCache();
  const current = (await store.change(change.id)) ?? change;

  if (!scoped || items.length) {
    const messageId = await postBriefCardMessage(
      deps,
      current,
      directionChangeBlock(current),
      `pivot:${change.id}:card`,
      { id: run.id, lease: input.lease },
    );
    await store.updateChange(change.id, { messageId });
  }

  // The vault holds decisions every agent reads: never one kept for some agents.
  const savedKey = alreadySaved ? (prior.written[0]?.key ?? key) : key;
  const vaultPath = scoped
    ? undefined
    : await writeVaultNote(
        deps.prisma,
        {
          spaceId: run.spaceId,
          userId: run.userId,
          path: `decisions/${savedKey}`,
          title: `Decision: ${savedKey}`,
          content: `${statement}${previous && !alreadySaved ? `\n\nSupersedes: ${previous}` : ""}\n\nRecorded from the owner's message as standing decision [${savedKey}].`,
          author: "platform (direction change)",
        },
        config,
      ).catch((error: unknown) => {
        getLogger().warn("direction.vault_failed", { error: String(error).slice(0, 200) });
        return undefined;
      });
  if (vaultPath) await store.updateChange(change.id, { vaultPath });

  getLogger().info("direction.change", {
    "run.id": run.id,
    "direction.id": change.id,
    "direction.replaced": Boolean(previous),
    "direction.recorded": recorded,
    "direction.already_saved": alreadySaved,
    "direction.affected": items.length,
    "direction.briefs": items.filter((item) => item.type === "brief").length,
    "direction.runs": items.filter((item) => item.type === "run").length,
    "direction.vault": Boolean(vaultPath),
    "direction.scope": scope.scope,
  });
  return {
    changeId: change.id,
    key: alreadySaved ? savedKey : change.key,
    statement: change.statement,
    ...(previous && !alreadySaved ? { previous } : {}),
    affected: items.length,
    ...(scoped ? { scope: scope.scope as "agent" | "group", savedFor: scope.names } : {}),
    ...(scoped && unsure ? { unsure: true } : {}),
  };
}

/** The prompt fields of a change kept for some agents only (none for a Space-wide one). */
async function scopedPivotFields(
  prisma: PrismaClient,
  change: ChangeRow,
): Promise<{ scope?: "agent" | "group"; savedFor?: string[] }> {
  if (!change.scope || change.scope === "space") return {};
  const ids = change.scopeBotIds ?? [];
  const names = await prisma.bot
    .findMany({ where: { id: { in: ids }, spaceId: change.spaceId }, select: { name: true } })
    .then((rows) => rows.map((row) => row.name))
    .catch(() => []);
  return { scope: change.scope, savedFor: names };
}

/**
 * Fork (FORK.md 1.62): records a change kept for this agent (or the named agents) in their own
 * standing orders. The row is kept (decided, no items), so a resumed run does not read the
 * message again and "not a change of direction" can take it back from the same lists.
 * Fork (FORK.md 1.64): `write: false` = the agent's standing_set already saved it (D2).
 */
async function recordScopedChange(
  deps: BriefDeps,
  run: BriefRun,
  input: { store: BriefStore; sourceMessageId: string; standing: StandingAccess },
  decision: {
    key?: string | undefined;
    statement?: string | undefined;
    confidence?: number | undefined;
  },
  scoped: RuleScopeDecision,
  options: { unsure: boolean; write: boolean },
  state: MessageRuleState,
): Promise<BriefPromptState["pivot"]> {
  const key = decision.key ?? "";
  const statement = decision.statement ?? "";
  const scope = scoped.scope === "group" ? "group" : "agent";
  const change: ChangeRow = {
    id: randomUUID(),
    spaceId: run.spaceId,
    botId: run.botId,
    userId: run.userId,
    threadId: run.threadId,
    runId: run.id,
    sourceMessageId: input.sourceMessageId,
    messageId: null,
    key,
    statement,
    previous: null,
    replacedKey: null,
    confidence: decision.confidence ?? null,
    items: [],
    status: "decided",
    vaultPath: null,
    inboxItemId: null,
    decisionId: null,
    decidedAt: null,
    createdAt: new Date(),
    scope,
    scopeBotIds: scoped.botIds,
  };
  if (!(await input.store.insertChange(change))) {
    const again = await input.store.changeOfMessage(input.sourceMessageId);
    return again && again.status !== "undone"
      ? {
          changeId: again.id,
          key: again.key,
          statement: again.statement,
          affected: again.items.length,
          ...(await scopedPivotFields(deps.prisma, again)),
        }
      : undefined;
  }
  const today = await userToday(deps.prisma, run.userId);
  let recorded = 0;
  if (options.write)
    for (const botId of scoped.botIds) {
      const own = input.standing.agent?.(botId);
      if (!own) continue;
      if (await writeStandingDecision(own, key, statement, today)) recorded += 1;
    }
  if (recorded)
    state.pivot = {
      key,
      scope,
      botIds: scoped.botIds,
      changeId: change.id,
      created: true,
      claimed: false,
    };
  getLogger().info("direction.change", {
    "run.id": run.id,
    "direction.id": change.id,
    "direction.replaced": false,
    "direction.recorded": recorded > 0 || !options.write,
    "direction.already_saved": !options.write,
    "direction.affected": 0,
    "direction.briefs": 0,
    "direction.runs": 0,
    "direction.vault": false,
    "direction.scope": scope,
    "direction.scope_agents": scoped.botIds.length,
  });
  return {
    changeId: change.id,
    key,
    statement,
    affected: 0,
    scope,
    savedFor: scoped.names,
    ...(options.unsure ? { unsure: true } : {}),
  };
}

/** Sets (or with "" removes) one standing decision, re-reading once on a concurrent edit. */
async function writeStandingDecision(
  standing: StandingAccess,
  key: string,
  text: string,
  today: string,
): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const current = await standing.read();
    const edit = setStandingOrder(current.content, { kind: "decision", key, text }, today);
    if ("error" in edit) return false;
    if (edit.action === "unchanged") return true;
    try {
      await standing.commit(edit.content, current.revision);
      return true;
    } catch {
      // A concurrent edit: read again once.
    }
  }
  return false;
}

export class DirectionChangeNotFoundError extends Error {}

export interface DirectionChangeOutcome {
  block: DirectionChangeBlock;
  /** Messages to send as the owner, one per item he chose to adapt or drop. */
  messages: Array<{ botId: string; threadId: string; text: string; clientNonce: string }>;
}

/**
 * The owner's tap on the direction-change card: an action per item (what he did not touch takes
 * the recommendation, except that a recommended "drop" he did not confirm is "adapt"), or undo.
 */
export async function decideDirectionChange(
  deps: BriefDeps,
  actor: { spaceId: string },
  input: {
    changeId: string;
    undo?: boolean | undefined;
    actions?: Array<{ itemId: string; action: DirectionChangeAction }> | undefined;
    standing: StandingAccess;
    today?: string | undefined;
  },
): Promise<DirectionChangeOutcome> {
  const store = createBriefStore(deps.prisma);
  const change = await store.change(input.changeId);
  if (!change || change.spaceId !== actor.spaceId) throw new DirectionChangeNotFoundError();
  const messages: DirectionChangeOutcome["messages"] = [];
  if (input.undo) {
    if (
      change.status !== "undone" &&
      (await store.updateChange(change.id, { status: "undone" }, ["pending", "decided"]))
    ) {
      // The old decision is put back (or the new key removed when it replaced nothing).
      const today = input.today ?? (await userToday(deps.prisma, change.userId));
      // Fork (FORK.md 1.62): a change kept for some agents is taken back from their own lists.
      if (change.scope && change.scope !== "space") {
        for (const botId of change.scopeBotIds ?? []) {
          const own = input.standing.agent?.(botId);
          if (own) await writeStandingDecision(own, change.key, "", today);
        }
      }
      for (
        let attempt = 0;
        change.scope !== "agent" && change.scope !== "group" && attempt < 2;
        attempt += 1
      ) {
        const doc = await input.standing.read();
        const edit = setStandingOrder(
          doc.content,
          { kind: "decision", key: change.key, text: change.previous ?? "" },
          today,
        );
        if ("error" in edit || edit.action === "unchanged") break;
        try {
          await input.standing.commit(edit.content, doc.revision);
          break;
        } catch {
          // A concurrent edit: read again once.
        }
      }
      for (const row of await store.heldBy(change.id))
        await store.update(row.id, { holdChangeId: null });
      getLogger().info("direction.undone", { "direction.id": change.id });
    }
  } else if (change.status === "pending") {
    const chosen = new Map((input.actions ?? []).map((entry) => [entry.itemId, entry.action]));
    const items = change.items.map((item) => ({
      ...item,
      action: chosen.get(item.id) ?? (item.recommended === "drop" ? "adapt" : item.recommended),
    }));
    if (await store.updateChange(change.id, { status: "decided", items }, ["pending"])) {
      for (const item of items) {
        if (item.type === "brief") {
          if (item.action === "drop") {
            // Kept on hold: nothing expensive or outward can still go out for dropped work.
            await store.update(item.refId, { state: "superseded", stage: "done" });
          } else {
            await store.update(item.refId, {
              holdChangeId: null,
              ...(item.action === "adapt" ? { gate: "adapt" } : {}),
            });
          }
        }
        if (item.action === "adapt")
          messages.push({
            botId: item.botId,
            threadId: item.threadId,
            clientNonce: `pivot:${change.id}:${item.id}:adapt`,
            text:
              item.type === "brief"
                ? `Direction changed: ${change.statement}\nAdapt "${item.title}" to it: revise its brief (brief_write with id "${item.refId}" and the changed fields), then carry on from what already exists.`
                : `Direction changed: ${change.statement}\nAdapt the work you are doing ("${item.title}") to it and carry on from what already exists.`,
          });
        if (item.action === "drop")
          messages.push({
            botId: item.botId,
            threadId: item.threadId,
            clientNonce: `pivot:${change.id}:${item.id}:drop`,
            text: `Direction changed: ${change.statement}\nDrop "${item.title}": stop working on it and tell me in one line what exists.`,
          });
      }
      getLogger().info("direction.decided", {
        "direction.id": change.id,
        "direction.continue": items.filter((item) => item.action === "continue").length,
        "direction.adapt": items.filter((item) => item.action === "adapt").length,
        "direction.drop": items.filter((item) => item.action === "drop").length,
      });
    }
  }
  resetBriefHoldCache();
  const fresh = (await store.change(change.id)) ?? change;
  const block = directionChangeBlock(fresh);
  await updateCard(deps, fresh, fresh.messageId, isChangeCard(fresh.id), block);
  return { block, messages };
}
