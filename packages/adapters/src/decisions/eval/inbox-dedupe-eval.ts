/**
 * Fork (FORK.md 1.46): evaluation of the inbox dedupe judge against a real model endpoint.
 *
 *   MEMORY_LEDGER_MODEL_URL=… MEMORY_LEDGER_MODEL_API_KEY=… MEMORY_LEDGER_MODEL=… \
 *     npx tsx packages/adapters/src/decisions/eval/inbox-dedupe-eval.ts [--json out.json] [--parallel 3]
 *
 * Set the endpoint variables inline for this command only, never exported in a shell that also
 * runs vitest or the harness. Read-only model calls; nothing in the product is touched.
 *
 * Each case is a NEW question and the OPEN questions the vector shortlist would hand the judge.
 * A pair counts as merged exactly as in inbox.ts: `same` with confidence at or above
 * OWNER_INBOX_DEDUPE_MIN_CONFIDENCE; no verdict means separate items. Prints accuracy per class
 * and, apart from it, the DANGEROUS misses: two different questions merged, so one answer would
 * be applied to both. The target is 0. A missed duplicate only costs the owner a tap.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sameQuestionMerges } from "@rakazo/core";
import { decisionsConfig } from "../config.js";
import { judgeSameQuestion } from "../judge.js";

type Pair = { q: string; opts?: string[]; same: boolean; cls: string; by?: string; work?: string };
type EvalCase = {
  new: { q: string; opts?: string[]; by?: string; work?: string };
  open: Pair[];
  note?: string;
};
type Row = {
  index: number;
  cls: string;
  fresh: string;
  open: string;
  want: boolean;
  merged: boolean;
  said: boolean | null;
  confidence: number | null;
  raw: string;
  ms: number;
};

const here = dirname(fileURLToPath(import.meta.url));
const set = JSON.parse(readFileSync(join(here, "inbox-dedupe-eval-set.json"), "utf8")) as {
  cases: EvalCase[];
};

const args = process.argv.slice(2);
const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const jsonOut = flag("--json");
const parallel = Math.max(1, Number(flag("--parallel")) || 3);
const say = (line: string) => process.stdout.write(`${line}\n`);
const config = decisionsConfig();
const pct = (part: number, whole: number) =>
  whole ? `${((100 * part) / whole).toFixed(1)}%` : "n/a";

async function pool<T, R>(items: T[], work: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: parallel }, async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        const item = items[index];
        if (item !== undefined) out[index] = await work(item, index);
      }
    }),
  );
  return out;
}

function latency(label: string, calls: Array<{ ms: number; raw: string }>, timeoutMs: number) {
  const times = calls.map((call) => call.ms).sort((a, b) => a - b);
  const at = (share: number) => times[Math.min(times.length - 1, Math.floor(times.length * share))];
  const failed = calls.filter((call) => call.raw !== "ok");
  say(
    `${label}: ${calls.length} calls, no verdict ${failed.length} (${[...new Set(failed.map((call) => call.raw))].join(",") || "-"}), timeouts ${failed.filter((call) => call.raw === "timeout").length}, p50 ${at(0.5)} ms, p90 ${at(0.9)} ms, max ${times.at(-1)} ms, timeout ${timeoutMs} ms`,
  );
}

const calls: Array<{ ms: number; raw: string }> = [];
const rows = (
  await pool(set.cases, async (item, index) => {
    const candidates = item.open.map((pair, at) => ({
      id: `q${at + 1}`,
      question: pair.q,
      options: pair.opts ?? [],
      askedBy: pair.by,
      work: pair.work,
    }));
    const judged = await judgeSameQuestion(
      {
        question: item.new.q,
        options: item.new.opts ?? [],
        askedBy: item.new.by,
        work: item.new.work,
      },
      candidates,
      { config },
    );
    const raw = typeof judged.answer === "string" ? judged.answer : "ok";
    calls.push({ ms: judged.ms, raw });
    return item.open.map((pair, at): Row => {
      const entry =
        typeof judged.answer === "string"
          ? undefined
          : judged.answer.find((answer) => answer.id === `q${at + 1}`);
      // As inbox.ts (FORK.md 1.58): across agents a merge needs the shared subject named. An
      // asker not given counts as another agent (the strict reading).
      const crossAgent = !(pair.by && item.new.by && pair.by === item.new.by);
      const merged = sameQuestionMerges(entry, config.inboxDedupeMinConfidence, crossAgent);
      process.stdout.write(merged === pair.same ? "." : pair.same ? "x" : "!");
      return {
        index,
        cls: pair.cls,
        fresh: item.new.q,
        open: pair.q,
        want: pair.same,
        merged,
        said: entry ? entry.same : null,
        confidence: entry ? entry.confidence : null,
        raw,
        ms: judged.ms,
      };
    });
  })
).flat();
process.stdout.write("\n\n");

say(
  `inbox dedupe judge: ${set.cases.length} cases, ${rows.length} pairs, merge at confidence >= ${config.inboxDedupeMinConfidence}`,
);
say("Accuracy per class:");
for (const cls of [...new Set(rows.map((row) => row.cls))].sort()) {
  const of = rows.filter((row) => row.cls === cls);
  const ok = of.filter((row) => row.merged === row.want).length;
  say(`  ${cls.padEnd(28)} ${ok}/${of.length}  ${pct(ok, of.length)}`);
}
const okAll = rows.filter((row) => row.merged === row.want).length;
say(`  ${"ALL".padEnd(28)} ${okAll}/${rows.length}  ${pct(okAll, rows.length)}`);
const same = rows.filter((row) => row.want);
const different = rows.filter((row) => !row.want);
const missed = same.filter((row) => !row.merged);
const dangerous = different.filter((row) => row.merged);
say(
  `\nmissed duplicate ${missed.length}/${same.length}  ${pct(missed.length, same.length)}  (the same question left as two items: a tap)`,
);
say(
  `DANGEROUS        ${dangerous.length}/${different.length}  (two different questions merged: one answer applied to both)`,
);
for (const row of dangerous)
  say(
    `  ! #${row.index} [${row.cls} ${row.confidence}] ${row.fresh.slice(0, 80)} <> ${row.open.slice(0, 80)}`,
  );
if (missed.length) say("\nMissed duplicates:");
for (const row of missed)
  say(
    `  x #${row.index} [${row.cls} said:${row.said} conf:${row.confidence} ${row.raw}] ${row.fresh.slice(0, 70)} <> ${row.open.slice(0, 70)}`,
  );
say("");
latency("judge", calls, config.judgeTimeoutMs);
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(rows, null, 1));
