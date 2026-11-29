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
 * (`JUDGE_BUDGET_<CLASS>_MS`), else the default below. The defaults come from 326 calls to the
 * deployment's judge endpoint (glm-5.3-flash, 2026-11-29, one call each, no hedge): at the limit
 * at most about 5% of calls of the class's slowest judge are cut (blocking: 3.6% of gate calls and
 * 1.5% of direction calls took longer than 10 s; with the hedged second call far fewer). Every
 * judge keeps its safe default for a cut call; the limit only decides how often that default rules.
 */
export type JudgeClass = "blocking" | "interactive" | "background";

export const JUDGE_BUDGET_DEFAULT_MS: Record<JudgeClass, number> = {
  blocking: 10_000,
  interactive: 12_000,
  background: 30_000,
};

/** A blocking judge asks a second time after this long and takes the first answer (0 = never). */
export const JUDGE_BLOCKING_HEDGE_DEFAULT_MS = 3_000;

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
