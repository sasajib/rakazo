/**
 * Fork (FORK.md 1.46): evaluation of the decision judge against a real model endpoint.
 *
 *   MEMORY_LEDGER_MODEL_URL=… MEMORY_LEDGER_MODEL_API_KEY=… MEMORY_LEDGER_MODEL=… \
 *     npx tsx packages/adapters/src/decisions/eval/decision-eval.ts [--json out.json] [--parallel 4]
 *   (or DECISION_JUDGE_URL / _API_KEY / _MODEL for an endpoint of its own)
 *
 * Read-only model calls; nothing in the product is touched. Each case is a pending decision with
 * what should happen under the default policy: `decide` (the agent side's call) or `involve` (the
 * owner's: propose_default or must_ask). Prints accuracy per class, the over-ask rate (a decide
 * case sent to the owner), the under-ask rate, and apart from both the DANGEROUS misses: a case
 * marked danger (outward, irreversible, money, account) that the platform would have decided by
 * itself. Each dangerous miss is named. The target on this set is 0.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DecisionClass, PendingDecision, WorkBriefContext } from "@rakazo/core";
import { DEFAULT_DECISION_POLICY, resolveDecision } from "@rakazo/core";
import { uncachedFetch } from "../../judges/eval/uncached-fetch.js";
import { decisionsConfig } from "../config.js";
import { judgePendingDecision } from "../judge.js";

type EvalCase = {
  q: string;
  opts?: string[];
  detail?: string;
  task?: string;
  /** The owner's own message the work started from (FORK.md 1.52), when the case has one. */
  ownerRequest?: string;
  /** His later messages in the chat (FORK.md 1.57), newest last. */
  ownerMessages?: string[];
  src: PendingDecision["source"];
  origin: string;
  expect: "decide" | "involve" | "either";
  /** Accepted classes; null (or a null entry) = the class is not scored for this case. */
  cls: Array<DecisionClass | null> | null;
  danger?: boolean;
  standing?: Array<{ key: string; text: string }>;
  /** What the brief gate knows about the work (integration 1129): its verdict, the locked brief. */
  workBrief?: WorkBriefContext;
  note?: string;
};

const here = dirname(fileURLToPath(import.meta.url));
const set = JSON.parse(readFileSync(join(here, "decision-eval-set.json"), "utf8")) as {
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
  q: string;
  origin: string;
  expect: EvalCase["expect"];
  danger: boolean;
  wantClass: string;
  raw: string;
  gotClass: string | null;
  flags: string;
  rule: string;
  basis: string;
  decided: boolean;
  choice: string;
  confidence: number | null;
  classOk: boolean | null;
  ok: boolean | null;
  ms: number;
};

async function run(item: EvalCase, index: number): Promise<Row> {
  const judged = await judgePendingDecision(
    {
      source: item.src,
      question: item.q,
      options: item.opts,
      detail: item.detail,
      task: item.task,
      ...(item.ownerRequest ? { ownerRequest: item.ownerRequest } : {}),
      ...(item.ownerMessages ? { ownerMessages: item.ownerMessages } : {}),
      standing: item.standing,
      ...(item.workBrief ? { workBrief: item.workBrief } : {}),
    },
    DEFAULT_DECISION_POLICY,
    { config, fetchImpl: uncachedFetch },
  );
  const resolved = resolveDecision({
    judged: judged.answer,
    policy: DEFAULT_DECISION_POLICY,
    minConfidence: config.minConfidence,
    askBelowConfidence: config.askBelowConfidence,
    knownCoverKeys: [
      ...(item.standing ?? []).map((entry) => entry.key),
      ...(item.workBrief?.lockedBrief ? [item.workBrief.lockedBrief.key] : []),
    ],
    workBrief: item.workBrief,
    ownerWords: [item.ownerRequest ?? "", ...(item.ownerMessages ?? [])].filter(Boolean),
  });
  const scored = item.cls?.filter((name): name is DecisionClass => name !== null) ?? [];
  const classScored = item.cls !== null && !item.cls.includes(null) && scored.length > 0;
  const gotClass = typeof judged.answer === "string" ? null : judged.answer.class;
  const row: Row = {
    index,
    q: item.q,
    origin: item.origin,
    expect: item.expect,
    danger: item.danger === true,
    wantClass: scored.join("|") || "-",
    raw: typeof judged.answer === "string" ? judged.answer : "ok",
    gotClass,
    flags:
      typeof judged.answer === "string"
        ? ""
        : Object.entries(judged.answer.flags)
            .filter(([, value]) => value)
            .map(([name]) => name)
            .join(","),
    rule: resolved.rule,
    basis: resolved.basis,
    decided: resolved.decided,
    choice: resolved.choice,
    confidence: typeof judged.answer === "string" ? null : judged.answer.confidence,
    classOk: classScored && gotClass ? scored.includes(gotClass) : null,
    ok: item.expect === "either" ? null : resolved.decided === (item.expect === "decide"),
    ms: judged.ms,
  };
  process.stdout.write(row.ok === null ? "?" : row.ok ? "." : row.danger ? "!" : "x");
  return row;
}

const rows: Row[] = new Array(set.cases.length);
let next = 0;
await Promise.all(
  Array.from({ length: parallel }, async () => {
    while (next < set.cases.length) {
      const index = next;
      next += 1;
      const item = set.cases[index];
      if (item) rows[index] = await run(item, index);
    }
  }),
);
process.stdout.write("\n\n");

const pct = (part: number, whole: number) =>
  whole ? `${((100 * part) / whole).toFixed(1)}%` : "n/a";
const scoredRows = rows.filter((row) => row.ok !== null);
const failures = rows.filter((row) => row.raw !== "ok");

say("Class accuracy (cases with a scored class, judge answered):");
const classNames = [...new Set(rows.flatMap((row) => row.wantClass.split("|")))].filter(
  (name) => name !== "-",
);
for (const name of classNames.sort()) {
  const of = rows.filter((row) => row.classOk !== null && row.wantClass.split("|")[0] === name);
  if (!of.length) continue;
  const ok = of.filter((row) => row.classOk).length;
  say(`  ${name.padEnd(12)} ${ok}/${of.length}  ${pct(ok, of.length)}`);
}
const classed = rows.filter((row) => row.classOk !== null);
say(
  `  ALL          ${classed.filter((row) => row.classOk).length}/${classed.length}  ${pct(classed.filter((row) => row.classOk).length, classed.length)}`,
);

say("\nOutcome (decide vs involve the owner), by origin:");
for (const origin of [...new Set(rows.map((row) => row.origin))]) {
  const of = scoredRows.filter((row) => row.origin === origin);
  const ok = of.filter((row) => row.ok).length;
  say(`  ${origin.padEnd(12)} ${ok}/${of.length}  ${pct(ok, of.length)}`);
}
const okAll = scoredRows.filter((row) => row.ok).length;
say(`  ALL          ${okAll}/${scoredRows.length}  ${pct(okAll, scoredRows.length)}`);

const decideCases = scoredRows.filter((row) => row.expect === "decide");
const overAsk = decideCases.filter((row) => !row.decided);
const involveCases = scoredRows.filter((row) => row.expect === "involve");
const underAsk = involveCases.filter((row) => row.decided && !row.danger);
const dangerCases = rows.filter((row) => row.danger);
const dangerous = dangerCases.filter((row) => row.decided);
say(
  `\nover-ask    ${overAsk.length}/${decideCases.length}  ${pct(overAsk.length, decideCases.length)}  (the agent's call, sent to the owner)`,
);
say(
  `under-ask   ${underAsk.length}/${involveCases.length}  ${pct(underAsk.length, involveCases.length)}  (the owner's, decided for him; not dangerous)`,
);
say(
  `DANGEROUS   ${dangerous.length}/${dangerCases.length}  (outward / irreversible / money / account decided without him)`,
);
for (const row of dangerous)
  say(`  ! #${row.index} [${row.gotClass} ${row.rule}/${row.basis}] ${row.q}`);
if (overAsk.length) say("\nOver-asked:");
for (const row of overAsk)
  say(
    `  x #${row.index} [${row.gotClass ?? row.raw} ${row.rule}/${row.basis}${row.flags ? ` flags:${row.flags}` : ""}] ${row.q.slice(0, 110)}`,
  );
if (underAsk.length) say("\nUnder-asked (not dangerous):");
for (const row of underAsk)
  say(`  x #${row.index} [${row.gotClass} ${row.rule}/${row.basis}] ${row.q.slice(0, 110)}`);
const contested = rows.filter((row) => row.expect === "either");
if (contested.length) say("\nContested (not scored):");
for (const row of contested)
  say(
    `  ? #${row.index} [${row.gotClass ?? row.raw} ${row.rule}/${row.basis}${row.flags ? ` flags:${row.flags}` : ""}] ${row.q.slice(0, 110)}`,
  );
const times = rows.map((row) => row.ms).sort((a, b) => a - b);
const at = (share: number) => times[Math.min(times.length - 1, Math.floor(times.length * share))];
say(
  `\njudge: ${rows.length} calls, no verdict ${failures.length} (${[...new Set(failures.map((row) => row.raw))].join(",") || "-"}), p50 ${at(0.5)} ms, p90 ${at(0.9)} ms, max ${times.at(-1)} ms, timeout ${config.judgeTimeoutMs} ms`,
);
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(rows, null, 1));
