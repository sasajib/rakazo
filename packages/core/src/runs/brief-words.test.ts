import { describe, expect, it } from "vitest";
import type { BriefWordsAnswer, BriefWordsCard } from "./brief-words.js";
import {
  briefWordsJudgeInput,
  decideBriefWords,
  parseBriefWordsAnswer,
  quoteIsHis,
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
