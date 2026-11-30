/**
 * Fork (FORK.md 1.46): decision rights, the decision log and the owner's inbox for the web, the
 * app and the call agent. The logic lives in @rakazo/adapters decisions/.
 */
import { ORPCError } from "@orpc/server";
import type { JobPublisher, MemoryStore } from "@rakazo/adapter-kit";
import type { DecisionRow, InboxAnswerHooks, InboxItemRow } from "@rakazo/adapters";
import {
  answerInboxItem,
  briefWordsInboxOption,
  createDecisionStore,
  decisionsConfig,
  InboxError,
  inboxProseAnswerText,
  ingestOwnerAttention,
  judgeStandingReview,
  ownerAttentionItems,
  readAgentStanding,
  readStandingEntries,
  readStandingOrders,
  recheckSpaceInbox,
  reconcileSpaceInbox,
  recordReversalStanding,
  retireInboxItem,
} from "@rakazo/adapters";
import type {
  Actor,
  Decision,
  DecisionClassName,
  DecisionPolicyView,
  DecisionRuleName,
  InboxItem,
} from "@rakazo/contracts";
import {
  compareInboxItems,
  DECISION_CLASSES,
  DEFAULT_DECISION_POLICY,
  DEFAULT_PROPOSAL_DEADLINE_HOURS,
  OWNER_BY_NATURE_CLASSES,
} from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { IsolationError } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";

type Deps = {
  prisma: PrismaClient;
  events: Pick<ThreadEvents, "answerRunInput" | "notify">;
  jobs: JobPublisher;
  memory: MemoryStore;
  /** Test seam (FORK.md 1.65): reads his typed words on a brief card. */
  briefWords?: typeof briefWordsInboxOption | undefined;
};
/** Sends the owner's message to the agent the way the composer does (starts its run). */
type SendAsOwner = (
  actor: Actor,
  input: { botId: string; text: string; clientNonce: string },
) => Promise<unknown>;
type Services = {
  decidePlan(
    actor: Actor,
    input: { planId: string; decision: "approve" | "change" | "reject"; text?: string | undefined },
  ): Promise<unknown>;
  decideSkill(
    actor: Actor,
    input: { proposalId: string; decision: "keep" | "discard" },
  ): Promise<unknown>;
  /** Integration 1129: the procedures an inbox item of the attention kinds is answered through. */
  briefs?: {
    decide(
      actor: Actor,
      input: { briefId: string; decision: "approve" | "change" | "skip"; text?: string },
    ): Promise<unknown>;
    pick(
      actor: Actor,
      input: { briefId: string; directionId?: string; reference?: string },
    ): Promise<unknown>;
    budget(
      actor: Actor,
      input: { briefId: string; decision: "continue" | "stop" },
    ): Promise<unknown>;
    decideDirectionChange(
      actor: Actor,
      input: { changeId: string; undo?: boolean },
    ): Promise<unknown>;
  };
  work?: {
    update(
      actor: Actor,
      /** Fork (FORK.md 1.60): `note` = his own words, sent to the agent with the reopen. */
      input: { id: string; action: "reopen" | "done" | "drop"; note?: string },
    ): Promise<{ item: unknown }>;
    updateWorkstream(actor: Actor, input: { id: string; state: string }): Promise<{ ok: boolean }>;
  };
};

/** How long a list request waits for the inbox to catch up with the chats before answering. */
const LIST_RECONCILE_BUDGET_MS = 2_500;

export function createDecisionsService(deps: Deps, sendAsOwner: SendAsOwner, services: Services) {
  const store = createDecisionStore(deps.prisma);
  const inboxDeps = { prisma: deps.prisma, events: deps.events, jobs: deps.jobs };
  // Fork (FORK.md 1.65): his typed words on a brief card are read for a clear choice first.
  const answerDeps = { ...inboxDeps, briefWords: deps.briefWords ?? briefWordsInboxOption };
  const adapterContext = (actor: Actor, operationId: string) => ({
    operationId,
    traceId: actor.spaceId,
    spaceId: actor.spaceId,
    userId: actor.userId,
    signal: new AbortController().signal,
  });

  async function botNames(spaceId: string, ids: Array<string | null | undefined>) {
    const wanted = [...new Set(ids.filter((id): id is string => Boolean(id)))];
    if (!wanted.length) return new Map<string, string>();
    const bots = await deps.prisma.bot.findMany({
      where: { id: { in: wanted }, spaceId },
      select: { id: true, name: true },
    });
    return new Map(bots.map((bot) => [bot.id, bot.name]));
  }

  const decisionView = (row: DecisionRow, names: Map<string, string>): Decision => ({
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    decidedBy: row.decidedBy,
    class: row.class,
    rule: row.rule,
    source: row.source,
    question: row.question,
    choice: row.choice,
    reason: row.reason,
    alternatives: row.alternatives,
    reversible: row.reversible,
    status: row.status,
    reversedAt: row.reversedAt?.toISOString() ?? null,
    reversalNote: row.reversalNote,
    botId: row.botId,
    botName: (row.botId && names.get(row.botId)) || null,
    threadId: row.threadId,
    runId: row.runId,
    messageId: row.messageId,
    inboxItemId: row.inboxItemId,
    workItemId: row.workItemId,
  });

  type WorkView = NonNullable<InboxItem["work"]>;
  /** The tracked work an item waits for, by id (integration 1129). */
  async function workOf(spaceId: string, rows: readonly InboxItemRow[]) {
    const ids = [...new Set(rows.flatMap((row) => (row.workItemId ? [row.workItemId] : [])))];
    if (!ids.length) return new Map<string, WorkView>();
    const items = await deps.prisma.workItem
      .findMany({
        where: { spaceId, id: { in: ids } },
        select: {
          id: true,
          title: true,
          state: true,
          lastProgressAt: true,
          lastProgressNote: true,
        },
      })
      .catch(() => []);
    // Fork (FORK.md 1.54): where the work stands, so a stale item is visible as stale.
    return new Map<string, WorkView>(
      items.map((item) => [
        item.id,
        {
          id: item.id,
          title: item.title,
          state: item.state,
          lastProgressAt: item.lastProgressAt?.toISOString() ?? null,
          lastProgressNote: item.lastProgressNote ?? null,
        },
      ]),
    );
  }

  const itemView = (
    row: InboxItemRow,
    names: Map<string, string>,
    works: Map<string, WorkView> = new Map(),
  ): InboxItem => ({
    work: (row.workItemId && works.get(row.workItemId)) || null,
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    state: row.state,
    kind: row.kind,
    blockKind: row.blockKind,
    title: row.title,
    question: row.question,
    detail: row.detail,
    options: row.options,
    recommended: row.recommended,
    rule: row.rule,
    class: row.class,
    deadlineAt: row.deadlineAt?.toISOString() ?? null,
    snoozedUntil: row.snoozedUntil?.toISOString() ?? null,
    blocked: row.blocked,
    costOfDelay: row.costOfDelay,
    askers: row.askers.map((asker) => ({
      botId: asker.botId,
      botName: names.get(asker.botId) ?? null,
      threadId: asker.threadId,
      runId: asker.runId ?? null,
      messageId: asker.messageId ?? null,
      state: asker.state,
      askedAt: asker.askedAt,
    })),
    answer: row.answer,
    answeredAt: row.answeredAt?.toISOString() ?? null,
    retiredReason: row.retiredReason,
    decisionId: row.decisionId,
    workItemId: row.workItemId,
  });

  async function oneItemView(row: InboxItemRow) {
    return itemView(
      row,
      await botNames(
        row.spaceId,
        row.askers.map((asker) => asker.botId),
      ),
      await workOf(row.spaceId, [row]),
    );
  }

  async function policyView(spaceId: string): Promise<DecisionPolicyView> {
    const policy = await store.policy(spaceId);
    return {
      enabled: decisionsConfig().policy,
      rows: DECISION_CLASSES.map((name) => ({
        class: name,
        rule: policy[name].rule,
        defaultRule: DEFAULT_DECISION_POLICY[name].rule,
        deadlineHours:
          policy[name].rule === "propose_default"
            ? (policy[name].deadlineHours ?? DEFAULT_PROPOSAL_DEADLINE_HOURS)
            : null,
        note: policy[name].note ?? null,
      })),
    };
  }

  /** What only this layer can do for an asker: act as the owner in his session. */
  const hooks = (actor: Actor): InboxAnswerHooks => ({
    async prose(asker, text, item) {
      await sendAsOwner(actor, {
        botId: asker.botId,
        text: inboxProseAnswerText(item.question, text),
        clientNonce: `inbox:${item.id}:${asker.botId}`,
      });
    },
    async plan(asker, optionId, text) {
      if (!asker.refId) return;
      const decision =
        optionId === "approve" ? "approve" : optionId === "reject" ? "reject" : "change";
      await services.decidePlan(actor, { planId: asker.refId, decision, text });
    },
    async skill(asker, optionId) {
      if (!asker.refId) return;
      await services.decideSkill(actor, {
        proposalId: asker.refId,
        decision: optionId === "discard" ? "discard" : "keep",
      });
    },
    // Integration 1129: one tap in the inbox is the feature's own procedure, as its card calls it.
    // Fork (FORK.md 1.60): his own words always reach someone. On a work card they are what he
    // gave (the work reopens with them); where they map to no action they go to the agent's
    // chat as his message, and the card is answered via the chat.
    async attention(asker, item, answer) {
      const id = asker.targetId;
      if (!id) return false;
      const text = answer.text?.trim() || undefined;
      const option = answer.optionId;
      const wordsToAgentChat = async (): Promise<"chat" | false> => {
        if (!text || !asker.botId) return false;
        await sendAsOwner(actor, {
          botId: asker.botId,
          text: inboxProseAnswerText(item.question, text),
          clientNonce: `inbox:${item.id}:${asker.botId}`,
        });
        return "chat";
      };
      if (item.kind === "brief") {
        if (!services.briefs) return false;
        if (item.blockKind === "brief_directions") {
          if (!option && !text) return false;
          await services.briefs.pick(actor, {
            briefId: id,
            ...(option ? { directionId: option } : { reference: text }),
          });
        } else if (item.blockKind === "brief_budget") {
          if (option !== "continue" && option !== "stop")
            return option ? false : wordsToAgentChat();
          await services.briefs.budget(actor, { briefId: id, decision: option });
        } else if (option === "approve" || option === "skip") {
          await services.briefs.decide(actor, { briefId: id, decision: option });
        } else if (text) {
          // His own words on a brief say what to change.
          await services.briefs.decide(actor, { briefId: id, decision: "change", text });
        } else return false;
        return true;
      }
      if (item.kind === "direction") {
        if (!option) return wordsToAgentChat();
        if (!services.briefs || (option !== "apply" && option !== "not_a_change")) return false;
        await services.briefs.decideDirectionChange(actor, {
          changeId: id,
          ...(option === "not_a_change" ? { undo: true } : {}),
        });
        return true;
      }
      if (item.blockKind === "parked_workstream") {
        if (!option) return wordsToAgentChat();
        if (!services.work || (option !== "now" && option !== "dropped")) return false;
        return (await services.work.updateWorkstream(actor, { id, state: option })).ok;
      }
      if (!services.work) return option ? false : wordsToAgentChat();
      // A typed answer to a work card is the thing he was asked for: the agent goes on with it.
      const action = option ?? (text ? "reopen" : undefined);
      if (action !== "reopen" && action !== "done" && action !== "drop") return false;
      return Boolean(
        (
          await services.work.update(actor, {
            id,
            action,
            ...(action === "reopen" && text ? { note: text } : {}),
          })
        ).item,
      );
    },
  });

  const inboxError = (error: unknown): never => {
    if (error instanceof InboxError) {
      if (error.code === "not_found") throw new IsolationError();
      throw new ORPCError(error.code === "closed" ? "CONFLICT" : "BAD_REQUEST", {
        message: error.message,
      });
    }
    throw error;
  };

  return {
    policy: {
      get: (actor: Actor) => policyView(actor.spaceId),
      /** D5: proposals for the standing orders. Reads only; nothing is changed. */
      async standingReview(actor: Actor) {
        const entries = await readStandingEntries(
          deps.memory,
          adapterContext(actor, "decisions.standingReview"),
        );
        const judged = (await judgeStandingReview(entries, new Date().toISOString().slice(0, 10)))
          .answer;
        const review = typeof judged === "string" ? undefined : judged;
        const byKey = new Map(entries.map((entry) => [entry.key, entry]));
        return {
          entries: entries.length,
          judged: Boolean(review),
          retire: (review?.retire ?? []).map((entry) => ({
            key: entry.key,
            why: entry.why,
            with: entry.with,
            note: entry.note,
            text: byKey.get(entry.key)?.text ?? "",
            set: byKey.get(entry.key)?.date ?? "",
          })),
          decisionRightsRule: review?.decisionRightsRule ?? "",
        };
      },
      async set(
        actor: Actor,
        input: {
          class: DecisionClassName;
          rule: DecisionRuleName | null;
          deadlineHours?: number | undefined;
          note?: string | undefined;
        },
      ): Promise<DecisionPolicyView> {
        const before = (await store.policy(actor.spaceId))[input.class];
        await store.setPolicyRow(
          actor.spaceId,
          input.class,
          input.rule
            ? {
                rule: input.rule,
                ...(input.deadlineHours ? { deadlineHours: input.deadlineHours } : {}),
                ...(input.note ? { note: input.note } : {}),
              }
            : null,
        );
        const after = (await store.policy(actor.spaceId))[input.class];
        // Changing who decides a class is itself a decision of his, kept in the log.
        if (before.rule !== after.rule)
          await store.insertDecision({
            spaceId: actor.spaceId,
            userId: actor.userId,
            decidedBy: "owner",
            class: input.class,
            rule: after.rule,
            source: "policy",
            question: `Who decides "${input.class}" decisions?`,
            choice: after.rule,
            alternatives: [before.rule],
            reversible: true,
          });
        getLogger().info("decision.policy_set", {
          "space.id": actor.spaceId,
          "decision.class": input.class,
          "decision.rule": after.rule,
          "decision.loosened":
            OWNER_BY_NATURE_CLASSES.has(input.class) && after.rule !== "must_ask",
        });
        return policyView(actor.spaceId);
      },
    },

    decisions: {
      async list(
        actor: Actor,
        input: { filter?: "all" | "for_you" | "by_you"; limit?: number; before?: string } = {},
      ): Promise<Decision[]> {
        const before = input.before ? await store.getDecision(actor.spaceId, input.before) : null;
        const rows = await store.listDecisions(actor.spaceId, {
          ...(input.filter ? { filter: input.filter } : {}),
          ...(input.limit ? { limit: input.limit } : {}),
          ...(before ? { before: before.createdAt } : {}),
          userId: actor.userId,
        });
        const names = await botNames(
          actor.spaceId,
          rows.map((row) => row.botId),
        );
        return rows.map((row) => decisionView(row, names));
      },
      async get(actor: Actor, id: string): Promise<Decision> {
        const row = await store.getDecision(actor.spaceId, id);
        if (!row || row.userId !== actor.userId) throw new IsolationError();
        return decisionView(row, await botNames(actor.spaceId, [row.botId]));
      },
      /**
       * Take a decision back: it is marked reversed, the owner's word becomes a standing decision
       * (so the same kind of choice follows it next time), and the agent that the decision was
       * made for is told in its chat.
       */
      async reverse(actor: Actor, input: { id: string; note?: string | undefined }) {
        const row = await store.getDecision(actor.spaceId, input.id);
        if (!row || row.userId !== actor.userId) throw new IsolationError();
        if (row.status === "reversed")
          throw new ORPCError("CONFLICT", { message: "This decision was already reversed." });
        const user = await deps.prisma.user.findUnique({
          where: { id: actor.userId },
          select: { timezone: true },
        });
        let today = new Date().toISOString().slice(0, 10);
        try {
          today = new Intl.DateTimeFormat("en-CA", { timeZone: user?.timezone ?? "UTC" }).format(
            new Date(),
          );
        } catch {
          // The date is context only; UTC is a fine fallback.
        }
        const standingKey =
          row.source === "policy"
            ? undefined
            : await recordReversalStanding(
                { memory: deps.memory, prisma: deps.prisma },
                adapterContext(actor, "decisions.reverse"),
                {
                  decisionId: row.id,
                  question: row.question,
                  choice: row.choice,
                  note: input.note,
                  today,
                },
              );
        const reversed = await store.markReversed(actor.spaceId, row.id, {
          note: input.note ?? null,
          standingKey: standingKey ?? null,
        });
        if (!reversed)
          throw new ORPCError("CONFLICT", { message: "This decision was already reversed." });
        if (row.source === "policy" && row.class) {
          // A reversed policy change puts the class back on the rule it had before.
          const previous = row.alternatives[0] as DecisionRuleName | undefined;
          if (previous)
            await store.setPolicyRow(actor.spaceId, row.class, {
              rule: previous,
            });
        } else if (row.botId) {
          const bot = await deps.prisma.bot.findFirst({
            where: { id: row.botId, spaceId: actor.spaceId, archivedAt: null },
            select: { id: true },
          });
          if (bot)
            await sendAsOwner(actor, {
              botId: bot.id,
              text: [
                `[Reversal from "Decisions"] I take back a decision that was made for me.`,
                `The question was: "${row.question.slice(0, 400)}"`,
                `What was decided: "${row.choice.slice(0, 300)}"`,
                input.note?.trim()
                  ? `What I want instead: ${input.note.trim()}`
                  : "Undo it if it was already acted on, tell me what you changed back, and ask me before deciding this kind of thing again.",
              ].join("\n"),
              clientNonce: `decision-reverse:${row.id}`,
            }).catch((error: unknown) => {
              getLogger().error("decision.reversal_send_failed", error);
            });
        }
        getLogger().info("decision.reversed", {
          "decision.id": row.id,
          "decision.class": row.class ?? undefined,
          "decision.decided_by": row.decidedBy,
          "decision.standing": Boolean(standingKey),
          "bot.id": row.botId ?? undefined,
        });
        return decisionView(reversed, await botNames(actor.spaceId, [reversed.botId]));
      },
    },

    inbox: {
      async list(
        actor: Actor,
        input: { state?: "open" | "closed" | "all"; limit?: number } = {},
      ): Promise<InboxItem[]> {
        // Catch up with the chats first, for a moment only: the worker's pass does the rest.
        if (decisionsConfig().inbox && (input.state ?? "open") !== "closed")
          await Promise.race([
            Promise.all([
              reconcileSpaceInbox(inboxDeps, actor, hooks(actor)).catch((error) =>
                getLogger().error("inbox.reconcile_failed", error),
              ),
              // Integration 1129: what waits on him outside a question card (stalled work,
              // parked workstreams, briefs, changes of direction), as the worker's pass does.
              ownerAttentionItems(deps.prisma, actor)
                .then((items) => ingestOwnerAttention(inboxDeps, actor.spaceId, items, actor))
                .catch((error) => getLogger().error("inbox.attention_failed", error)),
            ]),
            new Promise((resolve) => setTimeout(resolve, LIST_RECONCILE_BUDGET_MS)),
          ]);
        const rows = await store.listItems(actor.spaceId, {
          ...(input.state ? { state: input.state } : {}),
          ...(input.limit ? { limit: input.limit } : {}),
          userId: actor.userId,
        });
        const names = await botNames(
          actor.spaceId,
          rows.flatMap((row) => row.askers.map((asker) => asker.botId)),
        );
        const works = await workOf(actor.spaceId, rows);
        const views = rows.map((row) => itemView(row, names, works));
        return (input.state ?? "open") === "open" ? views.sort(compareInboxItems) : views;
      },
      async count(actor: Actor): Promise<{ open: number }> {
        return { open: await store.countOpen(actor.spaceId, actor.userId) };
      },
      async answer(
        actor: Actor,
        input: {
          id: string;
          optionId?: string | undefined;
          text?: string | undefined;
          via?: "web" | "app" | "voice" | undefined;
        },
      ): Promise<InboxItem> {
        const owned = await store.getItem(actor.spaceId, input.id);
        if (!owned || owned.userId !== actor.userId) throw new IsolationError();
        try {
          const done = await answerInboxItem(answerDeps, {
            spaceId: actor.spaceId,
            userId: actor.userId,
            id: input.id,
            optionId: input.optionId,
            text: input.text,
            via: input.via ?? "web",
            hooks: hooks(actor),
          });
          return await oneItemView(done.item);
        } catch (error) {
          return inboxError(error);
        }
      },
      async snooze(actor: Actor, input: { id: string; hours: number }): Promise<InboxItem> {
        const item = await store.getItem(actor.spaceId, input.id);
        if (!item || item.userId !== actor.userId) throw new IsolationError();
        const until = input.hours > 0 ? new Date(Date.now() + input.hours * 3_600_000) : null;
        const updated = await store.updateItem(
          actor.spaceId,
          item.id,
          {
            snoozedUntil: until,
            // A snoozed proposal's default waits with it.
            ...(until && item.deadlineAt && item.deadlineAt < until ? { deadlineAt: until } : {}),
          },
          "open",
        );
        if (!updated) throw new ORPCError("CONFLICT", { message: "This item is already closed." });
        return oneItemView(updated);
      },
      /** Fork (FORK.md 1.54): the re-check sweep at once, over every open item of his. */
      async recheck(
        actor: Actor,
        input: {
          apply?: boolean | undefined;
          limit?: number | undefined;
          id?: string | undefined;
        } = {},
      ) {
        const items = await recheckSpaceInbox(
          {
            ...inboxDeps,
            readStanding: () =>
              readStandingOrders(deps.memory, adapterContext(actor, "inbox.recheck")),
            // Fork (FORK.md 1.63): the asking agent's own rules (1.62), for its own items.
            readAgentStanding: async (botId: string) =>
              (
                await readAgentStanding(
                  deps.memory as never,
                  adapterContext(actor, "inbox.recheck"),
                  botId,
                )
              ).content,
          },
          {
            spaceId: actor.spaceId,
            userId: actor.userId,
            apply: input.apply === true,
            all: true,
            limit: input.limit ?? 50,
            ...(input.id ? { ids: [input.id] } : {}),
          },
        );
        return { items };
      },
      async retire(actor: Actor, input: { id: string; reason?: string | undefined }) {
        const item = await store.getItem(actor.spaceId, input.id);
        if (!item || item.userId !== actor.userId) throw new IsolationError();
        if (item.state !== "open")
          throw new ORPCError("CONFLICT", { message: "This item is already closed." });
        const retired = await retireInboxItem(inboxDeps, {
          item,
          reason: input.reason?.trim() || "Closed by the owner: not needed.",
          basis: "owner",
          userId: actor.userId,
        });
        return oneItemView(retired);
      },
    },
  };
}
