import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { modelRoleConnectionId } from "@rakazo/contracts";
import {
  BACKGROUND_HELPER_TRIGGER,
  isAppConnectionFollowUp,
  redactSecrets,
  TALK_RUN_TRIGGER,
} from "@rakazo/core";
import { isDatabaseUnavailable, recordUsage } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { decideAskForOwner } from "../../decisions/run-hooks.js";
import { knowledgeConfig } from "../../knowledge-vault/config.js";
import { splitStandingOrders } from "../../memory/standing-orders.js";
import { isStrategicInitiativeRun } from "../../routines/strategic-initiative.js";
import { personSpeaker } from "../../runtime/context/history-speakers.js";
import { VAULT_FILL_TOOL } from "../../secrets/vault/vault-mcp-fill.js";
import { withShellJobSteering } from "../../shell-jobs/shell-job-steering.js";
import { logSkillAutoload } from "../../skill-autoload/autoload.js";
import { backgroundHelpersAllowed } from "../../tasks/background-helpers.js";
import { builtinAgentTools } from "../../tools/builtin.tool-definition.js";
import { KNOWLEDGE_SEARCH_TOOL } from "../../tools/builtin-knowledge.tool-definition.js";
import { deferredToolCount } from "../../tools/lazy-tool-catalog.js";
import { promptVersion } from "../assembly/prompt-version.js";
import type { AssembledTurn } from "../assembly/run-assembly.js";
import {
  botEmailInstruction,
  currentTurnDataPrompt,
  runIdentityInstruction,
  userTurnInstructions,
} from "../assembly/run-instructions.prompt.js";
import {
  GROUP_UNADDRESSED_REPLY_GUIDANCE,
  runReplyGuidance,
} from "../assembly/run-replies.prompt.js";
import { TALK_RUN_INSTRUCTION } from "../assembly/talk-run.prompt.js";
import type { RunExecutorServices, RunHold } from "../lifecycle/run-attempt.js";
import { completeRun } from "../lifecycle/run-complete.js";
import { failRun, handoffEndedTurn, requeueRunAfterDatabaseOutage } from "../lifecycle/run-fail.js";
import { chatProgressReader } from "../routing/chat-progress.js";
import { retryRunAfterTransientFailure } from "../routing/transient-retry.js";
import { searchRunTools } from "../tools/run-tool-search.js";
import { followUpsOffered, offeredFleetTools } from "../tools/run-tool-selection.js";
import { applyTool } from "../tools/run-tools.js";
import { peekRunAudit } from "./run-audit.js";
import { holdAuditSummary, logPromptAudit, releaseAuditSummary } from "./run-audit-run.js";
import { autoAttachRunFiles } from "./run-auto-attach.js";
import { continueOpenWork, holdsFinishNotice } from "./run-open-work.js";
import { consumeRunEvents } from "./run-turn.js";
import { claimRunSteering } from "./run-turn-images.js";
import { continueUnfinishedTask } from "./run-unfinished-task.js";
import { appendToolCompletionAudit, toolCompletionOutcome } from "./tool-completion-audit.js";
import { toolResultFingerprint } from "./tool-loop.js";
import { keepToolStepResult } from "./tool-step-calls.js";

export async function runModelTurn(
  services: RunExecutorServices,
  hold: RunHold,
  turn: AssembledTurn,
) {
  const { deps, runId, workerId, fence } = hold;
  const { checkpointLoadError } = turn.saved;
  const { context } = turn.connected;
  const { resolved } = turn.model;
  const { activeModel } = turn.fallbacks;
  const { ctx } = turn;
  const { state } = turn.ctx;
  // Shutdown must not finalize the attempt. The finally block queues the run
  // when this worker still owns it.
  const interruptedByShutdown = async () => {
    if (!deps.shutdownSignal?.aborted) return false;
    if (!ctx.state.terminalCheckpointComplete) {
      await ctx.computer.checkpoint.flush().catch(() => undefined);
    }
    return true;
  };
  try {
    if (checkpointLoadError) throw checkpointLoadError;
    // Recorded only once setup is done, so a setup failure is not charged to the prompt.
    // A label for comparing releases: failing to record it never fails the run.
    await Promise.resolve()
      .then(() =>
        deps.prisma.run.updateMany({
          where: { id: runId, status: "running", leaseOwner: workerId, leaseFence: fence },
          data: { promptVersion: promptVersion() },
        }),
      )
      .catch((error: unknown) => getLogger().warn("run.prompt_version_failed", { error }));
    logTurnPromptAudit(hold, turn);
    const runtimeEvents = deps.runtime.run(modelTurnRequest(services, hold, turn), {
      ...context,
      signal: AbortSignal.any([context.signal, ctx.runtimeAbortController.signal]),
    });
    if (await consumeRunEvents(ctx, runtimeEvents)) return;
    if (await interruptedByShutdown()) return;
    holdAuditSummary(runId);
    // Fork (1.33): a continuation run's "finished" notification waits for the open-work check.
    const completion = await completeRun(ctx, { holdFinishNotice: holdsFinishNotice(ctx.run) });
    // Fork (FORK.md 1.47): the files the reply names, and those the run made for the person,
    // are attached to the reply. Started here and not waited for: looking at files, the one
    // more look for a late file and the judge take seconds, and nothing after this line (a
    // continuation, the "finished" notice, the chat's next run) may wait for them.
    void autoAttachRunFiles(ctx).catch((error) => {
      getLogger().error("auto attach", error);
    });
    // The work is only done if it was done: a run that only announced it is continued once.
    // Fork (L5): with the open-work rule on, that is decided there, as one of its facts; this
    // call starts something only when one of the two rules is switched off.
    await continueUnfinishedTask(ctx).catch((error) => {
      getLogger().error("continuation check", error);
    });
    // Fork (FORK.md 1.33): a run of any trigger that ends with its own work still open, while
    // nothing else will wake the agent, is continued; a chain that stops moving tells the owner.
    await continueOpenWork(ctx, completion?.heldFinishNotice).catch((error) => {
      getLogger().error("open work check", error);
    });
    await releaseAuditSummary(deps.prisma, auditTarget(hold, turn)).catch(() => undefined);
  } catch (turnError) {
    holdAuditSummary(runId, false);
    if (await interruptedByShutdown()) return;
    let caughtError = turnError;
    if (handoffEndedTurn(state, caughtError)) {
      try {
        await completeRun(ctx);
        return;
      } catch (completionError) {
        caughtError = completionError;
      }
    }
    if (isDatabaseUnavailable(caughtError)) {
      await requeueRunAfterDatabaseOutage(ctx);
      return;
    }
    // Fork (FORK.md 1.42): a transient provider failure goes back to the queue with backoff.
    if (await retryRunAfterTransientFailure(ctx, caughtError)) return;
    await failRun(ctx, caughtError, {
      ownCredential: resolved.ownCredential,
      active: activeModel,
    });
  }
}

function auditTarget(hold: RunHold, turn: AssembledTurn) {
  return {
    runId: hold.runId,
    spaceId: hold.run.spaceId,
    threadId: turn.records.thread.id,
    botId: turn.records.bot.id,
  };
}

/** Log-only: what this run's prompt is made of (sizes and fingerprints, never text). */
function logTurnPromptAudit(hold: RunHold, turn: AssembledTurn): void {
  const { run } = hold;
  const { bot } = turn.records;
  const { agentEnvironmentInstruction } = turn.records;
  const { memoryContext, memoryPlan, scratchpadContext, ticketContext } = turn.turnContext;
  const { groupContext, mainRunModel, messagingContext } = turn.capabilities;
  const { taskCatalogInstruction, tools } = turn.tools;
  const { computerInstruction, workspaceInstruction } = turn.computerInstructions;
  const { agentSkillsLine, pinnedSkills, pluginLine, prompt, skillAutoload, taughtSkillsLine } =
    turn.prompt;
  const talkRun = run.trigger === TALK_RUN_TRIGGER;
  // Fork (1.32): `skill.autoload` is written with the manifest, once per run.
  if (!peekRunAudit(hold.runId)?.promptLogged)
    logSkillAutoload(auditTarget(hold, turn), skillAutoload.log, {
      names: pinnedSkills.skills.map((skill) => skill.name),
      bytes: pinnedSkills.bytes,
      truncated: pinnedSkills.skills.filter((skill) => skill.truncated).map((skill) => skill.name),
      omitted: pinnedSkills.omitted,
    });
  logPromptAudit(auditTarget(hold, turn), {
    trigger: run.trigger,
    model: mainRunModel,
    memoryPlan,
    tools: { exposed: tools.length, deferred: deferredToolCount(tools) },
    sections: [
      ["bot_instructions", runIdentityInstruction(bot, run.trigger)],
      ["memory_block", memoryContext],
      // Fork (1.32): the binding block on its own line, so its presence is checked per run.
      ["standing_orders", splitStandingOrders(memoryContext).standing],
      ["loaded_skills", skillAutoload.text],
      ["pinned_skills", pinnedSkills.text],
      ["scratchpad", scratchpadContext],
      ["tickets", ticketContext],
      ["task_catalog", taskCatalogInstruction],
      ["talk_run", talkRun ? TALK_RUN_INSTRUCTION : undefined],
      ["skills_list", [agentSkillsLine, taughtSkillsLine].filter(Boolean).join("\n")],
      ["plugins", pluginLine],
      ["group_context", groupContext],
      ["messaging_context", messagingContext],
      ["computer", computerInstruction],
      ["workspace", workspaceInstruction],
      ["environment", agentEnvironmentInstruction],
      ["turn_prompt", prompt],
    ],
  });
}

function modelTurnRequest(
  services: RunExecutorServices,
  hold: RunHold,
  turn: AssembledTurn,
): AgentRunRequest {
  const { contextStrategy, resolveConnectedModel } = services;
  const { deps, run, runId, workerId, fence, secrets: runSecrets } = hold;
  const { takeoverResume } = hold.takeover;
  const { checkpointModelResolver } = turn.saved;
  const { agentEnvironmentInstruction, bot, thread } = turn.records;
  const { context } = turn.connected;
  const { people, speakers } = turn.thread;
  const {
    allowSilentEmptyRun,
    currentRunRequiresImageInput,
    currentTurnImages,
    currentTurnMessage,
    emptyResponseText,
    groupReplyOptional,
    memoryContext,
    scratchpadContext,
    ticketContext,
    turnBlocks,
  } = turn.turnContext;
  const { scripted } = turn.model;
  const { currentTurnFiles, pendingTurnFiles } = turn.computer;
  const {
    botEmail,
    computerModel,
    disabledBuiltinTools,
    emailInbox,
    groupContext,
    mainRunModel,
    messagingContext,
    ownerStartedRun,
    pageBrowserAllowed,
    replyMode,
    sourceMessage,
    userComputer,
  } = turn.capabilities;
  const { strategicBuiltins, taskCatalogInstruction, tools, unavailableToolReasons } = turn.tools;
  const { computerInstruction, workspaceInstruction } = turn.computerInstructions;
  const {
    agentSkillsLine,
    botDirectory,
    hasHistoricalContext,
    pluginLine,
    prompt,
    runtimeHistory,
    resumeHistoryMessageIds,
    resumeAnswerReplyContexts,
    taskPrompt,
    taughtSkillsLine,
    turnCheckpoint,
    chatProgressLine,
  } = turn.prompt;
  const {
    activeModel,
    fallbackKey,
    fallbackModelIds,
    fallbackModelKeys,
    fallbackModels,
    verbatimMcpServers,
  } = turn.fallbacks;
  const { ctx } = turn;
  const { script, state } = turn.ctx;
  const { effects } = turn.ctx.state;
  // The scripted runtime interprets the prompt as fixture commands.
  const currentTurnDataInPrompt =
    !scripted && (run.trigger === "user" || run.trigger === "follow_up");
  const redactedMemoryContext = memoryContext
    ? redactSecrets(memoryContext, runSecrets)
    : undefined;
  const redactedScratchpadContext = scratchpadContext
    ? redactSecrets(scratchpadContext, runSecrets)
    : undefined;
  // Fork (1.32): standing orders are binding, so they never ride in the turn data, which the
  // model is told to treat as untrusted background; they go into the instructions below.
  const turnMemory = splitStandingOrders(redactedMemoryContext);
  // Keep these snapshots on the live turn. Replayed history comes from stored chat messages.
  const turnData = currentTurnDataInPrompt
    ? currentTurnDataPrompt(turnMemory.rest, redactedScratchpadContext)
    : undefined;
  return {
    botId: bot.id,
    verbatimMcpServers,
    threadId: thread.id,
    runId,
    usageOperationKind: run.trigger === BACKGROUND_HELPER_TRIGGER ? "subagent" : "answer",
    ...(run.trigger === TALK_RUN_TRIGGER
      ? { sessionSuffix: "talk" }
      : // Fork (FORK.md 1.42): a task beside others in its chat keeps a model session of its own.
        run.chatTask
        ? { sessionSuffix: `task:${run.taskId}` }
        : {}),
    routineId: run.routineId,
    // Runtimes replay the original request because the new prompt only announces the connection.
    sourceMessageId: isAppConnectionFollowUp(run) ? null : run.sourceMessageId,
    onUsage: async (event) => {
      await recordUsage(deps.prisma, event, {
        spaceId: run.spaceId,
        botId: bot.id,
        userId: run.userId,
        runId,
        parentRunId: runId,
        operationId: runId,
      });
    },
    prompt: turnData ? `${prompt}\n\n${turnData}` : prompt,
    ...(speakers &&
    (run.trigger === "user" || (run.trigger === "follow_up" && sourceMessage?.role === "user"))
      ? { promptSpeaker: personSpeaker(people, run.userId) }
      : {}),
    // Keep an explicit executor override, but let the runtime select
    // cache-aware context for connections declaring a cache window.
    contextStrategy: deps.contextStrategy,
    instructions: userTurnInstructions({
      botInstructions: [
        runIdentityInstruction(bot, run.trigger),
        botEmail
          ? botEmailInstruction(botEmail, {
              // Only the tools this bot has: its owner may turn any of them off.
              read: emailInbox && !disabledBuiltinTools.has("read_email"),
              send: emailInbox && Boolean(deps.email) && !disabledBuiltinTools.has("send_email"),
              delete: emailInbox && !disabledBuiltinTools.has("delete_email"),
            })
          : "",
      ]
        .filter(Boolean)
        .join("\n"),
      groupContext: groupReplyOptional
        ? [groupContext, GROUP_UNADDRESSED_REPLY_GUIDANCE].filter(Boolean).join("\n")
        : groupContext,
      messagingContext,
      redactedMemoryContext,
      redactedScratchpadContext,
      currentTurnDataInPrompt,
      standingOrders: turnMemory.standing,
      pinnedSkills: turn.prompt.pinnedSkills.text,
      redactedTicketContext: ticketContext ? redactSecrets(ticketContext, runSecrets) : undefined,
      hasHistoricalContext,
      // A background helper is not offered the history tools, so it gets no guidance on them.
      historyRetrievalEnabled:
        contextStrategy !== "current" && tools.some((tool) => tool.name === "search_history"),
      historyMyChats: ctx.source.myChatsAllowed,
      computerInstruction,
      pageBrowserAllowed,
      taskCatalogInstruction,
      workspaceInstruction,
      agentEnvironmentInstruction,
      botDirectory,
      pluginLine,
      agentSkillsLine,
      taughtSkillsLine,
      replyGuidance: runReplyGuidance(run.trigger, replyMode),
      // These runs get a narrow tool set, so guidance names only the tools they have.
      disabledBuiltinTools:
        isStrategicInitiativeRun(run) || run.trigger === BACKGROUND_HELPER_TRIGGER
          ? new Set(
              builtinAgentTools
                .map((tool) => tool.name)
                .filter((name) => !strategicBuiltins.some((tool) => tool.name === name)),
            )
          : disabledBuiltinTools,
      offeredFleetTools: offeredFleetTools(strategicBuiltins),
      followUpsOffered: followUpsOffered(strategicBuiltins, ownerStartedRun, run.trigger),
      vaultFillOffered: strategicBuiltins.some((tool) => tool.name === VAULT_FILL_TOOL),
      // Fork (1.44): KNOWLEDGE_VAULT_GUIDANCE=0 leaves the clause out (the tools stay).
      knowledgeVaultOffered:
        knowledgeConfig().guidance &&
        strategicBuiltins.some((tool) => tool.name === KNOWLEDGE_SEARCH_TOOL),
      backgroundHelpersAllowed: backgroundHelpersAllowed({
        trigger: run.trigger,
      }),
      userComputer,
    })
      .filter((instruction): instruction is string => Boolean(instruction))
      .join("\n\n"),
    history: runtimeHistory,
    currentTurnImages,
    currentRunRequiresImageInput,
    currentTurnImageFileFallback: Boolean(
      currentTurnImages?.length &&
        currentTurnFiles.length &&
        !turnBlocks?.some((block) => block.kind === "image" && block.imageHandling === "confirm"),
    ),
    tools,
    unavailableToolReasons,
    // The live array: secrets learned later in the run redact too.
    secrets: runSecrets,
    model: mainRunModel,
    computerModel,
    fallbackModels: fallbackModels.map((choice) => ({
      provider: choice.provider,
      id: choice.modelId,
      connectionId: modelRoleConnectionId(choice),
    })),
    resolveFallbackModel:
      checkpointModelResolver || fallbackModelKeys.size
        ? async (provider, modelId, connectionId) => {
            if (checkpointModelResolver?.has(provider, modelId, connectionId))
              return checkpointModelResolver(provider, modelId, connectionId);
            const key = fallbackKey(provider, modelId, connectionId);
            if (!fallbackModelKeys.has(key)) throw new Error("Backup model is not selected");
            return resolveConnectedModel(
              { userId: run.userId, spaceId: run.spaceId },
              provider,
              modelId,
              (values) => runSecrets.push(...values),
              true,
              fallbackModels.find(
                (candidate) =>
                  fallbackKey(
                    candidate.provider,
                    candidate.modelId,
                    modelRoleConnectionId(candidate),
                  ) === key,
              )?.thinkingLevel ?? null,
              connectionId,
            );
          }
        : undefined,
    onModelChange: async (provider, modelId, computerMode) => {
      const roleModel =
        [mainRunModel, computerModel].some(
          (model) => model?.provider === provider && model.id === modelId,
        ) || checkpointModelResolver?.hasModel(provider, modelId);
      if (!roleModel && !fallbackModelIds.has(fallbackKey(provider, modelId))) {
        throw new Error("Model is not selected");
      }
      // The run's model is what retries and pins rerun; computer mode is a detour from it.
      if (!computerMode) {
        const updated = await deps.prisma.run.updateMany({
          where: {
            id: runId,
            status: "running",
            leaseOwner: workerId,
            leaseFence: fence,
          },
          data: { modelProvider: provider, modelId },
        });
        if (updated.count !== 1) {
          throw new Error("Run lease was lost before the backup model could be used");
        }
      }
      activeModel["model.provider"] = provider;
      activeModel["model.id"] = modelId;
    },
    resumeFromCheckpoint: takeoverResume?.checkpoint,
    turnCheckpoint,
    yieldSignal: deps.stoppingSignal,
    onCheckpoint: async (capture, executionId) => {
      effects.pendingTurnCheckpoints.set(executionId, capture);
    },
    resumeToolResult: {
      historyMessageIds: resumeHistoryMessageIds,
      content: [{ type: "text", text: takeoverResume?.promptNote ?? taskPrompt }],
    },
    script,
    allowSilentEmpty: allowSilentEmptyRun,
    emptyResponseText,
    executeTool: scripted
      ? undefined
      : (name, args, executionId, route, observer) =>
          applyTool(ctx, name, args, executionId, route, observer),
    // Fork (FORK.md 1.46): a question that is the agent's own call is answered by the platform.
    decideAsk: (ask) => decideAskForOwner(ctx, ask),
    searchTools: scripted ? undefined : (request) => searchRunTools(ctx, request),
    resolveModel: scripted
      ? undefined
      : (provider, modelId) =>
          resolveConnectedModel(run, provider, modelId, (values) => runSecrets.push(...values)),
    onTranscript: (transcript) => {
      state.reply.transcript = transcript;
    },
    onToolCompleted: (completion) => {
      if (effects.restoredPending?.executionId === completion.executionId)
        effects.restoredPending = undefined;
      if (!completion.paused) effects.pendingTurnCheckpoints.delete(completion.executionId);
      const outcome = toolCompletionOutcome(completion);
      if (outcome) state.reply.toolOutcomes.set(completion.executionId, outcome);
      keepToolStepResult(state.reply, completion, runSecrets);
      const audited = appendToolCompletionAudit(
        deps,
        {
          spaceId: run.spaceId,
          threadId: thread.id,
          botId: bot.id,
          runId,
        },
        completion,
        runSecrets,
      );
      state.toolResults.set(
        completion.executionId,
        toolResultFingerprint(completion.result, completion.error),
      );
      return audited;
    },
    // Fork (FORK.md 1.43b, live test 1128f R2b): a resumed turn keeps the instructions it was saved
    // with, from before the pause; the chat's state now rides with the resumed turn instead.
    chatProgress: chatProgressReader(deps.prisma, run, turn.records.task, {
      instructionsLine: chatProgressLine,
    }),
    claimSteering: withShellJobSteering(
      deps,
      { runId, trigger: run.trigger, threadId: thread.id, botId: bot.id, secrets: runSecrets },
      (seenIds) =>
        claimRunSteering(
          deps,
          {
            threadId: thread.id,
            botId: bot.id,
            runId,
            leaseOwner: workerId,
            leaseFence: fence,
          },
          seenIds,
          context,
          pendingTurnFiles,
          {
            messageId: currentTurnMessage?.id,
            hasImages: Boolean(currentTurnImages?.length),
            resumeAnswerReplyContexts,
          },
        ),
    ),
  };
}
