import { readFile, stat } from "node:fs/promises";
import { parseNote, splitFrontmatter } from "./markdown.js";
import {
  normalizeVaultPath,
  resolveInVault,
  VAULT_NOTE_MAX_BYTES,
  VaultPathError,
} from "./paths.js";

export interface ReadResult {
  path: string;
  title: string;
  /** The section asked for (heading text), when one was. */
  heading?: string;
  content: string;
  frontmatter: Record<string, unknown>;
  headings: string[];
  links: string[];
  truncated?: string;
}

const HEADING = /^(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/;

/** The lines of the section under `heading` (case-insensitive; its sub-sections included). */
function sectionOf(body: string, heading: string): string | undefined {
  const wanted = heading
    .replace(/^#+\s*/, "")
    .trim()
    .toLowerCase();
  const lines = body.split("\n");
  let fenced = false;
  let start = -1;
  let level = 0;
  for (const [index, line] of lines.entries()) {
    if (/^[ \t]*(```|~~~)/.test(line)) fenced = !fenced;
    const match = fenced ? null : HEADING.exec(line);
    if (!match?.[1] || !match[2]) continue;
    if (start >= 0 && match[1].length <= level) return lines.slice(start, index).join("\n").trim();
    if (start < 0 && match[2].trim().toLowerCase() === wanted) {
      start = index;
      level = match[1].length;
    }
  }
  return start >= 0 ? lines.slice(start).join("\n").trim() : undefined;
}

/** A note of the vault, whole or one section, cut to `maxChars` with a note saying so. */
export async function readNote(
  root: string,
  input: { path: string; heading?: string },
  maxChars: number,
): Promise<ReadResult> {
  let relative = normalizeVaultPath(root, input.path);
  if (!/\.md$/i.test(relative)) relative = `${relative}.md`;
  const file = await resolveInVault(root, relative);
  let size: number;
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new VaultPathError(`${relative} is not a note.`, "not_found");
    size = info.size;
  } catch (error) {
    if (error instanceof VaultPathError) throw error;
    throw new VaultPathError(
      `${relative} is not in the vault; knowledge_search finds notes.`,
      "not_found",
    );
  }
  if (size > VAULT_NOTE_MAX_BYTES)
    throw new VaultPathError(`${relative} is over 2 MB.`, "too_large");
  const text = await readFile(file, "utf8");
  const note = parseNote(relative, text);
  const { body } = splitFrontmatter(text);
  let content = body.trim();
  if (input.heading?.trim()) {
    const section = sectionOf(body, input.heading);
    if (section === undefined)
      throw new VaultPathError(
        `No heading "${input.heading}" in ${relative}; its headings: ${note.headings.slice(0, 40).join(" | ") || "none"}.`,
        "not_found",
      );
    content = section;
  }
  const result: ReadResult = {
    path: relative,
    title: note.title,
    ...(input.heading?.trim() ? { heading: input.heading.trim() } : {}),
    content,
    frontmatter: note.frontmatter,
    headings: note.headings.slice(0, 60),
    links: note.links.slice(0, 60),
  };
  if (content.length > maxChars) {
    result.content = content.slice(0, maxChars);
    result.truncated = `Showing ${maxChars} of ${content.length} characters; read one section with heading (see headings).`;
  }
  return result;
}
