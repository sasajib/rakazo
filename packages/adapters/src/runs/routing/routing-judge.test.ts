import { describe, expect, it } from "vitest";
import type { FetchLike } from "../../memory-ledger/embeddings.js";
import { routingConfig } from "./routing-config.js";
import { judgeMessageRoute } from "./routing-judge.js";

const env = { MESSAGE_ROUTING_JUDGE_URL: "http://judge.test/v1", MESSAGE_ROUTING_JUDGE_MODEL: "m" };
const answer = { intent: "addition", task: "T1", confidence: 0.9, reason: "x" };

/** Calls in order: `slow` ones answer only when aborted (as a stuck endpoint), others at once. */
function endpoint(plan: Array<"slow" | "fast">) {
  const calls: number[] = [];
  const bodies: string[] = [];
  const fetchImpl: FetchLike = async (_url, init) => {
    const index = calls.length;
    calls.push(Date.now());
    bodies.push(init.body);
    if (plan[index] === "slow")
      await new Promise((_resolve, reject) =>
        init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
      );
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: JSON.stringify(answer) }, finish_reason: "stop" }],
      }),
    };
  };
  return { fetchImpl, calls, bodies };
}

// Fork (FORK.md 1.43, live test 1128e finding 3): the shared endpoint's slow tail made 2 of the
// owner's 3 messages fall back at the 8 s cap; a second call after the hedge delay answers instead.
describe("routing judge hedged call", () => {
  it("answers from a second call when the first is stuck past the hedge delay", async () => {
    const config = {
      ...routingConfig({ ...env, MESSAGE_ROUTING_JUDGE_TIMEOUT_MS: "2000" }),
      judgeHedgeMs: 150,
    };
    const { fetchImpl, calls, bodies } = endpoint(["slow", "fast"]);
    const judged = await judgeMessageRoute("{}", config, { fetchImpl, env });
    expect(judged.answer).toMatchObject({ intent: "addition", task: "T1" });
    // Not byte-identical: the endpoint folds identical in-flight requests into one call.
    expect(bodies[1]).not.toBe(bodies[0]);
    expect(judged.hedged).toBe(true);
    expect(calls).toHaveLength(2);
    expect(judged.ms).toBeLessThan(1_500);
  });

  it("makes one call when the first answers in time", async () => {
    const config = routingConfig({ ...env, MESSAGE_ROUTING_JUDGE_TIMEOUT_MS: "2000" });
    const { fetchImpl, calls } = endpoint(["fast", "fast"]);
    const judged = await judgeMessageRoute("{}", config, { fetchImpl, env });
    expect(judged.answer).toMatchObject({ intent: "addition" });
    expect(judged.hedged).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls).toHaveLength(1);
  });

  it("with the hedge off a stuck call times out (the fallback), as before", async () => {
    const config = {
      ...routingConfig({
        ...env,
        MESSAGE_ROUTING_JUDGE_TIMEOUT_MS: "1000",
        MESSAGE_ROUTING_JUDGE_HEDGE_MS: "0",
      }),
    };
    expect(config.judgeHedgeMs).toBe(0);
    const { fetchImpl, calls } = endpoint(["slow", "fast"]);
    const judged = await judgeMessageRoute("{}", config, { fetchImpl, env });
    expect(judged.answer).toBe("timeout");
    expect(calls).toHaveLength(1);
  });

  it("asks a brief judgement unless MESSAGE_ROUTING_JUDGE_BRIEF=0", async () => {
    for (const [flag, brief] of [
      [undefined, true],
      ["0", false],
    ] as const) {
      const config = routingConfig({ ...env, MESSAGE_ROUTING_JUDGE_BRIEF: flag });
      const { fetchImpl, bodies } = endpoint(["fast"]);
      await judgeMessageRoute("{}", config, { fetchImpl, env });
      const system = JSON.parse(bodies[0]!).messages[0].content as string;
      expect(system.includes("Decide fast")).toBe(brief);
    }
  });

  it("defaults: hedge after 4 s, input budget 3000 bytes, early start on", () => {
    expect(routingConfig({})).toMatchObject({
      judgeHedgeMs: 4_000,
      judgeMaxInputBytes: 3_000,
      judgeEarly: true,
      judgeBrief: true,
      routedItemClose: true,
      singleAck: true,
      progressSnapshot: true,
      progressSnapshotMaxBytes: 2_000,
    });
  });
});
