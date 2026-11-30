import { describe, expect, it } from "vitest";
import type { BriefWordsAnswer, BriefWordsCard } from "./brief-words.js";
import {
  briefWordsJudgeInput,
  decideBriefWords,
  exactBriefInboxOption,
  exactBriefWords,
  parseBriefWordsAnswer,
  quoteIsHis,
  stripDirectionMarker,
} from "./brief-words.js";

const approval: BriefWordsCard = { key: "C1", on: "approval", title: "Agency website" };
const pick: BriefWordsCard = {
  key: "C2",
  on: "pick",
  title: "Logo",
  directions: [
    { letter: "A", title: "Wordmark" },
    { letter: "B", title: "Monogram" },
    { letter: "C", title: "Mascot" },
  ],
  recommended: "B",
};
const budget: BriefWordsCard = { key: "C3", on: "budget", title: "Pitch deck" };

const reading = (over: Partial<BriefWordsAnswer>): BriefWordsAnswer => ({
  card: "C1",
  action: "approve",
  direction: null,
  quote: "approve",
  confidence: 0.95,
  reason: "",
  ...over,
});

describe("brief words (FORK.md 1.65): his own words settle a brief card only when clear", () => {
  it("maps clear words to the card's action", () => {
    expect(
      decideBriefWords({ judged: reading({}), cards: [approval], message: "approve" }),
    ).toMatchObject({ action: "approve", basis: "clear", card: { key: "C1" }, quote: "approve" });
    expect(
      decideBriefWords({
        judged: reading({ card: "C2", action: "pick", direction: "b", quote: "go with B" }),
        cards: [approval, pick],
        message: "Ok, go with B.",
      }),
    ).toMatchObject({ action: "pick", direction: "B", card: { key: "C2" } });
    expect(
      decideBriefWords({
        judged: reading({ card: "C3", action: "stop", quote: "stop" }),
        cards: [budget],
        message: "stop",
      }),
    ).toMatchObject({ action: "stop" });
    // Bangla-English: his words, as he wrote them.
    expect(
      decideBriefWords({
        judged: reading({ card: "C2", action: "pick", direction: "B", quote: "B ta nao" }),
        cards: [pick],
        message: "B ta nao bhai",
      }),
    ).toMatchObject({ action: "pick", direction: "B" });
    // No card named: the only card that has the action.
    expect(
      decideBriefWords({
        judged: reading({ card: null, quote: "looks good, go" }),
        cards: [approval, pick],
        message: "looks good, go",
      }),
    ).toMatchObject({ action: "approve", card: { key: "C1" } });
  });

  it("ambiguous, unsure or unverified readings are no action (the safe default)", () => {
    const none = (judged: Parameters<typeof decideBriefWords>[0]["judged"], message = "approve") =>
      decideBriefWords({ judged, cards: [approval, pick, budget], message }).action;
    expect(none(reading({ action: "none", card: null, quote: "" }), "maybe B?")).toBe("none");
    for (const failure of ["timeout", "error", "off", "invalid"] as const)
      expect(none(failure)).toBe("none");
    // Below the bar.
    expect(none(reading({ confidence: 0.6 }))).toBe("none");
    // A card that is not listed, or an action the card does not have.
    expect(none(reading({ card: "C9" }))).toBe("none");
    expect(none(reading({ card: "C1", action: "stop", quote: "approve" }))).toBe("none");
    expect(none(reading({ card: "C3", action: "approve" }))).toBe("none");
    // A pick of a letter that is not on the card, or of no letter.
    expect(
      none(reading({ card: "C2", action: "pick", direction: "D", quote: "D" }), "D please"),
    ).toBe("none");
    expect(none(reading({ card: "C2", action: "pick", direction: null, quote: "approve" }))).toBe(
      "none",
    );
    // The judge's quote must be his words: an invented consent is no action.
    expect(none(reading({ quote: "yes approve it" }), "hmm, let me think about it")).toBe("none");
    expect(none(reading({ quote: "" }))).toBe("none");
    // No card named and two cards could take it: no action.
    const two = decideBriefWords({
      judged: reading({ card: null, action: "approve" }),
      cards: [approval, { ...approval, key: "C2", title: "Other" }],
      message: "approve",
    });
    expect(two).toMatchObject({ action: "none", basis: "unknown_card" });
  });

  it("parses the judge's answer and compares his words letter by letter", () => {
    expect(
      parseBriefWordsAnswer(
        'thinking... {"card":"c2","action":"Pick","direction":"b","quote":"the second one","confidence":0.9,"reason":"x"}',
      ),
    ).toMatchObject({ card: "C2", action: "pick", direction: "B", quote: "the second one" });
    expect(parseBriefWordsAnswer('{"action":"maybe"}')).toBeUndefined();
    expect(parseBriefWordsAnswer("no json")).toBeUndefined();
    expect(parseBriefWordsAnswer('{"action":"none","card":null}')).toMatchObject({
      action: "none",
      card: null,
      confidence: 0,
    });
    expect(quoteIsHis("Go with B", "ok... go with b!")).toBe(true);
    expect(quoteIsHis("approve koro", "Approve koro, thanks")).toBe(true);
    // Not part of a word: "B" is not in "Bob".
    expect(quoteIsHis("B", "ask Bob")).toBe(false);
    const input = JSON.parse(
      briefWordsJudgeInput({ message: "B", cards: [pick], agentLast: "Which one?" }),
    );
    expect(input).toMatchObject({
      owner_message: "B",
      open_cards: [{ key: "C2", kind: "pick", directions: [{ letter: "A" }, {}, {}] }],
      agent_last_message: "Which one?",
    });
  });
});

// Fork (FORK.md 1.66, live 1130h D1 / N1).
describe("brief words 1.66: exact answers need no judge; direction titles carry no letter", () => {
  it("D1: a whole message that is exactly one of a card's answers settles it", () => {
    for (const message of ["approve", "Approve", "  APPROVE! ", "approve."])
      expect(exactBriefWords(message, [approval])).toMatchObject({
        action: "approve",
        basis: "exact",
        card: { key: "C1" },
        confidence: 1,
      });
    expect(exactBriefWords("Skip the brief, just build", [approval])).toMatchObject({
      action: "skip",
    });
    expect(exactBriefWords("skip", [approval, pick, budget])).toMatchObject({ action: "skip" });
    expect(exactBriefWords("stop", [budget])).toMatchObject({
      action: "stop",
      card: { key: "C3" },
    });
    expect(exactBriefWords("Stop here.", [budget])).toMatchObject({ action: "stop" });
    expect(exactBriefWords("continue", [approval, budget])).toMatchObject({ action: "continue" });
    for (const message of ["B", "b.", "B: Monogram", "monogram", "Option B"])
      expect(exactBriefWords(message, [pick])).toMatchObject({
        action: "pick",
        direction: "B",
        basis: "exact",
      });
  });

  it("D1: anything else is left to the judge (never guessed)", () => {
    for (const message of [
      "approve koro",
      "approve but change the audience",
      "don't approve",
      "yes",
      "ok",
      "go",
      "if you think it is good, approve it",
      "stop",
      "D",
      "B or C",
      "approve?",
      "B?",
    ])
      expect(exactBriefWords(message, [approval, pick])).toBeUndefined();
    // A word that fits two cards is not exact.
    const second: BriefWordsCard = { key: "C4", on: "approval", title: "Other" };
    expect(exactBriefWords("approve", [approval, second])).toBeUndefined();
  });

  it("D1: a brief item of Waiting on you maps an exact answer to its option id", () => {
    const item = {
      blockKind: "brief_approval",
      title: "Agency website",
      options: [
        { id: "approve", label: "Approve" },
        { id: "skip", label: "Skip the brief, just build" },
      ],
    };
    expect(exactBriefInboxOption(item, "approve")).toBe("approve");
    expect(exactBriefInboxOption(item, "Skip")).toBe("skip");
    expect(exactBriefInboxOption(item, "approve it")).toBeUndefined();
    const directions = {
      blockKind: "brief_directions",
      title: "Logo",
      options: [
        { id: "d1", label: "A: A: Forest Vein" },
        { id: "d2", label: "B: Tea Garden Split" },
      ],
    };
    expect(exactBriefInboxOption(directions, "b")).toBe("d2");
    expect(exactBriefInboxOption(directions, "Forest Vein")).toBe("d1");
    expect(exactBriefInboxOption(directions, "B ta nao")).toBeUndefined();
    const budgetItem = {
      blockKind: "brief_budget",
      title: "Deck",
      options: [
        { id: "continue", label: "Continue" },
        { id: "stop", label: "Stop here" },
      ],
    };
    expect(exactBriefInboxOption(budgetItem, "STOP")).toBe("stop");
    expect(exactBriefInboxOption({ ...budgetItem, blockKind: "stalled_work" }, "stop")).toBe(
      undefined,
    );
  });

  it("N1: a leading marker of the direction's own letter is dropped", () => {
    expect(stripDirectionMarker("A: Forest Vein", "A")).toBe("Forest Vein");
    expect(stripDirectionMarker("B: Tea Garden Split", "B")).toBe("Tea Garden Split");
    expect(stripDirectionMarker("Direction C - Mascot", "C")).toBe("Mascot");
    expect(stripDirectionMarker("(A) Wordmark", "A")).toBe("Wordmark");
    expect(stripDirectionMarker("a. wordmark", "A")).toBe("wordmark");
    expect(stripDirectionMarker("Option B: Monogram", "B")).toBe("Monogram");
    // Kept: another letter, a word that starts with the letter, only the marker.
    expect(stripDirectionMarker("B: Monogram", "A")).toBe("B: Monogram");
    expect(stripDirectionMarker("A-Frame cabin", "A")).toBe("A-Frame cabin");
    expect(stripDirectionMarker("A.I. tools", "A")).toBe("A.I. tools");
    expect(stripDirectionMarker("A Team", "A")).toBe("A Team");
    expect(stripDirectionMarker("A:", "A")).toBe("A:");
  });
});
