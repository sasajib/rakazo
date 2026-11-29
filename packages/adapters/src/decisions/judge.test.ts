import type { DecisionPolicy } from "@rakazo/core";
import { DEFAULT_DECISION_POLICY } from "@rakazo/core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const logged = vi.hoisted(() => [] as Array<{ level: string; event: string; fields: unknown }>);
vi.mock("@rakazo/logging", () => ({
  getLogger: () => ({
    info: (event: string, fields: unknown) => void logged.push({ level: "info", event, fields }),
    warn: (event: string, fields: unknown) => void logged.push({ level: "warn", event, fields }),
    error: (event: string, fields: unknown) => void logged.push({ level: "error", event, fields }),
    debug: () => undefined,
  }),
}));

import type { FetchLike } from "../memory-ledger/embeddings.js";
import { decisionsConfig } from "./config.js";
import { judgeFinalReply, judgePendingDecision } from "./judge.js";

const env = { DECISION_JUDGE_URL: "http://judge.test/v1", DECISION_JUDGE_MODEL: "fixture" };
const policy: DecisionPolicy = DEFAULT_DECISION_POLICY;
const VERDICT = {
  class: "technical",
  flags: { money: false, outward: false, account: false, irreversible: false, owner_fact: false },
  covered_by: null,
  choice: "SQLite",
  reason: "simplest",
  cost_of_delay: "low",
  blocked: "",
  confidence: 0.9,
};
const ok = (content: unknown) => ({
  ok: true,
  status: 200,
  json: async () => ({
    choices: [{ message: { content: JSON.stringify(content) }, finish_reason: "stop" }],
  }),
});
const failed = { ok: false, status: 500, json: async () => ({}) };
const pending = { source: "ask_tool" as const, question: "SQLite or Postgres?" };
const fallbacks = () => logged.filter((line) => line.event === "decision.judge_fallback");

// Integration 1129: one retry before the fallback, the shared judge budget, the fallback's log line.
describe("the decision judges ask twice before they fall back", () => {
  beforeEach(() => {
    logged.length = 0;
  });

  it("takes its limits from the shared judge budget", () => {
    expect(decisionsConfig({})).toMatchObject({
      judgeTimeoutMs: 20_000,
      judgeHedgeMs: 8_000,
      replyJudgeTimeoutMs: 30_000,
    });
    expect(
      decisionsConfig({ JUDGE_BUDGET_BLOCKING_MS: "7000", JUDGE_BUDGET_BACKGROUND_MS: "20000" }),
    ).toMatchObject({ judgeTimeoutMs: 7_000, replyJudgeTimeoutMs: 20_000 });
    // A judge's own key still wins.
    expect(
      decisionsConfig({ JUDGE_BUDGET_BLOCKING_MS: "7000", DECISION_JUDGE_TIMEOUT_MS: "12000" })
        .judgeTimeoutMs,
    ).toBe(12_000);
  });

  it("a readable first answer is one call and no fallback", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      return ok(VERDICT);
    };
    const judged = await judgePendingDecision(pending, policy, { fetchImpl, env });
    expect(judged.answer).toMatchObject({ class: "technical", choice: "SQLite" });
    expect(judged.calls).toBe(1);
    expect(calls).toBe(1);
    expect(fallbacks()).toEqual([]);
  });

  it("a failed or unreadable first call is asked once more, and the second answer is used", async () => {
    for (const first of [failed, ok("no json here"), ok({ class: "nonsense" })]) {
      let calls = 0;
      const bodies: string[] = [];
      const fetchImpl: FetchLike = async (_url, init) => {
        calls += 1;
        bodies.push(init.body);
        return calls === 1 ? first : ok(VERDICT);
      };
      const judged = await judgePendingDecision(pending, policy, { fetchImpl, env });
      expect(judged.answer).toMatchObject({ class: "technical" });
      expect(judged.calls).toBe(2);
      // The second body differs, so a caching gateway cannot hand the first failure back.
      expect(bodies[1]).not.toBe(bodies[0]);
    }
    expect(fallbacks()).toEqual([]);
  });

  it("two failures fall back: no verdict, and one log line with the class of the failure", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      return calls === 1 ? failed : ok("still no json");
    };
    const judged = await judgePendingDecision(pending, policy, { fetchImpl, env });
    expect(judged.answer).toBe("invalid");
    expect(calls).toBe(2);
    expect(fallbacks()).toHaveLength(1);
    expect(fallbacks()[0]).toMatchObject({
      level: "warn",
      fields: {
        "decision.reason": "invalid",
        "decision.calls": 2,
        "decision.source": "ask_tool",
        "decision.fallback": "ask_owner",
      },
    });
    // Never the question.
    expect(JSON.stringify(fallbacks()[0])).not.toContain("SQLite or Postgres");
  });

  it("a call still unanswered at the hedge gets a second call beside it; the first answer wins", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      if (calls === 1) await new Promise((resolve) => setTimeout(resolve, 1_500));
      return ok(calls === 1 ? { ...VERDICT, choice: "slow" } : VERDICT);
    };
    const started = Date.now();
    const judged = await judgePendingDecision(pending, policy, {
      fetchImpl,
      env: { ...env, DECISION_JUDGE_HEDGE_MS: "100" },
    });
    expect(judged.answer).toMatchObject({ choice: "SQLite" });
    expect(judged.calls).toBe(2);
    expect(Date.now() - started).toBeLessThan(1_400);
  });

  it("the limit ends both calls: timeout, never more than two calls", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      return ok(VERDICT);
    };
    const started = Date.now();
    const judged = await judgePendingDecision(pending, policy, {
      fetchImpl,
      env: { ...env, DECISION_JUDGE_TIMEOUT_MS: "1000", DECISION_JUDGE_HEDGE_MS: "300" },
    });
    expect(judged.answer).toBe("timeout");
    expect(calls).toBe(2);
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(fallbacks()[0]).toMatchObject({ fields: { "decision.reason": "timeout" } });
  });

  it("the reply judge is asked once more too, and its failure is not a decision fallback", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      return failed;
    };
    const judged = await judgeFinalReply(
      { reply: "Done.", request: "do it", reader: "owner" },
      { fetchImpl, env },
    );
    expect(judged.answer).toBe("error");
    expect(calls).toBe(2);
    expect(fallbacks()).toEqual([]);
  });
});
