import { describe, expect, it } from "vitest";
import type { FetchLike } from "../memory-ledger/embeddings.js";
import { judgeWorkEnding, judgeWorkIntake } from "./judges.js";

const env = {
  MESSAGE_ROUTING_JUDGE_URL: "http://judge.test/v1",
  MESSAGE_ROUTING_JUDGE_MODEL: "fixture",
};
const config = { judge: true, judgeTimeoutMs: 300 };
const answering =
  (content: string, seen: string[] = []): FetchLike =>
  async (_url, init) => {
    seen.push(init.body);
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content }, finish_reason: "stop" }] }),
    };
  };

/** Fork (FORK.md 1.45): the work ledger's judges never throw and never outlast their bound. */
describe("work ledger judges", () => {
  it("asks the routing judge's endpoint with the instructions and the bounded input", async () => {
    const seen: string[] = [];
    const judged = await judgeWorkIntake('{"new_message":"add llms.txt"}', config, {
      env,
      fetchImpl: answering(
        '{"kind":"task","confidence":0.9,"title":"Add llms.txt","workstream":"new"}',
        seen,
      ),
    });
    expect(judged.answer).toMatchObject({ kind: "task", title: "Add llms.txt" });
    const body = JSON.parse(seen[0]!) as { model: string; messages: Array<{ content: string }> };
    expect(body.model).toBe("fixture");
    expect(body.messages[0]!.content).toContain("A person runs a team of AI agents");
    expect(body.messages[1]!.content).toBe('{"new_message":"add llms.txt"}');
    const ending = await judgeWorkEnding("{}", config, {
      env,
      fetchImpl: answering('{"handled":"done","reported":true,"confidence":0.8,"progress":"ok"}'),
    });
    expect(ending.answer).toMatchObject({ handled: "done", reported: true });
  });

  it("reports off, error, invalid and timeout instead of an answer (the caller's safe default)", async () => {
    expect((await judgeWorkIntake("{}", { ...config, judge: false }, { env })).answer).toBe("off");
    expect((await judgeWorkIntake("{}", config, { env: {} })).answer).toBe("off");
    expect(
      (await judgeWorkIntake("{}", config, { env, fetchImpl: answering("no json here") })).answer,
    ).toBe("invalid");
    expect(
      (
        await judgeWorkEnding("{}", config, {
          env,
          fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }),
        })
      ).answer,
    ).toBe("error");
    // A call that ignores its abort signal still returns at the wall-clock bound.
    const started = Date.now();
    const hung = await judgeWorkEnding("{}", config, {
      env,
      fetchImpl: () => new Promise(() => undefined),
    });
    expect(hung.answer).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
