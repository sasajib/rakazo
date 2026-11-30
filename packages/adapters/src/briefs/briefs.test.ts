import { describe, expect, it } from "vitest";
import type { FetchLike } from "../memory-ledger/embeddings.js";
import type { BriefPromptState } from "./briefs.js";
import {
  BRIEF_EXPENSIVE_TOOLS,
  BRIEF_REPORTING_TOOLS,
  briefCap,
  briefInstruction,
  briefResultsOf,
  budgetOver,
  budgetSince,
  continuedExtra,
  standingDecisions,
  withBriefAttached,
} from "./briefs.js";
import { briefConfig } from "./config.js";
import { briefJudgeEndpoint, judgeBriefGate, judgeDirectionChange } from "./judge.js";

const env = { BRIEF_GATE_JUDGE_URL: "http://judge.test/v1", BRIEF_GATE_JUDGE_MODEL: "m" };
const gateAnswer = {
  is_work: true,
  effort: "large",
  taste: "high",
  outward: true,
  covered_by: null,
  confidence: 0.9,
  reason: "x",
};

/** Calls in order: `slow` ones answer only when aborted (a stuck endpoint), others at once. */
function endpoint(
  plan: Array<"slow" | "fast" | "garbage" | "fail">,
  content: unknown = gateAnswer,
) {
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
    if (plan[index] === "fail") return { ok: false, status: 500, json: async () => ({}) };
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [
          {
            message: {
              content: plan[index] === "garbage" ? "I think so" : JSON.stringify(content),
            },
            finish_reason: "stop",
          },
        ],
      }),
    };
  };
  return { fetchImpl, calls, bodies };
}

describe("brief judges: bounded, safe on failure (fork 1.49)", () => {
  it("answers, and names its model and time, never the content", async () => {
    const config = briefConfig(env);
    const { fetchImpl, bodies } = endpoint(["fast"]);
    const judged = await judgeBriefGate('{"request":"design a site"}', config, { fetchImpl, env });
    expect(judged.answer).toMatchObject({ effort: "large", taste: "high", outward: true });
    expect(judged.model).toBe("m");
    expect(judged.ms).toBeGreaterThanOrEqual(0);
    expect(JSON.parse(bodies[0]!).messages[0].content).toContain("Think briefly");
  });

  it("a stuck call is answered by the hedge; with the hedge off it times out", async () => {
    const hedged = {
      ...briefConfig({ ...env, BRIEF_GATE_JUDGE_TIMEOUT_MS: "2000" }),
      judgeHedgeMs: 150,
    };
    const first = endpoint(["slow", "fast"]);
    const judged = await judgeBriefGate("{}", hedged, { fetchImpl: first.fetchImpl, env });
    expect(judged.answer).toMatchObject({ effort: "large" });
    expect(judged.hedged).toBe(true);
    expect(first.bodies[1]).not.toBe(first.bodies[0]);
    expect(judged.ms).toBeLessThan(1_500);
    const plain = briefConfig({
      ...env,
      BRIEF_GATE_JUDGE_TIMEOUT_MS: "1000",
      BRIEF_GATE_JUDGE_HEDGE_MS: "0",
    });
    const second = endpoint(["slow", "fast"]);
    const late = await judgeBriefGate("{}", plain, { fetchImpl: second.fetchImpl, env });
    expect(late.answer).toBe("timeout");
    expect(late.ms).toBeLessThan(1_600);
    expect(second.calls).toHaveLength(1);
  });

  it("an unreadable answer, an error, no endpoint and the switch each report as such", async () => {
    const config = { ...briefConfig(env), judgeHedgeMs: 0 };
    expect(
      (await judgeBriefGate("{}", config, { fetchImpl: endpoint(["garbage"]).fetchImpl, env }))
        .answer,
    ).toBe("invalid");
    expect(
      (await judgeBriefGate("{}", config, { fetchImpl: endpoint(["fail"]).fetchImpl, env })).answer,
    ).toBe("error");
    expect((await judgeBriefGate("{}", briefConfig({}), { env: {} })).answer).toBe("off");
    const off = endpoint(["fast"]);
    expect(
      (
        await judgeBriefGate("{}", briefConfig({ ...env, BRIEF_GATE_JUDGE: "0" }), {
          fetchImpl: off.fetchImpl,
          env,
        })
      ).answer,
    ).toBe("off");
    expect(off.calls).toHaveLength(0);
  });

  it("the direction judge shares the plumbing and has its own switch and timeout", async () => {
    const reading = {
      direction_change: true,
      confidence: 0.9,
      replaces_key: "positioning",
      key: "positioning",
      statement: "AI first.",
      affected: [],
      reason: "",
    };
    const { fetchImpl } = endpoint(["fast"], reading);
    const judged = await judgeDirectionChange("{}", briefConfig(env), { fetchImpl, env });
    expect(judged.answer).toMatchObject({ directionChange: true, statement: "AI first." });
    const off = endpoint(["fast"], reading);
    expect(
      (
        await judgeDirectionChange("{}", briefConfig({ ...env, DIRECTION_CHANGE: "0" }), {
          fetchImpl: off.fetchImpl,
          env,
        })
      ).answer,
    ).toBe("off");
    expect(off.calls).toHaveLength(0);
    const slow = endpoint(["slow"]);
    const late = await judgeDirectionChange(
      "{}",
      { ...briefConfig({ ...env, DIRECTION_CHANGE_JUDGE_TIMEOUT_MS: "1000" }), judgeHedgeMs: 0 },
      { fetchImpl: slow.fetchImpl, env },
    );
    expect(late.answer).toBe("timeout");
  });

  it("falls back to the routing judge's endpoint, then the memory ledger's", () => {
    expect(briefJudgeEndpoint(briefConfig({}), {})).toBeUndefined();
    expect(
      briefJudgeEndpoint(briefConfig({}), {
        MESSAGE_ROUTING_JUDGE_URL: "http://route/v1",
        MESSAGE_ROUTING_JUDGE_MODEL: "r",
      }),
    ).toMatchObject({ baseUrl: "http://route/v1", model: "r" });
    expect(
      briefJudgeEndpoint(briefConfig({}), {
        MEMORY_LEDGER_MODEL_URL: "http://ledger/v1",
        MEMORY_LEDGER_MODEL: "l",
        MEMORY_LEDGER_MODEL_API_KEY: "k",
      }),
    ).toMatchObject({ baseUrl: "http://ledger/v1", model: "l", apiKey: "k" });
    // Its own URL never borrows another endpoint's key.
    expect(
      briefJudgeEndpoint(briefConfig(env), { ...env, MEMORY_LEDGER_MODEL_API_KEY: "k" }),
    ).toEqual({ baseUrl: "http://judge.test/v1", model: "m" });
  });
});

describe("brief settings and helpers (fork 1.49)", () => {
  it("defaults, switches and bounds", () => {
    const config = briefConfig({});
    expect(config).toMatchObject({
      gate: true,
      judge: true,
      judgeTimeoutMs: 20_000,
      judgeHedgeMs: 8_000,
      minConfidence: 0.75,
      largeNeedsOwner: false,
      tasteNeedsOwner: true,
      handoff: true,
      reuse: true,
      optionsFirst: true,
      optionsCount: 3,
      optionsMaxRuns: 4,
      optionsMaxMinutes: 20,
      budgetGuard: true,
      defaultMaxRuns: 12,
      defaultMaxMinutes: 120,
      liveHours: 72,
      pivot: true,
      pivotTimeoutMs: 20_000,
      pivotMinConfidence: 0.8,
      vault: true,
    });
    expect(
      briefConfig({
        BRIEF_GATE: "0",
        BRIEF_OPTIONS_COUNT: "99",
        BRIEF_GATE_MIN_CONFIDENCE: "2",
        DIRECTION_CHANGE: "off",
        BRIEF_BUDGET_GUARD: "false",
      }),
    ).toMatchObject({
      gate: false,
      optionsCount: 6,
      minConfidence: 1,
      pivot: false,
      budgetGuard: false,
    });
  });

  it("the allowance: the brief's own or the default, the owner's extra, the stage's cap", () => {
    const config = briefConfig({});
    expect(briefCap({ budget: {}, budgetExtra: {}, stage: "production" }, config)).toEqual({
      runs: 12,
      minutes: 120,
    });
    expect(
      briefCap(
        { budget: { runs: 30, minutes: 300, costUsd: 5 }, budgetExtra: {}, stage: "options" },
        config,
      ),
    ).toEqual({ runs: 4, minutes: 20, costUsd: 5 });
    expect(
      briefCap(
        { budget: { runs: 6 }, budgetExtra: { runs: 6, minutes: 120 }, stage: "production" },
        config,
      ),
    ).toEqual({ runs: 12, minutes: 240 });
    expect(budgetOver({ runs: 12, minutes: 10, costUsd: 0 }, { runs: 12, minutes: 120 })).toBe(
      false,
    );
    expect(budgetOver({ runs: 13, minutes: 10, costUsd: 0 }, { runs: 12, minutes: 120 })).toBe(
      true,
    );
    expect(budgetOver({ runs: 1, minutes: 121, costUsd: 0 }, { runs: 12, minutes: 120 })).toBe(
      true,
    );
    expect(budgetOver({ runs: 1, minutes: 1, costUsd: 6 }, { runs: 12, costUsd: 5 })).toBe(true);
  });

  it("nothing in the prompt when the gate says none; the right line per verdict", () => {
    const config = briefConfig({});
    const state = (over: Partial<BriefPromptState>): BriefPromptState => ({
      active: [],
      config,
      ...over,
    });
    expect(briefInstruction(undefined)).toBeUndefined();
    expect(
      briefInstruction(state({ gate: { verdict: "none", basis: "judge", soft: false } })),
    ).toBeUndefined();
    const owner = briefInstruction(
      state({ gate: { verdict: "owner_brief", basis: "judge", soft: false } }),
    )!;
    expect(owner).toContain("Do NOT start building");
    expect(owner).toContain("each with the default you recommend");
    expect(owner).toContain("do not ask him in prose");
    const self = briefInstruction(
      state({ gate: { verdict: "self_brief", basis: "judge", soft: false } }),
    )!;
    expect(self).toContain("locked at once");
    expect(self).toContain("Ask him nothing about it");
    expect(
      briefInstruction(
        state({ gate: { verdict: "self_brief", basis: "judge_timeout", soft: true } }),
      ),
    ).toContain("If it is small, or a question, just do it");
    expect(
      briefInstruction(
        state({
          gate: {
            verdict: "none",
            basis: "covered",
            soft: false,
            coveredByDecision: "weekly-report",
          },
        }),
      ),
    ).toContain("standing decision [weekly-report]");
    // Platform-made lines never name a helper tool: scripted runs key on those words.
    for (const line of [owner, self]) expect(line).not.toMatch(/subagent|in the background/i);
  });

  it("the brief rides with a request only when it fits the message limit", () => {
    expect(withBriefAttached("do it", {})).toBe("do it");
    expect(withBriefAttached("do it", { attach: "BRIEF" })).toBe("do it\n\nBRIEF");
    const long = "x".repeat(7_900);
    expect(withBriefAttached(long, { attach: "BRIEF" })).toBe(long);
    const cut = withBriefAttached("y".repeat(7_000), { attach: "b".repeat(2_000) });
    expect(cut.length).toBeLessThanOrEqual(8_000);
    expect(cut.endsWith("…")).toBe(true);
  });

  it("reads standing decisions (not rules) and keeps reporting apart from expensive tools", () => {
    expect(
      standingDecisions(
        "# Standing orders\n\n- [decision positioning p1 @site] 2026-11-28: AI first.\n- [rule r1] 2026-11-28: Be short.\n",
      ),
    ).toEqual([{ key: "positioning", text: "AI first." }]);
    for (const tool of BRIEF_EXPENSIVE_TOOLS) expect(BRIEF_REPORTING_TOOLS.has(tool)).toBe(false);
    expect(BRIEF_REPORTING_TOOLS.has("message_user")).toBe(true);
    expect(BRIEF_REPORTING_TOOLS.has("shell")).toBe(false);
  });
});

describe("live 1129d D3: the budget of a brief", () => {
  const config = briefConfig({});
  const row = { budget: { runs: 1, minutes: 10 }, budgetExtra: {}, stage: "production" as const };
  it("continue adds a step on top of what is spent, so the run that continues fits", () => {
    for (const runs of [2, 3, 7]) {
      const spent = { runs, minutes: 4, costUsd: 0 };
      const extra = continuedExtra(row, spent, config);
      const cap = briefCap({ ...row, budgetExtra: extra }, config);
      // The next run (runs + 1) is inside the new cap: the card cannot come back at once.
      expect(budgetOver({ ...spent, runs: runs + 1 }, cap)).toBe(false);
    }
  });
  it("counts from the lock; a draft has spent nothing; an old row counts every run", () => {
    const at = new Date("2026-11-29T18:00:00Z");
    const now = new Date("2026-11-29T19:00:00Z");
    const base = { budgetFrom: null, lockedAt: null, state: "draft" as const, skipped: false };
    expect(budgetSince({ ...base, budgetFrom: at }, now)).toBe(at);
    expect(budgetSince({ ...base, lockedAt: at, state: "locked_by_owner" }, now)).toBe(at);
    expect(budgetSince(base, now)).toBe(now);
    expect(budgetSince({ ...base, skipped: true }, now)).toBeNull();
  });
});

// FORK.md 1.57 (live 1129f N13): results were refused on the first try in 4 of 5 production
// runs; a point named by its text, as "1." / "point 2", or a results list sent as JSON text is
// the same answer.
describe("brief results (live 1129f N13)", () => {
  const acceptance = [
    "Logo exists",
    "Landing page reads well on a phone",
    "Uses the picked direction",
  ];
  it("reads a point by number, by numbered text, or by the point's own words", () => {
    expect(
      briefResultsOf(
        [
          { point: 1, met: true },
          { point: "point 2", met: true, note: "checked" },
          { point: "Uses the picked direction", met: false },
        ],
        acceptance,
      ),
    ).toEqual([
      { point: 1, met: true },
      { point: 2, met: true, note: "checked" },
      { point: 3, met: false },
    ]);
    expect(briefResultsOf(JSON.stringify([{ point: "1.", met: "true" }]), acceptance)).toEqual([
      { point: 1, met: true },
    ]);
    expect(
      briefResultsOf([{ point: 9, met: true }, { point: "something else" }], acceptance),
    ).toEqual([]);
  });
});

// FORK.md 1.58 (live 1129g D21): the brief shows its points numbered ("Done means: 1. ..."), so
// agents copy "1. <text>" or "1 <text>"; both were refused on the first try.
describe("brief results (live 1129g D21)", () => {
  const acceptance = [
    "index.html exists next to logo.svg and loads logo.svg",
    "The page reads well on a phone",
    "3 colour variants of the logo are exported",
  ];
  it("reads a leading number with any separator, and the point's words loosely", () => {
    const point = (value: unknown) =>
      briefResultsOf([{ point: value, met: true }], acceptance)[0]?.point;
    // The exact live forms.
    expect(point("1 index.html exists and references logo.svg")).toBe(1);
    expect(point("1. index.html exists next to logo.svg and loads logo.svg")).toBe(1);
    for (const form of [
      "1.",
      "1)",
      "1 -",
      "1:",
      "#1",
      "point 1",
      "Point 1:",
      "(1)",
      "1 - done",
      "2) phone ok",
    ])
      expect(point(form)).toBe(form.includes("2") ? 2 : 1);
    // A point that itself starts with a number is matched by its words first.
    expect(point("3 colour variants of the logo are exported")).toBe(3);
    // Its words without the number, reworded a little.
    expect(point("page reads well on a phone")).toBe(2);
    expect(point("index.html loads logo.svg")).toBe(1);
    // Nothing like any point, or out of range: left out (the refusal lists the points).
    expect(point("deployed to production")).toBeUndefined();
    expect(point("9. something")).toBeUndefined();
    // Live (a real agent): entries with no point at all, in the brief's order.
    expect(
      briefResultsOf(
        [
          { met: false, note: "Live is still the old build" },
          { met: true, note: "Local dist parses clean" },
        ],
        acceptance,
      ),
    ).toEqual([
      { point: 1, met: false, note: "Live is still the old build" },
      { point: 2, met: true, note: "Local dist parses clean" },
    ]);
    // More entries than points and no point named: nothing is guessed.
    expect(
      briefResultsOf([{ met: true }, { met: true }, { met: true }, { met: true }], acceptance),
    ).toEqual([]);
  });
});
