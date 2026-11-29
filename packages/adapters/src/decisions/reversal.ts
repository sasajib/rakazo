/**
 * Fork (FORK.md 1.46): what a reversal leaves behind. When the owner takes back a decision that
 * was made for him, his word is recorded as a standing decision in the fork's standing-orders
 * store (STANDING.md, the store `standing_set` writes, FORK.md 1.5): one line under a key of its
 * own, so the next pending decision of the same kind finds it (decide.ts hands every `decided-`
 * entry to the judge) and follows what he said.
 */
import { createHash } from "node:crypto";
import type { AdapterContext, MemoryStore } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { suggestRelated } from "../memory/standing-embeddings.js";
import type { StandingEntry } from "../memory/standing-orders.js";
import {
  parseStandingOrders,
  STANDING_ENTRY_MAX_CHARS,
  STANDING_ORDERS_PATH,
  setStandingOrder,
} from "../memory/standing-orders.js";
import { DECISION_RIGHTS_KEY_PREFIX } from "./decide.js";

const one = (text: string, max: number) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** The standing line of a reversal: what was asked, what was undone, what he wants instead. */
export function reversalStandingText(input: {
  question: string;
  choice: string;
  note?: string | null | undefined;
}): string {
  const head = `When this comes up: "${one(input.question, 220)}". The owner reversed the choice "${one(input.choice, 120)}".`;
  const tail = input.note?.trim()
    ? ` He says: ${one(input.note, 260)}`
    : " Ask him before deciding this kind of thing again.";
  return one(`${head}${tail}`, STANDING_ENTRY_MAX_CHARS);
}

/** A short stable key for one reversed decision. */
export function reversalStandingKey(decisionId: string): string {
  return `${DECISION_RIGHTS_KEY_PREFIX}${createHash("sha256").update(decisionId).digest("hex").slice(0, 10)}`;
}

/** The Space's standing orders as text; "" when there are none. */
export async function readStandingOrders(
  memory: MemoryStore,
  context: AdapterContext,
): Promise<string> {
  const snapshot = await memory.read({ scope: "user", path: STANDING_ORDERS_PATH }, context);
  return snapshot.documents[0]?.content ?? "";
}

/** The Space's standing orders, parsed; [] when there are none. */
export async function readStandingEntries(
  memory: MemoryStore,
  context: AdapterContext,
): Promise<StandingEntry[]> {
  return parseStandingOrders(await readStandingOrders(memory, context));
}

/**
 * Write the reversal as a standing decision. Returns its key, or undefined when it could not be
 * written (the reversal itself still stands; only the lesson for next time is missing, and the
 * log says so).
 */
export async function recordReversalStanding(
  deps: { memory: MemoryStore; prisma: PrismaClient },
  context: AdapterContext,
  input: {
    decisionId: string;
    question: string;
    choice: string;
    note?: string | null | undefined;
    today: string;
  },
): Promise<string | undefined> {
  const key = reversalStandingKey(input.decisionId);
  const text = reversalStandingText(input);
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const snapshot = await deps.memory.read(
        { scope: "user", path: STANDING_ORDERS_PATH },
        context,
      );
      const existing = snapshot.documents[0];
      const edit = setStandingOrder(
        existing?.content ?? "",
        { kind: "decision", key, text, tier: 1 },
        input.today,
      );
      if ("error" in edit) {
        getLogger().warn("decision.reversal_standing_refused", { "standing.key": key });
        return undefined;
      }
      if (edit.action !== "unchanged")
        await deps.memory.commit(
          {
            scope: "user",
            path: STANDING_ORDERS_PATH,
            content: edit.content,
            expectedRevision: existing?.revision ?? 0,
          },
          context,
        );
      // Its vector, so a later question close in meaning finds it (fails soft).
      await suggestRelated(deps.prisma, {
        spaceId: context.spaceId,
        key,
        text,
        entries: parseStandingOrders(edit.content),
      });
      getLogger().info("standing.set", {
        "standing.key": key,
        "standing.action": edit.action,
        "standing.source": "decision_reversal",
      });
      return key;
    } catch (error) {
      if (attempt === 3) {
        getLogger().error("decision.reversal_standing_failed", error);
        return undefined;
      }
    }
  }
  return undefined;
}
