import { describe, expect, it } from "vitest";
import {
  chunkEmbeddingText,
  chunkNote,
  noteEmbeddingText,
  parseNote,
  splitFrontmatter,
} from "./markdown.js";

const NOTE = `---
title: Bee Server Setup
created: 2026-10-27
updated: 2026-11-01
type: concept
tags: [runbook, infra]
---

# Bee Server Setup

Intro line about [[hermes-agent-setup]] and [[octop|Octop agent]].

## Ports

Services listen on 127.0.0.1 only. #self-hosted

### Tunnel

Cloudflare tunnel exposes the dashboard. See [[bee-server-setup#Ports]].

\`\`\`bash
# not a heading
echo [[not-a-link-in-code]] #nottag
\`\`\`

## Empty

### Child

Child text.
`;

describe("knowledge vault markdown (fork 1.44)", () => {
  it("reads title, tags, wikilinks and headings, skipping code blocks", () => {
    const note = parseNote("concepts/bee-server-setup.md", NOTE);
    expect(note.title).toBe("Bee Server Setup");
    expect(note.tags.sort()).toEqual(["infra", "runbook", "self-hosted"]);
    expect(note.links).toEqual(["hermes-agent-setup", "octop", "bee-server-setup"]);
    expect(note.headings).toEqual(["Bee Server Setup", "Ports", "Tunnel", "Empty", "Child"]);
    expect(note.frontmatter.type).toBe("concept");
  });

  it("falls back to the first H1, then the file name, for the title", () => {
    expect(parseNote("a/b.md", "# Heading One\n\ntext").title).toBe("Heading One");
    expect(parseNote("a/my-note.md", "just text").title).toBe("my-note");
    // A broken header is kept out of the body and does not throw.
    const broken = splitFrontmatter("---\n: : :\n---\nbody");
    expect(broken.body).toBe("body");
  });

  it("chunks by heading path, drops heading-only sections, keeps code with its section", () => {
    const { body } = parseNote("x.md", NOTE);
    const chunks = chunkNote(body, 1_500);
    expect(chunks.map((chunk) => chunk.heading)).toEqual([
      "Bee Server Setup",
      "Bee Server Setup > Ports",
      "Bee Server Setup > Ports > Tunnel",
      "Bee Server Setup > Empty > Child",
    ]);
    expect(chunks[2]?.text).toContain("# not a heading");
    expect(chunkEmbeddingText("T", { heading: "A > B", text: "x" })).toBe("T — A > B\n\nx");
  });

  it("cuts a long section under the cap at paragraph, then line, boundaries", () => {
    const paragraph = "word ".repeat(80).trim(); // 399 chars
    const body = `## Long\n\n${Array.from({ length: 10 }, () => paragraph).join("\n\n")}\n\n${"x".repeat(1_000)}`;
    const chunks = chunkNote(body, 500);
    expect(chunks.length).toBeGreaterThan(8);
    for (const chunk of chunks) {
      expect(chunk.text.length).toBeLessThanOrEqual(500);
      expect(chunk.heading).toBe("Long");
    }
    expect(chunks.map((chunk) => chunk.position)).toEqual(chunks.map((_, index) => index));
  });

  it("describes a note as a whole by its title and opening: headings as words, no code, capped", () => {
    const body = "# Bee\n\nHome server.\n\n```sh\nsecret --flag\n```\n\n## Ports\n\n9119 only.\n";
    expect(noteEmbeddingText("Bee Server", body)).toBe(
      "Bee Server\n\nBee Home server. Ports 9119 only.",
    );
    const long = noteEmbeddingText("T", `${"word ".repeat(400)}\n\n## Late\n\ntail`);
    expect(long.length).toBeLessThanOrEqual(3 + 800);
    expect(long).not.toContain("tail");
    expect(noteEmbeddingText("Only title", "")).toBe("Only title");
  });
});
