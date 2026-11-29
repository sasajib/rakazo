import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@rakazo/db";
import { appendEventInTransaction, createDb, createThreadMessage, runAsSystem } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chatProgressPromptLine, chatProgressReader } from "./chat-progress.js";
import { routingConfig } from "./routing-config.js";

const describePostgres =
  process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;

/**
 * Fork (FORK.md 1.43, live test 1128e finding 2): a side reply said "haven't finished any yet"
 * while three parts were written, and a resumed run repeated an answer another task had given.
 */
describePostgres("chat progress snapshot (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let db: ReturnType<typeof createDb>;
  const owners: string[] = [];

  beforeAll(() => {
    db = createDb(process.env.DATABASE_URL!);
    prisma = db.prisma;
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
        data: { id, name: "Progress", email: `${id}@example.test`, emailVerified: true },
      });
      await prisma.organization.create({
        data: { id, name: "Progress", slug: id, createdAt: new Date() },
      });
      await prisma.space.create({
        data: { id, organizationId: id, name: "Progress", isDefault: true },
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

  async function say(w: World, text: string, role: "user" | "bot" = "user", runId?: string) {
    return runAsSystem("message", () =>
      createThreadMessage(prisma, {
        threadId: w.threadId,
        role,
        botId: w.botId,
        ...(role === "user" ? { authorUserId: w.userId } : { runId }),
        blocks: [{ kind: "text", text }],
      }),
    );
  }
  async function run(
    w: World,
    prompt: string,
    data: { status: string; trigger: string; sourceMessageId?: string; completedAt?: Date },
  ) {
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
          startedAt: new Date(),
          ...data,
        },
      });
      return { ...row, task };
    });
  }
  async function events(w: World, runId: string, list: Array<{ type: string; payload: object }>) {
    await runAsSystem("events", () =>
      prisma.$transaction(async (tx) => {
        for (const event of list)
          await appendEventInTransaction(tx, {
            spaceId: w.spaceId,
            threadId: w.threadId,
            botId: w.botId,
            runId,
            type: event.type as "agent.tool.called",
            payload: event.payload as never,
          });
      }),
    );
  }
  const part = (n: number) => [
    {
      type: "agent.tool.called",
      payload: { name: "shell", executionId: `p${n}`, wrote: [`zzb/part-${n}.txt`] },
    },
    {
      type: "agent.tool.completed",
      payload: { name: "shell", executionId: `p${n}`, outcome: "ok" },
    },
  ];

  it("a talk run beside a job sees the parts already written (live T2)", async () => {
    const w = await world();
    const job = await run(
      w,
      "write 6 files zzb/part-1..6.txt about birds, one shell call per part",
      {
        status: "running",
        trigger: "user",
      },
    );
    await events(w, job.id, [
      ...part(1),
      ...part(2),
      ...part(3),
      { type: "thread.progress", payload: { text: "Part 3 is written; writing part 4 next." } },
      // Fork (live test 1128f R2): part 4's step has started (its `wrote` names the file) and
      // not finished; the side reply said "four of six" from it.
      {
        type: "agent.tool.called",
        payload: { name: "shell", executionId: "p4", wrote: ["zzb/part-4.txt"] },
      },
    ]);
    const asked = await say(w, "make each part shorter, two lines is enough");
    const talk = await run(w, "make each part shorter, two lines is enough", {
      status: "running",
      trigger: "talk",
      sourceMessageId: asked.id,
    });
    const line = await runAsSystem("read", () => chatProgressPromptLine(prisma, talk, talk.task));
    expect(line).toContain("The work in flight in this chat right now");
    expect(line).toContain('"write 6 files zzb/part-1..6.txt about birds');
    expect(line).toContain("4 steps started, 3 finished");
    expect(line).toContain(
      "files written so far: zzb/part-1.txt, zzb/part-2.txt, zzb/part-3.txt (3 done)",
    );
    expect(line).toContain("1 being written now (not done yet): zzb/part-4.txt");
    expect(line).not.toMatch(/files written so far: [^;]*part-4/);
    expect(line).toContain('latest progress: "Part 3 is written; writing part 4 next."');
    expect(Buffer.byteLength(line!)).toBeLessThanOrEqual(2_000);
    // Off: the talk run gets nothing, as before (1.42 named no tasks for talk runs).
    const off = routingConfig({ CHAT_PROGRESS_SNAPSHOT: "0" });
    expect(
      await runAsSystem("read", () => chatProgressPromptLine(prisma, talk, talk.task, off)),
    ).toBeUndefined();
  });

  it("counts only finished steps' files: a failed or paused step wrote nothing countable", async () => {
    const w = await world();
    const job = await run(w, "write the three report parts", {
      status: "running",
      trigger: "user",
    });
    await events(w, job.id, [
      ...part(1),
      {
        type: "agent.tool.called",
        payload: { name: "shell", executionId: "p2", wrote: ["zzb/part-2.txt"] },
      },
      {
        type: "agent.tool.completed",
        payload: { name: "shell", executionId: "p2", outcome: "error" },
      },
      {
        type: "agent.tool.called",
        payload: { name: "write_file", executionId: "p3", wrote: ["zzb/part-3.txt"] },
      },
      {
        type: "agent.tool.completed",
        payload: { name: "write_file", executionId: "p3", outcome: "paused" },
      },
    ]);
    const asked = await say(w, "how far along is it?");
    const talk = await run(w, "how far along is it?", {
      status: "running",
      trigger: "talk",
      sourceMessageId: asked.id,
    });
    const line = await runAsSystem("read", () => chatProgressPromptLine(prisma, talk, talk.task));
    expect(line).toContain("files written so far: zzb/part-1.txt (1 done)");
    expect(line).not.toContain("part-2");
    expect(line).not.toContain("part-3");
    expect(line).not.toContain("being written");
  });

  it("a resumed run is told the answer another task already gave in the chat (live T5)", async () => {
    const w = await world();
    const asking = await run(w, "write a file with the colour I choose; ask me which colour", {
      status: "running",
      trigger: "user",
    });
    const leap = await say(w, "By the way, how many days does a leap year have?");
    const side = await run(w, "By the way, how many days does a leap year have?", {
      status: "completed",
      trigger: "user",
      sourceMessageId: leap.id,
      completedAt: new Date(),
    });
    await say(
      w,
      "A leap year has 366 days. Your colour question is still waiting.",
      "bot",
      side.id,
    );
    const line = await runAsSystem("read", () =>
      chatProgressPromptLine(prisma, asking, asking.task),
    );
    expect(line).toContain("Already answered in this chat");
    expect(line).toContain("do not answer them again or repeat them");
    expect(line).toContain('asked "By the way, how many days does a leap year have?"');
    expect(line).toContain('answered "A leap year has 366 days.');
  });

  // Fork (FORK.md 1.43b, live test 1128f R2b): the block a resumed turn and a steered turn get.
  it("reads the chat's state fresh for a resumed turn; after steering only when it changed", async () => {
    const w = await world();
    const asking = await run(w, "write a file with the colour I choose; ask me which colour", {
      status: "running",
      trigger: "user",
    });
    const before = await runAsSystem("read", () =>
      chatProgressPromptLine(prisma, asking, asking.task),
    );
    expect(before).toBeUndefined();
    const logged: Array<[string, Record<string, unknown>]> = [];
    const read = chatProgressReader(prisma, asking, asking.task, {
      instructionsLine: before,
      log: (message, fields) => logged.push([message, fields]),
    })!;
    expect(await runAsSystem("read", () => read("steering"))).toBeUndefined();
    // Nothing owed after steering is not worth a line; a resume with nothing says so.
    expect(logged).toEqual([]);
    expect(await runAsSystem("read", () => read("resume"))).toBeUndefined();
    expect(logged).toEqual([
      [
        "run.chat_progress_none",
        {
          "run.id": asking.id,
          "thread.id": asking.threadId,
          "bot.id": asking.botId,
          "chat_progress.when": "resume",
          "chat_progress.why": "nothing_else_in_chat",
        },
      ],
    ]);
    logged.length = 0;
    const leap = await say(w, "By the way, how many days does a leap year have?");
    const side = await run(w, "By the way, how many days does a leap year have?", {
      status: "completed",
      trigger: "user",
      sourceMessageId: leap.id,
      completedAt: new Date(),
    });
    await say(w, "A leap year has 366 days.", "bot", side.id);
    const resumed = await runAsSystem("read", () => read("resume"));
    expect(resumed).toMatch(/^<chat_progress>\nWhile this task waited, the chat moved on\./);
    expect(resumed).toContain("do not answer it again or repeat it in your reply");
    expect(resumed).toContain('answered "A leap year has 366 days."');
    expect(resumed).toMatch(/<\/chat_progress>$/);
    // The block's delivery is logged with its size and counts, and none of its text (1129a N1).
    expect(logged).toEqual([
      [
        "run.chat_progress_sent",
        {
          "run.id": asking.id,
          "thread.id": asking.threadId,
          "bot.id": asking.botId,
          "chat_progress.when": "resume",
          "chat_progress.bytes": Buffer.byteLength(resumed ?? ""),
          "chat_progress.tasks": 0,
          "chat_progress.answers": 1,
        },
      ],
    ]);
    expect(JSON.stringify(logged)).not.toMatch(/leap|366/);
    // Unchanged since that block: nothing after steering; a resume always gets it.
    expect(await runAsSystem("read", () => read("steering"))).toBeUndefined();
    expect(await runAsSystem("read", () => read("resume"))).toBe(resumed);
    // Off: no reader at all (the 1.42 line stays in the instructions only).
    expect(
      chatProgressReader(prisma, asking, asking.task, {
        config: routingConfig({ CHAT_PROGRESS_SNAPSHOT: "0" }),
      }),
    ).toBeUndefined();
  });

  it("says nothing for a run alone in its chat, and stays within the byte budget", async () => {
    const w = await world();
    const alone = await run(w, "write the report", { status: "running", trigger: "user" });
    expect(
      await runAsSystem("read", () => chatProgressPromptLine(prisma, alone, alone.task)),
    ).toBeUndefined();
    for (let index = 0; index < 4; index++) {
      const other = await run(w, `job ${index} ${"long request ".repeat(30)}`, {
        status: "running",
        trigger: "user",
      });
      await events(w, other.id, [
        {
          type: "agent.tool.called",
          payload: {
            name: "write_file",
            executionId: `w${index}`,
            wrote: [`${"deep/".repeat(30)}f.txt`],
          },
        },
        { type: "thread.progress", payload: { text: `progress ${"x".repeat(400)}` } },
      ]);
    }
    const small = routingConfig({ CHAT_PROGRESS_SNAPSHOT_MAX_BYTES: "600" });
    const line = await runAsSystem("read", () =>
      chatProgressPromptLine(prisma, alone, alone.task, small),
    );
    expect(Buffer.byteLength(line!)).toBeLessThanOrEqual(600);
    expect(line).toContain("more left out");
  });
});
