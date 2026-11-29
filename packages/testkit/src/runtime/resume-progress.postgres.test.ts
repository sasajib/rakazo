import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { ComposioConnector, FakeComposioClient } from "@rakazo/adapters";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { discardBotIntroRun } from "../discard-bot-intro.js";
import { sessionCookieHeader } from "../index.js";
import type { ModelEmulatorRequest, ModelEmulatorResponse } from "../model-emulator.js";
import { startModelEmulator } from "../model-emulator.js";
import { asSystem } from "../system-db.js";

type App = { request: (input: string, init?: RequestInit) => Response | Promise<Response> };
const databaseAvailable = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const fixtureOrigin = "http://127.0.0.1:5173";

const LEAP_ANSWER = "A leap year has 366 days.";

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content
      .map((part) =>
        part && typeof part === "object" && "text" in part ? String(part.text ?? "") : "",
      )
      .join("\n");
  return "";
}

/**
 * Fork (FORK.md 1.43b, live test 1128f R2b). The live sequence through the real executor, the real
 * Pi runtime and its saved turn: a run asks with ask_user and waits; a new question in the chat is
 * routed to its own task and answered; the person answers the card; the waiting run resumes from
 * its checkpoint, whose instructions were built before the side task existed. Live, its reply
 * repeated "A leap year has 366 days". The fixture model below does what the live model did: it
 * repeats the answer it can see in the chat unless its turn says that answer was already given.
 */
describe.skipIf(!databaseAvailable)("a resumed run knows what the chat did while it waited", () => {
  let judgeServer: Server | undefined;
  const saved: Record<string, string | undefined> = {};
  beforeAll(async () => {
    judgeServer = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        const sent = JSON.parse(body) as { messages: Array<{ content: string }> };
        const input = JSON.parse(sent.messages.at(-1)!.content) as { new_message?: string };
        // Other judges share this endpoint by default (the brief gate, the work ledger): they
        // get no verdict here and take their safe defaults at once.
        if (typeof input.new_message !== "string") {
          response.statusCode = 503;
          response.end("{}");
          return;
        }
        const answer = input.new_message.includes("leap year")
          ? { intent: "new_task", task: null, confidence: 0.95 }
          : { intent: "answer", task: "T1", confidence: 0.95 };
        response.setHeader("content-type", "application/json");
        response.end(
          JSON.stringify({
            choices: [
              {
                message: { content: JSON.stringify({ ...answer, reason: "fixture" }) },
                finish_reason: "stop",
              },
            ],
          }),
        );
      });
    });
    await new Promise<void>((resolve) => judgeServer!.listen(0, "127.0.0.1", resolve));
    const { port } = judgeServer.address() as AddressInfo;
    for (const [key, value] of Object.entries({
      MESSAGE_ROUTING_JUDGE_URL: `http://127.0.0.1:${port}/v1`,
      MESSAGE_ROUTING_JUDGE_MODEL: "fixture",
      MESSAGE_ROUTING_JUDGE_TIMEOUT_MS: "3000",
    })) {
      saved[key] = process.env[key];
      process.env[key] = value;
    }
  });
  afterAll(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await new Promise((resolve) => judgeServer?.close(resolve));
  });

  it("ask_user -> a side task answers meanwhile -> answer -> resume: the reply does not repeat it", async () => {
    const resumed: ModelEmulatorRequest[] = [];
    const dispatch = (request: ModelEmulatorRequest): ModelEmulatorResponse => {
      const answeredCard = request.messages.some(
        (message) => message.role === "tool" && message.tool_call_id === "ask-colour",
      );
      if (answeredCard) {
        resumed.push(request);
        const turn = request.messages.map((message) => contentText(message.content)).join("\n");
        const told =
          /<chat_progress>[\s\S]*already answered[\s\S]*366 days[\s\S]*<\/chat_progress>/i.test(
            turn,
          );
        return {
          type: "text",
          text: told ? "Noted: your colour is blue." : `${LEAP_ANSWER} Noted: your colour is blue.`,
        };
      }
      const lastUser = contentText(
        request.messages.findLast((message) => message.role === "user")?.content,
      );
      if (lastUser.includes("leap year")) return { type: "text", text: LEAP_ANSWER };
      if (lastUser.includes("favourite colour"))
        return {
          type: "tool",
          id: "ask-colour",
          name: "ask_user",
          arguments: { question: "Which colour?", options: ["red", "blue"] },
        };
      return { type: "text", text: "ok." };
    };
    const model = await startModelEmulator({
      apiKey: "resume-progress-fixture-key",
      steps: Array.from({ length: 12 }, () => ({ expect: () => undefined, response: dispatch })),
    });
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-resume-progress-"));
    let stop: (() => Promise<void>) | undefined;
    try {
      const { createApp } = await import("@rakazo/api/app");
      const handles = await createApp({
        databaseUrl: process.env.DATABASE_URL!,
        realtimeDatabaseUrl: process.env.DATABASE_URL!,
        authUrl: fixtureOrigin,
        webOrigin: fixtureOrigin,
        dataDir,
        sandboxProvider: "fake",
        agentRuntime: "pi",
        wakeupDriver: "memory",
        signupsEnabled: "true",
        composio: new ComposioConnector({ client: new FakeComposioClient() }),
        encryptionKey: "resume-progress-fixture-encryption-key",
      });
      stop = handles.stop;
      // The log of this process from here on (the block's delivery is proved from it below).
      const sink = createTestSink();
      installLogger(createLogger({ service: "test", sinks: [sink] }));
      const prisma = asSystem(handles.prisma);
      const signup = await handles.app.request("/api/auth/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: fixtureOrigin },
        body: JSON.stringify({
          email: `resume-progress-${randomUUID()}@rakazo.test`,
          password: "password12",
          name: "Resume fixture",
        }),
      });
      expect(signup.status).toBeLessThan(400);
      const cookie = sessionCookieHeader(signup);
      await rpc(handles.app, cookie, "models/connect", {
        provider: model.model.provider,
        modelId: model.model.id,
        baseUrl: model.baseUrl,
        apiKey: "resume-progress-fixture-key",
        contextWindow: 160_000,
        maxTokens: 4096,
      });
      const bot = await rpc<{ id: string }>(handles.app, cookie, "bots/create", {
        name: "Colour fixture",
        title: "",
        description: "",
        instructions: "Complete the task.",
        notifyOnFinish: false,
      });
      await discardBotIntroRun(handles, cookie, bot.id);
      await rpc(handles.app, cookie, "bots/update", {
        botId: bot.id,
        modelProvider: model.model.provider,
        modelId: model.model.id,
      });
      const status = async (runId: string, statuses: string[]) =>
        expect
          .poll(
            async () =>
              (await prisma.run.findUnique({ where: { id: runId }, select: { status: true } }))
                ?.status,
            { timeout: 20_000, interval: 100 },
          )
          .toSatisfy((value) => statuses.includes(String(value)));

      const asking = await rpc<{ runId: string }>(handles.app, cookie, "threads/send", {
        botId: bot.id,
        text: "Note my favourite colour; ask me which colour first.",
      });
      await status(asking.runId, ["waiting_input"]);
      const { threadId } = await prisma.run.findUniqueOrThrow({
        where: { id: asking.runId },
        select: { threadId: true },
      });

      // While it waits, another question: routed to a task of its own, answered, completed.
      await rpc(handles.app, cookie, "threads/send", {
        botId: bot.id,
        text: "By the way, how many days does a leap year have?",
      });
      await expect
        .poll(
          async () =>
            (await prisma.message.findMany({ where: { threadId, role: "bot" } })).some((row) =>
              JSON.stringify(row.blocks).includes("366 days"),
            ),
          { timeout: 20_000, interval: 100 },
        )
        .toBe(true);
      const side = await prisma.run.findFirstOrThrow({
        where: { threadId, id: { not: asking.runId }, sourceMessageId: { not: null } },
        orderBy: { createdAt: "desc" },
      });
      await status(side.id, ["completed"]);
      expect((await prisma.run.findUniqueOrThrow({ where: { id: asking.runId } })).status).toBe(
        "waiting_input",
      );

      // The answer resumes the waiting run from its saved turn.
      await rpc(handles.app, cookie, "threads/send", { botId: bot.id, text: "blue" });
      await status(asking.runId, ["completed", "failed"]);
      expect((await prisma.run.findUniqueOrThrow({ where: { id: asking.runId } })).status).toBe(
        "completed",
      );
      // The stored reply of the resumed run does not repeat the side task's answer.
      const replies = await prisma.message.findMany({
        where: { runId: asking.runId, role: "bot" },
      });
      const replyText = JSON.stringify(replies.map((row) => row.blocks));
      expect(replyText).toContain("your colour is blue");
      // ("366 days", not "366": a steps block's `durationMs` of 1366 once matched the bare number.)
      expect(replyText).not.toContain("366 days");
      expect(resumed).toHaveLength(1);
      // Without the block the resumed turn ends on the other task's question (its answer, a
      // trailing reply of this bot, is dropped before the model continues), as live.
      // The resumed turn carried the chat's state now, with the answer given meanwhile.
      const last = resumed[0]!.messages.at(-1)!;
      expect(last.role).toBe("user");
      expect(contentText(last.content)).toContain("<chat_progress>");
      expect(contentText(last.content)).toContain(
        'asked "By the way, how many days does a leap year have?" -> answered "A leap year has 366 days."',
      );
      // Live test 1129a N1: the delivery is in the log, with the block's size and counts only.
      const sent = sink.events.filter(
        (event) => event.message === "run.chat_progress_sent" && event["run.id"] === asking.runId,
      );
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        "chat_progress.when": "resume",
        "chat_progress.tasks": 0,
        "chat_progress.answers": 1,
      });
      // The block's own size (the model's last user message may hold more than the block).
      const bytes = sent[0]?.["chat_progress.bytes"] as number;
      expect(bytes).toBeGreaterThan(200);
      expect(bytes).toBeLessThanOrEqual(Buffer.byteLength(contentText(last.content)));
      expect(JSON.stringify(sent[0])).not.toContain("leap year");
    } finally {
      try {
        await stop?.();
      } finally {
        await model.close();
        await rm(dataDir, { recursive: true, force: true });
      }
    }
  }, 60_000);
});

async function rpc<T>(
  app: App,
  cookie: string,
  procedure: string,
  input: unknown = {},
): Promise<T> {
  const response = await app.request(`/rpc/${procedure}`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie, origin: fixtureOrigin },
    body: JSON.stringify({ json: input }),
  });
  const body = (await response.json()) as { json?: T; error?: { message?: string } };
  if (response.status >= 400 || body.error)
    throw new Error(`${procedure}: ${body.error?.message ?? response.status}`);
  return body.json as T;
}
