import { createHash } from "node:crypto";
import { parse as parseYaml } from "yaml";

/** What the index keeps of one note. */
export interface ParsedNote {
  title: string;
  tags: string[];
  links: string[];
  headings: string[];
  frontmatter: Record<string, unknown>;
  /** The note without its frontmatter. */
  body: string;
}

export interface NoteChunk {
  position: number;
  /** Heading path, e.g. "Setup > Ports"; "" for text before the first heading. */
  heading: string;
  text: string;
}

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const HEADING = /^(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/;
const FENCE = /^[ \t]*(```|~~~)/;
const WIKILINK = /\[\[([^\]|#\n]+)(?:#[^\]|\n]*)?(?:\|[^\]\n]*)?\]\]/g;
const INLINE_TAG = /(?:^|\s)#([A-Za-z][\w/-]{1,60})/g;

/** Frontmatter as an object (empty when absent or unreadable) and the rest of the note. */
export function splitFrontmatter(markdown: string): {
  frontmatter: Record<string, unknown>;
  raw: string;
  body: string;
} {
  const match = FRONTMATTER.exec(markdown);
  if (!match) return { frontmatter: {}, raw: "", body: markdown };
  let frontmatter: Record<string, unknown> = {};
  try {
    const value = parseYaml(match[1] ?? "");
    if (value && typeof value === "object" && !Array.isArray(value))
      frontmatter = value as Record<string, unknown>;
  } catch {
    // An unreadable header is still kept out of the body.
  }
  return { frontmatter, raw: match[0], body: markdown.slice(match[0].length) };
}

const stringList = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
    : typeof value === "string" && value.trim()
      ? value
          .split(/[,\s]+/)
          .map((item) => item.replace(/^#/, ""))
          .filter(Boolean)
      : [];

/** The note's name without folders and suffix. */
export function noteName(path: string): string {
  return (path.split("/").pop() ?? path).replace(/\.md$/i, "");
}

/** Lines outside fenced code blocks, with a flag for each. */
function proseLines(body: string): Array<{ line: string; code: boolean }> {
  let fenced = false;
  return body.split(/\r?\n/).map((line) => {
    if (FENCE.test(line)) {
      fenced = !fenced;
      return { line, code: true };
    }
    return { line, code: fenced };
  });
}

export function parseNote(path: string, markdown: string): ParsedNote {
  const { frontmatter, body } = splitFrontmatter(markdown);
  const lines = proseLines(body);
  const headings: string[] = [];
  const tags = new Set(stringList(frontmatter.tags).map((tag) => tag.toLowerCase()));
  for (const { line, code } of lines) {
    if (code) continue;
    const heading = HEADING.exec(line);
    if (heading?.[2]) headings.push(heading[2].trim());
    else for (const tag of line.matchAll(INLINE_TAG)) if (tag[1]) tags.add(tag[1].toLowerCase());
  }
  const prose = lines
    .filter(({ code }) => !code)
    .map(({ line }) => line)
    .join("\n");
  const links = [
    ...new Set([...prose.matchAll(WIKILINK)].map((link) => (link[1] ?? "").trim()).filter(Boolean)),
  ];
  const fmTitle = typeof frontmatter.title === "string" ? frontmatter.title.trim() : "";
  const firstH1 = lines.find(({ line, code }) => !code && /^#[ \t]+/.test(line));
  const title =
    fmTitle || (firstH1 ? firstH1.line.replace(/^#[ \t]+/, "").trim() : "") || noteName(path);
  return { title, tags: [...tags], links, headings, frontmatter, body };
}

/** Cuts a long section at paragraph, then line, then character boundaries. */
function splitLong(text: string, cap: number): string[] {
  if (text.length <= cap) return [text];
  const parts: string[] = [];
  let current = "";
  const push = () => {
    if (current.trim()) parts.push(current.trim());
    current = "";
  };
  for (const paragraph of text.split(/\n{2,}/)) {
    const pieces =
      paragraph.length <= cap
        ? [paragraph]
        : paragraph.split("\n").flatMap((line) => {
            const cut: string[] = [];
            for (let at = 0; at < line.length; at += cap) cut.push(line.slice(at, at + cap));
            return cut.length ? cut : [""];
          });
    for (const piece of pieces) {
      if (current && current.length + piece.length + 2 > cap) push();
      current = current ? `${current}\n\n${piece}` : piece;
    }
  }
  push();
  return parts;
}

/**
 * The note's sections by markdown heading, each at most `cap` characters. A section's heading is
 * the path of headings above it ("Setup > Ports"), so a chunk read alone still says where it sits.
 * Sections with no text of their own (a heading straight followed by a sub-heading) are dropped.
 */
export function chunkNote(body: string, cap: number): NoteChunk[] {
  const stack: Array<{ level: number; text: string }> = [];
  const sections: Array<{ heading: string; lines: string[] }> = [{ heading: "", lines: [] }];
  for (const { line, code } of proseLines(body)) {
    const heading = code ? null : HEADING.exec(line);
    if (heading?.[1] && heading[2]) {
      const level = heading[1].length;
      while (stack.length && (stack.at(-1)?.level ?? 0) >= level) stack.pop();
      stack.push({ level, text: heading[2].trim() });
      sections.push({ heading: stack.map((item) => item.text).join(" > "), lines: [] });
      continue;
    }
    sections.at(-1)?.lines.push(line);
  }
  const chunks: NoteChunk[] = [];
  for (const section of sections) {
    const text = section.lines.join("\n").trim();
    if (!text) continue;
    for (const part of splitLong(text, cap)) {
      chunks.push({ position: chunks.length, heading: section.heading, text: part });
    }
  }
  return chunks;
}

/** The text a chunk is embedded as: where it sits, then what it says. */
export function chunkEmbeddingText(title: string, chunk: Pick<NoteChunk, "heading" | "text">) {
  return `${title}${chunk.heading ? ` — ${chunk.heading}` : ""}\n\n${chunk.text}`;
}

/**
 * The text a note is embedded as a whole: its title and its opening (headings kept as words, code
 * left out), so the vector says what the note is about rather than what one section says.
 */
export function noteEmbeddingText(title: string, body: string, maxChars = 800): string {
  const prose = proseLines(body)
    .filter(({ code }) => !code)
    .map(({ line }) => line.replace(/^#{1,6}[ \t]+/, "").trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ");
  return `${title}\n\n${prose.slice(0, maxChars)}`.trim();
}
