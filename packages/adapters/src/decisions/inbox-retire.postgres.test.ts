import { randomUUID } from "node:crypto";
import type { MessageBlock } from "@rakazo/contracts";
import type { ResolvedDecision, WorkEndingAnswer, WorkNoteAnswer } from "@rakazo/core";
import { NO_DECISION_FLAGS, TAKEOVER_COMPUTER_PENDING_STATE } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { createDb, createThreadMessage, runAsSystem, runAsTenant } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { workLedgerConfig } from "../work-ledger/config.js";
import { forgetWorkEndingVerdicts, noteRunEnded } from "../work-ledger/ledger.js";
import {
  noteQueueItemsMerged,
  noteQueueItemsRemoved,
  noteRunsStoppedByOwner,
  ownerAttentionItems,
} from "../work-ledger/links.js";
import { updateWork } from "../work-ledger/service.js";
import { runWorkLedgerPass } from "../work-ledger/stall-watch.js";
import { ingestOwnerAttention } from "./attention.js";
import { decisionsConfig } from "./config.js";
import {
  ownerCardForQuestion,
  refreshInboxItem,
  retireAskerPart,
  retireCardsOfOwnerEndedWork,
  trackInboxCard,
} from "./inbox.js";
import type { RecheckDeps } from "./recheck.js";
import { filedOnJudgeTimeout, recheckSpaceInbox } from "./recheck.js";
import type { InboxItemRow } from "./store.js";
import { createDecisionStore } from "./store.js";

const describePostgres =
  process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;

const system = <T>(fn: () => Promise<T>) => runAsSystem("inbox retire test", fn);
const config = { ...decisionsConfig({}), inboxDedupe: false };
const ledger = { ...workLedgerConfig({}), stallMs: 30 * 60_000, nudgesMax: 1 };

const note = (extra: Partial<WorkNoteAnswer>): WorkNoteAnswer => ({
  handled: "not_done",
  waitingOn: "nobody",
  ownerNeed: "",
  confidence: 0.9,
  progress: "",
  ...extra,
});

const verdict = (extra: Partial<ResolvedDecision>): ResolvedDecision => ({
  rule: "decide_notify",
  class: "technical",
  basis: "policy",
  decided: true,
  choice: "Use the shorter opener",
  reason: "it matches the agreed tone",
  flags: NO_DECISION_FLAGS,
  coveredBy: null,
  costOfDelay: "low",
  blocked: "",
  confidence: 0.9,
  deadlineHours: null,
  reversible: true,
  ...extra,
});

/**
 * Fork (FORK.md 1.54): "Waiting on you" items follow what they wait for. Every path that takes a
 * work item out of the states that need him retires its linked inbox item in the same
 * transaction; notes are read before they become work; the re-check sweep reads open items again.
 */
describePostgres("inbox items follow their work and are re-read (PostgreSQL, 1.54)", () => {
  let prisma: PrismaClient;
  let db: ReturnType<typeof createDb>;
  const owners: string[] = [];

  beforeAll(() => {
    db = createDb(process.env.DATABASE_URL!);
    prisma = db.prisma;
  });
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

  const answered: Array<{ runId: string; answer: string }> = [];
  const woken: string[] = [];
  const inbox = () => ({
    prisma,
    events: {
      answerRunInput: async (input: { runId: string; answer: string }) => {
        answered.push({ runId: input.runId, answer: input.answer });
        return true;
      },
      notify: async () => undefined,
    },
    jobs: { enqueue: async (job: unknown) => void woken.push(JSON.stringify(job)) },
    config,
  });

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
  const run = (w: World, status: string, trigger = "user", sourceMessageId?: string) =>
    system(async () => {
      const task = await prisma.task.create({
        data: { ...w, prompt: "work", status: "queued" },
      });
      return prisma.run.create({
        data: {
          ...w,
          taskId: task.id,
          status,
          trigger,
          startedAt: new Date(),
          ...(sourceMessageId ? { sourceMessageId } : {}),
          ...(status === "completed" ? { completedAt: new Date() } : {}),
        },
      });
    });
  const work = (w: World, data: Record<string, unknown> = {}) =>
    system(() =>
      prisma.workItem.create({
        data: {
          spaceId: w.spaceId,
          userId: w.userId,
          threadId: w.threadId,
          ownerBotId: w.botId,
          title: "Write the launch post",
          state: "stalled",
          stalledAt: new Date(),
          ...data,
        },
      }),
    );
  const item = (
    w: World,
    input: {
      kind?: "ask" | "prose" | "work" | "brief";
      workItemId?: string | null;
      runId?: string;
      messageId?: string;
      question?: string;
      createdAt?: Date;
      decisionBasis?: string | null;
      klass?: "technical" | null;
    } = {},
  ) =>
    system(() =>
      createDecisionStore(prisma).insertItem({
        spaceId: w.spaceId,
        userId: w.userId,
        kind: input.kind ?? "work",
        blockKind: input.kind === "work" || !input.kind ? "stalled_work" : (input.kind ?? "ask"),
        title: "t",
        question: input.question ?? "Is it done?",
        rule: "must_ask",
        class: input.klass ?? null,
        askers: [
          {
            botId: w.botId,
            threadId: w.threadId,
            state: "waiting",
            askedAt: new Date().toISOString(),
            ...(input.runId ? { runId: input.runId } : {}),
            ...(input.messageId ? { messageId: input.messageId } : {}),
            ...(input.kind === "work" || !input.kind ? { refId: `x:${randomUUID()}` } : {}),
          },
        ],
        workItemId: input.workItemId ?? null,
        decisionBasis: input.decisionBasis ?? null,
        ...(input.createdAt ? { createdAt: input.createdAt } : {}),
      }),
    );
  const stateOf = (w: World, id: string) =>
    system(async () => (await createDecisionStore(prisma).getItem(w.spaceId, id)) as InboxItemRow);

  it("retires the linked item in the same transaction on every path that ends or moves the work", async () => {
    const w = await world();
    // 1. His own action on the Work page (done), as a tenant: row security lets the trigger see
    //    the item of the same Space.
    const done = await work(w);
    const card = await item(w, { workItemId: done.id });
    await runAsTenant({ spaceId: w.spaceId, userId: w.userId }, () =>
      updateWork(prisma, { spaceId: w.spaceId, id: done.id, by: "owner" }, { action: "done" }),
    );
    let row = await stateOf(w, card.id);
    expect(row.state).toBe("retired");
    expect(row.retiredReason).toMatch(/No longer waiting/);
    expect(row.askers.every((asker) => asker.state === "retired")).toBe(true);

    // 2. drop (his) and the agent's own work_update "done".
    const dropped = await work(w);
    const dropCard = await item(w, { workItemId: dropped.id, kind: "prose" });
    await system(() =>
      updateWork(prisma, { spaceId: w.spaceId, id: dropped.id, by: "owner" }, { action: "drop" }),
    );
    expect((await stateOf(w, dropCard.id)).retiredReason).toContain("dropped");
    const byAgent = await work(w, { state: "waiting_on_owner", stalledAt: null });
    const agentCard = await item(w, { workItemId: byAgent.id, kind: "ask" });
    await system(() =>
      updateWork(prisma, { spaceId: w.spaceId, id: byAgent.id, by: "agent" }, { action: "done" }),
    );
    expect((await stateOf(w, agentCard.id)).state).toBe("retired");

    // 3. working again (he sent it back): a stalled card goes; a question does not.
    const again = await work(w);
    const stallCard = await item(w, { workItemId: again.id });
    const question = await item(w, { workItemId: again.id, kind: "prose" });
    await system(() =>
      updateWork(prisma, { spaceId: w.spaceId, id: again.id, by: "owner" }, { action: "reopen" }),
    );
    expect((await stateOf(w, stallCard.id)).state).toBe("retired");
    expect((await stateOf(w, question.id)).state).toBe("open");

    // 4. queue removal and queue merge.
    const queuedRun = await run(w, "queued");
    const removed = await work(w, { state: "open", stalledAt: null, runId: queuedRun.id });
    const removedCard = await item(w, { workItemId: removed.id, kind: "prose" });
    await system(() =>
      noteQueueItemsRemoved(prisma, { spaceId: w.spaceId, runIds: [queuedRun.id] }),
    );
    expect((await stateOf(w, removedCard.id)).state).toBe("retired");
    const keep = await run(w, "queued");
    const gone = await run(w, "queued");
    const keptMsg = await say(w, "keep this");
    const goneMsg = await say(w, "and this");
    await work(w, { state: "open", stalledAt: null, runId: keep.id, sourceMessageId: keptMsg.id });
    const merged = await work(w, {
      state: "open",
      stalledAt: null,
      runId: gone.id,
      sourceMessageId: goneMsg.id,
    });
    const mergedCard = await item(w, { workItemId: merged.id, kind: "prose" });
    await system(() =>
      noteQueueItemsMerged(prisma, {
        spaceId: w.spaceId,
        keepRunId: keep.id,
        keepMessageIds: [keptMsg.id],
        mergedRunIds: [gone.id],
        mergedMessageIds: [goneMsg.id],
      }),
    );
    const mergedRow = await stateOf(w, mergedCard.id);
    expect(mergedRow.state).toBe("retired");

    // 5. a run's ending judge says it is done.
    forgetWorkEndingVerdicts();
    const asked = await say(w, "write the launch post");
    const ending = await run(w, "completed", "user", asked.id);
    await say(w, "Done: the launch post is in out/launch.md.", "bot", ending.id);
    const judged = await work(w, {
      state: "working",
      stalledAt: null,
      runId: ending.id,
      sourceMessageId: asked.id,
    });
    const earlierRun = await run(w, "completed");
    const endedCard = await item(w, {
      workItemId: judged.id,
      kind: "prose",
      runId: earlierRun.id,
    });
    const sameRunCard = await item(w, { workItemId: judged.id, kind: "prose", runId: ending.id });
    const doneAnswer: WorkEndingAnswer = {
      handled: "done",
      reported: true,
      confidence: 0.9,
      progress: "posted",
    };
    await system(() =>
      noteRunEnded(
        {
          prisma,
          config: ledger,
          endingJudge: async () => ({ answer: doneAnswer, ms: 1 }),
        },
        ending,
        { status: "completed" },
      ),
    );
    expect(
      (await system(() => prisma.workItem.findUniqueOrThrow({ where: { id: judged.id } }))).state,
    ).toBe("done_told");
    expect((await stateOf(w, endedCard.id)).state).toBe("retired");
    // The run that ended the work also asked this: a new question, left to the re-check.
    expect((await stateOf(w, sameRunCard.id)).state).toBe("open");

    // 6. the agent closed its note: the pass makes the mirror done_untold, the card goes with it.
    const scratch = await system(() =>
      prisma.scratchpadItem.create({
        data: {
          spaceId: w.spaceId,
          botId: w.botId,
          userId: w.userId,
          threadId: w.threadId,
          title: "n",
          status: "done",
        },
      }),
    );
    const mirror = await work(w, {
      sourceKind: "scratchpad",
      scratchpadItemId: scratch.id,
      judgeBasis: "route",
    });
    const mirrorCard = await item(w, { workItemId: mirror.id });
    await system(() => runWorkLedgerPass({ prisma, config: ledger }, w.spaceId));
    expect((await stateOf(w, mirrorCard.id)).state).toBe("retired");

    // Guards: a card whose run still waits on it, and a brief card, stay.
    const waitingRun = await run(w, "waiting_input");
    const guarded = await work(w);
    const waitingCard = await item(w, {
      workItemId: guarded.id,
      kind: "ask",
      runId: waitingRun.id,
    });
    const brief = await item(w, { workItemId: guarded.id, kind: "brief" });
    await system(() =>
      updateWork(prisma, { spaceId: w.spaceId, id: guarded.id, by: "owner" }, { action: "done" }),
    );
    expect((await stateOf(w, waitingCard.id)).state).toBe("open");
    expect((await stateOf(w, brief.id)).state).toBe("open");

    // The kill switch (a database setting) turns the trigger off for the session.
    const off = await work(w);
    const offCard = await item(w, { workItemId: off.id });
    await system(() =>
      prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL rakazo.inbox_work_retire = 'off'`);
        await tx.workItem.update({ where: { id: off.id }, data: { state: "dropped" } });
      }),
    );
    expect((await stateOf(w, offCard.id)).state).toBe("open");
    row = await stateOf(w, offCard.id);
    expect(row.askers[0]?.state).toBe("waiting");
  });

  // FORK.md 1.56 (live 1129e D12): he marked the work done on his Work page. The trigger cannot
  // tell who ended it, so it keeps cards asked by the work's own run; his action retires them,
  // and a run still waiting on its card is told and goes on. The re-check agrees.
  it("live D12: his done on the Work page retires the cards of the work's own run and tells the waiting run", async () => {
    const w = await world();
    const waiting = await run(w, "waiting_input");
    const askMsg = await system(() =>
      createThreadMessage(prisma, {
        threadId: w.threadId,
        role: "bot",
        botId: w.botId,
        runId: waiting.id,
        blocks: [
          {
            kind: "ask",
            text: "Which colour?",
            status: "pending",
            actions: [{ id: "choice-1", label: "Teal" }],
          },
        ] as MessageBlock[],
      }),
    );
    const job = await work(w, { state: "waiting_on_owner", stalledAt: null, runId: waiting.id });
    const askCard = await item(w, {
      workItemId: job.id,
      kind: "ask",
      runId: waiting.id,
      messageId: askMsg.id,
    });
    const completed = await run(w, "completed");
    const proseMsg = await say(w, "Give me a real URL and I will build it.", "bot", completed.id);
    const job2 = await work(w, { state: "waiting_on_owner", stalledAt: null, runId: completed.id });
    const proseCard = await item(w, {
      workItemId: job2.id,
      kind: "prose",
      runId: completed.id,
      messageId: proseMsg.id,
    });
    const brief = await item(w, { workItemId: job.id, kind: "brief" });
    answered.length = 0;
    woken.length = 0;
    for (const id of [job.id, job2.id])
      await runAsTenant({ spaceId: w.spaceId, userId: w.userId }, async () => {
        await updateWork(prisma, { spaceId: w.spaceId, id, by: "owner" }, { action: "done" });
        await retireCardsOfOwnerEndedWork(inbox(), {
          spaceId: w.spaceId,
          workItemId: id,
          ended: "done",
          userId: w.userId,
        });
      });
    const ask = await stateOf(w, askCard.id);
    expect(ask.state).toBe("retired");
    expect(ask.retiredReason).toMatch(/you marked this done/);
    expect((await stateOf(w, proseCard.id)).state).toBe("retired");
    expect((await stateOf(w, brief.id)).state).toBe("open");
    // The waiting run is told through its answer path and woken: it does not hang.
    expect(answered).toEqual([
      { runId: waiting.id, answer: expect.stringMatching(/marked this work done/) },
    ]);
    expect(woken.some((job) => job.includes(waiting.id))).toBe(true);

    // The re-check agrees: a card an older release left open on work he ended is retired, with
    // no judge asked; the same card on work the agent ended is not settled by this rule.
    const leftRun = await run(w, "completed");
    const leftMsg = await say(w, "Shall I add a second page?", "bot", leftRun.id);
    const ownerDone = await work(w, {
      state: "done_told",
      stateReason: "confirmed by him",
      stalledAt: null,
      runId: leftRun.id,
    });
    const leftCard = await item(w, {
      workItemId: ownerDone.id,
      kind: "prose",
      runId: leftRun.id,
      messageId: leftMsg.id,
    });
    const agentRun = await run(w, "completed");
    const agentMsg = await say(w, "Done. Want a second page too?", "bot", agentRun.id);
    const agentDone = await work(w, {
      state: "done_told",
      stateReason: "the agent reported it done",
      stalledAt: null,
      runId: agentRun.id,
    });
    const agentCard = await item(w, {
      workItemId: agentDone.id,
      kind: "prose",
      runId: agentRun.id,
      messageId: agentMsg.id,
    });
    const deps: RecheckDeps = {
      ...inbox(),
      slotFree: () => true,
      replyJudge: async () => ({ answer: "timeout" }),
      settledJudge: async () => ({ answer: "timeout" }) as never,
    };
    const outcomes = await system(() =>
      recheckSpaceInbox(deps, {
        spaceId: w.spaceId,
        apply: true,
        all: true,
        ids: [leftCard.id, agentCard.id],
      }),
    );
    expect(outcomes.find((row) => row.id === leftCard.id)).toMatchObject({
      action: "retire",
      basis: "work_ended_by_owner",
      judged: false,
    });
    expect((await stateOf(w, leftCard.id)).state).toBe("retired");
    expect(outcomes.find((row) => row.id === agentCard.id)?.basis).not.toBe("work_ended_by_owner");
    expect((await stateOf(w, agentCard.id)).state).toBe("open");
  });

  // FORK.md 1.56 (live 1129e D15): he stopped a run that waited on a card. His act, like a queue
  // removal: its work is dropped (or done when the reply says done), with no chat line, no card
  // and no digest entry; a run cancelled by anything else still goes the stall way.
  it("live D15: his Stop of a waiting run drops its work quietly, never stalled", async () => {
    const w = await world();
    forgetWorkEndingVerdicts();
    const longAgo = new Date(Date.now() - 20 * 60_000);
    const stopRun = async (w: World, mark: boolean) => {
      const asked = await say(w, "Log in to the dashboard and export the report");
      const waiting = await run(w, "waiting_input", "user", asked.id);
      const job = await work(w, {
        state: "waiting_on_owner",
        stateReason: "the agent asked him something",
        stalledAt: null,
        runId: waiting.id,
        sourceMessageId: asked.id,
      });
      await system(async () => {
        await prisma.run.update({
          where: { id: waiting.id },
          data: { status: "cancelled", completedAt: longAgo, updatedAt: longAgo },
        });
        if (mark)
          await noteRunsStoppedByOwner(prisma, { spaceId: w.spaceId, runIds: [waiting.id] });
      });
      return job;
    };
    const w2 = await world();
    const stopped = await stopRun(w, true);
    const other = await stopRun(w2, false);
    const botLines = () =>
      system(() => prisma.message.count({ where: { threadId: w.threadId, role: "bot" } }));
    const digest = () =>
      system(async () => {
        const rows = await prisma.$queryRaw<Array<{ count: bigint }>>`
          SELECT count(*) AS count FROM "owner_digest_entries" WHERE "spaceId" = ${w.spaceId}`;
        return Number(rows[0]?.count ?? 0);
      });
    const linesBefore = await botLines();
    const digestBefore = await digest();
    for (const space of [w.spaceId, w2.spaceId, w.spaceId])
      await system(() => runWorkLedgerPass({ prisma, config: ledger }, space));
    const attention = await system(() => ownerAttentionItems(prisma, { spaceId: w.spaceId }));
    if (attention.length)
      await system(() => ingestOwnerAttention({ prisma, config }, w.spaceId, attention));
    const row = await system(() =>
      prisma.workItem.findUniqueOrThrow({ where: { id: stopped.id } }),
    );
    expect(row.state).toBe("dropped");
    expect(row.stateReason).toBe("stopped by him");
    expect(row.stalledAt).toBeNull();
    expect(row.stallToldAt).not.toBeNull();
    expect(attention.some((entry) => JSON.stringify(entry).includes(stopped.id))).toBe(false);
    const cards = await system(
      () =>
        prisma.$queryRaw<Array<{ count: bigint }>>`
        SELECT count(*) AS count FROM "owner_inbox_items"
         WHERE "spaceId" = ${w.spaceId} AND "workItemId" = ${stopped.id}`,
    );
    expect(Number(cards[0]?.count ?? 0)).toBe(0);
    // The control: a run cancelled by something else (no mark) still ends as stalled.
    const control = await system(() =>
      prisma.workItem.findUniqueOrThrow({ where: { id: other.id } }),
    );
    expect(control.state).toBe("stalled");
    // The stopped one said nothing: no chat line, no digest entry.
    expect(await botLines()).toBe(linesBefore);
    expect(await digest()).toBe(digestBefore);

    // Done before he stopped it: the ending judge reads the reply as done.
    const asked = await say(w, "Write the export summary");
    const doneRun = await run(w, "waiting_input", "user", asked.id);
    await say(w, "Done: the summary is in out/summary.md.", "bot", doneRun.id);
    const doneJob = await work(w, {
      state: "working",
      stalledAt: null,
      runId: doneRun.id,
      sourceMessageId: asked.id,
    });
    await system(async () => {
      await prisma.run.update({ where: { id: doneRun.id }, data: { status: "cancelled" } });
      await noteRunsStoppedByOwner(prisma, { spaceId: w.spaceId, runIds: [doneRun.id] });
    });
    await system(() =>
      noteRunEnded(
        {
          prisma,
          config: ledger,
          endingJudge: async () => ({
            answer: { handled: "done", reported: true, confidence: 0.9, progress: "written" },
            ms: 1,
          }),
        },
        doneRun,
        { status: "cancelled" },
      ),
    );
    expect(
      (await system(() => prisma.workItem.findUniqueOrThrow({ where: { id: doneJob.id } }))).state,
    ).toBe("done_told");
  });

  it("live D11/D6/D5: a cancelled run's chat card goes, a removed queued task is dropped, an edited one is judged on his new words", async () => {
    const w = await world();
    // D11: a takeover card whose run was cancelled is retired on the next refresh.
    const chatCard = (runId: string) =>
      system(async () => {
        const card = await createThreadMessage(prisma, {
          threadId: w.threadId,
          role: "bot",
          botId: w.botId,
          runId,
          blocks: [
            { kind: "computer", state: TAKEOVER_COMPUTER_PENDING_STATE, text: "Take control?" },
          ] as MessageBlock[],
        });
        return createDecisionStore(prisma).insertItem({
          spaceId: w.spaceId,
          userId: w.userId,
          kind: "chat",
          blockKind: "takeover",
          title: "t",
          question: "Take control of the browser?",
          rule: "must_ask",
          class: null,
          askers: [
            {
              botId: w.botId,
              threadId: w.threadId,
              state: "waiting",
              askedAt: new Date().toISOString(),
              runId,
              messageId: card.id,
            },
          ],
          workItemId: null,
        });
      });
    // The card is written while its run waits (the DB refuses a card on an ended run), then the
    // run is cancelled.
    const cancelledRun = await run(w, "waiting_takeover");
    const takeover = await chatCard(cancelledRun.id);
    await system(() =>
      prisma.run.update({ where: { id: cancelledRun.id }, data: { status: "cancelled" } }),
    );
    const stillWaits = await chatCard((await run(w, "waiting_takeover")).id);
    await system(() => refreshInboxItem(inbox(), takeover));
    await system(() => refreshInboxItem(inbox(), stillWaits));
    expect((await stateOf(w, takeover.id)).state).toBe("retired");
    // The same card whose run still waits for him stays.
    expect((await stateOf(w, stillWaits.id)).state).toBe("open");

    // D6: he removed the queued message; the run's cancellation ends its item as dropped by him
    // (no stall, nothing to tell), also when the item was written after the removal.
    forgetWorkEndingVerdicts();
    const removedMsg = await say(w, "Write zq-b.txt");
    await system(() =>
      prisma.message.update({ where: { id: removedMsg.id }, data: { queueState: "removed" } }),
    );
    const removedRun = await run(w, "cancelled", "user", removedMsg.id);
    const late = await work(w, {
      state: "working",
      stalledAt: null,
      runId: removedRun.id,
      sourceMessageId: removedMsg.id,
    });
    const lateCard = await item(w, { workItemId: late.id, kind: "prose" });
    let judgedOn = "";
    await system(() =>
      noteRunEnded(
        {
          prisma,
          config: ledger,
          endingJudge: async (_input: string) => {
            judgedOn = "called";
            const answer: WorkEndingAnswer = {
              handled: "not_done",
              reported: false,
              confidence: 0.9,
              progress: "",
            };
            return { answer, ms: 1 };
          },
        },
        removedRun,
        { status: "cancelled", statusReason: "removed from the queue" },
      ),
    );
    const lateRow = await system(() =>
      prisma.workItem.findUniqueOrThrow({ where: { id: late.id } }),
    );
    expect(lateRow.state).toBe("dropped");
    expect(lateRow.stalledAt).toBeNull();
    expect(lateRow.stallToldAt).not.toBeNull();
    expect((await stateOf(w, lateCard.id)).state).toBe("retired");
    void judgedOn;

    // D5: he edited a waiting task; the ending judge reads the edited brief, not his first words.
    forgetWorkEndingVerdicts();
    const first = await say(w, "Write zq-a.txt with a haiku");
    await system(() =>
      prisma.message.update({ where: { id: first.id }, data: { queueState: "edited" } }),
    );
    const editedRun = await run(w, "completed", "user", first.id);
    await system(() =>
      prisma.task.update({
        where: { id: editedRun.taskId },
        data: { prompt: "Write zq-limerick.txt with a limerick" },
      }),
    );
    await say(w, "Done: zq-limerick.txt has the limerick.", "bot", editedRun.id);
    await work(w, {
      state: "working",
      stalledAt: null,
      runId: editedRun.id,
      sourceMessageId: first.id,
    });
    const seen: string[] = [];
    await system(() =>
      noteRunEnded(
        {
          prisma,
          config: ledger,
          endingJudge: async (input: string) => {
            seen.push(input);
            return {
              answer: { handled: "done", reported: true, confidence: 0.9, progress: "written" },
              ms: 1,
            };
          },
        },
        editedRun,
        { status: "completed" },
      ),
    );
    expect(seen.join("\n")).toContain("zq-limerick.txt with a limerick");
    expect(seen.join("\n")).not.toContain("haiku");
  });

  it("reads a note before it becomes work: never stalled at birth, done is not his, a need is named", async () => {
    const w = await world();
    const old = new Date(Date.now() - 3 * 60 * 60_000);
    const make = async (title: string, notes: string, status = "parked") => {
      const row = await system(() =>
        prisma.scratchpadItem.create({
          data: {
            spaceId: w.spaceId,
            botId: w.botId,
            userId: w.userId,
            threadId: w.threadId,
            title,
            notes,
            status,
          },
        }),
      );
      await system(() =>
        prisma.$executeRawUnsafe(
          `UPDATE "scratchpad_items" SET "updatedAt" = $2 WHERE "id" = $1`,
          row.id,
          old,
        ),
      );
      return row;
    };
    const finished = await make(
      "Wave one openers",
      "Done: 20 openers drafted. Optional: a second read.",
    );
    const needs = await make("Terms page", "Waiting on him for the legal entity name and address.");
    const vague = await make("Article batch", "Waiting on him.");
    const elsewhere = await make("FAQ build", "Waiting on the web developer's report.");
    const open = await make("Draft the newsletter", "Outline written.", "open");
    const answers: Record<string, WorkNoteAnswer> = {
      [finished.title]: note({ handled: "done" }),
      [needs.title]: note({
        handled: "waiting_on_person",
        waitingOn: "owner",
        ownerNeed: "Give the legal entity name and registered address",
      }),
      [vague.title]: note({ handled: "waiting_on_person", waitingOn: "owner", ownerNeed: "" }),
      [elsewhere.title]: note({ handled: "waiting_on_person", waitingOn: "someone_else" }),
      [open.title]: note({ handled: "partly" }),
    };
    const calls: string[] = [];
    const deps = {
      prisma,
      config: { ...ledger, noteJudgeBatch: 10 },
      noteJudge: async (input: string) => {
        calls.push(input);
        const title = (JSON.parse(input) as { note: { title: string } }).note.title;
        return { answer: answers[title] ?? ("timeout" as const), ms: 1 };
      },
      onOwnerAttention: async (
        spaceId: string,
        items: Parameters<typeof ingestOwnerAttention>[2],
      ) => {
        await ingestOwnerAttention({ prisma, config }, spaceId, items);
      },
    };
    const stats = await system(() => runWorkLedgerPass(deps, w.spaceId));
    expect(stats).toMatchObject({ mirrored: 5, stalled: 0, told: 0 });
    expect(calls).toHaveLength(5);
    const byNote = async (id: string) =>
      system(() => prisma.workItem.findUniqueOrThrow({ where: { scratchpadItemId: id } }));
    expect(await byNote(finished.id)).toMatchObject({ state: "done_untold", stalledAt: null });
    expect(await byNote(needs.id)).toMatchObject({
      state: "waiting_on_owner",
      stateReason: "waiting on him: Give the legal entity name and registered address",
    });
    expect(await byNote(vague.id)).toMatchObject({ state: "waiting_on_agent", stalledAt: null });
    expect(await byNote(elsewhere.id)).toMatchObject({
      state: "waiting_on_agent",
      stalledAt: null,
    });
    const openRow = await byNote(open.id);
    expect(openRow).toMatchObject({ state: "open", stalledAt: null });
    // Its last progress is the note's own last change.
    expect(openRow.lastProgressAt.getTime()).toBe(old.getTime());
    // ONE inbox item, and it asks for the need itself.
    const open1 = await system(() =>
      createDecisionStore(prisma).listItems(w.spaceId, { state: "open" }),
    );
    expect(open1).toHaveLength(1);
    expect(open1[0]).toMatchObject({
      kind: "work",
      blockKind: "owner_need",
      question: "Give the legal entity name and registered address",
    });
    // A second pass: nothing read again, nothing stalled (the open one is in its first period).
    expect(await system(() => runWorkLedgerPass(deps, w.spaceId))).toMatchObject({
      stalled: 0,
      mirrored: 0,
    });
    expect(calls).toHaveLength(5);
    // A whole stall period later the open one stalls; the parked ones (the agent's own wait) do not.
    await system(() =>
      prisma.workItem.updateMany({
        where: { spaceId: w.spaceId },
        data: { createdAt: new Date(Date.now() - 31 * 60_000) },
      }),
    );
    expect(await system(() => runWorkLedgerPass(deps, w.spaceId))).toMatchObject({ stalled: 1 });
    expect((await byNote(open.id)).state).toBe("stalled");
    expect((await byNote(elsewhere.id)).state).toBe("waiting_on_agent");
    // The agent updates the "needs him" note as done: read again, done, the need card goes.
    await system(() =>
      prisma.scratchpadItem.update({
        where: { id: needs.id },
        data: { notes: "Done: got it from him in chat." },
      }),
    );
    answers[needs.title] = note({ handled: "done" });
    await system(() => runWorkLedgerPass(deps, w.spaceId));
    expect(await byNote(needs.id)).toMatchObject({ state: "done_untold" });
    const needCard = open1[0]!;
    expect((await stateOf(w, needCard.id)).state).toBe("retired");
    // A judge timeout on a new note: kept out of the inbox, read again by a later pass.
    const late = await make("Pricing page", "Waiting on him for the prices.");
    await system(() => runWorkLedgerPass(deps, w.spaceId));
    expect(await byNote(late.id)).toMatchObject({
      state: "waiting_on_agent",
      judgeBasis: "note_unjudged",
    });
    answers[late.title] = note({
      handled: "waiting_on_person",
      waitingOn: "owner",
      ownerNeed: "Name the three prices",
    });
    await system(() => runWorkLedgerPass(deps, w.spaceId));
    expect(await byNote(late.id)).toMatchObject({ state: "waiting_on_owner", judgeBasis: "note" });
    const attention = await system(() => ownerAttentionItems(prisma, { spaceId: w.spaceId }));
    expect(
      attention.filter((entry) => entry.kind === "owner_need").map((entry) => entry.reason),
    ).toEqual(["Name the three prices"]);
  });

  it("the sweep retires what later activity settled, keeps the rest, and keeps on a judge timeout", async () => {
    const w = await world();
    const twoHoursAgo = new Date(Date.now() - 3 * 60 * 60_000);
    const ask = await say(w, "Should I publish the post now?", "bot");
    const settledItem = await item(w, {
      kind: "prose",
      messageId: ask.id,
      question: "Should I publish the post now?",
      createdAt: twoHoursAgo,
    });
    const quiet = await item(w, { kind: "prose", question: "Which logo?", createdAt: twoHoursAgo });
    const young = await item(w, { kind: "prose", question: "Fresh one?" });
    // The agent later reports it done in the same chat.
    await say(w, "I went ahead after checking the brief: the post is published.", "bot");
    const replySeen: string[] = [];
    const deps = (reply: "settles" | "keeps" | "timeout"): RecheckDeps => ({
      ...inbox(),
      slotFree: () => true,
      replyJudge: async (input) => {
        replySeen.push(input.reply);
        if (reply === "timeout") return { answer: "timeout" };
        return {
          answer: {
            kind: "result",
            carriesResult: true,
            closesWork: true,
            question: "",
            options: [],
            recommended: "",
            blocked: "",
            settled: reply === "settles" ? (input.openItems ?? []).map((entry) => entry.id) : [],
            confidence: 0.9,
          },
        };
      },
      settledJudge: async () => ({ answer: "timeout", ms: 1 }),
    });
    // Judge timeout: everything stays.
    let out = await system(() =>
      recheckSpaceInbox(deps("timeout"), { spaceId: w.spaceId, apply: true }),
    );
    expect(out.map((entry) => entry.action)).toEqual(["keep", "keep"]);
    expect((await stateOf(w, settledItem.id)).state).toBe("open");
    // The young item is not due; the quiet one (nothing new in its chat... the same chat moved, so
    // it is read too) stays when the judge says so.
    await system(() =>
      prisma.$executeRawUnsafe(
        `UPDATE "owner_inbox_items" SET "recheckedAt" = NULL WHERE "spaceId" = $1`,
        w.spaceId,
      ),
    );
    out = await system(() => recheckSpaceInbox(deps("keeps"), { spaceId: w.spaceId, apply: true }));
    expect(out.every((entry) => entry.action === "keep")).toBe(true);
    await system(() =>
      prisma.$executeRawUnsafe(
        `UPDATE "owner_inbox_items" SET "recheckedAt" = NULL WHERE "spaceId" = $1`,
        w.spaceId,
      ),
    );
    // A dry run writes nothing.
    out = await system(() =>
      recheckSpaceInbox(deps("settles"), { spaceId: w.spaceId, apply: false, all: true }),
    );
    expect(out.find((entry) => entry.id === settledItem.id)?.action).toBe("retire");
    expect((await stateOf(w, settledItem.id)).state).toBe("open");
    out = await system(() =>
      recheckSpaceInbox(deps("settles"), { spaceId: w.spaceId, apply: true }),
    );
    expect(out.find((entry) => entry.id === settledItem.id)).toMatchObject({
      action: "retire",
      basis: "settled_later",
    });
    const retired = await stateOf(w, settledItem.id);
    expect(retired).toMatchObject({ state: "retired" });
    expect(retired.retiredReason).toContain("later messages");
    expect(replySeen.some((text) => text.includes("the post is published"))).toBe(true);
    expect((await stateOf(w, young.id)).state).toBe("open");
    void quiet;
    // Nothing new since the last reading: no judge call at all.
    const calls = replySeen.length;
    await system(() =>
      prisma.$executeRawUnsafe(
        `UPDATE "owner_inbox_items" SET "recheckedAt" = now() - interval '3 hours' WHERE "spaceId" = $1`,
        w.spaceId,
      ),
    );
    await system(() =>
      prisma.$executeRawUnsafe(
        `UPDATE "messages" SET "createdAt" = now() - interval '4 hours' WHERE "threadId" = $1`,
        w.threadId,
      ),
    );
    out = await system(() =>
      recheckSpaceInbox(deps("settles"), { spaceId: w.spaceId, apply: true }),
    );
    expect(out.every((entry) => entry.basis === "nothing_new" && !entry.judged)).toBe(true);
    expect(replySeen.length).toBe(calls);
  });

  it("re-asks a question filed on a judge timeout: decided goes the decided path, his stays", async () => {
    const w = await world();
    const old = new Date(Date.now() - 3 * 60 * 60_000);
    // A prose ask of an ended run, filed on a timeout.
    const ended = await run(w, "completed", "follow_up");
    const prose = await say(w, "Do you approve the shorter opener?", "bot", ended.id);
    const timedOut = await item(w, {
      kind: "prose",
      runId: ended.id,
      messageId: prose.id,
      question: "Do you approve the shorter opener?",
      createdAt: old,
      decisionBasis: "judge_timeout",
    });
    // A card whose run still waits (in another chat), filed on a timeout before 1.54 (no basis
    // kept, no class).
    const w2 = await system(async () => {
      const bot = await prisma.bot.create({
        data: { spaceId: w.spaceId, userId: w.userId, name: "Writer", color: "test-color" },
      });
      const thread = await prisma.thread.create({
        data: { spaceId: w.spaceId, userId: w.userId, botId: bot.id },
      });
      return { ...w, botId: bot.id, threadId: thread.id };
    });
    const waiting = await run(w2, "waiting_input", "user");
    const blocks: MessageBlock[] = [
      {
        kind: "ask",
        text: "Which folder for the drafts?",
        status: "pending",
        actions: [
          { id: "choice-1", label: "drafts/" },
          { id: "choice-2", label: "out/" },
        ],
      },
    ];
    const card = await system(() =>
      createThreadMessage(prisma, {
        threadId: w2.threadId,
        role: "bot",
        botId: w2.botId,
        runId: waiting.id,
        blocks,
      }),
    );
    const legacy = await item(w2, {
      kind: "ask",
      runId: waiting.id,
      messageId: card.id,
      question: "Which folder for the drafts?",
      createdAt: old,
    });
    // A real verdict that was his: never re-asked.
    const flagged = await item(w, {
      kind: "prose",
      runId: ended.id,
      question: "Pay the invoice?",
      createdAt: old,
      decisionBasis: "flag",
      klass: "technical",
    });
    expect(filedOnJudgeTimeout(legacy, "user")).toBe(true);
    expect(filedOnJudgeTimeout(flagged, "user")).toBe(false);
    expect(filedOnJudgeTimeout({ ...legacy }, "created")).toBe(false);
    const asked: string[] = [];
    let next: ResolvedDecision | "timeout" = "timeout";
    const deps: RecheckDeps = {
      ...inbox(),
      slotFree: () => true,
      readStanding: async () => "",
      decisionJudge: async (input) => {
        asked.push(input.pending.question);
        const v =
          next === "timeout"
            ? verdict({ basis: "judge_timeout", decided: false, rule: "must_ask", class: null })
            : next;
        return {
          action: "judged",
          verdict: v,
          precedents: { vector: undefined, standing: [], earlier: [] },
          judgeMs: 1,
        };
      },
      replyJudge: async () => ({ answer: "timeout" }),
      settledJudge: async () => ({ answer: "timeout", ms: 1 }),
    };
    // Timeout again: both stay.
    let out = await system(() =>
      recheckSpaceInbox(deps, { spaceId: w.spaceId, apply: true, all: true }),
    );
    expect(out.filter((entry) => entry.basis === "reask_no_verdict")).toHaveLength(2);
    expect(asked.sort()).toEqual([
      "Do you approve the shorter opener?",
      "Which folder for the drafts?",
    ]);
    // Now the judge decides both for him.
    next = verdict({});
    out = await system(() =>
      recheckSpaceInbox(deps, { spaceId: w.spaceId, apply: true, all: true }),
    );
    expect(
      out
        .filter((entry) => entry.action === "decided")
        .map((entry) => entry.id)
        .sort(),
    ).toEqual([timedOut.id, legacy.id].sort());
    // The flagged one was never put to the judge.
    expect(asked.filter((question) => question === "Pay the invoice?")).toHaveLength(0);
    // Decision rows, one per item, decided by the agent side.
    const decisions = await system(() =>
      prisma.$queryRawUnsafe<Array<{ source: string; decidedBy: string; choice: string }>>(
        `SELECT "source", "decidedBy", "choice" FROM "decisions" WHERE "spaceId" = $1`,
        w.spaceId,
      ),
    );
    expect(decisions).toHaveLength(2);
    expect(
      decisions.every((row) => row.source === "inbox_recheck" && row.decidedBy === "agent"),
    ).toBe(true);
    // The waiting run got the decision as its answer; the ended one a continuation run.
    expect(answered.find((entry) => entry.runId === waiting.id)?.answer).toContain(
      "Decided for the owner",
    );
    const continuation = await system(() =>
      prisma.run.findFirst({
        where: { threadId: w.threadId, clientNonce: `decided:recheck:${timedOut.id}` },
      }),
    );
    expect(continuation).toMatchObject({ trigger: "follow_up", status: "queued" });
    const timedOutRow = await stateOf(w, timedOut.id);
    expect(timedOutRow.state).toBe("retired");
    expect(timedOutRow.retiredReason).toContain("Decided for you: Use the shorter opener");
    expect(timedOutRow.decisionId).toBeTruthy();
    expect((await stateOf(w, legacy.id)).state).toBe("retired");
    expect((await stateOf(w, flagged.id)).state).toBe("open");
    // His by the judge's reading now: it stays and is not re-asked again.
    const third = await item(w, {
      kind: "prose",
      runId: ended.id,
      question: "Which tagline?",
      createdAt: old,
      decisionBasis: "judge_timeout",
    });
    next = verdict({ decided: false, rule: "must_ask", basis: "policy", class: "brand_taste" });
    out = await system(() =>
      recheckSpaceInbox(deps, { spaceId: w.spaceId, apply: true, all: true }),
    );
    expect(out.find((entry) => entry.id === third.id)?.action).toBe("keep");
    expect((await stateOf(w, third.id)).decisionBasis).toBe("policy");
    const before = asked.length;
    await system(() => recheckSpaceInbox(deps, { spaceId: w.spaceId, apply: true, all: true }));
    expect(asked.length).toBe(before);
  });
});

/**
 * Fork (FORK.md 1.58, live 1129g D24): two agents asked the same words about different brands'
 * pages; dedupe merged them and one agent's reply retired the card for both.
 */
describePostgres("one card per subject, one asker's part settled alone (PostgreSQL, 1.58)", () => {
  let prisma: PrismaClient;
  let db: ReturnType<typeof createDb>;
  const owners: string[] = [];
  beforeAll(() => {
    db = createDb(process.env.DATABASE_URL!);
    prisma = db.prisma;
  });
  afterAll(async () => {
    if (!db) return;
    await system(async () => {
      await prisma.organization.deleteMany({ where: { id: { in: owners } } });
      await prisma.user.deleteMany({ where: { id: { in: owners } } });
    });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  const env = { DECISION_JUDGE_URL: "http://judge.test/v1", DECISION_JUDGE_MODEL: "fixture" };
  const judgeConfig = { ...decisionsConfig(env), inboxDedupe: true, inboxRetire: true };
  const vector = Array.from({ length: 1024 }, (_, index) => (index === 0 ? 1 : 0));
  let answer: () => unknown = () => ({ same: [] });
  const judged: string[] = [];
  const deps = () => ({
    prisma,
    events: { answerRunInput: async () => true, notify: async () => undefined },
    jobs: { enqueue: async () => undefined },
    embedder: { embed: async () => vector },
    config: judgeConfig,
    judge: {
      env,
      fetchImpl: (async (_url: string, init: { body: string }) => {
        judged.push(init.body);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{ message: { content: JSON.stringify(answer()) }, finish_reason: "stop" }],
          }),
        };
      }) as never,
    },
  });

  async function space() {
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
      const agent = async (name: string) => {
        const bot = await prisma.bot.create({
          data: { spaceId: id, userId: id, name, color: "test-color" },
        });
        const thread = await prisma.thread.create({
          data: { spaceId: id, userId: id, botId: bot.id },
        });
        return { botId: bot.id, threadId: thread.id };
      };
      return { spaceId: id, userId: id, a: await agent("Agent A"), b: await agent("Agent B") };
    });
  }
  const brief = (
    w: { spaceId: string; userId: string },
    who: { botId: string; threadId: string },
    title: string,
  ) =>
    system(async () => {
      const briefId = randomUUID();
      await prisma.$executeRawUnsafe(
        `INSERT INTO "briefs" ("id","spaceId","botId","userId","threadId","title","createdAt","updatedAt")
         VALUES ($1,$2,$3,$4,$5,$6,now(),now())`,
        briefId,
        w.spaceId,
        who.botId,
        w.userId,
        who.threadId,
        title,
      );
      return briefId;
    });
  const ask = (
    w: { spaceId: string; userId: string },
    who: { botId: string; threadId: string },
    workItemId?: string,
  ) =>
    system(() =>
      trackInboxCard(deps(), {
        spaceId: w.spaceId,
        userId: w.userId,
        botId: who.botId,
        threadId: who.threadId,
        messageId: randomUUID(),
        workItemId,
        card: {
          kind: "prose",
          blockKind: "prose",
          question: "May I start building the landing page index.html now?",
          options: [],
          ownerOnly: false,
        },
      }),
    );

  it("live D24: different briefs or work items never merge; across agents the judge must name the subject", async () => {
    const w = await space();
    // Different briefs (two brands): never one item, even with a judge that says \"same\".
    await brief(w, w.a, "Ashgrove Wick landing page");
    await brief(w, w.b, "Tallow & Leaf landing page");
    const first = await ask(w, w.b);
    answer = () => ({
      same: [{ id: first.item.id, same: true, subject: "the page", confidence: 0.99 }],
    });
    const before = judged.length;
    const second = await ask(w, w.a);
    expect(second.outcome).toBe("created");
    expect(second.item.id).not.toBe(first.item.id);
    // The guard runs before the judge: it was never asked about the other brand's question.
    expect(judged.length).toBe(before);

    // Different work items, no brief: the same.
    const v = await space();
    const workA = await system(() =>
      prisma.workItem.create({
        data: {
          spaceId: v.spaceId,
          userId: v.userId,
          threadId: v.a.threadId,
          ownerBotId: v.a.botId,
          title: "Ashgrove page",
        },
      }),
    );
    const workB = await system(() =>
      prisma.workItem.create({
        data: {
          spaceId: v.spaceId,
          userId: v.userId,
          threadId: v.b.threadId,
          ownerBotId: v.b.botId,
          title: "Tallow page",
        },
      }),
    );
    const one = await ask(v, v.b, workB.id);
    answer = () => ({
      same: [{ id: one.item.id, same: true, subject: "the page", confidence: 0.99 }],
    });
    expect((await ask(v, v.a, workA.id)).outcome).toBe("created");

    // No work known: the judge sees the words; \"same\" across agents with no subject named is
    // two items, with a subject named it is one, and the judge got each asker's work.
    const u = await space();
    const base = await ask(u, u.b);
    answer = () => ({ same: [{ id: base.item.id, same: true, confidence: 0.99 }] });
    expect((await ask(u, u.a)).outcome).toBe("created");
    answer = () => ({
      same: [{ id: base.item.id, same: true, subject: "the shared studio site", confidence: 0.99 }],
    });
    const merged = await ask(u, u.a);
    expect(merged.outcome).toBe("merged");
    expect(merged.item.id).toBe(base.item.id);

    // One asker's reply settles its own part only: the card stays for the other.
    const part = await system(() =>
      retireAskerPart(deps(), {
        item: merged.item,
        botId: u.a.botId,
        threadId: u.a.threadId,
        reason: "settled",
        basis: "settled_in_reply",
      }),
    );
    expect(part.state).toBe("open");
    expect(part.askers.map((entry) => [entry.botId, entry.state]).sort()).toEqual(
      [
        [u.a.botId, "retired"],
        [u.b.botId, "waiting"],
      ].sort(),
    );
    // The last asker's part retires the item.
    const last = await system(() =>
      retireAskerPart(deps(), {
        item: part,
        botId: u.b.botId,
        threadId: u.b.threadId,
        reason: "settled",
        basis: "settled_in_reply",
      }),
    );
    expect(last.state).toBe("retired");
  });

  it("live D23: an approval question folds into the open brief or direction card whatever the verdict", async () => {
    const w = await space();
    const input = (question: string) => ({
      ...w.a,
      spaceId: w.spaceId,
      botName: "Agent A",
      question,
    });
    // No open card: nothing to fold into, the judge is not asked.
    const before = judged.length;
    expect(await system(() => ownerCardForQuestion(deps(), input("Approve?")))).toBeUndefined();
    expect(judged.length).toBe(before);
    const briefId = await brief(w, w.a, "Quillon toy company site v2");
    answer = () => ({ same: [{ id: briefId, same: true, confidence: 0.95 }] });
    expect(
      await system(() =>
        ownerCardForQuestion(
          deps(),
          input("Do you approve the new children's toy company brief for Quillon?"),
        ),
      ),
    ).toEqual({ id: briefId, kind: "brief" });
    // A different question (the judge says so): its own card.
    answer = () => ({ same: [{ id: briefId, same: false, confidence: 0.9 }] });
    expect(
      await system(() => ownerCardForQuestion(deps(), input("Which domain should I register?"))),
    ).toBeUndefined();
    // A pending direction change listing this chat's work is a card too.
    const changeId = randomUUID();
    await system(() =>
      prisma.$executeRawUnsafe(
        `INSERT INTO "direction_changes" ("id","spaceId","botId","userId","threadId","key","statement","items","status")
         VALUES ($1,$2,$3,$4,$5,'positioning','We are a toy company.',$6::jsonb,'pending')`,
        changeId,
        w.spaceId,
        w.b.botId,
        w.userId,
        w.b.threadId,
        JSON.stringify([
          {
            id: "W1",
            type: "brief",
            refId: briefId,
            title: "Quillon site",
            threadId: w.a.threadId,
            botId: w.a.botId,
            recommended: "adapt",
          },
        ]),
      ),
    );
    answer = () => ({ same: [{ id: changeId, same: true, confidence: 0.9 }] });
    expect(
      await system(() =>
        ownerCardForQuestion(deps(), input("Shall I adapt the site to the toy company direction?")),
      ),
    ).toEqual({ id: changeId, kind: "direction" });
    // No verdict (the judge fails): filed as its own card.
    answer = () => "not json";
    expect(await system(() => ownerCardForQuestion(deps(), input("Approve?")))).toBeUndefined();
  });

  it("live D24: the judge is shown each asker's work", async () => {
    const w = await space();
    await brief(w, w.a, "Ashgrove Wick landing page");
    const first = await ask(w, w.b);
    answer = () => ({ same: [] });
    await ask(w, w.a);
    const body = JSON.parse(judged.at(-1) ?? "{}") as { messages: Array<{ content: string }> };
    const content = body.messages.at(-1)?.content ?? "";
    expect(content).toContain("Ashgrove Wick landing page");
    expect(first.outcome).toBe("created");
  });

  // Fork (FORK.md 1.66, journey 46g flake): the run's own filing (worker) and a reconcile pass
  // (the API's list) tracked the same question card at once; both found nothing yet and the card
  // was filed twice. The same card tracked concurrently is one item.
  it("1.66: the same card tracked concurrently is filed once", async () => {
    for (const kind of ["ask", "prose"] as const) {
      const w = await space();
      answer = () => ({ same: [] });
      const messageId = randomUUID();
      const track = () =>
        system(() =>
          trackInboxCard(deps(), {
            spaceId: w.spaceId,
            userId: w.userId,
            botId: w.a.botId,
            threadId: w.a.threadId,
            messageId,
            card: {
              kind,
              blockKind: kind,
              question: "Which city should I use?",
              options: kind === "ask" ? [{ id: "o1", label: "Dhaka" }] : [],
              ownerOnly: false,
            },
          }),
        );
      const results = await Promise.all([track(), track(), track(), track()]);
      const ids = new Set(results.map((result) => result.item.id));
      expect(ids.size).toBe(1);
      expect(results.filter((result) => result.outcome === "created")).toHaveLength(1);
      const open = await system(() =>
        createDecisionStore(prisma).listItems(w.spaceId, { state: "open" }),
      );
      expect(open).toHaveLength(1);
      expect(open[0]!.askers).toHaveLength(1);
    }
  });
});
