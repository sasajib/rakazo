import type { RouteJudgeAnswer, RouteJudgeFailure } from "@rakazo/core";
import {
  parseRouteJudgeAnswer,
  ROUTING_JUDGE_BRIEF,
  ROUTING_JUDGE_INSTRUCTIONS,
} from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { judgeModelOf } from "../../judges/request-options.js";
import type { JudgeSlot } from "../../judges/scheduler.js";
import { scheduleJudge } from "../../judges/scheduler.js";
import { ledgerConfig } from "../../memory-ledger/config.js";
import type { FetchLike } from "../../memory-ledger/embeddings.js";
import type { ModelEndpoint } from "../../memory-ledger/model.js";
import { chatWithBudget, envModelEndpoint } from "../../memory-ledger/model.js";
import type { RoutingConfig } from "./routing-config.js";

/**
 * Fork (FORK.md 1.42): the routing judge's endpoint. Its own model/URL/key when set
 * (`MESSAGE_ROUTING_JUDGE_MODEL`, `_URL`, `_API_KEY`), else the memory ledger's (1.10), which is
 * also what the open-work judge and the skill curator use. Undefined = no model: the safe default.
 */
export function routingJudgeEndpoint(
  config: Pick<RoutingConfig, "judgeModel" | "judgeUrl" | "judgeApiKey">,
  env: Record<string, string | undefined> = process.env,
): ModelEndpoint | undefined {
  const ledger = envModelEndpoint(ledgerConfig(env).model);
  const baseUrl = config.judgeUrl ?? ledger?.baseUrl;
  if (!baseUrl) return undefined;
  const apiKey = config.judgeApiKey ?? (config.judgeUrl ? undefined : ledger?.apiKey);
  // Fork (FORK.md 1.53): JUDGE_MODEL, when set, is every judge's model unless it names its own.
  const model = judgeModelOf(config.judgeModel, ledger?.model, env);
  if (!model) return undefined;
  return { baseUrl, model, ...(apiKey ? { apiKey } : {}) };
}

/**
 * Ask the judge what a message means. Never throws and never takes longer than the timeout:
 * a missing endpoint, an error, an unreadable answer or the timeout is reported as such and the
 * caller falls back to an addition.
 *
 * Fork (FORK.md 1.43): a call still unanswered after `judgeHedgeMs` gets a second call beside it
 * (a hedged request, its body one newline longer so the endpoint does not fold it into the first);
 * the first readable answer wins and the other is aborted. A shared
 * endpoint's slow tail (the owner's busy chats hit the 8 s cap) then costs one extra small call
 * instead of a fallback. A first call that fails early is repeated by the hedge as well.
 */
export async function judgeMessageRoute(
  judgeInput: string,
  config: Pick<
    RoutingConfig,
    "judge" | "judgeTimeoutMs" | "judgeModel" | "judgeUrl" | "judgeApiKey"
  > &
    Partial<Pick<RoutingConfig, "judgeHedgeMs" | "judgeBrief">>,
  options: {
    fetchImpl?: FetchLike;
    env?: Record<string, string | undefined>;
    signal?: AbortSignal;
  } = {},
): Promise<{
  answer: RouteJudgeAnswer | RouteJudgeFailure;
  ms: number;
  model?: string;
  hedged?: boolean;
}> {
  const started = Date.now();
  const done = (
    answer: RouteJudgeAnswer | RouteJudgeFailure,
    model?: string,
    hedged?: boolean,
  ) => ({
    answer,
    ms: Date.now() - started,
    ...(model ? { model } : {}),
    ...(hedged ? { hedged } : {}),
  });
  if (!config.judge) return done("off");
  const endpoint = routingJudgeEndpoint(config, options.env ?? process.env);
  if (!endpoint) return done("off");
  // Fork (FORK.md 1.52): the process's judge scheduler. The person's message waits for this
  // verdict (p0); the time limit starts when the call starts, the wait for a slot is bounded apart.
  return scheduleJudge(
    {
      name: "routing",
      priority: "p0",
      personWaits: true,
      signal: options.signal,
      env: options.env,
    },
    (slot) => inSlot(slot, endpoint),
    (why) => done(why === "aborted" ? "error" : "timeout", endpoint.model),
  );
  async function inSlot(slot: JudgeSlot, endpoint: ModelEndpoint) {
    const deadline = AbortSignal.timeout(config.judgeTimeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
    const hedgeMs = config.judgeHedgeMs ?? 0;
    const hedging = hedgeMs > 0 && hedgeMs < config.judgeTimeoutMs;
    const aborts: AbortController[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    type Got = Awaited<ReturnType<typeof chatWithBudget>>;
    // The hedge's body differs by one trailing newline: the shared endpoint answers identical
    // in-flight requests with the same (slow) call, so an identical hedge would only wait beside it.
    const launch = (hedge = false): Promise<Got> => {
      const own = new AbortController();
      aborts.push(own);
      return chatWithBudget({
        fetchImpl: options.fetchImpl ?? (fetch as unknown as FetchLike),
        url: `${endpoint.baseUrl.replace(/\/+$/, "")}/chat/completions`,
        endpoint,
        judge: true,
        messages: [
          {
            role: "system",
            content:
              config.judgeBrief === false
                ? ROUTING_JUDGE_INSTRUCTIONS
                : `${ROUTING_JUDGE_INSTRUCTIONS}${ROUTING_JUDGE_BRIEF}`,
          },
          { role: "user", content: hedge ? `${judgeInput}\n` : judgeInput },
        ],
        maxTokens: 1_500,
        timeoutMs: config.judgeTimeoutMs,
        budgetMs: config.judgeTimeoutMs,
        retries: 0,
        signal: AbortSignal.any([signal, own.signal]),
        retryEvent: "message.route_judge_retry",
      });
    };
    try {
      // The first readable answer of the calls made; or, when every call made has failed (and no
      // hedge is still to come), the last failure.
      const call = new Promise<{ got: Got; hedged: boolean } | "failed">((resolve) => {
        let pending = 0;
        let settled = false;
        let hedgeFired = !hedging;
        let lastFailure: { got: Got; hedged: boolean } | undefined;
        const finish = (value: { got: Got; hedged: boolean } | "failed") => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          resolve(value);
        };
        const watch = (attempt: Promise<Got>, hedged: boolean) => {
          pending += 1;
          attempt.then(
            (got) => {
              pending -= 1;
              if (got.ok && parseRouteJudgeAnswer(got.content)) return finish({ got, hedged });
              lastFailure = { got, hedged };
              if (pending === 0 && hedgeFired) finish(lastFailure);
            },
            () => {
              pending -= 1;
              if (pending === 0 && hedgeFired) finish(lastFailure ?? "failed");
            },
          );
        };
        watch(launch(), false);
        if (hedging)
          timer = setTimeout(() => {
            hedgeFired = true;
            if (settled) return;
            // A first call that already failed is repeated in this call's own slot; a hedge beside
            // a running call needs a second slot (1.52: only when one is free).
            if (pending === 0) return watch(launch(true), true);
            const release = slot.tryHedge();
            if (release) watch(launch(true).finally(release), true);
          }, hedgeMs);
      });
      // The deadline also ends a call that ignores its own signal.
      const timedOut = new Promise<"timeout">((resolve) => {
        if (signal.aborted) resolve("timeout");
        signal.addEventListener("abort", () => resolve("timeout"), { once: true });
      });
      const answer = await Promise.race([call, timedOut]);
      if (answer === "timeout") return done(deadline.aborted ? "timeout" : "error", endpoint.model);
      if (answer === "failed") {
        if (deadline.aborted) return done("timeout", endpoint.model);
        return done("error", endpoint.model);
      }
      if (!answer.got.ok) return done("error", endpoint.model, answer.hedged);
      return done(
        parseRouteJudgeAnswer(answer.got.content) ?? "invalid",
        endpoint.model,
        answer.hedged,
      );
    } catch (error) {
      if (deadline.aborted) return done("timeout", endpoint.model);
      getLogger().info("message.route_judge_unavailable", { error: String(error).slice(0, 200) });
      return done("error", endpoint.model);
    } finally {
      if (timer) clearTimeout(timer);
      // The call that lost (or every call, on the deadline) is not left running.
      for (const own of aborts) own.abort();
    }
  }
}
