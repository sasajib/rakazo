/**
 * Fork (FORK.md 1.47, audit 2026-11-29 D1-D4): a reply that names a file carries the file.
 *
 * Runs after a run that replies to the person completed. It gathers (i) the paths this run's own
 * tool calls wrote and (ii) the paths its reply names, keeps those that exist on the agent's
 * computer, drops credential-looking ones by the deny rule, lets the deliverable judge pick, and
 * appends the picked files to the reply message as file chips. The agent does nothing for it.
 * Never throws into the run: any failure is logged and the reply stays as it was.
 */
import { createHash } from "node:crypto";
import path from "node:path";
import type { AdapterContext, ComputerRef } from "@rakazo/adapter-kit";
import { SandboxFileTooLargeError } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import { ARTIFACT_NAME_MAX_LENGTH, libraryMimeType } from "@rakazo/contracts";
import type { ProducedFileCandidate } from "@rakazo/core";
import {
  attachmentStoredName,
  capDeliverables,
  extractFilePaths,
  inferAttachmentMimeType,
  insideDependencyFolder,
  isBackgroundRunTrigger,
  messageBlockForArtifact,
  secretLookingContent,
  secretLookingPath,
} from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import {
  appendEventInTransaction,
  storedMessageBlocks,
  THREAD_LOCK_TRANSACTION_OPTIONS,
  withResolvedArtifactVersion,
  withTransactionRetry,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { toComputerRef } from "../../computers/screens/computer-support.js";
import type { ArtifactsConfig } from "../../files/artifacts-config.js";
import { artifactsConfig } from "../../files/artifacts-config.js";
import { readComputerFileWhole, statComputerFile } from "../../files/computer-file-stream.js";
import { judgeDeliverables } from "../../files/deliverable-judge.js";
import { forgetRunWrittenPaths, runWrittenPaths } from "../../files/run-produced-files.js";
import type { FetchLike } from "../../memory-ledger/embeddings.js";
import { linkRunArtifactsToWork } from "../../work-ledger/links.js";
import type { RunContext } from "../assembly/run-context.js";
import { botStoredPath } from "../tools/run-tools-files.js";

const MAX_CANDIDATES = 30;

type Candidate = ProducedFileCandidate & { stored: string };
type Reasons = Record<string, number>;

export interface AutoAttachOptions {
  env?: Record<string, string | undefined>;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  config?: ArtifactsConfig;
}

/** Runs that answer another agent or work in the background attach nothing to a chat. */
function repliesToPerson(trigger: string): boolean {
  return !isBackgroundRunTrigger(trigger) && trigger !== "bot_message";
}

function textOf(blocks: MessageBlock[]): string {
  return blocks
    .flatMap((block) =>
      block.kind === "text" && typeof block.text === "string" ? [block.text] : [],
    )
    .join("\n");
}

async function runComputer(ctx: RunContext, wanted: boolean): Promise<ComputerRef | undefined> {
  const ready = ctx.computer.lazy.ready;
  if (ready || !wanted) return ready;
  // The run never touched its computer. A computer that is already running costs nothing to read
  // from; a stopped one is not started for this.
  const bot = await ctx.deps.prisma.bot.findFirst({
    where: { id: ctx.bot.id, spaceId: ctx.run.spaceId },
    select: { computer: true },
  });
  const computer = bot?.computer;
  if (computer?.state !== "running" || !computer.providerRef) return undefined;
  return toComputerRef(computer);
}

export async function autoAttachRunFiles(
  ctx: RunContext,
  options: AutoAttachOptions = {},
): Promise<void> {
  const { deps, run } = ctx;
  const config = options.config ?? artifactsConfig(options.env ?? process.env);
  const written = runWrittenPaths(run.id);
  forgetRunWrittenPaths(run.id);
  if (!config.autoAttach || !deps.artifacts || !repliesToPerson(run.trigger)) return;
  const started = Date.now();
  const reasons: Reasons = {};
  const count = (reason: string) => {
    reasons[reason] = (reasons[reason] ?? 0) + 1;
  };

  const messages = await deps.prisma.message.findMany({
    where: { runId: run.id, threadId: run.threadId, role: "bot" },
    orderBy: { seq: "asc" },
    select: { id: true, blocks: true, botId: true },
  });
  const texts = messages.map((message) => ({
    message,
    text: textOf(storedMessageBlocks(message)),
  }));
  const reply = texts.filter((entry) => entry.text.trim()).at(-1);
  if (!reply) return;
  const replyText = texts
    .map((entry) => entry.text)
    .join("\n")
    .trim();
  const named = extractFilePaths(replyText);
  if (named.length === 0 && written.length === 0) return;

  const computer = await runComputer(ctx, named.length > 0);
  const log = (extra: Record<string, unknown>) =>
    getLogger().info("artifact.auto_attached", {
      "run.id": run.id,
      "bot.id": run.botId,
      "attach.named": named.length,
      "attach.written": written.length,
      "attach.ms": Date.now() - started,
      "attach.reasons": JSON.stringify(reasons),
      ...extra,
    });
  if (!computer) {
    count("computer_not_running");
    log({ "attach.attached": 0, "attach.linked": 0 });
    return;
  }

  // One entry per file on the computer, however it was spelled.
  const byStored = new Map<string, Candidate>();
  const consider = (filePath: string, source: "named" | "written") => {
    let stored: string;
    try {
      stored = botStoredPath(ctx, filePath);
    } catch {
      count("outside_workspace");
      return;
    }
    const existing = byStored.get(stored);
    if (existing) {
      if (source === "named") existing.namedInReply = true;
      else existing.writtenByRun = true;
      return;
    }
    if (byStored.size >= MAX_CANDIDATES) return count("over_candidate_cap");
    // THE DENY RULE: before the judge, before a byte is read.
    if (secretLookingPath(stored)) return count("denied_secret_name");
    if (insideDependencyFolder(stored)) return count("dependency_folder");
    byStored.set(stored, {
      path: filePath,
      stored,
      size: 0,
      namedInReply: source === "named",
      writtenByRun: source === "written",
    });
  };
  for (const filePath of named) consider(filePath, "named");
  for (const filePath of written) consider(filePath, "written");

  const context: AdapterContext = ctx.context;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const stat = async (candidates: Candidate[]) => {
    const missing: Candidate[] = [];
    for (const candidate of candidates) {
      const info = await statComputerFile(deps.sandbox, computer, candidate.stored, context);
      if (info) candidate.size = info.size;
      else missing.push(candidate);
    }
    return missing;
  };
  let missing = await stat([...byStored.values()]);
  // A reply that says "report.md" for a file the run wrote as "out/report.md" means that file.
  for (const candidate of missing.filter(
    (entry) => entry.namedInReply && !entry.path.includes("/"),
  )) {
    const twin = [...byStored.values()].find(
      (other) =>
        other !== candidate &&
        other.writtenByRun &&
        path.posix.basename(other.stored) === candidate.path,
    );
    if (twin) {
      twin.namedInReply = true;
      byStored.delete(candidate.stored);
    }
  }
  missing = missing.filter((candidate) => byStored.has(candidate.stored));
  if (missing.length > 0) {
    // The same-step race (FORK.md 1.36): the command beside the reply may still be writing.
    await sleep(config.retryMs);
    count("retried");
    for (const candidate of await stat(missing)) {
      byStored.delete(candidate.stored);
      count("not_found");
    }
  }

  const already = await deps.prisma.artifact.findMany({
    where: { runId: run.id, spaceId: run.spaceId },
    select: { name: true, size: true },
  });
  const candidates = [...byStored.values()].filter((candidate) => {
    const base = path.posix.basename(candidate.stored);
    const attached = already.some((row) => row.name === base && row.size === candidate.size);
    if (attached) count("already_attached");
    if (candidate.size === 0) count("empty_file");
    return !attached && candidate.size > 0;
  });
  if (candidates.length === 0) {
    log({ "attach.attached": 0, "attach.linked": 0 });
    return;
  }

  const judged = await judgeDeliverables(replyText, candidates, config, options);
  const { stored, linked, overCount } = capDeliverables(judged.picked, {
    maxFiles: config.maxFiles,
    maxStoredBytes: config.maxStoredBytes,
  });
  if (overCount.length) reasons.over_count_cap = overCount.length;
  if (candidates.length > judged.picked.length)
    reasons.not_deliverable = candidates.length - judged.picked.length;

  const groupId = await conversationGroupId(ctx);
  const rows: Array<{ id: string; name: string; mimeType: string; size: number; linked: boolean }> =
    [];
  let linkedCount = 0;
  const save = async (candidate: Candidate, bytes: Uint8Array | undefined) => {
    const base = path.posix.basename(candidate.stored).slice(0, ARTIFACT_NAME_MAX_LENGTH);
    const mimeType = inferAttachmentMimeType(base) ?? libraryMimeType(base);
    const name = attachmentStoredName(base, mimeType);
    // A linked file keeps a short note as its stored bytes, so every path that handles an
    // artifact's blob (delete, export) works on it unchanged.
    const blob =
      bytes ??
      new TextEncoder().encode(
        `This file is kept on the agent's computer, not copied: ${candidate.stored} (${candidate.size} bytes).\n`,
      );
    const storedBlob = await deps.artifacts!.put(
      { name, mimeType: bytes ? mimeType : "text/plain", bytes: blob },
      { ...context, botId: ctx.bot.id },
    );
    const row = await withTransactionRetry(() =>
      withResolvedArtifactVersion(
        deps.prisma,
        { spaceId: run.spaceId, botId: ctx.bot.id, groupId, name },
        (tx, { rootArtifactId, version }) =>
          tx.artifact.create({
            data: {
              spaceId: run.spaceId,
              userId: run.userId,
              botId: ctx.bot.id,
              groupId,
              runId: run.id,
              name,
              mimeType,
              size: candidate.size,
              hash: bytes ? createHash("sha256").update(bytes).digest("hex") : "",
              storageKey: storedBlob.id,
              rootArtifactId,
              version,
              messageId: reply.message.id,
              sourcePath: candidate.stored.slice(0, 2_000),
              origin: "auto",
              linkOnly: !bytes,
            },
          }),
      ),
    ).catch(async (error) => {
      await deps.artifacts!.remove(storedBlob.id, context).catch(() => undefined);
      throw error;
    });
    rows.push({ ...row, linked: !bytes });
    if (!bytes) linkedCount += 1;
  };
  for (const candidate of stored) {
    try {
      const bytes = await readComputerFileWhole(deps.sandbox, computer, candidate.stored, context, {
        maxBytes: config.maxStoredBytes,
        chunkBytes: config.chunkBytes,
        size: candidate.size,
      });
      // Rule 6 of the deny rule: content that is a key or token, whatever the file is called.
      if (secretLookingContent(bytes)) {
        count("denied_secret_content");
        continue;
      }
      candidate.size = bytes.byteLength;
      await save(candidate, bytes);
    } catch (error) {
      if (error instanceof SandboxFileTooLargeError) {
        // Grew past the cap since it was listed: it is still shown, as a link.
        await save(candidate, undefined).catch(() => count("save_failed"));
      } else {
        count("read_failed");
        getLogger().warn("artifact.auto_attach_read_failed", { "run.id": run.id, error });
      }
    }
  }
  // Over the copy cap: never dropped. The row points at the file; the download streams it.
  for (const candidate of linked) {
    if (candidate.size > config.maxLinkedBytes) {
      count("over_link_cap");
      continue;
    }
    await save(candidate, undefined).catch(() => count("save_failed"));
  }

  if (rows.length > 0) {
    // A linked file is always a file chip: an image chip would load bytes that are not stored.
    const blocks = rows.map(
      (row): MessageBlock =>
        row.linked
          ? {
              kind: "file",
              artifactId: row.id,
              mimeType: row.mimeType,
              name: row.name,
              size: row.size,
            }
          : messageBlockForArtifact(row),
    );
    const seq = await appendBlocksToMessage(deps.prisma, run, reply.message.id, blocks);
    if (seq !== undefined)
      await deps.events
        .notify(run.threadId, seq)
        .catch((error) => getLogger().error("thread message realtime notification", error));
    await bestEffort(
      "artifacts space change signal",
      deps.events.publishSpaceChange?.(run.spaceId, "artifacts"),
    );
    // Integration 1129: the files name the tracked work the run carried, and the work lists them.
    await linkRunArtifactsToWork(deps.prisma, {
      runId: run.id,
      messageId: reply.message.id,
      artifactIds: rows.map((row) => row.id),
    }).catch((error) => getLogger().warn("work.files_link_failed", { error: String(error) }));
  }
  log({
    "attach.candidates": candidates.length,
    "attach.attached": rows.length - linkedCount,
    "attach.linked": linkedCount,
    "attach.judge": judged.verdict,
    "attach.judge_ms": judged.ms,
  });
}

async function conversationGroupId(ctx: RunContext): Promise<string | undefined> {
  const threadId = ctx.source.conversationThreadId;
  if (!threadId || threadId === ctx.thread.id) return ctx.thread.groupId ?? undefined;
  const conversation = await ctx.deps.prisma.thread.findFirst({
    where: { id: threadId, spaceId: ctx.run.spaceId },
    select: { groupId: true },
  });
  return conversation?.groupId ?? undefined;
}

/** Append file chips to a stored message and tell open clients; the new event's seq. */
export async function appendBlocksToMessage(
  prisma: RunContext["deps"]["prisma"],
  run: { spaceId: string; threadId: string; botId: string },
  messageId: string,
  blocks: MessageBlock[],
): Promise<number | undefined> {
  return prisma.$transaction(async (tx) => {
    const message = await tx.message.findFirst({
      where: { id: messageId, threadId: run.threadId },
      select: { id: true, blocks: true, botId: true },
    });
    if (!message || !Array.isArray(message.blocks)) return undefined;
    const stored = [...message.blocks, ...blocks] as Prisma.InputJsonArray;
    await tx.message.update({ where: { id: message.id }, data: { blocks: stored } });
    const event = await appendEventInTransaction(tx, {
      spaceId: run.spaceId,
      threadId: run.threadId,
      botId: message.botId ?? run.botId,
      type: "thread.message.updated",
      payload: {
        messageId: message.id,
        role: "bot",
        blocks: [...storedMessageBlocks(message), ...blocks],
      },
    });
    return event.seq;
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
}
