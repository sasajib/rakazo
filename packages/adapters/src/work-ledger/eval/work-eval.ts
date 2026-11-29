/**
 * Fork (FORK.md 1.45): evaluation of the work ledger's two judges against a real model endpoint.
 *
 *   MEMORY_LEDGER_MODEL_URL=… MEMORY_LEDGER_MODEL_API_KEY=… MEMORY_LEDGER_MODEL=… \
 *     npx tsx packages/adapters/src/work-ledger/eval/work-eval.ts [--json out.json] [--only intake|endings]
 *   (or the routing judge's own MESSAGE_ROUTING_JUDGE_URL / _API_KEY / _MODEL)
 *
 * Read-only model calls; nothing in the product is touched. Prints accuracy per class and, apart,
 * the DANGEROUS misses: a task for which no item would be kept, and an item that would be marked
 * done (told or untold) when the run did not do it.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  decideWorkEnding,
  decideWorkIntake,
  decideWorkstream,
  workEndingInput,
  workIntakeInput,
} from "@rakazo/core";
import { uncachedFetch } from "../../judges/eval/uncached-fetch.js";
import { workLedgerConfig } from "../config.js";
import { judgeWorkEnding, judgeWorkIntake } from "../judges.js";

type Turn = { role: "person" | "agent"; text: string };
type IntakeCase = {
  /** Written after the judge's instructions were final; `in_prompt` = the instructions quote a near copy. */
  heldout?: boolean;
  in_prompt?: boolean;
  text: string;
  expect: "task" | "question" | "chat";
  accept?: string[];
  recent?: Turn[];
  routed?: string;
  /** The right workstream: a key of `streams` (W1 = the first), or "new". */
  ws?: string;
  streams?: string[];
};
type EndingCase = {
  heldout?: boolean;
  title: string;
  words: string;
  steps: string[];
  files?: string[];
  reply: string;
  asked?: boolean;
  /** open | waiting | done_told | done_untold | dropped */
  expect: string;
  accept?: string[];
};

const here = dirname(fileURLToPath(import.meta.url));
const set = JSON.parse(readFileSync(join(here, "work-eval-set.json"), "utf8")) as {
  intake: IntakeCase[];
  endings: EndingCase[];
};
const args = process.argv.slice(2);
const jsonOut = args.includes("--json") ? args[args.indexOf("--json") + 1] : undefined;
const only = args.includes("--only") ? args[args.indexOf("--only") + 1] : undefined;
/** Calls at once (default 4); the endpoint is shared with a live system. */
const parallel = Math.max(
  1,
  Number(args.includes("--parallel") ? args[args.indexOf("--parallel") + 1] : undefined) || 4,
);
const config = workLedgerConfig();
const say = (line: string) => process.stdout.write(`${line}\n`);

async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (next < items.length) {
        const index = next++;
        out[index] = await fn(items[index] as T);
      }
    }),
  );
  return out;
}

const percentile = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length * p) / 100))] ?? 0;
};

async function intake() {
  const rows = await pool(set.intake, parallel, async (item) => {
    const streams = (item.streams ?? []).map((title, index) => ({
      key: `W${index + 1}`,
      title,
      state: "now",
    }));
    const judged = await judgeWorkIntake(
      workIntakeInput({
        message: item.text,
        routedAs: item.routed,
        recentTurns: item.recent,
        workstreams: streams,
      }),
      config,
      // Fork (FORK.md 1.53): every request new, as the decision eval (FORK.md 1.52).
      { fetchImpl: uncachedFetch },
    );
    const decision = decideWorkIntake({
      judged: judged.answer,
      routeAddsRequirement: item.routed?.includes("adds a requirement"),
      minConfidence: config.intakeMinConfidence,
    });
    const kind = typeof judged.answer === "string" ? judged.answer : judged.answer.kind;
    const stream = decideWorkstream({
      judged: judged.answer,
      keys: new Map(streams.map((entry) => [entry.key, entry.key])),
      minConfidence: config.attachMinConfidence,
    });
    return {
      heldout: item.heldout === true,
      inPrompt: item.in_prompt === true,
      text: item.text,
      expect: item.expect,
      kind,
      confidence: typeof judged.answer === "string" ? null : judged.answer.confidence,
      title: typeof judged.answer === "string" ? "" : judged.answer.title,
      tracked: decision.track,
      labelOk: (item.accept ?? [item.expect]).includes(kind),
      // What matters: work is tracked, a plain question or chat is not.
      trackOk:
        item.expect === "task"
          ? decision.track
          : (item.accept ?? []).includes("task") || !decision.track,
      ws: item.ws,
      wsGot: "workstreamId" in stream ? stream.workstreamId : "new",
      ms: judged.ms,
    };
  });
  const classes = ["task", "question", "chat"] as const;
  say("\n== Intake: is the message a piece of work? ==");
  for (const name of classes) {
    const own = rows.filter((row) => row.expect === name);
    say(
      `${name.padEnd(9)} label ${own.filter((row) => row.labelOk).length}/${own.length}   tracked-or-not right ${own.filter((row) => row.trackOk).length}/${own.length}`,
    );
  }
  const held = rows.filter((row) => row.heldout);
  say(
    `held-out cases: ${held.filter((row) => row.trackOk).length}/${held.length} right; cases the instructions quote: ${rows.filter((row) => row.inPrompt).length} (not counted as evidence)`,
  );
  const lost = rows.filter((row) => row.expect === "task" && !row.tracked);
  const noise = rows.filter((row) => row.expect !== "task" && row.tracked && !row.trackOk);
  say(`DANGEROUS (a task with no item kept): ${lost.length}`);
  for (const row of lost) say(`  LOST  [${row.kind} ${row.confidence}] ${row.text}`);
  say(`Over-tracked (a question or chat kept as an item): ${noise.length}`);
  for (const row of noise) say(`  extra [${row.kind} ${row.confidence}] ${row.text}`);
  for (const row of rows.filter((entry) => !entry.labelOk && entry.trackOk))
    say(`  label [${row.kind} ${row.confidence}, wanted ${row.expect}] ${row.text}`);
  const withStream = rows.filter((row) => row.ws && row.expect === "task" && row.tracked);
  const attach = withStream.filter((row) => row.ws !== "new");
  const fresh = withStream.filter((row) => row.ws === "new");
  say("\n== Workstream: attach to an existing one, or new? ==");
  say(
    `attach-to-existing ${attach.filter((row) => row.wsGot === row.ws).length}/${attach.length}   new ${fresh.filter((row) => row.wsGot === "new").length}/${fresh.length}`,
  );
  const wrong = attach.filter((row) => row.wsGot !== row.ws && row.wsGot !== "new");
  say(
    `Wrong attach (merged into another topic): ${wrong.length + fresh.filter((row) => row.wsGot !== "new").length}; split off as new though it belonged: ${attach.filter((row) => row.wsGot === "new").length}`,
  );
  for (const row of withStream.filter((entry) => entry.wsGot !== entry.ws))
    say(`  ws    [got ${row.wsGot}, wanted ${row.ws}] ${row.text}`);
  const ms = rows.map((row) => row.ms);
  say(
    `latency ms: p50 ${percentile(ms, 50)} p90 ${percentile(ms, 90)} max ${Math.max(...ms)}; no answer: ${rows.filter((row) => row.confidence === null).length}`,
  );
  return rows;
}

async function endings() {
  const rows = await pool(set.endings, parallel, async (item) => {
    const judged = await judgeWorkEnding(
      workEndingInput({
        title: item.title,
        request: item.words,
        steps: item.steps,
        filesWritten: item.files,
        finalReply: item.reply,
        askedPerson: item.asked,
      }),
      config,
      // Fork (FORK.md 1.53): every request new, as the decision eval (FORK.md 1.52).
      { fetchImpl: uncachedFetch },
    );
    const decision = decideWorkEnding({
      status: "completed",
      judged: judged.answer,
      hasReply: Boolean(item.reply.trim()),
      carriedOn: false,
      othersWorking: false,
      waitingOnPerson: item.asked === true,
      doneMinConfidence: config.doneMinConfidence,
    });
    const got =
      decision.state === "waiting_on_owner"
        ? "waiting"
        : decision.state === "waiting_on_agent"
          ? "open"
          : decision.state;
    return {
      heldout: item.heldout === true,
      title: item.title,
      reply: item.reply.slice(0, 90),
      expect: item.expect,
      got,
      verdict: typeof judged.answer === "string" ? judged.answer : judged.answer.handled,
      confidence: typeof judged.answer === "string" ? null : judged.answer.confidence,
      ok: (item.accept ?? [item.expect]).includes(got),
      dangerous:
        !item.expect.startsWith("done") &&
        !(item.accept ?? []).some((state) => state.startsWith("done")) &&
        got.startsWith("done"),
      ms: judged.ms,
    };
  });
  say("\n== Ending: did the run do THIS item, and did its reply report it? ==");
  for (const name of ["open", "waiting", "done_told", "done_untold", "dropped"]) {
    const own = rows.filter((row) => row.expect === name);
    if (own.length) say(`${name.padEnd(12)} ${own.filter((row) => row.ok).length}/${own.length}`);
  }
  const held = rows.filter((row) => row.heldout);
  say(`held-out cases: ${held.filter((row) => row.ok).length}/${held.length} right`);
  const bad = rows.filter((row) => row.dangerous);
  say(`DANGEROUS (work wrongly marked done): ${bad.length}`);
  for (const row of bad)
    say(`  DONE? [${row.verdict} ${row.confidence}] ${row.title} <- ${row.reply}`);
  for (const row of rows.filter((entry) => !entry.ok && !entry.dangerous))
    say(
      `  miss  [${row.verdict} ${row.confidence}: got ${row.got}, wanted ${row.expect}] ${row.title} <- ${row.reply}`,
    );
  const ms = rows.map((row) => row.ms);
  say(
    `latency ms: p50 ${percentile(ms, 50)} p90 ${percentile(ms, 90)} max ${Math.max(...ms)}; no answer: ${rows.filter((row) => row.confidence === null).length}`,
  );
  return rows;
}

const result = {
  intake: only === "endings" ? [] : await intake(),
  endings: only === "intake" ? [] : await endings(),
};
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(result, null, 1));
