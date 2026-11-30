/**
 * Fork (FORK.md 1.54): open "Waiting on you" items read again against what happened after them.
 *
 * An item can go stale without any event the inbox listens to: the agent reported the thing done
 * in a later reply of the same chat, he answered it in the chat in his own words, the agent's own
 * note about the work changed, or the question was filed only because the decision judge had no
 * verdict in time. The worker's sweep (and once, by hand, `inbox/recheck`) reads such items:
 *
 *   (d) a question filed on a judge TIMEOUT (basis judge_timeout / judge_error / judge_invalid)
 *       is put to the decision judge again, as p2 and only when the scheduler has a free slot.
 *       Decided for him now = the normal decided path (a decision row he can reverse, the agent
 *       told: a waiting run gets the decision as its answer, an ended one a continuation), and
 *       the item is retired. His = it stays, and is never re-asked again;
 *   (c) otherwise, when its chats or its work moved since it was filed: the existing "settled"
 *       judges read the newer activity (the reply judge for the agent's later replies, the
 *       settled-by-answer judge for his own later words in the chat). Settled = retired with
 *       the reason; anything else (not settled, no verdict, low confidence) = it stays;
 *   (b) a `work` item made from an agent's note before 1.54 (stalled at birth, never read) has
 *       its note read by the ending judge, as a new note is (stall-watch.ts).
 *
 * Bounded: a few items per pass (`OWNER_INBOX_RECHECK_BATCH`), each read at most
 * `OWNER_INBOX_RECHECK_MAX` times, no judge call when nothing happened since the last reading,
 * none without a free p2 slot. Quiet: no push, no chat line; one log line per item read
 * (`inbox.rechecked`: action, basis, ms; never text). `OWNER_INBOX_RECHECK=0` turns it off.
 */
import type {
  ReplyJudgeAnswer,
  ReplyJudgeFailure,
  ReplyJudgeInput,
  ResolvedDecision,
} from "@rakazo/core";
import {
  decidedForOwnerText,
  escapePromptData,
  runIsFollowedForOpenWork,
  TALK_RUN_TRIGGER,
} from "@rakazo/core";
import { storedMessageBlocks } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { judgeSchedulerConfig, judgeSchedulerState } from "../judges/scheduler.js";
import { textOfBlocks } from "../work-ledger/ledger.js";
import type { NoteReading } from "../work-ledger/stall-watch.js";
import { readNoteOfWorkItem } from "../work-ledger/stall-watch.js";
import { decisionsConfig } from "./config.js";
import { DECIDED_NONCE_PREFIX, startPlatformContinuation } from "./continuation.js";
import type { DecideDeps, DecideInput } from "./decide.js";
import { judgeDecision, recordDecision } from "./decide.js";
import type { InboxDeps } from "./inbox.js";
import { ownerEndedWorkTexts, retireInboxItem, workEndedByOwner } from "./inbox.js";
import { judgeFinalReply, judgeSettledByAnswer } from "./judge.js";
import type { InboxItemRow } from "./store.js";
import { createDecisionStore } from "./store.js";

/** The kinds a re-check reads: questions, prose asks and work cards. Never an approval, a secret,
 * a plan, a learned skill, a memory check, a brief or a change of direction (their own paths). */
const RECHECK_KINDS = new Set(["ask", "prose", "work"]);
/** What a later reply must show, as the reply judge's confidence, to settle an item. */
const SETTLED_MIN_CONFIDENCE = 0.8;
/** Later messages read per item (the newest). */
const ACTIVITY_MESSAGES = 12;

export type RecheckAction = "keep" | "retire" | "decided";

export interface RecheckOutcome {
  id: string;
  kind: string;
  question: string;
  createdAt: string;
  action: RecheckAction;
  /** Why, as a label for logs and the script (never message text). */
  basis: string;
  /** Plain words for the owner / the script's line. */
  reason: string;
  /** Whether a judge was asked for it this time. */
  judged: boolean;
}

export interface RecheckDeps extends InboxDeps {
  /** Tests: the reply judge (the agent's later replies). */
  replyJudge?:
    | ((input: ReplyJudgeInput) => Promise<{ answer: ReplyJudgeAnswer | ReplyJudgeFailure }>)
    | undefined;
  /** Tests: the settled-by-answer judge (his later words in the chat). */
  settledJudge?: typeof judgeSettledByAnswer | undefined;
  /** Tests: the decision judge's reading, as `judgeDecision` returns it. */
  decisionJudge?: ((input: DecideInput) => ReturnType<typeof judgeDecision>) | undefined;
  /** Tests: the ending judge's reading of a work item's note. */
  noteReader?:
    | ((workItemId: string, apply: boolean) => Promise<NoteReading | undefined>)
    | undefined;
  /** Tests: whether the judge scheduler has a free p2 slot now. */
  slotFree?: (() => boolean) | undefined;
  readStanding?: DecideDeps["readStanding"];
  /** Fork (FORK.md 1.63): the asking agent's own rules; read for the item's run's agent only. */
  readAgentStanding?: DecideDeps["readAgentStanding"];
}

/** The decision bases that mean the judge was asked and gave no verdict (not `judge_off`). */
const NO_VERDICT_BASES = new Set(["judge_timeout", "judge_error", "judge_invalid"]);

/** A free p2 slot of this process's judge scheduler, with nobody waiting for one (1.52). */
export function judgeP2SlotFree(env: Record<string, string | undefined> = process.env): boolean {
  const config = judgeSchedulerConfig(env);
  if (config.maxConcurrent === 0) return true;
  const state = judgeSchedulerState();
  const queued = state.queued.p0 + state.queued.p1 + state.queued.p2;
  return (
    queued === 0 && state.running < config.maxConcurrent && state.runningP2 < config.p2MaxConcurrent
  );
}

/**
 * A question the decision judge gave no verdict on. From 1.54 the item says so itself
 * (`decisionBasis`); an older one is recognised as the decision seams leave it: a question or
 * prose ask, must_ask, no class (the judge always names one), from a run the seam reads.
 */
export function filedOnJudgeTimeout(
  item: Pick<InboxItemRow, "kind" | "rule" | "class" | "decisionBasis">,
  runTrigger: string | undefined,
): boolean {
  if (item.kind !== "ask" && item.kind !== "prose") return false;
  if (item.decisionBasis) return NO_VERDICT_BASES.has(item.decisionBasis);
  if (item.rule !== "must_ask" || item.class || !runTrigger) return false;
  if (runTrigger === "created" || runTrigger === TALK_RUN_TRIGGER) return false;
  return item.kind === "ask" || runIsFollowedForOpenWork(runTrigger);
}

const clip = (text: string, max: number) => text.replace(/\s+/g, " ").trim().slice(0, max);

/** The question a settled judge is shown for an item (a work card asks about the work). */
function questionOf(item: InboxItemRow): string {
  if (item.kind !== "work") return item.question;
  return clip(`${item.question} ${item.detail ? `(${item.detail})` : ""}`, 400);
}

async function newerActivity(deps: InboxDeps, item: InboxItemRow) {
  const threads = [...new Set(item.askers.map((asker) => asker.threadId).filter(Boolean))];
  const bots = new Set(item.askers.map((asker) => asker.botId).filter(Boolean));
  const own = new Set(item.askers.flatMap((asker) => (asker.messageId ? [asker.messageId] : [])));
  const rows = threads.length
    ? await deps.prisma.message.findMany({
        where: {
          threadId: { in: threads },
          thread: { spaceId: item.spaceId },
          role: { in: ["bot", "user"] },
          createdAt: { gt: item.createdAt },
        },
        orderBy: { createdAt: "desc" },
        take: ACTIVITY_MESSAGES,
        select: { id: true, role: true, botId: true, blocks: true, createdAt: true },
      })
    : [];
  const messages = rows
    .reverse()
    .filter((row) => !own.has(row.id) && (row.role === "user" || !row.botId || bots.has(row.botId)))
    .map((row) => ({
      role: row.role,
      at: row.createdAt,
      text: textOfBlocks(storedMessageBlocks(row)).trim(),
    }))
    .filter((row) => row.text);
  const work = item.workItemId
    ? await deps.prisma.workItem.findFirst({
        where: { id: item.workItemId, spaceId: item.spaceId },
        select: {
          id: true,
          title: true,
          state: true,
          stateReason: true,
          lastProgressNote: true,
          updatedAt: true,
          sourceKind: true,
          judgeBasis: true,
        },
      })
    : null;
  return { messages, work };
}

async function askerRun(deps: InboxDeps, item: InboxItemRow) {
  const asker = item.askers.find((entry) => entry.state === "waiting" && entry.runId);
  if (!asker?.runId) return undefined;
  const run = await deps.prisma.run.findFirst({
    where: { id: asker.runId, spaceId: item.spaceId },
    select: {
      id: true,
      spaceId: true,
      botId: true,
      threadId: true,
      userId: true,
      trigger: true,
      status: true,
      delegatedFromRunId: true,
      sourceMessageId: true,
      task: { select: { prompt: true } },
      bot: { select: { name: true } },
    },
  });
  return run ? { asker, run } : undefined;
}

/** (d): ask the decision judge again for a question filed on its timeout. */
async function reask(
  deps: RecheckDeps,
  item: InboxItemRow,
  apply: boolean,
): Promise<Omit<RecheckOutcome, "id" | "kind" | "question" | "createdAt"> | undefined> {
  // Without his standing orders (a reversal's "ask me about this" lives there) nothing is decided.
  if (!deps.readStanding) return undefined;
  const found = await askerRun(deps, item);
  if (!found) return undefined;
  const { asker, run } = found;
  if (!filedOnJudgeTimeout(item, run.trigger)) return undefined;
  const waiting = run.status === "waiting_input" || run.status === "waiting_takeover";
  // A card whose run no longer waits is the run-ended path's (it is retired there).
  if (item.kind === "ask" && !waiting) return undefined;
  const config = deps.config ?? decisionsConfig();
  const input: DecideInput = {
    spaceId: item.spaceId,
    userId: item.userId,
    botId: run.botId,
    threadId: run.threadId,
    runId: run.id,
    messageId: asker.messageId ?? null,
    workItemId: item.workItemId,
    pending: {
      source: item.kind === "ask" ? "ask_tool" : "final_reply",
      question: item.question,
      options: item.options.map((option) => option.label),
      detail: item.detail ?? undefined,
      task: run.task?.prompt ?? "",
      agent: run.bot?.name ?? "the agent",
    },
  };
  const decideDeps: DecideDeps = {
    prisma: deps.prisma,
    readStanding: deps.readStanding,
    readAgentStanding: deps.readAgentStanding,
    config,
    judge: { ...deps.judge, config, priority: "p2" },
  };
  const judged = await (deps.decisionJudge ?? ((value) => judgeDecision(decideDeps, value)))(input);
  if (judged.action === "off") return undefined;
  const { verdict } = judged;
  if (NO_VERDICT_BASES.has(verdict.basis) || verdict.basis === "judge_off")
    return {
      action: "keep",
      basis: "reask_no_verdict",
      reason: "The decision judge gave no verdict again; it stays for you.",
      judged: true,
    };
  const store = createDecisionStore(deps.prisma);
  if (!verdict.decided) {
    if (apply)
      await store.updateItem(item.spaceId, item.id, {
        decisionBasis: verdict.basis,
        ...(verdict.class ? { class: verdict.class } : {}),
      });
    return {
      action: "keep",
      basis: `reask_owner:${verdict.basis}`,
      reason: "Read again: it is yours to decide.",
      judged: true,
    };
  }
  const reason = `Decided for you: ${clip(verdict.choice, 160)}${verdict.reason ? `, because ${clip(verdict.reason, 160)}` : ""}.`;
  if (!apply) return { action: "decided", basis: "reask_decided", reason, judged: true };
  return applyDecision(deps, item, { input, verdict, run, waiting, decideDeps, reason, judged });
}

async function applyDecision(
  deps: RecheckDeps,
  item: InboxItemRow,
  ctx: {
    input: DecideInput;
    verdict: ResolvedDecision;
    run: NonNullable<Awaited<ReturnType<typeof askerRun>>>["run"];
    waiting: boolean;
    decideDeps: DecideDeps;
    reason: string;
    judged: Awaited<ReturnType<typeof judgeDecision>>;
  },
): Promise<Omit<RecheckOutcome, "id" | "kind" | "question" | "createdAt">> {
  const store = createDecisionStore(deps.prisma);
  const vector = ctx.judged.action === "judged" ? ctx.judged.precedents.vector : undefined;
  const decision = await recordDecision(
    ctx.decideDeps,
    { ...ctx.input, source: "inbox_recheck" },
    ctx.verdict,
    vector,
  );
  if (item.kind === "prose" || !ctx.waiting) {
    // The run that asked has ended: the agent is started again with the decision, as the
    // final-reply seam does when it decides at once.
    const continued = await startPlatformContinuation(deps, ctx.run, {
      nonce: `${DECIDED_NONCE_PREFIX}recheck:${item.id}`,
      lines: [
        `Earlier in this chat you asked the owner: "${escapePromptData(item.question.slice(0, 400))}"`,
        decidedForOwnerText(ctx.verdict),
        "Do the work now, in this run, with your tools. Do not ask this again.",
      ],
    });
    if (!continued) {
      // The chat moved on (something else wakes the agent): not applied; it stays for him.
      await store.markReversed(item.spaceId, decision.id, {
        note: "Not applied: the chat moved on before it could be delivered.",
      });
      return {
        action: "keep",
        basis: "reask_not_delivered",
        reason: "Could be decided for you, but the chat moved on first; it stays.",
        judged: true,
      };
    }
  }
  await retireInboxItem(deps, {
    item,
    reason: ctx.reason,
    basis: "decided_on_recheck",
    // A run still waiting on the card is answered with the decision itself.
    runAnswer: decidedForOwnerText(ctx.verdict),
  });
  await store.updateItem(item.spaceId, item.id, { decisionId: decision.id });
  return { action: "decided", basis: "reask_decided", reason: ctx.reason, judged: true };
}

/** (c): read the newer activity of the item's chats and work with the settled judges. */
async function settled(
  deps: RecheckDeps,
  item: InboxItemRow,
  apply: boolean,
  checkSlot: () => boolean,
): Promise<Omit<RecheckOutcome, "id" | "kind" | "question" | "createdAt">> {
  const config = deps.config ?? decisionsConfig();
  const { messages, work } = await newerActivity(deps, item);
  // (b) a work card made from a note no judge has read (stalled at birth before 1.54).
  if (
    item.kind === "work" &&
    work?.sourceKind === "scratchpad" &&
    work.state === "stalled" &&
    work.judgeBasis !== "note"
  ) {
    if (!checkSlot())
      return { action: "keep", basis: "no_slot", reason: "No free judge slot now.", judged: false };
    const read = await (
      deps.noteReader ??
      ((id: string, write: boolean) => readNoteOfWorkItem({ prisma: deps.prisma }, id, write))
    )(work.id, apply);
    if (read?.state) {
      const away = read.state !== "waiting_on_owner" && read.state !== "stalled";
      return away
        ? {
            action: "retire",
            basis: `note_${read.state}`,
            reason:
              read.state === "done_untold" || read.state === "dropped"
                ? "The agent's own note says this is done."
                : "The agent's note shows it waits on someone else, not on you.",
            judged: true,
          }
        : {
            action: "keep",
            basis: "note_owner_need",
            reason: read.ownerNeed ? `It waits on you for: ${read.ownerNeed}` : "It waits on you.",
            judged: true,
          };
    }
    if (read)
      return {
        action: "keep",
        basis: "note_no_verdict",
        reason: "No verdict on the note; it stays.",
        judged: true,
      };
  }
  const since = item.recheckedAt ?? item.createdAt;
  const newer = messages.filter((message) => message.at > since);
  const workMoved = Boolean(work && work.updatedAt > since);
  if (!newer.length && !workMoved)
    return {
      action: "keep",
      basis: "nothing_new",
      reason: "Nothing happened in its chat or its work since it was filed.",
      judged: false,
    };
  const agent = messages.filter((message) => message.role === "bot");
  const owner = messages.filter((message) => message.role === "user");
  const workLine = work
    ? `[Work tracker, written by the platform: "${clip(work.title, 120)}" is now ${work.state.replace(/_/g, " ")}${work.lastProgressNote ? `; last progress: ${clip(work.lastProgressNote, 200)}` : ""}.]`
    : "";
  if (agent.length || workLine) {
    if (!checkSlot())
      return { action: "keep", basis: "no_slot", reason: "No free judge slot now.", judged: false };
    const reply = [...agent.map((message) => message.text), workLine]
      .filter(Boolean)
      .join("\n---\n");
    const judged = await (
      deps.replyJudge ??
      ((input: ReplyJudgeInput) => judgeFinalReply(input, { ...deps.judge, config }))
    )({
      reply: reply.slice(-6_000),
      reader: "owner",
      openItems: [{ id: item.id, question: questionOf(item) }],
    });
    const answer = typeof judged.answer === "string" ? undefined : judged.answer;
    if (answer && answer.confidence >= SETTLED_MIN_CONFIDENCE && answer.settled.includes(item.id))
      return {
        action: "retire",
        basis: "settled_later",
        reason: "The agent's later messages show this is settled.",
        judged: true,
      };
    if (!answer && !owner.length)
      return { action: "keep", basis: "no_verdict", reason: "No verdict; it stays.", judged: true };
  }
  if (owner.length) {
    if (!checkSlot())
      return { action: "keep", basis: "no_slot", reason: "No free judge slot now.", judged: true };
    const said = owner
      .map((message) => message.text)
      .join("\n")
      .slice(-400);
    const judged = await (deps.settledJudge ?? judgeSettledByAnswer)(
      { question: "What he wrote in this chat after the question was asked", answer: said },
      [
        {
          id: item.id,
          question: questionOf(item),
          options: item.options.map((option) => option.label),
        },
      ],
      { ...deps.judge, config },
    );
    const entry =
      typeof judged.answer === "string"
        ? undefined
        : judged.answer.find((candidate) => candidate.id === item.id);
    if (entry?.same && entry.confidence >= config.inboxDedupeMinConfidence)
      return {
        action: "retire",
        basis: "answered_in_chat",
        reason: "You already answered this in the chat.",
        judged: true,
      };
  }
  void apply;
  return { action: "keep", basis: "not_settled", reason: "Still waiting on you.", judged: true };
}

/**
 * Read the open items of one Space again. `all` = every open item of the readable kinds, now
 * (the one-time script); else only those due (older than `OWNER_INBOX_RECHECK_AFTER_MS`, not read
 * in that time, under `OWNER_INBOX_RECHECK_MAX` readings), at most `OWNER_INBOX_RECHECK_BATCH`.
 * `apply` false = nothing is written (a dry run still asks the judges).
 */
export async function recheckSpaceInbox(
  deps: RecheckDeps,
  input: {
    spaceId: string;
    userId?: string | undefined;
    apply: boolean;
    all?: boolean | undefined;
    limit?: number | undefined;
    /** Only these items (the one-time script reads one item per request). */
    ids?: readonly string[] | undefined;
  },
): Promise<RecheckOutcome[]> {
  const config = deps.config ?? decisionsConfig();
  if (!config.inbox || config.inboxRecheck === false) return [];
  const now = deps.now?.() ?? new Date();
  const afterMs = config.inboxRecheckAfterMs ?? 7_200_000;
  const max = config.inboxRecheckMax ?? 4;
  const store = createDecisionStore(deps.prisma);
  const open = (await store.listItems(input.spaceId, { state: "open", limit: 500 }))
    .filter((item) => RECHECK_KINDS.has(item.kind))
    .filter((item) => !input.userId || item.userId === input.userId)
    .filter((item) => !input.ids || input.ids.includes(item.id))
    .filter(
      (item) =>
        input.all ||
        (now.getTime() - item.createdAt.getTime() >= afterMs &&
          (!item.recheckedAt || now.getTime() - item.recheckedAt.getTime() >= afterMs) &&
          item.recheckCount < max),
    )
    // Oldest first: what has waited longest is the likeliest to be stale.
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const limit = input.all ? (input.limit ?? 100) : (input.limit ?? config.inboxRecheckBatch ?? 3);
  const slotFree = deps.slotFree ?? (() => judgeP2SlotFree());
  // The one-time script waits for its slot in the queue instead (nothing else is to be skipped).
  const checkSlot = input.all ? () => true : slotFree;
  const out: RecheckOutcome[] = [];
  for (const item of open.slice(0, limit)) {
    const started = Date.now();
    let verdict: Omit<RecheckOutcome, "id" | "kind" | "question" | "createdAt">;
    try {
      // Fork (FORK.md 1.56, live 1129e D12): he ended the work himself (done / dropped on the
      // Work page): whatever it asked is answered by that, with no judge (a card an older
      // release, or a path that missed it, left open).
      const ended = item.workItemId
        ? workEndedByOwner(
            await deps.prisma.workItem.findFirst({
              where: { id: item.workItemId, spaceId: item.spaceId },
              select: { state: true, stateReason: true },
            }),
          )
        : undefined;
      if (ended) {
        const texts = ownerEndedWorkTexts(ended);
        verdict = {
          action: "retire",
          basis: "work_ended_by_owner",
          reason: texts.reason,
          judged: false,
        };
        if (input.apply)
          await retireInboxItem(deps, {
            item,
            reason: texts.reason,
            basis: "owner",
            userId: input.userId,
            runAnswer: texts.run,
          });
        out.push({
          id: item.id,
          kind: item.kind,
          question: item.question,
          createdAt: item.createdAt.toISOString(),
          ...verdict,
        });
        getLogger().info("inbox.rechecked", {
          "inbox.item_id": item.id,
          "inbox.kind": item.kind,
          "inbox.action": verdict.action,
          "inbox.basis": verdict.basis,
          "inbox.judged": false,
          "inbox.apply": input.apply,
          "inbox.ms": Date.now() - started,
        });
        continue;
      }
      const timeout =
        config.inboxReaskTimeouts !== false && config.policy
          ? checkSlot()
            ? await reask(deps, item, input.apply)
            : undefined
          : undefined;
      verdict = timeout ?? (await settled(deps, item, input.apply, checkSlot));
      if (verdict.action === "retire" && input.apply && verdict.basis !== "note_owner_need") {
        // A note reading already moved the work; the trigger retired the card with it.
        const fresh = await store.getItem(item.spaceId, item.id);
        if (fresh?.state === "open")
          await retireInboxItem(deps, {
            item: fresh,
            reason: verdict.reason,
            basis: verdict.basis === "answered_in_chat" ? "answered_in_chat" : "settled_later",
          });
      }
    } catch (error) {
      getLogger().warn("inbox.recheck_failed", { "inbox.item_id": item.id, error: String(error) });
      verdict = {
        action: "keep",
        basis: "error",
        reason: "Could not be read; it stays.",
        judged: false,
      };
    }
    if (input.apply && verdict.basis !== "no_slot") {
      const fresh = await store.getItem(item.spaceId, item.id).catch(() => undefined);
      if (fresh?.state === "open")
        await store
          .updateItem(item.spaceId, item.id, {
            recheckedAt: now,
            recheckCount: item.recheckCount + (verdict.judged ? 1 : 0),
          })
          .catch(() => undefined);
    }
    getLogger().info("inbox.rechecked", {
      "inbox.item_id": item.id,
      "inbox.kind": item.kind,
      "inbox.action": verdict.action,
      "inbox.basis": verdict.basis,
      "inbox.judged": verdict.judged,
      "inbox.apply": input.apply,
      "inbox.ms": Date.now() - started,
    });
    out.push({
      id: item.id,
      kind: item.kind,
      question: item.question,
      createdAt: item.createdAt.toISOString(),
      ...verdict,
    });
  }
  return out;
}

let sweeping: Promise<unknown> | undefined;

/**
 * The worker's sweep, from the inbox pass: one Space after another, never two sweeps at once in
 * a process, never holding the pass back (it is started, not awaited).
 */
export function startInboxRecheckSweep(
  deps: RecheckDeps,
  spaces: ReadonlyArray<{ spaceId: string; userId: string }>,
  standingFor?: (space: { spaceId: string; userId: string }) => () => Promise<string>,
  /** Fork (FORK.md 1.63): one agent's own rules in that Space (1.62). */
  agentStandingFor?: (space: {
    spaceId: string;
    userId: string;
  }) => (botId: string) => Promise<string>,
): void {
  const config = deps.config ?? decisionsConfig();
  if (!config.inbox || config.inboxRecheck === false || sweeping) return;
  sweeping = (async () => {
    for (const space of spaces) {
      if (!(deps.slotFree ?? (() => judgeP2SlotFree()))()) break;
      const readStanding = standingFor?.(space) ?? deps.readStanding;
      const readAgentStanding = agentStandingFor?.(space) ?? deps.readAgentStanding;
      await recheckSpaceInbox(
        { ...deps, readStanding, readAgentStanding },
        { spaceId: space.spaceId, apply: true },
      ).catch((error) =>
        getLogger().warn("inbox.recheck_failed", {
          "space.id": space.spaceId,
          error: String(error),
        }),
      );
    }
  })().finally(() => {
    sweeping = undefined;
  });
}

/** Tests: wait for a sweep that was started. */
export async function inboxRecheckSweepSettled(): Promise<void> {
  await sweeping;
}
