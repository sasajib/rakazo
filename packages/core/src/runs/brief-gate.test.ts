import { describe, expect, it } from "vitest";
import type { GateJudgeAnswer, PivotJudgeAnswer, PivotWorkCandidate } from "./brief-gate.js";
import {
  BRIEF_GATE_JUDGE_INSTRUCTIONS,
  briefGateJudgeInput,
  decideBriefGate,
  decidePivot,
  PIVOT_JUDGE_INSTRUCTIONS,
  parseGateJudgeAnswer,
  parsePivotJudgeAnswer,
  pivotJudgeInput,
} from "./brief-gate.js";

const read = (over: Partial<GateJudgeAnswer> = {}): GateJudgeAnswer => ({
  isWork: true,
  effort: "medium",
  taste: "none",
  outward: false,
  coveredBy: null,
  confidence: 0.9,
  reason: "",
  ...over,
});

describe("brief gate rule (fork 1.49)", () => {
  it("decides by the work: none, the agent's brief, the owner's brief", () => {
    const verdict = (over: Partial<GateJudgeAnswer>) =>
      decideBriefGate({ judged: read(over) }).verdict;
    // Small work, a question, small talk: never a gate, whatever the taste.
    expect(verdict({ effort: "small" })).toBe("none");
    expect(verdict({ effort: "small", taste: "high", outward: true })).toBe("none");
    expect(verdict({ isWork: false, effort: "large", taste: "high" })).toBe("none");
    // Medium, correctness leads: the agent writes and locks the brief.
    expect(verdict({ effort: "medium", taste: "none" })).toBe("self_brief");
    expect(verdict({ effort: "medium", taste: "some", outward: true })).toBe("self_brief");
    // Taste-heavy or large with nothing covering it: his to lock.
    expect(verdict({ effort: "medium", taste: "high" })).toBe("owner_brief");
    expect(verdict({ effort: "large", taste: "some" })).toBe("owner_brief");
    expect(verdict({ effort: "large", taste: "none", outward: true })).toBe("owner_brief");
    // Live 1129d (D2): size alone is not taste. A large mechanical job (the scripted 8-file job)
    // is the agent's brief, and a reading at the old 0.6 bar is not sure enough for his.
    expect(verdict({ effort: "large", taste: "none" })).toBe("self_brief");
    // (1.57, live D16: the size bar is for size; a high-taste reading has its own bar, below.)
    expect(verdict({ effort: "large", taste: "some", confidence: 0.6 })).toBe("self_brief");
    expect(verdict({ effort: "large", taste: "high", confidence: 0.8 })).toBe("owner_brief");
  });

  it("the thresholds are settings", () => {
    const large = read({ effort: "large", taste: "none" });
    expect(decideBriefGate({ judged: large, thresholds: { largeNeedsOwner: false } }).verdict).toBe(
      "self_brief",
    );
    expect(decideBriefGate({ judged: large, thresholds: { largeNeedsOwner: true } }).verdict).toBe(
      "owner_brief",
    );
    // Large and outward, or large with taste in it, stays his whatever that switch says.
    expect(
      decideBriefGate({
        judged: { ...large, outward: true },
        thresholds: { largeNeedsOwner: false },
      }).verdict,
    ).toBe("owner_brief");
    const taste = read({ effort: "medium", taste: "high" });
    expect(decideBriefGate({ judged: taste, thresholds: { tasteNeedsOwner: false } }).verdict).toBe(
      "self_brief",
    );
    expect(
      decideBriefGate({
        judged: read({ effort: "large", taste: "some", confidence: 0.7 }),
        thresholds: { minConfidence: 0.8 },
      }),
    ).toMatchObject({ verdict: "self_brief", basis: "judge_low_confidence" });
  });

  // FORK.md 1.57 (live 1129f D16): the confidence bar is for the size reading; explicit taste
  // (his brand, logo, visual style) is his brief on a lower bar.
  it("live D16: high taste is the owner's brief even at a middling confidence; mechanical stays not", () => {
    for (const [effort, confidence] of [
      ["large", 0.6],
      ["medium", 0.7],
      ["medium", 0.72],
      ["large", 0.5],
    ] as const)
      expect(
        decideBriefGate({ judged: read({ effort, taste: "high", confidence }) }),
      ).toMatchObject({ verdict: "owner_brief", basis: "judge" });
    // Under the taste bar it is still the agent's brief.
    expect(
      decideBriefGate({ judged: read({ effort: "large", taste: "high", confidence: 0.45 }) }),
    ).toMatchObject({ verdict: "self_brief", basis: "judge_low_confidence" });
    // D2 kept: a mechanical job (no taste) never gets his card, at any confidence; some taste or
    // outward-only work keeps the full bar.
    expect(
      decideBriefGate({ judged: read({ effort: "large", taste: "none", confidence: 0.95 }) })
        .verdict,
    ).toBe("self_brief");
    expect(
      decideBriefGate({ judged: read({ effort: "large", taste: "some", confidence: 0.6 }) }),
    ).toMatchObject({ verdict: "self_brief", basis: "judge_low_confidence" });
    expect(
      decideBriefGate({
        judged: read({ effort: "large", taste: "high", confidence: 0.6 }),
        thresholds: { tasteMinConfidence: 0.75 },
      }).verdict,
    ).toBe("self_brief");
  });

  it("over-gating is the worse error: an unsure owner's brief is the agent's brief", () => {
    expect(
      decideBriefGate({ judged: read({ effort: "large", taste: "high", confidence: 0.4 }) }),
    ).toMatchObject({ verdict: "self_brief", basis: "judge_low_confidence", soft: false });
    // An unsure "small" stays none: low confidence never raises a gate.
    expect(decideBriefGate({ judged: read({ effort: "small", confidence: 0.1 }) }).verdict).toBe(
      "none",
    );
  });

  it("the safe default never blocks and never skips; off is off", () => {
    for (const failure of ["timeout", "error", "invalid"] as const)
      expect(decideBriefGate({ judged: failure })).toMatchObject({
        verdict: "self_brief",
        soft: true,
        basis: `judge_${failure}`,
      });
    expect(decideBriefGate({ judged: "off" })).toMatchObject({ verdict: "none", soft: false });
  });

  it("something he approved covers later work, by a listed key only", () => {
    const covered = read({ effort: "large", taste: "high", coveredBy: "C2" });
    expect(decideBriefGate({ judged: covered, coverKeys: ["C1", "C2"] })).toMatchObject({
      verdict: "none",
      basis: "covered",
      coveredBy: "C2",
    });
    expect(decideBriefGate({ judged: covered, coverKeys: ["C1"] }).verdict).toBe("owner_brief");
    expect(decideBriefGate({ judged: covered }).verdict).toBe("owner_brief");
    expect(
      decideBriefGate({ judged: covered, coverKeys: ["C2"], thresholds: { reuse: false } }).verdict,
    ).toBe("owner_brief");
  });

  it("reads the judge's JSON leniently and refuses what it cannot read", () => {
    expect(
      parseGateJudgeAnswer(
        'Thinking...\n{"is_work": true, "effort": "Large", "taste": "HIGH", "outward": "yes", "covered_by": "c1", "confidence": 1.4, "reason": "a whole site"}',
      ),
    ).toEqual({
      isWork: true,
      effort: "large",
      taste: "high",
      outward: true,
      coveredBy: "C1",
      confidence: 1,
      reason: "a whole site",
    });
    expect(
      parseGateJudgeAnswer('{"effort":"small","taste":"none","covered_by":"null"}'),
    ).toMatchObject({ isWork: true, coveredBy: null, confidence: 0 });
    expect(parseGateJudgeAnswer('{"effort":"huge","taste":"none"}')).toBeUndefined();
    expect(parseGateJudgeAnswer('{"effort":"small"}')).toBeUndefined();
    expect(parseGateJudgeAnswer("no json")).toBeUndefined();
    expect(parseGateJudgeAnswer(undefined)).toBeUndefined();
  });

  it("the judge's input is bounded and names what is approved", () => {
    const input = briefGateJudgeInput({
      request: "x".repeat(5_000),
      seam: "handoff",
      agent: { name: "Designer" },
      recent: Array.from({ length: 8 }, (_, i) => ({
        role: "person" as const,
        text: `turn ${i} ${"y".repeat(500)}`,
      })),
      covers: Array.from({ length: 14 }, (_, i) => ({
        key: `C${i + 1}`,
        kind: "brief" as const,
        title: `Brief ${i}`,
        summary: "z".repeat(600),
      })),
      maxBytes: 3_000,
    });
    expect(Buffer.byteLength(input)).toBeLessThanOrEqual(3_000);
    const parsed = JSON.parse(input);
    expect(parsed.from).toBe("an agent handing work on");
    expect(parsed.request.length).toBeLessThanOrEqual(1_800);
    expect(parsed.already_approved.length).toBeGreaterThanOrEqual(2);
    expect(parsed.already_approved[0].key).toBe("C1");
    // Instructions judge by meaning: no agent, site or business is named in them.
    for (const text of [BRIEF_GATE_JUDGE_INSTRUCTIONS, PIVOT_JUDGE_INSTRUCTIONS])
      expect(text).not.toMatch(/safwa|umar|penpot|doop/i);
  });
});

const work: PivotWorkCandidate[] = [
  { key: "W1", type: "brief", title: "Site", summary: "five services" },
  { key: "W2", type: "run", title: "Service pages", summary: "copy" },
  { key: "W3", type: "brief", title: "Posts", summary: "launch" },
];
const pivot = (over: Partial<PivotJudgeAnswer> = {}): PivotJudgeAnswer => ({
  directionChange: true,
  confidence: 0.95,
  replacesKey: "positioning",
  key: "positioning",
  statement: "We are an AI-native software agency.",
  affected: [{ key: "W1", action: "adapt", reason: "" }],
  reason: "",
  ...over,
});

describe("direction change rule (fork 1.49)", () => {
  const decide = (judged: Parameters<typeof decidePivot>[0]["judged"], minConfidence?: number) =>
    decidePivot({ judged, standingKeys: ["positioning", "voice"], work, minConfidence });

  it("low confidence, no statement or a silent judge is a normal message", () => {
    expect(decide(pivot({ confidence: 0.79 }))).toMatchObject({
      pivot: false,
      basis: "judge_low_confidence",
    });
    expect(decide(pivot({ confidence: 0.79 }), 0.7).pivot).toBe(true);
    expect(decide(pivot({ directionChange: false })).pivot).toBe(false);
    expect(decide(pivot({ statement: "" }))).toMatchObject({ pivot: false, basis: "no_statement" });
    for (const failure of ["timeout", "error", "invalid", "off"] as const)
      expect(decide(failure)).toMatchObject({ pivot: false, basis: `judge_${failure}` });
  });

  it("replaces a listed entry in place, else writes a new key", () => {
    expect(decide(pivot())).toMatchObject({
      pivot: true,
      key: "positioning",
      replacesKey: "positioning",
    });
    // A key that was not listed replaces nothing.
    const made = decide(pivot({ replacesKey: "made-up", key: "target-market" }));
    expect(made).toMatchObject({ key: "target-market" });
    expect(made.replacesKey).toBeUndefined();
    expect(decide(pivot({ replacesKey: null, key: "" })).key).toBe("direction");
  });

  it("lists only work that was listed; with no readable list flags every open brief, never a run", () => {
    expect(
      decide(
        pivot({
          affected: [
            { key: "W2", action: "drop", reason: "" },
            { key: "W9", action: "drop", reason: "" },
          ],
        }),
      ).affected,
    ).toEqual([{ key: "W2", action: "drop", reason: "" }]);
    expect(decide(pivot({ affected: [] })).affected).toEqual([]);
    const flagged = decide(pivot({ affected: undefined }));
    expect(flagged.flaggedAll).toBe(true);
    expect(flagged.affected).toEqual([
      { key: "W1", action: "adapt", reason: "" },
      { key: "W3", action: "adapt", reason: "" },
    ]);
  });

  it("reads the judge's JSON; an unclear action is adapt, never drop", () => {
    const parsed = parsePivotJudgeAnswer(
      '{"direction_change": true, "confidence": 0.9, "replaces_key": "positioning", "key": "Our Positioning!", "statement": " AI first. ", "affected": [{"key": "w1", "action": "rework"}, {"key": "W2", "action": "drop", "reason": "old"}, {"action": "drop"}], "reason": "r"}',
    );
    expect(parsed).toMatchObject({
      directionChange: true,
      replacesKey: "positioning",
      key: "our-positioning",
      statement: "AI first.",
      affected: [
        { key: "W1", action: "adapt", reason: "" },
        { key: "W2", action: "drop", reason: "old" },
      ],
    });
    expect(parsePivotJudgeAnswer('{"direction_change": false}')).toMatchObject({
      directionChange: false,
      affected: undefined,
    });
    expect(parsePivotJudgeAnswer('{"confidence": 1}')).toBeUndefined();
    expect(parsePivotJudgeAnswer("nope")).toBeUndefined();
  });

  it("the judge's input is bounded: the oldest standing entries and turns go first", () => {
    const input = pivotJudgeInput({
      message: "we are X now",
      recent: Array.from({ length: 6 }, (_, i) => ({
        role: "agent" as const,
        text: `t${i} ${"y".repeat(400)}`,
      })),
      standing: Array.from({ length: 60 }, (_, i) => ({
        key: `k${i}`,
        kind: "rule",
        text: "r".repeat(300),
      })),
      work,
      maxBytes: 4_000,
    });
    expect(Buffer.byteLength(input)).toBeLessThanOrEqual(4_000);
    const parsed = JSON.parse(input);
    expect(parsed.message).toBe("we are X now");
    expect(parsed.standing.at(-1).key).toBe("k59");
    expect(parsed.open_work).toHaveLength(3);
  });
});
