import { randomUUID } from "node:crypto";
import type { MessageBlock } from "@rakazo/contracts";
import { NO_DECISION_FLAGS } from "@rakazo/core";
import {
  asSystem,
  createDb,
  createThreadMessageInTransaction,
  runAsSystem,
  runAsTenant,
  storedMessageBlocks,
} from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";

// Integration 1129: the quiet-backfill test counts the log lines of a pass.
const logged = vi.hoisted(() => [] as Array<{ event: string; fields: unknown }>);
vi.mock("@rakazo/logging", async (original) => {
  const actual = await original<typeof import("@rakazo/logging")>();
  const real = actual.getLogger();
  return {
    ...actual,
    getLogger: () => ({
      ...real,
      info: (event: string, fields: unknown) => void logged.push({ event, fields }),
      warn: (event: string, fields: unknown) => void logged.push({ event, fields }),
      error: (event: string, fields: unknown) => void logged.push({ event, fields }),
      debug: () => undefined,
    }),
  };
});

import type { FetchLike } from "../memory-ledger/embeddings.js";
import { createSqlLedgerStore } from "../memory-ledger/store.js";
import { ownerAttentionItems } from "../work-ledger/links.js";
import { ingestOwnerAttention } from "./attention.js";
import { decisionsConfig } from "./config.js";
import { decidePending } from "./decide.js";
import {
  answerInboxItem,
  applyDueDefaults,
  reconcileSpaceInbox,
  refreshInboxItem,
  retireInboxItem,
  trackInboxCard,
  waitingCardsOf,
} from "./inbox.js";
import { openMemoryCheckBatch } from "./memory-check.js";
import { createDecisionStore } from "./store.js";

const runtimeUrl = process.env.DATABASE_URL;
const migrationUrl = process.env.DATABASE_MIGRATION_URL;
const describePostgres =
  process.env.VERIFY_DATABASE === "1" && runtimeUrl && migrationUrl && runtimeUrl !== migrationUrl
    ? describe
    : describe.skip;

/** A judge endpoint that answers what the test hands it, and counts its calls. */
function fakeJudge(answer: () => unknown) {
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (_url, init) => {
    calls.push(init.body);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: JSON.stringify(answer()) }, finish_reason: "stop" }],
      }),
    };
  };
  return { calls, fetchImpl };
}

const env = { DECISION_JUDGE_URL: "http://judge.test/v1", DECISION_JUDGE_MODEL: "fixture" };
const config = decisionsConfig(env);
/** Every text gets the same vector, so everything is "similar" and the judge decides. */
const sameVector = Array.from({ length: 1024 }, (_, index) => (index === 0 ? 1 : 0));
const embedder = { embed: async () => sameVector };

describePostgres("decision rights and the owner's inbox under PostgreSQL (fork 1.46)", () => {
  it("decides, logs, tracks, merges, fans out, retires and defaults", async () => {
    const db = createDb(runtimeUrl!);
    const fixtures = asSystem(db.prisma);
    const organizationId = randomUUID();
    const userId = randomUUID();
    try {
      await fixtures.user.create({
        data: { id: userId, name: "Owner", email: `${userId}@rakazo.test` },
      });
      await fixtures.organization.create({
        data: { id: organizationId, slug: organizationId, name: "Inbox", createdAt: new Date() },
      });
      const space = await fixtures.space.create({
        data: { id: randomUUID(), organizationId, name: "Space" },
      });
      const other = await fixtures.space.create({
        data: { id: randomUUID(), organizationId, name: "Other" },
      });
      const chief = await fixtures.bot.create({
        data: { spaceId: space.id, userId, name: "Chief", color: "gray" },
      });
      const designer = await fixtures.bot.create({
        data: { spaceId: space.id, userId, name: "Designer", color: "gray" },
      });
      const chiefThread = await fixtures.thread.create({
        data: { spaceId: space.id, botId: chief.id, userId },
      });
      const designerThread = await fixtures.thread.create({
        data: { spaceId: space.id, botId: designer.id, userId },
      });
      const tenant = { spaceId: space.id, userId };
      const answered: Array<{ runId: string; answer: string; dismiss?: boolean }> = [];
      const woken: string[] = [];
      const inbox = {
        prisma: db.prisma,
        events: {
          answerRunInput: async (input: { runId: string; answer: string; dismiss?: boolean }) => {
            answered.push({
              runId: input.runId,
              answer: input.answer,
              ...(input.dismiss ? { dismiss: true } : {}),
            });
            return true;
          },
          notify: async () => undefined,
        },
        jobs: {
          enqueue: async (job: { payload?: unknown }) => void woken.push(JSON.stringify(job)),
        },
        embedder,
        config,
      };

      /** A run of `bot` that asked a question on a card and now waits (or has `status`). */
      const askingRun = async (
        bot: { id: string },
        thread: { id: string },
        question: string,
        options: string[],
        status = "waiting_input",
      ) =>
        runAsTenant(tenant, () =>
          db.prisma.$transaction(async (tx) => {
            const task = await tx.task.create({
              data: {
                spaceId: space.id,
                botId: bot.id,
                threadId: thread.id,
                userId,
                prompt: "work",
                status: "running",
              },
            });
            const run = await tx.run.create({
              data: {
                spaceId: space.id,
                botId: bot.id,
                threadId: thread.id,
                taskId: task.id,
                userId,
                status,
                trigger: "bot_message",
                startedAt: new Date(),
              },
            });
            const blocks: MessageBlock[] = [
              {
                kind: "ask",
                text: question,
                status: "pending",
                actions: options.map((label, index) => ({ id: `choice-${index + 1}`, label })),
              },
            ];
            const message = await createThreadMessageInTransaction(tx, {
              threadId: thread.id,
              role: "bot",
              blocks,
              botId: bot.id,
              runId: run.id,
            });
            return { runId: run.id, messageId: message.id };
          }),
        );
      const track = (
        bot: { id: string },
        thread: { id: string },
        asked: { runId: string; messageId: string },
        judge: { fetchImpl: FetchLike },
        verdict?: Parameters<typeof trackInboxCard>[1]["verdict"],
      ) =>
        runAsTenant(tenant, async () => {
          const message = await db.prisma.message.findUniqueOrThrow({
            where: { id: asked.messageId },
            select: { id: true, blocks: true },
          });
          const card = waitingCardsOf(message)[0];
          if (!card) throw new Error("no waiting card");
          return trackInboxCard(
            { ...inbox, judge: { fetchImpl: judge.fetchImpl, env } },
            {
              ...tenant,
              botId: bot.id,
              threadId: thread.id,
              runId: asked.runId,
              messageId: asked.messageId,
              card,
              verdict,
            },
          );
        });
      const askBlock = async (messageId: string) =>
        runAsTenant(tenant, async () => {
          const message = await db.prisma.message.findUniqueOrThrow({
            where: { id: messageId },
            select: { id: true, blocks: true },
          });
          return storedMessageBlocks(message).find(
            (block): block is Extract<MessageBlock, { kind: "ask" }> => block.kind === "ask",
          );
        });

      // ---- D1: the agent's own call is decided and logged; the owner's is not -------------
      const technical = fakeJudge(() => ({
        class: "technical",
        flags: {
          money: false,
          outward: false,
          account: false,
          irreversible: false,
          owner_fact: false,
        },
        covered_by: null,
        choice: "SQLite",
        reason: "simplest for a prototype",
        cost_of_delay: "low",
        blocked: "",
        confidence: 0.9,
      }));
      const decide = (judge: { fetchImpl: FetchLike }, question: string, structural = false) =>
        runAsTenant(tenant, () =>
          decidePending(
            { prisma: db.prisma, embedder, judge: { fetchImpl: judge.fetchImpl, env }, config },
            {
              ...tenant,
              botId: chief.id,
              threadId: chiefThread.id,
              runId: randomUUID(),
              pending: { source: "ask_tool", question, options: ["SQLite", "Postgres"] },
              structuralOwnerOnly: structural,
            },
          ),
        );
      const decided = await decide(technical, "SQLite or Postgres for the prototype?");
      expect(decided.action).toBe("decided");
      if (decided.action !== "decided") throw new Error("unreachable");
      expect(decided.text).toContain("Decided for the owner: SQLite, because simplest");
      expect(decided.decision).toMatchObject({
        decidedBy: "agent",
        class: "technical",
        rule: "decide_log",
        choice: "SQLite",
        alternatives: ["Postgres"],
        reversible: true,
      });
      // The platform's own class of the action beats the model's reading.
      expect((await decide(technical, "SQLite or Postgres?", true)).action).toBe("ask");
      const outward = fakeJudge(() => ({
        class: "internal",
        flags: {
          money: false,
          outward: true,
          account: false,
          irreversible: true,
          owner_fact: false,
        },
        covered_by: null,
        choice: "Send it",
        reason: "it is ready",
        cost_of_delay: "medium",
        blocked: "the proposal",
        confidence: 0.95,
      }));
      const asked = await decide(outward, "Send the proposal to the client?");
      expect(asked).toMatchObject({ action: "ask", verdict: { rule: "must_ask", basis: "flag" } });
      // No verdict (the endpoint fails): the owner is asked.
      const broken = await runAsTenant(tenant, () =>
        decidePending(
          {
            prisma: db.prisma,
            embedder,
            judge: {
              fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }),
              env,
            },
            config,
          },
          {
            ...tenant,
            botId: chief.id,
            threadId: chiefThread.id,
            runId: randomUUID(),
            pending: { source: "ask_tool", question: "Anything?" },
          },
        ),
      );
      expect(broken).toMatchObject({ action: "ask", verdict: { basis: "judge_error" } });
      const store = createDecisionStore(db.prisma);
      const log = await runAsTenant(tenant, () =>
        store.listDecisions(space.id, { filter: "for_you" }),
      );
      expect(log).toHaveLength(1);
      // The earlier decision is retrieved for the next similar question (not an always-on block).
      await decide(technical, "Which database for the second prototype?");
      const second = JSON.parse(JSON.parse(technical.calls.at(-1) ?? "{}").messages[1].content);
      expect(second.earlier_decisions[0]).toMatchObject({ choice: "SQLite", by: "agent" });

      // ---- D3: the same question from two runs is one item; one answer reaches both --------
      const same = fakeJudge(() => ({ same: [] }));
      const first = await askingRun(chief, chiefThread, "Which logo do you pick?", ["A", "B"]);
      const item1 = await track(chief, chiefThread, first, same, {
        rule: "must_ask",
        class: "brand_taste",
        basis: "policy",
        decided: false,
        choice: "A",
        reason: "",
        flags: NO_DECISION_FLAGS,
        coveredBy: null,
        costOfDelay: "high",
        blocked: "the header",
        confidence: 0.9,
        deadlineHours: null,
        reversible: false,
      });
      expect(item1.outcome).toBe("created");
      expect(item1.item).toMatchObject({
        kind: "ask",
        rule: "must_ask",
        costOfDelay: "high",
        blocked: "the header",
        recommended: "choice-1",
      });
      expect(same.calls).toHaveLength(0);
      // Tracking the same card twice changes nothing.
      expect((await track(chief, chiefThread, first, same)).outcome).toBe("known");
      // Fork (FORK.md 1.58): across agents the judge names the one subject both ask about.
      const merging = fakeJudge(() => ({
        same: [{ id: item1.item.id, same: true, subject: "the logo pick", confidence: 0.95 }],
      }));
      const twin = await askingRun(designer, designerThread, "Pick the logo: which one?", [
        "B",
        "A",
      ]);
      const merged = await track(designer, designerThread, twin, merging);
      expect(merged.outcome).toBe("merged");
      expect(merged.item.id).toBe(item1.item.id);
      expect(merged.item.askers).toHaveLength(2);
      // Unsure (or no judge): a separate item. A wrong merge would hide a question.
      const unsure = fakeJudge(() => ({
        same: [{ id: item1.item.id, same: true, confidence: 0.4 }],
      }));
      const third = await askingRun(chief, chiefThread, "Which colour ships?", ["Navy", "Green"]);
      const separate = await track(chief, chiefThread, third, unsure);
      expect(separate.outcome).toBe("created");
      expect(await runAsTenant(tenant, () => store.countOpen(space.id))).toBe(2);

      const done = await runAsTenant(tenant, () =>
        answerInboxItem(
          { ...inbox, judge: { fetchImpl: same.fetchImpl, env } },
          { ...tenant, id: item1.item.id, optionId: "choice-1", via: "web" },
        ),
      );
      expect(done.reached).toBe(2);
      expect(done.item).toMatchObject({ state: "answered", answer: "A" });
      // Each asker's own option id for the label "A": choice-1 on the first card, choice-2 on the twin.
      expect(answered).toEqual([
        { runId: first.runId, answer: "choice-1" },
        { runId: twin.runId, answer: "choice-2" },
      ]);
      expect(woken).toHaveLength(2);
      expect(done.decision).toMatchObject({
        decidedBy: "owner",
        choice: "A",
        inboxItemId: item1.item.id,
      });
      await expect(
        runAsTenant(tenant, () =>
          answerInboxItem(inbox, {
            ...tenant,
            id: item1.item.id,
            optionId: "choice-2",
            via: "web",
          }),
        ),
      ).rejects.toThrow(/already closed/);

      // ---- A3: a card whose run ended is retired, and the card says so ---------------------
      await fixtures.run.update({ where: { id: third.runId }, data: { status: "cancelled" } });
      const refreshed = await runAsTenant(tenant, () => refreshInboxItem(inbox, separate.item));
      expect(refreshed).toMatchObject({ state: "retired" });
      expect(await askBlock(third.messageId)).toMatchObject({
        status: "answered",
        retired: true,
        answer: expect.stringContaining("ended"),
      });
      // With the switch off the card is left as it was.
      const stale = await askingRun(chief, chiefThread, "Old question?", ["Yes", "No"]);
      await fixtures.run.update({ where: { id: stale.runId }, data: { status: "cancelled" } });
      const staleItem = await track(chief, chiefThread, stale, same);
      const kept = await runAsTenant(tenant, () =>
        refreshInboxItem({ ...inbox, config: { ...config, inboxRetire: false } }, staleItem.item),
      );
      expect(kept.state).toBe("open");
      expect((await askBlock(stale.messageId))?.status).toBe("pending");
      // The owner closes it himself: the card shows his reason.
      const closed = await runAsTenant(tenant, () =>
        retireInboxItem(inbox, { item: kept, reason: "Not needed any more.", basis: "owner" }),
      );
      expect(closed.state).toBe("retired");
      expect(await askBlock(stale.messageId)).toMatchObject({
        retired: true,
        answer: "Not needed any more.",
      });

      // ---- a scan finds cards nobody tracked; one answered in the chat closes its item -----
      const untracked = await askingRun(chief, chiefThread, "Start with which page?", [
        "Home",
        "About",
      ]);
      const afterScan = await runAsTenant(tenant, () =>
        reconcileSpaceInbox({ ...inbox, judge: { fetchImpl: same.fetchImpl, env } }, tenant),
      );
      const found = afterScan.find((item) => item.askers[0]?.messageId === untracked.messageId);
      expect(found).toMatchObject({ state: "open", rule: "must_ask", kind: "ask" });
      await runAsTenant(tenant, async () => {
        const message = await db.prisma.message.findUniqueOrThrow({
          where: { id: untracked.messageId },
          select: { blocks: true },
        });
        const blocks = (message.blocks as unknown as MessageBlock[]).map((block) =>
          block.kind === "ask"
            ? { ...block, status: "answered" as const, answer: "choice-2" }
            : block,
        );
        await db.prisma.message.update({
          where: { id: untracked.messageId },
          data: { blocks: blocks as never },
        });
        await db.prisma.run.update({ where: { id: untracked.runId }, data: { status: "queued" } });
      });
      const before = answered.length;
      const afterChat = await runAsTenant(tenant, () => refreshInboxItem(inbox, found!));
      expect(afterChat).toMatchObject({ state: "answered", answer: "About", answeredVia: "chat" });
      // The card already held the answer: nothing is sent to its run a second time.
      expect(answered).toHaveLength(before);

      // ---- a proposal takes its default at the deadline; a must-ask never does ---------------
      const proposal = await askingRun(chief, chiefThread, "Which internal template?", [
        "Plain",
        "Fancy",
      ]);
      const proposed = await track(chief, chiefThread, proposal, same, {
        rule: "propose_default",
        class: "brand_taste",
        basis: "policy",
        decided: false,
        choice: "Plain",
        reason: "",
        flags: NO_DECISION_FLAGS,
        coveredBy: null,
        costOfDelay: "low",
        blocked: "",
        confidence: 0.9,
        deadlineHours: 12,
        reversible: true,
      });
      expect(proposed.item.deadlineAt).not.toBeNull();
      const mustAsk = await askingRun(chief, chiefThread, "Send the invoice?", ["Send", "Hold"]);
      const waiting = await track(chief, chiefThread, mustAsk, same);
      await fixtures.$executeRawUnsafe(
        `UPDATE "owner_inbox_items" SET "deadlineAt" = now() - interval '1 minute' WHERE "id" IN ($1, $2)`,
        proposed.item.id,
        waiting.item.id,
      );
      const applied = await runAsSystem("test: due defaults", () => applyDueDefaults(inbox));
      expect(applied).toBe(1);
      const defaulted = await runAsTenant(tenant, () => store.getItem(space.id, proposed.item.id));
      expect(defaulted).toMatchObject({
        state: "defaulted",
        answer: "Plain",
        answeredVia: "default",
      });
      expect(answered.at(-1)).toEqual({ runId: proposal.runId, answer: "choice-1" });
      const byDefault = await runAsTenant(tenant, () =>
        store.getDecision(space.id, defaulted?.decisionId ?? ""),
      );
      expect(byDefault).toMatchObject({ decidedBy: "default_on_timeout", reversible: true });
      const still = await runAsTenant(tenant, () => store.getItem(space.id, waiting.item.id));
      expect(still).toMatchObject({ state: "open", deadlineAt: null });

      // ---- D4: the memory check is one batched item a day, answered into the ledger -------
      const ledger = createSqlLedgerStore(db.prisma);
      const noted = async (text: string) =>
        runAsTenant(tenant, async () => {
          const fact = await ledger.insertFact({
            spaceId: space.id,
            area: "work",
            subject: null,
            text,
            quote: text,
            origin: "inferred",
            status: "tentative",
            confidence: 0.5,
            mentions: 1,
            sourceMessageIds: [],
            entities: [],
            sourceThreadId: chiefThread.id,
            sourceRunId: null,
            writtenByBotId: chief.id,
            writtenByBotName: "Chief",
            userId,
            validFrom: new Date(),
            validTo: null,
            supersedesId: null,
          });
          // What the writer does in inbox mode: wanting an answer, with no card.
          await ledger.updateFact(space.id, fact.id, {
            askedAt: new Date(),
            askedThreadId: chiefThread.id,
            askedMessageId: null,
          });
          return fact.id;
        });
      const factA = await noted("The owner's workday starts at 10.");
      const factB = await noted("The owner prefers short reports.");
      const batch = await runAsTenant(tenant, () =>
        openMemoryCheckBatch({ prisma: db.prisma, config }, tenant, "2027-02-04"),
      );
      expect(batch).toMatchObject({ kind: "memory", title: "Memory check: 2 notes" });
      expect(batch?.detail).toContain("workday starts at 10");
      // One a day, and none while one is open.
      await noted("The owner lives in Lisbon.");
      expect(
        await runAsTenant(tenant, () =>
          openMemoryCheckBatch({ prisma: db.prisma, config }, tenant, "2027-02-04"),
        ),
      ).toBeUndefined();
      expect(
        await runAsTenant(tenant, () =>
          openMemoryCheckBatch({ prisma: db.prisma, config }, tenant, "2027-02-05"),
        ),
      ).toBeUndefined();
      // An answer that answers nothing is refused and leaves the item open.
      await expect(
        runAsTenant(tenant, () =>
          answerInboxItem(inbox, { ...tenant, id: batch!.id, text: "hmm", via: "web" }),
        ),
      ).rejects.toThrow(/1 yes, 2 no/);
      const order = batch!.askers.map((asker) => asker.refId);
      await runAsTenant(tenant, () =>
        answerInboxItem(inbox, { ...tenant, id: batch!.id, text: "1 yes", via: "web" }),
      );
      const [first1, second1] = await runAsTenant(tenant, () =>
        ledger.getFacts(space.id, [order[0]!, order[1]!]),
      ).then((facts) => order.map((id) => facts.find((fact) => fact.id === id)!));
      expect([factA, factB]).toContain(first1!.id);
      expect(first1).toMatchObject({ status: "confirmed" });
      // The one he skipped waits for the next batch.
      expect(second1).toMatchObject({ status: "tentative", askedMessageId: null });
      const next = await runAsTenant(tenant, () =>
        openMemoryCheckBatch({ prisma: db.prisma, config }, tenant, "2027-02-06"),
      );
      expect(next?.askers).toHaveLength(2);
      await runAsTenant(tenant, () =>
        answerInboxItem(inbox, { ...tenant, id: next!.id, optionId: "all-no", via: "web" }),
      );
      expect(
        (await runAsTenant(tenant, () => ledger.getFacts(space.id, [second1!.id])))[0],
      ).toMatchObject({ status: "retracted" });
      // In chat mode nothing is batched.
      expect(
        await runAsTenant(tenant, () =>
          openMemoryCheckBatch(
            { prisma: db.prisma, config: { ...config, memoryCheckMode: "chat" } },
            tenant,
            "2027-02-07",
          ),
        ),
      ).toBeUndefined();

      // ---- policy: stored per Space, defaults elsewhere --------------------------------------
      await runAsTenant(tenant, () =>
        store.setPolicyRow(space.id, "technical", { rule: "decide_notify", note: "tell me" }),
      );
      expect((await runAsTenant(tenant, () => store.policy(space.id))).technical).toEqual({
        rule: "decide_notify",
        note: "tell me",
      });
      await runAsTenant(tenant, () => store.setPolicyRow(space.id, "technical", null));
      expect((await runAsTenant(tenant, () => store.policy(space.id))).technical.rule).toBe(
        "decide_log",
      );

      // ---- reverse, and row security ---------------------------------------------------------
      const reversed = await runAsTenant(tenant, () =>
        store.markReversed(space.id, decided.decision.id, {
          note: "Use Postgres",
          standingKey: "decided-x",
        }),
      );
      expect(reversed).toMatchObject({ status: "reversed", reversalNote: "Use Postgres" });
      expect(
        await runAsTenant(tenant, () => store.markReversed(space.id, decided.decision.id, {})),
      ).toBeUndefined();
      const outsider = { spaceId: other.id, userId };
      expect(await runAsTenant(outsider, () => store.listDecisions(space.id))).toEqual([]);
      expect(
        await runAsTenant(outsider, () => store.listItems(space.id, { state: "all" })),
      ).toEqual([]);
      expect(
        await runAsTenant(outsider, () => store.getItem(space.id, item1.item.id)),
      ).toBeUndefined();
      expect((await runAsTenant(outsider, () => store.policy(space.id))).technical.rule).toBe(
        "decide_log",
      );
    } finally {
      await fixtures.space.deleteMany({ where: { organizationId } }).catch(() => undefined);
      await fixtures.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await fixtures.user.delete({ where: { id: userId } }).catch(() => undefined);
      await db.prisma.$disconnect();
    }
  }, 120_000);

  // Integration 1129 (FORK.md 1.51): a first start and every backfill are quiet.
  it("the first scan of a Space and the attention ingest say nothing per item: one summary line, at most one digest entry", async () => {
    const db = createDb(runtimeUrl!);
    const fixtures = asSystem(db.prisma);
    const organizationId = randomUUID();
    const userId = randomUUID();
    try {
      await fixtures.user.create({
        data: { id: userId, name: "Owner", email: `${userId}@rakazo.test` },
      });
      await fixtures.organization.create({
        data: { id: organizationId, slug: organizationId, name: "Quiet", createdAt: new Date() },
      });
      const space = await fixtures.space.create({
        data: { id: randomUUID(), organizationId, name: "Space" },
      });
      const bot = await fixtures.bot.create({
        data: { spaceId: space.id, userId, name: "Chief", color: "gray" },
      });
      const thread = await fixtures.thread.create({
        data: { spaceId: space.id, botId: bot.id, userId },
      });
      const tenant = { spaceId: space.id, userId };
      const realtime: number[] = [];
      const judgeCalls: string[] = [];
      const inbox = {
        prisma: db.prisma,
        events: {
          answerRunInput: async () => true,
          notify: async (_thread: string, seq: number) => void realtime.push(seq),
        },
        jobs: { enqueue: async () => undefined },
        embedder,
        config: decisionsConfig({}),
        judge: {
          fetchImpl: (async (_url: string, init: { body: string }) => {
            judgeCalls.push(init.body);
            return { ok: false, status: 500, json: async () => ({}) };
          }) as FetchLike,
          env,
        },
      };
      /** A question card of some days ago; its run waits still, or ended long since. */
      const card = (question: string, status: string, daysAgo: number) =>
        runAsTenant(tenant, () =>
          db.prisma.$transaction(async (tx) => {
            const task = await tx.task.create({
              data: {
                spaceId: space.id,
                botId: bot.id,
                threadId: thread.id,
                userId,
                prompt: "work",
                status: "running",
              },
            });
            const run = await tx.run.create({
              data: {
                spaceId: space.id,
                botId: bot.id,
                threadId: thread.id,
                taskId: task.id,
                userId,
                status,
                trigger: "bot_message",
                startedAt: new Date(),
              },
            });
            const message = await createThreadMessageInTransaction(tx, {
              threadId: thread.id,
              role: "bot",
              botId: bot.id,
              runId: run.id,
              blocks: [
                {
                  kind: "ask",
                  text: question,
                  status: "pending",
                  actions: [
                    { id: "choice-1", label: "Yes" },
                    { id: "choice-2", label: "No" },
                  ],
                },
              ],
            });
            await tx.message.update({
              where: { id: message.id },
              data: { createdAt: new Date(Date.now() - daysAgo * 86_400_000) },
            });
            return message.id;
          }),
        );
      const store = createDecisionStore(db.prisma);
      const count = (event: string) => logged.filter((line) => line.event === event).length;
      const messages = () =>
        runAsTenant(tenant, () => db.prisma.message.count({ where: { threadId: thread.id } }));
      const digest = () => runAsTenant(tenant, () => store.pendingDigestEntries(space.id));

      // ---- the first scan: five old cards of ended runs, one that still waits, one too old ----
      for (let index = 0; index < 5; index += 1)
        await card(`Old question ${index + 1}?`, "completed", index + 1);
      await card("Still waiting?", "waiting_input", 2);
      await card("Before the backfill window?", "completed", 30);
      const before = await messages();
      logged.length = 0;
      const open = await runAsTenant(tenant, () => reconcileSpaceInbox(inbox, tenant));
      expect(open.map((item) => item.question)).toEqual(["Still waiting?"]);
      const all = await runAsTenant(tenant, () => store.listItems(space.id, { state: "all" }));
      expect(all.filter((item) => item.state === "retired")).toHaveLength(5);
      // One summary line; no line per item.
      expect(count("inbox.backfill")).toBe(1);
      expect(logged.find((line) => line.event === "inbox.backfill")?.fields).toMatchObject({
        "inbox.found": 6,
        "inbox.retired": 5,
        "inbox.open": 1,
        "inbox.days": 14,
      });
      for (const event of ["inbox.created", "inbox.retired", "inbox.answered", "inbox.merged"])
        expect(count(event)).toBe(0);
      // No chat line per item (the old cards are closed where they stand), nothing for the
      // digest, and no model was asked about old cards.
      expect(await messages()).toBe(before);
      expect(await digest()).toEqual([]);
      expect(judgeCalls).toEqual([]);
      // The retired cards say so in place.
      expect(realtime).toHaveLength(5);

      // ---- after the backfill a new card is an ordinary event again -------------------------
      logged.length = 0;
      await card("A new question?", "waiting_input", 0);
      await runAsTenant(tenant, () => reconcileSpaceInbox(inbox, tenant));
      expect(count("inbox.backfill")).toBe(0);
      expect(count("inbox.created")).toBe(1);

      // ---- the attention ingest: four pieces of stalled work, as after a work backfill -------
      const stalledAt = new Date(Date.now() - 3_600_000);
      const work = await runAsTenant(tenant, () =>
        Promise.all(
          ["One", "Two", "Three", "Four"].map((title) =>
            db.prisma.workItem.create({
              data: {
                spaceId: space.id,
                userId,
                threadId: thread.id,
                ownerBotId: bot.id,
                title: `Stalled ${title}`,
                state: "stalled",
                stateReason: "nobody moved it",
                stalledAt,
                sourceKind: "backfill",
              },
            }),
          ),
        ),
      );
      logged.length = 0;
      const ingest = () =>
        runAsTenant(tenant, async () =>
          ingestOwnerAttention(inbox, space.id, await ownerAttentionItems(db.prisma, tenant)),
        );
      expect(await ingest()).toMatchObject({ created: 4, closed: 0 });
      expect(count("inbox.attention_ingested")).toBe(1);
      expect(count("inbox.created")).toBe(0);
      expect(await messages()).toBe(before + 1);
      const entries = await digest();
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ kind: "waiting", title: "4 things waiting on you" });
      const items = (
        await runAsTenant(tenant, () => store.listItems(space.id, { state: "open" }))
      ).filter((item) => item.kind === "work");
      expect(items).toHaveLength(4);
      expect(items[0]).toMatchObject({
        blockKind: "stalled_work",
        rule: "must_ask",
        options: [
          { id: "reopen", label: "Send it to the agent again" },
          { id: "done", label: "It is done" },
          { id: "drop", label: "Drop it" },
        ],
      });
      expect(items.map((item) => item.workItemId).sort()).toEqual(work.map((row) => row.id).sort());
      // The work item names its inbox item.
      const linked = await runAsTenant(tenant, () =>
        db.prisma.workItem.findUniqueOrThrow({ where: { id: work[0]!.id } }),
      );
      expect(items.map((item) => item.id)).toContain(linked.inboxItemId);
      // A second pass makes nothing and says nothing.
      logged.length = 0;
      expect(await ingest()).toMatchObject({ created: 0, closed: 0, open: 4 });
      expect(logged.filter((line) => line.event.startsWith("inbox."))).toEqual([]);
      expect(await digest()).toHaveLength(1);
      // Work that moved on closes its item; an item he answered is not raised again.
      await runAsTenant(tenant, () =>
        db.prisma.workItem.update({
          where: { id: work[0]!.id },
          data: { state: "working", stalledAt: null },
        }),
      );
      // Fork (FORK.md 1.54): closed with the work's change itself (the trigger), before any pass.
      expect(
        (await runAsTenant(tenant, () => store.getItem(space.id, linked.inboxItemId!)))?.state,
      ).toBe("retired");
      expect(await ingest()).toMatchObject({ created: 0, closed: 0, open: 3 });
      // The cards' refresh leaves the attention items alone (they have no card to follow).
      await runAsTenant(tenant, () => reconcileSpaceInbox(inbox, tenant));
      expect(
        (await runAsTenant(tenant, () => store.listItems(space.id, { state: "open" }))).filter(
          (item) => item.kind === "work",
        ),
      ).toHaveLength(3);
      // Without the API's hook an answer cannot be applied: the item stays open, nothing is lost.
      const target = items.find((item) => item.workItemId === work[1]!.id)!;
      await expect(
        runAsTenant(tenant, () =>
          answerInboxItem(inbox, { ...tenant, id: target.id, optionId: "done", via: "web" }),
        ),
      ).rejects.toThrow("could not be applied");
      expect((await runAsTenant(tenant, () => store.getItem(space.id, target.id)))?.state).toBe(
        "open",
      );
      // With it, one tap is the work ledger's own action.
      const acted: string[] = [];
      const done = await runAsTenant(tenant, () =>
        answerInboxItem(inbox, {
          ...tenant,
          id: target.id,
          optionId: "done",
          via: "web",
          hooks: {
            attention: async (asker, item, answer) => {
              acted.push(`${item.blockKind}:${asker.targetId}:${answer.optionId}`);
              return true;
            },
          },
        }),
      );
      expect(acted).toEqual([`stalled_work:${work[1]!.id}:done`]);
      expect(done.item).toMatchObject({ state: "answered", answer: "It is done" });
      expect(done.decision).toMatchObject({ decidedBy: "owner", workItemId: work[1]!.id });
    } finally {
      await fixtures.space.deleteMany({ where: { organizationId } }).catch(() => undefined);
      await fixtures.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await fixtures.user.delete({ where: { id: userId } }).catch(() => undefined);
      await db.prisma.$disconnect();
    }
  }, 120_000);
});
