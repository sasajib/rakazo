/**
 * Fork (FORK.md 1.46): the owner's inbox ("Waiting on you"): one list of what waits on him across
 * every agent and chat.
 *
 * A card in a chat that waits on the person (a question, an approval, a secret, a plan, a server
 * to connect, a learned skill, a takeover, a call) and a question an agent wrote only as prose are
 * both an inbox item. What a card IS comes from its block, which is certain; only meaning (is this
 * the same question as that one, is it still needed) is a model's reading. Pure.
 */
import type { MessageBlock } from "@rakazo/contracts";
import { isNeedsPersonBlock, isOpenNeedsPersonBlock } from "../messages/message-visibility.js";
import type { CostOfDelay } from "./decision-policy.js";

export const INBOX_STATES = ["open", "answered", "defaulted", "retired"] as const;
export type InboxState = (typeof INBOX_STATES)[number];

/**
 * How an item is answered:
 *   - ask:      an option or free text, through the question card's own answer path;
 *   - approval: allow / deny of a consequential action (never decided by the platform);
 *   - plan:     approve / change / reject of a plan card;
 *   - skill:    keep / discard of a learned skill;
 *   - prose:    a question written in a reply; the answer goes into that chat as his message;
 *   - memory:   the day's batch of memory checks;
 *   - chat:     only in the chat itself (a masked secret, a takeover, a connection, a call);
 *   - brief:    (integration 1129) a brief that waits for him: its approval, the pick of a
 *               direction, or the spent budget; answered through the briefs procedures;
 *   - direction: a change of direction that waits for his choice: apply as recommended, or "not
 *               a change";
 *   - work:     work that stalled, or a workstream the platform parked: the work ledger's own
 *               actions.
 * The last three have no card of their own in the scan: they come from the one read of what
 * waits on him (`ownerAttentionItems`, FORK.md 1.50) and are recognised by their asker's `refId`.
 */
export const INBOX_KINDS = [
  "ask",
  "approval",
  "plan",
  "skill",
  "prose",
  "memory",
  "chat",
  "brief",
  "direction",
  "work",
] as const;
/** Kinds fed by the attention read, not by a card found in a chat. */
export const ATTENTION_INBOX_KINDS: ReadonlySet<InboxKind> = new Set([
  "brief",
  "direction",
  "work",
]);
export type InboxKind = (typeof INBOX_KINDS)[number];

export interface InboxOption {
  id: string;
  label: string;
}

/** One place an item was asked: the agent, its chat, and the run and card (if any) that wait. */
export interface InboxAsker {
  botId: string;
  threadId: string;
  runId?: string | undefined;
  /** The message that holds the card, or for a prose ask the reply itself. */
  messageId?: string | undefined;
  /** The card's own id where it has one (a plan, a learned-skill proposal). */
  refId?: string | undefined;
  /** The row an answer acts on, for the attention kinds (a brief, a change, a work item). */
  targetId?: string | undefined;
  /** Fork (FORK.md 1.58): the tracked work item the asking run carried, when it had one. */
  workItemId?: string | undefined;
  state: "waiting" | "answered" | "retired";
  askedAt: string;
}

/** What a waiting card asks, read from its block alone. */
export interface InboxCard {
  kind: InboxKind;
  /** The card's block kind, kept for the list's icon and wording. */
  blockKind: string;
  question: string;
  detail?: string | undefined;
  options: InboxOption[];
  /** The option a tap on "recommended" takes, when the card itself names one. */
  recommended?: string | undefined;
  refId?: string | undefined;
  /** The tracked work item the card belongs to, when the card names one. */
  workItemId?: string | undefined;
  /**
   * The platform's own classes say this is the owner's and no model may decide it: an approval of
   * a consequential action, a secret, a takeover, a connection.
   */
  ownerOnly: boolean;
}

const short = (text: string | undefined, max: number): string =>
  (text ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/** The waiting card in a block, or undefined when the block is no card or no longer waits. */
export function inboxCardOf(block: MessageBlock): InboxCard | undefined {
  if (!isNeedsPersonBlock(block) || !isOpenNeedsPersonBlock(block)) return undefined;
  switch (block.kind) {
    case "ask": {
      if (block.approvalEffectId) {
        return {
          kind: "approval",
          blockKind: "ask",
          question: short(block.text, 400),
          detail: short(block.detail, 600) || undefined,
          options: [
            { id: "allow", label: "Allow" },
            { id: "deny", label: "Deny" },
          ],
          ownerOnly: true,
        };
      }
      if (block.input === "secret") {
        return {
          kind: "chat",
          blockKind: "secret",
          question: short(block.text, 400),
          options: [],
          ownerOnly: true,
        };
      }
      return {
        kind: "ask",
        blockKind: "ask",
        question: short(block.text, 400),
        detail: short(block.detail, 600) || undefined,
        options: (block.actions ?? []).map((action) => ({
          id: action.id,
          label: short(action.label, 120),
        })),
        ownerOnly: false,
      };
    }
    case "choice":
      return {
        kind: "chat",
        blockKind: "choice",
        question: short(block.question, 400),
        options: [],
        ownerOnly: false,
      };
    case "plan":
      return {
        kind: "plan",
        blockKind: "plan",
        question: short(`Approve the plan "${block.title}"?`, 400),
        detail:
          short(block.steps.map((step, index) => `${index + 1}. ${step.text}`).join(" "), 600) ||
          undefined,
        options: [
          { id: "approve", label: "Approve" },
          { id: "reject", label: "Reject" },
        ],
        recommended: "approve",
        refId: block.planId,
        ownerOnly: false,
      };
    case "learned_skill":
      return {
        kind: "skill",
        // A change to an existing skill is told apart. Only Ask posts these (fork 1.61: Auto
        // applies every proposal, his own skills too, with Undo on the notice).
        blockKind: block.action === "patch" ? "learned_skill_patch" : "learned_skill",
        question: short(
          block.action === "patch"
            ? `Keep the change to the skill "${block.name}"?`
            : `Keep the learned skill "${block.name}"?`,
          400,
        ),
        detail: short(block.summary, 600) || undefined,
        options: [
          { id: "keep", label: "Keep" },
          { id: "discard", label: "Discard" },
        ],
        recommended: "keep",
        refId: block.proposalId,
        ownerOnly: false,
      };
    case "computer":
      return {
        kind: "chat",
        blockKind: "takeover",
        question: short(block.text || "The agent needs you on its screen.", 400),
        options: [],
        ownerOnly: true,
      };
    case "mcp_approval":
      return {
        kind: "chat",
        blockKind: "mcp_approval",
        question: short(`Connect the server "${block.name}"?`, 400),
        options: [],
        ownerOnly: true,
      };
    case "call_request":
      // A ringing call is over in a minute; it is not something that waits in a list.
      return undefined;
    case "brief":
    case "direction_change":
      // Integration 1129: these reach the inbox through the attention read, with their answers.
      return undefined;
    default:
      return {
        kind: "chat",
        blockKind: block.kind,
        question: short(
          "text" in block && typeof block.text === "string"
            ? block.text
            : "question" in block && typeof block.question === "string"
              ? block.question
              : "An agent is waiting for you in this chat.",
          400,
        ),
        options: [],
        ownerOnly: true,
      };
  }
}

/** The text an item is compared by (embedding and judge): its question and its choices. */
export function inboxCompareText(item: { question: string; options: readonly InboxOption[] }) {
  const options = item.options.map((option) => option.label).join(" | ");
  return options ? `${item.question}\nOptions: ${options}` : item.question;
}

export const INBOX_SAME_QUESTION_INSTRUCTIONS = [
  "Several AI agents working for one owner each have a question waiting for him. You are given a",
  "NEW question and a few OPEN questions that look similar. For each open one say whether it is the",
  "same decision as the new one: would ONE answer from the owner settle both, so asking him twice",
  "would be a duplicate? Judge by meaning. Different wording or a different order of options do",
  "not make it another question. A different subject, another client, site, file or step, or a",
  "narrower follow-up that the first answer would not settle, is NOT the same.",
  "Each question may name the agent that asks it (asked_by). A question about the asking agent",
  "itself (what it is for, its role, its own setup, access, schedule or name) is about THAT agent:",
  "the same words from two different agents are two different questions. Only a question about",
  "shared work, where one answer is the same decision for both, is the same across agents.",
  "Each question may also name the work it belongs to (work: the asker's tracked task or brief).",
  "Questions about different work (another brand, client, product, site, page or brief) are",
  'different questions however alike the words: "May I start building the page now?" for one',
  "brand's page and for another brand's page are two questions. A question with no work named is",
  "judged by its own words.",
  "For every open question you say is the same, name in subject the ONE thing both are about (the",
  "brand, site, file, account or decision both questions settle, in a few words). If the two are",
  "asked by different agents and you cannot name one shared subject, say false.",
  "When unsure, say false: a duplicate question costs him a tap, a wrong merge hides a question.",
  "",
  "Answer with ONE JSON object and nothing else:",
  '{"same":[{"id":"...","same":true,"subject":"...","confidence":0.0}]}',
].join("\n");

/**
 * Fork (FORK.md 1.58, live 1129g D24): whether one judged pair merges. Across agents a merge
 * also needs the shared subject named by the judge (the same words about two brands' pages are
 * two questions); no subject = two items, the safe side.
 */
export function sameQuestionMerges(
  entry: { same: boolean; confidence: number; subject?: string | undefined } | undefined,
  minConfidence: number,
  crossAgent: boolean,
): boolean {
  if (!entry?.same || entry.confidence < minConfidence) return false;
  return !crossAgent || Boolean(entry.subject?.trim());
}

export function parseSameQuestionAnswer(
  raw: unknown,
  knownIds: readonly string[],
): Array<{ id: string; same: boolean; confidence: number; subject?: string }> | undefined {
  if (typeof raw !== "string") return undefined;
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    const value = JSON.parse(raw.slice(start, end + 1)) as { same?: unknown };
    if (!Array.isArray(value.same)) return undefined;
    return value.same.flatMap((entry) => {
      const record = entry as Record<string, unknown> | null;
      const id = String(record?.id ?? "");
      if (!knownIds.includes(id)) return [];
      const confidence = Number(record?.confidence);
      const subject =
        typeof record?.subject === "string" ? record.subject.trim().slice(0, 120) : "";
      return [
        {
          id,
          same: record?.same === true,
          confidence: Number.isFinite(confidence) ? Math.min(1, Math.max(0, confidence)) : 0,
          ...(subject ? { subject } : {}),
        },
      ];
    });
  } catch {
    return undefined;
  }
}

export const INBOX_SETTLED_INSTRUCTIONS = [
  "An owner just answered one question from his AI agents. You are given that question with his",
  "answer, and a few other questions that still wait on him and look related. For each waiting one",
  "say whether his answer settles it too, so it no longer needs him (it asked the same decision in",
  "other words, or it is an earlier round of a choice he has now made). A related but separate",
  "decision is NOT settled. When unsure, say false: an item left open costs him a tap, a wrongly",
  "closed one loses a question.",
  "First read what his answer DOES. Only an answer that decides the question can settle another",
  "item. An answer that puts the question off, skips it, snoozes it, asks something back, says he",
  "will think about it or look later, or takes an earlier answer back decides nothing: deferring is",
  "not answering. Such an answer settles NO waiting item, however alike the questions are: say",
  'false for every one, so the decision still reaches him. Handing the choice to the agent ("your',
  'call", "do what you think is best") is NOT a deferral: it decides who decides, and settles a',
  "waiting item that asks that same decision.",
  "",
  "Answer with ONE JSON object and nothing else:",
  '{"same":[{"id":"...","same":true,"confidence":0.0}]}',
].join("\n");

/** Sort for the list: what costs most to leave waiting first, then the oldest. */
export function compareInboxItems(
  a: { costOfDelay: CostOfDelay; rule: string; createdAt: string },
  b: { costOfDelay: CostOfDelay; rule: string; createdAt: string },
): number {
  const cost = { high: 0, medium: 1, low: 2 } as const;
  const rule = (value: string) => (value === "must_ask" ? 0 : 1);
  return (
    cost[a.costOfDelay] - cost[b.costOfDelay] ||
    rule(a.rule) - rule(b.rule) ||
    a.createdAt.localeCompare(b.createdAt)
  );
}

/** A must-ask item whose delay is costly goes to the phone at once; the rest waits for the digest. */
export function inboxItemPushesNow(item: { rule: string; costOfDelay: CostOfDelay }): boolean {
  return item.rule === "must_ask" && item.costOfDelay === "high";
}
