import { randomUUID } from "node:crypto";
import type { OwnerAttentionItem } from "@rakazo/adapters";
import { attentionCard, briefWordsInboxOption, createDecisionStore } from "@rakazo/adapters";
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

  function services(
    w: Awaited<ReturnType<typeof world>>,
    over: {
      briefWords?: Parameters<typeof createDecisionsService>[0]["briefWords"];
      briefs?: Parameters<typeof createDecisionsService>[2]["briefs"];
    } = {},
  ) {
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
        ...(over.briefWords ? { briefWords: over.briefWords } : {}),
      },
      asOwner,
      {
        decidePlan: async () => undefined,
        decideSkill: async () => undefined,
        briefs: over.briefs ?? {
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

  async function card(
    w: Awaited<ReturnType<typeof world>>,
    attention: OwnerAttentionItem,
    directions: Array<{ id: string; letter: string; title: string }> = [],
  ) {
    const shape = attentionCard(attention, directions);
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

  // Fork (FORK.md 1.65): his typed words on a brief card are read by the platform first. When
  // they clearly choose an option it is that option (1.60 read every brief text as "change").
  it("1.65: typed 'approve' approves a brief, 'go with B' picks B, unclear words are a change", async () => {
    const w = await world();
    const calls: Array<{ kind: string; input: Record<string, unknown> }> = [];
    const briefs = {
      decide: async (_actor: Actor, input: Record<string, unknown>) =>
        void calls.push({ kind: "decide", input }),
      pick: async (_actor: Actor, input: Record<string, unknown>) =>
        void calls.push({ kind: "pick", input }),
      budget: async (_actor: Actor, input: Record<string, unknown>) =>
        void calls.push({ kind: "budget", input }),
      decideDirectionChange: async () => undefined,
    };
    // The judge's reading of each message (the mapping to the card's options is the real one).
    const readings: Record<string, Record<string, unknown>> = {
      approve: { action: "approve", quote: "approve" },
      "go with B": { action: "pick", direction: "B", quote: "go with B" },
      "stop here please": { action: "stop", quote: "stop here" },
      "if you think it is good, approve it": { action: "none", quote: "" },
      "make the audience students": { action: "none", quote: "" },
    };
    const judged: string[] = [];
    const { decisions, asOwner } = services(w, {
      briefs,
      briefWords: (item, text, options) =>
        briefWordsInboxOption(item, text, {
          ...options,
          judge: async (input) => {
            judged.push(input.message);
            return {
              answer: {
                card: "C1",
                direction: null,
                confidence: 0.95,
                reason: "",
                ...(readings[input.message] ?? { action: "none", quote: "" }),
              } as never,
              ms: 3,
            };
          },
        }),
    });
    const briefId = randomUUID();
    const briefCard = (actions: string[], title: string) =>
      attention(w, {
        key: `brief_awaiting_owner:${briefId}:${actions[0]}`,
        kind: "brief_awaiting_owner",
        refId: briefId,
        title,
        actions,
      });
    const answer = (id: string, text: string) =>
      runAsTenant(w.actor, () => decisions.inbox.answer(w.actor, { id, text }));
    const decisionOf = async (itemId: string) => {
      const store = createDecisionStore(prisma);
      const item = await system(() => store.getItem(w.actor.spaceId, itemId));
      return system(() => store.getDecision(w.actor.spaceId, item!.decisionId!));
    };

    // "approve" typed into the approval card: approved, not a change.
    const approval = await card(w, briefCard(["approve", "skip"], "Agency website"));
    expect(await answer(approval.id, "approve")).toMatchObject({
      state: "answered",
      answer: "Approve",
    });
    expect(calls.at(-1)).toEqual({ kind: "decide", input: { briefId, decision: "approve" } });
    expect(await decisionOf(approval.id)).toMatchObject({
      decidedBy: "owner",
      choice: "Approve",
      reason: 'His words: "approve"',
    });

    // Unclear, or handing the decision to the agent: a change with his words, as before.
    // Fork (FORK.md 1.66, live 1130h D1 c): the decision log names the change, not his words
    // as if they were the choice.
    for (const text of ["if you think it is good, approve it", "make the audience students"]) {
      const row = await card(w, briefCard(["approve", "skip"], `Brief ${text.length}`));
      await answer(row.id, text);
      expect(calls.at(-1)).toEqual({
        kind: "decide",
        input: { briefId, decision: "change", text },
      });
      expect(await decisionOf(row.id)).toMatchObject({
        choice: "Change the brief",
        reason: `His words: "${text}"`,
      });
    }

    // "go with B" on the directions card: direction B, not a reference.
    const directions = [
      { id: "d1", letter: "A", title: "Wordmark" },
      { id: "d2", letter: "B", title: "Monogram" },
    ];
    const pick = await card(w, briefCard(["pick"], "Logo"), directions);
    expect(await answer(pick.id, "go with B")).toMatchObject({ answer: "B: Monogram" });
    expect(calls.at(-1)).toEqual({ kind: "pick", input: { briefId, directionId: "d2" } });

    // "stop here please" on the budget card: stopped (1.60 gave it to the chat).
    const budget = await card(w, briefCard(["continue", "stop"], "Pitch deck"));
    await answer(budget.id, "stop here please");
    expect(calls.at(-1)).toEqual({ kind: "budget", input: { briefId, decision: "stop" } });
    expect(asOwner).not.toHaveBeenCalled();
    // Fork (FORK.md 1.66): the exact "approve" needed no judge.
    expect(judged).toEqual([
      "if you think it is good, approve it",
      "make the audience students",
      "go with B",
      "stop here please",
    ]);
  });

  // Fork (FORK.md 1.66, live 1130h D1): under load the judge timed out on his typed "approve"
  // and the brief got "change" (the decision row said "approve", no reason). An exact answer
  // needs no judge; any other answer the judge could not read keeps the card open.
  it("1.66: an exact answer needs no judge; a failed reading is never a change", async () => {
    const w = await world();
    const calls: Array<{ kind: string; input: Record<string, unknown> }> = [];
    const briefs = {
      decide: async (_actor: Actor, input: Record<string, unknown>) =>
        void calls.push({ kind: "decide", input }),
      pick: async (_actor: Actor, input: Record<string, unknown>) =>
        void calls.push({ kind: "pick", input }),
      budget: async (_actor: Actor, input: Record<string, unknown>) =>
        void calls.push({ kind: "budget", input }),
      decideDirectionChange: async () => undefined,
    };
    const judged: string[] = [];
    let failure: "timeout" | "error" | "off" = "timeout";
    const { decisions, asOwner } = services(w, {
      briefs,
      briefWords: (item, text, options) =>
        briefWordsInboxOption(item, text, {
          ...options,
          judge: async (input) => {
            judged.push(input.message);
            return { answer: failure, ms: 12_000 };
          },
        }),
    });
    const briefId = randomUUID();
    const briefCard = (actions: string[], title: string) =>
      attention(w, {
        key: `brief_awaiting_owner:${briefId}:${actions[0]}:${title}`,
        kind: "brief_awaiting_owner",
        refId: briefId,
        title,
        actions,
      });
    const answer = (id: string, text: string) =>
      runAsTenant(w.actor, () => decisions.inbox.answer(w.actor, { id, text }));
    const stored = (id: string) =>
      system(() => createDecisionStore(prisma).getItem(w.actor.spaceId, id));

    // The judge would time out: his exact "Approve" approves without it.
    const approval = await card(w, briefCard(["approve", "skip"], "Agency website"));
    expect(await answer(approval.id, "Approve")).toMatchObject({
      state: "answered",
      answer: "Approve",
    });
    expect(calls.at(-1)).toEqual({ kind: "decide", input: { briefId, decision: "approve" } });
    expect(judged).toEqual([]);
    const decision = await system(async () =>
      createDecisionStore(prisma).getDecision(
        w.actor.spaceId,
        (await stored(approval.id))!.decisionId!,
      ),
    );
    expect(decision).toMatchObject({ choice: "Approve", reason: 'His words: "Approve"' });

    // Words that are not exact and a judge that fails: refused, the card stays open, no change.
    for (const kind of ["timeout", "error"] as const) {
      failure = kind;
      const row = await card(w, briefCard(["approve", "skip"], `Website ${kind}`));
      const before = calls.length;
      await expect(answer(row.id, "approve it please")).rejects.toThrow(
        "could not be read just now",
      );
      expect(calls).toHaveLength(before);
      expect(await stored(row.id)).toMatchObject({ state: "open", answer: null, decisionId: null });
    }
    expect(judged).toEqual(["approve it please", "approve it please"]);

    // The same on the directions card (it would have become his "own reference"); "b" is exact.
    failure = "timeout";
    const directions = [
      { id: "d1", letter: "A", title: "A: Forest Vein" },
      { id: "d2", letter: "B", title: "B: Tea Garden Split" },
    ];
    const pick = await card(w, briefCard(["pick"], "Logo"), directions);
    // N1: the option shows the letter once.
    expect(pick.options.map((option) => option.label)).toEqual([
      "A: Forest Vein",
      "B: Tea Garden Split",
    ]);
    await expect(answer(pick.id, "the green one i think")).rejects.toThrow(
      "could not be read just now",
    );
    expect(await answer(pick.id, "b")).toMatchObject({ answer: "B: Tea Garden Split" });
    expect(calls.at(-1)).toEqual({ kind: "pick", input: { briefId, directionId: "d2" } });

    // No judge configured: his words are a change, as before 1.65 (the log says so).
    failure = "off";
    const plain = await card(w, briefCard(["approve", "skip"], "Plain"));
    await answer(plain.id, "make it shorter");
    expect(calls.at(-1)).toEqual({
      kind: "decide",
      input: { briefId, decision: "change", text: "make it shorter" },
    });
    expect(asOwner).not.toHaveBeenCalled();
  });
});
