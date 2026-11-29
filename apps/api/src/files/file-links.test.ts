import { describe, expect, it } from "vitest";
import { cleanFolderPath, fileLinkKey, signFileLink, verifyFileLink } from "./file-links.js";

const key = fileLinkKey("server-secret");
const artifact = { kind: "artifact" as const, spaceId: "s1", userId: "u1", artifactId: "a1" };
const now = 1_800_000_000_000;

describe("signed file links", () => {
  it("round-trips an artifact link and a folder link", () => {
    const token = signFileLink(key, artifact, now + 60_000);
    expect(verifyFileLink(key, token, now)).toEqual({
      target: artifact,
      expiresAtMs: now + 60_000,
    });
    const folder = {
      kind: "path" as const,
      spaceId: "s1",
      userId: "u1",
      botId: "b1",
      root: "shared" as const,
      path: "x/REPORT.md",
    };
    expect(verifyFileLink(key, signFileLink(key, folder, now + 1), now)).toMatchObject({
      target: folder,
    });
  });

  it("refuses an expired link", () => {
    const token = signFileLink(key, artifact, now + 60_000);
    expect(verifyFileLink(key, token, now + 60_000)).toEqual({ error: "expired" });
    expect(verifyFileLink(key, token, now + 60_001)).toEqual({ error: "expired" });
  });

  it("refuses a link whose target, Space or expiry was changed", () => {
    const token = signFileLink(key, artifact, now + 60_000);
    const [prefix, payload, signature] = token.split(".");
    for (const change of [
      { i: "a2" },
      { s: "s2" },
      { u: "u2" },
      { e: now + 9_999_999 },
      { k: "p", b: "b1", r: "home", p: "../../etc/passwd" },
    ]) {
      const body = { ...JSON.parse(Buffer.from(payload!, "base64url").toString()), ...change };
      const forged = `${prefix}.${Buffer.from(JSON.stringify(body)).toString("base64url")}.${signature}`;
      expect(verifyFileLink(key, forged, now)).toEqual({ error: "bad_signature" });
    }
  });

  it("refuses a link signed with another key, and garbage", () => {
    const token = signFileLink(fileLinkKey("other-secret"), artifact, now + 60_000);
    expect(verifyFileLink(key, token, now)).toEqual({ error: "bad_signature" });
    for (const garbage of ["", "v1", "v1..", "v2.a.b", "a.b.c.d", "../../etc/passwd"]) {
      expect(verifyFileLink(key, garbage, now)).toHaveProperty("error");
    }
  });

  it("derives a different key from its own secret when one is set", () => {
    expect(fileLinkKey("server-secret", "own").equals(key)).toBe(false);
    expect(fileLinkKey("server-secret").equals(key)).toBe(true);
  });
});

describe("cleanFolderPath: a path a client sent can never leave the folder", () => {
  it("keeps clean paths", () => {
    expect(cleanFolderPath("")).toBe("");
    expect(cleanFolderPath(".")).toBe("");
    expect(cleanFolderPath("a/b/REPORT.md")).toBe("a/b/REPORT.md");
    expect(cleanFolderPath("a//b/./c/")).toBe("a/b/c");
  });

  it.each([
    "..",
    "../x",
    "a/../../x",
    "a/b/../../../etc/passwd",
    "/etc/passwd",
    "~/x",
    "~",
    "C:/Windows",
    "a\\..\\b",
    "a/\u0000/b",
    "a/b\n/c",
    `a/${"x".repeat(300)}`,
  ])("refuses %j", (input) => {
    expect(() => cleanFolderPath(input)).toThrow();
  });
});
