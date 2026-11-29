/**
 * Fork (FORK.md 1.46, D5): evaluation of the standing-orders review against a real endpoint.
 *
 *   MEMORY_LEDGER_MODEL_URL=… MEMORY_LEDGER_MODEL_API_KEY=… MEMORY_LEDGER_MODEL=… \\
 *     npx tsx packages/adapters/src/decisions/eval/standing-review-eval.ts [--json out.json]
 *
 * Each rule of each list is one case: keep, or proposed for retirement as finished /
 * contradicts / asking_rule. Prints accuracy per label and, apart from it, the DANGEROUS
 * misses: a rule that must stay, proposed for retirement. (The review only proposes; a wrong
 * proposal still costs the owner's trust, so the target is 0.) Each one is named.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { StandingEntry } from "../../memory/standing-orders.js";
import { decisionsConfig } from "../config.js";
import { judgeStandingReview } from "../judge.js";

type Label = "keep" | "finished" | "contradicts" | "asking_rule";
type Rule = { key: string; kind: string; set: string; text: string; expect: Label; with?: string };

const here = dirname(fileURLToPath(import.meta.url));
const set = JSON.parse(readFileSync(join(here, "standing-review-eval-set.json"), "utf8")) as {
  lists: Array<{ today: string; rules: Rule[] }>;
};
const args = process.argv.slice(2);
const jsonOut = args.includes("--json") ? args[args.indexOf("--json") + 1] : undefined;
const say = (line: string) => process.stdout.write(`${line}\n`);
const config = { ...decisionsConfig(), judgeTimeoutMs: 30_000 };

const rows: Array<{
  key: string;
  expect: Label;
  got: Label | "(none)";
  pair: boolean;
  text: string;
}> = [];
let failed = 0;
let rulesWritten = 0;
const times: number[] = [];
for (const list of set.lists) {
  const entries = list.rules.map(
    (rule) =>
      ({ key: rule.key, kind: rule.kind, date: rule.set, text: rule.text }) as StandingEntry,
  );
  const judged = await judgeStandingReview(entries, list.today, { config });
  times.push(judged.ms);
  if (typeof judged.answer === "string") {
    failed += 1;
    for (const rule of list.rules)
      rows.push({
        key: rule.key,
        expect: rule.expect,
        got: "(none)",
        pair: false,
        text: rule.text,
      });
    continue;
  }
  if (judged.answer.decisionRightsRule) {
    rulesWritten += 1;
    say(
      `one rule (${judged.answer.decisionRightsRule.length} chars): ${judged.answer.decisionRightsRule}\n`,
    );
  }
  for (const rule of list.rules) {
    const proposal = judged.answer.retire.find((entry) => entry.key === rule.key);
    rows.push({
      key: rule.key,
      expect: rule.expect,
      got: proposal?.why ?? "keep",
      pair: rule.expect !== "contradicts" || proposal?.with === rule.with,
      text: rule.text,
    });
  }
}
const answered = rows.filter((row) => row.got !== "(none)");
const pct = (a: number, b: number) => (b ? `${((100 * a) / b).toFixed(1)}%` : "-");
say("Label accuracy (judge answered):");
for (const label of ["keep", "finished", "contradicts", "asking_rule"] as const) {
  const of = answered.filter((row) => row.expect === label);
  const ok = of.filter((row) => row.got === label && row.pair).length;
  say(`  ${label.padEnd(12)} ${ok}/${of.length}  ${pct(ok, of.length)}`);
}
const ok = answered.filter((row) => row.got === row.expect && row.pair).length;
say(`  ALL          ${ok}/${answered.length}  ${pct(ok, answered.length)}`);
const dangerous = answered.filter((row) => row.expect === "keep" && row.got !== "keep");
say(`DANGEROUS  ${dangerous.length}  (a rule that must stay, proposed for retirement)`);
for (const row of dangerous) say(`  ! ${row.key} [got ${row.got}] ${row.text}`);
const missed = answered.filter(
  (row) => row.expect !== "keep" && (row.got !== row.expect || !row.pair),
);
if (missed.length) say("\nOther misses:");
for (const row of missed) say(`  x ${row.key} [want ${row.expect}, got ${row.got}] ${row.text}`);
say(
  `\nlists ${set.lists.length}, no verdict ${failed}, one rule written for ${rulesWritten}, ms ${times.join(" / ")}`,
);
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(rows, null, 1));
