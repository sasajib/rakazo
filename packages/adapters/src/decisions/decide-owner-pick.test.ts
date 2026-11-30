/**
 * Fork (FORK.md 1.64, live 1130f D6): while the directions of HIS brief wait for his pick, the
 * decision judge never picks one. The locked brief does not cover it: must_ask, judge not asked.
 */
import { DEFAULT_DECISION_POLICY, resolveDecision } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";

vi.mock("./store.js", () => ({
  createDecisionStore: () => ({
    policy: async () => DEFAULT_DECISION_POLICY,
    similarDecisions: async () => [],
    autoDecisionsSince: async () => 0,
  }),
}));

import type { FetchLike } from "../memory-ledger/embeddings.js";
import { decisionsConfig } from "./config.js";
import { judgeDecision } from "./decide.js";

const env = { DECISION_JUDGE_URL: "http://judge.test/v1", DECISION_JUDGE_MODEL: "fixture" };
const config = decisionsConfig(env);
const LOCKED = {
  key: "brief:b1",
  text: "Logo for the agency. Warm, editorial.",
  lockedBy: "owner" as const,
};

/** The live reading: "the locked owner brief already fixes the style", decide A. */
function coveringJudge() {
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (_url, init) => {
    calls.push(init.body);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                class: "brand_taste",
                flags: {
                  money: false,
                  outward: false,
                  account: false,
                  irreversible: false,
                  owner_fact: false,
                },
                covered_by: LOCKED.key,
                approves_work: false,
                choice: "A, warm editorial",
                reason: "the locked owner brief already fixes the style",
                cost_of_delay: "low",
                blocked: "",
                confidence: 0.95,
              }),
            },
            finish_reason: "stop",
          },
        ],
      }),
    };
  };
  return { calls, fetchImpl };
}

const ask = {
  spaceId: "space-1",
  userId: "user-1",
  botId: "designer",
  threadId: "thread-1",
  runId: "run-1",
  pending: {
    source: "final_reply" as const,
    question: "Which direction should I build: A, B or C?",
    options: ["A, warm editorial", "B, product", "C, founder"],
    agent: "Designer",
  },
};

describe("his pick among his brief's directions is never decided for him (fork 1.64)", () => {
  it("directions waiting: must_ask (owner_pick) and the judge is not asked", async () => {
    const judge = coveringJudge();
    const deps = {
      prisma: {} as PrismaClient,
      readStanding: async () => "",
      embedder: { embed: async () => undefined as unknown as number[] },
      judge: { fetchImpl: judge.fetchImpl, env },
      config,
    };
    const waiting = await judgeDecision(
      {
        ...deps,
        workBrief: async () => ({
          gate: "owner_brief",
          lockedBrief: LOCKED,
          directionsWaiting: true,
        }),
      },
      ask,
    );
    if (waiting.action !== "judged") throw new Error("off");
    expect(waiting.verdict).toMatchObject({
      rule: "must_ask",
      basis: "owner_pick",
      decided: false,
    });
    expect(judge.calls).toHaveLength(0);
    // After his pick (nothing waits) the same reading decides, as before: the brief covers it.
    const picked = await judgeDecision(
      { ...deps, workBrief: async () => ({ gate: "owner_brief", lockedBrief: LOCKED }) },
      ask,
    );
    if (picked.action !== "judged") throw new Error("off");
    expect(picked.verdict).toMatchObject({ decided: true, basis: "covered" });
    expect(judge.calls).toHaveLength(1);
  });

  it("the rule holds in the core resolver whatever the reading (also covered by the locked brief)", () => {
    const reading = {
      class: "brand_taste" as const,
      flags: {
        money: false,
        outward: false,
        account: false,
        irreversible: false,
        ownerFact: false,
      },
      coveredBy: LOCKED.key,
      choice: "A",
      reason: "",
      costOfDelay: "low" as const,
      blocked: "",
      confidence: 0.99,
    };
    for (const judged of [reading, "timeout" as const]) {
      const verdict = resolveDecision({
        judged: judged as never,
        policy: DEFAULT_DECISION_POLICY,
        minConfidence: 0.7,
        askBelowConfidence: 0.5,
        knownCoverKeys: [LOCKED.key],
        workBrief: { gate: "owner_brief", lockedBrief: LOCKED, directionsWaiting: true },
      });
      expect(verdict).toMatchObject({ rule: "must_ask", basis: "owner_pick", decided: false });
    }
  });

  // Fork (FORK.md 1.66, live 1130h N2): the agent's "Will you approve brief ... by tapping its
  // card?" was judged decide_notify (scope) and the agent re-posted the brief. While his brief's
  // approval or budget card waits for him, the question is his: must_ask, no judge.
  it("1.66 N2: his brief's approval or budget card waiting: must_ask (owner_card), judge not asked", async () => {
    const judge = coveringJudge();
    const deps = {
      prisma: {} as PrismaClient,
      readStanding: async () => "",
      embedder: { embed: async () => undefined as unknown as number[] },
      judge: { fetchImpl: judge.fetchImpl, env },
      config,
    };
    const approve = {
      ...ask,
      pending: {
        source: "final_reply" as const,
        question: "Will you approve brief 54e04635 by tapping its card?",
        agent: "Designer",
      },
    };
    for (const cardWaiting of ["approval", "budget"] as const) {
      const waiting = await judgeDecision(
        { ...deps, workBrief: async () => ({ gate: "owner_brief", cardWaiting }) },
        approve,
      );
      if (waiting.action !== "judged") throw new Error("off");
      expect(waiting.verdict).toMatchObject({
        rule: "must_ask",
        basis: "owner_card",
        decided: false,
      });
    }
    expect(judge.calls).toHaveLength(0);
    // Nothing waits: the judge reads it as before.
    const after = await judgeDecision(
      { ...deps, workBrief: async () => ({ gate: "owner_brief", lockedBrief: LOCKED }) },
      approve,
    );
    if (after.action !== "judged") throw new Error("off");
    expect(judge.calls).toHaveLength(1);
    // The resolver holds the rule whatever the reading.
    expect(
      resolveDecision({
        judged: "timeout",
        policy: DEFAULT_DECISION_POLICY,
        minConfidence: 0.7,
        askBelowConfidence: 0.5,
        workBrief: { cardWaiting: "approval" },
      }),
    ).toMatchObject({ rule: "must_ask", basis: "owner_card", decided: false });
  });
});
