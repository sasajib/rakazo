import { randomUUID } from "node:crypto";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createDb, createThreadMessage, runAsSystem, runAsTenant } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createWorkLedgerService, workSendText } from "./work-ledger.js";

const describePostgres =
  process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;

/** Fork (FORK.md 1.45): the owner's work procedures against a real database. */
describePostgres("work ledger procedures (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let db: ReturnType<typeof createDb>;
  const owners: string[] = [];
  const system = <T>(fn: () => Promise<T>) => runAsSystem("work ledger api test", fn);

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
      const chief = await prisma.bot.create({
        data: { spaceId: id, userId: id, name: "Chief", color: "test-color" },
      });
      const developer = await prisma.bot.create({
        data: { spaceId: id, userId: id, name: "Developer", color: "test-color" },
      });
      const thread = await prisma.thread.create({
        data: { spaceId: id, userId: id, botId: chief.id },
      });
      const message = await createThreadMessage(prisma, {
        threadId: thread.id,
        role: "user",
        botId: chief.id,
        authorUserId: id,
        blocks: [{ kind: "text", text: "yes add me as a content writer" }],
      });
      const stream = await prisma.workstream.create({
        data: { spaceId: id, userId: id, title: "Site content", ownerBotId: chief.id },
      });
      const item = await prisma.workItem.create({
        data: {
          spaceId: id,
          userId: id,
          threadId: thread.id,
          sourceMessageId: message.id,
          ownerBotId: chief.id,
          title: "Add him as named content writer",
          state: "stalled",
          stateReason: "no progress for 40 minutes",
          stalledAt: new Date(),
          workstreamId: stream.id,
          delegations: [
            {
              botId: developer.id,
              runId: "r1",
              kind: "agent",
              title: "markup",
              state: "done",
              at: new Date().toISOString(),
            },
          ],
        },
      });
      return {
        actor: { spaceId: id, userId: id } as Actor,
        chief,
        developer,
        thread,
        message,
        item,
        stream,
      };
    });
  }

  it("lists his work with the agents' names, grouped by workstream data, and shows his own words", async () => {
    const w = await world();
    const service = createWorkLedgerService(prisma);
    const tenant = <T>(fn: () => Promise<T>) => runAsTenant(w.actor, fn);
    const { items } = await tenant(() => service.list(w.actor, { open: true }));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      title: "Add him as named content writer",
      state: "stalled",
      ownerBotName: "Chief",
      sourceMessageId: w.message.id,
      threadId: w.thread.id,
      workstreamId: w.stream.id,
      delegations: [{ botName: "Developer", state: "done" }],
    });
    expect((await tenant(() => service.list(w.actor, { states: ["done_told"] }))).items).toEqual(
      [],
    );
    expect((await tenant(() => service.list(w.actor, { botId: w.developer.id }))).items).toEqual(
      [],
    );
    const { item } = await tenant(() => service.get(w.actor, { id: w.item.id }));
    expect(item?.request).toBe("yes add me as a content writer");
    expect(await tenant(() => service.summary(w.actor))).toMatchObject({
      stalledCount: 1,
      workstreamsNow: 1,
      stalled: [{ id: w.item.id, inboxItemId: null }],
    });
    const { workstreams } = await tenant(() => service.workstreams(w.actor, {}));
    expect(workstreams).toMatchObject([
      { title: "Site content", ownerBotName: "Chief", openItems: 1 },
    ]);
    // Row security: another Space's person sees nothing and can change nothing.
    const other = await world();
    const foreign = <T>(fn: () => Promise<T>) => runAsTenant(other.actor, fn);
    expect((await foreign(() => service.get(other.actor, { id: w.item.id }))).item).toBeNull();
    await expect(
      foreign(() => service.update(other.actor, { id: w.item.id, action: "drop" })),
    ).rejects.toThrow();
    expect(
      await foreign(() =>
        service.updateWorkstream(other.actor, { id: w.stream.id, state: "dropped" }),
      ),
    ).toEqual({ ok: false });
  });

  it("reassign sends the item to the other agent as his message and moves it; reopen sends it to its own agent", async () => {
    const w = await world();
    const send = vi.fn(
      async (_actor: Actor, input: { botId: string; text: string; workItemId: string }) => ({
        runId: `run-for-${input.botId}`,
        threadId: `thread-of-${input.botId}`,
      }),
    );
    const service = createWorkLedgerService(prisma, { send });
    const tenant = <T>(fn: () => Promise<T>) => runAsTenant(w.actor, fn);
    const moved = await tenant(() =>
      service.update(w.actor, { id: w.item.id, action: "reassign", botId: w.developer.id }),
    );
    expect(send).toHaveBeenCalledTimes(1);
    const sent = send.mock.calls[0]![1];
    expect(sent).toMatchObject({ botId: w.developer.id, workItemId: w.item.id });
    expect(sent.text).toContain("take this over from Chief: Add him as named content writer");
    expect(sent.text).toContain('"yes add me as a content writer"');
    expect(moved.item).toMatchObject({
      ownerBotId: w.developer.id,
      ownerBotName: "Developer",
      state: "working",
      runId: `run-for-${w.developer.id}`,
      threadId: `thread-of-${w.developer.id}`,
      stalledAt: null,
    });
    await tenant(() =>
      service.update(w.actor, { id: w.item.id, action: "park", reason: "after launch" }),
    );
    const reopened = await tenant(() =>
      service.update(w.actor, { id: w.item.id, action: "reopen" }),
    );
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]![1].botId).toBe(w.developer.id);
    expect(reopened.item).toMatchObject({ state: "working", runId: `run-for-${w.developer.id}` });
    // An agent of another Space cannot be given the item.
    const other = await world();
    await expect(
      tenant(() =>
        service.update(w.actor, { id: w.item.id, action: "reassign", botId: other.chief.id }),
      ),
    ).rejects.toThrow("not in this Space");
    const dropped = await tenant(() => service.update(w.actor, { id: w.item.id, action: "drop" }));
    expect(dropped.item).toMatchObject({ state: "dropped", stateReason: "dropped by him" });
    expect(
      (
        await tenant(() =>
          service.update(w.actor, { id: w.item.id, action: "link", workstreamId: null }),
        )
      ).item?.workstreamId,
    ).toBeNull();
    await expect(
      tenant(() =>
        service.update(w.actor, { id: w.item.id, action: "link", workstreamId: other.stream.id }),
      ),
    ).rejects.toThrow("No such workstream");
  });

  // FORK.md 1.56 (live 1129e D12): his done on the Work page answers what the work's own run asked.
  it("done from the Work page retires the card the work's own run asked, as him", async () => {
    const w = await world();
    const { createDecisionStore } = await import("@rakazo/adapters");
    const card = await system(async () => {
      const task = await prisma.task.create({
        data: {
          spaceId: w.actor.spaceId,
          userId: w.actor.userId,
          botId: w.chief.id,
          threadId: w.thread.id,
          prompt: "work",
          status: "completed",
        },
      });
      const run = await prisma.run.create({
        data: {
          spaceId: w.actor.spaceId,
          userId: w.actor.userId,
          botId: w.chief.id,
          threadId: w.thread.id,
          taskId: task.id,
          status: "completed",
          trigger: "user",
          startedAt: new Date(),
          completedAt: new Date(),
        },
      });
      const asked = await createThreadMessage(prisma, {
        threadId: w.thread.id,
        role: "bot",
        botId: w.chief.id,
        runId: run.id,
        blocks: [{ kind: "text", text: "Give me a real URL and I will build it." }],
      });
      await prisma.workItem.update({
        where: { id: w.item.id },
        data: { runId: run.id, state: "waiting_on_owner", stalledAt: null },
      });
      return createDecisionStore(prisma).insertItem({
        spaceId: w.actor.spaceId,
        userId: w.actor.userId,
        kind: "prose",
        blockKind: "prose",
        title: "t",
        question: "Give me a real URL?",
        rule: "must_ask",
        class: null,
        askers: [
          {
            botId: w.chief.id,
            threadId: w.thread.id,
            state: "waiting",
            askedAt: new Date().toISOString(),
            runId: run.id,
            messageId: asked.id,
          },
        ],
        workItemId: w.item.id,
      });
    });
    const service = createWorkLedgerService(prisma, {
      inbox: {
        events: { answerRunInput: async () => true, notify: async () => undefined },
        jobs: { enqueue: async () => undefined } as never,
      },
    });
    await runAsTenant(w.actor, () => service.update(w.actor, { id: w.item.id, action: "done" }));
    const after = await system(() => createDecisionStore(prisma).getItem(w.actor.spaceId, card.id));
    expect(after).toMatchObject({
      state: "retired",
      retiredReason: expect.stringMatching(/you marked this done/),
    });
  });

  it("the text sent to the agent names the work and quotes his words once", () => {
    expect(workSendText({ title: "Fix it", request: "Fix it", reason: "reopen" })).not.toContain(
      "What I asked",
    );
    expect(
      workSendText({ title: "Fix the footer", request: "footer year is wrong", reason: "reopen" }),
    ).toContain('What I asked at the time: "footer year is wrong"');
  });
});
