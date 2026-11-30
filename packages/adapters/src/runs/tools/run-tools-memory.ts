import { MemoryRevisionConflictError } from "@rakazo/adapter-kit";
import {
  BOT_MEMORY_MAX_BYTES,
  HistoryReadInputSchema,
  HistorySearchInputSchema,
  isDeletableMemoryDocument,
  MEMORY_INDEX_PATH,
} from "@rakazo/contracts";
import { byteLength } from "@rakazo/core";
import { readHistory, searchHistory } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { standingAccess } from "../../briefs/briefs.js";
import { decideDirectionChange } from "../../briefs/pivot.js";
import { judgeStandingReview } from "../../decisions/judge.js";
import { redactConnectorPayload } from "../../integrations/connector-safety.js";
import {
  readAgentStanding,
  resolveRuleScope,
  setAgentStanding,
} from "../../memory/agent-standing.js";
import { stampMemoryEntry, userMemoryDate } from "../../memory/memory-expiry.js";
import { reportRecallFailure } from "../../memory/memory-failures.js";
import { editMemory } from "../../memory/memory-tools.js";
import type { MessageRuleState } from "../../memory/message-rule.js";
import { bindScope, decideScopeOnce, withMessageRule } from "../../memory/message-rule.js";
import type { RuleScopeDecision } from "../../memory/rule-scope.js";
import { agentOnlyNote } from "../../memory/rule-scope.js";
import { curateStanding, findingsFor } from "../../memory/standing-curator.js";
import {
  backfillEmbeddings,
  relatedPairs,
  removeEmbedding,
  suggestRelated,
} from "../../memory/standing-embeddings.js";
import {
  normalizeStandingKey,
  parseStandingOrders,
  renderStandingEntry,
  STANDING_ORDERS_PATH,
  setStandingOrder,
} from "../../memory/standing-orders.js";
import { recallToolViaLedger, rememberToolViaLedger } from "../../memory-ledger/run-hooks.js";
import { MAX_RECALLED_MEMORIES } from "../../runtime/context/history-compaction.prompt.js";
import { RememberInputSchema } from "../../tools/builtin-conversation.tool-definition.js";
import type { RunContext } from "../assembly/run-context.js";
import { markReadOutsideContent } from "../assembly/run-context.js";
import { logMemorySave, memoryOperationsOp, memoryRefusalReason } from "../turn/run-audit-log.js";
import { argsError } from "../turn/tool-args.js";
import type { ToolCall, ToolHandlers } from "./run-tool-gate.js";

/** Cross-chat history requires a surviving direct human request in this app thread. */
export function historyMyChatsAllowed(
  run: { trigger: string; threadId: string },
  source: { role: string; threadId: string } | null,
  external: boolean,
): boolean {
  return (
    !external &&
    (run.trigger === "user" || run.trigger === "follow_up") &&
    source?.role === "user" &&
    source.threadId === run.threadId
  );
}

/**
 * Models often fill optional fields they do not use with "" or null (botId: "", linkedRunId: "").
 * No history field means anything when blank, so a blank field counts as not given.
 */
export function withoutBlankFields(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(args).filter(
      ([, value]) => value !== null && !(typeof value === "string" && !value.trim()),
    ),
  );
}

async function readHistoryTool(ctx: RunContext, call: ToolCall) {
  const { deps, run } = ctx;
  const { name, args } = call;
  const crossChat =
    name === "search_history"
      ? args.scope === "my_chats"
      : typeof args.threadId === "string" &&
        args.threadId !== (ctx.source.conversationThreadId ?? run.threadId);
  // Channel or webhook text claimed mid-turn revokes the grant for the rest of the run.
  const allowMyChats =
    crossChat && ctx.source.myChatsAllowed && !(await ctx.trust.receivedOutsideMessage());
  const scope = {
    spaceId: run.spaceId,
    threadId: ctx.source.conversationThreadId ?? run.threadId,
    botId: run.botId,
    channelId: ctx.source.channelId,
    searchBeforeSeq: ctx.source.historySearchBeforeSeq,
    allowMyChats,
    searchAt: run.createdAt,
    ...(run.trigger === "routine" ? { ownerOnly: run.userId } : {}),
  };
  const given = withoutBlankFields(args);
  let scopeNote: string | undefined;
  if (name === "search_history") {
    // A refused my_chats search used to be an error the model retried; the safe answer is the
    // narrower scope (this chat) with a plain note, so the call still returns something useful.
    if (given.scope === "my_chats" && !allowMyChats) {
      given.scope = "this_chat";
      scopeNote =
        "my_chats is not available in this run, so only this chat was searched. Other chats are out of reach here; do not retry with my_chats.";
    }
    const hasQuery =
      typeof given.query === "string" || (Array.isArray(given.queries) && given.queries.length > 0);
    if (!hasQuery && !(Array.isArray(given.kinds) && given.kinds.length > 0)) {
      return call.finish({
        untrusted: true,
        messages: [],
        note: "Nothing was searched: give `query` (1-500 characters, every word must match one message) or `kinds`. Blank fields count as not given.",
      });
    }
  }
  let response: Awaited<ReturnType<typeof searchHistory | typeof readHistory>>;
  if (name === "search_history") {
    const parsed = HistorySearchInputSchema.safeParse(given);
    if (!parsed.success) return call.finish({ error: argsError(parsed.error) });
    response = await searchHistory(deps.prisma, scope, parsed.data);
  } else {
    const parsed = HistoryReadInputSchema.safeParse(given);
    if (!parsed.success) return call.finish({ error: argsError(parsed.error) });
    response = await readHistory(deps.prisma, scope, parsed.data);
  }
  const redacted = redactConnectorPayload(response, ctx.secrets);
  // Redaction can expand short synthetic credentials; never let Pi clip the JSON.
  if (Buffer.byteLength(JSON.stringify(redacted), "utf8") > 11_000) {
    return call.finish({
      untrusted: true,
      error:
        "Redacted history exceeds the response budget. Retry with limit 1 or a narrower linked run.",
    });
  }
  // Files the bot can now see are copied before its next computer tool.
  ctx.computer.copyEarlierFiles(
    response.messages.flatMap((message) =>
      (message.attachments ?? []).map((file) => ({
        kind: "file" as const,
        artifactId: file.artifactId,
        name: file.name,
        mimeType: file.mimeType,
        size: file.size,
      })),
    ),
  );
  return call.finish(
    scopeNote ? { ...(redacted as Record<string, unknown>), note: scopeNote } : redacted,
  );
}

type StandingInput = {
  kind: "rule" | "decision";
  key: string;
  text?: string;
  tier?: number;
  links?: string;
};

type StandingTarget =
  | { scope: "space"; widen: boolean; basis: RuleScopeDecision["basis"] }
  | (RuleScopeDecision & { scope: "agent" | "group" });

/**
 * Fork (FORK.md 1.62): where a standing_set call writes. Deterministic where it is certain: an
 * edit or removal of an entry that already exists stays where it is (the agent's own list first).
 * A NEW rule is read by the scope judge; every failure is this agent alone.
 */
async function standingTarget(
  ctx: RunContext,
  entry: StandingInput,
  state?: MessageRuleState | undefined,
): Promise<StandingTarget> {
  const { deps, context, bot, run, runId } = ctx;
  const key = normalizeStandingKey(entry.key);
  const [space, own] = await Promise.all([
    deps.memory.read({ scope: "user", path: STANDING_ORDERS_PATH }, context),
    readAgentStanding(deps.memory as never, context, bot.id),
  ]);
  const inSpace = parseStandingOrders(space.documents[0]?.content ?? "").some((e) => e.key === key);
  const inOwn = parseStandingOrders(own.content).some((e) => e.key === key);
  const text = entry.text?.trim();
  const self = { id: bot.id, name: bot.name };
  const existing = {
    botIds: [bot.id],
    names: [bot.name],
    unsure: false,
    basis: "existing" as const,
  };
  // A removal, or a tier/links change, applies where the entry is.
  if (!text)
    return inOwn
      ? { scope: "agent", ...existing }
      : { scope: "space", widen: false, basis: "existing" };
  // A Space entry he changes stays the Space's.
  if (inSpace) {
    if (state) bindScope(state, "standing_set", { ...SPACE_SCOPE, basis: "existing", ms: 0 });
    return { scope: "space", widen: inOwn, basis: "existing" };
  }
  if (!key || (entry.kind !== "rule" && entry.kind !== "decision"))
    return { scope: "space", widen: false, basis: "existing" }; // refused by setStandingOrder
  const judge = () =>
    ctx.trust
      .loadOwnerWords()
      .catch(() => "")
      .then((ownerWords) =>
        resolveRuleScope({
          prisma: deps.prisma as never,
          spaceId: run.spaceId,
          userId: run.userId,
          self,
          ownerWords,
          rule: { kind: entry.kind, key, text },
          runId,
          via: "standing_set",
        }),
      );
  // Fork (FORK.md 1.64, live 1130f D1): the scope is decided ONCE per owner message. A decision
  // the platform's direction-change step already made for it (or is making) binds this call; a
  // later step never widens it. Only a Space-wide one is read again for another rule of the same
  // message (a second reading can only keep it or narrow it).
  let decision: RuleScopeDecision;
  if (!state) decision = await judge();
  else if (state.scope) {
    const bound = await state.scope;
    const told = state.lineTold === true;
    decision =
      bound.scope === "space"
        ? await judge()
        : { ...bound, unsure: bound.unsure && !told, basis: bound.basis };
  } else decision = (await decideScopeOnce(state, "standing_set", judge)).decision;
  if (decision.scope === "space") return { scope: "space", widen: inOwn, basis: decision.basis };
  return decision as StandingTarget & { scope: "agent" | "group" };
}

const SPACE_SCOPE = { scope: "space" as const, botIds: [], names: [], unsure: false };

/**
 * One standing_set write (after the trust gate). With the message's state (FORK.md 1.64):
 *  - a removal of the entry the platform's direction-change step wrote or replaced for this same
 *    message takes that reading back first (its card, holds and entry), so removing a rule never
 *    leaves a counter-rule behind (D4);
 *  - the first NEW rule the agent saves for a message the platform already recorded goes under
 *    the platform's key, so the message leaves one entry, not two (D2);
 *  - every write and removal is noted for the direction-change step, which then writes nothing
 *    again and keeps to the same scope (D1, D2).
 */
async function writeStanding(
  ctx: RunContext,
  input: StandingInput,
  today: string,
  state: MessageRuleState | undefined,
): Promise<Record<string, unknown>> {
  const { deps, context } = ctx;
  let entry = input;
  const removal = entry.text !== undefined && !entry.text.trim();
  let underPlatformKey: string | undefined;
  const pivot = state?.pivot;
  if (state && pivot && !pivot.claimed) {
    const asked = normalizeStandingKey(entry.key);
    if (removal && asked === pivot.key) {
      await takeBackPivot(ctx, pivot.changeId);
      state.pivot = undefined;
    } else if (!removal && entry.text?.trim() && asked !== pivot.key) {
      const [space, own] = await Promise.all([
        deps.memory.read({ scope: "user", path: STANDING_ORDERS_PATH }, context),
        readAgentStanding(deps.memory as never, context, ctx.bot.id),
      ]);
      const stands = [space.documents[0]?.content ?? "", own.content].some((content) =>
        parseStandingOrders(content).some((e) => e.key === asked),
      );
      if (!stands) {
        underPlatformKey = pivot.key;
        entry = { ...entry, key: pivot.key };
        pivot.claimed = true;
      }
    }
  }
  const target = await standingTarget(ctx, entry, state);
  const result =
    target.scope !== "space"
      ? await setScopedStanding(ctx, target, entry, today)
      : await setSpaceStanding(ctx, target, entry, today);
  if (state && result.ok === true) {
    const key = normalizeStandingKey(entry.key);
    if (removal) state.removed.add(key);
    else if (entry.text?.trim())
      state.written.set(key, {
        key,
        scope: target.scope,
        botIds: target.scope === "space" ? [] : target.botIds,
      });
    if (target.scope !== "space" && target.unsure) state.lineTold = true;
  }
  if (underPlatformKey && result.ok === true)
    return {
      ...result,
      key: underPlatformKey,
      underKey: `The platform had already recorded his message as [${underPlatformKey}]; this is saved under that key, so his rule stands once.`,
    };
  return result;
}

/** Takes back the platform's reading of this message (as his "not a change of direction"). */
async function takeBackPivot(ctx: RunContext, changeId: string): Promise<void> {
  const { deps, context, run, runId, thread } = ctx;
  await decideDirectionChange({ prisma: deps.prisma, events: deps.events } as never, run, {
    changeId,
    undo: true,
    standing: standingAccess(deps.memory as never, context, { runId, threadId: thread.id }),
  })
    .then(() =>
      getLogger().info("standing.pivot_taken_back", { "run.id": runId, "direction.id": changeId }),
    )
    .catch((error: unknown) =>
      getLogger().warn("standing.pivot_take_back_failed", { error: String(error).slice(0, 200) }),
    );
}

/** Writes a rule into the Space's STANDING.md (every agent). */
async function setSpaceStanding(
  ctx: RunContext,
  target: Extract<StandingTarget, { scope: "space" }>,
  entry: StandingInput,
  today: string,
): Promise<Record<string, unknown>> {
  const { deps, runId, thread, run, context } = ctx;
  for (let attempt = 1; ; attempt += 1) {
    const snapshot = await deps.memory.read({ scope: "user", path: STANDING_ORDERS_PATH }, context);
    const existing = snapshot.documents[0];
    const edit = setStandingOrder(existing?.content ?? "", entry, today);
    if ("error" in edit) return { error: edit.error };
    if (edit.action === "unchanged") return { ok: true, note: "Already set." };
    try {
      await deps.memory.commit(
        {
          scope: "user",
          path: STANDING_ORDERS_PATH,
          content: edit.content,
          expectedRevision: existing?.revision ?? 0,
          sourceRunId: runId,
          sourceThreadId: thread.id,
        },
        context,
      );
      getLogger().info("standing.set", {
        "standing.key": entry.key,
        "standing.action": edit.action,
        "standing.run_id": runId,
        "standing.scope": "space",
        ...(edit.previous ? { "standing.replaced_len": edit.previous.length } : {}),
      });
      const key = normalizeStandingKey(entry.key);
      // Widened by his words: the agent's own copy gives way to the Space's line.
      if (target.widen && edit.action !== "removed")
        await setAgentStanding(deps.memory as never, context, {
          botId: ctx.bot.id,
          entry: { kind: entry.kind, key, text: "" },
          today,
          sourceRunId: runId,
          sourceThreadId: thread.id,
        }).catch(() => undefined);
      const after = parseStandingOrders(edit.content);
      const saved = after.find((e) => e.key === key);
      let similar: { key: string; similarity: number }[] = [];
      if (edit.action === "removed") {
        await removeEmbedding(deps.prisma, { spaceId: run.spaceId, key }).catch(() => undefined);
      } else if (saved) {
        similar = await suggestRelated(deps.prisma, {
          spaceId: run.spaceId,
          key,
          text: saved.text,
          entries: after,
        });
      }
      const review = findingsFor(curateStanding(parseStandingOrders(edit.content), today), key).map(
        (f) => f.message,
      );
      return {
        ok: true,
        action: edit.action,
        ...(target.basis === "off" ? {} : { scope: "space", savedFor: "every agent" }),
        ...(saved ? { now: renderStandingEntry(saved) } : {}),
        ...(edit.previous ? { replaced: edit.previous } : {}),
        ...(similar.length
          ? {
              similarNotLinked: similar,
              similarNote:
                "Related by meaning but not linked. Tell the user in one line and ask whether to link them (exception of, wins over, needs).",
            }
          : {}),
        ...(review.length
          ? {
              review: review.slice(0, 3),
              note: "Saved. Tell the user the review points in one or two plain sentences and ask whether to adjust; do not change anything on your own.",
            }
          : {}),
      };
    } catch (error) {
      if (!(error instanceof MemoryRevisionConflictError) || attempt >= 3) throw error;
    }
  }
}

/** Writes a rule into the own standing orders of this agent (or the named agents). */
async function setScopedStanding(
  ctx: RunContext,
  target: Extract<StandingTarget, { scope: "agent" | "group" }>,
  entry: StandingInput,
  today: string,
): Promise<Record<string, unknown>> {
  const { deps, context, runId, thread, bot } = ctx;
  const key = normalizeStandingKey(entry.key);
  let mine: Extract<Awaited<ReturnType<typeof setAgentStanding>>, { content: string }> | undefined;
  const actions: string[] = [];
  for (const botId of target.botIds) {
    const edit = await setAgentStanding(deps.memory as never, context, {
      botId,
      entry,
      today,
      sourceRunId: runId,
      sourceThreadId: thread.id,
    });
    if ("error" in edit) return { error: edit.error };
    if (botId === bot.id || !mine) mine = edit;
    actions.push(edit.action);
  }
  getLogger().info("standing.set", {
    "standing.key": key,
    "standing.action": actions.join(","),
    "standing.run_id": runId,
    "standing.scope": target.scope,
    "standing.agents": target.botIds.length,
  });
  if (!mine || actions.every((action) => action === "unchanged"))
    return { ok: true, note: "Already set.", scope: target.scope, savedFor: target.names };
  const after = parseStandingOrders(mine.content);
  const saved = after.find((e) => e.key === key);
  const review = saved ? findingsFor(curateStanding(after, today), key).map((f) => f.message) : [];
  const who =
    target.scope === "agent" ? `you (${bot.name}) only` : `${target.names.join(", ")} only`;
  return {
    ok: true,
    action: mine.action,
    scope: target.scope,
    savedFor: target.names,
    ...(saved ? { now: renderStandingEntry(saved) } : {}),
    ...(mine.action === "replaced" && "previous" in mine && mine.previous
      ? { replaced: mine.previous }
      : {}),
    ...(review.length ? { review: review.slice(0, 3) } : {}),
    note: target.unsure
      ? `Saved for ${who}: other agents do not get it. Tell the user this line in your reply, word for word: ${agentOnlyNote(bot.name)}`
      : `Saved for ${who}: other agents do not get it.${review.length ? " Tell the user the review points in one or two plain sentences." : ""}`,
  };
}

/** Memory documents, semantic memory and thread history. */
export const memoryTools: ToolHandlers = {
  async remember(ctx, call) {
    const { deps, runId, bot, thread, context, run } = ctx;
    const { args } = call;
    const parsed = RememberInputSchema.safeParse(args);
    if (!parsed.success) return call.finish({ error: argsError(parsed.error) });
    // Fork: standing orders bind every bot and change only through standing_set (by key, and only
    // on the user's own word). Upstream's `shared` flag reaches the Space's documents, so it must
    // not become a second way into that one (the guard save_shared_memory carried before).
    // Fork (FORK.md 1.62): the agent's own standing orders live at the same path in its own
    // memory and change the same way, so neither scope may be edited as free text.
    if (parsed.data.path?.trim().toLowerCase() === STANDING_ORDERS_PATH.toLowerCase()) {
      return call.finish({
        error: "STANDING.md changes only through standing_set (it replaces by key).",
      });
    }
    // Memory ledger seam (fork): facts from the owner's words go to the shared ledger.
    const ledger = await rememberToolViaLedger(ctx, parsed.data.operations);
    if (ledger) return call.finish(ledger);
    const today = await userMemoryDate(deps.prisma, run.userId, deps.now?.() ?? new Date());
    const operations = parsed.data.operations.map((operation) =>
      operation.action !== "remove" && operation.content?.trim()
        ? { ...operation, content: stampMemoryEntry(operation.content, today, operation.until) }
        : operation,
    );
    const owner = parsed.data.shared
      ? { scope: "user" as const }
      : { scope: "bot" as const, botId: bot.id };
    // A save may edit any document the memory already has, such as an imported one. A path it
    // does not have means the index: a save never creates a document, so models cannot
    // invent file names to get past the size cap.
    const requested = parsed.data.path?.trim() || MEMORY_INDEX_PATH;
    const read = (path: string) => deps.memory.read({ ...owner, path }, context);
    // Log-only (`memory.save`): sizes and the kind of edit, never the text.
    const logTarget = { runId, spaceId: run.spaceId, threadId: thread.id, botId: bot.id };
    const op = memoryOperationsOp(operations);
    // A concurrent save changes the revision, so re-read and apply the edit again.
    for (let attempt = 1; ; attempt += 1) {
      let snapshot = await read(requested);
      if (!snapshot.documents[0] && requested !== MEMORY_INDEX_PATH)
        snapshot = await read(MEMORY_INDEX_PATH);
      const existing = snapshot.documents[0];
      const path = existing?.path ?? MEMORY_INDEX_PATH;
      const edit = editMemory(existing?.content ?? "", operations);
      const bytesBefore = byteLength(existing?.content ?? "");
      const saved = { op, bytesBefore, capBytes: BOT_MEMORY_MAX_BYTES, attempt };
      if ("error" in edit) {
        logMemorySave(logTarget, {
          ...saved,
          bytesAfter: bytesBefore,
          reason: memoryRefusalReason(edit.error),
        });
        return call.finish(edit);
      }
      const { content } = edit;
      if (content === (existing?.content ?? "")) {
        logMemorySave(logTarget, { ...saved, bytesAfter: bytesBefore, unchanged: true });
        return call.finish({ ok: true });
      }
      try {
        await deps.memory.commit(
          {
            ...owner,
            path,
            content,
            expectedRevision: existing?.revision ?? 0,
            sourceRunId: runId,
            sourceThreadId: thread.id,
          },
          context,
        );
        logMemorySave(logTarget, { ...saved, bytesAfter: byteLength(content) });
        return call.finish({ ok: true });
      } catch (error) {
        if (!(error instanceof MemoryRevisionConflictError) || attempt >= 3) {
          logMemorySave(logTarget, { ...saved, bytesAfter: bytesBefore, reason: "commit_failed" });
          throw error;
        }
      }
    }
  },
  async standing_set(ctx, call) {
    const { deps, run, context } = ctx;
    const { args } = call;
    // Review reads only (the orders are already in every prompt), so any run may ask for it.
    if (args.review === true) {
      const snapshot = await deps.memory.read(
        { scope: "user", path: STANDING_ORDERS_PATH },
        context,
      );
      const entries = parseStandingOrders(snapshot.documents[0]?.content ?? "");
      const findings = curateStanding(entries, new Date().toISOString().slice(0, 10));
      // Meaning-based hints (pgvector): embed what is missing, then list related entries that are not linked yet.
      await backfillEmbeddings(deps.prisma, { spaceId: run.spaceId, entries });
      const related = await relatedPairs(deps.prisma, { spaceId: run.spaceId, entries });
      // Fork (FORK.md 1.46, D5): what reads as finished, contradicting or a rule about asking,
      // and one decision-rights rule in place of the asking rules. Proposals; fails soft.
      const judged = (await judgeStandingReview(entries, new Date().toISOString().slice(0, 10)))
        .answer;
      const hygiene = typeof judged === "string" ? undefined : judged;
      return call.finish({
        ok: true,
        entries: entries.length,
        ...(hygiene?.retire.length
          ? {
              retireProposals: hygiene.retire.map((entry) => ({
                key: entry.key,
                why: entry.why,
                ...(entry.with ? { with: entry.with } : {}),
                note: entry.note,
              })),
              ...(hygiene.decisionRightsRule
                ? { oneDecisionRightsRule: hygiene.decisionRightsRule }
                : {}),
              retireNote:
                "Proposals only. Put them to the user in plain words; remove or replace a rule only on his word.",
            }
          : {}),
        ...(related.length
          ? {
              relatedNotLinked: related,
              relatedNote:
                "Close in meaning but not linked. Ask the user whether one is an exception of, wins over, or needs the other.",
            }
          : {}),
        findings: findings.map((f) => ({ kind: f.kind, keys: f.keys, message: f.message })),
        note: findings.length
          ? "Tell the user these points in plain words and let him decide; change nothing yourself."
          : "No problems found.",
      });
    }
    // Standing orders bind every bot, so only the user's own words may change them: not a watch
    // event, a webhook, a mail or another bot (the same trust gate as cross-chat history).
    if (!ctx.source.myChatsAllowed || (await ctx.trust.receivedOutsideMessage())) {
      return call.finish({
        error:
          "Standing orders change only when the user says so himself in a direct chat or call. Tell him what you would change and let him say it.",
      });
    }
    let zone = "UTC";
    try {
      const user = await deps.prisma.user.findUnique({
        where: { id: run.userId },
        select: { timezone: true },
      });
      if (user?.timezone) zone = user.timezone;
    } catch {
      // The date is context only; UTC is a fine fallback.
    }
    const today = (() => {
      try {
        return new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(
          new Date(run.createdAt ?? Date.now()),
        );
      } catch {
        return new Date(run.createdAt ?? Date.now()).toISOString().slice(0, 10);
      }
    })();
    const entry = {
      kind: String(args.kind ?? "") as "rule" | "decision",
      key: String(args.key ?? ""),
      ...(args.text === undefined || args.text === null ? {} : { text: String(args.text) }),
      ...(args.tier !== undefined && args.tier !== null ? { tier: Number(args.tier) } : {}),
      ...(args.links !== undefined && args.links !== null ? { links: String(args.links) } : {}),
    };
    // Fork (FORK.md 1.62, live 1130c N1): for whom the rule is, read from his words. A rule
    // about this agent's own work stays this agent's; only his words widen it.
    // Fork (FORK.md 1.64, live 1130f D1/D2/D4): bound to the one rule decision of his message,
    // one step at a time with the platform's direction-change step for the same message.
    const messageId = run.sourceMessageId ?? undefined;
    return call.finish(
      messageId
        ? await withMessageRule(messageId, (state) => writeStanding(ctx, entry, today, state))
        : await writeStanding(ctx, entry, today, undefined),
    );
  },
  async delete_shared_memory(ctx, call) {
    const { deps, context } = ctx;
    const path = String(call.args.path ?? "").trim();
    if (!path) return call.finish({ error: "path is required" });
    // Standing orders bind every bot: they change entry by entry, only through standing_set.
    if (path === STANDING_ORDERS_PATH) {
      return call.finish({
        error: "STANDING.md changes only through standing_set (it replaces by key).",
      });
    }
    if (!isDeletableMemoryDocument(path)) {
      return call.finish({ error: `${path} cannot be deleted; edit its content instead.` });
    }
    const doc = (await deps.memory.read({ scope: "user", path }, context)).documents[0];
    if (!doc) return call.finish({ error: `No shared memory document named ${path}.` });
    // The id pins the document just read, so a newer one saved at the same path stays.
    const { removed } = await deps.memory.remove(
      { id: doc.id, scope: "user", path: doc.path },
      context,
    );
    if (!removed) return call.finish({ error: `${path} was already deleted.` });
    return call.finish({ ok: true, path: doc.path });
  },
  async recall_memory(ctx, call) {
    const { bot, thread, context } = ctx;
    const { args } = call;
    // Memory ledger seam (fork): the shared fact ledger answers first; a provider adds to it.
    const facts = await recallToolViaLedger(ctx, String(args.query ?? ""));
    if (facts && !ctx.memory.semantic) return { ok: true, facts };
    const response = await ctx.memory.semantic!.recall(
      {
        query: String(args.query ?? ""),
        scope: ctx.memory.scope!,
        botId: bot.id,
        ...(thread.historyCompactedUpToSeq == null
          ? {}
          : { historyGeneration: thread.historyCompactionGeneration }),
        limit: MAX_RECALLED_MEMORIES,
      },
      context,
    );
    if (!response.ok) reportRecallFailure(response);
    // All recalled knowledge is derived data; an omitted provider marker cannot certify it.
    if (response.ok && response.value.length > 0) {
      await markReadOutsideContent(ctx, response.value);
    }
    if (facts) return { ...response, facts };
    return response;
  },
  async reflect_memory(ctx, call) {
    const { bot, context } = ctx;
    const { args } = call;
    if (!ctx.memory.semantic?.reflect) {
      return { error: "This memory provider cannot answer questions from memory." };
    }
    const response = await ctx.memory.semantic.reflect(
      { query: String(args.query ?? ""), botId: bot.id, scope: ctx.memory.scope! },
      context,
    );
    if (!response.ok) return response;
    const text = response.value.trim();
    // Reflection is provider-generated prose; it cannot attest that its answer is clean.
    if (text) await markReadOutsideContent(ctx, text);
    return { ok: true, value: text || "No relevant memories." };
  },
  search_history: readHistoryTool,
  read_history: readHistoryTool,
  async save_memory(ctx, call) {
    const { bot, context } = ctx;
    const { args } = call;
    return call.finish(
      await ctx.memory.semantic!.save(
        {
          content: String(args.content ?? ""),
          scope: ctx.memory.scope!,
          botId: bot.id,
          source: { kind: "durable" },
        },
        context,
      ),
    );
  },
  async forget_memory(ctx, call) {
    const { bot, context } = ctx;
    const { args } = call;
    if (!ctx.memory.semantic?.forget) {
      return call.finish({
        error: "This memory provider does not support forgetting individual facts.",
      });
    }
    return call.finish(
      await ctx.memory.semantic.forget(
        {
          id: String(args.id ?? ""),
          scope: ctx.memory.scope!,
          botId: bot.id,
          ...(typeof args.entity === "string" && args.entity.trim()
            ? { entity: args.entity.trim() }
            : {}),
          ...(typeof args.reason === "string" && args.reason.trim()
            ? { reason: args.reason.trim() }
            : {}),
        },
        context,
      ),
    );
  },
};
