import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createDb, runAsSystem, runAsTenant } from "@rakazo/db";
import { afterAll, describe, expect, it } from "vitest";
import type { Embedder } from "../memory-ledger/embeddings.js";
import { knowledgeConfig } from "./config.js";
import { runKnowledgeIndexPass } from "./indexer.js";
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
      expect(calls.length).toBe(3); // tunnel: intro + Ports; home: one
      const store = createKnowledgeStore(prisma);
      const notes = await system(() => store.listNotes(spaceId));
      expect(notes.map((note) => [note.path, note.chunkCount, note.error !== null])).toEqual([
        ["bad.md", 0, true],
        ["concepts/tunnel.md", 2, false],
        ["home.md", 1, false],
      ]);

      // Nothing changed: no file read again, no embedding.
      const [second] = await pass();
      expect(second).toMatchObject({ changed: 0 }); // the unreadable note waits for a change
      expect(calls.length).toBe(3);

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
      expect(calls.length).toBe(4);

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
      expect(outage).toMatchObject({ changed: 1, missingEmbeddings: 1 });
      const missing = (await system(() => store.listNotes(spaceId))).find(
        (note) => note.path === "concepts/new.md",
      );
      expect(missing?.missingEmbeddings).toBe(1);
      const [recovered] = await pass();
      expect(recovered).toMatchObject({ changed: 1, embedded: 1, missingEmbeddings: 0 });
      const state = await system(() => store.indexState(spaceId));
      expect(state).toMatchObject({ filesSeen: 3, lastError: null });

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
});
