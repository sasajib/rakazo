import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createKnowledgeStore, knowledgeConfig, runKnowledgeIndexPass } from "@rakazo/adapters";
import { createDb, runAsSystem, runAsTenant } from "@rakazo/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createKnowledgeVaultService } from "./knowledge-vault.js";

const postgres =
  process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL ? describe : describe.skip;

/** One dimension per word: enough for the owner's search to find a note by its words. */
const embedder = {
  async embed(text: string) {
    const vector = new Array<number>(1024).fill(0);
    for (const word of text.toLowerCase().match(/[a-z]{3,}/g) ?? []) {
      let hash = 0;
      for (const char of word) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
      vector[hash % 1024] = (vector[hash % 1024] ?? 0) + 1;
    }
    return vector;
  },
};

postgres("knowledge vault view (PostgreSQL, fork 1.44)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("shows a configured Space its own index only; other Spaces see nothing", async () => {
    const { prisma, pool } = createDb(process.env.DATABASE_URL!);
    const id = `kbv-${randomUUID()}`;
    const organizationId = `${id}-org`;
    const spaceId = `${id}-space`;
    const otherSpaceId = `${id}-other`;
    const userId = `${id}-user`;
    const vault = await mkdtemp(path.join(tmpdir(), "kb-view-"));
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
        path.join(vault, "concepts", "ports.md"),
        "# Ports\n\nThe dashboard listens on port 9119.\n",
      );
      await writeFile(path.join(vault, "broken.md"), Buffer.from([0xff, 0xfe]));
      vi.stubEnv("KNOWLEDGE_VAULT_PATH", vault);
      vi.stubEnv("KNOWLEDGE_VAULT_SPACES", spaceId);
      vi.stubEnv("MEMORY_EMBEDDINGS_URL", "");
      vi.stubEnv("STANDING_EMBEDDINGS_URL", "");
      await system(() => runKnowledgeIndexPass({ prisma, config: knowledgeConfig(), embedder }));
      const service = createKnowledgeVaultService(prisma);
      const own = { spaceId, userId };
      const status = await runAsTenant(own, () => service.status(own));
      expect(status).toMatchObject({
        enabled: true,
        notes: 2,
        errors: 1,
        lastError: "1 note(s) failed",
      });
      expect(status.lastPassAt).toEqual(expect.any(String));
      const notes = await runAsTenant(own, () => service.notes(own, {}));
      expect(notes.notes.map((note) => [note.path, note.error !== null])).toEqual([
        ["broken.md", true],
        ["concepts/ports.md", false],
      ]);
      expect(
        (await runAsTenant(own, () => service.notes(own, { filter: "port" }))).notes,
      ).toHaveLength(1);
      // No embedding service configured for the view: the search says it used words only.
      const found = await runAsTenant(own, () => service.search(own, { query: "dashboard port" }));
      expect(found).toMatchObject({ method: "words", results: [{ path: "concepts/ports.md" }] });

      const other = { spaceId: otherSpaceId, userId };
      expect(await runAsTenant(other, () => service.status(other))).toMatchObject({
        enabled: false,
        notes: 0,
      });
      expect((await runAsTenant(other, () => service.notes(other, {}))).notes).toEqual([]);
      // Even naming the other Space, row security returns none of its rows to this tenant.
      vi.stubEnv("KNOWLEDGE_VAULT_SPACES", "");
      const store = createKnowledgeStore(prisma);
      expect(await runAsTenant(other, () => store.browseNotes(spaceId, undefined, 10))).toEqual([]);
      expect(await runAsTenant(other, () => store.counts(spaceId))).toMatchObject({ notes: 0 });
    } finally {
      await system(async () => {
        await prisma.space.deleteMany({ where: { id: { in: [spaceId, otherSpaceId] } } });
        await prisma.organization.deleteMany({ where: { id: organizationId } });
        await prisma.user.deleteMany({ where: { id: userId } });
      });
      await rm(vault, { recursive: true, force: true });
      await prisma.$disconnect();
      await pool.end();
    }
  });
});
