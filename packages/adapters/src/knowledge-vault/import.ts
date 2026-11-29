import { stat } from "node:fs/promises";
import path from "node:path";
import { splitFrontmatter } from "./markdown.js";
import { normalizeVaultPath, resolveInVault, VaultPathError } from "./paths.js";
import type { WriteContext } from "./write.js";
import { addToIndex, appendLog, conventionFolders, createNote, slugName } from "./write.js";

/**
 * A document turned into vault notes (fork 1.44): a parent note under Sources/ (or `folder`)
 * that links one note per section. Markdown is split at its main heading level; plain text into
 * parts at paragraph boundaries. There is no PDF or office text extractor in the repository, so
 * only UTF-8 text and markdown are taken: a PDF is refused with how to convert it first.
 */
export const IMPORT_MAX_BYTES = 2 * 1024 * 1024;
const MAX_SECTIONS = 60;
const PART_CHARS = 6_000;
const TEXT_SUFFIXES = /\.(md|markdown|mdown|txt|text|csv|tsv|log|rst|org|json|ya?ml|html?)$/i;

export const IMPORT_TYPES_NOTE =
  "Only text and markdown files are imported (there is no PDF/Word reader here); convert first, e.g. `pdftotext file.pdf file.txt` with shell, then import the .txt.";

interface Section {
  heading: string;
  text: string;
}

function markdownSections(body: string): Section[] {
  const lines = body.split("\n");
  let fenced = false;
  const levels: number[] = [];
  for (const line of lines) {
    if (/^[ \t]*(```|~~~)/.test(line)) fenced = !fenced;
    const match = fenced ? null : /^(#{1,3})[ \t]+\S/.exec(line);
    if (match?.[1]) levels.push(match[1].length);
  }
  // The level with more than one heading (a document title alone is not a section level).
  const level = [1, 2, 3].find((candidate) => levels.filter((l) => l === candidate).length > 1);
  if (!level) return [{ heading: "", text: body.trim() }];
  const sections: Section[] = [{ heading: "", text: "" }];
  fenced = false;
  const marker = new RegExp(`^#{${level}}[ \\t]+(.+?)[ \\t]*#*[ \\t]*$`);
  for (const line of lines) {
    if (/^[ \t]*(```|~~~)/.test(line)) fenced = !fenced;
    const match = fenced ? null : marker.exec(line);
    if (match?.[1]) {
      sections.push({ heading: match[1].trim(), text: "" });
      continue;
    }
    const current = sections.at(-1);
    if (current) current.text += `${line}\n`;
  }
  return sections
    .map((section) => ({ ...section, text: section.text.trim() }))
    .filter((section) => section.text || section.heading)
    .map((section, index) =>
      section.heading || index > 0 ? section : { heading: "Introduction", text: section.text },
    );
}

function textParts(body: string): Section[] {
  const parts: Section[] = [];
  let current = "";
  for (const paragraph of body.split(/\n{2,}/)) {
    if (current && current.length + paragraph.length > PART_CHARS) {
      parts.push({ heading: `Part ${parts.length + 1}`, text: current.trim() });
      current = "";
    }
    current += `${paragraph}\n\n`;
    while (current.length > PART_CHARS * 1.5) {
      parts.push({
        heading: `Part ${parts.length + 1}`,
        text: current.slice(0, PART_CHARS).trim(),
      });
      current = current.slice(PART_CHARS);
    }
  }
  if (current.trim()) parts.push({ heading: `Part ${parts.length + 1}`, text: current.trim() });
  return parts.length === 1 ? [{ heading: "", text: parts[0]?.text ?? "" }] : parts;
}

export interface ImportResult {
  parent: string;
  sections: string[];
  title: string;
}

/** Splits `text` (the file's content) into a parent note and one note per section. */
export async function importDocument(
  context: WriteContext,
  input: { fileName: string; bytes: Uint8Array; title?: string; folder?: string },
): Promise<ImportResult> {
  const fileName = path.posix.basename(input.fileName.replaceAll("\\", "/"));
  if (/\.(pdf|docx?|xlsx?|pptx?|odt|epub|rtf)$/i.test(fileName))
    throw new VaultPathError(IMPORT_TYPES_NOTE, "unsupported_type");
  if (input.bytes.byteLength > IMPORT_MAX_BYTES)
    throw new VaultPathError("The file is over 2 MB; split it first.", "too_large");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(input.bytes);
  } catch {
    throw new VaultPathError(
      `The file is not UTF-8 text. ${IMPORT_TYPES_NOTE}`,
      "unsupported_type",
    );
  }
  if (!TEXT_SUFFIXES.test(fileName) && text.includes("\0"))
    throw new VaultPathError(IMPORT_TYPES_NOTE, "unsupported_type");
  text = text.replace(/\r\n/g, "\n");
  const markdown = /\.(md|markdown|mdown)$/i.test(fileName);
  const { frontmatter, body } = markdown
    ? splitFrontmatter(text)
    : { frontmatter: {} as Record<string, unknown>, body: text };
  if (!body.trim()) throw new VaultPathError("The file is empty.", "empty");
  const title =
    input.title?.trim() ||
    (typeof frontmatter.title === "string" ? frontmatter.title.trim() : "") ||
    (markdown ? /^#[ \t]+(.+)$/m.exec(body)?.[1]?.trim() : undefined) ||
    fileName.replace(/\.[^.]+$/, "");
  const sections = (markdown ? markdownSections(body) : textParts(body)).slice(0, MAX_SECTIONS);
  const folder = (
    await conventionFolders(
      context.root,
      normalizeVaultPath(context.root, input.folder?.trim() || "Sources").split("/"),
    )
  ).join("/");
  const slug = slugName(title) || slugName(fileName) || "document";
  const parentPath = `${folder}/${slug}.md`;
  // Nothing is written when the parent or its section folder is already there.
  for (const target of [parentPath, `${folder}/${slug}`]) {
    const file = await resolveInVault(context.root, target, { write: true });
    const exists = await stat(file).then(
      () => true,
      () => false,
    );
    if (exists)
      throw new VaultPathError(
        `${target} already exists in the vault; import with another title, or read it with knowledge_read.`,
        "exists",
      );
  }
  const parentLink = parentPath.replace(/\.md$/, "");
  const sectionNames = sections.map((section, index) => {
    const label = section.heading || (sections.length === 1 ? "Text" : `Part ${index + 1}`);
    return {
      label,
      path: `${folder}/${slug}/${String(index + 1).padStart(2, "0")}-${slugName(label) || "part"}.md`,
    };
  });
  const written: string[] = [];
  for (const [index, section] of sections.entries()) {
    const name = sectionNames[index];
    if (!name) continue;
    const previous = sectionNames[index - 1];
    const next = sectionNames[index + 1];
    const nav = [
      `Part of [[${parentLink}|${title}]]`,
      previous ? `previous: [[${previous.path.replace(/\.md$/, "")}|${previous.label}]]` : "",
      next ? `next: [[${next.path.replace(/\.md$/, "")}|${next.label}]]` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    const created = await createNote(context, {
      path: name.path,
      title: `${title}: ${name.label}`,
      content: `# ${title}: ${name.label}\n\n${nav}\n\n${section.text}`,
      tags: ["source"],
      sources: [fileName],
      log: false,
      index: false,
    });
    written.push(created.path);
  }
  const list = sectionNames
    .map((name) => `- [[${name.path.replace(/\.md$/, "")}|${name.label}]]`)
    .join("\n");
  await createNote(context, {
    path: parentPath,
    title,
    content: `# ${title}\n\nImported from \`${fileName}\` on ${context.today} (${context.author}); ${sections.length} section${sections.length === 1 ? "" : "s"}.\n\n## Sections\n\n${list}`,
    tags: ["source"],
    sources: [fileName],
    log: false,
    index: false,
  });
  await appendLog(context, "import", title, [
    `Imported ${fileName} as ${parentPath} with ${written.length} section note(s) under ${folder}/${slug}/ (${context.author})`,
  ]);
  await addToIndex(context, parentPath, "summary", `imported source: ${title}`).catch(
    () => undefined,
  );
  return { parent: parentPath, sections: written, title };
}
