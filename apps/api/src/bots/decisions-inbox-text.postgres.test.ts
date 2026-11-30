import { randomUUID } from "node:crypto";
import type { OwnerAttentionItem } from "@rakazo/adapters";
import { attentionCard, createDecisionStore } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { WORK_OWNER_NEED_PREFIX } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { createDb, runAsSystem, runAsTenant } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createWorkLedgerService } from "../work/work-ledger.js";
import { createDecisionsService } from "./decisions.js";

const describePostgres =
  process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;

/**
 * Fork (FORK.md 1.60, live 1130): he typed his answer into a Waiting-on-you card of the attention
 * kinds and got "That answer could not be applied." His words must reach the agent.
 */
describePostgres("typed answers to attention cards (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let db: ReturnType<typeof createDb>;
  const owners: string[] = [];
  const system = <T>(fn: () => Promise<T>) => runAsSystem("inbox text answer test", fn);

  beforeAll(() => {
    db = createDb(process.env.DATABASE_URL!);
    prisma = db.prisma;
  });
  afterAll(async () => {
    if (!db) return;
    await system(async () => {
      await prisma.organization.deleteMany({ where: { id: { in: owners } } });
      await prisma.user.deleteMany({ where: { id: { in: owners } } });
    });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  async function world() {
    const id = randomUUID();
    owners.push(id);
    return system(async () => {
      await prisma.user.create({
        data: { id, name: "Owner", email: `${id}@example.test`, emailVerified: true },
      });
      await prisma.organization.create({
        data: { id, name: "W", slug: id, createdAt: new Date() },
      });
      await prisma.space.create({ data: { id, organizationId: id, name: "W", isDefault: true } });
      await prisma.member.create({
        data: { id, organizationId: id, userId: id, role: "owner", createdAt: new Date() },
      });
      const umar = await prisma.bot.create({
        data: { spaceId: id, userId: id, name: "Umar", color: "test-color" },
      });
      const thread = await prisma.thread.create({
        data: { spaceId: id, userId: id, botId: umar.id },
      });
      const item = await prisma.workItem.create({
        data: {
          spaceId: id,
          userId: id,
          threadId: thread.id,
          ownerBotId: umar.id,
          title: "Deal paper for the home owners and tenants",
          state: "waiting_on_owner",
          stateReason: `${WORK_OWNER_NEED_PREFIX}Give a follow-up time for the home owners and tenants deal paper`,
        },
      });
      return { actor: { spaceId: id, userId: id } as Actor, umar, thread, item };
    });
  }

  function services(w: Awaited<ReturnType<typeof world>>) {
    const sent: Array<{ botId: string; text: string; workItemId: string }> = [];
    const send = vi.fn(async (_actor: Actor, input: (typeof sent)[number]) => {
      sent.push(input);
      return { runId: "run-1", threadId: w.thread.id };
    });
    const asOwner = vi.fn(async (_actor: Actor, _input: { botId: string; text: string }) => ({}));
    const decisions = createDecisionsService(
      {
        prisma,
        events: { answerRunInput: async () => true, notify: async () => undefined },
        jobs: { enqueue: async () => undefined } as never,
        memory: {} as never,
      },
      asOwner,
      {
        decidePlan: async () => undefined,
        decideSkill: async () => undefined,
        briefs: {
          decide: async () => undefined,
          pick: async () => undefined,
          budget: async () => undefined,
          decideDirectionChange: async () => undefined,
        },
        work: createWorkLedgerService(prisma, { send }),
      },
    );
    return { decisions, sent, send, asOwner };
  }

  async function card(w: Awaited<ReturnType<typeof world>>, attention: OwnerAttentionItem) {
    const shape = attentionCard(attention);
    return system(() =>
      createDecisionStore(prisma).insertItem({
        spaceId: w.actor.spaceId,
        userId: w.actor.userId,
        kind: shape.kind,
        blockKind: shape.blockKind,
        title: attention.title,
        question: shape.question,
        detail: attention.reason,
        options: shape.options,
        recommended: shape.recommended,
        rule: "must_ask",
        class: null,
        askers: [
          {
            botId: attention.botId ?? "",
            threadId: attention.threadId ?? "",
            refId: shape.refId,
            targetId: attention.refId,
            state: "waiting",
            askedAt: attention.since,
          },
        ],
        workItemId: attention.workItemId,
      }),
    );
  }

  const attention = (
    w: Awaited<ReturnType<typeof world>>,
    over: Partial<OwnerAttentionItem>,
  ): OwnerAttentionItem => ({
    key: `owner_need:${w.item.id}`,
    kind: "owner_need",
    refId: w.item.id,
    title: w.item.title,
    reason: "Give a follow-up time for the home owners and tenants deal paper",
    since: new Date().toISOString(),
    botId: w.umar.id,
    threadId: w.thread.id,
    userId: w.actor.userId,
    workItemId: w.item.id,
    workstreamId: null,
    briefId: null,
    inboxItemId: null,
    actions: ["reopen", "done", "drop"],
    ...over,
  });

  it("an owner_need work card answered in his words reopens the work and tells the agent", async () => {
    const w = await world();
    const { decisions, sent, asOwner } = services(w);
    const row = await card(w, attention(w, {}));
    const answered = await runAsTenant(w.actor, () =>
      decisions.inbox.answer(w.actor, { id: row.id, text: "Follow up on Thursday at 10am" }),
    );
    expect(answered).toMatchObject({ state: "answered", answer: "Follow up on Thursday at 10am" });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ botId: w.umar.id, workItemId: w.item.id });
    expect(sent[0]!.text).toContain('My answer: "Follow up on Thursday at 10am"');
    expect(asOwner).not.toHaveBeenCalled();
    const work = await system(() =>
      prisma.workItem.findUniqueOrThrow({ where: { id: w.item.id } }),
    );
    expect(work.state).toBe("working");
  });

  it("a direction card answered in his words gives them to the agent's chat", async () => {
    const w = await world();
    const { decisions, sent, asOwner } = services(w);
    const changeId = randomUUID();
    const row = await card(
      w,
      attention(w, {
        key: `direction_change_awaiting_owner:${changeId}`,
        kind: "direction_change_awaiting_owner",
        refId: changeId,
        title: "Use the new template",
        workItemId: null,
        actions: ["apply", "not_a_change"],
      }),
    );
    const answered = await runAsTenant(w.actor, () =>
      decisions.inbox.answer(w.actor, { id: row.id, text: "Only for the tenants' paper" }),
    );
    expect(answered).toMatchObject({ state: "answered", answer: "Only for the tenants' paper" });
    expect(asOwner).toHaveBeenCalledTimes(1);
    expect(asOwner.mock.calls[0]![1]).toMatchObject({ botId: w.umar.id });
    expect(asOwner.mock.calls[0]![1].text).toContain("Only for the tenants' paper");
    expect(sent).toHaveLength(0);
    const stored = await system(() => createDecisionStore(prisma).getItem(w.actor.spaceId, row.id));
    expect(stored?.answeredVia).toBe("chat");
  });

  it("an answer no feature can take keeps the card open and says what to do", async () => {
    const w = await world();
    const { decisions, asOwner } = services(w);
    // A parked workstream nobody owns: there is no agent to give his words to.
    const row = await card(
      w,
      attention(w, {
        key: `parked_workstream:${w.item.id}`,
        kind: "parked_workstream",
        botId: null,
        threadId: null,
        workItemId: null,
        actions: ["now", "dropped"],
      }),
    );
    await expect(
      runAsTenant(w.actor, () => decisions.inbox.answer(w.actor, { id: row.id, text: "later" })),
    ).rejects.toThrow("Pick one of the options");
    expect(asOwner).not.toHaveBeenCalled();
    const stored = await system(() => createDecisionStore(prisma).getItem(w.actor.spaceId, row.id));
    expect(stored?.state).toBe("open");
  });
});
