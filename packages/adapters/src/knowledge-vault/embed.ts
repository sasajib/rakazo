import type { Embedder, FetchLike } from "../memory-ledger/embeddings.js";
import { createEmbedder } from "../memory-ledger/embeddings.js";
import type { KnowledgeConfig } from "./config.js";

/** At most `limit` calls at once; the rest wait their turn. */
export function semaphore(limit: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    active += 1;
    try {
      return await fn();
    } finally {
      active -= 1;
      waiting.shift()?.();
    }
  };
}

const pause = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

/**
 * The deployment's embedding service (the memory ledger's: MEMORY_EMBEDDINGS_URL, bge-m3) with
 * the vault's own timeout, a few repeats with a growing pause, and a cap on calls at once so an
 * index pass never crowds out the embeddings live runs wait for. Never throws.
 */
export function knowledgeEmbedder(
  config: Pick<KnowledgeConfig, "embeddings" | "embedRetries" | "concurrency">,
  fetchImpl?: FetchLike,
): (Embedder & { retrying: Embedder }) | undefined {
  const base = createEmbedder(config.embeddings, fetchImpl);
  if (!base) return undefined;
  const slot = semaphore(config.concurrency);
  return {
    embed: (text, signal) => base.embed(text, signal),
    retrying: {
      embed: (text, signal) =>
        slot(async () => {
          for (let attempt = 0; ; attempt += 1) {
            const vector = await base.embed(text, signal);
            if (vector || attempt >= config.embedRetries || signal?.aborted) return vector;
            await pause(500 * 2 ** attempt, signal);
          }
        }),
    },
  };
}
