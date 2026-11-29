import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { importDocument } from "./import.js";
import { VaultPathError } from "./paths.js";
import { readNote } from "./read.js";
import type { WriteContext } from "./write.js";
import { appendToNote, createNote, createVaultLock, slugName, todayIn } from "./write.js";

const INDEX = `# Wiki Index

> Content catalog.

## Entities
- [[cindy]] - agent

## Concepts
- [[bee-server-setup]] - how services are hosted

## Comparisons

## Queries
`;

let base: string;
let root: string;
const context = (author = "agent Writer", lock = createVaultLock()): WriteContext => ({
  root,
  lock,
  author,
  today: "2026-11-28",
});

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "kb-write-"));
  root = path.join(base, "vault");
  await mkdir(path.join(root, "concepts"), { recursive: true });
  await mkdir(path.join(root, "Clips"), { recursive: true });
  await mkdir(path.join(root, "raw"), { recursive: true });
  await mkdir(path.join(base, "outside"), { recursive: true });
  await writeFile(path.join(root, "index.md"), INDEX);
  await writeFile(path.join(root, "log.md"), "# Wiki Log\n\n> Append-only.\n");
  await writeFile(
    path.join(root, "concepts", "bee-server-setup.md"),
    "---\ntitle: Bee Server Setup\ncreated: 2026-10-27\nupdated: 2026-10-27\ntype: concept\n---\n\n# Bee Server Setup\n\nOwner text that must stay.\n",
  );
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("knowledge vault writes (fork 1.44)", () => {
  it("creates a note by the vault's convention, logs it and lists it in index.md", async () => {
    const created = await createNote(context(), {
      path: "Concepts/Knowledge Vault Plan.md",
      content: "We chose pgvector. See [[bee-server-setup]] and [[hermes-agent-setup]].",
      title: "Knowledge vault plan",
    });
    expect(created).toMatchObject({ path: "concepts/knowledge-vault-plan.md", type: "concept" });
    expect(created.notes[0]).toMatch(/lowercase-hyphen/);
    const text = await readFile(path.join(root, created.path), "utf8");
    expect(text).toMatch(
      /^---\ntitle: "Knowledge vault plan"\ncreated: 2026-11-28\nupdated: 2026-11-28\ntype: concept\ntags: \[\]\nsources: \[\]\nconfidence: medium\n---\n\n# Knowledge vault plan\n\nWe chose pgvector/,
    );
    expect((await stat(path.join(root, created.path))).mode & 0o777).toBe(0o664);
    const log = await readFile(path.join(root, "log.md"), "utf8");
    expect(log).toContain(
      "## [2026-11-28] create | Knowledge vault plan\n- Created concepts/knowledge-vault-plan.md (agent Writer)\n",
    );
    const index = await readFile(path.join(root, "index.md"), "utf8");
    expect(index).toContain(
      "- [[bee-server-setup]] - how services are hosted\n- [[concepts/knowledge-vault-plan]] - Knowledge vault plan\n\n## Comparisons",
    );
  });

  it("never overwrites: create on an existing note is refused and the file is unchanged", async () => {
    const before = await readFile(path.join(root, "concepts", "bee-server-setup.md"), "utf8");
    await expect(
      createNote(context(), { path: "concepts/bee-server-setup.md", content: "replaced!" }),
    ).rejects.toThrow(/already exists.*append/);
    expect(await readFile(path.join(root, "concepts", "bee-server-setup.md"), "utf8")).toBe(before);
  });

  it("appends a dated section, keeps every byte before it and bumps updated in place", async () => {
    const file = path.join(root, "concepts", "bee-server-setup.md");
    const before = await readFile(file, "utf8");
    const result = await appendToNote(context(), {
      path: "concepts/bee-server-setup",
      content: "Port 9119 is the dashboard.",
    });
    expect(result).toEqual({
      path: "concepts/bee-server-setup.md",
      heading: "2026-11-28 (agent Writer)",
    });
    const after = await readFile(file, "utf8");
    expect(after).toBe(
      `${before.replace("updated: 2026-10-27", "updated: 2026-11-28")}\n\n## 2026-11-28 (agent Writer)\n\nPort 9119 is the dashboard.\n`,
    );
    await expect(
      appendToNote(context(), { path: "concepts/missing.md", content: "x" }),
    ).rejects.toThrow(/does not exist/);
  });

  it("loses no text when agents append to one note in parallel (two writers, no shared lock)", async () => {
    const api = createVaultLock();
    const worker = createVaultLock();
    const writes = Array.from({ length: 40 }, (_, index) =>
      appendToNote(context(`agent A${index}`, index % 2 ? api : worker), {
        path: "concepts/bee-server-setup.md",
        content: `Line ${index} ${"x".repeat(2_000)}`,
      }),
    );
    await Promise.all(writes);
    const after = await readFile(path.join(root, "concepts", "bee-server-setup.md"), "utf8");
    expect(after).toContain("Owner text that must stay.");
    for (let index = 0; index < 40; index += 1) {
      expect(after).toContain(
        `## 2026-11-28 (agent A${index})\n\nLine ${index} ${"x".repeat(2_000)}\n`,
      );
    }
    const log = await readFile(path.join(root, "log.md"), "utf8");
    expect(log.match(/\] append \| concepts\/bee-server-setup\.md/g)?.length).toBe(40);
  });

  it("refuses traversal, symlinks out of the vault, raw/ and the managed files", async () => {
    await symlink(path.join(base, "outside"), path.join(root, "concepts", "escape"));
    await writeFile(path.join(base, "outside", "target.md"), "outside");
    await symlink(path.join(base, "outside", "target.md"), path.join(root, "concepts", "link.md"));
    const cases: Array<[string, () => Promise<unknown>]> = [
      ["..", () => createNote(context(), { path: "../outside/x.md", content: "x" })],
      ["abs", () => createNote(context(), { path: "/etc/x.md", content: "x" })],
      ["dir link", () => createNote(context(), { path: "concepts/escape/x.md", content: "x" })],
      ["file link", () => appendToNote(context(), { path: "concepts/link.md", content: "x" })],
      ["hidden", () => createNote(context(), { path: ".obsidian/x.md", content: "x" })],
      ["raw", () => createNote(context(), { path: "raw/articles/x.md", content: "x" })],
      ["log", () => appendToNote(context(), { path: "log.md", content: "x" })],
      ["index", () => appendToNote(context(), { path: "index.md", content: "x" })],
      ["type", () => createNote(context(), { path: "concepts/x.sh", content: "x" })],
      ["read out", () => readNote(root, { path: "concepts/escape/target.md" }, 1_000)],
    ];
    for (const [label, run] of cases) await expect(run(), label).rejects.toThrow(VaultPathError);
    // Each refusal carries its class for the log (`knowledge.refused`), apart from its message.
    const refusal = async (run: () => Promise<unknown>) =>
      run().then(
        () => "not refused",
        (error) => (error instanceof VaultPathError ? error.refusal : "other error"),
      );
    const classes: Record<string, string> = {
      "..": "outside_vault",
      abs: "outside_vault",
      "dir link": "outside_vault",
      "file link": "outside_vault",
      hidden: "hidden",
      raw: "reserved",
      log: "reserved",
      index: "reserved",
      type: "unsupported_type",
      "read out": "outside_vault",
    };
    for (const [label, run] of cases) expect(await refusal(run), label).toBe(classes[label]);
    await createNote(context(), { path: "concepts/once.md", content: "first [[a]] [[b]]" });
    expect(
      await refusal(() => createNote(context(), { path: "concepts/once.md", content: "again" })),
    ).toBe("exists");
    expect(
      await refusal(() => appendToNote(context(), { path: "concepts/none.md", content: "x" })),
    ).toBe("not_found");
    expect(await refusal(() => readNote(root, { path: "concepts/none.md" }, 1_000))).toBe(
      "not_found",
    );
    expect(
      await refusal(() => createNote(context(), { path: "concepts/e.md", content: " " })),
    ).toBe("empty");
    expect(await readFile(path.join(base, "outside", "target.md"), "utf8")).toBe("outside");
  });

  it("keeps an existing folder's spelling and reads one section", async () => {
    const created = await createNote(context(), {
      path: "clips/My Clip.md",
      content: "# My clip\n\n## Part one\n\nfirst\n\n## Part two\n\nsecond [[a]] [[b]]",
    });
    expect(created.path).toBe("Clips/my-clip.md");
    expect(created.notes).toEqual([
      "Saved as Clips/my-clip.md (the vault names notes lowercase-hyphen).",
    ]);
    const section = await readNote(root, { path: "Clips/my-clip.md", heading: "part two" }, 10_000);
    expect(section.content).toBe("## Part two\n\nsecond [[a]] [[b]]");
    await expect(
      readNote(root, { path: "Clips/my-clip", heading: "nope" }, 10_000),
    ).rejects.toThrow(/its headings: My clip \| Part one \| Part two/);
  });

  it("imports a markdown document as a parent note linking one note per section", async () => {
    const doc = `# Vendor Review\n\nIntro words.\n\n## Pricing\n\nCheap plan.\n\n## Support\n\nEmail only.\n`;
    const result = await importDocument(context(), {
      fileName: "shared/reports/vendor-review.md",
      bytes: new TextEncoder().encode(doc),
    });
    expect(result).toEqual({
      parent: "Sources/vendor-review.md",
      title: "Vendor Review",
      sections: [
        "Sources/vendor-review/01-introduction.md",
        "Sources/vendor-review/02-pricing.md",
        "Sources/vendor-review/03-support.md",
      ],
    });
    const parent = await readFile(path.join(root, result.parent), "utf8");
    expect(parent).toContain("- [[Sources/vendor-review/02-pricing|Pricing]]");
    const pricing = await readFile(path.join(root, result.sections[1]!), "utf8");
    expect(pricing).toContain("Part of [[Sources/vendor-review|Vendor Review]]");
    expect(pricing).toContain("Cheap plan.");
    expect(pricing).toContain('sources: ["vendor-review.md"]');
    await expect(
      importDocument(context(), {
        fileName: "x/vendor-review.md",
        bytes: new TextEncoder().encode(doc),
      }),
    ).rejects.toThrow(/already exists/);
    await expect(
      importDocument(context(), { fileName: "a.pdf", bytes: new Uint8Array([37, 80, 68, 70]) }),
    ).rejects.toThrow(/pdftotext/);
    const text = await importDocument(context(), {
      fileName: "notes.txt",
      bytes: new TextEncoder().encode(
        Array.from({ length: 40 }, (_, i) => `para ${i} ${"w ".repeat(150)}`).join("\n\n"),
      ),
      title: "Long notes",
    });
    expect(text.sections.length).toBeGreaterThan(1);
    expect(text.sections[0]).toBe("Sources/long-notes/01-part-1.md");
  });

  it("names files lowercase-hyphen in any script and dates in the owner's zone", () => {
    expect(slugName("Bee Server  Setup!.md")).toBe("bee-server-setup");
    expect(slugName("ঢাকা স্টক")).toBe("ঢাকা-স্টক");
    expect(todayIn("Asia/Dhaka", new Date("2026-11-27T19:30:00Z"))).toBe("2026-11-28");
    expect(todayIn(undefined, new Date("2026-11-27T19:30:00Z"))).toBe("2026-11-27");
  });
});
