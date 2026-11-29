/**
 * Fork (integration 1129): what one message of the owner waits for the blocking judges, measured
 * against the real judge endpoint. For each sampled message the brief gate and the direction-change
 * judge are asked TOGETHER, as a run does before its first model call; the wait is the slower one.
 *
 *   MEMORY_LEDGER_MODEL_URL=… MEMORY_LEDGER_MODEL_API_KEY=… MEMORY_LEDGER_MODEL=… \
 *     npx tsx packages/adapters/src/briefs/eval/judge-overhead.ts [--n 20] [--salt 1] [--json out.json]
 *   (or the routing judge's MESSAGE_ROUTING_JUDGE_URL / _API_KEY / _MODEL)
 *
 * Limits come from the environment like in production (BRIEF_GATE_JUDGE_TIMEOUT_MS,
 * DIRECTION_CHANGE_JUDGE_TIMEOUT_MS, BRIEF_GATE_JUDGE_HEDGE_MS, JUDGE_BUDGET_BLOCKING_MS), so the
 * same script measures the earlier settings and the present ones. One message at a time: this
 * measures latency, not throughput. Read-only model calls; nothing in the product is touched.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { GateCoverCandidate, PivotWorkCandidate } from "@rakazo/core";
import { briefGateJudgeInput, pivotJudgeInput } from "@rakazo/core";
import { briefConfig } from "../config.js";
import { judgeBriefGate, judgeDirectionChange } from "../judge.js";

type Turn = { role: "person" | "agent"; text: string };
const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const arg = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const count = Number(arg("--n")) || 20;
const jsonOut = arg("--json");
// A gateway may answer a body it has seen from its cache (measured: 0.8 s instead of 3.5 s for
// requests the eval had sent minutes before). Trailing spaces make each measurement's bodies new.
const salt = " ".repeat(Math.max(0, Number(arg("--salt")) || 0));
const config = briefConfig();

const gateSet = JSON.parse(readFileSync(join(here, "gate-eval-set.json"), "utf8")) as {
  contexts: Record<string, { covers: GateCoverCandidate[]; recent: Turn[] }>;
  cases: Array<{ ctx: string; text: string }>;
};
const pivotSet = JSON.parse(readFileSync(join(here, "pivot-eval-set.json"), "utf8")) as {
  contexts: Record<
    string,
    {
      standing: Array<{ key: string; kind: string; text: string }>;
      work: PivotWorkCandidate[];
      recent: Turn[];
    }
  >;
};
// The same standing orders and open work for every message, as one Space has.
const space = Object.values(pivotSet.contexts)[0]!;
// Spread over the set, so short and long requests are both in the sample.
const step = Math.max(1, Math.floor(gateSet.cases.length / count));
const sample = gateSet.cases.filter((_, index) => index % step === 0).slice(0, count);

const quantile = (values: number[], q: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.round(q * (sorted.length - 1)))] ?? 0;
};

const rows: Array<{
  waitMs: number;
  gateMs: number;
  pivotMs: number;
  gateCut: boolean;
  pivotCut: boolean;
}> = [];
for (const item of sample) {
  const ctx = gateSet.contexts[item.ctx]!;
  const started = Date.now();
  const [gate, pivot] = await Promise.all([
    judgeBriefGate(
      briefGateJudgeInput({
        request: item.text,
        seam: "owner",
        recent: ctx.recent,
        covers: ctx.covers,
        maxBytes: config.judgeMaxInputBytes,
      }) + salt,
      config,
    ),
    judgeDirectionChange(
      pivotJudgeInput({
        message: item.text,
        recent: ctx.recent,
        standing: space.standing,
        work: space.work,
        maxBytes: config.pivotMaxInputBytes,
      }) + salt,
      config,
    ),
  ]);
  rows.push({
    waitMs: Date.now() - started,
    gateMs: gate.ms,
    pivotMs: pivot.ms,
    gateCut: typeof gate.answer === "string",
    pivotCut: typeof pivot.answer === "string",
  });
}
const waits = rows.map((row) => row.waitMs);
const summary = {
  messages: rows.length,
  limits: {
    gateMs: config.judgeTimeoutMs,
    directionMs: config.pivotTimeoutMs,
    hedgeMs: config.judgeHedgeMs,
  },
  waitMs: { p50: quantile(waits, 0.5), p90: quantile(waits, 0.9), max: Math.max(...waits) },
  gateMs: {
    p50: quantile(
      rows.map((row) => row.gateMs),
      0.5,
    ),
    p90: quantile(
      rows.map((row) => row.gateMs),
      0.9,
    ),
  },
  directionMs: {
    p50: quantile(
      rows.map((row) => row.pivotMs),
      0.5,
    ),
    p90: quantile(
      rows.map((row) => row.pivotMs),
      0.9,
    ),
  },
  gateWithoutVerdict: rows.filter((row) => row.gateCut).length,
  directionWithoutVerdict: rows.filter((row) => row.pivotCut).length,
};
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ summary, rows }, null, 2));
