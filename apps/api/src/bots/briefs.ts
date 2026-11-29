/**
 * Fork (FORK.md 1.49): brief lock for the web, the app and the call agent: the Briefs list
 * (briefs/list|get|update|supersede) and the cards' buttons (briefs/decide, pick, budget,
 * decideDirectionChange). The logic lives in @rakazo/adapters briefs/. A decision goes to the
 * agent as the owner's message, which starts the run that carries it on (as plan cards do).
 */
import { ORPCError } from "@orpc/server";
import type { StandingAccess } from "@rakazo/adapters";
import {
  applyBriefDecision,
  BriefNotFoundError,
  briefBlock,
  briefContract,
  briefDecisionMessage,
  createBriefStore,
  DirectionChangeNotFoundError,
  decideBriefBudget,
  decideDirectionChange,
  pickBriefDirection,
  supersedeBrief,
  updateBriefByOwner,
  writeBrandKitNote,
} from "@rakazo/adapters";
import type {
  Actor,
  Brief,
  BriefBlock,
  BriefEdit,
  DirectionChangeAction,
  DirectionChangeBlock,
} from "@rakazo/contracts";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { IsolationError } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";

type Deps = { prisma: PrismaClient; events?: Pick<ThreadEvents, "notify"> };
/** Sends the owner's message to the agent the way the composer does (starts or steers its run). */
type SendAsOwner = (
  actor: Actor,
  input: { botId: string; text: string; clientNonce: string },
) => Promise<unknown>;

export function createBriefsService(
  deps: Deps,
  sendAsOwner: SendAsOwner,
  /** STANDING.md of the actor's Space (the direction-change card's Undo writes it). */
  standingFor: (actor: Actor) => StandingAccess,
) {
  const store = createBriefStore(deps.prisma);

  /** A brief of the actor's Space whose agent is his own. */
  async function owned(actor: Actor, briefId: string) {
    const row = await store.get(briefId);
    if (!row || row.spaceId !== actor.spaceId) throw new IsolationError();
    const bot = await deps.prisma.bot.findFirst({
      where: { id: row.botId, spaceId: actor.spaceId, userId: actor.userId },
      select: { id: true, name: true },
    });
    if (!bot) throw new IsolationError();
    return { row, botName: bot.name };
  }

  const send = (actor: Actor, input: { botId: string; text: string; clientNonce: string }) =>
    sendAsOwner(actor, input).catch((error: unknown) => {
      getLogger().error("brief.decision_send_failed", error);
      throw error;
    });

  return {
    async list(
      actor: Actor,
      input: {
        filter?: "open" | "locked" | "superseded" | "all" | undefined;
        botId?: string | undefined;
      },
    ): Promise<Brief[]> {
      const bots = await deps.prisma.bot.findMany({
        where: { spaceId: actor.spaceId, userId: actor.userId },
        select: { id: true },
      });
      const mine = new Set(bots.map((bot) => bot.id));
      const rows = await store.listForSpace(actor.spaceId, input.filter ?? "all", input.botId);
      return Promise.all(
        rows.filter((row) => mine.has(row.botId)).map((row) => briefContract(store, row)),
      );
    },

    async get(actor: Actor, input: { briefId: string }): Promise<Brief> {
      const { row, botName } = await owned(actor, input.briefId);
      return briefContract(store, { ...row, botName });
    },

    async update(
      actor: Actor,
      input: { briefId: string; edit: BriefEdit; lock?: boolean | undefined },
    ): Promise<Brief> {
      const { row, botName } = await owned(actor, input.briefId);
      const next = await updateBriefByOwner(deps, row, input.edit, input.lock === true);
      return briefContract(store, { ...next, botName });
    },

    async supersede(
      actor: Actor,
      input: { briefId: string; byBriefId?: string | undefined },
    ): Promise<Brief> {
      const { row, botName } = await owned(actor, input.briefId);
      if (input.byBriefId) await owned(actor, input.byBriefId);
      const next = await supersedeBrief(deps, row, input.byBriefId);
      return briefContract(store, { ...next, botName });
    },

    async decide(
      actor: Actor,
      input: {
        briefId: string;
        decision: "approve" | "change" | "skip";
        edit?: BriefEdit | undefined;
        text?: string | undefined;
        via?: "click" | "voice" | undefined;
      },
    ): Promise<BriefBlock> {
      const { row } = await owned(actor, input.briefId);
      if (input.decision === "change" && !input.text && input.via !== "voice")
        throw new ORPCError("BAD_REQUEST", { message: "Say what to change." });
      const result = await applyBriefDecision(
        deps,
        row,
        input.decision,
        input.via ?? "click",
        input.edit,
        { onBrandKitLocked: (locked) => writeBrandKitNote(deps.prisma, locked) },
      );
      // His decision goes to the agent as his message. A spoken one is sent by the call agent.
      if (result.changed && input.via !== "voice")
        await send(actor, {
          botId: row.botId,
          text: briefDecisionMessage(result.row, input.decision, input.text),
          clientNonce: `brief:${row.id}:${input.decision}:${result.row.version}`,
        });
      return (
        result.block ??
        briefBlock(
          result.row,
          "brief",
          result.row.state === "locked_by_owner"
            ? "approved"
            : result.row.skipped
              ? "skipped"
              : result.row.state === "superseded"
                ? "replaced"
                : result.row.state === "draft"
                  ? "pending"
                  : "notice",
        )
      );
    },

    async pick(
      actor: Actor,
      input: {
        briefId: string;
        directionId?: string | undefined;
        reference?: string | undefined;
        via?: "click" | "voice" | undefined;
      },
    ): Promise<BriefBlock> {
      const { row } = await owned(actor, input.briefId);
      if (!input.directionId && !input.reference)
        throw new ORPCError("BAD_REQUEST", { message: "Pick a direction or give your reference." });
      let result: Awaited<ReturnType<typeof pickBriefDirection>>;
      try {
        result = await pickBriefDirection(deps, row, input);
      } catch (error) {
        if (error instanceof BriefNotFoundError)
          throw new ORPCError("BAD_REQUEST", { message: "That direction is not on the card." });
        throw error;
      }
      if (result.changed && input.via !== "voice")
        await send(actor, {
          botId: row.botId,
          text: result.message,
          clientNonce: `brief:${row.id}:pick:${input.directionId ?? "own"}`,
        });
      return (
        result.block ??
        briefBlock(
          result.row,
          "directions",
          result.row.pickedDirection ? "picked" : "own_reference",
        )
      );
    },

    async budget(
      actor: Actor,
      input: { briefId: string; decision: "continue" | "stop" },
    ): Promise<BriefBlock> {
      const { row } = await owned(actor, input.briefId);
      const result = await decideBriefBudget(deps, row, input.decision);
      if (result.changed)
        await send(actor, {
          botId: row.botId,
          text: result.message,
          clientNonce: `brief:${row.id}:budget-${input.decision}:${Date.now()}`,
        });
      return (
        result.block ??
        briefBlock(result.row, "budget", result.row.budgetStoppedAt ? "stopped" : "continued")
      );
    },

    async decideDirectionChange(
      actor: Actor,
      input: {
        changeId: string;
        undo?: boolean | undefined;
        actions?: Array<{ itemId: string; action: DirectionChangeAction }> | undefined;
      },
    ): Promise<DirectionChangeBlock> {
      const change = await store.change(input.changeId);
      // Only the person whose words it was read from decides it.
      if (!change || change.spaceId !== actor.spaceId || change.userId !== actor.userId)
        throw new IsolationError();
      let outcome: Awaited<ReturnType<typeof decideDirectionChange>>;
      try {
        outcome = await decideDirectionChange(deps, actor, {
          ...input,
          standing: standingFor(actor),
        });
      } catch (error) {
        if (error instanceof DirectionChangeNotFoundError) throw new IsolationError();
        throw error;
      }
      // One message per item he chose to adapt or drop, to the agent that holds the work.
      for (const message of outcome.messages)
        await send(actor, {
          botId: message.botId,
          text: message.text,
          clientNonce: message.clientNonce,
        }).catch(() => undefined);
      return outcome.block;
    },
  };
}
