// Fork (1.44): the owner's knowledge vault (see config.ts).

export type { KnowledgeConfig } from "./config.js";
export { knowledgeConfig, knowledgeVaultForSpace } from "./config.js";
export { knowledgeEmbedder } from "./embed.js";
export {
  indexNote,
  indexVaultForSpace,
  indexVaultNoteNow,
  runKnowledgeIndexPass,
  startKnowledgeIndexer,
} from "./indexer.js";
export { chunkNote, parseNote } from "./markdown.js";
export type { VaultRefusal } from "./paths.js";
export { normalizeVaultPath, resolveInVault, scanVault, VaultPathError } from "./paths.js";
export { KNOWLEDGE_MIN_SIMILARITY, searchKnowledge } from "./search.js";
export { createKnowledgeStore } from "./store.js";
