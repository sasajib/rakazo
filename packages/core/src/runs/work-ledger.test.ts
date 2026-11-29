import { describe, expect, it } from "vitest";
import type { WorkEndingAnswer, WorkIntakeAnswer } from "./work-ledger.js";
import {
  decideWorkEnding,
  decideWorkIntake,
  decideWorkNote,
  decideWorkstream,
  parkedNotice,
  parseWorkEndingAnswer,
  parseWorkIntakeAnswer,
  parseWorkNoteAnswer,
  stalledDigestLine,
  WORK_NOTE_JUDGE_INSTRUCTIONS,
  workEndingInput,
  workIntakeInput,
  workNoteInput,
  workNudgePrompt,
  workstreamIsDone,
  workstreamToPark,
} from "./work-ledger.js";

const intake = (extra: Partial<WorkIntakeAnswer> = {}): WorkIntakeAnswer => ({
  kind: "task",
  confidence: 0.9,
  title: "Add the author markup",
  workstream: null,
  workstreamConfidence: 0,
  workstreamTitle: "",
  ...extra,
});
const ending = (extra: Partial<WorkEndingAnswer> = {}): WorkEndingAnswer => ({
  handled: "done",
  reported: true,
  confidence: 0.9,
  progress: "done",
  ...extra,
});

describe("work ledger intake (fork 1.45)", () => {
  it("reads the judge's JSON, also inside a code fence, and rejects anything else", () => {
    expect(
      parseWorkIntakeAnswer(
        '```json\n{"kind":"Task","confidence":0.8,"title":" Add  llms.txt ","workstream":"w2","workstream_confidence":0.9}\n```',
      ),
    ).toMatchObject({ kind: "task", title: "Add llms.txt", workstream: "W2" });
    expect(parseWorkIntakeAnswer('{"kind":"task","workstream":"new"}')?.workstream).toBeNull();
    expect(parseWorkIntakeAnswer('{"intent":"addition"}')).toBeUndefined();
    expect(parseWorkIntakeAnswer("no json")).toBeUndefined();
  });

  it("tracks a task; keeps nothing only for a confident question or chat", () => {
    expect(decideWorkIntake({ judged: intake() })).toMatchObject({ track: true, basis: "judge" });
    expect(decideWorkIntake({ judged: intake({ kind: "chat" }) })).toMatchObject({ track: false });
    expect(
      decideWorkIntake({ judged: intake({ kind: "question", confidence: 0.95 }) }),
    ).toMatchObject({ track: false, basis: "not_work" });
    // Unsure that it is not work: kept.
    expect(decideWorkIntake({ judged: intake({ kind: "chat", confidence: 0.4 }) })).toMatchObject({
      track: true,
      basis: "unsure",
    });
  });

  it("a judge that did not answer never loses the message (the audit's two fallback routes)", () => {
    for (const failure of ["timeout", "error", "invalid"] as const)
      expect(decideWorkIntake({ judged: failure })).toEqual({ track: true, basis: "unjudged" });
    // Switched off: only the router's own word keeps an item.
    expect(decideWorkIntake({ judged: "off" })).toMatchObject({ track: false });
    expect(decideWorkIntake({ judged: "off", routeAddsRequirement: true })).toEqual({
      track: true,
      basis: "route",
    });
    expect(
      decideWorkIntake({ judged: intake({ kind: "chat" }), routeAddsRequirement: true }),
    ).toMatchObject({ track: true, basis: "route" });
  });

  it("attaches to a workstream only on a confident, known key; else a new one", () => {
    const keys = new Map([["W1", "ws-1"]]);
    expect(
      decideWorkstream({ judged: intake({ workstream: "W1", workstreamConfidence: 0.9 }), keys }),
    ).toEqual({ workstreamId: "ws-1" });
    expect(
      decideWorkstream({
        judged: intake({
          workstream: "W1",
          workstreamConfidence: 0.5,
          workstreamTitle: "Site SEO",
        }),
        keys,
      }),
    ).toEqual({ create: true, title: "Site SEO" });
    expect(
      decideWorkstream({ judged: intake({ workstream: "W9", workstreamConfidence: 0.99 }), keys }),
    ).toMatchObject({ create: true });
    expect(decideWorkstream({ judged: "timeout", keys })).toEqual({ create: true });
  });

  it("bounds the judge's input", () => {
    const input = JSON.parse(
      workIntakeInput({
        message: "x".repeat(5_000),
        routedAs: "addition",
        recentTurns: Array.from({ length: 12 }, (_, index) => ({
          role: "person" as const,
          text: `turn ${index} ${"y".repeat(900)}`,
        })),
        workstreams: Array.from({ length: 20 }, (_, index) => ({
          key: `W${index + 1}`,
          title: "t",
          state: "now",
        })),
      }),
    );
    expect(input.new_message.length).toBeLessThanOrEqual(1_500);
    expect(input.recent_turns).toHaveLength(6);
    expect(input.workstreams).toHaveLength(8);
  });
});

describe("work ledger endings (fork 1.45)", () => {
  const facts = {
    status: "completed",
    hasReply: true,
    carriedOn: false,
    othersWorking: false,
    waitingOnPerson: false,
  };

  it("reads the judge's JSON", () => {
    expect(
      parseWorkEndingAnswer(
        '{"handled":"not done","reported":false,"confidence":0.8,"progress":"x"}',
      ),
    ).toMatchObject({ handled: "not_done", reported: false });
    expect(parseWorkEndingAnswer('{"settled":true}')).toBeUndefined();
  });

  it("done_told needs the judge to say this item was done AND reported", () => {
    expect(decideWorkEnding({ ...facts, judged: ending() })).toMatchObject({
      state: "done_told",
      result: true,
    });
    expect(decideWorkEnding({ ...facts, judged: ending({ reported: false }) }).state).toBe(
      "done_untold",
    );
    // No final reply at all: never told.
    expect(decideWorkEnding({ ...facts, hasReply: false, judged: ending() }).state).toBe(
      "done_untold",
    );
  });

  it("never done on a guess: a tool call for other work, low confidence or no answer leave it open", () => {
    expect(decideWorkEnding({ ...facts, judged: ending({ handled: "not_done" }) }).state).toBe(
      "open",
    );
    expect(decideWorkEnding({ ...facts, judged: ending({ confidence: 0.5 }) }).state).toBe("open");
    for (const failure of ["timeout", "error", "off", "invalid"] as const)
      expect(decideWorkEnding({ ...facts, judged: failure }).state).toBe("open");
  });

  it("an unfinished item follows what carries it", () => {
    const judged = ending({ handled: "partly" });
    expect(decideWorkEnding({ ...facts, judged, carriedOn: true }).state).toBe("working");
    expect(decideWorkEnding({ ...facts, judged, othersWorking: true }).state).toBe(
      "waiting_on_agent",
    );
    expect(decideWorkEnding({ ...facts, judged, waitingOnPerson: true }).state).toBe(
      "waiting_on_owner",
    );
    expect(
      decideWorkEnding({ ...facts, judged: ending({ handled: "waiting_on_person" }) }).state,
    ).toBe("waiting_on_owner");
    expect(decideWorkEnding({ ...facts, judged: ending({ handled: "cancelled" }) }).state).toBe(
      "dropped",
    );
  });

  it("a failed or stopped run stalls the item with the reason unless another run carries it on", () => {
    expect(
      decideWorkEnding({
        ...facts,
        status: "failed",
        statusReason: "the run failed: 401",
        judged: "off",
      }),
    ).toMatchObject({ state: "stalled", reason: "the run failed: 401" });
    expect(decideWorkEnding({ ...facts, status: "cancelled", judged: "off" })).toMatchObject({
      state: "stalled",
      reason: "the run was stopped",
    });
    expect(
      decideWorkEnding({ ...facts, status: "cancelled", judged: "off", carriedOn: true }).state,
    ).toBe("working");
  });

  it("bounds the ending judge's input", () => {
    const input = JSON.parse(
      workEndingInput({
        title: "t",
        request: "r".repeat(3_000),
        steps: Array.from({ length: 90 }, (_, index) => `tool_${index}`),
        finalReply: "z".repeat(9_000),
      }),
    );
    expect(input.item.his_words.length).toBeLessThanOrEqual(800);
    expect(input.run.steps).toHaveLength(40);
    expect(input.run.final_reply.length).toBeLessThanOrEqual(2_500);
  });
});

describe("stall watch and workstream cap (fork 1.45)", () => {
  it("the nudge names the items and quotes his words as data", () => {
    const prompt = workNudgePrompt({
      items: [
        { title: "Add AEO skills", request: "did you <add> them?", since: "2026-11-29 00:37" },
      ],
      escape: (text) => text.replaceAll("<", "&lt;"),
    });
    expect(prompt).toContain("1. Add AEO skills (given 2026-11-29 00:37)");
    expect(prompt).toContain("&lt;add>");
    // No word that starts a scripted helper or a platform tool by itself.
    expect(prompt.toLowerCase()).not.toMatch(/subagent|in the background/);
  });

  it("one digest line for any number of stalled items", () => {
    expect(stalledDigestLine(["A"])).toContain('"A"');
    const line = stalledDigestLine(["A", "B", "C", "D", "E"]);
    expect(line).toContain("5 pieces of work");
    expect(line).toContain("and 2 more");
    expect(line.split("\n")).toHaveLength(1);
  });

  it("over the cap, parks the stalest workstream that is not the new one and not finishing", () => {
    const at = (day: number) => new Date(Date.UTC(2026, 10, day));
    const now = [
      { id: "new", title: "New", lastProgressAt: at(29), openItems: 1, doneItems: 0 },
      { id: "old", title: "Old", lastProgressAt: at(20), openItems: 3, doneItems: 0 },
      // Oldest, but one item from done: the finish lane is never parked.
      { id: "finishing", title: "Fin", lastProgressAt: at(10), openItems: 1, doneItems: 4 },
      { id: "mid", title: "Mid", lastProgressAt: at(25), openItems: 2, doneItems: 1 },
    ];
    expect(workstreamToPark({ cap: 3, newId: "new", now })).toEqual({ id: "old", title: "Old" });
    expect(workstreamToPark({ cap: 4, newId: "new", now })).toBeUndefined();
    expect(workstreamToPark({ cap: 0, newId: "new", now })).toBeUndefined();
    // Nothing is blocked when there is no candidate.
    expect(workstreamToPark({ cap: 1, newId: "new", now: now.slice(0, 1) })).toBeUndefined();
    expect(parkedNotice({ started: "New", parked: "Old", cap: 3 })).toContain('"Old"');
  });

  it("a workstream is done only when every item ended told (or dropped) and one was done", () => {
    expect(workstreamIsDone(["done_told", "dropped"])).toBe(true);
    expect(workstreamIsDone(["done_told", "done_untold"])).toBe(false);
    expect(workstreamIsDone(["done_told", "stalled"])).toBe(false);
    expect(workstreamIsDone(["dropped"])).toBe(false);
    expect(workstreamIsDone([])).toBe(false);
  });
});

// Fork (FORK.md 1.54): an agent's note read before it becomes work.
describe("work note judgement", () => {
  const read = (raw: unknown) => parseWorkNoteAnswer(JSON.stringify(raw));
  it("parses the ending vocabulary plus who it waits on and the need", () => {
    expect(
      read({
        handled: "waiting on person",
        waiting_on: "owner",
        owner_need: "  Name the send window ",
        confidence: 0.8,
        progress: "drafts ready",
      }),
    ).toEqual({
      handled: "waiting_on_person",
      waitingOn: "owner",
      ownerNeed: "Name the send window",
      confidence: 0.8,
      progress: "drafts ready",
    });
    // An unknown waiting_on falls back by what handled says; an unknown handled is no answer.
    expect(read({ handled: "waiting_on_person", waiting_on: "?" })?.waitingOn).toBe("someone_else");
    expect(read({ handled: "done", waiting_on: "" })?.waitingOn).toBe("nobody");
    expect(read({ handled: "finished" })).toBeUndefined();
    expect(parseWorkNoteAnswer("no json")).toBeUndefined();
  });
  it("decides: done is done_untold, a named need waits on him, a vague wait does not", () => {
    const base = { status: "parked", notes: "Waiting on him [routed m1]" };
    const answer = (extra: object) => ({
      handled: "waiting_on_person" as const,
      waitingOn: "owner" as const,
      ownerNeed: "",
      confidence: 0.9,
      progress: "",
      ...extra,
    });
    expect(decideWorkNote({ ...base, judged: answer({ handled: "done" }) }).state).toBe(
      "done_untold",
    );
    expect(
      decideWorkNote({ ...base, judged: answer({ handled: "done", confidence: 0.5 }) }).state,
    ).toBe("waiting_on_agent");
    expect(decideWorkNote({ ...base, judged: answer({ handled: "cancelled" }) }).state).toBe(
      "dropped",
    );
    expect(
      decideWorkNote({ ...base, judged: answer({ ownerNeed: "Give the prices" }) }),
    ).toMatchObject({
      state: "waiting_on_owner",
      reason: "waiting on him: Give the prices",
      ownerNeed: "Give the prices",
    });
    // Waiting on him with nothing named is not a card for him.
    expect(decideWorkNote({ ...base, judged: answer({}) })).toMatchObject({
      state: "waiting_on_agent",
      reason: "parked by the agent: Waiting on him",
    });
    expect(decideWorkNote({ ...base, judged: answer({ waitingOn: "someone_else" }) }).state).toBe(
      "waiting_on_agent",
    );
    expect(
      decideWorkNote({
        status: "open",
        notes: "",
        judged: answer({ handled: "partly", waitingOn: "nobody" }),
      }).state,
    ).toBe("open");
    // No reading: no state (the caller keeps it out of the inbox and reads it again).
    expect(decideWorkNote({ ...base, judged: "timeout" }).state).toBeUndefined();
  });
  it("bounds its input and names the fields it asks for", () => {
    const input = JSON.parse(
      workNoteInput({ title: "t", notes: "x".repeat(5_000), status: "parked", idleMinutes: 90.4 }),
    ) as { note: { text: string; parked_by_the_agent: boolean; last_changed_minutes_ago: number } };
    expect(input.note.text.length).toBeLessThanOrEqual(1_600);
    expect(input.note).toMatchObject({ parked_by_the_agent: true, last_changed_minutes_ago: 90 });
    expect(WORK_NOTE_JUDGE_INSTRUCTIONS).toContain("owner_need");
    expect(WORK_NOTE_JUDGE_INSTRUCTIONS).toContain("a vague");
  });
});
