/**
 * Fork (FORK.md 1.63): the decision judge reads the asking agent's OWN standing orders (1.62
 * "Yours only") beside the Space's, marked as his rules for this agent, and never another
 * agent's.
 */
import type { PendingDecision } from "@rakazo/core";
import { DEFAULT_DECISION_POLICY, decisionJudgeInput } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";

vi.mock("./store.js", () => ({
  createDecisionStore: () => ({
    policy: async () => DEFAULT_DECISION_POLICY,
    similarDecisions: async () => [],
    autoDecisionsSince: async () => 0,
  }),
}));

import { setStandingOrder } from "../memory/standing-orders.js";
import type { FetchLike } from "../memory-ledger/embeddings.js";
import { decisionsConfig } from "./config.js";
import { judgeDecision, OWN_STANDING_LIMIT, relevantPrecedents } from "./decide.js";

const env = { DECISION_JUDGE_URL: "http://judge.test/v1", DECISION_JUDGE_MODEL: "fixture" };
const config = decisionsConfig(env);
const TODAY = "2026-11-30";
const RULE = "Never pay for tools without asking me.";

function standing(...rules: Array<[string, string]>): string {
  let content = "";
  for (const [key, text] of rules) {
    const edit = setStandingOrder(content, { kind: "rule", key, text }, TODAY);
    if ("error" in edit) throw new Error(edit.error);
    content = edit.content;
  }
  return content;
}

const userInput = (body: string) =>
  JSON.parse(
    (JSON.parse(body) as { messages: Array<{ content: string }> }).messages.at(-1)!.content,
  ) as { standing_decisions?: Array<{ key: string; text: string; for?: string }> };

/** A judge that treats the question as the agent's own unless a rule it is shown says ask. */
function ruleReadingJudge() {
  const bodies: string[] = [];
  const fetchImpl: FetchLike = async (_url, init) => {
    bodies.push(init.body);
    const input = userInput(init.body);
    const rule = input.standing_decisions?.find((entry) => entry.text.includes("Never pay"));
    const answer = {
      class: rule ? "money" : "technical",
      flags: {
        money: Boolean(rule),
        outward: false,
        account: false,
        irreversible: false,
        owner_fact: false,
      },
      covered_by: rule?.key ?? null,
      choice: "Buy the Pro plan",
      reason: "fixture",
      cost_of_delay: "low",
      blocked: "",
      confidence: 0.95,
    };
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: JSON.stringify(answer) }, finish_reason: "stop" }],
      }),
    };
  };
  return { bodies, fetchImpl };
}

const input = (botId: string) => ({
  spaceId: "space-1",
  userId: "user-1",
  botId,
  threadId: `thread-${botId}`,
  runId: `run-${botId}`,
  pending: {
    source: "ask_tool" as const,
    question: "Buy the $9 Pro plan of the icon tool to finish the set?",
    options: ["Buy the Pro plan", "Use the free icons"],
    agent: botId,
  },
});

describe("the decision judge reads the asking agent's own rules (fork 1.63)", () => {
  it("an agent-only rule makes that agent's money question his, with the Space list empty; another agent is unaffected", async () => {
    const judge = ruleReadingJudge();
    const read: string[] = [];
    const own: Record<string, string> = { designer: standing(["no-paid-tools", RULE]) };
    const deps = {
      prisma: {} as PrismaClient,
      readStanding: async () => "",
      readAgentStanding: async (botId: string) => {
        read.push(botId);
        return own[botId] ?? "";
      },
      embedder: { embed: async () => undefined as unknown as number[] },
      judge: { fetchImpl: judge.fetchImpl, env },
      config,
    };
    const designer = await judgeDecision(deps, input("designer"));
    const writer = await judgeDecision(deps, input("writer"));
    expect(read).toEqual(["designer", "writer"]);
    if (designer.action !== "judged" || writer.action !== "judged") throw new Error("off");
    expect(designer.verdict).toMatchObject({ decided: false, class: "money" });
    expect(writer.verdict).toMatchObject({ decided: true, choice: "Buy the Pro plan" });
    // The designer's judge saw the rule, marked as his rule for this agent; the writer's did not.
    expect(judge.bodies[0]).toContain(
      '{\\"key\\":\\"no-paid-tools\\",\\"text\\":\\"Never pay for tools without asking me.\\",\\"for\\":\\"this agent only\\"}',
    );
    expect(judge.bodies[1]).not.toContain("no-paid-tools");
    expect(userInput(judge.bodies[1]!)).not.toHaveProperty("standing_decisions");
  });

  it("an own rule the judge names as covering is a known cover key; for another agent it is not", async () => {
    const fetchImpl: FetchLike = async () => ({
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
                covered_by: "use-free-icons",
                choice: "Use the free icons",
                reason: "fixture",
                cost_of_delay: "low",
                blocked: "",
                confidence: 0.95,
              }),
            },
            finish_reason: "stop",
          },
        ],
      }),
    });
    const deps = {
      prisma: {} as PrismaClient,
      readAgentStanding: async (botId: string) =>
        botId === "designer" ? standing(["use-free-icons", "Use free icons only."]) : "",
      judge: { fetchImpl, env },
      config,
    };
    const designer = await judgeDecision(deps, input("designer"));
    const writer = await judgeDecision(deps, input("writer"));
    if (designer.action !== "judged" || writer.action !== "judged") throw new Error("off");
    expect(designer.verdict).toMatchObject({ coveredBy: "use-free-icons", basis: "covered" });
    expect(writer.verdict.coveredBy).toBeNull();
  });

  it("nothing is read without the reader or a bot id; a failed read is no rules", async () => {
    const prisma = {} as PrismaClient;
    expect(
      (await relevantPrecedents({ prisma }, { spaceId: "s", question: "q", botId: "b" })).standing,
    ).toEqual([]);
    const readAgentStanding = vi.fn(async () => standing(["a", "Rule a."]));
    expect(
      (await relevantPrecedents({ prisma, readAgentStanding }, { spaceId: "s", question: "q" }))
        .standing,
    ).toEqual([]);
    expect(readAgentStanding).not.toHaveBeenCalled();
    const failing = async () => {
      throw new Error("memory down");
    };
    expect(
      (
        await relevantPrecedents(
          { prisma, readAgentStanding: failing },
          { spaceId: "s", question: "q", botId: "b" },
        )
      ).standing,
    ).toEqual([]);
  });

  it("a long own list is narrowed to the rules closest in meaning", async () => {
    const rules: Array<[string, string]> = Array.from({ length: 8 }, (_, index) => [
      `r${index}`,
      `Rule number ${index}.`,
    ]);
    rules[1] = ["no-paid-tools", RULE];
    const vectorOf = (text: string) =>
      text.includes("Never pay") || text.includes("Pro plan") ? [1, 0] : [0, 1];
    const got = await relevantPrecedents(
      {
        prisma: {} as PrismaClient,
        readAgentStanding: async () => standing(...rules),
        embedder: { embed: async (text: string) => vectorOf(text) },
      },
      { spaceId: "s", question: input("d").pending.question, botId: "d" },
    );
    expect(got.standing).toHaveLength(OWN_STANDING_LIMIT);
    expect(got.standing[0]).toMatchObject({ key: "no-paid-tools", own: true });
  });

  it("the judge input marks own rules and caps them apart from the Space's; without any it is unchanged", () => {
    const pending: PendingDecision = { source: "ask_tool", question: "Q?" };
    const space = Array.from({ length: 7 }, (_, index) => ({
      key: `s${index}`,
      text: `S${index}`,
    }));
    const own = Array.from({ length: 6 }, (_, index) => ({
      key: `o${index}`,
      text: `O${index}`,
      own: true,
    }));
    const parsed = JSON.parse(
      decisionJudgeInput({ ...pending, standing: [...space, ...own] }, DEFAULT_DECISION_POLICY),
    ) as { standing_decisions: Array<{ key: string; for?: string }> };
    expect(parsed.standing_decisions.map((entry) => entry.key)).toEqual([
      "o0",
      "o1",
      "o2",
      "o3",
      "s0",
      "s1",
      "s2",
      "s3",
      "s4",
      "s5",
    ]);
    expect(
      parsed.standing_decisions.filter((entry) => entry.for === "this agent only"),
    ).toHaveLength(4);
    const spaceOnly = decisionJudgeInput(
      { ...pending, standing: space.slice(0, 2) },
      DEFAULT_DECISION_POLICY,
    );
    expect(spaceOnly).toContain(
      '"standing_decisions":[{"key":"s0","text":"S0"},{"key":"s1","text":"S1"}]',
    );
    expect(spaceOnly).not.toContain("this agent only");
  });
});
