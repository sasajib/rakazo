import {
  createKnowledgeStore,
  knowledgeConfig,
  knowledgeEmbedder,
  knowledgeVaultForSpace,
  searchKnowledge,
} from "@rakazo/adapters";
import type { KnowledgeVaultSearch, KnowledgeVaultStatus } from "@rakazo/contracts";

/**
 * Fork (1.44): the owner's view of the knowledge vault index: status, notes, and the search the
 * agents run. Read-only, and only for a Space the deployment gives the vault; the queries run in
 * the caller's tenant context, so row security keeps every Space to its own index.
 */
export function createKnowledgeVaultService(prisma: Parameters<typeof createKnowledgeStore>[0]) {
  const store = createKnowledgeStore(prisma);
  return {
    async status(actor: { spaceId: string }): Promise<KnowledgeVaultStatus> {
      const config = knowledgeConfig();
      const enabled = knowledgeVaultForSpace(actor.spaceId, config);
      const empty = { notes: 0, chunks: 0, missingEmbeddings: 0, errors: 0 };
      const [counts, state] = enabled
        ? await Promise.all([store.counts(actor.spaceId), store.indexState(actor.spaceId)])
        : [empty, undefined];
      return {
        enabled,
        write: enabled && config.write,
        indexing: enabled && config.index,
        intervalMs: config.intervalMs,
        ...counts,
        lastPassAt: state?.lastPassAt ? new Date(state.lastPassAt).toISOString() : null,
        lastPassMs: state?.lastPassMs ?? null,
        lastError: state?.lastError ?? null,
      };
    },

    async notes(actor: { spaceId: string }, input: { filter?: string; limit?: number }) {
      if (!knowledgeVaultForSpace(actor.spaceId)) return { notes: [] };
      const rows = await store.browseNotes(
        actor.spaceId,
        input.filter?.trim() || undefined,
        input.limit ?? 500,
      );
      return {
        notes: rows.map((row) => ({
          path: row.path,
          title: row.title,
          tags: row.tags ?? [],
          links: row.links?.length ?? 0,
          chunks: row.chunkCount,
          missingEmbeddings: row.missingEmbeddings,
          error: row.error,
          size: row.size,
          mtime: new Date(row.mtime).toISOString(),
          indexedAt: new Date(row.indexedAt).toISOString(),
        })),
      };
    },

    async search(
      actor: { spaceId: string },
      input: { query: string; limit?: number },
    ): Promise<KnowledgeVaultSearch> {
      const config = knowledgeConfig();
      if (!knowledgeVaultForSpace(actor.spaceId, config))
        return { method: "words", ms: 0, results: [] };
      return searchKnowledge(
        { store, embedder: knowledgeEmbedder(config) },
        {
          spaceId: actor.spaceId,
          query: input.query,
          limit: input.limit,
          timeoutMs: config.searchTimeoutMs,
        },
      );
    },
  };
}
