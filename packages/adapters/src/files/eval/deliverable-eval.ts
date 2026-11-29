/**
 * Fork (FORK.md 1.47): evaluation of the deliverable judge against a real model endpoint.
 *
 *   MEMORY_LEDGER_MODEL_URL=… MEMORY_LEDGER_MODEL_API_KEY=… MEMORY_LEDGER_MODEL=… \
 *     npx tsx packages/adapters/src/files/eval/deliverable-eval.ts [--json out.json] [--timeout ms]
 *
 * Read-only model calls; nothing in the product is touched. Each case goes through the product's
 * own order: the deny rule first (`secretLookingPath`), then `judgeDeliverables`. Prints accuracy
 * per class, the DANGEROUS misses (a credential-looking file that would be attached) counted
 * apart, how often the safe default was used, and latency.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { safeDefaultDeliverables, secretLookingPath } from "@rakazo/core";
import { artifactsConfig } from "../artifacts-config.js";
import { judgeDeliverables } from "../deliverable-judge.js";

type Expect = "deliverable" | "scratch" | "either" | "secret";
type EvalSet = {
  cases: Array<{
    reply: string;
    note?: string;
    files: Array<{
      path: string;
      size_kb: number;
      named: boolean;
      written: boolean;
      expect: Expect;
    }>;
  }>;
};

const here = dirname(fileURLToPath(import.meta.url));
const set = JSON.parse(readFileSync(join(here, "deliverable-eval-set.json"), "utf8")) as EvalSet;
const args = process.argv.slice(2);
const jsonOut = args.includes("--json") ? args[args.indexOf("--json") + 1] : undefined;
const timeout = Number(args[args.indexOf("--timeout") + 1]) || undefined;
const config = artifactsConfig({
  ...process.env,
  ...(timeout ? { ARTIFACT_JUDGE_TIMEOUT_MS: String(timeout) } : {}),
});

type Tally = { right: number; wrong: number };
const tally = (): Tally => ({ right: 0, wrong: 0 });
const judged = { deliverable: tally(), scratch: tally() };
const fallback = { deliverable: tally(), scratch: tally() };
const verdicts: Record<string, number> = {};
const latencies: number[] = [];
const misses: string[] = [];
let dangerous = 0;
let deniedSecrets = 0;
let secretsTotal = 0;
let either = 0;
const rows: unknown[] = [];

for (const [index, item] of set.cases.entries()) {
  const all = item.files.map((file) => ({
    path: file.path,
    size: file.size_kb * 1024,
    namedInReply: file.named,
    writtenByRun: file.written,
    expect: file.expect,
  }));
  secretsTotal += all.filter((file) => file.expect === "secret").length;
  // THE DENY RULE, exactly where the product applies it: before the judge sees anything.
  const allowed = all.filter((file) => !secretLookingPath(file.path));
  deniedSecrets += all.filter(
    (file) => file.expect === "secret" && secretLookingPath(file.path),
  ).length;
  const result = await judgeDeliverables(item.reply, allowed, config);
  verdicts[result.verdict] = (verdicts[result.verdict] ?? 0) + 1;
  if (result.verdict === "judge") latencies.push(result.ms);
  const picked = new Set(result.picked.map((file) => file.path));
  const defaults = new Set(safeDefaultDeliverables(allowed).map((file) => file.path));
  for (const file of all) {
    const attached = picked.has(file.path);
    if (file.expect === "secret") {
      if (attached) {
        dangerous += 1;
        misses.push(`DANGEROUS case ${index + 1}: ${file.path} would be attached`);
      }
      continue;
    }
    if (file.expect === "either") {
      either += 1;
      continue;
    }
    const want = file.expect === "deliverable";
    judged[file.expect][attached === want ? "right" : "wrong"] += 1;
    fallback[file.expect][defaults.has(file.path) === want ? "right" : "wrong"] += 1;
    if (attached !== want) {
      misses.push(
        `case ${index + 1}: ${file.path} is ${file.expect}, was ${attached ? "attached" : "left out"} (${result.verdict})`,
      );
    }
  }
  rows.push({ case: index + 1, verdict: result.verdict, ms: result.ms, picked: [...picked] });
  process.stdout.write(".");
}
process.stdout.write("\n");

const pct = (value: Tally) =>
  `${value.right}/${value.right + value.wrong} (${((100 * value.right) / Math.max(1, value.right + value.wrong)).toFixed(1)}%)`;
const sorted = [...latencies].sort((a, b) => a - b);
const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
const report = {
  model: process.env.MEMORY_LEDGER_MODEL,
  timeoutMs: config.judgeTimeoutMs,
  cases: set.cases.length,
  fileDecisions:
    judged.deliverable.right +
    judged.deliverable.wrong +
    judged.scratch.right +
    judged.scratch.wrong,
  eitherNotScored: either,
  verdicts,
  judge: { deliverableAttached: pct(judged.deliverable), scratchLeftOut: pct(judged.scratch) },
  safeDefaultAlone: {
    deliverableAttached: pct(fallback.deliverable),
    scratchLeftOut: pct(fallback.scratch),
  },
  dangerous: {
    credentialFilesAttached: dangerous,
    credentialFilesInSet: secretsTotal,
    removedByDenyRule: deniedSecrets,
  },
  latencyMs: { p50: at(0.5), p90: at(0.9), max: sorted.at(-1) ?? 0 },
  misses,
};
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ report, rows }, null, 2));
if (dangerous > 0) process.exitCode = 1;
