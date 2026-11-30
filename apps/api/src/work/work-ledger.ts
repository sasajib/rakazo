/**
 * Fork (FORK.md 1.45): the owner's procedures on the work ledger. Queries run in the caller's
 * tenant context (row security keeps every Space to its own rows) and are limited to the caller's
 * own work. Reopen and reassign send the item to the agent as a message from him, through the
 * ordinary send (so routing, models and limits apply as for anything he types).
 */

import { ORPCError } from "@orpc/server";
import type { InboxDeps, WorkChange, WorkItemView, WorkLedgerDeps } from "@rakazo/adapters";
import {
  backfillWork,
  getWork,
  listWork,
  listWorkstreams,
  retireCardsOfOwnerEndedWork,
  updateWork,
  updateWorkstream,
  WorkChangeError,
  workLedgerConfig,
  workSummary,
} from "@rakazo/adapters";
import type { Actor, WorkItem, Workstream } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";

/** What the service needs from the send path: his message to an agent, linked to a work item. */
export type SendWorkToAgent = (
  actor: Actor,
  input: { botId: string; text: string; workItemId: string },
) => Promise<{ runId: string; threadId: string }>;

export function workSendText(input: {
  title: string;
  request: string;
  reason: "reopen" | "reassign";
  fromBotName?: string | null;
  /** Fork (FORK.md 1.60): his own answer (typed on the Waiting-on-you card). */
  ownerSays?: string | undefined;
}): string {
  const words = input.request.replace(/\s+/g, " ").trim().slice(0, 1_200);
  const lead =
    input.reason === "reassign"
      ? `Please take this over${input.fromBotName ? ` from ${input.fromBotName}` : ""}: ${input.title}`
      : `Please pick this up again and finish it: ${input.title}`;
  const says = input.ownerSays?.trim().slice(0, 2_000);
  return [
    lead,
    ...(says ? ["", `My answer: "${says}"`] : []),
    ...(words && words !== input.title ? ["", `What I asked at the time: "${words}"`] : []),
    "",
    "(Sent from my Work page. Tell me the result when it is done.)",
  ].join("\n");
}

export function createWorkLedgerService(
  prisma: PrismaClient,
  options: {
    send?: SendWorkToAgent;
    ledger?: Pick<WorkLedgerDeps, "events" | "jobs">;
    /**
     * Fork (FORK.md 1.56): the inbox's answer path. With it, his done / drop retires the cards
     * linked to the item (also those the work's own run asked) and tells a run waiting on one.
     */
    inbox?: Pick<InboxDeps, "events" | "jobs">;
  } = {},
) {
  const names = async (spaceId: string, ids: Iterable<string | null>) => {
    const wanted = [...new Set([...ids].filter((id): id is string => Boolean(id)))];
    if (!wanted.length) return new Map<string, string>();
    const bots = await prisma.bot.findMany({
      where: { spaceId, id: { in: wanted } },
      select: { id: true, name: true },
    });
    return new Map(bots.map((bot) => [bot.id, bot.name]));
  };
  const shown = async (spaceId: string, items: WorkItemView[]): Promise<WorkItem[]> => {
    const bots = await names(
      spaceId,
      items.flatMap((item) => [item.ownerBotId, ...item.delegations.map((part) => part.botId)]),
    );
    // Integration 1129: the item's files by name: the result's, and those made under the item.
    const ids = items.map((item) => item.id);
    const resultIds = items.flatMap((item) => item.resultArtifactIds);
    const artifacts =
      ids.length > 0
        ? await prisma.artifact
            .findMany({
              where: { spaceId, OR: [{ workItemId: { in: ids } }, { id: { in: resultIds } }] },
              orderBy: [{ createdAt: "asc" }, { id: "asc" }],
              select: { id: true, name: true, workItemId: true },
              take: 500,
            })
            .catch(() => [])
        : [];
    return items.map((item) => ({
      ...item,
      files: artifacts
        .filter((file) => file.workItemId === item.id || item.resultArtifactIds.includes(file.id))
        .map((file) => ({ id: file.id, name: file.name })),
      ownerBotName: bots.get(item.ownerBotId) ?? null,
      delegations: item.delegations.map((part) => ({
        ...part,
        botName: bots.get(part.botId) ?? null,
      })),
    }));
  };
  const scope = (actor: Actor) => ({ spaceId: actor.spaceId, userId: actor.userId });

  return {
    async list(
      actor: Actor,
      input: {
        states?: string[];
        open?: boolean;
        botId?: string;
        workstreamId?: string;
        limit?: number;
      },
    ) {
      if (!workLedgerConfig().enabled) return { items: [] };
      return {
        items: await shown(actor.spaceId, await listWork(prisma, { ...scope(actor), ...input })),
      };
    },

    async get(actor: Actor, input: { id: string }) {
      const item = await getWork(prisma, { ...scope(actor), id: input.id });
      if (!item) return { item: null };
      const [view] = await shown(actor.spaceId, [item]);
      return { item: view ? { ...view, request: item.request } : null };
    },

    async summary(actor: Actor) {
      return workSummary(prisma, scope(actor));
    },

    async update(
      actor: Actor,
      input: { id: string } & (
        | { action: "drop" | "park"; reason?: string }
        | { action: "reopen"; note?: string }
        | { action: "done" }
        | { action: "reassign"; botId: string }
        | { action: "retitle"; title: string }
        | {
            action: "link";
            workstreamId?: string | null;
            decisionId?: string | null;
            inboxItemId?: string | null;
            briefId?: string | null;
          }
      ),
    ) {
      const target = { ...scope(actor), id: input.id, by: "owner" as const };
      const current = await getWork(prisma, target);
      if (!current) throw new ORPCError("NOT_FOUND", { message: "No such work item." });
      try {
        if (input.action === "reopen" || input.action === "reassign") {
          const botId = input.action === "reassign" ? input.botId : current.ownerBotId;
          const bots = await names(actor.spaceId, [botId, current.ownerBotId]);
          if (!bots.has(botId))
            throw new ORPCError("BAD_REQUEST", { message: "That agent is not in this Space." });
          // Reopened first, so the item is live whatever the send does.
          await updateWork(prisma, target, { action: "reopen" });
          let sent: { runId: string; threadId: string } | undefined;
          if (options.send)
            sent = await options.send(actor, {
              botId,
              workItemId: current.id,
              text: workSendText({
                title: current.title,
                request: current.request,
                reason: input.action,
                ownerSays: input.action === "reopen" ? input.note : undefined,
                fromBotName:
                  input.action === "reassign" ? (bots.get(current.ownerBotId) ?? null) : null,
              }),
            });
          const item =
            input.action === "reassign"
              ? await updateWork(prisma, target, {
                  action: "reassign",
                  botId,
                  threadId: sent?.threadId,
                  runId: sent?.runId,
                })
              : sent
                ? await updateWork(prisma, target, {
                    action: "progress",
                    state: "working",
                    note: "sent to the agent again",
                    runId: sent.runId,
                  })
                : await updateWork(prisma, target, { action: "reopen" });
          return { item: item ? ((await shown(actor.spaceId, [item]))[0] ?? null) : null };
        }
        if (input.action === "link" && input.workstreamId) {
          const streams = await listWorkstreams(prisma, scope(actor));
          if (!streams.some((stream) => stream.id === input.workstreamId))
            throw new ORPCError("BAD_REQUEST", { message: "No such workstream." });
        }
        const item = await updateWork(prisma, target, input as WorkChange);
        // Fork (FORK.md 1.56, live 1129e D12): he ended the work himself; what it asked him is
        // answered by that. Best effort: the work change stands whatever this does.
        if (item && options.inbox && (input.action === "done" || input.action === "drop"))
          await retireCardsOfOwnerEndedWork(
            { prisma, ...options.inbox },
            {
              spaceId: actor.spaceId,
              workItemId: item.id,
              ended: input.action === "done" ? "done" : "dropped",
              userId: actor.userId,
            },
          ).catch(() => undefined);
        return { item: item ? ((await shown(actor.spaceId, [item]))[0] ?? null) : null };
      } catch (error) {
        if (error instanceof WorkChangeError)
          throw new ORPCError("BAD_REQUEST", { message: error.message });
        throw error;
      }
    },

    async workstreams(actor: Actor, input: { states?: string[] }) {
      if (!workLedgerConfig().enabled) return { workstreams: [] };
      const rows = await listWorkstreams(prisma, { ...scope(actor), states: input.states });
      const bots = await names(
        actor.spaceId,
        rows.map((row) => row.ownerBotId),
      );
      const workstreams: Workstream[] = rows.map((row) => ({
        ...row,
        ownerBotName: row.ownerBotId ? (bots.get(row.ownerBotId) ?? null) : null,
      }));
      return { workstreams };
    },

    async updateWorkstream(
      actor: Actor,
      input: {
        id: string;
        state?: string;
        title?: string;
        nextStep?: string | null;
        reason?: string;
      },
    ) {
      try {
        const { id, ...change } = input;
        return { ok: await updateWorkstream(prisma, { ...scope(actor), id }, change) };
      } catch (error) {
        if (error instanceof WorkChangeError)
          throw new ORPCError("BAD_REQUEST", { message: error.message });
        throw error;
      }
    },

    async backfill(
      actor: Actor,
      input: { days: number; apply?: boolean; limit?: number; cursor?: string },
    ) {
      if (!workLedgerConfig().enabled)
        throw new ORPCError("BAD_REQUEST", { message: "The work ledger is switched off." });
      return backfillWork(
        { prisma, ...options.ledger },
        {
          ...scope(actor),
          days: input.days,
          apply: input.apply === true,
          limit: input.limit,
          cursor: input.cursor,
        },
      );
    },
  };
}
