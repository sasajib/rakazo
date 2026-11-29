import {
  concatenatedMerge,
  parseMergedBrief,
  QUEUE_MERGE_INSTRUCTIONS,
  queueMergeInput,
} from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { scheduleJudge } from "../../judges/scheduler.js";
import type { FetchLike } from "../../memory-ledger/embeddings.js";
import { chatWithBudget } from "../../memory-ledger/model.js";
import type { QueueConfig } from "./queue-config.js";
import { queueConfig } from "./queue-config.js";
import { routingConfig } from "./routing-config.js";
import { routingJudgeEndpoint } from "./routing-judge.js";

export type MergeBasis = "model" | "off" | "no_model" | "timeout" | "error" | "unusable" | "single";

/**
 * Fork (FORK.md 1.48): one brief out of several queued requests, written by the routing judge's
 * model (1.42 plumbing: same endpoint, one bounded call, no retries). Never throws and never takes
 * longer than `CHAT_QUEUE_MERGE_TIMEOUT_MS`. The safe default on a missing model, an error, the
 * timeout or an answer that lost a number, link, path or quoted text of a request (or is far longer
 * or shorter than what went in) is the requests one after another, in order: nothing is lost,
 * nothing is invented. Logs the basis and the time, never the text.
 */
export async function writeMergedBrief(
  texts: readonly string[],
  config: QueueConfig = queueConfig(),
  options: {
    fetchImpl?: FetchLike;
    env?: Record<string, string | undefined>;
  } = {},
): Promise<{ brief: string; basis: MergeBasis; ms: number; model?: string }> {
  const started = Date.now();
  const fallback = concatenatedMerge(texts);
  const done = (basis: MergeBasis, brief = fallback, model?: string) => {
    const ms = Date.now() - started;
    getLogger().info("chat_queue.merge_written", {
      "merge.basis": basis,
      "merge.items": texts.length,
      "merge.ms": ms,
      "merge.model": model,
    });
    return { brief, basis, ms, ...(model ? { model } : {}) };
  };
  if (texts.filter((text) => text.trim()).length < 2) return done("single");
  if (!config.mergeModel) return done("off");
  const env = options.env ?? process.env;
  const endpoint = routingJudgeEndpoint(routingConfig(env), env);
  if (!endpoint) return done("no_model");
  // Fork (FORK.md 1.52): he pressed a button and watches: p1 of the process's judge scheduler.
  return scheduleJudge(
    { name: "queue_merge", priority: "p1", env },
    async () => {
      const deadline = AbortSignal.timeout(config.mergeTimeoutMs);
      try {
        const call = chatWithBudget({
          fetchImpl: options.fetchImpl ?? (fetch as unknown as FetchLike),
          url: `${endpoint.baseUrl.replace(/\/+$/, "")}/chat/completions`,
          endpoint,
          judge: true,
          messages: [
            { role: "system", content: QUEUE_MERGE_INSTRUCTIONS },
            { role: "user", content: queueMergeInput(texts) },
          ],
          maxTokens: 3_000,
          timeoutMs: config.mergeTimeoutMs,
          budgetMs: config.mergeTimeoutMs,
          retries: 0,
          signal: deadline,
          retryEvent: "chat_queue.merge_retry",
        });
        // The deadline also ends a call that ignores its own signal.
        const timedOut = new Promise<"timeout">((resolve) => {
          if (deadline.aborted) resolve("timeout");
          deadline.addEventListener("abort", () => resolve("timeout"), { once: true });
        });
        const got = await Promise.race([call, timedOut]);
        if (got === "timeout") return done("timeout", fallback, endpoint.model);
        if (!got.ok) return done(deadline.aborted ? "timeout" : "error", fallback, endpoint.model);
        const brief = parseMergedBrief(typeof got.content === "string" ? got.content : "", texts);
        return brief
          ? done("model", brief, endpoint.model)
          : done("unusable", fallback, endpoint.model);
      } catch {
        return done(deadline.aborted ? "timeout" : "error", fallback, endpoint.model);
      }
    },
    () => done("timeout", fallback, endpoint.model),
  );
}
