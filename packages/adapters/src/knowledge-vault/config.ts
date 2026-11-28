import { ledgerConfig } from "../memory-ledger/config.js";

/**
 * Fork (1.44): the owner's knowledge vault (an Obsidian folder of markdown notes) as a second
 * brain for every agent of the configured Spaces. One vault per deployment, mounted read-write
 * into the api and worker containers at KNOWLEDGE_VAULT_PATH. Everything here is off unless that
 * path is set; each part has its own switch. Keys are read by literal name so the compose
 * allowlist test can see them.
 */
export interface KnowledgeConfig {
  /** KNOWLEDGE_VAULT_PATH is set and KNOWLEDGE_VAULT is not 0. */
  enabled: boolean;
  /** The vault's folder inside the container (absolute). */
  path: string | undefined;
  /** Spaces whose agents get the vault; undefined = every Space. */
  spaces: string[] | undefined;
  /** knowledge_write / knowledge_import offered (KNOWLEDGE_VAULT_WRITE=0 = read-only). */
  write: boolean;
  /** The worker's index loop runs (KNOWLEDGE_VAULT_INDEX=0 = no indexing; search then finds nothing new). */
  index: boolean;
  intervalMs: number;
  /** Embedding requests at once during a pass (the endpoint is shared with live runs). */
  concurrency: number;
  embeddings: {
    url: string | undefined;
    model: string;
    apiKey: string | undefined;
    timeoutMs: number;
  };
  embedRetries: number;
  /** The query's embedding is waited for at most this long; then search is by words only. */
  searchTimeoutMs: number;
  /** Characters per indexed chunk (a section longer than this is split by paragraphs). */
  chunkChars: number;
  /** One line about the vault in the turn prompt's tool guidance (KNOWLEDGE_VAULT_GUIDANCE=0 = none). */
  guidance: boolean;
}

type Env = Record<string, string | undefined>;

const off = (value: string | undefined) => /^(0|off|false|no)$/i.test(value?.trim() ?? "");
const int = (value: string | undefined, fallback: number, min: number, max: number) => {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
};

export function knowledgeConfig(env: Env = process.env): KnowledgeConfig {
  const path = env.KNOWLEDGE_VAULT_PATH?.trim() || undefined;
  const spaces = (env.KNOWLEDGE_VAULT_SPACES ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const embeddings = ledgerConfig(env).embeddings;
  const enabled = Boolean(path) && !off(env.KNOWLEDGE_VAULT);
  return {
    enabled,
    path,
    spaces: spaces.length ? spaces : undefined,
    write: enabled && !off(env.KNOWLEDGE_VAULT_WRITE),
    index: enabled && !off(env.KNOWLEDGE_VAULT_INDEX),
    intervalMs: int(env.KNOWLEDGE_VAULT_INDEX_INTERVAL_MS, 60_000, 5_000, 3_600_000),
    concurrency: int(env.KNOWLEDGE_VAULT_INDEX_CONCURRENCY, 2, 1, 8),
    embeddings: {
      ...embeddings,
      timeoutMs: int(env.KNOWLEDGE_VAULT_EMBED_TIMEOUT_MS, 15_000, 500, 120_000),
    },
    embedRetries: int(env.KNOWLEDGE_VAULT_EMBED_RETRIES, 2, 0, 5),
    searchTimeoutMs: int(env.KNOWLEDGE_VAULT_SEARCH_TIMEOUT_MS, 3_000, 100, 30_000),
    chunkChars: int(env.KNOWLEDGE_VAULT_CHUNK_CHARS, 1_500, 300, 3_800),
    guidance: enabled && !off(env.KNOWLEDGE_VAULT_GUIDANCE),
  };
}

/** The vault is offered to this Space's agents. */
export function knowledgeVaultForSpace(spaceId: string, config = knowledgeConfig()): boolean {
  return config.enabled && (!config.spaces || config.spaces.includes(spaceId));
}
