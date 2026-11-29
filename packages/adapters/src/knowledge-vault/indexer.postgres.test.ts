import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createDb, runAsSystem, runAsTenant } from "@rakazo/db";
import { afterAll, describe, expect, it } from "vitest";
import type { Embedder } from "../memory-ledger/embeddings.js";
import { knowledgeConfig } from "./config.js";
import { runKnowledgeIndexPass } from "./indexer.js";
import { noteEmbeddingText } from "./markdown.js";
import { searchKnowledge } from "./search.js";
import { createKnowledgeStore } from "./store.js";

const postgres =
  process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL ? describe : describe.skip;

/** A deterministic stand-in for bge-m3: one dimension per word (hashed), normalized. */
export function wordEmbedder(fail?: (text: string) => boolean) {
  const calls: string[] = [];
  const embedder: Embedder = {
    async embed(text) {
      calls.push(text);
      if (fail?.(text)) return undefined;
      const vector = new Array<number>(1024).fill(0);
      for (const word of text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []) {
        let hash = 0;
        for (const char of word) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
        vector[hash % 1024]! += 1;
      }
      const norm = Math.hypot(...vector) || 1;
      return vector.map((value) => value / norm);
    },
  };
  return { embedder, calls };
}

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

postgres("knowledge vault index (PostgreSQL, fork 1.44)", () => {
  it("indexes changed notes only, removes deleted ones, keeps Spaces apart, one pass at a time", async () => {
    const { prisma, pool } = createDb(process.env.DATABASE_URL!);
    const id = `kb-${randomUUID()}`;
    const organizationId = `${id}-org`;
    const spaceId = `${id}-space`;
    const otherSpaceId = `${id}-other`;
    const userId = `${id}-user`;
    const vault = await mkdtemp(path.join(tmpdir(), "kb-index-"));
    dirs.push(vault);
    const system = <T>(fn: () => Promise<T>) => runAsSystem("test fixture", fn);
    try {
      await system(async () => {
        await prisma.user.create({
          data: { id: userId, name: "Owner", email: `${id}@rakazo.test` },
        });
        await prisma.organization.create({
          data: { id: organizationId, slug: organizationId, name: "KB", createdAt: new Date() },
        });
        await prisma.space.create({ data: { id: spaceId, organizationId, name: "Space" } });
        await prisma.space.create({ data: { id: otherSpaceId, organizationId, name: "Other" } });
      });
      await mkdir(path.join(vault, "concepts"), { recursive: true });
      await writeFile(
        path.join(vault, "concepts", "tunnel.md"),
        "---\ntitle: Tunnel\ntags: [infra]\n---\n# Tunnel\n\nCloudflare tunnel for the dashboard. [[bee]]\n\n## Ports\n\nPort 9119 only.\n",
      );
      await writeFile(path.join(vault, "home.md"), "# Index\n\n- [[tunnel]]\n");
      // The vault's own catalog and log are not indexed.
      await writeFile(path.join(vault, "index.md"), "# Wiki Index\n");
      await writeFile(path.join(vault, "log.md"), "# Wiki Log\n");
      await writeFile(path.join(vault, "bad.md"), Buffer.from([0xff, 0xfe, 0x00, 0x41]));
      const config = {
        ...knowledgeConfig({ KNOWLEDGE_VAULT_PATH: vault }),
        spaces: [spaceId],
      };
      const { embedder, calls } = wordEmbedder();
      const pass = () => system(() => runKnowledgeIndexPass({ prisma, config, embedder }));

      const [first] = await pass();
      expect(first).toMatchObject({ spaceId, files: 3, changed: 3, removed: 0 });
      expect(first?.errors).toEqual([expect.stringContaining("bad.md: The note is not UTF-8")]);
      // tunnel: intro + Ports; home: one; plus one note-level vector for each of the two notes.
      expect(calls.length).toBe(5);
      expect(first).toMatchObject({ embedded: 3, missingNoteVectors: 0 });
      const store = createKnowledgeStore(prisma);
      const notes = await system(() => store.listNotes(spaceId));
      expect(
        notes.map((note) => [
          note.path,
          note.chunkCount,
          note.error !== null,
          note.embeddingHash !== null,
        ]),
      ).toEqual([
        ["bad.md", 0, true, false],
        ["concepts/tunnel.md", 2, false, true],
        ["home.md", 1, false, true],
      ]);

      // Nothing changed: no file read again, no embedding.
      const [second] = await pass();
      expect(second).toMatchObject({ changed: 0 }); // the unreadable note waits for a change
      expect(calls.length).toBe(5);

      // Same content, new time: touched, not embedded. One section edited: only it is embedded.
      const later = new Date(Date.now() + 60_000);
      await utimes(path.join(vault, "home.md"), later, later);
      await writeFile(
        path.join(vault, "concepts", "tunnel.md"),
        "---\ntitle: Tunnel\ntags: [infra]\n---\n# Tunnel\n\nCloudflare tunnel for the dashboard. [[bee]]\n\n## Ports\n\nPort 9119 and 9120.\n",
      );
      await rm(path.join(vault, "bad.md"));
      const [third] = await pass();
      expect(third).toMatchObject({ changed: 1, removed: 1, embedded: 1, reused: 1 });
      expect(calls.length).toBe(7); // the edited section and the note as a whole (its text changed)

      // Row security: the other Space and a tenant of it see nothing.
      const tenantRows = await runAsTenant({ spaceId: otherSpaceId, userId }, () =>
        store.keywordSearch(otherSpaceId, "tunnel", 5),
      );
      expect(tenantRows).toEqual([]);
      const crossRead = await runAsTenant({ spaceId: otherSpaceId, userId }, () =>
        prisma.$queryRawUnsafe<unknown[]>(
          `SELECT "id" FROM knowledge_chunks WHERE "spaceId" = $1`,
          spaceId,
        ),
      );
      expect(crossRead).toEqual([]);
      const ownHits = await runAsTenant({ spaceId, userId }, () =>
        store.keywordSearch(spaceId, "cloudflare dashboards", 5),
      );
      expect(ownHits[0]).toMatchObject({ path: "concepts/tunnel.md", heading: "Tunnel" });

      // A pass another process holds is skipped, not run twice.
      expect(await system(() => store.claimPass(spaceId, "other-worker", 60_000))).toBe(true);
      const [held] = await pass();
      expect(held?.skipped).toBe("lease_held");
      await system(() =>
        store.finishPass(spaceId, "other-worker", {
          ms: 1,
          filesSeen: 0,
          filesChanged: 0,
          filesRemoved: 0,
          chunks: 0,
          error: null,
        }),
      );

      // Embedding service down: chunks are stored without vectors and retried next pass.
      await writeFile(path.join(vault, "concepts", "new.md"), "# New\n\nFresh note text.\n");
      const down = wordEmbedder(() => true);
      const [outage] = await system(() =>
        runKnowledgeIndexPass({ prisma, config, embedder: down.embedder }),
      );
      expect(outage).toMatchObject({ changed: 1, missingEmbeddings: 1, missingNoteVectors: 1 });
      const missing = (await system(() => store.listNotes(spaceId))).find(
        (note) => note.path === "concepts/new.md",
      );
      expect(missing?.missingEmbeddings).toBe(1);
      expect(missing?.embeddingHash).toBeNull();
      const [recovered] = await pass();
      expect(recovered).toMatchObject({
        changed: 1,
        embedded: 1,
        missingEmbeddings: 0,
        missingNoteVectors: 0,
      });
      const state = await system(() => store.indexState(spaceId));
      expect(state).toMatchObject({ filesSeen: 3, lastError: null });
      const noteRow = async (notePath: string) =>
        (await system(() => store.listNotes(spaceId))).find((note) => note.path === notePath);
      expect((await noteRow("concepts/new.md"))?.embeddingHash).toEqual(expect.any(String));

      // Only the note-level vector fails: the note is indexed and found by meaning through its
      // section, and the next pass fetches the missing vector without embedding the section again.
      const lateBody = "# Late\n\nZebra crossing schedule.\n";
      await writeFile(path.join(vault, "concepts", "late.md"), lateBody);
      const partial = wordEmbedder((text) => text === noteEmbeddingText("Late", lateBody));
      const [half] = await system(() =>
        runKnowledgeIndexPass({ prisma, config, embedder: partial.embedder }),
      );
      expect(half).toMatchObject({
        changed: 1,
        embedded: 1,
        missingEmbeddings: 0,
        missingNoteVectors: 1,
      });
      expect((await noteRow("concepts/late.md"))?.embeddingHash).toBeNull();
      const found = await runAsTenant({ spaceId, userId }, () =>
        searchKnowledge(
          { store, embedder },
          { spaceId, query: "zebra crossing schedule", timeoutMs: 5_000 },
        ),
      );
      expect(found.results[0]).toMatchObject({ path: "concepts/late.md", match: "both" });
      const before = calls.length;
      const [healed] = await pass();
      expect(healed).toMatchObject({ changed: 1, embedded: 0, reused: 1, missingNoteVectors: 0 });
      expect(calls.length).toBe(before + 1); // the note-level text only
      expect((await noteRow("concepts/late.md"))?.embeddingHash).toEqual(expect.any(String));
      expect(await pass()).toMatchObject([{ changed: 0 }]);
      expect(calls.length).toBe(before + 1);

      // The same text under another path: section and note vectors are reused, nothing is embedded.
      await writeFile(path.join(vault, "late-copy.md"), lateBody);
      const [copied] = await pass();
      expect(copied).toMatchObject({ changed: 1, embedded: 0, reused: 1, missingNoteVectors: 0 });
      expect(calls.length).toBe(before + 1);
      expect((await noteRow("late-copy.md"))?.embeddingHash).toBe(
        (await noteRow("concepts/late.md"))?.embeddingHash,
      );

      // The vault folder gone: the pass records it for the owner's page instead of throwing.
      const gone = { ...config, path: path.join(vault, "missing") };
      expect(await system(() => runKnowledgeIndexPass({ prisma, config: gone, embedder }))).toEqual(
        [],
      );
      expect((await system(() => store.indexState(spaceId)))?.lastError).toMatch(
        /vault folder cannot be read/,
      );
    } finally {
      await system(async () => {
        await prisma.space.deleteMany({ where: { id: { in: [spaceId, otherSpaceId] } } });
        await prisma.organization.deleteMany({ where: { id: organizationId } });
        await prisma.user.deleteMany({ where: { id: userId } });
      });
      await prisma.$disconnect();
      await pool.end();
    }
  });

  it("ranks a note that is about the question above one section of a long note about something else", async () => {
    const { prisma, pool } = createDb(process.env.DATABASE_URL!);
    const id = `kb-${randomUUID()}`;
    const organizationId = `${id}-org`;
    const spaceId = `${id}-space`;
    const userId = `${id}-user`;
    const vault = await mkdtemp(path.join(tmpdir(), "kb-rank-"));
    dirs.push(vault);
    const system = <T>(fn: () => Promise<T>) => runAsSystem("test fixture", fn);
    try {
      await system(async () => {
        await prisma.user.create({
          data: { id: userId, name: "Owner", email: `${id}@rakazo.test` },
        });
        await prisma.organization.create({
          data: { id: organizationId, slug: organizationId, name: "KB", createdAt: new Date() },
        });
        await prisma.space.create({ data: { id: spaceId, organizationId, name: "Space" } });
      });
      // A long note about releases with one section that happens to sit nearest the question,
      // and a short note that is about the question.
      const opening = Array.from(
        { length: 40 },
        (_, index) => `Changelog entry ${index} lists fixes and upgrades shipped that week.`,
      ).join(" ");
      const sections = Array.from(
        { length: 12 },
        (_, index) => `## Part ${index}\n\nMaintenance item number ${index} was closed.\n`,
      ).join("\n");
      await writeFile(
        path.join(vault, "release.md"),
        `# Release\n\n${opening}\n\n${sections}\n## Misc\n\nOrchard pruning calendar.\n`,
      );
      await writeFile(
        path.join(vault, "orchard.md"),
        "# Orchard\n\nPruning calendar for the apple trees, month by month, with notes on tools, weather and harvest.\n",
      );
      const config = { ...knowledgeConfig({ KNOWLEDGE_VAULT_PATH: vault }), spaces: [spaceId] };
      const { embedder } = wordEmbedder();
      const [pass] = await system(() => runKnowledgeIndexPass({ prisma, config, embedder }));
      expect(pass).toMatchObject({ files: 2, missingEmbeddings: 0, missingNoteVectors: 0 });
      const store = createKnowledgeStore(prisma);
      const search = (noteWeight?: number) =>
        runAsTenant({ spaceId, userId }, () =>
          searchKnowledge(
            { store, embedder },
            {
              spaceId,
              query: "orchard pruning calendar",
              timeoutMs: 5_000,
              explain: true,
              ...(noteWeight === undefined ? {} : { noteWeight }),
            },
          ),
        );
      // By sections alone the long note's "Misc" is the nearest text.
      const sectionsOnly = await search(0);
      expect(sectionsOnly.results.map((result) => result.path)).toEqual([
        "release.md",
        "orchard.md",
      ]);
      // With the notes as a whole the note about the question is first; the long note is still
      // listed, by its words, under every meaning hit.
      const blended = await search();
      expect(blended.results.map((result) => [result.path, result.match])).toEqual([
        ["orchard.md", "both"],
        ["release.md", "words"],
      ]);
      expect(blended.results[0]?.noteSimilarity).toBeGreaterThan(0.45);
      // Both hold all three words; the one found by meaning too stays first.
      expect(blended.results[1]?.coverage).toBe(1);
      expect(blended.results[1]?.score).toBeLessThan(blended.results[0]?.score ?? 0);
      // Words (1.44 follow-up): a section sharing one common word of a longer question is scored
      // by that share, a rare name by its rarity. "item" is in 12 sections, "harvest" in one.
      const words = (query: string) =>
        runAsTenant({ spaceId, userId }, () => store.keywordSearch(spaceId, query, 30));
      const common = await words("which item should the gardener sharpen before winter");
      expect(common.length).toBeGreaterThan(0);
      expect(Math.max(...common.map((hit) => hit.coverage ?? 0))).toBeLessThan(0.2);
      const rare = await words("harvest");
      expect(rare.map((hit) => [hit.path, hit.coverage])).toEqual([["orchard.md", 1]]);
      expect(rare[0]?.rarity).toBeGreaterThan(0.9);
      const everywhere = await words("item");
      expect(everywhere[0]?.coverage).toBe(1);
      expect(everywhere[0]?.rarity).toBeLessThan(0.3);
      // Stop words alone match nothing; a title close in spelling is found with its closeness.
      expect(await words("how do the")).toEqual([]);
      const misspelt = await words("orchrad");
      expect(misspelt[0]).toMatchObject({ path: "orchard.md", rarity: 1 });
      expect(misspelt[0]?.coverage).toBeGreaterThanOrEqual(0.5);
      // The same through the search: the common word is not listed beside meaning results.
      const noisy = await runAsTenant({ spaceId, userId }, () =>
        searchKnowledge(
          { store, embedder },
          {
            spaceId,
            query: "which item should the gardener sharpen before winter",
            timeoutMs: 5_000,
          },
        ),
      );
      expect(noisy.results.filter((result) => result.match === "words")).toEqual([]);
      // A note whose note-level vector is missing is ranked by its section alone, never dropped.
      await system(() =>
        prisma.$queryRawUnsafe(
          `UPDATE knowledge_notes SET "embedding" = NULL, "embeddingHash" = NULL WHERE "spaceId" = $1 AND "path" = 'release.md'`,
          spaceId,
        ),
      );
      const unembedded = await search();
      expect(unembedded.results[0]).toMatchObject({ path: "release.md", match: "both" });
      expect(unembedded.results[0]?.noteSimilarity).toBeUndefined();
    } finally {
      await system(async () => {
        await prisma.space.deleteMany({ where: { id: spaceId } });
        await prisma.organization.deleteMany({ where: { id: organizationId } });
        await prisma.user.deleteMany({ where: { id: userId } });
      });
      await prisma.$disconnect();
      await pool.end();
    }
  });
});
