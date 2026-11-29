/**
 * Fork (FORK.md 1.53): the judges' request options and model. Every judge sends the same body
 * fields, takes `JUDGE_MODEL` when it names no model of its own, and is not asked again with
 * twice the budget when its model spent the first on thinking.
 */
import { DEFAULT_DECISION_POLICY } from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";

vi.mock("@rakazo/logging", () => ({
  getLogger: () => ({ info: () => undefined, warn: () => undefined, error: () => undefined }),
}));

import { briefConfig } from "../briefs/config.js";
import { briefJudgeEndpoint } from "../briefs/judge.js";
import { decisionsConfig } from "../decisions/config.js";
import { decisionJudgeEndpoint, judgePendingDecision } from "../decisions/judge.js";
import type { FetchLike } from "../memory-ledger/embeddings.js";
import { chatWithBudget } from "../memory-ledger/model.js";
import { routingConfig } from "../runs/routing/routing-config.js";
import { routingJudgeEndpoint } from "../runs/routing/routing-judge.js";
import { asJudgeEndpoint, judgeModelOf, judgeRequestOptions } from "./request-options.js";

const LEDGER = {
  MEMORY_LEDGER_MODEL_URL: "http://ledger.test/v1",
  MEMORY_LEDGER_MODEL: "ledger-model",
  MEMORY_LEDGER_MODEL_API_KEY: "k",
};

/** A fetch that records each body and answers `answer(n)` for the n-th call. */
function recording(answer: (call: number) => { content: string; finish: string }) {
  const bodies: Array<Record<string, unknown>> = [];
  const fetchImpl = (async (_url: string, init: { body: string }) => {
    bodies.push(JSON.parse(init.body) as Record<string, unknown>);
    const { content, finish } = answer(bodies.length);
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content }, finish_reason: finish }] }),
    };
  }) as unknown as FetchLike;
  return { bodies, fetchImpl };
}

describe("judge request options (FORK.md 1.53)", () => {
  it("names the judge's model: its own, else JUDGE_MODEL, else the shared one", () => {
    expect(judgeModelOf("own", "shared", { JUDGE_MODEL: "judges" })).toBe("own");
    expect(judgeModelOf(undefined, "shared", { JUDGE_MODEL: "judges" })).toBe("judges");
    expect(judgeModelOf(undefined, "shared", { JUDGE_MODEL: "  " })).toBe("shared");
    expect(judgeModelOf(undefined, "shared", {})).toBe("shared");
    const ledger = { baseUrl: "http://x/v1", model: "m", apiKey: "k" };
    expect(asJudgeEndpoint(ledger, {})).toBe(ledger);
    expect(asJudgeEndpoint(ledger, { JUDGE_MODEL: "low" })).toEqual({ ...ledger, model: "low" });
    expect(asJudgeEndpoint(undefined, { JUDGE_MODEL: "low" })).toBeUndefined();
    expect(judgeRequestOptions({ maxTokens: 900 })).toEqual({ temperature: 0, max_tokens: 900 });
  });

  it("gives every judge family JUDGE_MODEL on the shared endpoint, and keeps a judge's own model", () => {
    const env = { ...LEDGER, JUDGE_MODEL: "judge-low" };
    expect(decisionJudgeEndpoint(decisionsConfig(env), env)).toMatchObject({
      baseUrl: "http://ledger.test/v1",
      model: "judge-low",
      apiKey: "k",
    });
    expect(routingJudgeEndpoint(routingConfig(env), env)?.model).toBe("judge-low");
    expect(briefJudgeEndpoint(briefConfig(env), env)?.model).toBe("judge-low");
    // A judge that names its own model keeps it.
    const own = { ...env, DECISION_JUDGE_MODEL: "decider", MESSAGE_ROUTING_JUDGE_MODEL: "router" };
    expect(decisionJudgeEndpoint(decisionsConfig(own), own)?.model).toBe("decider");
    expect(routingJudgeEndpoint(routingConfig(own), own)?.model).toBe("router");
    // Unset: the memory ledger's model, as before.
    expect(decisionJudgeEndpoint(decisionsConfig(LEDGER), LEDGER)?.model).toBe("ledger-model");
    expect(routingJudgeEndpoint(routingConfig(LEDGER), LEDGER)?.model).toBe("ledger-model");
  });

  it("sends the judge's body, and does not ask a judge again with twice the budget", async () => {
    const thinking = recording(() => ({ content: "", finish: "length" }));
    const base = {
      url: "http://judge.test/v1/chat/completions",
      endpoint: { baseUrl: "http://judge.test/v1", model: "m" },
      messages: [{ role: "user" as const, content: "x" }],
      maxTokens: 1_500,
      timeoutMs: 5_000,
      retries: 0,
      retryEvent: "test_retry",
    };
    const judged = await chatWithBudget({ ...base, fetchImpl: thinking.fetchImpl, judge: true });
    expect(judged).toMatchObject({ ok: true, finishReason: "length" });
    expect(thinking.bodies).toHaveLength(1);
    expect(thinking.bodies[0]).toMatchObject({ model: "m", temperature: 0, max_tokens: 1_500 });
    // Not a judge (the memory ledger, the skill curator): asked again with twice as much.
    const other = recording(() => ({ content: "", finish: "length" }));
    await chatWithBudget({ ...base, fetchImpl: other.fetchImpl });
    expect(other.bodies.map((body) => body.max_tokens)).toEqual([1_500, 3_000]);
  });

  it("a decision-judge call goes to the JUDGE_MODEL with the judge's body", async () => {
    const env = { ...LEDGER, JUDGE_MODEL: "judge-low" };
    const verdict = {
      class: "technical",
      flags: {
        money: false,
        outward: false,
        account: false,
        irreversible: false,
        owner_fact: false,
      },
      covered_by: null,
      choice: "SQLite",
      reason: "r",
      cost_of_delay: "low",
      blocked: "",
      confidence: 0.9,
    };
    const judge = recording(() => ({ content: JSON.stringify(verdict), finish: "stop" }));
    const judged = await judgePendingDecision(
      { source: "ask_tool", question: "SQLite or Postgres?" },
      DEFAULT_DECISION_POLICY,
      { env, fetchImpl: judge.fetchImpl, config: decisionsConfig(env) },
    );
    expect(judged.model).toBe("judge-low");
    expect(judge.bodies[0]).toMatchObject({
      model: "judge-low",
      temperature: 0,
      max_tokens: 2_000,
    });
  });
});
