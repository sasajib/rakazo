import { getLogger } from "@rakazo/logging";
import { workLedgerConfig } from "../../work-ledger/config.js";
import {
  listWork,
  updateWork,
  updateWorkstream,
  WorkChangeError,
} from "../../work-ledger/service.js";
import type { ToolHandlers } from "./run-tool-gate.js";

const OFF = { error: "The work ledger is switched off on this deployment." };

/** Fork (FORK.md 1.45): the agents' two work ledger tools. */
export const workLedgerTools: ToolHandlers = {
  async work_list(ctx, call) {
    if (!workLedgerConfig().enabled) return OFF;
    const { deps, run, bot } = ctx;
    const open = !call.args.includeDone;
    const [mine, here] = await Promise.all([
      listWork(deps.prisma, { spaceId: run.spaceId, botId: bot.id, open, limit: 40 }),
      listWork(deps.prisma, { spaceId: run.spaceId, threadId: run.threadId, open, limit: 40 }),
    ]);
    const seen = new Set<string>();
    const items = [...mine, ...here]
      .filter((item) => !seen.has(item.id) && seen.add(item.id))
      .map((item) => ({
        itemId: item.id,
        title: item.title,
        state: item.state,
        ...(item.stateReason ? { reason: item.stateReason } : {}),
        yours: item.ownerBotId === bot.id,
        given: item.createdAt.slice(0, 16),
        lastProgress: item.lastProgressAt.slice(0, 16),
        ...(item.lastProgressNote ? { progress: item.lastProgressNote } : {}),
        ...(item.delegations.some((part) => part.state === "working")
          ? { parts: item.delegations.filter((part) => part.state === "working").length }
          : {}),
      }));
    return { items };
  },
  async work_update(ctx, call) {
    if (!workLedgerConfig().enabled) return OFF;
    const { deps, run, bot } = ctx;
    const { args } = call;
    const text = (value: unknown) =>
      typeof value === "string" && value.trim() ? value : undefined;
    const state = text(args.state);
    // An agent reports only on its own items and on those of the chat it is working in.
    const allowed = await deps.prisma.workItem.findFirst({
      where: {
        id: String(args.itemId ?? ""),
        spaceId: run.spaceId,
        OR: [{ ownerBotId: bot.id }, { threadId: run.threadId }],
      },
      select: { id: true },
    });
    if (!allowed) return call.finish({ error: "No such work item. Call work_list for the ids." });
    try {
      const updated = await updateWork(
        deps.prisma,
        { spaceId: run.spaceId, id: String(args.itemId ?? ""), by: "agent" },
        {
          action: "progress",
          state: state as
            | "working"
            | "waiting_on_owner"
            | "waiting_on_agent"
            | "done"
            | "dropped"
            | undefined,
          note: text(args.progress),
          reason: text(args.reason),
          runId: ctx.runId,
        },
      );
      if (!updated) return call.finish({ error: "No such work item. Call work_list for the ids." });
      if (text(args.nextStep) && updated.workstreamId)
        await updateWorkstream(
          deps.prisma,
          { spaceId: run.spaceId, id: updated.workstreamId },
          { nextStep: text(args.nextStep) },
        );
      getLogger().info("work.tool", {
        "run.id": ctx.runId,
        "bot.id": bot.id,
        "work.item_id": updated.id,
        "work.state": updated.state,
      });
      return call.finish({
        ok: true,
        itemId: updated.id,
        state: updated.state,
        ...(updated.state === "done_untold"
          ? { note: "Recorded as done. The owner is told only by your reply: report it there." }
          : {}),
      });
    } catch (error) {
      if (error instanceof WorkChangeError) return call.finish({ error: error.message });
      throw error;
    }
  },
};
