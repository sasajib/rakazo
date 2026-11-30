import { randomUUID } from "node:crypto";
import type { WorkEndingAnswer, WorkIntakeAnswer, WorkJudgeFailure } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { appendEventInTransaction, createDb, createThreadMessage, runAsSystem } from "@rakazo/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { closeAddressedRoutedItems } from "../runs/turn/run-open-work.js";
import { workLedgerConfig } from "./config.js";
import {
  attachWorkstream,
  forgetWorkEndingVerdicts,
  GENERAL_WORKSTREAM_TITLE,
  noteDelegation,
  noteRunEnded,
  recordWorkFromMessage,
  resetParkNotices,
  shortlistWorkstreams,
} from "./ledger.js";
import { ownerAttentionItems } from "./links.js";
import {
  backfillWork,
  listWork,
  listWorkstreams,
  updateWork,
  updateWorkstream,
  workSummary,
} from "./service.js";
import { runWorkLedgerPass } from "./stall-watch.js";

const describePostgres =
  process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;

const task = (title: string, extra: Partial<WorkIntakeAnswer> = {}): WorkIntakeAnswer => ({
  kind: "task",
  confidence: 0.9,
  title,
  workstream: null,
  workstreamConfidence: 0,
  workstreamTitle: "",
  ...extra,
});
const ended = (extra: Partial<WorkEndingAnswer> = {}): WorkEndingAnswer => ({
  handled: "done",
  reported: true,
  confidence: 0.9,
  progress: "done and reported",
  ...extra,
});

/** Fork (FORK.md 1.45): the work ledger against a real database. */
describePostgres("work ledger (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let db: ReturnType<typeof createDb>;
  const owners: string[] = [];
  const config = { ...workLedgerConfig({}), stallMs: 30 * 60_000, nudgesMax: 1, nowCap: 5 };
  const system = <T>(fn: () => Promise<T>) => runAsSystem("work ledger test", fn);

  beforeAll(() => {
    db = createDb(process.env.DATABASE_URL!);
    prisma = db.prisma;
  });
  beforeEach(() => forgetWorkEndingVerdicts());
  afterAll(async () => {
    if (!db) return;
    await system(async () => {
      await prisma.organization.deleteMany({ where: { id: { in: owners } } });
      await prisma.user.deleteMany({ where: { id: { in: owners } } });
    });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  async function world() {
    const id = randomUUID();
    owners.push(id);
    return system(async () => {
      await prisma.user.create({
        data: { id, name: "Owner", email: `${id}@example.test`, emailVerified: true },
      });
      await prisma.organization.create({
        data: { id, name: "W", slug: id, createdAt: new Date() },
      });
      await prisma.space.create({ data: { id, organizationId: id, name: "W", isDefault: true } });
      await prisma.member.create({
        data: { id, organizationId: id, userId: id, role: "owner", createdAt: new Date() },
      });
      const bot = await prisma.bot.create({
        data: { spaceId: id, userId: id, name: "Chief", color: "test-color" },
      });
      const thread = await prisma.thread.create({
        data: { spaceId: id, userId: id, botId: bot.id },
      });
      return { spaceId: id, userId: id, botId: bot.id, threadId: thread.id };
    });
  }
  type World = Awaited<ReturnType<typeof world>>;

  const say = (w: World, text: string, role: "user" | "bot" = "user", runId?: string) =>
    system(() =>
      createThreadMessage(prisma, {
        threadId: w.threadId,
        role,
        botId: w.botId,
        ...(role === "user" ? { authorUserId: w.userId } : { runId }),
        blocks: [{ kind: "text", text }],
      }),
    );
  const run = (
    w: World,
    data: {
      status: string;
      trigger: string;
      sourceMessageId?: string;
      completedAt?: Date;
      error?: string;
    },
  ) =>
    system(async () => {
      const row = await prisma.task.create({
        data: { ...w, prompt: "work", status: "queued" },
      });
      return prisma.run.create({ data: { ...w, taskId: row.id, startedAt: new Date(), ...data } });
    });
  const step = (w: World, runId: string, name: string) =>
    system(() =>
      prisma.$transaction((tx) =>
        appendEventInTransaction(tx, {
          spaceId: w.spaceId,
          threadId: w.threadId,
          botId: w.botId,
          runId,
          type: "agent.tool.called",
          payload: { name, executionId: randomUUID() },
        }),
      ),
    );
  const deps = (
    intake:
      | WorkIntakeAnswer
      | WorkJudgeFailure
      | ((input: string) => WorkIntakeAnswer | WorkJudgeFailure),
    ending:
      | WorkEndingAnswer
      | WorkJudgeFailure
      | ((input: string) => WorkEndingAnswer | WorkJudgeFailure) = "off",
    extra: Partial<typeof config> = {},
  ) => ({
    prisma,
    embedder: null,
    config: { ...config, ...extra },
    intakeJudge: async (input: string) => ({
      answer: typeof intake === "function" ? intake(input) : intake,
      ms: 1,
    }),
    endingJudge: async (input: string) => ({
      answer: typeof ending === "function" ? ending(input) : ending,
      ms: 1,
    }),
  });
  const give = async (w: World, text: string, d: ReturnType<typeof deps>, extra: object = {}) => {
    const message = await say(w, text);
    const outcome = await system(() =>
      recordWorkFromMessage(d, { ...w, messageId: message.id, text, ...extra }),
    );
    return { message, outcome };
  };
  const item = (messageId: string) =>
    system(() => prisma.workItem.findUnique({ where: { sourceMessageId: messageId } }));

  // FORK.md 1.56 (live 1129e D13): he edited the queued task before its (late) intake judge
  // answered; the item is written with his new words, not the judge's title of the first ones.
  it("live D13: an intake written after a queue edit takes the edited words", async () => {
    const w = await world();
    const text = "Write zq-a.txt with line aa via shell";
    const message = await say(w, text);
    const queued = await run(w, { status: "queued", trigger: "user", sourceMessageId: message.id });
    await system(async () => {
      await prisma.task.update({
        where: { id: queued.taskId },
        data: { prompt: "Write zq-a-edited.txt with line bb via shell" },
      });
      await prisma.message.update({ where: { id: message.id }, data: { queueState: "edited" } });
    });
    await system(() =>
      recordWorkFromMessage(deps(task("Write zq-a.txt with line aa via shell")), {
        ...w,
        messageId: message.id,
        text,
        runIds: [queued.id],
      }),
    );
    const row = await item(message.id);
    expect(row?.title).toContain("zq-a-edited.txt");
    expect(row?.runId).toBe(queued.id);
    // Not edited: the judge's title stands.
    const plain = await give(w, "Write zq-c.txt", deps(task("Write the zq-c file")));
    expect((await item(plain.message.id))?.title).toBe("Write the zq-c file");

    // N9: a card the run asked before its item was written is linked to the item.
    const asked = await say(w, "Pick a colour for the logo");
    const asking = await run(w, {
      status: "waiting_input",
      trigger: "user",
      sourceMessageId: asked.id,
    });
    const card = await system(async () => {
      const rows = await prisma.$queryRaw<Array<{ id: string }>>`
        INSERT INTO "owner_inbox_items" ("id", "spaceId", "userId", "kind", "blockKind", "title",
          "question", "rule", "askers", "createdAt", "updatedAt")
        VALUES (${randomUUID()}, ${w.spaceId}, ${w.userId}, 'ask', 'ask', 't', 'Which colour?',
          'must_ask', jsonb_build_array(jsonb_build_object('botId', ${w.botId}::text,
          'threadId', ${w.threadId}::text, 'runId', ${asking.id}::text, 'state', 'waiting')),
          now(), now())
        RETURNING "id"`;
      return rows[0]!.id;
    });
    await system(() =>
      recordWorkFromMessage(deps(task("Pick the logo colour")), {
        ...w,
        messageId: asked.id,
        text: "Pick a colour for the logo",
        runIds: [asking.id],
      }),
    );
    const linkedItem = await item(asked.id);
    const linked = await system(
      () => prisma.$queryRaw<Array<{ workItemId: string | null }>>`
        SELECT "workItemId" FROM "owner_inbox_items" WHERE "id" = ${card}`,
    );
    expect(linked[0]?.workItemId).toBe(linkedItem?.id);
    expect(linkedItem?.inboxItemId).toBe(card);
  });

  it("keeps an item for a task, with a title and a workstream; nothing for chat; once per message", async () => {
    const w = await world();
    const first = await give(
      w,
      "please add llms.txt to the site",
      deps(task("Add llms.txt to the site")),
    );
    expect(first.outcome).toMatchObject({ tracked: true, created: true, basis: "judge" });
    const row = await item(first.message.id);
    expect(row).toMatchObject({
      title: "Add llms.txt to the site",
      state: "working",
      kind: "new_task",
      ownerBotId: w.botId,
      threadId: w.threadId,
    });
    const stream = await system(() =>
      prisma.workstream.findUniqueOrThrow({ where: { id: row!.workstreamId! } }),
    );
    expect(stream).toMatchObject({ state: "now", ownerBotId: w.botId });
    const again = await system(() =>
      recordWorkFromMessage(deps(task("x")), { ...w, messageId: first.message.id, text: "again" }),
    );
    expect(again).toMatchObject({ tracked: true, created: false });
    const chat = await give(w, "thanks!", deps(task("", { kind: "chat" })));
    expect(chat.outcome.tracked).toBe(false);
    expect(await item(chat.message.id)).toBeNull();
    // A certain answer to a card (a tap, a listed option) is never work.
    const answer = await give(w, "Berlin", deps(task("Berlin")), {
      route: {
        intent: "answer",
        basis: "question_option",
        addsRequirement: false,
        targetRunId: null,
        startedRunIds: [],
      },
    });
    expect(answer.outcome.tracked).toBe(false);
  });

  it("a fallback-routed message read as work is tracked and becomes the agent's open item (audit H1 a)", async () => {
    const w = await world();
    const waiting = await run(w, { status: "waiting_input", trigger: "user" });
    const { message } = await give(
      w,
      "did you add the AEO skills? must not be ignored",
      deps(task("Add AEO skills")),
      {
        route: {
          intent: "addition",
          basis: "judge_timeout",
          addsRequirement: false,
          targetRunId: waiting.id,
          startedRunIds: [],
        },
      },
    );
    const row = await item(message.id);
    expect(row).toMatchObject({ state: "open", kind: "addition", runId: waiting.id });
    const note = await system(() =>
      prisma.scratchpadItem.findUniqueOrThrow({ where: { id: row!.scratchpadItemId! } }),
    );
    expect(note).toMatchObject({ status: "open", threadId: w.threadId, botId: w.botId });
    expect(note.notes).toContain(`[routed message=${message.id} `);
    // With the switch off the message is still tracked, without the open item.
    const off = await give(
      w,
      "and for the developer too",
      deps(task("AEO skill for developer"), "off", { fallbackOpenItem: false }),
      {
        route: {
          intent: "addition",
          basis: "judge_low_confidence",
          addsRequirement: false,
          targetRunId: waiting.id,
          startedRunIds: [],
        },
      },
    );
    expect((await item(off.message.id))?.scratchpadItemId).toBeNull();
  });

  it("a judge that does not answer keeps the message; the pass asks again and forgets chat", async () => {
    const w = await world();
    const kept = await give(w, "add me as content writer", deps("timeout"));
    const noise = await give(w, "ok thanks", deps("error"));
    expect(await item(kept.message.id)).toMatchObject({
      judgeBasis: "unjudged",
      workstreamId: null,
    });
    expect(await item(noise.message.id)).toMatchObject({ judgeBasis: "unjudged" });
    const stats = await system(() =>
      runWorkLedgerPass(
        deps((input) =>
          input.includes("ok thanks")
            ? task("", { kind: "chat" })
            : task("Add him as content writer"),
        ),
        w.spaceId,
      ),
    );
    expect(stats.rejudged).toBe(2);
    expect(await item(noise.message.id)).toBeNull();
    const row = await item(kept.message.id);
    expect(row).toMatchObject({ judgeBasis: "judge", title: "Add him as content writer" });
    expect(row!.workstreamId).toBeTruthy();
  });

  it("an item closes only on evidence that it was handled; done_told needs the reply to report it", async () => {
    const w = await world();
    const { message } = await give(w, "write the terms page", deps(task("Write the terms page")));
    const first = await run(w, {
      status: "completed",
      trigger: "user",
      sourceMessageId: message.id,
      completedAt: new Date(),
    });
    await step(w, first.id, "start_helper");
    await say(w, "I started the Jev test.", "bot", first.id);
    // The audit's case: the run made a tool call for other work and its reply is about that.
    let moved = await system(() =>
      noteRunEnded(deps(task("x"), ended({ handled: "not_done", reported: false })), first, {
        status: "completed",
      }),
    );
    expect(moved).toEqual([{ id: (await item(message.id))!.id, state: "open" }]);
    // No answer from the judge: never done.
    forgetWorkEndingVerdicts();
    moved = await system(() =>
      noteRunEnded(deps(task("x"), "timeout"), first, { status: "completed" }),
    );
    expect((await item(message.id))!.state).toBe("open");
    // The next run in the chat did it but its reply does not say so.
    const second = await run(w, {
      status: "completed",
      trigger: "follow_up",
      completedAt: new Date(),
    });
    await say(w, "Deployed.", "bot", second.id);
    await system(() =>
      noteRunEnded(deps(task("x"), ended({ reported: false })), second, { status: "completed" }),
    );
    expect(await item(message.id)).toMatchObject({ state: "done_untold" });
    // Reopened, then done and reported: the result is that run's reply.
    await system(() =>
      prisma.workItem.update({
        where: { sourceMessageId: message.id },
        data: { state: "open", closedAt: null },
      }),
    );
    const third = await run(w, {
      status: "completed",
      trigger: "follow_up",
      completedAt: new Date(),
    });
    const reply = await say(w, "The terms page is live at /terms.", "bot", third.id);
    await system(() => noteRunEnded(deps(task("x"), ended()), third, { status: "completed" }));
    const done = await item(message.id);
    expect(done).toMatchObject({ state: "done_told", resultMessageId: reply.id });
    expect(done!.closedAt).toBeTruthy();
    // Its workstream closed itself: its only item is done and told.
    expect(
      await system(() =>
        prisma.workstream.findUniqueOrThrow({ where: { id: done!.workstreamId! } }),
      ),
    ).toMatchObject({ state: "done" });
  });

  it("a quick task whose run ended before the intake judge answered is settled at once", async () => {
    const w = await world();
    const message = await say(w, "cancel the 3pm reminder");
    const quick = await run(w, {
      status: "completed",
      trigger: "user",
      sourceMessageId: message.id,
      completedAt: new Date(),
    });
    await say(w, "Cancelled the 3pm reminder.", "bot", quick.id);
    const outcome = await system(() =>
      recordWorkFromMessage(deps(task("Cancel the 3pm reminder"), ended()), {
        ...w,
        messageId: message.id,
        text: "cancel the 3pm reminder",
        runIds: [quick.id],
      }),
    );
    expect(outcome).toMatchObject({ tracked: true, created: true });
    expect(await item(message.id)).toMatchObject({ state: "done_told", runId: quick.id });
  });

  it("a talk run's 'noted' never moves an item", async () => {
    const w = await world();
    const { message } = await give(w, "add the Person markup", deps(task("Add Person markup")));
    const talk = await run(w, {
      status: "completed",
      trigger: "talk",
      sourceMessageId: message.id,
      completedAt: new Date(),
    });
    const moved = await system(() =>
      noteRunEnded(deps(task("x"), ended()), talk, { status: "completed" }),
    );
    expect(moved).toEqual([]);
    expect((await item(message.id))!.state).toBe("working");
  });

  it("an addition's open item is closed on evidence, not because the run called a tool (audit H1 b)", async () => {
    const w = await world();
    const waiting = await run(w, { status: "completed", trigger: "user", completedAt: new Date() });
    const { message } = await give(
      w,
      "yes add me as a content writer",
      deps(task("Add him as content writer")),
      {
        route: {
          intent: "addition",
          basis: "judge",
          addsRequirement: true,
          targetRunId: waiting.id,
          startedRunIds: [],
        },
      },
    );
    await step(w, waiting.id, "start_helper");
    const open = () =>
      system(() =>
        prisma.scratchpadItem.count({ where: { threadId: w.threadId, status: "open" } }),
      );
    expect(await open()).toBe(1);
    const close = (verdict: WorkEndingAnswer | WorkJudgeFailure, work = config) =>
      system(() =>
        closeAddressedRoutedItems(
          prisma,
          { ...waiting, id: waiting.id },
          {
            replyText: "The Jev helper is running.",
            evidenceJudge: async () => verdict,
            judge: async () => "unknown",
            work,
          },
        ),
      );
    expect(await close(ended({ handled: "not_done" }))).toEqual([]);
    expect(await close("timeout")).toEqual([]);
    expect(await close(ended({ confidence: 0.4 }))).toEqual([]);
    expect(await open()).toBe(1);
    expect(await close(ended())).toHaveLength(1);
    expect(await open()).toBe(0);
    expect(message.id).toBeTruthy();
  });

  it("a failed run stalls its item with the reason; a replacement run carries it on instead", async () => {
    const w = await world();
    const { message } = await give(
      w,
      "research the Jev model",
      deps(task("Research the Jev model")),
    );
    const failed = await run(w, {
      status: "failed",
      trigger: "user",
      sourceMessageId: message.id,
      completedAt: new Date(Date.now() - 10 * 60_000),
      error: "ModelProtocolUnsupported",
    });
    await system(() =>
      prisma.workItem.update({
        where: { sourceMessageId: message.id },
        data: { runId: failed.id },
      }),
    );
    const stats = await system(() => runWorkLedgerPass(deps(task("x")), w.spaceId));
    expect(stats.synced).toBe(1);
    const row = await item(message.id);
    expect(row).toMatchObject({ state: "stalled" });
    expect(row!.stateReason).toContain("ModelProtocolUnsupported");
    // He is told once, in one line, and never again.
    expect(stats.told).toBe(1);
    const lines = () =>
      system(async () =>
        (await prisma.message.findMany({ where: { threadId: w.threadId, role: "system" } })).filter(
          (line) => JSON.stringify(line.blocks).includes("stopped moving"),
        ),
      );
    expect(await lines()).toHaveLength(1);
    await system(() => runWorkLedgerPass(deps(task("x")), w.spaceId));
    expect(await lines()).toHaveLength(1);

    // Replace: the items of the stopped run move to the run that takes its place.
    const other = await give(
      w,
      "make the chart for February",
      deps(task("Make the February chart")),
    );
    const stopped = await run(w, {
      status: "cancelled",
      trigger: "user",
      sourceMessageId: other.message.id,
      completedAt: new Date(),
    });
    await system(() =>
      prisma.workItem.update({
        where: { sourceMessageId: other.message.id },
        data: { runId: stopped.id },
      }),
    );
    const next = await run(w, { status: "running", trigger: "user" });
    const replaced = await give(w, "no, the March numbers", deps(task("March chart")), {
      route: {
        intent: "override",
        action: "replace",
        basis: "judge",
        addsRequirement: false,
        targetRunId: stopped.id,
        startedRunIds: [next.id],
        stoppedRunId: stopped.id,
      },
    });
    expect(replaced.outcome).toMatchObject({ tracked: true, created: false, carried: true });
    expect(await item(other.message.id)).toMatchObject({ state: "working", runId: next.id });
    expect(await item(replaced.message.id)).toBeNull();
  });

  it("stall watch: nudges the owner agent once naming the item, then marks it stalled and tells him in ONE line", async () => {
    const w = await world();
    const waiting = await run(w, { status: "waiting_input", trigger: "user" });
    const route = {
      intent: "addition",
      basis: "judge_timeout",
      addsRequirement: false,
      targetRunId: waiting.id,
      startedRunIds: [],
    };
    const a = await give(w, "research the AEO skills and add them", deps(task("Add AEO skills")), {
      route,
    });
    const b = await give(
      w,
      "the web developer needs that skill too",
      deps(task("AEO skill for the web developer")),
      { route },
    );
    const old = new Date(Date.now() - 45 * 60_000);
    await system(() =>
      prisma.workItem.updateMany({
        where: { threadId: w.threadId },
        data: { lastProgressAt: old },
      }),
    );
    // Not yet: 30 minutes is the limit, and progress 10 minutes ago is progress.
    await system(() =>
      prisma.workItem.update({
        where: { sourceMessageId: b.message.id },
        data: { lastProgressAt: new Date(Date.now() - 10 * 60_000) },
      }),
    );
    let stats = await system(() => runWorkLedgerPass(deps(task("x")), w.spaceId));
    expect(stats).toMatchObject({ nudged: 1, stalled: 0, told: 0 });
    const nudges = () =>
      system(() =>
        prisma.run.findMany({
          where: { threadId: w.threadId, clientNonce: { startsWith: "work-nudge:" } },
          include: { task: true },
        }),
      );
    const [nudge, ...more] = await nudges();
    expect(more).toHaveLength(0);
    // It runs beside the run that waits on the card, authorized by his own message.
    expect(nudge).toMatchObject({
      trigger: "follow_up",
      status: "queued",
      chatTask: true,
      sourceMessageId: a.message.id,
    });
    expect(nudge!.task.prompt).toContain("Add AEO skills");
    expect(nudge!.task.prompt).toContain("research the AEO skills and add them");
    expect(nudge!.task.prompt).not.toContain("AEO skill for the web developer");
    expect(await item(a.message.id)).toMatchObject({
      state: "working",
      nudges: 1,
      runId: nudge!.id,
    });
    // While the nudge works nothing else happens.
    stats = await system(() => runWorkLedgerPass(deps(task("x")), w.spaceId));
    expect(stats).toMatchObject({ nudged: 0, stalled: 0 });
    // The nudge ended without doing it, and again nothing moved for the stall time.
    await system(() =>
      prisma.run.update({
        where: { id: nudge!.id },
        data: { status: "completed", completedAt: old },
      }),
    );
    await system(() =>
      prisma.workItem.updateMany({
        where: { threadId: w.threadId },
        data: { lastProgressAt: old, state: "open" },
      }),
    );
    await system(() =>
      prisma.workItem.update({ where: { sourceMessageId: b.message.id }, data: { nudges: 1 } }),
    );
    stats = await system(() => runWorkLedgerPass(deps(task("x")), w.spaceId));
    expect(stats).toMatchObject({ nudged: 0, stalled: 2, told: 2 });
    expect(await nudges()).toHaveLength(1);
    expect(await item(a.message.id)).toMatchObject({ state: "stalled" });
    const lines = await system(async () =>
      (await prisma.message.findMany({ where: { threadId: w.threadId, role: "system" } })).filter(
        (line) => JSON.stringify(line.blocks).includes("stopped moving"),
      ),
    );
    expect(lines).toHaveLength(1);
    expect(JSON.stringify(lines[0]!.blocks)).toContain("2 pieces of work");
    // An item waiting on him is never nudged or stalled.
    const c = await give(w, "publish the article", deps(task("Publish the article")));
    await system(() =>
      prisma.workItem.update({
        where: { sourceMessageId: c.message.id },
        data: { state: "waiting_on_owner", lastProgressAt: old },
      }),
    );
    stats = await system(() => runWorkLedgerPass(deps(task("x")), w.spaceId));
    expect(stats).toMatchObject({ nudged: 0, stalled: 0, told: 0 });
  });

  // Fork (FORK.md 1.54): the note is read first and never stalled at birth.
  it("an agent's parked note becomes a visible item, once, read by the judge and not stalled at birth (audit H1 c)", async () => {
    const w = await world();
    const old = new Date(Date.now() - 2 * 60 * 60_000);
    const note = await system(() =>
      prisma.scratchpadItem.create({
        data: {
          spaceId: w.spaceId,
          botId: w.botId,
          userId: w.userId,
          threadId: w.threadId,
          title: "Hand off SEO fixes once Umar confirms",
          notes: "waiting for confirmation",
          status: "parked",
        },
      }),
    );
    await system(() =>
      prisma.$executeRawUnsafe(
        `UPDATE "scratchpad_items" SET "updatedAt" = $2 WHERE "id" = $1`,
        note.id,
        old,
      ),
    );
    const read: string[] = [];
    const noteDeps = () => ({
      ...deps(task("x")),
      noteJudge: async (input: string) => {
        read.push(input);
        return {
          answer: {
            handled: "waiting_on_person" as const,
            waitingOn: "someone_else" as const,
            ownerNeed: "",
            confidence: 0.9,
            progress: "waits for Umar",
          },
          ms: 1,
        };
      },
    });
    let stats = await system(() => runWorkLedgerPass(noteDeps(), w.spaceId));
    expect(stats).toMatchObject({ mirrored: 1, told: 0, stalled: 0 });
    expect(read).toHaveLength(1);
    expect(read[0]).toContain("waiting for confirmation");
    const row = await system(() =>
      prisma.workItem.findUniqueOrThrow({ where: { scratchpadItemId: note.id } }),
    );
    // Waiting on someone else: open work on the Work page, nothing for him, its own last change.
    expect(row).toMatchObject({
      state: "waiting_on_agent",
      sourceKind: "scratchpad",
      stalledAt: null,
    });
    expect(row.lastProgressAt.getTime()).toBe(old.getTime());
    expect(row.stateReason).toContain("parked by the agent: waiting for confirmation");
    stats = await system(() => runWorkLedgerPass(noteDeps(), w.spaceId));
    expect(stats).toMatchObject({ mirrored: 0, told: 0, nudged: 0, stalled: 0 });
    expect(read).toHaveLength(1);
    // The agent closed its note: the item ends, visibly not reported.
    await system(() =>
      prisma.scratchpadItem.update({ where: { id: note.id }, data: { status: "done" } }),
    );
    await system(() => runWorkLedgerPass(deps(task("x")), w.spaceId));
    expect(
      await system(() =>
        prisma.workItem.findUniqueOrThrow({ where: { scratchpadItemId: note.id } }),
      ),
    ).toMatchObject({ state: "done_untold" });
  });

  it("workstreams: attaches on the judge's word, opens a new one when unsure, parks the stalest over the cap with one line", async () => {
    const w = await world();
    const capped = (answer: WorkIntakeAnswer) => deps(answer, "off", { nowCap: 2 });
    resetParkNotices();
    const first = await give(
      w,
      "write five articles",
      capped(
        task("Write five articles", {
          workstreamTitle: "Site articles",
          workstreamConfidence: 0.9,
        }),
      ),
    );
    const streamId = (await item(first.message.id))!.workstreamId!;
    // The judge sees the open workstream as W1 and names it.
    let seen = "";
    const second = await give(
      w,
      "those articles need proper seo",
      deps(
        (input) => {
          seen = input;
          return task("SEO pass on the articles", { workstream: "W1", workstreamConfidence: 0.9 });
        },
        "off",
        { nowCap: 2 },
      ),
    );
    expect(JSON.parse(seen).workstreams).toEqual([
      { key: "W1", title: "Site articles", state: "now" },
    ]);
    expect((await item(second.message.id))!.workstreamId).toBe(streamId);
    // Unsure: a new workstream.
    const third = await give(
      w,
      "set up the payoneer account",
      capped(
        task("Set up Payoneer", {
          workstream: "W1",
          workstreamConfidence: 0.4,
          workstreamTitle: "Payoneer",
        }),
      ),
    );
    expect((await item(third.message.id))!.workstreamId).not.toBe(streamId);
    // Live 1129d (D7): unsure means the agent's general workstream, not a topic of its own, and
    // it does not count against the cap.
    const general = (await item(third.message.id))!.workstreamId!;
    const alsoSmall = await give(w, "rename the pdf", capped(task("Rename the PDF")));
    expect((await item(alsoSmall.message.id))!.workstreamId).toBe(general);
    expect(
      (await system(() => prisma.workstream.findUniqueOrThrow({ where: { id: general } }))).title,
    ).toBe(GENERAL_WORKSTREAM_TITLE);
    await give(
      w,
      "open the payoneer account properly, it is its own project",
      capped(task("Payoneer account", { workstreamTitle: "Payoneer", workstreamConfidence: 0.9 })),
    );
    await system(() =>
      prisma.workstream.update({
        where: { id: streamId },
        data: { lastProgressAt: new Date(Date.now() - 86_400_000) },
      }),
    );
    // Third topic with a cap of 2: the new work starts, the stalest is parked, one line names it.
    const fourth = await give(
      w,
      "design the logo",
      capped(task("Design the logo", { workstreamTitle: "Logo", workstreamConfidence: 0.9 })),
    );
    const streams = await system(() =>
      prisma.workstream.findMany({ where: { spaceId: w.spaceId } }),
    );
    expect(
      streams.filter(
        (stream) => stream.state === "now" && stream.title !== GENERAL_WORKSTREAM_TITLE,
      ),
    ).toHaveLength(2);
    expect(streams.find((stream) => stream.id === streamId)).toMatchObject({ state: "parked" });
    expect((await item(fourth.message.id))!.state).toBe("working");
    const lines = await system(async () =>
      (await prisma.message.findMany({ where: { threadId: w.threadId, role: "system" } })).filter(
        (line) => JSON.stringify(line.blocks).includes("is parked"),
      ),
    );
    expect(lines).toHaveLength(1);
    expect(JSON.stringify(lines[0]!.blocks)).toContain("Site articles");
    // A second parking inside the window is logged, not told again (D7: batched).
    await give(
      w,
      "plan the newsletter",
      capped(
        task("Plan the newsletter", { workstreamTitle: "Newsletter", workstreamConfidence: 0.9 }),
      ),
    );
    const linesAfter = await system(async () =>
      (await prisma.message.findMany({ where: { threadId: w.threadId, role: "system" } })).filter(
        (line) => JSON.stringify(line.blocks).includes("is parked"),
      ),
    );
    expect(linesAfter).toHaveLength(1);
    // New work in a parked workstream brings it back.
    await give(
      w,
      "one more article please",
      capped(task("One more article", { workstream: "W1", workstreamConfidence: 0.95 })),
    );
  });

  // FORK.md 1.57 (live 1129f D18): a new agent's topics park none of another agent's topics, and
  // parking to stay under the cap files no inbox card and no digest entry by itself.
  it("live D18: the cap counts per agent; parking is bookkeeping, not something waiting on him", async () => {
    const w = await world();
    const capped = (answer: WorkIntakeAnswer) => deps(answer, "off", { nowCap: 2 });
    resetParkNotices();
    for (const name of ["Website fixes", "Sales outreach"])
      await give(
        w,
        `work on ${name}`,
        capped(task(name, { workstreamTitle: name, workstreamConfidence: 0.9 })),
      );
    await system(() =>
      prisma.workstream.updateMany({
        where: { spaceId: w.spaceId },
        data: { lastProgressAt: new Date(Date.now() - 86_400_000) },
      }),
    );
    // A second agent of the same owner starts three topics of its own.
    const other = await system(async () => {
      const bot = await prisma.bot.create({
        data: { spaceId: w.spaceId, userId: w.userId, name: "New one", color: "test-color" },
      });
      const thread = await prisma.thread.create({
        data: { spaceId: w.spaceId, userId: w.userId, botId: bot.id },
      });
      return { ...w, botId: bot.id, threadId: thread.id };
    });
    for (const name of ["Bakery brand", "Soap brand", "Kite brand"])
      await give(
        other,
        `design the ${name}`,
        capped(task(name, { workstreamTitle: name, workstreamConfidence: 0.9 })),
      );
    const streams = await system(() =>
      prisma.workstream.findMany({ where: { spaceId: w.spaceId } }),
    );
    const firstAgent = streams.filter((stream) => stream.ownerBotId === w.botId);
    expect(firstAgent.map((stream) => stream.state)).toEqual(["now", "now"]);
    const secondAgent = streams.filter((stream) => stream.ownerBotId === other.botId);
    expect(secondAgent.filter((stream) => stream.state === "now")).toHaveLength(2);
    expect(secondAgent.filter((stream) => stream.state === "parked")).toHaveLength(1);
    // The parking is on the Work page; nothing about it waits on him.
    const attention = await system(() => ownerAttentionItems(prisma, { spaceId: w.spaceId }));
    expect(attention.filter((entry) => entry.kind === "parked_workstream")).toEqual([]);
  });

  it("live 1129g D25: another agent's workstream is never offered nor written by attach", async () => {
    const w = await world();
    await give(
      w,
      "fix and publish the website",
      deps(
        task("Website fixes", {
          workstreamTitle: "Website fixes and publishing",
          workstreamConfidence: 0.9,
        }),
      ),
    );
    const real = await system(() =>
      prisma.workstream.findFirstOrThrow({ where: { spaceId: w.spaceId, ownerBotId: w.botId } }),
    );
    const other = await system(async () => {
      const bot = await prisma.bot.create({
        data: { spaceId: w.spaceId, userId: w.userId, name: "Test agent", color: "test-color" },
      });
      const thread = await prisma.thread.create({
        data: { spaceId: w.spaceId, userId: w.userId, botId: bot.id },
      });
      return { ...w, botId: bot.id, threadId: thread.id };
    });
    // The judge would pick the only stream it is shown (W1) with high confidence.
    const seen: string[] = [];
    const picking = deps((input: string) => {
      seen.push(input);
      return task("Build the Tallow & Leaf landing page", {
        workstream: "W1",
        workstreamConfidence: 0.95,
      });
    });
    const { message } = await give(other, "build the landing page", picking);
    const mine = await item(message.id);
    expect(mine?.workstreamId).toBeTruthy();
    expect(mine?.workstreamId).not.toBe(real.id);
    expect(seen.join("\n")).not.toContain("Website fixes and publishing");
    const after = await system(() =>
      prisma.workstream.findUniqueOrThrow({ where: { id: real.id } }),
    );
    expect(after.nextStep).toBe(real.nextStep);
    expect(after.updatedAt.getTime()).toBe(real.updatedAt.getTime());
    // A caller's own list naming the other agent's stream is refused too: a stream of its own.
    const direct = await system(async () => {
      const row = await prisma.workItem.findFirstOrThrow({
        where: { sourceMessageId: message.id },
      });
      return attachWorkstream(
        picking,
        {
          id: row.id,
          spaceId: w.spaceId,
          userId: w.userId,
          ownerBotId: other.botId,
          threadId: other.threadId,
          title: row.title,
        },
        task(row.title, { workstream: "W1", workstreamConfidence: 0.95 }),
        [{ key: "W1", id: real.id, title: real.title, state: "now" }],
      );
    });
    expect(direct.workstreamId).not.toBe(real.id);
    // A stream no agent owns (his own) is still offered to every agent.
    const shared = await system(() =>
      prisma.workstream.create({
        data: {
          spaceId: w.spaceId,
          userId: w.userId,
          title: "Owner's shared launch",
          state: "now",
        },
      }),
    );
    const listed = await system(() =>
      shortlistWorkstreams(picking, {
        spaceId: w.spaceId,
        userId: w.userId,
        text: "launch",
        botId: other.botId,
      }),
    );
    expect(listed.map((entry) => entry.id)).toContain(shared.id);
    expect(listed.map((entry) => entry.id)).not.toContain(real.id);
  });

  it("a helper's part is noted on the item it works for, and its end is progress", async () => {
    const w = await world();
    const { message } = await give(w, "judge the Jev model", deps(task("Judge the Jev model")));
    const main = await run(w, { status: "running", trigger: "user", sourceMessageId: message.id });
    await system(() =>
      prisma.workItem.update({
        where: { sourceMessageId: message.id },
        data: { runId: main.id, lastProgressAt: new Date(0) },
      }),
    );
    const helper = await system(async () => {
      const row = await prisma.task.create({ data: { ...w, prompt: "helper", status: "queued" } });
      return prisma.run.create({
        data: {
          ...w,
          taskId: row.id,
          status: "running",
          trigger: "helper",
          delegatedFromRunId: main.id,
        },
      });
    });
    await system(() =>
      noteDelegation(deps(task("x")), helper, { state: "working", title: "judge-jev" }),
    );
    expect((await item(message.id))!.delegations).toMatchObject([
      { runId: helper.id, kind: "helper", state: "working", title: "judge-jev" },
    ]);
    await system(() => noteDelegation(deps(task("x")), helper, { state: "failed" }));
    const row = await item(message.id);
    expect(row!.delegations).toMatchObject([
      { runId: helper.id, state: "failed", title: "judge-jev" },
    ]);
    expect(row!.lastProgressAt.getTime()).toBeGreaterThan(Date.now() - 60_000);
  });

  it("one pass per Space at a time (lease)", async () => {
    const w = await world();
    await give(w, "do the thing", deps(task("Do the thing")));
    await system(() =>
      prisma.$executeRawUnsafe(
        `INSERT INTO "work_ledger_state" ("spaceId","leaseUntil","leaseHolder") VALUES ($1, CURRENT_TIMESTAMP + INTERVAL '5 minutes', 'other-worker')`,
        w.spaceId,
      ),
    );
    expect(await system(() => runWorkLedgerPass(deps(task("x")), w.spaceId))).toMatchObject({
      skipped: "lease_held",
    });
    expect(
      await system(() =>
        runWorkLedgerPass({ ...deps(task("x")), holder: "other-worker" }, w.spaceId),
      ),
    ).not.toHaveProperty("skipped");
  });
  it("owner changes: drop, park (never nudged), reopen, reassign, confirm; the summary counts what stalled", async () => {
    const w = await world();
    const a = await give(w, "write the terms page", deps(task("Write the terms page")));
    const id = (await item(a.message.id))!.id;
    const target = { spaceId: w.spaceId, userId: w.userId, id, by: "owner" as const };
    const change = (c: Parameters<typeof updateWork>[2]) =>
      system(() => updateWork(prisma, target, c));
    expect(await change({ action: "park" })).toMatchObject({
      state: "stalled",
      stateReason: "parked by him",
    });
    // His own decision: no digest line and no reminder, however long it sits.
    await system(() =>
      prisma.workItem.update({ where: { id }, data: { lastProgressAt: new Date(0) } }),
    );
    expect(await system(() => runWorkLedgerPass(deps(task("x")), w.spaceId))).toMatchObject({
      nudged: 0,
      told: 0,
    });
    expect(await system(() => workSummary(prisma, w))).toMatchObject({
      stalledCount: 1,
      stalled: [{ id }],
    });
    expect(await change({ action: "reopen" })).toMatchObject({
      state: "open",
      nudges: 0,
      stalledAt: null,
    });
    const other = await system(() =>
      prisma.bot.create({
        data: { spaceId: w.spaceId, userId: w.userId, name: "Developer", color: "test-color" },
      }),
    );
    expect(await change({ action: "reassign", botId: other.id, runId: "run-x" })).toMatchObject({
      ownerBotId: other.id,
      state: "working",
      runId: "run-x",
    });
    expect(await change({ action: "drop", reason: "not needed" })).toMatchObject({
      state: "dropped",
      stateReason: "not needed",
    });
    expect(await change({ action: "done" })).toMatchObject({ state: "done_told" });
    // Another person's item is not his to change, and lists are per person.
    expect(
      await system(() =>
        updateWork(prisma, { ...target, userId: "someone-else" }, { action: "drop" }),
      ),
    ).toBeNull();
    expect(
      await system(() => listWork(prisma, { spaceId: w.spaceId, userId: "someone-else" })),
    ).toEqual([]);
    expect(
      await system(() =>
        listWork(prisma, { spaceId: w.spaceId, userId: w.userId, botId: other.id }),
      ),
    ).toHaveLength(1);
    const [stream] = await system(() => listWorkstreams(prisma, w));
    expect(stream).toMatchObject({ doneItems: 1, openItems: 0, state: "done" });
    expect(
      await system(() =>
        updateWorkstream(
          prisma,
          { ...w, id: stream!.id },
          { state: "parked", nextStep: "wait for the lawyer" },
        ),
      ),
    ).toBe(true);
    await expect(
      system(() => updateWorkstream(prisma, { ...w, id: stream!.id }, { state: "bogus" })),
    ).rejects.toThrow();
  });

  it("an agent's own 'done' is done-but-untold until the run's reply reports it; dropping needs a reason", async () => {
    const w = await world();
    const a = await give(w, "fix the footer year", deps(task("Fix the footer year")));
    const id = (await item(a.message.id))!.id;
    const job = await run(w, {
      status: "completed",
      trigger: "user",
      sourceMessageId: a.message.id,
      completedAt: new Date(),
    });
    const agent = { spaceId: w.spaceId, id, by: "agent" as const };
    await expect(
      system(() => updateWork(prisma, agent, { action: "progress", state: "dropped" })),
    ).rejects.toThrow("reason");
    expect(
      await system(() =>
        updateWork(prisma, agent, {
          action: "progress",
          note: "found the template",
          runId: job.id,
        }),
      ),
    ).toMatchObject({ state: "working", lastProgressNote: "found the template" });
    expect(
      await system(() =>
        updateWork(prisma, agent, { action: "progress", state: "done", runId: job.id }),
      ),
    ).toMatchObject({ state: "done_untold" });
    // The reply says nothing about it: it stays untold. Then a reply that reports it: told.
    await system(() =>
      noteRunEnded(deps(task("x"), ended({ handled: "not_done", reported: false })), job, {
        status: "completed",
      }),
    );
    expect((await item(a.message.id))!.state).toBe("done_untold");
    forgetWorkEndingVerdicts();
    await say(w, "The footer year is fixed and deployed.", "bot", job.id);
    await system(() => noteRunEnded(deps(task("x"), ended()), job, { status: "completed" }));
    expect((await item(a.message.id))!.state).toBe("done_told");
  });

  it("backfill: a dry run asks the same judge and writes nothing; apply builds the items once, at the messages' own time", async () => {
    const w = await world();
    const old = new Date(Date.now() - 3 * 86_400_000);
    const texts = [
      "write five articles",
      "thanks",
      "rewrite my cv",
      "is it done?",
      "set up payoneer",
    ];
    for (const [index, text] of texts.entries()) {
      const message = await say(w, text);
      await system(() =>
        prisma.message.update({
          where: { id: message.id },
          data: { createdAt: new Date(old.getTime() + index * 60_000) },
        }),
      );
    }
    const judge = (input: string) => {
      const said = (JSON.parse(input) as { new_message: string }).new_message;
      return said === "thanks" || said === "is it done?"
        ? task("", { kind: "chat" })
        : task(`Do: ${said}`);
    };
    // The first request was done and reported by the run it started.
    const first = await system(() =>
      prisma.message.findFirstOrThrow({
        where: { threadId: w.threadId, role: "user" },
        orderBy: { createdAt: "asc" },
      }),
    );
    const job = await run(w, {
      status: "completed",
      trigger: "user",
      sourceMessageId: first.id,
      completedAt: new Date(old.getTime() + 30_000),
    });
    await system(() =>
      prisma.run.update({
        where: { id: job.id },
        data: { createdAt: new Date(old.getTime() + 1_000) },
      }),
    );
    await say(w, "Five articles are written and published at /articles.", "bot", job.id);
    const endings = (input: string) =>
      input.includes("published at /articles")
        ? ended()
        : ended({ handled: "not_done", reported: false });
    const dry = await system(() =>
      backfillWork(deps(judge), { ...w, days: 7, apply: false, limit: 50 }),
    );
    expect(dry).toMatchObject({ scanned: 5, tasks: 3, created: 0, notWork: 2, nextCursor: null });
    expect(dry.items.map((row) => row.state)).toEqual([
      "would_create",
      "would_create",
      "would_create",
    ]);
    expect(await system(() => prisma.workItem.count({ where: { spaceId: w.spaceId } }))).toBe(0);
    // Applied in pages of two.
    let cursor: string | undefined;
    let created = 0;
    let pages = 0;
    do {
      const page = await system(() =>
        backfillWork(deps(judge, endings), { ...w, days: 7, apply: true, limit: 2, cursor }),
      );
      created += page.created;
      cursor = page.nextCursor ?? undefined;
      pages += 1;
    } while (cursor && pages < 10);
    expect(created).toBe(3);
    const rows = await system(() =>
      prisma.workItem.findMany({ where: { spaceId: w.spaceId }, orderBy: { createdAt: "asc" } }),
    );
    expect(rows.map((row) => row.title)).toEqual([
      "Do: write five articles",
      "Do: rewrite my cv",
      "Do: set up payoneer",
    ]);
    expect(rows.every((row) => row.sourceKind === "backfill")).toBe(true);
    expect(rows[0]!.createdAt.getTime()).toBe(old.getTime());
    // The articles were done and reported in the run that followed; the other two never got an
    // answer: Fork (FORK.md 1.54) they are open with their own (old) last progress, never stalled
    // at birth, already "told" (no line, no reminder run for old work)...
    expect(rows.map((row) => row.state)).toEqual(["done_told", "open", "open"]);
    expect(rows[1]).toMatchObject({ nudges: 1, stalledAt: null });
    expect(rows[1]!.stallToldAt).toBeTruthy();
    // ...and the stall watch marks them stalled by that last progress, quietly.
    expect(await system(() => runWorkLedgerPass(deps(judge), w.spaceId))).toMatchObject({
      nudged: 0,
      stalled: 2,
      told: 0,
    });
    // No chat line is posted for a backfill, and a second run creates nothing.
    expect(
      await system(() => prisma.message.count({ where: { threadId: w.threadId, role: "system" } })),
    ).toBe(0);
    expect(
      await system(() =>
        prisma.run.count({
          where: { threadId: w.threadId, clientNonce: { startsWith: "work-nudge:" } },
        }),
      ),
    ).toBe(0);
    const again = await system(() =>
      backfillWork(deps(judge), { ...w, days: 7, apply: true, limit: 50 }),
    );
    expect(again).toMatchObject({ created: 0, existing: 3 });
    // Nothing older than the window is read.
    expect(
      await system(() => backfillWork(deps(judge), { ...w, days: 1, apply: false, limit: 50 })),
    ).toMatchObject({ scanned: 0 });
  });
});
