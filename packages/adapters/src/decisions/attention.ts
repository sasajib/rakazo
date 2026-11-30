/**
 * Fork (integration 1129; FORK.md 1.51 -> 1.46): what waits on the owner outside a question card
 * becomes an item of his inbox. The work ledger's one read (`ownerAttentionItems`, 1.50) lists
 * stalled work, workstreams the platform parked, briefs awaiting his approval / pick / budget
 * answer and changes of direction awaiting his choice; each becomes one inbox item with the
 * actions its own feature names, answered there with one tap (the API calls the feature's own
 * procedure, see `InboxAnswerHooks.attention`). An item whose reason is gone (he answered on the
 * card, the work moved) is closed here.
 *
 * Quiet by design: no push and no chat line per item, one summary log line per pass that changed
 * something, and at most one digest entry per pass.
 */
import type { InboxAsker, InboxOption } from "@rakazo/core";
import { stripDirectionMarker } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { createBriefStore } from "../briefs/store.js";
import type { OwnerAttentionItem } from "../work-ledger/links.js";
import type { DecisionsConfig } from "./config.js";
import { decisionsConfig } from "./config.js";
import type { InboxItemRow } from "./store.js";
import { createDecisionStore } from "./store.js";

const ATTENTION_KINDS = ["brief", "direction", "work"] as const;

/** What an attention item is in the inbox: its kind, its question and its one-tap answers. */
export function attentionCard(
  item: OwnerAttentionItem,
  directions: ReadonlyArray<{ id: string; letter: string; title: string }> = [],
): {
  kind: (typeof ATTENTION_KINDS)[number];
  blockKind: string;
  refId: string;
  question: string;
  options: InboxOption[];
  recommended: string | null;
} {
  const title = item.title.replace(/\s+/g, " ").trim().slice(0, 200) || "Untitled";
  const has = (action: string) => item.actions.includes(action);
  switch (item.kind) {
    case "brief_awaiting_owner": {
      if (has("pick"))
        return {
          kind: "brief",
          blockKind: "brief_directions",
          refId: `${item.key}:directions`,
          question: `Pick a direction for "${title}".`,
          // One tap picks a direction; free text is his own reference instead.
          options: directions.map((direction) => ({
            id: direction.id,
            // Fork (FORK.md 1.66, live 1130h N1): never "A: A: Forest Vein".
            label:
              `${direction.letter}: ${stripDirectionMarker(direction.title, direction.letter)}`.slice(
                0,
                120,
              ),
          })),
          recommended: null,
        };
      if (has("continue"))
        return {
          kind: "brief",
          blockKind: "brief_budget",
          refId: `${item.key}:budget`,
          question: `The budget of "${title}" is spent. Continue or stop?`,
          options: [
            { id: "continue", label: "Continue" },
            { id: "stop", label: "Stop here" },
          ],
          recommended: null,
        };
      return {
        kind: "brief",
        blockKind: "brief_approval",
        refId: `${item.key}:brief`,
        question: `Approve the brief "${title}"?`,
        options: [
          { id: "approve", label: "Approve" },
          { id: "skip", label: "Skip the brief, just build" },
        ],
        recommended: "approve",
      };
    }
    case "direction_change_awaiting_owner":
      return {
        kind: "direction",
        blockKind: "direction_change",
        refId: item.key,
        question: `Change of direction: ${title}`,
        options: [
          { id: "apply", label: "Apply as recommended" },
          { id: "not_a_change", label: "Not a change of direction" },
        ],
        recommended: "apply",
      };
    case "owner_need":
      // Fork (FORK.md 1.54): the need itself is the question; one tap tells the agent to go on.
      return {
        kind: "work",
        blockKind: "owner_need",
        refId: `${item.key}:${item.since}`,
        question: item.reason.replace(/\s+/g, " ").trim().slice(0, 400) || `"${title}" needs you.`,
        options: [
          { id: "reopen", label: "I gave it: tell the agent to go on" },
          { id: "done", label: "It is done" },
          { id: "drop", label: "Drop it" },
        ],
        recommended: null,
      };
    case "parked_workstream":
      return {
        kind: "work",
        blockKind: "parked_workstream",
        refId: `${item.key}:${item.since}`,
        question: `"${title}" was parked. Take it up again?`,
        options: [
          { id: "now", label: "Work on it now" },
          { id: "dropped", label: "Drop it" },
        ],
        recommended: null,
      };
    default:
      return {
        kind: "work",
        blockKind: "stalled_work",
        // A piece of work that stalls again later is a new thing to look at.
        refId: `${item.key}:${item.since}`,
        question: `"${title}" has stalled.`,
        options: [
          { id: "reopen", label: "Send it to the agent again" },
          { id: "done", label: "It is done" },
          { id: "drop", label: "Drop it" },
        ],
        recommended: null,
      };
  }
}

export interface AttentionIngestResult {
  created: number;
  closed: number;
  open: number;
}

/**
 * Bring the inbox in line with what waits on the owner in one Space. Idempotent: an item is
 * recognised by its asker's `refId`; a thing that no longer waits closes its item.
 */
export async function ingestOwnerAttention(
  deps: { prisma: PrismaClient; config?: DecisionsConfig | undefined },
  spaceId: string,
  attention: readonly OwnerAttentionItem[],
  options: { userId?: string | undefined } = {},
): Promise<AttentionIngestResult> {
  const config = deps.config ?? decisionsConfig();
  if (!config.inbox) return { created: 0, closed: 0, open: 0 };
  const store = createDecisionStore(deps.prisma);
  const wanted = new Map(attention.map((item) => [attentionCard(item).refId, item]));
  const open = (await store.listItems(spaceId, { state: "open", limit: 500 })).filter(
    (item) =>
      (ATTENTION_KINDS as readonly string[]).includes(item.kind) &&
      (!options.userId || item.userId === options.userId),
  );
  const openRefs = new Set(open.flatMap((item) => item.askers.map((asker) => asker.refId)));
  let created = 0;
  let closed = 0;
  const fresh: InboxItemRow[] = [];
  for (const [refId, item] of wanted) {
    if (openRefs.has(refId)) continue;
    // Answered or closed before under the same reference: it is not raised a second time.
    if (await store.findByAsker(spaceId, { refId })) continue;
    const directions =
      item.kind === "brief_awaiting_owner" && item.actions.includes("pick")
        ? ((
            await createBriefStore(deps.prisma)
              .get(item.refId)
              .catch(() => undefined)
          )?.directions ?? [])
        : [];
    const card = attentionCard(item, directions);
    const asker: InboxAsker = {
      botId: item.botId ?? "",
      threadId: item.threadId ?? "",
      refId,
      targetId: item.refId,
      state: "waiting",
      askedAt: item.since,
    };
    const row = await store.insertItem({
      spaceId,
      userId: item.userId,
      kind: card.kind,
      blockKind: card.blockKind,
      title: item.title.slice(0, 200),
      question: card.question,
      detail: item.reason,
      options: card.options,
      recommended: card.recommended,
      rule: "must_ask",
      // What cannot go on until he answers: the work itself.
      blocked: item.title.slice(0, 200),
      costOfDelay: "medium",
      askers: [asker],
      workItemId: item.workItemId,
      // Fork (FORK.md 1.56, N10): a need read from an agent's note waits on him from now, not
      // from the note's last change (which can be hours older).
      createdAt: item.kind === "owner_need" ? new Date() : new Date(item.since),
    });
    fresh.push(row);
    created += 1;
    await linkBack(deps.prisma, item, row.id).catch((error) =>
      getLogger().warn("inbox.attention_link_failed", { error: String(error) }),
    );
  }
  for (const item of open) {
    const refId = item.askers[0]?.refId;
    if (refId && wanted.has(refId)) continue;
    const done = await store.updateItem(
      spaceId,
      item.id,
      {
        state: "retired",
        retiredReason: "No longer waiting: it was answered or moved on elsewhere.",
        askers: item.askers.map((asker) => ({ ...asker, state: "retired" as const })),
      },
      "open",
    );
    if (done) closed += 1;
  }
  if (created || closed) {
    // One line and at most one digest entry per pass, however many items.
    getLogger().info("inbox.attention_ingested", {
      "space.id": spaceId,
      "inbox.created": created,
      "inbox.closed": closed,
      "inbox.attention": attention.length,
    });
    const first = fresh[0];
    if (first)
      await store
        .addDigestEntry({
          spaceId,
          userId: first.userId,
          kind: "waiting",
          reason: "attention",
          title: created === 1 ? first.title : `${created} things waiting on you`,
        })
        .catch((error) => getLogger().error("push.digest_entry", error));
  }
  return { created, closed, open: open.length + created - closed };
}

/** The thing that waits names its inbox item (plain nullable TEXT columns, no constraint). */
async function linkBack(prisma: PrismaClient, item: OwnerAttentionItem, inboxItemId: string) {
  if (item.workItemId)
    await prisma.workItem.updateMany({
      where: { id: item.workItemId },
      data: { inboxItemId },
    });
  if (item.kind === "brief_awaiting_owner")
    await prisma.$executeRawUnsafe(
      `UPDATE "briefs" SET "inboxItemId" = $1 WHERE "id" = $2`,
      inboxItemId,
      item.refId,
    );
  if (item.kind === "direction_change_awaiting_owner")
    await prisma.$executeRawUnsafe(
      `UPDATE "direction_changes" SET "inboxItemId" = $1 WHERE "id" = $2`,
      inboxItemId,
      item.refId,
    );
}
