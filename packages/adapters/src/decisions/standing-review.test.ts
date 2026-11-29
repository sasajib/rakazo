import { describe, expect, it } from "vitest";
import type { StandingEntry } from "../memory/standing-orders.js";
import { decisionsConfig } from "./config.js";
import { judgeStandingReview } from "./judge.js";
import {
  parseStandingReview,
  shownStandingReview,
  standingReviewInput,
} from "./standing-review.js";

const entry = (key: string, text: string): StandingEntry =>
  ({ key, kind: "rule", date: "2026-01-01", text }) as StandingEntry;
const entries = [
  entry("a", "Ask me before sending mail."),
  entry("b", "Until Friday, no deploys."),
];
const answer = (body: unknown) => async () => ({
  ok: true,
  status: 200,
  json: async () => ({
    choices: [{ message: { content: JSON.stringify(body) }, finish_reason: "stop" }],
  }),
});
const env = { DECISION_JUDGE_URL: "http://judge.test/v1", DECISION_JUDGE_MODEL: "fixture" };

describe("standing review (fork 1.46, D5)", () => {
  it("keeps only proposals for known keys, and a contradiction only with its pair", () => {
    const parsed = parseStandingReview(
      JSON.stringify({
        retire: [
          { key: "a", why: "asking_rule", with: null, note: "when to ask", confidence: 0.9 },
          { key: "b", why: "contradicts", with: "zz", note: "", confidence: 0.9 },
          { key: "zz", why: "finished", confidence: 1 },
          { key: "b", why: "nonsense", confidence: 1 },
          { key: "a", why: "finished", confidence: 1 },
        ],
        decision_rights_rule: "Decide internal things; ask before sending.",
      }),
      ["a", "b"],
    );
    expect(parsed?.retire).toEqual([
      { key: "a", why: "asking_rule", with: null, note: "when to ask", confidence: 0.9 },
    ]);
    expect(parsed?.decisionRightsRule).toBe("Decide internal things; ask before sending.");
    expect(parseStandingReview("no json", ["a"])).toBeUndefined();
    expect(parseStandingReview('{"retire":"x"}', ["a"])).toBeUndefined();
  });

  it("shows nothing it is unsure of, and the one rule only with an asking rule", () => {
    expect(
      shownStandingReview({
        retire: [
          { key: "a", why: "asking_rule", with: null, note: "", confidence: 0.5 },
          { key: "b", why: "finished", with: null, note: "", confidence: 0.9 },
        ],
        decisionRightsRule: "One rule.",
      }),
    ).toEqual({
      retire: [{ key: "b", why: "finished", with: null, note: "", confidence: 0.9 }],
      decisionRightsRule: "",
    });
  });

  it("bounds what it sends", () => {
    const many = Array.from({ length: 200 }, (_, index) => entry(`k${index}`, "x".repeat(900)));
    const sent = JSON.parse(standingReviewInput(many, "2026-11-29"));
    expect(sent.rules).toHaveLength(80);
    expect(sent.rules[0].text.length).toBeLessThanOrEqual(360);
  });

  it("proposes nothing when the model fails, is off, or there is no model", async () => {
    const config = decisionsConfig(env);
    const failing = async () => ({ ok: false, status: 500, json: async () => ({}) });
    expect(
      (await judgeStandingReview(entries, "2026-11-29", { fetchImpl: failing, env })).answer,
    ).toBe("error");
    expect(
      (
        await judgeStandingReview(entries, "2026-11-29", {
          fetchImpl: answer({ retire: [] }),
          env,
          config: { ...config, standingCuratorJudge: false },
        })
      ).answer,
    ).toBe("off");
    expect((await judgeStandingReview(entries, "2026-11-29", { env: {} })).answer).toBe("off");
    const ok = await judgeStandingReview(entries, "2026-11-29", {
      fetchImpl: answer({
        retire: [{ key: "b", why: "finished", with: null, note: "Friday passed", confidence: 0.9 }],
        decision_rights_rule: "",
      }),
      env,
    });
    expect(ok.answer).toEqual({
      retire: [{ key: "b", why: "finished", with: null, note: "Friday passed", confidence: 0.9 }],
      decisionRightsRule: "",
    });
  });
});
