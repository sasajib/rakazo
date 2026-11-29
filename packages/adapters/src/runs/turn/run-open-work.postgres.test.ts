import { randomUUID } from "node:crypto";
import type { BackgroundJob } from "@rakazo/adapter-kit";
import { ONCE_ROUTINE_CRON, OPEN_WORK_NONCE_PREFIX, routedItemNotes } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { appendEventInTransaction, createDb, createThreadMessage, runAsSystem } from "@rakazo/db";
import { createLogger, createTestSink, getLogger, installLogger } from "@rakazo/logging";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { startBackgroundHelper } from "../../tasks/background-helpers.js";
import { continuityConfig } from "../../tasks/continuity-config.js";
import {
  addScratchpadItemFromTool,
  completeScratchpadItemFromTool,
  updateScratchpadItemFromTool,
} from "../../tasks/scratchpad-tools.js";
import type { RunContext } from "../assembly/run-context.js";
import { loadRunOrigin } from "../lifecycle/run-origin.js";
import type { EndedRun } from "./run-open-work.js";
import {
  continueOpenWork,
  disarmOpenWorkInTransaction,
  followOpenWork,
  holdsFinishNotice,
  settleFinishNotice,
} from "./run-open-work.js";
import { continueUnfinishedTask } from "./run-unfinished-task.js";

const describePostgres =
  process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;

/** Fork (FORK.md 1.33, A3/A4): open work is continued, inside bounds; a stall is told once. */
describePostgres("open work continuation (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let db: ReturnType<typeof createDb>;
  const owners: string[] = [];
  const enqueued: BackgroundJob[] = [];
  const alerts: Array<{ title: string; body: string }> = [];
  const deps = () =>
    ({
      prisma,
      jobs: { enqueue: async (job: BackgroundJob) => void enqueued.push(job) },
      events: {
        notify: async () => undefined,
        publishChatAlert: async (_userId: string, alert: { title: string; body: string }) =>
          void alerts.push(alert),
      },
    }) as unknown as Parameters<typeof followOpenWork>[0];

  beforeAll(() => {
    db = createDb(process.env.DATABASE_URL!);
    prisma = db.prisma;
  });

  afterEach(() => vi.unstubAllEnvs());

  afterAll(async () => {
    if (!db) return;
    await runAsSystem("test cleanup", async () => {
      await prisma.organization.deleteMany({ where: { id: { in: owners } } });
      await prisma.user.deleteMany({ where: { id: { in: owners } } });
    });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  async function world() {
    const id = randomUUID();
    owners.push(id);
    return runAsSystem("test fixture", async () => {
      await prisma.user.create({
        data: { id, name: "Open work", email: `${id}@example.test`, emailVerified: true },
      });
      await prisma.organization.create({
        data: { id, name: "Open work", slug: id, createdAt: new Date() },
      });
      await prisma.space.create({
        data: { id, organizationId: id, name: "Open work", isDefault: true },
      });
      await prisma.member.create({
        data: { id, organizationId: id, userId: id, role: "owner", createdAt: new Date() },
      });
      const bot = await prisma.bot.create({
        data: { spaceId: id, userId: id, name: "Writer", color: "test-color" },
      });
      const thread = await prisma.thread.create({
        data: { spaceId: id, userId: id, botId: bot.id },
      });
      const asked = await createThreadMessage(prisma, {
        threadId: thread.id,
        role: "user",
        authorUserId: id,
        botId: bot.id,
        blocks: [{ kind: "text", text: "write all the parts" }],
      });
      return { spaceId: id, userId: id, botId: bot.id, threadId: thread.id, askedId: asked.id };
    });
  }
  type World = Awaited<ReturnType<typeof world>>;

  /** A run of the agent in the chat that just completed (or another state). */
  async function endedRun(
    w: World,
    data: Record<string, unknown> = {},
    startedMsAgo = 60_000,
  ): Promise<EndedRun> {
    return runAsSystem("run", async () => {
      const task = await prisma.task.create({
        data: {
          spaceId: w.spaceId,
          userId: w.userId,
          botId: w.botId,
          threadId: w.threadId,
          prompt: "go",
          status: "completed",
        },
      });
      return prisma.run.create({
        data: {
          spaceId: w.spaceId,
          userId: w.userId,
          botId: w.botId,
          threadId: w.threadId,
          taskId: task.id,
          status: "completed",
          trigger: "helper_result",
          startedAt: new Date(Date.now() - startedMsAgo),
          completedAt: new Date(),
          ...data,
        },
      });
    });
  }
  const userRun = (w: World) => endedRun(w, { trigger: "user", sourceMessageId: w.askedId });

  const scope = (w: World) => ({ spaceId: w.spaceId, botId: w.botId, userId: w.userId });
  async function addItem(w: World, title: string, status = "open") {
    const added = await runAsSystem("item", () =>
      addScratchpadItemFromTool({ prisma }, { ...scope(w), title, status, threadId: w.threadId }),
    );
    if (!added.item) throw new Error("item not added");
    return added.item.id;
  }
  /** Make every item of the chat older than the run that is about to be judged. */
  const ageItems = (w: World, msAgo = 3_600_000) =>
    runAsSystem(
      "age",
      () =>
        prisma.$executeRaw`UPDATE scratchpad_items SET "updatedAt" = ${new Date(Date.now() - msAgo)} WHERE "threadId" = ${w.threadId}`,
    );

  const follow = (
    _w: World,
    run: EndedRun,
    more: Partial<Parameters<typeof followOpenWork>[1]> = {},
  ) =>
    runAsSystem("follow", () =>
      followOpenWork(deps(), {
        run,
        botName: "Writer",
        replyText: "Parts one and two are written.",
        toolCallCount: 3,
        judge: async () => "none",
        ...more,
      }),
    );
  const continuationRun = (id: string) =>
    runAsSystem("read", () =>
      prisma.run.findUniqueOrThrow({ where: { id }, include: { task: true } }),
    );
  const notices = (w: World) =>
    runAsSystem("read", () =>
      prisma.message.findMany({ where: { threadId: w.threadId, role: "system" } }),
    );
  const state = (w: World) =>
    runAsSystem("read", () =>
      prisma.openWorkState.findUnique({
        where: { threadId_botId: { threadId: w.threadId, botId: w.botId } },
      }),
    );

  it("continues a result run that ends with items open: a follow-up run that names them", async () => {
    const w = await world();
    const first = await userRun(w);
    await addItem(w, "Write part three");
    await addItem(w, "Write part four");
    await addItem(w, "Wait for the cover picture", "parked");
    const ended = await endedRun(w, { delegatedFromRunId: null });
    enqueued.length = 0;
    const outcome = await follow(w, ended);
    expect(outcome.decision).toEqual({ action: "continue", basis: "items" });
    const next = await continuationRun(outcome.continuationRunId!);
    expect(next).toMatchObject({
      trigger: "follow_up",
      status: "queued",
      threadId: w.threadId,
      botId: w.botId,
      clientNonce: `${OPEN_WORK_NONCE_PREFIX}${ended.id}`,
      sourceMessageId: null,
    });
    expect(next.task.prompt).toContain("[continuation]");
    expect(next.task.prompt).toContain("Write part three");
    expect(next.task.prompt).toContain("Write part four");
    expect(next.task.prompt).not.toContain("cover picture");
    expect(enqueued.map((job) => JSON.stringify(job)).join()).toContain(next.id);
    expect(await state(w)).toMatchObject({ continuations: 1, lastContinuationRunId: next.id });
    // The same finished run is never continued twice.
    expect((await follow(w, ended)).continuationRunId).toBeUndefined();
    expect(first.id).not.toBe(next.id);
  });

  it("continues on a first-person promise when no item is kept, and asks the judge only when unclear", async () => {
    const w = await world();
    await userRun(w);
    const judge = vi.fn(async () => "promise" as const);
    const promised = await follow(w, await endedRun(w), {
      replyText: "Parts 1 to 5 are saved. I'm continuing with part 6.",
      judge,
    });
    expect(promised.decision).toEqual({ action: "continue", basis: "promise" });
    expect(judge).not.toHaveBeenCalled();
    const next = await continuationRun(promised.continuationRunId!);
    expect(next.task.prompt).toContain("I'm continuing with part 6.");

    const other = await world();
    await userRun(other);
    const unclear = await follow(other, await endedRun(other), {
      replyText: "The first part is ready. I'll have the rest in a while.",
      judge,
    });
    expect(judge).toHaveBeenCalledOnce();
    expect(unclear.decision).toEqual({ action: "continue", basis: "promise" });

    const done = await world();
    await userRun(done);
    expect(
      (await follow(done, await endedRun(done), { replyText: "All parts are written." })).decision,
    ).toEqual({ action: "none", reason: "no_open_work" });
  });

  // Fork (live test 1129a N3): the judge's verdict and duration are logged without the reply, and
  // a judge that never answers cannot keep the finished run from being settled.
  it("logs the judge's verdict and duration, and gives up on a judge that never answers", async () => {
    const sink = createTestSink();
    const previous = getLogger();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    try {
      const w = await world();
      await userRun(w);
      const ended = await endedRun(w);
      const reply = "The first part is ready. I'll have the rest in a while.";
      const judged = () =>
        sink.events.filter(
          (event) => event.message === "run.open_work_judged" && event["run.id"] === ended.id,
        );
      const asked = await follow(w, ended, { replyText: reply, judge: async () => "none" });
      expect(asked.decision).toEqual({ action: "none", reason: "no_open_work" });
      expect(judged()).toHaveLength(1);
      expect(judged()[0]).toMatchObject({
        "run.trigger": ended.trigger,
        "bot.id": w.botId,
        "thread.id": w.threadId,
        "open_work.verdict": "none",
        "open_work.judge_outcome": "answered",
      });
      expect(typeof judged()[0]?.["open_work.judge_ms"]).toBe("number");
      expect(JSON.stringify(judged()[0])).not.toMatch(/first part|in a while/);
      // A clear reply asks nobody and logs no verdict.
      const clear = await world();
      await userRun(clear);
      const clearRun = await endedRun(clear);
      await follow(clear, clearRun, { replyText: "All parts are written." });
      expect(
        sink.events.filter(
          (event) => event.message === "run.open_work_judged" && event["run.id"] === clearRun.id,
        ),
      ).toEqual([]);

      const slow = await world();
      await userRun(slow);
      const slowRun = await endedRun(slow);
      const started = Date.now();
      const stuck = await follow(slow, slowRun, {
        replyText: reply,
        judge: () => new Promise<"promise">(() => undefined),
        config: { ...continuityConfig({}), judgeTimeoutMs: 500 },
      });
      // 500 ms + the 1 s grace, then the safe default: not a promise, nothing started.
      expect(Date.now() - started).toBeLessThan(6_000);
      expect(stuck.decision).toEqual({ action: "none", reason: "no_open_work" });
      expect(
        sink.events.find(
          (event) => event.message === "run.open_work_judged" && event["run.id"] === slowRun.id,
        ),
      ).toMatchObject({
        "open_work.verdict": "none",
        "open_work.judge_outcome": "timeout",
        "open_work.judge_timeout_ms": 500,
      });
    } finally {
      installLogger(previous);
    }
  });

  // Fork (live test 1128f R4): after the last helper result the agent's final report restated
  // the work and `basis=promise` started a follow_up that only reported again.
  it("a result run's final report that restates the finished work starts nothing; the judge reads it", async () => {
    const w = await world();
    await userRun(w);
    const judge = vi.fn(async () => "none" as const);
    const report = await follow(w, await endedRun(w, { trigger: "helper_result" }), {
      replyText:
        "Helper 6 finished and wrote zzh/h-6.txt. I'm now writing the final summary: all six files zzh/h-1.txt to zzh/h-6.txt exist and hold their line.",
      toolCallCount: 0,
      judge,
    });
    expect(judge).toHaveBeenCalledOnce();
    expect(report.decision).toEqual({ action: "none", reason: "no_open_work" });
    expect(
      await runAsSystem("read", () =>
        prisma.run.count({
          where: { threadId: w.threadId, clientNonce: { startsWith: OPEN_WORK_NONCE_PREFIX } },
        }),
      ),
    ).toBe(0);
    // A closing first-person promise of more work still continues, without the judge.
    const other = await world();
    await userRun(other);
    const promiseJudge = vi.fn(async () => "none" as const);
    const promised = await follow(other, await endedRun(other, { trigger: "helper_result" }), {
      replyText: "Five of six files are written. I'll write part 6 once its helper returns.",
      judge: promiseJudge,
    });
    expect(promiseJudge).not.toHaveBeenCalled();
    expect(promised.decision).toEqual({ action: "continue", basis: "promise" });
  });

  describe("nothing is started while something else will wake the agent", () => {
    const wakers: Array<[string, (w: World, ended: EndedRun) => Promise<unknown>]> = [
      [
        "helpers",
        async (w) => {
          const card = await createThreadMessage(prisma, {
            threadId: w.threadId,
            role: "bot",
            botId: w.botId,
            blocks: [
              { kind: "subagent", agentId: "a", name: "part", task: "t", status: "running" },
            ],
          });
          const helperThread = await prisma.thread.create({
            data: { spaceId: w.spaceId, userId: w.userId, helperBotId: w.botId },
          });
          const task = await prisma.task.create({
            data: { ...scope(w), threadId: helperThread.id, prompt: "p", status: "running" },
          });
          await prisma.run.create({
            data: {
              ...scope(w),
              threadId: helperThread.id,
              taskId: task.id,
              status: "running",
              trigger: "helper",
              sourceMessageId: card.id,
            },
          });
        },
      ],
      [
        "queuedHelpers",
        async (w) => {
          const card = await createThreadMessage(prisma, {
            threadId: w.threadId,
            role: "bot",
            botId: w.botId,
            blocks: [
              { kind: "subagent", agentId: "q", name: "part", task: "t", status: "running" },
            ],
          });
          await prisma.queuedHelper.create({
            data: {
              ...scope(w),
              threadId: w.threadId,
              originRunId: "origin",
              cardMessageId: card.id,
              clientNonce: `n-${randomUUID()}`,
              helperThreadId: "ht",
              taskId: "t",
              sourceMessageIds: [],
            },
          });
        },
      ],
      [
        "runs",
        async (w) => {
          const task = await prisma.task.create({
            data: { ...scope(w), threadId: w.threadId, prompt: "p", status: "queued" },
          });
          await prisma.run.create({
            data: {
              ...scope(w),
              threadId: w.threadId,
              taskId: task.id,
              status: "queued",
              trigger: "helper_result",
            },
          });
        },
      ],
      [
        "jobs",
        async (w, ended) => {
          await prisma.shellJob.create({
            data: {
              id: randomUUID().replaceAll("-", ""),
              spaceId: w.spaceId,
              botId: w.botId,
              threadId: w.threadId,
              userId: w.userId,
              originRunId: ended.id,
              computerId: "computer",
              commandPreview: "make build",
              jobDir: "~/jobs/x",
              deadlineAt: new Date(Date.now() + 3_600_000),
            },
          });
        },
      ],
      [
        "schedules",
        async (w) => {
          await prisma.routine.create({
            data: {
              ...scope(w),
              threadId: w.threadId,
              name: "check back",
              prompt: "check the item",
              crons: [ONCE_ROUTINE_CRON],
              active: true,
              nextRunAt: new Date(Date.now() + 3_600_000),
            },
          });
        },
      ],
      [
        "cards",
        async (w) => {
          await createThreadMessage(prisma, {
            threadId: w.threadId,
            role: "bot",
            botId: w.botId,
            blocks: [{ kind: "ask", text: "Which title?", status: "pending" } as never],
          });
        },
      ],
    ];
    it.each(wakers)("%s", async (name, arrange) => {
      const w = await world();
      await userRun(w);
      await addItem(w, "Write part three");
      const ended = await endedRun(w);
      await runAsSystem("arrange", () => arrange(w, ended));
      const judge = vi.fn(async () => "promise" as const);
      const outcome = await follow(w, ended, {
        // A status report with a promise in it: still nothing, the agent is woken anyway.
        replyText: "Two of four are back. I'm continuing when the others report.",
        judge,
      });
      expect(outcome.decision).toEqual({ action: "none", reason: `will_wake:${name}` });
      expect(outcome.continuationRunId).toBeUndefined();
      expect(judge).not.toHaveBeenCalled();
    });
  });

  it("ends a chain that makes no progress, tells the owner once, and stays quiet until the list moves", async () => {
    const w = await world();
    await userRun(w);
    const itemId = await addItem(w, "Write part three");
    await addItem(w, "Write part four");
    await ageItems(w);
    const started = await follow(w, await endedRun(w));
    expect(started.decision.action).toBe("continue");
    // The continuation ran, called tools, and touched no item.
    await runAsSystem("ran", () =>
      prisma.run.update({
        where: { id: started.continuationRunId! },
        data: { status: "completed", startedAt: new Date(Date.now() - 30_000) },
      }),
    );
    const continuation = await continuationRun(started.continuationRunId!);
    alerts.length = 0;
    const stalled = await follow(w, continuation);
    expect(stalled.decision).toEqual({ action: "stalled", reason: "no_progress", openCount: 2 });
    const [notice, ...rest] = await notices(w);
    expect(rest).toHaveLength(0);
    expect(JSON.stringify(notice!.blocks)).toContain("Stalled: 2 items open: Write part three");
    expect(stalled.noticeMessageId).toBe(notice!.id);
    expect(await state(w)).toMatchObject({
      stalledReason: "no_progress",
      stalledRunId: continuation.id,
      openCount: 2,
      noticeMessageId: notice!.id,
    });
    if (alerts.length) expect(alerts[0]!.title).toBe("Writer stalled");
    // The same end is never reported twice.
    await follow(w, continuation);
    expect(await notices(w)).toHaveLength(1);
    // A later run that leaves the same list untouched starts nothing and says nothing.
    const later = await follow(w, await endedRun(w, {}, 1_000));
    expect(later.decision).toEqual({ action: "none", reason: "no_open_work" });
    expect(await notices(w)).toHaveLength(1);
    // The agent moves an item: the list is live again and the work is continued.
    const working = await endedRun(w, {}, 5_000);
    await runAsSystem("done", () =>
      completeScratchpadItemFromTool({ prisma }, { ...scope(w), itemId, threadId: w.threadId }),
    );
    const again = await follow(w, working);
    expect(again.decision).toEqual({ action: "continue", basis: "items" });
    expect((await state(w))!.stalledAt).toBeNull();
  });

  it("a chain kept only by promises ends when a continuation calls no tool, and that end is reported once", async () => {
    const w = await world();
    await userRun(w);
    const promising = { replyText: "Part 5 is saved. I'm continuing with part 6." };
    const started = await follow(w, await endedRun(w), promising);
    expect(started.decision).toEqual({ action: "continue", basis: "promise" });
    await runAsSystem("ran", () =>
      prisma.run.update({
        where: { id: started.continuationRunId! },
        data: { status: "completed", startedAt: new Date(Date.now() - 2_000) },
      }),
    );
    const continuation = await continuationRun(started.continuationRunId!);
    // It only promised again.
    const stalled = await follow(w, continuation, { ...promising, toolCallCount: 0 });
    expect(stalled.decision).toEqual({ action: "stalled", reason: "no_progress", openCount: 1 });
    const line = JSON.stringify((await notices(w))[0]!.blocks);
    expect(line).toContain("promised work not done:");
    expect(line).toContain("I'm continuing with part 6.");
    // The same finished run, judged again (a retry, a second worker): no second line.
    const again = await follow(w, continuation, { ...promising, toolCallCount: 0 });
    expect(again.decision.action).toBe("stalled");
    expect(again.noticeMessageId).toBeUndefined();
    expect(await notices(w)).toHaveLength(1);
    // Two workers judging at the same moment: the second read the state before the first wrote
    // its mark. The claim is per finished run, taken under the chat's lock.
    await runAsSystem("skew", () =>
      prisma.openWorkState.update({
        where: { threadId_botId: { threadId: w.threadId, botId: w.botId } },
        data: { stalledAt: null },
      }),
    );
    const raced = await follow(w, continuation, { ...promising, toolCallCount: 0 });
    expect(raced.noticeMessageId).toBeUndefined();
    expect(await notices(w)).toHaveLength(1);
  });

  it("goes on while each continuation closes an item, up to the limit for one task", async () => {
    vi.stubEnv("OPEN_WORK_MAX_CONTINUATIONS", "2");
    const w = await world();
    await userRun(w);
    const ids: string[] = [];
    for (const n of [1, 2, 3, 4]) ids.push(await addItem(w, `Write part ${n}`));
    let ended = await endedRun(w);
    for (const round of [0, 1]) {
      const outcome = await follow(w, ended, { config: continuityConfig() });
      expect(outcome.decision).toEqual({ action: "continue", basis: "items" });
      await runAsSystem("ran", () =>
        prisma.run.update({
          where: { id: outcome.continuationRunId! },
          data: { status: "completed", startedAt: new Date(Date.now() - 2_000) },
        }),
      );
      await runAsSystem("done", () =>
        completeScratchpadItemFromTool(
          { prisma },
          { ...scope(w), itemId: ids[round]!, threadId: w.threadId },
        ),
      );
      ended = await continuationRun(outcome.continuationRunId!);
    }
    const third = await follow(w, ended, { config: continuityConfig() });
    expect(third.decision).toEqual({ action: "stalled", reason: "limit", openCount: 2 });
    expect(JSON.stringify((await notices(w))[0]!.blocks)).toContain("reached the limit");
    // A new message of the person starts a new task: the count starts again.
    await userRun(w);
    const fresh = await endedRun(w, {}, 1_000);
    await runAsSystem("touch", () =>
      updateScratchpadItemFromTool({ prisma }, { ...scope(w), itemId: ids[2]!, notes: "next" }),
    );
    expect((await follow(w, fresh, { config: continuityConfig() })).decision.action).toBe(
      "continue",
    );
  });

  it("a job done one part per run sends one finished notification, at the end of the chain", async () => {
    const w = await world();
    await userRun(w);
    const ids: string[] = [];
    for (const n of [1, 2, 3]) ids.push(await addItem(w, `Write part ${n}`));
    await ageItems(w);
    const finished: string[] = [];
    const held: string[] = [];
    /** What the turn does after a run completed: hold the notification, ask the rule, settle. */
    const end = async (run: EndedRun) => {
      const send = holdsFinishNotice(run) ? async () => void finished.push(run.id) : undefined;
      if (!send) finished.push(run.id);
      const outcome = await follow(w, run);
      if ((await settleFinishNotice(run, outcome, send)) === "held") held.push(run.id);
      return outcome;
    };
    // The run that began the job closes part 1: it is not a continuation, its notice is its own.
    let ended = await endedRun(w, {}, 2_000);
    await runAsSystem("done", () =>
      completeScratchpadItemFromTool(
        { prisma },
        { ...scope(w), itemId: ids[0]!, threadId: w.threadId },
      ),
    );
    let outcome = await end(ended);
    expect(outcome.decision).toEqual({ action: "continue", basis: "items" });
    expect(finished).toEqual([ended.id]);
    const parts: string[] = [];
    for (const itemId of ids.slice(1)) {
      await runAsSystem("ran", () =>
        prisma.run.update({
          where: { id: outcome.continuationRunId! },
          data: { status: "completed", startedAt: new Date(Date.now() - 2_000) },
        }),
      );
      await runAsSystem("done", () =>
        completeScratchpadItemFromTool({ prisma }, { ...scope(w), itemId, threadId: w.threadId }),
      );
      ended = await continuationRun(outcome.continuationRunId!);
      parts.push(ended.id);
      outcome = await end(ended);
    }
    // Part 2 was followed by another continuation: no notification. Part 3 closed the last item:
    // the chain ends and the normal finished notification goes out, once.
    expect(outcome.decision).toEqual({ action: "none", reason: "no_open_work" });
    expect(held).toEqual([parts[0]]);
    expect(finished.slice(1)).toEqual([parts[1]]);
    expect(await notices(w)).toHaveLength(0);
  });

  it("a chain that stalls sends the stalled notice and no finished notification beside it", async () => {
    const w = await world();
    await userRun(w);
    await addItem(w, "Write part three");
    await ageItems(w);
    const started = await follow(w, await endedRun(w));
    await runAsSystem("ran", () =>
      prisma.run.update({
        where: { id: started.continuationRunId! },
        data: { status: "completed", startedAt: new Date(Date.now() - 30_000) },
      }),
    );
    const continuation = await continuationRun(started.continuationRunId!);
    expect(holdsFinishNotice(continuation)).toBe(true);
    const send = vi.fn(async () => undefined);
    const stalled = await follow(w, continuation);
    expect(stalled.decision.action).toBe("stalled");
    expect(await settleFinishNotice(continuation, stalled, send)).toBe("held");
    expect(send).not.toHaveBeenCalled();
    expect(await notices(w)).toHaveLength(1);
    // With the stalled notice switched off the end of the chain is still told, the normal way.
    vi.stubEnv("OPEN_WORK_STALLED_NOTICE", "0");
    const w2 = await world();
    await userRun(w2);
    await addItem(w2, "Write part four");
    await ageItems(w2);
    const begun = await follow(w2, await endedRun(w2), { config: continuityConfig() });
    await runAsSystem("ran", () =>
      prisma.run.update({
        where: { id: begun.continuationRunId! },
        data: { status: "completed", startedAt: new Date(Date.now() - 30_000) },
      }),
    );
    const quiet = await continuationRun(begun.continuationRunId!);
    const end = await follow(w2, quiet, { config: continuityConfig() });
    expect(end.decision.action).toBe("stalled");
    expect(await settleFinishNotice(quiet, end, send)).toBe("sent");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("tells the owner the agent is blocked when a continuation parks its work", async () => {
    const w = await world();
    await userRun(w);
    const itemId = await addItem(w, "Write part three");
    const started = await follow(w, await endedRun(w));
    await runAsSystem("ran", () =>
      prisma.run.update({
        where: { id: started.continuationRunId! },
        data: { status: "completed", startedAt: new Date(Date.now() - 2_000) },
      }),
    );
    await runAsSystem("park", () =>
      updateScratchpadItemFromTool(
        { prisma },
        { ...scope(w), itemId, status: "parked", notes: "the source file is missing" },
      ),
    );
    const blocked = await follow(w, await continuationRun(started.continuationRunId!), {
      replyText: "I cannot write part three: the source file is missing.",
    });
    expect(blocked.decision).toEqual({ action: "stalled", reason: "blocked", openCount: 1 });
    const text = JSON.stringify((await notices(w))[0]!.blocks);
    expect(text).toContain("Blocked: 1 item parked: Write part three");
    expect(text).toContain("the source file is missing");
  });

  it("follows no helper, no unfinished run, and nothing at all when switched off", async () => {
    const w = await world();
    await userRun(w);
    await addItem(w, "Write part three");
    expect((await follow(w, await endedRun(w, { trigger: "helper" }))).decision).toEqual({
      action: "none",
      reason: "trigger",
    });
    expect((await follow(w, await endedRun(w, { status: "failed" }))).decision).toEqual({
      action: "none",
      reason: "not_completed",
    });
    vi.stubEnv("OPEN_WORK_CONTINUATION", "0");
    expect((await follow(w, await endedRun(w), { config: continuityConfig() })).decision).toEqual({
      action: "none",
      reason: "disabled",
    });
  });

  it("OPEN_WORK_STALLED_NOTICE=0 ends the chain without a chat line", async () => {
    vi.stubEnv("OPEN_WORK_STALLED_NOTICE", "0");
    const w = await world();
    await userRun(w);
    await addItem(w, "Write part three");
    await ageItems(w);
    const started = await follow(w, await endedRun(w), { config: continuityConfig() });
    await runAsSystem("ran", () =>
      prisma.run.update({
        where: { id: started.continuationRunId! },
        data: { status: "completed", startedAt: new Date(Date.now() - 2_000) },
      }),
    );
    const stalled = await follow(w, await continuationRun(started.continuationRunId!), {
      toolCallCount: 0,
      config: continuityConfig(),
    });
    expect(stalled.decision.action).toBe("stalled");
    expect(await notices(w)).toHaveLength(0);
  });

  it("Stop means stop: the chat's open items start nothing until the agent moves one", async () => {
    const w = await world();
    await userRun(w);
    const itemId = await addItem(w, "Write part three");
    await ageItems(w);
    await runAsSystem("stop", () =>
      prisma.$transaction((tx) =>
        disarmOpenWorkInTransaction(tx, {
          spaceId: w.spaceId,
          threadId: w.threadId,
          botIds: [w.botId],
        }),
      ),
    );
    expect((await state(w))!.stalledReason).toBe("stopped");
    expect((await follow(w, await endedRun(w, {}, 1_000))).decision).toEqual({
      action: "none",
      reason: "no_open_work",
    });
    const working = await endedRun(w, {}, 5_000);
    await runAsSystem("touch", () =>
      updateScratchpadItemFromTool({ prisma }, { ...scope(w), itemId, notes: "asked again" }),
    );
    expect((await follow(w, working)).decision.action).toBe("continue");
  });

  // Fork (L5): the older rule ("announced work and used no tool", FORK.md 1.3) and this one are
  // one decision. What the turn does after a run completed, in its order (run-model-turn.ts).
  describe("one decision for a run that only announced its work", () => {
    const WORK = "create a voice agent for testing";
    const announcedReply = { replyText: "Got it. First I", toolCallCount: 0 };
    const afterRun = async (
      w: World,
      run: EndedRun,
      turn: { request: string; replyText: string; toolCallCount: number },
    ) => {
      const ctx = {
        deps: deps(),
        run,
        runId: run.id,
        bot: { id: w.botId, name: "Writer" },
        task: { prompt: turn.request },
        state: {
          reply: {
            assembled: turn.replyText,
            assistantTurnText: turn.replyText,
            toolCalls: Array.from({ length: turn.toolCallCount }, () => ({})),
          },
        },
      } as unknown as RunContext;
      await runAsSystem("after run", async () => {
        await continueUnfinishedTask(ctx);
        await continueOpenWork(ctx);
      });
    };
    const followUps = (w: World) =>
      runAsSystem("read", () =>
        prisma.run.findMany({
          where: { threadId: w.threadId, trigger: "follow_up" },
          include: { task: true },
          orderBy: { createdAt: "asc" },
        }),
      );

    it("continues it once, through this rule, with the older rule's brief", async () => {
      const w = await world();
      const ended = await userRun(w);
      await afterRun(w, ended, { request: WORK, ...announcedReply });
      const started = await followUps(w);
      expect(started).toHaveLength(1);
      expect(started[0]).toMatchObject({
        status: "queued",
        clientNonce: `${OPEN_WORK_NONCE_PREFIX}${ended.id}`,
        delegatedFromRunId: ended.id,
      });
      expect(started[0]!.task.prompt).toBe(
        `[continuation] Continue the task you were given and do it now: ${WORK}`,
      );
      expect(await state(w)).toMatchObject({ continuations: 1 });
      // The continuation announces again and does nothing: it is not continued, and nothing is
      // known to be open, so the owner gets no stalled line.
      await runAsSystem("done", () =>
        prisma.run.update({ where: { id: started[0]!.id }, data: { status: "completed" } }),
      );
      await afterRun(w, started[0] as unknown as EndedRun, {
        request: started[0]!.task.prompt,
        replyText: "On it.",
        toolCallCount: 0,
      });
      expect(await followUps(w)).toHaveLength(1);
      expect(await notices(w)).toHaveLength(0);
    });

    it("starts nothing for a run asked only to reply, and does not ask the judge", async () => {
      const w = await world();
      const judge = vi.fn(async () => "promise" as const);
      for (const replyText of [
        "ready",
        "I'll answer with that and nothing more: ready",
        "I'll answer with that and nothing more…",
      ]) {
        const ended = await userRun(w);
        const outcome = await follow(w, ended, {
          request: "Reply with the single word ready",
          replyText,
          toolCallCount: 0,
          judge,
        });
        expect(outcome.decision, replyText).toEqual({ action: "none", reason: "no_open_work" });
        await afterRun(w, ended, {
          request: "Reply with the single word ready",
          replyText,
          toolCallCount: 0,
        });
      }
      expect(judge).not.toHaveBeenCalled();
      expect(await followUps(w)).toHaveLength(0);
    });

    it("starts one run, for the open item, when both rules would have something to say", async () => {
      const w = await world();
      const ended = await userRun(w);
      await addItem(w, "Write part three");
      await ageItems(w);
      await afterRun(w, ended, { request: WORK, ...announcedReply });
      const started = await followUps(w);
      expect(started).toHaveLength(1);
      // The run knows what is open: before, the older rule started first with its bare brief
      // and this rule stood back because a run was already waiting.
      expect(started[0]!.task.prompt).toContain("Write part three");
      expect(started[0]!.clientNonce).toBe(`${OPEN_WORK_NONCE_PREFIX}${ended.id}`);
    });

    it("starts nothing when a card, a helper or another run will bring the agent back", async () => {
      const w = await world();
      const ended = await userRun(w);
      await endedRun(w, { status: "queued", trigger: "helper_result" });
      await afterRun(w, ended, { request: WORK, ...announcedReply });
      expect(await followUps(w)).toHaveLength(0);
    });

    it("starts nothing when the short reply asks the person", async () => {
      const w = await world();
      const ended = await userRun(w);
      await afterRun(w, ended, {
        request: WORK,
        replyText: "Which voice should it use?",
        toolCallCount: 0,
      });
      expect(await followUps(w)).toHaveLength(0);
    });

    it("OPEN_WORK_CONTINUATION=0: the older rule decides alone, and a reply still completes a reply", async () => {
      vi.stubEnv("OPEN_WORK_CONTINUATION", "0");
      const w = await world();
      await afterRun(w, await userRun(w), {
        request: "Reply with the single word ready",
        replyText: "ready",
        toolCallCount: 0,
      });
      expect(await followUps(w)).toHaveLength(0);
      const ended = await userRun(w);
      await afterRun(w, ended, { request: WORK, ...announcedReply });
      const started = await followUps(w);
      expect(started).toHaveLength(1);
      expect(started[0]!.clientNonce).toBeNull();
      expect(started[0]!.task.prompt).toContain(WORK);
    });

    it("CONTINUATION_ONE_PATH=0: both rules as they were", async () => {
      vi.stubEnv("CONTINUATION_ONE_PATH", "0");
      const w = await world();
      const ended = await userRun(w);
      await addItem(w, "Write part three");
      await ageItems(w);
      await afterRun(w, ended, {
        request: "Reply with the single word ready",
        replyText: "ready",
        toolCallCount: 0,
      });
      const started = await followUps(w);
      // The older rule fires on a reply-only request, with its bare brief, and this rule
      // stands back.
      expect(started).toHaveLength(1);
      expect(started[0]!.clientNonce).toBeNull();
      expect(started[0]!.task.prompt).not.toContain("Write part three");
    });
  });

  it("a continuation can start helpers: they answer to the conversation that began the job", async () => {
    const w = await world();
    const origin = await userRun(w);
    await addItem(w, "Write part three");
    // The run that ended is a result run two links from the conversation.
    const ended = await endedRun(w, { trigger: "user", sourceMessageId: w.askedId });
    const outcome = await follow(w, ended);
    const next = await continuationRun(outcome.continuationRunId!);
    expect(next.delegatedFromRunId).toBe(ended.id);
    await runAsSystem("running", () =>
      prisma.run.update({ where: { id: next.id }, data: { status: "running" } }),
    );
    const ctx = {
      deps: deps(),
      run: { ...next, status: "running" },
      runId: next.id,
      bot: { id: w.botId },
      thread: { id: w.threadId, groupId: null, botId: w.botId },
      secrets: [],
    } as unknown as RunContext;
    const answer = await runAsSystem("delegate", () =>
      startBackgroundHelper(ctx, {
        name: "part",
        task: "write part three",
        instructions: "",
        modelProvider: "",
        modelId: "",
        executionId: "call-1",
        effectKey: `effect-${randomUUID()}`,
      }),
    );
    expect(answer).toMatchObject({ ok: true });
    const helper = await runAsSystem("read", () =>
      prisma.run.findFirstOrThrow({ where: { botId: w.botId, trigger: "helper" } }),
    );
    expect(helper.delegatedFromRunId).toBe(ended.id);
    expect((await runAsSystem("read", () => loadRunOrigin(prisma, helper)))?.id).toBe(ended.id);
    expect(origin.id).not.toBe(ended.id);
  });

  it("an item added by the tool belongs to the chat it was added in", async () => {
    const w = await world();
    const id = await addItem(w, "Write part three");
    const row = await runAsSystem("read", () =>
      prisma.scratchpadItem.findUniqueOrThrow({ where: { id } }),
    );
    expect(row.threadId).toBe(w.threadId);
    // An item with no chat (made before, or in the app) is not a chat's open work.
    await runAsSystem("old", () =>
      addScratchpadItemFromTool({ prisma }, { ...scope(w), title: "old note" }),
    );
    await runAsSystem("park", () =>
      updateScratchpadItemFromTool({ prisma }, { ...scope(w), itemId: id, status: "parked" }),
    );
    await userRun(w);
    expect((await follow(w, await endedRun(w, {}, 1))).decision).toEqual({
      action: "none",
      reason: "no_open_work",
    });
  });

  // Fork (FORK.md 1.43, live test 1128e T1 / finding 1): "also include a summary file at the end"
  // was routed as an addition and kept as an open item; the job run took the message, wrote the
  // summary and said "Done", but never ticked the item it had not written, so a follow_up run
  // started only to say "the job is done" a second time.
  describe("an addition's open item is closed by the run that took it and did it", () => {
    /** The routed addition: the person's message, its steering row on the run, and the item. */
    async function routedAddition(w: World, runId: string) {
      return runAsSystem("addition", async () => {
        const message = await createThreadMessage(prisma, {
          threadId: w.threadId,
          role: "user",
          authorUserId: w.userId,
          botId: w.botId,
          blocks: [{ kind: "text", text: "also include a summary file at the end" }],
        });
        const steering = await prisma.steeringMessage.create({
          data: { messageId: message.id, botId: w.botId, userId: w.userId, runId },
        });
        const item = await prisma.scratchpadItem.create({
          data: {
            spaceId: w.spaceId,
            botId: w.botId,
            userId: w.userId,
            threadId: w.threadId,
            title: 'Added to "write 6 files": also include a summary file at the end',
            notes: routedItemNotes({ messageId: message.id, steeringId: steering.id }),
            status: "open",
          },
        });
        return { messageId: message.id, steeringId: steering.id, itemId: item.id };
      });
    }
    /** Events of the run, in order, `msAgo` apart, as the executor writes them. */
    async function runEvents(
      w: World,
      runId: string,
      events: Array<{ type: string; payload: object }>,
    ) {
      const base = Date.now() - 60_000;
      await runAsSystem("events", () =>
        prisma.$transaction(async (tx) => {
          let index = 0;
          for (const event of events) {
            const row = await appendEventInTransaction(tx, {
              spaceId: w.spaceId,
              threadId: w.threadId,
              botId: w.botId,
              runId,
              type: event.type as "agent.tool.called",
              payload: event.payload as never,
            });
            await tx.event.update({
              where: { id: row.id },
              data: { createdAt: new Date(base + index++ * 1_000) },
            });
          }
        }),
      );
    }
    const item = (id: string) =>
      runAsSystem("read", () => prisma.scratchpadItem.findUniqueOrThrow({ where: { id } }));
    const step = (n: number) => ({
      type: "agent.tool.called",
      payload: { name: "shell", executionId: `x:${n}` },
    });

    // Fork (FORK.md 1.45, audit H1): the run took the person's addition, then made one step for
    // OTHER work and replied about that. The earlier rule read "a step after the claim" as done.
    it("closes it only on evidence that the item itself was handled, never because a tool was called", async () => {
      const done = { handled: "done", reported: true, confidence: 0.9, progress: "" } as const;
      for (const [verdict, closes] of [
        [{ ...done, handled: "not_done", reported: false }, false],
        ["timeout", false],
        [{ ...done, confidence: 0.4 }, false],
        [done, true],
      ] as const) {
        const w = await world();
        const job = await userRun(w);
        const added = await routedAddition(w, job.id);
        await runEvents(w, job.id, [
          { type: "run.steering.claimed", payload: { steeringIds: [added.steeringId] } },
          step(1),
        ]);
        const evidence = vi.fn(async () => verdict);
        const outcome = await follow(w, job, {
          replyText: "The helper for the model test is running.",
          routedItemEvidenceJudge: evidence,
        });
        expect(evidence).toHaveBeenCalledWith({
          messageId: added.messageId,
          title: 'Added to "write 6 files": also include a summary file at the end',
        });
        expect((await item(added.itemId)).status).toBe(closes ? "done" : "open");
        // Left open, the run is continued for it: the item is made to be handled.
        expect(Boolean(outcome.continuationRunId)).toBe(!closes);
      }
    });

    it("WORK_ITEM_CLOSE_JUDGE=0, the earlier rule: closes it when the run took the message and worked after it (the live sequence)", async () => {
      vi.stubEnv("WORK_ITEM_CLOSE_JUDGE", "0");
      const w = await world();
      const job = await userRun(w);
      const added = await routedAddition(w, job.id);
      await runEvents(w, job.id, [
        step(1),
        step(2),
        { type: "run.steering.claimed", payload: { steeringIds: [added.steeringId] } },
        step(3),
      ]);
      enqueued.length = 0;
      const judge = vi.fn(async () => "open" as const);
      const outcome = await follow(w, job, {
        replyText: "Done: parts 1-6 and zza/summary.txt are written.",
        routedItemJudge: judge,
      });
      expect(outcome.continuationRunId).toBeUndefined();
      expect(outcome.decision.action).toBe("none");
      expect((await item(added.itemId)).status).toBe("done");
      expect(judge).not.toHaveBeenCalled();
      expect(enqueued).toHaveLength(0);
    });

    it("WORK_ITEM_CLOSE_JUDGE=0: asks the judge when the run did no step after taking it; only a settled reply closes it", async () => {
      for (const [verdict, closes] of [
        ["settled", true],
        ["open", false],
        ["unknown", false],
      ] as const) {
        vi.stubEnv("WORK_ITEM_CLOSE_JUDGE", "0");
        const w = await world();
        const job = await userRun(w);
        const added = await routedAddition(w, job.id);
        await runEvents(w, job.id, [
          step(1),
          { type: "run.steering.claimed", payload: { steeringIds: [added.steeringId] } },
        ]);
        const judge = vi.fn(async () => verdict);
        const outcome = await follow(w, job, {
          replyText: "Done. The summary is in the reply above.",
          routedItemJudge: judge,
        });
        expect(judge).toHaveBeenCalledTimes(1);
        expect((await item(added.itemId)).status).toBe(closes ? "done" : "open");
        expect(Boolean(outcome.continuationRunId)).toBe(!closes);
      }
    });

    it("WORK_ITEM_CLOSE_JUDGE=0: leaves it open when this run never took the message, or promises the rest", async () => {
      vi.stubEnv("WORK_ITEM_CLOSE_JUDGE", "0");
      const w = await world();
      const job = await userRun(w);
      const added = await routedAddition(w, job.id);
      await runEvents(w, job.id, [step(1), step(2)]);
      const outcome = await follow(w, job, { routedItemJudge: async () => "settled" });
      expect((await item(added.itemId)).status).toBe("open");
      expect(outcome.decision).toEqual({ action: "continue", basis: "items" });

      const v = await world();
      const run = await userRun(v);
      const promised = await routedAddition(v, run.id);
      await runEvents(v, run.id, [
        { type: "run.steering.claimed", payload: { steeringIds: [promised.steeringId] } },
        step(1),
      ]);
      const judge = vi.fn(async () => "open" as const);
      await follow(v, run, {
        replyText: "Parts 1-6 are written. Next I will write the summary file.",
        routedItemJudge: judge,
      });
      expect(judge).toHaveBeenCalledTimes(1);
      expect((await item(promised.itemId)).status).toBe("open");
    });

    it("MESSAGE_ROUTING_ITEM_CLOSE=0 leaves the item for the agent, as before", async () => {
      vi.stubEnv("MESSAGE_ROUTING_ITEM_CLOSE", "0");
      const w = await world();
      const job = await userRun(w);
      const added = await routedAddition(w, job.id);
      await runEvents(w, job.id, [
        { type: "run.steering.claimed", payload: { steeringIds: [added.steeringId] } },
        step(1),
      ]);
      const outcome = await follow(w, job, { routedItemJudge: async () => "settled" });
      expect((await item(added.itemId)).status).toBe("open");
      expect(outcome.decision).toEqual({ action: "continue", basis: "items" });
    });
  });
});
