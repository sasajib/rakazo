import type { AgentRunRequest } from "@rakazo/adapter-kit";
import type { JudgeOverhead } from "@rakazo/core";
import {
  expandSkillReferencesInPrompt,
  formatSkillRunPrompt,
  formatSkillsCatalogInstruction,
  NO_JUDGE_OVERHEAD,
  promptInvokesSkill,
  redactSecrets,
  renderBotDirectory,
  TALK_RUN_TRIGGER,
} from "@rakazo/core";
import { bestEffort, getLogger } from "@rakazo/logging";
import { loadBotGroupDirectory } from "../../bots/group-handoff.js";
import { parsePlaybook } from "../../bots/teaching-session.js";
import {
  briefInstruction,
  briefPromptState,
  detectDirectionChange,
  standingAccess,
} from "../../briefs/index.js";
import type { RunMediaSources } from "../../media/media-sources.js";
import { planInstruction, planPromptState } from "../../plans/plans.js";
import { routineEnded } from "../../routines/routine-end.js";
import { lateRoutineRunInstruction } from "../../routines/routine-lateness.prompt.js";
import { routineRunInstruction } from "../../routines/routine-run.prompt.js";
import { formatCompactedSummary } from "../../runtime/context/history-compaction.prompt.js";
import { inferScript } from "../../runtime/scripted-runtime.js";
import { autoloadSkills } from "../../skill-autoload/autoload.js";
import { skillAutoloadConfig } from "../../skill-autoload/config.js";
import { loadPinnedSkillRefs, pinnedAmong } from "../../skill-autoload/pinned.js";
import { renderPinnedSkills } from "../../skill-autoload/skill-autoload.prompt.js";
import { skillLearningInstruction } from "../../skill-curator/seams.js";
import { filterSkillsForBot } from "../../tools/bot-skill-access.js";
import { partitionTools } from "../../tools/builtin-tool-bridge.js";
import type { FleetRun } from "../../tools/fleet-tools.js";
import { builtinAgentSkillRecords } from "../../tools/skill-tools.js";
import type { RunExecutorServices, RunHold } from "../lifecycle/run-attempt.js";
import { buildApprovalContinuation } from "../lifecycle/run-effects.js";
import { createReplyState } from "../lifecycle/run-progress.js";
import { chatProgressPromptLine } from "../routing/chat-progress.js";
import { offlineUserComputerCalls } from "../tools/run-tools-user-computer.js";
import { withLatestStepScreenshot, withRecentTurnImages } from "../turn/run-turn-images.js";
import { missingTurnImagesInstruction } from "../turn/run-turn-images.prompt.js";
import { checkpointAnswerHistory } from "./checkpoint-answer-history.js";
import { formatCurrentTimeInstruction } from "./current-time.prompt.js";
import { loadReplyContext, messageToAgentHistoryText } from "./reply-context.js";
import { otherTasksMessageIds, resumeOtherTasksNote } from "./resume-other-tasks.js";
import type {
  ComputerInstructions,
  PreparedRunComputer,
  RunCapabilities,
  SelectedRunTools,
  StartedTurnModel,
} from "./run-assembly-capabilities.js";
import type { ThreadHistory, TurnContext } from "./run-assembly-history.js";
import type { ConnectedRun, RunRecords, SavedTurn } from "./run-assembly-records.js";
import type { RunContext, RunState } from "./run-context.js";
import {
  restoreTurnCheckpointEffects,
  resumingCheckpointCalls,
  seedIntroEffectOccurrences,
} from "./run-context.js";
import {
  connectedPluginsInstruction,
  taughtSkillsInstruction,
  userComputerTurnInstruction,
  voiceCallInstruction,
} from "./run-instructions.prompt.js";
import { loadSharedSpaceNote } from "./shared-space-note.js";
import {
  EVIDENCE_INSTRUCTION,
  PLAN_FIRST_INSTRUCTION,
  TALK_RUN_INSTRUCTION,
} from "./talk-run.prompt.js";

export async function createRunContext(
  services: RunExecutorServices,
  hold: RunHold,
  parts: {
    saved: SavedTurn;
    records: RunRecords;
    connected: ConnectedRun;
    turnContext: TurnContext;
    model: StartedTurnModel;
    computer: PreparedRunComputer;
    capabilities: RunCapabilities;
    tools: SelectedRunTools;
    computerInstructions: ComputerInstructions;
    meetingChat: boolean;
    media: RunMediaSources;
  },
) {
  const { web, mediaGeneration, paidServices, browser } = services;
  const {
    deps,
    run,
    runId,
    workerId,
    fence,
    attempt,
    lease,
    computerUse,
    runningHelpers,
    settleHelpers,
    stopHeartbeatAfterCompletion,
    secrets: runSecrets,
  } = hold;
  const { heldForTakeover, takeoverResume } = hold.takeover;
  const { introEffects, storedTurnCheckpoint } = parts.saved;
  const effects = { counts: new Map<string, number>(), consumedIds: new Set<string>() };
  seedIntroEffectOccurrences(effects, runId, introEffects);
  const {
    bot,
    channelId,
    historySearchBeforeSeq,
    nonOwnerChatRun,
    peerMessage,
    task,
    thread,
    conversationThread,
  } = parts.records;
  const { connectedPlugins, context, memoryScope, runAbortController, semanticMemory } =
    parts.connected;
  const { allowSilentEmptyRun, emptyResponseText, groupReplyOptional } = parts.turnContext;
  const { scripted } = parts.model;
  const {
    computerKind,
    computerMode,
    earlierFiles,
    getRunComputer,
    graphical,
    modelSeesImages,
    runComputer,
    storedComputer,
    workspaceCheckpoint,
  } = parts.computer;
  const {
    acceptsImages,
    callClientNonceForRun,
    callEndRun,
    cloudAgent,
    disabledBuiltinTools,
    graphicalToolsAllowed,
    ownerStartedRun,
    pageBrowserAllowed,
    replyMode,
    userComputerOwnerId,
    voiceCall,
  } = parts.capabilities;
  const {
    approvedEffectReplays,
    connectorTools,
    initiallyTainted,
    myChatsAllowed,
    initialOutsideText,
    searchResultUrls,
    strategicBuiltins,
    tools,
    trustLoaders,
  } = parts.tools;
  const { hostEnvironment } = parts.computerInstructions;
  const reply = await createReplyState(deps, run, runSecrets, {
    confirmationFirst: voiceCall,
  });
  const script = scripted ? inferScript(task.prompt, takeoverResume?.checkpoint) : undefined;
  const state: RunState = {
    lease,
    computerUse,
    runningHelpers,
    reply,
    approval: { pausePending: false, request: undefined },
    effects: {
      ...effects,
      occurrences: [],
      restoredPending: undefined,
      pendingTurnCheckpoints: new Map(),
      storedTurnCheckpoint,
    },
    screen: {
      lastFrameId: undefined,
      unchangedVisualStreak: { count: 0 },
      turn: { controlFence: undefined, mustLook: false },
    },
    toolCallStreak: { key: undefined, count: 0 },
    overLimitActionCalls: 0,
    toolResults: new Map(),
    tainted: initiallyTainted,
    taintedBeyondOwnComputer: initiallyTainted,
    outsideText: initialOutsideText,
    // A resumed turn replaces this with the baseline its saved prompt was built from.
    ownInstructionsBaseline: bot.instructions ?? "",
    earlierAttempt: undefined,
    walletHosts: new Set(),
    vaultUses: new Set(),
    handedOff: false,
    terminalCheckpointComplete: false,
  };
  /** Fleet tools take every scope from the run, never from arguments. */
  const fleetRun: FleetRun = {
    spaceId: run.spaceId,
    userId: run.userId,
    botId: bot.id,
    groupId: conversationThread.groupId ?? null,
    threadId: conversationThread.id,
    runId,
  };

  const ctx: RunContext = {
    deps,
    providers: { web, mediaGeneration, media: parts.media, paidServices, browser, cloudAgent },
    run,
    runId,
    workerId,
    fence,
    attempt,
    bot,
    thread,
    task,
    context,
    abortController: runAbortController,
    runtimeAbortController: new AbortController(),
    fleetRun,
    secrets: runSecrets,
    source: {
      ownerStartedRun,
      meetingChat: parts.meetingChat,
      messagingChannelRun: nonOwnerChatRun,
      channelId,
      historySearchBeforeSeq,
      conversationThreadId: conversationThread.id,
      myChatsAllowed,
      voiceCall,
      callEndRun,
      callClientNonce: callClientNonceForRun,
      peerMessage,
      userComputerOwner: userComputerOwnerId,
      ownerComputerRoutine: parts.records.ownerComputerRoutine,
    },
    computer: {
      stored: storedComputer,
      kind: computerKind,
      mode: computerMode,
      get lease() {
        return hold.computerLease;
      },
      lazy: runComputer,
      get: getRunComputer,
      copyEarlierFiles: earlierFiles.add,
      checkpoint: workspaceCheckpoint,
      hostEnvironment,
      graphical,
      graphicalToolsAllowed,
      pageBrowserAllowed,
      acceptsImages,
      modelSeesImages,
      heldForTakeover,
    },
    tools: {
      offered: tools,
      builtins: strategicBuiltins,
      connector: connectorTools,
      disabled: disabledBuiltinTools,
      connectedPlugins,
      approvedReplays: approvedEffectReplays,
    },
    trust: { ...trustLoaders, searchResultUrls },
    memory: {
      semantic: semanticMemory,
      scope: memoryScope,
    },
    scripted,
    script,
    allowSilentEmptyRun,
    groupReplyOptional,
    emptyResponseText,
    replyMode,
    state,
    settleRunningHelpers: settleHelpers,
    stopHeartbeatAfterCompletion,
  };
  return ctx;
}

export async function buildTurnPrompt(
  hold: RunHold,
  parts: {
    saved: SavedTurn;
    records: RunRecords;
    connected: ConnectedRun;
    thread: ThreadHistory;
    turnContext: TurnContext;
    model: StartedTurnModel;
    computer: PreparedRunComputer;
    capabilities: RunCapabilities;
    tools: SelectedRunTools;
    ctx: RunContext;
    meetingContext?: string;
  },
) {
  const { deps, run, current, executionStartedAt, firstLateSince, secrets: runSecrets } = hold;
  const { takeoverResume } = hold.takeover;
  const { checkpointModelResolver, savedComputerMode } = parts.saved;
  let { turnCheckpoint } = parts.saved;
  const {
    agentSkills,
    botSkillSelection,
    nonOwnerChatRun,
    ownerComputerRoutine,
    skillLearning,
    savedSkills,
    task,
    thread,
    conversationThread,
  } = parts.records;
  const { connectedPlugins, context } = parts.connected;
  const { compactedHistory, people, speakers } = parts.thread;
  const {
    currentTurnImages,
    currentTurnMessage,
    history,
    historyMessages,
    recalledMemory,
    turnBlocks,
  } = parts.turnContext;
  const { resolved, runModelId, runModelProvider } = parts.model;
  const { attachedFilesPrompt, modelSeesImages } = parts.computer;
  const {
    callEndRun,
    disabledBuiltinTools,
    ownerStartedRun,
    userComputerConnected,
    userComputerOwnerId,
    voiceCall,
  } = parts.capabilities;
  const { approvedEffects, tools } = parts.tools;
  const { ctx } = parts;
  // A routine with its owner's computer runs the exact text they approved, skills already expanded,
  // and reads no app or skill names, which others can change after the owner approved it.
  const pluginLine = ownerComputerRoutine
    ? undefined
    : connectedPluginsInstruction(connectedPlugins);
  const runSavedSkills = nonOwnerChatRun || ownerComputerRoutine ? [] : savedSkills;
  const runAgentSkills = ownerComputerRoutine
    ? []
    : nonOwnerChatRun
      ? filterSkillsForBot(botSkillSelection ?? null, builtinAgentSkillRecords())
      : agentSkills;
  const taughtSkillIndex = runSavedSkills.slice(0, 20);
  const taughtSkillsLine = taughtSkillsInstruction(
    taughtSkillIndex.map((skill) => ({
      name: skill.name || skill.goal.slice(0, 80),
      whenToUse: parsePlaybook(skill.playbook).whenToUse || skill.goal,
    })),
  );
  // Fork: plan confirmation (plans/plans.ts): settles the chat's pending plan from the owner's
  // message and says what the run may do. Only runs that can hand work on read it.
  const planState =
    nonOwnerChatRun || ownerComputerRoutine || callEndRun
      ? undefined
      : await planPromptState(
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
          { ownerStartedRun, events: deps.events },
        );
  // Fork (FORK.md 1.49): the brief gate. For a run the owner started, his message is sized (does
  // this work need a brief, and whose) and read for a change of direction; the run is bound to the
  // brief it works under. Zero prompt bytes when neither applies.
  const briefRun = {
    id: run.id,
    spaceId: run.spaceId,
    threadId: run.threadId,
    botId: run.botId,
    userId: run.userId,
    trigger: run.trigger,
    sourceMessageId: run.sourceMessageId ?? null,
    delegatedFromRunId: run.delegatedFromRunId ?? null,
  };
  const briefStanding = standingAccess(deps.memory, ctx.context, {
    runId: run.id,
    threadId: run.threadId,
  });
  // Integration 1129: what this run waits for judges before its first model call, logged once.
  let judgeOverhead: JudgeOverhead = NO_JUDGE_OVERHEAD;
  const briefState =
    nonOwnerChatRun || ownerComputerRoutine || callEndRun
      ? undefined
      : await briefPromptState({ prisma: deps.prisma, events: deps.events }, briefRun, {
          onJudged: (overhead) => {
            judgeOverhead = overhead;
          },
          ownerStartedRun,
          voiceCall: Boolean(voiceCall),
          botName: ctx.bot.name,
          standing: briefStanding,
          // Only his own words in his own chat can change a standing direction (as standing_set).
          directionChange: ctx.source.myChatsAllowed
            ? (input) =>
                detectDirectionChange({ prisma: deps.prisma, events: deps.events }, briefRun, {
                  ...input,
                  standing: briefStanding,
                })
            : undefined,
        });
  // One line per run assembly (0 = no judge was awaited: a card tap, a resumed run, a run nobody
  // sizes). Times only, never content.
  getLogger().info("run.judge_overhead_ms", {
    "run.id": run.id,
    "run.trigger": run.trigger,
    "judge.overhead_ms": judgeOverhead.waitMs,
    "judge.count": Object.keys(judgeOverhead.judges).length,
    "judge.brief_gate_ms": judgeOverhead.judges.brief_gate,
    "judge.direction_change_ms": judgeOverhead.judges.direction_change,
    "judge.timed_out": judgeOverhead.timedOut.join(",") || undefined,
    "judge.deferred": judgeOverhead.deferred?.join(",") || undefined,
  });
  // Fork (FORK.md 1.42/1.43): the task this run serves, beside the chat's other tasks in flight
  // and their progress, and the answers other runs already gave here (talk runs too). Fork (1.43b):
  // kept apart too, so the turn's later blocks (resume, steering) are compared with it.
  const chatProgressLine = await chatProgressPromptLine(deps.prisma, run, task).catch(
    () => undefined,
  );
  // Fork: the skill curator's line rides with the skills catalog (skill-curator/seams.ts).
  const agentSkillsLine =
    [
      formatSkillsCatalogInstruction(runAgentSkills),
      nonOwnerChatRun || ownerComputerRoutine
        ? undefined
        : skillLearningInstruction(skillLearning, task.prompt),
      planInstruction(planState),
      briefInstruction(briefState),
      chatProgressLine,
    ]
      .filter(Boolean)
      .join("\n") || undefined;
  const missingImagesInstruction = missingTurnImagesInstruction(turnBlocks, currentTurnImages);
  const taskPrompt = expandSkillReferencesInPrompt(
    [task.prompt, attachedFilesPrompt, missingImagesInstruction].filter(Boolean).join("\n\n"),
    runAgentSkills,
  );
  const invokedSkill = runSavedSkills.find(
    (skill) =>
      // Taught skills are the space's. Only a person's own message may pull in one someone
      // else taught; any other run, a routine included, follows only those its own person taught.
      ((ownerStartedRun && run.trigger !== "routine") || skill.userId === run.userId) &&
      promptInvokesSkill(taskPrompt, skill.name || skill.goal),
  );
  const basePrompt = invokedSkill
    ? `${formatSkillRunPrompt(
        invokedSkill.name || invokedSkill.goal.slice(0, 80),
        parsePlaybook(invokedSkill.playbook),
      )}\n\n${taskPrompt}`
    : taskPrompt;
  // Fork (1.32): skills pinned for every agent of the Space are in every run in full, as binding
  // rules. Not for runs that read no saved context: a chat with people other than the owner, and
  // a routine on its owner's computer, which runs only the text the owner approved.
  const pinnedSkills = renderPinnedSkills(
    nonOwnerChatRun || ownerComputerRoutine
      ? []
      : pinnedAmong(
          agentSkills,
          await loadPinnedSkillRefs(deps.prisma, { spaceId: run.spaceId, userId: run.userId }),
        ),
    skillAutoloadConfig().pinned.maxBytes,
  );
  // Fork (1.32): the skills that fit this task are matched here and their bodies ride with the
  // task, so following a skill does not depend on the model calling skill_read. Never throws.
  const skillAutoload = await autoloadSkills({
    trigger: run.trigger,
    task: task.prompt,
    earlier: earlierRequests(parts.records.messages, run.sourceMessageId),
    skills: runAgentSkills,
    // A skill forced with /Name or @Name is already in the task text in full.
    alreadyLoaded: new Set([
      ...runAgentSkills
        .filter((skill) => taskPrompt.includes(`Use skill: ${skill.name}`))
        .map((skill) => skill.name),
      ...pinnedSkills.skills.map((skill) => skill.name),
      ...pinnedSkills.omitted,
    ]),
    fast: voiceCall,
  });
  // A skill is the member's own text, but a saved secret pasted into one must not reach the model.
  if (skillAutoload.text) skillAutoload.text = redactSecrets(skillAutoload.text, runSecrets);
  if (pinnedSkills.text) pinnedSkills.text = redactSecrets(pinnedSkills.text, runSecrets);
  if (turnCheckpoint) {
    const model = { provider: runModelProvider, id: runModelId };
    // Computer tools are offered by what is paired, so a paused call checks its computer is up.
    const offlineCalls =
      userComputerOwnerId && deps.userDevices
        ? await offlineUserComputerCalls(
            deps.userDevices,
            userComputerOwnerId,
            resumingCheckpointCalls(turnCheckpoint, model),
          )
        : undefined;
    turnCheckpoint = restoreTurnCheckpointEffects(
      ctx,
      turnCheckpoint,
      model,
      savedComputerMode?.mode,
      offlineCalls,
    );
    if (checkpointModelResolver && !turnCheckpoint)
      throw new Error("Pinned computer mode checkpoint cannot be restored");
  }
  const approvalContinuation = turnCheckpoint
    ? undefined
    : buildApprovalContinuation(
        approvedEffects,
        (request) => redactSecrets(JSON.stringify(request), runSecrets),
        { exposedToolNames: new Set(partitionTools(tools).listed.map((tool) => tool.name)) },
      );
  const replyContext = await loadReplyContext(deps.prisma, thread.id, run.sourceMessageId);
  let userTimeZone: string | null | undefined;
  try {
    userTimeZone = (
      await deps.prisma.user.findUnique({
        where: { id: run.userId },
        select: { timezone: true },
      })
    )?.timezone;
  } catch {
    // Timezone is optional context; a lookup failure must not prevent a run.
  }
  let routineNote: string | undefined;
  let lateRoutineNote: string | undefined;
  const lateSince = current.lateSince ?? firstLateSince;
  // Daily check-ins share the routine trigger but belong to no routine.
  if (run.trigger === "routine" && run.routineId) {
    const routine = await bestEffort(
      "load the routine for its run's prompt",
      deps.prisma.routine.findUnique({
        where: { id: run.routineId },
        select: {
          name: true,
          timezone: true,
          crons: true,
          watch: true,
          endsAt: true,
          active: true,
          nextRunAt: true,
        },
      }),
    );
    // The name is not part of what the owner approved, and any of their runs can rename it.
    routineNote = routineRunInstruction(
      ownerComputerRoutine ? undefined : routine?.name,
      parts.records.historyReach === "recent",
      routine ? routineEnded(routine) : false,
    );
    if (routine && lateSince)
      lateRoutineNote = lateRoutineRunInstruction(lateSince, executionStartedAt, routine.timezone);
  }
  // Other members' account names are text the owner of a routine with their computer never approved.
  const sharedSpaceNote =
    people && !ownerComputerRoutine
      ? await loadSharedSpaceNote(deps.prisma, run.spaceId, run.userId)
      : undefined;
  const talkRun = run.trigger === TALK_RUN_TRIGGER;
  const prompt = [
    replyContext,
    parts.meetingContext,
    routineNote,
    run.trigger === "reaction" && replyContext ? undefined : basePrompt,
    skillAutoload.text,
    talkRun ? TALK_RUN_INSTRUCTION : undefined,
    !talkRun && (run.trigger === "user" || run.trigger === "follow_up")
      ? PLAN_FIRST_INSTRUCTION
      : undefined,
    run.trigger === "user" || run.trigger === "follow_up" || talkRun
      ? EVIDENCE_INSTRUCTION
      : undefined,
    takeoverResume?.promptNote,
    approvalContinuation,
    // A hang-up turn is read, not heard: no spoken-reply constraint.
    voiceCall && !callEndRun ? voiceCallInstruction(disabledBuiltinTools) : undefined,
    // Per-turn, not in the system prompt: the timestamp changes every call and would break the cacheable prefix.
    // Tagged so it is never read as part of what the user asked for, such as text to save.
    `<current_time>\n${formatCurrentTimeInstruction(
      deps.now?.() ?? new Date(),
      userTimeZone,
      previousMessageAt(historyMessages, currentTurnMessage?.id),
    )}\n</current_time>`,
    // Per-turn for the same reason: a desktop connecting must not change the cacheable prefix.
    userComputerConnected === undefined
      ? undefined
      : `<user_computer>\n${userComputerTurnInstruction(userComputerConnected)}\n</user_computer>`,
    lateRoutineNote,
    sharedSpaceNote,
  ]
    .filter(Boolean)
    .join("\n\n");
  const historicalContext: AgentRunRequest["history"] = [];
  if (compactedHistory.usedLocalSummary && compactedHistory.summary) {
    historicalContext.push({
      role: "user",
      content: redactSecrets(
        formatCompactedSummary(compactedHistory.summary, thread.historyCompactedUpToSeq!),
        runSecrets,
      ),
    });
  }
  // Recall changes with each run's request, so it goes after the kept history: placed before
  // it, the history would no longer be a prefix the provider's prompt cache can reuse.
  const recalledContext: AgentRunRequest["history"] = recalledMemory
    ? [{ role: "user", content: redactSecrets(recalledMemory, runSecrets) }]
    : [];
  const resumeHistory = turnCheckpoint
    ? await checkpointAnswerHistory(
        deps.prisma,
        run,
        history,
        parts.records.messages,
        Boolean(speakers),
      )
    : undefined;
  const replayHistory = resumeHistory?.history ?? history;
  // Live fix 1129d (D1): the messages other tasks took up while this turn waited are theirs; the
  // resumed turn does not replay them after its answer (they read as the newest request).
  const otherTasks = resumeHistory
    ? await otherTasksMessageIds(deps.prisma, run, replayHistory).catch(() => [])
    : [];
  if (resumeHistory && otherTasks.length) resumeHistory.representedMessageIds.push(...otherTasks);
  const resumeNote = resumeOtherTasksNote(otherTasks.length);
  const modelImageBudget =
    resolved.maxImagesPerPrompt === undefined
      ? undefined
      : Math.max(0, resolved.maxImagesPerPrompt - (currentTurnImages?.length ?? 0));
  // A text-only model keeps the [image:] marker. Putting image parts in
  // history makes the provider reject a follow-up that used to be text.
  const historyWithImages = modelSeesImages
    ? await withLatestStepScreenshot(
        deps,
        await withRecentTurnImages(deps, replayHistory, historyMessages, context, {
          skipMessageId: currentTurnMessage?.id,
          maxImages: modelImageBudget,
        }),
        context,
      )
    : replayHistory;
  const runtimeHistory = [...historicalContext, ...historyWithImages, ...recalledContext];
  const groupDirectory =
    conversationThread.groupId || ownerComputerRoutine
      ? undefined
      : await loadBotGroupDirectory(deps.prisma, run);
  const botDirectory =
    [renderBotDirectory(parts.tools.teammates, parts.tools.strategicBuiltins), groupDirectory]
      .filter(Boolean)
      .join("\n\n") || undefined;
  return {
    pluginLine,
    taughtSkillsLine,
    agentSkillsLine,
    skillAutoload,
    pinnedSkills,
    taskPrompt: resumeNote ? `${taskPrompt}\n\n${resumeNote}` : taskPrompt,
    prompt,
    hasHistoricalContext: historicalContext.length + recalledContext.length > 0,
    runtimeHistory,
    resumeHistoryMessageIds: resumeHistory?.representedMessageIds,
    resumeAnswerReplyContexts: resumeHistory?.answerReplyContexts,
    botDirectory,
    turnCheckpoint,
    chatProgressLine,
  };
}

export type TurnPrompt = Awaited<ReturnType<typeof buildTurnPrompt>>;

/** How many of the person's earlier messages a short task ("ok, go") is matched with. */
const EARLIER_REQUESTS = 6;

/** The person's earlier messages in this chat, newest first, without the one that started the run. */
export function earlierRequests(
  messages: ReadonlyArray<Parameters<typeof messageToAgentHistoryText>[0] & { id: string }>,
  sourceMessageId: string | null | undefined,
): string[] {
  return messages
    .filter((message) => message.role === "user" && message.id !== sourceMessageId)
    .slice(0, EARLIER_REQUESTS)
    .map((message) => messageToAgentHistoryText(message))
    .filter(Boolean);
}

/** When the newest message other than this turn's was sent, read before compaction drops it. */
export function previousMessageAt(
  messages: ReadonlyArray<{ id: string; createdAt?: Date | null }>,
  currentId: string | undefined,
): Date | undefined {
  let latest: Date | undefined;
  for (const message of messages) {
    if (message.id === currentId || !message.createdAt) continue;
    if (!latest || message.createdAt > latest) latest = message.createdAt;
  }
  return latest;
}
