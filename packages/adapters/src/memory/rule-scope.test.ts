import { describe, expect, it } from "vitest";
import { buildAgentMemoryPrompt } from "./memory-context.prompt.js";
import {
  agentOnlyNote,
  decideRuleScope,
  parseRuleScopeAnswer,
  ruleScopeInput,
} from "./rule-scope.js";
import { renderStandingOrdersBlock, splitStandingOrders } from "./standing-orders.js";

const self = { id: "b1", name: "Stamp" };
const agents = [
  { id: "b2", name: "Sales" },
  { id: "b3", name: "Content  Writer" },
];
const decide = (answer: Parameters<typeof decideRuleScope>[0]["answer"]) =>
  decideRuleScope({ answer, self, agents, minConfidence: 0.8 });

describe("rule scope (FORK.md 1.62)", () => {
  it("every failure is this agent alone, unsure", () => {
    for (const failure of ["timeout", "error", "invalid", "off"])
      expect(decide(failure)).toMatchObject({
        scope: "agent",
        botIds: ["b1"],
        unsure: true,
        basis: "no_verdict",
      });
  });

  it("space needs the bar; under it the rule is this agent's, unsure", () => {
    expect(decide({ scope: "space", agents: [], confidence: 0.85 })).toMatchObject({
      scope: "space",
      botIds: [],
      unsure: false,
    });
    expect(decide({ scope: "space", agents: [], confidence: 0.79 })).toMatchObject({
      scope: "agent",
      unsure: true,
      basis: "low_confidence",
    });
  });

  it("a sure agent verdict says nothing more; an unsure one is told", () => {
    expect(decide({ scope: "agent", agents: [], confidence: 0.9 }).unsure).toBe(false);
    expect(decide({ scope: "agent", agents: [], confidence: 0.5 }).unsure).toBe(true);
  });

  it("a group is the listed agents of his, matched by name only", () => {
    expect(
      decide({ scope: "group", agents: ["sales", "content writer", "Ghost"], confidence: 0.9 }),
    ).toMatchObject({ scope: "group", botIds: ["b2", "b3"], names: ["Sales", "Content  Writer"] });
    expect(decide({ scope: "group", agents: ["Ghost"], confidence: 0.9 })).toMatchObject({
      scope: "agent",
      basis: "unknown_agents",
      unsure: true,
    });
    expect(decide({ scope: "group", agents: ["Stamp"], confidence: 0.9 })).toMatchObject({
      scope: "agent",
      unsure: false,
    });
    expect(decide({ scope: "group", agents: ["Sales"], confidence: 0.5 }).scope).toBe("agent");
  });

  it("parses one JSON object and refuses anything else", () => {
    expect(parseRuleScopeAnswer('ok {"scope":"group","agents":["A",3],"confidence":2}')).toEqual({
      scope: "group",
      agents: ["A"],
      confidence: 1,
    });
    expect(parseRuleScopeAnswer('{"scope":"team"}')).toBeUndefined();
    expect(parseRuleScopeAnswer("no")).toBeUndefined();
    expect(parseRuleScopeAnswer(undefined)).toBeUndefined();
  });

  it("bounds its input", () => {
    const input = JSON.parse(
      ruleScopeInput({
        ownerWords: "x".repeat(5_000),
        rule: { kind: "rule", key: "k", text: "y".repeat(2_000) },
        thisAgent: "Stamp",
        otherAgents: Array.from({ length: 60 }, (_, i) => `A${i}`),
      }),
    );
    expect(input.owner_words.length).toBe(1_500);
    expect(input.rule.text.length).toBe(700);
    expect(input.other_agents).toHaveLength(40);
  });

  it("the widen line is the one he is told", () => {
    expect(agentOnlyNote("Stamp")).toBe('Saved for Stamp only; say "for all agents" to widen it.');
  });
});

describe("an agent's own standing orders in its prompt (FORK.md 1.62)", () => {
  const space = "# Standing orders\n\n- [rule r1] 2026-11-17: Be brief.\n";
  const own = "# Standing orders\n\n- [rule zz-stamp] 2026-11-30: Add a last row.\n";

  it("rides in the binding block under its own heading, never in durable memory", () => {
    const built = buildAgentMemoryPrompt([
      { scope: "user", path: "STANDING.md", revision: 1, content: space },
      { scope: "bot", path: "STANDING.md", revision: 1, content: own },
      { scope: "bot", path: "MEMORY.md", revision: 1, content: "Likes tea." },
    ]);
    const split = splitStandingOrders(built.text);
    expect(split.standing).toContain("[rule r1] 2026-11-17: Be brief.");
    expect(split.standing).toContain("[Yours only: set by the user for you alone]");
    expect(split.standing).toContain("[rule zz-stamp] 2026-11-30: Add a last row.");
    expect(split.rest).toContain("Likes tea.");
    expect(split.rest).not.toContain("zz-stamp");
    expect(built.plan.documents.map((d) => `${d.scope}:${d.path}`).slice(0, 2)).toEqual([
      "user:STANDING.md",
      "bot:STANDING.md",
    ]);
  });

  it("an agent with only its own list still gets the binding block", () => {
    const block = renderStandingOrdersBlock("", own);
    expect(block).toContain("<standing_orders>");
    expect(block).toContain("zz-stamp");
    expect(splitStandingOrders(block).standing).toBe(block);
  });

  it("with no own list the block is byte-identical to before", () => {
    expect(renderStandingOrdersBlock(space, undefined)).toBe(renderStandingOrdersBlock(space));
    expect(renderStandingOrdersBlock(space, "# Standing orders\n")).not.toContain("Yours only");
  });
});
