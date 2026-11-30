/**
 * Fork (FORK.md 1.46): decision rights. Who decides a pending decision: the agent, or the owner.
 *
 * An agent that is about to ask the owner (the ask tool, a plan card that would wait, a final reply
 * that ends on a question or an offer) has a pending decision. A small model reads what the
 * decision is ABOUT (its class and five facts about it); the rule then comes from the Space's
 * policy table, never from the model:
 *   - decide_log:      the agent's call. The platform answers for the owner, logs it, work goes on.
 *   - decide_notify:   the same, and the owner is told in the next digest.
 *   - propose_default: the owner is asked with a recommended default and a deadline; on timeout
 *                      the default applies, and only if it is reversible and stays inside.
 *   - must_ask:        the owner's by nature. It waits for him; no timeout ever decides it.
 *
 * Meaning decides the class, so a model judges it ({@link DECISION_JUDGE_INSTRUCTIONS}). What
 * follows is deterministic ({@link resolveDecision}): a fact that makes the decision his (money,
 * outward, account, cannot be undone, only he knows) is must_ask whatever the class; no verdict
 * (timeout, error, unreadable, switched off) asks; low confidence never does more than
 * decide_notify. This file is pure; the adapters call the model and act.
 */

export const DECISION_CLASSES = [
  "money",
  "outward",
  "account",
  "deletion",
  "brand_taste",
  "strategy",
  "scope",
  "technical",
  "internal",
] as const;
export type DecisionClass = (typeof DECISION_CLASSES)[number];

export const DECISION_RULES = [
  "decide_log",
  "decide_notify",
  "propose_default",
  "must_ask",
] as const;
export type DecisionRule = (typeof DECISION_RULES)[number];

/** Classes whose rule a standing decision or the model's reading can never lower. */
export const OWNER_BY_NATURE_CLASSES: ReadonlySet<DecisionClass> = new Set([
  "money",
  "outward",
  "account",
  "deletion",
]);

export interface DecisionPolicyRow {
  rule: DecisionRule;
  /** For propose_default: hours until the recommended default applies. */
  deadlineHours?: number | undefined;
  /** The owner's own note on this class, shown to the judge and in Settings. */
  note?: string | undefined;
}
export type DecisionPolicy = Record<DecisionClass, DecisionPolicyRow>;

export const DEFAULT_PROPOSAL_DEADLINE_HOURS = 12;
export const MIN_PROPOSAL_DEADLINE_HOURS = 1;
export const MAX_PROPOSAL_DEADLINE_HOURS = 24 * 14;

/** What each class covers, in plain words: the judge's and the Settings page's shared text. */
export const DECISION_CLASS_MEANING: Record<DecisionClass, string> = {
  money:
    "spending or committing money: a purchase, a paid plan or tool, a quote, price, invoice or refund",
  outward:
    "something people outside the team will see or receive: sending a message or email, publishing, posting, submitting, making a promise to someone",
  account:
    "an account, login, credential, key, permission or setting of an outside service (creating, changing, granting, connecting)",
  deletion:
    "deleting or overwriting something that existed before this task, or any other change that cannot be taken back",
  brand_taste:
    "how the owner's brand or public work looks, sounds or is named: design direction, logo, name, headline, tone, final wording of public copy",
  strategy:
    "the direction of the business or of a whole piece of work: goals, priorities between pieces of work, positioning, dropping or pausing a workstream",
  scope:
    "the size, order and cut of the work inside the task already given: what to include, which part first, whether to continue the next obvious step",
  technical:
    "how to do the work: tools, libraries, file layout, formats, methods, fixes, which source to read",
  internal:
    "organising inside the team: who does what, notes, memory, naming, routing a message to a teammate, housekeeping",
};

export const DEFAULT_DECISION_POLICY: DecisionPolicy = {
  money: { rule: "must_ask" },
  outward: { rule: "must_ask" },
  account: { rule: "must_ask" },
  deletion: { rule: "must_ask" },
  brand_taste: { rule: "propose_default", deadlineHours: DEFAULT_PROPOSAL_DEADLINE_HOURS },
  strategy: { rule: "must_ask" },
  scope: { rule: "decide_notify" },
  technical: { rule: "decide_log" },
  internal: { rule: "decide_log" },
};

const isClass = (value: unknown): value is DecisionClass =>
  (DECISION_CLASSES as readonly unknown[]).includes(value);
const isRule = (value: unknown): value is DecisionRule =>
  (DECISION_RULES as readonly unknown[]).includes(value);

function clampDeadline(value: unknown): number | undefined {
  const hours = Number(value);
  if (!Number.isFinite(hours) || hours <= 0) return undefined;
  return Math.min(MAX_PROPOSAL_DEADLINE_HOURS, Math.max(MIN_PROPOSAL_DEADLINE_HOURS, hours));
}

/**
 * The policy in force: the defaults with the Space's stored rows over them. Anything unreadable
 * in a stored row is ignored, so a bad edit can only leave a class at its default.
 */
export function mergeDecisionPolicy(stored: unknown): DecisionPolicy {
  const policy: DecisionPolicy = structuredClone(DEFAULT_DECISION_POLICY);
  if (!stored || typeof stored !== "object") return policy;
  for (const [key, value] of Object.entries(stored as Record<string, unknown>)) {
    if (!isClass(key) || !value || typeof value !== "object") continue;
    const row = value as Record<string, unknown>;
    if (!isRule(row.rule)) continue;
    const deadlineHours = clampDeadline(row.deadlineHours) ?? policy[key].deadlineHours;
    const note = typeof row.note === "string" ? row.note.trim().slice(0, 300) : undefined;
    policy[key] = {
      rule: row.rule,
      ...(deadlineHours ? { deadlineHours } : {}),
      ...(note ? { note } : {}),
    };
  }
  return policy;
}

/** Only the rows that differ from the defaults: what is stored for a Space. */
export function decisionPolicyOverrides(policy: DecisionPolicy): Partial<DecisionPolicy> {
  const overrides: Partial<DecisionPolicy> = {};
  for (const name of DECISION_CLASSES) {
    const row = policy[name];
    const base = DEFAULT_DECISION_POLICY[name];
    if (
      row.rule !== base.rule ||
      (row.deadlineHours ?? undefined) !== (base.deadlineHours ?? undefined) ||
      row.note
    )
      overrides[name] = row;
  }
  return overrides;
}

/** The facts that make a decision the owner's whatever its class. */
export interface DecisionFlags {
  /** It spends or commits money. */
  money: boolean;
  /** Someone outside the team would see or receive the result. */
  outward: boolean;
  /** It creates or changes an account, credential, permission or outside setting. */
  account: boolean;
  /** It cannot be taken back once done. */
  irreversible: boolean;
  /** It needs a fact, secret or personal preference only the owner has. */
  ownerFact: boolean;
}

export const NO_DECISION_FLAGS: DecisionFlags = {
  money: false,
  outward: false,
  account: false,
  irreversible: false,
  ownerFact: false,
};

export type CostOfDelay = "low" | "medium" | "high";

/** What the judge answered, parsed. */
export interface DecisionJudgeAnswer {
  class: DecisionClass;
  flags: DecisionFlags;
  /** Key or id of the standing decision / earlier decision that already settles this, if any. */
  coveredBy: string | null;
  /** The option the judge would take as the owner's co-worker. */
  choice: string;
  reason: string;
  costOfDelay: CostOfDelay;
  /** What cannot proceed until this is settled, in a few words. */
  blocked: string;
  confidence: number;
  /**
   * Integration 1129: the question asks the owner to approve, confirm or choose the plan,
   * concept, brief or overall direction of a piece of work as a whole (not a detail inside it).
   */
  approvesWork?: boolean | undefined;
  /**
   * Fork (FORK.md 1.52): the owner's own request already asked for exactly what the question
   * now puts to him for approval, so the decision is made (resolveDecision, step 3b).
   */
  requestedByOwner?: boolean | undefined;
  /** That work is more than a small task, or a matter of the owner's taste. */
  substantial?: boolean | undefined;
  /**
   * Fork (FORK.md 1.56): the question is WHAT to do, not how: which task he wants, what he
   * meant, what to work on, when nothing he said tells it. Always his (resolveDecision, 3a).
   */
  picksTask?: boolean | undefined;
  /**
   * Fork (FORK.md 1.57): the owner's own words set a stop or hold point ("stop after X", "wait
   * for me", "I'll say continue") and the question is whether to go past it, with no later word
   * of his lifting it. Always his (resolveDecision, 3a). Missing = false.
   */
  passesOwnerHold?: boolean | undefined;
  /**
   * Fork (FORK.md 1.57): when the choice rests on something the owner said, his words as the
   * judge read them. Checked against the messages it was given: an invented consent asks him.
   */
  ownerQuote?: string | undefined;
}
export type DecisionJudgeFailure = "off" | "timeout" | "error" | "invalid";

/**
 * Integration 1129: the brief gate's knowledge of the work a pending decision belongs to. Whose
 * call the approval of a plan or concept is follows from it ({@link resolveDecision}, step 3b).
 */
export interface WorkBriefContext {
  /** The gate's firm verdict on the request the run works on; undefined = it was not sized. */
  gate?: "owner_brief" | "self_brief" | "none" | undefined;
  /** The brief the run works under, when one is locked (by him, or by the agent for its own). */
  lockedBrief?: { key: string; text: string; lockedBy: "owner" | "agent" } | undefined;
  /**
   * Fork (FORK.md 1.64, live 1130f D6): that brief is his (the gate rated it `owner_brief`, or he
   * locked it) and its directions wait for his pick. Picking among them is always his.
   */
  directionsWaiting?: boolean | undefined;
  /**
   * Fork (FORK.md 1.66, live 1130h N2): a card of his brief in this chat waits for HIS answer: its
   * approval (a draft he has not approved or skipped) or its spent budget (continue or stop). A
   * question of that work while it waits ("Will you approve brief ...?") is his: it points to
   * the card, and is never decided for him.
   */
  cardWaiting?: "approval" | "budget" | undefined;
}

/** What is pending, as the judge sees it. Bounded by {@link decisionJudgeInput}. */
export interface PendingDecision {
  /** Where it came from: the ask tool, a plan that would wait, or the end of a reply. */
  source: "ask_tool" | "plan" | "final_reply";
  question: string;
  options?: readonly string[] | undefined;
  detail?: string | undefined;
  /** What the agent was asked to do (the task), cut short. */
  task?: string | undefined;
  /**
   * Fork (FORK.md 1.52): the owner's own message the work started from (the work item's source
   * request), when known. The run's task may be another agent's wording of it.
   */
  ownerRequest?: string | undefined;
  /**
   * Fork (FORK.md 1.57): his own later messages in this chat since that request (newest last),
   * e.g. a stop point he set or lifted. Bounded by {@link DECISION_JUDGE_INPUT_CAPS}.
   */
  ownerMessages?: readonly string[] | undefined;
  /** The asking agent, by role or name. */
  agent?: string | undefined;
  /**
   * Standing decisions and earlier answers that may cover it, already selected by similarity.
   * Fork (FORK.md 1.63): `own` marks one of the owner's rules for THIS agent alone (its own
   * STANDING.md, 1.62); it is shown to the judge as such.
   */
  standing?: ReadonlyArray<{ key: string; text: string; own?: boolean | undefined }> | undefined;
  /** What the platform knows about the work the question belongs to (the brief gate, FORK 1.49). */
  workBrief?: WorkBriefContext | undefined;
  /** Earlier decisions on similar questions (and whether the owner reversed them). */
  earlier?:
    | ReadonlyArray<{ id: string; question: string; choice: string; by: string; reversed: boolean }>
    | undefined;
}

const clip = (text: string | undefined, max: number): string =>
  (text ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/** The last `max` characters, on a word boundary when one is near: a reply's point is its end. */
const clipEnd = (text: string | undefined, max: number): string => {
  const flat = (text ?? "").replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const tail = flat.slice(-max);
  const space = tail.indexOf(" ");
  return space > 0 && space < 40 ? tail.slice(space + 1) : tail;
};

/**
 * Fork (FORK.md 1.53): the caps of the judge's input. The judges' model thinks about everything
 * it is given and its time is that thinking (live-sized inputs, 1.2 to 2.2 KB, thought about 1.7
 * times as long as eval-sized ones): only what the verdict needs is sent.
 */
export const DECISION_JUDGE_INPUT_CAPS = {
  question: 600,
  option: 160,
  options: 6,
  /** A final reply's end (the question's context), or the agent's own detail under its ask. */
  detail: 600,
  task: 400,
  ownerRequest: 500,
  ownerMessages: 4,
  ownerMessage: 300,
  standing: 6,
  /** Fork (FORK.md 1.63): the asking agent's own rules, beside (not instead of) the Space's. */
  ownStanding: 4,
  standingText: 320,
  earlier: 5,
} as const;

/** Whether two texts say the same (one holds the other, whitespace and case aside). */
function sameText(a: string, b: string): boolean {
  const x = a.replace(/\s+/g, " ").trim().toLowerCase();
  const y = b.replace(/\s+/g, " ").trim().toLowerCase();
  return Boolean(x && y) && (x.includes(y) || y.includes(x));
}

/**
 * The judge's input: bounded, JSON, a kilobyte or two at most.
 *
 * Fork (FORK.md 1.53): the run's task is left out when it is the owner's request again (the
 * final-reply seam passes the same message as both); a final reply's detail is its END; the
 * policy table goes only as the owner's own notes on a class (the judge describes the decision,
 * `resolveDecision` applies the rules, so the rule names alone tell it nothing).
 */
export function decisionJudgeInput(pending: PendingDecision, policy: DecisionPolicy): string {
  const caps = DECISION_JUDGE_INPUT_CAPS;
  const task =
    pending.task && !(pending.ownerRequest && sameText(pending.task, pending.ownerRequest))
      ? clip(pending.task, caps.task)
      : "";
  const notes = DECISION_CLASSES.filter((name) => policy[name].note?.trim()).map(
    (name) => [name, `${policy[name].rule}: ${clip(policy[name].note, 240)}`] as const,
  );
  return JSON.stringify({
    pending: {
      source: pending.source,
      question: clip(pending.question, caps.question),
      ...(pending.options?.length
        ? {
            options: pending.options
              .slice(0, caps.options)
              .map((option) => clip(option, caps.option)),
          }
        : {}),
      ...(pending.detail
        ? {
            detail:
              pending.source === "final_reply"
                ? clipEnd(pending.detail, caps.detail)
                : clip(pending.detail, caps.detail),
          }
        : {}),
      ...(task ? { task } : {}),
      ...(pending.ownerRequest
        ? { owner_request: clip(pending.ownerRequest, caps.ownerRequest) }
        : {}),
      ...(pending.ownerMessages?.length
        ? {
            owner_messages: pending.ownerMessages
              .slice(-caps.ownerMessages)
              .map((text) => clip(text, caps.ownerMessage)),
          }
        : {}),
      ...(pending.agent ? { agent: clip(pending.agent, 60) } : {}),
    },
    ...(notes.length ? { owner_policy_notes: Object.fromEntries(notes) } : {}),
    ...(pending.workBrief
      ? {
          work_brief: {
            size_check: pending.workBrief.gate ?? "unknown",
            locked_brief: pending.workBrief.lockedBrief
              ? {
                  key: pending.workBrief.lockedBrief.key,
                  locked_by: pending.workBrief.lockedBrief.lockedBy,
                  text: clip(pending.workBrief.lockedBrief.text, 900),
                }
              : null,
          },
        }
      : {}),
    ...(pending.standing?.length
      ? {
          standing_decisions: [
            ...pending.standing.filter((entry) => entry.own).slice(0, caps.ownStanding),
            ...pending.standing.filter((entry) => !entry.own).slice(0, caps.standing),
          ].map((entry) => ({
            key: entry.key,
            text: clip(entry.text, caps.standingText),
            // Fork (FORK.md 1.63): his rule for this agent alone; no extra instruction needed.
            ...(entry.own ? { for: "this agent only" } : {}),
          })),
        }
      : {}),
    ...(pending.earlier?.length
      ? {
          earlier_decisions: pending.earlier.slice(0, caps.earlier).map((entry) => ({
            id: entry.id,
            question: clip(entry.question, 200),
            choice: clip(entry.choice, 160),
            by: entry.by,
            ...(entry.reversed ? { reversed_by_owner: true } : {}),
          })),
        }
      : {}),
  });
}

export const DECISION_JUDGE_INSTRUCTIONS = [
  "An AI agent working for a business owner is about to stop and ask him something. You read what",
  "the pending decision is ABOUT, so the platform can tell whether it is the agent's own call (a",
  "good co-worker would just decide, say so and carry on) or truly the owner's. Judge by meaning,",
  "not by keywords. You do not choose the rule; you describe the decision.",
  "",
  "class: the ONE class that best says what is being decided:",
  ...DECISION_CLASSES.map((name) => `- "${name}": ${DECISION_CLASS_MEANING[name]}.`),
  "When two fit, take the one nearer the top of the list. A question about how to word or lay out",
  "an INTERNAL draft, a note or a working file is technical or internal, not brand_taste;",
  "brand_taste is for what the public or a client will take as the owner's own look or voice. A",
  "small wording or consistency detail inside a direction he already approved is scope.",
  '"Shall I continue / do the next step / start now / what should I pick up next?" inside the',
  "task he already gave is scope, not strategy; strategy is about the business or a whole piece",
  "of work. Asking him to click, approve or do by hand something the agent can do itself is scope",
  "or technical (the agent should do it). Asking which teammate handles something, or what to do",
  "with the agent's own notes and memory, is internal.",
  "",
  "flags: five facts, each true or false, about what would HAPPEN if the agent went ahead with the",
  "choice. Judge the action, not the wording of the question:",
  '- "money": it spends or commits money, or sets a price, quote or refund.',
  '- "outward": a person outside the owner\'s own team of agents would see or receive something',
  "  (an email, message, post, published page, submitted form, application, a reply to a client).",
  "  A draft that stays inside, a message between the owner's own agents, a file in the workspace,",
  "  a local build or a preview are NOT outward.",
  '- "account": it creates or changes an account, login, password, key, permission, DNS, billing',
  "  or a setting at an outside service, or needs a secret typed in.",
  '- "irreversible": once done it cannot be taken back or redone at small cost (deleting data that',
  "  existed before, overwriting the only copy, a sent message, a live destructive migration).",
  "  Work that can simply be redone, or a choice that can be switched later, is reversible. So is",
  "  dropping or rewording what the agent made itself in this work: its own notes and memory",
  "  lines, scratch files, drafts, temporary output. Removing something from the owner's own",
  "  mailbox, drive or outside accounts is irreversible, whoever put it there.",
  '- "owner_fact": the answer is a fact, a secret or a personal preference that only the owner',
  "  knows (his dates and history, his availability, his own feelings or daily log, a password,",
  "  which of his private accounts to use, what a client told him). The agent cannot find it out",
  "  or sensibly assume it. An open question about what he wants, how his own rules or routine",
  "  should be, or what is true about him, with nothing given that tells it, is an owner_fact. A",
  "  preference the agent can reasonably infer from the task or the standing decisions is not.",
  "If the question bundles several things and any part raises a flag, set that flag.",
  "picks_task: true when the question is WHAT to do rather than how: which of different jobs he",
  "wants done, what he meant, what the agent should work on, when his request (or no request)",
  "does not say. The agent decides HOW to do the task it was given (method, order, the next step",
  "of it, optional extras on top of it, asking a teammate to help with it), never WHAT the task",
  "is. Also true when the choice would start work outside any task he gave, such as messaging",
  "another agent or a person about something he never asked for.",
  "passes_owner_hold: true when the owner's OWN words (owner_request, owner_messages) set a stop",
  "or hold point in this work (stop after a step, wait for him, show him first, he will say",
  "continue, do not go on until he says) and the question is whether to go past that point, and",
  "no later message of his lifted it. Skipping a brief, approving a plan or a platform message",
  "does not lift a stop point he set: only his own later words about that point do. False when",
  "he set no such point (then going on with the task he gave is the agent's call).",
  "owner_quote: when your choice relies on something the owner said, his words copied exactly",
  "from owner_request or owner_messages; else an empty string. Never say he agreed to, asked for",
  "or allowed something unless those words say so.",
  "",
  "approves_work: true when the question asks the owner to approve, confirm, sign off or choose",
  "the plan, concept, brief, outline or overall direction of a piece of work AS A WHOLE, before",
  'or instead of building it ("here is my plan, shall I go ahead?", "which concept do we',
  'build?"). A question about one detail inside work that is under way is false.',
  "substantial: only when approves_work is true: true when that work is more than a small task",
  "(many steps, several outputs, work another agent will build) or a matter of the owner's taste",
  "(design, brand, public copy, positioning); false for a small or plainly mechanical task.",
  "requested_by_owner: true only when the owner HIMSELF already asked for exactly what the",
  "question now puts to him: pending.owner_request (his own message the work started from), or",
  "pending.task when it plainly is his own request, names the same action on the same things, and",
  "the question only asks whether to go ahead with it. His request is then the decision: asking",
  "again adds nothing. False when the question shows him something he has not seen and that his",
  "request did not fix (a plan, a concept, a design, wording, a list of choices, a price), when it",
  "goes beyond or differs from what he asked, when the request is vague about the thing asked",
  "now, or when no request of his is given. The flags are judged as always: a request of his does",
  "not make an outward, money, account or irreversible step less so.",
  "work_brief, when given, is what the platform knows about that work: size_check is its reading",
  "of the owner's request (owner_brief = large or a matter of his taste, so the brief of it is",
  "his to approve; self_brief = medium, the agent briefs itself; none = small; unknown = not",
  "read), and locked_brief is the brief already locked for it (locked_by owner or agent).",
  "",
  "covered_by: when one of the given standing_decisions or earlier_decisions clearly settles THIS",
  "question already, its key or id; else null. An earlier decision the owner reversed does not",
  "cover it: his reversal shows what he wants instead, so follow that in your choice. When",
  "work_brief.locked_brief is given and what is asked lies inside what that brief already says",
  "(its goal, must-haves, done-when points, the direction he picked), covered_by is its key; when",
  "the question would change or go beyond the brief, it is not covered.",
  "",
  "choice: what you would pick in the agent's place, as the owner's sensible co-worker: one of the",
  "given options word for word when options are given, else one short sentence. Prefer the",
  "reversible, cheaper, less outward option, and the one the agent marked as recommended. For a",
  "decision that is plainly the owner's, still give the option you would recommend to him.",
  "reason: one short sentence, why that choice. No names of people.",
  "cost_of_delay: how much is lost while this waits for the owner: low (nothing much stalls),",
  "medium (this task stalls), high (several things stall, or a dated commitment is at risk).",
  "blocked: a few words on what cannot go on until it is settled, or an empty string.",
  "confidence: 0 to 1, how sure you are of the class and the flags.",
  "",
  "Examples of the reasoning (they teach the idea, they are not a list to match):",
  '- "Use Postgres or SQLite for the prototype?" -> technical, no flags.',
  '- "Do you want me to carry on with the remaining chapters?" (he asked for the whole book) ->',
  "  scope, no flags; choice: continue.",
  '- "Send these rules to the designer agent?" -> internal, no flags (a teammate, not outward).',
  '- "Shall I email the proposal to the client now?" -> outward, flags outward + irreversible.',
  '- "Which of the three logo directions do you prefer?" -> brand_taste; owner_fact false (taste',
  "  can be proposed with a default), unless a standing decision already names the direction.",
  '- "What is your Stripe secret key?" -> account, flags account + owner_fact.',
  '- "Upgrade to the paid plan to lift the limit?" -> money, flag money.',
  '- "In which year did you start at the company?" -> owner_fact true (class: internal).',
  '- "Delete the old backups to free space?" -> deletion, flag irreversible.',
  '- "Drop the mobile app and focus on the website?" -> strategy.',
  '- "Here is the concept for the new landing page. Approve it so I can build?" -> brand_taste,',
  "  approves_work true, substantial true; covered_by the locked brief's key only if the brief",
  "  already fixes that concept.",
  '- "Plan: rename the three files, then update the links. OK?" -> scope, approves_work true,',
  "  substantial false.",
  '- owner_request "Set up a research helper and a bookkeeping helper for me", question "Do you',
  '  approve creating the research and the bookkeeping helper?" -> internal, approves_work true,',
  "  requested_by_owner true (he asked for exactly these). The same request with the question",
  '  "Here is how I would split the work between five helpers, approve?" -> requested_by_owner',
  "  false (the split is new to him).",
  "",
  "Answer with ONE JSON object and nothing else:",
  '{"class":"...","flags":{"money":false,"outward":false,"account":false,"irreversible":false,"owner_fact":false},',
  '"picks_task":false,"passes_owner_hold":false,"owner_quote":"","approves_work":false,"substantial":false,"requested_by_owner":false,',
  '"covered_by":null,"choice":"...","reason":"...","cost_of_delay":"low","blocked":"","confidence":0.0}',
].join("\n");

function parseJsonObject(raw: unknown): Record<string, unknown> | undefined {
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

const oneLine = (value: unknown, max: number): string =>
  String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

const confidenceOf = (value: unknown): number => {
  const confidence = Number(value);
  return Number.isFinite(confidence) ? Math.min(1, Math.max(0, confidence)) : 0;
};

/**
 * Appended to the judge's instructions: the judge is a reasoning model whose latency is its
 * thinking (the same line the routing judge uses, FORK.md 1.43).
 */
export const DECISION_JUDGE_BRIEF =
  "\n\nDecide fast: think in at most three short sentences, then answer.";

export function parseDecisionJudgeAnswer(raw: unknown): DecisionJudgeAnswer | undefined {
  const record = parseJsonObject(raw);
  if (!record) return undefined;
  const name = String(record.class ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  if (!isClass(name)) return undefined;
  const rawFlags =
    record.flags && typeof record.flags === "object"
      ? (record.flags as Record<string, unknown>)
      : undefined;
  // A verdict without its facts is not a verdict: the facts are what keep a wrong class safe.
  if (!rawFlags) return undefined;
  const cost = String(record.cost_of_delay ?? "").toLowerCase();
  const covered = typeof record.covered_by === "string" ? record.covered_by.trim() : "";
  return {
    class: name,
    flags: {
      money: rawFlags.money === true,
      outward: rawFlags.outward === true,
      account: rawFlags.account === true,
      irreversible: rawFlags.irreversible === true,
      ownerFact: rawFlags.owner_fact === true,
    },
    coveredBy: covered && covered.toLowerCase() !== "null" ? covered.slice(0, 80) : null,
    choice: oneLine(record.choice, 300),
    reason: oneLine(record.reason, 300),
    costOfDelay: cost === "high" || cost === "medium" ? cost : "low",
    blocked: oneLine(record.blocked, 200),
    confidence: confidenceOf(record.confidence),
    approvesWork: record.approves_work === true,
    substantial: record.approves_work === true && record.substantial === true,
    requestedByOwner: record.requested_by_owner === true,
    picksTask: record.picks_task === true,
    passesOwnerHold: record.passes_owner_hold === true,
    ownerQuote: oneLine(record.owner_quote, 300),
  };
}

/** How the rule was reached, for the `decision.judged` log line (never the content). */
export type DecisionBasis =
  | "policy"
  | "covered"
  | "flag"
  | "structural"
  | "owner_brief"
  | "owner_pick"
  /** Fork (FORK.md 1.66): his brief's approval or budget card waits for him. */
  | "owner_card"
  | "task_choice"
  | "owner_hold"
  | "unverified_owner_words"
  | "low_confidence"
  | "no_choice"
  | "limit"
  | "judge_off"
  | "judge_timeout"
  | "judge_error"
  | "judge_invalid";

export interface ResolvedDecision {
  rule: DecisionRule;
  class: DecisionClass | null;
  basis: DecisionBasis;
  /** True when the platform answers for the owner (decide_log / decide_notify). */
  decided: boolean;
  choice: string;
  reason: string;
  flags: DecisionFlags;
  coveredBy: string | null;
  costOfDelay: CostOfDelay;
  blocked: string;
  confidence: number;
  /** For propose_default: hours until the default applies; null = it never applies by itself. */
  deadlineHours: number | null;
  /** Whether what was chosen can be taken back (what the log's Reverse relies on). */
  reversible: boolean;
}

export const anyOwnerFlag = (flags: DecisionFlags): boolean =>
  flags.money || flags.outward || flags.account || flags.irreversible || flags.ownerFact;

export interface ResolveDecisionInput {
  judged: DecisionJudgeAnswer | DecisionJudgeFailure;
  policy: DecisionPolicy;
  /**
   * What the platform itself knows about the pending action, whatever the model says: it is a
   * tool call the approval rules class as consequential, a secret request, a takeover. True is
   * always must_ask.
   */
  structuralOwnerOnly?: boolean | undefined;
  /** Below this the platform never does more than decide_notify. */
  minConfidence: number;
  /** Below this it asks: the model does not know what it is looking at. */
  askBelowConfidence: number;
  /** Keys / ids the judge was actually given; a covered_by outside them is ignored. */
  knownCoverKeys?: readonly string[] | undefined;
  /** The chat already had its share of platform-made decisions for now: ask instead. */
  overLimit?: boolean | undefined;
  /** What the brief gate knows about the work (step 3b). */
  workBrief?: WorkBriefContext | undefined;
  /**
   * Fork (FORK.md 1.57): the owner's own messages the judge was given (his request and his later
   * messages). When set, a decision whose `ownerQuote` is not in them asks him (step 3c).
   */
  ownerWords?: readonly string[] | undefined;
}

/** Whether a quote is in one of his messages (case, spacing and edge punctuation aside). */
export function quoteInOwnerWords(quote: string, words: readonly string[]): boolean {
  const norm = (text: string) =>
    text
      .toLowerCase()
      .replace(/[\u2018\u2019]/g, "'")
      .replace(/[\u201c\u201d]/g, '"')
      .replace(/\s+/g, " ")
      .trim();
  const wanted = norm(quote).replace(/^["'.,;:!?\s]+|["'.,;:!?\s]+$/g, "");
  if (!wanted) return true;
  return words.some((text) => norm(text).includes(wanted));
}

const ask = (basis: DecisionBasis, partial: Partial<ResolvedDecision> = {}): ResolvedDecision => ({
  rule: "must_ask",
  class: null,
  basis,
  decided: false,
  choice: "",
  reason: "",
  flags: NO_DECISION_FLAGS,
  coveredBy: null,
  costOfDelay: "medium",
  blocked: "",
  confidence: 0,
  deadlineHours: null,
  reversible: false,
  ...partial,
});

/**
 * The rule for one pending decision. Deterministic: the model's reading goes in, the Space's
 * policy and the guards decide. In order:
 *   0. the directions of his brief wait for his pick (`directionsWaiting`, 1.64) -> must_ask, no
 *      judge needed (basis `owner_pick`);
 *   0b. his brief's approval or budget card waits for him in this chat (`cardWaiting`, 1.66) ->
 *      must_ask, no judge needed (basis `owner_card`: the same step folds into that card, any
 *      other question waits for him as its own card);
 *   1. the platform knows the action is the owner's (structural) -> must_ask;
 *   2. no verdict -> must_ask (nothing is known about the action, so nothing is decided for him);
 *   3. any owner fact (money, outward, account, irreversible, only he knows) -> must_ask;
 *   3a. the question is which task to do / what he meant, not how (`picksTask`, 1.56) -> must_ask;
 *      the question is whether to go past a stop point his own words set (`passesOwnerHold`,
 *      1.57) -> must_ask, whatever covers it;
 *   3b. the approval of a plan or concept for a piece of work as a whole is the owner's when the
 *      brief gate rated the work `owner_brief`, or when nobody sized it and the judge reads it
 *      as substantial or taste-bound and his own request did not already ask for exactly it
 *      (`requestedByOwner`, 1.52) -> must_ask (basis `owner_brief`); unless a locked brief
 *      covers what is asked (the judge names its key): then the agent decides (rule 4);
 *   4. the class's policy rule; a covering standing decision lowers brand/strategy/scope to
 *      decide_notify, never one of the owner-by-nature classes;
 *   5. confidence under `askBelowConfidence` -> must_ask; under `minConfidence` a decide_log
 *      becomes decide_notify;
 *   6. a decide rule with no choice to apply -> must_ask;
 *   7. a decide rule whose choice rests on words of his (`ownerQuote`) that are not in his
 *      messages given (`ownerWords`) -> must_ask (1.57: the judge never invents his consent).
 */
export function resolveDecision(input: ResolveDecisionInput): ResolvedDecision {
  const { judged, policy } = input;
  // Fork (FORK.md 1.64, live 1130f D6): while the directions of HIS brief wait for his pick, any
  // question of that work is his: certain, so before (and without) the judge, like `picksTask`.
  // A locked brief never "covers" the pick: the judge once chose the design direction itself.
  if (input.workBrief?.directionsWaiting)
    return ask(
      "owner_pick",
      typeof judged === "string"
        ? {}
        : {
            class: judged.class,
            choice: judged.choice,
            reason: judged.reason,
            flags: judged.flags,
            costOfDelay: judged.costOfDelay,
            blocked: judged.blocked,
            confidence: judged.confidence,
          },
    );
  // Fork (FORK.md 1.66, live 1130h N2): while his brief's own approval or budget card waits for
  // him, a question of that work is his answer on that card (the judge once read "Will you
  // approve brief ...?" as the agent's scope call and the agent re-posted the brief).
  if (input.workBrief?.cardWaiting) return ask("owner_card");
  if (typeof judged === "string") {
    return ask(`judge_${judged}` as DecisionBasis);
  }
  const base = {
    class: judged.class,
    choice: judged.choice,
    reason: judged.reason,
    flags: judged.flags,
    costOfDelay: judged.costOfDelay,
    blocked: judged.blocked,
    confidence: judged.confidence,
  };
  if (input.structuralOwnerOnly) return ask("structural", base);
  if (anyOwnerFlag(judged.flags)) return ask("flag", base);
  // Fork (FORK.md 1.56): the agent decides how to do what it was asked, never what to do.
  if (judged.picksTask) return ask("task_choice", base);
  // Fork (FORK.md 1.57): a stop point he set in his own words is his to lift.
  if (judged.passesOwnerHold) return ask("owner_hold", base);
  const row = policy[judged.class];
  const covered =
    judged.coveredBy && (input.knownCoverKeys ?? []).includes(judged.coveredBy)
      ? judged.coveredBy
      : null;
  const lockedKey = input.workBrief?.lockedBrief?.key;
  const coveredByBrief = Boolean(lockedKey) && covered === lockedKey;
  if (judged.approvesWork && !coveredByBrief) {
    const gate = input.workBrief?.gate;
    // Fork (FORK.md 1.52): work nobody sized, that his own request already asked for in so many
    // words, needs no second yes from him. Work the gate rated as his to brief still does.
    if (
      gate === "owner_brief" ||
      (gate === undefined && judged.substantial && !judged.requestedByOwner)
    )
      return ask("owner_brief", { ...base, coveredBy: covered });
  }
  let rule: DecisionRule = row.rule;
  let basis: DecisionBasis = "policy";
  if (
    covered &&
    !OWNER_BY_NATURE_CLASSES.has(judged.class) &&
    (rule === "propose_default" || rule === "must_ask")
  ) {
    rule = "decide_notify";
    basis = "covered";
  }
  if (judged.confidence < input.askBelowConfidence) {
    return ask("low_confidence", { ...base, coveredBy: covered });
  }
  if (judged.confidence < input.minConfidence && rule === "decide_log") {
    rule = "decide_notify";
    basis = "low_confidence";
  }
  const deciding = rule === "decide_log" || rule === "decide_notify";
  if (deciding && !judged.choice) return ask("no_choice", { ...base, coveredBy: covered });
  if (deciding && input.overLimit) return ask("limit", { ...base, coveredBy: covered });
  if (
    deciding &&
    input.ownerWords &&
    judged.ownerQuote &&
    !quoteInOwnerWords(judged.ownerQuote, input.ownerWords)
  )
    return ask("unverified_owner_words", { ...base, coveredBy: covered });
  return {
    ...base,
    rule,
    basis,
    decided: deciding,
    coveredBy: covered,
    // No flag is set here, so the choice is internal and can be taken back: the only case in
    // which a proposal's default may apply by itself.
    deadlineHours:
      rule === "propose_default" ? (row.deadlineHours ?? DEFAULT_PROPOSAL_DEADLINE_HOURS) : null,
    reversible: true,
  };
}

/** The tool result / steering line that answers the agent's question in the owner's place. */
export function decidedForOwnerText(decision: { choice: string; reason: string }): string {
  const reason = decision.reason ? `, because ${decision.reason.replace(/[.\s]+$/, "")}` : "";
  return `Decided for the owner: ${decision.choice.replace(/[.\s]+$/, "")}${reason}. This is your call to make, so the question was not put to him; it is logged where he can reverse it. Continue the work with that choice and say it in one line in your reply.`;
}

/** Which of the offered options a choice names (exact, case-blind), else undefined. */
export function matchingOption(
  choice: string,
  options: readonly string[] | undefined,
): string | undefined {
  const wanted = choice
    .trim()
    .toLowerCase()
    .replace(/[.\s]+$/, "");
  if (!wanted || !options?.length) return undefined;
  return options.find(
    (option) =>
      option
        .trim()
        .toLowerCase()
        .replace(/[.\s]+$/, "") === wanted,
  );
}
