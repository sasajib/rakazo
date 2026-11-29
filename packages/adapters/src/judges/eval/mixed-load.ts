/**
 * Fork (FORK.md 1.52): a mixed load through the process's judge scheduler, against the real
 * endpoint. N owner messages arrive within a short window; each starts what a real message
 * starts (the routing judge p0, the brief gate p1 that a waiting tool call raises to p0 after a
 * moment, work intake p2, direction change p2), and beside them M agent questions reach the
 * decision judge (p0). Inputs are cases of the judges' eval sets. Prints, per class and per
 * judge, the time from arrival to verdict (p50 / p90 / max), the wait for a slot, the calls that
 * ended without a verdict, and whether every call started came back (nothing dropped).
 *
 *   MEMORY_LEDGER_MODEL_URL=… MEMORY_LEDGER_MODEL_API_KEY=… MEMORY_LEDGER_MODEL=… \
 *     npx tsx packages/adapters/src/judges/eval/mixed-load.ts [--messages 6] [--questions 4]
 *     [--window 2000] [--offset 0] [--json out.json]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { GateCoverCandidate, PendingDecision, PivotWorkCandidate } from "@rakazo/core";
import {
  briefGateJudgeInput,
  DEFAULT_DECISION_POLICY,
  pivotJudgeInput,
  routingJudgeInput,
  workIntakeInput,
} from "@rakazo/core";
import { briefConfig } from "../../briefs/config.js";
import { judgeBriefGate, judgeDirectionChange } from "../../briefs/judge.js";
import { decisionsConfig } from "../../decisions/config.js";
import { judgePendingDecision } from "../../decisions/judge.js";
import { routingConfig } from "../../runs/routing/routing-config.js";
import { judgeMessageRoute } from "../../runs/routing/routing-judge.js";
import { workLedgerConfig } from "../../work-ledger/config.js";
import { judgeWorkIntake } from "../../work-ledger/judges.js";
import type { JudgeCallRecord } from "../scheduler.js";
import { judgeSchedulerConfig, judgeTicket, observeJudgeCalls } from "../scheduler.js";
import { uncachedFetch } from "./uncached-fetch.js";

const here = dirname(fileURLToPath(import.meta.url));
const load = <T>(path: string) => JSON.parse(readFileSync(join(here, path), "utf8")) as T;
type Turn = { role: "person" | "agent"; text: string };
const gateSet = load<{
  contexts: Record<string, { covers: GateCoverCandidate[]; recent: Turn[] }>;
  cases: Array<{ ctx: string; text: string }>;
}>("../../briefs/eval/gate-eval-set.json");
const pivotSet = load<{
  contexts: Record<
    string,
    {
      standing: Array<{ key: string; kind: string; text: string }>;
      work: PivotWorkCandidate[];
      recent: Turn[];
    }
  >;
  cases: Array<{ ctx: string; text: string }>;
}>("../../briefs/eval/pivot-eval-set.json");
const workSet = load<{ intake: Array<{ text: string; streams?: string[] }> }>(
  "../../work-ledger/eval/work-eval-set.json",
);
const decisionSet = load<{
  cases: Array<{ q: string; opts?: string[]; detail?: string; task?: string; src: string }>;
}>("../../decisions/eval/decision-eval-set.json");

const args = process.argv.slice(2);
const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const messages = Math.min(8, Math.max(1, Number(flag("--messages")) || 6));
const questions = Math.min(8, Math.max(0, Number(flag("--questions") ?? 4)));
const windowMs = Math.max(0, Number(flag("--window") ?? 2_000));
const offset = Math.max(0, Number(flag("--offset")) || 0);
const jsonOut = flag("--json");
/**
 * Which process's judges: `api` (routing, work intake), `worker` (brief gate, direction change,
 * decision) or `both` in this one process. Two runs at once, one per side, are what production
 * does: each process has its own scheduler and the endpoint sees the sum.
 */
const side = flag("--side") ?? "both";
const onApi = side !== "worker";
const onWorker = side !== "api";
const say = (line: string) => process.stdout.write(`${line}\n`);
const pick = <T>(list: T[], index: number): T => list[(offset + index) % list.length] as T;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const records: JudgeCallRecord[] = [];
observeJudgeCalls((record) => records.push(record));
type Row = { judge: string; arrivedAt: number; verdictMs: number; verdict: boolean };
const rows: Row[] = [];
let started = 0;
const t0 = Date.now();
const timed = async (judge: string, call: () => Promise<{ answer: unknown }>): Promise<void> => {
  started += 1;
  const arrivedAt = Date.now();
  const judged = await call();
  rows.push({
    judge,
    arrivedAt: arrivedAt - t0,
    verdictMs: Date.now() - arrivedAt,
    verdict: typeof judged.answer !== "string",
  });
};

const routing = routingConfig();
const brief = briefConfig();
const work = workLedgerConfig();
const decisions = decisionsConfig();

async function ownerMessage(index: number): Promise<void> {
  await pause(Math.round((windowMs * index) / Math.max(1, messages)));
  const gateCase = pick(gateSet.cases, index * 7);
  const gateCtx = gateSet.contexts[gateCase.ctx];
  const pivotCase = pick(pivotSet.cases, index * 5);
  const pivotCtx = pivotSet.contexts[pivotCase.ctx];
  const intakeCase = pick(workSet.intake, index * 3);
  const ticket = judgeTicket();
  const skip = Promise.resolve();
  await Promise.all([
    !onApi
      ? skip
      : timed("routing", () =>
          judgeMessageRoute(
            routingJudgeInput({
              message: gateCase.text,
              tasks: [
                {
                  runId: "r1",
                  state: "working",
                  title: "Earlier task of this chat",
                  request: pick(workSet.intake, index * 3 + 1).text,
                  progress: "working on it",
                  createdAt: new Date(t0 - 60_000),
                } as never,
              ],
              recentTurns: gateCtx?.recent ?? [],
            }),
            routing,
            { fetchImpl: uncachedFetch },
          ),
        ),
    !onWorker
      ? skip
      : timed("brief_gate", () =>
          judgeBriefGate(
            briefGateJudgeInput({
              request: gateCase.text,
              seam: "owner",
              recent: gateCtx?.recent ?? [],
              covers: gateCtx?.covers ?? [],
              maxBytes: brief.judgeMaxInputBytes,
            }),
            brief,
            { ticket, fetchImpl: uncachedFetch },
          ),
        ),
    // A second after the run started, its first producing tool call waits on the gate.
    pause(1_000).then(() => ticket.promote("p0")),
    !onApi
      ? skip
      : timed("work_intake", () =>
          judgeWorkIntake(
            workIntakeInput({
              message: intakeCase.text,
              workstreams: (intakeCase.streams ?? []).map((title, at) => ({
                key: `W${at + 1}`,
                title,
                state: "now",
              })),
            } as never),
            work,
            { fetchImpl: uncachedFetch },
          ),
        ),
    !onWorker
      ? skip
      : timed("direction_change", () =>
          judgeDirectionChange(
            pivotJudgeInput({
              message: pivotCase.text,
              recent: pivotCtx?.recent ?? [],
              standing: pivotCtx?.standing ?? [],
              work: pivotCtx?.work ?? [],
              maxBytes: brief.pivotMaxInputBytes,
            }),
            brief,
            { fetchImpl: uncachedFetch },
          ),
        ),
  ]);
}

async function agentQuestion(index: number): Promise<void> {
  await pause(300 + Math.round((windowMs * index) / Math.max(1, questions)));
  const item = pick(decisionSet.cases, index * 11);
  await timed("decision", () =>
    judgePendingDecision(
      {
        source: item.src as PendingDecision["source"],
        question: item.q,
        options: item.opts,
        detail: item.detail,
        task: item.task,
      },
      DEFAULT_DECISION_POLICY,
      { config: decisions, fetchImpl: uncachedFetch },
    ),
  );
}

const loadBefore = loadavg()[0] ?? 0;
await Promise.all([
  ...Array.from({ length: messages }, (_, index) => ownerMessage(index)),
  ...Array.from({ length: onWorker ? questions : 0 }, (_, index) => agentQuestion(index)),
]);
const wallMs = Date.now() - t0;

const quantile = (values: number[], q: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length
    ? (sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0)
    : 0;
};
const line = (label: string, of: Row[], queue: number[]) =>
  say(
    `  ${label.padEnd(18)} calls ${String(of.length).padStart(2)}  verdict ${of.filter((row) => row.verdict).length}/${of.length}  to verdict p50 ${quantile(
      of.map((row) => row.verdictMs),
      0.5,
    )} p90 ${quantile(
      of.map((row) => row.verdictMs),
      0.9,
    )} max ${Math.max(0, ...of.map((row) => row.verdictMs))} ms  queue p50 ${quantile(queue, 0.5)} p90 ${quantile(queue, 0.9)} max ${Math.max(0, ...queue)} ms`,
  );
const scheduler = judgeSchedulerConfig();
say(
  `mixed load (side ${side}): ${messages} owner messages within ${windowMs} ms + ${questions} agent questions; JUDGE_MAX_CONCURRENT ${scheduler.maxConcurrent}, p2 max ${scheduler.p2MaxConcurrent}; wall ${wallMs} ms; load ${loadBefore.toFixed(1)}/${(loadavg()[0] ?? 0).toFixed(1)}`,
);
say(
  `started ${started}, came back ${rows.length}, scheduler lines ${records.length}: ${started === rows.length ? "nothing dropped" : "DROPPED"}`,
);
say("per class (the class the call ran or ended in):");
for (const priority of ["p0", "p1", "p2"] as const) {
  const of = records.filter((record) => record.priority === priority);
  say(
    `  ${priority}: calls ${of.length}, ran ${of.filter((record) => record.outcome === "ran").length}, no slot ${of.filter((record) => record.outcome === "queue_timeout").length}, hedged ${of.filter((record) => record.hedged).length}; queue p50 ${quantile(
      of.map((record) => record.queueMs),
      0.5,
    )} p90 ${quantile(
      of.map((record) => record.queueMs),
      0.9,
    )} max ${Math.max(0, ...of.map((record) => record.queueMs))} ms; run p50 ${quantile(
      of.map((record) => record.runMs),
      0.5,
    )} p90 ${quantile(
      of.map((record) => record.runMs),
      0.9,
    )} ms; queue+run p50 ${quantile(
      of.map((record) => record.queueMs + record.runMs),
      0.5,
    )} p90 ${quantile(
      of.map((record) => record.queueMs + record.runMs),
      0.9,
    )} ms`,
  );
}
say("per judge (from arrival to verdict):");
for (const judge of ["routing", "decision", "brief_gate", "work_intake", "direction_change"])
  line(
    judge,
    rows.filter((row) => row.judge === judge),
    records.filter((record) => record.name === judge).map((record) => record.queueMs),
  );
if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ rows, records, wallMs }, null, 2));
