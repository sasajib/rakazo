/**
 * Fork (FORK.md 1.47, F5): the library is not empty on day one. Past replies that name files
 * which still exist on the agent's computer, and carry no attachment, get those files as
 * artifacts linked to the message. The same rules as the live path: paths found by shape, the
 * deny rule first, the copy cap (larger files are linked), nothing outside the two folders.
 * No judge here: only files a reply itself names are taken, which is the judge's safe default.
 */
import { createHash } from "node:crypto";
import path from "node:path";
import type { ComputerRef } from "@rakazo/adapter-kit";
import { createAdapterContext, SandboxFileTooLargeError } from "@rakazo/adapter-kit";
import {
  appendBlocksToMessage,
  readComputerFileWhole,
  resolveBotWorkspacePath,
  statComputerFile,
  wakeableComputerRef,
} from "@rakazo/adapters";
import type { MessageBlock } from "@rakazo/contracts";
import { ARTIFACT_NAME_MAX_LENGTH, libraryMimeType } from "@rakazo/contracts";
import {
  attachmentStoredName,
  ClientError,
  extractFilePaths,
  inferAttachmentMimeType,
  insideDependencyFolder,
  messageBlockForArtifact,
  secretLookingContent,
  secretLookingPath,
} from "@rakazo/core";
import { parseComputerMode, storedMessageBlocks, withResolvedArtifactVersion } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { FileServiceDeps } from "./file-service.js";

type Scope = { spaceId: string; userId: string };
const FILES_PER_REPLY = 6;

export async function backfillReplyFiles(
  deps: FileServiceDeps & { events?: { notify(threadId: string, seq: number): Promise<unknown> } },
  scope: Scope,
  input: { days: number; limit?: number; cursor?: string; apply?: boolean },
) {
  const apply = input.apply === true;
  const take = Math.min(Math.max(input.limit ?? 100, 1), 200);
  const since = new Date(Date.now() - input.days * 86_400_000);
  let before: { createdAt: Date; id: string } | undefined;
  if (input.cursor) {
    try {
      const parsed = JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8")) as {
        c: string;
        i: string;
      };
      before = { createdAt: new Date(parsed.c), id: String(parsed.i) };
      if (Number.isNaN(before.createdAt.getTime())) throw new Error();
    } catch {
      throw new ClientError("BAD_REQUEST", "Invalid backfill cursor");
    }
  }
  const messages = await deps.prisma.message.findMany({
    where: {
      role: "bot",
      botId: { not: null },
      thread: { spaceId: scope.spaceId },
      createdAt: { gte: since },
      ...(before
        ? {
            OR: [
              { createdAt: { lt: before.createdAt } },
              { createdAt: before.createdAt, id: { lt: before.id } },
            ],
          }
        : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: take + 1,
    select: {
      id: true,
      blocks: true,
      botId: true,
      runId: true,
      threadId: true,
      createdAt: true,
      thread: { select: { groupId: true } },
    },
  });
  const page = messages.slice(0, take);
  const reasons: Record<string, number> = {};
  const count = (reason: string) => {
    reasons[reason] = (reasons[reason] ?? 0) + 1;
  };
  type Computer = {
    ref: ComputerRef;
    mode: ReturnType<typeof parseComputerMode>;
    realRoot?: string;
  };
  const computers = new Map<string, Computer | null>();
  const computerOf = async (botId: string): Promise<Computer | null> => {
    if (computers.has(botId)) return computers.get(botId) ?? null;
    const bot = await deps.prisma.bot.findFirst({
      where: { id: botId, spaceId: scope.spaceId },
      select: { computer: true },
    });
    const row = bot?.computer;
    let found: Computer | null = null;
    if (row && row.state === "running" && row.providerRef) {
      const ref = await wakeableComputerRef(deps.prisma, row);
      const context = createAdapterContext(scope, botId, "files-backfill");
      // A host computer says where its home really is, so a path an agent printed with `pwd` maps back.
      const environment = await deps.sandbox.environment?.(ref, context).catch(() => undefined);
      found = { ref, mode: parseComputerMode(row.scope), realRoot: environment?.workspace };
    }
    computers.set(botId, found);
    return found;
  };

  const items: Array<{
    messageId: string;
    botId: string | null;
    createdAt: string;
    files: Array<{ name: string; size: number; linked: boolean }>;
  }> = [];
  let attached = 0;
  let linked = 0;
  for (const message of page) {
    const blocks = storedMessageBlocks(message);
    if (blocks.some((block) => block.kind === "file" || block.kind === "image")) {
      count("already_has_attachment");
      continue;
    }
    const text = blocks
      .flatMap((block) =>
        block.kind === "text" && typeof block.text === "string" ? [block.text] : [],
      )
      .join("\n");
    const named = extractFilePaths(text);
    if (named.length === 0 || !message.botId) continue;
    const botId = message.botId;
    const computer = await computerOf(botId);
    if (!computer) {
      count("computer_not_running");
      continue;
    }
    const context = createAdapterContext(scope, botId, "files-backfill");
    const existing = await deps.prisma.artifact.findMany({
      where: {
        spaceId: scope.spaceId,
        OR: [{ messageId: message.id }, ...(message.runId ? [{ runId: message.runId }] : [])],
      },
      select: { name: true },
    });
    const taken = new Set(existing.map((row) => row.name));
    const found: Array<{ stored: string; name: string; size: number }> = [];
    const seen = new Set<string>();
    for (const filePath of named) {
      if (found.length >= FILES_PER_REPLY) {
        count("over_count_cap");
        break;
      }
      let stored: string;
      try {
        stored = resolveBotWorkspacePath(computer.mode, botId, filePath, computer.realRoot);
      } catch {
        count("outside_workspace");
        continue;
      }
      if (seen.has(stored)) continue;
      seen.add(stored);
      if (secretLookingPath(stored)) {
        count("denied_secret_name");
        continue;
      }
      if (insideDependencyFolder(stored)) {
        count("dependency_folder");
        continue;
      }
      const info = await statComputerFile(deps.sandbox, computer.ref, stored, context);
      if (!info || info.size === 0) {
        count("not_found");
        continue;
      }
      const base = path.posix.basename(stored).slice(0, ARTIFACT_NAME_MAX_LENGTH);
      if (taken.has(base)) {
        count("already_attached");
        continue;
      }
      found.push({ stored, name: base, size: info.size });
    }
    if (found.length === 0) continue;
    const done: Array<{ name: string; size: number; linked: boolean }> = [];
    const newBlocks: MessageBlock[] = [];
    for (const file of found) {
      const overCap = file.size > deps.config.maxStoredBytes;
      if (overCap && file.size > deps.config.maxLinkedBytes) {
        count("over_link_cap");
        continue;
      }
      if (!apply) {
        done.push({ name: file.name, size: file.size, linked: overCap });
        continue;
      }
      let bytes: Uint8Array | undefined;
      if (!overCap) {
        try {
          bytes = await readComputerFileWhole(deps.sandbox, computer.ref, file.stored, context, {
            maxBytes: deps.config.maxStoredBytes,
            chunkBytes: deps.config.chunkBytes,
            size: file.size,
          });
        } catch (error) {
          if (!(error instanceof SandboxFileTooLargeError)) {
            count("read_failed");
            continue;
          }
        }
        if (bytes && secretLookingContent(bytes)) {
          count("denied_secret_content");
          continue;
        }
      }
      const mimeType = inferAttachmentMimeType(file.name) ?? libraryMimeType(file.name);
      const name = attachmentStoredName(file.name, mimeType);
      const blob =
        bytes ??
        new TextEncoder().encode(
          `This file is kept on the agent's computer, not copied: ${file.stored} (${file.size} bytes).\n`,
        );
      const storedBlob = await deps.artifacts.put(
        { name, mimeType: bytes ? mimeType : "text/plain", bytes: blob },
        context,
      );
      try {
        const row = await withResolvedArtifactVersion(
          deps.prisma,
          { spaceId: scope.spaceId, botId, groupId: message.thread.groupId ?? undefined, name },
          (tx, { rootArtifactId, version }) =>
            tx.artifact.create({
              data: {
                spaceId: scope.spaceId,
                userId: scope.userId,
                botId,
                groupId: message.thread.groupId,
                runId: message.runId,
                name,
                mimeType,
                size: bytes ? bytes.byteLength : file.size,
                hash: bytes ? createHash("sha256").update(bytes).digest("hex") : "",
                storageKey: storedBlob.id,
                rootArtifactId,
                version,
                messageId: message.id,
                sourcePath: file.stored.slice(0, 2_000),
                origin: "backfill",
                linkOnly: !bytes,
                // The library sorts by when the agent handed the file over, not by when it was backfilled.
                createdAt: message.createdAt,
              },
            }),
        );
        newBlocks.push(
          bytes
            ? messageBlockForArtifact(row)
            : {
                kind: "file",
                artifactId: row.id,
                mimeType: row.mimeType,
                name: row.name,
                size: row.size,
              },
        );
        done.push({ name, size: row.size, linked: !bytes });
        if (bytes) attached += 1;
        else linked += 1;
      } catch (error) {
        await deps.artifacts.remove(storedBlob.id, context).catch(() => undefined);
        count("save_failed");
        getLogger().warn("artifact.backfill_save_failed", { error });
      }
    }
    if (done.length === 0) continue;
    if (apply && newBlocks.length > 0) {
      const seq = await appendBlocksToMessage(
        deps.prisma,
        { spaceId: scope.spaceId, threadId: message.threadId, botId },
        message.id,
        newBlocks,
      );
      if (seq !== undefined)
        await deps.events?.notify(message.threadId, seq).catch(() => undefined);
    }
    items.push({
      messageId: message.id,
      botId,
      createdAt: message.createdAt.toISOString(),
      files: done,
    });
  }
  const last = page.at(-1);
  getLogger().info("artifact.backfilled", {
    "backfill.applied": apply,
    "backfill.scanned": page.length,
    "backfill.replies": items.length,
    "backfill.attached": attached,
    "backfill.linked": linked,
    "backfill.reasons": JSON.stringify(reasons),
  });
  return {
    applied: apply,
    scanned: page.length,
    replies: items.length,
    attached,
    linked,
    reasons,
    items,
    nextCursor:
      messages.length > take && last
        ? Buffer.from(
            JSON.stringify({ c: last.createdAt.toISOString(), i: last.id }),
            "utf8",
          ).toString("base64url")
        : null,
  };
}
