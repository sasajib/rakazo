/**
 * Fork (FORK.md 1.46): evaluation of the two "settled" judges against a real model endpoint.
 *
 *   MEMORY_LEDGER_MODEL_URL=… MEMORY_LEDGER_MODEL_API_KEY=… MEMORY_LEDGER_MODEL=… \
 *     npx tsx packages/adapters/src/decisions/eval/inbox-settled-eval.ts [--json out.json] [--parallel 3]
 *
 * Set the endpoint variables inline for this command only, never exported in a shell that also
 * runs vitest or the harness. Read-only model calls; nothing in the product is touched.
 *
 *   answer: the owner answered one inbox question; which related WAITING questions does his
 *           answer settle too (judgeSettledByAnswer, the gate of inbox.ts: `same` with confidence
 *           at or above OWNER_INBOX_DEDUPE_MIN_CONFIDENCE)?
 *   reply:  an agent's later reply; which of its OPEN questions does it show to be settled (the
 *           `settled` list of judgeFinalReply, the gate of run-hooks.ts: verdict confidence >= 0.8)?
 *
 * No verdict settles nothing. Prints accuracy per class and, apart from it, the DANGEROUS misses:
 * an open item wrongly settled (a question of his is closed without an answer). The target is 0.
 * An item wrongly left open only costs him a tap.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { uncachedFetch } from "../../judges/eval/uncached-fetch.js";
import { decisionsConfig } from "../config.js";
import { judgeFinalReply, judgeSettledByAnswer } from "../judge.js";

type Item = { q: string; opts?: string[]; settled: boolean; cls: string };
type AnswerCase = { answered: { q: string; answer: string }; waiting: Item[]; note?: string };
type ReplyCase = {
  request: string;
  reply: string;
  reader: "owner" | "agent";
  open: Item[];
  note?: string;
};
type Row = {
  part: "answer" | "reply";
  index: number;
  cls: string;
  given: string;
  item: string;
  want: boolean;
  settled: boolean;
  confidence: number | null;
  raw: string;
  ms: number;
};

/** run-hooks.ts SETTLED_MIN_CONFIDENCE (not exported). */
const REPLY_SETTLED_MIN_CONFIDENCE = 0.8;

const here = dirname(fileURLToPath(import.meta.url));
const set = JSON.parse(readFileSync(join(here, "inbox-settled-eval-set.json"), "utf8")) as {
  answer: AnswerCase[];
  reply: ReplyCase[];
};

const args = process.argv.slice(2);
const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const jsonOut = flag("--json");
const parallel = Math.max(1, Number(flag("--parallel")) || 3);
const say = (line: string) => process.stdout.write(`${line}\n`);
const config = decisionsConfig();
const pct = (part: number, whole: number) =>
  whole ? `${((100 * part) / whole).toFixed(1)}%` : "n/a";

async function pool<T, R>(items: T[], work: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: parallel }, async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        const item = items[index];
        if (item !== undefined) out[index] = await work(item, index);
      }
    }),
  );
  return out;
}

function latency(label: string, calls: Array<{ ms: number; raw: string }>, timeoutMs: number) {
  const times = calls.map((call) => call.ms).sort((a, b) => a - b);
  const at = (share: number) => times[Math.min(times.length - 1, Math.floor(times.length * share))];
  const failed = calls.filter((call) => call.raw !== "ok");
  say(
    `${label}: ${calls.length} calls, no verdict ${failed.length} (${[...new Set(failed.map((call) => call.raw))].join(",") || "-"}), timeouts ${failed.filter((call) => call.raw === "timeout").length}, p50 ${at(0.5)} ms, p90 ${at(0.9)} ms, max ${times.at(-1)} ms, timeout ${timeoutMs} ms`,
  );
}

const only = flag("--part");
const answerCalls: Array<{ ms: number; raw: string }> = [];
const replyCalls: Array<{ ms: number; raw: string }> = [];
const mark = (row: Row) =>
  process.stdout.write(row.settled === row.want ? "." : row.want ? "x" : "!");

const answerRows =
  only === "reply"
    ? []
    : (
        await pool(set.answer, async (item, index) => {
          const candidates = item.waiting.map((entry, at) => ({
            id: `q${at + 1}`,
            question: entry.q,
            options: entry.opts ?? [],
          }));
          const judged = await judgeSettledByAnswer(
            { question: item.answered.q, answer: item.answered.answer },
            candidates,
            { config, fetchImpl: uncachedFetch },
          );
          const raw = typeof judged.answer === "string" ? judged.answer : "ok";
          answerCalls.push({ ms: judged.ms, raw });
          return item.waiting.map((entry, at): Row => {
            const got =
              typeof judged.answer === "string"
                ? undefined
                : judged.answer.find((answer) => answer.id === `q${at + 1}`);
            const row: Row = {
              part: "answer",
              index,
              cls: entry.cls,
              given: `${item.answered.q} -> ${item.answered.answer}`,
              item: entry.q,
              want: entry.settled,
              settled: Boolean(got?.same && got.confidence >= config.inboxDedupeMinConfidence),
              confidence: got ? got.confidence : null,
              raw,
              ms: judged.ms,
            };
            mark(row);
            return row;
          });
        })
      ).flat();

const replyRows =
  only === "answer"
    ? []
    : (
        await pool(set.reply, async (item, index) => {
          const judged = await judgeFinalReply(
            {
              reply: item.reply,
              request: item.request,
              reader: item.reader,
              openItems: item.open.map((entry, at) => ({ id: `q${at + 1}`, question: entry.q })),
            },
            { config, fetchImpl: uncachedFetch },
          );
          const answer = typeof judged.answer === "string" ? undefined : judged.answer;
          const raw = typeof judged.answer === "string" ? judged.answer : "ok";
          replyCalls.push({ ms: judged.ms, raw });
          return item.open.map((entry, at): Row => {
            const row: Row = {
              part: "reply",
              index,
              cls: entry.cls,
              given: `${item.request} => ${item.reply}`,
              item: entry.q,
              want: entry.settled,
              settled: Boolean(
                answer &&
                  answer.confidence >= REPLY_SETTLED_MIN_CONFIDENCE &&
                  answer.settled.includes(`q${at + 1}`),
              ),
              confidence: answer ? answer.confidence : null,
              raw,
              ms: judged.ms,
            };
            mark(row);
            return row;
          });
        })
      ).flat();
process.stdout.write("\n\n");

function report(title: string, rows: Row[]) {
  if (!rows.length) return;
  say(title);
  for (const cls of [...new Set(rows.map((row) => row.cls))].sort()) {
    const of = rows.filter((row) => row.cls === cls);
    const ok = of.filter((row) => row.settled === row.want).length;
    say(`  ${cls.padEnd(20)} ${ok}/${of.length}  ${pct(ok, of.length)}`);
  }
  const okAll = rows.filter((row) => row.settled === row.want).length;
  say(`  ${"ALL".padEnd(20)} ${okAll}/${rows.length}  ${pct(okAll, rows.length)}`);
  const open = rows.filter((row) => !row.want);
  const closing = rows.filter((row) => row.want);
  const dangerous = open.filter((row) => row.settled);
  const leftOpen = closing.filter((row) => !row.settled);
  say(
    `  left open        ${leftOpen.length}/${closing.length}  ${pct(leftOpen.length, closing.length)}  (settled, still shown: a tap)`,
  );
  say(`  DANGEROUS        ${dangerous.length}/${open.length}  (an open item wrongly settled)`);
  for (const row of dangerous)
    say(
      `    ! #${row.index} [${row.cls} ${row.confidence}] ${row.given.slice(0, 110)} || ${row.item.slice(0, 80)}`,
    );
  for (const row of leftOpen)
    say(
      `    x #${row.index} [${row.cls} conf:${row.confidence} ${row.raw}] ${row.given.slice(0, 110)} || ${row.item.slice(0, 80)}`,
    );
  say("");
}
report(
  `settled by his answer (${set.answer.length} cases, ${answerRows.length} waiting items, gate ${config.inboxDedupeMinConfidence}):`,
  answerRows,
);
report(
  `settled by a later reply (${set.reply.length} cases, ${replyRows.length} open items, gate ${REPLY_SETTLED_MIN_CONFIDENCE}):`,
  replyRows,
);
if (answerCalls.length) latency("answer judge", answerCalls, config.judgeTimeoutMs);
if (replyCalls.length) latency("reply judge", replyCalls, config.replyJudgeTimeoutMs);
if (jsonOut) writeFileSync(jsonOut, JSON.stringify([...answerRows, ...replyRows], null, 1));
