import { describe, expect, it } from "vitest";
import type { Embedder } from "../memory-ledger/embeddings.js";
import { searchKnowledge, WORDS_ONLY_FULL, wordsOnlyScore } from "./search.js";
import type { ChunkHit, KnowledgeStore } from "./store.js";

/** Fork (1.44 follow-up): how word hits and meaning hits are ranked against each other. */
const chunk = (path: string, extra: Partial<ChunkHit> = {}): ChunkHit => ({
  path,
  title: path,
  heading: "",
  text: `text of ${path}`,
  score: 0,
  ...extra,
});

function fakes(input: {
  meaning?: ChunkHit[];
  words?: ChunkHit[];
  notes?: Record<string, number>;
}) {
  const store = {
    keywordSearch: async () => input.words ?? [],
    vectorSearch: async () => input.meaning ?? [],
    noteSimilarities: async (_space: string, _vector: string, paths: string[]) =>
      new Map(paths.flatMap((path) => (input.notes?.[path] ? [[path, input.notes[path]]] : []))),
  } as unknown as KnowledgeStore;
  const embedder: Embedder = { embed: async () => [1, 0, 0] };
  return { store, embedder };
}

const search = (deps: ReturnType<typeof fakes>, withVector = true) =>
  searchKnowledge(
    { store: deps.store, embedder: withVector ? deps.embedder : undefined },
    {
      spaceId: "space",
      query: "how does the orchard get watered",
      timeoutMs: 1_000,
      explain: true,
    },
  );

describe("knowledge vault ranking (fork 1.44 follow-up)", () => {
  it("scores a words-only section by the share of the query it holds and how rare the words are", () => {
    expect(wordsOnlyScore(1, 1)).toBeCloseTo(WORDS_ONLY_FULL);
    // The whole query, but made of words every section has: under the meaning floor.
    expect(wordsOnlyScore(1, 0)).toBeLessThan(0.45);
    // One common word of a long question.
    expect(wordsOnlyScore(0.12, 0.2)).toBeLessThan(0.05);
    expect(wordsOnlyScore(undefined, undefined)).toBe(0);
    expect(wordsOnlyScore(5, 5)).toBeCloseTo(WORDS_ONLY_FULL);
  });

  it("does not let one shared common word outrank, or sit beside, a weak meaning hit", async () => {
    const outcome = await search(
      fakes({
        meaning: [chunk("weak-but-right.md", { score: 0.46 })],
        words: [chunk("shares-how.md", { coverage: 0.12, rarity: 0.2, score: 0.9 })],
      }),
    );
    expect(outcome.results.map((result) => [result.path, result.match])).toEqual([
      ["weak-but-right.md", "meaning"],
    ]);
  });

  it("lists a words-only section that holds a fair share of the query, under the meaning hit", async () => {
    const outcome = await search(
      fakes({
        meaning: [chunk("weak-but-right.md", { score: 0.46 })],
        words: [chunk("half-the-words.md", { coverage: 0.5, rarity: 0.6 })],
      }),
    );
    expect(outcome.results.map((result) => [result.path, result.match])).toEqual([
      ["weak-but-right.md", "meaning"],
      ["half-the-words.md", "words"],
    ]);
    expect(outcome.results[1]?.score).toBeCloseTo(0.24);
  });

  it("puts an exact rare name first, and a section that also matches by meaning before one that does not", async () => {
    const outcome = await search(
      fakes({
        meaning: [chunk("near.md", { score: 0.5 }), chunk("named-and-near.md", { score: 0.47 })],
        words: [
          chunk("named.md", { coverage: 1, rarity: 0.9 }),
          chunk("named-and-near.md", { coverage: 1, rarity: 0.9 }),
        ],
      }),
    );
    expect(outcome.results.map((result) => [result.path, result.match])).toEqual([
      ["named-and-near.md", "both"],
      ["named.md", "words"],
      ["near.md", "meaning"],
    ]);
  });

  it("counts a section just under the meaning floor only when the query's words vouch for it", async () => {
    const outcome = await search(
      fakes({
        meaning: [
          chunk("nearly-with-words.md", { score: 0.42 }),
          chunk("nearly-alone.md", { score: 0.44 }),
          chunk("far-with-words.md", { score: 0.3 }),
        ],
        words: [
          chunk("nearly-with-words.md", { coverage: 0.2, rarity: 0.5 }),
          chunk("far-with-words.md", { coverage: 0.2, rarity: 0.5 }),
        ],
      }),
    );
    expect(outcome.results.map((result) => [result.path, result.match])).toEqual([
      ["nearly-with-words.md", "both"],
    ]);
    expect(outcome.results[0]?.score).toBeCloseTo(0.426);
    expect(outcome.results[0]?.similarity).toBeCloseTo(0.42);
  });

  it("lists every word hit, best coverage first, when there is no vector", async () => {
    const outcome = await search(
      fakes({
        words: [
          chunk("one-word.md", { coverage: 0.1, rarity: 0.3 }),
          chunk("most-words.md", { coverage: 0.8, rarity: 0.7 }),
        ],
      }),
      false,
    );
    expect(outcome.method).toBe("words");
    expect(outcome.results.map((result) => result.path)).toEqual(["most-words.md", "one-word.md"]);
  });
});
