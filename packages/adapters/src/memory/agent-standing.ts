/**
 * Fork (FORK.md 1.62, live 1130c N1): an agent's OWN standing orders.
 *
 * A rule the owner gave one agent (or a few named agents) is kept in that agent's own memory
 * under the same path as the Space's list (`STANDING.md`, scope `bot`), in the same line format,
 * and rendered into the same binding block of that agent's prompt only (`renderStandingOrdersBlock`
 * "Yours only" part). Nothing of it reaches the Space's STANDING.md, another agent's prompt or
 * the knowledge vault. Where a rule goes is read from his words by the scope judge
 * (`rule-scope.ts`, `judgeRuleScope`); this module resolves the verdict and writes the entry.
 */
import type { AdapterContext } from "@rakazo/adapter-kit";
import { MemoryRevisionConflictError } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { DecisionsConfig } from "../decisions/config.js";
import { decisionsConfig } from "../decisions/config.js";
import { judgeRuleScope } from "../decisions/judge.js";
import type { RuleScopeDecision, ScopeAgent } from "./rule-scope.js";
import { decideRuleScope } from "./rule-scope.js";
import type { StandingEdit } from "./standing-orders.js";
import { STANDING_ORDERS_PATH, setStandingOrder } from "./standing-orders.js";

/** An agent's own list lives at the Space list's path, in the agent's scope. */
export const AGENT_STANDING_PATH = STANDING_ORDERS_PATH;

const MAX_OTHER_AGENTS = 40;

type MemoryLike = {
  read(
    request: { scope: "bot"; botId: string; path: string },
    context: AdapterContext,
  ): Promise<{ documents: Array<{ content: string; revision: number }> }>;
  commit(
    request: {
      scope: "bot";
      botId: string;
      path: string;
      content: string;
      expectedRevision: number;
      sourceRunId?: string;
      sourceThreadId?: string;
    },
    context: AdapterContext,
  ): Promise<unknown>;
};

/** One agent's own STANDING.md: its text and revision ("" / 0 when it has none). */
export async function readAgentStanding(
  memory: MemoryLike,
  context: AdapterContext,
  botId: string,
): Promise<{ content: string; revision: number }> {
  const snapshot = await memory.read({ scope: "bot", botId, path: AGENT_STANDING_PATH }, context);
  const doc = snapshot.documents[0];
  return { content: doc?.content ?? "", revision: doc?.revision ?? 0 };
}

/**
 * Sets (or with empty text removes) one entry in an agent's own list, re-reading once on a
 * concurrent edit. The result is the edit, or its refusal.
 */
export async function setAgentStanding(
  memory: MemoryLike,
  context: AdapterContext,
  input: {
    botId: string;
    entry: Parameters<typeof setStandingOrder>[1];
    today: string;
    sourceRunId?: string | undefined;
    sourceThreadId?: string | undefined;
  },
): Promise<StandingEdit | { error: string }> {
  for (let attempt = 1; ; attempt += 1) {
    const current = await readAgentStanding(memory, context, input.botId);
    const edit = setStandingOrder(current.content, input.entry, input.today);
    if ("error" in edit || edit.action === "unchanged") return edit;
    try {
      await memory.commit(
        {
          scope: "bot",
          botId: input.botId,
          path: AGENT_STANDING_PATH,
          content: edit.content,
          expectedRevision: current.revision,
          ...(input.sourceRunId ? { sourceRunId: input.sourceRunId } : {}),
          ...(input.sourceThreadId ? { sourceThreadId: input.sourceThreadId } : {}),
        },
        context,
      );
      return edit;
    } catch (error) {
      if (!(error instanceof MemoryRevisionConflictError) || attempt >= 3) throw error;
    }
  }
}

/**
 * For whom a new rule holds. Never throws: any failure is this agent alone (and `unsure`, so he
 * is told how to widen it). `RULE_SCOPE=0` = the Space, as before 1.62.
 */
export async function resolveRuleScope(input: {
  prisma: Pick<PrismaClient, "bot">;
  spaceId: string;
  userId: string;
  self: ScopeAgent;
  ownerWords: string;
  rule: { kind: string; key: string; text: string };
  runId?: string | undefined;
  /** What called it, for the log (`standing_set` / `direction_change`). */
  via: string;
  config?: DecisionsConfig | undefined;
  judge?: typeof judgeRuleScope | undefined;
  env?: Record<string, string | undefined> | undefined;
}): Promise<RuleScopeDecision & { ms: number }> {
  const config = input.config ?? decisionsConfig(input.env);
  if (config.ruleScope === false)
    return { scope: "space", botIds: [], names: [], unsure: false, basis: "off", ms: 0 };
  // Only his own agents in this Space can be named: a rule of his never reaches someone else's.
  const agents: ScopeAgent[] = await input.prisma.bot
    .findMany({
      where: {
        spaceId: input.spaceId,
        userId: input.userId,
        archivedAt: null,
        id: { not: input.self.id },
      },
      select: { id: true, name: true },
      orderBy: { createdAt: "asc" },
      take: MAX_OTHER_AGENTS,
    })
    .catch(() => []);
  const judged = await (input.judge ?? judgeRuleScope)(
    {
      ownerWords: input.ownerWords,
      rule: input.rule,
      thisAgent: input.self.name,
      otherAgents: agents.map((agent) => agent.name),
    },
    { config, ...(input.env ? { env: input.env } : {}) },
  ).catch(() => ({ answer: "error" as const, ms: 0 }));
  const decision = decideRuleScope({
    answer: judged.answer,
    self: input.self,
    agents,
    minConfidence: config.ruleScopeMinConfidence ?? 0.8,
  });
  // Verdict and timing only: never his words or the rule.
  getLogger().info("standing.scoped", {
    "run.id": input.runId,
    "standing.via": input.via,
    "standing.scope": decision.scope,
    "standing.basis": decision.basis,
    "standing.unsure": decision.unsure,
    "standing.agents": decision.botIds.length,
    "judge.ms": judged.ms,
  });
  return { ...decision, ms: judged.ms };
}
