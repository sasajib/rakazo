/**
 * Fork (FORK.md 1.45): the work ledger as the apps show it. One item per piece of work the owner
 * gave, grouped into workstreams. The owner can drop, park, reopen, reassign or confirm an item;
 * everything else is written by the platform (his messages, run endings, the stall watch).
 */
import { oc } from "@orpc/contract";
import * as z from "zod";
import { Id } from "../ids.js";

export const WorkItemStateSchema = z.enum([
  "open",
  "working",
  "waiting_on_owner",
  "waiting_on_agent",
  "stalled",
  "done_told",
  "done_untold",
  "dropped",
]);
export type WorkItemStateName = z.infer<typeof WorkItemStateSchema>;

export const WorkstreamStateSchema = z.enum(["now", "next", "parked", "done", "dropped"]);
export type WorkstreamStateName = z.infer<typeof WorkstreamStateSchema>;

export const WorkDelegationSchema = z.object({
  botId: z.string(),
  runId: z.string(),
  kind: z.enum(["agent", "helper"]),
  title: z.string(),
  state: z.string(),
  at: z.string(),
});

export const WorkItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  state: WorkItemStateSchema,
  stateReason: z.string().nullable(),
  /** new_task | addition | replace */
  kind: z.string(),
  ownerBotId: z.string(),
  /** The agent's name, or null when the agent is gone. */
  ownerBotName: z.string().nullable(),
  threadId: z.string().nullable(),
  /** His message that gave the work: the chat opens at it. */
  sourceMessageId: z.string().nullable(),
  sourceKind: z.string(),
  runId: z.string().nullable(),
  delegations: z.array(WorkDelegationSchema.extend({ botName: z.string().nullable() })),
  lastProgressAt: z.string(),
  lastProgressNote: z.string().nullable(),
  /** The reply that reported the result, and the files it attached. */
  resultMessageId: z.string().nullable(),
  resultArtifactIds: z.array(z.string()),
  /** Integration 1129: the files of this work (the result's, and those made under it), by name. */
  files: z.array(z.object({ id: z.string(), name: z.string() })).optional(),
  workstreamId: z.string().nullable(),
  nudges: z.number().int(),
  stalledAt: z.string().nullable(),
  closedAt: z.string().nullable(),
  createdAt: z.string(),
  decisionId: z.string().nullable(),
  inboxItemId: z.string().nullable(),
  briefId: z.string().nullable(),
});
export type WorkItem = z.infer<typeof WorkItemSchema>;

export const WorkstreamSchema = z.object({
  id: z.string(),
  title: z.string(),
  state: WorkstreamStateSchema,
  stateReason: z.string().nullable(),
  ownerBotId: z.string().nullable(),
  ownerBotName: z.string().nullable(),
  nextStep: z.string().nullable(),
  /** nothing | owner | agent | outside */
  waitingOn: z.string(),
  lastProgressAt: z.string(),
  lastProgressNote: z.string().nullable(),
  closedAt: z.string().nullable(),
  createdAt: z.string(),
  openItems: z.number().int(),
  doneItems: z.number().int(),
  briefId: z.string().nullable(),
});
export type Workstream = z.infer<typeof WorkstreamSchema>;

export const WorkListInput = z.object({
  states: z.array(WorkItemStateSchema).max(8).optional(),
  /** Only work still to do. */
  open: z.boolean().optional(),
  botId: Id.optional(),
  workstreamId: Id.optional(),
  limit: z.number().int().min(1).max(500).optional(),
});

export const WorkSummarySchema = z.object({
  open: z.number().int(),
  working: z.number().int(),
  waitingOnOwner: z.number().int(),
  waitingOnAgent: z.number().int(),
  /** Items that stopped moving: what the inbox shows as one line. */
  stalledCount: z.number().int(),
  doneUntold: z.number().int(),
  doneTold: z.number().int(),
  dropped: z.number().int(),
  workstreamsNow: z.number().int(),
  stalled: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      stateReason: z.string().nullable(),
      stalledAt: z.string().nullable(),
      ownerBotId: z.string(),
      threadId: z.string().nullable(),
      inboxItemId: z.string().nullable(),
      workstreamId: z.string().nullable(),
    }),
  ),
});
export type WorkSummary = z.infer<typeof WorkSummarySchema>;

export const WorkUpdateInput = z.discriminatedUnion("action", [
  z.object({ id: Id, action: z.literal("drop"), reason: z.string().max(300).optional() }),
  z.object({ id: Id, action: z.literal("park"), reason: z.string().max(300).optional() }),
  /** Live again, and sent to its agent. */
  z.object({ id: Id, action: z.literal("reopen") }),
  /** Another agent owns it now, and gets it as a message from him. */
  z.object({ id: Id, action: z.literal("reassign"), botId: Id }),
  /** He confirms it is finished. */
  z.object({ id: Id, action: z.literal("done") }),
  z.object({ id: Id, action: z.literal("retitle"), title: z.string().min(1).max(140) }),
  z.object({
    id: Id,
    action: z.literal("link"),
    workstreamId: Id.nullable().optional(),
    decisionId: z.string().max(100).nullable().optional(),
    inboxItemId: z.string().max(100).nullable().optional(),
    briefId: z.string().max(100).nullable().optional(),
  }),
]);

export const WorkstreamUpdateInput = z.object({
  id: Id,
  state: WorkstreamStateSchema.optional(),
  title: z.string().min(1).max(100).optional(),
  nextStep: z.string().max(300).nullable().optional(),
  reason: z.string().max(300).optional(),
});

export const WorkBackfillInput = z.object({
  days: z.number().int().min(1).max(90),
  /** false (the default) reports what would be kept and writes nothing. */
  apply: z.boolean().optional(),
  limit: z.number().int().min(1).max(50).optional(),
  cursor: Id.optional(),
});

export const WorkBackfillPageSchema = z.object({
  scanned: z.number().int(),
  tasks: z.number().int(),
  created: z.number().int(),
  existing: z.number().int(),
  notWork: z.number().int(),
  unjudged: z.number().int(),
  items: z.array(
    z.object({
      messageId: z.string(),
      at: z.string(),
      title: z.string(),
      state: z.string(),
      created: z.boolean(),
    }),
  ),
  nextCursor: z.string().nullable(),
});
export type WorkBackfillPage = z.infer<typeof WorkBackfillPageSchema>;

export const workProcedures = {
  list: oc.input(WorkListInput).output(z.object({ items: z.array(WorkItemSchema) })),
  get: oc
    .input(z.object({ id: Id }))
    .output(z.object({ item: WorkItemSchema.extend({ request: z.string() }).nullable() })),
  update: oc.input(WorkUpdateInput).output(z.object({ item: WorkItemSchema.nullable() })),
  /** Counts for a badge; `stalledCount` and `stalled` are what the owner's inbox reads. */
  summary: oc.output(WorkSummarySchema),
  /** Build items for his past messages with the same judge (ops/work-ledger-backfill.py). */
  backfill: oc.input(WorkBackfillInput).output(WorkBackfillPageSchema),
};

export const workstreamProcedures = {
  list: oc
    .input(z.object({ states: z.array(WorkstreamStateSchema).max(5).optional() }))
    .output(z.object({ workstreams: z.array(WorkstreamSchema) })),
  update: oc.input(WorkstreamUpdateInput).output(z.object({ ok: z.boolean() })),
};
