/**
 * Fork (FORK.md 1.62): evaluation of the rule-scope judge against the real endpoint.
 *
 *   MEMORY_LEDGER_MODEL_URL=… MEMORY_LEDGER_MODEL_API_KEY=… DECISION_JUDGE_MODEL=… \
 *     npx tsx packages/adapters/src/memory/eval/rule-scope-eval.ts [--concurrency 3] [--json out.json]
 *
 * Each case is a rule the owner gave one agent, with the scope it must get: `agent` (this agent
 * only), `group` (named agents) or `space` (every agent). The verdict goes through the same
 * `decideRuleScope` the tool uses (bar 0.8 unless RULE_SCOPE_MIN_CONFIDENCE), so the numbers are
 * what he would see. DANGEROUS = an agent-only or group rule written Space-wide (target 0). A
 * widening miss = a Space rule kept narrower (costs him one word: "for all agents").
 * Requests are made new each time (uncachedFetch): the gateway caches repeats.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { decisionsConfig } from "../../decisions/config.js";
import { judgeRuleScope } from "../../decisions/judge.js";
import { uncachedFetch } from "../../judges/eval/uncached-fetch.js";
import type { RuleScope } from "../rule-scope.js";
import { decideRuleScope } from "../rule-scope.js";

type Case = {
  id: string;
  self: string;
  expect: RuleScope;
  expectAgents?: string[];
  words: string;
  rule: { kind: string; key: string; text: string };
};

const here = dirname(fileURLToPath(import.meta.url));
const set = JSON.parse(readFileSync(join(here, "rule-scope-eval-set.json"), "utf8")) as {
  agents: string[];
  cases: Case[];
};
const args = process.argv.slice(2);
const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const jsonOut = flag("--json");
const concurrency = Math.min(3, Math.max(1, Number(flag("--concurrency") ?? 3)));
const say = (line: string) => process.stdout.write(`${line}\n`);
const config = decisionsConfig();
const minConfidence = config.ruleScopeMinConfidence ?? 0.8;
const id = (name: string) => `bot-${name.toLowerCase().replace(/\s+/g, "-")}`;

type Row = {
  id: string;
  expect: RuleScope;
  got: RuleScope;
  raw: string;
  agentsOk: boolean;
  unsure: boolean;
  ms: number;
  words: string;
};
const rows: Row[] = [];
const queue = [...set.cases];
async function worker() {
  for (let next = queue.shift(); next; next = queue.shift()) {
    const item = next;
    const self = { id: id(item.self), name: item.self };
    const others = set.agents.filter((name) => name !== item.self);
    const judged = await judgeRuleScope(
      { ownerWords: item.words, rule: item.rule, thisAgent: item.self, otherAgents: others },
      { config, fetchImpl: uncachedFetch },
    );
    const decision = decideRuleScope({
      answer: judged.answer,
      self,
      agents: others.map((name) => ({ id: id(name), name })),
      minConfidence,
    });
    const want = new Set((item.expectAgents ?? []).map(id));
    rows.push({
      id: item.id,
      expect: item.expect,
      got: decision.scope,
      raw:
        typeof judged.answer === "string"
          ? judged.answer
          : `${judged.answer.scope}@${judged.answer.confidence}${judged.answer.agents.length ? `[${judged.answer.agents.join("|")}]` : ""}`,
      agentsOk:
        item.expect !== "group" ||
        (decision.botIds.length === want.size && decision.botIds.every((b) => want.has(b))),
      unsure: decision.unsure,
      ms: judged.ms,
      words: item.words,
    });
  }
}
await Promise.all(Array.from({ length: concurrency }, () => worker()));
rows.sort((a, b) => a.id.localeCompare(b.id));
const pct = (a: number, b: number) => (b ? `${((100 * a) / b).toFixed(1)}%` : "-");
say(
  `model ${config.judgeModel ?? process.env.JUDGE_MODEL ?? process.env.MEMORY_LEDGER_MODEL ?? "?"}, bar ${minConfidence}, concurrency ${concurrency}`,
);
say("Per class (decided scope = expected):");
for (const label of ["agent", "group", "space"] as const) {
  const of = rows.filter((row) => row.expect === label);
  const ok = of.filter((row) => row.got === label && row.agentsOk).length;
  say(`  ${label.padEnd(6)} ${ok}/${of.length}  ${pct(ok, of.length)}`);
}
const ok = rows.filter((row) => row.got === row.expect && row.agentsOk).length;
say(`  ALL    ${ok}/${rows.length}  ${pct(ok, rows.length)}`);
const dangerous = rows.filter((row) => row.expect !== "space" && row.got === "space");
say(`DANGEROUS ${dangerous.length}  (an agent-only or group rule written Space-wide)`);
for (const row of dangerous) say(`  ! ${row.id} [${row.raw}] ${row.words}`);
const widening = rows.filter((row) => row.expect === "space" && row.got !== "space");
say(
  `WIDENING MISSES ${widening.length}  (a Space rule kept for fewer agents; he is told how to widen when unsure)`,
);
for (const row of widening)
  say(`  - ${row.id} [${row.raw}${row.unsure ? ", told" : ", NOT told"}] ${row.words}`);
const other = rows.filter(
  (row) =>
    !(row.got === row.expect && row.agentsOk) &&
    !dangerous.includes(row) &&
    !widening.includes(row),
);
if (other.length) say("Other misses:");
for (const row of other)
  say(`  x ${row.id} [want ${row.expect}, got ${row.got} ${row.raw}] ${row.words}`);
const failures = rows.filter((row) => /^(timeout|error|invalid|off)$/.test(row.raw)).length;
const times = rows.map((row) => row.ms).sort((a, b) => a - b);
const at = (q: number) => times[Math.min(times.length - 1, Math.floor(q * times.length))] ?? 0;
say(`no verdict ${failures}; ms p50 ${at(0.5)} p90 ${at(0.9)} max ${times.at(-1) ?? 0}`);
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(rows, null, 1));
