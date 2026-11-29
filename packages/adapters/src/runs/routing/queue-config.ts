/**
 * Fork (FORK.md 1.48): settings of the chat work queue. Everything is on unless its switch is set
 * to 0 / false / off. Values are read by literal name so the compose-env test can see each key.
 */
import { judgeBudgetMs } from "@rakazo/core";

export interface QueueConfig {
  /**
   * `CHAT_QUEUE=0`: no queue view and no queue changes; "send as queued" is an ordinary send (the
   * judge routes it), and tasks wait only by the chat's capacity, as before.
   */
  enabled: boolean;
  /** `CHAT_QUEUE_MERGE_MODEL=0`: merged items are joined one after another; no model writes a brief. */
  mergeModel: boolean;
  /** Wall time of the merge call; past it the items are joined plainly. */
  mergeTimeoutMs: number;
  /** `CHAT_QUEUE_AGENT_VIEW=0`: runs are not told what waits in, or was removed from, the queue. */
  agentView: boolean;
}

function on(setting: string | undefined): boolean {
  const flag = setting?.trim().toLowerCase();
  return !(flag === "0" || flag === "false" || flag === "off" || flag === "no");
}

function intEnv(setting: string | undefined, fallback: number, min: number, max: number): number {
  const raw = setting?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

export function queueConfig(env: Record<string, string | undefined> = process.env): QueueConfig {
  return {
    enabled: on(env.CHAT_QUEUE),
    mergeModel: on(env.CHAT_QUEUE_MERGE_MODEL),
    // Integration 1129: an "interactive" judge (judge-budget.ts): he pressed Merge and watches.
    mergeTimeoutMs: judgeBudgetMs("interactive", env.CHAT_QUEUE_MERGE_TIMEOUT_MS, env, {
      min: 1_000,
      max: 60_000,
    }),
    agentView: on(env.CHAT_QUEUE_AGENT_VIEW),
  };
}
