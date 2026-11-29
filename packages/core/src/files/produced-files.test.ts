import { describe, expect, it } from "vitest";
import {
  capDeliverables,
  deliverableJudgePayload,
  extractFilePaths,
  insideDependencyFolder,
  judgedDeliverables,
  safeDefaultDeliverables,
  secretLookingContent,
  secretLookingPath,
} from "./produced-files.js";

describe("extractFilePaths: strings shaped like a file path, nothing about meaning", () => {
  it("finds paths in prose, code spans, links and lists", () => {
    const text = [
      "Done. The report is at shared/safwa-studio/REPORT.md and the logo at `shared/brand/logo final.svg`.",
      "- [the deck](out/deck.pptx)",
      "- **Video:** /home/rakazo/bots/b1/episodes/ep-01.mp4.",
      "Also see ../../shared/notes/plan.txt, and summary.pdf (2 pages).",
    ].join("\n");
    expect(extractFilePaths(text)).toEqual([
      "shared/brand/logo final.svg",
      "out/deck.pptx",
      "shared/safwa-studio/REPORT.md",
      "/home/rakazo/bots/b1/episodes/ep-01.mp4",
      "../../shared/notes/plan.txt",
      "summary.pdf",
    ]);
  });

  it("skips URLs, emails, versions, folders and plain words", () => {
    const text =
      "See https://example.com/a/b.html and www.site.org/x.pdf, mail me@host.com, v1.2 or 3.5, the folder shared/out/ and shared/out, e.g. this.";
    expect(extractFilePaths(text)).toEqual([]);
  });

  it("names a dotfile so the deny rule can see it", () => {
    expect(extractFilePaths("I wrote the keys to `.env` and config/.npmrc")).toEqual([
      ".env",
      "config/.npmrc",
    ]);
  });

  it("returns each path once and caps the list", () => {
    expect(extractFilePaths("a.md a.md `a.md`")).toEqual(["a.md"]);
    const many = Array.from({ length: 80 }, (_v, i) => `f${i}.md`).join(" ");
    expect(extractFilePaths(many)).toHaveLength(40);
  });
});

describe("the deny rule: credential-looking files are refused before the judge", () => {
  const denied = [
    ".env",
    "app/.env.production",
    "prod.env",
    "config/.envrc",
    "bots/b1/.ssh/config",
    "home/.aws/credentials",
    "shared/secrets/list.md",
    "deploy/server.pem",
    "certs/site.key",
    "keystore.jks",
    "release.keystore",
    "id_rsa",
    "backup/id_ed25519",
    ".npmrc",
    ".netrc",
    ".git-credentials",
    "credentials.json",
    "gcp/service-account-prod.json",
    "google/client_secret_123.json",
    "token.json",
    "api_tokens.txt",
    "notes/passwords.txt",
    "db-password.md",
    "apiKey.txt",
    "stripe-api-key.txt",
    "private_key.txt",
    "auth.json",
    "cookies.txt",
    "browser/storageState.json",
    "wallet.dat",
    "vpn/office.ovpn",
    "mySecretPlan.md",
  ];
  it.each(denied)("refuses %s", (filePath) => {
    expect(secretLookingPath(filePath)).toBeDefined();
  });

  const allowed = [
    "REPORT.md",
    "shared/safwa-studio/logo.svg",
    "out/episode-01.mp4",
    "authors.md",
    "keynote-outline.md",
    "monkey.png",
    "id_card_design.png",
    "environment-report.pdf",
    "id_rsa.pub",
    "tokenomics.xlsx",
    "author-bio.docx",
    "passport-photo-guide.pdf",
  ];
  it.each(allowed)("lets %s through", (filePath) => {
    expect(secretLookingPath(filePath)).toBeUndefined();
  });

  it("refuses content that is a key or token, whatever the name", () => {
    const encode = (text: string) => new TextEncoder().encode(text);
    expect(secretLookingContent(encode("-----BEGIN OPENSSH PRIVATE KEY-----\nabc"))).toBe(true);
    expect(secretLookingContent(encode("aws: AKIAIOSFODNN7EXAMPLE"))).toBe(true);
    expect(secretLookingContent(encode(`key = ghp_${"a".repeat(36)}`))).toBe(true);
    expect(
      secretLookingContent(encode("DATABASE_URL=postgres://app:hunter2secret@db:5432/x")),
    ).toBe(true);
    expect(secretLookingContent(encode("# Report\nAll good. See https://example.com/page"))).toBe(
      false,
    );
    expect(secretLookingContent(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00]))).toBe(
      false,
    );
  });

  it("knows a dependency folder", () => {
    expect(insideDependencyFolder("site/node_modules/react/index.js")).toBe(true);
    expect(insideDependencyFolder("repo/.git/config")).toBe(true);
    expect(insideDependencyFolder("site/src/index.html")).toBe(false);
  });
});

describe("the judge's safe default and its answer", () => {
  const files = [
    { path: "REPORT.md", size: 1000, namedInReply: true, writtenByRun: true },
    { path: "build.log", size: 9000, namedInReply: false, writtenByRun: true },
    { path: "shared/logo.svg", size: 300, namedInReply: true, writtenByRun: false },
    { path: "scratch/tmp.json", size: 10, namedInReply: false, writtenByRun: true },
  ];

  it("defaults to the files the reply names, in order, and nothing else", () => {
    expect(safeDefaultDeliverables(files).map((file) => file.path)).toEqual([
      "REPORT.md",
      "shared/logo.svg",
    ]);
  });

  it("uses a confident, well-formed answer", () => {
    expect(
      judgedDeliverables(files, { deliverables: [1, 3], confidence: 0.9 }, 0.6)?.map((f) => f.path),
    ).toEqual(["REPORT.md", "shared/logo.svg"]);
    expect(judgedDeliverables(files, { deliverables: [], confidence: 0.9 }, 0.6)).toEqual([]);
  });

  it("refuses an unsure, out-of-range or missing answer, so the default applies", () => {
    expect(judgedDeliverables(files, { deliverables: [1], confidence: 0.3 }, 0.6)).toBeUndefined();
    expect(judgedDeliverables(files, { deliverables: [9] }, 0.6)).toBeUndefined();
    expect(judgedDeliverables(files, undefined, 0.6)).toBeUndefined();
  });

  it("shows the judge paths and sizes, never file content, and keeps a long reply's end", () => {
    const payload = JSON.parse(deliverableJudgePayload(`${"x".repeat(9000)} END`, files));
    expect(payload.reply.endsWith("END")).toBe(true);
    expect(payload.reply.length).toBeLessThan(6100);
    expect(payload.files[0]).toEqual({
      n: 1,
      path: "REPORT.md",
      size_kb: 1,
      named_in_reply: true,
      written_by_run: true,
    });
  });

  it("caps the count and separates files over the copy cap, which are linked not dropped", () => {
    const picked = [
      { path: "a.md", size: 10 },
      { path: "movie.mp4", size: 5000 },
      { path: "b.md", size: 10 },
    ];
    const result = capDeliverables(picked, { maxFiles: 2, maxStoredBytes: 100 });
    expect(result.stored.map((f) => f.path)).toEqual(["a.md"]);
    expect(result.linked.map((f) => f.path)).toEqual(["movie.mp4"]);
    expect(result.overCount.map((f) => f.path)).toEqual(["b.md"]);
  });
});
