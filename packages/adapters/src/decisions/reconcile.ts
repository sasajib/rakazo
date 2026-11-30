/**
 * Fork (FORK.md 1.46): the worker's pass over the owners' inboxes, and the digest.
 *
 * At most once a minute, for every Space with work in the last day or something waiting:
 *   1. new cards are tracked and every open item is brought in line with its cards (a card
 *      answered in the chat closes its item; a card whose run ended is retired);
 *   2. proposals past their deadline take their recommended default;
 *   3. at the digest times of the owner's day (`PUSH_DIGEST_TIMES`, default 09:00 and 18:00 in
 *      his timezone) one notification says what waits on him, what was decided for him and what
 *      finished without ringing the phone.
 * The pass is the reconciler's housekeeping: it runs beside the scans and never holds them back.
 */
import type { JobPublisher, MemoryStore, NotificationProvider } from "@rakazo/adapter-kit";
import { compareInboxItems } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { readAgentStanding } from "../memory/agent-standing.js";
import type { ExecutorDeps } from "../runs/executor/executor-deps.js";
import { notifyRun } from "../runs/lifecycle/run-notifications.js";
import type { DecisionsConfig } from "./config.js";
import { decisionsConfig } from "./config.js";
import { DEFAULTED_NONCE_PREFIX, startPlatformContinuation } from "./continuation.js";
import type { InboxAnswerHooks } from "./inbox.js";
import { applyDueDefaults, reconcileSpaceInbox } from "./inbox.js";
import { openMemoryCheckBatch } from "./memory-check.js";
import { startInboxRecheckSweep } from "./recheck.js";
import { readStandingOrders } from "./reversal.js";
import { createDecisionStore } from "./store.js";

export interface OwnerInboxReconcilerDeps {
  prisma: PrismaClient;
  events: ThreadEvents;
  jobs: JobPublisher;
  notifications?: NotificationProvider | undefined;
  /** Fork (FORK.md 1.54): his standing orders, for the decision judge of the re-check sweep. */
  memory?: MemoryStore | undefined;
  now?: (() => Date) | undefined;
  config?: DecisionsConfig | undefined;
}

const PASS_INTERVAL_MS = 60_000;
/** A digest missed by more than this (the worker was down) is skipped, not sent late. */
const DIGEST_WINDOW_MS = 3 * 3_600_000;

/** The owner's local date and time, as "YYYY-MM-DD" and "HH:MM". Falls back to UTC. */
export function localClock(now: Date, timezone: string | null | undefined) {
  const format = (zone: string) => {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(now);
    const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "00";
    return {
      day: `${part("year")}-${part("month")}-${part("day")}`,
      time: `${part("hour")}:${part("minute")}`,
    };
  };
  try {
    return format(timezone || "UTC");
  } catch {
    return format("UTC");
  }
}

/**
 * The digest slot that is due now, as "day time" in the owner's zone, or undefined: the latest
 * of the day's times that has passed, and passed no more than the window ago.
 */
export function dueDigestSlot(
  now: Date,
  timezone: string | null | undefined,
  times: readonly string[],
): string | undefined {
  const clock = localClock(now, timezone);
  const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
  const passed = times
    .filter((time) => minutes(time) <= minutes(clock.time))
    .sort()
    .at(-1);
  if (!passed) return undefined;
  if ((minutes(clock.time) - minutes(passed)) * 60_000 > DIGEST_WINDOW_MS) return undefined;
  return `${clock.day} ${passed}`;
}

/** One line for the phone: what waits, what was decided, what finished. Empty = nothing to say. */
export function digestBody(input: {
  waiting: readonly string[];
  decided: number;
  defaulted: number;
  finished: ReadonlyArray<{ name: string; count: number }>;
}): { title: string; body: string } | undefined {
  const parts: string[] = [];
  if (input.waiting.length)
    parts.push(
      `${input.waiting.length} waiting on you: ${input.waiting
        .slice(0, 3)
        .map((title) => `"${title.slice(0, 60)}"`)
        .join(", ")}${input.waiting.length > 3 ? ", …" : ""}`,
    );
  if (input.decided) parts.push(`${input.decided} decided for you`);
  if (input.defaulted) parts.push(`${input.defaulted} took their default`);
  const finished = input.finished.reduce((sum, entry) => sum + entry.count, 0);
  if (finished)
    parts.push(
      `${finished} finished quietly (${input.finished
        .slice(0, 4)
        .map((entry) => `${entry.name} ${entry.count}`)
        .join(", ")})`,
    );
  if (!parts.length) return undefined;
  return {
    title: input.waiting.length
      ? `Waiting on you (${input.waiting.length})`
      : "Since you last looked",
    body: parts.join(" · "),
  };
}

async function memoryBatch(
  deps: OwnerInboxReconcilerDeps,
  space: { spaceId: string; userId: string },
  now: Date,
  config: DecisionsConfig,
): Promise<void> {
  if (config.memoryCheckMode !== "inbox") return;
  const user = await deps.prisma.user.findUnique({
    where: { id: space.userId },
    select: { timezone: true },
  });
  const clock = localClock(now, user?.timezone);
  const first = [...config.digestTimes].sort()[0];
  if (first && clock.time < first) return;
  await openMemoryCheckBatch({ prisma: deps.prisma, config, now: () => now }, space, clock.day);
}

async function sendDigest(
  deps: OwnerInboxReconcilerDeps,
  space: { spaceId: string; userId: string },
  now: Date,
  config: DecisionsConfig,
): Promise<boolean> {
  if (!config.pushPolicy || !config.digestTimes.length) return false;
  const store = createDecisionStore(deps.prisma);
  const user = await deps.prisma.user.findUnique({
    where: { id: space.userId },
    select: { timezone: true },
  });
  const slot = dueDigestSlot(now, user?.timezone, config.digestTimes);
  if (!slot) return false;
  if (!(await store.claimDigestSlot(space.spaceId, slot))) return false;
  const [entries, open] = await Promise.all([
    store.pendingDigestEntries(space.spaceId),
    store.listItems(space.spaceId, { state: "open", limit: 200 }),
  ]);
  const waiting = open
    .filter((item) => !item.snoozedUntil || item.snoozedUntil <= now)
    .map((item) => ({
      ...item,
      createdAt: item.createdAt.toISOString(),
    }))
    .sort(compareInboxItems);
  const botIds = [
    ...new Set([
      ...waiting.flatMap((item) => item.askers.map((asker) => asker.botId)),
      ...entries.flatMap((entry) => (entry.botId ? [entry.botId] : [])),
    ]),
  ];
  const bots = botIds.length
    ? await deps.prisma.bot.findMany({
        where: { id: { in: botIds }, spaceId: space.spaceId },
        select: { id: true, name: true, notifyOnFinish: true },
      })
    : [];
  const botOf = new Map(bots.map((bot) => [bot.id, bot]));
  const finishedBy = new Map<string, number>();
  for (const entry of entries) {
    if (entry.kind !== "finished") continue;
    const name = (entry.botId && botOf.get(entry.botId)?.name) || "Agent";
    finishedBy.set(name, (finishedBy.get(name) ?? 0) + 1);
  }
  const text = digestBody({
    waiting: waiting.map((item) => item.title),
    decided: entries.filter((entry) => entry.kind === "decided").length,
    defaulted: entries.filter((entry) => entry.kind === "defaulted").length,
    finished: [...finishedBy]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count),
  });
  await store.markDigestSent(
    space.spaceId,
    entries.map((entry) => entry.id),
  );
  if (!text) return false;
  // The notification opens a chat: the one of what waits most, else of the latest quiet finish.
  // A chat whose agent does not notify (a test agent) never carries it.
  const target =
    waiting
      .flatMap((item) => item.askers)
      .find((asker) => botOf.get(asker.botId)?.notifyOnFinish) ??
    [...entries]
      .reverse()
      .flatMap((entry) =>
        entry.botId && entry.threadId ? [{ botId: entry.botId, threadId: entry.threadId }] : [],
      )
      .find((entry) => botOf.get(entry.botId)?.notifyOnFinish);
  if (!target) return false;
  await notifyRun(
    deps as unknown as ExecutorDeps,
    {
      spaceId: space.spaceId,
      userId: space.userId,
      botId: target.botId,
      threadId: target.threadId,
      // Not a run a person is waiting on: an identical digest twice is a repeat (1.41).
      trigger: "routine",
    },
    {
      kind: waiting.length ? "help" : "completion",
      title: text.title,
      body: text.body,
      botId: target.botId,
      threadId: target.threadId,
    },
  );
  getLogger().info("push.digest_sent", {
    "space.id": space.spaceId,
    "digest.slot": slot,
    "digest.waiting": waiting.length,
    "digest.entries": entries.length,
  });
  return true;
}

/** How a default reaches an agent that asked in prose: the platform starts it again. */
function defaultHooks(deps: OwnerInboxReconcilerDeps): InboxAnswerHooks {
  return {
    async prose(asker, text, item) {
      if (!asker.runId) return;
      const run = await deps.prisma.run.findFirst({
        where: { id: asker.runId, spaceId: item.spaceId },
        select: {
          id: true,
          spaceId: true,
          botId: true,
          threadId: true,
          userId: true,
          trigger: true,
          delegatedFromRunId: true,
          sourceMessageId: true,
        },
      });
      if (!run) return;
      await startPlatformContinuation(deps, run, {
        nonce: `${DEFAULTED_NONCE_PREFIX}${item.id}:${asker.botId}`,
        lines: [
          `You asked the owner: "${item.question.slice(0, 400)}"`,
          `He did not answer by the deadline, so your recommended default applies: ${text}. It is logged where he can reverse it.`,
          "Continue the work with that choice.",
        ],
      });
    },
  };
}

/** The reconciler's housekeeping entry. Never throws. */
export function createOwnerInboxReconciler(deps: OwnerInboxReconcilerDeps): () => Promise<void> {
  let lastPass = 0;
  const pass = async () => {
    const config = deps.config ?? decisionsConfig();
    const now = deps.now?.() ?? new Date();
    const store = createDecisionStore(deps.prisma);
    const inbox = { prisma: deps.prisma, events: deps.events, jobs: deps.jobs, config };
    const hooks = defaultHooks(deps);
    const spaces = new Map<string, { spaceId: string; userId: string }>();
    try {
      for (const space of await store.activeSpaces()) spaces.set(space.spaceId, space);
      const recent = await deps.prisma.run.findMany({
        where: { updatedAt: { gt: new Date(now.getTime() - 86_400_000) } },
        distinct: ["spaceId"],
        select: { spaceId: true, userId: true },
        take: 200,
      });
      for (const run of recent)
        if (!spaces.has(run.spaceId))
          spaces.set(run.spaceId, { spaceId: run.spaceId, userId: run.userId });
    } catch (error) {
      getLogger().error("inbox.reconcile_spaces", error);
      return;
    }
    for (const space of spaces.values()) {
      await reconcileSpaceInbox(inbox, space, hooks).catch((error) =>
        getLogger().error("inbox.reconcile_failed", error),
      );
    }
    await applyDueDefaults(inbox, hooks).catch((error) =>
      getLogger().error("inbox.defaults_failed", error),
    );
    // Fork (FORK.md 1.54): open items read again against what happened after them. Started, not
    // awaited: it waits for free judge slots and must never hold this pass back.
    const memory = deps.memory;
    const recheckContext = (space: { spaceId: string; userId: string }) => ({
      operationId: "inbox.recheck",
      traceId: space.spaceId,
      spaceId: space.spaceId,
      userId: space.userId,
      signal: new AbortController().signal,
    });
    startInboxRecheckSweep(
      inbox,
      [...spaces.values()],
      memory ? (space) => () => readStandingOrders(memory, recheckContext(space)) : undefined,
      // Fork (FORK.md 1.63): the asking agent's own rules (1.62) for its own items.
      memory
        ? (space) => async (botId) =>
            (await readAgentStanding(memory as never, recheckContext(space), botId)).content
        : undefined,
    );
    for (const space of spaces.values()) {
      // The day's memory check (D4): one batched item, opened from the first digest time on so
      // the morning digest names it.
      await memoryBatch(deps, space, now, config).catch((error) =>
        getLogger().error("memory.check_batch_failed", error),
      );
      await sendDigest(deps, space, now, config).catch((error) =>
        getLogger().error("push.digest_failed", error),
      );
    }
  };
  return async () => {
    if (!(deps.config ?? decisionsConfig()).inbox) return;
    const now = (deps.now?.() ?? new Date()).getTime();
    if (now - lastPass < PASS_INTERVAL_MS) return;
    lastPass = now;
    // Across Spaces by nature: every query below names the Space it reads or writes.
    await runAsSystem("owner inbox reconciliation", pass);
  };
}
