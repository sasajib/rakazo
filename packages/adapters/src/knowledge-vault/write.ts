import { constants } from "node:fs";
import { chmod, chown, mkdir, open, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { splitFrontmatter } from "./markdown.js";
import {
  NO_FOLLOW,
  normalizeVaultPath,
  resolveInVault,
  VAULT_META_FILES,
  VaultPathError,
} from "./paths.js";

/**
 * Writes to the vault (fork 1.44). Rules, from the vault's SCHEMA.md and the owner's word:
 * - create never overwrites (O_EXCL); append adds a dated section at the end (one O_APPEND write);
 *   nothing deletes or rewrites what someone else wrote. The only in-place change is the
 *   frontmatter `updated:` date, swapped for one of the same length (no truncation, no rename).
 * - file names lowercase-hyphen `.md`; an existing folder keeps its spelling; frontmatter added
 *   when the text has none; every action appended to log.md, every new page listed in index.md.
 * - raw/ (unmodified sources), SCHEMA.md, index.md and log.md are not written directly.
 * - writes of Rakazo's api and worker are serialized per file (`VaultLock`); appends from other
 *   writers (the owner's Hermes) still never lose text, because each append is one O_APPEND write.
 */

/** Runs `fn` while holding the lock for `key` (a vault path); see `createVaultLock`. */
export type VaultLock = <T>(key: string, fn: () => Promise<T>) => Promise<T>;

/** In-process lock per key; `outer` adds the cross-process one (a Postgres advisory lock). */
export function createVaultLock(outer?: VaultLock): VaultLock {
  const tails = new Map<string, Promise<unknown>>();
  return async (key, fn) => {
    const previous = tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => mine);
    tails.set(key, tail);
    await previous.catch(() => undefined);
    try {
      return outer ? await outer(key, fn) : await fn();
    } finally {
      release();
      if (tails.get(key) === tail) tails.delete(key);
    }
  };
}

/** A Postgres advisory lock held in a short transaction; api and worker share it. */
export function postgresVaultLock(prisma: {
  $transaction: (fn: (tx: never) => Promise<unknown>, options?: unknown) => Promise<unknown>;
}): VaultLock {
  return async (key, fn) =>
    (await prisma.$transaction(
      async (tx: { $queryRawUnsafe: (q: string, ...v: unknown[]) => Promise<unknown> }) => {
        await tx.$queryRawUnsafe(
          `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))::text AS "locked"`,
          `knowledge-vault:${key}`,
        );
        return fn();
      },
      { maxWait: 10_000, timeout: 30_000 },
    )) as Awaited<ReturnType<typeof fn>>;
}

export interface WriteContext {
  root: string;
  lock: VaultLock;
  /** Who writes, for the dated section and the log ("agent Researcher"). */
  author: string;
  /** YYYY-MM-DD in the owner's time zone. */
  today: string;
  /** The run that writes, when there is one: its appends to one note in a day share one log.md entry. */
  run?: string;
}

export const MANAGED_FILES = VAULT_META_FILES;
const NOTE_MAX_BYTES = 512 * 1024;

export function todayIn(timeZone: string | null | undefined, now = new Date()): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: timeZone || "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

/** lowercase-hyphen, letters of any script kept. */
export function slugName(name: string): string {
  return name
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\.md$/i, "")
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120);
}

/** The folder's type in the vault's frontmatter convention. */
export function noteTypeFor(relative: string): string {
  const top = relative.split("/")[0]?.toLowerCase() ?? "";
  if (top === "entities") return "entity";
  if (top === "concepts") return "concept";
  if (top === "comparisons") return "comparison";
  if (top === "queries") return "query";
  return "summary";
}

const yamlString = (value: string) => JSON.stringify(value);

export function frontmatterFor(input: {
  title: string;
  today: string;
  type: string;
  tags?: string[];
  sources?: string[];
}): string {
  const list = (items: string[] | undefined) =>
    `[${(items ?? []).map((item) => (/^[\w-]+$/.test(item) ? item : yamlString(item))).join(", ")}]`;
  return [
    "---",
    `title: ${yamlString(input.title)}`,
    `created: ${input.today}`,
    `updated: ${input.today}`,
    `type: ${input.type}`,
    `tags: ${list(input.tags)}`,
    `sources: ${list(input.sources)}`,
    "confidence: medium",
    "---",
    "",
  ].join("\n");
}

async function rootGroup(root: string): Promise<number | undefined> {
  try {
    return (await stat(root)).gid;
  } catch {
    return undefined;
  }
}

/** Notes 0664 and folders 02775 in the vault root's group, so the owner keeps editing them. */
async function shareWithOwner(target: string, root: string, folder: boolean) {
  const gid = await rootGroup(root);
  if (gid !== undefined) await chown(target, -1, gid).catch(() => undefined);
  await chmod(target, folder ? 0o2775 : 0o664).catch(() => undefined);
}

/** Missing folders on the way to `file`, created one by one inside the vault. */
async function ensureFolders(root: string, relative: string) {
  const parts = relative.split("/").slice(0, -1);
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    try {
      await mkdir(current);
      await shareWithOwner(current, root, true);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

/** Folder names as they already exist (any case); a new one keeps a plain name, else is slugged. */
export async function conventionFolders(root: string, parts: string[]): Promise<string[]> {
  const folders: string[] = [];
  let current = root;
  for (const part of parts) {
    let name = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} _-]*$/u.test(part)
      ? part
      : slugName(part) || part;
    try {
      const existing = (await readdir(current, { withFileTypes: true })).find(
        (entry) => entry.isDirectory() && entry.name.toLowerCase() === part.toLowerCase(),
      );
      if (existing) name = existing.name;
    } catch {
      // The folder does not exist yet; it is created with that name.
    }
    folders.push(name);
    current = path.join(current, name);
  }
  return folders;
}

/**
 * The vault path a new note gets: folders as they already exist (any case), the file name
 * lowercase-hyphen with `.md`.
 */
export async function conventionPath(root: string, input: string): Promise<string> {
  const relative = normalizeVaultPath(root, input);
  const parts = relative.split("/");
  const fileName = parts.pop() ?? "";
  if (/\.[a-z0-9]+$/i.test(fileName) && !/\.md$/i.test(fileName))
    throw new VaultPathError(
      "Only markdown notes (.md) are written to the vault.",
      "unsupported_type",
    );
  const slug = slugName(fileName);
  if (!slug) throw new VaultPathError("The note needs a name.");
  return [...(await conventionFolders(root, parts)), `${slug}.md`].join("/");
}

function refuseManaged(relative: string) {
  if (relative.split("/")[0]?.toLowerCase() === "raw")
    throw new VaultPathError(
      "raw/ holds sources that are never modified; write notes in another folder (knowledge_import files a document under Sources/).",
      "reserved",
    );
  if (!relative.includes("/") && MANAGED_FILES.has(relative.toLowerCase()))
    throw new VaultPathError(
      `${relative} is kept by the vault tools (every write logs to log.md and lists new notes in index.md).`,
      "reserved",
    );
}

/** One write of `text` at the end of the file (O_APPEND: never interleaves with another append). */
async function appendOnce(file: string, text: string) {
  const handle = await open(file, "a");
  try {
    await handle.write(text);
  } finally {
    await handle.close();
  }
}

/** Swaps the frontmatter `updated:` date in place when the new one has the same length. */
async function bumpUpdated(file: string, today: string) {
  const handle = await open(file, constants.O_RDWR | NO_FOLLOW);
  try {
    const head = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    const text = head.subarray(0, bytesRead).toString("utf8");
    const end = /^---\r?\n[\s\S]*?\r?\n---/.exec(text)?.[0].length;
    if (!end) return false;
    const match = /^updated:[ \t]*(\d{4}-\d{2}-\d{2})[ \t]*$/m.exec(text.slice(0, end));
    if (!match?.[1] || match[1] === today) return false;
    const offset = Buffer.byteLength(text.slice(0, match.index + match[0].indexOf(match[1])));
    await handle.write(Buffer.from(today), 0, today.length, offset);
    return true;
  } finally {
    await handle.close();
  }
}

/**
 * Appends of one run to one note on one day that already have their log.md entry (this process;
 * bounded). The log is "what was done", and seventeen one-line appends of a run are one action.
 */
const loggedAppends = new Set<string>();
const LOGGED_APPENDS_MAX = 2_000;

/** True the first time `context.run` appends to `relative` on `context.today`; always without a run. */
export function firstAppendOfRun(context: WriteContext, relative: string): boolean {
  if (!context.run) return true;
  const key = [context.root, context.run, context.today, relative].join("\u0000");
  if (loggedAppends.has(key)) return false;
  if (loggedAppends.size >= LOGGED_APPENDS_MAX) {
    const oldest = loggedAppends.values().next().value;
    if (oldest !== undefined) loggedAppends.delete(oldest);
  }
  loggedAppends.add(key);
  return true;
}

/** Appends one entry to log.md (`## [YYYY-MM-DD] action | subject` + bullet lines). */
export async function appendLog(
  context: WriteContext,
  action: string,
  subject: string,
  lines: string[],
) {
  const log = await resolveInVault(context.root, "log.md", { write: true });
  const entry = `\n## [${context.today}] ${action} | ${subject.replace(/\s+/g, " ").slice(0, 120)}\n${lines
    .map((line) => `- ${line.replace(/\s+/g, " ")}`)
    .join("\n")}\n`;
  await context.lock("log.md", async () => {
    let created = false;
    try {
      await stat(log);
    } catch {
      created = true;
    }
    await appendOnce(log, created ? `# Wiki Log\n${entry}` : entry);
    if (created) await shareWithOwner(log, context.root, false);
  });
}

const INDEX_SECTIONS: Record<string, string> = {
  entity: "Entities",
  concept: "Concepts",
  comparison: "Comparisons",
  query: "Queries",
};

/**
 * How the vault's own index lines name a note: "bare" (`[[name]]`, Obsidian's short form) when
 * most list lines link without a folder, "path" (`[[folder/name]]`) when most carry one, undefined
 * when the index has no such line yet. Only list items that start with a wikilink count.
 */
export function indexLinkStyle(index: string): "bare" | "path" | undefined {
  let bare = 0;
  let withFolder = 0;
  for (const match of index.matchAll(/^[ \t]*[-*+][ \t]+\[\[([^\]|#]+)/gm)) {
    if (match[1]?.includes("/")) withFolder += 1;
    else bare += 1;
  }
  if (!bare && !withFolder) return undefined;
  return bare > withFolder ? "bare" : "path";
}

/**
 * A count the index keeps of its pages ("Total pages: 11", "Total notes = 4") in the lines above
 * its first section, raised by `added`. Only the number changes; without such a header, nothing.
 */
export function bumpIndexCount(index: string, added = 1): string {
  const firstSection = /^## /m.exec(index)?.index ?? index.length;
  const head = index.slice(0, firstSection);
  const match = /\b(total[ \t]+(?:pages|notes|entries|files)[ \t]*[:=][ \t]*)(\d+)/i.exec(head);
  if (!match?.[1] || !match[2]) return index;
  const at = match.index + match[1].length;
  return `${index.slice(0, at)}${Number(match[2]) + added}${index.slice(at + match[2].length)}`;
}

/**
 * Lists a new note in index.md: under its type's section when there is one, else as a last line;
 * the link written the way the index's own lines are (`indexLinkStyle`; `[[folder/name]]` when it
 * has none, or when the short name is already taken by another line), and a page count in the
 * header raised by one. Nothing else in the file changes. The file is re-written only if nobody
 * changed it since it was read; else the line is appended (one O_APPEND write, count left alone).
 */
export async function addToIndex(
  context: WriteContext,
  relative: string,
  type: string,
  summary: string,
) {
  const index = await resolveInVault(context.root, "index.md", { write: true });
  const name = relative.replace(/\.md$/i, "");
  const short = name.split("/").pop() ?? name;
  await context.lock("index.md", async () => {
    let before: string;
    try {
      before = await readFile(index, "utf8");
    } catch {
      return;
    }
    const linked = (target: string) =>
      new RegExp(
        `\\[\\[${target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:[|#][^\\]]*)?\\]\\]`,
      ).test(before);
    if (linked(name)) return;
    // The short form names this note only while no other line uses it.
    const link = indexLinkStyle(before) === "bare" && !linked(short) ? short : name;
    const line = `- [[${link}]] - ${summary.replace(/\s+/g, " ").slice(0, 160)}`;
    const section = INDEX_SECTIONS[type];
    const heading = section ? new RegExp(`^## ${section}[ \\t]*$`, "m").exec(before) : null;
    const counted = bumpIndexCount(before);
    if (!heading && counted === before) {
      await appendOnce(index, `${before.endsWith("\n") ? "" : "\n"}${line}\n`);
      return;
    }
    let updated: string;
    if (heading) {
      // The end of that section: the next heading, or the end of the file.
      const after = heading.index + heading[0].length;
      const next = /^#{1,2} /m.exec(before.slice(after));
      let at = next ? after + next.index : before.length;
      while (at > after && before[at - 1] === "\n") at -= 1;
      updated = bumpIndexCount(`${before.slice(0, at)}\n${line}${before.slice(at)}`);
    } else updated = `${counted}${counted.endsWith("\n") ? "" : "\n"}${line}\n`;
    // Re-read right before the write: a change by someone else wins and the line is appended.
    if ((await readFile(index, "utf8")) !== before) {
      await appendOnce(index, `\n${line}\n`);
      return;
    }
    const handle = await open(index, "r+");
    try {
      await handle.write(updated, 0, "utf8");
      await handle.truncate(Buffer.byteLength(updated));
    } finally {
      await handle.close();
    }
  });
}

export interface CreateResult {
  path: string;
  title: string;
  type: string;
  notes: string[];
}

/** A new note; refuses to touch one that exists. */
export async function createNote(
  context: WriteContext,
  input: {
    path: string;
    content: string;
    title?: string;
    tags?: string[];
    sources?: string[];
    log?: boolean;
    index?: boolean;
    summary?: string;
  },
): Promise<CreateResult> {
  const relative = await conventionPath(context.root, input.path);
  refuseManaged(relative);
  const file = await resolveInVault(context.root, relative, { write: true });
  const body = input.content.replace(/\r\n/g, "\n").trim();
  if (!body) throw new VaultPathError("The note needs content.", "empty");
  if (Buffer.byteLength(body) > NOTE_MAX_BYTES)
    throw new VaultPathError("The note is over 512 KB; split it into linked notes.", "too_large");
  const { frontmatter, raw } = splitFrontmatter(body);
  const heading = /^#[ \t]+(.+)$/m.exec(body)?.[1]?.trim();
  const title =
    input.title?.trim() ||
    (typeof frontmatter.title === "string" ? frontmatter.title : "") ||
    heading ||
    // The name as the agent wrote it ("Supplier Payments.md"), not the slug it is saved under.
    path.posix
      .basename(input.path.replaceAll("\\", "/"))
      .replace(/\.md$/i, "")
      .replaceAll("-", " ")
      .trim();
  const type =
    typeof frontmatter.type === "string" && frontmatter.type
      ? frontmatter.type
      : noteTypeFor(relative);
  const text = raw
    ? `${body}\n`
    : `${frontmatterFor({ title, today: context.today, type, tags: input.tags, sources: input.sources })}\n${heading ? "" : `# ${title}\n\n`}${body}\n`;
  const notes: string[] = [];
  if (relative !== input.path.trim().replace(/^\/+/, ""))
    notes.push(`Saved as ${relative} (the vault names notes lowercase-hyphen).`);
  const links = text.match(/\[\[[^\]]+\]\]/g)?.length ?? 0;
  if (links < 2)
    notes.push(
      `The note has ${links} [[wikilink]]${links === 1 ? "" : "s"}; the vault asks for at least 2 (append a "Related:" line).`,
    );
  await context.lock(relative, async () => {
    await ensureFolders(context.root, relative);
    // Re-checked after the folders exist: a symlinked folder created meanwhile is still refused.
    await resolveInVault(context.root, relative, { write: true });
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(
        file,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW,
        0o664,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        throw new VaultPathError(
          `${relative} already exists; read it with knowledge_read and add to it with mode "append".`,
          "exists",
        );
      throw error;
    }
    try {
      await handle.write(text);
    } finally {
      await handle.close();
    }
    await shareWithOwner(file, context.root, false);
  });
  if (input.log !== false)
    await appendLog(context, "create", title, [`Created ${relative} (${context.author})`]);
  if (input.index !== false)
    await addToIndex(context, relative, type, input.summary ?? title).catch(() => undefined);
  return { path: relative, title, type, notes };
}

/** A dated section at the end of an existing note, and its `updated:` date bumped. */
export async function appendToNote(
  context: WriteContext,
  input: { path: string; content: string },
): Promise<{ path: string; heading: string }> {
  let relative = normalizeVaultPath(context.root, input.path);
  if (!/\.md$/i.test(relative)) relative = `${relative}.md`;
  refuseManaged(relative);
  const file = await resolveInVault(context.root, relative, { write: true });
  const body = input.content.replace(/\r\n/g, "\n").trim();
  if (!body) throw new VaultPathError("Nothing to append.", "empty");
  if (Buffer.byteLength(body) > NOTE_MAX_BYTES)
    throw new VaultPathError(
      "The section is over 512 KB; split it into linked notes.",
      "too_large",
    );
  const heading = `## ${context.today} (${context.author})`;
  await context.lock(relative, async () => {
    let size: number;
    try {
      const info = await stat(file);
      if (!info.isFile()) throw new VaultPathError(`${relative} is not a note.`, "not_found");
      size = info.size;
    } catch (error) {
      if (error instanceof VaultPathError) throw error;
      throw new VaultPathError(
        `${relative} does not exist; create it with mode "create" (knowledge_search finds the right note).`,
        "not_found",
      );
    }
    // Opened without following a symlink: a link swapped in after the check is refused.
    const handle = await open(file, constants.O_WRONLY | constants.O_APPEND | NO_FOLLOW);
    try {
      const lead = size === 0 ? "" : "\n\n";
      await handle.write(`${lead}${heading}\n\n${body}\n`);
    } finally {
      await handle.close();
    }
    await bumpUpdated(file, context.today).catch(() => false);
  });
  // One log.md entry per run, note and day: later appends of the same run add nothing to the log.
  if (firstAppendOfRun(context, relative))
    await appendLog(context, "append", relative, [
      `Added a section to ${relative} (${context.author})`,
    ]);
  return { path: relative, heading: heading.replace(/^## /, "") };
}
