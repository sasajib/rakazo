/**
 * Fork (FORK.md 1.45): the work ledger. One tracked item per piece of work the person gave, kept
 * until an end he was told about, and grouped into workstreams. This file is pure: the states, the
 * judges' instructions and parsers, and the rules that turn a verdict into a state. The adapters
 * call the model and write the rows.
 *
 * Reading what a message or a reply MEANS is the judges' job; nothing here matches his words.
 * Every rule's default, when a judge did not answer, is the one that keeps the work visible: an
 * unread message is kept as an item, an unjudged ending never closes one.
 */

export const WORK_ITEM_STATES = [
  "open",
  "working",
  "waiting_on_owner",
  "waiting_on_agent",
  "stalled",
  "done_told",
  "done_untold",
  "dropped",
] as const;
export type WorkItemState = (typeof WORK_ITEM_STATES)[number];

/** States in which the work is still to be done by somebody. */
export const WORK_ITEM_LIVE_STATES: readonly WorkItemState[] = [
  "open",
  "working",
  "waiting_on_owner",
  "waiting_on_agent",
  "stalled",
];
/** States the stall watch looks at: the agents hold the work and nothing waits on him. */
export const WORK_ITEM_WATCHED_STATES: readonly WorkItemState[] = [
  "open",
  "working",
  "waiting_on_agent",
];
/** Ended: he was told, or it is his to see as "finished, not reported". */
export const WORK_ITEM_CLOSED_STATES: readonly WorkItemState[] = ["done_told", "dropped"];

export const WORKSTREAM_STATES = ["now", "next", "parked", "done", "dropped"] as const;
export type WorkstreamState = (typeof WORKSTREAM_STATES)[number];
export const WORKSTREAM_WAITING = ["nothing", "owner", "agent", "outside"] as const;
export type WorkstreamWaiting = (typeof WORKSTREAM_WAITING)[number];

export type WorkItemKind = "new_task" | "addition" | "replace";

export interface WorkDelegation {
  botId: string;
  runId: string;
  /** agent = a request to another agent; helper = a background helper of the owner agent. */
  kind: "agent" | "helper";
  title: string;
  /** working | done | failed | stopped */
  state: string;
  at: string;
}

const oneLine = (text: unknown, max: number): string => {
  const value = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
};

/** A title when the judge wrote none: the first line of the message, cut. */
export function fallbackWorkTitle(text: string, max = 100): string {
  const line =
    text
      .split(/\r?\n/)
      .map((part) => part.trim())
      .find(Boolean) ?? "";
  return oneLine(line, max) || "(no text)";
}

// ---------------------------------------------------------------------------------------------
// Intake: is this message of his a piece of work, and which workstream does it belong to?
// ---------------------------------------------------------------------------------------------

export const WORK_INTAKE_KINDS = ["task", "question", "chat"] as const;
export type WorkIntakeKind = (typeof WORK_INTAKE_KINDS)[number];

export const WORK_INTAKE_JUDGE_INSTRUCTIONS = [
  "A person runs a team of AI agents through chat. You read ONE new message of his and decide",
  "whether it gives the agents a piece of work that must be tracked until it is finished and he is",
  "told. Decide by meaning, in any language, never by keywords.",
  "",
  "kind:",
  '- "task": he wants something DONE or CHANGED: made, written, fixed, researched, set up, added,',
  "  removed, sent, published, checked and then acted on, or done differently than before. It is a",
  "  task also when it is phrased as a question, a wish, a doubt or a complaint whose point is that",
  '  something should be done ("shouldn\'t the developer have that too?", "did you add it? it must',
  '  not be ignored", "the page still looks broken"), when it is very short ("yes add me as',
  '  author"), when it adds a requirement to work already going on, and when it corrects or',
  "  replaces earlier work. A yes that accepts an OFFER the agent just made to do something is a",
  "  task (the offered work is now wanted).",
  '- "question": he wants to KNOW something and the reply itself is all he wants: an explanation,',
  '  a fact, an opinion, a status ("how is it going", "is it done?", "what is the link between X',
  '  and Y"). Nothing has to be made or changed afterwards.',
  '- "chat": nothing to do and nothing to answer at length: thanks, ok, greetings, reactions, a',
  "  plain choice or value that answers what the agent asked him, permission to go on with work",
  "  already agreed, call control, a remark.",
  "When it could be a task or something else, say task with a lower confidence: a tracked item",
  "that turns out small costs little, a piece of work nobody tracks is lost.",
  "",
  "title: for a task, ONE line of at most 12 words that names the work as an outcome, in English,",
  'in your own words (e.g. "Add him as named content writer on the site"). Use the recent turns',
  'to resolve "it", "that", "him". No quotes, no trailing period. Empty for question and chat.',
  "",
  "workstream: the topic this work belongs to. You get the open workstreams as W1, W2, ... with",
  'their titles. Answer the key of the ONE it clearly continues or is part of, or "new" when it',
  'starts another topic or you are not sure. For "new", write workstream_title: the topic in at',
  "most 6 words (broader than the task: the project or area, not the single step).",
  "",
  'Reply with JSON only: {"kind": "task|question|chat", "confidence": 0.0, "title": "",',
  '"workstream": "W1|new", "workstream_confidence": 0.0, "workstream_title": ""}.',
  "Think in at most three short sentences, then answer.",
].join("\n");

export interface WorkIntakeAnswer {
  kind: WorkIntakeKind;
  confidence: number;
  title: string;
  /** A key the judge was given (W1...), or null for a new workstream. */
  workstream: string | null;
  workstreamConfidence: number;
  workstreamTitle: string;
}

export type WorkJudgeFailure = "timeout" | "error" | "off" | "invalid";

function jsonObject(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== "string") return undefined;
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    const value: unknown = JSON.parse(raw.slice(start, end + 1));
    return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

const unit = (value: unknown): number => {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(1, Math.max(0, number)) : 0;
};

export function parseWorkIntakeAnswer(raw: unknown): WorkIntakeAnswer | undefined {
  const record = jsonObject(raw);
  if (!record) return undefined;
  const kind = String(record.kind ?? "")
    .trim()
    .toLowerCase();
  if (!(WORK_INTAKE_KINDS as readonly string[]).includes(kind)) return undefined;
  const stream = String(record.workstream ?? "")
    .trim()
    .toUpperCase();
  return {
    kind: kind as WorkIntakeKind,
    confidence: unit(record.confidence),
    title: oneLine(record.title, 140),
    workstream: /^W\d+$/.test(stream) ? stream : null,
    workstreamConfidence: unit(record.workstream_confidence),
    workstreamTitle: oneLine(record.workstream_title, 80),
  };
}

/** Below this a "question" or "chat" verdict is not trusted, and the message is kept as work. */
export const DEFAULT_WORK_INTAKE_MIN_CONFIDENCE = 0.6;
/** Below this an "attach to workstream X" verdict opens a new workstream instead. */
export const DEFAULT_WORKSTREAM_ATTACH_MIN_CONFIDENCE = 0.7;

export interface WorkIntakeDecision {
  /** Whether a work item is kept for the message. */
  track: boolean;
  /** judge = the judge said task; unsure = kept because nothing said clearly that it is not work. */
  basis: "judge" | "unsure" | "route" | "unjudged" | "not_work";
  kind?: WorkIntakeKind | undefined;
  confidence?: number | undefined;
}

/**
 * Whether a message becomes a tracked item. The dangerous miss is work read as chat, so only a
 * confident "question" or "chat" keeps nothing: an unanswered judge keeps the item (`unjudged`,
 * asked again by the worker pass), and the router's own word that the message adds a requirement
 * is enough by itself.
 */
export function decideWorkIntake(input: {
  judged: WorkIntakeAnswer | WorkJudgeFailure;
  /** The routing judge said the message adds a requirement to a task in flight (1.42). */
  routeAddsRequirement?: boolean | undefined;
  minConfidence?: number | undefined;
}): WorkIntakeDecision {
  const { judged } = input;
  if (typeof judged === "string")
    return input.routeAddsRequirement
      ? { track: true, basis: "route" }
      : { track: judged !== "off", basis: judged === "off" ? "not_work" : "unjudged" };
  const common = { kind: judged.kind, confidence: judged.confidence };
  if (judged.kind === "task") return { track: true, basis: "judge", ...common };
  if (input.routeAddsRequirement) return { track: true, basis: "route", ...common };
  const minimum = input.minConfidence ?? DEFAULT_WORK_INTAKE_MIN_CONFIDENCE;
  return judged.confidence >= minimum
    ? { track: false, basis: "not_work", ...common }
    : { track: true, basis: "unsure", ...common };
}

/** The workstream a new item joins: one the judge named with confidence, else a new one. */
export function decideWorkstream(input: {
  judged: WorkIntakeAnswer | WorkJudgeFailure;
  /** Keys the judge was given, with the workstream ids. */
  keys: ReadonlyMap<string, string>;
  minConfidence?: number | undefined;
}): { workstreamId: string } | { create: true; title?: string | undefined } {
  const { judged } = input;
  if (typeof judged === "string") return { create: true };
  const id = judged.workstream ? input.keys.get(judged.workstream) : undefined;
  const minimum = input.minConfidence ?? DEFAULT_WORKSTREAM_ATTACH_MIN_CONFIDENCE;
  if (id && judged.workstreamConfidence >= minimum) return { workstreamId: id };
  return { create: true, title: judged.workstreamTitle || undefined };
}

/** The intake judge's user message, bounded. */
export function workIntakeInput(input: {
  message: string;
  /** How the router read it, when it was routed into a busy chat. */
  routedAs?: string | undefined;
  recentTurns?: ReadonlyArray<{ role: "person" | "agent"; text: string }> | undefined;
  workstreams?: ReadonlyArray<{ key: string; title: string; state: string }> | undefined;
}): string {
  return JSON.stringify({
    new_message: oneLine(input.message, 1_500),
    ...(input.routedAs ? { routed_as: input.routedAs } : {}),
    recent_turns: (input.recentTurns ?? [])
      .slice(-6)
      .map((turn) => ({ from: turn.role, text: oneLine(turn.text, 300) })),
    workstreams: (input.workstreams ?? []).slice(0, 8).map((stream) => ({
      key: stream.key,
      title: oneLine(stream.title, 100),
      state: stream.state,
    })),
  });
}

// ---------------------------------------------------------------------------------------------
// Ending: did THIS run do THIS item, and did its reply tell him?
// ---------------------------------------------------------------------------------------------

export const WORK_ENDING_JUDGE_INSTRUCTIONS = [
  "A person gave an AI agent a piece of work (the item). A run of the agent has just ended. You",
  "get the item, the steps the run took (tool names, files written) and its final reply to him.",
  "Decide, for THIS item only, what the run did about it. Other work the run did proves nothing.",
  "",
  "handled:",
  '- "done": the reply or the steps show that this item itself was carried out, or the reply',
  "  fully answers it when it only needed an answer, or the reply says clearly that the agent can",
  "  never do it (only he can, or it is impossible) and why (he then knows where it stands).",
  "  NOT done: a reply that says nothing was built or done yet, that it could not do it this time",
  "  (an error, a refusal, a lock, a spent budget), or that it waits for something (his approval,",
  '  a brief, a card, another agent, a file): that is "waiting_on_person" when it waits for his',
  '  answer or approval, else "not_done".',
  '- "partly": some of it was done and the rest is still to do, or it was handed to another agent',
  "  or a helper and their result has not come back.",
  '- "not_done": nothing shows work on this item: the reply is about something else, only',
  '  acknowledges it ("noted", "I will pick it up", "next step"), or promises it for later.',
  '- "waiting_on_person": the run stopped to ask him something it needs for this item.',
  '- "cancelled": he himself withdrew or replaced this item and the reply confirms that.',
  "When unsure between done and anything else, do not say done.",
  "",
  "reported: true only when the final reply tells him the outcome of THIS item (what was done or",
  "why it cannot be), so that he does not have to ask. A reply that never mentions it is false.",
  "",
  "progress: one line of at most 20 words saying where this item stands, in your own words.",
  "",
  'Reply with JSON only: {"handled": "done|partly|not_done|waiting_on_person|cancelled",',
  '"reported": false, "confidence": 0.0, "progress": ""}.',
  "Think in at most three short sentences, then answer.",
].join("\n");

export const WORK_HANDLED = [
  "done",
  "partly",
  "not_done",
  "waiting_on_person",
  "cancelled",
] as const;
export type WorkHandled = (typeof WORK_HANDLED)[number];

export interface WorkEndingAnswer {
  handled: WorkHandled;
  reported: boolean;
  confidence: number;
  progress: string;
}

export function parseWorkEndingAnswer(raw: unknown): WorkEndingAnswer | undefined {
  const record = jsonObject(raw);
  if (!record) return undefined;
  const handled = String(record.handled ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  if (!(WORK_HANDLED as readonly string[]).includes(handled)) return undefined;
  return {
    handled: handled as WorkHandled,
    reported: record.reported === true,
    confidence: unit(record.confidence),
    progress: oneLine(record.progress, 200),
  };
}

/** The ending judge's user message, bounded. */
export function workEndingInput(input: {
  title: string;
  request?: string | undefined;
  steps: readonly string[];
  filesWritten?: readonly string[] | undefined;
  finalReply: string;
  askedPerson?: boolean | undefined;
}): string {
  return JSON.stringify({
    item: { title: oneLine(input.title, 200), his_words: oneLine(input.request, 800) },
    run: {
      steps: input.steps.slice(-40),
      files_written: (input.filesWritten ?? []).slice(-12),
      asked_him_something: input.askedPerson === true,
      final_reply: input.finalReply.trim().slice(-2_500),
    },
  });
}

/** "done" closes an item only at this confidence; below it the item stays open. */
export const DEFAULT_WORK_DONE_MIN_CONFIDENCE = 0.7;

export interface WorkEndingFacts {
  /** completed | failed | cancelled */
  status: string;
  /** Why a failed or cancelled run ended, for the item's reason line. */
  statusReason?: string | undefined;
  judged: WorkEndingAnswer | WorkJudgeFailure;
  /** The run wrote a final reply to him. */
  hasReply: boolean;
  /** A continuation or replacement run carries the item on. */
  carriedOn: boolean;
  /** Helpers or requests to other agents are still out for this chat. */
  othersWorking: boolean;
  /** The run left a card or question open for him. */
  waitingOnPerson: boolean;
  doneMinConfidence?: number | undefined;
}

export interface WorkEndingDecision {
  state: WorkItemState;
  reason?: string | undefined;
  progress?: string | undefined;
  /** The item's result is this run's final reply. */
  result: boolean;
}

/**
 * The state of an item after a run that carried it ended. Never "done" without the judge saying
 * this item was handled; `done_told` also needs a final reply that reports it. A failed or stopped
 * run stalls the item with the reason unless another run carries it on.
 */
export function decideWorkEnding(facts: WorkEndingFacts): WorkEndingDecision {
  const judged = typeof facts.judged === "string" ? undefined : facts.judged;
  const progress = judged?.progress || undefined;
  if (facts.status !== "completed") {
    if (facts.carriedOn) return { state: "working", progress, result: false };
    return {
      state: "stalled",
      reason:
        facts.statusReason ?? `the run ${facts.status === "failed" ? "failed" : "was stopped"}`,
      progress,
      result: false,
    };
  }
  const minimum = facts.doneMinConfidence ?? DEFAULT_WORK_DONE_MIN_CONFIDENCE;
  if (judged?.handled === "done" && judged.confidence >= minimum) {
    return judged.reported && facts.hasReply
      ? { state: "done_told", progress, result: true }
      : {
          state: "done_untold",
          reason: "done, but the final reply did not report it",
          progress,
          result: false,
        };
  }
  if (judged?.handled === "cancelled" && judged.confidence >= minimum)
    return { state: "dropped", reason: "withdrawn or replaced by him", progress, result: true };
  if (facts.carriedOn) return { state: "working", progress, result: false };
  if (judged?.handled === "waiting_on_person" || facts.waitingOnPerson)
    return { state: "waiting_on_owner", progress, result: false };
  if (facts.othersWorking) return { state: "waiting_on_agent", progress, result: false };
  // Nothing carries it and nothing says it was done: it stays open for the next run in the chat
  // and for the stall watch. Never silently done.
  return {
    state: "open",
    reason: judged ? "the run ended without doing it" : "the run ended; not confirmed done",
    progress,
    result: false,
  };
}

// ---------------------------------------------------------------------------------------------
// Stall watch and the workstream cap
// ---------------------------------------------------------------------------------------------

export const WORK_NUDGE_NONCE_PREFIX = "work-nudge:";

/** The platform-made brief of a nudge run: do this item now, or say plainly what blocks it. */
export function workNudgePrompt(input: {
  items: ReadonlyArray<{ title: string; request?: string | undefined; since: string }>;
  escape: (text: string) => string;
}): string {
  const lines = input.items.map((item, index) => {
    const words = item.request ? ` His words: "${input.escape(oneLine(item.request, 400))}".` : "";
    return `${index + 1}. ${input.escape(item.title)} (given ${item.since}).${words}`;
  });
  return [
    "[Platform notice, not a message from the person. Work he gave you in this chat has had no",
    "progress and nobody was told why:",
    ...lines,
    "Do it now, in this turn, as far as you can decide by yourself. If it needs something only he",
    "can give, ask him one clear question with your recommended default. If it is already done,",
    "say so and name the result. If it should not be done, say why. Then report the outcome of each",
    "item in your final reply, one line per item. Do not repeat earlier replies.]",
  ].join("\n");
}

/** One line for all stalled items, posted once. */
export function stalledDigestLine(titles: readonly string[]): string {
  const shown = titles.slice(0, 3).map((title) => `"${oneLine(title, 70)}"`);
  const more = titles.length - shown.length;
  const list = `${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
  return titles.length === 1
    ? `Work that stopped moving: ${list}. It is marked stalled on the Work page; reopen, reassign or drop it there.`
    : `${titles.length} pieces of work stopped moving: ${list}. They are marked stalled on the Work page; reopen, reassign or drop them there.`;
}

export const DEFAULT_WORKSTREAM_NOW_CAP = 5;

/**
 * The workstream to park when `now` is over its soft cap: the stalest one that is not the new
 * one and is not about to finish (every item done but the telling, or nearly all done). Nothing
 * is ever blocked: with no candidate, nothing is parked.
 */
export function workstreamToPark(input: {
  cap: number;
  newId: string;
  now: ReadonlyArray<{
    id: string;
    title: string;
    lastProgressAt: Date;
    openItems: number;
    doneItems: number;
  }>;
}): { id: string; title: string } | undefined {
  if (input.cap <= 0 || input.now.length <= input.cap) return undefined;
  const finishing = (stream: (typeof input.now)[number]) =>
    stream.doneItems > 0 && stream.openItems <= 1 && stream.doneItems >= stream.openItems;
  const candidates = input.now
    .filter((stream) => stream.id !== input.newId && !finishing(stream))
    .sort(
      (a, b) => a.lastProgressAt.getTime() - b.lastProgressAt.getTime() || a.id.localeCompare(b.id),
    );
  const pick = candidates[0];
  return pick ? { id: pick.id, title: pick.title } : undefined;
}

/** One line naming what was parked for the new work. */
export function parkedNotice(input: { started: string; parked: string; cap: number }): string {
  return `Started "${oneLine(input.started, 70)}". More than ${input.cap} topics were open at once, so "${oneLine(input.parked, 70)}" (the one longest without progress) is parked; nothing is lost, reopen it on the Work page.`;
}

/** A workstream is finished when it has items and every one of them ended told or dropped. */
export function workstreamIsDone(states: readonly string[]): boolean {
  return (
    states.length > 0 &&
    states.some((state) => state === "done_told") &&
    states.every((state) => state === "done_told" || state === "dropped")
  );
}

// ---------------------------------------------------------------------------------------------
// Fork (FORK.md 1.54): an agent's own note that stopped moving, read once before it becomes work
// ---------------------------------------------------------------------------------------------

/**
 * The ending judge's reading of an agent's note (its scratchpad item) that is parked, or open with
 * nothing running. Same plumbing and the same `handled` vocabulary as the ending judge; it also
 * says WHO the work waits on and, when that is the owner, the one concrete thing he must give.
 */
export const WORK_NOTE_JUDGE_INSTRUCTIONS = [
  "An AI agent keeps notes on its own open work. You get ONE note: its title, its text, whether",
  "the agent parked it, and how long ago it last changed, and the name of the person the agent",
  "works for (owner_name; notes often call him by that name). Nothing is running for it now.",
  "Decide where this piece of work stands, from the note alone. Judge by meaning, not keywords.",
  "",
  "handled:",
  '- "done": the note says the work itself is finished or delivered ("Done: ...", "all ... made",',
  '  "deployed", "sent"), even when it lists optional extras or checks someone MAY want later.',
  '- "partly": some of it is done and a real part is still to do by the agent or someone else.',
  '- "not_done": nothing of it is done yet, or the note only plans or describes the task.',
  '- "waiting_on_person": the work cannot go on until a person gives, decides or does something.',
  '- "cancelled": the note says the work was withdrawn, replaced or is no longer wanted.',
  "When unsure between done and anything else, do not say done.",
  "",
  "waiting_on: who the work waits on now:",
  '- "owner": the person the agent works for (the note names him by owner_name, says "waiting on him",',
  '  "his go-ahead",',
  '  "his answer", or he is the only one who could give what is missing).',
  '- "someone_else": another person, another agent, a tool or access that is broken, an outside',
  "  event or simply time (a report from a colleague, a build, a vendor, two weeks of data).",
  '- "nobody": the agent itself could go on, or the work is done.',
  'When it waits on him AND on others, it is "owner" as soon as one thing only he can give is',
  "missing (his choice of a date or a window, his approval, his signature, his own data).",
  "A decision the note leaves open that the agent can take itself (how to build something, a",
  'technical or wording choice) does not wait on him: "nobody", unless the note says it is his.',
  "",
  "owner_need: ONLY when waiting_on is owner: the one concrete thing he must give or decide,",
  'as a short request to him ("Give the VAT number for the invoices", "Pick the launch date").',
  "Name what, not why. If the note does not say clearly what",
  'he must give, leave it "": a vague "waiting on him" is not a need.',
  "",
  "progress: one line of at most 20 words saying where the work stands, in your own words.",
  "",
  'Reply with JSON only: {"handled": "done|partly|not_done|waiting_on_person|cancelled",',
  '"waiting_on": "owner|someone_else|nobody", "owner_need": "", "confidence": 0.0, "progress": ""}.',
  "Think in at most three short sentences, then answer.",
].join("\n");

export const WORK_NOTE_WAITING = ["owner", "someone_else", "nobody"] as const;
/**
 * The reason line of a work item that waits on him for one named thing (`waiting_on_owner`); the
 * owner inbox shows the need itself as the question (ownerAttentionItems, kind owner_need).
 */
export const WORK_OWNER_NEED_PREFIX = "waiting on him: ";
export type WorkNoteWaiting = (typeof WORK_NOTE_WAITING)[number];

export interface WorkNoteAnswer {
  handled: WorkHandled;
  waitingOn: WorkNoteWaiting;
  ownerNeed: string;
  confidence: number;
  progress: string;
}

export function parseWorkNoteAnswer(raw: unknown): WorkNoteAnswer | undefined {
  const ending = parseWorkEndingAnswer(raw);
  const record = jsonObject(raw);
  if (!ending || !record) return undefined;
  const waiting = String(record.waiting_on ?? record.waitingOn ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  const waitingOn = (WORK_NOTE_WAITING as readonly string[]).includes(waiting)
    ? (waiting as WorkNoteWaiting)
    : ending.handled === "waiting_on_person"
      ? "someone_else"
      : "nobody";
  return {
    handled: ending.handled,
    waitingOn,
    ownerNeed: oneLine(record.owner_need ?? record.ownerNeed, 240),
    confidence: ending.confidence,
    progress: ending.progress,
  };
}

/** The note judge's user message, bounded. */
export function workNoteInput(input: {
  title: string;
  notes: string;
  status: string;
  idleMinutes: number;
  /** The person the agent works for, as notes name him. */
  ownerName?: string | undefined;
}): string {
  return JSON.stringify({
    ...(input.ownerName ? { owner_name: oneLine(input.ownerName, 80) } : {}),
    note: {
      title: oneLine(input.title, 200),
      text: oneLine(input.notes, 1_600),
      parked_by_the_agent: input.status === "parked",
      last_changed_minutes_ago: Math.max(0, Math.round(input.idleMinutes)),
    },
  });
}

export interface WorkNoteDecision {
  /** The work item's state, or undefined = no reading (keep it out of the inbox, ask again). */
  state: WorkItemState | undefined;
  reason: string;
  progress?: string | undefined;
  /** The concrete thing he must give (only with state waiting_on_owner). */
  ownerNeed?: string | undefined;
}

/**
 * What the reading of a note makes of it. Deterministic; the judge only reads. Safe default:
 * nothing waits on him unless the judge names what he must give; nothing is done unless the
 * judge says so with confidence.
 */
export function decideWorkNote(input: {
  judged: WorkNoteAnswer | WorkJudgeFailure;
  status: string;
  notes: string;
  doneMinConfidence?: number | undefined;
}): WorkNoteDecision {
  const minimum = input.doneMinConfidence ?? DEFAULT_WORK_DONE_MIN_CONFIDENCE;
  const parked = input.status === "parked";
  const said = oneLine(input.notes.replace(/\[routed [^\]]*\]/g, ""), 200);
  const leftAs = parked
    ? `parked by the agent${said ? `: ${said}` : ""}`
    : "left open by the agent with nothing moving";
  const judged = typeof input.judged === "string" ? undefined : input.judged;
  if (!judged) return { state: undefined, reason: leftAs };
  const progress = judged.progress || undefined;
  if (judged.handled === "done" && judged.confidence >= minimum)
    return { state: "done_untold", reason: "the agent's note says it is done", progress };
  if (judged.handled === "cancelled" && judged.confidence >= minimum)
    return { state: "dropped", reason: "the agent's note says it is no longer wanted", progress };
  if (judged.waitingOn === "owner" && judged.ownerNeed && judged.confidence >= minimum)
    return {
      state: "waiting_on_owner",
      reason: `${WORK_OWNER_NEED_PREFIX}${judged.ownerNeed}`,
      progress,
      ownerNeed: judged.ownerNeed,
    };
  if (judged.waitingOn === "someone_else" || judged.waitingOn === "owner")
    return { state: "waiting_on_agent", reason: leftAs, progress };
  return { state: "open", reason: leftAs, progress };
}
