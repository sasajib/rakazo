import { randomUUID } from "node:crypto";
import { queueEditedPrompt, queueMergedPrompt } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { createDb, createThreadMessage, runAsSystem } from "@rakazo/db";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { chatProgressPromptLine, chatProgressReader } from "./chat-progress.js";
import { routingConfig } from "./routing-config.js";

const describePostgres =
  process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;

/**
 * Fork (FORK.md 1.48, item Q6): a run is told what waits in its chat's queue (so it neither starts
 * nor promises it) and what the person took out (so nobody does it from the history), with the
 * wording the person left each item in.
 */
describePostgres("what a run is told about the chat queue (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let db: ReturnType<typeof createDb>;
  const owners: string[] = [];
  const saved = process.env.CHAT_QUEUE_AGENT_VIEW;

  beforeAll(() => {
    db = createDb(process.env.DATABASE_URL!);
    prisma = db.prisma;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.CHAT_QUEUE_AGENT_VIEW;
    else process.env.CHAT_QUEUE_AGENT_VIEW = saved;
  });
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
    return runAsSystem("fixture", async () => {
      await prisma.user.create({
        data: { id, name: "Queue", email: `${id}@example.test`, emailVerified: true },
      });
      await prisma.organization.create({
        data: { id, name: "Queue", slug: id, createdAt: new Date() },
      });
      await prisma.space.create({
        data: { id, organizationId: id, name: "Queue", isDefault: true },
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
      return { spaceId: id, userId: id, botId: bot.id, threadId: thread.id };
    });
  }
  type World = Awaited<ReturnType<typeof world>>;

  async function say(w: World, text: string, queueState?: string) {
    return runAsSystem("message", async () => {
      const message = await createThreadMessage(prisma, {
        threadId: w.threadId,
        role: "user",
        botId: w.botId,
        authorUserId: w.userId,
        blocks: [{ kind: "text", text }],
      });
      if (queueState)
        await prisma.message.update({ where: { id: message.id }, data: { queueState } });
      return message;
    });
  }
  async function run(w: World, prompt: string, data: Record<string, unknown>) {
    return runAsSystem("run", async () => {
      const task = await prisma.task.create({
        data: {
          spaceId: w.spaceId,
          userId: w.userId,
          botId: w.botId,
          threadId: w.threadId,
          prompt,
          status: "queued",
        },
      });
      const row = await prisma.run.create({
        data: {
          spaceId: w.spaceId,
          userId: w.userId,
          botId: w.botId,
          threadId: w.threadId,
          taskId: task.id,
          status: "running",
          trigger: "user",
          ...data,
        } as never,
      });
      return { ...row, task };
    });
  }
  const waitingTask = (w: World, prompt: string, extra: Record<string, unknown> = {}) =>
    run(w, prompt, { status: "queued", chatTask: true, queueHeld: true, ...extra });
  const line = (job: Awaited<ReturnType<typeof run>>) =>
    runAsSystem("read", () => chatProgressPromptLine(prisma, job, job.task, routingConfig({})));

  it("a working run is told what waits, in the person's order and wording, and not to start or promise it", async () => {
    const w = await world();
    const job = await run(w, "write the quarterly report", { startedAt: new Date() });
    await waitingTask(w, "translate the report into Bangla", { queueOrder: 2 });
    await waitingTask(
      w,
      queueEditedPrompt({
        prompt: "draft a tweet",
        original: "draft a tweet",
        text: "draft three tweets",
      }),
      { queueOrder: 1 },
    );
    await waitingTask(w, queueMergedPrompt("Publish both pages\n1. home\n2. pricing", 2), {
      queueSourceMessageIds: ["m1", "m2"],
    });
    const text = (await line(job)) ?? "";
    expect(text).toContain('This run serves the task "write the quarterly report".');
    expect(text).toContain("Waiting in this chat's queue (3)");
    expect(text).toContain("do not start, do, or promise any of them");
    const order = [
      '1. "draft three tweets" (edited by the person',
      '2. "translate the report into Bangla"',
      '3. "Publish both pages" (merged by the person',
    ];
    for (const entry of order) expect(text).toContain(entry);
    expect(text.indexOf(order[0]!)).toBeLessThan(text.indexOf(order[1]!));
    expect(text.indexOf(order[1]!)).toBeLessThan(text.indexOf(order[2]!));
    // The platform's note never reaches a title, and a waiting item is not listed as work in flight.
    expect(text).not.toContain("Queue note");
    expect(text).not.toContain("waiting to start");
    expect(text).not.toContain("draft a tweet");
  });

  it("an item the person removed is no longer waiting and is named as withdrawn", async () => {
    const w = await world();
    const job = await run(w, "write the quarterly report", { startedAt: new Date() });
    const kept = await waitingTask(w, "email the report to finance");
    await say(w, "also post the report on the blog", "removed");
    // The removed item's run is cancelled, as the queue leaves it.
    await run(w, "also post the report on the blog", {
      status: "cancelled",
      chatTask: true,
      completedAt: new Date(),
    });
    const text = (await line(job)) ?? "";
    expect(text).toContain("Waiting in this chat's queue (1)");
    expect(text).toContain('1. "email the report to finance"');
    expect(text).toContain("Removed from the queue by the person");
    expect(text).toContain('- "also post the report on the blog"');
    expect(text).toContain("do not do them, continue them or promise them");
    // A run that starts later, alone in the chat, is still told: the message is in its history.
    await runAsSystem("end", () =>
      prisma.run.updateMany({
        where: { id: { in: [job.id, kept.id] } },
        data: { status: "completed", completedAt: new Date() },
      }),
    );
    const later = await run(w, "what is left to do?", { startedAt: new Date() });
    const alone = (await line(later)) ?? "";
    expect(alone).toContain('- "also post the report on the blog"');
    expect(alone).not.toContain("Waiting in this chat's queue");
  });

  it("a run alone in a chat with an untouched queue is told nothing (prompt unchanged)", async () => {
    const w = await world();
    await say(w, "write the quarterly report");
    const job = await run(w, "write the quarterly report", { startedAt: new Date() });
    expect(await line(job)).toBeUndefined();
  });

  it("a run that took a message is told when the queue changed since it was last told", async () => {
    const w = await world();
    const job = await run(w, "write the quarterly report", { startedAt: new Date() });
    const waiting = await waitingTask(w, "email the report to finance");
    const first = await line(job);
    const reader = chatProgressReader(prisma, job, job.task, {
      instructionsLine: first,
      config: routingConfig({}),
    })!;
    expect(await runAsSystem("read", () => reader("steering"))).toBeUndefined();
    await runAsSystem("remove", async () => {
      await prisma.run.update({
        where: { id: waiting.id },
        data: { status: "cancelled", completedAt: new Date() },
      });
      await say(w, "email the report to finance", "removed");
    });
    const update = await runAsSystem("read", () => reader("steering"));
    expect(update).toContain("<chat_progress>");
    expect(update).toContain("Removed from the queue by the person");
    expect(update).not.toContain("Waiting in this chat's queue");
  });

  it("CHAT_QUEUE_AGENT_VIEW=0 keeps the 1.43 block: waiting tasks listed as work in flight, no queue lines", async () => {
    const w = await world();
    const job = await run(w, "write the quarterly report", { startedAt: new Date() });
    await waitingTask(w, "email the report to finance");
    await say(w, "post it on the blog", "removed");
    process.env.CHAT_QUEUE_AGENT_VIEW = "0";
    const text = (await line(job)) ?? "";
    expect(text).toContain('"email the report to finance" (waiting to start)');
    expect(text).not.toContain("Waiting in this chat's queue");
    expect(text).not.toContain("Removed from the queue");
  });
});
