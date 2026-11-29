/**
 * Fork (integration 1129, part 2): what a run's FIRST model call waits for the brief gate and the
 * direction-change judge, measured against the real judge endpoint. Both judges are started
 * together, as a run does; the first model call waits for each at most
 * BRIEF_GATE_FIRST_CALL_WAIT_MS (default 0), and a later verdict is applied when it arrives. For every
 * message this prints what the first call waited now, and what it would have waited before (the
 * slower judge), which is also when a hand-off or producing tool call can go ahead at the earliest.
 *
 *   MEMORY_LEDGER_MODEL_URL=… MEMORY_LEDGER_MODEL_API_KEY=… MEMORY_LEDGER_MODEL=… \
 *     npx tsx packages/adapters/src/briefs/eval/first-call-wait.ts [--n 20] [--salt 1] [--json out.json]
 *
 * One message at a time: latency, not throughput. Read-only model calls; nothing else is touched.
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
// Trailing spaces make each measurement's bodies new to a caching gateway.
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
const space = Object.values(pivotSet.contexts)[0]!;
const step = Math.max(1, Math.floor(gateSet.cases.length / count));
const sample = gateSet.cases.filter((_, index) => index % step === 0).slice(0, count);

const quantile = (values: number[], q: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.round(q * (sorted.length - 1)))] ?? 0;
};
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const grace = config.firstCallWaitMs;
// The same rule as briefPromptState: a verdict in time, or go on without it.
const inTime = <T>(work: Promise<T>): Promise<T | undefined> =>
  grace >= config.judgeTimeoutMs ? work : Promise.race([work, pause(grace).then(() => undefined)]);

const rows: Array<{
  firstCallWaitMs: number;
  verdictsMs: number;
  gateMs: number;
  pivotMs: number;
  gateInPrompt: boolean;
  gateCut: boolean;
  pivotCut: boolean;
}> = [];
for (const item of sample) {
  const ctx = gateSet.contexts[item.ctx]!;
  const started = Date.now();
  const gateWork = judgeBriefGate(
    briefGateJudgeInput({
      request: item.text,
      seam: "owner",
      recent: ctx.recent,
      covers: ctx.covers,
      maxBytes: config.judgeMaxInputBytes,
    }) + salt,
    config,
  );
  const pivotWork = judgeDirectionChange(
    pivotJudgeInput({
      message: item.text,
      recent: ctx.recent,
      standing: space.standing,
      work: space.work,
      maxBytes: config.pivotMaxInputBytes,
    }) + salt,
    config,
  );
  const [gateSeen] = await Promise.all([inTime(gateWork), inTime(pivotWork)]);
  const firstCallWaitMs = Date.now() - started;
  const [gate, pivot] = await Promise.all([gateWork, pivotWork]);
  rows.push({
    firstCallWaitMs,
    verdictsMs: Date.now() - started,
    gateMs: gate.ms,
    pivotMs: pivot.ms,
    gateInPrompt: gateSeen !== undefined,
    gateCut: typeof gate.answer === "string",
    pivotCut: typeof pivot.answer === "string",
  });
}
const of = (pick: (row: (typeof rows)[number]) => number) => {
  const values = rows.map(pick);
  return { p50: quantile(values, 0.5), p90: quantile(values, 0.9), max: Math.max(...values) };
};
const summary = {
  messages: rows.length,
  limits: {
    firstCallWaitMs: grace,
    gateMs: config.judgeTimeoutMs,
    directionMs: config.pivotTimeoutMs,
    hedgeMs: config.judgeHedgeMs,
  },
  firstCallWaitMs: of((row) => row.firstCallWaitMs),
  bothVerdictsMs: of((row) => row.verdictsMs),
  gateMs: of((row) => row.gateMs),
  directionMs: of((row) => row.pivotMs),
  gateVerdictInPrompt: rows.filter((row) => row.gateInPrompt).length,
  gateWithoutVerdict: rows.filter((row) => row.gateCut).length,
  directionWithoutVerdict: rows.filter((row) => row.pivotCut).length,
};
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ summary, rows }, null, 2));
