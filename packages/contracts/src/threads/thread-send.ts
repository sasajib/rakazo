import * as z from "zod";
import { Id } from "../ids.js";
import { NativeCalendarDeviceKey } from "../personal-calendar/personal-calendar.js";
import { ATTACHMENT_COUNT_CEILING } from "./attachments.js";
import { REPLY_QUOTE_MAX_LENGTH, THREAD_MESSAGE_TEXT_MAX_LENGTH } from "./thread.js";

export const threadTarget = z
  .object({
    botId: Id.optional(),
    groupId: Id.optional(),
  })
  .superRefine((input, ctx) => {
    const hasBot = Boolean(input.botId);
    const hasGroup = Boolean(input.groupId);
    if (hasBot === hasGroup) {
      ctx.addIssue({
        code: "custom",
        message: "Provide exactly one of botId or groupId",
        path: ["botId"],
      });
    }
  });

const structuredMentionTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("bot"), id: Id }),
  z.object({ kind: z.literal("group"), id: Id }),
  z.object({ kind: z.literal("routine"), id: Id }),
  z.object({ kind: z.literal("connector"), id: Id }),
]);

const threadSendFields = threadTarget.safeExtend({
  imageHandling: z.enum(["confirm", "file"]).optional(),
  text: z.string().max(THREAD_MESSAGE_TEXT_MAX_LENGTH).optional(),
  artifactIds: z.array(Id).max(ATTACHMENT_COUNT_CEILING).optional(),
  /** Bare bot ids (legacy) or typed mention chips from the composer. */
  mentions: z
    .array(z.union([Id, structuredMentionTarget]))
    .max(64)
    .optional(),
  replyToMessageId: Id.optional(),
  replyQuote: z.string().trim().min(1).max(REPLY_QUOTE_MAX_LENGTH).optional(),
  nativeCalendarDeviceKey: NativeCalendarDeviceKey.optional(),
  /** Sent from the open page: a reply to its card that quotes nothing. */
  fromPage: z.literal(true).optional(),
  clientNonce: z.string().min(1).max(200).optional(),
});

export const threadSendInput = threadSendFields
  .safeExtend({
    /**
     * The caller is asking something (or keeping a question going), so this turn must be answered
     * by its own run even while the bot is working. Absent means "decide from the text".
     */
    answerNow: z.boolean().optional(),
    /**
     * A card the bot is waiting on (a secret, an approval) stays open: this message is a request of
     * its own and starts or steers a run beside the parked one, instead of answering the card or
     * retiring it. The voice agent sets it, because a spoken request must neither be taken as the
     * answer nor cancel what someone at the screen can still fill in.
     */
    leaveCards: z.boolean().optional(),
    /**
     * Fork (FORK.md 1.48): `queue` = "add to queue". The message becomes a waiting task behind the
     * sender's work in flight in this agent chat; no judge reads it, nothing is steered or stopped.
     * Absent or `now` = the ordinary send (routed by the judge when work is in flight).
     */
    mode: z.enum(["now", "queue"]).optional(),
  })
  .superRefine((input, ctx) => {
    const text = input.text?.trim() ?? "";
    const artifactIds = input.artifactIds ?? [];
    if (!text && artifactIds.length === 0) {
      ctx.addIssue({
        code: "custom",
        message: "Provide text or at least one attachment",
        path: ["text"],
      });
    }
    if (input.replyQuote && !input.replyToMessageId) {
      ctx.addIssue({
        code: "custom",
        message: "replyQuote requires replyToMessageId",
        path: ["replyQuote"],
      });
    }
  });

export const threadSendOutput = z.object({
  taskId: Id,
  runId: Id,
  seq: z.number().int(),
  runIds: z.array(Id).optional(),
  /** The run that answers this turn beside a busy one, for a client that speaks a single run. */
  talkRunId: Id.nullable().optional(),
});

/** Without text or attachments, only the routines run and no message is saved. */
export const threadSendWithRoutinesInput = threadSendFields.safeExtend({
  clientNonce: z.string().min(1).max(200),
  routineIds: z.array(Id).min(1).max(64),
});
