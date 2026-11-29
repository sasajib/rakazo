/**
 * Fork (FORK.md 1.46): what a finished reply is, as the owner would take it.
 *
 * Four kinds, by how the reply ENDS for him:
 *   - asks:   it needs him: a question he must answer, something he must do, a decision or an
 *             approval it waits for;
 *   - offers: it is done and holds out more ("I can also...", "say the word and I'll...");
 *   - result: it reports a result, an answer or news, and asks nothing;
 *   - ack:    it only acknowledges, confirms receipt or passes a note along ("noted", "got it",
 *             "thanks, I'll use that"), with nothing new for him.
 *
 * One reading serves three things: an ask or an offer is a pending decision (decided by the agent
 * side or tracked in the owner's inbox, never left as a sentence in a chat), the finish
 * notification goes out only for a reply that carries a result or needs him, and an open inbox
 * item the reply shows to be no longer needed is retired. Meaning decides, so a small model
 * judges; with no verdict nothing is tracked, decided or retired, and the notification falls back
 * to who started the run. Pure; the adapters call the model and act.
 */

export const REPLY_KINDS = ["asks", "offers", "result", "ack"] as const;
export type ReplyKind = (typeof REPLY_KINDS)[number];

export interface ReplyJudgeAnswer {
  kind: ReplyKind;
  /** The reply also delivers a result, an answer or news he would want to see. */
  carriesResult: boolean;
  /** It says a piece of work he asked for is now finished or delivered. */
  closesWork: boolean;
  /** For asks / offers: the one question put to him, in one sentence. */
  question: string;
  /** The choices the reply names, if any. */
  options: string[];
  /** The option the reply itself recommends, if it does. */
  recommended: string;
  /** What waits until he answers, in a few words. */
  blocked: string;
  /** Ids of the open items given that this reply shows are settled or no longer needed. */
  settled: string[];
  confidence: number;
}
export type ReplyJudgeFailure = "off" | "timeout" | "error" | "invalid";

export interface ReplyJudgeInput {
  /** The reply's text. Only its end (and a little of its start) is sent. */
  reply: string;
  /** What the run was asked, cut short. */
  request?: string | undefined;
  /** Who the reply is for: the owner, or another agent that asked. */
  reader: "owner" | "agent";
  /** Questions of this agent in this chat that still wait on the owner. */
  openItems?: ReadonlyArray<{ id: string; question: string }> | undefined;
}

const clip = (text: string | undefined, max: number): string =>
  (text ?? "")
    .replace(/[ \t]+/g, " ")
    .trim()
    .slice(0, max);

/**
 * The head and the tail of a long reply: a reply's kind shows at its end.
 *
 * Fork (FORK.md 1.53): 300 + 1200 characters (was 500 + 1800). The judges' model thinks about all
 * it is given and its time is that thinking; the reply judge's eval keeps its score at this size.
 */
export const REPLY_JUDGE_EXCERPT = { head: 300, tail: 1_200 } as const;

export function replyExcerpt(
  reply: string,
  headChars: number = REPLY_JUDGE_EXCERPT.head,
  tailChars: number = REPLY_JUDGE_EXCERPT.tail,
): string {
  const text = reply.trim();
  if (text.length <= headChars + tailChars + 40) return text;
  return `${text.slice(0, headChars)}\n[...]\n${text.slice(-tailChars)}`;
}

export function replyJudgeInput(input: ReplyJudgeInput): string {
  return JSON.stringify({
    reader: input.reader,
    ...(input.request ? { request: clip(input.request, 500) } : {}),
    reply: replyExcerpt(input.reply),
    whole_reply_chars: input.reply.trim().length,
    ...(input.openItems?.length
      ? {
          open_questions: input.openItems
            .slice(0, 8)
            .map((item) => ({ id: item.id, question: clip(item.question, 240) })),
        }
      : {}),
  });
}

export const REPLY_JUDGE_INSTRUCTIONS = [
  "You read the final reply an AI agent wrote at the end of a piece of work and say what kind of",
  "reply it is for the person it works for (the owner). Judge by meaning, not by keywords, and by",
  "how the reply leaves things for HIM.",
  "",
  "kind (exactly one):",
  '- "asks": the reply needs him. It ends on a question he has to answer, asks him to choose,',
  "  approve, confirm, send, click, provide something or do something by hand, or says work is",
  '  waiting on him. A polite or indirect request counts ("reply \'go\' and I start", "please tap',
  '  Approve", "I still need your key").',
  '- "offers": the work asked for is done and the reply only holds out optional more ("I can also',
  '  draft the follow-up if you like", "want me to turn this into a slide?"). Nothing waits on him.',
  '- "result": it reports a result, an answer, findings, a status with news, or a delivered file,',
  "  and asks him nothing.",
  '- "ack": it only acknowledges, thanks, confirms receipt, says it noted or will use something,',
  "  or passes a short note along, with no new result for him and no question. A reply to another",
  "  agent that just confirms its report is ack.",
  "A rhetorical question, or a question the reply answers itself, is not asks. A reply that gives",
  'a result and THEN asks him to decide something is "asks" with carries_result true. A reply',
  'that gives a result and then offers more is "offers" with carries_result true.',
  "",
  "carries_result: true when the reply delivers something he would want to see even without the",
  "question: a finished piece, findings, an answer, real news. False for a bare question or an ack.",
  "closes_work: true when it says a piece of work he asked for is now finished or delivered.",
  "question: for asks/offers, the ONE thing put to him, rewritten as a short self-contained",
  "question he could answer from a list without the chat (no 'this', no 'the above'). Else \"\".",
  "options: the choices the reply names for that question, two to four short labels, or [].",
  'recommended: the option the reply itself recommends or would do by default, or "".',
  'blocked: a few words on what waits until he answers, or "".',
  "settled: when open_questions are given, the ids of those this reply clearly shows are settled,",
  "obtained another way or no longer needed. Only when the reply says so plainly; else [].",
  "A reply that names an open question as STILL waiting on him (it still needs his answer, his",
  "approval, his choice; it points him to the card; it says the work is held until he decides)",
  "does not settle it, even when everything around it is reported as done: mentioning a question",
  "is not settling it. Neither does a reply in which the agent only assumes an answer for now.",
  "confidence: 0 to 1.",
  "",
  "Answer with ONE JSON object and nothing else:",
  '{"kind":"...","carries_result":false,"closes_work":false,"question":"","options":[],',
  '"recommended":"","blocked":"","settled":[],"confidence":0.0}',
].join("\n");

const line = (value: unknown, max: number): string =>
  String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

export function parseReplyJudgeAnswer(
  raw: unknown,
  knownItemIds: readonly string[] = [],
): ReplyJudgeAnswer | undefined {
  if (typeof raw !== "string") return undefined;
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  let record: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(raw.slice(start, end + 1));
    if (!value || typeof value !== "object") return undefined;
    record = value as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const kind = String(record.kind ?? "")
    .trim()
    .toLowerCase();
  if (!(REPLY_KINDS as readonly string[]).includes(kind)) return undefined;
  const confidence = Number(record.confidence);
  const options = Array.isArray(record.options)
    ? [...new Set(record.options.map((option) => line(option, 80)).filter(Boolean))].slice(0, 4)
    : [];
  const settled = Array.isArray(record.settled)
    ? record.settled.map((id) => String(id)).filter((id) => knownItemIds.includes(id))
    : [];
  return {
    kind: kind as ReplyKind,
    carriesResult: record.carries_result === true,
    closesWork: record.closes_work === true,
    question: line(record.question, 400),
    options,
    recommended: line(record.recommended, 160),
    blocked: line(record.blocked, 200),
    settled,
    confidence: Number.isFinite(confidence) ? Math.min(1, Math.max(0, confidence)) : 0,
  };
}

/** Why a finished run's notification was sent or kept for the digest. */
export type PushReason =
  | "result"
  | "needs_owner"
  | "closes_work"
  | "ack"
  | "offer_only"
  | "relay"
  | "ask_tracked"
  | "decided_continue"
  | "judge_unavailable"
  | "judge_unavailable_relay"
  | "policy_off";

export interface PushVerdict {
  push: boolean;
  reason: PushReason;
}

/**
 * Runs that pass on another agent's word or continue the platform's own chain: their replies are
 * relays unless they need the owner or close a piece of his work.
 */
export const RELAY_TRIGGERS: ReadonlySet<string> = new Set([
  "bot_message",
  "helper_result",
  "spawn",
  "tickets",
  "webhook",
]);

/**
 * Whether a completed run's "finished" notification goes to the phone now.
 *   - a relay run (another agent's report, a result coming back): only when it closes a piece of
 *     his work; a question from it goes through the inbox, which pushes by its own rule;
 *   - any other run: when the reply carries a result or needs him; a bare acknowledgement or an
 *     offer with nothing new stays in the chat and the digest;
 *   - no verdict: a relay waits for the digest, every other run notifies as before.
 */
export function pushVerdict(input: {
  trigger: string;
  /** A follow-up the platform started (a continuation), not the person. */
  platformFollowUp?: boolean | undefined;
  judged: ReplyJudgeAnswer | ReplyJudgeFailure;
  minConfidence: number;
}): PushVerdict {
  const relay = RELAY_TRIGGERS.has(input.trigger);
  const { judged } = input;
  if (typeof judged === "string" || judged.confidence < input.minConfidence) {
    return relay
      ? { push: false, reason: "judge_unavailable_relay" }
      : { push: true, reason: "judge_unavailable" };
  }
  if (relay) {
    if (judged.closesWork) return { push: true, reason: "closes_work" };
    if (judged.kind === "asks") return { push: false, reason: "ask_tracked" };
    return { push: false, reason: "relay" };
  }
  if (judged.kind === "asks") return { push: true, reason: "needs_owner" };
  if (judged.kind === "result" || judged.carriesResult || judged.closesWork)
    return { push: true, reason: judged.closesWork ? "closes_work" : "result" };
  return { push: false, reason: judged.kind === "ack" ? "ack" : "offer_only" };
}
