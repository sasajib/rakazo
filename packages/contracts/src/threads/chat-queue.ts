import { oc } from "@orpc/contract";
import * as z from "zod";
import { Id } from "../ids.js";

/**
 * Fork (FORK.md 1.48): the work queue of one agent chat. An item is a task of the chat (at work,
 * waiting on the person, or waiting to start) or an addition a working task has not read yet.
 */
export const ChatQueueItemId = z
  .string()
  .min(3)
  .max(80)
  .regex(/^(task|addition):[A-Za-z0-9_-]+$/);

export const CHAT_QUEUE_TEXT_MAX_LENGTH = 20_000;

export const ChatQueueItemSchema = z.object({
  id: ChatQueueItemId,
  kind: z.enum(["task", "addition"]),
  /**
   * running: at work. question: waiting on the person. waiting: has not started (only these can be
   * edited, reordered, merged or run now). attached: an addition its task has not read yet.
   */
  state: z.enum(["running", "question", "waiting", "attached"]),
  /** The task's run; for an addition, the run of the task it is attached to. */
  runId: Id,
  /** An addition's task. */
  parentId: ChatQueueItemId.optional(),
  /** Place in the waiting line, 1 = next. */
  position: z.number().int().positive().optional(),
  title: z.string(),
  /** What will run (or runs): the request as written, edited or merged. */
  text: z.string(),
  source: z.enum(["person", "agent", "routine", "platform"]),
  /** The chat messages behind the item, in order (several after a merge). */
  sourceMessages: z.array(
    z.object({ id: Id, seq: z.number().int().nonnegative(), text: z.string() }),
  ),
  edited: z.boolean(),
  merged: z.boolean(),
  /** Sent as "add to queue": starts when the work ahead of it is done, not beside it. */
  held: z.boolean(),
  /** The caller gave this work (only then may they change it). */
  mine: z.boolean(),
  startedAt: z.string().nullable(),
  createdAt: z.string(),
  /** The task's latest progress line, from the platform's records. */
  progress: z.string().optional(),
  steps: z
    .object({ started: z.number().int().nonnegative(), finished: z.number().int().nonnegative() })
    .optional(),
  /** Helpers of this task still waiting for a helper slot. */
  queuedHelpers: z.number().int().nonnegative(),
  question: z
    .object({
      messageId: Id.optional(),
      text: z.string(),
      kind: z.enum(["question", "approval", "secret", "takeover"]),
    })
    .optional(),
  can: z.object({
    stop: z.boolean(),
    remove: z.boolean(),
    edit: z.boolean(),
    reorder: z.boolean(),
    merge: z.boolean(),
    runNow: z.boolean(),
  }),
});
export type ChatQueueItem = z.infer<typeof ChatQueueItemSchema>;

export const ChatQueueMessageState = z.enum(["edited", "removed", "merged"]);
export type ChatQueueMessageState = z.infer<typeof ChatQueueMessageState>;

export const ChatQueueSchema = z.object({
  botId: Id,
  threadId: Id,
  /** False when the queue is switched off on this server (`CHAT_QUEUE=0`): show nothing. */
  enabled: z.boolean(),
  /** "Run my tasks one at a time, in order" is on for this chat. */
  serial: z.boolean(),
  /** How many tasks may work at once here. */
  capacity: z.number().int().positive(),
  counts: z.object({
    running: z.number().int().nonnegative(),
    waiting: z.number().int().nonnegative(),
    questions: z.number().int().nonnegative(),
    additions: z.number().int().nonnegative(),
  }),
  /** Running tasks (each followed by its additions), tasks waiting on the person, the waiting line. */
  items: z.array(ChatQueueItemSchema),
  /** Chat messages the queue changed, so the transcript can mark them. */
  messageStates: z.record(Id, ChatQueueMessageState),
});
export type ChatQueue = z.infer<typeof ChatQueueSchema>;

/**
 * `ok: false, reason: "already_started"`: an item named in the call started (or ended) between the
 * list the person saw and the call. Nothing was changed; `queue` is the state now.
 */
export const ChatQueueMutationSchema = z.object({
  ok: z.boolean(),
  reason: z.enum(["already_started"]).optional(),
  /** The items that had already started. */
  itemIds: z.array(ChatQueueItemId).optional(),
  /** After a merge: the one task the items became. */
  itemId: ChatQueueItemId.optional(),
  /** After run now: true when it starts at once, false when it became the next in line. */
  started: z.boolean().optional(),
  /** After a merge: who wrote the brief (the person, the model, or the plain joined text). */
  basis: z.enum(["given", "model", "concatenated"]).optional(),
  queue: ChatQueueSchema,
});
export type ChatQueueMutation = z.infer<typeof ChatQueueMutationSchema>;

const queueTarget = z
  .object({ botId: Id.optional(), threadId: Id.optional() })
  .refine((input) => Boolean(input.botId) !== Boolean(input.threadId), {
    message: "Provide exactly one of botId or threadId",
    path: ["botId"],
  });

const queueText = z.string().trim().min(1).max(CHAT_QUEUE_TEXT_MAX_LENGTH);

export const chatQueueRpc = {
  chatQueue: {
    get: oc.input(queueTarget).output(ChatQueueSchema),
    /** A waiting task or an unread addition never runs. A task at work is stopped with Stop. */
    remove: oc.input(z.object({ itemId: ChatQueueItemId })).output(ChatQueueMutationSchema),
    /** Puts a waiting task right before another one; `before: null` puts it last. */
    reorder: oc
      .input(z.object({ itemId: ChatQueueItemId, before: ChatQueueItemId.nullable() }))
      .output(ChatQueueMutationSchema),
    /** The text is what runs; the message stays in the chat, marked as edited. */
    edit: oc
      .input(z.object({ itemId: ChatQueueItemId, text: queueText }))
      .output(ChatQueueMutationSchema),
    /** Several waiting tasks become one. Without `text` the server writes the merged brief. */
    merge: oc
      .input(
        z.object({ itemIds: z.array(ChatQueueItemId).min(2).max(20), text: queueText.optional() }),
      )
      .output(ChatQueueMutationSchema),
    /** Starts a waiting task now when the chat has a free slot, else makes it the next one. */
    runNow: oc.input(z.object({ itemId: ChatQueueItemId })).output(ChatQueueMutationSchema),
    /** `serial`: run this chat's tasks one at a time, in order. */
    setOptions: oc
      .input(
        z
          .object({ botId: Id.optional(), threadId: Id.optional(), serial: z.boolean() })
          .refine((input) => Boolean(input.botId) !== Boolean(input.threadId), {
            message: "Provide exactly one of botId or threadId",
            path: ["botId"],
          }),
      )
      .output(ChatQueueSchema),
  },
};
