import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { getLogger } from "@rakazo/logging";
import type { Embedder } from "../memory-ledger/embeddings.js";
import type { KnowledgeConfig } from "./config.js";
import { knowledgeConfig } from "./config.js";
import { knowledgeEmbedder } from "./embed.js";
import { chunkEmbeddingText, chunkNote, noteEmbeddingText, parseNote, sha256 } from "./markdown.js";
import type { VaultFile } from "./paths.js";
import { scanVault, VAULT_NOTE_MAX_BYTES } from "./paths.js";
import type { ChunkInput, IndexedNoteRow, KnowledgeSql, KnowledgeStore } from "./store.js";
import { createKnowledgeStore, vectorLiteral } from "./store.js";

const logger = () => getLogger();

export interface NoteIndexOutcome {
  status: "unchanged" | "touched" | "indexed" | "error";
  chunks: number;
  embedded: number;
  reused: number;
  missing: number;
  /** False when the note was indexed without its note-level vector (retried next pass). */
  noteVector?: boolean;
  error?: string;
}

export interface IndexDeps {
  store: KnowledgeStore;
  root: string;
  config: Pick<KnowledgeConfig, "chunkChars">;
  embedder: Embedder | undefined;
  signal?: AbortSignal;
}

const sameTime = (a: Date, mtimeMs: number) => Math.floor(a.getTime()) === Math.floor(mtimeMs);

/** Index one note if it changed: by file time and size first, then by content hash. */
export async function indexNote(
  deps: IndexDeps,
  spaceId: string,
  file: VaultFile,
  existing: IndexedNoteRow | undefined,
): Promise<NoteIndexOutcome> {
  const none = { chunks: 0, embedded: 0, reused: 0, missing: 0 };
  // A note that failed for its content (too large, not text) is read again only once it changes.
  // A note still waiting for a chunk vector or for its note-level vector is not settled.
  const complete =
    existing &&
    existing.missingEmbeddings === 0 &&
    (existing.error !== null || existing.embeddingHash !== null);
  const settled = complete && existing.size === file.size;
  if (settled && sameTime(existing.mtime, file.mtimeMs))
    return { status: "unchanged", ...none, chunks: existing.chunkCount };
  const mtime = new Date(Math.floor(file.mtimeMs));
  const fail = async (error: string, hash = ""): Promise<NoteIndexOutcome> => {
    await deps.store.replaceNote(
      spaceId,
      {
        path: file.path,
        title: path.posix.basename(file.path, ".md"),
        tags: [],
        links: [],
        headings: [],
        size: file.size,
        mtime,
        contentHash: hash,
        error,
      },
      [],
    );
    return { status: "error", ...none, error };
  };
  if (file.size > VAULT_NOTE_MAX_BYTES)
    return fail(`The note is over ${VAULT_NOTE_MAX_BYTES / 1024 / 1024} MB and is not indexed.`);
  let bytes: Buffer;
  try {
    bytes = await readFile(path.join(deps.root, ...file.path.split("/")));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Deleted since the scan: the next pass removes it.
    if (code === "ENOENT") return { status: "unchanged", ...none };
    return fail(`Unreadable (${code ?? "error"}).`);
  }
  let content: string;
  try {
    content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return fail("The note is not UTF-8 text.");
  }
  const contentHash = sha256(content);
  if (existing && complete && !existing.error && existing.contentHash === contentHash) {
    await deps.store.touchNote(spaceId, file.path, mtime, file.size);
    return { status: "touched", ...none, chunks: existing.chunkCount };
  }
  const parsed = parseNote(file.path, content);
  const chunks = chunkNote(parsed.body, deps.config.chunkChars);
  const texts = chunks.map((chunk) => chunkEmbeddingText(parsed.title, chunk));
  const hashes = texts.map(sha256);
  const known = await deps.store.embeddingsByHash([...new Set(hashes)]);
  let embedded = 0;
  let reused = 0;
  const inputs: ChunkInput[] = await Promise.all(
    chunks.map(async (chunk, index) => {
      const hash = hashes[index] ?? "";
      const cached = known.get(hash);
      if (cached) {
        reused += 1;
        return { ...chunk, contentHash: hash, embedding: cached };
      }
      const vector = deps.embedder
        ? await deps.embedder.embed(texts[index] ?? "", deps.signal)
        : undefined;
      if (vector) embedded += 1;
      return { ...chunk, contentHash: hash, embedding: vector ? vectorLiteral(vector) : undefined };
    }),
  );
  const missing = inputs.filter((chunk) => !chunk.embedding).length;
  // The note as a whole, embedded once per text (reused by hash like a chunk). Without it the
  // note is still found through its chunks and words; the next pass tries again.
  const noteText = noteEmbeddingText(parsed.title, parsed.body);
  const noteHash = sha256(noteText);
  let noteEmbedding = (await deps.store.noteEmbeddingsByHash([noteHash])).get(noteHash);
  if (!noteEmbedding && deps.embedder) {
    const vector = await deps.embedder.embed(noteText, deps.signal);
    if (vector) noteEmbedding = vectorLiteral(vector);
  }
  await deps.store.replaceNote(
    spaceId,
    {
      path: file.path,
      title: parsed.title.slice(0, 300),
      tags: parsed.tags.slice(0, 50),
      links: parsed.links.slice(0, 200),
      headings: parsed.headings.slice(0, 200),
      size: file.size,
      mtime,
      contentHash,
      error: null,
      embedding: noteEmbedding,
      embeddingHash: noteHash,
    },
    inputs,
  );
  return {
    status: "indexed",
    chunks: inputs.length,
    embedded,
    reused,
    missing,
    noteVector: Boolean(noteEmbedding),
  };
}

export interface PassStats {
  spaceId: string;
  files: number;
  changed: number;
  removed: number;
  chunks: number;
  embedded: number;
  reused: number;
  missingEmbeddings: number;
  /** Notes indexed in this pass without their note-level vector. */
  missingNoteVectors: number;
  errors: string[];
  ms: number;
  skipped?: "lease_held";
}

/** One pass over the vault for one Space: changed notes re-indexed, deleted ones removed. */
export async function indexVaultForSpace(
  deps: IndexDeps & { holder: string; leaseMs: number },
  spaceId: string,
  files: VaultFile[],
): Promise<PassStats> {
  const started = Date.now();
  const stats: PassStats = {
    spaceId,
    files: files.length,
    changed: 0,
    removed: 0,
    chunks: 0,
    embedded: 0,
    reused: 0,
    missingEmbeddings: 0,
    missingNoteVectors: 0,
    errors: [],
    ms: 0,
  };
  if (!(await deps.store.claimPass(spaceId, deps.holder, deps.leaseMs))) {
    return { ...stats, skipped: "lease_held", ms: Date.now() - started };
  }
  let passError: string | null = null;
  try {
    const rows = new Map((await deps.store.listNotes(spaceId)).map((row) => [row.path, row]));
    for (const file of files) {
      if (deps.signal?.aborted) break;
      try {
        const outcome = await indexNote(deps, spaceId, file, rows.get(file.path));
        stats.chunks += outcome.chunks;
        stats.embedded += outcome.embedded;
        stats.reused += outcome.reused;
        stats.missingEmbeddings += outcome.missing;
        if (outcome.noteVector === false) stats.missingNoteVectors += 1;
        if (outcome.status === "indexed" || outcome.status === "error") stats.changed += 1;
        if (outcome.error) stats.errors.push(`${file.path}: ${outcome.error}`);
      } catch (error) {
        stats.errors.push(
          `${file.path}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (!deps.signal?.aborted) {
      const seen = new Set(files.map((file) => file.path));
      stats.removed = await deps.store.removeNotes(
        spaceId,
        [...rows.keys()].filter((notePath) => !seen.has(notePath)),
      );
    }
  } catch (error) {
    passError = error instanceof Error ? error.message : String(error);
    stats.errors.push(passError);
  } finally {
    stats.ms = Date.now() - started;
    await deps.store
      .finishPass(spaceId, deps.holder, {
        ms: stats.ms,
        filesSeen: stats.files,
        filesChanged: stats.changed,
        filesRemoved: stats.removed,
        chunks: stats.chunks,
        error: passError ?? (stats.errors.length ? `${stats.errors.length} note(s) failed` : null),
      })
      .catch(() => undefined);
  }
  return stats;
}

export interface KnowledgeIndexerDeps {
  prisma: KnowledgeSql & {
    space: { findMany(args: unknown): Promise<Array<{ id: string }>> };
  };
  config?: KnowledgeConfig;
  embedder?: Embedder;
  holder?: string;
  signal?: AbortSignal;
}

async function indexSpaces(deps: KnowledgeIndexerDeps, config: KnowledgeConfig): Promise<string[]> {
  if (config.spaces) return config.spaces;
  const spaces = await deps.prisma.space.findMany({
    where: { deletingAt: null },
    select: { id: true },
  });
  return spaces.map((space) => space.id);
}

/** One pass for every Space that gets the vault; logs `knowledge.index` per Space. */
export async function runKnowledgeIndexPass(deps: KnowledgeIndexerDeps): Promise<PassStats[]> {
  const config = deps.config ?? knowledgeConfig();
  if (!config.index || !config.path) return [];
  const root = config.path;
  const embedder = deps.embedder ?? knowledgeEmbedder(config)?.retrying;
  const store = createKnowledgeStore(deps.prisma);
  const holder = deps.holder ?? `worker-${process.pid}`;
  const spaces = await indexSpaces(deps, config);
  let files: VaultFile[];
  try {
    files = await scanVault(root);
  } catch (error) {
    const message = `The vault folder cannot be read: ${error instanceof Error ? error.message : String(error)}`;
    logger().warn("knowledge.index", { "knowledge.error": message, "knowledge.root": root });
    for (const spaceId of spaces) {
      if (await store.claimPass(spaceId, holder, 60_000).catch(() => false)) {
        await store
          .finishPass(spaceId, holder, {
            ms: 0,
            filesSeen: 0,
            filesChanged: 0,
            filesRemoved: 0,
            chunks: 0,
            error: message,
          })
          .catch(() => undefined);
      }
    }
    return [];
  }
  const results: PassStats[] = [];
  for (const spaceId of spaces) {
    if (deps.signal?.aborted) break;
    const stats = await indexVaultForSpace(
      {
        store,
        root,
        config,
        embedder,
        signal: deps.signal,
        holder,
        leaseMs: Math.max(10 * 60_000, config.intervalMs * 5),
      },
      spaceId,
      files,
    );
    results.push(stats);
    if (stats.skipped) continue;
    logger().info("knowledge.index", {
      "space.id": spaceId,
      "knowledge.files": stats.files,
      "knowledge.changed": stats.changed,
      "knowledge.removed": stats.removed,
      "knowledge.chunks": stats.chunks,
      "knowledge.embedded": stats.embedded,
      "knowledge.reused": stats.reused,
      "knowledge.missing_embeddings": stats.missingEmbeddings,
      "knowledge.missing_note_vectors": stats.missingNoteVectors,
      "knowledge.errors": stats.errors.length,
      "knowledge.error_list": stats.errors.slice(0, 5),
      "knowledge.ms": stats.ms,
    });
  }
  return results;
}

/**
 * The worker's index loop: a pass at start, then every KNOWLEDGE_VAULT_INDEX_INTERVAL_MS. A pass
 * never overlaps the next one, runs outside every run, and a failure is logged, never thrown.
 * Returns a stop function that waits for the pass in flight.
 */
export function startKnowledgeIndexer(deps: KnowledgeIndexerDeps): () => Promise<void> {
  const config = deps.config ?? knowledgeConfig();
  if (!config.index) return async () => undefined;
  const stopper = new AbortController();
  const signal = deps.signal ? AbortSignal.any([deps.signal, stopper.signal]) : stopper.signal;
  let timer: NodeJS.Timeout | undefined;
  let current: Promise<unknown> = Promise.resolve();
  const tick = () => {
    current = runKnowledgeIndexPass({ ...deps, config, signal })
      .catch((error) =>
        logger().warn("knowledge.index", {
          "knowledge.error": error instanceof Error ? error.message : String(error),
        }),
      )
      .finally(() => {
        if (!signal.aborted) timer = setTimeout(tick, config.intervalMs);
      });
  };
  // A moment after start, so the worker's own startup comes first.
  timer = setTimeout(tick, 5_000);
  timer.unref?.();
  return async () => {
    stopper.abort();
    if (timer) clearTimeout(timer);
    await current;
  };
}

/** Index one note now (after an agent wrote it), so the next search finds it. Never throws. */
export async function indexVaultNoteNow(
  prisma: KnowledgeSql,
  spaceId: string,
  relative: string,
  config = knowledgeConfig(),
  embedder?: Embedder,
): Promise<NoteIndexOutcome | undefined> {
  if (!config.index || !config.path) return undefined;
  try {
    const root = config.path;
    const info = await stat(path.join(root, ...relative.split("/")));
    const store = createKnowledgeStore(prisma);
    const existing = (await store.listNotes(spaceId)).find((row) => row.path === relative);
    return await indexNote(
      {
        store,
        root,
        config,
        embedder: embedder ?? knowledgeEmbedder(config)?.retrying,
      },
      spaceId,
      { path: relative, size: info.size, mtimeMs: info.mtimeMs },
      existing,
    );
  } catch (error) {
    logger().warn("knowledge.index_note_failed", {
      "space.id": spaceId,
      "knowledge.path": relative,
      "knowledge.error": error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}
