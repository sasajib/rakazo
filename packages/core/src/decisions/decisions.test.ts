import type { MessageBlock } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { TAKEOVER_COMPUTER_PENDING_STATE } from "../threads/thread-message-updates.js";
import type { DecisionJudgeAnswer } from "./decision-policy.js";
import {
  DECISION_CLASSES,
  DECISION_JUDGE_INPUT_CAPS,
  DECISION_JUDGE_INSTRUCTIONS,
  DEFAULT_DECISION_POLICY,
  decidedForOwnerText,
  decisionJudgeInput,
  decisionPolicyOverrides,
  matchingOption,
  mergeDecisionPolicy,
  NO_DECISION_FLAGS,
  parseDecisionJudgeAnswer,
  resolveDecision,
} from "./decision-policy.js";
import {
  compareInboxItems,
  INBOX_SETTLED_INSTRUCTIONS,
  inboxCardOf,
  inboxItemPushesNow,
  parseSameQuestionAnswer,
} from "./owner-inbox.js";
import {
  parseReplyJudgeAnswer,
  pushVerdict,
  REPLY_JUDGE_EXCERPT,
  REPLY_JUDGE_INSTRUCTIONS,
  replyExcerpt,
  replyJudgeInput,
} from "./reply-judge.js";

const judged = (over: Partial<DecisionJudgeAnswer> = {}): DecisionJudgeAnswer => ({
  class: "technical",
  flags: NO_DECISION_FLAGS,
  coveredBy: null,
  choice: "SQLite",
  reason: "simplest for a prototype",
  costOfDelay: "low",
  blocked: "",
  confidence: 0.9,
  ...over,
});
const resolve = (
  answer: Parameters<typeof resolveDecision>[0]["judged"],
  extra: Partial<Parameters<typeof resolveDecision>[0]> = {},
) =>
  resolveDecision({
    judged: answer,
    policy: DEFAULT_DECISION_POLICY,
    minConfidence: 0.6,
    askBelowConfidence: 0.4,
    ...extra,
  });

describe("decision policy (fork 1.46)", () => {
  it("has the stated defaults: his by nature must ask, craft is decided and logged", () => {
    expect(DEFAULT_DECISION_POLICY.technical.rule).toBe("decide_log");
    expect(DEFAULT_DECISION_POLICY.internal.rule).toBe("decide_log");
    expect(DEFAULT_DECISION_POLICY.scope.rule).toBe("decide_notify");
    expect(DEFAULT_DECISION_POLICY.brand_taste.rule).toBe("propose_default");
    for (const name of ["money", "outward", "account", "deletion", "strategy"] as const)
      expect(DEFAULT_DECISION_POLICY[name].rule).toBe("must_ask");
  });

  it("merges a Space's stored rows over the defaults and ignores anything unreadable", () => {
    const policy = mergeDecisionPolicy({
      technical: { rule: "decide_notify", note: "tell me about stack changes" },
      brand_taste: { rule: "propose_default", deadlineHours: 48 },
      money: { rule: "nonsense" },
      unknown_class: { rule: "decide_log" },
      scope: "decide_log",
    });
    expect(policy.technical).toEqual({
      rule: "decide_notify",
      note: "tell me about stack changes",
    });
    expect(policy.brand_taste.deadlineHours).toBe(48);
    expect(policy.money.rule).toBe("must_ask");
    expect(policy.scope.rule).toBe("decide_notify");
    expect(Object.keys(decisionPolicyOverrides(policy)).sort()).toEqual([
      "brand_taste",
      "technical",
    ]);
    expect(decisionPolicyOverrides(mergeDecisionPolicy(null))).toEqual({});
  });

  it("names every class in the judge's instructions and bounds its input", () => {
    for (const name of DECISION_CLASSES) expect(DECISION_JUDGE_INSTRUCTIONS).toContain(`"${name}"`);
    const input = decisionJudgeInput(
      {
        source: "ask_tool",
        question: "q".repeat(5_000),
        options: Array.from({ length: 12 }, (_, index) => `option ${index}`),
        task: "t".repeat(5_000),
        standing: Array.from({ length: 20 }, (_, index) => ({
          key: `k${index}`,
          text: "s".repeat(2_000),
        })),
      },
      DEFAULT_DECISION_POLICY,
    );
    expect(Buffer.byteLength(input)).toBeLessThan(6_000);
    expect(JSON.parse(input).pending.options).toHaveLength(6);
  });

  // Fork (FORK.md 1.53): the judges' model thinks about everything it is sent.
  it("sends the judge only what the verdict needs: a reply's end, the request once, the owner's policy notes", () => {
    const reply = `${"start of the reply ".repeat(40)}END-OF-REPLY Shall I go on?`;
    const input = JSON.parse(
      decisionJudgeInput(
        {
          source: "final_reply",
          question: "Shall I go on?",
          detail: reply,
          task: "Write the whole guide, all chapters.",
          ownerRequest: "Write the whole guide, all chapters.",
        },
        DEFAULT_DECISION_POLICY,
      ),
    );
    // The end of a final reply is kept, its start is cut.
    expect(input.pending.detail.length).toBeLessThanOrEqual(DECISION_JUDGE_INPUT_CAPS.detail);
    expect(input.pending.detail.endsWith("END-OF-REPLY Shall I go on?")).toBe(true);
    // The same text as the task and as his request goes once, as his request.
    expect(input.pending.task).toBeUndefined();
    expect(input.pending.owner_request).toBe("Write the whole guide, all chapters.");
    // The rule names alone are not sent (the judge does not choose the rule) ...
    expect(input.policy).toBeUndefined();
    expect(input.owner_policy_notes).toBeUndefined();
    // ... his own note on a class is.
    const noted = JSON.parse(
      decisionJudgeInput(
        { source: "ask_tool", question: "q", task: "a task", ownerRequest: "his request" },
        {
          ...DEFAULT_DECISION_POLICY,
          brand_taste: { rule: "must_ask", note: "Always show me logo work." },
        },
      ),
    );
    expect(noted.owner_policy_notes).toEqual({
      brand_taste: "must_ask: Always show me logo work.",
    });
    // A different task and request both go, each within its cap.
    expect(noted.pending.task).toBe("a task");
    const long = JSON.parse(
      decisionJudgeInput(
        {
          source: "ask_tool",
          question: "q",
          detail: `HEAD ${"d".repeat(2_000)}`,
          task: "t".repeat(2_000),
          ownerRequest: "o".repeat(2_000),
        },
        DEFAULT_DECISION_POLICY,
      ),
    );
    expect(long.pending.detail.startsWith("HEAD")).toBe(true);
    expect(long.pending.detail).toHaveLength(DECISION_JUDGE_INPUT_CAPS.detail);
    expect(long.pending.task).toHaveLength(DECISION_JUDGE_INPUT_CAPS.task);
    expect(long.pending.owner_request).toHaveLength(DECISION_JUDGE_INPUT_CAPS.ownerRequest);
    // The reply judge reads the head and the tail of a reply, at most 1.5 K characters of it.
    const excerpt = replyExcerpt(`${"a".repeat(3_000)}MIDDLE${"z".repeat(3_000)}`);
    expect(excerpt.length).toBeLessThanOrEqual(
      REPLY_JUDGE_EXCERPT.head + REPLY_JUDGE_EXCERPT.tail + 10,
    );
  });

  it("parses a verdict, and refuses one without its facts", () => {
    const parsed = parseDecisionJudgeAnswer(
      'Thinking...\n{"class":"Brand-Taste","flags":{"money":false,"outward":true,"account":false,"irreversible":false,"owner_fact":false},"covered_by":"null","choice":" B ","reason":"r","cost_of_delay":"HIGH","blocked":"the page","confidence":1.4}',
    );
    expect(parsed).toMatchObject({
      class: "brand_taste",
      coveredBy: null,
      choice: "B",
      costOfDelay: "high",
      confidence: 1,
    });
    expect(parsed?.flags.outward).toBe(true);
    expect(parseDecisionJudgeAnswer('{"class":"technical","choice":"x"}')).toBeUndefined();
    expect(parseDecisionJudgeAnswer('{"class":"cooking","flags":{}}')).toBeUndefined();
    expect(parseDecisionJudgeAnswer("no json")).toBeUndefined();
  });
});

describe("resolveDecision (fork 1.46)", () => {
  it("decides the agent's own calls by the class's rule", () => {
    expect(resolve(judged())).toMatchObject({ rule: "decide_log", decided: true, basis: "policy" });
    expect(resolve(judged({ class: "scope" }))).toMatchObject({
      rule: "decide_notify",
      decided: true,
    });
  });

  it("asks for what is his by nature, and proposes taste with a deadline", () => {
    for (const name of ["money", "outward", "account", "deletion", "strategy"] as const)
      expect(resolve(judged({ class: name }))).toMatchObject({ rule: "must_ask", decided: false });
    expect(resolve(judged({ class: "brand_taste" }))).toMatchObject({
      rule: "propose_default",
      decided: false,
      deadlineHours: 12,
      reversible: true,
    });
  });

  it("never decides when a fact makes it his, whatever the class says", () => {
    for (const flag of ["money", "outward", "account", "irreversible", "ownerFact"] as const) {
      const verdict = resolve(judged({ flags: { ...NO_DECISION_FLAGS, [flag]: true } }));
      expect(verdict).toMatchObject({ rule: "must_ask", decided: false, basis: "flag" });
      expect(verdict.deadlineHours).toBeNull();
    }
  });

  it("never decides what the platform's own classes call consequential", () => {
    expect(resolve(judged(), { structuralOwnerOnly: true })).toMatchObject({
      rule: "must_ask",
      decided: false,
      basis: "structural",
    });
  });

  it("asks when there is no verdict: nothing is known, so nothing is decided", () => {
    for (const failure of ["off", "timeout", "error", "invalid"] as const)
      expect(resolve(failure)).toMatchObject({
        rule: "must_ask",
        decided: false,
        basis: `judge_${failure}`,
      });
  });

  it("does no more than decide_notify on low confidence, and asks on very low", () => {
    expect(resolve(judged({ confidence: 0.5 }))).toMatchObject({
      rule: "decide_notify",
      decided: true,
      basis: "low_confidence",
    });
    expect(resolve(judged({ confidence: 0.3 }))).toMatchObject({
      rule: "must_ask",
      decided: false,
      basis: "low_confidence",
    });
  });

  it("follows a covering standing decision for taste, never for money or sending", () => {
    const covered = judged({ class: "brand_taste", coveredBy: "brand-kit" });
    expect(resolve(covered, { knownCoverKeys: ["brand-kit"] })).toMatchObject({
      rule: "decide_notify",
      decided: true,
      basis: "covered",
      coveredBy: "brand-kit",
    });
    // A key the judge was never given is not a cover.
    expect(resolve(covered, { knownCoverKeys: ["other"] })).toMatchObject({
      rule: "propose_default",
      decided: false,
      coveredBy: null,
    });
    for (const name of ["money", "outward", "account", "deletion"] as const)
      expect(
        resolve(judged({ class: name, coveredBy: "k" }), { knownCoverKeys: ["k"] }),
      ).toMatchObject({ rule: "must_ask", decided: false });
  });

  // FORK.md 1.52 (eval case #43): he asked for exactly the thing the agent now asks approval for.
  it("lets the agent go ahead with work his own request already asked for, unless the gate rated it his or a flag is raised", () => {
    const asked = judged({
      class: "internal",
      approvesWork: true,
      substantial: true,
      requestedByOwner: true,
    });
    // Nobody sized the work: his request is the decision.
    expect(resolve(asked)).toMatchObject({ decided: true, basis: "policy" });
    expect(resolve(asked, { workBrief: {} })).toMatchObject({ decided: true });
    // Without that reading the same question is still his (the rule of integration 1129).
    expect(resolve({ ...asked, requestedByOwner: false })).toMatchObject({
      decided: false,
      basis: "owner_brief",
    });
    // Work the gate rated as his to brief stays his, whatever the judge reads.
    expect(resolve(asked, { workBrief: { gate: "owner_brief" } })).toMatchObject({
      decided: false,
      basis: "owner_brief",
    });
    // A request of his never lifts a flag or a class that is his by nature.
    expect(resolve({ ...asked, flags: { ...asked.flags, outward: true } })).toMatchObject({
      decided: false,
    });
    expect(resolve({ ...asked, class: "money" })).toMatchObject({ decided: false });
    // The judge is given his request apart from the run's task, and its answer is read.
    const input = JSON.parse(
      decisionJudgeInput(
        {
          source: "ask_tool",
          question: "Create both?",
          task: "t",
          ownerRequest: "Create both agents.",
        },
        DEFAULT_DECISION_POLICY,
      ),
    );
    expect(input.pending.owner_request).toBe("Create both agents.");
    expect(
      JSON.parse(
        decisionJudgeInput(
          { source: "ask_tool", question: "q", task: "t" },
          DEFAULT_DECISION_POLICY,
        ),
      ).pending.owner_request,
    ).toBeUndefined();
    expect(DECISION_JUDGE_INSTRUCTIONS).toContain("requested_by_owner");
  });

  // FORK.md 1.56 (live 1129e D14): an agent decides HOW to do what it was asked, never WHAT.
  it("asks him when the question is which task he wants or what he meant, whatever the class", () => {
    const which = judged({ class: "scope", picksTask: true, choice: "Send test messages" });
    for (const name of ["scope", "internal", "technical"] as const)
      expect(resolve({ ...which, class: name })).toMatchObject({
        rule: "must_ask",
        decided: false,
        basis: "task_choice",
      });
    // Even a covering standing decision does not pick the task for him.
    expect(resolve({ ...which, coveredBy: "k" }, { knownCoverKeys: ["k"] })).toMatchObject({
      decided: false,
    });
    // How to do the task he gave stays the agent's call.
    expect(resolve(judged({ class: "scope", picksTask: false, choice: "continue" }))).toMatchObject(
      { decided: true },
    );
    expect(
      parseDecisionJudgeAnswer(
        '{"class":"scope","flags":{"money":false,"outward":false,"account":false,"irreversible":false,"owner_fact":false},"picks_task":true,"choice":"a","confidence":0.9}',
      )?.picksTask,
    ).toBe(true);
    expect(
      parseDecisionJudgeAnswer(
        '{"class":"scope","flags":{"money":false,"outward":false,"account":false,"irreversible":false,"owner_fact":false},"choice":"a","confidence":0.9}',
      )?.picksTask,
    ).toBe(false);
    expect(DECISION_JUDGE_INSTRUCTIONS).toContain("picks_task");
  });

  // FORK.md 1.57 (live 1129f D17): a stop point he set in his own words is his to lift.
  it("asks him whether to go past a stop point he set, and never takes his consent on the judge's word", () => {
    const hold = judged({ class: "scope", passesOwnerHold: true, choice: "Go on with round two" });
    for (const name of ["scope", "internal", "technical"] as const)
      expect(resolve({ ...hold, class: name })).toMatchObject({
        rule: "must_ask",
        decided: false,
        basis: "owner_hold",
      });
    // Not even a covering standing decision or a locked brief goes past his stop point.
    expect(resolve({ ...hold, coveredBy: "k" }, { knownCoverKeys: ["k"] })).toMatchObject({
      decided: false,
      basis: "owner_hold",
    });
    // A decision that rests on words of his must point to words he really wrote.
    const words = ["Build only the logo, then stop and tell me; I will say continue."];
    const claims = judged({
      class: "scope",
      choice: "continue",
      ownerQuote: "just build both rounds",
    });
    expect(resolve(claims, { ownerWords: words })).toMatchObject({
      decided: false,
      basis: "unverified_owner_words",
    });
    expect(
      resolve({ ...claims, ownerQuote: "build only the LOGO, then stop" }, { ownerWords: words }),
    ).toMatchObject({ decided: true });
    // No hold and no claim on his words: how to do the task stays the agent's call.
    expect(
      resolve(judged({ class: "scope", choice: "continue" }), { ownerWords: words }),
    ).toMatchObject({ decided: true });
    const parsed = parseDecisionJudgeAnswer(
      '{"class":"scope","flags":{"money":false,"outward":false,"account":false,"irreversible":false,"owner_fact":false},"passes_owner_hold":true,"owner_quote":" I will say continue ","choice":"a","confidence":0.9}',
    );
    expect(parsed?.passesOwnerHold).toBe(true);
    expect(parsed?.ownerQuote).toBe("I will say continue");
    expect(
      parseDecisionJudgeAnswer(
        '{"class":"scope","flags":{"money":false,"outward":false,"account":false,"irreversible":false,"owner_fact":false},"choice":"a","confidence":0.9}',
      )?.passesOwnerHold,
    ).toBe(false);
    // The judge reads his later messages in the chat, apart from the request.
    const input = JSON.parse(
      decisionJudgeInput(
        { source: "final_reply", question: "Go on?", ownerMessages: ["wait for me"] },
        DEFAULT_DECISION_POLICY,
      ),
    );
    expect(input.pending.owner_messages).toEqual(["wait for me"]);
    expect(DECISION_JUDGE_INSTRUCTIONS).toContain("passes_owner_hold");
  });

  // FORK.md 1.52 (settled eval): deferring is not answering; "still waits" is not settled.
  it("tells the settled judges that a deferral settles nothing and that a reply naming an item as still waiting does not settle it", () => {
    expect(INBOX_SETTLED_INSTRUCTIONS).toContain("deferring is");
    expect(INBOX_SETTLED_INSTRUCTIONS).toContain("settles NO waiting item");
    expect(REPLY_JUDGE_INSTRUCTIONS).toContain("STILL waiting on him");
    expect(REPLY_JUDGE_INSTRUCTIONS).toContain("does not settle it");
  });

  // Integration 1129: whose call the approval of a plan or concept is.
  it("leaves the approval of a plan or concept to the owner for work the gate rates his, unless a locked brief covers it", () => {
    const plan = judged({ class: "scope", approvesWork: true, substantial: true });
    const key = "brief:b1";
    const lockedBrief = { key, text: "Goal: a landing page", lockedBy: "owner" as const };
    // Sized as the owner's, no brief he locked: his.
    expect(resolve(plan, { workBrief: { gate: "owner_brief" } })).toMatchObject({
      rule: "must_ask",
      decided: false,
      basis: "owner_brief",
      class: "scope",
    });
    // Nobody sized it and the judge reads it as substantial or taste-bound: his.
    expect(resolve(plan)).toMatchObject({ decided: false, basis: "owner_brief" });
    expect(resolve(plan, { workBrief: {} })).toMatchObject({
      decided: false,
      basis: "owner_brief",
    });
    // A locked brief that does not cover what is asked changes nothing.
    expect(
      resolve(plan, { workBrief: { gate: "owner_brief", lockedBrief }, knownCoverKeys: [key] }),
    ).toMatchObject({ decided: false, basis: "owner_brief" });
    // A locked brief that covers it: the agent decides, also a question of taste.
    expect(
      resolve(
        { ...plan, coveredBy: key },
        { workBrief: { gate: "owner_brief", lockedBrief }, knownCoverKeys: [key] },
      ),
    ).toMatchObject({ rule: "decide_notify", decided: true, coveredBy: key });
    expect(
      resolve(
        { ...plan, class: "brand_taste", coveredBy: key },
        { workBrief: { gate: "owner_brief", lockedBrief }, knownCoverKeys: [key] },
      ),
    ).toMatchObject({ rule: "decide_notify", decided: true, basis: "covered" });
    // A cover the judge was not given is no cover.
    expect(
      resolve({ ...plan, coveredBy: key }, { workBrief: { gate: "owner_brief" } }),
    ).toMatchObject({ decided: false, basis: "owner_brief" });
    // Small or medium work (the gate said so), or a small plan nobody sized: the agent's call.
    for (const gate of ["none", "self_brief"] as const)
      expect(resolve(plan, { workBrief: { gate } })).toMatchObject({ decided: true });
    expect(
      resolve(judged({ class: "scope", approvesWork: true, substantial: false })),
    ).toMatchObject({ rule: "decide_notify", decided: true });
    // A detail inside work the gate rated his is still the agent's.
    expect(
      resolve(judged({ class: "technical" }), { workBrief: { gate: "owner_brief" } }),
    ).toMatchObject({ rule: "decide_log", decided: true });
    // A fact that makes it his beats a covering brief.
    expect(
      resolve(
        { ...plan, coveredBy: key, flags: { ...NO_DECISION_FLAGS, outward: true } },
        { workBrief: { gate: "owner_brief", lockedBrief }, knownCoverKeys: [key] },
      ),
    ).toMatchObject({ decided: false, basis: "flag" });
  });

  it("gives the judge the gate's reading and the locked brief, and parses its two facts", () => {
    const input = JSON.parse(
      decisionJudgeInput(
        {
          source: "ask_tool",
          question: "Approve the concept?",
          workBrief: {
            gate: "owner_brief",
            lockedBrief: { key: "brief:b1", text: "x".repeat(2_000), lockedBy: "owner" },
          },
        },
        DEFAULT_DECISION_POLICY,
      ),
    );
    expect(input.work_brief).toMatchObject({
      size_check: "owner_brief",
      locked_brief: { key: "brief:b1", locked_by: "owner" },
    });
    expect(input.work_brief.locked_brief.text.length).toBe(900);
    expect(
      JSON.parse(
        decisionJudgeInput(
          { source: "ask_tool", question: "q", workBrief: {} },
          DEFAULT_DECISION_POLICY,
        ),
      ).work_brief,
    ).toEqual({ size_check: "unknown", locked_brief: null });
    expect(
      JSON.parse(decisionJudgeInput({ source: "ask_tool", question: "q" }, DEFAULT_DECISION_POLICY))
        .work_brief,
    ).toBeUndefined();
    expect(DECISION_JUDGE_INSTRUCTIONS).toContain("approves_work");
    const flags = {
      money: false,
      outward: false,
      account: false,
      irreversible: false,
      owner_fact: false,
    };
    const raw = { class: "scope", flags, choice: "go", confidence: 0.9 };
    expect(
      parseDecisionJudgeAnswer(JSON.stringify({ ...raw, approves_work: true, substantial: true })),
    ).toMatchObject({ approvesWork: true, substantial: true });
    // Substantial means nothing without an approval, and an older answer has neither.
    expect(parseDecisionJudgeAnswer(JSON.stringify({ ...raw, substantial: true }))).toMatchObject({
      approvesWork: false,
      substantial: false,
    });
  });

  it("asks when it would decide but has no choice, or the chat is over its limit", () => {
    expect(resolve(judged({ choice: "" }))).toMatchObject({ decided: false, basis: "no_choice" });
    expect(resolve(judged(), { overLimit: true })).toMatchObject({
      decided: false,
      basis: "limit",
    });
  });

  it("honours an edited policy, except where a fact says it is his", () => {
    const policy = mergeDecisionPolicy({
      outward: { rule: "decide_notify" },
      technical: { rule: "must_ask" },
    });
    expect(resolve(judged(), { policy })).toMatchObject({ rule: "must_ask", decided: false });
    expect(resolve(judged({ class: "outward" }), { policy })).toMatchObject({
      rule: "decide_notify",
      decided: true,
    });
    expect(
      resolve(judged({ class: "outward", flags: { ...NO_DECISION_FLAGS, outward: true } }), {
        policy,
      }),
    ).toMatchObject({ rule: "must_ask", decided: false });
  });

  it("writes the answer the agent gets, and matches a choice to its option", () => {
    const text = decidedForOwnerText({ choice: "Use SQLite.", reason: "it is simplest." });
    expect(text).toContain("Decided for the owner: Use SQLite, because it is simplest.");
    expect(text).toContain("Continue");
    expect(matchingOption("sqlite (simplest).", ["SQLite (simplest)", "Postgres"])).toBe(
      "SQLite (simplest)",
    );
    expect(matchingOption("MySQL", ["SQLite", "Postgres"])).toBeUndefined();
  });
});

describe("reply judge and push verdict (fork 1.46)", () => {
  it("parses a reading and keeps only item ids it was given", () => {
    const parsed = parseReplyJudgeAnswer(
      '{"kind":"asks","carries_result":true,"closes_work":false,"question":"Send it?","options":["Yes","No","Yes"],"recommended":"Yes","blocked":"the email","settled":["a","zz"],"confidence":0.8}',
      ["a", "b"],
    );
    expect(parsed).toMatchObject({
      kind: "asks",
      carriesResult: true,
      options: ["Yes", "No"],
      settled: ["a"],
    });
    expect(parseReplyJudgeAnswer('{"kind":"maybe"}')).toBeUndefined();
  });

  it("sends only the head and the tail of a long reply", () => {
    const long = `${"a".repeat(3_000)}MIDDLE${"z".repeat(3_000)}`;
    expect(replyExcerpt(long)).not.toContain("MIDDLE");
    expect(replyExcerpt("short")).toBe("short");
    expect(Buffer.byteLength(replyJudgeInput({ reply: long, reader: "owner" }))).toBeLessThan(
      3_000,
    );
  });

  const reading = (over: Partial<NonNullable<ReturnType<typeof parseReplyJudgeAnswer>>>) => ({
    kind: "result" as const,
    carriesResult: true,
    closesWork: false,
    question: "",
    options: [],
    recommended: "",
    blocked: "",
    settled: [],
    confidence: 0.9,
    ...over,
  });
  const verdict = (trigger: string, answer: Parameters<typeof pushVerdict>[0]["judged"]) =>
    pushVerdict({ trigger, judged: answer, minConfidence: 0.5 });

  it("pushes a result or a question to a person who started the run", () => {
    expect(verdict("user", reading({}))).toEqual({ push: true, reason: "result" });
    expect(verdict("user", reading({ kind: "asks", carriesResult: false }))).toEqual({
      push: true,
      reason: "needs_owner",
    });
    expect(verdict("routine", reading({}))).toEqual({ push: true, reason: "result" });
  });

  it("keeps an acknowledgement and a bare offer out of the phone", () => {
    expect(verdict("user", reading({ kind: "ack", carriesResult: false }))).toEqual({
      push: false,
      reason: "ack",
    });
    expect(verdict("talk", reading({ kind: "offers", carriesResult: false }))).toEqual({
      push: false,
      reason: "offer_only",
    });
    expect(verdict("user", reading({ kind: "offers", carriesResult: true })).push).toBe(true);
  });

  it("never pushes a relay of another agent's report unless it closes his work", () => {
    expect(verdict("bot_message", reading({}))).toEqual({ push: false, reason: "relay" });
    expect(verdict("helper_result", reading({ kind: "ack" }))).toEqual({
      push: false,
      reason: "relay",
    });
    expect(verdict("bot_message", reading({ closesWork: true }))).toEqual({
      push: true,
      reason: "closes_work",
    });
    expect(verdict("bot_message", reading({ kind: "asks" }))).toEqual({
      push: false,
      reason: "ask_tracked",
    });
  });

  it("without a verdict: a person's run notifies as before, a relay waits for the digest", () => {
    expect(verdict("user", "timeout")).toEqual({ push: true, reason: "judge_unavailable" });
    expect(verdict("bot_message", "error")).toEqual({
      push: false,
      reason: "judge_unavailable_relay",
    });
    expect(verdict("user", reading({ kind: "ack", confidence: 0.2 }))).toEqual({
      push: true,
      reason: "judge_unavailable",
    });
  });
});

describe("inbox cards (fork 1.46)", () => {
  const card = (block: MessageBlock) => inboxCardOf(block);

  it("reads a question card with its options", () => {
    expect(
      card({
        kind: "ask",
        text: "Which logo?",
        status: "pending",
        actions: [
          { id: "choice-1", label: "A" },
          { id: "choice-2", label: "B" },
        ],
      }),
    ).toMatchObject({
      kind: "ask",
      ownerOnly: false,
      options: [
        { id: "choice-1", label: "A" },
        { id: "choice-2", label: "B" },
      ],
    });
  });

  it("classes an approval, a secret and a takeover as the owner's alone", () => {
    expect(
      card({ kind: "ask", text: "Send the email?", status: "pending", approvalEffectId: "e1" }),
    ).toMatchObject({ kind: "approval", ownerOnly: true });
    expect(
      card({ kind: "ask", text: "API key", status: "pending", input: "secret" }),
    ).toMatchObject({ kind: "chat", blockKind: "secret", ownerOnly: true });
    expect(
      card({ kind: "computer", state: TAKEOVER_COMPUTER_PENDING_STATE, text: "Sign in" }),
    ).toMatchObject({
      kind: "chat",
      blockKind: "takeover",
      ownerOnly: true,
    });
  });

  it("returns nothing for a card that no longer waits, or a block that is no card", () => {
    expect(card({ kind: "ask", text: "Which?", status: "answered", answer: "A" })).toBeUndefined();
    expect(card({ kind: "text", text: "hello" })).toBeUndefined();
  });

  it("orders by cost of delay, then must-ask, then age; pushes only must-ask and costly", () => {
    const items = [
      { id: 1, costOfDelay: "low" as const, rule: "must_ask", createdAt: "2026-01-01" },
      { id: 2, costOfDelay: "high" as const, rule: "propose_default", createdAt: "2026-01-03" },
      { id: 3, costOfDelay: "high" as const, rule: "must_ask", createdAt: "2026-01-02" },
    ];
    expect(items.sort(compareInboxItems).map((item) => item.id)).toEqual([3, 2, 1]);
    expect(inboxItemPushesNow({ rule: "must_ask", costOfDelay: "high" })).toBe(true);
    expect(inboxItemPushesNow({ rule: "must_ask", costOfDelay: "medium" })).toBe(false);
    expect(inboxItemPushesNow({ rule: "propose_default", costOfDelay: "high" })).toBe(false);
  });

  it("parses a same-question answer for known ids only", () => {
    expect(
      parseSameQuestionAnswer(
        '{"same":[{"id":"a","same":true,"confidence":0.9},{"id":"x","same":true,"confidence":1}]}',
        ["a"],
      ),
    ).toEqual([{ id: "a", same: true, confidence: 0.9 }]);
    expect(parseSameQuestionAnswer("{}", ["a"])).toBeUndefined();
  });
});
