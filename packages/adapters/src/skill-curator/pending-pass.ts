/**
 * Fork (FORK.md 1.61): proposals that wait on a Keep / Discard card although their agent is in
 * Auto now (posted in Ask, or before 1.61 when Auto still asked about a change to a skill he
 * wrote) are applied the way Auto applies: saved, the card becomes the notice with Undo, and
 * the "Waiting on you" item retires with "Applied automatically". A proposal the gates refuse
 * (a secret, the skill edited since) is marked failed and its item retires too: logged, never
 * asked. Ask and Off proposals are left alone. Bounded per pass; the worker runs one at start
 * and then periodically.
 */
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem, runAsTenant } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { InboxDeps } from "../decisions/inbox.js";
import { retireInboxItem } from "../decisions/inbox.js";
import { createDecisionStore } from "../decisions/store.js";
import { curatorConfig } from "./config.js";
import type { CuratorDeps } from "./curator.js";
import { decideProposal } from "./curator.js";
import { modeFor } from "./seams.js";
import type { CuratorStore } from "./store.js";
import { createCuratorStore } from "./store.js";

export const AUTO_APPLIED_REASON = "Applied automatically";
const AUTO_REFUSED_REASON = "Not applied automatically";

export interface PendingPassDeps {
  curator: CuratorDeps;
  inbox: InboxDeps;
}

export interface PendingPassStats {
  spaceId: string;
  applied: number;
  refused: number;
  left: number;
}

/** One Space: its pending proposals whose agent is in Auto now, at most `limit`. */
export async function applyPendingInAuto(
  deps: PendingPassDeps,
  store: CuratorStore,
  spaceId: string,
  limit = 20,
): Promise<PendingPassStats> {
  const stats = { spaceId, applied: 0, refused: 0, left: 0 };
  const decisions = createDecisionStore(deps.inbox.prisma);
  const modes = new Map<string, string>();
  for (const row of await store.pendingProposals(spaceId, limit)) {
    let mode = modes.get(row.botId);
    if (!mode) {
      mode = await modeFor(store, spaceId, row.botId);
      modes.set(row.botId, mode);
    }
    if (mode !== "auto") {
      stats.left += 1;
      continue;
    }
    const block = await decideProposal(
      deps.curator,
      store,
      { spaceId, userId: row.userId },
      { proposalId: row.id, decision: "auto" },
    );
    const applied = block.status === "saved";
    if (applied) stats.applied += 1;
    else stats.refused += 1;
    getLogger().info("skill.curator.pending_auto", {
      "skill.curator.proposal": row.id,
      "skill.curator.action": row.action,
      "skill.curator.status": block.status,
      "skill.curator.error": block.error ?? "",
    });
    if (block.status === "pending") continue;
    const item = await decisions.findByAsker(spaceId, { refId: row.id });
    if (item?.state === "open")
      await retireInboxItem(deps.inbox, {
        item,
        reason: applied
          ? AUTO_APPLIED_REASON
          : `${AUTO_REFUSED_REASON}: ${block.error ?? "refused"}`,
        basis: "auto_applied",
        userId: row.userId,
      }).catch((error) => getLogger().error("skill.curator.pending_retire_failed", error));
  }
  return stats;
}

/** Every Space with a pending proposal (bounded), each in its own tenant context. */
export async function runPendingAutoPass(
  deps: PendingPassDeps,
  options: { spaces?: number; perSpace?: number; signal?: AbortSignal } = {},
): Promise<PendingPassStats[]> {
  const owners = await runAsSystem("skill curator pending pass", () =>
    (deps.curator.prisma as PrismaClient).$queryRawUnsafe<
      Array<{ spaceId: string; userId: string }>
    >(
      `SELECT DISTINCT ON ("spaceId") "spaceId", "userId" FROM "skill_learning_proposals"
       WHERE "status" = 'pending' ORDER BY "spaceId", "createdAt" ASC LIMIT $1`,
      options.spaces ?? 50,
    ),
  );
  const out: PendingPassStats[] = [];
  for (const owner of owners) {
    if (options.signal?.aborted) break;
    const stats = await runAsTenant(owner, () =>
      applyPendingInAuto(
        deps,
        createCuratorStore(deps.curator.prisma),
        owner.spaceId,
        options.perSpace ?? 20,
      ),
    ).catch((error) => {
      getLogger().warn("skill.curator.pending_pass_failed", {
        "space.id": owner.spaceId,
        error: String(error),
      });
      return undefined;
    });
    if (stats) out.push(stats);
  }
  return out;
}

const FIRST_PASS_MS = 30_000;
const PASS_INTERVAL_MS = 10 * 60_000;

/** The worker's loop: one pass shortly after start, then one every ten minutes. */
export function startPendingAutoPass(
  deps: PendingPassDeps & { signal?: AbortSignal },
  env: Record<string, string | undefined> = process.env,
): () => Promise<void> {
  if (!curatorConfig(env).enabled) return async () => undefined;
  const stopper = new AbortController();
  const signal = deps.signal ? AbortSignal.any([deps.signal, stopper.signal]) : stopper.signal;
  let timer: NodeJS.Timeout | undefined;
  let current: Promise<unknown> = Promise.resolve();
  const tick = () => {
    current = runPendingAutoPass(deps, { signal })
      .then((stats) => {
        const applied = stats.reduce((sum, entry) => sum + entry.applied, 0);
        const refused = stats.reduce((sum, entry) => sum + entry.refused, 0);
        if (applied || refused)
          getLogger().info("skill.curator.pending_pass", {
            "skill.curator.applied": applied,
            "skill.curator.refused": refused,
          });
      })
      .catch((error) =>
        getLogger().warn("skill.curator.pending_pass_failed", { error: String(error) }),
      )
      .finally(() => {
        if (!signal.aborted) {
          timer = setTimeout(tick, PASS_INTERVAL_MS);
          timer.unref?.();
        }
      });
  };
  timer = setTimeout(tick, FIRST_PASS_MS);
  timer.unref?.();
  return async () => {
    stopper.abort();
    if (timer) clearTimeout(timer);
    await current;
  };
}
