/**
 * Fork (FORK.md 1.43): what a run beside other work in its chat is told about that work, from the
 * platform's own records, so a side reply never says "nothing is done yet" while parts are written,
 * and a task never repeats an answer another task already gave in the chat.
 *
 *   - every other task in flight: its title, state, steps started and finished, the files its
 *     steps wrote (as the steps named them), and its latest progress line;
 *   - answers already given in this chat, by other runs, since this run's task started: what was
 *     asked (short) and the answer (short).
 *
 * Bounded in bytes (`CHAT_PROGRESS_SNAPSHOT_MAX_BYTES`); undefined when there is nothing to say.
 */
import type { MessageBlock } from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  BACKGROUND_HELPER_TRIGGER,
  chatQueuePromptLines,
  chatTasksInstruction,
  compareChatQueueOrder,
  QUEUE_NOTE_MARK,
  queueBriefText,
  TALK_RUN_TRIGGER,
  taskTitle,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { readMessageBlocks } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { queueConfig } from "./queue-config.js";
import { routingConfig } from "./routing-config.js";

const STATE: Record<string, string> = {
  queued: "waiting to start",
  leased: "working",
  running: "working",
  waiting_input: "waiting on the person",
  waiting_takeover: "waiting on the person",
};

const OTHER_TASKS = 4;
const ANSWERS = 4;

function oneLine(text: string | undefined, max: number): string | undefined {
  const value = text?.replace(/\s+/g, " ").trim();
  if (!value) return undefined;
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function textOf(blocks: readonly MessageBlock[]): string {
  return blocks
    .flatMap((block) => (block.kind === "text" ? [block.text] : []))
    .join("\n")
    .trim();
}

/**
 * The files a step wrote, as its arguments name them: a file tool's path, or the targets a shell
 * command writes to (`> file`, `>> file`, `tee file`). Stored on the step's event (sealed like the
 * rest of it), at most three, never the content.
 */
export function stepWrites(name: string, args: unknown): string[] {
  if (!args || typeof args !== "object") return [];
  const record = args as Record<string, unknown>;
  const out: string[] = [];
  const writes = /(write|edit|create|save|append|patch|move|copy|rename|upload)/i.test(name);
  if (writes)
    for (const key of ["path", "file_path", "filePath", "filename", "file", "destination", "to"])
      if (typeof record[key] === "string" && record[key]) out.push(record[key] as string);
  const command = typeof record.command === "string" ? record.command : undefined;
  if (command && /(shell|bash|exec|command|terminal)/i.test(name)) {
    for (const match of command.matchAll(/(?:^|[^0-9&<>])>>?\s*([^\s;&|<>()'"`]+)/g))
      if (match[1] && !match[1].startsWith("/dev/")) out.push(match[1]);
    for (const match of command.matchAll(/\btee\s+(?:-a\s+)?([^\s;&|<>()'"`]+)/g))
      if (match[1]) out.push(match[1]);
  }
  return [...new Set(out.map((path) => path.slice(0, 160)))].slice(0, 3);
}

type Snapshot = {
  title: string;
  state: string;
  steps: number;
  finished: number;
  /** Files of steps that finished (newest 8), and how many such files in all. */
  wrote: string[];
  wroteCount: number;
  /** Files named by steps that started and have not finished yet. */
  writing: string[];
  latest?: string | undefined;
};

/** Facts of one run in flight, read from its events and messages. */
async function runFacts(
  prisma: Pick<PrismaClient, "event" | "message">,
  run: { id: string; threadId: string },
): Promise<Omit<Snapshot, "title" | "state">> {
  const [steps, finished, called, completed, progress, written] = await Promise.all([
    prisma.event.count({ where: { runId: run.id, type: "agent.tool.called" } }),
    prisma.event.count({ where: { runId: run.id, type: "agent.tool.completed" } }),
    prisma.event.findMany({
      where: { runId: run.id, type: "agent.tool.called" },
      orderBy: { seq: "desc" },
      take: 40,
      select: { payload: true },
    }),
    prisma.event.findMany({
      where: { runId: run.id, type: "agent.tool.completed" },
      orderBy: { seq: "desc" },
      take: 80,
      select: { payload: true },
    }),
    prisma.event.findMany({
      where: { runId: run.id, type: "thread.progress" },
      orderBy: { seq: "desc" },
      take: 40,
      select: { payload: true },
    }),
    prisma.message.findMany({
      where: { threadId: run.threadId, runId: run.id, role: "bot" },
      orderBy: { seq: "desc" },
      take: 5,
      select: { id: true, blocks: true },
    }),
  ]);
  // Fork (live test 1128f R2): a file counts as written when its step has FINISHED (a step's
  // `wrote` is taken from its arguments when it starts); a step still running is "being written",
  // a step that failed or paused wrote nothing that can be counted.
  const outcomes = new Map<string, string>();
  for (const event of completed) {
    const payload = event.payload as { executionId?: unknown; outcome?: unknown } | null;
    if (typeof payload?.executionId === "string" && !outcomes.has(payload.executionId))
      outcomes.set(
        payload.executionId,
        typeof payload.outcome === "string" ? payload.outcome : "ok",
      );
  }
  const wrote: string[] = [];
  const writing: string[] = [];
  for (const event of [...called].reverse()) {
    const payload = event.payload as { wrote?: unknown; executionId?: unknown } | null;
    const files = payload?.wrote;
    if (!Array.isArray(files)) continue;
    const id = typeof payload?.executionId === "string" ? payload.executionId : undefined;
    const outcome = id ? outcomes.get(id) : undefined;
    const target =
      outcome === undefined
        ? writing
        : outcome === "error" || outcome === "paused"
          ? undefined
          : wrote;
    if (!target) continue;
    for (const file of files)
      if (typeof file === "string" && !target.includes(file)) target.push(file);
  }
  // A file rewritten later and still being written is not also listed as done.
  const inFlight = writing.filter((file) => !wrote.includes(file));
  // The newest line the run wrote itself (not a tool status line), else its newest message.
  const line = progress
    .map((event) => event.payload as { text?: unknown; activity?: unknown } | null)
    .find(
      (payload) => typeof payload?.text === "string" && payload.text.trim() && !payload.activity,
    )?.text as string | undefined;
  const message = written.map((row) => textOf(readMessageBlocks(row).blocks)).find(Boolean);
  const latest = (line ?? message)?.split(/\r?\n/).filter(Boolean).at(-1);
  return {
    steps,
    finished,
    wrote: wrote.slice(-8),
    wroteCount: wrote.length,
    writing: inFlight.slice(-3),
    latest: oneLine(latest, 200),
  };
}

/** Cut a list of lines to a byte budget, whole lines only, with a note when lines were left out. */
function withinBytes(head: string, lines: string[], maxBytes: number): string {
  const size = (text: string) => Buffer.byteLength(text);
  let out = head;
  let left = 0;
  for (const line of lines) {
    if (size(`${out}\n${line}`) > maxBytes - 40) {
      left += 1;
      continue;
    }
    out = `${out}\n${line}`;
  }
  return left ? `${out}\n(${left} more left out)` : out;
}

/**
 * The prompt block of a run that shares its chat with other work. With the snapshot switched off
 * it is the 1.42 titles line; with nothing else in the chat it is undefined.
 */
export async function chatProgressPromptLine(
  prisma: Pick<PrismaClient, "run" | "event" | "message">,
  run: { id: string; threadId: string; botId: string; taskId: string; trigger: string },
  task: { prompt: string; createdAt?: Date | null },
  config = routingConfig(),
): Promise<string | undefined> {
  const talkRun = run.trigger === TALK_RUN_TRIGGER;
  const others = await prisma.run.findMany({
    where: {
      id: { not: run.id },
      threadId: run.threadId,
      botId: run.botId,
      taskId: { not: run.taskId },
      status: { in: [...ACTIVE_RUN_STATUSES] },
      trigger: { notIn: [TALK_RUN_TRIGGER, BACKGROUND_HELPER_TRIGGER] },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: 6,
    select: { id: true, status: true, task: { select: { prompt: true } } },
  });
  // Fork (FORK.md 1.48): what waits in the chat's queue and what the person took out of it.
  const queue = config.progressSnapshot
    ? await chatQueueFacts(prisma, run).catch(() => ({ waitingIds: [], lines: [] }))
    : { waitingIds: [], lines: [] };
  const ownTitle = taskTitle(queueBriefText(task.prompt));
  if (!config.progressSnapshot) {
    // The 1.42 line, for a run that is one of several tasks (a talk run had none).
    if (talkRun || !config.concurrentTasks) return undefined;
    return chatTasksInstruction({
      ownTitle,
      others: others.map((other) => ({
        title: taskTitle(other.task.prompt),
        state: STATE[other.status] ?? other.status,
      })),
    });
  }
  const snapshots: Snapshot[] = [];
  for (const other of others
    .filter((row) => !queue.waitingIds.includes(row.id))
    .slice(0, OTHER_TASKS)) {
    snapshots.push({
      title: oneLine(taskTitle(queueBriefText(other.task.prompt)), 100) ?? "",
      state: STATE[other.status] ?? other.status,
      ...(await runFacts(prisma, { id: other.id, threadId: run.threadId })),
    });
  }
  const answers = await answersGiven(prisma, run, task.createdAt ?? null);
  if (!snapshots.length && !answers.length && !queue.lines.length) return undefined;
  const lines: string[] = [];
  for (const snap of snapshots) {
    const parts = [
      `- "${snap.title}" (${snap.state}): ${snap.steps} step${snap.steps === 1 ? "" : "s"} started, ${snap.finished} finished`,
      snap.wrote.length
        ? `files written so far: ${snap.wrote.join(", ")} (${snap.wroteCount} done)`
        : undefined,
      snap.writing.length
        ? `${snap.writing.length} being written now (not done yet): ${snap.writing.join(", ")}`
        : undefined,
      snap.latest ? `latest progress: "${snap.latest}"` : undefined,
    ].filter(Boolean);
    lines.push(`${parts.join("; ")}.`);
  }
  const head = [
    talkRun
      ? "The work in flight in this chat right now, from the platform's records (this is its state; use it when the person asks how it is going, and never call something done or not started against it):"
      : snapshots.length
        ? `Tasks in this chat: this run serves the task "${ownTitle}". Other tasks are in flight here, each handled by its own run; work and report only on your own task, do not redo, finish or answer for the others. Your replies are shown as answers to the message that started your task. Their state right now, from the platform's records:`
        : `This run serves the task "${ownTitle}".`,
  ].join(" ");
  const answerHead = answers.length
    ? [
        "Already answered in this chat by your other runs since this task started (the person has these; do not answer them again or repeat them in your reply, refer to them only if your own task needs it):",
        ...answers,
      ]
    : [];
  return withinBytes(
    head,
    [...lines, ...answerHead, ...queue.lines],
    config.progressSnapshotMaxBytes,
  );
}

/**
 * Fork (FORK.md 1.48): the queue as a run is told it. Waiting tasks are listed apart from the work
 * in flight ("the platform starts them: do not start or promise them") with the wording the person
 * left them in; messages the person removed from the queue in the last two days are named as
 * withdrawn, because they are still in the history a run reads. `CHAT_QUEUE_AGENT_VIEW=0` = none.
 */
async function chatQueueFacts(
  prisma: Pick<PrismaClient, "run" | "message">,
  run: { id: string; threadId: string; botId: string; taskId: string },
): Promise<{ waitingIds: string[]; lines: string[] }> {
  const config = queueConfig();
  if (!config.enabled || !config.agentView) return { waitingIds: [], lines: [] };
  const [waiting, removed] = await Promise.all([
    prisma.run.findMany({
      where: {
        id: { not: run.id },
        threadId: run.threadId,
        botId: run.botId,
        taskId: { not: run.taskId },
        status: "queued",
        chatTask: true,
        startedAt: null,
      },
      take: 20,
      select: {
        id: true,
        queueOrder: true,
        createdAt: true,
        queueSourceMessageIds: true,
        task: { select: { prompt: true } },
      },
    }),
    prisma.message.findMany({
      where: {
        threadId: run.threadId,
        role: "user",
        queueState: "removed",
        createdAt: { gte: new Date(Date.now() - 48 * 60 * 60_000) },
      },
      orderBy: { seq: "desc" },
      take: 4,
      select: { id: true, blocks: true },
    }),
  ]);
  const ordered = [...waiting].sort(compareChatQueueOrder);
  return {
    waitingIds: ordered.map((row) => row.id),
    lines: chatQueuePromptLines({
      waiting: ordered.map((row) => ({
        title: oneLine(taskTitle(queueBriefText(row.task.prompt)), 100) ?? "",
        changed:
          row.queueSourceMessageIds.length > 1
            ? "merged"
            : row.task.prompt.includes(QUEUE_NOTE_MARK)
              ? "edited"
              : undefined,
      })),
      removed: removed
        .map((row) => oneLine(taskTitle(textOf(readMessageBlocks(row).blocks)), 100) ?? "")
        .filter(Boolean)
        .reverse(),
    }),
  };
}

/** Fork (FORK.md 1.48): a working task's latest progress line and step counts, for the queue view. */
export async function chatRunProgress(
  prisma: Pick<PrismaClient, "event" | "message">,
  run: { id: string; threadId: string },
): Promise<{ latest?: string | undefined; steps: number; finished: number }> {
  const facts = await runFacts(prisma, run);
  return { latest: facts.latest, steps: facts.steps, finished: facts.finished };
}

/** Answers other runs of the agent gave in this chat since `since`, with what they answered. */
async function answersGiven(
  prisma: Pick<PrismaClient, "run" | "message">,
  run: { id: string; threadId: string; botId: string; taskId: string },
  since: Date | null,
): Promise<string[]> {
  if (!since) return [];
  const runs = await prisma.run.findMany({
    where: {
      threadId: run.threadId,
      botId: run.botId,
      taskId: { not: run.taskId },
      trigger: { notIn: [BACKGROUND_HELPER_TRIGGER] },
      status: "completed",
      completedAt: { gte: since },
      sourceMessageId: { not: null },
    },
    orderBy: [{ completedAt: "desc" }, { id: "desc" }],
    take: ANSWERS,
    select: { id: true, sourceMessageId: true },
  });
  const out: string[] = [];
  for (const other of [...runs].reverse()) {
    const [asked, reply] = await Promise.all([
      other.sourceMessageId
        ? prisma.message.findFirst({
            where: { id: other.sourceMessageId, threadId: run.threadId, role: "user" },
            select: { id: true, blocks: true },
          })
        : null,
      prisma.message.findFirst({
        where: { threadId: run.threadId, runId: other.id, role: "bot" },
        orderBy: { seq: "desc" },
        select: { id: true, blocks: true },
      }),
    ]);
    const question = asked ? oneLine(textOf(readMessageBlocks(asked).blocks), 120) : undefined;
    const answer = reply ? oneLine(textOf(readMessageBlocks(reply).blocks), 240) : undefined;
    if (question && answer) out.push(`- asked "${question}" -> answered "${answer}"`);
  }
  return out;
}

/**
 * Fork (FORK.md 1.43b, live test 1128f R2b): the block a run gets in its turn when it resumes after
 * a pause (its saved instructions were built before the pause) or after it took a new message.
 * Tagged, so it is never read as the person's words.
 */
export function chatProgressUpdate(line: string, when: "resume" | "steering"): string {
  const lead =
    when === "resume"
      ? "While this task waited, the chat moved on. Its state now, from the platform's records (it replaces any earlier list of tasks or answers in your instructions; it is not a message from the person). Anything listed as already answered was answered while you waited: do not answer it again or repeat it in your reply."
      : "The chat's state now, from the platform's records (it replaces any earlier list of tasks or answers you were given; it is not a message from the person):";
  return `<chat_progress>\n${lead}\n${line}\n</chat_progress>`;
}

/**
 * What a block holds, counted from its own lines (never its text): the other tasks listed and the
 * answers listed as already given. For the log line that proves a block went to a turn.
 */
export function chatProgressCounts(block: string): {
  bytes: number;
  tasks: number;
  answers: number;
} {
  const lines = block.split("\n");
  const answers = lines.filter((line) => line.startsWith('- asked "')).length;
  return {
    bytes: Buffer.byteLength(block),
    tasks: lines.filter((line) => line.startsWith('- "')).length,
    answers,
  };
}

/**
 * The executor's `chatProgress` for a run: the block, fresh on each call; after steering only when
 * the state changed since the block last sent (or the one in the instructions). Nothing with the
 * snapshot switched off (the 1.42 line stays in the instructions only) or when it cannot be read.
 * Logs `run.chat_progress_sent` (when, bytes, tasks, answers; no content) for each block it hands
 * to the turn, and `run.chat_progress_none` for a resume that got none (live test 1129a N1).
 */
export function chatProgressReader(
  prisma: Pick<PrismaClient, "run" | "event" | "message">,
  run: { id: string; threadId: string; botId: string; taskId: string; trigger: string },
  task: { prompt: string; createdAt?: Date | null },
  options: {
    instructionsLine?: string | undefined;
    config?: ReturnType<typeof routingConfig>;
    /** Where the lines above go (tests); the process log by default. */
    log?: (message: string, fields: Record<string, unknown>) => void;
  } = {},
): ((when: "resume" | "steering") => Promise<string | undefined>) | undefined {
  const config = options.config ?? routingConfig();
  if (!config.progressSnapshot) return undefined;
  let last = options.instructionsLine;
  const log = options.log ?? ((message, fields) => getLogger().info(message, fields));
  const note = (message: string, fields: Record<string, unknown>) => {
    try {
      log(message, { "run.id": run.id, "thread.id": run.threadId, "bot.id": run.botId, ...fields });
    } catch {
      // A log line never costs the turn its block.
    }
  };
  return async (when) => {
    let unreadable = false;
    const line = await chatProgressPromptLine(prisma, run, task, config).catch(() => {
      unreadable = true;
      return undefined;
    });
    if (!line || (when === "steering" && line === last)) {
      // A resume with no block is worth a line (a live test reads it as "nothing was owed").
      if (when === "resume")
        note("run.chat_progress_none", {
          "chat_progress.when": when,
          "chat_progress.why": unreadable ? "unreadable" : "nothing_else_in_chat",
        });
      return undefined;
    }
    last = line;
    const block = chatProgressUpdate(line, when);
    const counts = chatProgressCounts(block);
    note("run.chat_progress_sent", {
      "chat_progress.when": when,
      "chat_progress.bytes": counts.bytes,
      "chat_progress.tasks": counts.tasks,
      "chat_progress.answers": counts.answers,
    });
    return block;
  };
}
