/**
 * Fork (integration 1129): ONE time-budget rule for the model judges the fork's features added
 * (work ledger 1.45, chat queue 1.48, brief lock 1.49; the decision and reply judges of 1.46 take
 * their class here too). A judge belongs to one of three classes, by who waits for its answer:
 *
 *   blocking     a step of the run waits for it (the brief gate, the direction-change judge).
 *                Judges of this class run together. The run's first model call waits for them
 *                only `BRIEF_GATE_FIRST_CALL_WAIT_MS` (default 0: not at all): a later verdict
 *                is applied when it arrives, and the first hand-off or tool that is not a reporting
 *                one waits for it up to this limit.
 *   interactive  he pressed a button and watches the result (the queue's merge writer).
 *   background   nobody waits: it only classifies for a ledger or closes an item after the reply
 *                (work intake, work ending). It must never be awaited before a reply.
 *
 * The limit of a judge is its own env key when set (kept per judge), else the class key
 * (`JUDGE_BUDGET_<CLASS>_MS`), else the default below. Every judge keeps its safe default for a
 * cut call; the limit only decides how often that default rules.
 *
 * FORK.md 1.52: the blocking limit is 20 s (was 10 s) and the hedge comes after 8 s (was 3 s).
 * The earlier numbers were measured with repeated eval prompts, which the gateway answers from a
 * cache in about a second. A NEW request to the slowest blocking judge (the decision judge) takes
 * p50 5 to 8 s and p90 8 to 13 s at one to four calls at once (max 17 s in 112 calls;
 * `adapters/src/judges/eval/capacity.ts`), so a 10 s limit cut a quarter of them with nothing
 * else running, and a hedge after 3 s doubled almost every call. Since 1.51 no blocking judge
 * holds a reply or a first model call: what waits is a tool call of the agent, for which 20 s
 * costs little and a wrongly asked owner costs much. A limit counts from the START of the call;
 * the wait for a slot of the judge scheduler (`adapters/src/judges/scheduler.ts`) is bounded apart.
 */
export type JudgeClass = "blocking" | "interactive" | "background";

export const JUDGE_BUDGET_DEFAULT_MS: Record<JudgeClass, number> = {
  blocking: 20_000,
  interactive: 12_000,
  background: 30_000,
};

/**
 * A blocking judge asks a second time after this long and takes the first answer (0 = never);
 * since 1.52 only when the judge scheduler has a free slot nobody waits for.
 */
export const JUDGE_BLOCKING_HEDGE_DEFAULT_MS = 8_000;

const CLASS_KEY: Record<JudgeClass, string> = {
  blocking: "JUDGE_BUDGET_BLOCKING_MS",
  interactive: "JUDGE_BUDGET_INTERACTIVE_MS",
  background: "JUDGE_BUDGET_BACKGROUND_MS",
};

function whole(raw: string | undefined): number | undefined {
  const text = raw?.trim();
  if (!text) return undefined;
  const value = Number(text);
  return Number.isFinite(value) ? Math.floor(value) : undefined;
}

/**
 * The wall time one judge call may take. `own` is the judge's own env value (wins when it is a
 * number); `bounds` clamps whatever was chosen.
 */
export function judgeBudgetMs(
  judgeClass: JudgeClass,
  own: string | undefined,
  env: Record<string, string | undefined> = process.env,
  bounds: { min: number; max: number } = { min: 500, max: 120_000 },
): number {
  // Read by literal name so the compose-env test sees each key.
  const classValue =
    judgeClass === "blocking"
      ? env.JUDGE_BUDGET_BLOCKING_MS
      : judgeClass === "interactive"
        ? env.JUDGE_BUDGET_INTERACTIVE_MS
        : env.JUDGE_BUDGET_BACKGROUND_MS;
  const chosen = whole(own) ?? whole(classValue) ?? JUDGE_BUDGET_DEFAULT_MS[judgeClass];
  return Math.min(bounds.max, Math.max(bounds.min, chosen));
}

/** The env key of a class, for messages and docs. */
export function judgeBudgetKey(judgeClass: JudgeClass): string {
  return CLASS_KEY[judgeClass];
}

/** What a run waited for its blocking judges before its first model call. */
export interface JudgeOverhead {
  /** Wall time the run waited: the slowest judge, since they run together. */
  waitMs: number;
  /** Each judge's own time, by name. */
  judges: Record<string, number>;
  /** Judges that were cut at their limit (their safe default applied). */
  timedOut: string[];
  /**
   * Judges whose answer was not there within the wait the first model call allows: the run went
   * on and the answer is applied when it arrives.
   */
  deferred?: string[] | undefined;
}

export const NO_JUDGE_OVERHEAD: JudgeOverhead = { waitMs: 0, judges: {}, timedOut: [] };
