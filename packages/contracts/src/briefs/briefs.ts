/**
 * Fork (FORK.md 1.49): brief lock. A BRIEF is the locked statement of what a larger piece of work
 * must be: goal, audience, must-haves, must-not, the references the owner gave or approved, what
 * "done" looks like, a budget and the open taste questions (each with a recommended default).
 *
 * - The brief gate (a bounded model judge) decides per piece of work: `none` (small, or covered by
 *   an approved brief / brand kit / standing decision), `self_brief` (the agent writes and locks
 *   it, tells the owner in one line and carries on) or `owner_brief` (the owner locks it).
 * - For `owner_brief` work the agent first shows a few cheap, clearly different directions; full
 *   production starts on the owner's pick.
 * - A change of direction in the owner's words is recorded as a standing decision and raises ONE
 *   card listing the work it affects, with a recommended action per item.
 *
 * Nothing waits on a card: the run that posts one ends, the owner's answer starts the next one
 * (the plan card's model, plans/plans.ts).
 */
import { oc } from "@orpc/contract";
import * as z from "zod";
import { Id } from "../ids.js";

export const BriefGateVerdictSchema = z.enum(["none", "self_brief", "owner_brief"]);
export type BriefGateVerdict = z.infer<typeof BriefGateVerdictSchema>;

export const BriefStateSchema = z.enum([
  "draft",
  "locked_by_agent",
  "locked_by_owner",
  "superseded",
]);
export type BriefState = z.infer<typeof BriefStateSchema>;

/** `brand` = a brand kit (logo, colours, voice, positioning): it covers later similar work. */
export const BriefKindSchema = z.enum(["work", "brand"]);
export type BriefKind = z.infer<typeof BriefKindSchema>;

/** brief = being agreed; options = cheap directions first; production; done = reported. */
export const BriefStageSchema = z.enum(["brief", "options", "production", "done"]);
export type BriefStage = z.infer<typeof BriefStageSchema>;

export const BriefReferenceSchema = z.object({
  label: z.string().max(200),
  url: z.string().max(2_000).optional(),
  artifactId: z.string().max(200).optional(),
});
export type BriefReference = z.infer<typeof BriefReferenceSchema>;

export const BriefBudgetSchema = z.object({
  /** Runs (the agent's own and the ones it hands on) the work may take. */
  runs: z.number().int().min(1).max(500).optional(),
  minutes: z.number().int().min(1).max(100_000).optional(),
  costUsd: z.number().min(0).max(100_000).optional(),
});
export type BriefBudget = z.infer<typeof BriefBudgetSchema>;

export const BriefSpentSchema = z.object({
  runs: z.number().int(),
  minutes: z.number(),
  costUsd: z.number(),
});
export type BriefSpent = z.infer<typeof BriefSpentSchema>;

/** An open question of taste, asked before building, with the agent's recommended default. */
export const BriefQuestionSchema = z.object({
  id: z.string().max(40),
  question: z.string().max(300),
  /** What the agent goes with when the owner just approves. */
  recommended: z.string().max(300),
  options: z.array(z.string().max(200)).max(5).optional(),
  answer: z.string().max(1_000).optional(),
});
export type BriefQuestion = z.infer<typeof BriefQuestionSchema>;

/** One cheap, low-fidelity direction (a thumbnail, an outline, one paragraph, one screen). */
export const BriefDirectionSchema = z.object({
  id: z.string().max(40),
  letter: z.string().max(4),
  title: z.string().max(160),
  summary: z.string().max(1_200),
  /** How it differs from the others, in a few words. */
  differs: z.string().max(200).optional(),
  artifactId: z.string().max(200).optional(),
  url: z.string().max(2_000).optional(),
});
export type BriefDirection = z.infer<typeof BriefDirectionSchema>;

export const BriefAcceptanceResultSchema = z.object({
  point: z.number().int().min(1),
  met: z.boolean(),
  note: z.string().max(400).optional(),
});
export type BriefAcceptanceResult = z.infer<typeof BriefAcceptanceResultSchema>;

const briefFields = {
  title: z.string().max(200),
  briefKind: BriefKindSchema,
  goal: z.string().max(600),
  audience: z.string().max(400),
  mustHaves: z.array(z.string().max(300)).max(12),
  mustNot: z.array(z.string().max(300)).max(12),
  references: z.array(BriefReferenceSchema).max(12),
  /** What "done" looks like: the acceptance points the final report answers by number. */
  acceptance: z.array(z.string().max(300)).max(8),
  budget: BriefBudgetSchema,
  questions: z.array(BriefQuestionSchema).max(6),
};

/** What the card is asking for right now. */
export const BriefCardViewSchema = z.enum(["brief", "directions", "budget"]);
export const BriefCardStatusSchema = z.enum([
  /** Waits for the owner (approve the brief / pick a direction / decide on the budget). */
  "pending",
  /** A notice: the agent locked the brief itself and carried on. */
  "notice",
  "approved",
  /** "Skip the brief, just build". */
  "skipped",
  "changes",
  "picked",
  /** "None of these: here is my reference". */
  "own_reference",
  "continued",
  "stopped",
  /** A newer card of the same brief replaced it. */
  "replaced",
]);
export type BriefCardStatus = z.infer<typeof BriefCardStatusSchema>;

/** The chat card of a brief (one screen). */
export const BriefBlockSchema = z.object({
  kind: z.literal("brief"),
  briefId: Id,
  view: BriefCardViewSchema,
  status: BriefCardStatusSchema,
  ...briefFields,
  /** Named apart from other cards' `state` (a computer card has one of its own). */
  briefState: BriefStateSchema,
  stage: BriefStageSchema,
  version: z.number().int(),
  /** Earlier approved briefs / brand kits this one relies on ("already decided"). */
  reliesOn: z.array(z.object({ briefId: z.string(), title: z.string() })).optional(),
  directions: z.array(BriefDirectionSchema).optional(),
  /** The agent's recommended direction (its id). */
  recommendedDirection: z.string().optional(),
  pickedDirection: z.string().optional(),
  spent: BriefSpentSchema.optional(),
  results: z.array(BriefAcceptanceResultSchema).optional(),
  /** One or two sentences, what a call says aloud. */
  spoken: z.string().optional(),
  /**
   * Fork (integration 1129): the work was built before he locked this brief. The card says so: what
   * was delivered is a draft, and the brief still waits for him.
   */
  builtBeforeLock: z.boolean().optional(),
  /** Fork (integration 1129): the tracked work item (1.45) this brief is the brief of. */
  workItemId: z.string().optional(),
});
export type BriefBlock = z.infer<typeof BriefBlockSchema>;

export const DirectionChangeActionSchema = z.enum(["continue", "adapt", "drop"]);
export type DirectionChangeAction = z.infer<typeof DirectionChangeActionSchema>;

export const DirectionChangeItemSchema = z.object({
  id: z.string().max(80),
  type: z.enum(["brief", "run"]),
  title: z.string().max(240),
  agent: z.string().max(120).optional(),
  /** What the platform recommends; "adapt" unless the judge was sure of another. */
  recommended: DirectionChangeActionSchema,
  reason: z.string().max(300).optional(),
  /** What the owner chose (set when the card is decided). */
  action: DirectionChangeActionSchema.optional(),
});
export type DirectionChangeItem = z.infer<typeof DirectionChangeItemSchema>;

/** The ONE card a change of direction raises: what changed and the work it affects. */
export const DirectionChangeBlockSchema = z.object({
  kind: z.literal("direction_change"),
  changeId: Id,
  /** The new direction, one sentence, as recorded in the standing decisions. */
  statement: z.string().max(700),
  /** The standing decision it replaced, when there was one. */
  previous: z.string().max(700).optional(),
  key: z.string().max(80),
  items: z.array(DirectionChangeItemSchema).max(30),
  /** undone = the owner said it was not a change of direction; the old decision is back. */
  status: z.enum(["pending", "decided", "undone"]),
  spoken: z.string().optional(),
});
export type DirectionChangeBlock = z.infer<typeof DirectionChangeBlockSchema>;

export const BriefSchema = z.object({
  id: Id,
  botId: Id,
  botName: z.string().nullable(),
  threadId: Id,
  ...briefFields,
  state: BriefStateSchema,
  stage: BriefStageSchema,
  gate: z.string(),
  version: z.number().int(),
  revisesId: z.string().nullable(),
  supersededById: z.string().nullable(),
  /** The owner said "skip the brief, just build". */
  skipped: z.boolean(),
  /** Paused by a change of direction until the owner decides on its card. */
  onHold: z.boolean(),
  directions: z.array(BriefDirectionSchema),
  pickedDirection: z.string().nullable(),
  ownerReference: z.string().nullable(),
  results: z.array(BriefAcceptanceResultSchema),
  reliesOn: z.array(z.object({ briefId: z.string(), title: z.string() })),
  spent: BriefSpentSchema,
  workItemId: z.string().nullable(),
  inboxItemId: z.string().nullable(),
  decisionId: z.string().nullable(),
  lockedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Brief = z.infer<typeof BriefSchema>;

/** The filter of the Briefs list: open = draft, locked = either lock. */
export const BriefListFilterSchema = z.enum(["open", "locked", "superseded", "all"]);

const BriefEditSchema = z.object({
  title: briefFields.title.optional(),
  goal: briefFields.goal.optional(),
  audience: briefFields.audience.optional(),
  mustHaves: briefFields.mustHaves.optional(),
  mustNot: briefFields.mustNot.optional(),
  references: briefFields.references.optional(),
  acceptance: briefFields.acceptance.optional(),
  budget: briefFields.budget.optional(),
  /** Answers to the taste questions, by question id. */
  answers: z.array(z.object({ id: z.string().max(40), answer: z.string().max(1_000) })).optional(),
});
export type BriefEdit = z.infer<typeof BriefEditSchema>;

export const briefProcedures = {
  list: oc
    .input(z.object({ filter: BriefListFilterSchema.optional(), botId: Id.optional() }))
    .output(z.array(BriefSchema)),
  get: oc.input(z.object({ briefId: Id })).output(BriefSchema),
  /** The owner edits a brief: a new version; `lock` also locks it (locked_by_owner). */
  update: oc
    .input(z.object({ briefId: Id, edit: BriefEditSchema, lock: z.boolean().optional() }))
    .output(BriefSchema),
  /** Marks a brief superseded (it no longer covers later work). */
  supersede: oc.input(z.object({ briefId: Id, byBriefId: Id.optional() })).output(BriefSchema),
  /** The brief card: Approve (with the taste answers) / Edit (what to change) / skip, just build. */
  decide: oc
    .input(
      z.object({
        briefId: Id,
        decision: z.enum(["approve", "change", "skip"]),
        edit: BriefEditSchema.optional(),
        text: z.string().trim().min(1).max(8_000).optional(),
        /** "voice": the call agent heard it and sends the caller's words itself. */
        via: z.enum(["click", "voice"]).optional(),
      }),
    )
    .output(BriefBlockSchema),
  /** The directions card: one of the directions, or none with the owner's own reference. */
  pick: oc
    .input(
      z.object({
        briefId: Id,
        directionId: z.string().max(40).optional(),
        /** "None of these": what he wants instead (a link, a description, an attached example). */
        reference: z.string().trim().min(1).max(4_000).optional(),
        via: z.enum(["click", "voice"]).optional(),
      }),
    )
    .output(BriefBlockSchema),
  /** The budget card: carry on with a further allowance, or stop here. */
  budget: oc
    .input(z.object({ briefId: Id, decision: z.enum(["continue", "stop"]) }))
    .output(BriefBlockSchema),
  /** The direction-change card: an action per listed item, or undo (it was not a change). */
  decideDirectionChange: oc
    .input(
      z.object({
        changeId: Id,
        undo: z.boolean().optional(),
        actions: z
          .array(z.object({ itemId: z.string().max(80), action: DirectionChangeActionSchema }))
          .max(30)
          .optional(),
      }),
    )
    .output(DirectionChangeBlockSchema),
};
