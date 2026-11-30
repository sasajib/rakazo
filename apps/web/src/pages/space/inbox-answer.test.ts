import { describe, expect, it } from "vitest";
import { cardTakesTypedAnswer } from "./inbox-answer";

describe("cardTakesTypedAnswer (FORK.md 1.60)", () => {
  const agent = [{ botId: "b1" }];
  it("an owner_need work card takes his words: they are what it asked for", () => {
    expect(cardTakesTypedAnswer({ kind: "work", blockKind: "owner_need", askers: agent })).toBe(
      true,
    );
    expect(cardTakesTypedAnswer({ kind: "work", blockKind: "owner_need", askers: [] })).toBe(true);
  });
  it("a direction or parked card takes them only with an agent to give them to", () => {
    expect(cardTakesTypedAnswer({ kind: "direction", askers: agent })).toBe(true);
    expect(cardTakesTypedAnswer({ kind: "direction", askers: [{ botId: "" }] })).toBe(false);
    expect(cardTakesTypedAnswer({ kind: "work", blockKind: "parked_workstream", askers: [] })).toBe(
      false,
    );
  });
  it("a chat-only card never does", () => {
    expect(cardTakesTypedAnswer({ kind: "chat", askers: agent })).toBe(false);
  });
});
