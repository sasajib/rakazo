/**
 * Fork (FORK.md 1.49): the brief gate and the direction-change (pivot) judge, the pure part.
 *
 * Brief gate: before work starts (a new task from the owner, or a hand-off to another agent or a
 * helper) a small model weighs the work itself: how much effort it is, whether its result will be
 * judged by taste (look, feel, voice), whether outsiders will see it, and whether something the
 * owner already approved covers the open choices. The verdict is `none` (just do it), `self_brief`
 * (the agent writes and locks a short brief, says so in one line, carries on) or `owner_brief`
 * (the owner locks it before anything is built). The rule that turns the model's reading into a
 * verdict is here ({@link decideBriefGate}), so its thresholds are settings, not prompt wording.
 * Anything the judge does not settle (timeout, error, unreadable) is `self_brief` in its soft
 * form: never blocks, never silently skips. A low-confidence `owner_brief` is `self_brief` too,
 * since sending small work to the owner is the worse error.
 *
 * Pivot judge: does a message of the owner change a standing direction (who we are, positioning,
 * brand, target customer, a rule)? Low confidence = a normal message. When it does, which open
 * briefs and work in flight does it affect, and what is the recommended action per item? An
 * unreadable list of affected work flags every open brief with "adapt": flag, never stop.
 *
 * This file is pure; the adapters call the model and act.
 */

export const BRIEF_GATE_VERDICTS = ["none", "self_brief", "owner_brief"] as const;
export type GateVerdict = (typeof BRIEF_GATE_VERDICTS)[number];

export type GateEffort = "small" | "medium" | "large";
export type GateTaste = "none" | "some" | "high";

/** How a verdict was reached, for the `brief.gate` log line. */
export type GateBasis =
  | "judge"
  | "judge_low_confidence"
  | "judge_invalid"
  | "judge_timeout"
  | "judge_error"
  | "judge_off"
  | "covered"
  | "not_work";

export type JudgeFailure = "timeout" | "error" | "off" | "invalid";

export interface GateJudgeAnswer {
  /** false: a question, a status check, small talk, a remark; nothing to build. */
  isWork: boolean;
  effort: GateEffort;
  taste: GateTaste;
  outward: boolean;
  /** Id of the approved brief / standing decision that already answers the open choices. */
  coveredBy: string | null;
  confidence: number;
  reason: string;
}

export interface GateCoverCandidate {
  /** Short id the judge names (C1, C2, ...). */
  key: string;
  kind: "brief" | "brand_kit" | "standing_decision";
  title: string;
  /** What it settles, a few lines. */
  summary: string;
}

export interface GateThresholds {
  /** A judge answer below this is not acted on as `owner_brief` (self_brief instead). */
  minConfidence: number;
  /**
   * Fork (FORK.md 1.57, live D16): the bar for a reading whose taste is `high` (his brand,
   * identity, visual style, public voice). The judge states 0.5-0.78 on honest taste requests;
   * the size bar above would hand exactly the case the gate exists for to the agent.
   */
  tasteMinConfidence: number;
  /** Large work with no taste in it and nothing outward: true = still the owner's brief. */
  largeNeedsOwner: boolean;
  /** Medium work whose result is a matter of taste: true = the owner's brief. */
  tasteNeedsOwner: boolean;
  /** Coverage by an approved brief / brand kit / standing decision turns the gate off. */
  reuse: boolean;
}

export const DEFAULT_GATE_THRESHOLDS: GateThresholds = {
  // Live fix 1129d (D2): his brief is asked for only on a sure reading (a 0.6 reading sent a
  // scripted 8-file job to him); below it the agent writes its own brief.
  minConfidence: 0.75,
  tasteMinConfidence: 0.5,
  largeNeedsOwner: false,
  tasteNeedsOwner: true,
  reuse: true,
};

export interface GateDecision {
  verdict: GateVerdict;
  basis: GateBasis;
  /**
   * soft = the judge did not answer: the agent is told to judge the size itself and to write a
   * brief when the work is more than small. Nothing is enforced on a soft verdict.
   */
  soft: boolean;
  coveredBy?: string | undefined;
  answer?: GateJudgeAnswer | undefined;
}

export const BRIEF_GATE_JUDGE_INSTRUCTIONS = [
  "You size up one piece of work that an AI agent is about to start for its owner (the person the",
  "agent works for), so the platform knows whether a written brief must be agreed first. Judge the",
  "work by what it is, not by keywords. You get the owner's request (or the request one agent is",
  "about to hand to another), the last turns of the chat, and what the owner has already approved.",
  "",
  "Answer these:",
  "- is_work: false when the message asks for nothing to be made or done: a question, a status",
  "  check, thanks, small talk, an opinion, an answer to the agent's own question, or a remark.",
  "  true when something is to be produced, changed, researched, sent or set up.",
  '- effort: how much agent work the whole request is. "small": one sitting, minutes, one modest',
  "  output, cheap to redo if he dislikes it (a lookup, a fix, a tweak to something that exists, a",
  "  short text, one image, one file moved or converted, a reminder, a quick summary, a setting).",
  '  "medium": a real task of tens of minutes with a few parts or one substantial deliverable (a',
  "  report, an article, a data pull with a write-up, one page or one screen, a script, a research",
  '  note). "large": hours of work, several deliverables or pages, a set or a series (many',
  "  variants, a campaign, a whole site, an app, a brand identity, a full video), several agents",
  "  or helpers, or expensive generation. When the request names a count of things to make, the",
  "  count matters: many of anything is large.",
  "- taste: will the owner accept or reject the result mainly by how it looks, feels or sounds,",
  '  rather than by whether it is correct? "high": visual design, a logo or brand identity, the',
  "  look of a site or app, a name, a tagline, positioning or how the business presents itself,",
  '  marketing or public copy in his voice, a video or image style, music. "some": writing or',
  "  layout where correctness leads but tone still matters (a report's structure, an internal",
  '  document, a routine email). "none": correctness decides (code that must work, data, a',
  "  lookup, a configuration, a calculation, filing, a technical fix).",
  "- outward: true when customers, the public or anyone outside the owner's team will see the",
  "  result or it is sent or published in his name.",
  "- covered_by: the key (C1, C2, ...) of ONE listed item under already_approved that already",
  "  settles the open choices of THIS work, so asking again would repeat a decision he made: an",
  "  approved brief for the same kind of work, a brand kit that fixes the look and voice this",
  "  work needs, or a standing decision that answers it. A request that only applies, extends,",
  "  resizes, repeats or continues something approved is covered. A request that reopens what the",
  "  item settled (a different look, another audience, a new identity), or needs choices the item",
  "  does not make, is NOT covered: answer null. null when nothing listed fits or the list is",
  "  empty. Never invent a key.",
  "- confidence: 0 to 1, how sure you are of effort and taste together.",
  "",
  "How to decide:",
  '- Read the request as the owner means it in this chat. "it", "that", "the other one" refer to',
  "  the recent turns. A request to change one detail of existing work is small even when the",
  "  work it belongs to is large.",
  "- If he already said exactly what he wants (a specific colour, text, file, number, a named",
  "  reference to copy), taste is lower: there is little left to dislike.",
  "- A hand-off from one agent to another is judged the same way, by the work handed over.",
  "- When unsure between two sizes pick the smaller one; when unsure between two taste levels",
  "  pick the lower one, and lower your confidence.",
  "",
  "Reply with one JSON object and nothing else:",
  '{"is_work": true|false, "effort": "small"|"medium"|"large", "taste": "none"|"some"|"high",',
  ' "outward": true|false, "covered_by": "C1"|null, "confidence": 0.0-1.0, "reason": "<= 15 words"}',
].join("\n");

/** Appended unless switched off: keeps a reasoning model's answer short and fast. */
export const BRIEF_JUDGE_SHORT =
  "\nThink briefly: decide in a few short steps, then write the JSON. Do not explain outside it.";

const clip = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, Math.max(0, max - 1))}…` : flat;
};

/** The gate judge's input: the request, who does it, the recent turns, what is approved. */
export function briefGateJudgeInput(input: {
  request: string;
  /** owner = his message to the agent; handoff = one agent's request to another or a helper. */
  seam: "owner" | "handoff";
  agent?: { name: string; role?: string | undefined } | undefined;
  recent?: ReadonlyArray<{ role: "person" | "agent"; text: string }> | undefined;
  covers?: readonly GateCoverCandidate[] | undefined;
  maxBytes?: number | undefined;
}): string {
  const maxBytes = input.maxBytes ?? 4_000;
  const covers = (input.covers ?? []).slice(0, 10).map((cover) => ({
    key: cover.key,
    kind: cover.kind,
    title: clip(cover.title, 120),
    settles: clip(cover.summary, 320),
  }));
  let recent = (input.recent ?? []).slice(-4).map((turn) => ({
    role: turn.role,
    text: clip(turn.text, 300),
  }));
  const build = () =>
    JSON.stringify({
      request: clip(input.request, 1_800),
      from: input.seam === "owner" ? "the owner" : "an agent handing work on",
      ...(input.agent
        ? {
            agent: {
              name: clip(input.agent.name, 60),
              ...(input.agent.role ? { role: clip(input.agent.role, 160) } : {}),
            },
          }
        : {}),
      ...(recent.length ? { recent_turns: recent } : {}),
      already_approved: covers,
    });
  let out = build();
  while (Buffer.byteLength(out) > maxBytes && recent.length) {
    recent = recent.slice(1);
    out = build();
  }
  while (Buffer.byteLength(out) > maxBytes && covers.length > 2) {
    covers.pop();
    out = build();
  }
  return out;
}

function jsonObject(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== "string") return undefined;
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    const value: unknown = JSON.parse(raw.slice(start, end + 1));
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

const word = (value: unknown) =>
  String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
const unit = (value: unknown) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;
};
const flag = (value: unknown) => value === true || word(value) === "true" || word(value) === "yes";

export function parseGateJudgeAnswer(raw: unknown): GateJudgeAnswer | undefined {
  const record = jsonObject(raw);
  if (!record) return undefined;
  const effort = word(record.effort);
  const taste = word(record.taste);
  if (effort !== "small" && effort !== "medium" && effort !== "large") return undefined;
  if (taste !== "none" && taste !== "some" && taste !== "high") return undefined;
  const covered =
    typeof record.covered_by === "string" && record.covered_by.trim()
      ? record.covered_by.trim().toUpperCase()
      : null;
  return {
    // A missing is_work reads as work: the gate must not skip on an incomplete answer.
    isWork: record.is_work === undefined ? true : flag(record.is_work),
    effort,
    taste,
    outward: flag(record.outward),
    coveredBy: covered && covered !== "NULL" && covered !== "NONE" ? covered : null,
    confidence: unit(record.confidence),
    reason: clip(String(record.reason ?? ""), 160),
  };
}

/**
 * The verdict for a piece of work, from the judge's reading or the safe default.
 *
 * | reading                                             | verdict       |
 * |-----------------------------------------------------|---------------|
 * | not work, or small                                  | none          |
 * | covered by something approved (a listed key)        | none          |
 * | large; or medium and taste high (nothing covers it) | owner_brief   |
 * | medium                                              | self_brief    |
 * | owner_brief below the confidence bar                | self_brief    |
 * |   (taste high: its own lower bar, 1.57)             |               |
 * | no answer (timeout, error, unreadable)              | self_brief, soft |
 * | switched off                                        | none          |
 */
export function decideBriefGate(input: {
  judged: GateJudgeAnswer | JudgeFailure;
  /** The keys that were listed to the judge; any other key is ignored. */
  coverKeys?: readonly string[] | undefined;
  thresholds?: Partial<GateThresholds> | undefined;
}): GateDecision {
  const t = { ...DEFAULT_GATE_THRESHOLDS, ...input.thresholds };
  const { judged } = input;
  if (judged === "off") return { verdict: "none", basis: "judge_off", soft: false };
  if (typeof judged === "string")
    return {
      verdict: "self_brief",
      basis:
        judged === "timeout"
          ? "judge_timeout"
          : judged === "invalid"
            ? "judge_invalid"
            : "judge_error",
      soft: true,
    };
  if (!judged.isWork) return { verdict: "none", basis: "not_work", soft: false, answer: judged };
  if (judged.effort === "small")
    return { verdict: "none", basis: "judge", soft: false, answer: judged };
  const coveredBy =
    t.reuse && judged.coveredBy && (input.coverKeys ?? []).includes(judged.coveredBy)
      ? judged.coveredBy
      : undefined;
  if (coveredBy)
    return { verdict: "none", basis: "covered", soft: false, coveredBy, answer: judged };
  // Live fix 1129d (D2): size alone never makes it his. Large work needs his brief when its taste
  // dependence is explicit (taste above none) or it goes out to others; large mechanical work
  // (scripted, bulk, no taste) gets the agent's own brief, unless BRIEF_GATE_LARGE_NEEDS_OWNER=1.
  const owner =
    judged.effort === "large"
      ? judged.taste !== "none" || judged.outward || t.largeNeedsOwner
      : judged.taste === "high" && t.tasteNeedsOwner;
  if (!owner) return { verdict: "self_brief", basis: "judge", soft: false, answer: judged };
  // Fork (FORK.md 1.57, live D16): the size bar is for the size question; explicit high taste
  // has a bar of its own. Mechanical work (taste none) never reaches here as his (D2).
  const bar =
    judged.taste === "high" ? Math.min(t.minConfidence, t.tasteMinConfidence) : t.minConfidence;
  if (judged.confidence < bar)
    return { verdict: "self_brief", basis: "judge_low_confidence", soft: false, answer: judged };
  return { verdict: "owner_brief", basis: "judge", soft: false, answer: judged };
}

// --- Direction change (pivot) -------------------------------------------------------------------

export type PivotAction = "continue" | "adapt" | "drop";

export interface PivotJudgeAnswer {
  directionChange: boolean;
  confidence: number;
  /** Key of the listed standing entry the message replaces, when it replaces one. */
  replacesKey: string | null;
  /** A short key for the new decision (used when it replaces nothing). */
  key: string;
  /** The new direction as one plain sentence in the owner's sense. */
  statement: string;
  /** Listed work the change touches. undefined = the judge gave no readable list. */
  affected?: Array<{ key: string; action: PivotAction; reason: string }> | undefined;
  reason: string;
}

export interface PivotWorkCandidate {
  /** Short id the judge names (W1, W2, ...). */
  key: string;
  type: "brief" | "run";
  title: string;
  summary: string;
  agent?: string | undefined;
}

export const PIVOT_JUDGE_INSTRUCTIONS = [
  "You read one chat message that a person (the owner) sent to one of his AI agents, and decide",
  "whether it CHANGES A STANDING DIRECTION of his business or team: who they are, what they",
  "offer, how they position or present themselves, the brand (name, logo, colours, voice), the",
  "target customer or market, or a standing rule his agents work by. Judge by meaning, not by",
  "keywords. You get the message, the last turns of the chat, his current standing decisions and",
  "rules (each with a key), and the work now open (each with a key).",
  "",
  "direction_change is true only when, after this message, a standing decision is different from",
  "before, for all future work, not for one task:",
  "- he replaces or reverses something settled (a new positioning, another audience, a renamed or",
  "  re-branded business, a rule turned around, an offer added to or removed from what they sell);",
  "- or he settles, as a lasting decision, something that work in flight already assumed",
  "  differently.",
  'It is false for: feedback on or a correction to one piece of work ("make this heading shorter",',
  '"I don\'t like this logo", "use the second option"); a new task; a question; thinking aloud or a',
  'possibility he has not decided ("maybe we should", "what if", "I wonder whether"); a one-off',
  'exception ("just this once"); a detail that repeats what already stands; an answer to the',
  "agent's question about one task. A message that only picks among options the agent offered for",
  "one deliverable is not a change of direction, unless what he picks is itself a standing matter",
  "(the positioning, the brand, the audience, a rule).",
  "",
  "When direction_change is true also give:",
  "- replaces_key: the key of the ONE listed standing entry it replaces or reverses, else null.",
  "- key: a short lower-case topic key for the decision (letters, digits, hyphens), reusing",
  "  replaces_key when it replaces one.",
  "- statement: the new direction as ONE plain sentence that will stand on its own for every agent",
  "  (what is now true), in his sense and close to his words. No commentary.",
  "- affected: every listed piece of open work whose brief, content or result rests on what",
  '  changed, each with the action you recommend: "adapt" (the work is still wanted but must',
  '  follow the new direction: the usual case), "drop" (it only made sense under the old',
  '  direction), "continue" (it is touched only in name and can go on unchanged). Leave out work',
  "  the change does not touch. An empty list is a valid answer.",
  "- confidence: 0 to 1 that this is a lasting change of direction. Use a low value when he may",
  "  only be commenting on one piece of work.",
  "",
  "Reply with one JSON object and nothing else:",
  '{"direction_change": true|false, "confidence": 0.0-1.0, "replaces_key": "<key>"|null,',
  ' "key": "<key>", "statement": "<one sentence>",',
  ' "affected": [{"key": "W1", "action": "adapt"|"drop"|"continue", "reason": "<= 12 words"}],',
  ' "reason": "<= 15 words"}',
].join("\n");

export function pivotJudgeInput(input: {
  message: string;
  recent?: ReadonlyArray<{ role: "person" | "agent"; text: string }> | undefined;
  standing: ReadonlyArray<{ key: string; kind: string; text: string }>;
  work: readonly PivotWorkCandidate[];
  maxBytes?: number | undefined;
}): string {
  const maxBytes = input.maxBytes ?? 6_000;
  let standing = input.standing.map((entry) => ({
    key: entry.key,
    kind: entry.kind,
    text: clip(entry.text, 260),
  }));
  let recent = (input.recent ?? []).slice(-4).map((turn) => ({
    role: turn.role,
    text: clip(turn.text, 280),
  }));
  const work = input.work.slice(0, 20).map((item) => ({
    key: item.key,
    type: item.type,
    title: clip(item.title, 120),
    about: clip(item.summary, 260),
    ...(item.agent ? { agent: clip(item.agent, 60) } : {}),
  }));
  const build = () =>
    JSON.stringify({
      message: clip(input.message, 1_800),
      ...(recent.length ? { recent_turns: recent } : {}),
      standing,
      open_work: work,
    });
  let out = build();
  while (Buffer.byteLength(out) > maxBytes && recent.length) {
    recent = recent.slice(1);
    out = build();
  }
  // The newest standing entries are at the end of the document: drop the oldest first.
  while (Buffer.byteLength(out) > maxBytes && standing.length > 4) {
    standing = standing.slice(1);
    out = build();
  }
  return out;
}

const ACTIONS: readonly PivotAction[] = ["continue", "adapt", "drop"];

export function normalizeDecisionKey(raw: unknown): string {
  return String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

export function parsePivotJudgeAnswer(raw: unknown): PivotJudgeAnswer | undefined {
  const record = jsonObject(raw);
  if (!record || record.direction_change === undefined) return undefined;
  const directionChange = flag(record.direction_change);
  const replaces =
    typeof record.replaces_key === "string" && record.replaces_key.trim()
      ? record.replaces_key.trim()
      : null;
  const affected = Array.isArray(record.affected)
    ? record.affected.flatMap((item) => {
        if (!item || typeof item !== "object") return [];
        const row = item as Record<string, unknown>;
        const key = String(row.key ?? "")
          .trim()
          .toUpperCase();
        const action = word(row.action) as PivotAction;
        if (!key) return [];
        return [
          {
            key,
            // An action the judge did not name clearly is the default: adapt, never drop.
            action: ACTIONS.includes(action) ? action : ("adapt" as const),
            reason: clip(String(row.reason ?? ""), 160),
          },
        ];
      })
    : undefined;
  return {
    directionChange,
    confidence: unit(record.confidence),
    replacesKey: replaces && word(replaces) !== "null" ? replaces : null,
    key: normalizeDecisionKey(record.key ?? replaces ?? ""),
    statement: clip(String(record.statement ?? ""), 600),
    affected,
    reason: clip(String(record.reason ?? ""), 160),
  };
}

export type PivotBasis =
  | "judge"
  | "judge_low_confidence"
  | "judge_invalid"
  | "judge_timeout"
  | "judge_error"
  | "judge_off"
  | "no_statement";

export interface PivotDecision {
  pivot: boolean;
  basis: PivotBasis;
  /** Key of the standing entry to write (the replaced one's key, else a new one). */
  key?: string;
  replacesKey?: string | undefined;
  statement?: string;
  confidence?: number;
  /** Per listed work key. Work the judge did not list is not affected. */
  affected?: Array<{ key: string; action: PivotAction; reason: string }>;
  /** true = the judge gave no readable list, so every open brief was flagged with "adapt". */
  flaggedAll?: boolean;
}

export const DEFAULT_PIVOT_MIN_CONFIDENCE = 0.8;

/**
 * What to do with the pivot judge's answer. Below the bar, or with no usable statement, the
 * message is a normal message. A key the judge names must be one that was listed. With no
 * readable list of affected work, every open BRIEF is flagged "adapt" (runs are left alone): the
 * safe default flags and never stops.
 */
export function decidePivot(input: {
  judged: PivotJudgeAnswer | JudgeFailure;
  standingKeys: readonly string[];
  work: readonly PivotWorkCandidate[];
  minConfidence?: number | undefined;
}): PivotDecision {
  const { judged } = input;
  if (typeof judged === "string")
    return {
      pivot: false,
      basis:
        judged === "off"
          ? "judge_off"
          : judged === "timeout"
            ? "judge_timeout"
            : judged === "invalid"
              ? "judge_invalid"
              : "judge_error",
    };
  if (!judged.directionChange) return { pivot: false, basis: "judge" };
  if (judged.confidence < (input.minConfidence ?? DEFAULT_PIVOT_MIN_CONFIDENCE))
    return { pivot: false, basis: "judge_low_confidence", confidence: judged.confidence };
  if (!judged.statement) return { pivot: false, basis: "no_statement" };
  const listed = new Map(input.standingKeys.map((key) => [key.toLowerCase(), key]));
  const replacesKey = judged.replacesKey ? listed.get(judged.replacesKey.toLowerCase()) : undefined;
  const key = replacesKey ?? (judged.key || "direction");
  const known = new Map(input.work.map((item) => [item.key.toUpperCase(), item]));
  const flaggedAll = judged.affected === undefined;
  const affected = flaggedAll
    ? input.work
        .filter((item) => item.type === "brief")
        .map((item) => ({ key: item.key, action: "adapt" as const, reason: "" }))
    : (judged.affected ?? []).filter((item) => known.has(item.key));
  return {
    pivot: true,
    basis: "judge",
    key,
    replacesKey,
    statement: judged.statement,
    confidence: judged.confidence,
    affected,
    ...(flaggedAll ? { flaggedAll } : {}),
  };
}
