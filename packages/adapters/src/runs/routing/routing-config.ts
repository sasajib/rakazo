/**
 * Fork (FORK.md 1.42): settings of message routing, concurrent chat tasks and the transient retry.
 * Every behaviour is on unless its switch is set to 0 / false / off. Values are read by literal
 * name so the compose-env test can see each key.
 */

export interface RoutingConfig {
  /** `MESSAGE_ROUTING=0`: a message into a busy chat steers the working run, as before. */
  routing: boolean;
  /** `MESSAGE_ROUTING_JUDGE=0`: no model is asked; every uncertain message is an addition. */
  judge: boolean;
  /** Wall time of one judge call, everything included. Steering is held at most this long. */
  judgeTimeoutMs: number;
  /** Model, endpoint and key of the judge; empty = the memory ledger's (1.10). */
  judgeModel: string | undefined;
  judgeUrl: string | undefined;
  judgeApiKey: string | undefined;
  /**
   * Fork (1.43): a judge call unanswered after this long gets a second one beside it (first answer
   * wins). `MESSAGE_ROUTING_JUDGE_HEDGE_MS=0` turns it off.
   */
  judgeHedgeMs: number;
  /** Fork (1.43): byte budget of the judge's input (recent turns and task summaries, bounded). */
  judgeMaxInputBytes: number;
  /**
   * Fork (1.43): `MESSAGE_ROUTING_JUDGE_EARLY=0`: the judge's input is built after the send's
   * commit, as before, instead of inside the send (where the tasks are already loaded), with the
   * call started the moment the message is committed.
   */
  judgeEarly: boolean;
  /**
   * Fork (1.43): `MESSAGE_ROUTING_JUDGE_BRIEF=0`: the judge is not asked to keep its reasoning
   * short (it thinks as long as it likes; slower on long chats).
   */
  judgeBrief: boolean;
  /** Judge confidence below this is not acted on (addition instead). Overrides need more. */
  minConfidence: number;
  overrideMinConfidence: number;
  /** A stop-and-replace override needs this; below it the override only redirects (steers). */
  replaceMinConfidence: number;
  /** `MESSAGE_ROUTING_OPEN_ITEM=0`: an addition is steering only, not also an open-work item. */
  additionOpenItem: boolean;
  /**
   * Fork (1.43): `MESSAGE_ROUTING_ITEM_CLOSE=0`: an addition's open item is left for the agent to
   * tick, as before, instead of being closed when the run that took the message completes after
   * doing it.
   */
  routedItemClose: boolean;
  /**
   * Fork (1.43): `MESSAGE_ROUTING_SINGLE_ACK=0`: a run is asked to acknowledge a mid-task message
   * even when a talk run already answered the person about it.
   */
  singleAck: boolean;
  /**
   * Fork (1.43): `CHAT_PROGRESS_SNAPSHOT=0`: side and concurrent runs get only the task titles line
   * (1.42), not the other tasks' progress and the answers already given in the chat.
   */
  progressSnapshot: boolean;
  /** Byte budget of that snapshot. */
  progressSnapshotMaxBytes: number;
  /** `CHAT_CONCURRENT_TASKS=0`: a new task in a busy chat waits as steering, as before. */
  concurrentTasks: boolean;
  /** Tasks of one agent working at once in one chat; more wait in line. */
  concurrentTasksMax: number;
  /** `RUN_TRANSIENT_RETRY=0`: a run failing on a provider outage fails at once, as before. */
  transientRetry: boolean;
  transientRetryMax: number;
  transientRetryBaseMs: number;
  transientRetryMaxMs: number;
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

function numberEnv(setting: string | undefined, fallback: number, min: number, max: number) {
  const raw = setting?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

function text(setting: string | undefined): string | undefined {
  return setting?.trim() || undefined;
}

export function routingConfig(
  env: Record<string, string | undefined> = process.env,
): RoutingConfig {
  return {
    routing: on(env.MESSAGE_ROUTING),
    judge: on(env.MESSAGE_ROUTING_JUDGE),
    judgeTimeoutMs: intEnv(env.MESSAGE_ROUTING_JUDGE_TIMEOUT_MS, 8_000, 1_000, 30_000),
    judgeModel: text(env.MESSAGE_ROUTING_JUDGE_MODEL),
    judgeUrl: text(env.MESSAGE_ROUTING_JUDGE_URL),
    judgeApiKey: text(env.MESSAGE_ROUTING_JUDGE_API_KEY),
    judgeHedgeMs: intEnv(env.MESSAGE_ROUTING_JUDGE_HEDGE_MS, 4_000, 0, 30_000),
    judgeMaxInputBytes: intEnv(env.MESSAGE_ROUTING_JUDGE_MAX_INPUT_BYTES, 3_000, 1_000, 20_000),
    judgeEarly: on(env.MESSAGE_ROUTING_JUDGE_EARLY),
    judgeBrief: on(env.MESSAGE_ROUTING_JUDGE_BRIEF),
    minConfidence: numberEnv(env.MESSAGE_ROUTING_MIN_CONFIDENCE, 0.6, 0, 1),
    overrideMinConfidence: numberEnv(env.MESSAGE_ROUTING_OVERRIDE_MIN_CONFIDENCE, 0.7, 0, 1),
    replaceMinConfidence: numberEnv(env.MESSAGE_ROUTING_REPLACE_MIN_CONFIDENCE, 0.85, 0, 1),
    additionOpenItem: on(env.MESSAGE_ROUTING_OPEN_ITEM),
    routedItemClose: on(env.MESSAGE_ROUTING_ITEM_CLOSE),
    singleAck: on(env.MESSAGE_ROUTING_SINGLE_ACK),
    progressSnapshot: on(env.CHAT_PROGRESS_SNAPSHOT),
    progressSnapshotMaxBytes: intEnv(env.CHAT_PROGRESS_SNAPSHOT_MAX_BYTES, 2_000, 400, 8_000),
    concurrentTasks: on(env.CHAT_CONCURRENT_TASKS),
    concurrentTasksMax: intEnv(env.CHAT_CONCURRENT_TASKS_MAX, 3, 1, 8),
    transientRetry: on(env.RUN_TRANSIENT_RETRY),
    transientRetryMax: intEnv(env.RUN_TRANSIENT_RETRY_MAX, 3, 0, 10),
    transientRetryBaseMs: intEnv(env.RUN_TRANSIENT_RETRY_BASE_MS, 5_000, 100, 120_000),
    transientRetryMaxMs: intEnv(env.RUN_TRANSIENT_RETRY_MAX_MS, 120_000, 1_000, 900_000),
  };
}
