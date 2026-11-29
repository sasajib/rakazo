/**
 * Fork (FORK.md 1.47): the Files library and the folder browser, behind both the RPC procedures
 * (`files/*`) and the signed HTTP routes. Every read is scoped to one Space; a folder path is
 * rebuilt from clean segments and resolved by the same function the agent's own file tools use.
 */
import path from "node:path";
import type {
  AdapterContext,
  AgentHomeStore,
  ArtifactStore,
  ComputerRef,
  SandboxProvider,
} from "@rakazo/adapter-kit";
import { createAdapterContext, SandboxFileTooLargeError } from "@rakazo/adapter-kit";
import type { ArtifactsConfig } from "@rakazo/adapters";
import {
  ComputerFileUnavailableError,
  readComputerFileChunks,
  readComputerFileWhole,
  resolveBotWorkspacePath,
  statComputerFile,
  WorkspacePathError,
  wakeableComputerRef,
} from "@rakazo/adapters";
import type { FileLinks, FileTypeClass, FolderEntry, LibraryFile } from "@rakazo/contracts";
import {
  extensionsOfClass,
  fileExtension,
  filePreviewKind,
  fileTypeClass,
  libraryMimeType,
} from "@rakazo/contracts";
import { ClientError, secretLookingPath } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { HIDDEN_ARTIFACT_MIME_TYPES, IsolationError, parseComputerMode } from "@rakazo/db";
import type { FileLinkTarget } from "./file-links.js";
import { cleanFolderPath, FolderPathError, signFileLink } from "./file-links.js";

export interface FileServiceDeps {
  prisma: PrismaClient;
  artifacts: ArtifactStore;
  sandbox: SandboxProvider;
  home: AgentHomeStore;
  config: ArtifactsConfig;
  linkKey: Buffer;
}

type ArtifactRow = Prisma.ArtifactGetPayload<Record<string, never>>;
type Scope = { spaceId: string; userId: string };

export const FILE_VIEW_PATH = "/api/v1/files/view/";
export const FILE_RAW_PATH = "/api/v1/files/raw/";
export const FILE_PDF_PATH = "/api/v1/files/pdf/";
export const FILE_ASSET_PATH = "/api/v1/files/assets/";

export function toLibraryFile(row: ArtifactRow): LibraryFile {
  return {
    id: row.id,
    botId: row.botId,
    groupId: row.groupId,
    runId: row.runId,
    messageId: row.messageId,
    workItemId: row.workItemId,
    name: row.name,
    description: row.description,
    mimeType: row.mimeType,
    size: row.size,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    typeClass: fileTypeClass(row.name, row.mimeType),
    previewKind: filePreviewKind(row.name, row.mimeType),
    linkOnly: row.linkOnly,
    sourcePath: row.sourcePath,
    origin: row.origin,
  };
}

export function linksFor(
  deps: Pick<FileServiceDeps, "config" | "linkKey">,
  target: FileLinkTarget,
  now = Date.now(),
): FileLinks {
  const expiresAtMs = now + deps.config.linkTtlSeconds * 1000;
  const token = signFileLink(deps.linkKey, target, expiresAtMs);
  const origin = deps.config.previewOrigin ?? "";
  return {
    viewUrl: `${origin}${FILE_VIEW_PATH}${token}`,
    rawUrl: `${origin}${FILE_RAW_PATH}${token}`,
    downloadUrl: `${origin}${FILE_RAW_PATH}${token}?download=1`,
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

export interface LibraryFilters {
  botId?: string;
  groupId?: string;
  chatOnly?: boolean;
  workItemId?: string;
  typeClass?: FileTypeClass;
  from?: string;
  to?: string;
  madeByBots?: boolean;
  query?: string;
  cursor?: string;
  limit?: number;
}

function decodeCursor(cursor: string): { createdAt: Date; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
      c?: unknown;
      i?: unknown;
    };
    const createdAt = new Date(String(parsed.c));
    if (typeof parsed.i !== "string" || !parsed.i || Number.isNaN(createdAt.getTime()))
      throw new Error();
    return { createdAt, id: parsed.i };
  } catch {
    throw new ClientError("BAD_REQUEST", "Invalid files cursor");
  }
}

function classFilter(typeClass: FileTypeClass): Prisma.ArtifactWhereInput {
  const byName: Prisma.ArtifactWhereInput[] = extensionsOfClass(typeClass).map((extension) => ({
    name: { endsWith: `.${extension}`, mode: "insensitive" },
  }));
  const prefix = { image: "image/", video: "video/", audio: "audio/" }[typeClass as string];
  if (prefix) byName.push({ mimeType: { startsWith: prefix } });
  if (typeClass !== "other") return { OR: byName };
  // "other": nothing any class claims.
  const known = (
    [
      "document",
      "image",
      "video",
      "audio",
      "spreadsheet",
      "presentation",
      "web",
      "code",
      "archive",
    ] as const
  ).flatMap((value) => extensionsOfClass(value));
  return {
    NOT: [
      ...known.map((extension) => ({
        name: { endsWith: `.${extension}`, mode: "insensitive" as const },
      })),
      { mimeType: { startsWith: "image/" } },
      { mimeType: { startsWith: "video/" } },
      { mimeType: { startsWith: "audio/" } },
      { mimeType: { startsWith: "text/" } },
    ],
  };
}

/** Newest first. Every filter narrows; `spaceId` is always the caller's own. */
export async function listLibraryFiles(
  deps: Pick<FileServiceDeps, "prisma">,
  scope: Pick<Scope, "spaceId">,
  filters: LibraryFilters,
): Promise<{ items: LibraryFile[]; nextCursor: string | null }> {
  const take = Math.min(Math.max(filters.limit ?? 40, 1), 100);
  const and: Prisma.ArtifactWhereInput[] = [];
  if (filters.typeClass) and.push(classFilter(filters.typeClass));
  if (filters.madeByBots)
    and.push({ OR: [{ runId: { not: null } }, { meetingSessionId: { not: null } }] });
  if (filters.cursor) {
    const cursor = decodeCursor(filters.cursor);
    and.push({
      OR: [
        { createdAt: { lt: cursor.createdAt } },
        { createdAt: cursor.createdAt, id: { lt: cursor.id } },
      ],
    });
  }
  const query = filters.query?.trim();
  const rows = await deps.prisma.artifact.findMany({
    where: {
      spaceId: scope.spaceId,
      mimeType: { notIn: HIDDEN_ARTIFACT_MIME_TYPES },
      ...(filters.botId ? { botId: filters.botId } : {}),
      ...(filters.groupId
        ? { groupId: filters.groupId }
        : filters.chatOnly
          ? { groupId: null }
          : {}),
      ...(filters.workItemId ? { workItemId: filters.workItemId } : {}),
      ...(filters.from || filters.to
        ? {
            createdAt: {
              ...(filters.from ? { gte: new Date(filters.from) } : {}),
              ...(filters.to ? { lt: new Date(filters.to) } : {}),
            },
          }
        : {}),
      ...(query ? { name: { contains: query, mode: "insensitive" } } : {}),
      ...(and.length ? { AND: and } : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: take + 1,
  });
  const page = rows.slice(0, take);
  const last = page.at(-1);
  return {
    items: page.map(toLibraryFile),
    nextCursor:
      rows.length > take && last
        ? Buffer.from(
            JSON.stringify({ c: last.createdAt.toISOString(), i: last.id }),
            "utf8",
          ).toString("base64url")
        : null,
  };
}

export async function findLibraryFile(
  deps: Pick<FileServiceDeps, "prisma">,
  scope: Pick<Scope, "spaceId">,
  fileId: string,
): Promise<ArtifactRow> {
  const row = await deps.prisma.artifact.findFirst({
    where: { id: fileId, spaceId: scope.spaceId, mimeType: { notIn: HIDDEN_ARTIFACT_MIME_TYPES } },
  });
  if (!row) throw new IsolationError();
  return row;
}

type BotComputer = {
  id: string;
  computer: {
    id: string;
    state: string;
    providerRef: string | null;
    scope: string;
    homeKey: string;
    kind: string;
  } | null;
};

/** The stored path of a file below one of the two roots a person may browse. */
export function folderStoredPath(
  bot: { id: string; computer: { scope: string } },
  root: "home" | "shared",
  rawPath: string,
): { relative: string; stored: string } {
  let relative: string;
  try {
    relative = cleanFolderPath(rawPath);
  } catch (error) {
    if (error instanceof FolderPathError) throw new ClientError("BAD_REQUEST", error.message);
    throw error;
  }
  const mode = parseComputerMode(bot.computer.scope);
  try {
    const requested = root === "shared" ? path.posix.join("shared", relative) : relative || ".";
    const stored = resolveBotWorkspacePath(mode, bot.id, requested);
    // The resolver is the second check: what it returns must still sit under the root asked for.
    const base = resolveBotWorkspacePath(mode, bot.id, root === "shared" ? "shared" : ".");
    const normal = path.posix.normalize(stored);
    const normalBase = path.posix.normalize(base);
    if (normal !== normalBase && normalBase !== "." && !normal.startsWith(`${normalBase}/`)) {
      throw new ClientError("BAD_REQUEST", "That path leaves the folder.");
    }
    return { relative, stored };
  } catch (error) {
    if (error instanceof WorkspacePathError) throw new ClientError("BAD_REQUEST", error.message);
    throw error;
  }
}

const FOLDER_MAX_ENTRIES = 500;

export async function browseFolder(
  deps: Pick<FileServiceDeps, "prisma" | "sandbox" | "home">,
  scope: Scope,
  bot: BotComputer,
  root: "home" | "shared",
  rawPath: string,
) {
  if (!bot.computer) throw new IsolationError();
  const { relative, stored } = folderStoredPath(
    { id: bot.id, computer: bot.computer },
    root,
    rawPath,
  );
  const context = createAdapterContext(scope, bot.id, "files-browse");
  let listed: Awaited<ReturnType<SandboxProvider["listFiles"]>>;
  try {
    listed =
      bot.computer.state === "running" && bot.computer.providerRef
        ? await deps.sandbox.listFiles(
            await wakeableComputerRef(deps.prisma, bot.computer),
            stored,
            context,
          )
        : await deps.home.list(bot.computer.homeKey, stored, context);
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    ) {
      // A shared folder nobody has written to yet, or a folder removed since it was listed.
      if (!relative) listed = [];
      else throw new ClientError("NOT_FOUND", "folder not found");
    } else throw error;
  }
  const entries: FolderEntry[] = listed
    .map((entry) => {
      const name = path.posix.basename(entry.path.replace(/\\/g, "/"));
      const child = relative ? `${relative}/${name}` : name;
      return {
        name,
        path: child,
        kind: entry.kind,
        size: entry.size,
        typeClass: entry.kind === "dir" ? ("other" as const) : fileTypeClass(name),
        previewKind: entry.kind === "dir" ? "none" : filePreviewKind(name),
        locked: secretLookingPath(root === "shared" ? `shared/${child}` : child) !== undefined,
      };
    })
    .filter((entry) => entry.name && entry.name !== "." && entry.name !== "..")
    .sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1));
  const segments = relative ? relative.split("/") : [];
  return {
    root,
    path: relative,
    breadcrumb: segments.map((name, index) => ({
      name,
      path: segments.slice(0, index + 1).join("/"),
    })),
    entries: entries.slice(0, FOLDER_MAX_ENTRIES),
    truncated: entries.length > FOLDER_MAX_ENTRIES,
  };
}

/** What a link points at, resolved again at the moment it is used. */
export interface ResolvedFile {
  name: string;
  mimeType: string;
  size: number;
  /** Where the bytes are: artifact storage, or a path on a running computer. */
  source:
    | { kind: "store"; storageKey: string; contextBotId: string }
    | { kind: "computer"; computer: ComputerRef; stored: string; botId: string }
    | { kind: "home"; homeKey: string; stored: string; botId: string };
  artifact?: ArtifactRow;
}

async function botWithComputer(deps: Pick<FileServiceDeps, "prisma">, scope: Scope, botId: string) {
  const bot = await deps.prisma.bot.findFirst({
    where: { id: botId, spaceId: scope.spaceId },
    select: { id: true, computer: true },
  });
  if (!bot?.computer) throw new IsolationError();
  return bot as { id: string; computer: NonNullable<BotComputer["computer"]> };
}

export async function resolveLinkedFile(
  deps: Pick<FileServiceDeps, "prisma" | "sandbox" | "home">,
  target: FileLinkTarget,
): Promise<ResolvedFile> {
  const scope = { spaceId: target.spaceId, userId: target.userId };
  if (target.kind === "artifact") {
    const row = await findLibraryFile(deps, scope, target.artifactId);
    const base = { name: row.name, mimeType: row.mimeType, size: row.size, artifact: row };
    if (!row.linkOnly) {
      return {
        ...base,
        source: {
          kind: "store",
          storageKey: row.storageKey,
          contextBotId: row.botId ?? row.groupId ?? row.id,
        },
      };
    }
    // Too large to keep a copy: read from where the agent left it. The path was stored by the
    // server when the run ended; a client never supplied it.
    if (!row.botId || !row.sourcePath) throw new ClientError("NOT_FOUND", "file not found");
    const bot = await botWithComputer(deps, scope, row.botId);
    if (bot.computer.state !== "running" || !bot.computer.providerRef) {
      throw new ClientError(
        "CONFLICT",
        "This file is on the agent's computer, which is stopped. Start the computer first.",
      );
    }
    return {
      ...base,
      source: {
        kind: "computer",
        computer: await wakeableComputerRef(deps.prisma, bot.computer),
        stored: row.sourcePath,
        botId: bot.id,
      },
    };
  }
  const bot = await botWithComputer(deps, scope, target.botId);
  const { relative, stored } = folderStoredPath(bot, target.root, target.path);
  if (!relative) throw new ClientError("BAD_REQUEST", "That is a folder.");
  if (secretLookingPath(stored))
    throw new ClientError("FORBIDDEN", "This file looks like a credential and is not served.");
  const name = path.posix.basename(relative);
  const context = createAdapterContext(scope, bot.id, "files-link");
  if (bot.computer.state === "running" && bot.computer.providerRef) {
    const computer = await wakeableComputerRef(deps.prisma, bot.computer);
    const info = await statComputerFile(deps.sandbox, computer, stored, context);
    if (!info) throw new ClientError("NOT_FOUND", "file not found");
    return {
      name,
      mimeType: libraryMimeType(name),
      size: info.size,
      source: { kind: "computer", computer, stored, botId: bot.id },
    };
  }
  const listed = await deps.home
    .list(bot.computer.homeKey, path.posix.dirname(stored), context)
    .catch(() => []);
  const entry = listed.find(
    (candidate) => candidate.kind === "file" && path.posix.basename(candidate.path) === name,
  );
  if (!entry) throw new ClientError("NOT_FOUND", "file not found");
  return {
    name,
    mimeType: libraryMimeType(name),
    size: entry.size,
    source: { kind: "home", homeKey: bot.computer.homeKey, stored, botId: bot.id },
  };
}

function contextFor(
  target: FileLinkTarget,
  file: ResolvedFile,
  signal?: AbortSignal,
): AdapterContext {
  const botId = file.source.kind === "store" ? file.source.contextBotId : file.source.botId;
  const context = createAdapterContext(
    { spaceId: target.spaceId, userId: target.userId },
    botId,
    "files-read",
  );
  return signal ? { ...context, signal } : context;
}

/** A whole file in memory, refused over `maxBytes`. For rendering and conversion only. */
export async function readLinkedFile(
  deps: Pick<FileServiceDeps, "artifacts" | "sandbox" | "home" | "config">,
  target: FileLinkTarget,
  file: ResolvedFile,
  maxBytes: number,
): Promise<Uint8Array> {
  if (file.size > maxBytes) throw new SandboxFileTooLargeError(maxBytes);
  const context = contextFor(target, file);
  if (file.source.kind === "store") return deps.artifacts.get(file.source.storageKey, context);
  if (file.source.kind === "home") {
    // A stopped computer's saved home serves text only.
    const content = await deps.home.readFile(file.source.homeKey, file.source.stored, context, {
      maxBytes,
    });
    return new TextEncoder().encode(content);
  }
  return readComputerFileWhole(deps.sandbox, file.source.computer, file.source.stored, context, {
    maxBytes,
    chunkBytes: deps.config.chunkBytes,
    size: file.size,
  });
}

/**
 * The bytes `[start, end]` of a file as a stream. A stored artifact is one buffer (its size is
 * capped where it was stored); a file on a computer is read a piece at a time, so the memory
 * held for a download of any size is one piece.
 */
export async function streamLinkedFile(
  deps: Pick<FileServiceDeps, "artifacts" | "sandbox" | "home" | "config">,
  target: FileLinkTarget,
  file: ResolvedFile,
  range: { start: number; end: number },
  signal?: AbortSignal,
): Promise<ReadableStream<Uint8Array>> {
  const context = contextFor(target, file, signal);
  const length = range.end - range.start + 1;
  if (file.source.kind !== "computer") {
    const bytes = await readLinkedFile(deps, target, file, Math.max(file.size, 1));
    const slice = bytes.subarray(range.start, range.start + length);
    return new ReadableStream({
      start(controller) {
        controller.enqueue(slice);
        controller.close();
      },
    });
  }
  const { computer, stored } = file.source;
  const pieces = readComputerFileChunks(deps.sandbox, computer, stored, context, {
    size: file.size,
    offset: range.start,
    length,
    chunkBytes: deps.config.chunkBytes,
  });
  return new ReadableStream({
    async pull(controller) {
      try {
        const next = await pieces.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      } catch (error) {
        controller.error(
          error instanceof ComputerFileUnavailableError ? error : new Error("file read failed"),
        );
      }
    },
    async cancel() {
      await pieces.return(undefined);
    },
  });
}

const converted = new Map<string, Uint8Array>();
const CONVERTED_KEPT = 8;

/**
 * An office file as a PDF, through the converter service (Gotenberg's LibreOffice route).
 * Converted once per content: an artifact keeps the PDF in artifact storage (`previewKey`), a
 * browsed file in a small memory cache. Undefined when no converter is configured or it fails,
 * so the caller falls back to the text preview.
 */
export async function convertedPdf(
  deps: Pick<FileServiceDeps, "prisma" | "artifacts" | "sandbox" | "home" | "config">,
  target: FileLinkTarget,
  file: ResolvedFile,
  fetchImpl: typeof fetch = fetch,
): Promise<Uint8Array | undefined> {
  const { converterUrl } = deps.config;
  if (!converterUrl) return undefined;
  const context = contextFor(target, file);
  const row = file.artifact;
  if (row?.previewKey) {
    const cached = await deps.artifacts.get(row.previewKey, context).catch(() => undefined);
    if (cached) return cached;
  }
  const memoryKey = row
    ? undefined
    : `${target.kind === "path" ? `${target.botId}:${target.root}:${target.path}` : ""}:${file.size}`;
  if (memoryKey && converted.has(memoryKey)) return converted.get(memoryKey);
  const bytes = await readLinkedFile(deps, target, file, deps.config.maxPreviewBytes);
  const form = new FormData();
  const extension = fileExtension(file.name) || "bin";
  // The converter sees a fixed name: the display name is not trusted as a file name.
  form.append("files", new Blob([bytes as Uint8Array<ArrayBuffer>]), `document.${extension}`);
  let pdf: Uint8Array;
  try {
    const response = await fetchImpl(`${converterUrl}/forms/libreoffice/convert`, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(deps.config.converterTimeoutMs),
    });
    if (!response.ok) return undefined;
    pdf = new Uint8Array(await response.arrayBuffer());
  } catch {
    return undefined;
  }
  if (pdf.byteLength < 5 || new TextDecoder().decode(pdf.subarray(0, 5)) !== "%PDF-")
    return undefined;
  if (row) {
    const saved = await deps.artifacts
      .put({ name: `${row.name}.preview.pdf`, mimeType: "application/pdf", bytes: pdf }, context)
      .catch(() => undefined);
    if (saved) {
      const claimed = await deps.prisma.artifact.updateMany({
        where: { id: row.id, spaceId: row.spaceId, previewKey: null },
        data: { previewKey: saved.id },
      });
      // Another request converted it first: keep one copy.
      if (claimed.count === 0)
        await deps.artifacts.remove(saved.id, context).catch(() => undefined);
    }
  } else if (memoryKey) {
    if (converted.size >= CONVERTED_KEPT) {
      const oldest = converted.keys().next().value;
      if (oldest !== undefined) converted.delete(oldest);
    }
    converted.set(memoryKey, pdf);
  }
  return pdf;
}
