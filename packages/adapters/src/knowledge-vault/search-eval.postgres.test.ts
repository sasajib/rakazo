import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createDb, runAsSystem, runAsTenant } from "@rakazo/db";
import { describe, expect, it } from "vitest";
import { knowledgeConfig } from "./config.js";
import { knowledgeEmbedder } from "./embed.js";
import { runKnowledgeIndexPass } from "./indexer.js";
import { searchKnowledge } from "./search.js";
import { createKnowledgeStore } from "./store.js";

/**
 * Fork (1.44): search quality and latency against the REAL embedding endpoint on a COPY of the
 * owner's vault. Read-only calls to the endpoint; skipped unless KNOWLEDGE_VAULT_EVAL_PATH and
 * KNOWLEDGE_VAULT_EVAL_EMBEDDINGS_URL are set (and a database, as for every postgres test).
 * Writes its report to KNOWLEDGE_VAULT_EVAL_OUT when set.
 */
const vault = process.env.KNOWLEDGE_VAULT_EVAL_PATH;
const url = process.env.KNOWLEDGE_VAULT_EVAL_EMBEDDINGS_URL;
const live =
  process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL && vault && url
    ? describe
    : describe.skip;

/** Paraphrased questions (few or no words shared with the note) and the note that answers each. */
export const EVAL_QUERIES: Array<[query: string, expected: string]> = [
  ["how do public web addresses reach services on my home machine", "concepts/bee-server-setup.md"],
  ["how many processor cores and how much RAM does the box have", "concepts/bee-server-setup.md"],
  ["which chat platforms is my personal assistant hooked up to", "concepts/hermes-agent-setup.md"],
  ["where does the assistant keep its long-term memories", "concepts/hermes-agent-setup.md"],
  [
    "a firm whose online shop software business I want to copy",
    "concepts/metasoft-ecommerce-saas-lead.md",
  ],
  ["price list of local web store platforms in BD", "comparisons/bd-ecommerce-store-builders.md"],
  ["bot that buys and sells shares in my broker account", "entities/langalpha.md"],
  ["Tencent's assistant for many users that runs on one small database", "entities/octop.md"],
  ["software that turns one idea into a finished film with narration", "entities/openmontage.md"],
  [
    "agent that plugs a language model into messaging apps people already use",
    "entities/jiuwenswarm.md",
  ],
  [
    "general helper bot written in Microsoft's typed JS that runs with no setup",
    "entities/cindy.md",
  ],
  ["links I sent to myself on my phone messenger in October", "concepts/whatsapp-saved-links.md"],
  [
    "beginner explainer on how brain-inspired learning models are structured",
    "Clips/2026-11-06 - But what is a neural network Deep learning chapter 1.md",
  ],
  [
    "what is new in the latest version of my assistant software",
    "Clips/2026-11-06 - Release Hermes Agent v0.23.0 — The Hearth Release · NousRese.md",
  ],
  [
    "secret options in the video streaming phone app",
    "Clips/2026-11-12 - 10 hidden YouTube app settings.md",
  ],
];

/** Exact names and numbers: the words half must still put the right note first. */
const EXACT: Array<[query: string, expected: string]> = [
  ["Zatiq Pro price", "comparisons/bd-ecommerce-store-builders.md"],
  ["glm-5.3-flash", "concepts/bee-server-setup.md"],
  ["hermes-pgvector 5434", "concepts/hermes-agent-setup.md"],
  ["MoneyPrinterTurbo", "entities/openmontage.md"],
  ["GrimNej short", "entities/langalpha.md"],
];

/** Questions the vault cannot answer: nothing should come back by meaning. */
const UNRELATED = [
  "recipe for a chocolate cake",
  "who won the football world cup in 1998",
  "how do I renew my passport",
];

live("knowledge vault search eval (real embeddings, vault copy)", () => {
  it("measures hit@1 / hit@3 and latency of paraphrased questions", {
    timeout: 600_000,
  }, async () => {
    const { prisma, pool } = createDb(process.env.DATABASE_URL!);
    // KNOWLEDGE_VAULT_EVAL_KEEP=1 keeps the index between runs (fixed ids), so tuning re-runs only the queries.
    const keep = process.env.KNOWLEDGE_VAULT_EVAL_KEEP === "1";
    const id = keep ? "kb-eval-kept" : `kb-eval-${randomUUID()}`;
    const spaceId = `${id}-space`;
    const organizationId = `${id}-org`;
    const userId = `${id}-user`;
    const system = <T>(fn: () => Promise<T>) => runAsSystem("eval", fn);
    try {
      await system(async () => {
        if (await prisma.space.findUnique({ where: { id: spaceId } })) return;
        await prisma.user.create({
          data: { id: userId, name: "Eval", email: `${id}@rakazo.test` },
        });
        await prisma.organization.create({
          data: { id: organizationId, slug: organizationId, name: "Eval", createdAt: new Date() },
        });
        await prisma.space.create({ data: { id: spaceId, organizationId, name: "Eval" } });
      });
      const config = {
        ...knowledgeConfig({
          KNOWLEDGE_VAULT_PATH: vault,
          MEMORY_EMBEDDINGS_URL: url,
          MEMORY_EMBEDDINGS_MODEL: process.env.KNOWLEDGE_VAULT_EVAL_MODEL ?? "bge-m3",
        }),
        spaces: [spaceId],
      };
      const embedder = knowledgeEmbedder(config);
      const indexStarted = Date.now();
      const [pass] = await system(() =>
        runKnowledgeIndexPass({ prisma, config, embedder: embedder?.retrying }),
      );
      const indexMs = Date.now() - indexStarted;
      const store = createKnowledgeStore(prisma);
      const run = async (query: string, withMeaning: boolean) =>
        runAsTenant({ spaceId, userId }, () =>
          searchKnowledge(
            { store, embedder: withMeaning ? embedder : undefined },
            {
              spaceId,
              query,
              limit: 5,
              timeoutMs: 10_000,
              explain: true,
              ...(process.env.KNOWLEDGE_VAULT_EVAL_NOTE_WEIGHT
                ? { noteWeight: Number(process.env.KNOWLEDGE_VAULT_EVAL_NOTE_WEIGHT) }
                : {}),
            },
          ),
        );
      // One warm-up call so the first measured query does not carry a cold model load.
      await run("warm up", true);
      const rows = [];
      for (const [query, expected] of EVAL_QUERIES) {
        const started = Date.now();
        const hybrid = await run(query, true);
        const ms = Date.now() - started;
        const words = await run(query, false);
        const rank = hybrid.results.findIndex((result) => result.path === expected);
        const wordRank = words.results.findIndex((result) => result.path === expected);
        rows.push({
          query,
          expected,
          method: hybrid.method,
          rank: rank < 0 ? null : rank + 1,
          wordsOnlyRank: wordRank < 0 ? null : wordRank + 1,
          top: hybrid.results
            .slice(0, 3)
            .map((result) => [
              result.path,
              result.match,
              result.similarity,
              result.noteSimilarity,
              result.score,
            ]),
          ms,
        });
      }
      const exact = [];
      for (const [query, expected] of EXACT) {
        const result = await run(query, true);
        const rank = result.results.findIndex((hit) => hit.path === expected);
        exact.push({
          query,
          expected,
          rank: rank < 0 ? null : rank + 1,
          top: result.results.slice(0, 2).map((hit) => [hit.path, hit.match, hit.similarity]),
        });
      }
      const unrelated = [];
      for (const query of UNRELATED) {
        const result = await run(query, true);
        unrelated.push({
          query,
          byMeaning: result.results.filter((hit) => hit.match !== "words").length,
          top: result.results.slice(0, 2).map((hit) => [hit.path, hit.match, hit.similarity]),
        });
      }
      const latencies = rows.map((row) => row.ms).sort((a, b) => a - b);
      const pct = (p: number) =>
        latencies[Math.min(latencies.length - 1, Math.floor(p * latencies.length))];
      const report = {
        notes: pass?.files,
        chunks: pass?.chunks,
        indexMs,
        missingEmbeddings: pass?.missingEmbeddings,
        missingNoteVectors: pass?.missingNoteVectors,
        hit1: rows.filter((row) => row.rank === 1).length,
        hit3: rows.filter((row) => row.rank !== null && row.rank <= 3).length,
        wordsOnlyHit1: rows.filter((row) => row.wordsOnlyRank === 1).length,
        wordsOnlyHit3: rows.filter((row) => row.wordsOnlyRank !== null && row.wordsOnlyRank <= 3)
          .length,
        total: rows.length,
        msP50: pct(0.5),
        msP90: pct(0.9),
        msMax: latencies.at(-1),
        exactHit1: exact.filter((row) => row.rank === 1).length,
        exactTotal: exact.length,
        rows,
        exact,
        unrelated,
      };
      if (process.env.KNOWLEDGE_VAULT_EVAL_OUT)
        writeFileSync(process.env.KNOWLEDGE_VAULT_EVAL_OUT, JSON.stringify(report, null, 2));
      expect(report.total).toBe(15);
      expect(rows.every((row) => row.method === "meaning+words")).toBe(true);
    } finally {
      await system(async () => {
        if (keep) return;
        await prisma.space.deleteMany({ where: { id: spaceId } });
        await prisma.organization.deleteMany({ where: { id: organizationId } });
        await prisma.user.deleteMany({ where: { id: userId } });
      });
      await prisma.$disconnect();
      await pool.end();
    }
  });
});
