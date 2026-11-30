/**
 * Fork (FORK.md 1.65): the owner settles a brief card with his OWN words.
 *
 * Since 1.64 (live 1130f D5) no agent tool call can approve, skip, pick or continue / stop a
 * brief: an agent approved its own brief when he told it "if you think it is good, approve it".
 * His tap on the card stayed the only way, which left him without one when he has no screen (a
 * call, a chat on the phone, a typed answer in Waiting on you). Here the PLATFORM reads his own
 * message, never the agent: one small judge maps his words to one of the open card's actions
 * only when they clearly choose it. Everything else (unclear, a question, a hand-over to the
 * agent, a change request, a judge that does not answer) is no action: his words stay a normal
 * message, as before.
 *
 * Pure: the judge's instructions, its input, the parser and the decision with its safe default.
 */

/** The card kinds his words can settle. */
export type BriefWordsCardOn = "approval" | "pick" | "budget";

export const BRIEF_WORDS_ACTIONS = [
  "approve",
  "skip",
  "pick",
  "own_reference",
  "continue",
  "stop",
  "none",
] as const;
export type BriefWordsAction = (typeof BRIEF_WORDS_ACTIONS)[number];
export type BriefWordsChosen = Exclude<BriefWordsAction, "none">;

/** What each card kind can be answered with. */
export const BRIEF_WORDS_CARD_ACTIONS: Record<BriefWordsCardOn, readonly BriefWordsChosen[]> = {
  approval: ["approve", "skip"],
  pick: ["pick", "own_reference"],
  budget: ["continue", "stop"],
};

/** One open card, as the judge sees it. */
export interface BriefWordsCard {
  /** C1, C2, ... in the order given. */
  key: string;
  on: BriefWordsCardOn;
  title: string;
  /** The directions of a pick card, in their order (letter A, B, C ...). */
  directions?: ReadonlyArray<{ letter: string; title: string }> | undefined;
  /** The direction the agent recommends, if any (context only: never a pick by itself). */
  recommended?: string | null | undefined;
}

export interface BriefWordsAnswer {
  card: string | null;
  action: BriefWordsAction;
  /** The letter of the direction for a pick. */
  direction: string | null;
  /** His exact words that choose it. */
  quote: string;
  confidence: number;
  reason: string;
}

export type BriefWordsFailure = "timeout" | "error" | "off" | "invalid";

export type BriefWordsBasis =
  | "clear"
  | "judge_none"
  | "judge_failed"
  | "low_confidence"
  | "unknown_card"
  | "not_on_card"
  | "unknown_direction"
  | "unverified_words";

export interface BriefWordsDecision {
  /** none = no action: his words stay a normal message (or a change on a typed inbox answer). */
  action: BriefWordsAction;
  basis: BriefWordsBasis;
  card?: BriefWordsCard | undefined;
  /** The chosen direction's letter (pick). */
  direction?: string | undefined;
  /** His words that chose it (verified against his message). */
  quote?: string | undefined;
  confidence?: number | undefined;
}

/** Below this the reading is no action. */
export const BRIEF_WORDS_MIN_CONFIDENCE = 0.8;

export const BRIEF_WORDS_JUDGE_INSTRUCTIONS = [
  "You read ONE message the owner wrote (typed or spoken) to his AI agent while one or more of",
  "the agent's cards wait for his answer. Decide whether HIS OWN WORDS clearly choose one action",
  "on one card. If they do not, the answer is none. Judge by meaning, not keywords; he often",
  'writes short, informally, with typos, or in Bangla-English mix (e.g. "approve koro" = approve',
  'it, "B ta nao" / "B ta niye nao" = take B, "thik ache, cholo" = fine, go ahead, "bad dao" =',
  'leave it out, "na" = no, "ar na" / "thamo" = stop).',
  "",
  "Card kinds and their actions:",
  '- approval (a brief waits for his approval): "approve" (he accepts the brief as it is and',
  '  wants the work to go on: "approve", "looks good, go", "perfect, start", "go ahead with it")',
  '  or "skip" (he wants no brief: build without it).',
  '- pick (directions A, B, C ... wait for his pick): "pick" with the direction letter (he names',
  '  a letter, its title, or its position: "the second one" = B), or "own_reference" (he rejects',
  "  all of them AND gives his own reference or description of what he wants instead).",
  '- budget (the work\'s budget is spent): "continue" (go on with one more allowance) or "stop"',
  "  (end the work here).",
  "",
  "Answer none when:",
  '- he asks a question about the card or the options ("is B good?", "what\'s the difference?");',
  '- he is unsure or thinking aloud ("maybe B", "I think A or B", "not sure yet", "let me see");',
  '- he hands the choice to the agent ("you decide", "pick the best one", "whatever you think",',
  '  "if you think it is good, approve it", "use your judgement"): only HIS choice counts;',
  "- he approves only in part, or asks for any change to the brief together with approving it",
  '  ("approve but change the audience", "good, just make it shorter"): that is a change;',
  '- he says no or not yet ("don\'t approve yet", "wait", "hold on"), unless it is "stop" on a',
  "  budget card;",
  "- the words are about something else, or could fit more than one card and he does not say",
  "  which;",
  '- a lone "yes" / "ok" / "go" (nothing else) counts only when the agent\'s last message',
  "  (given) asked him exactly that card's question; otherwise none. Words that say the brief is",
  '  good AND to go on ("looks good, go") are an approval by themselves.',
  "Never pick the recommended direction for him: only a direction he names or points to.",
  "",
  "quote: copy, character for character, the shortest part of HIS message that chooses the",
  "action (empty for none). confidence: 0 to 1 that his words clearly choose exactly this.",
  "",
  "Reply with one JSON object and nothing else:",
  '{"card": "C1"|null, "action": "approve"|"skip"|"pick"|"own_reference"|"continue"|"stop"|"none",',
  ' "direction": "B"|null, "quote": "<his words>", "confidence": 0.0-1.0, "reason": "<= 12 words"}',
].join("\n");

const clip = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, Math.max(0, max - 1))}…` : flat;
};

/** The judge's input: his message, the open cards, the agent's last words before his. */
export function briefWordsJudgeInput(input: {
  message: string;
  cards: readonly BriefWordsCard[];
  agentLast?: string | undefined;
}): string {
  return JSON.stringify({
    owner_message: clip(input.message, 1_200),
    open_cards: input.cards.slice(0, 6).map((card) => ({
      key: card.key,
      kind: card.on,
      title: clip(card.title, 120),
      ...(card.on === "pick"
        ? {
            directions: (card.directions ?? []).slice(0, 8).map((direction) => ({
              letter: direction.letter,
              title: clip(direction.title, 80),
            })),
            ...(card.recommended ? { agent_recommends: card.recommended } : {}),
          }
        : {}),
    })),
    ...(input.agentLast?.trim() ? { agent_last_message: clip(input.agentLast, 400) } : {}),
  });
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

export function parseBriefWordsAnswer(raw: unknown): BriefWordsAnswer | undefined {
  const record = jsonObject(raw);
  if (!record) return undefined;
  const action = String(record.action ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  if (!(BRIEF_WORDS_ACTIONS as readonly string[]).includes(action)) return undefined;
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  const card = text(record.card).toUpperCase();
  const direction = text(record.direction).toUpperCase();
  const confidence = Number(record.confidence);
  return {
    card: card && card !== "NULL" && card !== "NONE" ? card : null,
    action: action as BriefWordsAction,
    direction: direction && direction !== "NULL" && direction !== "NONE" ? direction : null,
    quote: text(record.quote).slice(0, 400),
    confidence: Number.isFinite(confidence) ? Math.min(1, Math.max(0, confidence)) : 0,
    reason: clip(String(record.reason ?? ""), 160),
  };
}

/** Letters and digits of any script, lower case, single spaces: how his words are compared. */
export function briefWordsNormal(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFKC")
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();
}

/** The quote is his: it stands in his message (letters and digits compared). */
export function quoteIsHis(quote: string, message: string): boolean {
  const said = briefWordsNormal(quote);
  if (!said) return false;
  return ` ${briefWordsNormal(message)} `.includes(` ${said} `);
}

/**
 * The action his words choose, or none (the safe default).
 *
 * | reading                                                   | action |
 * |-----------------------------------------------------------|--------|
 * | judge failed / off / unreadable                           | none   |
 * | judge says none                                           | none   |
 * | confidence below the bar (0.8)                            | none   |
 * | a card not listed; no card named and more than one fits   | none   |
 * | an action the card does not have                          | none   |
 * | pick of a letter not on the card                          | none   |
 * | quote empty or not in his message                         | none   |
 * | otherwise                                                 | it     |
 */
export function decideBriefWords(input: {
  judged: BriefWordsAnswer | BriefWordsFailure;
  cards: readonly BriefWordsCard[];
  message: string;
  minConfidence?: number | undefined;
}): BriefWordsDecision {
  const { judged } = input;
  if (typeof judged === "string") return { action: "none", basis: "judge_failed" };
  if (judged.action === "none") return { action: "none", basis: "judge_none" };
  if (judged.confidence < (input.minConfidence ?? BRIEF_WORDS_MIN_CONFIDENCE))
    return { action: "none", basis: "low_confidence", confidence: judged.confidence };
  const action = judged.action;
  const fits = input.cards.filter((card) => BRIEF_WORDS_CARD_ACTIONS[card.on].includes(action));
  const card = judged.card
    ? input.cards.find((candidate) => candidate.key.toUpperCase() === judged.card?.toUpperCase())
    : fits.length === 1
      ? fits[0]
      : undefined;
  if (!card) return { action: "none", basis: "unknown_card" };
  if (!BRIEF_WORDS_CARD_ACTIONS[card.on].includes(action))
    return { action: "none", basis: "not_on_card" };
  let direction: string | undefined;
  if (action === "pick") {
    direction = (card.directions ?? []).find(
      (candidate) => candidate.letter.toUpperCase() === judged.direction?.toUpperCase(),
    )?.letter;
    if (!direction) return { action: "none", basis: "unknown_direction" };
  }
  if (!quoteIsHis(judged.quote, input.message))
    return { action: "none", basis: "unverified_words" };
  return {
    action,
    basis: "clear",
    card,
    ...(direction ? { direction } : {}),
    quote: judged.quote,
    confidence: judged.confidence,
  };
}
