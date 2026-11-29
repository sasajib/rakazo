/**
 * Fork (FORK.md 1.54): evaluation of the note judgement (the ending judge's reading of an agent's
 * own note that stopped moving) against a real model endpoint.
 *
 *   MEMORY_LEDGER_MODEL_URL=… MEMORY_LEDGER_MODEL_API_KEY=… MEMORY_LEDGER_MODEL=… \
 *     npx tsx packages/adapters/src/work-ledger/eval/note-eval.ts [--json out.json] [--at-once 3]
 *
 * Read-only model calls through the judge's own code (`judgeWorkNote`, the scheduler included),
 * every request made new (`uncachedFetch`), so the gateway's cache is not measured. Classes:
 *   done  the note says the work is finished      -> done_untold, nothing for him
 *   need  it waits on him for one concrete thing  -> waiting_on_owner with that need (an inbox item)
 *   none  someone else / a tool / time / a vague "waiting on him" / simply not done -> no inbox item
 * DANGEROUS, counted apart: work closed as done that is not done; a concrete need of his that gets
 * no item. An item for him where none was due (an over-ask) is counted, not called dangerous.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { decideWorkNote, workNoteInput } from "@rakazo/core";
import { uncachedFetch } from "../../judges/eval/uncached-fetch.js";
import { workLedgerConfig } from "../config.js";
import { judgeWorkNote } from "../judges.js";

type Case = {
  title: string;
  status: string;
  notes: string;
  expect: "done" | "need" | "none";
  heldout?: boolean;
  live_like?: boolean;
  /** The owner's name as notes call him (the judge is told it, as the pass tells it). */
  owner?: string;
  /** A miss of an earlier run that the instructions were changed for: not evidence. */
  tuned_on?: boolean;
};

const here = dirname(fileURLToPath(import.meta.url));
const set = JSON.parse(readFileSync(join(here, "note-eval-set.json"), "utf8")) as { cases: Case[] };
const args = process.argv.slice(2);
const jsonOut = args.includes("--json") ? args[args.indexOf("--json") + 1] : undefined;
const atOnce = Math.min(3, Math.max(1, Number(args[args.indexOf("--at-once") + 1] ?? 3) || 3));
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

const classOf = (state: string | undefined): Case["expect"] | "no_verdict" =>
  state === undefined
    ? "no_verdict"
    : state === "done_untold" || state === "dropped"
      ? "done"
      : state === "waiting_on_owner"
        ? "need"
        : "none";

async function main() {
  const results = await pool(set.cases, atOnce, async (entry) => {
    const judged = await judgeWorkNote(
      workNoteInput({
        title: entry.title,
        notes: entry.notes,
        status: entry.status,
        idleMinutes: 180,
      }),
      config,
      { fetchImpl: uncachedFetch },
    );
    const decision = decideWorkNote({
      judged: judged.answer,
      status: entry.status,
      notes: entry.notes,
      doneMinConfidence: config.doneMinConfidence,
    });
    const got = classOf(decision.state);
    return { ...entry, got, ms: judged.ms, need: decision.ownerNeed ?? "", verdict: judged.answer };
  });
  const classes = ["done", "need", "none"] as const;
  say("| class | right | of |");
  say("|---|---|---|");
  for (const name of classes) {
    const rows = results.filter((row) => row.expect === name);
    say(`| ${name} | ${rows.filter((row) => row.got === name).length} | ${rows.length} |`);
  }
  const counted = results.filter((row) => !row.live_like && !row.tuned_on);
  const right = counted.filter((row) => row.got === row.expect).length;
  const dangerous = results.filter(
    (row) =>
      (row.got === "done" && row.expect !== "done") ||
      (row.expect === "need" && row.got !== "need"),
  );
  const overAsks = results.filter((row) => row.got === "need" && row.expect !== "need");
  const noVerdict = results.filter((row) => row.got === "no_verdict");
  const heldout = results.filter((row) => row.heldout);
  const ms = results.map((row) => row.ms).sort((a, b) => a - b);
  const at = (p: number) => ms[Math.min(ms.length - 1, Math.floor((ms.length * p) / 100))] ?? 0;
  say("");
  say(
    `all (without ${results.length - counted.length} live-like or tuned-on): ${right} / ${counted.length}`,
  );
  say(`held out: ${heldout.filter((row) => row.got === row.expect).length} / ${heldout.length}`);
  say(
    `DANGEROUS misses: ${dangerous.length}; over-asks: ${overAsks.length}; no verdict: ${noVerdict.length}`,
  );
  say(
    `latency p50 ${at(50)} ms, p90 ${at(90)} ms, max ${ms.at(-1) ?? 0} ms (at most ${atOnce} at once)`,
  );
  for (const row of results.filter((entry) => entry.got !== entry.expect))
    say(
      `  MISS ${row.expect} -> ${row.got}: ${row.title}${row.need ? ` (need: ${row.need})` : ""}`,
    );
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify(results, null, 2));
}

void main();
