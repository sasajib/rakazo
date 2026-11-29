/**
 * Fork (FORK.md 1.52): the judge endpoint's capacity curve. Judge-sized calls (the decision
 * judge's instructions and real cases of its eval set, one call each, no hedge, no scheduler, a
 * 30 s cut) at rising concurrency; prints p50 / p90 / max and the calls cut per level. This is the
 * measurement `JUDGE_MAX_CONCURRENT`'s default comes from; run it again when the endpoint changes.
 *
 *   MEMORY_LEDGER_MODEL_URL=… MEMORY_LEDGER_MODEL_API_KEY=… MEMORY_LEDGER_MODEL=… \
 *     npx tsx packages/adapters/src/judges/eval/capacity.ts [--levels 1,2,3,4,6,8] [--calls 24]
 *     [--pause 30] [--limit 30000] [--json out.json]
 *
 * Every request is made new (`uncached-fetch.ts`): the gateway answers a repeated request from
 * its cache in about a second, which is not what a judge call costs.
 * The endpoint is shared with a live system: never more than 8 at once, a pause between levels.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PendingDecision } from "@rakazo/core";
import {
  DECISION_JUDGE_BRIEF,
  DECISION_JUDGE_INSTRUCTIONS,
  DEFAULT_DECISION_POLICY,
  decisionJudgeInput,
  parseDecisionJudgeAnswer,
} from "@rakazo/core";
import { decisionsConfig } from "../../decisions/config.js";
import { decisionJudgeEndpoint } from "../../decisions/judge.js";
import { chatWithBudget } from "../../memory-ledger/model.js";
import { uncachedFetch } from "./uncached-fetch.js";

const here = dirname(fileURLToPath(import.meta.url));
const set = JSON.parse(
  readFileSync(join(here, "../../decisions/eval/decision-eval-set.json"), "utf8"),
) as { cases: Array<{ q: string; opts?: string[]; detail?: string; task?: string; src: string }> };
const args = process.argv.slice(2);
const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const levels = (flag("--levels") ?? "1,2,3,4,6,8")
  .split(",")
  .map(Number)
  .filter((level) => level >= 1 && level <= 8);
const calls = Math.min(40, Math.max(4, Number(flag("--calls")) || 24));
const pauseS = Math.max(0, Number(flag("--pause") ?? 30));
const limitMs = Math.max(1000, Number(flag("--limit")) || 30_000);
const jsonOut = flag("--json");
const say = (line: string) => process.stdout.write(`${line}\n`);

const endpoint = decisionJudgeEndpoint(decisionsConfig());
if (!endpoint) {
  say("no judge endpoint in the environment");
  process.exit(2);
}
const quantile = (sorted: number[], q: number) =>
  sorted.length ? (sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0) : 0;

let offset = 0;
const out: Array<Record<string, unknown>> = [];
say(`model ${endpoint.model}, ${calls} calls per level, cut at ${limitMs} ms`);
say("at once | ok | cut | error | p50 ms | p90 ms | max ms | wall s | calls/s | load before/after");
for (const [position, level] of levels.entries()) {
  if (position > 0 && pauseS > 0)
    await new Promise((resolve) => setTimeout(resolve, pauseS * 1000));
  const loadBefore = loadavg()[0] ?? 0;
  const picked = Array.from(
    { length: calls },
    (_, index) => set.cases[(offset + index) % set.cases.length],
  );
  offset += calls;
  const times: number[] = [];
  let cut = 0;
  let errors = 0;
  let next = 0;
  const startedAll = Date.now();
  await Promise.all(
    Array.from({ length: level }, async () => {
      while (next < picked.length) {
        const item = picked[next];
        next += 1;
        if (!item) continue;
        const started = Date.now();
        const deadline = AbortSignal.timeout(limitMs);
        try {
          const got = await chatWithBudget({
            fetchImpl: uncachedFetch,
            url: `${endpoint.baseUrl.replace(/\/+$/, "")}/chat/completions`,
            endpoint,
            judge: true,
            messages: [
              { role: "system", content: `${DECISION_JUDGE_INSTRUCTIONS}${DECISION_JUDGE_BRIEF}` },
              {
                role: "user",
                content: decisionJudgeInput(
                  {
                    source: item.src as PendingDecision["source"],
                    question: item.q,
                    options: item.opts,
                    detail: item.detail,
                    task: item.task,
                  },
                  DEFAULT_DECISION_POLICY,
                ),
              },
            ],
            maxTokens: 2_000,
            timeoutMs: limitMs,
            budgetMs: limitMs,
            retries: 0,
            signal: deadline,
            retryEvent: "judge.capacity_retry",
          });
          if (got.ok && parseDecisionJudgeAnswer(got.content)) times.push(Date.now() - started);
          else if (deadline.aborted) cut += 1;
          else errors += 1;
        } catch {
          if (deadline.aborted) cut += 1;
          else errors += 1;
        }
      }
    }),
  );
  const wallS = (Date.now() - startedAll) / 1000;
  times.sort((a, b) => a - b);
  const row = {
    atOnce: level,
    ok: times.length,
    cut,
    errors,
    p50: quantile(times, 0.5),
    p90: quantile(times, 0.9),
    max: times.at(-1) ?? 0,
    wallS: Number(wallS.toFixed(1)),
    perSecond: Number((times.length / wallS).toFixed(2)),
    loadBefore: Number(loadBefore.toFixed(1)),
    loadAfter: Number((loadavg()[0] ?? 0).toFixed(1)),
  };
  out.push(row);
  say(
    `${String(level).padStart(7)} | ${row.ok} | ${cut} | ${errors} | ${row.p50} | ${row.p90} | ${row.max} | ${row.wallS} | ${row.perSecond} | ${row.loadBefore}/${row.loadAfter}`,
  );
}
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(out, null, 2));
