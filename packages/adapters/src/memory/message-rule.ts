/**
 * Fork (FORK.md 1.64, live 1130f D1-D4): ONE owner message, ONE rule decision.
 *
 * A "from now on" he gives one agent is read by two steps of the same run: the agent's own
 * `standing_set` call (run-tools-memory.ts) and the platform's direction-change step
 * (briefs/pivot.ts), which finishes beside the run. Before 1.64 each step asked its own scope
 * question and wrote its own entry: the agent kept a rule for itself while the direction-change
 * step wrote the same rule Space-wide (because it found another agent's briefs "affected"), held
 * that agent's briefs, and every rule was saved twice (a `rule` and a `decision`). A removal was
 * read by the second step as a new "may ... again" rule.
 *
 * This registry binds the steps of one message together (in this process; the direction-change
 * row and the memory revisions of the run carry the same facts across processes):
 *  - the scope decision is made once (`decideScopeOnce`) and every later step uses it; a later
 *    step never widens it (an agent/group verdict is reused as it is);
 *  - what each step wrote or removed is noted, so the other step does not write it again;
 *  - the steps that write run one at a time per message (`withMessageRule`), so the second one
 *    always sees the first one's notes.
 * Keyed by the owner's message id; nothing is kept for a run without one. Bounded and expiring.
 */
import type { RuleScopeDecision } from "./rule-scope.js";

export type RuleStep = "standing_set" | "direction_change";

export type ScopeOutcome = RuleScopeDecision & { ms: number };

export interface RuleWrite {
  key: string;
  scope: "space" | "agent" | "group";
  botIds: string[];
}

export interface MessageRuleState {
  /** The one scope decision of this message, once a step asked for it. */
  scope?: Promise<ScopeOutcome> | undefined;
  /** Which step made it (a step that only reuses it does not tell him the widen line again). */
  scopeBy?: RuleStep | undefined;
  /** Keys `standing_set` set for this message (new text), where they went. */
  written: Map<string, RuleWrite>;
  /** Keys `standing_set` removed for this message. */
  removed: Set<string>;
  /**
   * What the direction-change step wrote for this message, when it wrote an entry itself
   * (`created` = a new key, not a replacement of one that stood before).
   */
  pivot?: (RuleWrite & { changeId: string; created: boolean; claimed: boolean }) | undefined;
  /** He was (or will be) told the "Saved for ... only" line for this message. */
  lineTold?: boolean | undefined;
  /** Serialises the writing steps of this message. */
  chain: Promise<unknown>;
  at: number;
}

const TTL_MS = 2 * 3_600_000;
const MAX_MESSAGES = 1_000;
const states = new Map<string, MessageRuleState>();

function prune(now: number) {
  for (const [id, state] of states)
    if (now - state.at > TTL_MS || states.size > MAX_MESSAGES) states.delete(id);
    else break;
}

/** The state of one owner message (created on first use). */
export function messageRuleState(messageId: string): MessageRuleState {
  const now = Date.now();
  let state = states.get(messageId);
  if (!state) {
    prune(now);
    state = { written: new Map(), removed: new Set(), chain: Promise.resolve(), at: now };
    states.set(messageId, state);
  }
  return state;
}

/** The state when a step already touched this message, else undefined (nothing is created). */
export function peekMessageRule(
  messageId: string | null | undefined,
): MessageRuleState | undefined {
  return messageId ? states.get(messageId) : undefined;
}

/**
 * Runs one writing step of a message alone: a second step of the same message waits for the
 * first (bounded by the step itself; a failure never blocks the next one).
 */
export async function withMessageRule<T>(
  messageId: string,
  step: (state: MessageRuleState) => Promise<T>,
): Promise<T> {
  const state = messageRuleState(messageId);
  const previous = state.chain;
  let release!: () => void;
  state.chain = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await previous.catch(() => undefined);
    return await step(state);
  } finally {
    state.at = Date.now();
    release();
  }
}

/**
 * The scope decision of this message: the one a step already made (or is making), else `decide`
 * now, recorded as made by `by`. `first` = this call made it.
 */
export async function decideScopeOnce(
  state: MessageRuleState,
  by: RuleStep,
  decide: () => Promise<ScopeOutcome>,
): Promise<{ decision: ScopeOutcome; first: boolean; by: RuleStep }> {
  if (state.scope) return { decision: await state.scope, first: false, by: state.scopeBy ?? by };
  state.scopeBy = by;
  state.scope = decide();
  return { decision: await state.scope, first: true, by };
}

/** Records a decision a step got without the judge (e.g. a key that already stood somewhere). */
export function bindScope(state: MessageRuleState, by: RuleStep, decision: ScopeOutcome): void {
  if (state.scope) return;
  state.scopeBy = by;
  state.scope = Promise.resolve(decision);
}

/** Test seam. */
export function resetMessageRules(): void {
  states.clear();
}
