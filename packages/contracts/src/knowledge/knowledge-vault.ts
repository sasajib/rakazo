/**
 * Fork (1.44): the owner's knowledge vault as the app shows it. Read-only: the owner edits his
 * notes in Obsidian; the agents write through their tools. Only a Space the deployment gives the
 * vault (KNOWLEDGE_VAULT_PATH, KNOWLEDGE_VAULT_SPACES) has anything to show.
 */
import { oc } from "@orpc/contract";
import * as z from "zod";

export const KnowledgeVaultStatusSchema = z.object({
  /** The deployment gives this Space a vault. */
  enabled: z.boolean(),
  /** Agents may create and append notes (KNOWLEDGE_VAULT_WRITE). */
  write: z.boolean(),
  /** The worker indexes the vault (KNOWLEDGE_VAULT_INDEX). */
  indexing: z.boolean(),
  intervalMs: z.number().int(),
  notes: z.number().int(),
  chunks: z.number().int(),
  /** Chunks still waiting for a vector (the embedding service was down or slow). */
  missingEmbeddings: z.number().int(),
  /** Notes the index could not read. */
  errors: z.number().int(),
  lastPassAt: z.string().nullable(),
  lastPassMs: z.number().int().nullable(),
  /** The last pass's own failure (vault folder missing, database error), if any. */
  lastError: z.string().nullable(),
});
export type KnowledgeVaultStatus = z.infer<typeof KnowledgeVaultStatusSchema>;

export const KnowledgeVaultNoteSchema = z.object({
  path: z.string(),
  title: z.string(),
  tags: z.array(z.string()),
  links: z.number().int(),
  chunks: z.number().int(),
  missingEmbeddings: z.number().int(),
  error: z.string().nullable(),
  size: z.number().int(),
  mtime: z.string(),
  indexedAt: z.string(),
});
export type KnowledgeVaultNote = z.infer<typeof KnowledgeVaultNoteSchema>;

export const KnowledgeVaultNotesInput = z.object({
  /** Words in the path or title. */
  filter: z.string().max(200).optional(),
  limit: z.number().int().min(1).max(1000).optional(),
});

export const KnowledgeVaultSearchInput = z.object({
  query: z.string().min(1).max(500),
  limit: z.number().int().min(1).max(20).optional(),
});

export const KnowledgeVaultSearchSchema = z.object({
  method: z.enum(["meaning+words", "words"]),
  ms: z.number().int(),
  results: z.array(
    z.object({
      path: z.string(),
      title: z.string(),
      heading: z.string(),
      excerpt: z.string(),
      score: z.number(),
      similarity: z.number().optional(),
      match: z.enum(["meaning", "words", "both"]),
    }),
  ),
});
export type KnowledgeVaultSearch = z.infer<typeof KnowledgeVaultSearchSchema>;

export const knowledgeVaultProcedures = {
  status: oc.output(KnowledgeVaultStatusSchema),
  notes: oc
    .input(KnowledgeVaultNotesInput)
    .output(z.object({ notes: z.array(KnowledgeVaultNoteSchema) })),
  /** The same search the agents' knowledge_search runs. */
  search: oc.input(KnowledgeVaultSearchInput).output(KnowledgeVaultSearchSchema),
};
