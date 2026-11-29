/**
 * Fork (FORK.md 1.47): the Files library on the phone. The list and the links come from the
 * `files/*` procedures; a file is shown by the server's own preview page in a WebView, the same
 * page the web app frames, so every type looks the same on both.
 */
import type { RpcInput, RpcOutput } from "@rakazo/contracts";
import { filePreviewKind } from "@rakazo/contracts";
import { rpc } from "../api/api";

export type MobileLibraryFile = RpcOutput<"files/list">["items"][number];
export type MobileFileLinks = RpcOutput<"files/get">["links"];

export function listLibraryFiles(input: RpcInput<"files/list">) {
  return rpc("files/list", input);
}

export function openLibraryFile(fileId: string) {
  return rpc("files/get", { fileId });
}

/** A link the server returned, as a full address on the server this app talks to. */
export function absoluteFileUrl(apiBase: string, url: string): string {
  return /^https?:\/\//i.test(url) ? url : `${apiBase.replace(/\/+$/, "")}${url}`;
}

/**
 * Whether the preview WebView may load this address: only the signed file routes, on the server
 * (or the separate preview origin) the first page came from. Anything else, such as a link inside
 * a document, is opened outside the app instead.
 */
export function isFileRouteUrl(url: string, firstPage: string): boolean {
  try {
    const target = new URL(url);
    return (
      target.origin === new URL(firstPage).origin && target.pathname.startsWith("/api/v1/files/")
    );
  } catch {
    return false;
  }
}

/**
 * Kinds the app's own viewers cannot draw (office files, spreadsheets as a grid, SVG): a chat
 * chip of one of these opens the server preview instead of only offering to share the file.
 */
export function opensServerPreview(name: string, mimeType: string): boolean {
  const kind = filePreviewKind(name, mimeType);
  return kind === "office" || kind === "table" || kind === "svg";
}
