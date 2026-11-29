/**
 * Fork (FORK.md 1.47): the Files library. One list over every file an agent produced for the
 * person (artifacts), plus a read-only browser over each agent's folder and the shared folder.
 */
import { oc } from "@orpc/contract";
import * as z from "zod";
import { Id } from "../ids.js";

export const FILE_TYPE_CLASSES = [
  "document",
  "image",
  "video",
  "audio",
  "spreadsheet",
  "presentation",
  "web",
  "code",
  "archive",
  "other",
] as const;
export type FileTypeClass = (typeof FILE_TYPE_CLASSES)[number];

/** How the server preview shows a file; "none" means download only. */
export type FilePreviewKind =
  | "markdown"
  | "text"
  | "pdf"
  | "office"
  | "table"
  | "html"
  | "svg"
  | "image"
  | "audio"
  | "video"
  | "none";

const EXTENSION_KIND: Record<string, FilePreviewKind> = {};
const EXTENSION_CLASS: Record<string, FileTypeClass> = {};
const EXTENSION_MIME: Record<string, string> = {};
function register(
  kind: FilePreviewKind,
  typeClass: FileTypeClass,
  entries: Record<string, string>,
): void {
  for (const [extension, mime] of Object.entries(entries)) {
    EXTENSION_KIND[extension] = kind;
    EXTENSION_CLASS[extension] = typeClass;
    EXTENSION_MIME[extension] = mime;
  }
}
register("markdown", "document", { md: "text/markdown", markdown: "text/markdown" });
register("text", "document", { txt: "text/plain", text: "text/plain", log: "text/plain" });
register("pdf", "document", { pdf: "application/pdf" });
register("office", "document", {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  odt: "application/vnd.oasis.opendocument.text",
  rtf: "application/rtf",
});
register("office", "presentation", {
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odp: "application/vnd.oasis.opendocument.presentation",
});
register("table", "spreadsheet", {
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
});
register("office", "spreadsheet", { ods: "application/vnd.oasis.opendocument.spreadsheet" });
register("html", "web", { html: "text/html", htm: "text/html" });
register("svg", "image", { svg: "image/svg+xml" });
register("image", "image", {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
});
register("none", "image", { heic: "image/heic", heif: "image/heif" });
register("video", "video", { mp4: "video/mp4", webm: "video/webm", m4v: "video/mp4" });
register("none", "video", { mov: "video/quicktime", "3gp": "video/3gpp", mkv: "video/x-matroska" });
register("audio", "audio", {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
});
register("text", "code", {
  json: "application/json",
  jsonl: "application/x-ndjson",
  yaml: "application/yaml",
  yml: "application/yaml",
  xml: "application/xml",
  toml: "text/x-toml",
  css: "text/css",
  js: "text/javascript",
  mjs: "text/javascript",
  ts: "text/x-typescript",
  tsx: "text/x-typescript",
  jsx: "text/javascript",
  py: "text/x-python",
  sh: "application/x-sh",
  sql: "application/sql",
  go: "text/x-go",
  rs: "text/x-rust",
  java: "text/x-java",
  rb: "text/x-ruby",
  php: "text/x-php",
  c: "text/x-c",
  h: "text/x-c",
  cpp: "text/x-c++",
  srt: "text/plain",
  vtt: "text/vtt",
  ini: "text/plain",
  conf: "text/plain",
});
register("none", "archive", {
  zip: "application/zip",
  rar: "application/vnd.rar",
  "7z": "application/x-7z-compressed",
  tar: "application/x-tar",
  gz: "application/gzip",
  tgz: "application/gzip",
});

export function fileExtension(name: string): string {
  const base = name.replace(/\\/g, "/").split("/").pop() ?? name;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

const MIME_EXTENSION: Record<string, string> = {};
for (const [extension, mime] of Object.entries(EXTENSION_MIME)) MIME_EXTENSION[mime] ??= extension;

function keyFor(name: string, mimeType?: string | null): string {
  const extension = fileExtension(name);
  if (extension in EXTENSION_KIND) return extension;
  const type = mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
  return MIME_EXTENSION[type] ?? "";
}

/** The preview a file gets, from its name first (an agent's file has no reported type). */
export function filePreviewKind(name: string, mimeType?: string | null): FilePreviewKind {
  const key = keyFor(name, mimeType);
  if (key) return EXTENSION_KIND[key] ?? "none";
  const type = mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (type.startsWith("text/")) return "text";
  return "none";
}

export function fileTypeClass(name: string, mimeType?: string | null): FileTypeClass {
  const key = keyFor(name, mimeType);
  if (key) return EXTENSION_CLASS[key] ?? "other";
  const type = mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (type.startsWith("image/")) return "image";
  if (type.startsWith("video/")) return "video";
  if (type.startsWith("audio/")) return "audio";
  if (type.startsWith("text/")) return "document";
  return "other";
}

/** The type a produced file is stored under; unknown names are plain bytes, download only. */
export function libraryMimeType(name: string): string {
  return EXTENSION_MIME[fileExtension(name)] ?? "application/octet-stream";
}

/** Extensions of one class, for a type filter in SQL (by name) beside the stored type. */
export function extensionsOfClass(typeClass: FileTypeClass): string[] {
  return Object.entries(EXTENSION_CLASS)
    .filter(([, value]) => value === typeClass)
    .map(([extension]) => extension);
}

export const LibraryFileSchema = z.object({
  id: Id,
  botId: Id.nullable(),
  groupId: Id.nullable(),
  runId: Id.nullable(),
  /** The chat message that carries this file, when known. */
  messageId: z.string().nullable(),
  /** The work item (FORK.md 1.45) this file belongs to; set by the integrator's wiring. */
  workItemId: z.string().nullable(),
  name: z.string(),
  description: z.string().nullable(),
  mimeType: z.string(),
  size: z.number().int(),
  version: z.number().int(),
  createdAt: z.string(),
  typeClass: z.enum(FILE_TYPE_CLASSES),
  previewKind: z.string(),
  /** Too large to keep a copy: it is read from the agent's computer when downloaded. */
  linkOnly: z.boolean(),
  /** Where the file sits on the agent's computer, as the agent wrote it. */
  sourcePath: z.string().nullable(),
  /** "auto" (attached by the platform at the end of a run), "backfill", or null. */
  origin: z.string().nullable(),
});
export type LibraryFile = z.infer<typeof LibraryFileSchema>;

export const FileLinksSchema = z.object({
  /** The server preview page: open in a sandboxed frame or a WebView. */
  viewUrl: z.string(),
  /** The bytes, for an image, audio or video element. */
  rawUrl: z.string(),
  /** The bytes as a download. */
  downloadUrl: z.string(),
  /** ISO time after which the three links are refused. */
  expiresAt: z.string(),
});
export type FileLinks = z.infer<typeof FileLinksSchema>;

const ListFilters = z.object({
  /** One agent's files. */
  botId: Id.optional(),
  /** One group chat's files. */
  groupId: Id.optional(),
  /** Only files of this agent's own chat (not a group's). */
  chatOnly: z.boolean().optional(),
  workItemId: z.string().min(1).max(200).optional(),
  typeClass: z.enum(FILE_TYPE_CLASSES).optional(),
  /** ISO dates; `to` is exclusive. */
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  /** Only files agents produced, leaving out the person's uploads. */
  madeByBots: z.boolean().optional(),
  cursor: z.string().max(400).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
const ListOutput = z.object({
  items: z.array(LibraryFileSchema),
  nextCursor: z.string().nullable(),
});

export const FolderEntrySchema = z.object({
  name: z.string(),
  /** The path to send back to `files.browse` or `files.pathLink`. */
  path: z.string(),
  kind: z.enum(["file", "dir"]),
  size: z.number(),
  typeClass: z.enum(FILE_TYPE_CLASSES),
  previewKind: z.string(),
  /** Refused by the secret deny rule: listed, never opened. */
  locked: z.boolean(),
});
export type FolderEntry = z.infer<typeof FolderEntrySchema>;

export const FOLDER_ROOTS = ["home", "shared"] as const;

export const filesRpc = {
  files: {
    list: oc
      .input(ListFilters.extend({ query: z.string().max(200).optional() }))
      .output(ListOutput),
    search: oc
      .input(ListFilters.extend({ query: z.string().trim().min(1).max(200) }))
      .output(ListOutput),
    get: oc
      .input(z.object({ fileId: Id }))
      .output(z.object({ file: LibraryFileSchema, links: FileLinksSchema })),
    /** One folder of an agent's computer: its own folder ("home") or the shared one. */
    browse: oc
      .input(
        z.object({
          botId: Id,
          root: z.enum(FOLDER_ROOTS),
          /** Relative to the root; "" is the root itself. */
          path: z.string().max(2000),
        }),
      )
      .output(
        z.object({
          root: z.enum(FOLDER_ROOTS),
          path: z.string(),
          breadcrumb: z.array(z.object({ name: z.string(), path: z.string() })),
          entries: z.array(FolderEntrySchema),
          /** More entries exist than were returned. */
          truncated: z.boolean(),
        }),
      ),
    /**
     * Past replies that name files which still exist but carry no attachment: with `apply`, the
     * files become artifacts linked to those messages (ops/artifacts-backfill.py). Without it,
     * nothing is written and the answer says what would be.
     */
    backfill: oc
      .input(
        z.object({
          days: z.number().int().min(1).max(365),
          /** Messages looked at in this call, newest first. */
          limit: z.number().int().min(1).max(200).optional(),
          cursor: z.string().max(400).optional(),
          apply: z.boolean().optional(),
        }),
      )
      .output(
        z.object({
          applied: z.boolean(),
          scanned: z.number().int(),
          /** Replies that name at least one existing, allowed file and have no attachment. */
          replies: z.number().int(),
          attached: z.number().int(),
          linked: z.number().int(),
          /** Why a named path was left out, by reason. No path or content. */
          reasons: z.record(z.string(), z.number().int()),
          items: z.array(
            z.object({
              messageId: z.string(),
              botId: z.string().nullable(),
              createdAt: z.string(),
              files: z.array(z.object({ name: z.string(), size: z.number(), linked: z.boolean() })),
            }),
          ),
          nextCursor: z.string().nullable(),
        }),
      ),
    /** Signed links for one file of a browsed folder. */
    pathLink: oc
      .input(z.object({ botId: Id, root: z.enum(FOLDER_ROOTS), path: z.string().min(1).max(2000) }))
      .output(
        z.object({
          name: z.string(),
          size: z.number(),
          previewKind: z.string(),
          links: FileLinksSchema,
        }),
      ),
  },
};
