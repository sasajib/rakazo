/**
 * Fork (FORK.md 1.45): after a person's message to an agent is committed (and routed, when the
 * chat had work in flight), the work ledger is asked whether it is a piece of work to track. Never
 * awaited by the send and never throws: the message and its run do not depend on it.
 */
import type { WorkLedgerDeps, WorkMessage } from "@rakazo/adapters";
import { recordWorkFromMessage, workLedgerConfig } from "@rakazo/adapters";
import { getLogger } from "@rakazo/logging";
import type { RouteResult } from "./message-routing.js";

/** Intakes still being decided, so tests (and a graceful shutdown) can wait for them. */
const pendingIntakes = new Set<Promise<unknown>>();

export async function settleWorkIntakes(): Promise<void> {
  while (pendingIntakes.size) await Promise.allSettled([...pendingIntakes]);
}

export function scheduleWorkIntake(
  deps: Pick<WorkLedgerDeps, "prisma" | "events" | "jobs">,
  message: Omit<WorkMessage, "route">,
  /** The route being decided for the message, when the chat was busy. */
  routed?: Promise<RouteResult | undefined>,
): void {
  if (!workLedgerConfig().enabled || !message.text.trim()) return;
  const intake = (async () => {
    const route = routed ? await routed.catch(() => undefined) : undefined;
    // A route that failed leaves the message as steering of the task it was held for.
    if (routed && !route) return undefined;
    return recordWorkFromMessage(deps, {
      ...message,
      route: route
        ? {
            intent: route.decision.intent,
            action: route.decision.action,
            basis: route.decision.basis,
            addsRequirement: route.decision.addsRequirement,
            targetRunId: route.decision.targetRunId,
            startedRunIds:
              route.decision.intent === "new_task" || route.decision.intent === "override"
                ? route.startedRunIds
                : [],
            stoppedRunId: route.stoppedRunId,
          }
        : undefined,
    });
  })().catch((error: unknown) => {
    getLogger().error("work.intake_failed", error, {
      "message.id": message.messageId,
      "thread.id": message.threadId,
    });
    return undefined;
  });
  pendingIntakes.add(intake);
  void intake.finally(() => pendingIntakes.delete(intake));
}
