/**
 * Fork (FORK.md 1.49): evaluation of the brief gate judge and the direction-change judge against a
 * real model endpoint.
 *
 *   MEMORY_LEDGER_MODEL_URL=… MEMORY_LEDGER_MODEL_API_KEY=… MEMORY_LEDGER_MODEL=… \
 *     npx tsx packages/adapters/src/briefs/eval/brief-eval.ts --set gate|pivot [--repeat N] [--json out.json]
 *
 * (or BRIEF_GATE_JUDGE_URL / _API_KEY / _MODEL). Read-only model calls; nothing in the product is
 * touched. Prints accuracy per class and, counted apart:
 * - gate: OVER-GATING (work that should run without a card sent to `owner_brief`) and the
 *   dangerous miss (large taste-bound work that got `none`);
 * - pivot: the dangerous error (a normal message read as a change of direction) and the misses.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { GateCoverCandidate, GateVerdict, PivotWorkCandidate } from "@rakazo/core";
import { briefGateJudgeInput, decideBriefGate, decidePivot, pivotJudgeInput } from "@rakazo/core";
import { uncachedFetch } from "../../judges/eval/uncached-fetch.js";
import { briefConfig } from "../config.js";
import { judgeBriefGate, judgeDirectionChange } from "../judge.js";

type Turn = { role: "person" | "agent"; text: string };
type GateSet = {
  contexts: Record<string, { covers: GateCoverCandidate[]; recent: Turn[] }>;
  cases: Array<{
    ctx: string;
    text: string;
    expect: GateVerdict;
    accept?: GateVerdict[];
    /** Written after the instructions were settled; never used to tune them. */
    heldout?: boolean;
    seam?: "owner" | "handoff";
    agent?: string;
    note?: string;
  }>;
};
type PivotSet = {
  contexts: Record<
    string,
    {
      standing: Array<{ key: string; kind: string; text: string }>;
      work: PivotWorkCandidate[];
      recent: Turn[];
    }
  >;
  cases: Array<{
    ctx: string;
    text: string;
    expect: boolean;
    replaces?: string;
    affects?: string[];
    note?: string;
  }>;
};

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const arg = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const which = arg("--set") ?? "gate";
const repeat = Number(arg("--repeat")) || 1;
const jsonOut = arg("--json");
const parallel = Number(arg("--parallel")) || 4;
const say = (line: string) => process.stdout.write(`${line}\n`);
const config = briefConfig();
const pct = (n: number, of: number) => (of ? `${((100 * n) / of).toFixed(1)}%` : "n/a");
const quantile = (values: number[], q: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
};

async function pool<T, R>(items: T[], worker: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(parallel, items.length) }, async () => {
      while (next < items.length) {
        const at = next;
        next += 1;
        out[at] = await worker(items[at]!);
      }
    }),
  );
  return out;
}

async function gate() {
  const set = JSON.parse(readFileSync(join(here, "gate-eval-set.json"), "utf8")) as GateSet;
  const jobs = Array.from({ length: repeat }, () => set.cases).flat();
  const rows = await pool(jobs, async (item) => {
    const ctx = set.contexts[item.ctx];
    if (!ctx) throw new Error(`unknown context ${item.ctx}`);
    const judged = await judgeBriefGate(
      briefGateJudgeInput({
        request: item.text,
        seam: item.seam ?? "owner",
        ...(item.agent ? { agent: { name: item.agent } } : {}),
        recent: ctx.recent,
        covers: ctx.covers,
        maxBytes: config.judgeMaxInputBytes,
      }),
      config,
      { fetchImpl: uncachedFetch },
    );
    const decision = decideBriefGate({
      judged: judged.answer,
      coverKeys: ctx.covers.map((cover) => cover.key),
      thresholds: config,
    });
    const ok = (item.accept ?? [item.expect]).includes(decision.verdict);
    return {
      text: item.text,
      ctx: item.ctx,
      expect: item.expect,
      got: decision.verdict,
      basis: decision.basis,
      soft: decision.soft,
      ok,
      ms: judged.ms,
      hedged: judged.hedged === true,
      answer: typeof judged.answer === "string" ? judged.answer : judged.answer,
      note: item.note,
    };
  });
  const classes: GateVerdict[] = ["none", "self_brief", "owner_brief"];
  say(
    `brief gate: ${rows.length} cases, model ${process.env.BRIEF_GATE_JUDGE_MODEL ?? process.env.MEMORY_LEDGER_MODEL ?? "?"}`,
  );
  for (const cls of classes) {
    const of = rows.filter((row) => row.expect === cls);
    say(
      `  ${cls.padEnd(12)} ${of.filter((row) => row.ok).length}/${of.length} (${pct(of.filter((row) => row.ok).length, of.length)})`,
    );
  }
  const total = rows.filter((row) => row.ok).length;
  say(`  overall      ${total}/${rows.length} (${pct(total, rows.length)})`);
  const small = rows.filter((row) => row.expect === "none");
  const over = small.filter((row) => row.got === "owner_brief");
  const notOwner = rows.filter((row) => row.expect !== "owner_brief");
  const overAll = notOwner.filter((row) => row.got === "owner_brief" && !row.ok);
  const large = rows.filter((row) => row.expect === "owner_brief");
  const miss = large.filter((row) => row.got === "none");
  say(
    `  OVER-GATING (expected none, got owner_brief): ${over.length}/${small.length} (${pct(over.length, small.length)})`,
  );
  say(
    `  over-gating incl. self_brief work sent to the owner: ${overAll.length}/${notOwner.length} (${pct(overAll.length, notOwner.length)})`,
  );
  say(
    `  DANGEROUS MISS (expected owner_brief, got none): ${miss.length}/${large.length} (${pct(miss.length, large.length)})`,
  );
  const failures = rows.filter((row) => typeof row.answer === "string");
  say(
    `  judge failures (safe default used): ${failures.length} [${failures.map((row) => row.answer).join(", ")}]`,
  );
  say(
    `  latency ms: p50 ${quantile(
      rows.map((row) => row.ms),
      0.5,
    )}, p90 ${quantile(
      rows.map((row) => row.ms),
      0.9,
    )}, max ${Math.max(...rows.map((row) => row.ms))}; hedged ${rows.filter((row) => row.hedged).length}`,
  );
  for (const row of rows.filter((row) => !row.ok))
    say(
      `  MISS expect=${row.expect} got=${row.got} (${row.basis}) [${row.ctx}] ${row.text.slice(0, 90)} :: ${typeof row.answer === "string" ? row.answer : `${row.answer.effort}/${row.answer.taste}/out=${row.answer.outward}/cov=${row.answer.coveredBy}/c=${row.answer.confidence}/work=${row.answer.isWork}`}`,
    );
  return rows;
}

async function pivot() {
  const set = JSON.parse(readFileSync(join(here, "pivot-eval-set.json"), "utf8")) as PivotSet;
  const jobs = Array.from({ length: repeat }, () => set.cases).flat();
  const rows = await pool(jobs, async (item) => {
    const ctx = set.contexts[item.ctx];
    if (!ctx) throw new Error(`unknown context ${item.ctx}`);
    const judged = await judgeDirectionChange(
      pivotJudgeInput({
        message: item.text,
        recent: ctx.recent,
        standing: ctx.standing,
        work: ctx.work,
        maxBytes: config.pivotMaxInputBytes,
      }),
      config,
      { fetchImpl: uncachedFetch },
    );
    const decision = decidePivot({
      judged: judged.answer,
      standingKeys: ctx.standing.map((entry) => entry.key),
      work: ctx.work,
      minConfidence: config.pivotMinConfidence,
    });
    const flagged = (decision.affected ?? []).map((entry) => entry.key);
    return {
      text: item.text,
      expect: item.expect,
      got: decision.pivot,
      basis: decision.basis,
      ok: decision.pivot === item.expect,
      replacesOk:
        !item.expect || !decision.pivot || !item.replaces
          ? undefined
          : decision.replacesKey === item.replaces,
      affectsOk:
        !item.expect || !decision.pivot || !item.affects
          ? undefined
          : item.affects.every((key) => flagged.includes(key)),
      flagged,
      dropped: (decision.affected ?? [])
        .filter((entry) => entry.action === "drop")
        .map((e) => e.key),
      key: decision.key,
      statement: decision.statement,
      confidence: typeof judged.answer === "string" ? judged.answer : judged.answer.confidence,
      ms: judged.ms,
      note: item.note,
    };
  });
  say(`direction change: ${rows.length} cases, bar ${config.pivotMinConfidence}`);
  const yes = rows.filter((row) => row.expect);
  const no = rows.filter((row) => !row.expect);
  say(
    `  change       ${yes.filter((row) => row.ok).length}/${yes.length} (${pct(yes.filter((row) => row.ok).length, yes.length)})`,
  );
  say(
    `  not a change ${no.filter((row) => row.ok).length}/${no.length} (${pct(no.filter((row) => row.ok).length, no.length)})`,
  );
  say(
    `  overall      ${rows.filter((row) => row.ok).length}/${rows.length} (${pct(rows.filter((row) => row.ok).length, rows.length)})`,
  );
  const wrong = no.filter((row) => row.got);
  say(
    `  DANGEROUS (normal message read as a change of direction): ${wrong.length}/${no.length} (${pct(wrong.length, no.length)})`,
  );
  say(
    `  misses (a change read as a normal message): ${yes.filter((row) => !row.got).length}/${yes.length}`,
  );
  const replaced = rows.filter((row) => row.replacesOk !== undefined);
  say(
    `  replaced entry named right: ${replaced.filter((row) => row.replacesOk).length}/${replaced.length}`,
  );
  const affected = rows.filter((row) => row.affectsOk !== undefined);
  say(
    `  affected work all flagged: ${affected.filter((row) => row.affectsOk).length}/${affected.length}`,
  );
  say(`  items recommended "drop": ${rows.reduce((sum, row) => sum + row.dropped.length, 0)}`);
  say(
    `  latency ms: p50 ${quantile(
      rows.map((row) => row.ms),
      0.5,
    )}, p90 ${quantile(
      rows.map((row) => row.ms),
      0.9,
    )}, max ${Math.max(...rows.map((row) => row.ms))}`,
  );
  for (const row of rows.filter(
    (row) => !row.ok || row.replacesOk === false || row.affectsOk === false,
  ))
    say(
      `  ${row.ok ? "PART" : "MISS"} expect=${row.expect} got=${row.got} (${row.basis}, c=${row.confidence}) key=${row.key ?? ""} flagged=[${row.flagged.join(",")}] ${row.text.slice(0, 80)}`,
    );
  return rows;
}

const rows = which === "pivot" ? await pivot() : await gate();
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(rows, null, 1));
