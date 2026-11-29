/**
 * Fork (FORK.md 1.53): what every judge sends, in one place.
 *
 * Every judge (routing, decision, reply, inbox dedupe and settled, brief gate, direction change,
 * work intake and ending, deliverable picking, open-work promise, routed-item settled, queue
 * merge, standing review) calls the judges' endpoint through `chatWithBudget` with `judge: true`.
 *
 * Measured (FORK.md 1.53, `judges/eval/live-shape.ts`): the judges' model on the deployment's
 * gateway (`glm/glm-5.3-flash`) always thinks before it answers and its latency is that thinking
 * (about 90 tokens a second; a decision-judge call spent 56 to 1999 reasoning tokens). The gateway
 * refuses `enable_thinking: false` ("cannot be disabled; please use low, high, or max") and does
 * not act on `thinking: {type: "disabled"}`, `reasoning_effort` or `reasoning.effort` in the
 * body; the level is chosen by the model id (`glm/glm-5.3-flash-low`). So the switch is the model:
 *
 *   `JUDGE_MODEL`: the model every judge uses when that judge names no model of its own
 *   (`DECISION_JUDGE_MODEL`, `BRIEF_GATE_JUDGE_MODEL`, `MESSAGE_ROUTING_JUDGE_MODEL` still win).
 *   Unset = the memory ledger's model (`MEMORY_LEDGER_MODEL`), the behaviour before 1.53. Only
 *   the model id changes, never the endpoint or its key; the memory ledger itself is not a judge
 *   and keeps its model.
 */

const text = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

/** `JUDGE_MODEL`, or undefined when unset. */
export function judgeModelOverride(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  return text(env.JUDGE_MODEL);
}

/**
 * The model of a judge: its own when it names one, else `JUDGE_MODEL`, else the shared model
 * (the memory ledger's). Undefined = no model.
 */
export function judgeModelOf(
  own: string | undefined,
  shared: string | undefined,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  return own ?? judgeModelOverride(env) ?? shared;
}

/** An endpoint taken from the memory ledger's, with the judges' model when one is set. */
export function asJudgeEndpoint<E extends { model: string }>(
  endpoint: E | undefined,
  env: Record<string, string | undefined> = process.env,
): E | undefined {
  if (!endpoint) return undefined;
  const model = judgeModelOverride(env);
  return model ? { ...endpoint, model } : endpoint;
}

/**
 * The fields of a judge's chat-completions body other than `model` and `messages`: a
 * deterministic reading (`temperature: 0`) and the judge's completion budget. The budget is the
 * room for the model's thinking AND the verdict: on a thinking model a small one cuts the answer
 * off (one live-sized decision call of ten used all 2000 tokens thinking), so each judge keeps
 * its own and no JSON mode is asked (the gateway's models do not all support it; every judge's
 * parser already takes the first JSON object of the answer).
 */
export function judgeRequestOptions(input: { maxTokens: number }): {
  temperature: number;
  max_tokens: number;
} {
  return { temperature: 0, max_tokens: input.maxTokens };
}
