/**
 * Fork (FORK.md 1.47): the three routes a signed file link opens, and pdf.js.
 *
 * WHAT PROTECTS THE APP FROM A FILE'S CONTENT (an agent can write any HTML or SVG):
 *  1. No session is read here. The link is the only credential, so these routes work from a
 *     frame or WebView that holds no cookie, and nothing a file does can use the person's session.
 *  2. Every response carries `Content-Security-Policy: sandbox ...` without `allow-same-origin`.
 *     A browser gives such a document an opaque origin even when it is opened directly in a tab
 *     on the app's own host: it cannot read the app's cookies, storage or DOM, and its requests
 *     to the API are cross-site (session cookies are not attached, replies are not readable).
 *  3. An HTML file is served with scripts allowed but the network closed
 *     (`SANDBOXED_ARTIFACT_CSP`: default-src 'none'), so it can run but not send anything out.
 *     An SVG file is served with scripts off. Both are shown inside the preview page, which is
 *     itself sandboxed (the web app adds `sandbox="allow-scripts"` on its frame as a third layer).
 *  4. Everything else is sent as the exact type of an element that runs nothing (image, audio,
 *     video, PDF bytes for pdf.js), as text/plain, or as a download; `nosniff` on all of it.
 *  5. `ARTIFACT_PREVIEW_ORIGIN`, when set, moves all of it to another origin as well.
 */
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { SandboxFileTooLargeError } from "@rakazo/adapter-kit";
import { ComputerFileUnavailableError } from "@rakazo/adapters";
import { fileExtension, filePreviewKind } from "@rakazo/contracts";
import { ClientError, SANDBOXED_ARTIFACT_CSP } from "@rakazo/core";
import { IsolationError, runAsTenant } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { Context, Hono } from "hono";
import type { FileLinkTarget } from "./file-links.js";
import { verifyFileLink } from "./file-links.js";
import { extractOfficeText, viewDocument } from "./file-render.js";
import type { FileServiceDeps, ResolvedFile } from "./file-service.js";
import {
  convertedPdf,
  FILE_ASSET_PATH,
  FILE_PDF_PATH,
  FILE_RAW_PATH,
  FILE_VIEW_PATH,
  readLinkedFile,
  resolveLinkedFile,
  streamLinkedFile,
} from "./file-service.js";

const require = createRequire(import.meta.url);

/** Text of a file shown in the page; a longer file shows its start. */
const TEXT_PREVIEW_BYTES = 2 * 1024 * 1024;

const BASE_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "private, no-store",
  // The preview runs with an opaque origin and sends no credentials; the link is the credential.
  "access-control-allow-origin": "*",
  "cross-origin-resource-policy": "cross-origin",
  "x-robots-tag": "noindex",
};

const LOCKED_CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline'";

function refusal(c: Context, status: 400 | 403 | 404 | 409 | 410 | 413 | 502, message: string) {
  return c.json({ error: message }, status, {
    ...BASE_HEADERS,
    "content-security-policy": LOCKED_CSP,
  });
}

function failure(c: Context, error: unknown) {
  if (error instanceof IsolationError) return refusal(c, 404, "Not found");
  if (error instanceof SandboxFileTooLargeError)
    return refusal(c, 413, "This file is too large to show here.");
  if (error instanceof ComputerFileUnavailableError)
    return refusal(c, 404, "The file is no longer there.");
  if (error instanceof ClientError) {
    const status = ({ NOT_FOUND: 404, BAD_REQUEST: 400, CONFLICT: 409, FORBIDDEN: 403 } as const)[
      error.code as "NOT_FOUND"
    ];
    return refusal(c, status ?? 400, error.message);
  }
  throw error;
}

type Opened = { target: FileLinkTarget; file: ResolvedFile; token: string };

async function open(c: Context, deps: FileServiceDeps): Promise<Opened | Response> {
  const token = c.req.param("token") ?? "";
  const verified = verifyFileLink(deps.linkKey, token);
  if ("error" in verified) {
    getLogger().info("artifact.link_refused", { "link.reason": verified.error });
    return verified.error === "expired"
      ? refusal(c, 410, "This link has expired. Open the file again from the app.")
      : refusal(c, 403, "This link is not valid.");
  }
  const { target } = verified;
  try {
    const file = await runAsTenant(target, () => resolveLinkedFile(deps, target));
    return { target, file, token };
  } catch (error) {
    return failure(c, error);
  }
}

function contentDisposition(kind: "inline" | "attachment", name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/** The type and policy one file is sent with. Nothing is sent as a type that could run in the app. */
export function rawResponseHeaders(name: string, mimeType: string, download: boolean) {
  const kind = filePreviewKind(name, mimeType);
  const type = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (download) {
    return {
      "content-type": "application/octet-stream",
      "content-disposition": contentDisposition("attachment", name),
      "content-security-policy": LOCKED_CSP,
    };
  }
  switch (kind) {
    case "html":
      return {
        "content-type": "text/html; charset=utf-8",
        "content-disposition": contentDisposition("inline", name),
        "content-security-policy": `sandbox allow-scripts; ${SANDBOXED_ARTIFACT_CSP}`,
      };
    case "svg":
      return {
        "content-type": "image/svg+xml",
        "content-disposition": contentDisposition("inline", name),
        "content-security-policy": `${LOCKED_CSP}; img-src data:`,
      };
    case "image":
    case "video":
    case "audio":
    case "pdf":
      return {
        "content-type": type,
        "content-disposition": contentDisposition("inline", name),
        "content-security-policy": LOCKED_CSP,
      };
    case "markdown":
    case "text":
      return {
        "content-type": "text/plain; charset=utf-8",
        "content-disposition": contentDisposition("inline", name),
        "content-security-policy": LOCKED_CSP,
      };
    default:
      if (type === "text/csv" || type === "text/tab-separated-values") {
        return {
          "content-type": "text/plain; charset=utf-8",
          "content-disposition": contentDisposition("inline", name),
          "content-security-policy": LOCKED_CSP,
        };
      }
      return {
        "content-type": "application/octet-stream",
        "content-disposition": contentDisposition("attachment", name),
        "content-security-policy": LOCKED_CSP,
      };
  }
}

/** `bytes=a-b` against a size; undefined for no range, null for one that cannot be served. */
export function parseRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | null | undefined {
  if (!header) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === "" && match[2] === "")) return null;
  if (match[1] === "") {
    const suffix = Number(match[2]);
    if (suffix <= 0) return null;
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(match[1]);
  const end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
  if (start >= size || start > end) return null;
  return { start, end };
}

function selfSources(c: Context, deps: FileServiceDeps): string {
  // Live fix 1129d (N3): only the public host a proxy forwarded is named; the raw Host header
  // behind the proxy is the internal hop (api:3100), which 'self' already covers.
  const host = (c.req.header("x-forwarded-host") ?? "").split(",")[0]?.trim() ?? "";
  const sources = ["'self'"];
  if (/^[a-z0-9.-]+(:\d+)?$/i.test(host)) sources.push(`https://${host}`, `http://${host}`);
  if (deps.config.previewOrigin) sources.push(deps.config.previewOrigin);
  return sources.join(" ");
}

async function previewText(
  deps: FileServiceDeps,
  opened: Opened,
): Promise<{ text: string; cut: boolean }> {
  const { file, target } = opened;
  let bytes: Uint8Array;
  if (file.size <= TEXT_PREVIEW_BYTES || file.source.kind !== "computer") {
    bytes = await readLinkedFile(deps, target, file, Math.max(file.size, 1));
  } else {
    const stream = await streamLinkedFile(deps, target, file, {
      start: 0,
      end: TEXT_PREVIEW_BYTES - 1,
    });
    bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  }
  const cut = bytes.byteLength > TEXT_PREVIEW_BYTES || file.size > TEXT_PREVIEW_BYTES;
  return { text: new TextDecoder().decode(bytes.subarray(0, TEXT_PREVIEW_BYTES)), cut };
}

async function pdfAsset(
  file: "pdf.min.mjs" | "pdf.worker.min.mjs",
): Promise<Uint8Array | undefined> {
  try {
    return new Uint8Array(await readFile(require.resolve(`pdfjs-dist/build/${file}`)));
  } catch {
    return undefined;
  }
}

export function mountFileRoutes(app: Hono, source: FileServiceDeps | (() => FileServiceDeps)) {
  // A factory is called on the first request, so mounting the routes needs no secret yet.
  let built: FileServiceDeps | undefined;
  const ready = () => {
    built ??= typeof source === "function" ? source() : source;
    return built;
  };
  app.get(`${FILE_ASSET_PATH}:file`, async (c) => {
    const file = c.req.param("file");
    if (file !== "pdf.min.mjs" && file !== "pdf.worker.min.mjs")
      return refusal(c, 404, "Not found");
    const body = await pdfAsset(file);
    if (!body) return refusal(c, 404, "Not found");
    return c.body(body as Uint8Array<ArrayBuffer>, 200, {
      ...BASE_HEADERS,
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": "public, max-age=86400",
    });
  });

  app.get(`${FILE_RAW_PATH}:token`, async (c) => {
    const deps = ready();
    const opened = await open(c, deps);
    if (opened instanceof Response) return opened;
    const { file, target } = opened;
    const download = c.req.query("download") === "1";
    const range = parseRange(c.req.header("range"), file.size);
    if (range === null) {
      return c.body(null, 416, { ...BASE_HEADERS, "content-range": `bytes */${file.size}` });
    }
    const span = range ?? { start: 0, end: Math.max(0, file.size - 1) };
    try {
      const stream = await runAsTenant(target, () =>
        streamLinkedFile(deps, target, file, span, c.req.raw.signal),
      );
      return c.body(stream, range ? 206 : 200, {
        ...BASE_HEADERS,
        ...rawResponseHeaders(file.name, file.mimeType, download),
        "accept-ranges": "bytes",
        "content-length": String(file.size === 0 ? 0 : span.end - span.start + 1),
        ...(range ? { "content-range": `bytes ${span.start}-${span.end}/${file.size}` } : {}),
      });
    } catch (error) {
      return failure(c, error);
    }
  });

  app.get(`${FILE_PDF_PATH}:token`, async (c) => {
    const deps = ready();
    const opened = await open(c, deps);
    if (opened instanceof Response) return opened;
    try {
      const pdf = await runAsTenant(opened.target, () =>
        convertedPdf(deps, opened.target, opened.file),
      );
      if (!pdf) return refusal(c, 502, "This file could not be converted for preview.");
      return c.body(pdf as Uint8Array<ArrayBuffer>, 200, {
        ...BASE_HEADERS,
        "content-type": "application/pdf",
        "content-security-policy": LOCKED_CSP,
      });
    } catch (error) {
      return failure(c, error);
    }
  });

  app.get(`${FILE_VIEW_PATH}:token`, async (c) => {
    const deps = ready();
    const opened = await open(c, deps);
    if (opened instanceof Response) return opened;
    const { file, target, token } = opened;
    const origin = deps.config.previewOrigin ?? "";
    const kind = filePreviewKind(file.name, file.mimeType);
    const nonce = randomBytes(16).toString("base64url");
    const megabytes = `${Math.max(1, Math.round(file.size / 1024 / 1024))} MB`;
    const view: Parameters<typeof viewDocument>[0] = {
      name: file.name,
      kind,
      rawUrl: `${origin}${FILE_RAW_PATH}${token}`,
      downloadUrl: `${origin}${FILE_RAW_PATH}${token}?download=1`,
      pdfScriptUrl: `${origin}${FILE_ASSET_PATH}pdf.min.mjs`,
      pdfWorkerUrl: `${origin}${FILE_ASSET_PATH}pdf.worker.min.mjs`,
      nonce,
    };
    try {
      await runAsTenant(target, async () => {
        const extension = fileExtension(file.name);
        if (kind === "markdown" || kind === "text" || (kind === "table" && extension !== "xlsx")) {
          const { text, cut } = await previewText(deps, opened);
          view.text = text;
          view.textCut = cut;
        } else if (kind === "table" || kind === "office" || kind === "pdf") {
          if (file.size > deps.config.maxPreviewBytes) {
            view.notice = `This file is ${megabytes}, too large to show here.`;
          } else if (kind === "table") {
            view.bytes = await readLinkedFile(deps, target, file, deps.config.maxPreviewBytes);
          } else if (kind === "office") {
            const pdf = await convertedPdf(deps, target, file);
            if (pdf) view.pdfUrl = `${origin}${FILE_PDF_PATH}${token}`;
            else {
              const bytes = await readLinkedFile(deps, target, file, deps.config.maxPreviewBytes);
              const text = extractOfficeText(bytes, extension);
              if (text === undefined) view.notice = "There is no preview for this kind of file.";
              else view.text = text.slice(0, TEXT_PREVIEW_BYTES);
            }
          }
        }
      });
    } catch (error) {
      if (
        error instanceof IsolationError ||
        error instanceof ClientError ||
        error instanceof SandboxFileTooLargeError
      ) {
        return failure(c, error);
      }
      getLogger().warn("artifact.preview_failed", { "file.kind": kind, error });
      view.notice = "This file could not be shown here.";
    }
    const self = selfSources(c, deps);
    const csp = [
      "sandbox allow-scripts allow-downloads allow-popups",
      "default-src 'none'",
      `script-src 'nonce-${nonce}' ${self}`,
      "style-src 'unsafe-inline'",
      `img-src ${self} data: blob:`,
      `media-src ${self} blob:`,
      `connect-src ${self}`,
      `frame-src ${self}`,
      `worker-src ${self} blob:`,
      "base-uri 'none'",
      "form-action 'none'",
    ].join("; ");
    getLogger().info("artifact.previewed", {
      "file.kind": kind,
      "file.source": file.source.kind,
      "file.bytes": file.size,
    });
    return c.body(viewDocument(view), 200, {
      ...BASE_HEADERS,
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": csp,
    });
  });
}
