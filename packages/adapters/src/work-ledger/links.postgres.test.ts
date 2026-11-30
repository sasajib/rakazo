import { randomUUID } from "node:crypto";
import type { MessageBlock } from "@rakazo/contracts";
import type {
  GateJudgeAnswer,
  JudgeOverhead,
  WorkEndingAnswer,
  WorkIntakeAnswer,
} from "@rakazo/core";
import {
  asSystem,
  createDb,
  createThreadMessageInTransaction,
  runAsSystem,
  runAsTenant,
  storedMessageBlocks,
} from "@rakazo/db";
import { describe, expect, it } from "vitest";
import type { BriefRun } from "../briefs/briefs.js";
import {
  applyBriefDecision,
  briefPromptState,
  pickBriefDirection,
  writeBrief,
} from "../briefs/briefs.js";
import { briefConfig } from "../briefs/config.js";
import { createBriefStore } from "../briefs/store.js";
import { workLedgerConfig } from "./config.js";
import { forgetWorkEndingVerdicts, noteRunEnded, recordWorkFromMessage } from "./ledger.js";
import {
  BRIEF_WAIT_PREFIX,
  mergedRequestIds,
  noteQueueItemsMerged,
  noteQueueItemsRemoved,
  ownerAttentionItems,
  QUEUE_REMOVED_REASON,
  WORK_MERGED_PREFIX,
} from "./links.js";
import { runWorkLedgerPass } from "./stall-watch.js";

const runtimeUrl = process.env.DATABASE_URL;
const migrationUrl = process.env.DATABASE_MIGRATION_URL;
const describePostgres =
  process.env.VERIFY_DATABASE === "1" && runtimeUrl && migrationUrl && runtimeUrl !== migrationUrl
    ? describe
    : describe.skip;

const LARGE_TASTE: GateJudgeAnswer = {
  isWork: true,
  effort: "large",
  taste: "high",
  outward: true,
  coveredBy: null,
  confidence: 0.9,
  reason: "",
};
const TASK: WorkIntakeAnswer = {
  kind: "task",
  confidence: 0.9,
  title: "Agency website",
  workstream: null,
  workstreamConfidence: 0,
  workstreamTitle: "",
};
const NOT_DONE: WorkEndingAnswer = {
  handled: "not_done",
  reported: false,
  confidence: 0.9,
  progress: "wrote the brief",
};
const BRIEF_ARGS = {
  title: "Agency website",
  goal: "A site that wins small-business clients for the agency.",
  done_when: ["Home, Services and Contact exist", "Headline approved", "Works on a phone"],
  questions: [{ question: "How do we position ourselves?", recommended: "AI-native agency" }],
};

async function world(name: string) {
  const db = createDb(runtimeUrl!);
  const fixtures = asSystem(db.prisma);
  const organizationId = randomUUID();
  const userId = randomUUID();
  await fixtures.user.create({
    data: { id: userId, name: "Owner", email: `${userId}@rakazo.test` },
  });
  await fixtures.organization.create({
    data: { id: organizationId, slug: organizationId, name, createdAt: new Date() },
  });
  const space = await fixtures.space.create({
    data: { id: randomUUID(), organizationId, name: "Space" },
  });
  const bot = await fixtures.bot.create({
    data: { spaceId: space.id, userId, name: "Chief", color: "gray" },
  });
  const thread = await fixtures.thread.create({
    data: { spaceId: space.id, botId: bot.id, userId },
  });
  const base = { spaceId: space.id, botId: bot.id, threadId: thread.id, userId };
  /** A message of the owner (or a card tap, with its nonce) and the run it starts. */
  const turn = async (
    text: string,
    options: { nonce?: string; status?: string; queued?: boolean } = {},
  ): Promise<BriefRun & { sourceMessageId: string }> =>
    db.prisma.$transaction(async (tx) => {
      const message = await createThreadMessageInTransaction(tx, {
        threadId: thread.id,
        role: "user",
        blocks: [{ kind: "text", text }],
        ...(options.nonce ? { clientNonce: options.nonce } : {}),
      });
      const task = await tx.task.create({ data: { ...base, prompt: text, status: "running" } });
      const run = await tx.run.create({
        data: {
          ...base,
          taskId: task.id,
          status: options.status ?? (options.queued ? "queued" : "running"),
          trigger: "user",
          sourceMessageId: message.id,
          startedAt: options.queued ? null : new Date(),
          ...(options.queued ? { chatTask: true } : {}),
        },
      });
      return { ...base, id: run.id, trigger: "user", sourceMessageId: message.id };
    });
  const item = (
    run: { id: string; sourceMessageId: string },
    title: string,
    data: Record<string, unknown> = {},
  ) =>
    db.prisma.workItem.create({
      data: {
        spaceId: space.id,
        userId,
        threadId: thread.id,
        ownerBotId: bot.id,
        sourceMessageId: run.sourceMessageId,
        runId: run.id,
        title,
        state: "working",
        ...data,
      },
    });
  const briefCards = async () => {
    const rows = await db.prisma.message.findMany({
      where: { threadId: thread.id, role: "bot" },
      orderBy: { seq: "asc" },
      select: { id: true, blocks: true },
    });
    return rows.flatMap((row) =>
      storedMessageBlocks(row).filter(
        (block): block is Extract<MessageBlock, { kind: "brief" }> => block.kind === "brief",
      ),
    );
  };
  const cleanup = async () => {
    await fixtures.space.deleteMany({ where: { organizationId } }).catch(() => undefined);
    await fixtures.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
    await fixtures.user.delete({ where: { id: userId } }).catch(() => undefined);
    await db.prisma.$disconnect();
    await db.pool.end();
  };
  return {
    db,
    base,
    turn,
    item,
    briefCards,
    cleanup,
    deps: { prisma: db.prisma },
    actor: { spaceId: space.id, userId },
  };
}

const judgeOf = (answer: GateJudgeAnswer) => async () => ({ answer, ms: 5, model: "test" });

/** Fork (integration 1129): the work ledger, the chat queue and briefs name each other. */
describePostgres("work ledger links under PostgreSQL (integration 1129)", () => {
  it("a brief and its cards carry the work item; the item waits on the owner while the brief does", async () => {
    const w = await world("Links brief");
    // The verdict is read from the prompt state here: the first model call waits for it.
    const config = briefConfig({ BRIEF_GATE_FIRST_CALL_WAIT_MS: "30000" });
    const ledger = { ...workLedgerConfig({}), workstreams: false };
    forgetWorkEndingVerdicts();
    try {
      await runAsTenant(w.actor, async () => {
        const store = createBriefStore(w.db.prisma);
        const owner = { ownerStartedRun: true, botName: "Chief", config };
        const big = await w.turn("design the website for our agency");
        const work = await w.item(big, "Agency website");
        // What the run waited for its judges is reported once (run.judge_overhead_ms).
        const waited: JudgeOverhead[] = [];
        await briefPromptState(w.deps, big, {
          ...owner,
          gateJudge: judgeOf(LARGE_TASTE),
          directionChange: async () => undefined,
          onJudged: (overhead) => void waited.push(overhead),
        });
        expect(waited).toHaveLength(1);
        expect(Object.keys(waited[0]!.judges).sort()).toEqual(["brief_gate", "direction_change"]);
        // Together, not one after the other: the wait is the slower judge, not the sum.
        expect(waited[0]!.waitMs).toBeGreaterThanOrEqual(
          Math.max(...Object.values(waited[0]!.judges)),
        );
        expect(waited[0]!.timedOut).toEqual([]);
        // A resumed run reads its stored verdict: no judge, nothing reported.
        await briefPromptState(w.deps, big, {
          ...owner,
          onJudged: (overhead) => void waited.push(overhead),
        });
        expect(waited).toHaveLength(1);
        const written = await writeBrief(w.deps, big, BRIEF_ARGS, {
          ownerStartedRun: true,
          config,
        });
        expect(written).toMatchObject({ ok: true, status: "pending" });
        const briefId = String(written.briefId);

        // Both rows name each other, and so does the card he sees.
        expect((await store.get(briefId))?.workItemId).toBe(work.id);
        expect((await w.briefCards()).at(-1)).toMatchObject({ briefId, workItemId: work.id });
        let row = await w.db.prisma.workItem.findUniqueOrThrow({ where: { id: work.id } });
        expect(row).toMatchObject({
          briefId,
          state: "waiting_on_owner",
          stateReason: BRIEF_WAIT_PREFIX,
        });

        // The run that wrote the brief ends without the work done: the item still waits on HIM
        // (it is not left open for the stall watch to remind the agent about).
        await w.db.prisma.run.update({
          where: { id: big.id },
          data: { status: "completed", completedAt: new Date() },
        });
        await noteRunEnded(
          {
            prisma: w.db.prisma,
            config: ledger,
            endingJudge: async () => ({ answer: NOT_DONE, ms: 1 }),
          },
          big,
          { status: "completed", replyText: "The brief is on the card." },
        );
        row = await w.db.prisma.workItem.findUniqueOrThrow({ where: { id: work.id } });
        expect(row).toMatchObject({ state: "waiting_on_owner", stateReason: BRIEF_WAIT_PREFIX });

        // One read of what waits on him names the brief and its item.
        const waiting = await ownerAttentionItems(w.db.prisma, w.actor);
        expect(waiting).toEqual([
          expect.objectContaining({
            key: `brief_awaiting_owner:${briefId}`,
            kind: "brief_awaiting_owner",
            reason: BRIEF_WAIT_PREFIX,
            workItemId: work.id,
            briefId,
            threadId: w.base.threadId,
            actions: ["approve", "change", "skip"],
          }),
        ]);

        // He approves: the item no longer waits on him, and the run his answer starts carries it.
        await applyBriefDecision(w.deps, (await store.get(briefId))!, "approve", "click");
        row = await w.db.prisma.workItem.findUniqueOrThrow({ where: { id: work.id } });
        expect(row).toMatchObject({ state: "open", stateReason: "he answered the brief" });
        const next = await w.turn("Approved.", { nonce: `brief:${briefId}:approve` });
        await briefPromptState(w.deps, next, owner);
        row = await w.db.prisma.workItem.findUniqueOrThrow({ where: { id: work.id } });
        expect(row).toMatchObject({ state: "working", runId: next.id, stateReason: null });
        expect(await ownerAttentionItems(w.db.prisma, w.actor)).toEqual([]);

        // The directions card carries the item too, and the item waits for his pick.
        const posted = await writeBrief(
          w.deps,
          next,
          {
            id: briefId,
            directions: [
              { title: "Bold", summary: "Big type, one colour" },
              { title: "Calm", summary: "White space, serif" },
            ],
          },
          { ownerStartedRun: true, config },
        );
        expect(posted).toMatchObject({ ok: true, status: "pending" });
        expect((await w.briefCards()).at(-1)).toMatchObject({
          view: "directions",
          workItemId: work.id,
        });
        row = await w.db.prisma.workItem.findUniqueOrThrow({ where: { id: work.id } });
        expect(row.state).toBe("waiting_on_owner");
        expect(row.stateReason).toBe(`${BRIEF_WAIT_PREFIX} (pick a direction)`);
        expect((await ownerAttentionItems(w.db.prisma, w.actor))[0]).toMatchObject({
          kind: "brief_awaiting_owner",
          actions: ["pick", "own_reference"],
        });
        const brief = (await store.get(briefId))!;
        await pickBriefDirection(w.deps, brief, { directionId: brief.directions[0]!.id });
        row = await w.db.prisma.workItem.findUniqueOrThrow({ where: { id: work.id } });
        expect(row.state).toBe("open");
      });
    } finally {
      await w.cleanup();
    }
  });

  it("an item the intake judge made after the brief is linked then, and the card is stamped", async () => {
    const w = await world("Links late");
    // The verdict is read from the prompt state here: the first model call waits for it.
    const config = briefConfig({ BRIEF_GATE_FIRST_CALL_WAIT_MS: "30000" });
    try {
      await runAsTenant(w.actor, async () => {
        const big = await w.turn("design the logo");
        await briefPromptState(w.deps, big, {
          ownerStartedRun: true,
          botName: "Chief",
          config,
          gateJudge: judgeOf(LARGE_TASTE),
        });
        const written = await writeBrief(w.deps, big, BRIEF_ARGS, {
          ownerStartedRun: true,
          config,
        });
        const briefId = String(written.briefId);
        expect((await w.briefCards()).at(-1)?.workItemId).toBeUndefined();
        const outcome = await recordWorkFromMessage(
          {
            prisma: w.db.prisma,
            embedder: null,
            config: { ...workLedgerConfig({}), workstreams: false },
            intakeJudge: async () => ({ answer: TASK, ms: 1 }),
          },
          { ...w.base, messageId: big.sourceMessageId, text: "design the logo", runIds: [big.id] },
        );
        expect(outcome).toMatchObject({ tracked: true, created: true });
        const itemId = outcome.tracked ? outcome.itemId : "";
        expect((await createBriefStore(w.db.prisma).get(briefId))?.workItemId).toBe(itemId);
        expect((await w.briefCards()).at(-1)).toMatchObject({ briefId, workItemId: itemId });
        expect(
          await w.db.prisma.workItem.findUniqueOrThrow({ where: { id: itemId } }),
        ).toMatchObject({ briefId, state: "waiting_on_owner", stateReason: BRIEF_WAIT_PREFIX });
      });
    } finally {
      await w.cleanup();
    }
  });

  it("a removed queue item drops its work item; merged items are closed as merged into the kept one", async () => {
    const w = await world("Links queue");
    try {
      await runAsTenant(w.actor, async () => {
        const [one, two, three, four] = [
          await w.turn("write the article", { queued: true }),
          await w.turn("add the author box", { queued: true }),
          await w.turn("translate it to Bangla", { queued: true }),
          await w.turn("post it to the blog", { queued: true }),
        ];
        const items = [
          await w.item(one!, "Write the article"),
          await w.item(two!, "Add the author box"),
          await w.item(three!, "Translate it to Bangla"),
          await w.item(four!, "Post it to the blog"),
        ];
        const state = async (index: number) =>
          w.db.prisma.workItem.findUniqueOrThrow({ where: { id: items[index]!.id } });

        // Removed: dropped by him, nothing to tell, never "stalled".
        const removed = await noteQueueItemsRemoved(w.db.prisma, {
          spaceId: w.base.spaceId,
          runIds: [four!.id],
          messageIds: [four!.sourceMessageId],
        });
        expect(removed.itemIds).toEqual([items[3]!.id]);
        expect(await state(3)).toMatchObject({
          state: "dropped",
          stateReason: QUEUE_REMOVED_REASON,
        });
        expect((await state(3)).closedAt).not.toBeNull();
        expect((await state(3)).stallToldAt).not.toBeNull();

        // Merged: the first keeps its item; the others are closed as merged into it and point at
        // the run that does their work.
        const sources = [one!, two!, three!].map((run) => run.sourceMessageId);
        await w.db.prisma.run.update({
          where: { id: one!.id },
          data: { queueSourceMessageIds: sources },
        });
        const merged = await noteQueueItemsMerged(w.db.prisma, {
          spaceId: w.base.spaceId,
          keepRunId: one!.id,
          keepMessageIds: [one!.sourceMessageId],
          mergedRunIds: [two!.id, three!.id],
          mergedMessageIds: [two!.sourceMessageId, three!.sourceMessageId],
        });
        expect(merged.keptItemId).toBe(items[0]!.id);
        expect([...merged.itemIds].sort()).toEqual([items[1]!.id, items[2]!.id].sort());
        expect(await state(0)).toMatchObject({ state: "working", runId: one!.id });
        for (const index of [1, 2])
          expect(await state(index)).toMatchObject({
            state: "dropped",
            stateReason: `${WORK_MERGED_PREFIX}Write the article`,
            runId: one!.id,
          });
        // The kept item answers for every merged request.
        expect(await mergedRequestIds(w.db.prisma, await state(0))).toEqual(sources);

        // The pass leaves them alone: a cancelled waiting run is not stalled work.
        await asSystem(w.db.prisma).run.updateMany({
          where: { id: { in: [two!.id, three!.id, four!.id] } },
          data: { status: "cancelled", completedAt: new Date(Date.now() - 10 * 60_000) },
        });
      });
      await runAsSystem("links test", () =>
        runWorkLedgerPass(
          {
            prisma: w.db.prisma,
            embedder: null,
            config: { ...workLedgerConfig({}), workstreams: false },
          },
          w.base.spaceId,
        ),
      );
      const after = await asSystem(w.db.prisma).workItem.findMany({
        where: { spaceId: w.base.spaceId },
        select: { state: true },
      });
      expect(after.map((row) => row.state).sort()).toEqual([
        "dropped",
        "dropped",
        "dropped",
        "working",
      ]);
    } finally {
      await w.cleanup();
    }
  });

  it("with no item on the kept task, the earliest merged item moves to it", async () => {
    const w = await world("Links promote");
    try {
      await runAsTenant(w.actor, async () => {
        const keep = await w.turn("ok and also", { queued: true });
        const other = await w.turn("write the article", { queued: true });
        const second = await w.turn("add the author box", { queued: true });
        const first = await w.item(other, "Write the article");
        const later = await w.item(second, "Add the author box");
        const merged = await noteQueueItemsMerged(w.db.prisma, {
          spaceId: w.base.spaceId,
          keepRunId: keep.id,
          keepMessageIds: [keep.sourceMessageId],
          mergedRunIds: [other.id, second.id],
          mergedMessageIds: [other.sourceMessageId, second.sourceMessageId],
        });
        expect(merged.keptItemId).toBe(first.id);
        expect(
          await w.db.prisma.workItem.findUniqueOrThrow({ where: { id: first.id } }),
        ).toMatchObject({ state: "working", runId: keep.id });
        expect(
          await w.db.prisma.workItem.findUniqueOrThrow({ where: { id: later.id } }),
        ).toMatchObject({ state: "dropped", runId: keep.id });
      });
    } finally {
      await w.cleanup();
    }
  });

  it("ownerAttentionItems: stalled work and platform-parked workstreams, not what he parked himself", async () => {
    const w = await world("Links attention");
    try {
      await runAsTenant(w.actor, async () => {
        const run = await w.turn("add llms.txt");
        const mine = await w.turn("the AEO skills");
        const stream = await w.db.prisma.workstream.create({
          data: {
            spaceId: w.base.spaceId,
            userId: w.base.userId,
            title: "Site SEO",
            state: "parked",
            stateReason: 'parked when "Podcast" started (over the cap)',
            ownerBotId: w.base.botId,
          },
        });
        const his = await w.db.prisma.workstream.create({
          data: {
            spaceId: w.base.spaceId,
            userId: w.base.userId,
            title: "Old idea",
            state: "parked",
          },
        });
        const stalled = await w.item(run, "Add llms.txt", {
          state: "stalled",
          stateReason: "nobody moved it for 30 minutes",
          stalledAt: new Date(),
          workstreamId: stream.id,
        });
        const parkedByHim = await w.item(mine, "AEO skills", {
          state: "stalled",
          stateReason: "parked by him",
          stalledAt: new Date(),
        });
        // Live 1129f D18 (FORK.md 1.57): what the cap parked waits on nobody unless asked for.
        const items = await ownerAttentionItems(w.db.prisma, w.actor);
        expect(items.map((entry) => entry.key)).toEqual([`stalled_work:${stalled.id}`]);
        expect(
          (await ownerAttentionItems(w.db.prisma, { ...w.actor, includeCapParked: true }))
            .map((entry) => entry.key)
            .sort(),
        ).toEqual([`parked_workstream:${stream.id}`, `stalled_work:${stalled.id}`].sort());
        expect(items.find((entry) => entry.kind === "stalled_work")).toMatchObject({
          refId: stalled.id,
          title: "Add llms.txt",
          reason: "nobody moved it for 30 minutes",
          botId: w.base.botId,
          threadId: w.base.threadId,
          workItemId: stalled.id,
          workstreamId: stream.id,
          inboxItemId: null,
          actions: ["reopen", "reassign", "done", "drop"],
        });
        const all = await ownerAttentionItems(w.db.prisma, {
          ...w.actor,
          includeParkedByOwner: true,
        });
        expect(all.map((entry) => entry.key)).toEqual(
          expect.arrayContaining([`stalled_work:${parkedByHim.id}`, `parked_workstream:${his.id}`]),
        );
        expect(all).toHaveLength(4);
        // Another person's read of the same Space sees none of it.
        expect(
          await ownerAttentionItems(w.db.prisma, { spaceId: w.base.spaceId, userId: randomUUID() }),
        ).toEqual([]);
      });
      // The pass hands the same list to the inbox seam.
      const seen: string[][] = [];
      await runAsSystem("links test", () =>
        runWorkLedgerPass(
          {
            prisma: w.db.prisma,
            embedder: null,
            config: { ...workLedgerConfig({}), workstreams: false, digest: false },
            onOwnerAttention: async (_space, items) => void seen.push(items.map((i) => i.kind)),
          },
          w.base.spaceId,
        ),
      );
      expect(seen).toHaveLength(1);
      expect([...seen[0]!].sort()).toEqual(["stalled_work"]);
    } finally {
      await w.cleanup();
    }
  });
});
