/**
 * Fork (FORK.md 1.52): for evaluations and measurements only. The judge endpoint (a gateway)
 * answers a request it has seen before from a cache in about a second, whatever its load, so a
 * second run of an eval set measures the cache and not the model. Real traffic is never a repeat.
 * This wraps `fetch` and ends the last message of each request with a few spaces and tabs that
 * differ per call: nothing a model reads as content, enough to make the request new.
 */
import { randomBytes } from "node:crypto";
import type { FetchLike } from "../../memory-ledger/embeddings.js";

function mark(): string {
  let out = "\n";
  for (const byte of randomBytes(3))
    for (let bit = 0; bit < 8; bit += 1) out += (byte >> bit) & 1 ? "\t" : " ";
  return out;
}

export const uncachedFetch: FetchLike = ((url: string, init: { body?: unknown }) => {
  if (typeof init?.body !== "string") return (fetch as unknown as FetchLike)(url, init as never);
  try {
    const body = JSON.parse(init.body) as { messages?: Array<{ content?: unknown }> };
    const last = body.messages?.at(-1);
    if (last && typeof last.content === "string") last.content = `${last.content}${mark()}`;
    return (fetch as unknown as FetchLike)(url, { ...init, body: JSON.stringify(body) } as never);
  } catch {
    return (fetch as unknown as FetchLike)(url, init as never);
  }
}) as unknown as FetchLike;
