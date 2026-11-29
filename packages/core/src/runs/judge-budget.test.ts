import { describe, expect, it } from "vitest";
import { JUDGE_BUDGET_DEFAULT_MS, judgeBudgetKey, judgeBudgetMs } from "./judge-budget.js";

/** Fork (integration 1129): one budget rule for the fork's judges. */
describe("judge budget rule", () => {
  it("uses the class default when nothing is set", () => {
    expect(judgeBudgetMs("blocking", undefined, {})).toBe(JUDGE_BUDGET_DEFAULT_MS.blocking);
    expect(judgeBudgetMs("interactive", "", {})).toBe(JUDGE_BUDGET_DEFAULT_MS.interactive);
    expect(judgeBudgetMs("background", "  ", {})).toBe(JUDGE_BUDGET_DEFAULT_MS.background);
    // Nobody waits for a background judge, so it may take the longest.
    expect(JUDGE_BUDGET_DEFAULT_MS.background).toBeGreaterThan(JUDGE_BUDGET_DEFAULT_MS.blocking);
  });

  it("the class key moves every judge of the class; a judge's own key still wins", () => {
    const env = { JUDGE_BUDGET_BLOCKING_MS: "7000", JUDGE_BUDGET_BACKGROUND_MS: "45000" };
    expect(judgeBudgetMs("blocking", undefined, env)).toBe(7_000);
    expect(judgeBudgetMs("blocking", "4000", env)).toBe(4_000);
    expect(judgeBudgetMs("background", undefined, env)).toBe(45_000);
    expect(judgeBudgetMs("interactive", undefined, env)).toBe(JUDGE_BUDGET_DEFAULT_MS.interactive);
    expect(judgeBudgetKey("interactive")).toBe("JUDGE_BUDGET_INTERACTIVE_MS");
  });

  it("ignores a value that is not a number and clamps to the judge's bounds", () => {
    expect(judgeBudgetMs("blocking", "soon", { JUDGE_BUDGET_BLOCKING_MS: "later" })).toBe(
      JUDGE_BUDGET_DEFAULT_MS.blocking,
    );
    expect(judgeBudgetMs("blocking", "50", {}, { min: 1_000, max: 30_000 })).toBe(1_000);
    expect(judgeBudgetMs("background", "999999", {}, { min: 500, max: 120_000 })).toBe(120_000);
  });
});
