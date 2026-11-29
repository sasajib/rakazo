/**
 * Fork (FORK.md 1.47): signed, expiring links to one file.
 *
 * A link names an artifact by id, or one file of an agent's folder by (agent, root, relative
 * path). The signature covers all of it plus the Space, the person it was issued to and the
 * expiry, so nothing in a link can be changed and a link never outlives `expiresAt`. The preview
 * runs in a sandbox that holds no cookie, so the link itself is the credential.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export type FileLinkTarget =
  | { kind: "artifact"; spaceId: string; userId: string; artifactId: string }
  | {
      kind: "path";
      spaceId: string;
      userId: string;
      botId: string;
      root: "home" | "shared";
      /** Relative to the root, already checked: no "..", not absolute. */
      path: string;
    };

export type FileLinkFailure = "malformed" | "bad_signature" | "expired";

const PREFIX = "v1";

/** The key links are signed with: its own secret when set, else one derived from a server secret. */
export function fileLinkKey(serverSecret: string, linkSecret?: string): Buffer {
  return createHmac("sha256", linkSecret || serverSecret)
    .update("rakazo.file-links.v1")
    .digest();
}

function sign(key: Buffer, payload: string): string {
  return createHmac("sha256", key).update(`${PREFIX}.${payload}`).digest("base64url");
}

export function signFileLink(key: Buffer, target: FileLinkTarget, expiresAtMs: number): string {
  const body =
    target.kind === "artifact"
      ? { k: "a", s: target.spaceId, u: target.userId, i: target.artifactId, e: expiresAtMs }
      : {
          k: "p",
          s: target.spaceId,
          u: target.userId,
          b: target.botId,
          r: target.root,
          p: target.path,
          e: expiresAtMs,
        };
  const payload = Buffer.from(JSON.stringify(body), "utf8").toString("base64url");
  return `${PREFIX}.${payload}.${sign(key, payload)}`;
}

const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;

export function verifyFileLink(
  key: Buffer,
  token: string,
  now: number = Date.now(),
): { target: FileLinkTarget; expiresAtMs: number } | { error: FileLinkFailure } {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== PREFIX || !parts[1] || !parts[2]) {
    return { error: "malformed" };
  }
  const expected = Buffer.from(sign(key, parts[1]));
  const given = Buffer.from(parts[2]);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    return { error: "bad_signature" };
  }
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
  } catch {
    return { error: "malformed" };
  }
  if (typeof body.e !== "number" || !text(body.s) || !text(body.u)) return { error: "malformed" };
  if (body.e <= now) return { error: "expired" };
  if (body.k === "a" && text(body.i)) {
    return {
      target: { kind: "artifact", spaceId: body.s, userId: body.u, artifactId: body.i },
      expiresAtMs: body.e,
    };
  }
  if (
    body.k === "p" &&
    text(body.b) &&
    text(body.p) &&
    (body.r === "home" || body.r === "shared")
  ) {
    return {
      target: {
        kind: "path",
        spaceId: body.s,
        userId: body.u,
        botId: body.b,
        root: body.r,
        path: body.p,
      },
      expiresAtMs: body.e,
    };
  }
  return { error: "malformed" };
}

export class FolderPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FolderPathError";
  }
}

/**
 * A path a client sent for the folder browser, as clean segments below the root. Refuses
 * anything that could leave it: "..", an absolute path, a drive, a backslash, a home prefix, a
 * control character. "" and "." are the root.
 */
export function cleanFolderPath(input: string): string {
  if ([...input].some((char) => char.charCodeAt(0) < 32 || char === "\\"))
    throw new FolderPathError("That path is not valid.");
  if (input.startsWith("/") || input.startsWith("~") || /^[a-z]:/i.test(input)) {
    throw new FolderPathError("Paths start inside the folder.");
  }
  const segments = input.split("/").filter((segment) => segment && segment !== ".");
  if (segments.some((segment) => segment === ".." || segment.length > 255)) {
    throw new FolderPathError("That path leaves the folder.");
  }
  if (segments.length > 40) throw new FolderPathError("That path is too deep.");
  return segments.join("/");
}
