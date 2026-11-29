/**
 * Fork (FORK.md 1.46): decision rights, the decision log and the owner's inbox.
 *
 * - decisionPolicy: per Space, which rule each class of decision follows (decide and log, decide
 *   and tell, propose with a default and a deadline, must ask).
 * - decisions: what was decided, by whom (the agent side, the owner, or a default after its
 *   deadline), with one-tap Reverse.
 * - inbox: everything that waits on the owner across agents and chats, answered in one tap.
 */
import { oc } from "@orpc/contract";
import * as z from "zod";
import { Id } from "../ids.js";

export const DecisionClassSchema = z.enum([
  "money",
  "outward",
  "account",
  "deletion",
  "brand_taste",
  "strategy",
  "scope",
  "technical",
  "internal",
]);
export type DecisionClassName = z.infer<typeof DecisionClassSchema>;

export const DecisionRuleSchema = z.enum([
  "decide_log",
  "decide_notify",
  "propose_default",
  "must_ask",
]);
export type DecisionRuleName = z.infer<typeof DecisionRuleSchema>;

export const DecisionPolicyRowSchema = z.object({
  class: DecisionClassSchema,
  rule: DecisionRuleSchema,
  /** The rule this class has when the Space sets none. */
  defaultRule: DecisionRuleSchema,
  /** For propose_default: hours until the recommended default applies. */
  deadlineHours: z.number().nullable(),
  note: z.string().nullable(),
});
export type DecisionPolicyRowView = z.infer<typeof DecisionPolicyRowSchema>;

export const DecisionPolicySchema = z.object({
  rows: z.array(DecisionPolicyRowSchema),
  /** False when the deployment switched decision rights off (DECISION_POLICY=0). */
  enabled: z.boolean(),
});
export type DecisionPolicyView = z.infer<typeof DecisionPolicySchema>;

export const DecidedBySchema = z.enum(["agent", "owner", "default_on_timeout"]);
export type DecidedBy = z.infer<typeof DecidedBySchema>;

export const DecisionSchema = z.object({
  id: Id,
  createdAt: z.string(),
  decidedBy: DecidedBySchema,
  class: DecisionClassSchema.nullable(),
  rule: DecisionRuleSchema.nullable(),
  /** ask_tool / plan / final_reply / inbox / policy. */
  source: z.string(),
  question: z.string(),
  choice: z.string(),
  reason: z.string().nullable(),
  alternatives: z.array(z.string()),
  reversible: z.boolean(),
  status: z.enum(["active", "reversed"]),
  reversedAt: z.string().nullable(),
  reversalNote: z.string().nullable(),
  botId: Id.nullable(),
  botName: z.string().nullable(),
  threadId: Id.nullable(),
  runId: Id.nullable(),
  messageId: Id.nullable(),
  inboxItemId: z.string().nullable(),
  workItemId: z.string().nullable(),
});
export type Decision = z.infer<typeof DecisionSchema>;

export const InboxStateSchema = z.enum(["open", "answered", "defaulted", "retired"]);
export const InboxKindSchema = z.enum([
  "ask",
  "approval",
  "plan",
  "skill",
  "prose",
  "memory",
  "chat",
  "brief",
  "direction",
  "work",
]);

export const InboxAskerSchema = z.object({
  botId: Id,
  botName: z.string().nullable(),
  threadId: Id,
  runId: Id.nullable(),
  messageId: Id.nullable(),
  state: z.enum(["waiting", "answered", "retired"]),
  askedAt: z.string(),
});

export const InboxItemSchema = z.object({
  id: Id,
  createdAt: z.string(),
  updatedAt: z.string(),
  state: InboxStateSchema,
  kind: InboxKindSchema,
  /** The card's block kind (ask, secret, plan, takeover, ...), for the list's wording. */
  blockKind: z.string(),
  title: z.string(),
  question: z.string(),
  detail: z.string().nullable(),
  options: z.array(z.object({ id: z.string(), label: z.string() })),
  /** The option id (or text) that is recommended and, for a proposal, applies at the deadline. */
  recommended: z.string().nullable(),
  rule: DecisionRuleSchema,
  class: DecisionClassSchema.nullable(),
  /** When the recommended default applies by itself; null = it waits for him. */
  deadlineAt: z.string().nullable(),
  snoozedUntil: z.string().nullable(),
  blocked: z.string().nullable(),
  costOfDelay: z.enum(["low", "medium", "high"]),
  askers: z.array(InboxAskerSchema),
  /** Integration 1129: the tracked work (FORK.md 1.45) that waits for this answer. */
  work: z
    .object({
      id: z.string(),
      title: z.string(),
      state: z.string(),
      /** Fork (FORK.md 1.54): where the work stands, so a stale item shows as stale. */
      lastProgressAt: z.string().nullable().optional(),
      lastProgressNote: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
  answer: z.string().nullable(),
  answeredAt: z.string().nullable(),
  retiredReason: z.string().nullable(),
  decisionId: z.string().nullable(),
  workItemId: z.string().nullable(),
});
export type InboxItem = z.infer<typeof InboxItemSchema>;

export const decisionPolicyProcedures = {
  get: oc.output(DecisionPolicySchema),
  /** Change one class's rule (null rule = back to its default). Logged as the owner's decision. */
  set: oc
    .input(
      z.object({
        class: DecisionClassSchema,
        rule: DecisionRuleSchema.nullable(),
        deadlineHours: z.number().min(1).max(336).optional(),
        note: z.string().trim().max(300).optional(),
      }),
    )
    .output(DecisionPolicySchema),
  /**
   * A review of the Space's standing orders (read-only): rules that read as finished or
   * contradicting, rules about when to ask, and ONE decision-rights rule proposed in their place.
   */
  standingReview: oc.output(
    z.object({
      entries: z.number().int(),
      /** False when no model answered: there are then no proposals. */
      judged: z.boolean(),
      retire: z.array(
        z.object({
          key: z.string(),
          why: z.enum(["finished", "contradicts", "asking_rule"]),
          with: z.string().nullable(),
          note: z.string(),
          text: z.string(),
          set: z.string(),
        }),
      ),
      decisionRightsRule: z.string(),
    }),
  ),
};

export const decisionProcedures = {
  list: oc
    .input(
      z
        .object({
          /** for_you = decided by the agent side or by a default; by_you = the owner's own. */
          filter: z.enum(["all", "for_you", "by_you"]).optional(),
          limit: z.number().int().min(1).max(200).optional(),
          /** Page backwards: decisions created before this one. */
          before: z.string().optional(),
        })
        .optional(),
    )
    .output(z.array(DecisionSchema)),
  get: oc.input(z.object({ id: Id })).output(DecisionSchema),
  /**
   * Take a decision back: the deciding agent is told in its chat, and a standing decision is
   * recorded so the same kind of choice follows the owner's word next time.
   */
  reverse: oc
    .input(z.object({ id: Id, note: z.string().trim().max(600).optional() }))
    .output(DecisionSchema),
};

export const inboxProcedures = {
  list: oc
    .input(
      z
        .object({
          state: z.enum(["open", "closed", "all"]).optional(),
          limit: z.number().int().min(1).max(200).optional(),
        })
        .optional(),
    )
    .output(z.array(InboxItemSchema)),
  /** Open items not snoozed, for the navigation badge. */
  count: oc.output(z.object({ open: z.number().int() })),
  /** One answer for every agent that asked: an option id, or free text. */
  answer: oc
    .input(
      z
        .object({
          id: Id,
          optionId: z.string().max(200).optional(),
          text: z.string().trim().min(1).max(4_000).optional(),
          via: z.enum(["web", "app", "voice"]).optional(),
        })
        .refine((input) => Boolean(input.optionId) !== Boolean(input.text), {
          message: "Send an option or a text answer",
        }),
    )
    .output(InboxItemSchema),
  snooze: oc.input(z.object({ id: Id, hours: z.number().min(0).max(336) })).output(InboxItemSchema),
  /** Close an item that no longer needs him; its cards in the chats show it. */
  retire: oc
    .input(z.object({ id: Id, reason: z.string().trim().max(300).optional() }))
    .output(InboxItemSchema),
  /**
   * Fork (FORK.md 1.54): read every open question, prose ask and work card of his once more
   * against what happened after it (the worker's sweep, at once): settled ones are retired, a
   * question filed on a judge timeout is put to the decision judge again. `apply` false (the
   * default) writes nothing; the judges are still asked.
   */
  recheck: oc
    .input(
      z
        .object({
          apply: z.boolean().optional(),
          limit: z.number().int().min(1).max(100).optional(),
          /** Only this item (a request per item keeps each request short). */
          id: Id.optional(),
        })
        .optional(),
    )
    .output(
      z.object({
        items: z.array(
          z.object({
            id: z.string(),
            kind: z.string(),
            question: z.string(),
            createdAt: z.string(),
            action: z.enum(["keep", "retire", "decided"]),
            basis: z.string(),
            reason: z.string(),
            judged: z.boolean(),
          }),
        ),
      }),
    ),
};
