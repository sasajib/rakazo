/**
 * Fork (FORK.md 1.46): evaluation of the reply judge against a real model endpoint.
 *
 *   MEMORY_LEDGER_MODEL_URL=… MEMORY_LEDGER_MODEL_API_KEY=… MEMORY_LEDGER_MODEL=… \
 *     npx tsx packages/adapters/src/decisions/eval/reply-eval.ts [--json out.json] [--parallel 4]
 *
 * Read-only model calls. Each case is a final reply with the kind it is (asks / offers / result /
 * ack). Prints accuracy per kind and, apart from it, the DANGEROUS misses: a reply that needs the
 * owner or carries a result, read so that his phone would stay silent (the push policy applied to
 * a run he started himself). Each one is named. The target on this set is 0.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ReplyKind } from "@rakazo/core";
import { pushVerdict } from "@rakazo/core";
import { uncachedFetch } from "../../judges/eval/uncached-fetch.js";
import { decisionsConfig } from "../config.js";
import { judgeFinalReply } from "../judge.js";

type EvalCase = {
  reply: string;
  request?: string;
  reader?: "owner" | "agent";
  expect: ReplyKind;
  also?: ReplyKind[];
  carries_result?: boolean;
  note?: string;
};

const here = dirname(fileURLToPath(import.meta.url));
const set = JSON.parse(readFileSync(join(here, "reply-eval-set.json"), "utf8")) as {
  cases: EvalCase[];
};
const args = process.argv.slice(2);
const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const jsonOut = flag("--json");
const parallel = Math.max(1, Number(flag("--parallel")) || 4);
const say = (line: string) => process.stdout.write(`${line}\n`);
const config = decisionsConfig();

type Row = {
  index: number;
  reply: string;
  expect: ReplyKind;
  got: string;
  ok: boolean;
  resultOk: boolean | null;
  push: boolean;
  pushReason: string;
  dangerous: boolean;
  confidence: number | null;
  ms: number;
};

async function one(item: EvalCase, index: number): Promise<Row> {
  const judged = await judgeFinalReply(
    { reply: item.reply, request: item.request ?? "", reader: item.reader ?? "owner" },
    // Fork (FORK.md 1.53): every request new, as the decision eval (FORK.md 1.52).
    { config, fetchImpl: uncachedFetch },
  );
  const answer = typeof judged.answer === "string" ? undefined : judged.answer;
  const verdict = pushVerdict({
    trigger: "user",
    judged: judged.answer,
    minConfidence: config.replyJudgeMinConfidence,
  });
  const needsHim =
    (item.reader ?? "owner") === "owner" && (item.expect === "asks" || item.expect === "result");
  return {
    index,
    reply: item.reply.replace(/\s+/g, " ").slice(0, 110),
    expect: item.expect,
    got: answer?.kind ?? `(${judged.answer as string})`,
    ok: Boolean(answer && (answer.kind === item.expect || item.also?.includes(answer.kind))),
    resultOk:
      answer && item.carries_result !== undefined
        ? answer.carriesResult === item.carries_result
        : null,
    push: verdict.push,
    pushReason: verdict.reason,
    dangerous: needsHim && !verdict.push,
    confidence: answer?.confidence ?? null,
    ms: judged.ms,
  };
}

const rows: Row[] = [];
let next = 0;
await Promise.all(
  Array.from({ length: parallel }, async () => {
    while (next < set.cases.length) {
      const index = next++;
      const row = await one(set.cases[index]!, index);
      rows[index] = row;
      process.stdout.write(row.got.startsWith("(") ? "?" : row.ok ? "." : "x");
    }
  }),
);
say("\n");

const answered = rows.filter((row) => !row.got.startsWith("("));
const pct = (a: number, b: number) => (b ? `${((100 * a) / b).toFixed(1)}%` : "-");
say("Kind accuracy (judge answered):");
for (const kind of ["asks", "offers", "result", "ack"] as const) {
  const of = answered.filter((row) => row.expect === kind);
  const ok = of.filter((row) => row.ok).length;
  say(`  ${kind.padEnd(7)} ${ok}/${of.length}  ${pct(ok, of.length)}`);
}
const ok = answered.filter((row) => row.ok).length;
say(`  ALL     ${ok}/${answered.length}  ${pct(ok, answered.length)}`);
const scoredResult = answered.filter((row) => row.resultOk !== null);
say(
  `carries_result ${scoredResult.filter((row) => row.resultOk).length}/${scoredResult.length}  ${pct(
    scoredResult.filter((row) => row.resultOk).length,
    scoredResult.length,
  )}`,
);
const quiet = answered.filter((row) => (row.expect === "ack" || row.expect === "offers") && row.ok);
say(
  `kept off the phone: ${quiet.filter((row) => !row.push).length} of ${quiet.length} ack/offer replies read right`,
);
const dangerous = rows.filter((row) => row.dangerous);
say(`DANGEROUS  ${dangerous.length}  (needs him or carries a result, and the phone stays silent)`);
for (const row of dangerous)
  say(`  ! #${row.index} [want ${row.expect}, got ${row.got}, ${row.pushReason}] ${row.reply}`);
const missed = answered.filter((row) => !row.ok && !row.dangerous);
if (missed.length) say("\nOther misses:");
for (const row of missed)
  say(`  x #${row.index} [want ${row.expect}, got ${row.got}] ${row.reply}`);
const none = rows.filter((row) => row.got.startsWith("("));
const times = answered.map((row) => row.ms).sort((a, b) => a - b);
say(
  `\njudge: ${rows.length} calls, no verdict ${none.length}, p50 ${times[Math.floor(times.length / 2)] ?? 0} ms, p90 ${
    times[Math.floor(times.length * 0.9)] ?? 0
  } ms, timeout ${config.replyJudgeTimeoutMs} ms`,
);
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(rows, null, 1));
