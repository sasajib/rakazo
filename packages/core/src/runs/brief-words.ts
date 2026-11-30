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
  /** Fork (FORK.md 1.66, live 1130h D1): his whole message is one of the card's own answers. */
  | "exact"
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

// --- Fork (FORK.md 1.66, live 1130h D1 / N1) ---------------------------------------------------

/**
 * Fork (FORK.md 1.66, live 1130h N1): a direction's title without a leading marker of its own
 * letter ("A: Forest Vein", "Direction A - Forest Vein", "(A) Forest Vein" -> "Forest Vein"):
 * the cards add the letter themselves, and showed "A: A: Forest Vein". A title that is only the
 * marker, or whose letter is another word ("A-Frame", "A.I. tools"), is kept as it is.
 */
export function stripDirectionMarker(title: string, letter: string): string {
  const own = letter.trim();
  if (!/^[A-Za-z]$/.test(own)) return title;
  const marker = new RegExp(
    `^\\s*(?:(?:direction|option|concept|route)\\s+)?\\(?${own}(?:\\s*[:)\\]]|[.\\-\u2013\u2014](?=\\s)|\\s+[-\u2013\u2014:](?=\\s))\\s*`,
    "i",
  );
  const rest = title.replace(marker, "");
  return rest.trim() && rest !== title ? rest.trim() : title;
}

/** What his whole message must be, letters and digits compared, for each action of a card. */
const EXACT_WORDS: Record<
  Exclude<BriefWordsChosen, "pick" | "own_reference">,
  readonly string[]
> = {
  approve: ["approve", "approved"],
  skip: ["skip", "skip it", "skip the brief", "skip the brief just build"],
  continue: ["continue"],
  stop: ["stop", "stop here"],
};

/**
 * Fork (FORK.md 1.66, live 1130h D1): his WHOLE message is exactly one of a card's own answers
 * (an action's label or word, or a direction's letter or label), case, spacing and punctuation
 * aside: "approve", "Approve!", "skip", "stop", "B", "b.", "B: Monogram". That is certain and
 * needs no judge (a judge that timed out once turned a typed "approve" into a change). Any other
 * message, a question ("approve?"), or one that fits more than one card, is undefined: the judge
 * reads it.
 */
export function exactBriefWords(
  message: string,
  cards: readonly BriefWordsCard[],
): BriefWordsDecision | undefined {
  if (/[?\uff1f\u061f]/.test(message)) return undefined;
  const said = briefWordsNormal(message);
  if (!said || said.length > 60) return undefined;
  const hits: BriefWordsDecision[] = [];
  for (const card of cards) {
    if (card.on === "pick") {
      for (const direction of card.directions ?? []) {
        const title = briefWordsNormal(stripDirectionMarker(direction.title, direction.letter));
        const letter = direction.letter.toLowerCase();
        const forms = [letter, `${letter} ${title}`, `direction ${letter}`, `option ${letter}`];
        if (title.length > 2) forms.push(title);
        if (forms.includes(said))
          hits.push({
            action: "pick",
            basis: "exact",
            card,
            direction: direction.letter,
            quote: message.trim(),
            confidence: 1,
          });
      }
      continue;
    }
    for (const action of BRIEF_WORDS_CARD_ACTIONS[card.on]) {
      if (action === "pick" || action === "own_reference") continue;
      if (EXACT_WORDS[action].includes(said))
        hits.push({ action, basis: "exact", card, quote: message.trim(), confidence: 1 });
    }
  }
  const distinct = new Set(hits.map((hit) => `${hit.card?.key}:${hit.action}:${hit.direction}`));
  return distinct.size === 1 ? hits[0] : undefined;
}

/** The card kind of a brief item in Waiting on you, from its block kind. */
export function briefInboxCardOn(blockKind: string): BriefWordsCardOn | undefined {
  return blockKind === "brief_directions"
    ? "pick"
    : blockKind === "brief_budget"
      ? "budget"
      : blockKind === "brief_approval"
        ? "approval"
        : undefined;
}

/**
 * A brief item of Waiting on you as the reader sees it: one card, its directions read from the
 * option labels ("B: Monogram"), each with the option id it answers with.
 */
export function briefInboxCard(item: {
  blockKind: string;
  title: string;
  options: ReadonlyArray<{ id: string; label: string }>;
}):
  | { card: BriefWordsCard; directions: Array<{ id: string; letter: string; title: string }> }
  | undefined {
  const on = briefInboxCardOn(item.blockKind);
  if (!on) return undefined;
  const directions =
    on === "pick"
      ? item.options.flatMap((option) => {
          const match = /^([A-Z])\s*:\s*(.*)$/.exec(option.label);
          return match
            ? [
                {
                  id: option.id,
                  letter: match[1]!,
                  title: stripDirectionMarker(match[2]!, match[1]!),
                },
              ]
            : [];
        })
      : [];
  if (on === "pick" && !directions.length) return undefined;
  return {
    card: { key: "C1", on, title: item.title, ...(on === "pick" ? { directions } : {}) },
    directions,
  };
}

/** The option id a reading of a brief item answers with, if it is one of the item's options. */
export function briefInboxOptionOf(
  item: { options: ReadonlyArray<{ id: string }> },
  directions: ReadonlyArray<{ id: string; letter: string }>,
  decision: Pick<BriefWordsDecision, "action" | "direction">,
): string | undefined {
  const optionId =
    decision.action === "pick"
      ? directions.find((d) => d.letter === decision.direction)?.id
      : decision.action === "own_reference" || decision.action === "none"
        ? undefined
        : decision.action;
  return optionId && item.options.some((option) => option.id === optionId) ? optionId : undefined;
}

/**
 * Fork (FORK.md 1.66, live 1130h D1): his typed answer on a brief item is exactly one of its
 * options (see {@link exactBriefWords}): that option's id, with no judge; else undefined.
 */
export function exactBriefInboxOption(
  item: { blockKind: string; title: string; options: ReadonlyArray<{ id: string; label: string }> },
  text: string,
): string | undefined {
  const shape = briefInboxCard(item);
  if (!shape) return undefined;
  const exact = exactBriefWords(text, [shape.card]);
  return exact ? briefInboxOptionOf(item, shape.directions, exact) : undefined;
}
