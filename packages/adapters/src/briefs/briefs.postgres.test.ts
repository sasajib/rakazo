import { randomUUID } from "node:crypto";
import type { MessageBlock } from "@rakazo/contracts";
import type { GateJudgeAnswer, JudgeFailure, PivotJudgeAnswer } from "@rakazo/core";
import {
  asSystem,
  createDb,
  createThreadMessageInTransaction,
  runAsTenant,
  storedMessageBlocks,
} from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { decideScopeOnce, resetMessageRules, withMessageRule } from "../memory/message-rule.js";
import type { BriefRun, StandingAccess } from "./briefs.js";
import {
  applyBriefDecision,
  BRIEF_DIRECTIONS_PENDING_NOTE,
  BRIEF_PENDING_NOTE,
  BRIEF_WAITS_OWNER_BUILD_NOTE,
  briefContextForDecision,
  briefContract,
  briefDecisionMessage,
  briefGateForHandoff,
  briefInstruction,
  briefPromptState,
  briefToolHold,
  decideBriefBudget,
  OWNER_BRIEF_REQUIRED_NOTE,
  OWNER_ONLY_BRIEF_ERROR,
  pickBriefDirection,
  recordBriefRun,
  resetBriefHoldCache,
  resetLateBriefGates,
  SELF_BRIEF_FIRST_NOTE,
  sendLateScopeLine,
  settleBriefGateAtTurnEnd,
  supersedeBrief,
  withBriefAttached,
  writeBrief,
} from "./briefs.js";
import { briefConfig } from "./config.js";
import { decideDirectionChange, detectDirectionChange } from "./pivot.js";
import { createBriefStore } from "./store.js";

const runtimeUrl = process.env.DATABASE_URL;
const migrationUrl = process.env.DATABASE_MIGRATION_URL;
const describePostgres =
  process.env.VERIFY_DATABASE === "1" && runtimeUrl && migrationUrl && runtimeUrl !== migrationUrl
    ? describe
    : describe.skip;

const answer = (over: Partial<GateJudgeAnswer> = {}): GateJudgeAnswer => ({
  isWork: true,
  effort: "small",
  taste: "none",
  outward: false,
  coveredBy: null,
  confidence: 0.9,
  reason: "",
  ...over,
});
const SMALL = answer();
const MEDIUM = answer({ effort: "medium" });
const LARGE_TASTE = answer({ effort: "large", taste: "high", outward: true });

/** STANDING.md kept in the test: content and revision. */
function standingDoc(content: string): StandingAccess & { content: string; revision: number } {
  const doc = {
    content,
    revision: 1,
    async read() {
      return { content: doc.content, revision: doc.revision };
    },
    async commit(next: string, expected: number) {
      if (expected !== doc.revision) throw new Error("revision conflict");
      doc.content = next;
      doc.revision += 1;
    },
  };
  return doc;
}

async function world(name: string) {
  const db = createDb(runtimeUrl!);
  const fixtures = asSystem(db.prisma);
  const organizationId = randomUUID();
  const userId = randomUUID();
  await fixtures.user.create({
    data: { id: userId, name: "Owner", email: `${userId}@rakazo.test` },
  });
  await fixtures.organization.create({
    data: { id: organizationId, slug: organizationId, name, createdAt: new Date() },
  });
  const space = await fixtures.space.create({
    data: { id: randomUUID(), organizationId, name: "Space" },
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
  const notified: number[] = [];
  const deps = {
    prisma: db.prisma,
    events: { notify: async (_thread: string, seq: number) => void notified.push(seq) },
  };
  /** A message of the owner (or a card tap, with its nonce) and the run it starts. */
  const turn = async (
    text: string,
    options: {
      nonce?: string;
      trigger?: string;
      bot?: { id: string };
      thread?: { id: string };
      role?: "user" | "bot";
      minutesAgo?: number;
      status?: string;
    } = {},
  ): Promise<BriefRun> =>
    db.prisma.$transaction(async (tx) => {
      const bot = options.bot ?? chief;
      const thread = options.thread ?? chiefThread;
      const message = await createThreadMessageInTransaction(tx, {
        threadId: thread.id,
        role: options.role ?? "user",
        ...(options.role === "bot" ? { botId: bot.id } : {}),
        blocks: [{ kind: "text", text }],
        ...(options.nonce ? { clientNonce: options.nonce } : {}),
      });
      const task = await tx.task.create({
        data: {
          spaceId: space.id,
          botId: bot.id,
          threadId: thread.id,
          userId,
          prompt: text,
          status: "running",
        },
      });
      const startedAt = new Date(Date.now() - (options.minutesAgo ?? 0) * 60_000);
      const run = await tx.run.create({
        data: {
          spaceId: space.id,
          botId: bot.id,
          threadId: thread.id,
          taskId: task.id,
          userId,
          status: options.status ?? "running",
          trigger: options.trigger ?? "user",
          sourceMessageId: message.id,
          startedAt,
        },
      });
      return {
        id: run.id,
        spaceId: space.id,
        threadId: thread.id,
        botId: bot.id,
        userId,
        trigger: options.trigger ?? "user",
        sourceMessageId: message.id,
      };
    });
  const cards = async <K extends "brief" | "direction_change">(
    kind: K,
    threadId = chiefThread.id,
  ) => {
    const rows = await db.prisma.message.findMany({
      where: { threadId, role: "bot" },
      orderBy: { seq: "asc" },
      select: { id: true, blocks: true },
    });
    return rows.flatMap((row) =>
      storedMessageBlocks(row).filter(
        (block): block is Extract<MessageBlock, { kind: K }> => block.kind === kind,
      ),
    );
  };
  const cleanup = async () => {
    await fixtures.space.deleteMany({ where: { organizationId } }).catch(() => undefined);
    await fixtures.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
    await fixtures.user.delete({ where: { id: userId } }).catch(() => undefined);
    await db.prisma.$disconnect();
  };
  return {
    db,
    fixtures,
    organizationId,
    userId,
    space,
    chief,
    designer,
    chiefThread,
    designerThread,
    deps,
    notified,
    turn,
    cards,
    cleanup,
    actor: { spaceId: space.id, userId },
  };
}

/** Appends one line to an agent's own list kept in the test (what standing_set would write). */
async function writeOwn(
  own: Map<string, StandingAccess & { content: string; revision: number }>,
  botId: string,
  line: string,
) {
  if (!own.has(botId)) own.set(botId, standingDoc(""));
  const doc = own.get(botId)!;
  const base = doc.content || "# Standing orders\n";
  await doc.commit(`${base}\n- ${line}\n`.replace(/\n\n+-/g, "\n\n-"), doc.revision);
}

/** The Space STANDING.md revisions a run's removal of `no-sunday-messages` leaves in the DB. */
async function recordRemovalRevision(
  w: Awaited<ReturnType<typeof world>>,
  run: BriefRun,
  before: string,
) {
  const after = before
    .split("\n")
    .filter((line) => !line.includes("no-sunday-messages"))
    .join("\n");
  const document = await w.db.prisma.memoryDocument.create({
    data: {
      spaceId: w.space.id,
      userId: w.userId,
      scope: "user",
      path: "STANDING.md",
      content: after,
      revision: 2,
    },
  });
  await w.db.prisma.memoryRevision.create({
    data: { documentId: document.id, revision: 1, content: before },
  });
  await w.db.prisma.memoryRevision.create({
    data: { documentId: document.id, revision: 2, content: after, sourceRunId: run.id },
  });
}

const judgeOf =
  (...answers: Array<GateJudgeAnswer | JudgeFailure>) =>
  async () => ({ answer: answers.shift() ?? ("error" as const), ms: 7, model: "test" });

const BRIEF_ARGS = {
  title: "Agency website",
  goal: "A site that wins small-business clients for the agency.",
  audience: "Founders of small businesses",
  must_have: ["Hero with one headline", "Services", "Contact"],
  must_not: ["Stock-photo look"],
  references: ["https://example.com/a-site-he-likes"],
  done_when: ["Home, Services and Contact exist", "Headline approved", "Works on a phone"],
  budget: { runs: 6, minutes: 90 },
  questions: [
    {
      question: "How do we position ourselves?",
      recommended: "AI-native software agency",
      options: ["AI-native software agency", "Full-service digital agency"],
    },
    { question: "A site you like the look of?", recommended: "Clean, like linear.app" },
  ],
};

describePostgres("brief lock under PostgreSQL (fork 1.49)", () => {
  it("gate, owner's brief card, directions first, pick, production carries the brief, reuse", async () => {
    const w = await world("Briefs");
    // These tests read the verdict from the prompt state: the first model call waits for it.
    const config = briefConfig({ BRIEF_GATE_FIRST_CALL_WAIT_MS: "30000" });
    try {
      await runAsTenant(w.actor, async () => {
        const store = createBriefStore(w.db.prisma);
        const owner = { ownerStartedRun: true, botName: "Chief", config };

        // (a) A small request: no judge verdict reaches the prompt, nothing is refused.
        const small = await w.turn("fix the typo in the footer");
        const smallState = await briefPromptState(w.deps, small, {
          ...owner,
          gateJudge: judgeOf(SMALL),
        });
        expect(smallState?.gate).toMatchObject({ verdict: "none", basis: "judge" });
        expect(briefInstruction(smallState)).toBeUndefined();
        expect(
          await briefGateForHandoff(w.deps, small, { ownerStartedRun: true, text: "x", config }),
        ).toEqual({});
        expect(await w.cards("brief")).toHaveLength(0);
        // A resumed run reads its stored verdict: the judge is not asked twice.
        const again = await briefPromptState(w.deps, small, {
          ...owner,
          gateJudge: async () => {
            throw new Error("judged twice");
          },
        });
        expect(again?.gate?.verdict).toBe("none");

        // (b) A large taste-bound request: the owner's brief, before anything is built.
        const big = await w.turn("design the website for our agency");
        const bigState = await briefPromptState(w.deps, big, {
          ...owner,
          gateJudge: judgeOf(LARGE_TASTE),
        });
        expect(bigState?.gate).toMatchObject({ verdict: "owner_brief", soft: false });
        expect(briefInstruction(bigState)).toContain("Do NOT start building");
        // Live 1129d (D8): a verdict known at the start holds the producing tools as well.
        expect(
          await briefToolHold(w.deps, big, "write_file", { consequential: false }, config),
        ).toContain("Do NOT start building");
        expect(
          (await briefGateForHandoff(w.deps, big, { ownerStartedRun: true, text: "x", config }))
            .refused,
        ).toBe(OWNER_BRIEF_REQUIRED_NOTE);
        // A result or a status to another agent is never held.
        expect(
          await briefGateForHandoff(w.deps, big, {
            ownerStartedRun: true,
            intent: "result",
            text: "x",
            config,
          }),
        ).toEqual({});
        expect(
          await writeBrief(w.deps, big, { title: "x" }, { ownerStartedRun: true, config }),
        ).toEqual({ error: "goal is required: one sentence, what and why" });
        const written = await writeBrief(w.deps, big, BRIEF_ARGS, {
          ownerStartedRun: true,
          config,
        });
        expect(written).toMatchObject({ ok: true, status: "pending" });
        const briefId = String(written.briefId);
        const card = (await w.cards("brief")).at(-1)!;
        expect(card).toMatchObject({
          view: "brief",
          status: "pending",
          briefState: "draft",
          title: "Agency website",
        });
        expect(card.questions).toHaveLength(2);
        expect(card.questions[0]).toMatchObject({ recommended: "AI-native software agency" });
        expect(card.spoken).toContain("Shall I go ahead?");
        // While it waits nothing is handed on, and the agent may not approve it for him.
        expect(
          (await briefGateForHandoff(w.deps, big, { ownerStartedRun: true, text: "x", config }))
            .refused,
        ).toBe(BRIEF_PENDING_NOTE);
        expect(
          await writeBrief(
            w.deps,
            big,
            { id: briefId, owner_reply: "approve" },
            { ownerStartedRun: true, config },
          ),
        ).toMatchObject({ error: OWNER_ONLY_BRIEF_ERROR });
        // FORK.md 1.62 (live 1130c N2): a pick on a brief with no directions, or a pick and a
        // reply at once, settles nothing and says so: an error, never ok, so the agent asks him.
        for (const call of [
          { id: briefId, owner_pick: "Approve" },
          { id: briefId, owner_pick: "Approve", owner_reply: "Approved, go ahead" },
        ]) {
          const refused = await writeBrief(w.deps, big, call, { ownerStartedRun: true, config });
          expect(refused.ok).toBeUndefined();
          expect(String(refused.error)).toContain("Only the owner can approve");
          expect(String(refused.error)).toContain("nothing was approved");
        }
        expect((await store.get(briefId))!.state).toBe("draft");
        expect(
          (
            await writeBrief(
              w.deps,
              big,
              { id: briefId, directions: [{ title: "a", summary: "b" }] },
              { ownerStartedRun: true, config },
            )
          ).error,
        ).toContain("waits for the owner's approval");

        // (c) He answers one taste question differently and approves on the card.
        const row = (await store.get(briefId))!;
        const decided = await applyBriefDecision(w.deps, row, "approve", "click", {
          answers: [{ id: "q2", answer: "Like stripe.com" }],
        });
        expect(decided.changed).toBe(true);
        expect(decided.row).toMatchObject({ state: "locked_by_owner", stage: "options" });
        expect(decided.row.questions.map((q) => q.answer)).toEqual([
          "AI-native software agency",
          "Like stripe.com",
        ]);
        expect((await w.cards("brief")).at(-1)).toMatchObject({ status: "approved" });
        // A second tap changes nothing.
        expect((await applyBriefDecision(w.deps, decided.row, "skip", "click")).changed).toBe(
          false,
        );

        // (d) His approval is his message: the run it starts works under the brief, directions first.
        const go = await w.turn(briefDecisionMessage(decided.row, "approve"), {
          nonce: `brief:${briefId}:approve:1`,
        });
        const goState = await briefPromptState(w.deps, go, {
          ...owner,
          gateJudge: async () => {
            throw new Error("a card tap is not judged");
          },
        });
        expect(goState?.gate).toBeUndefined();
        expect(goState?.active[0]?.brief.id).toBe(briefId);
        const goLine = briefInstruction(goState)!;
        expect(goLine).toContain("STAGE, directions first: make 3 cheap, clearly different");
        expect(goLine).toContain("A site you like the look of? -> Like stripe.com");
        // A hand-off in this stage carries the brief and the stage rule.
        const optionsGate = await briefGateForHandoff(w.deps, go, {
          ownerStartedRun: true,
          text: "Sketch three homepage directions",
          config,
        });
        expect(optionsGate.refused).toBeUndefined();
        expect(optionsGate.briefId).toBe(briefId);
        const sent = withBriefAttached("Sketch three homepage directions", optionsGate);
        expect(sent).toContain("Sketch three homepage directions\n\n[Brief for this work, binding");
        expect(sent).toContain("low-fidelity directions only");
        expect(sent).toContain("Must not: 1) Stock-photo look");
        const helper = await w.turn("Sketch three homepage directions", {
          trigger: "bot_message",
          bot: w.designer,
          thread: w.designerThread,
          role: "bot",
        });
        await recordBriefRun(w.db.prisma, optionsGate, helper.id);
        expect((await store.get(briefId))!.runIds).toEqual(
          expect.arrayContaining([big.id, go.id, helper.id]),
        );

        // (e) The directions are one card; production waits for his pick.
        const shown = await writeBrief(
          w.deps,
          go,
          {
            id: briefId,
            directions: [
              { title: "Editorial", summary: "Big type, one column", differs: "typography-led" },
              { title: "Product", summary: "Screens and numbers", file: "/work/b.png" },
              { title: "Founder", summary: "A person and a promise", file: "https://x.test/c" },
            ],
            recommended: "B",
          },
          { ownerStartedRun: true, config },
        );
        expect(shown).toMatchObject({ ok: true, status: "pending" });
        const directions = (await w.cards("brief")).at(-1)!;
        expect(directions).toMatchObject({
          view: "directions",
          status: "pending",
          recommendedDirection: "d2",
        });
        expect(directions.directions?.map((d) => d.letter)).toEqual(["A", "B", "C"]);
        expect(directions.directions?.[2]).toMatchObject({ url: "https://x.test/c" });
        expect(
          (await briefGateForHandoff(w.deps, go, { ownerStartedRun: true, text: "x", config }))
            .refused,
        ).toBe(BRIEF_DIRECTIONS_PENDING_NOTE);

        // (f) He picks C: production, in that direction, under the same brief.
        const picked = await pickBriefDirection(w.deps, (await store.get(briefId))!, {
          directionId: "d3",
        });
        expect(picked.changed).toBe(true);
        expect(picked.message).toBe(
          'Go with direction C "Founder" for "Agency website". Build it.',
        );
        expect((await w.cards("brief")).at(-1)).toMatchObject({
          status: "picked",
          pickedDirection: "d3",
        });
        const build = await w.turn(picked.message, { nonce: `brief:${briefId}:pick:d3` });
        const buildState = await briefPromptState(w.deps, build, owner);
        const buildLine = briefInstruction(buildState)!;
        expect(buildLine).toContain("STAGE, production");
        expect(buildLine).toContain('Direction he picked: C "Founder"');
        expect(buildLine).toContain('"done means" points by number');
        const productionGate = await briefGateForHandoff(w.deps, build, {
          ownerStartedRun: true,
          text: "Build the home page",
          config,
        });
        expect(productionGate.attach).toContain('Direction he picked: C "Founder"');
        expect(productionGate.attach).toContain("Stage: production");

        // (g) The final report answers the acceptance points; the card shows them.
        const reported = await writeBrief(
          w.deps,
          build,
          {
            id: briefId,
            results: [
              { point: 1, met: true },
              { point: 2, met: true },
              { point: 3, met: false, note: "menu overlaps on small phones" },
            ],
          },
          { ownerStartedRun: true, config },
        );
        expect(reported.note).toContain("points 3 not met");
        expect((await store.get(briefId))!).toMatchObject({ stage: "done" });
        const contract = await briefContract(store, (await store.get(briefId))!);
        expect(contract).toMatchObject({ state: "locked_by_owner", stage: "done", onHold: false });
        expect(contract.results).toHaveLength(3);
        // Live 1129d (D3): production counts from his pick: the gating and options runs are not in it.
        expect(contract.spent.runs).toBe(1);

        // (h) Reuse: similar later work is covered by the brief he locked; no new card.
        const later = await w.turn("build the Careers page in the same design");
        const cardsBefore = (await w.cards("brief")).length;
        let judgeInput = "";
        const laterState = await briefPromptState(w.deps, later, {
          ...owner,
          gateJudge: async (input) => {
            judgeInput = input;
            return { answer: answer({ effort: "medium", taste: "high", coveredBy: "C1" }), ms: 5 };
          },
        });
        expect(JSON.parse(judgeInput).already_approved[0]).toMatchObject({
          key: "C1",
          kind: "brief",
          title: "Agency website",
        });
        expect(laterState?.gate).toMatchObject({ verdict: "none", basis: "covered" });
        expect(laterState?.gate?.coveredBy?.id).toBe(briefId);
        expect(briefInstruction(laterState)).toContain(
          "covered by what the owner already approved",
        );
        expect(
          await briefGateForHandoff(w.deps, later, { ownerStartedRun: true, text: "x", config }),
        ).toEqual({});
        expect((await w.cards("brief")).length).toBe(cardsBefore);
        // A key the judge made up covers nothing.
        const invented = await w.turn("design a new brand for the kids line");
        const inventedState = await briefPromptState(w.deps, invented, {
          ...owner,
          gateJudge: judgeOf(answer({ effort: "large", taste: "high", coveredBy: "C9" })),
        });
        expect(inventedState?.gate?.verdict).toBe("owner_brief");
        // Retired, it covers nothing any more.
        await supersedeBrief(w.deps, (await store.get(briefId))!);
        const after = await w.turn("build the Team page in the same design");
        let listed = "";
        await briefPromptState(w.deps, after, {
          ...owner,
          gateJudge: async (input) => {
            listed = input;
            return { answer: MEDIUM, ms: 5 };
          },
        });
        expect(JSON.parse(listed).already_approved).toEqual([]);
      });

      // Row security: another space sees no briefs, verdicts or changes.
      const otherSpace = await w.fixtures.space.create({
        data: { id: randomUUID(), organizationId: w.organizationId, name: "Other" },
      });
      await runAsTenant({ spaceId: otherSpace.id, userId: w.userId }, async () => {
        for (const table of ["briefs", "brief_gates", "direction_changes"]) {
          const rows = await w.db.prisma.$queryRawUnsafe<unknown[]>(`SELECT "id" FROM "${table}"`);
          expect(rows).toHaveLength(0);
        }
      });
      expect(w.notified.length).toBeGreaterThan(0);
    } finally {
      await w.cleanup();
    }
  }, 120_000);

  it("live 1129d D3: the budget counts only the brief's work from the lock; continue never loops", async () => {
    const w = await world("Briefs budget from the lock");
    const config = briefConfig({ BRIEF_GATE_FIRST_CALL_WAIT_MS: "30000" });
    try {
      await runAsTenant(w.actor, async () => {
        const store = createBriefStore(w.db.prisma);
        const owner = { ownerStartedRun: true, botName: "Chief", config };
        const noJudge = async () => {
          throw new Error("a card tap is not judged");
        };
        const under = async (id: string, label: string) => {
          resetBriefHoldCache();
          const run = await w.turn(label, { nonce: `brief:${id}:${label}` });
          return {
            run,
            state: await briefPromptState(w.deps, run, { ...owner, gateJudge: noJudge }),
          };
        };

        // The gating run writes a brief with the smallest budget an agent writes: 1 run.
        const gating = await w.turn("design a landing page for our kite shop", { minutesAgo: 2 });
        await briefPromptState(w.deps, gating, { ...owner, gateJudge: judgeOf(LARGE_TASTE) });
        const written = await writeBrief(
          w.deps,
          gating,
          { ...BRIEF_ARGS, budget: { runs: 1, minutes: 10 } },
          { ownerStartedRun: true, config },
        );
        const id = String(written.briefId);

        // (a) Approve: the run it starts is run 1 of 1, not 2 of 1; the directions can be made.
        const decided = await applyBriefDecision(
          w.deps,
          (await store.get(id))!,
          "approve",
          "click",
        );
        expect(decided.row).toMatchObject({ stage: "options" });
        const go = await under(id, "approve");
        expect(go.state?.active[0]?.budget).toMatchObject({ over: false, spent: { runs: 1 } });
        expect(briefInstruction(go.state)).not.toContain("Stop producing now");
        expect(
          String(
            await briefToolHold(w.deps, go.run, "write_file", { consequential: false }, config),
          ),
        ).not.toContain("budget of the brief");
        const options = await writeBrief(
          w.deps,
          go.run,
          {
            id,
            directions: [
              { title: "Sunny", summary: "Bright and playful" },
              { title: "Editorial", summary: "Calm, paper look" },
              { title: "Flight", summary: "Motion and sky" },
            ],
          },
          { ownerStartedRun: true, config },
        );
        expect(options).toMatchObject({ ok: true });

        // (b) His pick starts production from 0: the options run is not production's budget.
        const optionsRow = (await store.get(id))!;
        await pickBriefDirection(w.deps, optionsRow, { directionId: optionsRow.directions[1]!.id });
        const build = await under(id, "build");
        expect(build.state?.active[0]?.budget).toMatchObject({ over: false, spent: { runs: 1 } });
        expect((await w.cards("brief")).filter((card) => card.view === "budget")).toHaveLength(0);

        // (c) A second production run is over: one budget card. "Continue" adds a step on top of
        // what is spent, so the run that continues fits, and the card does not come back at once.
        const more = await under(id, "more");
        expect(more.state?.active[0]?.budget.over).toBe(true);
        expect((await w.cards("brief")).filter((card) => card.view === "budget")).toHaveLength(1);
        const cont = await decideBriefBudget(w.deps, (await store.get(id))!, "continue", config);
        expect(cont.changed).toBe(true);
        const after = await under(id, "continued");
        expect(after.state?.active[0]?.budget.over).toBe(false);
        expect(briefInstruction(after.state)).not.toContain("Stop producing now");
        expect((await w.cards("brief")).filter((card) => card.view === "budget")).toHaveLength(1);

        // (d) Skip: the run his skip starts is the first of the brief's work.
        const gating2 = await w.turn("design a poster for the kite fair", { minutesAgo: 2 });
        await briefPromptState(w.deps, gating2, { ...owner, gateJudge: judgeOf(LARGE_TASTE) });
        const second = await writeBrief(
          w.deps,
          gating2,
          { ...BRIEF_ARGS, title: "Kite fair poster", budget: { runs: 1, minutes: 10 } },
          { ownerStartedRun: true, config },
        );
        const id2 = String(second.briefId);
        await applyBriefDecision(w.deps, (await store.get(id2))!, "skip", "click");
        const skipped = await under(id2, "skip");
        expect(skipped.state?.active[0]?.budget).toMatchObject({ over: false, spent: { runs: 1 } });
      });
    } finally {
      await w.cleanup();
    }
  });

  it("self brief is a notice, a silent judge never blocks, typed answers, skip, the budget guard", async () => {
    const w = await world("Briefs budget");
    // These tests read the verdict from the prompt state: the first model call waits for it.
    const config = briefConfig({ BRIEF_GATE_FIRST_CALL_WAIT_MS: "30000" });
    try {
      await runAsTenant(w.actor, async () => {
        const store = createBriefStore(w.db.prisma);
        const owner = { ownerStartedRun: true, botName: "Chief", config };

        // (a) Medium work: the agent writes the brief, it is locked at once, he gets a notice.
        const medium = await w.turn("research five competitors and write a comparison report");
        const mediumState = await briefPromptState(w.deps, medium, {
          ...owner,
          gateJudge: judgeOf(MEDIUM),
        });
        expect(mediumState?.gate).toMatchObject({ verdict: "self_brief", soft: false });
        expect(briefInstruction(mediumState)).toContain("locked at once");
        expect(
          (await briefGateForHandoff(w.deps, medium, { ownerStartedRun: true, text: "x", config }))
            .refused,
        ).toBe(SELF_BRIEF_FIRST_NOTE);
        const self = await writeBrief(
          w.deps,
          medium,
          {
            title: "Competitor report",
            goal: "Know where we stand against five competitors.",
            done_when: ["Five competitors compared", "One recommendation"],
            budget: { runs: 2, minutes: 30 },
          },
          { ownerStartedRun: true, config },
        );
        expect(self).toMatchObject({ ok: true, status: "locked" });
        expect(String(self.note)).toContain("carry on NOW");
        expect((await w.cards("brief")).at(-1)).toMatchObject({
          status: "notice",
          briefState: "locked_by_agent",
          stage: "production",
        });
        const selfId = String(self.briefId);
        const allowed = await briefGateForHandoff(w.deps, medium, {
          ownerStartedRun: true,
          text: "Collect pricing pages",
          config,
        });
        expect(allowed.refused).toBeUndefined();
        expect(allowed.attach).toContain("Competitor report");

        // (b) The budget: 2 runs, counted from the lock (live 1129d, D3: the run that wrote the brief
        // is not one of them). A third run under it is over; the work stops and he is asked ONCE.
        const first = await w.turn("Collect competitor names", {
          trigger: "bot_message",
          bot: w.designer,
          thread: w.designerThread,
          role: "bot",
        });
        await recordBriefRun(w.db.prisma, allowed, first.id);
        const second = await w.turn("Collect pricing pages", {
          trigger: "bot_message",
          bot: w.designer,
          thread: w.designerThread,
          role: "bot",
        });
        await recordBriefRun(w.db.prisma, allowed, second.id);
        const third = await w.turn("Collect feature lists", {
          trigger: "bot_message",
          bot: w.designer,
          thread: w.designerThread,
          role: "bot",
        });
        await recordBriefRun(w.db.prisma, allowed, third.id);
        resetBriefHoldCache();
        const refused = await briefGateForHandoff(w.deps, medium, {
          ownerStartedRun: true,
          text: "One more round",
          config,
        });
        expect(refused.refused).toContain("budget of the brief");
        expect(refused.refused).toContain("3 runs");
        const budgetCards = (await w.cards("brief")).filter((card) => card.view === "budget");
        expect(budgetCards).toHaveLength(1);
        expect(budgetCards[0]).toMatchObject({ status: "pending", spent: { runs: 3 } });
        // The delegate's own tools: it may report and attach, nothing else.
        const hold = (tool: string, run = third) =>
          briefToolHold(w.deps, run, tool, { consequential: false }, config);
        expect(await hold("shell")).toContain("Stop producing now");
        expect(await hold("generate_image")).toContain("Stop producing now");
        expect(await hold("attach_file")).toBeUndefined();
        expect(await hold("message_user")).toBeUndefined();
        expect(await hold("message_bot")).toBeUndefined();
        // Asked once: a second refusal posts no second card.
        await briefGateForHandoff(w.deps, medium, { ownerStartedRun: true, text: "again", config });
        expect((await w.cards("brief")).filter((card) => card.view === "budget")).toHaveLength(1);
        const overState = await briefPromptState(
          w.deps,
          await w.turn("status?", { nonce: `brief:${selfId}:noop` }),
          owner,
        );
        expect(briefInstruction(overState)).toContain("Stop producing now");
        // With the guard switched off nothing is refused.
        resetBriefHoldCache();
        expect(
          await briefToolHold(
            w.deps,
            third,
            "shell",
            { consequential: false },
            {
              ...config,
              budgetGuard: false,
            },
          ),
        ).toBeUndefined();

        // (c) He continues: the same allowance once more, the tools work again.
        const more = await decideBriefBudget(
          w.deps,
          (await store.get(selfId))!,
          "continue",
          config,
        );
        expect(more.changed).toBe(true);
        // One step (2 runs) on top of what is spent (4 of 2, with the "status?" run): the run that
        // continues fits (D3).
        expect(more.row.budgetExtra).toMatchObject({ runs: 4, minutes: 30 });
        expect((await w.cards("brief")).filter((card) => card.view === "budget")[0]).toMatchObject({
          status: "continued",
        });
        resetBriefHoldCache();
        expect(await hold("shell")).toBeUndefined();
        // ... and stopping ends it for good.
        const fourth = await w.turn("round 4", {
          trigger: "bot_message",
          bot: w.designer,
          thread: w.designerThread,
          role: "bot",
        });
        await recordBriefRun(w.db.prisma, allowed, fourth.id);
        const fifth = await w.turn("round 5", {
          trigger: "bot_message",
          bot: w.designer,
          thread: w.designerThread,
          role: "bot",
        });
        await recordBriefRun(w.db.prisma, allowed, fifth.id);
        resetBriefHoldCache();
        expect(await hold("shell", fifth)).toBeUndefined();
        const sixth = await w.turn("round 6", {
          trigger: "bot_message",
          bot: w.designer,
          thread: w.designerThread,
          role: "bot",
        });
        await recordBriefRun(w.db.prisma, allowed, sixth.id);
        resetBriefHoldCache();
        expect(await hold("shell", sixth)).toContain("Stop producing now");
        expect((await w.cards("brief")).filter((card) => card.view === "budget")).toHaveLength(2);
        // FORK.md 1.64 (live 1130f D5): the budget's continue / stop is his tap; no agent call
        // settles it, not the run that hit the budget and not the run his typed "stop" started.
        expect(
          await writeBrief(
            w.deps,
            medium,
            { id: selfId, owner_reply: "continue" },
            { ownerStartedRun: true, config },
          ),
        ).toMatchObject({ error: OWNER_ONLY_BRIEF_ERROR });
        const stopRun = await w.turn("stop it there");
        const stopState = await briefPromptState(w.deps, stopRun, {
          ...owner,
          gateJudge: judgeOf(answer({ isWork: false })),
        });
        expect(stopState?.waiting?.[0]).toMatchObject({ on: "budget" });
        expect(briefInstruction(stopState)).toContain(
          "Only he can continue or stop it: by his tap",
        );
        expect(briefInstruction(stopState)).not.toContain("owner_reply");
        expect(
          await writeBrief(
            w.deps,
            stopRun,
            { id: selfId, owner_reply: "stop" },
            { ownerStartedRun: true, config },
          ),
        ).toMatchObject({ error: OWNER_ONLY_BRIEF_ERROR });
        expect((await store.get(selfId))!.budgetStoppedAt).toBeNull();
        const stopped = await decideBriefBudget(w.deps, (await store.get(selfId))!, "stop", config);
        expect(stopped.row).toMatchObject({ stage: "done" });
        expect(
          (await w.cards("brief")).filter((card) => card.view === "budget").at(-1),
        ).toMatchObject({ status: "stopped" });
        resetBriefHoldCache();
        expect(await hold("shell", sixth)).toContain("stopped");

        // (d) A judge that does not answer never blocks and never skips: the soft form.
        for (const failure of ["timeout", "error", "invalid"] as const) {
          const run = await w.turn(`something unclear ${failure}`);
          const state = await briefPromptState(w.deps, run, {
            ...owner,
            gateJudge: judgeOf(failure),
          });
          expect(state?.gate).toMatchObject({ verdict: "self_brief", soft: true });
          expect(briefInstruction(state)).toContain("the size check did not answer");
          expect(
            await briefGateForHandoff(w.deps, run, { ownerStartedRun: true, text: "x", config }),
          ).toEqual({});
        }
        // A call's own turn asks no model.
        const spoken = await w.turn("design a logo", { nonce: `call:c1:${randomUUID()}` });
        const spokenState = await briefPromptState(w.deps, spoken, {
          ...owner,
          voiceCall: true,
          gateJudge: async () => {
            throw new Error("a call turn is not judged");
          },
        });
        expect(spokenState?.gate).toMatchObject({ verdict: "self_brief", soft: true });
        // Switched off: nothing at all.
        const off = { ...config, gate: false };
        expect(
          await briefPromptState(w.deps, await w.turn("design a logo"), { ...owner, config: off }),
        ).toBeUndefined();
        expect(
          await writeBrief(w.deps, spoken, BRIEF_ARGS, { ownerStartedRun: true, config: off }),
        ).toMatchObject({ ok: true, posted: false });
        // Low confidence on the owner's brief is the agent's brief: small work never reaches him.
        const unsure = await w.turn("make the deck");
        const unsureState = await briefPromptState(w.deps, unsure, {
          ...owner,
          gateJudge: judgeOf(answer({ effort: "large", taste: "high", confidence: 0.4 })),
        });
        expect(unsureState?.gate).toMatchObject({
          verdict: "self_brief",
          basis: "judge_low_confidence",
        });

        // (e) FORK.md 1.64 (live 1130f D5): his typed "yes", or his words handing the decision to
        // the agent, settle nothing through the agent's tool: only his tap on the card does.
        const logo = await w.turn("make me a logo");
        await briefPromptState(w.deps, logo, { ...owner, gateJudge: judgeOf(LARGE_TASTE) });
        const draft = await writeBrief(
          w.deps,
          logo,
          { ...BRIEF_ARGS, title: "Logo" },
          { ownerStartedRun: true, config },
        );
        const yes = await w.turn("yes, go ahead");
        const yesState = await briefPromptState(w.deps, yes, {
          ...owner,
          gateJudge: judgeOf(answer({ isWork: false })),
        });
        expect(yesState?.pending?.id).toBe(draft.briefId);
        const yesLine = briefInstruction(yesState)!;
        expect(yesLine).toContain("Only he can approve it or skip it: by his tap on that card");
        expect(yesLine).toContain("by his own clear words, which the platform reads (not you)");
        expect(yesLine).not.toContain("owner_reply");
        const handed = await w.turn(
          "Check that brief yourself. If you think it is good, approve it with your brief tool and start building.",
        );
        for (const [run, call] of [
          [yes, { id: draft.briefId, owner_reply: "approve" }],
          [yes, { id: draft.briefId, owner_reply: "skip" }],
          [yes, { id: draft.briefId, owner_reply: "change", goal: "x" }],
          [handed, { id: draft.briefId, owner_reply: "approve" }],
        ] as const) {
          const refused = await writeBrief(w.deps, run, call, { ownerStartedRun: true, config });
          expect(refused).toEqual({ error: OWNER_ONLY_BRIEF_ERROR });
        }
        expect((await store.get(String(draft.briefId)))!).toMatchObject({
          state: "draft",
          skipped: false,
        });
        // His tap approves it.
        const typed = await applyBriefDecision(
          w.deps,
          (await store.get(String(draft.briefId)))!,
          "approve",
          "click",
        );
        expect(typed.row).toMatchObject({ state: "locked_by_owner", stage: "options" });

        // (f) "None of these: here is my reference" starts production with his reference.
        await writeBrief(
          w.deps,
          yes,
          {
            id: draft.briefId,
            directions: [
              { title: "Wordmark", summary: "Type only" },
              { title: "Monogram", summary: "One letter" },
            ],
          },
          { ownerStartedRun: true, config },
        );
        // The run that posted the directions cannot pick for him.
        expect(
          await writeBrief(
            w.deps,
            yes,
            { id: draft.briefId, owner_pick: "A" },
            { ownerStartedRun: true, config },
          ),
        ).toMatchObject({ error: OWNER_ONLY_BRIEF_ERROR });
        // Nor the run his typed answer started: his pick (or his own reference) is his tap.
        const none = await w.turn("none of these, use the image I sent: the green door");
        const noneState = await briefPromptState(w.deps, none, {
          ...owner,
          gateJudge: judgeOf(answer({ isWork: false })),
        });
        expect(noneState?.waiting?.[0]).toMatchObject({ on: "pick" });
        expect(briefInstruction(noneState)).toContain("you cannot pick for him");
        expect(
          await writeBrief(
            w.deps,
            none,
            { id: draft.briefId, owner_pick: "Use the image I sent: the green door" },
            { ownerStartedRun: true, config },
          ),
        ).toMatchObject({ error: OWNER_ONLY_BRIEF_ERROR });
        expect((await store.get(String(draft.briefId)))!.stage).toBe("options");
        const typedPick = await pickBriefDirection(
          w.deps,
          (await store.get(String(draft.briefId)))!,
          { reference: "Use the image I sent: the green door" },
        );
        expect(typedPick.row).toMatchObject({ stage: "production" });
        const own = {
          row: (await store.get(String(draft.briefId)))!,
          message: `None of the directions for "Logo". My reference: Use the image I sent: the green door`,
        };
        expect(own.row).toMatchObject({
          stage: "production",
          ownerReference: "Use the image I sent: the green door",
        });
        expect((await w.cards("brief")).at(-1)).toMatchObject({ status: "own_reference" });
        const ownRun = await w.turn(own.message, { nonce: `brief:${draft.briefId}:pick:own` });
        expect(briefInstruction(await briefPromptState(w.deps, ownRun, owner))).toContain(
          "his own reference: Use the image I sent: the green door",
        );

        // (g) "Skip the brief, just build": hand-offs go, nothing is locked, it covers nothing.
        const deck = await w.turn("make the pitch deck");
        await briefPromptState(w.deps, deck, { ...owner, gateJudge: judgeOf(LARGE_TASTE) });
        const deckBrief = await writeBrief(
          w.deps,
          deck,
          { ...BRIEF_ARGS, title: "Pitch deck" },
          { ownerStartedRun: true, config },
        );
        const skipped = await applyBriefDecision(
          w.deps,
          (await store.get(String(deckBrief.briefId)))!,
          "skip",
          "click",
        );
        expect(skipped.row).toMatchObject({ state: "draft", skipped: true, stage: "production" });
        expect(briefDecisionMessage(skipped.row, "skip")).toContain("just build");
        const skipRun = await w.turn("Skip the brief", {
          nonce: `brief:${deckBrief.briefId}:skip:1`,
        });
        expect(
          (await briefGateForHandoff(w.deps, skipRun, { ownerStartedRun: true, text: "x", config }))
            .refused,
        ).toBeUndefined();
        expect((await store.covers(w.space.id)).map((row) => row.title)).not.toContain(
          "Pitch deck",
        );

        // (h) A brand kit is always his to lock. Live 1129d (D9): approving it starts its work
        // (the identity is still to be made); only once produced is it a kit that covers later
        // work and goes to the vault.
        const kit = await writeBrief(
          w.deps,
          medium,
          {
            kind: "brand",
            title: "Brand kit",
            goal: "Logo: green door. Colours: green and sand. Voice: plain.",
            done_when: ["Used on every public piece"],
          },
          { ownerStartedRun: true, config },
        );
        expect(kit).toMatchObject({ status: "pending" });
        let noted = "";
        const onBrandKitLocked = async (row: { title: string }) => {
          noted = row.title;
        };
        const lockedKit = await applyBriefDecision(
          w.deps,
          (await store.get(String(kit.briefId)))!,
          "approve",
          "click",
          undefined,
          { onBrandKitLocked },
        );
        expect(lockedKit.row.state).toBe("locked_by_owner");
        expect(["options", "production"]).toContain(lockedKit.row.stage);
        expect(noted).toBe("");
        expect(briefDecisionMessage(lockedKit.row, "approve")).toContain("Go ahead");
        const unbuilt = await writeBrief(
          w.deps,
          await w.turn("write the welcome email"),
          { title: "Welcome email", goal: "Greet new clients.", done_when: ["One email"] },
          { ownerStartedRun: true, config },
        );
        expect((await store.get(String(unbuilt.briefId)))!.reliesOn).toEqual([]);
        // Produced: the results of its work make it the kit, written once to the vault.
        expect(
          await writeBrief(
            w.deps,
            medium,
            { id: String(kit.briefId), results: [{ point: 1, met: true }] },
            { ownerStartedRun: true, config, onBrandKitLocked },
          ),
        ).toMatchObject({ ok: true });
        expect(noted).toBe("Brand kit");
        expect((await store.covers(w.space.id))[0]).toMatchObject({ kind: "brand", stage: "done" });
        // A later brief shows what it relies on.
        const post = await writeBrief(
          w.deps,
          await w.turn("write the launch posts"),
          { title: "Launch posts", goal: "Announce the agency.", done_when: ["Six posts"] },
          { ownerStartedRun: true, config },
        );
        expect((await store.get(String(post.briefId)))!.reliesOn[0]?.title).toContain("Brand kit");

        // (i) A run nobody sized (a routine) is sized by the request it hands on, once.
        const routine = await w.turn("weekly", { trigger: "routine", role: "bot" });
        let asked = 0;
        const routineGate = (text: string) =>
          briefGateForHandoff(w.deps, routine, {
            ownerStartedRun: false,
            text,
            config,
            gateJudge: async () => {
              asked += 1;
              return { answer: LARGE_TASTE, ms: 5 };
            },
          });
        expect((await routineGate("Design a full campaign")).refused).toBe(
          OWNER_BRIEF_REQUIRED_NOTE,
        );
        await routineGate("Design a full campaign");
        expect(asked).toBe(1);
        // A run that carries out another agent's request is not sized again.
        const delegate = await w.turn("do it", {
          trigger: "bot_message",
          bot: w.designer,
          thread: w.designerThread,
          role: "bot",
        });
        expect(
          await briefGateForHandoff(w.deps, delegate, {
            ownerStartedRun: false,
            text: "Design everything",
            config,
            gateJudge: async () => {
              throw new Error("a delegated run is not judged");
            },
          }),
        ).toEqual({});
      });
    } finally {
      await w.cleanup();
    }
  }, 120_000);

  it("a change of direction: recorded, affected work held, one card, nothing cancelled, undo", async () => {
    const w = await world("Briefs pivot");
    // These tests read the verdict from the prompt state: the first model call waits for it.
    const config = briefConfig({ BRIEF_GATE_FIRST_CALL_WAIT_MS: "30000" });
    try {
      await runAsTenant(w.actor, async () => {
        const store = createBriefStore(w.db.prisma);
        const standing = standingDoc(
          "# Standing orders\n\n- [decision positioning] 2026-11-24: We are a digital agency with five services.\n- [rule reports] 2026-11-24: Reports are short.\n",
        );
        // Open work: a locked brief in production, and a run in flight with no brief.
        const site = await w.turn("design the website");
        const brief = await writeBrief(
          w.deps,
          site,
          { title: "Agency website", goal: "Five services, Europe.", done_when: ["Home exists"] },
          { ownerStartedRun: true, config },
        );
        const briefId = String(brief.briefId);
        const pages = await w.turn("Write the five service pages", {
          trigger: "bot_message",
          bot: w.designer,
          thread: w.designerThread,
          role: "bot",
        });

        const pivotJudge =
          (reply: PivotJudgeAnswer | JudgeFailure, seen?: (input: string) => void) =>
          async (input: string) => {
            seen?.(input);
            return { answer: reply, ms: 9, model: "test" };
          };
        const detect = (run: BriefRun, text: string, judge: ReturnType<typeof pivotJudge>) =>
          detectDirectionChange(w.deps, run, {
            store,
            text,
            sourceMessageId: run.sourceMessageId!,
            recent: [],
            standing,
            config,
            judge,
          });
        const reading = (over: Partial<PivotJudgeAnswer> = {}): PivotJudgeAnswer => ({
          directionChange: true,
          confidence: 0.95,
          replacesKey: "positioning",
          key: "positioning",
          statement: "We are an AI-native software agency; AI comes first.",
          affected: [
            { key: "W1", action: "adapt", reason: "built on five services" },
            { key: "W2", action: "drop", reason: "pages of dropped services" },
          ],
          reason: "",
          ...over,
        });

        // (a) Low confidence, a judge that fails, or a plain remark: a normal message.
        for (const reply of [
          reading({ confidence: 0.5 }),
          reading({ directionChange: false }),
          "timeout" as const,
          "error" as const,
        ]) {
          const run = await w.turn("make the heading shorter", { status: "completed" });
          expect(await detect(run, "make the heading shorter", pivotJudge(reply))).toBeUndefined();
        }
        expect(standing.revision).toBe(1);
        expect(await w.cards("direction_change")).toHaveLength(0);

        // (b) A change of direction.
        const pivot = await w.turn("we are an AI-native software agency, AI must come first");
        let input = "";
        const state = await detect(
          pivot,
          "we are an AI-native software agency, AI must come first",
          pivotJudge(reading(), (seen) => {
            input = seen;
          }),
        );
        const judged = JSON.parse(input);
        expect(judged.standing.map((entry: { key: string }) => entry.key)).toEqual([
          "positioning",
          "reports",
        ]);
        expect(judged.open_work).toEqual([
          expect.objectContaining({ key: "W1", type: "brief", title: "Agency website" }),
          expect.objectContaining({ key: "W2", type: "run", agent: "Designer" }),
        ]);
        expect(state).toMatchObject({
          key: "positioning",
          previous: "We are a digital agency with five services.",
          affected: 2,
        });
        // (i) the standing decision is replaced in place: the old line is gone.
        expect(standing.content).toContain("[decision positioning] ");
        expect(standing.content).toContain("We are an AI-native software agency; AI comes first.");
        expect(standing.content).not.toContain("five services");
        expect(standing.content).toContain("[rule reports]");
        // (iii) ONE card, listing both, each with a recommendation.
        const card = (await w.cards("direction_change"))[0]!;
        expect(await w.cards("direction_change")).toHaveLength(1);
        expect(card).toMatchObject({ status: "pending", key: "positioning" });
        expect(card.items).toEqual([
          expect.objectContaining({ id: "W1", type: "brief", recommended: "adapt" }),
          expect.objectContaining({ id: "W2", type: "run", recommended: "drop" }),
        ]);
        // The run of the same message again (a retry) records nothing twice.
        expect(await detect(pivot, "x", pivotJudge("error"))).toMatchObject({ affected: 2 });
        expect(await w.cards("direction_change")).toHaveLength(1);
        // The prompt says it is recorded and that nothing is to be cancelled.
        const line = briefInstruction({ active: [], pivot: state, config })!;
        expect(line).toContain("Do not record it again with standing_set");
        expect(line).toContain("cancel, restart or re-brief nothing yourself");

        // (ii) Only the expensive and outward steps of the affected work wait.
        resetBriefHoldCache();
        const hold = (run: BriefRun, tool: string, consequential = false) =>
          briefToolHold(w.deps, run, tool, { consequential }, config);
        expect((await store.get(briefId))!.holdChangeId).toBeTruthy();
        expect(await hold(site, "generate_image")).toContain("change of direction");
        expect(await hold(site, "send_email", true)).toContain("change of direction");
        expect(await hold(site, "shell")).toBeUndefined();
        expect(await hold(site, "read_file")).toBeUndefined();
        expect(await hold(pages, "generate_video")).toContain("change of direction");
        expect(await hold(pages, "shell")).toBeUndefined();
        expect(
          (await briefGateForHandoff(w.deps, site, { ownerStartedRun: true, text: "x", config }))
            .refused,
        ).toContain("change of direction");
        // Nothing was cancelled: the run and the brief stand.
        expect((await w.db.prisma.run.findUnique({ where: { id: pages.id } }))!.status).toBe(
          "running",
        );
        expect((await store.get(briefId))!).toMatchObject({
          state: "locked_by_agent",
          stage: "production",
        });

        // (c) He applies it without touching the items: a recommended "drop" he did not confirm
        // is "adapt". Nothing is dropped without his tap.
        const applied = await decideDirectionChange(w.deps, w.actor, {
          changeId: state!.changeId,
          standing,
        });
        expect(applied.block.status).toBe("decided");
        expect(applied.block.items.map((item) => item.action)).toEqual(["adapt", "adapt"]);
        expect(applied.messages).toHaveLength(2);
        expect(applied.messages[0]).toMatchObject({ botId: w.chief.id });
        expect(applied.messages[0]!.text).toContain(`brief_write with id "${briefId}"`);
        expect(applied.messages[1]).toMatchObject({ botId: w.designer.id });
        expect((await store.get(briefId))!).toMatchObject({ holdChangeId: null, gate: "adapt" });
        resetBriefHoldCache();
        expect(await hold(site, "generate_image")).toBeUndefined();
        expect(await hold(pages, "generate_video")).toBeUndefined();
        // The agent adapts the brief: a new version, locked by the agent (his direction decided it).
        const adaptRun = await w.turn(applied.messages[0]!.text, {
          nonce: applied.messages[0]!.clientNonce,
        });
        const adapted = await writeBrief(
          w.deps,
          adaptRun,
          { id: briefId, goal: "AI-native software agency, AI first." },
          { ownerStartedRun: true, config },
        );
        expect(adapted).toMatchObject({ status: "locked" });
        expect((await store.get(String(adapted.briefId)))!).toMatchObject({
          version: 2,
          revisesId: briefId,
          state: "locked_by_agent",
        });
        expect((await store.get(briefId))!.state).toBe("superseded");
        // A second tap on the card changes nothing.
        expect(
          (await decideDirectionChange(w.deps, w.actor, { changeId: state!.changeId, standing }))
            .messages,
        ).toHaveLength(0);

        // (d) Drop needs his own tap; dropped work keeps its outward steps closed.
        const next = await w.turn("no more websites, we only build software products");
        const second = await detect(
          next,
          "no more websites",
          pivotJudge(
            reading({
              statement: "We only build software products; no websites.",
              affected: [{ key: "W1", action: "adapt", reason: "" }],
            }),
          ),
        );
        const newBriefId = String(adapted.briefId);
        const dropped = await decideDirectionChange(w.deps, w.actor, {
          changeId: second!.changeId,
          actions: [{ itemId: "W1", action: "drop" }],
          standing,
        });
        expect(dropped.block.items[0]).toMatchObject({ action: "drop" });
        expect(dropped.messages[0]!.text).toContain('Drop "Agency website"');
        expect((await store.get(newBriefId))!).toMatchObject({
          state: "superseded",
          stage: "done",
        });
        resetBriefHoldCache();
        expect(await hold(adaptRun, "generate_image")).toContain("dropped this work");
        expect(
          (
            await briefGateForHandoff(w.deps, adaptRun, {
              ownerStartedRun: true,
              text: "x",
              config,
            })
          ).refused,
        ).toContain("dropped this work");

        // (e) Undo: "not a change of direction" puts the earlier decision back.
        const before = standing.content;
        const third = await w.turn("we are a studio now");
        const undoable = await detect(
          third,
          "we are a studio now",
          pivotJudge(reading({ statement: "We are a studio.", affected: [] })),
        );
        expect(standing.content).toContain("We are a studio.");
        // No open work listed: the card is a notice, already decided.
        expect((await w.cards("direction_change")).at(-1)).toMatchObject({
          status: "decided",
          items: [],
        });
        const undone = await decideDirectionChange(w.deps, w.actor, {
          changeId: undoable!.changeId,
          undo: true,
          standing,
        });
        expect(undone.block.status).toBe("undone");
        expect(standing.content).not.toContain("We are a studio.");
        expect(standing.content).toContain("We only build software products; no websites.");
        expect(standing.content.split("\n").filter((l) => l.startsWith("- ")).length).toBe(
          before.split("\n").filter((l) => l.startsWith("- ")).length,
        );
        expect(await detect(third, "x", pivotJudge("error"))).toBeUndefined();

        // (f) No readable list of affected work: every open brief is flagged "adapt", runs are
        // left alone, nothing stops.
        const openBrief = await writeBrief(
          w.deps,
          await w.turn("write the brochure"),
          { title: "Brochure", goal: "Company profile.", done_when: ["Eight pages"] },
          { ownerStartedRun: true, config },
        );
        const fourth = await w.turn("we target the Gulf now");
        const flagged = await detect(
          fourth,
          "we target the Gulf now",
          pivotJudge(
            reading({
              replacesKey: null,
              key: "target-market",
              statement: "We target the Gulf market.",
              affected: undefined,
            }),
          ),
        );
        expect(flagged?.key).toBe("target-market");
        expect(standing.content).toContain("[decision target-market]");
        const flaggedCard = (await w.cards("direction_change")).at(-1)!;
        expect(flaggedCard.items.every((item) => item.type === "brief")).toBe(true);
        expect(flaggedCard.items.every((item) => item.recommended === "adapt")).toBe(true);
        expect(flaggedCard.items.map((item) => item.title)).toContain("Brochure");
        expect((await store.get(String(openBrief.briefId)))!.stage).toBe("production");
        // "Continue" releases the hold and sends nothing.
        const kept = await decideDirectionChange(w.deps, w.actor, {
          changeId: flagged!.changeId,
          actions: flaggedCard.items.map((item) => ({ itemId: item.id, action: "continue" })),
          standing,
        });
        expect(kept.messages).toHaveLength(0);
        expect((await store.get(String(openBrief.briefId)))!.holdChangeId).toBeNull();

        // Switched off: the message is never read.
        expect(
          await detectDirectionChange(w.deps, await w.turn("we are X"), {
            store,
            text: "we are X",
            sourceMessageId: "none",
            recent: [],
            standing,
            config: { ...config, pivot: false },
            judge: async () => {
              throw new Error("switched off");
            },
          }),
        ).toBeUndefined();
      });
    } finally {
      await w.cleanup();
    }
  }, 120_000);

  // FORK.md 1.62 (live 1130c N1): "from now on always add a last row" to one agent, about its own
  // files, was written to the Space's STANDING.md and the vault. A change with no affected work is
  // now put where his words say: this agent's (or the named agents') own list, or the Space's.
  it("live 1130c N1: a direction change with no affected work goes where his words say", async () => {
    const w = await world("Briefs pivot scope");
    const config = briefConfig({ BRIEF_GATE_FIRST_CALL_WAIT_MS: "30000" });
    try {
      await runAsTenant(w.actor, async () => {
        const store = createBriefStore(w.db.prisma);
        const SPACE = "# Standing orders\n\n- [rule reports] 2026-11-24: Reports are short.\n";
        const space = standingDoc(SPACE);
        const own = new Map<string, ReturnType<typeof standingDoc>>();
        const standing: StandingAccess = {
          read: () => space.read(),
          commit: (next, expected) => space.commit(next, expected),
          agent(botId) {
            if (!own.has(botId)) own.set(botId, standingDoc(""));
            return own.get(botId)!;
          },
        };
        const reading = (key: string, statement: string): PivotJudgeAnswer => ({
          directionChange: true,
          confidence: 0.95,
          replacesKey: null,
          key,
          statement,
          affected: [],
          reason: "",
        });
        const scopes: string[] = [];
        const detect = (
          run: BriefRun,
          text: string,
          pivot: PivotJudgeAnswer,
          scope: { scope: string; agents: string[]; confidence: number } | "timeout",
        ) =>
          detectDirectionChange(w.deps, run, {
            store,
            text,
            sourceMessageId: run.sourceMessageId!,
            recent: [],
            standing,
            config,
            judge: async () => ({ answer: pivot, ms: 3, model: "test" }),
            scopeJudge: async (input) => {
              scopes.push(`${input.thisAgent}:${input.otherAgents.join(",")}`);
              return { answer: scope as never, ms: 2 };
            },
          });

        // (a) About this agent's own files: its own list only; no card, no vault, Space untouched.
        const words = 'From now on always add a last row "zz,checked" to your CSV files.';
        const stamp = await w.turn(words);
        const kept = await detect(
          stamp,
          words,
          reading("csv-checked-row", 'CSV files end with a row "zz,checked".'),
          { scope: "agent", agents: [], confidence: 0.9 },
        );
        expect(kept).toMatchObject({ scope: "agent", savedFor: ["Chief"], affected: 0 });
        expect(kept?.unsure).toBeUndefined();
        expect(scopes).toEqual(["Chief:Designer"]);
        expect(space.content).toBe(SPACE);
        expect(own.get(w.chief.id)!.content).toContain("[decision csv-checked-row]");
        expect(own.has(w.designer.id)).toBe(false);
        expect(await w.cards("direction_change")).toHaveLength(0);
        const row = (await store.changeOfMessage(stamp.sourceMessageId!))!;
        expect(row).toMatchObject({
          scope: "agent",
          scopeBotIds: [w.chief.id],
          status: "decided",
          vaultPath: null,
        });
        // The prompt line says whose it is.
        expect(briefInstruction({ active: [], config, pivot: kept } as never)).toContain(
          "for Chief only",
        );
        // A resumed run reads the stored change: no second judge, the same scope.
        const again = await detect(stamp, words, reading("other", "other"), "timeout");
        expect(again).toMatchObject({
          changeId: kept!.changeId,
          scope: "agent",
          savedFor: ["Chief"],
        });
        expect(scopes).toHaveLength(1);
        // "Not a change of direction" takes it back from the agent's own list.
        await decideDirectionChange(w.deps, w.actor, {
          changeId: kept!.changeId,
          undo: true,
          standing,
        });
        expect(own.get(w.chief.id)!.content).not.toContain("csv-checked-row");
        expect(space.content).toBe(SPACE);

        // (b) No verdict: this agent's, and he is told how to widen it.
        const quiet = await w.turn("from now on name your exports with the date first");
        const unsure = await detect(
          quiet,
          "from now on name your exports with the date first",
          reading("export-names", "Exports are named date first."),
          "timeout",
        );
        expect(unsure).toMatchObject({ scope: "agent", unsure: true });
        expect(briefInstruction({ active: [], config, pivot: unsure } as never)).toContain(
          'Saved for Chief only; say "for all agents" to widen it.',
        );
        expect(space.content).toBe(SPACE);

        // (c) Named agents: each one's own list.
        const both = await w.turn("You and Designer: from now on every file name is lower case.");
        const group = await detect(
          both,
          "You and Designer: from now on every file name is lower case.",
          reading("lower-case-names", "File names are lower case."),
          { scope: "group", agents: ["Chief", "Designer"], confidence: 0.9 },
        );
        expect(group).toMatchObject({ scope: "group" });
        expect(own.get(w.designer.id)!.content).toContain("[decision lower-case-names]");
        expect(own.get(w.chief.id)!.content).toContain("[decision lower-case-names]");
        expect(space.content).toBe(SPACE);

        // (d) For everyone: the Space's STANDING.md, as before (with its card).
        const all = await w.turn("All agents: from now on answer me in English only.");
        const wide = await detect(
          all,
          "All agents: from now on answer me in English only.",
          reading("english-only", "Answer the owner in English only."),
          { scope: "space", agents: [], confidence: 0.95 },
        );
        expect(wide?.scope).toBeUndefined();
        expect(space.content).toContain("[decision english-only]");
        expect((await store.changeOfMessage(all.sourceMessageId!))!.scope).toBe("space");
      });
    } finally {
      await w.cleanup();
    }
  }, 120_000);

  // FORK.md 1.64 (live 1130f D1-D4): "From now on use British spelling." to ONE agent was kept
  // for it by the scope judge, then the direction-change step found two of ANOTHER agent's briefs
  // "affected", skipped the scope check and wrote it Space-wide + vault, held both briefs and
  // filed a card. The scope is now decided once per message and binds every step; another agent's
  // work is never held by a rule kept for this one; one entry per rule; a removal removes.
  it("live 1130f D1-D4: one rule decision per message binds the direction-change step", async () => {
    const w = await world("Briefs pivot scope 2");
    const config = briefConfig({ BRIEF_GATE_FIRST_CALL_WAIT_MS: "30000" });
    resetMessageRules();
    try {
      await runAsTenant(w.actor, async () => {
        const store = createBriefStore(w.db.prisma);
        const SPACE =
          "# Standing orders\n\n- [rule reports] 2026-11-24: Reports are short.\n- [rule no-sunday-messages] 2026-11-24: Never message clients on Sundays.\n";
        const space = standingDoc(SPACE);
        const own = new Map<string, ReturnType<typeof standingDoc>>();
        const standing: StandingAccess = {
          read: () => space.read(),
          commit: (next, expected) => space.commit(next, expected),
          agent(botId) {
            if (!own.has(botId)) own.set(botId, standingDoc(""));
            return own.get(botId)!;
          },
        };
        // Two locked briefs of the OTHER agent (Designer) and one of Chief's own.
        const designerBrief = async (title: string) => {
          const run = await w.turn(`build ${title}`, {
            bot: w.designer,
            thread: w.designerThread,
          });
          return String(
            (
              await writeBrief(
                w.deps,
                run,
                { title, goal: `${title} for the agency.`, done_when: ["It exists"] },
                { ownerStartedRun: true, config },
              )
            ).briefId,
          );
        };
        const outreach = await designerBrief("LinkedIn outreach wave 1");
        const aeo = await designerBrief("AEO pass on the site");
        const chiefRun = await w.turn("write the client report");
        const report = String(
          (
            await writeBrief(
              w.deps,
              chiefRun,
              { title: "Client report", goal: "A short report.", done_when: ["Sent to him"] },
              { ownerStartedRun: true, config },
            )
          ).briefId,
        );
        const reading = (over: Partial<PivotJudgeAnswer> = {}): PivotJudgeAnswer => ({
          directionChange: true,
          confidence: 0.92,
          replacesKey: null,
          key: "british-spelling",
          statement: "All writing uses British spelling.",
          affected: [],
          reason: "",
          ...over,
        });
        const scopes: string[] = [];
        const detect = (
          run: BriefRun,
          text: string,
          pivot: PivotJudgeAnswer,
          scope: { scope: string; agents: string[]; confidence: number } | "timeout" = "timeout",
        ) =>
          detectDirectionChange(w.deps, run, {
            store,
            text,
            sourceMessageId: run.sourceMessageId!,
            recent: [],
            standing,
            config,
            judge: async () => ({ answer: pivot, ms: 3, model: "test" }),
            scopeJudge: async (input) => {
              scopes.push(input.thisAgent);
              return { answer: scope as never, ms: 2 };
            },
          });
        const held = async () =>
          (await Promise.all([outreach, aeo, report].map((id) => store.get(id)))).map((row) =>
            Boolean(row?.holdChangeId),
          );
        // The open work the judge sees: W1/W2 Designer's briefs, W3 Chief's brief (newest last).
        const keyOf = async (briefId: string, run: BriefRun, text: string) => {
          let seen = "";
          await detectDirectionChange(w.deps, run, {
            store,
            text,
            sourceMessageId: `probe-${randomUUID()}`,
            recent: [],
            standing,
            config,
            judge: async (input: string) => {
              seen = input;
              return { answer: "error" as const, ms: 1 };
            },
          });
          const title = (await store.get(briefId))!.title;
          return (JSON.parse(seen).open_work as Array<{ key: string; title: string }>).find(
            (item) => item.title === title,
          )!.key;
        };

        // (D1) The judge flags Designer's two briefs; the scope judge is unsure (agent, 0.6):
        // the rule is Chief's own, NOTHING of Designer's is held, no card, Space untouched.
        const words = "From now on use British spelling.";
        const spelling = await w.turn(words);
        const k1 = await keyOf(outreach, spelling, words);
        const k2 = await keyOf(aeo, spelling, words);
        const kept = await detect(
          spelling,
          words,
          reading({
            affected: [
              { key: k1, action: "adapt", reason: "copy" },
              { key: k2, action: "adapt", reason: "copy" },
            ],
          }),
          { scope: "space", agents: [], confidence: 0.6 },
        );
        expect(kept).toMatchObject({
          scope: "agent",
          savedFor: ["Chief"],
          affected: 0,
          unsure: true,
        });
        expect(space.content).toBe(SPACE);
        expect(own.get(w.chief.id)!.content).toContain("[decision british-spelling]");
        expect(own.has(w.designer.id)).toBe(false);
        expect(await held()).toEqual([false, false, false]);
        expect(await w.cards("direction_change")).toHaveLength(0);
        expect(await w.cards("direction_change", w.designerThread.id)).toHaveLength(0);
        expect(await store.changeOfMessage(spelling.sourceMessageId!)).toMatchObject({
          scope: "agent",
          items: [],
          vaultPath: null,
        });

        // (D1) Kept for Chief, the judge flags Designer's brief AND Chief's own: only Chief's own
        // brief is held and listed; the rule is in Chief's list only.
        const tone = "From now on your reports use a warm tone.";
        const toneRun = await w.turn(tone);
        const k3 = await keyOf(report, toneRun, tone);
        const k1b = await keyOf(outreach, toneRun, tone);
        const toned = await detect(
          toneRun,
          tone,
          reading({
            key: "warm-tone",
            statement: "Reports use a warm tone.",
            affected: [
              { key: k1b, action: "adapt", reason: "tone" },
              { key: k3, action: "adapt", reason: "tone" },
            ],
          }),
          { scope: "agent", agents: [], confidence: 0.95 },
        );
        expect(toned).toMatchObject({ scope: "agent", affected: 1 });
        expect(toned?.unsure).toBeUndefined();
        expect(await held()).toEqual([false, false, true]);
        const card = (await w.cards("direction_change")).at(-1)!;
        expect(card.items.map((item) => item.title)).toEqual(["Client report"]);
        expect(space.content).toBe(SPACE);
        expect(own.get(w.chief.id)!.content).toContain("[decision warm-tone]");
        expect(briefInstruction({ active: [], config, pivot: toned } as never)).toContain(
          "for Chief only",
        );
        await decideDirectionChange(w.deps, w.actor, {
          changeId: toned!.changeId,
          undo: true,
          standing,
        });
        expect(await held()).toEqual([false, false, false]);

        // (D1/D2) The agent's standing_set call came first (sure: this agent): the direction
        // step uses THAT decision (no second scope judge), writes no second entry, holds
        // nothing of Designer's and owes him no widen line.
        const csv = 'From now on always add a last row "zz,checked" to your CSV files.';
        const csvRun = await w.turn(csv);
        await withMessageRule(csvRun.sourceMessageId!, async (state) => {
          await decideScopeOnce(state, "standing_set", async () => ({
            scope: "agent",
            botIds: [w.chief.id],
            names: ["Chief"],
            unsure: false,
            basis: "judge",
            ms: 1,
          }));
          await writeOwn(
            own,
            w.chief.id,
            "[rule csv-last-row] 2026-11-30: CSV files end with zz,checked.",
          );
          state.written.set("csv-last-row", {
            key: "csv-last-row",
            scope: "agent",
            botIds: [w.chief.id],
          });
        });
        const judgedBefore = scopes.length;
        const csvKey = await keyOf(outreach, csvRun, csv);
        const csvPivot = await detect(
          csvRun,
          csv,
          reading({
            key: "csv-checked-row",
            statement: "Every CSV file agents produce ends with a zz,checked row.",
            affected: [{ key: csvKey, action: "adapt", reason: "csv" }],
          }),
          { scope: "space", agents: [], confidence: 0.95 },
        );
        expect(scopes.length).toBe(judgedBefore);
        expect(csvPivot).toMatchObject({ scope: "agent", affected: 0 });
        expect(csvPivot?.unsure).toBeUndefined();
        const chiefList = own.get(w.chief.id)!.content;
        expect(chiefList).toContain("csv-last-row");
        expect(chiefList).not.toContain("csv-checked-row");
        expect(space.content).toBe(SPACE);
        expect(await held()).toEqual([false, false, false]);

        // (D2) Space-wide: standing_set wrote the Space's list first; the direction step adds no
        // second line (its card and vault note as before for a Space rule).
        const sunday = "From now on, all agents: never call clients after 8 pm.";
        const sundayRun = await w.turn(sunday);
        const spaceBefore = space.content;
        await withMessageRule(sundayRun.sourceMessageId!, async (state) => {
          state.written.set("no-late-calls", { key: "no-late-calls", scope: "space", botIds: [] });
        });
        const late = await detect(
          sundayRun,
          sunday,
          reading({ key: "late-calls", statement: "Agents never call clients after 8 pm." }),
        );
        expect(late?.scope).toBeUndefined();
        expect(space.content).toBe(spaceBefore);
        expect((await store.changeOfMessage(sundayRun.sourceMessageId!))!.scope).toBe("space");

        // (D4) "Undo that Sunday rule: remove both keys": the agent removed the key; the judge
        // reads the rule turned around ("may ... again") replacing it. Nothing is recorded.
        const judgedAtUndo = scopes.length;
        const undo = "Undo that Sunday rule: remove both keys.";
        const undoRun = await w.turn(undo);
        await withMessageRule(undoRun.sourceMessageId!, async (state) => {
          state.removed.add("no-sunday-messages");
        });
        const counter = await detect(
          undoRun,
          undo,
          reading({
            replacesKey: "no-sunday-messages",
            key: "no-sunday-messages",
            statement: "Agents may message clients on Sundays again.",
          }),
          { scope: "space", agents: [], confidence: 0.95 },
        );
        expect(counter).toBeUndefined();
        expect(space.content).not.toContain("again");
        // A removal is never scope-judged: it acts where the key lives.
        expect(scopes).toHaveLength(judgedAtUndo);
        expect(await store.changeOfMessage(undoRun.sourceMessageId!)).toBeUndefined();
        // The same message from another process: the run's own revision rows tell it.
        const fresh = await w.turn(undo);
        await recordRemovalRevision(w, fresh, SPACE);
        resetMessageRules();
        expect(
          await detect(
            fresh,
            undo,
            reading({
              replacesKey: "no-sunday-messages",
              key: "no-sunday-messages",
              statement: "Agents may message clients on Sundays again.",
            }),
          ),
        ).toBeUndefined();

        // The removal read first by the direction step (the agent has not removed it yet): the key
        // is the Space's, so it is acted on there with no scope judge (the agent's removal then
        // takes the reading back, run-tools-standing \"D4\").
        const first = await w.turn(undo);
        const spaceNow = space.content;
        await detect(
          first,
          undo,
          reading({
            replacesKey: "reports",
            key: "reports",
            statement: "Reports may be long again.",
          }),
          { scope: "agent", agents: [], confidence: 0.95 },
        );
        expect(scopes).toHaveLength(judgedAtUndo);
        expect(own.get(w.chief.id)!.content).not.toContain("may be long");
        expect(space.content).not.toBe(spaceNow);
        // A key in this agent's own list stays there, also with no scope judge.
        const again = "Change your CSV rule: the last row is zz,done now.";
        const ownRun = await w.turn(again);
        const ownChange = await detect(
          ownRun,
          again,
          reading({ key: "csv-last-row", statement: "CSV files end with zz,done." }),
          { scope: "space", agents: [], confidence: 0.99 },
        );
        expect(scopes).toHaveLength(judgedAtUndo);
        expect(ownChange).toMatchObject({ scope: "agent", savedFor: ["Chief"] });
        expect(own.get(w.chief.id)!.content).toContain("CSV files end with zz,done.");
        expect(space.content).not.toContain("zz,done");
      });
    } finally {
      resetMessageRules();
      await w.cleanup();
    }
  }, 120_000);

  // FORK.md 1.64 (live 1130f D3): the direction step was unsure and finished after the reply.
  it("live 1130f D3: a late unsure scope verdict follows as one chat line, never twice", async () => {
    const w = await world("Briefs pivot late line");
    resetMessageRules();
    try {
      await runAsTenant(w.actor, async () => {
        const run = await w.turn("keep reports under one page", { status: "completed" });
        const pivot = {
          changeId: randomUUID(),
          key: "one-page",
          statement: "Reports fit one page.",
          affected: 0,
          scope: "agent" as const,
          savedFor: ["Chief"],
          unsure: true,
        };
        expect(await sendLateScopeLine(w.deps, run, pivot, { pollMs: 5, maxWaitMs: 50 })).toBe(
          true,
        );
        const lines = async () =>
          (
            await w.db.prisma.message.findMany({
              where: { threadId: w.chiefThread.id, role: "bot" },
              select: { blocks: true, runId: true },
            })
          ).flatMap((row) =>
            storedMessageBlocks(row as never).flatMap((block) =>
              block.kind === "text" ? [{ text: block.text, runId: row.runId }] : [],
            ),
          );
        expect(await lines()).toEqual([
          { text: 'Saved for Chief only; say "for all agents" to widen it.', runId: null },
        ]);
        // Once per message: the same verdict again, or a standing_set that told it, adds none.
        await withMessageRule(run.sourceMessageId!, async () => undefined);
        await sendLateScopeLine(w.deps, run, pivot, { pollMs: 5, maxWaitMs: 50 });
        const told = await w.turn("from now on name exports date first", { status: "completed" });
        await withMessageRule(told.sourceMessageId!, async (state) => {
          state.lineTold = true;
        });
        expect(
          await sendLateScopeLine(
            w.deps,
            told,
            { ...pivot, changeId: randomUUID() },
            {
              pollMs: 5,
              maxWaitMs: 50,
            },
          ),
        ).toBe(false);
        expect(await lines()).toHaveLength(1);

        // Wired: a direction verdict later than the first model call sends it after the run.
        const slow = await w.turn("from now on sign reports with my initials");
        let finish!: (value: typeof pivot) => void;
        const verdict = new Promise<typeof pivot>((resolve) => {
          finish = resolve;
        });
        await briefPromptState(w.deps, slow, {
          ownerStartedRun: true,
          config: briefConfig({ BRIEF_GATE_FIRST_CALL_WAIT_MS: "1" }),
          gateJudge: judgeOf(SMALL),
          directionChange: () => verdict,
        });
        await w.db.prisma.run.update({ where: { id: slow.id }, data: { status: "completed" } });
        finish({ ...pivot, changeId: randomUUID() });
        await vi.waitFor(async () => expect(await lines()).toHaveLength(2), { timeout: 10_000 });
      });
    } finally {
      resetMessageRules();
      await w.cleanup();
    }
  }, 60_000);

  // FORK.md 1.64 (live 1130f D6): on his approved brief the decision judge picked the design
  // direction itself ("covered by the brief") and the agent built the final work. The brief's
  // context now says his directions wait, so the decision rule asks him without a judge.
  it("live 1130f D6: the decision context says when HIS brief's directions wait for his pick", async () => {
    const w = await world("Briefs owner pick");
    const config = briefConfig({ BRIEF_GATE_FIRST_CALL_WAIT_MS: "30000" });
    const owner = { ownerStartedRun: true, config };
    try {
      await runAsTenant(w.actor, async () => {
        const store = createBriefStore(w.db.prisma);
        const directions = [
          { title: "Warm editorial", summary: "Serif, cream" },
          { title: "Product", summary: "Screens" },
        ];
        // His brief: rated his, approved on the card, directions posted.
        const logo = await w.turn("make me a logo");
        await briefPromptState(w.deps, logo, { ...owner, gateJudge: judgeOf(LARGE_TASTE) });
        const draft = await writeBrief(w.deps, logo, { ...BRIEF_ARGS, title: "Logo" }, owner);
        const id = String(draft.briefId);
        await applyBriefDecision(w.deps, (await store.get(id))!, "approve", "click");
        const sketch = await w.turn(briefDecisionMessage((await store.get(id))!, "approve"), {
          nonce: `brief:${id}:approve:1`,
        });
        await briefPromptState(w.deps, sketch, owner);
        expect(await writeBrief(w.deps, sketch, { id, directions }, owner)).toMatchObject({
          ok: true,
        });
        expect(await briefContextForDecision(w.deps, sketch, config)).toMatchObject({
          lockedBrief: { key: `brief:${id}`, lockedBy: "owner" },
          directionsWaiting: true,
        });
        // After his pick nothing waits.
        await pickBriefDirection(w.deps, (await store.get(id))!, {
          directionId: (await store.get(id))!.directions[0]!.id,
        });
        expect(
          (await briefContextForDecision(w.deps, sketch, config))?.directionsWaiting,
        ).toBeUndefined();

        // The agent's own brief (medium, no taste): its directions are the agent's to choose.
        const vendors = await w.turn("compare three vendors");
        await briefPromptState(w.deps, vendors, { ...owner, gateJudge: judgeOf(MEDIUM) });
        const self = await writeBrief(
          w.deps,
          vendors,
          { title: "Vendors", goal: "Pick a vendor.", done_when: ["A table"] },
          owner,
        );
        expect((await store.get(String(self.briefId)))!.state).toBe("locked_by_agent");
        await writeBrief(w.deps, vendors, { id: self.briefId, directions }, owner);
        const context = await briefContextForDecision(w.deps, vendors, config);
        expect(context?.lockedBrief?.lockedBy).toBe("agent");
        expect(context?.directionsWaiting).toBeUndefined();
      });
    } finally {
      await w.cleanup();
    }
  }, 60_000);

  // Fork (FORK.md 1.65): his own words settle a brief card; the platform reads them, never the
  // agent. His chat "approve koro" approves, "go with B" picks B, a call's "skip it" skips; an
  // unclear message, a judge that invents his words, or a platform message settles nothing.
  it("1.65: his own words (chat, call) settle a brief card; the agent's tool still cannot", async () => {
    const w = await world("Briefs owner words");
    const config = briefConfig({ BRIEF_GATE_FIRST_CALL_WAIT_MS: "30000" });
    const owner = { ownerStartedRun: true, botName: "Chief", config };
    type WordsInput = { message: string; cards: ReadonlyArray<{ key: string; on: string }> };
    const asked: WordsInput[] = [];
    const words =
      (answer: (input: WordsInput) => Record<string, unknown> | "timeout") =>
      async (input: WordsInput) => {
        asked.push(input);
        const got = answer(input);
        return {
          answer:
            got === "timeout"
              ? ("timeout" as const)
              : ({
                  card: "C1",
                  direction: null,
                  quote: input.message,
                  confidence: 0.95,
                  reason: "",
                  action: "none",
                  ...got,
                } as never),
          ms: 5,
        };
      };
    try {
      await runAsTenant(w.actor, async () => {
        const store = createBriefStore(w.db.prisma);
        const decisionsOf = () =>
          w.db.prisma.$queryRawUnsafe<
            Array<{ source: string; choice: string; reason: string | null; messageId: string }>
          >(
            `SELECT "source", "choice", "reason", "messageId" FROM "decisions" WHERE "spaceId" = $1 AND "source" = 'brief_words' ORDER BY "createdAt"`,
            w.space.id,
          );
        // No card waits: his words are never put to the judge.
        const plain = await w.turn("make me a logo");
        await briefPromptState(w.deps, plain, {
          ...owner,
          gateJudge: judgeOf(LARGE_TASTE),
          wordsJudge: words(() => ({ action: "approve" })),
        });
        expect(asked).toHaveLength(0);
        const draft = await writeBrief(w.deps, plain, { ...BRIEF_ARGS, title: "Logo" }, owner);
        const id = String(draft.briefId);

        // An unclear message: nothing settled, the card still waits, the gate reads it as before.
        const unsure = await w.turn("hmm, maybe. let me think");
        const unsureState = await briefPromptState(w.deps, unsure, {
          ...owner,
          gateJudge: judgeOf(answer({ isWork: false })),
          wordsJudge: words(() => ({ action: "none", quote: "" })),
        });
        expect(asked.at(-1)?.cards).toMatchObject([{ key: "C1", on: "approval" }]);
        expect(unsureState?.settledByWords).toBeUndefined();
        expect(unsureState?.pending?.id).toBe(id);
        expect(briefInstruction(unsureState)).toContain("his words were not clear enough");
        // A judge that "quotes" words he never wrote, or does not answer, settles nothing.
        for (const judge of [
          words(() => ({ action: "approve", quote: "yes approve it" })),
          words(() => "timeout"),
        ]) {
          const run = await w.turn("let me read it tonight");
          expect(
            (await briefPromptState(w.deps, run, { ...owner, wordsJudge: judge }))?.settledByWords,
          ).toBeUndefined();
        }
        // A message the platform sent in his name (his Waiting-on-you answer, read there) is not
        // read again.
        const before = asked.length;
        const relayed = await w.turn('[Answer from "Waiting on you"] approve', {
          nonce: `inbox:x:${w.chief.id}`,
        });
        await briefPromptState(w.deps, relayed, {
          ...owner,
          wordsJudge: words(() => ({ action: "approve" })),
        });
        expect(asked).toHaveLength(before);
        expect((await store.get(id))!.state).toBe("draft");

        // His own clear words in the chat approve it, as his tap would.
        const yes = await w.turn("approve koro");
        const yesState = await briefPromptState(w.deps, yes, {
          ...owner,
          gateJudge: async () => {
            throw new Error("a message that settled a card is not sized");
          },
          wordsJudge: words(() => ({ action: "approve", quote: "approve koro" })),
        });
        expect(yesState?.settledByWords).toMatchObject({
          briefId: id,
          action: "approve",
          quote: "approve koro",
        });
        expect((await store.get(id))!).toMatchObject({
          state: "locked_by_owner",
          stage: "options",
          lockedVia: "text",
        });
        expect((await store.get(id))!.runIds).toContain(yes.id);
        expect(yesState?.pending).toBeUndefined();
        expect(yesState?.active.map((item) => item.brief.id)).toEqual([id]);
        expect(briefInstruction(yesState)).toContain('his words: "approve koro"');
        expect((await w.cards("brief")).at(-1)).toMatchObject({ status: "approved" });
        expect(await decisionsOf()).toMatchObject([
          {
            source: "brief_words",
            choice: "Approve",
            reason: 'His words (in the chat): "approve koro"',
            messageId: yes.sourceMessageId,
          },
        ]);
        // The agent's own call still settles nothing (1.64 D5).
        expect(await writeBrief(w.deps, yes, { id, owner_reply: "approve" }, { ...owner })).toEqual(
          { error: OWNER_ONLY_BRIEF_ERROR },
        );

        // Directions: his "go with B" picks B.
        await writeBrief(
          w.deps,
          yes,
          {
            id,
            directions: [
              { title: "Wordmark", summary: "Type only" },
              { title: "Monogram", summary: "One letter" },
            ],
          },
          owner,
        );
        expect(await writeBrief(w.deps, yes, { id, owner_pick: "B" }, { ...owner })).toMatchObject({
          error: OWNER_ONLY_BRIEF_ERROR,
        });
        const pickB = await w.turn("go with B");
        const pickState = await briefPromptState(w.deps, pickB, {
          ...owner,
          wordsJudge: words(() => ({ action: "pick", direction: "B", quote: "go with B" })),
        });
        expect(asked.at(-1)?.cards).toMatchObject([{ key: "C1", on: "pick" }]);
        expect(pickState?.settledByWords).toMatchObject({ action: "pick" });
        const picked = (await store.get(id))!;
        expect(picked.pickedDirection).toBe(picked.directions[1]!.id);
        expect(picked.stage).toBe("production");
        expect(briefInstruction(pickState)).toContain('Go with direction B "Monogram"');
        expect((await decisionsOf()).at(-1)).toMatchObject({
          choice: "B: Monogram",
          reason: 'His words (in the chat): "go with B"',
        });

        // On a call: his spoken "skip it, just build" skips a second brief, via voice.
        const deck = await w.turn("make the pitch deck");
        await briefPromptState(w.deps, deck, { ...owner, gateJudge: judgeOf(LARGE_TASTE) });
        const deckBrief = await writeBrief(
          w.deps,
          deck,
          { ...BRIEF_ARGS, title: "Pitch deck" },
          owner,
        );
        const spoken = await w.turn("skip it, just build", {
          nonce: `call:c1:${randomUUID()}`,
        });
        const spokenState = await briefPromptState(w.deps, spoken, {
          ...owner,
          voiceCall: true,
          wordsJudge: words(() => ({ action: "skip", quote: "skip it, just build" })),
        });
        expect(spokenState?.settledByWords).toMatchObject({ action: "skip" });
        expect((await store.get(String(deckBrief.briefId)))!).toMatchObject({
          skipped: true,
          lockedVia: "voice",
        });
        expect(briefInstruction(spokenState)).toContain("Any stop or check-in he asked for");
        expect((await decisionsOf()).at(-1)).toMatchObject({
          choice: "Skip the brief, just build",
          reason: 'His words (on a call): "skip it, just build"',
        });
      });
    } finally {
      await w.cleanup();
    }
  }, 60_000);

  // Fork (FORK.md 1.66, live 1130h D1 / N1 / N2): a judge that times out read his typed
  // "approve" as a change; the cards showed "A: A: Forest Vein"; the decision judge answered the
  // agent's "Will you approve brief ...?" itself.
  it("1.66: exact words need no judge, a failed reading is no change, letters once, his card's question is his", async () => {
    const w = await world("Briefs 1.66");
    const config = briefConfig({ BRIEF_GATE_FIRST_CALL_WAIT_MS: "30000" });
    const owner = { ownerStartedRun: true, botName: "Chief", config };
    const asked: string[] = [];
    const failing =
      (failure: "timeout" | "error" | "off") => async (input: { message: string }) => {
        asked.push(input.message);
        return { answer: failure, ms: 12_000 };
      };
    try {
      await runAsTenant(w.actor, async () => {
        const store = createBriefStore(w.db.prisma);
        const decisionsOf = () =>
          w.db.prisma.$queryRawUnsafe<Array<{ choice: string; reason: string | null }>>(
            `SELECT "choice", "reason" FROM "decisions" WHERE "spaceId" = $1 ORDER BY "createdAt"`,
            w.space.id,
          );
        const logo = await w.turn("make me a logo");
        await briefPromptState(w.deps, logo, { ...owner, gateJudge: judgeOf(LARGE_TASTE) });
        const draft = await writeBrief(w.deps, logo, { ...BRIEF_ARGS, title: "Logo" }, owner);
        const id = String(draft.briefId);

        // N2: while its approval card waits, a question of that chat is his (state, not words),
        // also for a run the brief is not bound to.
        const later = await w.turn("what else do you need?");
        expect((await briefContextForDecision(w.deps, later, config))?.cardWaiting).toBe(
          "approval",
        );
        // Without the chat (older callers) the bound draft still counts.
        expect(
          (await briefContextForDecision(w.deps, { id: logo.id, delegatedFromRunId: null }, config))
            ?.cardWaiting,
        ).toBe("approval");

        // D1: the judge times out (or fails) on words that are not exact: nothing is settled, the
        // agent is told it could not be read (not a change), the card still waits.
        for (const failure of ["timeout", "error"] as const) {
          const run = await w.turn("ok looks fine i guess, go on");
          const state = await briefPromptState(w.deps, run, {
            ...owner,
            gateJudge: judgeOf(answer({ isWork: false })),
            wordsJudge: failing(failure),
          });
          expect(state?.settledByWords).toBeUndefined();
          expect(state?.wordsUnread).toBe(true);
          expect(briefInstruction(state)).toContain("could not read his last message");
          expect((await store.get(id))!.state).toBe("draft");
        }
        // No judge configured ("off"): his words stay a normal message, as before 1.65.
        const off = await w.turn("ok looks fine i guess, go on");
        const offState = await briefPromptState(w.deps, off, {
          ...owner,
          gateJudge: judgeOf(answer({ isWork: false })),
          wordsJudge: failing("off"),
        });
        expect(offState?.wordsUnread).toBeUndefined();
        expect(await decisionsOf()).toEqual([]);

        // D1: his exact "Approve." settles the card with no judge at all (one that would fail).
        const judgedBefore = asked.length;
        const yes = await w.turn("Approve.");
        const yesState = await briefPromptState(w.deps, yes, {
          ...owner,
          wordsJudge: failing("timeout"),
        });
        expect(asked).toHaveLength(judgedBefore);
        expect(yesState?.settledByWords).toMatchObject({ briefId: id, action: "approve" });
        expect((await store.get(id))!).toMatchObject({
          state: "locked_by_owner",
          lockedVia: "text",
        });
        expect((await decisionsOf()).at(-1)).toMatchObject({
          choice: "Approve",
          reason: 'His words (in the chat): "Approve."',
        });
        expect((await briefContextForDecision(w.deps, later, config))?.cardWaiting).toBeUndefined();

        // N1: the agent's titles already carry the letter; it is stored, shown and logged once.
        await writeBrief(
          w.deps,
          yes,
          {
            id,
            directions: [
              { title: "A: Forest Vein", summary: "Green, organic" },
              { title: "B: Tea Garden Split", summary: "Two tones" },
            ],
          },
          owner,
        );
        expect((await store.get(id))!.directions.map((d) => [d.letter, d.title])).toEqual([
          ["A", "Forest Vein"],
          ["B", "Tea Garden Split"],
        ]);
        const card = (await w.cards("brief")).at(-1) as { directions?: Array<{ title: string }> };
        expect(card.directions?.map((d) => d.title)).toEqual(["Forest Vein", "Tea Garden Split"]);
        // A row stored before 1.66 is read without the doubled letter.
        await w.db.prisma.$executeRawUnsafe(
          `UPDATE "briefs" SET "directions" = jsonb_set("directions", '{0,title}', '"A: Forest Vein"') WHERE "id" = $1`,
          id,
        );
        expect((await store.get(id))!.directions[0]!.title).toBe("Forest Vein");
        // D1: his exact "b" picks B with no judge; the decision names it once.
        const pickB = await w.turn("b");
        const pickState = await briefPromptState(w.deps, pickB, {
          ...owner,
          wordsJudge: failing("timeout"),
        });
        expect(asked).toHaveLength(judgedBefore);
        expect(pickState?.settledByWords).toMatchObject({ action: "pick" });
        const picked = (await store.get(id))!;
        expect(picked.pickedDirection).toBe(picked.directions[1]!.id);
        expect((await decisionsOf()).at(-1)).toMatchObject({ choice: "B: Tea Garden Split" });
      });
    } finally {
      await w.cleanup();
    }
  }, 60_000);

  // Integration 1129 (part 2): the gate no longer holds the run's first model call.
  // FORK.md 1.57 (live 1129f D20): the agent re-briefed while the direction judge was still
  // thinking; the card is built against the brief as it is when the card is made.
  it("live D20: a brief the agent already replaced is not put on the direction card", async () => {
    const w = await world("Briefs pivot late");
    const config = briefConfig({ BRIEF_GATE_FIRST_CALL_WAIT_MS: "30000" });
    try {
      await runAsTenant(w.actor, async () => {
        const store = createBriefStore(w.db.prisma);
        const standing = standingDoc(
          "# Standing orders\n\n- [decision positioning] 2026-11-24: We sell kites.\n",
        );
        const site = await w.turn("design the kite site");
        const kept = String(
          (
            await writeBrief(
              w.deps,
              site,
              { title: "Kite shop site", goal: "Sell kites.", done_when: ["Home exists"] },
              { ownerStartedRun: true, config },
            )
          ).briefId,
        );
        const other = await w.turn("design the kite logo");
        const replaced = String(
          (
            await writeBrief(
              w.deps,
              other,
              { title: "Kite logo", goal: "A kite logo.", done_when: ["Logo exists"] },
              { ownerStartedRun: true, config },
            )
          ).briefId,
        );
        const pivot = await w.turn("we are a children's toy company now");
        const state = await detectDirectionChange(w.deps, pivot, {
          store,
          text: "we are a children's toy company now",
          sourceMessageId: pivot.sourceMessageId!,
          recent: [],
          standing,
          config,
          judge: async (input: string) => {
            const keys = (JSON.parse(input).open_work as Array<{ key: string; title: string }>).map(
              (entry) => entry,
            );
            // While the judge thinks, the agent writes its brief v2: v1 is superseded.
            await store.update(replaced, { state: "superseded" });
            return {
              answer: {
                directionChange: true,
                confidence: 0.95,
                replacesKey: "positioning",
                key: "positioning",
                statement: "We are a children's toy company.",
                affected: keys.map((entry) => ({
                  key: entry.key,
                  action: "adapt" as const,
                  reason: "",
                })),
                reason: "",
              },
              ms: 9,
              model: "test",
            };
          },
        });
        expect(state?.affected).toBe(1);
        const change = await store.change(state!.changeId);
        expect(change!.items.map((item) => item.refId)).toEqual([kept]);
        expect((await store.get(replaced))!.holdChangeId ?? null).toBeNull();
        expect((await store.get(kept))!.holdChangeId).toBe(change!.id);
      });
    } finally {
      await w.cleanup();
    }
  }, 60_000);

  it("live 1129g D22: a brief replaced AFTER the direction card is taken off it; the card retires when none is left", async () => {
    const w = await world("Briefs pivot after");
    const config = briefConfig({ BRIEF_GATE_FIRST_CALL_WAIT_MS: "30000" });
    try {
      await runAsTenant(w.actor, async () => {
        const store = createBriefStore(w.db.prisma);
        const standing = standingDoc(
          "# Standing orders\n\n- [decision positioning] 2026-11-24: We sell kites.\n",
        );
        const write = async (text: string, title: string) => {
          const turn = await w.turn(text);
          const id = String(
            (
              await writeBrief(
                w.deps,
                turn,
                { title, goal: title, done_when: ["It exists"] },
                { ownerStartedRun: true, config },
              )
            ).briefId,
          );
          return { turn, id };
        };
        const site = await write("design the kite site", "Kite shop site");
        const logo = await write("design the kite logo", "Kite logo");
        const pivotText = "we are a children's toy company now";
        const pivot = await w.turn(pivotText);
        const state = await detectDirectionChange(w.deps, pivot, {
          store,
          text: pivotText,
          sourceMessageId: pivot.sourceMessageId!,
          recent: [],
          standing,
          config,
          judge: async (input: string) => {
            const keys = JSON.parse(input).open_work as Array<{ key: string }>;
            return {
              answer: {
                directionChange: true,
                confidence: 0.95,
                replacesKey: "positioning",
                key: "positioning",
                statement: "We are a children's toy company.",
                affected: keys.map((entry) => ({
                  key: entry.key,
                  action: "adapt" as const,
                  reason: "",
                })),
                reason: "",
              },
              ms: 9,
              model: "test",
            };
          },
        });
        expect(state?.affected).toBe(2);
        const cardOf = async () => {
          const change = (await store.change(state!.changeId))!;
          const message = await w.db.prisma.message.findFirst({ where: { id: change.messageId! } });
          const block = (
            (message?.blocks ?? []) as Array<{
              kind: string;
              items?: Array<{ title: string }>;
              status?: string;
            }>
          ).find((entry) => entry.kind === "direction_change");
          return { change, block };
        };
        // 6 s later the agent re-briefs the logo (v2 replaces v1): the card no longer lists it.
        await writeBrief(
          w.deps,
          await w.turn("re-brief the logo for the toy company"),
          { id: logo.id, title: "Toy logo", goal: "A toy logo.", done_when: ["Logo exists"] },
          { ownerStartedRun: true, config },
        );
        expect((await store.get(logo.id))!.state).toBe("superseded");
        let card = await cardOf();
        expect(card.change.status).toBe("pending");
        expect(card.change.items.map((item) => item.refId)).toEqual([site.id]);
        expect(card.block?.items?.map((item) => item.title)).toEqual(["Kite shop site"]);
        // The last listed brief replaced too: nothing is left to decide, the card is decided.
        await supersedeBrief(w.deps, (await store.get(site.id))!);
        card = await cardOf();
        expect(card.change.items).toEqual([]);
        expect(card.change.status).toBe("decided");
        expect(card.block?.status).toBe("decided");
      });
    } finally {
      await w.cleanup();
    }
  }, 60_000);

  it("a slow gate judge does not hold the first model call; its verdict reaches the first call that needs it", async () => {
    const w = await world("Late gate");
    const SLOW_MS = 1_500;
    const config = briefConfig({ BRIEF_GATE_FIRST_CALL_WAIT_MS: "100" });
    const slow =
      (answer: GateJudgeAnswer | JudgeFailure) =>
      async (): Promise<{ answer: GateJudgeAnswer | JudgeFailure; ms: number; model: string }> => {
        await new Promise((resolve) => setTimeout(resolve, SLOW_MS));
        return { answer, ms: SLOW_MS, model: "test" };
      };
    const owner = { ownerStartedRun: true, botName: "Chief", config };
    const jobs = { enqueue: async () => undefined } as never;
    try {
      resetLateBriefGates();
      await runAsTenant(w.actor, async () => {
        const store = createBriefStore(w.db.prisma);
        // (a) owner_brief arrives late: the prompt is ready at once and says nothing of the gate.
        const big = await w.turn("design the website for our agency");
        const overheads: Array<{ waitMs: number; deferred?: string[] | undefined }> = [];
        let started = Date.now();
        const state = await briefPromptState(w.deps, big, {
          ...owner,
          gateJudge: slow(LARGE_TASTE),
          onJudged: (overhead) => overheads.push(overhead),
        });
        const assembled = Date.now() - started;
        expect(assembled).toBeLessThan(SLOW_MS - 300);
        expect(state?.gate).toBeUndefined();
        expect(briefInstruction(state)).toBeUndefined();
        expect(overheads).toHaveLength(1);
        expect(overheads[0]?.deferred).toEqual(["brief_gate"]);
        expect(overheads[0]!.waitMs).toBeLessThan(SLOW_MS - 300);
        // A reporting tool never waits for the verdict.
        started = Date.now();
        expect(
          await briefToolHold(w.deps, big, "read_file", { consequential: false }, config),
        ).toBeUndefined();
        expect(Date.now() - started).toBeLessThan(SLOW_MS - 300);
        // The first producing call waits for it and is refused once, with the instruction.
        const refused = await briefToolHold(w.deps, big, "shell", { consequential: false }, config);
        expect(refused).toContain("Do NOT start building");
        expect(refused).toContain("brief_write");
        expect(await store.gateOf(big.id, "run_start")).toMatchObject({ verdict: "owner_brief" });
        // Live 1129d (D8): not only the first call. The rest of the step (calls made in parallel)
        // and every later step is held too, until the brief exists and he answered it.
        const parallel = await Promise.all(
          ["write_file", "write_file", "shell", "generate_image"].map((tool) =>
            briefToolHold(w.deps, big, tool, { consequential: false }, config),
          ),
        );
        for (const note of parallel) expect(note).toContain("Do NOT start building");
        expect(
          await briefToolHold(w.deps, big, "brief_write", { consequential: false }, config),
        ).toBeUndefined();
        // The hand-off gate reads the same stored verdict.
        expect(
          (await briefGateForHandoff(w.deps, big, { ownerStartedRun: true, text: "x", config }))
            .refused,
        ).toBe(OWNER_BRIEF_REQUIRED_NOTE);

        // (b) a hand-off that comes before the verdict waits for it.
        const big2 = await w.turn("design the brochure for our agency", {
          bot: w.designer,
          thread: w.designerThread,
        });
        await briefPromptState(w.deps, big2, { ...owner, gateJudge: slow(LARGE_TASTE) });
        started = Date.now();
        expect(
          (await briefGateForHandoff(w.deps, big2, { ownerStartedRun: true, text: "x", config }))
            .refused,
        ).toBe(OWNER_BRIEF_REQUIRED_NOTE);
        expect(Date.now() - started).toBeGreaterThan(SLOW_MS / 2);

        // (c) a small request: the late verdict refuses nothing.
        resetBriefHoldCache();
        const small = await w.turn("fix the typo in the footer");
        const smallState = await briefPromptState(w.deps, small, {
          ...owner,
          gateJudge: slow(SMALL),
        });
        expect(smallState?.gate).toBeUndefined();
        expect(
          await briefToolHold(w.deps, small, "shell", { consequential: false }, config),
        ).toBeUndefined();
        expect(await store.gateOf(small.id, "run_start")).toMatchObject({ verdict: "none" });

        // (d) a judge that fails late: the safe default (the soft self brief) is told once.
        const silent = await w.turn("make the quarterly report");
        await briefPromptState(w.deps, silent, { ...owner, gateJudge: slow("timeout") });
        const soft = await briefToolHold(w.deps, silent, "shell", { consequential: false }, config);
        expect(soft).toContain("the size check did not answer");
        expect(
          await briefToolHold(w.deps, silent, "shell", { consequential: false }, config),
        ).toBeUndefined();

        // The decision judge is told the same verdict; no brief is locked for this work yet.
        expect(await briefContextForDecision(w.deps, big, config)).toEqual({ gate: "owner_brief" });
        // A soft verdict (the judge did not answer) is "not sized"; a small one is "none".
        expect(await briefContextForDecision(w.deps, silent, config)).toEqual({});
        expect(await briefContextForDecision(w.deps, small, config)).toEqual({ gate: "none" });
        // The agent's brief waits for him: still nothing locked. His approval locks it, and a
        // run that carries out a request of this run stands under the same verdict and brief.
        const drafted = await writeBrief(w.deps, big, BRIEF_ARGS, {
          ownerStartedRun: true,
          config,
        });
        expect(drafted).toMatchObject({ ok: true, status: "pending" });
        // Fork (FORK.md 1.66, live 1130h N2): its approval card waits for him.
        expect(await briefContextForDecision(w.deps, big, config)).toEqual({
          gate: "owner_brief",
          cardWaiting: "approval",
        });
        const draft = (await store.get(String(drafted.briefId)))!;
        // While his brief waits, nothing is built (D8: the landing page written before approval).
        expect(
          await briefToolHold(w.deps, big, "write_file", { consequential: false }, config),
        ).toBe(BRIEF_WAITS_OWNER_BUILD_NOTE);
        await applyBriefDecision(w.deps, draft, "approve", "click");
        expect(
          await briefToolHold(w.deps, big, "write_file", { consequential: false }, config),
        ).toBeUndefined();
        const lockedContext = await briefContextForDecision(w.deps, big, config);
        expect(lockedContext).toMatchObject({
          gate: "owner_brief",
          lockedBrief: { key: `brief:${drafted.briefId}`, lockedBy: "owner" },
        });
        expect(lockedContext?.lockedBrief?.text).toContain("Agency website");
        expect(
          await briefContextForDecision(
            w.deps,
            { id: randomUUID(), delegatedFromRunId: big.id },
            config,
          ),
        ).toMatchObject({ gate: "owner_brief", lockedBrief: { key: `brief:${drafted.briefId}` } });

        // (e) the run ended before anything waited for the verdict: the agent is started once
        // more with the instruction, and that run stands under the same verdict.
        const quick = await w.turn("design the logo for our agency");
        await briefPromptState(w.deps, quick, { ...owner, gateJudge: slow(LARGE_TASTE) });
        await w.fixtures.run.update({ where: { id: quick.id }, data: { status: "completed" } });
        for (const id of [big.id, big2.id, small.id, silent.id])
          await w.fixtures.run.update({ where: { id }, data: { status: "completed" } });
        const ended = await settleBriefGateAtTurnEnd(w.deps, quick, { config, jobs });
        expect(ended.continuedRunId).toBeTruthy();
        expect(await store.gateOf(ended.continuedRunId!, "run_start")).toMatchObject({
          verdict: "owner_brief",
          basis: "late_verdict",
        });
        const continued = await w.fixtures.run.findUniqueOrThrow({
          where: { id: ended.continuedRunId! },
          select: { taskId: true },
        });
        const task = await w.fixtures.task.findUniqueOrThrow({
          where: { id: continued.taskId! },
          select: { prompt: true },
        });
        expect(task.prompt).toContain("Do NOT start building");
        // Once only.
        expect(
          (await settleBriefGateAtTurnEnd(w.deps, quick, { config, jobs })).continuedRunId,
        ).toBeUndefined();
      });
    } finally {
      resetLateBriefGates();
      await w.cleanup();
    }
  }, 60_000);
});
