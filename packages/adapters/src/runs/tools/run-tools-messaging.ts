import { posix } from "node:path";
import { ATTACHMENT_MAX_COUNT } from "@rakazo/contracts";
import {
  BOT_MESSAGE_MAX_LENGTH,
  BOT_MESSAGE_TOO_LONG,
  isBackgroundRunTrigger,
  redactSecrets,
  resolveBotAddress,
} from "@rakazo/core";
import { readMessageBlocks } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import {
  connectAgent,
  messageConnectedAgent,
  respondAgentConnection,
} from "../../bots/agent-connections.js";
import { handoffToGroupBot } from "../../bots/group-handoff.js";
import { findPostableGroup, postToGroup } from "../../bots/group-post.js";
import {
  briefGateForHandoff,
  lockedBriefCoversPlanNotice,
  recordBriefRun,
  withBriefAttached,
  writeBrandKitNote,
  writeBrief,
} from "../../briefs/index.js";
import { CALL_END_NOT_ASKED, callEndRequested } from "../../calls/call-end-intent.js";
import { endCallFromTool, requestUserCall } from "../../calls/call-request.js";
import {
  normalizeWorkspacePath,
  resolveBotWorkspacePath,
} from "../../computers/screens/computer-support.js";
import {
  findDuplicateNotice,
  isUnattendedRun,
  loadRecentNotices,
} from "../../memory/notice-ledger.js";
import { messageBot, unresolvedBotError } from "../../messaging/bot-messages.js";
import { describeQueueItem, loadBotQueue } from "../../messaging/bot-queue.js";
import { planGateCheck, proposePlan, recordPlanRecipient } from "../../plans/plans.js";
import { startBackgroundHelper } from "../../tasks/background-helpers.js";
import type { RunContext } from "../assembly/run-context.js";
import { runLeaseFor } from "../assembly/run-messages.js";
import {
  canPostLongTaskHeadsUp,
  canPublishDurableProgress,
  flushProgress,
  publishInterimMessage,
  publishMidTurnNarration,
  showNarrationStatus,
} from "../lifecycle/run-progress.js";
import {
  clampUserProgressMessage,
  isProgressMessageTruncated,
  messageUserMaxLength,
} from "../lifecycle/user-progress.js";
import type { ToolCall, ToolHandlers } from "./run-tool-gate.js";
import type { AttachmentBlock } from "./run-tools-files.js";
import { readWorkspaceFile, saveWorkspaceFile } from "./run-tools-files.js";

const ZIP_HELPS = new Set(["file not found or unreadable", "unsupported attachment type"]);

/** `recipientId` is the bot the files were prepared for; delivery must go to that same bot. */
type SentFiles = { files: AttachmentBlock[]; sharedPaths: string[]; recipientId?: string };

/**
 * Files a bot passes by path to another bot. A recipient on the same computer reads them
 * where they are. One elsewhere, or one that cannot be told apart, gets saved copies, filed
 * under the chat that shows them: its own, or the group's for a handoff.
 */
async function prepareSentFiles(
  ctx: RunContext,
  call: ToolCall,
  recipient: { botId?: string; name?: string; groupId?: string },
): Promise<{ error: string } | SentFiles> {
  const paths = filePaths(call);
  if ("error" in paths) return paths;
  if (!paths.length) return { files: [], sharedPaths: [] };
  const target = await findRecipient(ctx, recipient);
  if (!target) {
    if (recipient.groupId) return { error: "no bot found with that id or name. Nothing was sent." };
    const candidates = await ctx.deps.prisma.bot.findMany({
      where: { spaceId: ctx.run.spaceId, archivedAt: null },
      select: { id: true, name: true, thread: { select: { id: true } } },
    });
    return { error: `${unresolvedBotError(candidates, ctx.bot.id)}. Nothing was sent.` };
  }
  const { bot } = ctx;
  if (
    bot.computerId &&
    !bot.computerSwitching &&
    !target.computerSwitching &&
    target.computerId === bot.computerId
  )
    return withRecipient(await sharedFiles(ctx, call, paths), target.id);
  const owner = recipient.groupId
    ? { botId: bot.id, groupId: recipient.groupId }
    : { botId: target.id };
  const copies = await savedCopies(ctx, call, paths, owner);
  if ("error" in copies) return copies;
  return { files: copies, sharedPaths: [], recipientId: target.id };
}

/** The `files` argument as distinct paths, or why it can't be used. */
function filePaths(call: ToolCall): { error: string } | string[] {
  const raw = call.args.files;
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.some((path) => typeof path !== "string" || !path.trim())) {
    return { error: "files must be a list of file paths" };
  }
  const paths = [...new Set(raw.map((path: string) => path.trim()))];
  if (paths.length > ATTACHMENT_MAX_COUNT) {
    return { error: `send at most ${ATTACHMENT_MAX_COUNT} files; zip the rest into one file` };
  }
  return paths;
}

/** Saved copies of the files, all read before any is saved so a bad path leaves nothing behind. */
async function savedCopies(
  ctx: RunContext,
  call: ToolCall,
  paths: string[],
  owner: { botId: string; groupId?: string },
): Promise<{ error: string } | AttachmentBlock[]> {
  const read: Array<{ path: string; bytes: Uint8Array }> = [];
  for (const path of paths) {
    const file = await readWorkspaceFile(ctx, call, path);
    if ("error" in file) {
      // A saved copy travels alone, so a folder or raw source file has to be zipped.
      const hint = ZIP_HELPS.has(file.error) ? "; zip it and send the zip" : "";
      return { error: `${path}: ${file.error}${hint}. Nothing was sent.` };
    }
    read.push({ path, bytes: file.bytes });
  }
  const files: AttachmentBlock[] = [];
  for (const file of read) {
    try {
      files.push((await saveWorkspaceFile(ctx, call, file.path, file.bytes, owner)).block);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "could not save the file";
      return { error: `${file.path}: ${reason}. Nothing was sent.` };
    }
  }
  return files;
}

function withRecipient(prepared: { error: string } | SentFiles, recipientId: string) {
  return "error" in prepared ? prepared : { ...prepared, recipientId };
}

/** The bot a message or handoff names, among the sender's bots or the group's members. */
async function findRecipient(
  ctx: RunContext,
  recipient: { botId?: string; name?: string; groupId?: string },
) {
  const { run, deps, bot } = ctx;
  const candidates = await deps.prisma.bot.findMany({
    where: {
      spaceId: run.spaceId,
      userId: run.userId,
      archivedAt: null,
      ...(recipient.groupId ? { groupMembers: { some: { groupId: recipient.groupId } } } : {}),
    },
    select: { id: true, name: true, computerId: true, computerSwitching: true },
  });
  const target = resolveBotAddress(candidates, recipient);
  return target && target.id !== bot.id ? target : undefined;
}

/** Paths on the shared computer, checked to exist, as any bot on it can address them. */
async function sharedFiles(
  ctx: RunContext,
  call: ToolCall,
  paths: string[],
): Promise<{ error: string } | SentFiles> {
  let computer: Awaited<ReturnType<typeof ctx.computer.get>>;
  try {
    computer = await ctx.computer.get("tool", call.name);
  } catch {
    return { error: "could not reach your computer. Nothing was sent." };
  }
  const sharedPaths: string[] = [];
  for (const path of paths) {
    let stored: string;
    try {
      stored = normalizeWorkspacePath(
        resolveBotWorkspacePath(
          ctx.computer.mode,
          ctx.bot.id,
          path,
          ctx.computer.hostEnvironment?.workspace,
        ),
      );
    } catch {
      return { error: `${path}: path is outside the computer. Nothing was sent.` };
    }
    const parent = posix.dirname(stored);
    // A folder that does not exist fails to list on real computers too, so a listing error
    // cannot be told apart from a wrong path; the error names both.
    const entries = await ctx.deps.sandbox
      .listFiles(computer, parent === "." ? "" : parent, ctx.context)
      .catch(() => undefined);
    if (!entries) {
      return {
        error: `${path}: not found, or your computer could not be read. Nothing was sent.`,
      };
    }
    if (!stored || !entries.some((entry) => normalizeWorkspacePath(entry.path) === stored)) {
      return { error: `${path}: not found. Nothing was sent.` };
    }
    // A path is shown verbatim, so one that holds a secret is refused rather than shown redacted.
    if (redactSecrets(stored, ctx.secrets) !== stored) {
      return { error: "one of the paths can't be shared. Nothing was sent." };
    }
    sharedPaths.push(stored);
  }
  return { files: [], sharedPaths };
}

/**
 * Checked before any file is read or copied: shared paths are added to the message, so a blank
 * one must be caught first, and an oversized one would leave copies behind for nothing.
 */
/** Fork (1.49): the run as the brief gate reads it. */
function briefRunOf(ctx: RunContext) {
  const { run } = ctx;
  return {
    id: run.id,
    spaceId: run.spaceId,
    threadId: run.threadId,
    botId: run.botId,
    userId: run.userId,
    trigger: run.trigger,
    sourceMessageId: run.sourceMessageId ?? null,
    delegatedFromRunId: run.delegatedFromRunId ?? null,
  };
}

function messageError(ctx: RunContext, message: unknown): string | undefined {
  const text = redactSecrets(String(message ?? ""), ctx.secrets).trim();
  if (!text) return "message is required";
  if (text.length > BOT_MESSAGE_MAX_LENGTH) return BOT_MESSAGE_TOO_LONG;
}

/**
 * The message as delivered: shared paths are listed where the recipient reads its task. The list
 * counts toward the message limit, so a message it would push over is refused with the room left.
 */
function deliveredMessage(
  ctx: RunContext,
  message: unknown,
  sharedPaths: string[],
): { error: string } | { message: string } {
  const text = redactSecrets(String(message ?? ""), ctx.secrets);
  if (!sharedPaths.length) return { message: text };
  const list = `\n\nFiles on our shared computer:\n${sharedPaths.map((path) => `- ${path}`).join("\n")}`;
  const room = BOT_MESSAGE_MAX_LENGTH - list.length;
  if (text.trim().length > room) {
    return {
      error: `with the file list added, the message must stay under ${Math.max(room, 0)} characters. Nothing was sent.`,
    };
  }
  return { message: `${text.trim()}${list}` };
}

/** Messages to the user, other bots and connected agents, and calls. */
export const messagingTools: ToolHandlers = {
  async call_user(ctx, call) {
    const { deps, run, thread } = ctx;
    const { args } = call;
    if (
      ctx.source.messagingChannelRun ||
      thread.groupId ||
      ctx.source.voiceCall ||
      isBackgroundRunTrigger(run.trigger)
    ) {
      return call.finish({ error: "Calls require a one-to-one chat." });
    }
    return call.finish(
      await requestUserCall(deps, run, {
        reason: String(args.reason ?? ""),
        opening: String(args.opening ?? ""),
      }),
    );
  },
  async bot_queue(ctx, call) {
    const { deps, run, bot } = ctx;
    const { args } = call;
    const wanted = args.bot_id
      ? { id: String(args.bot_id) }
      : args.confirm_name
        ? { name: { equals: String(args.confirm_name), mode: "insensitive" as const } }
        : { id: bot.id };
    const target = await deps.prisma.bot.findFirst({
      where: { spaceId: run.spaceId, archivedAt: null, ...wanted },
      select: { id: true, name: true, concurrency: true },
    });
    if (!target) return call.finish({ error: "No such bot in this Space." });
    const queue = await loadBotQueue(deps.prisma, { botId: target.id, now: new Date() });
    const row = (item: (typeof queue)[number]) => ({
      id: item.id.slice(0, 8),
      state: describeQueueItem(item),
      request: item.summary,
    });
    return call.finish({
      untrusted: true,
      bot: target.name,
      slots: target.concurrency,
      working: queue.filter((i) => i.status === "leased" || i.status === "running").map(row),
      waiting: queue.filter((i) => i.status === "queued").map(row),
      waitingOnPerson: queue.filter((i) => i.status.startsWith("waiting_")).length,
    });
  },
  async end_call(ctx, call) {
    const { deps, run, bot, thread } = ctx;
    const { args } = call;
    // Only the caller ends a live call. A call_end run (the caller already hung up) just files the marker.
    if (
      ctx.source.voiceCall &&
      !ctx.source.callEndRun &&
      !callEndRequested(await callerWordsThisRun(ctx))
    ) {
      getLogger().info("call.end_refused", { "call.run_id": run.id });
      return call.finish({ error: CALL_END_NOT_ASKED });
    }
    return call.finish(
      await endCallFromTool(
        deps,
        run,
        thread.id,
        bot.id,
        args,
        ctx.source.callClientNonce,
        ctx.source.callEndRun,
      ),
    );
  },
  async request_takeover() {
    return { ok: true };
  },
  async run_subagent(ctx, call) {
    const { args } = call;
    // Fork (FORK.md 1.49): a helper is a hand-off too; it works under the run's brief.
    const briefGate = await briefGateForHandoff(
      { prisma: ctx.deps.prisma, events: ctx.deps.events },
      briefRunOf(ctx),
      {
        ownerStartedRun: ctx.source?.ownerStartedRun === true,
        messagingChannelRun: ctx.source?.messagingChannelRun === true,
        text: String(args.task ?? ""),
      },
    );
    if (briefGate.refused) return call.finish({ error: briefGate.refused });
    const helperInstructions = redactSecrets(String(args.instructions ?? "").trim(), ctx.secrets);
    return call.finish(
      await startBackgroundHelper(ctx, {
        name:
          String(args.name ?? "helper")
            .trim()
            .slice(0, 80) || "helper",
        task: redactSecrets(String(args.task ?? "").trim(), ctx.secrets),
        instructions: briefGate.attach
          ? [helperInstructions, briefGate.attach].filter(Boolean).join("\n\n")
          : helperInstructions,
        modelProvider: String(args.model_provider ?? "").trim(),
        modelId: String(args.model_id ?? "").trim(),
        executionId: call.executionId,
        effectKey: call.effectKey,
      }),
    );
  },
  async message_user(ctx, call) {
    const { args } = call;
    const { reply } = ctx.state;
    const rawMessage = redactSecrets(String(args.message ?? ""), ctx.secrets);
    const maxLength = messageUserMaxLength();
    const text = clampUserProgressMessage(rawMessage, maxLength);
    if (!text) return call.finish({ error: "message is required" });
    // An unattended run (watch event, routine, another bot) must not tell the user what he was
    // already told: refuse a near-identical message and say when it was sent.
    if (isUnattendedRun(ctx.run.trigger)) {
      const recent = await loadRecentNotices(ctx.deps.prisma, {
        threadId: ctx.thread.id,
        botId: ctx.bot.id,
        now: new Date(),
      }).catch(() => []);
      const same = findDuplicateNotice(text, recent);
      if (same) {
        getLogger().info("notice.duplicate_suppressed", {
          "notice.run_id": ctx.run.id,
          "notice.earlier_message_id": same.id,
          "notice.ticked": same.ticked,
        });
        return call.finish({
          ok: true,
          note: `Not sent: the user already got this at ${same.at.toISOString().slice(0, 16)} UTC${same.ticked ? " and marked it done" : ""}. Do not repeat it; if something is new, send only the new part.`,
        });
      }
    }
    const truncated = isProgressMessageTruncated(rawMessage, maxLength);
    await flushProgress(ctx);
    // Text written before an answer to the person's mid-task message doesn't use up the
    // allowance meant for that answer.
    const answering = reply.steeringReplyPending;
    reply.steeringReplyPending = false;
    await showNarrationStatus(ctx, await publishMidTurnNarration(ctx));
    // A mid-task message handled meanwhile may have granted a new allowance; keep it.
    reply.steeringReplyPending ||= answering;
    const result = truncated
      ? {
          ok: true,
          truncated: true,
          note: `This progress update was cut off at ${maxLength} characters and the user only saw the truncated version above — it did NOT deliver your full content. message_user is for short interim beats only, never the final answer. Put your complete answer in your normal final reply instead of relying on this truncated update.`,
        }
      : { ok: true };
    // The person already has this text, unless it answers a message they just sent.
    const repeat = !reply.steeringReplyPending && reply.midTurnUserTexts.at(-1) === text;
    // An update that can't be a chat message yet is shown as the working line, so the bot has
    // nothing to resend. As the bot's latest word, it becomes the reply if the bot writes none.
    if (
      !repeat &&
      ctx.replyMode === "chat" &&
      !canPublishDurableProgress(reply) &&
      !canPostLongTaskHeadsUp(ctx)
    ) {
      reply.workingNotes.length = 0;
      reply.lastDiscardedMidTurnNarration = text;
      await showNarrationStatus(ctx, text);
      return call.finish(result);
    }
    if (!repeat) await publishInterimMessage(ctx, text, true);
    // The person already has this message; notes written before it are no longer a missing answer.
    if (ctx.replyMode === "messages") {
      reply.workingNotes.length = 0;
      reply.lastDiscardedMidTurnNarration = "";
    }
    return call.finish(result);
  },
  async plan_propose(ctx, call) {
    const { deps, run } = ctx;
    const { args } = call;
    return call.finish(
      await proposePlan(
        { prisma: deps.prisma, events: deps.events },
        {
          id: run.id,
          spaceId: run.spaceId,
          threadId: run.threadId,
          botId: run.botId,
          userId: run.userId,
          trigger: run.trigger,
          sourceMessageId: run.sourceMessageId ?? null,
          lease: runLeaseFor(deps, run.id),
        },
        args,
      ),
    );
  },
  // Fork (FORK.md 1.49): the brief of a larger piece of work, its cheap directions, its results.
  async brief_write(ctx, call) {
    const { deps, run } = ctx;
    return call.finish(
      await writeBrief({ prisma: deps.prisma, events: deps.events }, briefRunOf(ctx), call.args, {
        ownerStartedRun: ctx.source?.ownerStartedRun === true,
        lease: runLeaseFor(deps, run.id),
        onBrandKitLocked: (row) => writeBrandKitNote(deps.prisma, row),
      }),
    );
  },
  async message_bot(ctx, call) {
    const { deps, run, bot } = ctx;
    const { args, effectKey } = call;
    const invalid = messageError(ctx, args.message);
    if (invalid) return call.finish({ error: invalid });
    // Fork (FORK.md 1.49): the brief gate decides by the work, not by the plan mode: no hand-off
    // before the brief it asked for is locked, none over budget or under a change of direction.
    const briefGate = await briefGateForHandoff(
      { prisma: deps.prisma, events: deps.events },
      briefRunOf(ctx),
      {
        ownerStartedRun: ctx.source?.ownerStartedRun === true,
        messagingChannelRun: ctx.source?.messagingChannelRun === true,
        intent: args.intent ? String(args.intent) : undefined,
        text: String(args.message ?? ""),
        agentName: args.confirm_name ? String(args.confirm_name) : undefined,
      },
    );
    if (briefGate.refused) return call.finish({ ok: false, sent: false, note: briefGate.refused });
    // Fork: an owner-started run delegates only under an approved plan (plans/plans.ts).
    const planGate = await planGateCheck(
      deps.prisma,
      {
        id: run.id,
        spaceId: run.spaceId,
        threadId: run.threadId,
        botId: run.botId,
        userId: run.userId,
        trigger: run.trigger,
        sourceMessageId: run.sourceMessageId ?? null,
      },
      {
        // Hand-rolled test contexts carry no source: nothing to gate then.
        ownerStartedRun: ctx.source?.ownerStartedRun === true,
        messagingChannelRun: ctx.source?.messagingChannelRun === true,
        intent: args.intent ? String(args.intent) : undefined,
        replaces: args.replaces ? String(args.replaces) : undefined,
        recipient: {
          botId: args.bot_id ? String(args.bot_id) : undefined,
          name: args.confirm_name ? String(args.confirm_name) : undefined,
        },
        lockedBrief: briefGate.briefId
          ? (runId) => lockedBriefCoversPlanNotice(deps.prisma, runId)
          : undefined,
      },
    );
    if (planGate.refused) return call.finish({ ok: false, sent: false, note: planGate.refused });
    const stored = await prepareSentFiles(ctx, call, {
      botId: args.bot_id ? String(args.bot_id) : undefined,
      name: args.confirm_name ? String(args.confirm_name) : undefined,
    });
    if ("error" in stored) return call.finish({ error: stored.error });
    const delivered = deliveredMessage(ctx, args.message, stored.sharedPaths);
    if ("error" in delivered) return call.finish({ error: delivered.error });
    const sent = await messageBot(
      deps,
      { ...run, sourceMessageId: run.sourceMessageId },
      { id: bot.id, name: bot.name },
      {
        bot_id: stored.recipientId ?? (args.bot_id ? String(args.bot_id) : undefined),
        confirm_name: stored.recipientId
          ? undefined
          : args.confirm_name
            ? String(args.confirm_name)
            : undefined,
        // Fork (1.49): the locked brief rides with the request.
        message: withBriefAttached(delivered.message, briefGate),
        intent: args.intent as "request" | "result" | "question" | "status" | "fyi" | undefined,
        deliveryKey: effectKey,
        files: stored.files,
        lane: args.lane ? String(args.lane) : undefined,
        force: args.force === true,
        replaces: args.replaces ? String(args.replaces) : undefined,
      },
    );
    if (!sent.ok) return call.finish({ error: sent.error });
    // Fork: the plan now covers this agent, so the owner's next correction needs no new card.
    await recordPlanRecipient(deps.prisma, planGate, sent.botId);
    // Fork (1.49): the recipient's run counts toward the brief's budget.
    await recordBriefRun(deps.prisma, briefGate, "requestId" in sent ? sent.requestId : undefined);
    return call.finish({
      ok: true,
      botId: sent.botId,
      name: sent.name,
      ...("duplicate" in sent ? { sent: false } : {}),
      ...("requestId" in sent ? { requestId: sent.requestId } : {}),
      ...("replaced" in sent && sent.replaced ? { replaced: sent.replaced } : {}),
      ...("earlierRequestFinished" in sent && sent.earlierRequestFinished
        ? { earlierRequestFinished: true }
        : {}),
      note: sent.note,
    });
  },
  async connect_agent(ctx, call) {
    const { deps, run, bot } = ctx;
    const { args } = call;
    const result = await connectAgent(
      deps,
      { ...run, sourceMessageId: run.sourceMessageId },
      { id: bot.id, name: bot.name },
      { address: args.address ? String(args.address) : undefined },
    );
    if (!result.ok) return call.finish({ error: result.error });
    return call.finish(result);
  },
  async respond_agent_connection(ctx, call) {
    const { deps, run, bot } = ctx;
    const { args } = call;
    const result = await respondAgentConnection(
      deps,
      { ...run, sourceMessageId: run.sourceMessageId },
      { id: bot.id, name: bot.name },
      {
        accept: Boolean(args.accept),
        connectionId: String(args.connection_id ?? ""),
        connectionVersion: Number(args.connection_version ?? 0),
      },
    );
    if (!result.ok) return call.finish({ error: result.error });
    return call.finish(result);
  },
  async message_agent(ctx, call) {
    const { deps, run, bot } = ctx;
    const { args, effectKey } = call;
    const result = await messageConnectedAgent(
      deps,
      { ...run, sourceMessageId: run.sourceMessageId },
      { id: bot.id, name: bot.name },
      {
        address: args.address ? String(args.address) : undefined,
        message: redactSecrets(String(args.message ?? ""), ctx.secrets),
        deliveryKey: effectKey,
      },
    );
    if (!result.ok) return call.finish({ error: result.error });
    return call.finish(result);
  },
  async handoff_to_bot(ctx, call) {
    const { deps, run, thread } = ctx;
    const { args, effectKey } = call;
    const groupId = args.group_id ? String(args.group_id).trim() : thread.groupId;
    if (!groupId) return call.finish({ error: "group_id is required outside a group chat" });
    const invalid = messageError(ctx, args.message);
    if (invalid) return call.finish({ error: invalid });
    const stored = await prepareSentFiles(ctx, call, {
      botId: args.bot_id ? String(args.bot_id) : undefined,
      name: args.confirm_name ? String(args.confirm_name) : undefined,
      groupId,
    });
    if ("error" in stored) return call.finish({ error: stored.error });
    const delivered = deliveredMessage(ctx, args.message, stored.sharedPaths);
    if ("error" in delivered) return call.finish({ error: delivered.error });
    const result = await handoffToGroupBot(deps, run, groupId, {
      bot_id: stored.recipientId ?? (args.bot_id ? String(args.bot_id) : undefined),
      confirm_name: stored.recipientId
        ? undefined
        : args.confirm_name
          ? String(args.confirm_name)
          : undefined,
      message: delivered.message,
      deliveryKey: effectKey,
      files: stored.files,
    });
    if ("ok" in result && result.ok && thread.groupId) ctx.state.handedOff = true;
    return call.finish(result);
  },
  async post_to_group(ctx, call) {
    const { deps, run } = ctx;
    const { args, effectKey } = call;
    const invalid = messageError(ctx, args.message);
    if (invalid) return call.finish({ error: invalid });
    const group = await findPostableGroup(deps.prisma, run, {
      groupId: args.group_id ? String(args.group_id).trim() : undefined,
      groupName: args.group_name ? String(args.group_name).trim() : undefined,
    });
    if ("error" in group) return call.finish({ error: `${group.error}. Nothing was posted.` });
    const paths = filePaths(call);
    if ("error" in paths) return call.finish({ error: paths.error });
    // A copy keeps its file name, which every member sees, so one holding a secret is refused.
    if (paths.some((path) => redactSecrets(path, ctx.secrets) !== path)) {
      return call.finish({ error: "one of the paths can't be shared. Nothing was posted." });
    }
    // Copies filed under the group, so everyone in it can open them.
    const files = paths.length
      ? await savedCopies(ctx, call, paths, { botId: ctx.bot.id, groupId: group.id })
      : [];
    if ("error" in files) return call.finish({ error: files.error });
    const result = await postToGroup(deps, run, group, {
      message: redactSecrets(String(args.message ?? ""), ctx.secrets),
      deliveryKey: effectKey,
      files,
    });
    if ("error" in result) return call.finish({ error: `${result.error}. Nothing was posted.` });
    return call.finish(result);
  },
};

/** What the caller said in this run: the turn that started it plus what reached it as steering. */
async function callerWordsThisRun(ctx: RunContext): Promise<string> {
  const words = [ctx.task.prompt];
  try {
    const steering = await ctx.deps.prisma.steeringMessage.findMany({
      where: { runId: ctx.run.id },
      orderBy: { createdAt: "desc" },
      take: 5,
      select: { message: { select: { id: true, role: true, blocks: true } } },
    });
    for (const row of steering) {
      const { blocks } = readMessageBlocks(row.message as never);
      for (const block of blocks as Array<{ kind: string; text?: string }>) {
        if (block.kind === "text" && block.text) words.push(block.text);
      }
    }
  } catch {
    // Without the steering text, fall back to the task prompt alone.
  }
  return words.join("\n");
}
