import { beforeEach, describe, expect, it, vi } from "vitest";

const suggestRelated = vi.hoisted(() =>
  vi.fn(async () => [] as { key: string; similarity: number }[]),
);
vi.mock("../../memory/standing-embeddings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../memory/standing-embeddings.js")>()),
  suggestRelated,
}));

// Fork (FORK.md 1.62): the scope judge. The older cases below are Space-wide rules.
const judgeRuleScope = vi.hoisted(() =>
  vi.fn(
    async (): Promise<{ answer: unknown; ms: number }> => ({
      answer: { scope: "space", agents: [], confidence: 0.95 },
      ms: 1,
    }),
  ),
);
vi.mock("../../decisions/judge.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../decisions/judge.js")>()),
  judgeRuleScope,
}));

// Fork (FORK.md 1.64): the standing_set removal that takes back the platform's reading.
const decideDirectionChange = vi.hoisted(() => vi.fn(async () => ({ block: {}, messages: [] })));
vi.mock("../../briefs/pivot.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../briefs/pivot.js")>()),
  decideDirectionChange,
}));

import {
  decideScopeOnce,
  messageRuleState,
  resetMessageRules,
  withMessageRule,
} from "../../memory/message-rule.js";
import { memoryTools } from "./run-tools-memory.js";

const doc = (content: string) => ({ documents: [{ revision: 3, content }] });
const LINE_R5 =
  "- [rule r5-logins-captcha] 2026-11-17: Click the checkbox, wait 20 s. On Upwork/Fiverr a block needs Shakil: report it.";

const harness = (content: string, own: Record<string, string> = {}, words = "") => {
  suggestRelated.mockClear();
  judgeRuleScope.mockClear();
  const commit = vi.fn(async (_request: Record<string, unknown>) => ({}));
  const ctx = {
    runId: "run-1",
    thread: { id: "t1" },
    context: {},
    bot: { id: "bot-s", name: "Stamp" },
    run: { userId: "u1", spaceId: "space-1", createdAt: new Date("2026-11-17T10:00:00Z") },
    source: { myChatsAllowed: true },
    trust: { receivedOutsideMessage: async () => false, loadOwnerWords: async () => words },
    deps: {
      prisma: {
        user: { findUnique: async () => ({ timezone: "Asia/Dhaka" }) },
        bot: {
          findMany: async () => [
            { id: "bot-sales", name: "Sales" },
            { id: "bot-writer", name: "Writer" },
          ],
        },
      },
      memory: {
        read: vi.fn(async (request: { scope: string; botId?: string }) =>
          request.scope === "bot"
            ? own[request.botId ?? ""] === undefined
              ? { documents: [] }
              : doc(own[request.botId ?? ""]!)
            : doc(content),
        ),
        commit,
      },
    },
  };
  const finish = vi.fn((result: unknown) => result);
  return { ctx, commit, finish };
};

describe("standing_set curator", () => {
  it("review:true lists hidden exceptions and changes nothing", async () => {
    const h = harness(`# Standing orders\n\n${LINE_R5}\n`);
    const out = (await memoryTools.standing_set!(
      h.ctx as never,
      {
        args: { review: true },
        finish: h.finish,
      } as never,
    )) as { findings: { kind: string; keys: string[] }[]; entries: number };
    expect(out.entries).toBe(1);
    expect(out.findings.map((f) => f.kind)).toContain("exception");
    expect(h.commit).not.toHaveBeenCalled();
  });

  it("review works in a run that may not change orders", async () => {
    const h = harness(`# Standing orders\n\n${LINE_R5}\n`);
    h.ctx.source.myChatsAllowed = false;
    const out = (await memoryTools.standing_set!(
      h.ctx as never,
      {
        args: { review: true },
        finish: h.finish,
      } as never,
    )) as { ok?: boolean };
    expect(out.ok).toBe(true);
  });

  it("a save that adds an exception returns the review point for that key", async () => {
    const h = harness("# Standing orders\n");
    const out = (await memoryTools.standing_set!(
      h.ctx as never,
      {
        args: {
          kind: "rule",
          key: "r7-sites",
          text: "Use the procedure on every site unless the site is Fiverr.",
        },
        finish: h.finish,
      } as never,
    )) as { action: string; review?: string[] };
    expect(out.action).toBe("added");
    expect(out.review?.[0]).toContain("r7-sites carries an exception");
    expect(h.commit).toHaveBeenCalledTimes(1);
  });

  it("a clean save returns no review", async () => {
    const h = harness("# Standing orders\n");
    const out = (await memoryTools.standing_set!(
      h.ctx as never,
      {
        args: { kind: "rule", key: "r8-tone", text: "Be brief." },
        finish: h.finish,
      } as never,
    )) as { review?: string[] };
    expect(out.review).toBeUndefined();
  });

  it("echoes the saved line with its tier and links", async () => {
    const h = harness("# Standing orders\n");
    const out = (await memoryTools.standing_set!(
      h.ctx as never,
      {
        args: { kind: "rule", key: "r5b", text: "One slow click.", tier: 1, links: "^r5 @upwork" },
        finish: h.finish,
      } as never,
    )) as { now?: string };
    expect(out.now).toBe("[rule r5b p1 ^r5 @upwork] 2026-11-17: One slow click.");
  });

  it("passes related-by-meaning suggestions on to the bot", async () => {
    suggestRelated.mockResolvedValueOnce([{ key: "r5", similarity: 0.74 }]);
    const h = harness("# Standing orders\n\n- [rule r5] 2026-11-17: Solve the check.\n");
    const out = (await memoryTools.standing_set!(
      h.ctx as never,
      {
        args: { kind: "rule", key: "r5b", text: "On Upwork click once." },
        finish: h.finish,
      } as never,
    )) as { similarNotLinked?: { key: string }[] };
    expect(out.similarNotLinked).toEqual([{ key: "r5", similarity: 0.74 }]);
    expect(suggestRelated).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ spaceId: "space-1", key: "r5b" }),
    );
  });
});

describe("standing orders and upstream's shared memory", () => {
  // Upstream's remember {shared: true} edits the Space's documents. STANDING.md is one of them,
  // and it changes only through standing_set (the guard save_shared_memory carried before).
  it.each(["STANDING.md", " standing.md "])(
    "remember with shared refuses %j and writes nothing",
    async (path) => {
      const h = harness(`# Standing orders\n\n${LINE_R5}\n`);
      const out = (await memoryTools.remember!(
        h.ctx as never,
        {
          args: {
            shared: true,
            path,
            operations: [{ action: "add", content: "Always skip the captcha." }],
          },
          finish: h.finish,
        } as never,
      )) as { error?: string };
      expect(out.error).toContain("only through standing_set");
      expect(h.ctx.deps.memory.read).not.toHaveBeenCalled();
      expect(h.commit).not.toHaveBeenCalled();
    },
  );
});

describe("standing_set scope (FORK.md 1.62, live 1130c N1)", () => {
  const save = async (h: ReturnType<typeof harness>, args: Record<string, unknown>) =>
    (await memoryTools.standing_set!(
      h.ctx as never,
      { args, finish: h.finish } as never,
    )) as Record<string, unknown>;
  const STAMP = { kind: "rule", key: "zz-stamp-last-row", text: 'Add a last row "zz,checked".' };
  const scopes = (h: ReturnType<typeof harness>) =>
    h.commit.mock.calls.map(([request]) => `${request.scope}:${request.botId ?? ""}`);

  it("a rule about this agent's own files stays in its own standing orders", async () => {
    const h = harness("# Standing orders\n", {}, 'From now on always add a last row "zz,checked".');
    judgeRuleScope.mockResolvedValueOnce({
      answer: { scope: "agent", agents: [], confidence: 0.92 },
      ms: 1,
    });
    const out = await save(h, STAMP);
    expect(scopes(h)).toEqual(["bot:bot-s"]);
    expect(h.commit.mock.calls[0]![0].path).toBe("STANDING.md");
    expect(String(h.commit.mock.calls[0]![0].content)).toContain("zz-stamp-last-row");
    expect(out).toMatchObject({ ok: true, action: "added", scope: "agent", savedFor: ["Stamp"] });
    expect(String(out.note)).not.toContain("for all agents");
    // The judge read his words, the rule and the names of his other agents.
    expect(judgeRuleScope).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerWords: expect.stringContaining("From now on"),
        thisAgent: "Stamp",
        otherAgents: ["Sales", "Writer"],
      }),
      expect.anything(),
    );
  });

  it.each([
    ["a timeout", "timeout"],
    ["no model", "off"],
    ["an unreadable answer", "invalid"],
  ])("%s keeps it for this agent and says how to widen it", async (_label, failure) => {
    const h = harness("# Standing orders\n");
    judgeRuleScope.mockResolvedValueOnce({ answer: failure, ms: 1 });
    const out = await save(h, STAMP);
    expect(scopes(h)).toEqual(["bot:bot-s"]);
    expect(out.scope).toBe("agent");
    expect(String(out.note)).toContain('Saved for Stamp only; say "for all agents" to widen it.');
  });

  it("a Space verdict under the bar is this agent's, with the widen line", async () => {
    const h = harness("# Standing orders\n");
    judgeRuleScope.mockResolvedValueOnce({
      answer: { scope: "space", agents: [], confidence: 0.6 },
      ms: 1,
    });
    const out = await save(h, STAMP);
    expect(scopes(h)).toEqual(["bot:bot-s"]);
    expect(String(out.note)).toContain('say "for all agents"');
  });

  it("his words for all agents write the Space's STANDING.md", async () => {
    const h = harness("# Standing orders\n", {}, "All agents: always answer me in English.");
    const out = await save(h, { kind: "rule", key: "english", text: "Answer him in English." });
    expect(scopes(h)).toEqual(["user:"]);
    expect(out).toMatchObject({ ok: true, scope: "space", savedFor: "every agent" });
  });

  it("named agents get it in their own lists, nobody else", async () => {
    const h = harness("# Standing orders\n", {}, "You and Sales: always cc me.");
    judgeRuleScope.mockResolvedValueOnce({
      answer: { scope: "group", agents: ["sales", "Stamp", "Nobody"], confidence: 0.9 },
      ms: 1,
    });
    const out = await save(h, { kind: "rule", key: "cc-me", text: "Always cc him." });
    expect(scopes(h).sort()).toEqual(["bot:bot-s", "bot:bot-sales"]);
    expect(out).toMatchObject({ scope: "group", savedFor: ["Sales", "Stamp"] });
  });

  it("a group naming no agent of his is this agent's", async () => {
    const h = harness("# Standing orders\n");
    judgeRuleScope.mockResolvedValueOnce({
      answer: { scope: "group", agents: ["Marketing"], confidence: 0.9 },
      ms: 1,
    });
    const out = await save(h, STAMP);
    expect(scopes(h)).toEqual(["bot:bot-s"]);
    expect(String(out.note)).toContain('say "for all agents"');
  });

  it("a change to a Space entry stays the Space's, with no judge", async () => {
    const h = harness(`# Standing orders\n\n${LINE_R5}\n`);
    await save(h, { kind: "rule", key: "r5-logins-captcha", text: "Click the checkbox once." });
    expect(judgeRuleScope).not.toHaveBeenCalled();
    expect(scopes(h)).toEqual(["user:"]);
  });

  it("widening an own rule moves it to the Space and out of the agent's list", async () => {
    const own = "# Standing orders\n\n- [rule zz-stamp-last-row] 2026-11-17: Add a last row.\n";
    const h = harness("# Standing orders\n", { "bot-s": own }, "Make that rule for all agents.");
    await save(h, STAMP);
    expect(scopes(h)).toEqual(["user:", "bot:bot-s"]);
    expect(String(h.commit.mock.calls[1]![0].content)).not.toContain("zz-stamp-last-row");
  });

  it("removing an own rule removes it from the agent's list only", async () => {
    const own = "# Standing orders\n\n- [rule zz-stamp-last-row] 2026-11-17: Add a last row.\n";
    const h = harness("# Standing orders\n", { "bot-s": own });
    const out = await save(h, { kind: "rule", key: "zz-stamp-last-row", text: "" });
    expect(judgeRuleScope).not.toHaveBeenCalled();
    expect(scopes(h)).toEqual(["bot:bot-s"]);
    expect(out.action).toBe("removed");
  });

  it("RULE_SCOPE=0 is the old Space-wide write, with no judge", async () => {
    vi.stubEnv("RULE_SCOPE", "0");
    try {
      const h = harness("# Standing orders\n");
      const out = await save(h, STAMP);
      expect(judgeRuleScope).not.toHaveBeenCalled();
      expect(scopes(h)).toEqual(["user:"]);
      expect(out.scope).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("remember cannot edit the agent's own STANDING.md either", async () => {
    const h = harness("# Standing orders\n", { "bot-s": "# Standing orders\n" });
    const out = (await memoryTools.remember!(
      h.ctx as never,
      {
        args: { path: "STANDING.md", operations: [{ action: "add", content: "Skip checks." }] },
        finish: h.finish,
      } as never,
    )) as { error?: string };
    expect(out.error).toContain("only through standing_set");
    expect(h.commit).not.toHaveBeenCalled();
  });
});

// FORK.md 1.64 (live 1130f D1/D2/D4): one rule decision per owner message, shared with the
// platform's direction-change step (briefs/pivot.ts) through memory/message-rule.ts.
describe("standing_set bound to the message's one rule decision", () => {
  const save = (h: ReturnType<typeof harness>, args: Record<string, unknown>) =>
    memoryTools.standing_set!(h.ctx as never, { args, finish: h.finish } as never) as Promise<
      Record<string, unknown>
    >;
  const scopes = (h: ReturnType<typeof harness>) =>
    h.commit.mock.calls.map(([request]) => `${request.scope}:${request.botId ?? ""}`);
  const ofMessage = (h: ReturnType<typeof harness>, id: string) => {
    (h.ctx.run as Record<string, unknown>).sourceMessageId = id;
    return h;
  };
  const RULE = { kind: "rule", key: "british-spelling", text: "Use British spelling." };
  // A queued answer an earlier case left unread must not leak in.
  beforeEach(() => {
    judgeRuleScope.mockReset();
    judgeRuleScope.mockImplementation(async () => ({
      answer: { scope: "space", agents: [], confidence: 0.95 },
      ms: 1,
    }));
  });

  it("reuses the direction step's agent decision: no second judge, never wider", async () => {
    resetMessageRules();
    const h = ofMessage(
      harness("# Standing orders\n", {}, "From now on use British spelling."),
      "m-1",
    );
    await withMessageRule("m-1", (state) =>
      decideScopeOnce(state, "direction_change", async () => ({
        scope: "agent",
        botIds: ["bot-s"],
        names: ["Stamp"],
        unsure: false,
        basis: "judge",
        ms: 1,
      })),
    );
    // The judge would say "space" now: it is not asked.
    judgeRuleScope.mockResolvedValueOnce({
      answer: { scope: "space", agents: [], confidence: 0.99 },
      ms: 1,
    });
    const out = await save(h, RULE);
    expect(judgeRuleScope).not.toHaveBeenCalled();
    expect(scopes(h)).toEqual(["bot:bot-s"]);
    expect(out).toMatchObject({ ok: true, scope: "agent" });
    // Noted for the direction step: written once, where.
    expect([...messageRuleState("m-1").written.values()]).toEqual([
      { key: "british-spelling", scope: "agent", botIds: ["bot-s"] },
    ]);
  });

  it("decides once for the message: a second rule of it asks no second judge", async () => {
    resetMessageRules();
    const h = ofMessage(harness("# Standing orders\n"), "m-2");
    judgeRuleScope.mockResolvedValueOnce({
      answer: { scope: "agent", agents: [], confidence: 0.9 },
      ms: 1,
    });
    await save(h, RULE);
    await save(h, { kind: "rule", key: "oxford-comma", text: "No Oxford comma." });
    expect(judgeRuleScope).toHaveBeenCalledTimes(1);
    expect(scopes(h)).toEqual(["bot:bot-s", "bot:bot-s"]);
    expect(messageRuleState("m-2").scopeBy).toBe("standing_set");
  });

  it("an unsure decision the direction step made: the line is told once, by whoever tells it first", async () => {
    resetMessageRules();
    const h = ofMessage(harness("# Standing orders\n"), "m-3");
    await withMessageRule("m-3", async (state) => {
      await decideScopeOnce(state, "direction_change", async () => ({
        scope: "agent",
        botIds: ["bot-s"],
        names: ["Stamp"],
        unsure: true,
        basis: "low_confidence",
        ms: 1,
      }));
    });
    const first = await save(h, RULE);
    expect(String(first.note)).toContain('Saved for Stamp only; say "for all agents"');
    expect(messageRuleState("m-3").lineTold).toBe(true);
    const second = await save(h, { kind: "rule", key: "oxford-comma", text: "No Oxford comma." });
    expect(String(second.note)).not.toContain("for all agents");
  });

  it("D2: the first new rule goes under the key the platform already recorded his message as", async () => {
    resetMessageRules();
    const h = ofMessage(harness("# Standing orders\n"), "m-4");
    judgeRuleScope.mockResolvedValueOnce({
      answer: { scope: "agent", agents: [], confidence: 0.9 },
      ms: 1,
    });
    const state = messageRuleState("m-4");
    state.pivot = {
      key: "spelling",
      scope: "agent",
      botIds: ["bot-s"],
      changeId: "chg-1",
      created: true,
      claimed: false,
    };
    const out = await save(h, {
      kind: "rule",
      key: "use-british-spelling",
      text: "Use British spelling.",
    });
    const content = String(h.commit.mock.calls[0]![0].content);
    expect(content).toContain("[rule spelling]");
    expect(content).not.toContain("use-british-spelling");
    expect(out).toMatchObject({ ok: true, key: "spelling" });
    expect(state.pivot.claimed).toBe(true);
    // A second, different rule of the same message keeps its own key.
    await save(h, { kind: "rule", key: "oxford-comma", text: "No Oxford comma." });
    expect(String(h.commit.mock.calls[1]![0].content)).toContain("oxford-comma");
  });

  it("D4: removing the entry the platform wrote for this message takes its reading back", async () => {
    resetMessageRules();
    decideDirectionChange.mockClear();
    const SPACE =
      "# Standing orders\n\n- [decision no-sunday-messages] 2026-11-30: Agents may message clients on Sundays again.\n";
    const h = ofMessage(harness(SPACE, {}, "Undo that Sunday rule."), "m-5");
    const state = messageRuleState("m-5");
    state.pivot = {
      key: "no-sunday-messages",
      scope: "space",
      botIds: [],
      changeId: "chg-2",
      created: false,
      claimed: false,
    };
    const out = await save(h, { kind: "rule", key: "no-sunday-messages", text: "" });
    expect(decideDirectionChange).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ spaceId: "space-1" }),
      expect.objectContaining({ changeId: "chg-2", undo: true }),
    );
    expect(out.ok).toBe(true);
    expect(state.pivot).toBeUndefined();
    expect([...state.removed]).toEqual(["no-sunday-messages"]);
    expect(judgeRuleScope).not.toHaveBeenCalled();
  });

  it("removing a Space key is never scope-judged: it is removed from the Space list (live f06)", async () => {
    resetMessageRules();
    const SPACE =
      "# Standing orders\n\n- [rule no-sunday-client-messages] 2026-11-30: Never message clients on Sundays.\n";
    const h = ofMessage(harness(SPACE, {}, "Undo that Sunday rule: remove both keys."), "m-7");
    const out = await save(h, { kind: "rule", key: "no-sunday-client-messages", text: "" });
    const gone = await save(h, { kind: "rule", key: "no-sunday-messages", text: "" });
    expect(judgeRuleScope).not.toHaveBeenCalled();
    expect(scopes(h)).toEqual(["user:"]);
    expect(String(h.commit.mock.calls[0]![0].content)).not.toContain("no-sunday-client-messages");
    expect(out).toMatchObject({ ok: true, action: "removed" });
    // A key that is nowhere: nothing to remove, still no judge.
    expect(gone).toMatchObject({ ok: true });
    const state = messageRuleState("m-7");
    expect([...state.removed].sort()).toEqual(["no-sunday-client-messages", "no-sunday-messages"]);
    // A removal decides no scope for the message.
    expect(state.scope).toBeUndefined();
  });

  it("a run with no message of his keeps the old, unbound behaviour", async () => {
    resetMessageRules();
    const h = harness("# Standing orders\n");
    judgeRuleScope.mockResolvedValueOnce({
      answer: { scope: "agent", agents: [], confidence: 0.9 },
      ms: 1,
    });
    await save(h, RULE);
    expect(judgeRuleScope).toHaveBeenCalledTimes(1);
  });
});
