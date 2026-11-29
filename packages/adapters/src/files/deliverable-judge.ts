/**
 * Fork (FORK.md 1.47): which of a run's files are deliverables for the person. A small model
 * decides, inside a time limit; every way it can fail ends in `safeDefaultDeliverables` (the files
 * the reply itself names). The deny rule for credential-looking files ran before this is called.
 */

import type { ProducedFileCandidate } from "@rakazo/core";
import {
  DELIVERABLE_JUDGE_INSTRUCTIONS,
  deliverableJudgePayload,
  judgedDeliverables,
  safeDefaultDeliverables,
} from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import * as z from "zod";
import { asJudgeEndpoint } from "../judges/request-options.js";
import { judgeQueueWaitMs, scheduleJudge } from "../judges/scheduler.js";
import { ledgerConfig } from "../memory-ledger/config.js";
import type { FetchLike } from "../memory-ledger/embeddings.js";
import { chatWithBudget, envModelEndpoint } from "../memory-ledger/model.js";
import { parseModelJson } from "../models/model-json.js";
import type { ArtifactsConfig } from "./artifacts-config.js";

const Answer = z.object({
  deliverables: z.array(z.number()),
  confidence: z.number().optional(),
});

export type DeliverableVerdict =
  | "judge"
  | "default_off"
  | "default_no_endpoint"
  | "default_error"
  | "default_unusable"
  | "default_single";

export async function judgeDeliverables<T extends ProducedFileCandidate>(
  reply: string,
  files: T[],
  config: Pick<ArtifactsConfig, "judge" | "judgeTimeoutMs" | "judgeMinConfidence">,
  options: { fetchImpl?: FetchLike; env?: Record<string, string | undefined> } = {},
): Promise<{ picked: T[]; verdict: DeliverableVerdict; ms: number }> {
  const started = Date.now();
  const fallback = (verdict: DeliverableVerdict) => {
    const result = { picked: safeDefaultDeliverables(files), verdict, ms: Date.now() - started };
    getLogger().info("artifact.deliverable_judged", {
      "judge.verdict": verdict,
      "judge.ms": result.ms,
      "judge.candidates": files.length,
      "judge.picked": result.picked.length,
    });
    return result;
  };
  if (files.length === 0) return { picked: [], verdict: "default_single", ms: 0 };
  if (!config.judge) return fallback("default_off");
  // Fork (FORK.md 1.53): with the judges' model when JUDGE_MODEL is set.
  const endpoint = asJudgeEndpoint(
    envModelEndpoint(ledgerConfig(options.env ?? process.env).model),
    options.env ?? process.env,
  );
  if (!endpoint) return fallback("default_no_endpoint");
  // Fork (FORK.md 1.52): recording, p2 of the process's judge scheduler.
  return scheduleJudge(
    {
      name: "deliverable",
      priority: "p2",
      env: options.env,
      // Nothing asks again for a run's files, and a chip that appears minutes after the reply
      // helps nobody: past this the files the reply names are attached (the safe default).
      queueWaitMs: Math.min(60_000, judgeQueueWaitMs("p2", options.env)),
    },
    async () => {
      try {
        const answer = await chatWithBudget({
          fetchImpl: options.fetchImpl ?? (fetch as unknown as FetchLike),
          url: `${endpoint.baseUrl.replace(/\/+$/, "")}/chat/completions`,
          endpoint,
          judge: true,
          messages: [
            { role: "system", content: DELIVERABLE_JUDGE_INSTRUCTIONS },
            { role: "user", content: deliverableJudgePayload(reply, files) },
          ],
          maxTokens: 4_000,
          timeoutMs: config.judgeTimeoutMs,
          budgetMs: config.judgeTimeoutMs,
          retries: 0,
          retryEvent: "artifact.deliverable_judge_retry",
        });
        if (!answer.ok || typeof answer.content !== "string") return fallback("default_error");
        const picked = judgedDeliverables(
          files,
          parseModelJson(answer.content, Answer) ?? undefined,
          config.judgeMinConfidence,
        );
        if (!picked) return fallback("default_unusable");
        const ms = Date.now() - started;
        getLogger().info("artifact.deliverable_judged", {
          "judge.verdict": "judge",
          "judge.ms": ms,
          "judge.candidates": files.length,
          "judge.picked": picked.length,
        });
        return { picked, verdict: "judge", ms };
      } catch {
        return fallback("default_error");
      }
    },
    () => fallback("default_error"),
  );
}
