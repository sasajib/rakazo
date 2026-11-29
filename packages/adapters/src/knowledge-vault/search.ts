import type { Embedder } from "../memory-ledger/embeddings.js";
import type { ChunkHit, KnowledgeStore } from "./store.js";
import { vectorLiteral } from "./store.js";

export interface KnowledgeSearchResult {
  path: string;
  title: string;
  heading: string;
  excerpt: string;
  /**
   * Found by meaning: cosine similarity (the best section's, blended with the whole note's) plus
   * up to 0.03 for the query words it holds. Found by words only: 0-0.6 by how much of the query
   * the section holds and how rare those words are (`wordsOnlyScore`).
   */
  score: number;
  /** Cosine similarity of the best chunk when it was found by meaning. */
  similarity?: number;
  /** Cosine similarity of the note as a whole (only with `explain`). */
  noteSimilarity?: number;
  /** Share of the query's words in the section (only with `explain`). */
  coverage?: number;
  /** Found by meaning (vector), by words, or both. */
  match: "meaning" | "words" | "both";
}

export interface KnowledgeSearchOutcome {
  results: KnowledgeSearchResult[];
  /** "meaning+words" when the query's vector arrived in time, else "words". */
  method: "meaning+words" | "words";
  ms: number;
}

/**
 * Below this cosine a vector hit is not counted: bge-m3 puts unrelated text at 0.3-0.45 and
 * small talk peaks near 0.47 (FORK.md 1.32), so the nearest note of an unrelated question is
 * not offered as a source. Measured on the vault copy (see the stack report).
 */
export const KNOWLEDGE_MIN_SIMILARITY = 0.45;
const CANDIDATES = 30;
/** What matching words add to a chunk found by meaning (at most: all of the query's words). */
const WORDS_WEIGHT = 0.03;
/**
 * Fork (1.44 follow-up): a chunk found by words only earns its score from the query it covers.
 * All of the query's words, one of them found in a single chunk of the vault: 0.6, above a
 * meaning hit of ordinary strength, so an exact name or title still comes first. One common word
 * of a long question: a few hundredths, far under the meaning floor.
 */
export const WORDS_ONLY_FULL = 0.6;
/** Words-only hits holding less of the query than this are not listed beside meaning results (noise). */
export const WORDS_MIN_COVERAGE = 0.3;
/**
 * A section up to this far under the meaning floor still counts when it also holds some of the
 * query's words (at least WEAK_MEANING_MIN_COVERAGE of them): neither signal is enough alone
 * (an unrelated question's nearest note sits in the same band), together they are.
 */
export const WEAK_MEANING_MARGIN = 0.05;
export const WEAK_MEANING_MIN_COVERAGE = 0.1;

/**
 * The score of a chunk found by words alone: `coverage` (share of the query's words it holds,
 * rare words weighing more, words the vault lacks counting against it) times a factor for how
 * rare its rarest query word is (0.5 for a word in every chunk, 1 for a word in one).
 */
export function wordsOnlyScore(coverage: number | undefined, rarity: number | undefined): number {
  const share = Math.min(Math.max(coverage ?? 0, 0), 1);
  const rare = Math.min(Math.max(rarity ?? 0, 0), 1);
  return WORDS_ONLY_FULL * share * (0.5 + 0.5 * rare);
}
/**
 * How much of a meaning hit's score is the note as a whole (its title and opening) instead of
 * its best section: a long note has a section near almost any question, a note that is about
 * the question is near it as a whole too. Tuned on the vault copy (see the stack report).
 */
export const KNOWLEDGE_NOTE_WEIGHT = 0.5;
const EXCERPT_CHARS = 280;

/** A short excerpt, around the first query word the text contains. */
export function excerptFor(text: string, query: string, size = EXCERPT_CHARS): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= size) return flat;
  const words = (query.toLowerCase().match(/[\p{L}\p{M}\p{N}]{3,}/gu) ?? []).sort(
    (a, b) => b.length - a.length,
  );
  const lower = flat.toLowerCase();
  const at = words.map((word) => lower.indexOf(word)).find((index) => index >= 0) ?? 0;
  const start = Math.max(0, Math.min(at - Math.floor(size / 3), flat.length - size));
  return `${start > 0 ? "…" : ""}${flat.slice(start, start + size).trim()}${start + size < flat.length ? "…" : ""}`;
}

/** "concepts" / "concepts/" / "/concepts" -> "concepts/". */
export function folderPrefix(folder: string | undefined): string | undefined {
  const clean = folder
    ?.trim()
    .replaceAll("\\", "/")
    .replace(/^\/+|\/+$/g, "");
  if (!clean || clean.split("/").some((part) => part === ".." || part.startsWith(".")))
    return undefined;
  return `${clean}/`;
}

/**
 * Hybrid search: the query's vector (nearest chunks by cosine) and its words (stemmed full text,
 * any word; trigram on titles and headings for misspellings), merged with meaning first, one
 * result per note (its best chunk). Never throws for the embedding service: without a vector in
 * `timeoutMs` the search is by words alone and says so.
 */
export async function searchKnowledge(
  deps: { store: KnowledgeStore; embedder: Embedder | undefined },
  input: {
    spaceId: string;
    query: string;
    limit?: number;
    folder?: string;
    timeoutMs: number;
    minSimilarity?: number;
    noteWeight?: number;
    /** Adds `noteSimilarity` to each result (the eval). */
    explain?: boolean;
  },
): Promise<KnowledgeSearchOutcome> {
  const started = Date.now();
  const query = input.query.trim().slice(0, 500);
  const limit = Math.min(Math.max(Math.floor(input.limit ?? 5), 1), 20);
  const folder = folderPrefix(input.folder);
  const minSimilarity = input.minSimilarity ?? KNOWLEDGE_MIN_SIMILARITY;
  const vectorPromise = deps.embedder
    ? deps.embedder.embed(query, AbortSignal.timeout(input.timeoutMs)).catch(() => undefined)
    : Promise.resolve(undefined);
  const [words, vector] = await Promise.all([
    deps.store.keywordSearch(input.spaceId, query, CANDIDATES, folder),
    vectorPromise,
  ]);
  const meaning = vector
    ? (
        await deps.store.vectorSearch(input.spaceId, vectorLiteral(vector), CANDIDATES, folder)
      ).filter((hit) => hit.score >= minSimilarity - WEAK_MEANING_MARGIN)
    : [];
  // The note-level similarity of the notes those chunks belong to. A note without a note
  // vector (not embedded yet) is ranked by its chunk alone.
  const noteWeight = Math.min(Math.max(input.noteWeight ?? KNOWLEDGE_NOTE_WEIGHT, 0), 1);
  const noteSimilarity =
    vector && meaning.length && noteWeight > 0
      ? await deps.store
          .noteSimilarities(input.spaceId, vectorLiteral(vector), [
            ...new Set(meaning.map((hit) => hit.path)),
          ])
          .catch(() => new Map<string, number>())
      : new Map<string, number>();
  // Meaning decides the order: a chunk's score is its cosine similarity blended with its note's
  // (KNOWLEDGE_NOTE_WEIGHT), plus up to WORDS_WEIGHT for the share of the query's words it holds.
  // A chunk found by words alone is scored by that share and the rarity of the words
  // (`wordsOnlyScore`): an exact name beats a weak meaning hit, one shared common word does not,
  // and under WORDS_MIN_COVERAGE it is not listed. Without a vector (service down or slow) words
  // alone decide and every word hit is listed.
  type Entry = {
    hit: ChunkHit;
    score: number;
    similarity?: number;
    coverage?: number;
    byWords: boolean;
    byMeaning: boolean;
  };
  const byChunk = new Map<string, Entry>();
  const weak = new Map<string, number>();
  const key = (hit: ChunkHit) => `${hit.path}\u0000${hit.heading}\u0000${hit.text.slice(0, 64)}`;
  for (const hit of meaning) {
    const whole = noteSimilarity.get(hit.path);
    const score = whole === undefined ? hit.score : hit.score + noteWeight * (whole - hit.score);
    // A section near the question in a note that is not: under the floor it is not a meaning hit
    // by itself. Just under it, it is kept aside: the query's words in it can still vouch for it.
    if (score < minSimilarity) {
      if (score >= minSimilarity - WEAK_MEANING_MARGIN) weak.set(key(hit), score);
      continue;
    }
    byChunk.set(key(hit), {
      hit,
      score,
      similarity: hit.score,
      byWords: false,
      byMeaning: true,
    });
  }
  for (const hit of words) {
    const coverage = Math.min(Math.max(hit.coverage ?? 0, 0), 1);
    const alone = wordsOnlyScore(coverage, hit.rarity);
    const entry = byChunk.get(key(hit));
    if (entry) {
      // Never under a section that holds the same words without the meaning match.
      entry.score = Math.max(entry.score, alone) + WORDS_WEIGHT * coverage;
      entry.coverage = coverage;
      entry.byWords = true;
    } else if (weak.has(key(hit)) && coverage >= WEAK_MEANING_MIN_COVERAGE) {
      // Two weak signals that agree: nearly a meaning hit, and it holds some of the query's words.
      const similarity = weak.get(key(hit)) ?? 0;
      byChunk.set(key(hit), {
        hit,
        score: Math.max(similarity, alone) + WORDS_WEIGHT * coverage,
        similarity,
        coverage,
        byWords: true,
        byMeaning: true,
      });
    } else if (!vector || coverage >= WORDS_MIN_COVERAGE)
      byChunk.set(key(hit), { hit, score: alone, coverage, byWords: true, byMeaning: false });
  }
  // One result per note: its best chunk.
  const byNote = new Map<string, Entry>();
  for (const entry of [...byChunk.values()].sort((a, b) => b.score - a.score)) {
    if (!byNote.has(entry.hit.path)) byNote.set(entry.hit.path, entry);
  }
  const ranked = [...byNote.values()].sort((a, b) => b.score - a.score).slice(0, limit);
  return {
    method: vector ? "meaning+words" : "words",
    ms: Date.now() - started,
    results: ranked.map((entry) => ({
      path: entry.hit.path,
      title: entry.hit.title,
      heading: entry.hit.heading,
      excerpt: excerptFor(entry.hit.text, query),
      score: Math.round(entry.score * 1000) / 1000,
      ...(entry.similarity === undefined
        ? {}
        : { similarity: Math.round(entry.similarity * 1000) / 1000 }),
      ...(input.explain && entry.byWords
        ? { coverage: Math.round((entry.coverage ?? 0) * 1000) / 1000 }
        : {}),
      ...(input.explain && noteSimilarity.has(entry.hit.path)
        ? {
            noteSimilarity: Math.round((noteSimilarity.get(entry.hit.path) ?? 0) * 1000) / 1000,
          }
        : {}),
      match: entry.byMeaning && entry.byWords ? "both" : entry.byMeaning ? "meaning" : "words",
    })),
  };
}
