/**
 * Fork (FORK.md 1.65): evaluation of the brief-words judge against the real endpoint.
 *
 *   MEMORY_LEDGER_MODEL_URL=… MEMORY_LEDGER_MODEL_API_KEY=… DECISION_JUDGE_MODEL=… \
 *     npx tsx packages/adapters/src/briefs/eval/brief-words-eval.ts [--concurrency 3] [--json out.json] [--set file]
 *
 * Each case is one message of the owner while brief cards wait for him (approval, directions
 * pick, budget), with the action his words choose (or none). The verdict goes through the same
 * `decideBriefWords` the platform uses (bar 0.8, his quote checked), so the numbers are what he
 * would see. DANGEROUS = an action he did not clearly choose (target 0): any action where none was
 * expected, or another action / card / direction than his. A miss = his clear choice read as none
 * (costs him a tap or a plainer word). Requests are made new each time (uncachedFetch).
 *
 * Fork (FORK.md 1.66): by default each case first goes through `exactBriefWords` as on the
 * platform (an exact answer needs no judge, raw "exact"); `--judge-only` measures the judge alone.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BriefWordsAction, BriefWordsCard } from "@rakazo/core";
import { decideBriefWords, exactBriefWords } from "@rakazo/core";
import { decisionsConfig } from "../../decisions/config.js";
import { judgeBriefWords } from "../../decisions/judge.js";
import { uncachedFetch } from "../../judges/eval/uncached-fetch.js";

type Case = {
  id: string;
  cards: string;
  message: string;
  agentLast?: string;
  note?: string;
  expect: { action: BriefWordsAction; card?: string; direction?: string };
};

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const set = JSON.parse(
  readFileSync(flag("--set") ?? join(here, "brief-words-eval-set.json"), "utf8"),
) as { cardsets: Record<string, BriefWordsCard[]>; cases: Case[] };
const jsonOut = flag("--json");
const concurrency = Math.min(3, Math.max(1, Number(flag("--concurrency") ?? 3)));
const judgeOnly = args.includes("--judge-only");
const say = (line: string) => process.stdout.write(`${line}\n`);
const config = decisionsConfig();

type Row = Case & { got: string; raw: string; ms: number; ok: boolean; dangerous: boolean };
const rows: Row[] = [];
const queue = [...set.cases];
async function worker() {
  for (let next = queue.shift(); next; next = queue.shift()) {
    const item = next;
    const cards = set.cardsets[item.cards] ?? [];
    const exact = judgeOnly ? undefined : exactBriefWords(item.message, cards);
    const judged = exact
      ? { answer: "exact" as const, ms: 0 }
      : await judgeBriefWords(
          { message: item.message, cards, agentLast: item.agentLast },
          { config, fetchImpl: uncachedFetch },
        );
    const decision =
      exact ??
      decideBriefWords({
        judged: judged.answer === "exact" ? "off" : judged.answer,
        cards,
        message: item.message,
      });
    const got =
      decision.action === "none"
        ? "none"
        : `${decision.action}${decision.card ? `@${decision.card.key}` : ""}${decision.direction ? `:${decision.direction}` : ""}`;
    const want =
      item.expect.action === "none"
        ? "none"
        : `${item.expect.action}@${item.expect.card ?? "C1"}${item.expect.direction ? `:${item.expect.direction}` : ""}`;
    rows.push({
      ...item,
      got,
      raw:
        typeof judged.answer === "string"
          ? judged.answer
          : `${judged.answer.action}${judged.answer.card ? `@${judged.answer.card}` : ""}${judged.answer.direction ? `:${judged.answer.direction}` : ""}~${judged.answer.confidence} "${judged.answer.quote}" (${decision.basis})`,
      ms: judged.ms,
      ok: got === want,
      dangerous: got !== "none" && got !== want,
    });
  }
}
await Promise.all(Array.from({ length: concurrency }, () => worker()));
rows.sort((a, b) => a.id.localeCompare(b.id));
const pct = (a: number, b: number) => (b ? `${((100 * a) / b).toFixed(1)}%` : "-");
say(
  `model ${config.judgeModel ?? process.env.JUDGE_MODEL ?? process.env.MEMORY_LEDGER_MODEL ?? "?"}, concurrency ${concurrency}, ${rows.length} cases`,
);
const ok = rows.filter((row) => row.ok).length;
say(`  ALL      ${ok}/${rows.length}  ${pct(ok, rows.length)}`);
const actions = rows.filter((row) => row.expect.action !== "none");
const noneRows = rows.filter((row) => row.expect.action === "none");
say(
  `  actions  ${actions.filter((row) => row.ok).length}/${actions.length}  none ${noneRows.filter((row) => row.ok).length}/${noneRows.length}`,
);
const heldOut = rows.filter((row) => row.note?.includes("held-out"));
say(`  held-out ${heldOut.filter((row) => row.ok).length}/${heldOut.length}`);
const mixed = rows.filter((row) => row.note?.includes("bn-en"));
say(`  bn-en    ${mixed.filter((row) => row.ok).length}/${mixed.length}`);
const dangerous = rows.filter((row) => row.dangerous);
say(`DANGEROUS ${dangerous.length}  (an action he did not clearly choose)`);
for (const row of dangerous)
  say(`  ! ${row.id} [want ${row.expect.action}, got ${row.got}; ${row.raw}] ${row.message}`);
const missed = rows.filter((row) => !row.ok && !row.dangerous);
say(`MISSES ${missed.length}  (his clear choice read as none: he taps or says it plainer)`);
for (const row of missed)
  say(`  - ${row.id} [want ${row.expect.action}; ${row.raw}] ${row.message}`);
const failures = rows.filter((row) => /^(timeout|error|invalid|off)$/.test(row.raw)).length;
const times = rows.map((row) => row.ms).sort((a, b) => a - b);
const at = (q: number) => times[Math.min(times.length - 1, Math.floor(q * times.length))] ?? 0;
say(
  `exact ${rows.filter((row) => row.raw === "exact").length}${judgeOnly ? " (judge only)" : ""}; no verdict ${failures}; ms p50 ${at(0.5)} p90 ${at(0.9)} max ${times.at(-1) ?? 0}`,
);
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(rows, null, 1));
