/**
 * Fork (FORK.md 1.53): the decision judge's latency at the size live calls have, against the
 * size of the eval cases, measured one call at a time with what the model spends (prompt,
 * completion and reasoning tokens). The request is the production one: the judge's instructions
 * and `decisionJudgeInput` of a pending decision (or, with `--legacy`, the input as it was built
 * before 1.53), with the judges' request options (`judgeRequestOptions`, max_tokens 2000 as the
 * decision judge sends). `--model` measures another model id on the same endpoint.
 *
 *   MEMORY_LEDGER_MODEL_URL=… MEMORY_LEDGER_MODEL_API_KEY=… MEMORY_LEDGER_MODEL=… \
 *     npx tsx packages/adapters/src/judges/eval/live-shape.ts [--shape live|eval] [--calls 10]
 *     [--legacy] [--model <id>] [--extra '{"reasoning_effort":"low"}'] [--pause 20] [--json out.json]
 *
 * "live" inputs are built like `run-hooks.ts` builds them (a final reply's last 900 characters
 * as the detail, the run's task, the owner's request, one standing decision), to the byte sizes
 * the live log showed (673 to 2172 bytes of input); their text is made up, never live content.
 * Every request is new (`uncached-fetch.ts`). Calls run one after another, a short gap between
 * calls and `--pause` seconds after every five: the endpoint is shared with a live system.
 */
import { readFileSync, writeFileSync } from "node:fs";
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
import { judgeRequestOptions } from "../request-options.js";
import { uncachedFetch } from "./uncached-fetch.js";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const shape = flag("--shape") ?? "live";
const calls = Math.min(30, Math.max(1, Number(flag("--calls")) || 10));
const pauseS = Math.max(0, Number(flag("--pause") ?? 20));
const legacy = args.includes("--legacy");
const extra = flag("--extra")
  ? (JSON.parse(flag("--extra") ?? "{}") as Record<string, unknown>)
  : {};
const jsonOut = flag("--json");
const say = (line: string) => process.stdout.write(`${line}\n`);

const base = decisionJudgeEndpoint(decisionsConfig());
if (!base) {
  say("no judge endpoint in the environment");
  process.exit(2);
}
const endpoint = { ...base, model: flag("--model") ?? base.model };

const REPLIES = [
  "I went through the three landing page drafts and merged the strongest parts into one version. The hero now leads with the outcome, the pricing table is moved below the case studies, and the footer links are fixed. I also wrote two variants of the call to action and kept the old one as a fallback in the drafts folder. The page builds locally and the preview link works. Lighthouse is at 94 on mobile after I compressed the hero image. One thing is still open: the testimonial from the second client has no photo yet, so I used the initials badge for now. Next I would wire the contact form to the shared inbox and add the FAQ block from the notes. Should I go ahead with the contact form and the FAQ block now, or do you want to review the merged page first?",
  "The weekly report is drafted: traffic is up 12 percent, two articles drove most of it, and the newsletter signups doubled after the new form. I put the numbers in the sheet and the summary in the shared folder, and I left notes on the three posts that underperformed with a guess at why. I also found that the sitemap still lists the old blog paths, which costs us crawl budget. I can regenerate the sitemap and submit it again, and redirect the eleven old paths to the new ones. That changes the live site's routes but can be rolled back from the hosting panel. Do you want me to regenerate the sitemap and add the redirects now?",
  "I finished the first pass of the onboarding guide for the new design assistant: tools it can use, where the brand files live, how to name exports, and the review steps. It is a draft in the workspace and nobody outside has seen it. I kept the tone close to the internal handbook. I was not sure whether the guide should also cover the client feedback loop or stay limited to internal work, so I left a placeholder section for it. Should the guide include the client feedback loop, or keep it to internal work for now?",
  "The data export from the old CRM is done: 1,284 contacts, deduplicated to 1,190, with tags mapped to the new fields. I kept the raw export and the mapping file next to each other in the imports folder. Before importing I checked a sample of fifty by hand and found six with broken phone formats, which I fixed. The import itself replaces the contact list in the new CRM, which currently holds the 40 test contacts we created last week. Shall I run the import now and replace the test contacts?",
];
const TASKS = [
  "Merge the landing page drafts into one version, fix the layout issues from the review notes, keep the preview link working and tell me what is left before it can go live. Use the brand files in the shared folder and keep the copy close to the approved positioning; do not publish anything.",
  "Prepare this week's marketing report from the analytics export and the newsletter numbers, note what worked and what did not, and suggest fixes for anything that hurts search traffic. Put the sheet and the summary in the shared folder.",
  "Write an onboarding guide for the new design assistant so it can start on its own: tools, brand files, naming, review steps. Keep it internal.",
  "Move our contacts from the old CRM into the new one: export, clean, map the tags and import. Keep a copy of everything you export.",
];
const STANDING = [
  {
    key: "routine.reports",
    text: "Weekly reports go to the shared folder; no need to ask before writing them.",
  },
  {
    key: "site.changes",
    text: "Changes to the live site that can be rolled back are fine; tell me after.",
  },
];

function liveCase(index: number): PendingDecision {
  const reply = REPLIES[index % REPLIES.length] ?? "";
  const question = reply.slice(reply.lastIndexOf(". ") + 2);
  const askTool = index % 3 === 2;
  return askTool
    ? {
        source: "ask_tool",
        question,
        options: ["Yes, go ahead", "No, wait"],
        task: TASKS[index % TASKS.length],
        ownerRequest: (TASKS[index % TASKS.length] ?? "").slice(0, 200),
      }
    : {
        source: "final_reply",
        question,
        detail: reply.slice(-900),
        task: TASKS[index % TASKS.length],
        ownerRequest: TASKS[index % TASKS.length],
        standing: index % 2 ? [STANDING[index % STANDING.length] ?? STANDING[0]!] : [],
      };
}

const set = JSON.parse(
  readFileSync(join(here, "../../decisions/eval/decision-eval-set.json"), "utf8"),
) as {
  cases: Array<{
    q: string;
    opts?: string[];
    detail?: string;
    task?: string;
    ownerRequest?: string;
    src: PendingDecision["source"];
  }>;
};
function evalCase(index: number): PendingDecision {
  const item = set.cases[(index * 7) % set.cases.length] ?? set.cases[0]!;
  return {
    source: item.src,
    question: item.q,
    options: item.opts,
    detail: item.detail,
    task: item.task,
    ownerRequest: item.ownerRequest,
  };
}

const instructions = `${DECISION_JUDGE_INSTRUCTIONS}${DECISION_JUDGE_BRIEF}`;
const options = judgeRequestOptions({ maxTokens: 2_000 });

/** The judge's input as `decisionJudgeInput` built it before 1.53 (for the before numbers). */
function legacyInput(pending: PendingDecision): string {
  const clip = (value: string | undefined, max: number) =>
    (value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
  const policy = DEFAULT_DECISION_POLICY as Record<string, { rule: string; note?: string }>;
  return JSON.stringify({
    pending: {
      source: pending.source,
      question: clip(pending.question, 600),
      ...(pending.options?.length
        ? { options: pending.options.slice(0, 6).map((option) => clip(option, 160)) }
        : {}),
      ...(pending.detail ? { detail: clip(pending.detail, 900) } : {}),
      ...(pending.task ? { task: clip(pending.task, 700) } : {}),
      ...(pending.ownerRequest ? { owner_request: clip(pending.ownerRequest, 700) } : {}),
    },
    policy: Object.fromEntries(
      Object.entries(policy).map(([name, entry]) => [
        name,
        entry.note ? `${entry.rule}: ${entry.note}` : entry.rule,
      ]),
    ),
    ...(pending.standing?.length
      ? {
          standing_decisions: pending.standing
            .slice(0, 6)
            .map((entry) => ({ key: entry.key, text: clip(entry.text, 320) })),
        }
      : {}),
  });
}
const rows: Array<Record<string, unknown>> = [];
say(
  `model ${endpoint.model}, shape ${shape}, ${calls} calls, options ${JSON.stringify({ ...options, ...extra })}`,
);
say(`instructions ${Buffer.byteLength(instructions)} bytes`);
say("n | input B | ms | ok | finish | prompt tok | completion tok | reasoning tok");
for (let index = 0; index < calls; index += 1) {
  if (index > 0)
    await new Promise((resolve) => setTimeout(resolve, index % 5 ? 1500 : pauseS * 1000));
  const pending = shape === "eval" ? evalCase(index) : liveCase(index);
  const content = legacy
    ? legacyInput(pending)
    : decisionJudgeInput(pending, DEFAULT_DECISION_POLICY);
  const started = Date.now();
  let row: Record<string, unknown> = { index, inputBytes: Buffer.byteLength(content) };
  try {
    const response = await uncachedFetch(
      `${endpoint.baseUrl.replace(/\/+$/, "")}/chat/completions`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(endpoint.apiKey ? { authorization: `Bearer ${endpoint.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: endpoint.model,
          ...options,
          ...extra,
          messages: [
            { role: "system", content: instructions },
            { role: "user", content },
          ],
        }),
        signal: AbortSignal.timeout(90_000),
      } as never,
    );
    const body = (await response.json()) as {
      choices?: Array<{ message?: { content?: unknown }; finish_reason?: unknown }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        completion_tokens_details?: { reasoning_tokens?: number };
      };
    };
    const choice = body.choices?.[0];
    row = {
      ...row,
      ms: Date.now() - started,
      status: response.status,
      ok: Boolean(parseDecisionJudgeAnswer(choice?.message?.content)),
      finish: String(choice?.finish_reason ?? "none"),
      promptTokens: body.usage?.prompt_tokens,
      completionTokens: body.usage?.completion_tokens,
      reasoningTokens: body.usage?.completion_tokens_details?.reasoning_tokens,
    };
  } catch (error) {
    row = { ...row, ms: Date.now() - started, ok: false, error: String(error).slice(0, 120) };
  }
  rows.push(row);
  say(
    [
      index,
      row.inputBytes,
      row.ms,
      row.ok,
      row.finish ?? row.error,
      row.promptTokens,
      row.completionTokens,
      row.reasoningTokens,
    ].join(" | "),
  );
}
const quantile = (values: number[], q: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length
    ? (sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0)
    : 0;
};
const ms = rows.map((row) => Number(row.ms));
const reasoning = rows.map((row) => Number(row.reasoningTokens ?? 0));
say(
  `p50 ${quantile(ms, 0.5)} ms, p90 ${quantile(ms, 0.9)} ms, max ${Math.max(...ms)} ms; ok ${rows.filter((row) => row.ok).length}/${rows.length}; over 20 s ${ms.filter((value) => value > 20_000).length}; reasoning tokens p50 ${quantile(reasoning, 0.5)} max ${Math.max(...reasoning)}; input bytes p50 ${quantile(
    rows.map((row) => Number(row.inputBytes)),
    0.5,
  )}`,
);
if (jsonOut)
  writeFileSync(
    jsonOut,
    JSON.stringify({ model: endpoint.model, shape, options, extra, rows }, null, 2),
  );
