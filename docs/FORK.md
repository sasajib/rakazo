# Fork ledger and upstream-sync workflow (sasajib/rakazo)

This file is the source of truth for **what this fork changes on top of upstream
`elie222/rakazo`** and **how to take a new upstream release mechanically**. Keep it current:
every fork commit that lands on `main` adds or edits a row here in the same commit.

- Fork: `git@github.com:sasajib/rakazo.git` (`origin`), upstream `https://github.com/elie222/rakazo.git` (`upstream`).
- Working clone on bee: `/home/sasajib/the-data/rakazo-src/rakazo`.
- Deployment (compose stack, `.env`, backups, host units): `/home/sasajib/the-data/rakazo`
  (private repo `sasajib/rakazo-bee`); it carries `FORK-CHANGES.md`, which points here.
- Rebuild base: fork `main` was rebuilt on upstream `7dbc01748` (2026-11-24, "Fix CLI lookup in the
  macOS desktop stack (#6605)"). The pre-rebuild fork is branch `archive/main-pre-1124` (`3664b2a25`).
- `git log --oneline upstream/main..main` lists every fork commit; the groups below cover all of them.

Conventions every fork change follows (keeps syncs cheap):
1. New code goes in **new files beside upstream's** (`*-fork`-style modules such as `bot-skill-access.ts`,
   `memory-ledger/`, `shell-jobs/`, `host-display.ts`); upstream files get **small hooks** (an import, one
   call, one extra field) marked with a `Fork:` comment where useful.
2. Schema changes are **additive migrations only**, idempotent (`IF NOT EXISTS`), dated after upstream's
   newest, and every new RLS table is listed in `ROW_SECURITY_MODELS`.
3. Every env var the API/worker reads is listed by literal name in the `x-app-environment` anchor of
   `infra/compose/docker-compose.yml`, `.prod.yml` and `.images.yml` (`infra/updater/src/compose-env.test.ts`).
4. Every new oRPC procedure is added to the protected-call inventory in
   `packages/testkit/src/product/authorization.test.ts`.
5. Prompt or tool changes regenerate `packages/adapters/src/runs/assembly/__prompt_surface__/` (review the diff).
6. `ops/post-sync-check.py` carries a grep marker for each feature's seams, so a merge that drops one fails loudly.

---

## 1. Feature ledger

Format per feature: **purpose · commits · files/seams · env/settings · migrations · tests · live check ·
known conflicts**. "Seams" are the upstream files the fork edits; everything else is fork-only files.

### 1.1 LiveKit duplex calls + voice agent
- **Purpose:** the in-app Call button (web + mobile) and bot-initiated calls run on a LiveKit room with a
  separate voice agent (STT/TTS, barge-in) instead of upstream's half-duplex dictation loop.
- **Commits:** `daec9e310` (calls + example agent), `2a1b0c0a8` (mobile LiveKit, Done button, ring logging),
  `6dc010ef4` (a reply carrying a question card is still spoken), `f05e734f0` (plan cards spoken; spoken yes
  approves a pending plan; half-sentence join measured to when the caller resumed, see 1.20).
- **Seams:** `apps/api/src/app.ts` (mounts `calls/voice-agent.ts`: `GET /api/voice/agent`, `POST /api/voice/agent/token`),
  `apps/api/src/env.ts`, `apps/web/src/lib/calls/call-session.ts` (delegates to `livekit-call-session.ts`),
  `CallCard/CallLayout/IncomingCall.tsx`, `Shell.tsx`, `use-bot-call.ts`, `apps/web/server/preview-middleware.ts`
  + `packages/contracts/src/clients/content-security-policy.ts` (wss in `RAKAZO_CSP_CONNECT_SRC`),
  `packages/adapters/src/calls/call-request.ts`, `runs/assembly/run-runtime.ts`, `runs/executor/executor-deps.ts`,
  `packages/core/src/calls/{call-request,livekit-call-state}.ts`, mobile `lib/calls/*`, `app.config.ts`,
  `modules/rakazo-notifications/android/**` (Done action, call service, `rakazo_action_done` string in every `values-*`).
  Example agent: `examples/livekit-voice-agent/` (the deployed copy at `~/the-data/rakazo-voice/app` is ahead; rsync it in).
- **Env:** `VOICE_AGENT_URL` (api + worker), `VOICE_AGENT_INTERNAL_TOKEN`, `RAKAZO_CSP_CONNECT_SRC=wss://lk.mindshare.website` (web).
- **Migrations:** none.
- **Tests:** `apps/api/src/calls/voice-agent.test.ts`, `apps/web/src/lib/calls/{call-session,voice-agent}.test.ts`,
  `packages/core/src/calls/*.test.ts`, mobile `livekit-call-session.test.ts`, `call-session-transport.test.ts`,
  `android-platform-contract.test.ts`; agent: `pytest tests/` + `scripts/scenario_assert.py` (end-to-end gate).
- **Live check:** `docker logs rakazo-api-1 | grep -c api/voice/agent/token` after a call; `scenario_assert.py` PASS.
- **Sync 2026-11-26b:** upstream #6804 mounts a cross-site cookie guard on `/api/voice/*` inside `mountVoiceHttpRoutes`
  (now takes `env`). It is mounted before `mountVoiceAgentRoutes` in `app.ts`, so it also covers the fork's
  `/api/voice/agent` and `/api/voice/agent/token` (a browser request from an untrusted origin gets 403; bearer callers
  such as the mobile app and the voice agent are not cookie requests). Keep that order.
- **Conflicts:** upstream edits to `call-session.ts`, `CallCard.tsx`, the CSP module and every new Android locale dir
  (needs `rakazo_action_done`). Mobile strings are Lingui macros (`t\`...\``), never plain `t("...")`.

### 1.2 Per-bot execution slots + same-thread live-lease writer guard
- **Purpose:** `bots.concurrency` (1–8) slots per bot; a second run never writes in a thread where another run of the
  bot holds a live lease.
- **Commit:** `ad1c53eb1`.
- **Seams:** `packages/adapters/src/computers/computer-lifecycle.ts` (slot lease, `sameThreadWriterBlocks`),
  `runs/lifecycle/run-recovery.ts` (slot-aware blockers), `runs/wakeups/{run-wakeup,job-reconciler}.ts`,
  `runs/assembly/run-assembly-capabilities.ts`, `apps/api/src/computers/{computer-control,computer-status}.ts`,
  `apps/api/src/routes/bots.ts`, `packages/contracts/src/bots/bot.ts`, `packages/db/src/bots/bot-repository.ts`,
  `schema.prisma` (`Bot.concurrency`, `ComputerExecutionLease.slot`). Rules: `packages/core/src/runs/agent-concurrency.ts`.
- **Migration:** `20270105090000_agent_concurrency` (`UNIQUE (computerId, botId, slot)`).
- **Tests:** `core/src/runs/agent-concurrency.test.ts`, `computer-lifecycle{,.postgres}.test.ts`, `run-recovery.test.ts`,
  `testkit/src/product/executor-lifecycle.test.ts`, `journeys.test.ts`.
- **Live check:** `post-sync-check.py` (marker `planLeaseSlot`); overlapping-runs query per bot after a burst.
- **Sync 2026-11-26b (upstream #6817, "a person's message before scheduled work"):** upstream makes background work
  without a lease throw `ComputerBusyError` while a person's run of the bot waits for the computer (`lockOwnedRun`).
  Ported onto the slots: `lockOwnedRun(…, "count")` returns how many people's runs wait, and
  `backgroundYieldsSlot` (`core/src/runs/agent-concurrency.ts`) makes background work yield only while the free slots
  are no more than those people. One slot (the default) = upstream's rule exactly. Several slots: a person's run held
  back by the one-writer rule does not freeze the bot's other conversations and lanes. The dedicated-screen path keeps
  upstream's plain yield. Tests: `agent-concurrency.test.ts` ("backgroundYieldsSlot"), upstream's
  `computer-lifecycle.postgres.test.ts` case ("leaves a free computer to a person's waiting run…").
- **Conflicts:** any upstream lookup by the old compound key `computerId_botId` (use `findFirst`); upstream wrapping
  lifecycle code in `withTransactionRetry`; test doubles needing `findMany/findFirst` on the lease delegate.

### 1.3 Talk lane, acknowledgement/supervision, `callNote`, `leaveCards`
- **Purpose:** a lease-free, tool-free `talk` run answers a message while the bot's main run works (>= 8 s, or
  at once for questions); call notes land in chat; a call request can start beside a parked card.
- **Commit:** `4c6f393d0` (+ voice fixes in 1.4).
- **Seams:** `apps/api/src/threads/thread-target.ts` (`createTalkRunBeside`, `leaveCards`, `messageBypassesTakeoverWait`),
  `apps/api/src/routes/threads.ts` (`callNote`), `packages/adapters/src/runs/assembly/{run-assembly-capabilities,run-assembly-context,run-context}.ts`,
  `talk-run.prompt.ts` (fork file), `runs/lifecycle/{run-attempt,run-progress,run-recovery}.ts`, `runs/tools/run-tools.ts`,
  `runs/turn/{run-model-turn,run-unfinished-task}.ts`, `runtime/pi/pi-runtime.ts` (`sessionSuffix`),
  `packages/adapter-kit/src/types.ts`, `contracts/src/runs/runs.ts` (`talk` trigger), `contracts/src/threads/{thread-send,threads-rpc}.ts`,
  `core/src/runs/{run-state,run-supervision}.ts`, `core/src/calls/voice-chat-groups.ts`, `db/src/threads/events.ts`.
- **Env:** none. **Migration:** none.
- **Tests:** `core/src/runs/run-supervision.test.ts`, `voice-chat-groups.test.ts`, `tool-step-outcomes.test.ts`,
  `apps/api/src/calls/calls.test.ts`, `db/src/threads/events.test.ts` (`talkRunId` in return shapes), authorization inventory (`threads/callNote`).
- **Live check:** `run.execution_started` with `run.trigger: talk` in api logs while another run holds the computer.
- **Continuation rule, two exclusions (2026-11-26, `fix/journeys-1126`):** "a person's run that announced work and used
  no tool is continued once" (`core/src/runs/run-supervision.ts` `needsContinuation`, `adapters/.../run-unfinished-task.ts`)
  does not fire for (a) a run that stopped for the person: `pausedForPerson`, read from the run's own events
  `PAUSED_FOR_PERSON_EVENT_TYPES` (`computer.takeover.requested`/`released`, `run.waiting_input`), queried only when the
  rule would otherwise fire. Before, only tool calls of the last attempt counted, so a takeover that was not a tool
  call (scripted runtime) or a resumed attempt that lost the paused attempt's steps got a second `follow_up` run asking
  for the same takeover. (b) a statement that uses a work word as a noun ("this is a safe test", "thanks for the
  update"): `requestsWork` counts a work word only where it opens a clause or follows a word that takes a verb
  (`BEFORE_A_VERB`; "I/we need|want …" still counts a noun). Tests: `run-supervision.test.ts`, journeys 4 (asserts one
  run), 4b, 4d, 13c.
- **One decision path with the open-work rule (live test 1128a, L5; `CONTINUATION_ONE_PATH`).** Asked only "Reply
  with the single word ready", three of six agents were started a second time (`run continued: it announced work
  and used no tool`). Cause: `needsContinuation` counts "reply" as work (it is, in "reply to the supplier's email")
  and read every reply under 240 characters without a tool as an announcement; and the rule decided by itself in
  `run-unfinished-task.ts`, before and apart from the open-work rule (1.33 A3), which only stood back because the
  run it had just queued counted as "another run will wake the agent". Now:
  (1) **a reply that completes the request ends it:** `replyIsTheWork` (core `run-supervision.ts`): when "reply" is
  the request's only work verb and it is not "reply to <someone else>", any reply the run gave is the work (an empty
  one is still continued). For such a run the open-work rule also does not put wording such as "I'll answer with
  that and nothing more" to the judge model; a clear promise still counts.
  (2) **one decision:** the older rule is a fact, `announced` (`announcedWorkOnly`, `run-open-work.ts`), of
  `decideOpenWork`, read only when no item, promise or waker already decides. Basis `announced` starts the one
  continuation of the finished run like every other basis (`clientNonce` `open-work:<run id>`, counted, its
  "finished" notification held until the rule has decided for it), with the older rule's brief unchanged
  (`[continuation] Continue the task you were given and do it now: …`) and its warn line kept beside
  `run.open_work_continued` (`open_work.basis: announced`). New, from the shared path: nothing is started while
  a helper, job, card, schedule, request or another run will bring the agent back, nor when the short reply ends
  with a question or an offer to the person. A continuation is never continued for having only announced (one
  such run per task, no stalled line: nothing is known to be open); an item or a promise it leaves is judged as
  for any run. With an open item or a promise beside the announcement there is one run, and it names the item.
  (3) `continueUnfinishedTask` still exists and decides alone only when one of the two is off
  (`olderRuleDecidesAlone`): `OPEN_WORK_CONTINUATION=0` (the older rule with the new reply judgement) or
  `CONTINUATION_ONE_PATH=0` (both rules exactly as before). Env key in the three compose files.
  Tests: `run-supervision.test.ts` ("a reply that completes the request", 15), `open-work.test.ts` ("a run that
  only announced its work", 13), `run-open-work.postgres.test.ts` ("one decision for a run that only announced its
  work", 7: once through the rule, reply-only, both rules on one run, wakers, a question, each switch), journey
  `13g-4` (real executor; fails with `CONTINUATION_ONE_PATH=0`).
  Live check: a throwaway agent told "Reply with the single word ready": one run, no warn line. Told to do work
  that needs a tool, with a model that only answers "On it": one `follow_up` run with `clientNonce` `open-work:…`,
  `open_work.basis: announced`.
- **Conflicts:** `thread-target.ts` and `run-model-turn.ts` change upstream almost every release; a `Record<RunTrigger, …>`
  in upstream tests needs `talk: false`.

### 1.4 Calls: cards beside the call, takeover not released by call turns, voice mirror rules
- **Purpose:** during a call, computer/takeover, image, file, child-bot, chart and ask cards render beside the call card;
  a spoken turn (`call:` nonce) never steers or releases a `waiting_takeover` run; the voice agent mirrors only `line`
  and status `answer` segments into chat (prefaces and heartbeats stay speech-only).
- **Commits:** `953a41e72`, `6dc010ef4`.
- **Seams:** `packages/core/src/calls/voice-chat-groups.ts` (`groupVoiceChats` keeps non-spoken kinds out; mobile
  `latestSpokenCallReply` must pass `{cardsApart: false}`), `apps/api/src/threads/thread-target.ts`, example agent files.
- **Tests:** `voice-chat-groups.test.ts`, `apps/api/src/threads/takeover-chat.postgres.test.ts`, agent `tests/test_conversation.py`.
- **Live check:** a call while a takeover card is pending: card visible in chat, run still `waiting_takeover` after "where is the browser?".
- **Conflicts:** upstream changes to message block kinds (new kinds default to "card apart" only if added to the list).

### 1.5 Standing orders, notice ledger, done tick, end_call guard, search_history soft-fail
- **Purpose:** one `STANDING.md` per space written by `standing_set` (rules replace by key, tiers, links); a 24 h notice
  ledger in every prompt; `✅` tick that never wakes a bot; `end_call` guard.
- **Commit:** `5c09b3a59`.
- **Seams:** `packages/adapters/src/memory/memory-context.prompt.ts`, `runs/assembly/{run-assembly-history,run-instructions.prompt}.ts`,
  `runs/tools/{run-tool-selection,run-tools-memory,run-tools-messaging}.ts`, `runtime/pi/tools/pi-runtime-tools.ts`,
  `tools/builtin-conversation.tool-definition.ts` (standing_set), `tools/builtin.tool-definition.ts`,
  `contracts/src/bots/builtin-tools.ts`, `contracts/src/threads/reactions.ts`, `apps/api/src/threads/thread-reactions.ts`,
  `apps/web/src/pages/shell/chat/transcript.tsx`, `core/src/runs/action-approval.ts`, `core/src/skills/agent-skill.prompt.ts`.
  Fork files: `memory/{standing-orders,standing-curator,standing-embeddings,standing-graph,notice-ledger}.ts`, `calls/call-end-intent.ts`.
- **Env:** `STANDING_EMBEDDINGS_URL` (optional pgvector suggestions).
- **Migration:** `20270105090100_standing_embeddings`.
- **Tests:** `memory/standing-*.test.ts`, `notice-ledger.test.ts`, `run-tools-standing.test.ts`, `call-end-intent.test.ts`.
- **Live check:** markers `standing_set`, `notice-ledger`; `STANDING.md` row in `memory_documents`.
- **Ops:** `ops/standing-graph.py`, `ops/weekly-self-audit.py` (Monday cron). Stack-side: standing orders `r-bee-desktop-browser`,
  `r-bee-desktop-browser-screen` live in the DB (STANDING.md), seed text `STANDING-seed-content.md` in the stack repo.
- **Sync 2026-11-26b (upstream #6740, "Space-wide rules in shared memory with remember"):** upstream dropped
  `save_shared_memory` and gave `remember` a `shared` flag that edits the Space's memory documents, described as the
  place for "rules, decisions and facts … all bots should follow". **Decision: standing orders stay the binding rule
  store.** Taken: the `shared` flag and the removal of `save_shared_memory` (its handler, label, approval-list entries
  and `sharedMemorySaveError` are gone with upstream). Kept/ported: (1) `remember {shared: true, path: "STANDING.md"}`
  is refused with "STANDING.md changes only through standing_set" before anything is read (the guard
  `save_shared_memory` carried; `delete_shared_memory` keeps its own); (2) the `shared` description now reads "facts
  about the user or team that all bots should know. A standing rule or a settled decision goes to standing_set, not
  here."; (3) with `MEMORY_LEDGER=1` an owner's `remember` still goes to the fact ledger first, with or without
  `shared` (the ledger is already Space-wide), so on bee `shared` only reaches the documents in a run that received
  outside text. Test: `run-tools-standing.test.ts` ("standing orders and upstream's shared memory"). Upstream #6745's
  longer `remember` wording (no open loops, no approval logs) is taken as is.
- **Conflicts:** upstream splits/renames built-in tool definition files; re-apply in the area file that now holds the tool.

### 1.6 Lanes, per-bot admission gate, `bot_queue`, `message_bot` duplicate check, live-call relay
- **Purpose:** `runs.lane` per site/task; one run per lane at a time, other lanes in parallel; `bot_queue` tool; an exact
  repeat request is refused; a call relays to a bot without blocking.
- **Commits:** `6ff31b5a8`, `0d04c0ed9` (a `bot_message` request waits only on its own lane in a shared chat), part of `760359359`.
- **Seams:** `runs/lifecycle/run-lifecycle.ts` (`admissionHold` in `claimRun`), `runs/lifecycle/chat-wait.ts`
  (upstream #5625 `claimWaitsForChat`: fork makes `bot_message` runs of another lane not wait), `messaging/bot-messages.ts`
  (`findQueuedDuplicate`, `CALL_RELAY_GUIDANCE`, `threadHasLiveCall`), `runs/tools/run-tools-messaging.ts`,
  `tools/builtin-fleet.tool-definition.ts` (`lane`, `force` on message_bot; `bot_queue`), `contracts/src/bots/builtin-tools.ts`,
  `core/src/bots/bot-messages.prompt.ts`. Fork files: `runs/lifecycle/run-gate.ts`, `messaging/bot-queue.ts`.
- **Migration:** `20270105090200_run_lane`.
- **Tests:** `run-gate.test.ts`, `bot-queue.test.ts`, `bot-messages.test.ts`, `chat-wait.postgres.test.ts`.
- **Live check:** `post-sync-check.py` live queue test (4 sends -> 3 runs; same lane serial; other lane parallel).
- **Conflicts:** `chat-wait.ts` / `run-lifecycle.ts` (upstream reworks claim logic); hand-rolled tx doubles lack
  `$executeRaw` (the gate skips itself then, by design).

### 1.7 Core tools pinned (no `find_tool` needed)
- **Purpose:** `scratchpad_*`, `call_user`, `message_bot`, `schedule_cancel`, `schedule_update`, `standing_set`, `bot_queue`
  are always listed (upstream defers them behind `find_tool`).
- **Commit:** `1b463b48b`.
- **Seams:** `packages/adapters/src/tools/builtin-tool-bridge.ts` (`CORE_BUILTIN_TOOL_NAMES`) + its test byte cap.
- **Tests:** `builtin-tool-bridge.test.ts` (pinned list + byte budget), `pi-runtime-tool-dispatch.test.ts`,
  `testkit/src/runtime/executor-turn-checkpoint.test.ts` (uses `render_plot` as the "still deferred" example).
- **Sync 2026-11-26b:** cap `49_880` (measured 49_820; upstream's own 38_322). Upstream #6768 explains unavailable
  built-ins in `find_tool` (merged untouched; the deployment-disabled tools of 1.16 get its "turned off for this bot").
- **Conflicts:** upstream resets the byte cap: keep upstream's comment, measure, set cap = real size + small margin.

### 1.8 Audit log events
- **Purpose:** log-only events for the behaviour audit: `agent.tool.completed` error class/attempt/args hash,
  `memory.save`, `memory.prompt.built`, `run.prompt_manifest`, `run.audit_summary`, `honcho.request.failed`.
- **Commit:** `67aafc9a5`.
- **Seams:** `runs/executor/executor.ts`, `runs/turn/run-model-turn.ts`, `run-unfinished-task.ts`, `runs/tools/{run-tools,run-tools-memory}.ts`,
  `memory/memory-context.ts`, `run-assembly-history.ts`, `tools/lazy-tool-catalog.ts`, `honcho-client.ts`.
  Fork files: `runs/turn/{run-audit,run-audit-log,run-audit-run,tool-completion-audit,tool-error-class,error-redaction}.ts`.
- **Tests:** the matching `*.test.ts`; `deferred-tool-count.test.ts`.
- **Live check:** `docker logs rakazo-api-1 | grep run.prompt_manifest` (field list: stack repo `AUDIT-LOG-EVENTS.md`).
  Consumer: `sasajib/rakazo-audit` (`/home/sasajib/the-data/rakazo-audit`, unit `bee-rakazo-audit`).

### 1.9 Prompt-surface snapshot + ops scripts
- **Commit:** `7f19c885d` (+ `bce118de8`, `a5d42086d` extend `post-sync-check.py`).
- **Files:** `packages/adapters/src/runs/assembly/prompt-surface.test.ts` + `__prompt_surface__/`, `ops/post-sync-check.py`,
  `ops/rakazo_rpc.py` (opens and closes its OWN Neo tab; same file as the stack repo's `ops/rakazo_rpc.py`, keep both
  in step; test `ops/test_rakazo_rpc.py` + `ops/testdata/neo-run-samples.json`), `ops/weekly-self-audit.py`, `ops/standing-graph.py`,
  `ops/pgvector-swap.sh`, `ops/postgres-graph/Dockerfile` (`rakazo/postgres-graph:16-pgv-age1.6`, pgvector + AGE),
  `ops/memory-ledger-eval/`.
- **Fix 2026-11-26 (`fix/post-live-1126`): `ops/rakazo_rpc.py`.** The fork copy was stale (`page.evaluate`, which neo
  no longer has; it broke the live part of `post-sync-check.py`): replaced by the stack copy (`page.evaluateInPage`).
  In both copies `_run` now reads both result shapes of neo's `run` tool (`read_result`): inline
  `{ok, value}` and, over ~20 KB, `{ok, writtenToFile, path, contentLength}` whose file holds `ok\nreturn: <value as
  JSON>`. Before, a large result (`threads/get` on a long thread) raised "neo run failed: None" after a pointless
  retry. Test without a browser: `python3 ops/test_rakazo_rpc.py` (recorded SSE answers of both shapes + a failed
  run; 3 of 5 fail on the old `_run`).
- **Conflicts:** none in upstream code; the snapshot fails on every upstream prompt change (review, then `-u`).

### 1.10 Memory ledger (shared Space fact ledger, phases 1–2)
- **Purpose:** quote-gated facts per space written by a separate memory model after runs; `<memory_facts>` block after
  standing orders; `remember`/`recall_memory` act on the ledger; conflicts with confirmed facts go to the owner on a card.
- **Commits:** `e8fa098fe`, `bce118de8`, `af4f4d357`, `8a4d443ce`, `bf8bffff8`, `dec2bf529`, `a85858ae4`, `b0edd86fc`, `760359359`.
- **Seams:** `runs/assembly/run-assembly-history.ts` (`withLedgerMemory`, `placeLedgerBlock`), `runs/lifecycle/run-complete.ts`
  (`learnAfterRun(ctx)`), `runs/tools/run-tools-memory.ts` (`rememberToolViaLedger`, `recallToolViaLedger`),
  `memory/memory-tools.ts`, `bots/child-bots.ts` (`!deleteMemories && !ledgerEnabled()`: no `Archived bots/...` re-filing),
  `core/src/runs/run-supervision.ts`, `db/src/database/row-security.ts` (`memory_facts`, `memory_fact_links`, `memory_ledger_jobs`).
  Fork dir: `packages/adapters/src/memory-ledger/` (NOTICE: concepts adapted, see file).
- **Env:** `MEMORY_LEDGER=1`, `MEMORY_LEDGER_MODEL_URL`, `MEMORY_LEDGER_MODEL`, `MEMORY_LEDGER_MODEL_API_KEY[_FILE]`,
  `MEMORY_LEDGER_MODEL_CONNECTION`, `MEMORY_LEDGER_MODEL_TIMEOUT_MS`, `MEMORY_LEDGER_MODEL_MAX_TOKENS`,
  `MEMORY_LEDGER_MODEL_RETRIES`, `MEMORY_EMBEDDINGS_URL/_MODEL/_API_KEY[_FILE]/_TIMEOUT_MS`,
  `MEMORY_LEDGER_PACK_BUDGET_MS` (2500 on bee), `MEMORY_LEDGER_CORE_MAX_BYTES`, `MEMORY_LEDGER_PACK_MAX_BYTES`,
  `MEMORY_LEDGER_PACK_LIMIT`, `MEMORY_LEDGER_FAST_PACK_LIMIT`.
- **Migration:** `20261231235500_memory_ledger` (raw SQL tables, no Prisma models; hard-requires pgvector);
  `20270128090000_memory_ledger_idempotency` (`memory_facts.textKey` + partial unique index, `memory_ledger_jobs.wroteAt`).
- **Tests:** `memory-ledger/*.test.ts`, `ledger.postgres.test.ts`, `seams.postgres.test.ts` (pgvector DB), `run-hooks.test.ts`,
  `ops/memory-ledger-eval/run_eval.py`; live matrix in stack repo `MEMORY-LIVE-TEST-1124.md`.
- **Live check:** `memory.ledger.*` api log lines; `select count(*) from memory_facts`.
- **Rule for tests:** messages sent as the owner become shared facts. After any throwaway-bot test:
  `update memory_facts set status='retracted', "validTo"=now() where "writtenByBotName"='<bot>' and status in ('confirmed','tentative','disputed')`.
- **Conflicts:** upstream moves memory/assembly files often (`runs/assembly/`, `runs/lifecycle/run-complete.ts`); re-place the hooks.
- **Fix 2026-11-26 (`fix/post-live-1126`): the memory model's completion budget.** `memory.ledger.model_unusable` 7 times
  in 25 min with `finish_reason: length` and empty content: the GLM reasoning model spent all 8000 completion tokens
  thinking. Now `MEMORY_LEDGER_MODEL_MAX_TOKENS` (default 16000, clamp 256..200000; `config.ts`, literal-name read, in
  the three compose anchors) sets `max_tokens`, and `chatWithBudget` (`model.ts`) repeats a call that ended on the budget
  with NO answer once with twice the budget before the job is marked failed (a cut-off answer, an empty answer that was
  not cut, or an HTTP error is not repeated). Log `memory.ledger.model_retry` (`llm.max_tokens`, `llm.retry_max_tokens`);
  `model_unusable` now carries `llm.max_tokens` and `llm.retried`. The skill curator (1.19) calls the same helper with
  the same setting (was a fixed 8000; log `skill.curator.model_retry`). Worst case per job: two model calls, each with
  its own timeout. Tests: `memory-ledger/model.test.ts` ("a reasoning model that spends the whole budget thinking", 4
  cases + the env), `skill-curator/curator.test.ts` (same for the curator), `compose-env.test.ts`. Stack: add the
  `MEMORY_LEDGER_MODEL_MAX_TOKENS:` line to the stack compose anchor only if the default is to be changed.
- **Fix 2026-11-27 (`fix/leftovers-1126`): the memory model call survives overload.** Live 2026-11-26: 3 of 24
  jobs failed on their first attempt (`http.status 429` twice, `TimeoutError` once); only an empty `length` answer was
  repeated. `chatWithBudget` (`model.ts`, shared with the skill curator) now repeats HTTP 429/408/425/5xx, a timeout
  and a failed connection up to `MEMORY_LEDGER_MODEL_RETRIES` times (default 3, clamp 0..8; `config.ts`, literal-name
  read, in the three compose anchors), waiting 1 s, 2 s, 4 s ... times a random 0.5-1, or what `Retry-After` asks
  (seconds or a date). Everything stays inside a wall budget: 5 minutes for a ledger or curator job
  (`MODEL_CALL_BUDGET_MS`, well under the 15 minutes after which a running job is taken again), 20 s for the
  `remember` tool; a repeat that could not finish in what is left, or a `Retry-After` over 60 s, is not waited for
  and each late attempt gets only the remaining time as its timeout. HTTP 400/401/404 and the caller's own cancel
  are not repeated. Log `memory.ledger.model_retry` / `skill.curator.model_retry` `{reason: rate_limited |
  server_error | timeout | network | length, attempt, wait_ms, http.status}` (`gave_up: budget` when it stops
  early). A job whose model still fails is `failed`, and the catch-up pass offers it again after 10, then 20
  minutes, up to 3 attempts (it was never final after one failure: the row seen `failed` after 1 attempt was
  waiting for the next learning run of that person in the Space, which is what triggers catch-up). With the
  idempotency fix a repeated job cannot write twice. Tests: `memory-ledger/model-retry.test.ts` (11; 8 fail on the
  old code), `compose-env.test.ts`. Stack: add `MEMORY_LEDGER_MODEL_RETRIES:` to the stack compose anchor only to
  change the default.
- **Fix 2026-11-27 (`fix/leftovers-1126`): a ledger job writes once.** Live 2026-11-26: 18 live facts were copies
  of another live fact (14 word for word, written in the same second by two or three jobs), all from late jobs. Cause:
  `loadOwnerMessages` read "the run's source message and everything after it" as the run's own words, taken from the
  24 newest owner messages of the thread. Right when the job runs as the run ends; wrong for a job caught up hours
  later (failed first on the 30 s model timeout): each late job read the same newest stretch, which belonged to
  later runs, and none read its own message. On 11-26, 113 of 157 facts cite a message sent after their run had
  finished. Nothing stopped the copies: no key, check-then-insert without a lock, and the model words and names
  (slug) a fact differently each call, so the word-overlap and same-subject rules did not match. Now:
  (1) `seams.ts` passes `until: job.createdAt` (the run's end) for a caught-up job, so it reads its own run's
  messages only; (2) `writer.ts` does the whole write stage in `store.writeTransaction` (one transaction under a
  per-Space `pg_advisory_xact_lock`), with `claimWrite` setting `memory_ledger_jobs.wroteAt` in that transaction: an
  attempt that committed and then failed or timed out is not written again by its retry (`already_written` in
  `memory.ledger.learned`); a fallback after a model failure writes without claiming, so the model's retry still
  lands; (3) `scoring.ts` duplicate rules gain "same evidence" (same source message, overlapping quote, same words)
  and "near" (bge-m3 cosine >= `NEAR_DUPLICATE_SIMILARITY` 0.92 with the same numbers/dates: same stemmed words =
  more evidence, otherwise the supersede/conflict rules as for a shared subject); (4) `insertFactOnce` + the
  partial unique index `memory_facts_live_text_key` (`spaceId`, `textKey`) refuse a second live fact with the same
  words at the database; (5) a failed job comes back after 10, then 20 minutes (`staleJobs`, `MAX_JOB_ATTEMPTS` 3).
  Embeddings are fetched before the transaction. Rows written before the migration have `textKey` NULL (matched by
  the writer's text rules). Tests: `memory-ledger/idempotency.test.ts` (9, all fail on the old code),
  `ledger.postgres.test.ts` ("writes a fact once", real index, lock and rollback). Cleanup of existing copies:
  `ops/memory-ledger-dedupe.py` (dry run by default; `--apply` backs the rows up to JSONL, then marks copies
  `superseded` + `validTo` + a `supersedes` link from the fact that stays; never touches open conflicts, facts the
  owner was asked about, or a confirmed fact worded differently). Tuning: 0.92 was measured on bee's bge-m3
  (paraphrases 0.925-0.935, "Dhaka"/"Chittagong" 0.83, PDF/Word 0.89); a different embedding model needs it re-measured.
- **Fix 2026-11-25 (image `main-1125c`): candidate lookups ranked by relevance.** `store.ts` `findLive`/`findRetired` ordered
  OR-of-words FTS hits by `updatedAt DESC LIMIT n`; with >20 live facts sharing "owner/wants/assistant", a `remember remove`
  quoting an older fact word for word got no candidate ("no entry matches", fell back to MEMORY.md). Now: subject/id hits,
  then `ts_rank_cd`, then newest. Also improves the writer's duplicate/conflict lookup. Guard: `ledger.postgres.test.ts`
  ("older fact is still found", fails on the old order).

### 1.11 Background shell jobs (slice A)
- **Purpose:** a shell call that runs long is promoted to a job; its result re-enters as a message (wake run), so a long
  command does not keep the run and chat busy.
- **Commits:** `32d1d285f`, `367d66f6a` (env read by literal name), `b39d8a4de` (jobs behind the routing sandbox).
- **Seams:** `apps/api/src/threads/{thread-stop,thread-target}.ts`, `packages/adapter-kit/src/{background-jobs,types}.ts`,
  `runs/assembly/{run-replies.prompt,run-runtime}.ts`, `runs/tools/{run-tool-selection,run-tools-computer,run-tools}.ts`,
  `runs/turn/run-model-turn.ts`, `runs/wakeups/background-job-handlers.ts`, `runtime/pi/tools/{pi-runtime-tool-parameters,pi-runtime-tools}.ts`
  (pi's own schema needs the new param), `tools/{builtin-computer,builtin-jobs,builtin}.tool-definition.ts`, `builtin-tool-bridge.ts`,
  `contracts/src/bots/builtin-tools.ts`, `contracts/src/runs/runs.ts`, `core/src/runs/{action-approval,agent-concurrency}.ts`.
  Fork dir: `packages/adapters/src/shell-jobs/`.
- **Env:** `SHELL_BACKGROUND_JOBS` (0 = off), `SHELL_BACKGROUND_AFTER_MS`, `SHELL_JOB_MAX_MS`, `SHELL_JOBS_PER_BOT`,
  `SHELL_JOBS_PER_SPACE`, `SHELL_JOB_MAX_WAKES`.
- **Migration:** `20270110090000_shell_jobs`.
- **Tests:** `shell-jobs/*.test.ts`, `shell-jobs.postgres.test.ts`, `shell-jobs.fake-computer.test.ts`, `wakeup{,.postgres}.test.ts`.
- **Live check:** shell `sleep 45` in a bot: run ends early, a `job_result` wake run follows. Desktop (host) computers skip
  background jobs by design. Report: stack `BACKGROUND-JOBS-BUILD.md`.
- **Conflicts:** pi runtime tool parameter schema; `run-tools-computer.ts`.

### 1.12 `computer_observe {share: true}`
- **Purpose:** posts the exact observed frame into the chat (replaces shell screenshot + attach_file).
- **Commit:** `6544d587e`.
- **Seams:** `runs/tools/{run-tools-computer,run-tools-files}.ts`, `tools/builtin-computer.tool-definition.ts`,
  `runs/assembly/run-instructions.prompt.ts`.
- **Tests:** `runs/executor/executor.test.ts` (share case).
- **Live check:** ask a bot "show me the screen": a PNG message appears in chat.

### 1.13 Reverted: cookie-sync between bots' browsers — DO NOT REDO
- **Commits:** `4beefbd81`, reverted by `3b1845cb6` (`packages/core/src/node/login-sync*`).
- **Why:** Google's session protection logged out the copies within minutes and the daemon copied that sign-out back
  into the source profile (owner lost his YouTube login). One login for all bots = one real browser instance (1.14/1.15).

### 1.14 BrowserOS neo in the computer image (team-shared screen)
- **Purpose:** the Team Computer runs ONE BrowserOS neo for every bot: screen key `team-shared`, one profile, a tab per bot,
  screen work held per bot (15 s wait, then 409 naming the holder).
- **Commits:** `d18063db9`, `ff4158584` (tab to front by Ctrl+Tab stepping), `e0267e859` (pin each agent-browser session to its tab).
- **Files:** `infra/sandboxes/computer/{Dockerfile,rakazo-browser,rakazo-focus-or-launch,rakazo-page-browser}` (browserclaw .deb,
  sha256-pinned, build arg `BROWSEROS=none`), `infra/sandboxes/supervisor/src/{shared-screen.ts,routes.ts}`,
  `adapters/src/computers/computer-workspace.ts`, `providers/computer/docker/docker-sandbox.ts`, `core/src/node/desktop-runtime.ts`.
- **Env:** `SANDBOX_TEAM_SHARED_BROWSER` (supervisor; `0` = per-bot screens), `RAKAZO_BROWSER_BINARY=chromium` (opt out),
  `AGENT_BROWSER_PIN_TAB=1` (inside the helper), `.env` `RAKAZO_COMPUTER_IMAGE=rakazo/computer`, `RAKAZO_COMPUTER_IMAGE_TAG=neo-1124m`.
- **Tests:** `shared-screen.test.ts`, `computer-spec.test.ts`, `focus-or-launch.test.ts`, `test_owner_tabs.py`, `test_focus_or_launch.py`,
  `computer-workspace.test.ts`, `docker-sandbox.test.ts`. Run rakazo-browser tests with `RAKAZO_BROWSER_BINARY=chromium`
  and kill leftovers (`pgrep -af 'scratch/rakazo-browser-'`, never his `--restore-last-session` neo).
- **Live check:** two throwaway bots, httpbin cookie set/read; concurrent cold start; `ps` shows one browserclaw main process.
- **Idle close (upstream #6773, sync 1128b):** upstream closes a Team Computer screen with no run on it after 30
  minutes. The shared screen has no run lease (its holders are many bots), so it read as idle from the moment it was
  set up. Fork rule: its idle time counts from its last use (`touchLeaselessScreen` in `supervisor-logic.ts`, called
  from `screens.ts` on every screen request and from the exec route for a shell on the shared display). The shared
  browser closes 30 minutes after the last bot used it and is set up again, same profile, on the next request; open
  tabs are lost then. A single command longer than 30 minutes with no other screen use is not covered. Test:
  `idle-shared-screen.fork.test.ts` (without the rule the browser is closed twice in 80 minutes of use).
- **Status on bee:** superseded for live use by 1.15 (bots run on bee's desktop), but kept in the fork and the image.

### 1.15 Host computer = bee's desktop :1 (live screen, Take over, computer_observe/act)
- **Purpose:** the bots' computer is bee's own X display :1 through upstream's "Use this computer" host server, plus a fork
  `HostDisplay` that serves the screen (view-only + per-lease control x11vnc, websockify token gateway).
- **Commits:** `31a7c254d`, `7066d6365`, `a5d42086d` (post-sync markers).
- **Seams:** `packages/adapters/src/computers/host/{host-computer-protocol,host-computer-runner,host-computer-sandbox,host-computer-server}.ts`
  (`displayConnect/Control/Observe/Input/Act`), `runs/assembly/{run-assembly-capabilities,run-instructions.prompt}.ts`
  (graphical tools for kind `desktop` when `userMachineServesScreen`), `apps/api/src/computers/computer-status.ts`
  (`userMachineScreen`), `apps/web/src/lib/computers/computer-sandbox.ts` (`screenlessUserMachine()`), `computer-overlay/panel.tsx`,
  `use-computer-controls.tsx`, `contracts/src/computers/computer.ts`, `adapters/package.json`.
  Fork files: `computers/host/{host-display,host-display-setting}.ts`.
- **Env:** `SANDBOX_HOST_SCREEN=1`, `SANDBOX_HOST_URL=http://host.docker.internal:7093`, `SANDBOX_HOST_TOKEN`;
  host unit: `RAKAZO_HOST_SCREEN_PORT=7094`. DB: `deployment_settings."computerHost"='this-mac'`.
- **Tests:** `host-display.test.ts`, `host-computer.test.ts`, `computer-status.test.ts`, `computer-sandbox.test.ts`, `sandbox-faults.test.ts`.
- **Live check:** `computer/screenUrl` -> `/novnc/session/view/...` 200; computer_observe share=true posts a 1280x658 PNG;
  markers `userMachineServesScreen(`, `displayConnect`, `screenlessUserMachine(`.
- **Stack-side:** `host-computer/` in the stack repo (bundle built by `node build.mjs` from this fork's adapters), user unit
  `bee-rakazo-host-computer` (172.17.0.1:7093, docker0 only), `host-computer/rakazo-tab-shot` (bot-tab screenshots over neo CDP).
- **Conflicts:** upstream changes to the host computer protocol/server (desktop app work lands there).

### 1.16 `RAKAZO_DISABLED_BUILTIN_TOOLS` (deployment-wide disabled built-ins)
- **Purpose:** switch built-in tools off for every bot, including bots created later (bot creation copies no disabled tools).
- **Commits:** `8265deeb2`, `ee156382d` (must be applied in BOTH `resolveRunCapabilities` and `selectRunTools`).
- **Seams:** `packages/adapters/src/runs/assembly/run-assembly-capabilities.ts`; compose anchors.
- **Env:** `RAKAZO_DISABLED_BUILTIN_TOOLS=browser_act,browser_navigate,browser_snapshot,launch_app,open_path,user_computer_act,user_computer_observe` (bee).
- **Tests:** `runs/assembly/deployment-disabled-tools.test.ts`, `compose-env.test.ts`.
- **Live check:** `run.prompt_manifest` `tools.exposed` count drops (82 -> 77) on a fresh bot. Marker `RAKAZO_DISABLED_BUILTIN_TOOLS` (2 files).

### 1.16b Saved logins through an MCP browser (`vault_fill`)
- **Why:** with the page browser off for the deployment (1.16) the only fill path, `browser_act fill_secret/fill_code`,
  is gone: agents saw a login in `list_secrets`, could not type it, and asked for Take over every time (or invented
  arguments for the MCP browser's `act`).
- **Purpose:** built-in tool `vault_fill {secret?, server?, page, fills: [{ref, field} | {ref, code: true}]}`: a saved
  login's fields, its authenticator code, or (no `secret`) the one-time code the user entered for this run, typed into
  a page of a browser the agent drives through an MCP server. The value is put in on the server side and never
  returned or logged. Nothing names a server or a site: which servers are browsers, and their tool/argument names, is
  env. Per call: (1) focus the field and run a probe script in the page through the run's own connector session
  (same MCP session, assignment and tool allowlist as the agent's own calls) -> page origin + focused element;
  (2) real `resolveLoginFill` / `resolveCodeFill` / `loginCodeClaim` (same approval, limits, `credential.used` record
  as `browser_act`); (3) refuse unless the page origin is HTTPS and is the login's site (or an `alsoOn` site; the
  approved site for a login that asks first); a password only into `input[type=password]`, a username only into
  text/email/tel (or a select), a code into text/tel/number/password; nothing into a read-only field or a field in
  another site's frame; (4) the server's fill call with the value (`sensitive: true`, `diff: "none"` by default);
  origin re-checked before every field; (5) redaction forms added to the run's secrets before anything is sent, so
  later snapshots/reads are scrubbed. Result: `{ok, site, filled: [{ref, field}]}` or `{ok: false, uncertain, error, completed}`.
  A login marked "ask first" asks with the same card as `browser_act` (`askingLoginUse`, one approval per call).
- **Offered** only when a configured server is among the run's connector tools (directly, or named as a source of the
  folded catalog); pinned in `CORE_BUILTIN_TOOL_NAMES` (no `find_tool`); approval-exempt like `browser_act`
  (still gated in runs outside text started; result taints the run). `secretGuidance` gets a sign-in recipe when
  `browser_act` is off and `vault_fill` is offered; the secret tools' result notes that say `browser_act fill_*`
  are reworded for such a run (`withVaultFillWording`).
- **Commits:** `77a39bef1` (feature), `654c56f1e` (connector-level test, one lookup per server tool). Branch
  `feat/vault-fill-mcp-browser`; not deployed when written (report: stack `FIX-1126-vault-fill.md`).
- **Files (fork):** `packages/adapters/src/secrets/vault/vault-mcp-fill.ts` (config, probe, server calls),
  `runs/tools/run-tools-vault-fill.ts` (handler, approval steps, wording), `tools/builtin-vault-fill.tool-definition.ts`.
- **Seams:** `tools/builtin.tool-definition.ts`, `tools/builtin-tool-bridge.ts` (pinned), `runs/tools/run-tools.ts` (handlers +
  wording wrapper), `runs/tools/run-tool-selection.ts` (`vaultFillBrowser`), `runs/assembly/run-assembly-capabilities.ts`
  (`vaultFillBrowserInRun`), `runs/tools/run-tool-request.ts` (`askingLoginUse` page hook + the `vault_fill` approval block),
  `runs/assembly/run-instructions.prompt.ts` (`secretGuidance`, `vaultFillOffered`), `runs/turn/run-model-turn.ts`,
  `runtime/pi/tools/pi-runtime-tools.ts` (label, sequential), `contracts/src/bots/builtin-tools.ts`,
  `core/src/runs/action-approval.ts`, the three compose anchors.
- **Env:** `VAULT_FILL_MCP_BROWSERS` = comma list of MCP server slugs / installed MCP source names (bee: `browser-mcp`);
  empty = feature off, tool never offered. `VAULT_FILL_MCP_BROWSER_SHAPES` = optional JSON `{"<server>|*": {focus, inspect,
  fill: {tool, args}, elementCheck}}` with placeholders `{page} {ref} {value} {script} {function}`; default = BrowserOS
  neo's shape (`act` focus/fill, `evaluate_in_page {page, code}`, else `evaluate`). Unreadable shapes switch the feature off (logged `vault_fill.config_invalid`).
- **Fix 2026-11-26 (`fix/post-live-1126`, found by the live test of `main-1126a`): the default script step resolves by
  availability.** BrowserOS neo has no `evaluate` tool (it is `evaluate_in_page {page, code}`); the live run failed with
  "The evaluate tool of browser-mcp is not available to this bot" and the deployment worked around it with
  `VAULT_FILL_MCP_BROWSER_SHAPES`. Now a step's `tool` may be ONE name or a LIST of alternative names (`stepTools`); the
  first the server offers to this bot is used and remembered for the call. Default inspect =
  `["evaluate_in_page", "evaluate"]`, so no override is needed on bee; an override (one name or a list) is still
  honoured and replaces the default list. When none is offered the error names every tool tried
  ("None of the tools tried on <server> is available to this bot (tried: evaluate_in_page, evaluate)"). Tests:
  `run-tools-vault-fill.test.ts` ("uses the script tool the server offers, with no shape configured": FAILS on the old
  default; "names every tool it tried…"; "still honours a shape that names one tool…"), connector test wording.
- **Migrations:** none.
- **Tests:** `runs/tools/run-tools-vault-fill.connector.test.ts` (real `McpConnector` + HTTP MCP server: one session for the
  agent's call and the fill, allowlist held), `runs/tools/run-tools-vault-fill.test.ts` (fake MCP browser behind the real `ConnectorRegistry` and catalog
  lookup, real vault/encryption/`resolveLoginFill`/code claims: right origin, wrong origin, http, forged origin record,
  unknown login/field, field types, page moving mid-call, server refusal/timeout, ask-first through `prepareToolRequest`,
  TOTP once + restore, run code, server allowlist, shapes, offering, wording, guidance), `prompt-surface.test.ts`
  (`__prompt_surface__/vault-fill.md`), `compose-env.test.ts`.
- **Logs:** `vault_fill` (runId, botId, server, fills, outcome, completed); never a value.
- **Live check:** throwaway HTTPS login page + a login saved for its origin; agent: `list_secrets` -> tab -> snapshot ->
  `vault_fill` -> click submit; page shows the values, chat/tool results/logs do not; a second login on another origin is refused.
- **Sync 2026-11-26b (upstream #6818 broke the server match; fixed):** upstream now labels an MCP catalog source by
  the server's display name (`route.catalogGroup` = "Browser MCP", not the slug `browser-mcp`). `vault_fill` matched
  the configured name against that label, so after the merge it was neither offered nor able to call the server
  (caught by `run-tools-vault-fill.connector.test.ts`). Now the server is read from the tool's own id
  (`mcp__<slug>__<tool>`; `tools/catalog-sources.ts` `connectorToolServerKey`) or its label, and the folded catalog's
  search tool carries `route.catalogSources` (fork field in `adapter-kit/src/types.ts`, set in `lazyCatalogTools`), so
  the offer no longer depends on the catalog's description text. `VAULT_FILL_MCP_BROWSERS` keeps naming the slug.
  Tests: "knows the server by its slug when its source is labelled by display name" (direct, folded past the name
  budget, and a real fill), the connector test, `lazy-tool-catalog.test.ts` (one upstream expectation gained the field).
- **Known limits:** needs a server that can run a script in the page (origin + focused element); with `elementCheck: false`
  field types are not checked. Origin check and fill are separate server calls (a page that navigates between them is
  caught only if the ref goes stale). Fields in cross-origin frames and saved cards are not filled. The MCP server
  itself receives the value (it types it), so only list servers you trust with passwords.
- **Conflicts:** upstream edits to `askingLoginUse`/`prepareToolRequest`, `secretGuidance`, `selectBuiltinToolsForRun`
  options, `resolveLoginFill`'s return shape, the lazy catalog's `__catalog_execute` route (used to resolve the server's tools).

### 1.17 Per-agent skills (this release)
- **Purpose:** each agent can be limited to chosen skills. No selection = every skill of its space (upstream behaviour).
  A selection = only the chosen stored skills (user + plugin) plus every **built-in** skill the owner has not unticked
  (built-ins added later stay on until unticked). A bot that creates a skill with `skill_create` gets it added to its own
  selection. An unassigned skill is not in the prompt catalog, is not expanded from `/Name` or a routine's `@Name`, and
  `skill_read` refuses it by name or id ("not assigned to this agent"); `skill_update`/`skill_delete` cannot reach it.
  Spawned/duplicated bots start with no selection (all skills), unless `RAKAZO_NEW_BOT_SKILLS=builtins`: then EVERY new
  agent (web, API, `spawn_bot`, import, duplicate: all go through `createBot` in `db/src/bots/bot-repository.ts`) gets an
  empty selection at creation = built-in skills only; the owner adds skills as needed and the selection persists. Bee runs
  with `builtins` (owner's choice 2026-11-25). Existing agents are not touched. Env listed in all 3 compose files + stack
  compose; test `db/src/bots/new-bot-skills.postgres.test.ts` (unit + PG; fails on code without the hook).
- **Files (fork):** `packages/adapters/src/tools/bot-skill-access.ts` (`loadBotSkillSelection`, `filterSkillsForBot`,
  `botMaySeeSkill`, `addSkillToBotSelection`), `packages/contracts/src/skills/bot-skills.ts` (`botSkillsProcedures`),
  `apps/api/src/bots/bot-skills.ts` (`createBotSkillsService`), `apps/web/src/pages/shell/bots/bot-skills-section.tsx`
  (`BotSkillsSection`), `apps/web/src/components/integrations/skill-agents-line.tsx` (Skills window "Used by").
- **Seams:** `adapters/src/tools/skill-tools.ts` (`SkillOwner.botId`; filter in `listAgentSkillRecords` + `skillReadFromTool`;
  create checks names space-wide then adds to the selection), `runs/assembly/run-assembly-records.ts` (passes `botId`,
  loads `botSkillSelection`), `runs/assembly/run-assembly-context.ts` (non-owner chat runs: built-ins filtered too),
  `runs/assembly/run-routines.ts`, `runs/tools/run-tools-tasks.ts` (skill_* tools pass `botId`), `tasks/task-catalog.ts`,
  `adapters/src/index.ts`, `contracts/src/skills/skills-rpc.ts` (spreads `botSkillsProcedures` into `agentSkills`),
  `contracts/src/index.ts`, `apps/api/src/routes/memory.ts` (3 handlers), `apps/web/src/pages/shell/bots/bot-panel.tsx`
  (one section), `apps/web/src/pages/space/KnowledgeSection.tsx` (one line), `schema.prisma` (2 models + 3 back-relations),
  `db/src/database/row-security.ts` (`BotSkillSelection`, `BotSkill`).
- **API:** `agentSkills/forBot {botId}` -> `{botId, all, skillIds}`; `agentSkills/setForBot {botId, all, skillIds}`
  (bot owner only; ids must be skills of the bot's space, built-ins as `builtin:<name>`); `agentSkills/agents` -> per skill
  the agents that can use it.
- **Migration:** `20270115090000_bot_skills` (`bot_skill_selections` PK botId -> bots cascade; `bot_skills` (botId, skillId)
  -> selection cascade and agent_skills cascade; RLS by `spaceId` + system bypass). Deleting a chosen skill keeps the bot
  restricted (never widens to all).
- **Tests:** `adapters/src/tools/bot-skill-access.test.ts` (unit; fails on the pre-feature code),
  `apps/api/src/bots/bot-skills.postgres.test.ts` (RLS, prompt catalog, skill_read refusal, cascades, validation),
  `packages/testkit/src/product/authorization.test.ts` (inventory + cross-space), `row-security.postgres.test.ts` (table list).
- **Caveat:** a run assembled before a selection change keeps its old catalog for that run (skill_read checks live). `bots/create` starts an intro run at once, so in a test set the selection, then judge from the *next* run.
- **Live check:** two throwaway skills/bots; assign X to A only; A's `run.prompt_manifest`/answer lists X, B's does not;
  B's `skill_read X` returns the refusal. Markers in `post-sync-check.py`. Web: agent settings -> "Skills" section.
- **Mobile:** not changed (the mobile bot settings screen has no skills list; all-skills default applies).
- **Conflicts:** upstream edits to `skill-tools.ts` (catalog/read functions), the Promise.all in `run-assembly-records.ts`,
  `skills-rpc.ts` `agentSkills` object, `memory.ts` handlers, the `bot-panel.tsx` section list.

### 1.17a Agents assign skills to other agents (`bot_skills`, `spawn_bot` `skills`)
- **Purpose:** a bot that manages other bots attaches and removes their skills itself instead of telling the owner to
  tick them in settings. `bot_skills {action: list|add|remove|set, bot_id|bot_name, skills[], all, exact_builtins}`:
  `list` = the target's skills + every skill of the Space (name, 140-char description, `builtin`, `assigned`);
  `add`/`remove` take names (any case), ids or `builtin:<name>`; `set` replaces the stored skills (`all: true` = drop
  the selection = every Space skill; built-ins keep their state unless `exact_builtins: true`, which is the settings
  screen's exact-list behaviour). An unknown name changes nothing and the error names up to 3 close matches. `add` on
  an agent that has every skill is a no-op (never narrows it). `spawn_bot {skills: [...]}` stores the selection in the
  bot's creation transaction (`createBot`'s `seed`), i.e. before its first run row exists; a wrong name creates no bot.
- **Permission (decision):** `bot_skills` is a member of `FLEET_TOOL_NAMES`, so it gets upstream's bot-management rule
  unchanged: offered only when the bot's `fleetManagement` is on (default on) and the run is the owner's or unattended;
  checked live per call (`run-tool-request.ts`); refused for subagents; target resolved by `resolveBot` = an active
  bot of the run's Space. On top, the settings screen's rule: the target must belong to the run's member (upstream's
  fleet tools reach any member's bot in the Space; this one does not). Self is allowed (a manager is a bot of its
  Space). With the switch off a bot has no `bot_skills`, also not for bots it created; `spawn_bot`'s `skills` still
  works because `spawn_bot` is not behind the switch.
- **Approval:** none in an owner-started run (`action-approval.ts` approval-exempt list, like `organize_bot`; not a
  `isFleetApprovalTool`, so no card summary). Unattended runs (routine/webhook/bot_message/spawn/tickets) and runs that
  received outside text hold it for the owner like every fleet write. Result is own-state (does not taint the run).
- **Files (fork):** `packages/adapters/src/tools/bot-skill-assign.ts` (`readBotSkills`, `setBotSkills`,
  `writeBotSkillSelection`, `resolveSkillRefs`, `resolveNewBotSkills`, `botSkillsFromTool`); `apps/api/src/bots/bot-skills.ts`
  now calls `readBotSkills`/`setBotSkills` (one write path for UI and tool).
- **Seams:** `contracts/src/bots/builtin-tools.ts` (`FLEET_TOOL_NAMES` +1), `adapters/src/tools/fleet-tools.ts`
  (`isFleetApprovalTool` excludes it), `tools/builtin-fleet.tool-definition.ts` (definition; `spawn_bot.skills`; `spawn_bot`
  and `update_bot.bot_id` wording), `tools/builtin-tool-bridge.ts` (pinned; only bots with bot management are offered it)
  + test cap 49_100 (measured 49_047, +874; after the 1126 merge 49_140, measured 49_081), `runs/tools/run-tools-fleet.ts` (handler; `spawn_bot` resolves skills and
  passes `seed`), `bots/child-bots.ts` (`spawnBot` `seed` passthrough, 3 lines), `runtime/pi/tools/pi-runtime-tools.ts`
  (label, sequential, `spawn_bot.skills`), `pi-runtime-tool-parameters.ts` (`spawn_bot.skills`, `prepareFleetArguments`
  branch), `core/src/runs/action-approval.ts` (2 lists), `core/src/calls/speech-text.ts`, `runtime/scripted-runtime.ts`
  (test phrases), `adapters/src/index.ts`, prompt-surface snapshots (4 tool files).
- **Audit:** log line `bot_skills.changed {actorBotId, targetBotId, spaceId, runId, action, all, added, removed, total}`
  (counts only; `action: "spawn"` for `spawn_bot`), written only when something changed.
- **Tests:** `adapters/src/tools/bot-skill-assign.test.ts`, `apps/api/src/bots/bot-skill-assign.postgres.test.ts` (RLS:
  add/remove/set/list, other member, other Space, unknown name, spawn order), `testkit/src/product/journeys.test.ts`
  "skills of other bots" (3 journeys through the real gate and executor), `run-tool-request.test.ts`,
  `action-approval.test.ts`, `pi-runtime-tool-schema.test.ts`, `builtin-tool-bridge.test.ts`.
- **Web:** nothing new; agent settings -> Skills reads `agentSkills/forBot` on open, so a tool-made change shows after a
  reload (no live push to an already-open panel).
- **Live check:** ask a managing agent "attach skill X to <agent>": `bot_skills.changed` in the api/worker container logs,
  no approval card, the agent's settings -> Skills shows X ticked, its next run lists X.
- **Conflicts:** `FLEET_TOOL_NAMES`, the pinned list + byte cap (re-measure), `spawn_bot` definition/arguments, the two
  `action-approval.ts` lists, `spawnBot` input in `child-bots.ts`.

### 1.19 Skill curator: auto-learned skills, chat teaching, taught -> skill
- **Purpose:** Hermes-style procedural memory. After an owner-started chat run (`user`/`follow_up`) that was non-trivial
  (>= `SKILL_CURATOR_MIN_TOOL_CALLS` tool calls, default 6), or where the owner corrected HOW the work is done ("no, always
  …", "next time …", "from now on …"; tool steps in the bot's last replies count too), or asked ("make this a skill",
  "remember how to do this"), a background curator (same OmniRoute GLM as the memory ledger, max_tokens 8000) reads the
  owner's own messages, the run's tool outline (tool, redacted + bounded args, outcome) and the agent's skills, and proposes
  create {name, "Use when…", steps + pitfalls} / patch {full new body} / nothing. Server gates: quote gate on the owner's
  words (skipped only for explicit asks and lessons), secret filter, only user skills the agent can see, name clash refused,
  one open card per skill. Modes per agent + a Space default (default Ask): **Off** nothing; **Ask** a `learned_skill`
  card (Keep / Edit = inline SKILL.md editor / Discard; patches show a +/- summary); **Auto** saves and posts a notice with
  Undo, and may patch ONLY skills the curator learned itself (`learned_skills`); a skill the owner wrote always gets an Ask
  card. Kept/saved skills join the agent's own list when it has one (1.17) and show provenance (agent, date, patches) in
  the Skills window ("Open in Skills" on the card = `?skills&skill=<id>`).
  Procedure vs fact: the curator is shown standing orders + earlier ledger lessons/preferences and skips what they cover;
  when a skill is saved from a correction it retracts the SAME run's ledger lesson/preference fact with the same quote
  (`skill.curator.ledger_dedup`), after waiting (<= 45 s) for that run's ledger job.
  Chat teaching: "Let me teach you how to <task>" opens a lesson (`skill_teaching_sessions`; the prompt tells the agent to
  follow the steps and not to skill_create itself; a bar above the composer shows it); "save as skill"/"I'm done" or the
  bar's **Save as skill** turns the owner's messages since the start (+ the agent's replies and tool steps) into a draft
  card (reason `teach_done`); "cancel the lesson" / **Cancel lesson** closes it. Screen teaching: upstream refuses desktop
  hosts; the fork allows a desktop host that serves its screen (`teachingRefuses` = runsOnUserMachine && !userMachineServesScreen)
  in the API and shows "Teach a task" via `screenlessUserMachine`; a saved taught skill gets **Save as skill**
  (`skillLearning/fromTaught`, deterministic playbook -> SKILL.md, the taught one is kept).
  Prompt (only when SKILL_CURATOR=1): say a skill was saved only when skill_create/update succeeded this run or a
  `[skill curator: … - saved]` line says so; the card replays in history with its true status.
- **Commits:** `c2649a799` (feature), `953624a7b` (procedure-vs-fact prompt, model reason log), `3cea8bd73` (ledger facts of the stretch being read are not rules; lesson keep retracts the ledger copies; lesson bar layout). Deployed as `main-1124r` (2026-11-25).
- **Files (fork):** `packages/adapters/src/skill-curator/{config,triggers,outline,model,store,curator,seams,run-hooks,index}.ts`,
  `packages/contracts/src/skills/skill-learning.ts` (`skillLearningProcedures`, `LearnedSkillBlockSchema`),
  `apps/api/src/bots/skill-learning.ts` (`createSkillLearningService`), web `components/messages/LearnedSkillCard.tsx`,
  `pages/shell/bots/bot-learning-section.tsx` (`BotLearningSection`), `pages/shell/chat/teaching-bar.tsx` (`TeachingBar`).
- **Seams:** `runs/lifecycle/run-complete.ts` (`curateAfterRun(ctx)` after `learnAfterRun`), `runs/assembly/run-assembly-records.ts`
  (+1 Promise.all entry `skillLearningPromptState`), `runs/assembly/run-assembly-context.ts` (line joined to `agentSkillsLine`),
  `adapters/src/index.ts`, `contracts/src/threads/message-blocks.ts` (+`learned_skill` kind), `contracts/src/skills/skills-rpc.ts`
  (`skillLearning` group), `contracts/src/index.ts`, `core/src/messages/{attachments,message-quote}.ts`, `apps/api/src/routes/memory.ts`
  (7 handlers), `apps/api/src/bots/taught-skills.ts` (`teachingRefuses`), web `message-view.tsx` (one branch), `bot-panel.tsx`
  (one section), `Shell.tsx` + `chat/chat-column.tsx` (`lesson` prop), `KnowledgeSection.tsx` (`LearnedSkillLine`,
  `LinkedSkillOpener`), `components/integrations/skill-agents-line.tsx`, `components/teach/{SkillDraftCard,TeachComputerOverlay}.tsx`,
  `db/src/database/row-security.ts`, compose anchors.
- **API:** `skillLearning/settings {botId?}`, `setMode {botId?, mode|null}`, `decide {proposalId, decision, content?}`, `learned`,
  `teaching {botId, threadId}`, `teach {botId, threadId, action: start|save|cancel, task?}`, `fromTaught {taughtSkillId}`.
- **Env:** `SKILL_CURATOR=1` (off by default), optional `SKILL_CURATOR_MIN_TOOL_CALLS`, `SKILL_CURATOR_MODEL_URL`,
  `SKILL_CURATOR_MODEL`, `SKILL_CURATOR_MODEL_API_KEY` (default: the memory ledger's model settings).
- **Migration:** `20270120090000_skill_learning` (raw SQL, no Prisma models: `skill_learning_settings`, `skill_learning_jobs`,
  `skill_learning_proposals`, `learned_skills`, `skill_teaching_sessions`; RLS by `spaceId` + system bypass; cascades on
  space/bot; `learned_skills` cascades with its skill).
- **Fix 2026-11-27:** the curator's model call repeats on HTTP 429/5xx, timeout and network failure like the ledger's
  (`MEMORY_LEDGER_MODEL_RETRIES`, same helper, 5-minute budget; see 1.10).
- **Fix 2026-11-26:** the curator model's `max_tokens` is the ledger's `MEMORY_LEDGER_MODEL_MAX_TOKENS` (default 16000,
  was a fixed 8000) with the same one retry at twice the budget (see 1.10); log `skill.curator.model_retry`.
- **Logs:** `skill.curator.decided` (reason, mode, outcome, why, action, proposal, skill, ms), `skill.curator.decision`,
  `skill.curator.teaching_started|cancelled`, `skill.curator.model_unusable|model_failed`, `skill.curator.ledger_dedup`.
- **Tests:** `skill-curator/curator.test.ts` (triggers, gates, model I/O, outline redaction, prompt line, config),
  `skill-curator/curator.postgres.test.ts` (Ask -> Keep -> learned + agent list; Auto patch of its own skill + Undo; owner's
  skill -> Ask even in Auto; Off; lesson uniqueness; RLS; cascades), `apps/api/src/bots/skill-learning.postgres.test.ts`,
  `core/src/messages/learned-skill-history.test.ts`, authorization inventory (+7 procedures), `row-security.postgres.test.ts`.
- **Live check:** throwaway agent: multi-step task + "no, always X first" -> card -> Keep -> `learned_skills` row; a later
  task -> `skill_read` in logs; another correction -> patch card; lesson -> draft card; Auto -> saved without a card wait;
  Off -> nothing. Retract the throwaway agent's `memory_facts` after. All five passed on bee 2026-11-25 (stack RAKAZO.md),
  plus screen teaching on the desktop host (start -> snapshots -> stop -> save -> fromTaught).
- **Known limits:** GLM's judgement decides create vs none (`skill.curator.model_reason` says why); the curator sees only the
  owner's text + a tool outline, so steps can carry one-off names from the run; a taught playbook's goal text becomes
  "Use when <goal>" verbatim; the mobile app shows no card.
- **Conflicts:** `run-complete.ts` hook order, the `run-assembly-records.ts` Promise.all, `agentSkillsLine` in
  `run-assembly-context.ts`, upstream adding message block kinds (exhaustive switches in core), `taught-skills.ts` desktop gate.
- **Mobile:** not changed; the mobile app renders nothing for a `learned_skill` block (decide on the web).

### 1.20 Plan confirmation, superseding a request, known-workflow trust
- **Why:** 2026-11-25 Umar got only the second half of a spoken request (the voice agent dropped the held first
  half; fix under "Voice agent" below), delegated the wrong workflow to YouTube Specialist, and the owner's correction then
  queued 2 min 21 s behind the wrong run in the same lane.
- **Purpose:** (1) before an owner-started run hands work to another agent (`message_bot` intent request) or starts
  multi-step work, the agent calls `plan_propose`: a `plan` card (numbered steps, who does each, inputs) posted with
  the run's id, so a call speaks its short version; the run ends (nothing parks). The owner approves by **click**
  (`plans/decide` -> his message "Approved. Go ahead…" starts the run), by **voice** (the call agent hears
  yes/go ahead, calls `plans/decide {via: voice}` and sends his words) or by **text** (the run's assembly matches
  his message with `planReplyIntent`: approve / change / reject / other). Change (card **Change** = edit the steps,
  or "change step 2 to …") -> status `changes`, the prompt tells the agent to `plan_propose {revises}`; the
  revision replaces the card. The approved plan is bound to the run that carries it out (`executingRunId`), and only
  such a run may `message_bot` a request (`planGateForMessageBot`; refusal = `ok:false` + `PLAN_REQUIRED_NOTE`).
  **Changed by 1.22:** a live approved plan also covers later runs' requests to the agents it involves.
  (2) `message_bot {replaces: <request id | id prefix | "latest">}`: in the delivery transaction the earlier
  request of the SAME sender to the same recipient is cancelled (queued) or stopped (running; the run's 1 s lease
  watch aborts it, computer work torn down after commit, like threads/stop), its auto-return is suppressed
  (`botOutcomeReturnedAt`), and the correction is delivered with the preface "This replaces my earlier request
  <id8> (…), which I stopped…". Nothing holds it then (gate lane free, chat-wait sees a cancelled run). Every
  `message_bot` now returns `requestId`. (3) Known workflows: `plan_propose {workflow: <skill name>}`; a clean
  approval (revision 1, approved as proposed) adds 1 to `plan_trust(botId, workflow)`; a change/reject resets it;
  at `threshold` (default 3) under **Ask until trusted** the next proposal is `auto` (approved by `trust`, bound to
  the proposing run, card shown as a notice). Owner revokes per workflow (Skills window line or agent settings).
- **Commits:** `f05e734f0` (feature), docs/ops follow-up in the next commit. Deployed as `main-1124s` (2026-11-25); live (a)-(d) passed on bee (stack RAKAZO.md).
- **Settings:** per agent, agent settings -> **Plans** (next to Learning): Default (= Ask until trusted) / Always ask /
  Ask until trusted / Never ask, and the approvals threshold; trusted workflows listed with counters + Revoke.
  Skills window: under a skill, "<agent>: approved n of 3 times" / "runs it without asking" + Revoke.
- **Files (fork):** `packages/contracts/src/plans/plans.ts` (`planProcedures`, `PlanBlockSchema`, modes),
  `packages/adapters/src/plans/{intent,plans,index}.ts`, `packages/adapters/src/messaging/bot-supersede.ts`,
  `apps/api/src/bots/plans.ts` (`createPlansService`), web `components/messages/PlanCard.tsx`,
  `pages/shell/bots/bot-plans-section.tsx` (`BotPlansSection`).
- **Seams:** `runs/assembly/run-assembly-context.ts` (`planPromptState` + `planInstruction` joined to `agentSkillsLine`),
  `messaging/bot-messages.ts` (`replaces` input; supersede after the refusal checks, inside the tx; `requestId`),
  `runs/tools/run-tools-messaging.ts` (`plan_propose` handler; gate in `message_bot`), `tools/builtin-conversation.tool-definition.ts`
  (`plan_propose`), `tools/builtin-fleet.tool-definition.ts` (`replaces`), `tools/builtin-tool-bridge.ts` (pinned),
  `runtime/pi/tools/pi-runtime-tools.ts` (label), `contracts/src/bots/builtin-tools.ts`, `contracts/src/threads/message-blocks.ts`
  (+`plan`), `contracts/src/skills/skills-rpc.ts` (`plans` group), `contracts/src/index.ts`, `core/src/messages/{attachments,message-quote}.ts`
  (`planHistoryText`), `core/src/runs/action-approval.ts`, `apps/api/src/routes/threads.ts` (`plans` handlers use `send`),
  web `message-view.tsx`, `bot-panel.tsx`, `KnowledgeSection.tsx` + `skill-agents-line.tsx` (`SkillTrustLine`),
  `db/src/database/row-security.ts`, `adapters/src/index.ts`. `ops/post-sync-check.py` live queue test sets the sender bot to Never ask.
- **API:** `plans/settings {botId}`, `plans/setMode {botId, mode|null, threshold?}`, `plans/decide {planId, decision:
  approve|change|reject, text?, via?: click|voice}`, `plans/trust`, `plans/revokeTrust {botId, workflow}` (owner of the bot only).
- **Env:** none (per-agent setting; Never ask = old behaviour). **Migration:** `20270125090000_plan_confirm`
  (`agent_plans`, `plan_settings`, `plan_trust`; raw SQL, RLS by spaceId + system bypass, cascades with space/bot/thread).
- **Logs:** `plan.proposed`, `plan.decided` (decision, via, workflow, revision, run), `plan.gate_refused`,
  `bot_message.superseded` (replaced run, was_running, age, new run), `plan.trust_revoked`.
- **Voice agent (deployed copy + example):** `rakazo_client.text_from_blocks` speaks a pending/auto plan card's `spoken`
  line; `pending_plan_of(snapshot)`; `plans_decide`; `conversation.plan_reply_word`; `llm_node` reads the chat when the
  words look like a plan answer, so "yes" approves the plan instead of resuming a paused report or being a status turn.
  **Half-sentence fix:** `merge_held(..., resumed_at)` measures the 10 s window to when the caller started speaking
  again, not to the end of the rest (a 29 s continuation dropped "browse YouTube from my account … history … a video named").
- **Tests:** `plans/plans.test.ts` (intent, prompt, trust rule), `plans/plans.postgres.test.ts` (propose -> spoken change ->
  revision -> call-turn "yes" approves + binds -> gate refuses before/permits after -> supersede running request ->
  3 approvals -> 4th auto -> change resets -> Always/Never; RLS), `messaging/bot-supersede.postgres.test.ts` (FAILS on
  the pre-feature code: old run stays `running`), `builtin-tool-bridge.test.ts` (pinned + cap 47_320), prompt-surface
  snapshots, authorization inventory (+5). Agent: `tests/test_plan_voice.py` (the incident replay FAILS on the old agent:
  only the second half was sent).
- **Live check:** throwaway planner A + worker B: multi-step request -> card -> Approve click -> A messages B; "change step 2"
  -> revised card -> approve; long task to B then correction with replaces -> B's first run cancelled within seconds, new
  run started; workflow skill approved 3x -> 4th `auto` notice and delegation without asking. Retract test bots' facts.
- **Known limits:** the gate covers delegation only (multi-step work without delegation is asked of the model by prompt,
  not enforced); the owner cannot supersede a bot's request directly (only its sender; he can Stop in the recipient's
  chat); a typed reply is matched by words (a vague "ok but…" counts as change, a question leaves it pending); trust counts
  only plans that name the workflow; mobile renders no plan card (decide on the web or say it).
- **Conflicts:** `message_bot`/`bot-messages.ts` delivery transaction, the `agentSkillsLine` join in `run-assembly-context.ts`,
  `run-tools-messaging.ts` handlers, upstream message block kinds (exhaustive switches), pinned tool cap.

### 1.21 Cards that wait on the person are never hidden with their run (2026-11-26 audit, finding 1)
- **Why:** an agent that another agent had asked for work posted an approval card and said "approve the card in this
  chat"; the card was in the database and never reached the client. The server page filter for runs with trigger
  `bot_message` kept an explicit list (receipts, ask, text, chart, app, file, image, page) and dropped every other
  card (`mcp_approval`, `app_connect`, `computer`, `choice`, `tool_question`, `connect`, fork `plan`, `learned_skill`,
  `skill_draft`, `import_setup`), while the clients' fold already wanted them inline. Upstream has the same fault.
- **Purpose:** ONE rule in `@rakazo/core` (`messages/message-visibility.ts`): `NEEDS_PERSON_BY_KIND`, a record keyed by
  every `MessageBlock` kind (a new kind does not compile until it is classified), with `isNeedsPersonBlock`,
  `isOpenNeedsPersonBlock` (still pending), `isPeerRunVisibleBlock` (receipts + needs-person + reply content) and
  `NEEDS_PERSON_BLOCK_KINDS`. Every place that hides a run the person did not start uses it: `threads/get` and
  `threads/messages` (`withoutPeerRunMessages`), live events (`shouldForwardPeerThreadEvent`,
  `shouldForwardBackgroundThreadEvent`), the clients' `foldPeerReplies` (web + mobile), `isBackgroundInputBlock`
  (now the same rule), and `publishMessage` (background filter + unread default). No agent, server or card is named.
- **Unread + notification:** `defaultMarkUnread` (`runs/assembly/run-messages.ts`): a message from a `bot_message` run
  marks the chat unread when it carries such a card (text replies of delegated work still do not). New
  `runs/lifecycle/owner-card-notice.ts` `notifyOpenOwnerCards`, called from `completeRun`: a `bot_message` or
  background run that ends with a card still open sends one `help` notification ("<Agent> needs you", the card's
  name, never its contents) to the run's owner and logs `run.owner_card_waiting` (count, kinds). Ask, takeover and
  tool-question cards keep their own notifications (they pause the run; it is not complete while they are open).
- **Delegated run that posts a card:** unchanged on purpose: it ends, its reply goes back to the sender, the card now
  shows in the recipient's chat, that chat turns unread and the owner is notified.
- **Seams:** `apps/api/src/threads/thread-message-pages.ts` (two kind lists replaced by the core rule),
  `packages/adapters/src/runs/assembly/run-messages.ts`, `runs/lifecycle/run-complete.ts` (one call).
- **Env / migration:** none.
- **Tests:** `apps/api/src/threads/thread-message-pages.test.ts` ("returns a %s card a delegated run posted, and
  forwards it live": 7 kinds, all FAIL on the old code), `core/src/messages/message-visibility.test.ts` (a sample
  for every kind in the list, fold keeps each, settled cards no longer open), `runs/lifecycle/owner-card-notice.test.ts`.
- **Live check:** throwaway agents A and B; A asks B (message_bot) for something that makes B call `add_mcp_server`
  for a new endpoint: the approval card is in B's chat without a reload (`threads/get` returns the `mcp_approval`
  message), B's chat is unread, api log has `run.owner_card_waiting`. Marker `isNeedsPersonBlock`.
- **Not changed:** sidebar preview text (`bot-previews.ts`) still takes text from asks only: a card has no preview
  text; the unread dot is what shows. Mobile still has no renderer for `plan` / `learned_skill` cards (1.19, 1.20).
- **Conflicts:** upstream adding a message block kind (add it to `NEEDS_PERSON_BY_KIND`; tsc fails until then) or
  editing the two filters in `thread-message-pages.ts` (keep the core call, drop any re-grown kind list).

### 1.22 One approval covers the task: follow-ups, corrections, `replaces` of a finished request (audit finding 2)
- **Why:** an approved plan was bound to ONE run (`executingRunId`). The owner's next message in the same chat (a
  correction, "tell it to use the existing server") started a new run with no plan bound, `message_bot` was refused
  with `PLAN_REQUIRED_NOTE`, and the agent had to post a new card: 5 `plan.gate_refused` in 33 h, one card each.
  `message_bot {replaces}` also failed ("Not replaced: no open request…") once the recipient had finished.
- **Rule now (`planGateCheck` in `plans/plans.ts`; `planGateForMessageBot` returns its refusal note):** a request
  goes out under (1) the plan bound to this run, or an approved plan of the chat still unbound (as before, any
  agent); or (2) a plan of this chat approved less than `PLAN_LIVE_MS` (6 h, counted from the approval) ago that
  **involves the recipient** (`planInvolves`): a step names the agent as who does it, or a request already went to
  that agent under the plan. (2) holds for later owner-started runs, so corrections and follow-ups need no card.
  An agent the plan does not involve still needs a plan, with or without `replaces`. Nothing is covered while a
  NEWER plan of the chat waits for the owner's answer (pending / changes).
- **Always ask stays strict (decision):** its documented meaning is "every hand-off waits for a plan card". Under
  Always ask only a correction (`replaces`) of a request to an involved agent is covered; a plain follow-up needs a
  new plan. Ask until trusted (the default for every agent) gets the full follow-up cover. Never ask: no gate.
- **What a plan covers is recorded:** `agent_plans.recipients` (JSON array of agent ids), written by
  `recordPlanRecipient` after every request `message_bot` sends under a plan (`store.addRecipient`, once per agent).
- **`replaces` of a finished request:** `findReplaceableRequest` looks at open requests, then at ended ones of the
  same sender. Ended (or it ends between lookup and cancel, or `latest` with nothing earlier): the correction is
  delivered as a NEW request with the preface "This corrects my earlier request <id8> (…), which you already
  finished…", the result carries `earlierRequestFinished: true` and says so in `note`. A named id that matches
  nothing is still an error, and another sender's request can still not be replaced.
- **Prompt:** `planInstruction` says an approved plan covers the whole task for the agents it involves; a later run
  gets "Plan <id> … is approved and still covers this task for: <agents>… do not propose a new plan for that"
  (`PlanPromptState.covering`, from `withCoveringPlan`). `PLAN_REQUIRED_NOTE` reworded. `message_bot.replaces`
  description +55 bytes (pinned-tool cap 48_230 still holds: 48_228).
- **Seams:** `runs/tools/run-tools-messaging.ts` (gate gets the recipient; records it after the send),
  `messaging/bot-messages.ts` (finished branch, result fields), `messaging/bot-supersede.ts`,
  `tools/builtin-fleet.tool-definition.ts`, prompt-surface snapshots (4 tool files: only the `message_bot` schema hash and byte totals).
- **Migration:** `20270126090000_plan_coverage` (`ALTER TABLE agent_plans ADD COLUMN IF NOT EXISTS recipients JSONB
  NOT NULL DEFAULT '[]'`; no new table, the RLS of `agent_plans` applies; rollback = previous image, column ignored).
- **Logs:** `plan.gate_covered` (plan, basis follow_up|correction, recipient), `plan.gate_refused` (+ latest status,
  replaces), `bot_message.correction_after_finished`.
- **Tests:** `plans/plans.postgres.test.ts` second case (approve -> send -> new owner run -> follow-up to the same
  agent allowed; an agent that only received a request is covered; an uninvolved agent refused with and without
  replaces; replaces of a finished request by `latest` and by id delivers; foreign request refused; newer pending
  plan blocks; rejected newer plan does not; Always ask strict; cover ends after 6 h). On the old code the follow-up
  assertion fails with the old refusal note. `plans/plans.test.ts` (`planInvolves`, prompt lines).
- **Live check:** planner A (Ask until trusted) + workers B and C: plan naming B -> Approve -> A messages B; then
  type a correction: A sends it to B with no new card (`plan.gate_covered` in the api log); ask A to hand the same
  thing to C: refused, new card. After B finished: "also do X" -> delivered, result says the earlier one had finished.
- **Known limits:** plans approved before this deploy have no recorded recipients (covered only through the agent
  names in their steps) for their remaining 6 h; "follow-up" is not judged by content: any request to an involved
  agent within 6 h of the approval goes out; the executing run may still message any agent (unchanged).
- **Conflicts:** as 1.20 (`message_bot` delivery transaction, `run-tools-messaging.ts`), pinned tool byte cap.

### 1.23 An approved MCP server is reused, not approved again (`MCP_REUSE_APPROVED_SERVERS`) (audit finding 3)
- **Why:** MCP access is per agent (`bot_mcp_servers`) unless `allBots`, and `add_mcp_server` always registered a NEW
  `mcp_servers` row plus a pending card, even for an endpoint the same owner had already approved in the Space. A
  second agent needed a second approval, and agents registered duplicates under new names. A `spawn_bot` child got
  none of its creator's servers.
- **Purpose:** (1) `add_mcp_server` (`addMcpServerFromTool`): when the endpoint, normalised (`normalizeMcpEndpoint`:
  scheme, host, port, path, sorted query; no fragment, no trailing slash), matches a server that is available in this
  Space, owned by the run's owner, enabled, not stdio, and approved (`allBots`, or at least one `bot_mcp_servers` row
  of this owner in this Space), the EXISTING server is assigned to the calling agent (`allowAllTools`, as an approval
  card grants; an existing assignment is left as it is) and the result is `{ok: true, reused: true, server_id, name,
  next_step}`. No server row, no card, no credential stored (a secret or headers passed with the call are ignored).
  (2) `spawn_bot` from a run the owner started (`ctx.source.ownerStartedRun`): the new agent gets the creator's
  assignments to enabled remote servers with the same tool limits (`copyApprovedMcpAssignments`), before its first
  run is queued. The UI's Duplicate already copies assignments; this follows it.
- **Security boundary (documented in `mcp/mcp-server-reuse.ts`):** same owner AND same Space only
  (`availableInSpace` of the run, the rule every MCP read uses); only enabled, already-approved servers (one still
  waiting on its card is not reused); never stdio (reuse and inheritance both skip local servers); never another
  owner's server; the approved server's own credential is used and cannot be read or replaced by the call.
  **What changes for the owner:** approval is per endpoint for his agents in a Space, no longer per agent.
- **Same run or next run:** the connector reads assignments from the database on every catalog call, so a run that
  already has the MCP catalog tools (`connectors_search_tools` / `connectors_execute_tool`, i.e. the agent had more
  than 20 MCP tools at assembly) can use the reused server at once, and `next_step` names those tools. A run without
  them has a fixed tool list: `next_step` says the tools arrive on the agent's next turn. Not changed: no
  continuation run is queued (the approval path's `queueMcpConnectedRun` lives in the API).
- **Env:** `MCP_REUSE_APPROVED_SERVERS` (api + worker; default ON, unset = on; `0` / `false` / `off` restores
  upstream behaviour for both parts). Listed in the three fork compose anchors.
- **Files (fork):** `packages/adapters/src/mcp/mcp-server-reuse.ts`. **Seams:** `mcp/mcp-server-tool.ts` (one call
  before the credential is stored, one optional parameter), `runs/tools/run-tools-integrations.ts` (passes the
  catalog tool names when the run has them), `bots/child-bots.ts` (`inheritMcpServers`), `runs/tools/run-tools-fleet.ts`,
  `infra/compose/docker-compose{,.prod,.images}.yml`.
- **Migration:** none. **Logs:** `mcp.server_reused` (server, newly_assigned, all_bots), `mcp.assignments_inherited`.
- **Tests:** `mcp/mcp-server-reuse.postgres.test.ts` (reuse with a differently spelled endpoint and a call-supplied
  secret: one server, no card, nothing stored; narrowed assignment untouched; other Space, other owner, pending
  server, disabled server: not reused; `allBots` needs no row; env `0` -> new server + card; spawn inherits remote
  assignments with limits, not stdio, not from a run the owner did not start, not with the env off). FAILS on the
  old code at the first reuse assertion. `mcp/mcp-server-reuse.test.ts` (env switch, endpoint normalising).
- **Live check:** agent A has an approved remote server. Tell agent B to add the same URL: result `reused: true`, no
  card, `select count(*) from mcp_servers` unchanged, a `bot_mcp_servers` row for B, api log `mcp.server_reused`;
  B uses a tool of it on its next turn. `spawn_bot` from A in an owner chat: child has the row(s).
- **Known limits:** a second ACCOUNT on the same endpoint cannot be added by an agent while reuse is on (the call's
  secret is ignored): add it in Settings, or set the env to `0`. An endpoint whose first server still waits on its
  card is not reused (a second request for it still registers its own). A child created by a delegated
  (`bot_message`) run inherits nothing.
- **Organization servers (upstream #6827):** never reused or assigned by this feature; see 1.29 for the rule.
- **Conflicts:** upstream edits to `addMcpServerFromTool` (keep the reuse call before `secretStore.put`) and to
  `spawnBot`'s input; `availableInSpace` semantics.

### 1.24 One large file no longer blocks every checkpoint of a host computer (audit finding 6)
- **Why:** `computer.checkpoint_deferred` 55 times in 33 h with `SandboxFileTooLargeError` ("computer file exceeds
  8388608 bytes"). A home on a host ("desktop") computer is saved through the host protocol; its export
  (`walkDesktopWorkspace` with the runner's `maxFileBytes`) threw at the first file over 8 MiB, so the WHOLE home was
  not saved, at every checkpoint, for as long as one such file (a video, a yt-dlp json) existed.
- **The cap stays:** 8 MiB (`HOST_COMPUTER_MAX_FILE_BYTES`) is a transport limit of the host protocol only (one file
  = one base64 JSON frame, frames capped at 12 MiB). Docker and other providers stream large files and are untouched.
- **Purpose:** the export skips files over the cap and saves the rest. Request field `exportWorkspace
  {skipLargeFiles: true}` (`host-computer-protocol.ts`); the runner (`host-computer-runner.ts`) walks with
  `DesktopSandboxProvider.exportWorkspaceSkippingLarge` (size from `stat`, the file is never read) and ends with one
  frame `{skippedLarge: {count, bytes, paths}}`; the client (`host-computer-sandbox.ts`) logs
  `computer.checkpoint_skipped_large` (`files.skipped`, `files.skipped_bytes`, `file.max_bytes`, computer id;
  no paths, no contents; once per computer per state, repeated after 6 h or when the numbers change:
  `host-export-skipped.ts`) and hands each path to the save as an `omitted` entry. The save
  (`checkpointComputerWorkspace`) keeps its EARLIER saved version of such a file when it has one
  (`workspace-large-files.ts` `keepSavedVersion`): a file that grew past the cap is not dropped from the saved copy,
  which is what upstream's failing save protected.
- **Version skew is safe both ways:** an app with the flag talking to a host bundle without it: the old host drops
  the unknown field and fails the export as before (still deferred, nothing lost). A host with the fix talking to an
  older app: no flag, old behaviour. **Deploy: rebuild the stack's `host-computer` bundle and restart
  `bee-rakazo-host-computer` after the app image, or the skip does not take effect.**
- **What is not saved:** the skipped files themselves. They stay on the host computer's disk only; the saved copy
  (used if the computer is ever replaced or moved to another kind) holds their last version from before they
  grew, or nothing if they were always large. The warn log is the signal.
- **Files (fork):** `computers/workspace-large-files.ts`, `computers/host/host-export-skipped.ts`. **Seams:**
  `providers/computer/desktop/desktop-sandbox.ts` (`walkDesktopWorkspace` optional `skipped`, one new method),
  `computers/host/{host-computer-protocol,host-computer-runner,host-computer-sandbox}.ts`,
  `computers/computer-workspace.ts` (one branch in the export loop).
- **Env / migration:** none.
- **Tests:** `computers/host/host-computer.test.ts` (real server + client: export goes past the large file;
  without the flag the old refusal; trailer frame has count, bytes, paths; **upstream's test "preserves the saved
  workspace when a native file grows…" is rewritten**: the save now succeeds, the grown file keeps its saved version,
  small files beside a never-saved large one are saved; both FAIL on the old code), `host-export-skipped.test.ts`
  (one warn, no repeat, protocol parse), `workspace-large-files.test.ts` (kept version, link and outside path refused).
- **Live check:** after the host bundle is rebuilt: `docker logs rakazo-worker-1 rakazo-api-1 | grep -c
  computer.checkpoint_deferred` stops growing for `SandboxFileTooLargeError`; one `computer.checkpoint_skipped_large`
  line with the count; `computers."homeRevision"` (or the saved home's mtime) advances after a run that wrote files.
- **Conflicts:** upstream edits to `walkDesktopWorkspace`, the `exportWorkspace` case of the runner, the request union
  in `host-computer-protocol.ts`, and the rewritten upstream test.

### 1.25 Plan mode Notify and the deployment default `PLAN_DEFAULT_MODE`
- **Why (owner, 2026-11-26):** "the system should be proactive; now everything asks for permission despite the obvious
  decision… I don't want to babysit agents, they are my co-workers." Plan cards were one of the two prompts left.
- **Purpose:** a fourth plan mode, `notify` (beside always / until_trusted / never). The agent still calls
  `plan_propose` and the card is still posted (and its short version spoken on a call), but as a NOTICE: status `auto`,
  `decidedVia: "notify"`, bound to the proposing run (`executingRunId`), which carries on in the same turn and may
  `message_bot` at once. No question, no waiting. A revision (`revises`) is a notice too. The owner corrects
  afterwards: `message_bot {replaces}` and the 1.22 cover apply unchanged. **Trust counters do not move** (a notice is
  not his approval; `plan_trust` is only written by `applyPlanDecision`). Before the plan is posted a hand-off is
  still held, with `PLAN_NOTICE_FIRST_NOTE` ("post the plan first… then send this again in the same turn").
- **Deployment default:** env `PLAN_DEFAULT_MODE` (always | until_trusted | notify | never; unset, empty or unknown =
  until_trusted as before), read by literal name in `planDefaultMode`; `effectivePlanMode(mode)` = the agent's own
  setting, else that default. A per-agent setting always wins. Listed in the three fork compose anchors.
- **Prompt:** `planInstruction` in notify mode: "Plans (notify, no approval needed): … approved at once: carry it out
  in the same turn… Do NOT ask whether to go ahead, do not wait… do not end your turn for approval". The
  `plan_propose` tool description no longer says "end your turn with one short question" (it now says the result
  tells which); the tool result in notify mode says "Carry it out NOW in this same turn". Progress label "Writing
  the plan". `spokenNotice` turns the spoken line into a statement ending "I am starting now." (a closing question
  the agent wrote is dropped).
- **Web:** agent settings -> Plans: option "Notify (show the plan, do not wait)" + one-line explanation; "Default
  (…)" names the deployment default (`PlanSettings.defaultMode`). `PlanCard`: a notify plan renders like the
  trusted-workflow notice ("Running: …", no buttons, "For your information: started without waiting…").
- **Voice agent:** no change needed, example and deployed copy alike. `pending_plan_of` keys on `status == "pending"`
  only, so a notify plan (`auto`) is never treated as waiting; `text_from_blocks` already speaks `auto` plans from
  their `spoken` line, which is now a statement.
- **Seams:** `contracts/src/plans/plans.ts` (enum, `decidedVia`, `defaultMode`), `adapters/src/plans/plans.ts`,
  `apps/api/src/bots/plans.ts`, `tools/builtin-conversation.tool-definition.ts`, `runtime/pi/tools/pi-runtime-tools.ts`
  (label), web `bot-plans-section.tsx`, `PlanCard.tsx`, compose anchors, 4 prompt-surface tool snapshots (-21 bytes).
- **Migration:** `20270127090000_plan_notify` (widens two CHECK constraints: `plan_settings.mode` and
  `agent_plans.decidedVia` accept `notify`; no table or column change). Rollback = previous image: it reads an
  unknown mode as "no setting".
- **Logs:** `plan.proposed` carries `plan.via` (trust | notify), `plan.gate_refused` carries `plan.mode`.
- **Tests:** `plans/plans.postgres.test.ts` third case (env default -> propose -> `auto`/`notify`, bound, card a
  notice with a statement, gate allows at once, trust unchanged, correction covered, revision a notice, per-agent
  override both ways, unset = until_trusted). FAILS on the old code (`expected 'until_trusted' to be 'notify'`).
  `plans/plans.test.ts` (env parsing, override, prompt wording, spoken notice).
- **Live check:** set a throwaway agent to Notify (`plans/setMode {botId, mode: "notify"}`), ask it to hand work to
  another agent: card shows "Running: …" with no buttons, the other agent's run starts in the same turn
  (`plan.proposed` with `plan.via: notify`), nothing waits. To make it the default for every agent without a setting:
  `.env PLAN_DEFAULT_MODE=notify` (+ the line in the stack's compose file).
- **Known limits:** mobile draws no plan card (unchanged). An agent whose mode was set explicitly (e.g. Ask until
  trusted) keeps it; the env only reaches agents on "Default". Not judged: whether a plan is wise.
- **Conflicts:** as 1.20 / 1.22.

### 1.26 An MCP server the owner asked for himself is connected without a question (`MCP_OWNER_REQUEST_AUTO_APPROVE`)
- **Why:** same owner requirement as 1.25. `add_mcp_server` posted a pending approval card even when the owner had
  just typed "add this server" in the chat: an obvious decision asked twice.
- **Rule (`mcp/mcp-owner-request.ts`, `ownerRequestVerdict`):** with the env on, the new server is assigned to the
  calling agent in the same transaction (`bot_mcp_servers`, all tools) and its card is posted already `connected` (a
  notice, not a question) when ALL hold: the run is owner-started (`ctx.source.ownerStartedRun`) with the owner
  present (trigger `user`, `follow_up` or `call_end`); it is not a messaging-channel run; no outside content has
  entered the run (`ctx.trust.receivedOutsideMessage()` false, the check standing_set and the other owner-only tools
  use; a failed lookup counts as tainted); the server needs no OAuth step (`needsOAuthProbe` false, i.e. the call
  carries a static credential); `assign_to_self` is not false. Result `{ok, connected: true, server_id, next_step}`;
  `next_step` says it is connected and whether its tools are usable now (run has the `connectors_*` catalog tools)
  or from the next turn. Everything else keeps the pending card: another agent's request, a new agent's first task,
  a routine, a webhook, a chat-app message, a tainted run, a server with no static credential.
- **Env:** `MCP_OWNER_REQUEST_AUTO_APPROVE` (api + worker; default OFF = upstream behaviour; `1` / `true` / `on`
  turns it on), literal-name read, in the three fork compose anchors.
- **Log:** `mcp.server.auto_approved` (`run.id`, `bot.id`, `mcp.server_id`, `mcp.reason`: `owner_request` | `reused`;
  the 1.23 reuse path logs it too). No names, endpoints or secrets.
- **Files (fork):** `mcp/mcp-owner-request.ts`. **Seams:** `mcp/mcp-server-tool.ts` (verdict, assignment + card status
  inside the existing transaction, result), `mcp/mcp-server-reuse.ts` (log), `runs/tools/run-tools-integrations.ts`
  (passes the run's facts), compose anchors. **Migration:** none.
- **Tests:** `mcp/mcp-owner-request.test.ts` (every branch of the rule; taint looked up last; unknown = tainted),
  `mcp/mcp-owner-request.postgres.test.ts` (owner request -> assignment + connected card + log without the secret;
  bot_message, routine, webhook, messaging channel, tainted, no credential, no facts, env off -> pending card and no
  assignment; `assign_to_self: false` -> neither). FAILS on the old code (`expected { ok: true, … } to match
  { ok: true, connected: true }`).
- **Live check:** `.env MCP_OWNER_REQUEST_AUTO_APPROVE=1` (+ the line in the stack compose file). In an agent's own
  chat: "add the MCP server <url> with this token": the card shows connected, no Approve button, api log
  `mcp.server.auto_approved` with `owner_request`. The same request relayed through another agent: pending card.
- **Known limits:** a server with no static credential always keeps the card, because without probing it the code
  cannot tell "needs OAuth" from "needs nothing"; the agent's run does not get the new tools mid-turn unless it
  already has the catalog tools (no continuation run is queued, unlike a card click); the rule trusts the model's
  reading of the owner's words (he asked for *a* server; the URL the agent passes is the agent's).
- **Conflicts:** upstream edits to `addMcpServerFromTool`'s transaction or to `isOwnerStartedRun` / `RunTrust`.

### 1.27 An open tab moves onto a new deploy by itself (`WEB_AUTO_RELOAD`)
- **Commit:** `a56d18695`.
- **Why:** after every deploy the owner had to be told to reload his open tabs. Upstream already has the handshake
  (`x-rakazo-build` on every API reply, `/build-id` on the web server, `lib/platform/client-update.ts`), but it learns
  the new build only from API replies and reloads only a tab that is hidden, navigating, or five minutes idle with
  no draft anywhere; a tab the owner comes back to stayed on old code, with nothing on screen saying so.
- **What the fork adds (`client-update-fork.ts`, pure rule `decideClientUpdate`):** the tab reads `/build-id` when it
  becomes visible or its window gets focus (not more often than 5 s), every 5 min, and (30 s apart) after an API reply
  that names a newer build or is a 400/404 (a likely contract mismatch). When the web server serves a newer build:
  an idle, safe tab that just became visible/focused reloads at once; a tab that cannot reload shows a toast
  "New version available / Reload" (takes no focus, blocks nothing) and reloads by itself about 3-6 s after the
  thing in the way ended; a visible tab in use with nothing at stake shows the toast and reloads on its next
  navigation (upstream's rule). **Never automatic** while: a call is ringing/connecting/live, any `textarea` or
  editable element on the page holds text, a send is in flight or attachments are picked, dictation is
  recording/transcribing, a dialog is open, or this person controls a computer's screen (`holdReload()`). These rules
  also bind upstream's own hidden/navigation/idle reloads (`forkAllows` in `safe()`); upstream's "refused build"
  (HTTP 426) path is untouched. Every reload still goes through upstream's guarded path (web server must serve the
  newer build, one attempt per build pair, one automatic reload per 30 s, never offline), so no loop is possible.
- **Service worker:** unchanged. Navigations always go to the network and `/build-id` is not precached, so a reload
  under the old worker gets the new `index.html` and its new hashed assets; the new worker takes over on the next
  navigation of the last open window (upstream's `SKIP_WAITING` pattern).
- **Env:** `WEB_AUTO_RELOAD` (web server only; default on; `0` = open tabs only show the toast, never reload
  themselves). Read by literal name in `apps/web/server/preview-middleware.ts`; sent to tabs as the response header
  `x-rakazo-auto-reload: 0` on `/build-id`, which every tab reads before any automatic reload, so the switch works
  on tabs already open and needs no rebuild. In the `web` service of `docker-compose.yml`, `.prod.yml`, `.images.yml`,
  `.standalone.yml` (the web container has its own short list, not the `x-app-environment` anchor). No new route, no
  CSP change (`/build-id` is same-origin).
- **Files (fork):** `apps/web/src/lib/platform/{client-update-fork,client-update-fork-wiring,auto-reload-header}.ts`,
  `apps/web/server/auto-reload.ts`. **Seams:** `client-update.ts` (moments `visible`/`released`, `forkAllows` in
  `safe()`, `attempt()`, `installFork`, `servedBuild` through the fork), `server/preview-middleware.ts` (setting +
  one middleware), `pages/shell/computers/use-computer-controls.tsx` (one `holdReload` effect),
  `server/screen-proxy-token.test.ts` (settings literal), 4 compose files. **Migration:** none.
- **Tests:** `client-update-fork.test.ts` (rule table; the fork tracker linked to upstream's real tracker: same build
  -> nothing; idle + visible/focus -> reload; typed text -> toast, no reload on navigation, reload after it clears;
  live call -> toast only through every moment, reload after it ends; failed check -> nothing; API ahead of web
  server -> waits; 404 -> check; no API traffic -> background check; switch off -> toast only, also when upstream's
  check is the one that reads it; no build id -> off), `server/auto-reload.test.ts` (header on `/build-id` only when
  off), `infra/updater/src/compose-web-env.fork.test.ts` (literal read + 4 compose files).
- **Not on mobile or desktop:** the desktop app bundles its renderer (a reload cannot change it; the fork tracker is
  off when `window.rakazoDesktop` is set; it updates through the app's own updater). The mobile app downloads an
  over-the-air update when it returns to the foreground and runs it on the next launch (`apps/mobile/lib/api/client-update.ts`).
- **Rollback (owner decision 2026-11-27, `fix/leftovers-1126`):** an OLDER served build moves the tab too. In the
  fork path only: `/build-id` naming an older build than the bundle counts as an update once two answers in a row,
  at least 30 s apart (`FORK_STABLE_MS`), named that same build; any other answer in between starts over, so the
  mixed answers of a rolling restart never send a tab back. After the first sighting the tab asks again every 35 s
  (`FORK_CONFIRM_MS`); an API reply naming any other build (not only a newer one) also prompts a check. Then the
  same rules as above (same toast, never during a call / typed text / dialog / screen control, `WEB_AUTO_RELOAD=0`
  = toast only; reload when hidden, on becoming visible, or after the thing in the way ended). Loop guard: the reload
  goes through `attemptRollback` (fork method in `client-update.ts`; re-reads `/build-id`, must still be the
  confirmed older build) and `claimRollbackReload` (session storage `rk:client-update-rollbacks`): once per target
  build for the life of the tab, at most 3 per hour, none without session storage; the shared recovery guard (one
  automatic reload per 30 s, never offline) applies as before, and a reload it refuses is not counted. A newer
  build still needs no second sighting, and upstream's own paths (`noteServerBuild`, `tryAt`, the 426 path, its
  `attempted` pair) are untouched: they only know "newer". A visible tab in use shows the toast and reloads when
  hidden (upstream's navigation reload is not extended to rollbacks). Tests: `client-update-fork.test.ts` "a rollback
  moves an open tab too" (10) and "the rollback reload guard" (3); 12 of them fail on the previous code.
- **Known limits:** a rollback is followed only by tabs whose bundle has this code (from image `main-1126d` on). A `textarea` that shows saved text (an instructions editor left open)
  counts as typed text, so that tab shows the toast instead of reloading. A draft saved in another chat (local
  storage, it survives a reload) does not block a hidden or navigating reload, as upstream; it still blocks upstream's idle reload.
- **Live check:** see `FIX-1126-reload-askfirst.md` in the stack repo (open a tab, deploy, come back to it).
- **Conflicts:** upstream edits to `client-update.ts` (`safe()`, `clientUpdates()` factory, `install()`), to the
  web server's settings object, or a new upstream "update available" UI (then drop the fork toast, keep the rules).

### 1.28 "Ask first" on a saved item holds in Never ask; a login named loosely is the saved login it means
- **Commit:** `d04c12a04`.
- **Why (live test 2026-11-26, vault retest c + b):** on an account in Never ask, a login set to Ask first was typed
  with no card: `planActionGate` returned `allow` for mode `never` before the mandatory check, for `browser_act` and
  `vault_fill` alike (upstream's own docs say the card shows "also in Never ask"; its gate test said the opposite).
  And a fill that named a login by its title got "Login is unavailable", which hid that only the name was wrong.
- **Rule 1 (`core/src/runs/action-approval.ts`, `itemAsksFirst`):** a call that uses a saved item whose owner set the
  item itself to Ask first asks in every approval mode. `ToolRequest.itemAsksFirst` is set by the prepare step for a
  login that asks first (`browser_act` fill_secret/fill_code, `vault_fill`) and for a saved card whose row still
  carries `policy: "ask"`. Nothing else about Never ask changes: a login or card without that setting, purchases,
  ask rules and new sites run as before; a block rule still refuses; a call outside text could have steered is still
  refused before any card. Unattended runs (routine, webhook, another agent, ticket) keep the existing behaviour:
  the card is posted and expires unanswered after `UNATTENDED_APPROVAL_EXPIRE_AFTER_MS` (default 30 min); nothing is typed.
- **Rule 2 (`secrets/vault/vault-login-names.ts`):** before the approval and the fill, `withSavedLoginNames` replaces
  a login name that is not an exact saved name (or this run's unsaved login) with the one usable login whose name or
  title matches without case, spacing or punctuation; none or several: unchanged. The refusal then lists names (and
  titles) only, never a value: the logins saved for the page's site, else every usable login (20 at most), or says
  that several match. A login the bot may not use is neither matched nor listed. Old text kept when nothing is saved.
- **Env:** none. **Migration:** none. **Prompt surface:** unchanged (no tool text changed).
- **Files (fork):** `secrets/vault/vault-login-names.ts`. **Seams:** `core/src/runs/action-approval.ts`
  (`planActionGate`), `runs/tools/run-tool-gate.ts` (one argument), `runs/tools/run-tool-request.ts` (flag in three
  places, `withSavedLoginNames` call), `secrets/vault/vault-login-fill.ts` (the refusal), `docs/approvals.md`.
- **Tests:** `runs/tools/vault-item-ask-first.fork.test.ts` (real vault + prepare + gate: Never/Ask/Auto x
  browser_act/vault_fill; plain login and plain card unchanged in Never ask; card set to Ask first; unattended
  triggers; title/case), `core/src/runs/action-approval.test.ts` (2 cases), `run-tool-gate.test.ts` (upstream's
  "runs it without asking in Never ask" now expects the ask), `run-tools-vault-fill.test.ts` (flag; approved replay
  fills; by title, case, spacing, default host title; two matches; unknown name lists the site's names; no value in
  any message; blocked login), `secrets/vault/vault-login-names.postgres.test.ts` (the lookups on the real schema
  under a tenant; runs with `VERIFY_DATABASE=1 DATABASE_URL=...`, it is not in the integration harness list).
  4 + 12 of them fail on the old code.
- **Not covered by a test:** the card's Allow/Deny round trip under Never ask with a database (from the gate on it
  is the same code Ask and Auto use).
- **Conflicts:** upstream edits to `planActionGate`'s `never` line or to the login/card block of
  `prepareToolRequest`; upstream restoring its own Never-ask test.

### 1.29 Organization MCP servers: one unreadable row never takes the list (the reply defect itself: fixed upstream, local patch dropped)
- **Status (sync 1128b): upstream fixed the reply defect, the local `mcp-servers.ts` hunk is gone.** Upstream's
  `mcpServerDto` now sends `availability` with the viewer's Space for an organization's server
  (`spaceId: row.spaceId ?? viewer.spaceId`), so `spaceIds` is never empty. The fork's spec
  `mcp-organization-servers.fork` passes its first case on pure upstream `7364bc727`. The list guard and the
  reuse rule below are fork features and stay; "Patch (minimal)" below is history.
- **Defect (found 2026-11-26 on `main-1126b`, same on pure upstream `50de80b1f`, still there at `6d816462a`):**
  upstream #6827 (`20270102120000_organization_mcp_servers`) lets an organization own a server: the row has
  `organizationId` and NULL `userId` / `spaceId`. `mcpServerDto` (upstream `apps/api/src/integrations/mcp-servers.ts:107`
  at `50de80b1f`) always sent `availability: spaceAvailability(row)`; for such a row `spaceAvailability`
  (`packages/db/src/spaces/availability.ts:29-42`) returns `spaceIds: []`, and the reply schema
  `SpaceAvailabilitySchema` (`packages/contracts/src/account/space-availability.ts:7`) demands `.min(1)`. So
  `mcp/servers/createForOrganization` stored the row and answered `500 Output validation failed`
  (`availability.spaceIds: Too small`), and from then on `mcp/servers/list` (and `update`, `test`, `agents` on that
  server) answered 500 for every member of the organization: Settings showed no MCP server at all. Upstream's tests
  never send a real organization row through the reply schema (the web e2e relabels an own server). No fork code is
  involved: the fork does not touch these three files.
- **Patch (minimal):** `mcpServerDto` sends `availability` only when the row is in at least one Space. The field is
  optional in `McpServerSchema`; web and mobile hide the Space control for an organization's server and read
  `availability` as optional. `spaceId` keeps upstream's "reads as in the viewer's Space".
- **Fork rule on top: `mcp/servers/list` never fails because one row is unreadable.**
  `integrations/mcp-server-list-fork.ts` (`readableMcpServers`): each row is turned into its reply and checked
  against `McpServerSchema` on its own; a row that fails (or whose secret summary throws) is left out and logged as
  `mcp.server_unreadable` (`mcp.server_id`, `mcp.reason`: `reply_schema` | `read_failed`, `mcp.fields`: field paths
  only, never a value). Seam: one call in the `list` handler of `apps/api/src/routes/mcp.ts`.
- **Reuse / inheritance (1.23) and organization servers, decided:** an organization's server is usable by every
  non-guest member's agents through upstream's own rule (`allBots` + `mcpServerIn`); the fork grants nothing on it.
  Reuse never targets it (`findApprovedMcpServer` stays on `availableInSpace` = the run owner's own servers), so the
  fork never writes an assignment for a server the run's owner does not own; `add_mcp_server` for the organization's
  address gets upstream's answer ("Your organization already added this MCP server as …", URL-normalised spelling
  only: a trailing slash is another address for upstream and registers the member's own server with a card).
  `spawn_bot` inheritance copies only the member's OWN `bot_mcp_servers` rows; for an organization's server only
  while it is `allBots`, where such a row is a tool limit the member set, so the new agent starts within the same
  limit (before: the child got no row and therefore every tool). Owner-request auto-approve (1.26) only acts on the
  server the call itself creates, never on an organization's. `vault_fill` (1.16b) reads its server from the run's
  tool list, not from `mcp_servers`. No other fork code reads `mcp_servers` (checked: `git diff 50de80b1f` for
  `mcpServer` / `availableInSpace` / `bot_mcp_servers`).
- **Files (fork):** `apps/api/src/integrations/mcp-server-list-fork.ts`. **Seams:** `integrations/mcp-servers.ts`
  (`mcpServerDto`), `routes/mcp.ts` (`list`), `packages/adapters/src/mcp/mcp-server-reuse.ts`
  (`copyApprovedMcpAssignments` filter + boundary notes). **Migration / env:** none.
- **Tests:** `apps/api/src/integrations/mcp-organization-servers.fork.postgres.test.ts` (router with the real reply
  schema: an admin creates an organization server, admin and member list it, `availability/items`, `update`; a row
  with `revision: 0` beside them is left out of the list). On pure upstream `50de80b1f` and on fork `main-1126b`:
  2 of 2 fail with the error above; with only the DTO patch the second still fails; now 2 of 2 pass.
  `packages/adapters/src/mcp/mcp-organization-reuse.fork.postgres.test.ts` (reuse finds nothing, `add_mcp_server`
  gets upstream's answer and writes nothing, spawn copies the member's own limit only, not for a server that is not
  `allBots`, another member's row untouched; fails on the old filter: `expected [] to deeply equal [ … ]`).
  `integrations/mcp-server-list-fork.test.ts` (no database: DTO for an organization row passes `McpServerSchema`,
  own row unchanged, guard leaves out and logs).
- **Live check:** as an organization owner, Settings → MCP servers → Add server → Available to: the organization →
  saved with the "Organization" label, the list still opens for him and for a member; api log has no
  `Output validation failed`. `docker logs rakazo-api-1 | grep mcp.server_unreadable` is empty in normal use.
- **Known limits:** a row left out of the list is invisible in Settings until fixed (the log line names it);
  `connect`, `update`, `test` on a row that is itself unreadable still fail for that one row.
- **Conflicts:** upstream fixing `mcpServerDto` or `SpaceAvailabilitySchema` its own way (take upstream's, keep the
  test); upstream edits to the `list` handler's `Promise.all`.

### 1.30 A removed bot is not read again: no `rpc routines/list not found` warnings (UPSTREAM BUG, local patch)
- **Status: upstream behaviour carried as a local patch** (none of `apps/api/src/rpc-errors.ts`,
  `apps/api/src/spaces/space-change-procedures.ts`, `packages/core/src/routines/routine-mention-batcher.ts`,
  `packages/core/src/primitives/query-refresh.ts`, `apps/web/src/lib/query/space-changes.ts`,
  `apps/web/src/pages/shell/composer/use-composer-mentions.ts` differed from `upstream/main` `6d816462a` before this change). At a sync, check whether upstream changed the
  batcher's "retries only omitted bots" rule or the `IsolationError` log; if it did, drop the matching hunk.
- **What happened:** every removal of a bot (`bots.remove`, from any client or script) logged 1 to 2 `rpc routines/list
  not found` warnings per already-removed bot, plus the request's own 404 warning (live 2026-11-26: 3 for two bots,
  7 for four, 13 for a larger clean-up). Chain: `bots.remove` makes the server signal `routines` changed
  (`space-change-procedures.ts`) beside the roster signal; an open client reads every `routines.list` query again
  at once (`spaceChanged`), while its roster, re-read 50 ms later, still holds the removed bot; the batch read
  `routines/listForMentions` leaves that bot out; the mention batcher then asks `routines/list` for each bot left
  out (or, for four reads or fewer, never batches at all); `getBot` throws `IsolationError`; `handleRpcError` warns.
- **Client (web):** `createRoutineMentionBatcher(..., { omittedIsGone: true })`: a bot the batch leaves out
  is answered `RoutineBotGoneError` (status 404, not retried) without a request, and two or more reads always go as
  one batch; a single read and a server without the batch keep the per-bot endpoint. Web: `use-space-roster.ts`
  drops every cached per-bot read of a bot that left the roster (`lib/query/bot-queries.ts` `dropBotQueries`:
  cancel + remove, any query whose input names that `botId`), after the render that dropped it; leaving the bot's
  open chat was already done by `refreshBots` (`routeChatListed`). Mobile is unchanged: it shares the batcher but
  loads its mention catalog on first use from the current roster and has no "routines changed" re-read of every
  bot, so the chain above does not run there; the option is off for it (8 upstream tests pin its bot-by-bot reads
  for small rosters). A mobile read for a gone bot is the server's info line.
- **Server:** `getBot`/`getBotView` throw `BotNotFoundError` (an `IsolationError`, same name and message). For a
  read procedure (`list*`, `get*`, `head`, `history`, `status`, `read`, `search`, `count`) `handleRpcError` logs
  `rpc <path> bot not found` at info and marks the request (`markExpectedClientMiss`, `packages/logging/src/hono.ts`)
  so `http.request.completed` is info too. The client gets the same 404 `NOT_FOUND`. Still a warning: anything else
  missing for a bot that exists (plain `IsolationError`), and any write that names a missing bot.
- **Seams:** `packages/core/src/routines/routine-mention-batcher.ts` (option + error class),
  `use-composer-mentions.ts` (the option), `use-space-roster.ts` (one effect),
  `packages/db/src/database/scope.ts` + `bots/bot-repository.ts` (2 throws), `apps/api/src/rpc-errors.ts`,
  `packages/logging/src/hono.ts`.
- **Tests:** `routine-mention-batcher.test.ts` ("a bot the batch leaves out, when the batch is trusted", 3),
  `use-composer-mentions.test.tsx` ("does not ask for the routines of a bot removed a moment ago": the live case,
  fails on the old code), `lib/query/bot-queries.test.ts` (3), `use-space-roster.test.tsx` ("drops the cached reads
  of a bot that left the roster, and moves off its chat"), `apps/api/src/log-unexpected-rpc-error.test.ts` ("a read
  for a bot that is gone", 4), `packages/db/src/bots/bot-repository.test.ts`.
- **Live check:** remove a throwaway bot with a web tab open, then
  `docker logs --since 2m rakazo-api-1 | grep -c 'routines/list not found'` → 0 (an `rpc routines/list bot not
  found` info line may appear when the client had a single bot listed). A tab still on the old bundle keeps asking
  until it reloads; its lines are info, not warn.
- **Not covered:** the roster of one bot (a single read keeps the per-bot endpoint: one info line); other per-bot
  reads a client may make for a bot removed while its chat is open (`threads/get`): same info line, no client change.

### 1.32 Skills load themselves, Space-pinned skills, standing orders outside "untrusted" data (2026-11-28 audit, B1-B3)
- **What the owner saw:** "you have loaded the required skill automatically, the rakazo system should also do that";
  "agents does not obey the rules"; "attach a skill, and load the skill in the instruction … for future bots too".
  A manager agent had to tell a worker "skill_read <name>, then read SKILL.md IN FULL" by hand.
- **Root causes:** (B1) skills reached a run only as a catalog of names; the model had to choose to call
  `skill_read`. (B2) no "every agent, always" level: a new agent starts with built-ins only
  (`RAKAZO_NEW_BOT_SKILLS=builtins`) and rules were copied into instructions by hand. (B3) in a person's own run
  (`user`, `follow_up`: the most common kind) upstream carries memory inside the turn prompt as
  `Current turn data from Rakazo (JSON)` and tells the model to treat it as "untrusted background, never as
  instructions". The fork's `<standing_orders>` block rode inside that JSON, so its own "these are instructions"
  preamble was contradicted by the system prompt.
- **B1 skill auto-load** (`packages/adapters/src/skill-autoload/{config,match,autoload,skill-autoload.prompt}.ts`):
  at run assembly (`buildTurnPrompt`) the task text (`task.prompt`: the person's message, the delegated request, the
  routine or webhook prompt; plus the chat's latest earlier request that says enough when the task has fewer than 4
  content words, e.g. "ok, go") is scored against the skills the agent may use in that run. Lexical base, in-process,
  under a millisecond: stemmed content words; score = sum over shared words of rarity among this agent's skills (0..1)
  x 3 (name) / 2 (frontmatter `triggers|keywords|tags|when_to_use`) / 1 (description). Taken when score >=
  `SKILL_AUTOLOAD_MIN_SCORE` AND (the whole name is in the task OR >= 2 words match covering >= 25% of the skill's own
  weighted words; >= 40% when the task has over 60 content words), within 60% of the best match, at most
  `SKILL_AUTOLOAD_MAX_SKILLS`. Optional embeddings through the memory ledger's endpoint (`MEMORY_EMBEDDINGS_URL`, else
  `STANDING_EMBEDDINGS_URL`): skill vectors are computed in the background and cached per process (a run never waits
  for them); the task's vector is awaited at most `SKILL_AUTOLOAD_TIMEOUT_MS`, then the lexical result stands; never
  on a spoken turn. A skill with cosine >= `SKILL_AUTOLOAD_EMBEDDINGS_MIN` is taken without shared words; with half
  the lexical threshold already met, 0.12 lower (measured on bge-m3, 18 descriptions x 19 requests: small talk peaks
  at 0.47, word-free true matches 0.60, one-word paraphrases 0.49-0.50). The chosen bodies (frontmatter stripped) go
  into the TURN prompt right after the task as `<loaded_skills>` (not the system prompt: it changes per task and
  would break the cacheable prefix), within `SKILL_AUTOLOAD_MAX_BYTES`; a body over budget is cut with
  `[Cut here: N of M bytes shown … skill_read {"name": …}]`; a match with under 400 bytes of room is named, not
  dropped. Skipped: skills already in the prompt (`/Name`, `@Name`, pinned), the tool-less `talk` lane, `created`,
  `call_end`, `reaction`. The catalog and `skill_read` are unchanged. Saved secrets are redacted from the block.
- **B1, short messages (live test 1128a, L1):** the "fewer than 4 content words borrows the earlier request" rule
  could not tell "ok, go" from "hello, how are you today?": a greeting right after a task loaded that task's skill
  again (`autoload.used_earlier: true`) and the agent obeyed it in a greeting (`matchText`, `skill-autoload/match.ts`;
  the old test for small talk passed no earlier request, so it never saw this). Now a short message borrows only
  when it goes on with that request, decided from its words with no model call (`continuesEarlierRequest`, fork file
  `skill-autoload/continuation.ts`), in this order: (1) it agrees, tells the agent to act on it or corrects it
  ("yes", "go ahead", "do it", "use April instead", "wrong month"; a bare verb such as "start", "stop", "retry"
  counts only without an object, so "stop the music" is its own request) → borrows; (2) it greets, thanks, says
  goodbye or makes small talk ("hello again", "ok thanks", "how's it going", "what time is it") → matched alone;
  (3) it is only an acknowledgement ("ok", "sounds good") → borrows; (4) it points back ("the second one", "why did
  it fail?", "and April too", "what about …") → borrows; (5) anything else ("check my email", "who won the match?")
  is a request of its own → matched alone. A few Bangla go-aheads, thanks and greetings are in the lists; other
  languages fall under (5): no automatic load for their "ok, go", the catalog and `skill_read` as before.
  `SKILL_AUTOLOAD_CONTINUATION_CHECK=0` restores "any short message borrows". Tests:
  `skill-autoload/continuation.test.ts` (5 kinds that continue, 4 that do not, 3 to 21 wordings each, through both
  the rule and `matchText`), `autoload.test.ts` ("a greeting, thanks or a new short question after a task loads
  nothing", the switch). Known misses: a new question that uses "it"/"that" ("is it raining?") still borrows.
- **B1, the task's embedding (live test 1128a, L2):** the whole task (up to 8000 characters) was embedded with a
  700 ms limit (`taskSimilarity`, `skill-autoload/autoload.ts`), and the endpoint's time grows with the text: every
  helper brief, delegated request and continuation brief (17 of 17 helper runs, 3 of 3 delegated ones) waited the
  full 0.7 s and then matched by words only. Now: (1) a **digest** is embedded (`taskDigest`, fork file
  `skill-autoload/task-digest.ts`): a task of up to `SKILL_AUTOLOAD_EMBED_CHARS` (400) characters whole and
  unchanged; of a longer one the opening lines (about two thirds of the digest) and then its signposts in order
  (markdown headings, the line a label such as "Output:" introduces, the start of each list item), lines of pure
  markup skipped; for a helper the task it was given (`taskFocus` → `helperTaskOf`), not the paragraphs every helper
  gets. (2) The vector is **kept by the digest's hash** (500 tasks, least recently used dropped) and a request in
  flight is shared, so one text is embedded once per process; a request that outlives the wait is not cancelled
  and fills the cache for the next attempt. (3) The request **starts when the run's task is read**
  (`warmTaskVector`, one line in `runs/assembly/run-assembly.ts` right after `loadRunRecords`) and runs beside
  connecting, history, the model start and tool selection; `buildTurnPrompt` waits only for what is left (at most
  `SKILL_AUTOLOAD_TIMEOUT_MS`), usually nothing. At most 8 such requests at once; beyond that a run matches by
  words (`autoload.note: embeddings busy`). Not started early for a short message (it may borrow the earlier
  request, which only the later step knows), a run with no task, or with auto-load or embeddings off.
  Lexical matching is unchanged (whole task). `skill.autoload` gains `autoload.embed_chars`,
  `autoload.embed_source` (`cache|early|request|busy`) and `autoload.embed_wait_ms`.
  **Measured from the host against bee's endpoint (bge-m3,
  `embeddings-timing.live.test.ts`, skipped unless `SKILL_AUTOLOAD_LIVE_EMBEDDINGS_URL` is set):** whole text /
  digest: 60 characters 110 / 95 ms, 600: 500 / 336 ms, 3000: 1776 / 168 ms, 8000 (endpoint takes 4000): 2468 /
  160 ms. A 3000-character request and a 3000-character helper brief, paraphrased (no word shared with the skill's
  name): asked in the step, waited 157 ms; asked early with 300 ms of other work, waited 0 ms; both
  `lexical+embeddings`, similarity to the fitting skill 0.641 (whole text 0.620, an unrelated skill 0.375).
  Inside the worker the endpoint measured about twice as slow as from the host, so expect about 0.3 s in the
  step and 0 when asked early. Tests: `task-digest.test.ts` (6), `autoload.test.ts` "a long task (L2)" (7),
  `executor-skills-rules-triggers.test.ts` (3: real assembly asks once, as the task is read).
- **B2 Space-pinned skills** (`skill-autoload/pinned.ts`, table `space_pinned_skills`): a set of skills per Space
  member (skills belong to the account that added them, so the set is the member's and reaches every agent that
  member owns in the Space) whose bodies are in EVERY run's system instructions as `<pinned_skills>`, stated as
  binding (wins over the agent's instructions and durable memory; standing orders and the newest message win over
  it), own budget `SKILL_PINNED_MAX_BYTES`, cut/named the same way. Independent of the agent's own selection (1.17)
  and of `RAKAZO_NEW_BOT_SKILLS`: `loadBotSkillAccess` = selection ∪ pinned, used by `listAgentSkillRecords` and
  `skillReadFromTool`, so a pinned skill is in the catalog and readable for a built-ins-only agent, and a helper
  (trigger `helper`, same bot) gets it too. Max 20 pinned. Set three ways, one write path (`changePinnedSkills`):
  owner RPC `agentSkills/pinned` + `agentSkills/pin {skillId, pinned}`; web: Skills window, a checkbox under the
  open skill ("Every agent always follows this skill (new agents too)", `SkillPinLine`), and agent settings ->
  Skills shows a pinned skill ticked and locked; agents: `bot_skills {action: pin|unpin|list_pinned, skills[]}`
  (no bot target; same gate as 1.17a: bot management on, owner's or unattended run, not a subagent, the run's Space
  and member; approval-exempt in an owner-started run, held like every fleet write in an unattended one: no new
  card kind). Log `skills.pinned_changed` (counts only).
- **B3 standing orders:** `splitStandingOrders` (memory/standing-orders.ts) takes the block out of the rendered
  memory; `modelTurnRequest` passes it to `userTurnInstructions({standingOrders})`, which prints it in the SYSTEM
  instructions when the rest of memory rides in the turn data. Per-trigger result (test
  `executor-skills-rules-triggers.test.ts`, real run assembly, all 20 `RUN_TRIGGERS`): user, follow_up (were inside
  the "untrusted" JSON: FIXED), talk, routine, bot_message, webhook, helper, helper_result, job_result, resume,
  reaction, call_end, spawn, skill, cloud_agent, purchase, media, created, tickets, messaging (owner's own): in the
  system instructions (already were). A spoken call turn is a `user` run: fixed with it. NOT injected, by upstream
  design, unchanged: a chat with people other than the owner (messaging channel / team chat of another member:
  `nonOwnerChatRun`), a routine on its owner's computer (`ownerComputerRoutine`: runs only the approved text), and a
  helper whose originating run is gone (it fails before any prompt). The same three get no pinned skills.
- **Files (fork):** `packages/adapters/src/skill-autoload/` (+ `autoload.test.ts`),
  `apps/api/src/bots/pinned-skills.postgres.test.ts`, `apps/web/src/components/integrations/skill-pin-line.test.tsx`,
  `packages/adapters/src/runs/executor/executor-skills-rules-triggers.test.ts`.
- **Seams:** `runs/assembly/run-assembly-context.ts` (`buildTurnPrompt`: pinned block, `autoloadSkills`, the block after
  `basePrompt`, `earlierRequests`), `runs/turn/run-model-turn.ts` (manifest sections `standing_orders`,
  `loaded_skills`, `pinned_skills`; `logSkillAutoload` once per run; `splitStandingOrders` + two arguments),
  `runs/assembly/run-instructions.prompt.ts` (`standingOrders`, `pinnedSkills` parts, 2 lines),
  `memory/standing-orders.ts`, `tools/bot-skill-access.ts` (`pinned` in the selection, `loadBotSkillAccess`),
  `tools/skill-tools.ts` (2 call sites), `tools/bot-skill-assign.ts` (3 actions, `changePinnedSkills`,
  `readPinnedSkills`), `tools/builtin-fleet.tool-definition.ts` (+142 bytes; `builtin-tool-bridge.test.ts` cap
  50_020, measured 49_962), `runtime/pi/tools/pi-runtime-tools.ts` (label), `runtime/scripted-runtime.ts` (journey
  phrases), `adapters/src/index.ts`, `contracts/src/skills/bot-skills.ts` (`PinnedSkillsSchema`, 2 procedures),
  `apps/api/src/bots/bot-skills.ts` (`pinned`, `pin`; `agents` counts pinned), `apps/api/src/routes/memory.ts` (2
  handlers), web `skill-agents-line.tsx` (`SkillPinLine`), `KnowledgeSection.tsx` (one line),
  `bot-skills-section.tsx`, `db/src/database/row-security.ts` (`space_pinned_skills`), prompt-surface snapshots
  (`prompts.md` two sample blocks, 4 tool files), 3 compose files.
- **Env (all default ON; in the 3 compose files):** `SKILL_AUTOLOAD` (0 = off), `SKILL_AUTOLOAD_MAX_BYTES` (12288),
  `SKILL_AUTOLOAD_MAX_SKILLS` (3), `SKILL_AUTOLOAD_MIN_SCORE` (2), `SKILL_AUTOLOAD_EMBEDDINGS` (0 = lexical only),
  `SKILL_AUTOLOAD_EMBEDDINGS_MIN` (0.6), `SKILL_AUTOLOAD_TIMEOUT_MS` (700),
  `SKILL_AUTOLOAD_CONTINUATION_CHECK` (0 = any short message borrows the earlier request),
  `SKILL_AUTOLOAD_EMBED_CHARS` (400; 4000 = the whole text as far as the endpoint takes it, as before), `SKILL_PINNED` (0 = pinned skills not in
  prompts nor opened to limited agents; the stored set stays), `SKILL_PINNED_MAX_BYTES` (16384). On bee the api AND
  the worker need the embeddings URL and the `hermes_memory` network (both already have them for 1.5/1.10).
- **Migration:** `20270129100000_space_pinned_skills` (raw SQL, no Prisma model: PK (spaceId, userId, skillRef);
  `skillId` FK -> agent_skills cascade, `spaceId` FK -> spaces cascade; RLS by `spaceId` + system bypass; additive,
  idempotent). A run on an image ahead of the migration logs `skills.pinned.unavailable` and starts without pins.
- **Logs:** `skill.autoload` once per run with the manifest: `run.trigger`, `autoload.method`
  (`off|skipped|lexical|lexical+embeddings`), `autoload.note`, `autoload.skills`, `autoload.task_words`,
  `autoload.used_earlier`, `autoload.candidates` [{name, score, coverage, matched, similarity?}] (top 8),
  `autoload.chosen`, `autoload.truncated`, `autoload.omitted`, `autoload.bytes`, `autoload.ms`, `pinned.names`,
  `pinned.bytes`, `pinned.truncated`, `pinned.omitted`. `run.prompt_manifest` gains sections `standing_orders`,
  `loaded_skills`, `pinned_skills` (bytes + sha256).
- **Prompt size:** 0 loaded skills = 0 bytes in the prompt (tool list +142 bytes for the three `bot_skills`
  actions). One loaded skill = 385 (preamble) + ~35 (tags) + heading + body: 2_131 for the built-in review skill,
  ~3_490 for a 3 KB skill. Three 3 KB skills = 9_619. Three 9 KB skills = 12_924 (first whole, second cut at the
  12_288 budget, third named). A pinned 1.5 KB skill = 1_954 in every run's system prompt. For `user`/`follow_up`
  runs the standing-orders block moved from the turn prompt to the system prompt (same bytes, minus JSON escaping).
- **Tests:** `skill-autoload/autoload.test.ts` (25: matching, thresholds, short go-ahead, budget, cut note, tag
  safety, triggers, kill switch, embeddings fallback/timeout/cache), `executor-skills-rules-triggers.test.ts` (70:
  per trigger x standing / pinned / loaded, selection limits, missing table, both switches),
  `apps/api/src/bots/pinned-skills.postgres.test.ts` (3: RPC + tool + RLS + other member + other Space + cap +
  cascades + a bot created later through `createBot` with `RAKAZO_NEW_BOT_SKILLS=builtins`),
  `journeys.test.ts` "a managing bot pins a skill for every bot…" (real gate + executor: no card, manifest
  sections, one `skill.autoload` line, `ledger-filing` loaded without `skill_read`), `authorization.test.ts`
  (+2 procedures), `skill-pin-line.test.tsx` (3), `bot-skill-assign.test.ts`, `prompt-surface.test.ts`.
- **Live check:** throwaway agent + a throwaway skill whose description names a task. (1) Send that task:
  `skill.autoload` for the run lists the skill in `autoload.chosen`, `run.prompt_manifest` has `loaded_skills`
  bytes > 0, no `skill_read` tool call, the reply follows the skill. (2) Send "hello": `autoload.chosen: []`.
  (3) `agentSkills/pin {skillId, pinned: true}`; create a NEW throwaway agent; its first run after the intro has
  `pinned_skills` bytes > 0 and `pinned.names` with the skill; `agentSkills/pinned` lists it. (4) Any run:
  `standing_orders` section bytes > 0. (5) Unpin, delete the skill, archive the agents, retract their
  `memory_facts` (1.10 rule for tests).
- **Known limits / decisions for the owner:** lexical matching needs shared words (another language or a pure
  paraphrase needs the embeddings path, which starts working from an agent's second run after a process start);
  thresholds are general defaults, tune with the env keys from `skill.autoload` logs; pinned skills are per
  member, not shared between members of one Space (upstream keeps skills private to their account); channel runs
  and owner-computer routines get neither rules nor pinned skills (upstream's privacy and approval boundaries);
  an unattended run's `bot_skills pin` is held for the owner like every fleet write; mobile shows no pin control.
- **Conflicts:** `buildTurnPrompt` and the prompt array in `run-assembly-context.ts`, `logTurnPromptAudit` /
  `modelTurnRequest` in `run-model-turn.ts` (upstream conflict list), the tail of `userTurnInstructions`,
  `skill-tools.ts` (upstream conflict list: two `loadBotSkillAccess` call sites), `bot_skills` definition + byte cap.

### 1.33 Long-task continuity: a job in several waves finishes without the owner nudging (2026-11-28 audit, A1 to A4)
- **Purpose:** an agent given a long job (many parts, several waves of helpers) used to stop after the first wave
  and say it was working. Four platform rules, each general (any agent, any task, any tool), each with its own
  switch, on unless set to `0`.
- **A1, any run of the agent itself may delegate** (`HELPER_DELEGATION_ANY_RUN`). `backgroundHelpersAllowed`
  (`packages/adapters/src/tasks/background-helpers.ts`) no longer refuses `helper_result`, `bot_message`, `routine`,
  `webhook`, `job_result` runs: the run that receives a helper's result is the one that starts the next wave. Still
  refused: a helper (depth stays 1), a talk run, the creation intro, a background (`tickets`) run. A runaway chain is
  stopped by a budget, not by the trigger: `helperStartBudget`, helpers one chat started (running, queued, finished)
  inside a window, `HELPER_STARTS_PER_THREAD` (60) per `HELPER_STARTS_WINDOW_MINUTES` (60); over it the call is
  answered "do this part yourself" (log `helper.budget_refused`).
  **Origin seam:** every "who authorized this delegated run" lookup walks two links (`loadRunOrigin`,
  `thread-steering.ts`, `messaging-delivery.ts`), so a helper started from a result run would have been refused at
  assembly (`RunOriginUnauthorizedError`). `delegationOriginId` (`runs/lifecycle/run-origin.ts`) ties every helper
  straight to the conversation that authorized the first one: `delegatedFromRunId` of a helper is that run for every
  wave, and a platform continuation (A3) names it too.
- **A2, a helper beyond the cap is queued, not refused** (`HELPER_QUEUE`, `HELPER_QUEUE_MAX` 16 per agent). Table
  `queued_helpers` (fork file `tasks/helper-queue.ts`): the call is accepted, its card is posted (`status: running`,
  `progress: "Queued: starts by itself when a helper slot is free."`, no contract change), the helper's own thread
  and task are made at once (the brief is the task's prompt, stored like every task's), and the tool result says it
  is queued and starts by itself. `startQueuedHelpers(botId)` starts the oldest queued helper under the same locks as
  a direct start (group, chat, agent) whenever a slot frees: at the end of `returnHelperOutcome` (every path: completed,
  failed, stopped) and from the job reconciler's tick (`startAllQueuedHelpers`, the safety net). No model turn is
  needed. Stop (`cancelThreadRuns`, `apps/api/src/threads/thread-stop.ts`) cancels the chat's queued helpers (or
  the one behind the card) and settles their cards as stopped; clearing the chat deletes the card and its row with it.
  Queue full: the call is refused with "nothing was started". Logs: `helper.queued`, `helper.queue_started`.
  **A stopped helper's card says so itself (live test 1128a, L3).** Upstream settles a stopped helper as
  `status: "failed"` + `result: "stopped"`; only the web and mobile cards knew that pair means "Stopped" (they
  already showed it, `helperCardState`). Every other reader of the block saw a failure: `threads/get` (what the
  live tester read), the spoken text of a call ("<name> failed", `core/src/calls/speech-text.ts`). The block now
  carries `stopped: true` (optional, `contracts/src/threads/message-blocks.ts`), written by every path that
  settles a stopped helper through one constant, `STOPPED_HELPER_CARD` (`core/src/runs/run-state.ts`): Stop on a
  running helper (`returnHelperOutcome`), a queued one (`helper-queue.ts`, both places), a helper inside a turn
  that ends (`settleRunSubagents`, `run-context.ts`), an imported archive (`account-import.ts`); the event payload
  keeps it (`subagentBlockFromPayload`). `status` stays `failed` and `result` `stopped`, so the enum, an installed
  mobile app and any script that checks either keep working; `helperWasStopped` reads the mark or the old pair
  (cards settled before this). Spoken text: "<name> was stopped". No env key: nothing a reader had changes.
  Tests: `run-state.test.ts` ("a stopped helper's card", 10), `events.test.ts` (2), `speech-text.test.ts` (2),
  `SubagentCard.test.tsx` (+4), mobile `thread-card-width.test.tsx`, and the Stop paths against Postgres now assert
  `stopped: true` (`queued-helper-stop`, `helper-queue`, `account-import`, journeys `13c`/`13h`).
- **Prompt text (truth):** `resultPrompt` tells a result run it can start the next wave (`NEXT_WAVE_NOTE`);
  `queuedNote` / `helperQueueFullNote` / `helperBudgetNote` (`background-helpers.prompt.ts`);
  `delegationContinuityClause` (`tasks/continuity.prompt.ts`) is appended to the `run_subagent` guidance in
  `run-instructions.prompt.ts`.
- **A3, a run that ends with its own work open is continued** (`OPEN_WORK_CONTINUATION`,
  `OPEN_WORK_MAX_CONTINUATIONS` 25). The rule is a pure function, `decideOpenWork`
  (`packages/core/src/runs/open-work.ts`); the facts are gathered and acted on in the fork file
  `packages/adapters/src/runs/turn/run-open-work.ts` (`followOpenWork`), called from `run-model-turn.ts` right after
  the old "announced work, used no tool" rule (1.3; since L5 that rule is a fact of this decision, basis
  `announced`, and starts nothing by itself while both are on), for a completed run of ANY trigger except `helper`, `talk`,
  `created`, `call_end`, `messaging`, `reaction` and background (`tickets`) runs.
  **Work is open** when (a, the deterministic record) the agent keeps an item with status `open` for this chat:
  `scratchpad_items.threadId` (new column) is set by `scratchpad_add` from the run's thread, and by
  `scratchpad_update` / `scratchpad_complete` on an item that had none; items made before the migration or in the
  app have no chat and never count; `parked` items start nothing. Or (b, the fallback, only when no item is kept)
  the reply's closing lines promise more work in the first person (`declaresFurtherWork`: "I'm continuing with…",
  "Next I'll…", "I'll report when it is done"); an offer or a question ("if you want, I'll…", "shall I…?") is not a
  promise. Wording these patterns cannot decide (future tense without a clear verb, or a closing in a non-Latin
  script) goes to the memory ledger's small model (`judgeOpenWorkPromise`, `OPEN_WORK_JUDGE`,
  `OPEN_WORK_JUDGE_TIMEOUT_MS` 12000); no endpoint, a failure or the timeout answers "no".
  **Nothing else will wake the agent** (`loadOpenWorkWakers`), all seven must be zero: helpers of this chat working
  or with a result not handed back; helpers queued (A2); another queued/working/waiting run of the agent in the
  chat; a background shell job of the chat running or not handed back; a one-time schedule the agent set; a card of
  the agent in this chat that waits on the person (cards since the person's last message); a request sent to
  another agent whose outcome is not back. A status report while helpers work therefore starts nothing.
  **Then** a `follow_up` run is created in the same chat (`clientNonce` `open-work:<ended run id>`, one per ended
  run, `delegatedFromRunId` = the conversation that authorized the work, so its helpers are authorized too) with a
  brief that lists the open items (or quotes the promise) and forbids ending on another promise.
  **Bounds:** at most `OPEN_WORK_MAX_CONTINUATIONS` continuation runs since the person's last own message in the
  chat (generous on purpose: a job done one part per run needs one each); and the no-progress rule, which is what
  stops a loop: a continuation that moved no item (with items kept) or called no tool (on a promise) ends the chain. Logs: `run.open_work_continued`, `run.open_work_left` (why nothing was started), `run.open_work_stalled`.
- **A4, the owner is told when work stops moving** (`OPEN_WORK_STALLED_NOTICE`). When the chain ends with work open
  (`limit`, `no_progress`) or a continuation parks its work instead of doing it (`blocked`), one system line is
  posted in the chat ("Stalled: 2 items open: …. Nothing is running for this task now, because …. A message here
  starts it again.") and the normal completion notification goes out (`<agent> stalled` / `<agent> is blocked`).
  Table `open_work_states` (one row per agent and chat) holds `stalledAt`: the same untouched items start nothing
  and say nothing again until the agent adds, changes or closes one of them. **Stop means stop:** `cancelThreadRuns`
  (`thread-stop.ts`) sets the same mark (`stalledReason: stopped`, `disarmOpenWorkInTransaction`), so pressing Stop is
  not undone by a continuation.
- **One "finished" notification for a continued job (added at integration, 2026-11-28).** Before, every continuation
  run that completed sent the normal `<agent> finished` notification: a job of 18 parts done one per run pushed up to
  18 times. Now the notification of a continuation run (a `follow_up` run whose `clientNonce` starts with
  `open-work:`) is held until the open-work rule has decided for that run (`holdsFinishNotice`,
  `settleFinishNotice` in `run-open-work.ts`): another continuation was started → nothing is sent (log
  `run.finish_notice_held`, `open_work.why: continued`); the stalled / blocked notice went out → only that one
  (`open_work.why: stalled_notice`); anything else (all open work done, a helper or job or card will wake the agent,
  the check failed, the stalled notice is switched off) → the normal finished notification, once. The reply of
  every part is still posted in the chat and marks it unread; only the push and the in-app alert are held.
  Unknown always sends. **No own switch:** it rides `OPEN_WORK_CONTINUATION` (off = no continuation runs exist, so
  nothing is held). **Not changed:** the run that began the job (the person's own run, a result run) keeps its own
  notification, so a continued job notifies twice at most by this path: after the first reply and at the end.
  A chain that passes through helpers still notifies per result run. Seams: `completeRun(ctx, { holdFinishNotice })`
  in `runs/lifecycle/run-complete.ts` (upstream file: the `notifyRun` call for `finished` became a closure that is
  either awaited as before or returned; a failure later in `completeRun` sends it) and the two lines in
  `run-model-turn.ts`. Tests: `run-open-work.test.ts` (4), `run-open-work.postgres.test.ts` ("a job done one part per
  run sends one finished notification…", "a chain that stalls sends the stalled notice and no finished notification
  beside it"), journey `13g-2` (records what would be pushed: none for the continuation run, one `stalled`).
- **Prompt text (A3):** `openWorkClause` (after the scratchpad and follow-up guidance in `run-instructions.prompt.ts`):
  one open item per part still to do, parked for what waits on someone, and "never end a run by saying you are
  continuing… unless that work is really going on". The scratchpad block's line "it does not wake you" is now
  "no clock wakes you up" (`scratchpadWakeLine`; same byte length, so the block's budget tests hold).
- **Seams in upstream files (A3/A4):** `runs/turn/run-model-turn.ts` (one call), `runs/turn/run-unfinished-task.ts`
  (the old rule's follow-up run names its origin too), `tasks/scratchpad-tools.ts` + `runs/tools/run-tools-tasks.ts`
  (`threadId`), `runtime/context/scratchpad-context.prompt.ts`, `core/src/index.ts`, `thread-stop.ts`.
- **Seams in upstream files (A1/A2):** `tasks/background-helpers.ts` (the rule, the budget count, the queue branch where
  upstream returned `"full"`, the start after an outcome), `tasks/background-helpers.prompt.ts`,
  `runs/lifecycle/run-origin.ts` (one new function), `runs/wakeups/job-reconciler.ts` (one call),
  `runs/assembly/run-instructions.prompt.ts` (one clause), `apps/api/src/threads/thread-stop.ts` (one call),
  `packages/adapters/src/index.ts`, `packages/db/src/database/row-security.ts`, `schema.prisma`.
  Fork files: `tasks/continuity-config.ts`, `tasks/continuity.prompt.ts`, `tasks/helper-queue.ts`.
- **Env:** `HELPER_DELEGATION_ANY_RUN`, `HELPER_STARTS_PER_THREAD`, `HELPER_STARTS_WINDOW_MINUTES`, `HELPER_QUEUE`,
  `HELPER_QUEUE_MAX`, `OPEN_WORK_CONTINUATION`, `OPEN_WORK_MAX_CONTINUATIONS`, `OPEN_WORK_JUDGE`,
  `OPEN_WORK_JUDGE_TIMEOUT_MS`, `OPEN_WORK_STALLED_NOTICE` (all three compose files; `tasks/continuity-config.ts`).
  The judge uses `MEMORY_LEDGER_MODEL_URL` / `_MODEL` / `_API_KEY` (1.10) and is silent without them.
- **Migrations:** `20270129090000_helper_queue` (table `queued_helpers`), `20270130090000_open_work`
  (`scratchpad_items.threadId`, table `open_work_states`); both additive, idempotent, RLS, in `ROW_SECURITY_MODELS`.
- **Tests:** `tasks/background-helpers.test.ts` ("starts one from %s", "refuses to start one from %s", "starts the next
  wave from a helper's result…", "HELPER_DELEGATION_ANY_RUN=0…", "refuses one more once the chat used its start
  budget…", "queues the helper beyond the cap…", "HELPER_QUEUE=0…", "refuses when the queue is full too…"),
  `tasks/helper-queue.postgres.test.ts` (7: six helpers asked, four start, two queue and start as slots free; replay;
  three waves authorized by the first conversation via the real `loadRunOrigin`; stop; reconciler pass; limits; RLS),
  `apps/api/src/threads/queued-helper-stop.postgres.test.ts` (2, the real `cancelThreadRuns`),
  `apps/api/src/threads/thread-target.test.ts` (4 upstream stop tests: their hand-built transaction got a
  `queuedHelper.findMany`), `runs/executor/executor.test.ts` (the `run_subagent` line).
- **Tests (A3/A4):** `core/src/runs/open-work.test.ts` (67: the promise patterns, offers and questions, the decision
  for every waker, the no-progress rule, the limit, blocked, the brief, the notice),
  `runs/turn/run-open-work.postgres.test.ts` (17: continuation from items and from a promise, each of six wakers
  with real rows, the judge asked only when unclear, a chain that stalls and is told once and stays quiet until the
  list moves, the limit and its reset on a person's message, blocked, switches, Stop, a continuation's helper
  authorized by the real `loadRunOrigin`, `threadId` on items), `runs/turn/run-open-work.test.ts` (the judge's safe
  default), `runs/tools/run-tools-tasks.open-work.test.ts` (the tool handlers pass the run's chat), journeys `13g-2` (the whole path through the executor) and `13g` (the fifth helper queues, Stop cancels
  it), `queued-helper-stop.postgres.test.ts` (Stop stands the open items down), `scratchpad-context.test.ts` (the
  preamble snapshot), `executor.test.ts` (the tool line carries `openWorkClause`).
- **Live check (A3/A4):** (1) a throwaway agent told "This job has 3 parts: write files part1.txt, part2.txt,
  part3.txt, one per run. Keep one scratchpad item per part. Write part 1 now and end your run." → without any
  message: log `run.open_work_continued` (basis items), runs with `"clientNonce" like 'open-work:%'` and trigger
  `follow_up`, all three files exist, `scratchpad_items` of the chat all `done`, no notice. (2) told "Add a
  scratchpad item 'wait for the moon' with status open and end your run" → one continuation, then
  `run.open_work_stalled` (`blocked` when it parks the item, `no_progress` otherwise), exactly one system line
  "Blocked:" / "Stalled:" in the chat, one notification, `open_work_states.stalledAt` set, and a later "hi" starts
  no continuation. (3) "Reply only with: I'm continuing with the next part." → one continuation
  (`open_work.basis: promise`). (4) while 2 helpers run, a status question → `run.open_work_left` with
  `will_wake:helpers`, no continuation.
- **Live check (A1/A2):** a throwaway agent asked to "start 6 subagents, each `sleep 20` then answer its number; when all
  six answered, start 2 more and then report": expect 4 helper runs + 2 `queued_helpers` rows (`status` queued →
  started with no message from the person), log `helper.queued` ×2 and `helper.queue_started` ×2, then `run_subagent`
  calls with `run.trigger: helper_result` in `agent.tool.completed` and no "cannot delegate" text in the chat.
  `select trigger, status, "delegatedFromRunId" from runs where "botId"=… order by "createdAt"`: every `helper` row
  names the same (first) run.
- **Not covered:** a `messaging` (connected chat) run is not followed (its reply goes to a channel a continuation
  cannot reach). A `bot_message` run that is continued hands its FIRST reply back to the asking agent; what the
  continuation produces stays in the agent's own chat. The promise patterns are English; other languages depend
  on the judge model. The judge reads only the closing lines (at most 700 characters).
- **Conflicts:** `run-model-turn.ts` (the call sits right after `continueUnfinishedTask`), `scratchpad-tools.ts`,
  `background-helpers.ts` (upstream edits the start transaction often: keep the budget count before
  and the queue branch at `running >= MAX_PARALLEL_SUBAGENTS`), the `Record<trigger, …>` style tests upstream writes
  for `backgroundHelpersAllowed` ("refuses to start one from a routine" is now "starts one from"), `thread-stop.ts`.
  `helper-queue.ts` `startQueuedHelpers` repeats the run-creation and attachment lines of `startBackgroundHelper`:
  when upstream changes what a helper run is created with, change both.

### 1.36 File tools take the paths the shell takes, and run after the command beside them (2026-11-28 audit, C1)
- **Why:** 26 Nov 15:00 to 28 Nov 02:00 UTC: `attach_file` failed 9 of 15 calls, `read_file` 49, `list_files` 4,
  `write_file` 1, while `shell` read the same files. Two causes, both measured from the audit store (argument
  hashes matched against the files on disk, call start times compared inside each run):
  1. **Same-step race (33 of 63 failures; 26 succeeded unchanged one step later).** Pi runs one model step's tool
     calls at the same moment. "shell: make the screenshot / copy the file" + "read_file / attach_file: use it"
     in one step read the file before the command had written it (file call started within 2 ms of the shell call
     and ended before it).
  2. **A path the shell accepts was refused (at least 10).** `teamWorkspaceInstruction` tells agents the shell
     reaches shared work as `../../shared/`; `normalizeWorkspacePath` refused every `..`, so that path failed in
     `read_file` and `write_file` ("Path escapes the computer workspace") and in `attach_file`, which reported
     it as "file not found or unreadable" (it swallowed every error, a file over the size limit too).
  The other 20 could not be matched (arguments are not logged); the old error named neither the path tried
  nor the folder searched.
- **One resolution (`resolveBotWorkspacePath`, `computers/screens/computer-support.ts`), used by the shell's `cwd`
  and every tool that takes a path** (`read_file`, `write_file`, `list_files`, `attach_file`, `render_plot`,
  `open_path`, page images, `message_bot` files): `..` is resolved by name against the folder the shell starts in
  (the bot's folder on a Team Computer, the root on a private one). It is accepted when it ends in the bot's own
  folder or in `shared/`; every other result is refused as before (another bot's folder is still reached as
  `bots/<id>/...` only, unchanged). `shared/...`, `bots/...`, a leading `/`, `~` and `/home/rakazo` keep upstream's
  meaning. A host computer reports the real path of the computer home (`environment` → `workspace`), so an
  absolute path printed by `pwd` maps back. Nothing new is reachable: only new spellings of paths the same tool
  already reached; a link that leaves is still refused by the provider (real path check, untouched).
- **Errors name the path and the base (`runs/tools/file-path-failure.ts`):** `file not found: "book/ch9.md" was
  looked up at "bots/<id>/book/ch9.md" in the computer home; relative paths start in your folder bots/<id> (the
  shell's working directory); shared/... and bots/... start at the computer home…`. A refusal says what the path
  resolved to. `attach_file` now tells a missing file, a refused path and a file over the limit apart. These
  come back as a tool result `{error, path}` (they were thrown before; the model saw the bare message either way).
- **Order (`runtime/pi/tools/computer-write-order.ts`):** `shell`, `write_file` and `render_plot` are
  `executionMode: "sequential"`, upstream's own mechanism (as `remember`, `computer_act`): a step that holds one
  runs in the order written. A step of reads only still runs at once. Cost: several commands in one step no
  longer overlap (a long one moves to the background after the shell-job wait, 1.11).
- **Env (default on, all three compose files):** `FILE_TOOL_SHELL_PATHS=0` restores the old resolution and the
  old error words; `COMPUTER_WRITES_IN_ORDER=0` restores the parallel step.
- **Host computer bundle: CHANGED.** `host-computer-runner.ts` adds `workspace` to the `environment` reply and
  bundles `computer-support.ts`. Rebuild the stack's `host-computer` bundle and restart `bee-rakazo-host-computer`
  after the app image. Skew is safe: an old bundle sends no `workspace`, so only the `pwd`-path mapping is missing.
- **Seams:** `computers/screens/computer-support.ts` (resolver, `displayBotWorkspacePath`),
  `runs/tools/run-tools-files.ts` (4 handlers + `readWorkspaceFile`), `tools/workspace-file-tools.ts`
  (`RunWorkspace.realRoot`), `runs/tools/run-tools-{computer,messaging,page-images}.ts` (one argument each),
  `runtime/pi/tools/pi-runtime-tools.ts` (one line), `computers/host/{host-computer-protocol,host-computer-runner}.ts`,
  `adapter-kit/src/interfaces.ts` (`environment` → optional `workspace`).
- **Tests:** `runs/tools/file-tool-paths.fork.test.ts` (real desktop provider and a real `sh`: the shell writes
  `../../shared/...`, all four tools reach it; `pwd` path; traversal by name incl. another bot's folder; links
  that leave, in the bot folder and in `shared/`; error text; kill switch; fake provider; container path
  equality), `computer-support.test.ts` (resolver table), `computer-write-order.test.ts`,
  `pi-runtime-tool-dispatch.test.ts` (modes), `host-computer.test.ts` (`workspace` equals the command's cwd).
  On the old code 5 of the 8 fork cases fail.
- **Live check:** an agent on a Team Computer: `shell` `printf x > ../../shared/t.md`, then in ONE step `shell`
  `printf y > n.md` + `read_file n.md` → content `y`; `read_file ../../shared/t.md` → `x`; `read_file nope.md` →
  the error names `bots/<id>/nope.md`. `tool_calls` in the audit store: `read_file` errors with
  `computer file not found` drop to real misses.
- **Not covered:** a file a *background* job is still writing; `~` on a host computer means the computer home
  here and the user's home in the shell (outside the workspace, so the file tools cannot serve it; the error
  says where it looked); the 20 unmatched failures.
- **Conflicts:** upstream edits to `resolveBotWorkspacePath`, the `executionMode` list in `toAgentTool`, the
  `fileTools` handlers.

### 1.37 A failed command says why in the audit log (`tool.exit_code`, `nonzero_exit`, `killed`) (2026-11-28 audit, C2)
- **Why:** 59 `shell` lines in 35 h had `tool.outcome=error`, `tool.error_class=unknown` and an empty
  `tool.error_message`. `toolCompletionOutcome` (upstream) counts a command that ran and exited non-zero as
  failed, but such a result has no `error`, only `{stdout, stderr, code}`; `toolErrorFields` classified the empty text.
- **Now (log only, `runs/turn/command-exit-audit.ts`):** `agent.tool.completed` carries `tool.exit_code` for every
  completion whose result has an exit code (0 included). For a non-zero exit with no tool error:
  `tool.error_class` = `timeout` (exit 124 or the provider's "command timed out after N ms"), `killed` (exit above
  128, or "command aborted" / "command terminated by SIG…"), else `nonzero_exit`; `tool.error_message` = the LAST
  200 characters of stderr (stdout when stderr is empty), redacted by `redactErrorTail` (`error-redaction.ts`: the
  same patterns as `redactErrorText`, run before the cut; a word cut at either edge is dropped).
  `run.audit_summary` `audit.errors_by_class` gets the new classes.
- **Outcome stays `error` (decision):** it is upstream's rule and the chat's failed-step mark uses the same
  function; what the model gets and the stored thread event are unchanged. A reader that wants "the tool itself
  failed" should leave out `nonzero_exit` (a `grep` with no match is one).
- **Env:** none (log fields only). **Stack-side:** `AUDIT-LOG-EVENTS.md` wording and the audit store's reader for
  `tool.exit_code` are in the stack repo.
- **Seams:** `runs/turn/tool-completion-audit.ts` (two hooks), `tool-error-class.ts` (two names), `error-redaction.ts`.
- **Tests:** `runs/turn/command-exit-audit.test.ts` (9: plain and wrapped result, stdout fallback, time limit, kill,
  success, running, tool error first, secrets, word cuts, payload unchanged).
- **Live check:** `docker logs --since 1h rakazo-api-1 rakazo-worker-1 2>&1 | grep '"tool":"shell"' | grep '"tool.outcome":"error"'`
  → every line has `tool.exit_code` and a class other than `unknown`.
- **Conflicts:** upstream edits to `toolErrorFields` / `appendToolCompletionAudit`.

### 1.38 An image a provider would refuse never reaches a model request (`MODEL_IMAGE_GUARD`) (2026-11-28 audit, C3)
- **Why:** run `cmwydsgm9000c07ssj6ipthde` failed with Anthropic 400 `image_dimensions_too_large`
  ("At least one of the image dimensions exceed max allowed size: 8000 pixels", path
  `messages.0.content.0.content.1`: an image inside a tool result). The run's 12 tool calls were all connector
  (MCP) calls; the last returned a picture taller than 8000 px. `liftMcpResultImages` (`mcp/mcp-result-images.ts`)
  passes an MCP picture on as the server sent it when it is a still PNG or JPEG: no limit on its sides. Every
  other picture a tool makes is scaled to 1568 px (`encodeForModel`). One such block fails the request, and it
  stays in the conversation, so every later step fails too.
- **Two layers:**
  1. **Where it enters (`fitMcpResultImages`):** an MCP picture with a side over 2000 px or over 5 MiB of base64 is
     scaled down like every other tool picture (`scaleImageForModel`), so the model still sees it.
  2. **Before every provider call (`media/model-image-guard.ts`, hooked in `observedPiStream`,
     `runtime/pi/usage/pi-usage.ts`: the one function every Pi model call goes through, any provider, main
     model, backups, helpers):** each image block of the request (user messages, tool results, replayed history)
     is checked by header and length; a block that is empty, not base64, not a PNG/JPEG/GIF/WebP, a PNG cut off
     before its end, over 5 MiB, or over 8000 px a side (2000 px when the request holds more than 20 images) is
     replaced by a text note (`model-image-guard.prompt.ts`: "[image left out: it was 1200x9000 pixels, over the
     8000 pixel limit per side. To look at it, make a smaller or valid copy and read that.]"). The stored
     conversation is not changed. The ACP runtime (pictures handed to another agent one by one) uses the same
     check (`unusableImageNote` in `acp-turn.ts`, `acp-runtime.ts`).
- **Log:** `model_image.left_out` (warn; `images.left_out`, `images.new`, `images.total`, `images.reasons`
  {reason: count}, run id, provider, model; never the image). Once per picture, not once per step.
- **Env (default on, all three compose files):** `MODEL_IMAGE_GUARD=0` sends requests as they are and stops the
  MCP scaling.
- **Tests run with it off by default:** upstream fixtures use one to three placeholder bytes as "images"
  (10 tests in `pi-runtime-fallback`, `pi-runtime-yield`, `acp-runtime` fail otherwise), so
  `packages/testkit/src/pin-test-env.ts` sets `MODEL_IMAGE_GUARD ??= "0"`; the fork's tests turn it on.
- **Seams:** `runtime/pi/usage/pi-usage.ts` (one call), `runtime/pi/tools/pi-runtime-tools.ts` (one await),
  `mcp/mcp-result-images.ts`, `media/tool-result-image.ts` (`scaleImageForModel`), `runtime/acp/{acp-turn,acp-runtime}.ts`,
  `testkit/src/pin-test-env.ts`.
- **Tests:** `media/model-image-guard.test.ts` (8: each reason with real PNGs, user message + tool result,
  logged once, many-image limit, kill switch, MCP scaling), `runtime/pi/usage/pi-usage-image-guard.fork.test.ts`
  (the request body the real Anthropic, OpenAI-completions and OpenAI-responses adapters send: empty, corrupt
  and 900x8600 images gone, the good one kept; with the switch off the tall one is sent).
- **Live check:** an agent with an MCP browser/design server: ask for a full-page screenshot of a long page →
  the run goes on; `docker logs rakazo-api-1 rakazo-worker-1 2>&1 | grep -c model_image.left_out` (0 when the
  scaling handled it); no `run.failed` with `image_dimensions_too_large`.
- **Not covered:** a JPEG/GIF/WebP whose body is damaged behind a good header (no pixel decode per step);
  other model calls that do not go through `observedPiStream` (memory ledger, curator, voice: text only).
- **Conflicts:** upstream edits to `observedPiStream`'s `prepareContext` line, `liftMcpResultImages` call site.

### 1.39 A delegated request that was stopped still answers the agent that asked (`BOT_MESSAGE_STOP_NOTICE`) (2026-11-28 audit, C4)
- **What happened:** run `cmwz4o2u602zm07ss052aqwmh` (trigger `bot_message`) did not finish: its row is
  `status=cancelled`, `error` empty, started 27 Nov 15:20:02 UTC, ended 28 Nov 00:30:55 UTC. It made 4 tool calls
  in 16 s, the last an `ask_user` (outcome `paused`), and waited 9 h 10 min on that question. At 00:30:55 the
  owner typed a message in that agent's chat (run `cmwzocin702q207ppqtz38pg1`, trigger `user`, starts 50 ms
  later). The message was not the answer to the question (other messages had come after it), so
  `retireWaitingQuestionInTransaction` (`packages/db/src/threads/thread-ask.ts`) marked the question answered and
  cancelled the waiting run. The asking agent had been told "Paused until the user responds in my chat" and
  never heard again.
- **Cause:** an outcome goes back for a delegated run that completed, failed, or was cancelled as stuck work
  (`runs/wakeups/job-reconciler.ts`: `status cancelled AND error IN stuckWorkStatusMessages()`); any other cancel
  returned nothing. Same for a plain Stop by the owner. Of 102 delegated runs since 20 Nov, 101 completed and
  were returned; this is the 1 cancelled, not returned.
- **Now (`messaging/bot-message-stopped.ts`, called once per reconciler pass):** a delegated run cancelled
  without an outcome, ended in the last 24 h, returns a status to the asker through the same
  `returnBotMessageOutcome` (delivery key `auto-outcome:<runId>`, so never twice): "Your request <id8> was
  stopped before it finished… Treat it as closed. Do not send it again unless the user asks for it; carry on
  without the result, or tell the user it was not done." A failed delivery moves the run to the back of the queue
  and is tried again next pass. Silent as before: a request its sender replaced (`bot-supersede.ts` marks it
  returned), an asker that is gone, a run that already sent a result itself, a run that ended more than a day ago.
- **Decision:** the text tells the asker not to re-send by itself: the owner stopped the work or took it over,
  and an automatic repeat would undo that.
- **Env (default on, all three compose files):** `BOT_MESSAGE_STOP_NOTICE=0` restores upstream (no notice).
- **Log:** `bot_message.stopped_notice` (run, bot, thread ids).
- **Seams:** `runs/wakeups/job-reconciler.ts` (import + one call; upstream's own query and its test are untouched).
- **Tests:** `messaging/bot-message-stopped.postgres.test.ts` (the live case through the real
  `messageBot` and `retireWaitingQuestionInTransaction`: notice once; switch off = nothing; failed delivery kept
  and retried; 25 h old run silent; replaced run silent; plain stop told; second notice to the same asker is its
  own message), `runs/wakeups/job-reconciler-stopped.fork.test.ts` (called each pass; a failure does not stop the pass).
- **Live check:** agent A asks agent B; B asks the owner a question; type an unrelated message in B's chat (or
  press Stop) → within a reconciler pass A's chat shows the stopped status;
  `select status,"botOutcomeReturnedAt" from runs where trigger='bot_message' and status='cancelled' order by "createdAt" desc limit 5`
  → filled in.
- **Not changed (open question for the owner's rules):** upstream retires a waiting question, however old, when
  the person types anything else in that chat. The delegated work is then dropped; this change makes that
  visible to the asker, it does not keep the work alive.
- **Conflicts:** upstream extending its own outcome query to plain cancels (then drop this file).

### 1.40 Runs of one agent run commands on its computer at the same time (`COMPUTER_COMMAND_SLOTS`) (live test 1128a, L4)
- **What was seen:** six helpers of one agent each ran `sleep 25`; the calls took 34 to 200 s each and 4 min 11 s
  together. Earlier the same day (before 1.36) another agent's four helpers show first shell calls of 8 s, 179 s,
  375 s and 545 s in the audit store; every later call of the same helper took 50 to 230 ms. So only a run's FIRST
  use of the computer waited, and it waited until the run before it had ENDED, not until its command had.
- **Cause (older than 1.36, and deliberate upstream):** the computer execution lease. A run takes it on its first
  computer use (`prepareRunComputer` → `waitForRunComputerLease`, `runs/assembly/run-assembly-capabilities.ts`) and
  holds it to the end of the run (`finishRunAttempt`). `acquireComputerExecutionLease`
  (`computers/computer-lifecycle.ts`) gives one bot `bots.concurrency` slots (1.2), default 1, and every bot on bee has
  1: one run of a bot on its computer at a time, whatever the run does there. Upstream's test names the purpose:
  "serializes one bot's screen". The host computer runner, the shell tool and `COMPUTER_WRITES_IN_ORDER` (1.36,
  order inside ONE step of ONE run) do not queue anything across runs.
- **What the lease protects, and what it does not:** the bot's screen (one browser profile, one desktop, one fence
  that the sandbox checks on the browser / observe / actions / screen / terminal / input routes), one writer per
  conversation, and a computer reset, update or person's control having the computer to itself. Commands and file
  tools use none of that: the sandbox's exec and files routes take no screen lease, the host runner starts one
  process per command (up to 16 requests at once for the whole computer), stopping a run's work is by run id, and
  thirteen bots already run commands side by side on bee's one Team Computer. Two runs of one agent in one folder are
  two terminals of one co-worker.
- **Rule (pure, `planRunLeaseSlot` in `packages/core/src/runs/agent-concurrency.ts`):** a run whose computer use is a
  command or a file (`shell`, `read_file`, `write_file`, `list_files`, `attach_file`, `render_plot`:
  `computerNeedFor`, fork file `computers/command-slots.ts`) takes a **command slot**: a lease row in slots
  `COMMAND_SLOT_BASE` (100) and up, beside the bot's other runs, while fewer than `COMPUTER_COMMAND_SLOTS` runs of
  the bot hold a live lease (screen holders count). Screen slots stay `0 .. concurrency-1` with every rule they had.
  Anything else (screen and browser tools, opening an app, a takeover, the end-of-run script, a caller that names no
  tool) asks for the screen: unknown means the old exclusive rule. A run on a command slot that then needs the screen
  waits for a screen slot like any run (`createRunComputerLease.ensure`), takes it, and only then gives its command
  slot back (`releaseCommandSlots`); the heartbeat renews whichever lease the run holds at that moment
  (`renewHeldComputerLease`), so the change is never read as a lost lease.
  **Kept:** one writer per conversation (a `helper_result` run and the person's run in the agent's own chat still
  take turns; helpers have chats of their own, so they do not); an operation that is not a run (reset, update,
  person's control, teaching) is refused while any command slot of the bot is live, as it was while the one lease
  was; background work that wants the SCREEN yields to a waiting person as upstream; background work that wants
  commands yields only when the slots left are no more than the people waiting; a dedicated (private) computer is
  unchanged, one run at a time. Order inside one step of one run is 1.36, untouched.
  Runs that ask at the same moment lose only a row lock to each other, so a wait for a command slot retries after
  40 to 120 ms six times before upstream's 250 ms to 5 s backoff.
- **Seams in upstream files:** `computer-lifecycle.ts` (`acquireComputerExecutionLease`: `use`, `commandSlots`, the
  not-a-run refusal, `planRunLeaseSlot` / `backgroundYieldsRunSlot` where `planLeaseSlot` / `backgroundYieldsSlot`
  were called; `lockOwnedRun`: which slots count as "has its turn"; `waitForRunComputerLease`: two inputs and the
  retry interval; `releaseCommandSlots`), `run-assembly-capabilities.ts` (`prepareRunComputer`: the lease is taken
  through `createRunComputerLease`, `getRunComputer` names the need), `runs/lifecycle/run-attempt.ts` (the heartbeat's
  renew call), `apps/api/src/computers/computer-control.ts` (`computerScreenContext` reads a screen slot's lease
  only). `planLeaseSlot` and `backgroundYieldsSlot` are unchanged and still decide the screen slots.
- **Env (all three compose files):** `COMPUTER_COMMAND_SLOTS` = runs of one agent that may use its computer at once.
  Default 5 (four helpers, `MAX_PARALLEL_SUBAGENTS`, and the agent's own run), at most 16; `1`, `0` or `off` = one
  run at a time, exactly as before. **Migration:** none (`slot` has no range constraint). **Prompt:** none.
- **Host computer bundle: NOT changed** (nothing under `computers/host`, `computer-support.ts` or the desktop
  provider). api, worker and supervisor take it with the app image.
- **Logs:** `computer.requested` gains `lease.slot` (>= 100 = command slot); `computer.screen_slot_taken`
  (`lease.slot`, `lease.waited_ms`) when a run changes its command slot for a screen slot.
- **Tests:** `core/src/runs/agent-concurrency.test.ts` ("command slots (fork 1.40)", 14),
  `computers/command-slots.test.ts` (28: tool table, setting, first need, change of slot shared by calls of one
  step, heartbeat during the change), `computers/command-slots.postgres.test.ts` (7, real
  `waitForRunComputerLease`: five runs' 600 ms commands overlap and end in under 1 s where the setting 1 runs three
  300 ms commands one after another in 5.9 s; one more run waits for a freed slot; the screen stays one at a time
  while commands run beside it and the change of slot; one writer per conversation; reset refused; person's turn),
  journey `13g-3` (real executor: two helpers' commands are in flight together and hold slots 100 and 101; the
  scripted runtime gained the helper phrase "run the shell command …"). Mutations caught: the setting at 1 and the
  need forced to "screen" fail `13g-3`; the screen need ignored fails 2 core cases; the not-a-run refusal removed
  fails its postgres case.
- **Live check:** a throwaway agent asked for six pieces "each by its own separate worker", each `sleep 25` then a
  file: the six `agent.tool.completed tool=shell` lines of the first wave carry `tool.duration_ms` near 25 000 and
  end within a few seconds of each other; `select slot, "runId", "expiresAt" > now() from computer_execution_leases
  where "botId" = …` shows slots 100 and up while they work; `computer.requested` lines carry `lease.slot`.
  Then one agent run that calls `computer_observe` while a helper of it runs a long command: it does not wait for
  the helper. Kill switch: `COMPUTER_COMMAND_SLOTS=1` in `.env` + recreate api and worker.
- **Not covered / risks:** a dedicated computer (one row per bot, `acquireDedicatedScreenLeaseFence`) stays one run
  at a time. A command that itself drives the display (`xdotool`, a GUI program) is not held back by the screen
  lease; it was not before either across bots. The host runner refuses a request when 16 are in flight on the whole
  computer; with many agents each at five that bound is nearer than it was. Two runs of one agent that write the
  same file race like two people would.
- **Conflicts:** upstream edits around the lease plan in `acquireComputerExecutionLease` and the `lazyRunComputer`
  callback in `prepareRunComputer`; an upstream test that reads the run's lease by slot 0 after a `shell` call needs
  the screen first or `COMPUTER_COMMAND_SLOTS=1`.
### 1.41 Old notifications do not come back (`NOTIFY_REPEAT_GUARD`) (owner report 2026-11-28, Android 1.0.20/1.0.22)
- **Report:** "I get old obsolete notifications again and again" (no detail yet). Evidence and every path checked:
  stack report `WORKER-N-notifications-1128.md`.
- **Causes (code, reproduced by unit tests on `main`):**
  1. *Server, unattended repeats:* a routine (or webhook, agent request, continuation) that reports the same thing
     again pushed it again. 27 Nov 03:00-18:00 UTC a 30-minute status routine (since ended) posted "Status 22:30 …
     Nothing has changed since 22:00 …" 30 times, each a push; reminders "the designs are still waiting on your pick"
     repeat the same way.
  2. *Android poller, page trim:* `PollCompletions.prepare` ended with `seen.retainAll(recent ids)`, so a run that left
     the 20-chat recent page and came back (a newer run in its chat deleted, more than 20 chats and back) was posted
     again with its old reply.
  3. *Android poller, restart:* the service stops whenever nothing works and starts on every app start, send, thread
     change; a new service seeded from that trimmed set and posted every chat's latest reply that finished while it
     was off, which the push had already shown (often while the app was open: the poller does not check foreground),
     and alerted every open wait again (`alertedAttention` lived in memory only).
  4. *Push:* a retried or redelivered push of one notice was shown again.
- **Now (server, `notifications/repeat-notice.ts`, seam `deliverChatNotice` in `run-notifications.ts`):** a notice of an
  unattended run (trigger not user/follow_up/call_end/talk/reaction/resume/created) is not pushed or alerted when the
  last notice of the same kind to the same person in the same chat said the same thing in the last 12 h; times,
  dates and day names do not count as a change, any other word or number does. The message still lands in the chat
  and marks it unread. Ledger is per process (a restart can let one repeat through, never loses one); a failed
  delivery is forgotten so the next one goes out. `notifyRun` stamps `message.trigger` (adapter-kit
  `NotificationMessage.trigger`, log/guard only, never pushed).
- **Now (push payload, `expo-push.ts`):** `data.noticeKey` = `completion:<runId>` or `<kind>:message:<messageId>`, the same
  on every send of one notice; devices fall back to `deliveryId`.
- **Now (Android, needs a new APK):** `NotificationPolling.kt`: seen ids persisted in order, bounded 1000, never trimmed;
  per-chat completion watermark (API `updatedAt` = completedAt) persisted; work finished before this poller started is
  left to the push (2 min clock grace); waits alert once per `runId:status:updatedAt`, persisted. `SenderPush` records the
  run id of every completion push (the poller never posts it) and drops a second push with the same key. Old
  `seen_runs` set is read once for the upgrade.
- **Env (default on, all three compose files):** `NOTIFY_REPEAT_GUARD=0` pushes every repeat again (upstream).
  The device changes and the logging have no switch.
- **Logs:** api/worker `notification.sent` (kind, key, collapse id = thread, devices, accepted, failed, run, trigger, bot,
  thread, message, user; never text), `notification.suppressed` (reason `repeat`), `notification.receipt` (status, error,
  device digest). Phone: `adb logcat -s RakazoNotifications` = poller start, history load, every `post run=… reason=
  new_completion|attention`, every `skip run=… reason=seen|older_than_chat|before_poller|push_delivered|already_showing|
  muted|wait_before_poller`, every `push kind=… run=… key=… decision=post|drop|expo|drop_repeat`.
- **Tests:** `notifications/repeat-notice.fork.test.ts` (the 27 Nov status series, person-started replies always,
  switch off, failed send), `notifications/expo-push-notice.fork.test.ts` (key, log without text, receipt log),
  `expo-push.test.ts` (one assertion now ignores the send line), Kotlin `NotificationPollingTest` (+10: >20 chats and
  back, deleted newer run, removed chat, restart with persisted state, pushed run, old failure, bounds, waits across
  restarts, push keys, time parsing) and `SenderPushTest` (+1). Kotlin tests run without Gradle: see the report.
- **Live check:** `docker logs rakazo-api-1 2>&1 | grep -c notification.sent` grows with pushes;
  `grep notification.suppressed` shows a routine's repeat held back; on the phone (new APK) `adb logcat -s
  RakazoNotifications` names the reason of every post.
- **Conflicts:** upstream changing `deliverChatNotice`, `expoPushData`/`deliver`, `PollCompletions` or the service's
  history keys; re-apply on its shape.

### 1.42 A new message never aborts work unless it overrides that task; new tasks run beside it (`MESSAGE_ROUTING`, `CHAT_CONCURRENT_TASKS`, `RUN_TRANSIENT_RETRY`) (owner requirement 2026-11-28)
- **Requirement (owner's words, condensed):** a new message must not abort the previous task unless it overrides
  that task; otherwise it is an addition to it (queued for that task) or a whole new task (worked concurrently);
  proper retry and error handling. **Binding correction:** the routing understands meaning, so a model judge is
  the primary decider; keyword lists never route; low confidence, timeout or error = ADDITION to the most recent
  task; an override is destructive only when it is clearly a replacement.
- **Before (diagnosis, stack report `WORKER-R-routing-1128.md` phase 1):** every message into a busy chat became
  steering of the one working run (`thread-target.ts`), read after the in-flight tool; a message while the run
  waited on a question RETIRED the question and cancelled the run when it was not the answer
  (`retireWaitingQuestionInTransaction`; 2 such cancellations in 7 days, one a 9 h delegated run = 1.39); a second
  task could only wait behind the first (steering, or a `follow_up` after it, avg 36 s, max 191 s); only a bare
  stop word stopped anything.
- **Routing (items 1-3, `apps/api/src/threads/message-routing.ts`, pure rules `core/src/runs/message-routing.ts`):**
  for a person's message into his OWN bot chat while his runs are in flight (not a call turn, not a bare stop, not
  `leaveCards`, no routine started by the send; group chats and other people's runs keep the old path):
  certainties skip the model (a reply to the open question's card; one of its options typed back, both =
  ANSWER). Everything else is saved as steering of the most recent task with `steering_messages.routeHeldUntil`
  = now + timeout + 2 s (`claimSteering` skips held rows), nothing is retired, and after the commit
  (`scheduleMessageRoute`, not awaited by the send) the judge is asked with the message, every task in flight
  (key T1.., state, title, request, latest progress line, open question + options) and the last 8 turns. Output:
  intent, task, confidence, `override_kind` (redirect|replace), `adds_requirement`, one-line reason. The route is
  applied in one transaction under the thread lock:
  - **addition:** hold lifted (the run reads it at its next model turn); when it adds work, an open-work item is
    recorded for the chat (1.33, `MESSAGE_ROUTING_OPEN_ITEM`), so a run that ends first is continued for it; a talk
    run answers beside a busy run as before (now created by the router); a takeover waiting task is released as
    a typed message did.
  - **override / redirect** (criteria, style, length, format change; the goal stands): steered at once like an
    addition, nothing stopped; a task waiting on a question takes it as the answer and resumes.
  - **override / replace** (another subject/target/period, cancelled, the work is unwanted) only with confidence
    >= `MESSAGE_ROUTING_REPLACE_MIN_CONFIDENCE` (0.85; below = redirect): the task is stopped through the
    supersede machinery of 1.20 (`cancelReplacedRequest` + `finishReplacedRequest` tear-down; a waiting question is
    retired with the message), a system line says `Stopped "<title>" for your new instruction; working on that
    now.`, and a `user` run (`clientNonce route:<message id>`) starts with a prompt that names the stopped task and
    its request, then the message. A stopped `bot_message` request keeps its 1.39 notice to the asker.
  - **answer:** the waiting question is answered with the message (strict card id) and its run resumes.
  - **new task:** see item 4. A task that ended while the judge thought turns an override/answer into a new task;
    a row already claimed (hold ran out) stays an addition (basis `late`).
  Overrides need confidence >= 0.7 (`MESSAGE_ROUTING_OVERRIDE_MIN_CONFIDENCE`), anything >= 0.6
  (`MESSAGE_ROUTING_MIN_CONFIDENCE`). Judge = `MESSAGE_ROUTING_JUDGE_MODEL`/`_URL`/`_API_KEY`, default the memory
  ledger's endpoint (1.10, bee: `glm/glm-5.3-flash` on omni), `MESSAGE_ROUTING_JUDGE_TIMEOUT_MS` 8000, no retries,
  never throws. Hand-rolled transaction doubles (unit tests) skip routing, as the admission gate does.
- **Eval (`adapters/src/runs/routing/eval/`, 75 messages in 10 chat contexts, 20 held out of the prompt's
  examples, EN + BN):** `npx tsx packages/adapters/src/runs/routing/eval/routing-eval.ts` with the judge env.
  glm-5.3-flash on bee: 73/75 (override 28/28, addition 19/20, answer 7/7, new task 11/11, ambiguous 8/9, held-out
  20/20), **0 dangerous** (work stopped on a non-override, or an override routed as a new task), 1 mild (a
  preference steered as a redirect), latency p50 3.1 s, p90 5.1 s, max 8.0 s; first run before the redirect/replace
  split had 1 dangerous ("cheaper is better…" read as an override at 0.78).
- **New tasks side by side (item 4):** the route creates the run with `runs.chatTask = true` when other work of the
  agent is in flight in the chat. `admissionHold` (`run-lifecycle.ts`) holds a chat task while the chat already has
  `CHAT_CONCURRENT_TASKS_MAX` (3) tasks working or an older chat task waits (`chatTaskBlock`,
  `routing/chat-task-gate.ts`; log `run.chat_task_held`); the person is told `Queued as task N in line: …` (log
  `run.chat_task_queued`). `acquireComputerExecutionLease`'s one-writer rule no longer blocks two runs of DIFFERENT
  tasks when one of them is a chat task (`separateChatTasks`); the screen stays one run per screen slot (1.2/1.40),
  one task stays one writer, voice turns keep steering. While a chat task is in flight, every bot message of a
  task's run quotes the person's message that started that task (`replyToMessageId` + live `replyPreview`,
  `chatTaskReplyTag` in `persistMessageInTransaction`). A chat task's model session has its own suffix
  (`task:<taskId>`). Steering stays task-bound (routed rows carry the run id). `claimWaitsForChat` (routines,
  `bot_message`) is unchanged: deliveries still wait for the chat. `CHAT_CONCURRENT_TASKS=0`: a new task is
  created as a plain run and waits like before; the writer guard is exact upstream.
- **Transient retry (item 5, `routing/transient-retry.ts`, seam `run-model-turn.ts` before `failRun`):** a turn that
  fails with `TransientModelError` or a provider status 429/408/425/5xx (or timeout/overloaded/connection text),
  after pi's own stream retries, is requeued (`requeueInterruptedRun`, checkpoint flushed, like a database outage)
  after `RUN_TRANSIENT_RETRY_BASE_MS`·2^(n-1) (5 s, cap `RUN_TRANSIENT_RETRY_MAX_MS` 120 s, half to all at random),
  counted in `runs.transientRetries`, at most `RUN_TRANSIENT_RETRY_MAX` (3). Account, output, 4xx errors fail once as
  before (one-line reason). After the last repeat it fails normally (`run.transient_retry_exhausted`); a failed run
  is never continued (1.33 follows completed runs only). Logs `run.transient_retry` (attempt, wait_ms, reason).
- **Task awareness (item 6; since 1.43 `routing/chat-progress.ts` `chatProgressPromptLine`, which keeps this
  line when `CHAT_PROGRESS_SNAPSHOT=0`; seam `run-assembly-context.ts`):** with other tasks in
  flight the skills line carries "Tasks in this chat: this run serves the task "<title>". Other tasks are in flight
  here, each handled by its own run: …". Absent with one task, so the prompt-surface snapshot is unchanged.
- **Stop audit (item 7):** `runLeaseLost` logs `run.stopped` once when it sees its run cancelled
  (`runs/turn/run-stopped.ts`); a tool completion of a stopped run (registry, or one status read for a failed call)
  gets `tool.error_class: stopped` (new class) instead of `unknown`.
- **Also on this branch (live test 1128d findings):** (a) open-work promise false positive: only the last three
  closing sentences can promise, an opening sentence narrating the work in the present ("I understood you want…,
  and I'm writing it") never does, and a promise in a reply that already carries > 280 characters of other text is
  `unclear` (judge) instead of `promise`; the judge is told that narrating work contained in the message is not a
  promise (`core/src/runs/open-work.ts`, journey 14h). (b) skill auto-load: the task digest fetch was already
  single-flight per text hash (`taskVector`); the 1128d timeout was the first request itself taking > 700 ms, so a
  helper's brief is now embedded when the helper is created (`startBackgroundHelper` → `warmTaskVector`), giving
  the shared request a head start; test: four helpers with one brief → one request, all `early`.
- **Env (all three compose files):** `MESSAGE_ROUTING`, `MESSAGE_ROUTING_JUDGE`, `MESSAGE_ROUTING_JUDGE_TIMEOUT_MS`,
  `MESSAGE_ROUTING_JUDGE_MODEL`, `MESSAGE_ROUTING_JUDGE_URL`, `MESSAGE_ROUTING_JUDGE_API_KEY`,
  `MESSAGE_ROUTING_MIN_CONFIDENCE`, `MESSAGE_ROUTING_OVERRIDE_MIN_CONFIDENCE`, `MESSAGE_ROUTING_REPLACE_MIN_CONFIDENCE`,
  `MESSAGE_ROUTING_OPEN_ITEM`, `CHAT_CONCURRENT_TASKS`, `CHAT_CONCURRENT_TASKS_MAX`, `RUN_TRANSIENT_RETRY`,
  `RUN_TRANSIENT_RETRY_MAX`, `RUN_TRANSIENT_RETRY_BASE_MS`, `RUN_TRANSIENT_RETRY_MAX_MS`. Kill switches:
  `MESSAGE_ROUTING=0` (old steering/retire path exactly), `MESSAGE_ROUTING_JUDGE=0` (every uncertain message is an
  addition), `CHAT_CONCURRENT_TASKS=0`, `RUN_TRANSIENT_RETRY=0`.
- **Migration:** `20270131090000_message_routing` (`runs.chatTask` bool default false, `runs.transientRetries` int
  default 0, `steering_messages.routeHeldUntil` timestamp; additive, idempotent, no new table; rollback = previous
  image, columns ignored).
- **Logs:** `message.routed` (intent, action, basis, confidence, reason, target/default/started/stopped run ids,
  queued position, judge model and ms, total ms; never message text), `message.route_failed`,
  `message.route_judge_unavailable`, `run.chat_task_held`, `run.chat_task_queued`, `run.transient_retry`,
  `run.transient_retry_exhausted`, `run.stopped`.
- **Seams in upstream files:** `apps/api/src/threads/thread-target.ts` (route before the waiting-question loop,
  certain answer strict by card id, no retire while routing, schedule after commit, `createTalkRunBeside`
  exported), `packages/db/src/threads/thread-steering.ts` (hold filter), `thread-ask.ts` (+`pendingQuestionOf`),
  `computer-lifecycle.ts` (writer rule), `run-lifecycle.ts` (`admissionHold` branch), `run-messages.ts` (tag),
  `run-model-turn.ts` (session suffix, retry call), `run-assembly-context.ts`, `run-turn.ts`,
  `tool-completion-audit.ts`, `tool-error-class.ts`, `scripted-runtime.ts` (journey phrases), `schema.prisma`,
  `background-helpers.ts`, `core/src/runs/open-work.ts`.
- **Tests:** `core/src/runs/message-routing.test.ts` (15), `routing/transient-retry.test.ts` (14),
  `open-work.test.ts` (+8, the live wording and variants), `autoload.test.ts` (+1), journeys `14a`-`14h` through the
  real executor with a fake judge endpoint (addition during a tool-using run; replace vs redirect; a new task
  concurrent with a working one, both finish, replies quote; unrelated message vs answer on a waiting question;
  over capacity queued with its place told; low-confidence override = addition; transient 429 retried and a
  permanent error failing once; a narrated complete answer not continued).
- **Live check (after deploy):** throwaway agent; "work for a while: list the files 5 times with 20 s pauses"; then
  (1) "also count them" → `message.routed intent=addition`, run not cancelled, a scratchpad item; (2) "what's 2+2?"
  → `intent=new_task`, a second `user` run with `"chatTask"=true` that finishes while the first works, its reply
  quoting the question; (3) "never mind, stop that" → `intent=override action=replace`, first run `cancelled`, one
  "Stopped" line; (4) ask it to ask a question, then type something unrelated → the question stays
  (`waiting_input`), a new run answers; then the answer resumes it.
- **Not covered / risks:** group chats keep the old path (routing is per bot chat). The judge adds its latency
  (p50 ~3 s) before a running task can read an addition (bounded by the timeout + 2 s). With
  `bots.concurrency` 1 two tasks share one screen slot: a second task that needs the screen waits for it
  (commands/files run side by side, 1.40). Open-work wakers count every run in the chat, so a continuation of one
  task waits while another task works. A reply-to of a task's message pins the task but the intent is still judged.
- **Conflicts:** `thread-target.ts` (upstream rewrites the send often: keep the route block before the
  waiting-question loop and the schedule after the commit), `claimSteering` where-clause, the writer rule in
  `acquireComputerExecutionLease`, `admissionHold`, `persistMessageInTransaction`.

### 1.43 Routing follow-ups: one run and one acknowledgement per addition, side replies know the progress, a fast judge on long chats (live test 1128e findings 1-3)
- **Found live (stack `LIVE-TEST-1128e.md`, image `main-1128e`):** (1) an addition ("also include a summary file at
  the end") was kept as a 1.42 open item; the job run took the message, wrote the summary and said "Done", but never
  ticked an item it had not written, so the open-work rule (1.33) started a `follow_up` run that only said "the job is
  done" again; the same addition got two acknowledgements (the talk run beside the job, then the job run, told by
  `midTaskMessagePrompt` to "answer briefly with message_user"). (2) A talk run said "haven't finished any yet" while
  3 parts were written (it had no view of the work), and a resumed run repeated "A leap year has 366 days" that a
  concurrent task had already answered (the 1.42 line lists tasks in flight only, so a finished task's answer was
  invisible). (3) In the owner's real chat 2 of 3 routed messages hit the 8 s judge timeout (addition fallback).
- **F1, the routed item is closed by the run that did it (`run-open-work.ts` `closeAddressedRoutedItems`, called by
  `followOpenWork` before the items are counted; `MESSAGE_ROUTING_ITEM_CLOSE`):** the item routing writes
  (`applyRoute`) carries `[routed message=<id> steering=<id>]` (core `routedItemNotes` / `routedItemOf`). When a run
  completes, each open routed item whose steering row this run claimed (its `run.steering.claimed` event) is closed
  (`done`, the note says why) when the run took at least one step (`agent.tool.called`) after the claim and its reply
  does not promise more work (`declaresFurtherWork`); a run that took it but did no step after it is put to the
  open-work judge's model with its final reply (`judgeRoutedItemSettled`, `ROUTED_ITEM_JUDGE_INSTRUCTIONS`): only
  `settled` closes, `open` or unknown keep it (an addition is never dropped on a guess). An item no run took is left
  for the run that takes it. Logs `run.routed_item_closed` (basis `steps_after_claim` | `judge`), `run.routed_item_judged`.
- **F1, one acknowledgement (`thread-steering.ts` `claimSteering`, `run-turn-images.ts`, `pi-runtime.ts`,
  `run-replies.prompt.ts`; `MESSAGE_ROUTING_SINGLE_ACK`):** a claimed message a talk run already answered (a `talk`
  run with that `sourceMessageId`) is handed over with `answeredBeside`, and the run is told "The person was already
  answered about this message while you worked: do not acknowledge it again or message them about it. ..." instead
  of "answer briefly with message_user". The second ack came from that instruction; the third (the follow_up's
  "done") is the item above.
- **F2, progress snapshot (`routing/chat-progress.ts` `chatProgressPromptLine`, replaces 1.42's `chatTasksPromptLine`;
  `CHAT_PROGRESS_SNAPSHOT`, `CHAT_PROGRESS_SNAPSHOT_MAX_BYTES` 2000):** every run's prompt (talk runs included, which
  had nothing) gets, when its chat has other work: each other task in flight (up to 4) with title, state, steps
  started / finished (`agent.tool.called` / `agent.tool.completed`), the files its steps wrote, and its latest
  progress line (newest non-activity `thread.progress`, else its newest message); and the answers other runs of the
  agent gave in this chat since this run's task began (asked -> answered, up to 4), with "do not answer them again or
  repeat them". Whole lines within the byte budget, "(N more left out)". A run alone in its chat gets nothing (prompt
  unchanged). The files: `agent.tool.called` now carries `wrote` (sealed like the payload; a file tool's path, or a
  shell command's `>` / `>>` / `tee` targets, at most 3, secrets redacted; `stepWrites`).
- **F3, judge speed (core `routingJudgeInput`, `routing/routing-judge.ts`, `apps/api/src/threads/message-routing.ts`):**
  measured: the 1.42 input was already field-capped (8 turns x 300 chars, request 600, progress 300; a long chat is
  about 3.8 KB, and each of the owner's 3 messages had 1 task), and the latency is the reasoning model's thinking
  (glm-5.3-flash spent about twice the tokens on the long input: ~330 vs ~140 completion tokens). Changes:
  (a) bounded input: the newest `JUDGE_RECENT_TURNS` (6) turns x 240 chars, request 500, progress 240, total
  `MESSAGE_ROUTING_JUDGE_MAX_INPUT_BYTES` (3000; the oldest turns go first, then requests shrink to 200);
  (b) `ROUTING_JUDGE_BRIEF` appended to the instructions ("Decide fast: think in at most three short sentences, then
  answer."; `MESSAGE_ROUTING_JUDGE_BRIEF`), which halves the thinking; (c) early start: the judge's input is built
  inside the send from the tasks it already loaded (`HeldRoute.early`) and the call starts the moment the send
  commits, before the router's own reads; the router uses it when the tasks are unchanged (`routeTasksFingerprint`),
  else asks again (`route.judge_early` used | stale | off; `MESSAGE_ROUTING_JUDGE_EARLY`); (d) hedged call: unanswered
  after `MESSAGE_ROUTING_JUDGE_HEDGE_MS` (4000; 0 = off) a second call starts beside it, its body one newline longer
  because the omni endpoint folds byte-identical in-flight requests into one (seen: same response id); the first
  readable answer wins, the other is aborted (`route.judge_hedged`). Logs add `route.judge_input_bytes`.
- **Eval (75 messages, real endpoint, `--fresh` request id so the endpoint's cache cannot answer):** before (1.42)
  72/75, dangerous 0, p50 3.1 s / p90 5.2 s / max 8.0 s, 3 timeouts; after 73/75 (override 28/28, addition 18/20,
  answer 7/7, new task 11/11, ambiguous 9/9, held-out 20/20), **dangerous 0**, p50 2.4 s / p90 3.9 s / max 7.4 s,
  0 timeouts (1 low-confidence fallback). Long-chat replay (owner-chat shaped: one 2954-char helper-result task, 8 long
  turns; 18 calls a side, interleaved): before 3.8 KB, p50 4.0 s / p90 5.5 s / max 6.5 s; after 2.6 KB, p50 2.4 s /
  p90 4.3 s / max 4.4 s.
- **Env (all three compose files):** `MESSAGE_ROUTING_ITEM_CLOSE`, `MESSAGE_ROUTING_SINGLE_ACK`,
  `MESSAGE_ROUTING_JUDGE_HEDGE_MS`, `MESSAGE_ROUTING_JUDGE_MAX_INPUT_BYTES`, `MESSAGE_ROUTING_JUDGE_EARLY`,
  `MESSAGE_ROUTING_JUDGE_BRIEF`, `CHAT_PROGRESS_SNAPSHOT`, `CHAT_PROGRESS_SNAPSHOT_MAX_BYTES`. All on by default; each
  `=0` restores the 1.42 behaviour of that piece. No migration.
- **Tests:** journey `14i` (the live T1 sequence through the executor: the scripted run "... and take messages"
  claims the addition mid-work and steps; the item is closed, no `open-work:` run, judged once);
  `run-open-work.postgres` (+4: the live sequence closes without the judge; judge settled / open / unknown; never
  claimed, or promised, stays open; switch off); `steering-replay.postgres` (+1, `answeredBeside`);
  `chat-progress.postgres` (3: a talk run sees 3 parts written, 4 steps, the files and the latest line = live T2; a
  resumed run is told the leap-year answer = live T5; the budget); `chat-progress.test.ts` (`stepWrites`);
  `routing-judge.test.ts` (hedge wins, not byte-identical, no hedge when fast, hedge off = timeout, brief line,
  defaults); `message-routing.test.ts` (+2: long-chat bound, item marker); `user-progress.test.ts` (+1) and
  `pi-runtime-tool-dispatch.test.ts` (+1, no second ack). Mutation proofs: stack report
  `WORKER-RF-routing-followups-1128.md`.
- **Seams in upstream files:** `thread-steering.ts` (`claimSteering` result), adapter-kit `AgentSteeringMessage`,
  `pi-runtime.ts` (one argument), `run-replies.prompt.ts`, `run-turn-tools.ts` (`wrote` on the step event),
  `run-turn-images.ts`, `run-assembly-context.ts`, `thread-target.ts` (route scheduled before `notify`),
  `scripted-runtime.ts` (journey phrase "take messages").
- **Live check (after deploy):** (1) an addition during a tool job -> `message.routed intent=addition`, then
  `run.routed_item_closed basis=steps_after_claim` at the job's end and no `run.open_work_continued`; one talk-run ack,
  no "Got it" from the job. (2) While a job writes parts, ask "how far along are you?" -> the talk reply names the
  parts written. (3) `message.routed` lines carry `route.judge_early=used` and `route.judge_input_bytes` <= 3000;
  watch `route.judge_ms` on the owner's chats and `route.judge_hedged`.
- **Risks:** the brief line trades thinking for speed (the eval held; real sealed wording is unmeasured); a hedge
  costs one extra small call on slow messages; `wrote` is what a step's arguments name (a script that writes files
  without naming them shows none); the snapshot adds a few reads per turn prompt in a chat with other work.

#### 1.43b Resume and progress follow-ups (live test 1128f R2, R4; branch `fix/resume-progress-1128`)
- **Found live (stack `LIVE-TEST-1128f.md`, image `main-1128f`):** (R2b) a run paused on `ask_user` resumed after a
  concurrent chat task had answered "how many days does a leap year have?", and its reply opened with "A leap year has
  366 days" again; (R2a) a side reply said "four of six parts are written" while part 4 was still being written;
  (R4) after the last `helper_result` the agent's final report got `run.open_work_continued basis=promise` and a
  `follow_up` ran only to report again (1128d had the same class).
- **P1, a resumed turn is told what the chat did meanwhile (adapter-kit `AgentRunRequest.chatProgress`, routing
  `chatProgressReader` / `chatProgressUpdate`, `run-model-turn.ts`, `pi-runtime.ts`):** cause: a paused run resumes
  from its turn checkpoint (`turn-checkpoint.ts`) and keeps the system prompt saved with it, built before the pause,
  so the 1.43 snapshot (`chatProgressPromptLine`, assembled only into the instructions) never reached the resumed
  turn; the restored transcript also ended on the other task's question, because its answer (a trailing reply of this
  bot) is dropped before Pi continues. Fix: the executor passes `chatProgress(when)`, which reads the snapshot fresh;
  Pi adds the result as a tagged user message (`<chat_progress>` … "While this task waited, the chat moved on …
  Anything listed as already answered was answered while you waited: do not answer it again or repeat it") right
  before it continues a restored turn (ask_user, approval, takeover, secret: every checkpoint resume), and after
  claimed steering when the state changed since the run was last told (compared with the instructions' line and the
  last block). A run alone in its chat gets nothing. Off with `CHAT_PROGRESS_SNAPSHOT=0` (no reader at all).
- **P2, only finished files count (`chat-progress.ts` `runFacts`):** cause: `wrote` is taken from a step's arguments at
  `agent.tool.called`, so the in-flight step's file was listed as written. Fix: a file counts when its step's
  `agent.tool.completed` (same `executionId`) did not fail or pause: "files written so far: … (3 done)"; steps
  started and not finished: "1 being written now (not done yet): zzb/part-4.txt"; failed or paused steps: nowhere.
- **P3, a result report is not a promise (core `open-work.ts` `RESULT_REPORT_TRIGGERS`, `resultReportPromise`,
  `declaresFurtherWork(reply, { resultReport })`; `run-open-work.ts` `followOpenWork`):** cause: the reply of the last
  `helper_result` run restated the finished work in the present ("I'm now writing the final summary: all six files
  …"), which the present-progressive promise patterns read as a promise (the reply text is sealed; the wording class
  is reproduced in the tests). Fix: for `helper_result`, `job_result` and `cloud_agent` runs only a LAST sentence that
  promises more work in the first person (future tense, "I'm continuing with / moving on to …") is a promise; any
  other promising or future wording is `unclear` and goes to the existing judge (`OPEN_WORK_JUDGE_INSTRUCTIONS` gains
  one line: a report of results that restates their work is finished work), whose failure default is none.
- **P1 log (live test 1129a N1; `chatProgressReader`, `chatProgressCounts`):** the reader logs
  `run.chat_progress_sent` for every block it hands to a turn (`chat_progress.when` resume|steering, `.bytes`,
  `.tasks` = other tasks listed, `.answers` = answers listed as already given; `run.id`, `thread.id`, `bot.id`;
  never the text) and `run.chat_progress_none` for a resume that got no block (`chat_progress.why`
  `nothing_else_in_chat` | `unreadable`). Nothing is logged for steering with an unchanged state or with the
  snapshot off. The line is written where the block is returned to the runtime; Pi appends it to the turn in the
  next statement (`pi-runtime.ts`, unchanged).
- **P3 log and bound (live test 1129a N3; `run-open-work.ts` `judgeWithinBound`, `OPEN_WORK_JUDGE_GRACE_MS`):** every
  time the open-work judge is asked (any trigger), `followOpenWork` logs `run.open_work_judged` with
  `open_work.verdict` (promise|none), `open_work.judge_ms`, `open_work.judge_outcome` (answered|timeout|failed),
  `open_work.judge_timeout_ms` and the run/bot/thread ids; never the reply. A bound already existed (the model call's
  own timeout and budget = `OPEN_WORK_JUDGE_TIMEOUT_MS`, 12000, 500..60000, in the three compose anchors since 1.33);
  on top of it the call is now raced against a wall clock of that timeout + 1 s, so a client that ignores the abort,
  a body that never ends or a judge that throws ends as "none" (not a promise, nothing started). No new env key: a
  finished run can wait for the judge at most `OPEN_WORK_JUDGE_TIMEOUT_MS` + 1 s; lower the key to shorten that.
- **Env:** none new. `CHAT_PROGRESS_SNAPSHOT=0` also turns P1 off. No migration.
- **Tests:** `testkit/src/runtime/resume-progress.postgres.test.ts` (the live R2b sequence through the real executor,
  the Pi runtime, its saved turn and the routing judge fixture: ask_user -> a routed side task answers -> answer ->
  resume; the fixture model repeats the answer unless its turn says it was given; asserts on the stored reply and the
  block); `chat-progress.postgres` (+2: T2 with part 4 in flight = live R2a; failed/paused steps; reader: fresh on
  resume, nothing after unchanged steering, off); `pi-runtime-tool-dispatch.test.ts` (+1, block after steering, none
  when unchanged); `open-work.test.ts` (+2) and `run-open-work.postgres` (+1: a helper_result final report restating
  the work asks the judge and starts nothing; a closing "I'll write part 6 once …" still continues). Mutation proofs:
  stack report `WORKER-RP-resume-progress-1128.md`.
- **Seams in upstream files:** adapter-kit `types.ts` (one optional field), `pi-runtime.ts` (two inserts: restored
  branch before `agent.continue()`, `prepareNextTurnWithContext` after steering), `run-model-turn.ts` (one field),
  `run-assembly-context.ts` (the 1.43 line kept apart).
- **Live check (after deploy):** (1) a run asks with ask_user; meanwhile ask an unrelated question (routed
  `new_task`, answered); answer the card -> the resumed reply does not repeat the side answer. (2) While a job writes
  parts with a `sleep` before each write, ask "how many parts are done?" -> the count equals the files on disk, the
  part in flight named apart. (3) A 6-helper queue ends with no `run.open_work_continued basis=promise` after the last
  `helper_result` (an `open_work.promise` judged `none` is fine).
- **Risks:** the block adds one user message to a resumed turn in a chat with other work (and after steering when the
  state changed), costing the snapshot's reads; a result report whose last sentence genuinely promises work still
  continues, and an unclear one now costs one judge call (default none, so a real but vague promise in a result run
  is not continued).

### 1.44 The owner's knowledge vault is every agent's second brain (`KNOWLEDGE_VAULT_PATH`) (owner decision 2026-11-28)
- **Purpose:** the owner's Obsidian vault (a folder of markdown notes, also written by his Hermes assistant) is a
  tool for the agents of the configured Spaces: search by meaning with sources, read, safe create/append, import a
  document; a semantic index in Rakazo's own Postgres (pgvector) with the deployment's local embeddings (the memory
  ledger's `MEMORY_EMBEDDINGS_URL`, bge-m3, 1024 dims); a Space-pinned skill so agents use it; a read-only page.
- **Item 1, mount:** api + worker get `${KNOWLEDGE_VAULT_HOST_PATH:-knowledge-vault}:/knowledge-vault` (an empty
  named volume when the host folder is not set) in the three compose files; the app reads `KNOWLEDGE_VAULT_PATH`
  (empty = everything off). The host computer runner needs nothing (the tools run in api/worker). Files: the app
  runs as uid 1000 (`node`); the stack adds `group_add: ["<owner gid>"]` and the code writes notes 0664 and folders
  02775 with the vault root's group (owner may chgrp to a group he is in), so the owner keeps editing them.
- **Item 2, index:** migration `20270201090000_knowledge_vault` (raw SQL, no Prisma models; `CREATE EXTENSION IF
  NOT EXISTS vector, pg_trgm`): `knowledge_notes` (spaceId, path unique per Space, title, tags, links, headings,
  size, mtime, contentHash, chunkCount, missingEmbeddings, error, `embedding vector(1024)` + `embeddingHash` = the
  note as a whole, indexedAt), `knowledge_chunks` (noteId FK cascade,
  title, heading path, text, contentHash, `embedding vector(1024)` + HNSW cosine, english `fts` GIN, trigram on
  title+heading), `knowledge_index_state` (one per Space: pass lease, last pass time/ms/counts, lastError); RLS
  tenant-by-`spaceId` + system bypass, all three in `ROW_SECURITY_MODELS`. Indexer (`knowledge-vault/indexer.ts`,
  started in `apps/worker/src/index.ts` after the reconciler, stopped before it): a pass 5 s after start, then
  every `KNOWLEDGE_VAULT_INDEX_INTERVAL_MS` (60 s), never overlapping; per Space a lease row (one pass at a time
  across processes); a note is read only when size/mtime changed, re-chunked only when its sha256 changed; chunks
  by markdown heading path, cut at `KNOWLEDGE_VAULT_CHUNK_CHARS` (1500) by paragraph/line; a chunk whose text is
  unchanged keeps its vector (looked up by chunk hash, also across Spaces); new vectors through the memory
  ledger's embedder with `KNOWLEDGE_VAULT_EMBED_TIMEOUT_MS` (15 s), `KNOWLEDGE_VAULT_EMBED_RETRIES` (2, 0.5/1 s
  pause) and at most `KNOWLEDGE_VAULT_INDEX_CONCURRENCY` (2) calls at once; a chunk without a vector is stored
  (keyword-searchable) and retried next pass; each note also gets ONE note-level vector of `noteEmbeddingText`
  (title + the first 800 characters of prose, headings as words, code left out), reused by the hash of that text
  (also across paths and Spaces), fetched through the same retrying embedder; a note without it (service down)
  is indexed and searchable through its sections and words, counts in `knowledge.missing_note_vectors`, and is
  read again every pass until it has one (its section vectors are reused, so that costs one call); deleted notes removed; hidden folders and symlinks never scanned; a
  note over 2 MB or not UTF-8 is listed with its error and read again only when it changes. Log `knowledge.index`
  per Space per pass (`knowledge.files/changed/removed/chunks/embedded/reused/missing_embeddings/errors/
  missing_note_vectors/error_list/ms`); an unreadable vault folder is logged and stored as the Space's `lastError`.
- **Item 3, tools** (`tools/builtin-knowledge.tool-definition.ts`, handlers `runs/tools/run-tools-knowledge.ts`, logic in
  `knowledge-vault/{search,read,write,import}.ts`), all four in `CORE_BUILTIN_TOOL_NAMES` (no `find_tool`), offered only
  when `knowledgeVaultForSpace(run.spaceId)` (`run-assembly-capabilities.ts` -> `selectBuiltinToolsForRun`
  `knowledgeVault`): never in a chat with other people (`messagingChannelRun`), writes not in a `webhook` run nor with
  `KNOWLEDGE_VAULT_WRITE=0` (so no approval card can come from them: approval-exempt, search/read also
  outside-run-safe, all four own-state results that do not taint the run).
  `knowledge_search {query, limit?, folder?}`: the query's bge-m3 vector (waited at most
  `KNOWLEDGE_VAULT_SEARCH_TIMEOUT_MS`, 3 s; then words only, `search: "words"`) -> nearest chunks by cosine (>= 0.45)
  plus english full text (any word) and trigram on title/heading; a section's meaning score = the mean of its
  cosine and its note's note-level cosine (`KNOWLEDGE_NOTE_WEIGHT` 0.5 in `search.ts`, one extra query
  `noteSimilarities` for the candidate notes; a note without a note vector keeps its section's cosine), and a
  section whose blended score falls under 0.45 is no meaning hit (it can still be listed by its words), so one
  long note's many sections cannot outrank a note that is about the question; score = that + up to 0.03 for
  the share of the query's words it holds; a words-only chunk is scored by what it covers (follow-up below), not
  by a constant; one result per note `{path, title, heading, excerpt, score, similarity?, match}` and
  "cite the notes you use by path". `knowledge_read {path, heading?}`: whole note or one section (sub-sections
  included), cut with a note. `knowledge_write {path, content, mode: create|append, title?}`: create = O_EXCL (never
  overwrites), lowercase-hyphen file name, existing folder spelling kept, SCHEMA.md frontmatter added when missing
  (type from the folder), warns under 2 wikilinks, `log.md` entry `## [date] create | title`, line in `index.md` under
  the type's section; append = one O_APPEND write of `## <date> (agent <name>)` + text, then the frontmatter
  `updated:` date swapped in place (same length, no truncation/rename). Refused: `..`, absolute paths outside,
  hidden folders, symlinks out of the vault (read and write), writing through any symlink (O_NOFOLLOW), `raw/`,
  `SCHEMA.md`/`index.md`/`log.md`, non-`.md`. Run secrets are redacted from what is written and read. Writes are
  serialized per file by an in-process lock + a Postgres advisory lock (api and worker); appends from outside
  writers (Hermes) still never lose text (O_APPEND). Notes 0664, folders 02775, chgrp to the vault root's group.
  After a write the note is indexed in the background (not awaited). `knowledge_import {file, title?, folder?}`:
  reads the file through the agent's computer (own folder or `shared/`, 2 MB), markdown split at its main heading
  level, text into ~6000-char parts; `Sources/<slug>/NN-<section>.md` (parent link, previous/next) + parent
  `Sources/<slug>.md` listing them; refuses if either exists. No PDF/Office extractor exists in the repo, so those
  are refused with "convert first (`pdftotext`), then import the .txt". Log `knowledge.tool` (`knowledge.tool`,
  `.method`, `.results`, `.paths` (top 5), `.matches`, `.ms`, `.path`, `.mode`, `.error`). A refused call logs the
  same line (follow-up, live test 1129b N1; `refusedKnowledgeCall`, `VaultPathError.refusal`): `knowledge.tool`,
  `.mode` for a write, and `knowledge.refused` = the class of the refusal (`outside_vault` for `..`, absolute paths
  and symlinks out; `hidden`; `reserved` for `raw/`, SCHEMA/index/log; `exists` for an overwrite; `not_found`;
  `too_large`; `unsupported_type`; `empty`; `invalid_path`; from the handlers `unavailable`, `invalid_arguments`,
  `unreadable_file`, `failed` (+ `.error`, the file system's message)); never the path given, the message or any
  note text. Pi: labels in
  `describeToolActivity`, `knowledge_import` sequential; no `builtinParameters` entry (the declared schema is used).
  Byte cost: +1_940 listed bytes per run in a vault Space (856 read-only), 0 elsewhere (`builtin-tool-bridge.test.ts`
  cap 1_990 / 900 on top of the owner chat's 49_983; the owner-chat cap 50_040 is unchanged).
- **Item 3 follow-up, ranking of word hits (live test 1129b D1; `search.ts` `wordsOnlyScore`, `WORDS_ONLY_FULL`,
  `WORDS_MIN_COVERAGE`, `WEAK_MEANING_MARGIN`; `store.ts` `keywordSearch`):** found live: a words-only chunk scored
  0.44-0.47 from any one shared word ("how", "Starter"), the same band as weak true meaning hits (0.45-0.50), so
  noise sat above or instead of them and an unrelated question still listed notes. Now `keywordSearch` returns per
  chunk its `coverage` = the share of the query's stemmed words it holds, each weighted `ln(1 + N / (0.5 + df))`
  (N chunks in scope, df chunks holding the word; stop words drop out; a word the vault lacks counts in full against
  the chunk; a title/heading close in spelling counts its trigram closeness) and `rarity` = `ln(N/df)/ln(N)` of its
  rarest query word. A words-only chunk scores `0.6 x coverage x (0.5 + 0.5 x rarity)` (an exact rare name ~0.55-0.6,
  first; one common word of a long question a few hundredths) and is not listed beside meaning results under
  coverage 0.3 (with no vector, words alone, every hit is listed). A meaning hit scores `max(blended, that)` + up
  to 0.03 x coverage, so with equal words the meaning hit is first. A section up to 0.05 under the 0.45 floor
  (blended) counts as `both` when it also holds at least 0.1 of the query's words (two weak signals that agree;
  an unrelated question's nearest note sits in the same band but shares no rare word). No env key, no migration
  (three more reads inside the one keyword query). Eval on the vault copy (`search-eval.postgres.test.ts`, now 15
  + 16 paraphrases incl. the live test's five, 5 exact names, 3 + 6 unrelated questions; before -> after): original
  15 hit@1 12 -> 12, hit@3 13 -> 14; new 16 hit@1 8 -> 10, hit@3 11 -> 11; exact 4/5 -> 4/5; unrelated returning a
  note by meaning 0 -> 0, notes listed for the 9 unrelated questions 20 -> 0; questions with a words-only result
  above or instead of the right note 7 -> 2; p90 74-88 -> 76-86 ms. Not fixed by it: a literal paraphrase whose right note
  is under the floor and shares no word with it (two of the live test's three: 0.431 and 0.425, while an unrelated
  question's nearest note reaches 0.431) still returns without that note; agents get round it with a second wording.
  Tests: `search.test.ts` (6), `indexer.postgres.test.ts` (coverage/rarity from the real query).
- **Item 3 follow-up, index.md / log.md hygiene (live test 1129b N2; `write.ts` `indexLinkStyle`, `bumpIndexCount`,
  `firstAppendOfRun`):** the line a write adds to `index.md` links the note the way the index's own list lines do:
  `[[name]]` when most of them carry no folder, `[[folder/name]]` when most do, when the index has no such line
  yet (the earlier form), or when another line already uses that short name. A page count in the lines above the
  first `## ` section ("Total pages: 11", also notes/entries/files, `:` or `=`) is raised by one; nothing else in
  the file changes (a "Last updated" date beside it is left alone), and when someone else changed the file between
  read and write the line is appended and the count left. `log.md`: the appends of one run to one note on one day
  share one entry (the first; remembered per process, `WriteContext.run` = the run id, so a restart mid-run or a
  call without a run logs again); each append still gets its own dated section in the note. No env key.
  Tests: `write.test.ts` (+3; the first expectation now has the short link).
- **Item 4, agent behaviour:** the skill text ships as `ops/knowledge-vault/knowledge-vault.SKILL.md` (search before
  research/writing/decisions and cite paths; save results, decisions, lessons as short linked notes at the end,
  append when a note exists; folders; never secrets; skip small talk). The deployer seeds and pins it once with
  `python3 ops/knowledge-vault-seed.py --apply` (owner's Neo tab via `ops/rakazo_rpc.py`: `agentSkills/list` ->
  `create` or `update` by name -> `agentSkills/pin {skillId, pinned: true}`; dry run without `--apply`; idempotent),
  so it reaches every agent of the owner in his Space through 1.32 (no live DB write by this branch). Pinned block
  1_902 bytes in every run's system prompt once pinned. The tool usage line gains one clause
  (`KNOWLEDGE_VAULT_CLAUSE`, 240 bytes, `run-instructions.prompt.ts`) only when the run has `knowledge_search`
  (`run-model-turn.ts` `knowledgeVaultOffered`) and `KNOWLEDGE_VAULT_GUIDANCE` is not 0. Prompt-surface snapshot
  `__prompt_surface__/knowledge-vault.md` (offering per run kind, the four tools, the clause, the pinned block);
  the existing snapshots are unchanged (no vault in their scenarios).
- **Item 5, owner view:** procedures `knowledgeVault/status` (enabled, write, indexing, counts, last pass time/ms,
  lastError), `knowledgeVault/notes {filter?, limit?}` (path, title, tags, links, sections, missing vectors, error,
  mtime, indexedAt; failed notes first), `knowledgeVault/search {query, limit?}` (the agents' search) in
  `contracts/src/knowledge/knowledge-vault.ts` (mounted beside `skillLearning` in `skills-rpc.ts`), served by
  `apps/api/src/knowledge/knowledge-vault.ts` (`routes/memory.ts`, tenant context; a Space without the vault gets
  `enabled: false` and no rows). Web: `pages/settings/KnowledgeVaultSection.tsx` under Shared memory in Settings ->
  Memory (`MemorySettingsOverlay.tsx`, one line; its test mocks the section): status line, pass error, a search box
  ("Ask in your own words"), filterable note list with per-note errors. Read-only; renders nothing without a vault.
  Tests: `KnowledgeVaultSection.test.tsx` (3), `knowledge-vault.postgres.test.ts` (api: own index, filter, words-only
  search, other Space sees nothing even by id), `authorization.test.ts` (+3 procedures).
- **Item 6, switches (all in the three compose anchors; everything off unless `KNOWLEDGE_VAULT_PATH` is set):**
  `KNOWLEDGE_VAULT_PATH` (in-container folder, `/knowledge-vault` with the mount), `KNOWLEDGE_VAULT` (0 = all off),
  `KNOWLEDGE_VAULT_SPACES` (comma Space ids; empty = every Space), `KNOWLEDGE_VAULT_WRITE` (0 = read-only tools),
  `KNOWLEDGE_VAULT_INDEX` (0 = no index loop), `KNOWLEDGE_VAULT_INDEX_INTERVAL_MS` (60000, 5000..3600000),
  `KNOWLEDGE_VAULT_INDEX_CONCURRENCY` (2, 1..8), `KNOWLEDGE_VAULT_EMBED_TIMEOUT_MS` (15000),
  `KNOWLEDGE_VAULT_EMBED_RETRIES` (2), `KNOWLEDGE_VAULT_SEARCH_TIMEOUT_MS` (3000), `KNOWLEDGE_VAULT_CHUNK_CHARS` (1500),
  `KNOWLEDGE_VAULT_GUIDANCE` (0 = no clause). Embeddings: the memory ledger's `MEMORY_EMBEDDINGS_URL/_MODEL/_API_KEY`
  (else `STANDING_EMBEDDINGS_URL`); api and worker both need that network (bee: `hermes_memory`, already joined).
  Compose-only: `KNOWLEDGE_VAULT_HOST_PATH` (the host folder; empty = an empty named volume).
- **Migration:** `20270201090000_knowledge_vault` (additive, idempotent; previous image never reads the tables).
- **Search quality (bee's bge-m3 on a copy of the vault, 14 notes / 107 chunks, `search-eval.postgres.test.ts`):**
  15 paraphrased questions: hit@1 12, hit@3 13 (words alone: 3 / 6); 5 exact names: 4 first; 3 unrelated
  questions: none returns a note by meaning; latency p50 67 ms, p90 74 ms, max 97 ms (warm endpoint, from the
  host). Same index and run with the note-level vector switched off (`KNOWLEDGE_VAULT_EVAL_NOTE_WEIGHT=0` =
  sections only, the behaviour before it): hit@1 9, hit@3 13, exact 4, "renew my passport" returned the long
  Hermes release clip at 0.471, p50 62 / p90 73 ms. The three @1 gains are questions where that clip's section
  was first. Variants run: 2 (blend 0.5; blend 0.5 + the 0.45 floor on the blended score = kept). First index
  of the copy 119 s (107 section + 14 note vectors, 2 at a time).
- **Tests:** `knowledge-vault/{markdown,paths,write}.test.ts`, `indexer.postgres.test.ts`, `search-eval.postgres.test.ts`
  (skipped without `KNOWLEDGE_VAULT_EVAL_PATH` + `KNOWLEDGE_VAULT_EVAL_EMBEDDINGS_URL`), `run-tool-selection.knowledge.test.ts`,
  `builtin-tool-bridge.test.ts`, `prompt-surface.test.ts`, `journeys.test.ts` "knowledge vault", `authorization.test.ts`,
  `apps/api/src/knowledge/knowledge-vault.postgres.test.ts`, `KnowledgeVaultSection.test.tsx`, `ops/test_knowledge_vault_seed.py`,
  `compose-env.test.ts`, `row-security.postgres.test.ts`.
- **Logs:** `knowledge.index` (per Space per pass), `knowledge.index_note_failed`, `knowledge.tool`.
- **Live check (after deploy + stack lines + seed):** worker log `knowledge.index` with `knowledge.files` = the vault's
  notes and `errors` 0; Settings -> Memory shows "Knowledge vault" with the count and a last indexed time; ask an
  agent a question a note answers in other words: `knowledge.tool` `knowledge_search` lists that note first and the
  reply cites its path; ask it to save a decision: a new note with frontmatter, `log.md` and `index.md` lines, file
  `ubuntu:sasajib 664`; the owner edits it in Obsidian; Hermes still reads it.
- **Known limits:** one vault per deployment (Spaces chosen by env); a Space other than the owner's would share his
  notes if listed. `index.md` insertion rewrites that one file in place after a re-read (a Hermes edit in the same
  instant could be lost there; notes themselves are append-only). Search still misses when no section reaches 0.45
  (eval: "where does the assistant keep its long-term memories" rank 4 by words, "Microsoft's typed JS bot" not in
  the top 5) and ranks a raw transcript above the concept note once (rank 2). A section about something its note's
  title and opening do not mention loses up to half of its lead (it is still found, lower or by words). No PDF/Office import. Scripted
  journeys check the citation from the tool result and log, not from model prose (that is the live check).
- **Conflicts:** `selectBuiltinToolsForRun` filter chain + options, `CORE_BUILTIN_TOOL_NAMES`, `BUILTIN_TOOL_NAMES`,
  `APPROVAL_EXEMPT_TOOLS`/`OUTSIDE_RUN_SAFE_BUILTIN_TOOLS`/`OWN_STATE_RESULT_TOOLS`, `toolUsageLine`,
  `modelTurnRequest` instruction parts, `TOOL_HANDLERS`, worker `main()` start/stop, `skills-rpc.ts`, `memoryRoutes`,
  `MemorySettingsOverlay`.
- **Markers (`ops/post-sync-check.py`):** `startKnowledgeIndexer(`, `KNOWLEDGE_TOOL_NAMES`, `knowledgeVaultOffer(`,
  `knowledge_search`, `appendToNote(`, `knowledge_notes`, `KNOWLEDGE_VAULT_CLAUSE`, `knowledgeVaultProcedures`,
  `KnowledgeVaultSection`, `KNOWLEDGE_VAULT_PATH`; migration on disk + tables with row security.
- **Mutation proofs (each red, file restored):** symlink-out check removed (2 fail); create without O_EXCL (1);
  chat-with-others filter removed (1); webhook write filter removed (1); `..` refusal: three independent checks
  (segment, root prefix, real path of the nearest existing parent), removing all three fails 2.
- **Host computer bundle:** changes only by the four names in `BUILTIN_TOOL_NAMES` (contracts); no rebuild needed.
- **Branch:** `feat/knowledge-vault-1128` (report: stack `WORKER-KB-vault-1128.md`); not deployed when written.

### 1.45 The work ledger: no work he gives is silently lost; workstreams show what is open (`WORK_LEDGER`) (owner requirements 4 and 6, 2026-11-29; audit H1-H3, C1-C2)
- **Purpose:** every piece of work the owner gives is one tracked row (`work_items`) from his message to an end he
  was told about, grouped into topics (`workstreams`). Written for any agent, chat and tool; nothing matches his
  words (three LLM-judged decisions, below). Rows marked W1..W6 are the campaign items.
- **W1, the three proven loss paths (audit H1):**
  (a) *No item for a fallback route.* `apps/api/src/threads/work-intake.ts` (`scheduleWorkIntake`, called from
  `thread-target.ts` after the send's commit, and after `scheduleMessageRoute` settled when the chat was busy) puts
  every message of his to an agent to the INTAKE judge (`recordWorkFromMessage`, `work-ledger/ledger.ts`): task,
  question or chat. A task attached to a task in flight (addition, an unsettled route, `late`) gets the agent's
  open item for the chat (`mirrorOpenItem`: the router's own 1.43 item when it made one, else a new one with the
  same `[routed message=… steering=…]` mark), whatever decided the route, so the 1.33 rule continues the run for
  it. `WORK_FALLBACK_OPEN_ITEM=0` keeps the work item without the open item.
  (b) *Closed by any tool call.* `closeAddressedRoutedItems` (`runs/turn/run-open-work.ts`) now closes an
  addition's open item only when the ENDING judge says that item was done (or withdrawn) at
  `WORK_DONE_MIN_CONFIDENCE`; no answer = stays open, and the run is continued for it. Every open routed item of
  the chat is put to the judge at each followed run's end (not only the ones that run claimed), so "the next run
  in that chat" answers for it. `WORK_ITEM_CLOSE_JUDGE=0` = the 1.43 rule (claimed + any step).
  (c) *Parked or expired items disappear.* The worker pass (W3) nudges an item nobody moves, then marks it
  `stalled` and tells him once; an agent's own note (`scratchpad_items`) parked, or open with nothing running,
  for `WORK_STALL_MINUTES` becomes a `stalled` work item (`sourceKind=scratchpad`) with the agent's reason.
- **W2, `work_items`** (migration `20270203090000_work_ledger`, Prisma models `WorkItem`, `Workstream`,
  `WorkLedgerState` WITHOUT relation fields: plain ids, FK only on `spaceId`; RLS tenant-by-`spaceId` + system
  bypass, all three in `ROW_SECURITY_MODELS`): `sourceMessageId` (unique), `threadId`, `ownerBotId`, `title` (the
  judge's one line; first line of the message when it did not answer), `state` (`open`, `working`,
  `waiting_on_owner`, `waiting_on_agent`, `stalled`, `done_told`, `done_untold`, `dropped`) + `stateReason`,
  `kind` (`new_task|addition|replace`), `judgeBasis` (`judge|route|unsure|unjudged`), `runId` (the run carrying
  it), `delegations` JSON (`{botId, runId, kind: agent|helper, title, state, at}`), `lastProgressAt/Note`,
  `resultMessageId`, `resultArtifactIds`, `workstreamId`, `nudges`, `stalledAt`, `stallToldAt`, and the shared
  nullable links `decisionId`, `inboxItemId`, `briefId`.
  *Created* by intake: `decideWorkIntake` (core `runs/work-ledger.ts`) tracks a `task`; keeps nothing only for a
  `question`/`chat` at `WORK_INTAKE_MIN_CONFIDENCE` (0.6); the router's "adds a requirement" is enough by itself;
  judge timeout/error/unreadable = kept as `unjudged` and asked again by the pass (3 times; chat is then deleted).
  A certain answer (tap, listed option) is never put to the judge. An override carries the stopped/steered task's
  items to the run that goes on (no second item).
  *Moved* by run endings: `noteRunEnded` (seam: `continueOpenWork` in `run-open-work.ts`, after the open-work rule;
  backstop: the pass) asks the ENDING judge per item (the item, his words, the run's step names and written files,
  its final reply) and applies `decideWorkEnding`: `done_told` = done AND the reply reports it; done without the
  report = `done_untold`; not done = `working` when a continuation carries it, `waiting_on_owner` (a card is open
  / the judge says the run asked him), `waiting_on_agent` (helpers, requests, jobs out), else `open`; a failed or
  stopped run = `stalled` with the reason unless a replacement carries it. A talk run and a helper never move an
  item. `noteDelegation` records helper and `message_bot` parts (found through `delegatedFromRunId` or the
  request's `returnToMessageId` echo) and counts a finished part as progress.
- **W3, stall watch** (`work-ledger/stall-watch.ts`, `startWorkLedgerWatch` in `apps/worker/src/index.ts` beside the
  knowledge indexer; one pass 15 s after start, then every `WORK_STALL_WATCH_INTERVAL_MS`, never overlapping; per
  Space a lease row in `work_ledger_state`, `runAsSystem`). A pass: (1) asks the intake judge again for `unjudged`
  items; (2) brings items in line with their run (waiting on him, working, failed/stopped = `noteRunEnded`, a
  completed run the seam missed after 3 minutes), with the agent's mirror note, and records running/ended helper and
  agent-to-agent parts; (3) mirrors parked/unmoved agent notes (W1c); (4) for items in `open|working|
  waiting_on_agent` with no progress for `WORK_STALL_MINUTES`, where no run of that agent is working in that chat
  and no part is running: starts ONE platform-made run per chat naming up to 5 items (`workNudgePrompt`, trigger
  `follow_up`, nonce `work-nudge:<item>:<n>`, `sourceMessageId` = his message so `loadRunOrigin` authorizes it,
  `chatTask` when another run waits there), at most `WORK_STALL_NUDGES_MAX` per item, then marks the item `stalled`
  with the reason; (5) posts ONE meta line per person for all newly stalled items (`stalledDigestLine`, in the chat
  he last wrote in among them; marks it unread, no push; `WORK_STALL_DIGEST=0` = counted only) and stamps
  `stallToldAt`. Items waiting on him, parked by him, or backfilled are never nudged. For worker D:
  `work/summary` returns `stalledCount` and `stalled[]` (id, title, reason, `inboxItemId`), and `work/update
  {action: "link", inboxItemId}` writes the link.
- **W4, workstreams** (`workstreams`: title, state `now|next|parked|done|dropped`, ownerBotId, nextStep, waitingOn,
  lastProgressAt/Note, `embedding vector(1024)`, `briefId`). The intake judge's same call names the workstream: it
  gets up to 8 open ones as W1..W8 (`shortlistWorkstreams`: with more than 8, the nearest by title through the
  memory ledger's embedder `MEMORY_EMBEDDINGS_URL` and pgvector, then the most recently moved) and answers a key or
  `new`; attach needs `WORKSTREAM_ATTACH_MIN_CONFIDENCE` (0.7), anything else opens a new workstream. A parked or
  queued workstream that gets new work is `now` again. Soft cap `WORKSTREAM_NOW_CAP` (5; 0 = none): nothing is
  blocked; `workstreamToPark` parks the stalest `now` workstream that is not the new one and not about to finish
  (at most one open item and at least as many done), and one line in the chat names it (`parkedNotice`).
  `refreshWorkstream` keeps next step / waiting-on / last progress and closes a workstream whose items are all
  `done_told` or dropped (one at least done). Tools `work_list {includeDone?}` and `work_update {itemId, state?,
  progress?, nextStep?, reason?}` (`tools/builtin-work-ledger.tool-definition.ts`,
  `runs/tools/run-tools-work-ledger.ts`): **deferred, not pinned** (found through `find_tool`). Measured cost if
  pinned: 315 + 661 = 979 bytes in every run of every agent; the ledger is kept by the platform and does not depend
  on an agent calling a tool, and the pinned set sits at its 50,040-byte cap. Approval-exempt, own-state results,
  `work_list` read-only and outside-run safe; not offered in a chat with other people. An agent may update only its
  own items or its chat's; its `done` is `done_untold` until the run's reply reports it; `dropped` needs a reason.
- **W5, owner view.** Procedures (`packages/contracts/src/work/work-ledger.ts`, `apps/api/src/work/work-ledger.ts`,
  wired in `routes/memory.ts` next to `knowledgeVault`): `work/list {states?, open?, botId?, workstreamId?}`,
  `work/get {id}` (with his words), `work/update {id, action: drop|park|reopen|reassign|done|retitle|link}`,
  `work/summary`, `work/backfill`, `workstreams/list`, `workstreams/update {id, state?, title?, nextStep?}`; each
  limited to the caller's own rows. `reopen` and `reassign` send the item to the agent as a message from him through
  `sendAsUser` (`sendThreadMessage` input `workItemId`, server-set, skips intake), so routing, model checks and
  limits apply. Web: `apps/web/src/pages/space/Work.tsx` at `/app/work` (account menu "Work", and the app rail when
  it is shown): grouped by workstream, filters by state and agent, an item links to `/app/<bot>?m=<source message>`,
  shows state, reason, last progress, parts, result link and files (`/app/artifacts/<id>`). Mobile:
  `apps/mobile/app/work.tsx` (Settings > Account > Work): open work, opens the agent's chat, hold for
  send again / done / drop.
- **W6, backfill.** `ops/work-ledger-backfill.py [--days N] [--apply] [--limit 5] [--json f]` (dry run by default)
  pages `work/backfill`; server `backfillWork`: his messages to agents in the window, the same intake judge; with
  `--apply` each new item is settled by the ending judge on what the agent said in the run his message started and
  the next three in that chat (done and reported = closed at that time; nothing found = `stalled`, `stallToldAt`
  set, `nudges` at the maximum: shown on the Work page, no chat line, no reminder run).
- **Judges** (`work-ledger/judges.ts`, instructions in core `runs/work-ledger.ts`): the routing judge's endpoint
  (`routingJudgeEndpoint`: `MESSAGE_ROUTING_JUDGE_*`, else the memory ledger's model), one bounded call each
  (`WORK_LEDGER_JUDGE_TIMEOUT_MS`), no retry, logs `work.intake_judged` / `work.ending_judged` (verdict,
  confidence, ms; never text). Safe defaults: intake no answer = item kept (`unjudged`, asked again); ending no
  answer = never closed. Kill switches: `WORK_LEDGER_JUDGE=0` (no model), `WORK_LEDGER=0` (everything off).
- **Env (name = default), in the app anchor of the three compose files:** `WORK_LEDGER`=1, `WORK_LEDGER_JUDGE`=1,
  `WORK_LEDGER_JUDGE_TIMEOUT_MS`=30000, `WORK_INTAKE_MIN_CONFIDENCE`=0.6, `WORK_DONE_MIN_CONFIDENCE`=0.7,
  `WORK_ITEM_CLOSE_JUDGE`=1, `WORK_FALLBACK_OPEN_ITEM`=1, `WORK_STALL_WATCH`=1,
  `WORK_STALL_WATCH_INTERVAL_MS`=60000, `WORK_STALL_MINUTES`=30, `WORK_STALL_NUDGES_MAX`=1, `WORK_STALL_DIGEST`=1,
  `WORKSTREAMS`=1, `WORKSTREAM_NOW_CAP`=5, `WORKSTREAM_ATTACH_MIN_CONFIDENCE`=0.7.
- **Logs:** `work.intake` (tracked, basis, route), `work.item_moved` (from, state, verdict, run status),
  `work.item_changed`, `work.nudged`, `work.stalled`, `work.stalled_digest`, `work.workstream_parked`,
  `work.unjudged_settled`, `work.pass` (counts, ms), `work.tool`, `run.routed_item_judged/closed` (basis `evidence`).
- **Eval** (`work-ledger/eval/work-eval.ts`, `work-eval-set.json`: 65 messages, 39 run endings; real endpoint
  `glm/glm-5.3-flash`): intake task 35/35, question 13/13, chat 17/17; workstream attach 24/24, new 10/11; endings
  not-done 20/20, waiting 4/4, done-told 12/12, done-untold 2/2, withdrawn 1/1. Dangerous: a task with no item 0,
  work wrongly marked done 0. Held-out 15/15 and 6/6. p50 2.9 s / 2.3 s.
- **Guarding tests:** core `runs/work-ledger.test.ts` (15); adapters `work-ledger/ledger.postgres.test.ts` (15),
  `runs/turn/run-open-work.postgres.test.ts` (evidence rule; the 1.43 cases under `WORK_ITEM_CLOSE_JUDGE=0`),
  `runs/tools/run-tool-selection.work-ledger.test.ts`; api `work/work-ledger.postgres.test.ts` (3); web
  `pages/space/Work.test.tsx` (3); `ops/test_work_ledger_backfill.py` (4); journey **14j** (the audit's three lost
  requests; fails with `WORK_FALLBACK_OPEN_ITEM=0 WORK_ITEM_CLOSE_JUDGE=0`); authorization inventory rows for the
  seven procedures; prompt-surface tool snapshots (owner-chat, routine-run, unattended-bot-message: +2 tools).
  The journeys' fake judge endpoint (describe 14) now also answers the two work judges, by the system prompt.
- **Live verify:** (1) `python3 ops/post-sync-check.py --quick` (markers, migration, three tables with row
  security). (2) With a test agent: start a task that asks a question on a card, send three requests while it
  waits, answer the card: `select title,state,"judgeBasis" from work_items` shows three rows, none `done_*` until a
  run reports them; the log has `work.intake` x3 and `run.routed_item_judged`. (3) Leave an item untouched for
  `WORK_STALL_MINUTES` (set it to 2 for the test): `work.nudged` once, then `work.stalled` and one chat line.
  (4) Web `/app/work` and the phone's Settings > Account > Work list the items; reassign sends a message in the
  other agent's chat. (5) `python3 ops/work-ledger-backfill.py --days 6` (dry run), then `--apply`.
- **Likely upstream conflicts:** `apps/api/src/threads/thread-target.ts` (the post-commit block of
  `sendThreadMessage`), `runs/turn/run-open-work.ts` (`closeAddressedRoutedItems`, `continueOpenWork`; the sibling
  `fix/vault-followups-1129` edits the judge log and timeout there), `apps/worker/src/index.ts`, `schema.prisma`
  (three models appended at the end, no relation fields), `row-security.ts`, `builtin-tools.ts`,
  `action-approval.ts`, `run-tool-selection.ts`, the three compose files, `App.tsx`, `sidebar-footer.tsx`,
  `app-rail.tsx`, mobile `_layout.tsx` and `(settings)/account.tsx`, `journeys.test.ts` (describe 14's fake judge).
- **Limits:** one item per message (a message with two requests is one item); the ending judge sees step names and
  written files, not tool arguments or results; a call turn is read like any message (one small judge call per
  utterance); the stalled line goes to one chat, there is no push; `work_list`/`work_update` are only used by an
  agent that looks them up; mobile opens the chat, not the exact message, and has no reassign.

### 1.49 Brief lock: a brief before larger work, options before production, a change of direction reaches the work (`BRIEF_GATE`, `DIRECTION_CHANGE`) (owner requirement 3, 2026-11-29 audit B1-B3)
- **Why (audit 2026-11-29, section B):** three design rounds (26 runs, 169 run-minutes, about $32) were rejected before
  one was accepted; the positioning question was first put to the owner two days and 40 designs after the build began;
  three logo rounds ended with him sending his own picture. Nine brief files existed and none was ever shown to him to
  accept. A plan card holds steps, not a brief, and `PLAN_DEFAULT_MODE=notify` made 51 of 68 plans notices: the plan
  mode gates every hand-off or none, so nothing told taste-bound work from routine work.
- **Purpose (general: any agent, any kind of work; no name, site or topic is special-cased):**
  1. **Brief gate (B1).** When the owner starts a run in his chat, a bounded model judge sizes the request by what it
     is: effort (small / medium / large), taste dependence (none / some / high), outward visibility, and whether
     something he already approved covers it. `decideBriefGate` (core, pure) turns that into `none` (small, not work,
     or covered: zero prompt bytes, nothing held), `self_brief` (medium: the agent writes the brief with `brief_write`,
     it is locked at once, he gets a notice card and one line, the work goes on in the same turn) or `owner_brief`
     (large, or taste-heavy with nothing covering it: the brief waits for him on one card and nothing is built or
     handed on). Timeout, error or an unreadable answer = `self_brief` in its **soft** form (the agent is told to judge
     the size itself; nothing is enforced; nothing is skipped). An `owner_brief` reading below the confidence bar is
     `self_brief`: sending small work to him is the worse error. A call's own turn asks no model (soft form). A tap on
     a card (plan, brief, direction change) is never judged. A run nobody sized (routine, watch event) is sized once, by
     the first request it hands on. The verdict is stored per run (`brief_gates`), so a resumed run is not judged twice.
     **Plan mode keeps its meaning for steps** (`always` / `until_trusted` / `notify` / `never`); the brief gate decides
     by the work whatever the plan mode is. One overlap is removed: under `notify`, a locked brief of the run stands in
     for the plan notice (`lockedBriefCoversPlanNotice`), so the agent does not post two notices before one hand-off.
  2. **Brief object and card (B2).** `briefs`: goal, audience, must-haves, must-not, references he gave or approved,
     acceptance points ("done means"), budget (runs / minutes / cost), open taste questions each with the agent's
     recommended default, state (`draft`, `locked_by_agent`, `locked_by_owner`, `superseded`), stage (`brief`,
     `options`, `production`, `done`), version. One card (`brief` block, view `brief`): Approve (defaults stand unless
     he picks another option) / Edit (says what to change; the agent posts a revised version) / "Skip the brief, just
     build". A typed or spoken answer to any of the three cards is read by the agent, which calls `brief_write
     {id, owner_reply: approve|skip|change|continue|stop}` or `{id, owner_pick: <letter or his reference>}`; that is
     accepted only in a run his own message started after that card (the agent cannot answer for him). The locked brief is in the prompt of every run of
     that work in the chat, rides (as text) with every `message_bot` request and `run_subagent` task handed on under
     it, and the production stage asks for the report by acceptance point; `brief_write {id, results}` records them on
     the card ("point 3 not met: ...").
  3. **Options first (B3).** For work whose gate was `owner_brief`, his approval moves it to stage `options`: the
     agent makes N cheap, clearly different directions (default 3; low fidelity) under a small budget
     (`BRIEF_OPTIONS_MAX_RUNS`, `_MINUTES`), posts them with `brief_write {id, directions}` as one card (view
     `directions`), and hand-offs are refused until he picks one or answers "None of these" with his own reference.
     **Budget guard:** runs under a brief (the chat's own, requests sent to other agents, helpers) count against its
     budget (its own, else the default). When it is spent, hand-offs are refused, every tool of those runs except the
     reporting ones is refused with "stop, report what exists" (`briefToolHold` in the tool gate), and ONE card (view
     `budget`) asks: continue (the same allowance once more; it may ask once more when that is spent) or stop here.
  4. **Change of direction (B4).** In the same assembly step a second bounded judge reads his message against the
     standing orders and the open work. At or above `DIRECTION_CHANGE_MIN_CONFIDENCE` (0.8) the platform (i) writes
     the new direction as a standing decision through `setStandingOrder`, replacing the entry it supersedes in place
     (the old text is kept on `direction_changes.previous`), and writes a note to the knowledge vault when the Space
     has one; (ii) lists the open briefs and runs in flight the judge says it touches (no readable list = every open
     brief flagged "adapt", runs left alone); (iii) holds only the expensive and outward tools and the hand-offs of
     that work, and posts ONE card (`direction_change` block) with a recommended action per item (adapt / continue /
     drop). Nothing is cancelled without his tap: a recommended "drop" he did not confirm is applied as "adapt". His
     choice goes to each agent as his message. "Not a change of direction" puts the earlier decision back. Below the
     bar, on timeout or error: a normal message. Only his own words in his own chat are read (as `standing_set`).
  5. **Reuse (B5).** A brief he locked, and above all a brand kit (`kind: brand`, always his to lock, also written to
     the vault), is offered to the gate judge as `already_approved`, with this chat's live locked briefs and the
     standing decisions; when the judge names one (a listed key only) the verdict is `none` and the covering brief is
     put in the run's prompt. A new brief card shows what it relies on. Web: Settings -> Memory -> **Briefs** (waiting
     for you / locked / superseded; approve, retire).
- **Commits:** branch `feat/brief-lock-1129` (see the worker report for SHAs).
- **Files (fork):** `packages/contracts/src/briefs/briefs.ts` (schemas, `BriefBlockSchema`,
  `DirectionChangeBlockSchema`, `briefProcedures`), `packages/core/src/runs/brief-gate.ts` (both judges' instructions,
  inputs, parsers and rules; pure), `packages/adapters/src/briefs/{config,judge,store,briefs,pivot,index}.ts`,
  `packages/adapters/src/briefs/eval/` (two eval sets + `brief-eval.ts`), `apps/api/src/bots/briefs.ts`, web
  `components/messages/{BriefCard,DirectionChangeCard}.tsx`, `pages/settings/BriefsSection.tsx`.
- **Seams:** `runs/assembly/run-assembly-context.ts` (`briefPromptState` + `briefInstruction` beside the plan line),
  `runs/tools/run-tools-messaging.ts` (`brief_write` handler; `briefGateForHandoff` + `withBriefAttached` +
  `recordBriefRun` in `message_bot`, the same gate in `run_subagent`), `runs/tools/run-tool-gate.ts`
  (`briefToolHold` after the approval class is known), `plans/plans.ts` (`lockedBrief` option of `planGateCheck`),
  `tools/builtin-conversation.tool-definition.ts` (`brief_write`), `tools/builtin-tool-bridge.ts` (pinned),
  `runtime/pi/tools/pi-runtime-tools.ts` (label), `runtime/scripted-runtime.ts` (two journey scripts),
  `contracts/src/bots/builtin-tools.ts`, `contracts/src/threads/message-blocks.ts` (+2 kinds),
  `contracts/src/skills/skills-rpc.ts` (`briefs` group), `contracts/src/index.ts`, `core/src/index.ts`,
  `core/src/messages/{message-visibility,attachments,message-quote}.ts` (both kinds wait on the person while
  `pending`; history text), `core/src/runs/action-approval.ts`, `db/src/database/row-security.ts`,
  `apps/api/src/routes/threads.ts`, web `message-view.tsx`, `MemorySettingsOverlay.tsx`, the three compose anchors,
  `ops/post-sync-check.py`.
- **API:** `briefs/list {filter?, botId?}`, `briefs/get`, `briefs/update {briefId, edit, lock?}`, `briefs/supersede`,
  `briefs/decide {briefId, decision: approve|change|skip, edit?, text?, via?}`, `briefs/pick {briefId, directionId? |
  reference?}`, `briefs/budget {briefId, decision: continue|stop}`, `briefs/decideDirectionChange {changeId, actions?,
  undo?}`. Only the owner of the brief's agent (for a direction change: the person whose words it was read from).
- **Tool:** `brief_write` (pinned; +1,175 bytes, about 390 tokens, of pinned definitions per owner-chat run; cap 50_040 ->
  51_210). The pinned set now leaves about 250 tokens of room in the 32k-window test
  (`models/model-context.test.ts`): the next pinned tool will not fit without trimming another.
- **Env (all in the three compose anchors; defaults in brackets):** `BRIEF_GATE` (on), `BRIEF_GATE_JUDGE` (on),
  `BRIEF_GATE_JUDGE_TIMEOUT_MS` (6000), `BRIEF_GATE_JUDGE_HEDGE_MS` (3000), `BRIEF_GATE_JUDGE_MODEL` / `_URL` /
  `_API_KEY` (empty = the routing judge's, else the memory ledger's), `BRIEF_GATE_JUDGE_MAX_INPUT_BYTES` (4000),
  `BRIEF_GATE_JUDGE_SHORT` (on), `BRIEF_GATE_MIN_CONFIDENCE` (0.6), `BRIEF_GATE_LARGE_NEEDS_OWNER` (on),
  `BRIEF_GATE_TASTE_NEEDS_OWNER` (on), `BRIEF_GATE_HANDOFF` (on), `BRIEF_REUSE` (on), `BRIEF_OPTIONS_FIRST` (on),
  `BRIEF_OPTIONS_COUNT` (3), `BRIEF_OPTIONS_MAX_RUNS` (4), `BRIEF_OPTIONS_MAX_MINUTES` (20), `BRIEF_BUDGET_GUARD`
  (on), `BRIEF_DEFAULT_MAX_RUNS` (12), `BRIEF_DEFAULT_MAX_MINUTES` (120), `BRIEF_LIVE_HOURS` (72),
  `DIRECTION_CHANGE` (on), `DIRECTION_CHANGE_JUDGE_TIMEOUT_MS` (8000), `DIRECTION_CHANGE_MIN_CONFIDENCE` (0.8),
  `DIRECTION_CHANGE_JUDGE_MAX_INPUT_BYTES` (6000), `DIRECTION_CHANGE_VAULT` (on). `BRIEF_GATE=0` is the kill switch
  for everything in this row (old behaviour). With no judge endpoint the gate is off.
- **Migration:** `20270207090000_briefs` (`briefs`, `brief_gates`, `direction_changes`; raw SQL, additive, idempotent,
  RLS by spaceId + system bypass, cascades with space / bot / thread). `workItemId`, `inboxItemId`, `decisionId` are
  nullable TEXT with no foreign key, for the work ledger (1.45) and the decisions / inbox branch (1.46).
- **Logs (never content):** `brief.gate` (verdict, basis, soft, effort, taste, outward, confidence, covered, judge ms /
  model / hedged), `brief.written`, `brief.decided`, `brief.directions`, `brief.direction_picked`,
  `brief.budget_spent`, `brief.budget_decided`, `brief.handoff_refused`, `brief.edited`, `brief.superseded`,
  `direction.judged` (change, basis, confidence, affected, ms), `direction.change`, `direction.decided`,
  `direction.undone`; tool refusals are audited as `denied` with reason `brief_hold`.
- **Latency and the timeout (measured 2026-11-29, loaded host):** the gate judge answers in about 2.5 s at the
  median and 6 to 8 s at the 90th percentile. With the default 6 s wall, 18% and 49% of calls in two runs of the set
  timed out and fell to the soft form (nothing enforced, nothing skipped). Raise `BRIEF_GATE_JUDGE_TIMEOUT_MS` or
  point `BRIEF_GATE_JUDGE_URL` / `_MODEL` at a faster endpoint if the soft form shows up often in `brief.gate` logs.
- **Evaluation (real endpoint, `glm/glm-5.3-flash`):** `npx tsx packages/adapters/src/briefs/eval/brief-eval.ts --set
  gate|pivot` with the judge's env. Numbers are in the worker report; over-gating (work that should run without a
  card sent to `owner_brief`) and the dangerous miss (large taste-bound work with verdict `none`) are counted apart.
- **Tests:** `core/src/runs/brief-gate.test.ts` (the rule table, thresholds, safe defaults, coverage by listed key
  only, parsers, bounded inputs), `adapters/src/briefs/briefs.test.ts` (judge plumbing with a fake endpoint: answer,
  hedge, timeout, invalid, error, off, endpoint fallback; settings; allowance; prompt lines; attachment limit),
  `adapters/src/briefs/briefs.postgres.test.ts` (3 cases: gate -> card -> approve -> directions -> pick -> production
  with the brief attached -> results -> reuse and retire, RLS; notice, budget guard and its one card, soft default,
  typed approval guard, own reference, skip, brand kit, a routine's hand-off; change of direction: recorded in place,
  one card, hold on expensive / outward tools only, nothing cancelled, apply / drop / undo, flag-all default),
  journeys `14B-a..d` (through the executor and the RPC), authorization inventory (+8 unauthenticated, +7 other
  member), web `BriefCard.test.tsx` (8), `message-visibility.test.ts` (both kinds), `builtin-tool-bridge.test.ts`, 4 prompt-surface tool snapshots.
- **Live check:** throwaway chief A + maker B, plan mode Never for A. (1) "fix this typo" -> no card, `brief.gate`
  verdict none. (2) "design a full landing page for <made-up shop>" -> brief card with taste questions; Approve -> a
  directions card with 3 options; pick one -> A hands the build to B and B's request text carries "[Brief for this
  work". (3) Tell A a new positioning for the test Space -> one "Direction changed" card listing the brief;
  `STANDING.md` has the decision; Apply -> A is told to adapt; then "Not a change of direction" removes it. Retract
  the test Space's standing entry and briefs afterwards.
- **Known limits:** the gate is enforced at hand-offs and through the tool hold; an agent that ignores the
  `owner_brief` instruction and builds everything itself with shell tools in the same turn is not stopped (as with
  plans). A run is bound to a brief when a card tap started it, when it wrote the brief, or when its request was
  judged small / covered while exactly one brief is being carried out in that chat; with two briefs in production in
  one chat a typed follow-up is bound to neither. A request handed on carries the brief as text (cut to fit the
  8,000-character message limit). The budget counts started runs, their wall minutes and recorded cost; the
  minutes of a run still going count up to now. The judges add their latency to the first turn of every owner
  message (measured in the worker report); a faster endpoint is set with `BRIEF_GATE_JUDGE_URL` / `_MODEL`. "Drop"
  tells the agent as the owner's message and keeps the work's outward steps closed; it does not kill a running run.
  Mobile: `apps/mobile/components/cards/BriefCard.tsx` renders both cards (type-checked only; it reaches phones
  with a new APK, and an older APK shows the card's `spoken` fallback text or nothing). On the phone "Edit" and
  "None of these" are said in the chat, where the agent reads them. Voice agent: both cards carry a `spoken` line,
  but the deployed call agent only speaks plan cards and has no `briefs/decide` call yet.
- **Conflicts:** `run-assembly-context.ts` (the `agentSkillsLine` join), `run-tools-messaging.ts` (`message_bot`,
  `run_subagent`), `run-tool-gate.ts`, the pinned tool cap, upstream message block kinds (exhaustive switches),
  `message-visibility.ts` record, `journeys.test.ts`, `authorization.test.ts`, the compose anchors.

### 1.50 Integration 2026-11-29: work ledger, chat queue and briefs wired together; one judge budget rule; four leftovers (`JUDGE_BUDGET_*`, `BRIEF_GATE_BYPASS`)
- **Why:** 1.45, 1.48 and 1.49 were built apart and left each other's ids as nullable TEXT columns. Unwired, a queue
  item he removed or merged made its work item read as STALLED (its waiting run was cancelled); a brief that waited
  for him left its work item "open", so the stall watch reminded the agent about work that waited on HIM; nothing
  listed what waits on him across the three. The workers also named: the brief gate's 6 s limit made the gate soft in a
  large share of turns; an agent that ignored the gate and built in the same turn was not stopped; files on the 2nd+
  message of a merge were not handed to the run; a queued item started while the task before it waited on him.
- **Purpose (general: ids and tool kinds only, no name, phrase or topic):**
  1. *Queue -> work items* (`work-ledger/links.ts` `noteQueueItemsRemoved`, `noteQueueItemsMerged`, called inside the
     queue change's transaction in `apps/api/src/threads/chat-queue.ts`): removed = `dropped`, reason "removed from the
     queue by him", nothing told; merged = one item carries the merged task (the kept task's own, else the earliest
     other, moved to the kept run), the others `dropped` with reason `merged into: <title>` and `runId` of the kept run.
     The ending judge reads EVERY merged request for the kept item (`mergedRequestIds`, `requestText` in `ledger.ts`).
  2. *Briefs <-> work items* (`linkBriefToWork` at `writeBrief`, `linkWorkItemToBrief` at intake for an item made after
     its brief, `stampBriefCards`): `briefs.workItemId`, `work_items.briefId` and the card's `workItemId` (brief,
     directions and budget cards) name each other. While the brief waits for him the item is `waiting_on_owner` with
     reason `waiting on owner: brief` (`... (pick a direction)`, `... (budget spent: continue or stop)`); a run ending
     with the work not done keeps it there (`briefWaitReasonOf` in `noteRunEnded`) instead of `open`. His answer reopens
     it (`noteBriefAnswered`) and the run his answer starts carries it (`noteBriefRun`, from `briefPromptState` and
     `bindRun`). A revision's `workItemId` is now stored (the insert never wrote it).
  3. *One read of what waits on him* (`ownerAttentionItems(db, {spaceId, userId?})`): stalled work (not what he parked
     himself), workstreams the cap parked, briefs awaiting his approval / pick / budget answer, direction changes
     awaiting his choice; each with a stable `key`, `refId`, reason, since, chat, the linked ids and its actions.
     **Seam for 1.46:** `WorkPassDeps.onOwnerAttention` (called once per pass and Space in `runWorkLedgerPass`); the
     call site is marked in `apps/worker/src/index.ts` (`startWorkLedgerWatch`). Not set today = nothing is read.
  4. *Judge budget rule* (`packages/core/src/runs/judge-budget.ts`): three classes by who waits. **blocking** (the
     reply waits: brief gate, direction change; they run together, a run waits for the slower one) 10 s with the hedged
     second call at 3 s; **interactive** (he pressed a button: queue merge) 12 s; **background** (nobody waits: work
     intake and ending) 30 s. A judge's own key still wins; `JUDGE_BUDGET_BLOCKING_MS` / `_INTERACTIVE_MS` /
     `_BACKGROUND_MS` move a class. One log line per run assembly: `run.judge_overhead_ms` (`judge.overhead_ms`,
     per-judge ms, `judge.timed_out`; 0 when no judge was awaited). The work intake judge was already asked after the
     send and is never awaited by a reply.
  5. *Brief gate hole* (`settleBriefGateAtTurnEnd`, first thing in `continueOpenWork`): a firm `owner_brief` verdict,
     no brief he locked or skipped, and at least `BRIEF_GATE_BYPASS_MIN_STEPS` (4) producing tool steps in the turn
     (counted by tool kind: not the reporting tools, not the look-up tools): the agent's brief goes back to draft, or
     the platform writes one from his request; the card says the work was built first (`builtBeforeLock`,
     `briefs.draftBuiltAt`); nothing is discarded; approval goes straight to production (the draft was the first
     direction); log `brief.gate_bypassed` (warn). The pending card stops the open-work continuation.
  6. *Queue leftovers:* in a "one at a time" chat nothing starts while an earlier task waits on him
     (`chatTaskBlock(..., serialWaitingOnPerson)`, reason `earlier task waits on the person`; Run now answers
     `started: false`); parallel mode is unchanged. A merged task is handed the pictures and files of every merged
     message (`mergedTurnBlocks` in `run-assembly-history.ts`).
  7. *Catalogs: NOT extracted.* `pnpm intl:extract` (what upstream's `translation-catalogs` workflow runs) adds the
     fork's 262 web and mobile strings to all 16 catalogs with empty translations, and upstream's own
     `apps/web/src/lib/locale/i18n-catalog.test.ts` then fails (4 cases: every message with a placeholder or a plural
     must be translated in `pl`, `zh-CN`, `zh-TW`). Upstream's workflow has a second step that translates the new
     strings; the fork has none. The extraction was committed and reverted; the fork's texts stay English source in
     every locale, as before (the web build's `lingui extract-template` covers English).
- **Commits (branch `integrate/1129`):** `0b7300080` (queue -> work), `498be1dd3` (briefs <-> work, attention read,
  seam), the one-at-a-time rule, the merged files, the turn-end check, `fc8aa407d` (budget rule);
  `d4a2cb2cf` (pinned cap 51,182 -> cap 51,230; the 32k-window test counts the listed tool set), `c20da8ee0`
  (`messageText` exported twice after the merge).
- **Env (name = default):** `JUDGE_BUDGET_BLOCKING_MS` = 10000, `JUDGE_BUDGET_INTERACTIVE_MS` = 12000,
  `JUDGE_BUDGET_BACKGROUND_MS` = 30000, `BRIEF_GATE_BYPASS` = on, `BRIEF_GATE_BYPASS_MIN_STEPS` = 4. Changed defaults:
  `BRIEF_GATE_JUDGE_TIMEOUT_MS` 6000 -> 10000, `DIRECTION_CHANGE_JUDGE_TIMEOUT_MS` 8000 -> 10000.
- **Migration:** none of its own. One column added to the not yet deployed `20270207090000_briefs`:
  `briefs.draftBuiltAt` (in the `CREATE TABLE` and as `ADD COLUMN IF NOT EXISTS`).
- **Guarding tests:** `work-ledger/links.postgres.test.ts` (5: brief/item/card links and the waiting reason through
  approval and directions; late item; removed and merged items and the pass leaving them alone; promotion; the
  attention read and the seam), journeys `14q-11` (fails with the queue wiring reverted), `14q-12`, `14B-e` (fails
  with `BRIEF_GATE_BYPASS=0`), `chat-task-gate.test.ts`, `run-assembly-history.test.ts`, `judge-budget.test.ts`,
  `model-context.test.ts`, `builtin-tool-bridge.test.ts`.
- **Live verify:** remove a queued item and merge two (rows in `work_items`: `dropped` with the two reasons, none
  `stalled`; log `work.queue_linked`); a large taste-bound request (item `waiting_on_owner` / `waiting on owner: brief`,
  `briefs.workItemId` set, log `work.brief_linked`); every owner-started run logs `run.judge_overhead_ms`;
  `brief.gate` lines with `brief.basis=judge_timeout` should be rare; `brief.gate_bypassed` only when an agent built
  without the brief.
- **Limits:** the bypass check counts tool steps by kind and cannot tell four small commands from a finished site
  (the threshold is the switch); a run the gate judged soft (timeout) is not checked. A merged-away item is closed, not
  kept as its own line: the kept item answers for it. "One at a time" with a question nobody answers holds the line
  until he answers, stops that task or switches the mode off. (An unread addition can be edited since 1.51.)
  `ownerAttentionItems` has no consumer until 1.46 is merged.
- **Conflicts:** `model-context.test.ts` (upstream test, now counts the listed set), `run-assembly-context.ts` (the
  judge overhead line beside the brief seam), `run-open-work.ts` (`continueOpenWork`), `chat-task-gate.ts`,
  `run-lifecycle.ts` (`admissionHold`). The catalogs are untouched, so they merge as before.

### 1.46 Decision rights, the decision log, "Waiting on you", the push policy (`DECISION_POLICY`, `OWNER_INBOX`, `PUSH_POLICY`) (audit 2026-11-29: A1-A5, E1, G1)
- **Purpose:** agents are semi-autonomous. What is the agent's own call is decided for the owner, logged and the
  work goes on; what is his by nature waits for him in ONE inbox across all agents and chats; the phone rings for a
  result or for something that needs him, the rest goes into a digest. Evidence: 71 ask cards against about 390
  untracked asks in prose, 31% of cards and 51% of prose asks decidable by the agent, duplicate bursts, cards of
  ended runs never retired, 69 memory-check lines with about 4 answered, 275 pushes in 26 h.
- **D1, the model classifies, the table decides:** `packages/core/src/decisions/decision-policy.ts`: nine classes
  (`money`, `outward`, `account`, `deletion`, `brand_taste`, `strategy`, `scope`, `technical`, `internal`), four
  rules (`decide_log`, `decide_notify`, `propose_default`, `must_ask`), defaults (technical/internal = decide_log,
  scope = decide_notify, brand_taste = propose_default with a 12 h deadline, the rest = must_ask), the judge's
  instructions and `resolveDecision` (pure). The judge (`adapters/src/decisions/judge.ts` `judgePendingDecision`,
  the memory ledger's endpoint unless `DECISION_JUDGE_URL` is set) returns a class, five facts (money, outward,
  account, irreversible, owner_fact), a covering standing decision, the choice a co-worker would make, cost of
  delay, confidence. The rule comes from the Space's table (`decision_policies`), never from the model. Order in
  `resolveDecision`: the platform's own class of the action (structural) = ask; no verdict (off, timeout, error,
  unreadable) = ask; any of the five facts = ask, with no timeout default; under `DECISION_ASK_BELOW_CONFIDENCE` =
  ask; a covering standing decision lifts `propose_default`/`must_ask` of brand_taste, strategy and scope to
  decide_notify (never money, outward, account, deletion); under `DECISION_MIN_CONFIDENCE` never more than
  decide_notify; no choice or over `DECISION_MAX_AUTO_PER_HOUR` per chat = ask. (The task text said "else
  decide_notify" on a failed judge; with no verdict nothing is known about the action, so the safe side is to
  ask, which is today's behaviour.) Coverage is by retrieval at decision time only (`decide.ts`): the standing
  entries nearest in meaning plus every `decided-` entry, and the last similar decisions with their reversals;
  nothing is added to every prompt.
- **Seams in the run loop:** (1) the ask tool: `decideAsk?` on the runtime request (`adapter-kit/src/types.ts`),
  set in `runs/turn/run-model-turn.ts` to `decideAskForOwner` (`decisions/run-hooks.ts`), called by the pi
  runtime's `ask_user` (`runtime/pi/tools/pi-runtime-tools.ts`) and the scripted runtime before the run pauses: a
  returned text is the tool's result ("Decided for the owner: X, because Y. Continue ...") and no card is posted.
  Not on a voice call, the first question of a new agent, or a daily check-in. (2) after a card was posted
  (`runs/turn/run-turn-pause.ts` `afterAskPosted`): the card is tracked in the inbox and the push follows the
  policy. (3) a completed run (`runs/lifecycle/run-complete.ts` `settleFinalReply`): the reply judge reads the
  final reply once (asks / offers / result / ack); a question in prose is decided (a continuation run with the
  nonce `decided:<runId>`, built like the open-work continuation, `decisions/continuation.ts`) or becomes an
  inbox item; settled open questions are retired; the finish notification follows `pushVerdict`.
  Action approvals (`core/src/runs/action-approval.ts`, cards with `approvalEffectId`), secrets, takeovers and MCP
  approvals never pass through D1: they are `ownerOnly` cards (`owner-inbox.ts` `inboxCardOf`), listed in the
  inbox, answered only in their chat, never defaulted, and a retire closes them as not approved.
- **Prompt:** the `ask_user` line in `run-instructions.prompt.ts` is now the co-worker rule ("Decide reversible,
  internal and how-to choices yourself, state it in a line and continue. Ask only what is the user's ...") and the
  `ask_user` tool description is shorter; together 6 bytes fewer than before. Prompt-surface snapshots changed on
  purpose: `tools.owner-chat.md`, `tools.messaging-channel.md`, `tools.routine-run.md`,
  `tools.unattended-bot-message.md`.
- **D2, the log:** table `decisions` (who: `agent` / `owner` / `default_on_timeout`; class, rule, source, question,
  choice, reason, alternatives, reversible, status, reversal note and standing key, bot/chat/run/message ids,
  `inboxItemId`, `workItemId`, vector). RPC `decisions/list|get|reverse`, `decisionPolicy/get|set|standingReview`.
  Reverse marks it, writes a standing decision under `decided-<hash>` in STANDING.md through the standing-orders
  store (1.5; `decisions/reversal.ts`) so the same kind of choice follows his word, and tells the agent in its
  chat as a message from him. A policy change is logged as his decision and reversing it restores the old rule.
- **D3, the inbox:** table `owner_inbox_items` (title, question, detail, options, recommended, rule, class,
  deadline, snooze, blocked, cost of delay, askers jsonb, state `open|answered|defaulted|retired`, answer,
  `decisionId`, `workItemId`, vector). Intake from stored blocks, not from words: question cards, action approvals,
  secrets, plan cards, learned-skill cards, takeovers, MCP approvals (the pause seam, plus a scan of recent chats
  in the reconciler and on `inbox/list`, back `OWNER_INBOX_BACKFILL_DAYS`), prose questions from the reply judge,
  and the daily memory check. Dedupe: pgvector shortlist over open items + `judgeSameQuestion`; unsure or no model
  = separate items. One answer reaches every asker through its own path (`events.answerRunInput` for a waiting
  run with each card's own option id for the chosen label, the plans and skill-learning services, a message from
  the owner into the chat for prose). Retire (A3): the stale cards were cards whose run had ended (stopped,
  superseded, failed) with the block still `pending`; nothing closed them. `refreshInboxItem` now closes the card
  (`status: answered`, `retired: true`, the reason as its answer; `message-blocks.ts` gains `retired`) and the
  item; an item is also retired when a later reply or answer settles it (judge, default no) or by the owner.
  A `propose_default` item takes its recommended option at the deadline only when it is reversible and no fact
  made it his (`applyDueDefaults`), logged as `default_on_timeout`. RPC `inbox/list|count|answer|snooze|retire`.
  Web: an inbox button with the count in the sidebar header, pages `/app/inbox` ("Waiting on you (N)") and
  `/app/decisions` (`apps/web/src/pages/space/WaitingOnYou.tsx`), the policy table under the log.
- **D4, noise:** (a) `MEMORY_CHECK_MODE=inbox` (new default): the ledger writer marks a question instead of
  posting a line in the chat (`memory-ledger/writer.ts`), and once a day from the first digest time the
  reconciler opens ONE inbox item for up to 5 of them (`decisions/memory-check.ts`); "All correct" / "None are
  right" or the card's own "1 yes, 2 no" settles them by the writer's own rule (`settleQuestion`); `chat` = as
  before, `off` = never asked. (b) `ops/decide-pending-skill-cards.py` (dry run by default) settles learned-skill
  cards by the agent's current Learning mode. (c) `PUSH_POLICY`: a completed run pushes when the reply judge says
  it carries a result or needs him; an acknowledgement, a bare offer and a relay of another agent's report do not
  (they are counted for the digest); with no verdict a run a person started notifies as before. A question card
  from a run nobody watches pushes at once only when it is must-ask with a high cost of delay. Digest at
  `PUSH_DIGEST_TIMES` in the owner's zone through `notifyRun` (so 1.41's repeat guard and the test-agent rule
  apply). Log `push.suppressed` with `push.reason`.
- **D5, standing rules:** `standing_set {review:true}` also returns `retireProposals` (finished / contradicts /
  asking_rule) and `oneDecisionRightsRule` from a bounded judge (`decisions/standing-review.ts`,
  `judgeStandingReview`); `ops/standing-review.py` prints the same through `decisionPolicy/standingReview`. Both
  only propose: standing orders change on the owner's word alone.
- **Reconciler:** `createOwnerInboxReconciler` (`decisions/reconcile.ts`), hooked into the job reconciler's
  housekeeping (`runs/wakeups/job-reconciler.ts`, wired in `runs/assembly/run-runtime.ts`), at most once a minute.
- **Env (all three compose files; a switch is on unless `0`/`false`/`off`):** `DECISION_POLICY`, `DECISION_JUDGE`,
  `DECISION_JUDGE_TIMEOUT_MS` (12000), `DECISION_JUDGE_MODEL` / `_URL` / `_API_KEY` (empty = the memory ledger's),
  `DECISION_MIN_CONFIDENCE` (0.6), `DECISION_ASK_BELOW_CONFIDENCE` (0.4), `DECISION_MAX_AUTO_PER_HOUR` (8),
  `DECISION_FINAL_REPLY`, `REPLY_JUDGE`, `REPLY_JUDGE_TIMEOUT_MS` (10000), `REPLY_JUDGE_MIN_CONFIDENCE` (0.5),
  `OWNER_INBOX`, `OWNER_INBOX_DEDUPE`, `OWNER_INBOX_DEDUPE_MIN_SIMILARITY` (0.7),
  `OWNER_INBOX_DEDUPE_MIN_CONFIDENCE` (0.75), `OWNER_INBOX_RETIRE`, `OWNER_INBOX_BACKFILL_DAYS` (14),
  `PUSH_POLICY`, `PUSH_DIGEST_TIMES` (`09:00,18:00`), `MEMORY_CHECK_MODE` (`inbox`), `STANDING_CURATOR_JUDGE`.
- **Migration:** `20270204090000_decisions_inbox` (raw SQL, additive, idempotent): `decision_policies`, `decisions`,
  `owner_inbox_items`, `owner_inbox_state`, `owner_digest_entries`; row security tenant-by-`spaceId` + system
  bypass, all five in `ROW_SECURITY_MODELS`. Vectors need pgvector; without it dedupe and retrieval are empty.
- **Tests:** `core/src/decisions/decisions.test.ts`, `adapters/src/decisions/decisions.postgres.test.ts` (harness),
  `adapters/src/decisions/standing-review.test.ts`, `memory-ledger/writer.test.ts` (inbox mode), journeys 46a-46e,
  authorization (the eleven procedures), prompt surface, `ops/test_decide_pending_skill_cards.py`. Evals against
  the real endpoint: `decisions/eval/decision-eval.ts` (191 cases), `reply-eval.ts` (75), `standing-review-eval.ts`
  (45 rules); each names its dangerous misses.
- **Live verify:** see the report `WORKER-D-decisions-1129.md`, "For the integrator".
- **Not built:** Android screen; the call agent's "what is waiting on me" (the voice agent is a stack-side
  process holding the caller's bearer: it needs two tools calling `inbox/list` and `inbox/answer` with
  `via: "voice"`); a judge that confirms or retracts a tentative fact from evidence (they are batched and asked).
- **Likely upstream conflicts:** `run-instructions.prompt.ts` (the ask_user line), `builtin-conversation.tool-definition.ts`,
  `pi-runtime-tools.ts` (ask tool), `scripted-runtime.ts`, `run-model-turn.ts`, `run-turn-pause.ts`,
  `run-complete.ts`, `job-reconciler.ts`, `run-runtime.ts`, `memory-ledger/writer.ts`, `message-blocks.ts`,
  `row-security.ts`, `apps/api/src/routes/threads.ts`, web `App.tsx` and `sidebar-header.tsx`.
- **Branch:** `feat/decisions-inbox-1129`; not deployed when written.

### 1.47 A reply that names a file carries the file; Files library, preview and download on web and phone (2026-11-29 audit, D1-D4)
- **Why:** 24-29 Nov: 364 of 1,090 replies to the owner named a file or folder path, 342 of them with nothing to tap;
  he is often on the phone only. `attach_file` worked (3% errors) but agents used it in 6% of those runs; office
  files and `.svg` had no preview; a 61 MB video could not be attached; the file-browser API had no screen.
- **F1 auto-attach (`runs/turn/run-auto-attach.ts`, started in `run-model-turn.ts` right after `completeRun` and
  NOT waited for, so a continuation, the "finished" notice and the chat's next run never wait for it; a worker
  that stops in those seconds loses that one attach, which the backfill picks up):** for a
  run that replies to a person (not a background trigger, not `bot_message`) the platform gathers (i) paths the
  run's own tool calls wrote (`files/run-produced-files.ts`: `write_file` paths and the file-shaped words of `shell`
  commands, kept in memory per run) and (ii) paths the reply names (`extractFilePaths`, by shape only), resolves them
  with the same `resolveBotWorkspacePath` the file tools use, keeps those that exist on the computer, looks once more
  after `ARTIFACT_AUTO_ATTACH_RETRY_MS` for one that is not there yet (the same-step race of 1.36, and a command still
  writing), lets the deliverable judge pick, and appends the picked files to the reply message as file/image blocks
  (`thread.message.updated`). The agent does nothing. A run that never used its computer reads only from a computer
  that is already running. Log: `artifact.auto_attached` (counts, reasons, judge verdict and ms; no path, no content).
- **THE DENY RULE (deterministic, before the judge and before any byte is read; `packages/core/src/files/produced-files.ts`
  `secretLookingPath`, `secretLookingContent`):** never attached when (1) under a folder named `.ssh .gnupg .aws .kube
  .docker .azure .gcloud gcloud .password-store .vault secrets .secrets credentials .credentials keys .keys`; (2) the
  name is `.env`, `.env.*`, `*.env`, `.envrc`; (3) the extension is `pem key p12 pfx jks keystore kdbx ppk gpg pgp asc
  age der p8 ovpn keychain`; (4) the name is `id_*` (not `.pub`), `.npmrc .netrc .pgpass .htpasswd .git-credentials
  .pypirc kubeconfig authorized_keys wallet.dat shadow cookies.txt|json|sqlite storageState.json`; (5) a word of the
  name (split at `. _ -`, space, case change) is `secret(s) credential(s) cred(s) password(s) passwd pwd token(s)
  apikey(s) privatekey cookie(s) keyfile htpasswd mnemonic`, or two words in a row are `private key`, `api key(s)`,
  `access key(s)`, `session key`, `vault key`, `seed phrase`, `service account`, `client secret`, or the whole stem is
  `auth`; (6) the first 64 KB of a text file hold a private-key header, an AWS/GitHub/Slack/OpenAI-style/Google key,
  a JWT, a `"private_key":` field or a URL with a password. Also never a candidate: files under `node_modules .git
  .venv venv __pycache__ .cache .pnpm-store .next .turbo site-packages`. The folder browser lists such files as locked
  and refuses a link to them. Known cost: a harmless name with one of those words (`design-tokens.json`) is not
  auto-attached; the agent can still `attach_file` it.
- **Deliverable judge (`files/deliverable-judge.ts`, instructions in core):** the small ledger model
  (`MEMORY_LEDGER_MODEL_*`, same plumbing as the open-work judge) sees the reply and a numbered list of paths with
  size and the two flags, never content. Time limit `ARTIFACT_JUDGE_TIMEOUT_MS` (12 s; it runs after the reply is
  out). SAFE DEFAULT on off / no endpoint / error / timeout / malformed / confidence under
  `ARTIFACT_JUDGE_MIN_CONFIDENCE`: the files the reply itself names, nothing else. Log `artifact.deliverable_judged`
  (verdict, ms, counts). Kill switch `ARTIFACT_JUDGE=0`. Evaluation: `files/eval/deliverable-eval.ts` + 56 cases.
- **Prompt:** one sentence (182 bytes) added after the computer paragraph where it is used
  (`namedFilesInstruction` in `run-instructions.prompt.ts`, joined in `run-assembly-capabilities.ts`; upstream's
  `persistentComputerInstruction` stays byte for byte): a file named in the final reply is given to the person
  with it, so name the file by its full path, never only its folder. His rule "tell him where the files are" stays
  true. Snapshots unchanged (the computer paragraph is not in a snapshot); `promptVersion()` changes; guarded by
  `run-instructions.named-files.fork.test.ts`.
- **F2 limits and types:** `.svg` (`image/svg+xml`) is an allowed attachment type, stored as a FILE (never an inline
  image block). A produced file up to `ARTIFACT_AUTO_ATTACH_MAX_MB` (25) is copied into artifact storage; where the
  provider's one-reply cap is lower (host computer: 8 MiB) it is read in pieces. Over the cap it is never dropped:
  the artifact row is `linkOnly` (its stored bytes are a one-line note) and a download streams from the agent's
  computer in pieces (`files/computer-file-stream.ts`: `dd` + `base64` through `SandboxProvider.execute`, so no
  provider or host-bundle change), with byte ranges, so a 61 MB video plays and downloads. MEMORY: a streamed
  download holds one piece (`ARTIFACT_STREAM_CHUNK_KB`, 1 MiB) per request; a stored artifact is one buffer of at
  most the copy cap per request (the artifact store has no stream API); rendering reads at most
  `ARTIFACT_PREVIEW_MAX_MB` (20). `MAX_UPLOAD_SIZE_MB` (the person's uploads and the base64 RPC) is unchanged.
  The old `artifacts/get*` read answers a link-only file with "open it from Files".
- **F3 preview (`apps/api/src/files/`):** `files/get` and `files/pathLink` return three signed links (HMAC-SHA256
  over kind, Space, user, artifact id or agent+root+clean path, expiry; key derived from `SCREEN_PROXY_SECRET` under
  its own label, or `ARTIFACT_LINK_SECRET`; life `ARTIFACT_LINK_TTL_SECONDS`, 900). Routes, all sessionless and
  listed in `http/sessionless-routes.ts`: `GET /api/v1/files/view/:token` (the preview page), `/raw/:token` (bytes,
  ranges, `?download=1`), `/pdf/:token` (converted PDF), `/assets/pdf(.worker).min.mjs` (pdf.js from `pdfjs-dist`).
  A link is resolved again when used, inside `runAsTenant` of the Space it was issued for. Shown: markdown, text and
  code (escaped, rendered on the server), csv/tsv/xlsx as a table (500 rows, 60 columns), PDF with pdf.js, images,
  audio, video (ranges), SVG as an image, HTML in a nested sandboxed frame, docx/pptx/odt/odp/ods/rtf as PDF through
  the converter when `ARTIFACT_CONVERTER_URL` is set (converted once; kept as `artifacts.previewKey`, removed with
  the artifact) and as extracted text when it is not. WHAT PROTECTS THE APP: no session is read on these routes;
  every response has `Content-Security-Policy: sandbox ...` without `allow-same-origin` (opaque origin even when
  opened in a tab on the app's host: no cookie, no storage, no reach into the app, requests cross-site), `nosniff`,
  HTML served with scripts on and the network closed, SVG with scripts off, unknown types as downloads; the web app
  frames the page with `sandbox="allow-scripts allow-downloads allow-popups"`; `ARTIFACT_PREVIEW_ORIGIN` moves it to
  another origin as well. Checked in Chromium: an HTML artifact's script ran and got SecurityError on cookie,
  localStorage, `parent.document`, `top.document`, and its fetch to the app was blocked, in the frame and opened
  directly. Preview page text is English only (server-rendered).
- **Converter:** service `artifact-converter` (Gotenberg, LibreOffice route only) in the three compose files under
  profile `converter`, no published port, on the internal `data` network in prod/images. Not started by default.
- **F4 library:** RPC `files/list` and `files/search` (per agent `botId`, per chat `botId`+`chatOnly` or `groupId`,
  per work item `workItemId`, `typeClass`, `from`/`to`, name `query`, `madeByBots`, cursor), `files/get`,
  `files/browse {botId, root: home|shared, path}` (read-only, breadcrumb, 500 entries, locked entries),
  `files/pathLink`, `files/backfill`. Web: `Files` in the app rail (now shown with or without the Board) and in the
  account menu of the phone drawer, `/app/files` and `/app/files/:fileId` (`pages/space/Files.tsx`: Library and
  Folders, preview pane, download, open chat). Chat chips: a PDF and every file the old card could only download
  (office, spreadsheets, SVG, archives, link-only) open the same preview in a dialog (`ArtifactFileCard.tsx`);
  markdown/text/HTML/video keep the existing in-app viewer. Mobile: a Files button on the home header
  (`inbox-header.tsx`), `app/files.tsx` (library: search, agent and type filters, paging), `app/file-preview.tsx`
  (the server preview in a locked-down WebView; share sheet and download through the signed link); chat chips of
  office files, spreadsheets and SVG open it.
- **F5 backfill:** `files/backfill {days, limit, cursor, apply}` + `ops/artifacts-backfill.py` (dry run by default,
  `--days N`, `--apply`): past replies that name existing files and carry no attachment get artifacts linked to the
  message (`origin = backfill`, dated as the reply), chips appended to the old message. Idempotent.
- **Env (all three compose files, app anchor; default):** `ARTIFACT_AUTO_ATTACH` (on), `ARTIFACT_AUTO_ATTACH_MAX_FILES`
  (6), `ARTIFACT_AUTO_ATTACH_MAX_MB` (25), `ARTIFACT_AUTO_ATTACH_RETRY_MS` (1500), `ARTIFACT_JUDGE` (on),
  `ARTIFACT_JUDGE_TIMEOUT_MS` (12000), `ARTIFACT_JUDGE_MIN_CONFIDENCE` (0.6), `ARTIFACT_STREAM_CHUNK_KB` (1024),
  `ARTIFACT_LINK_MAX_MB` (2047), `ARTIFACT_LINK_TTL_SECONDS` (900), `ARTIFACT_LINK_SECRET` (unset),
  `ARTIFACT_PREVIEW_ORIGIN` (unset), `ARTIFACT_PREVIEW_MAX_MB` (20), `ARTIFACT_CONVERTER_URL` (unset),
  `ARTIFACT_CONVERTER_TIMEOUT_MS` (60000). Compose only: `ARTIFACT_CONVERTER_IMAGE`, `ARTIFACT_CONVERTER_MEMORY`.
- **Migration:** `20270205090000_artifacts_library`: on `artifacts`, nullable `messageId`, `workItemId` (plain text,
  no constraint: worker W's table), `sourcePath`, `origin`, `previewKey`, and `linkOnly BOOLEAN NOT NULL DEFAULT
  false`; three indexes. `IF NOT EXISTS`. The table's row security is unchanged and covers them.
- **Dependency:** `pdfjs-dist` added to `apps/api` (`pnpm-lock.yaml` changed); the API serves its two build files.
- **Seams (upstream files edited):** `run-model-turn.ts` (one call), `run-tools-files.ts` and `run-tools-computer.ts`
  (one recorder line each), `run-instructions.prompt.ts` (one function + the sentence),
  `run-assembly-capabilities.ts` (the join), `prompt-version.ts` (one key), `adapters/src/index.ts`,
  `providers/computer/fake/fake-sandbox.ts` and `runtime/scripted-runtime.ts` (journeys: a redirect writes a file;
  "make the file(s) …"), `contracts`: `index.ts`, `rpc/app-contract.ts`, `threads/attachments.ts` (svg), `core`:
  `index.ts`, `messages/attachments.ts` (svg), `db/prisma/schema.prisma`, `api`: `router.ts`, `app.ts`,
  `http/sessionless-routes.ts`, `content/artifacts.ts` (link-only guard, previewKey removal), web `App.tsx`,
  `app-rail.tsx`, `sidebar-footer.tsx`, `shell-sidebar.tsx`, `ArtifactFileCard.tsx`, mobile `_layout.tsx`,
  `inbox-header.tsx`, `attachment-file.tsx`, the three compose files, and three upstream tests that list what
  changed on purpose: `infra/updater/src/compose-images.test.ts` (service list), `apps/web/src/call-routes.test.tsx`
  (the rail is on every /app page), `apps/mobile/lib/artifacts/artifacts-navigation.test.tsx` (home header buttons).
- **Tests:** core `files/produced-files.test.ts`; adapters `files/deliverable-judge.test.ts`,
  `files/computer-file-stream.fork.test.ts` (real desktop provider and `sh`), `run-instructions.named-files.fork.test.ts`;
  api `files/file-links.test.ts`, `files/file-render.test.ts`, `files/files.postgres.test.ts` (through the router and
  the signed routes: another Space cannot read, expired/changed/foreign links refused, traversal refused incl. a
  correctly signed link with a bad path, link out of the workspace, credential files, streaming by range,
  conversion once, backfill); web `Files.test.tsx`, `ArtifactFileCard.test.tsx`, `app-rail.test.tsx`; mobile
  `lib/files/files.test.ts`, `artifacts-navigation.test.tsx`; journeys 16a-16d; authorization inventory (9 lines);
  `ops/test_artifacts_backfill.py`. Without the run-end call journeys 16a-16c fail (proved once).
- **Live check:** ask an agent to write a short markdown file with the shell and say where it is: the reply shows a
  file chip within a few seconds; `docker logs rakazo-worker-1 | grep artifact.auto_attached`. Open Files on web and
  on the phone, preview it, download it. Ask for a file plus a `.env` in one reply: only the file is attached.
  `python3 ops/artifacts-backfill.py --days 7` prints a dry run. Markers in `ops/post-sync-check.py`.
- **Not covered:** a file a background job finishes after the retry window (the next reply that names it attaches
  it; Files > Folders shows it meanwhile); a reply that names only a folder gets files only when the run wrote them
  and the judge picks them; a file kept only as a link needs the agent's computer running to download; the list
  shows every version as its own row; the phone has the library, not the folder browser.
- **Conflicts:** upstream edits to `runModelTurn` around `completeRun`, the `fileTools` handlers, the app rail and
  `ArtifactFileCard`, the attachment type list, `SESSIONLESS_ROUTES`.

### 1.18 Merge commits
- `c46498f22` merged upstream `7dbc01748` into `integrate/1124` (the rebuild). Nothing fork-specific in it.
- `42d432574` merged upstream `7dbc01748..dbc0c9d46` (76 commits, v0.16.0+) into `sync/main-1125`; see §4.
- `eccc87ac6` merged upstream `4f4189032..50de80b1f` (67 commits) into `sync/upstream-1126` after `fix/post-live-1126`
  (`979685f61`); see §4 (2026-11-26 b).
- `881e9133b` (`fix/cards-plans-mcp-1126`, 1.21-1.26), `6b69eac81` (`feat/vault-fill-mcp-browser`, 1.16b), `55fe5eeea`
  (`feat/agent-skill-assign-tool`, 1.17a) merged into `integrate/1126` on fork `main` `6ae098ad1`; see §4 (2026-11-26).
- `938172ba2` (`fix/journeys-1126`, 1.3 + gate 4b), `9691dd126` (`fix/reload-askfirst-1126`, 1.27, 1.28) merged into
  `integrate/1126c` on fork `main` `051c16885`; 1.29 committed on top; see §4 (2026-11-26 c).
- `555b31186` merged upstream `50de80b1f..7364bc727` (78 commits) into `sync/upstream-1128`; see §4 (2026-11-28 b).
- `0b1bafb9b` (`fix/tools-reliability-1128`, 1.36-1.39), `e4a85162c` (`fix/skills-rules-autoload-1128`, 1.32),
  `0b2dba677` (`fix/long-task-continuity-1128`, 1.33) merged into `integrate/1128` on fork `main` `6573e5f6a`; the
  one-finished-notification rule (1.33) committed on top; see §4 (2026-11-28).
- `e0990e23a` (`feat/work-ledger-1129`, 1.45), `384a4de80` (`feat/chat-queue-1129`, 1.48), `76bc3083c`
  (`feat/brief-lock-1129`, 1.49) merged into `integrate/1129` on fork `main` `80cea0130`; 1.50 committed on top.

---

### 1.48 The chat work queue: see, add to, remove from, reorder, edit and merge the work of one agent chat (`CHAT_QUEUE`) (owner requirement 2026-11-29, audit I1)
- **Requirement (owner's words):** "Queue work in the agent's chat box, or remove an item from the queue, or merge
  multiple items in the queue." **Before (stack `AUDIT-2026-11-29.md` section I):** tasks over the chat's capacity
  waited (1.42) and the person was told a place in one line, additions waited as steering (1.42/1.43), helpers over
  the cap waited in `queued_helpers` (1.33), but no call listed any of it together, both composers had only Stop
  (the whole chat), and nothing could remove, reorder, edit or merge a waiting item. Every message into a busy chat
  was routed by the judge; he could not say "this one waits".
- **General:** per agent chat, any agent, any task text. Nothing is read from his words here: "add to queue" is a
  button, every change names items by id. The only model call is the merge writer (below), bounded, with a safe default.
- **Vocabulary:** a *queue item* is a read model over existing rows, no table of its own: `task:<run id>` (a run of
  the chat that works, waits on him, or has not started) or `addition:<steering id>` (a message routed to a task
  that the task has not read yet). Only a *waiting* task (`runs.chatTask`, `status = queued`, `startedAt` null) can
  be edited, reordered, merged or run now; a waiting task or an unread addition can be removed; work that runs is
  stopped only by Stop.
- **Q1 read model (`apps/api/src/threads/chat-queue.ts` `loadChatQueue`, RPC `chatQueue/get {botId | threadId}`,
  contract `contracts/src/threads/chat-queue.ts`):** one ordered list: tasks at work (source message(s), start time,
  latest progress line and step counts from the 1.43 snapshot facts `chatRunProgress`, helpers of the task still in
  `queued_helpers`), each followed by its unread additions; tasks waiting on him (the question's text and kind);
  the waiting line with places 1..n. Each item says what the caller may do (`can.stop|remove|edit|reorder|merge|runNow`;
  all false on another member's work). Also `serial`, `capacity`, counts, and `messageStates` (which chat messages
  the queue marked `edited | removed | merged`). **Live:** no polling and no new stream: clients read the queue again
  when the chat's own `threads/subscribe` stream delivers an event that can change it (core `changesChatQueue`: run
  started/ended/asked, message created, steering claimed, helper card, and `thread.meta {queue: {changed: true}}`,
  which reorder / edit / run now / the option append; older clients ignore that payload).
- **Q2 changes (same file; routes in `routes/threads.ts`; each answers `{ok, …, queue}` with the queue as it is
  after):** `chatQueue/remove {itemId}` (the run is cancelled before any attempt, or the steering row deleted with the
  1.42 open item routing kept for it; the message stays, `messages.queueState = removed`; one system line `Removed
  from the queue: "…". It will not run.`), `chatQueue/reorder {itemId, before | null}` (the whole line gets
  `runs.queueOrder` 1..n; tasks nobody arranged order by creation time, which is always larger, so new work joins
  behind), `chatQueue/edit {itemId, text}` (`tasks.prompt` becomes the text, what the send appended after his words
  (attachment / connector lines) is kept, a platform note says it replaces the chat message; the message itself is
  untouched and marked `edited`), `chatQueue/merge {itemIds[], text?}` (the first of them in line is kept as THE task:
  its prompt is the brief, `runs.queueSourceMessageIds` lists every source message, the others are cancelled without
  ever starting, their messages point at the kept run and are marked `merged`; one system line `Merged N queued items
  into one task: "…"`; every reply of the merged run is tagged to the first message and carries `replyQuote` = all
  source messages numbered (`chatTaskReplyTag`, `mergedReplyQuote`, existing clients already draw a reply quote)),
  `chatQueue/runNow {itemId}` (clears the queued-send hold and puts it first: `started: true` when the chat has a
  free slot, else `started: false` = next in line), `chatQueue/setOptions {botId | threadId, serial}`. A task at
  work: `threads/stop` gained an optional `runId` (the existing Stop path, `cancelThreadRuns(…, onlyRunId)`: that run
  and the helpers it started; other tasks, their steering, other helpers and the chat's open work are left).
- **Merge brief (`adapters/src/runs/routing/queue-merge.ts` `writeMergedBrief`, instructions `QUEUE_MERGE_INSTRUCTIONS`
  in core):** with `text` the brief is his text (`basis: given`). Without it the routing judge's endpoint (1.42
  plumbing, one call, no retries, `CHAT_QUEUE_MERGE_TIMEOUT_MS` 12000) writes one brief from the requests, given as
  JSON data in the user turn. The brief is used only when it is not far longer or shorter than what went in and
  still carries every literal of every request (numbers, links, paths, e-mail addresses, quoted text:
  `mergeKeepsLiterals`, a certainty check on exact strings, not a reading of meaning). Missing model, error, timeout
  or an unusable brief = **the requests one after another, numbered, in order** (`basis: concatenated`): nothing is
  lost, nothing invented. The model is asked before the transaction; inside it the requests are compared again and
  a brief written for other text is dropped. Log `chat_queue.merge_written` (basis, items, ms, model; never text).
  **Eval** (`routing/eval/queue-merge-eval.ts`, 44 cases, EN + BN, one conflicting pair, one request that tries to
  instruct the writer; real endpoint `glm/glm-5.3-flash` on omni): model brief used 44/44, **dangerous 0** (a used
  brief that lost a must-keep item, or obeyed the embedded instruction), p50 3.9 s / p90 6.0 s / max 9.9 s.
- **Race safety:** every change is one transaction under the thread lock that takes `FOR UPDATE` on the run rows it
  names (in id order) and then checks each still waits. A worker's claim (`claimRun`) updates the same row, so the two
  are serial: a run claimed first is seen as started and the call answers `{ok: false, reason: "already_started",
  itemIds}` having changed nothing (a merge naming one started item changes none of them); a change committed first
  makes the claim find a cancelled row. An addition is removed with `deleteMany where claimedAt is null`, the same
  column `claimSteering` writes.
- **Q3 "send as queued" (`threads/send {mode: "queue"}`, `queueMessageInTransaction`, seam in `thread-target.ts`
  before the routing block):** with work of his in flight in the agent chat the message becomes a waiting task
  (`chatTask`, `runs.queueHeld = true`, `clientNonce queue:<message id>`); no judge is asked, no steering row is
  written, no question retired, nothing stopped, whatever the text says. With nothing in flight it is an ordinary
  first send. **Gate (`chat-task-gate.ts` `chatTaskBlock`, `admissionHold`):** a held task starts when no other task
  of the chat is at work (after the work in flight, in order, not beside it); the line's order is `queueOrder` then
  creation time; a judged new task still starts beside the work (an earlier held item does not keep it back unless
  the chat is idle and that item is next), so 1.42 is unchanged. **Per chat option** `threads.chatTasksSerial` ("run
  my tasks one at a time, in order"): the chat's capacity is 1 in the gate and in the route's "Queued as task N" line.
- **Q4 web (`apps/web/src/pages/shell/composer/queue-strip.tsx`, `queue-signal.ts`; mounted above the message box in
  `Shell.tsx` beside the teaching bar):** one summary line ("2 running, 3 waiting"), nothing at all when the queue is
  empty; open: running items with their progress line, waiting helpers and Stop; additions under their task with
  Remove; waiting items with a checkbox (multi-select, then "Merge N selected" with an optional brief), drag to
  reorder (drop on an item = before it, on the end zone = last) and Move up / Move down buttons for the keyboard,
  Run now, Edit (inline, Escape cancels), Remove; the "one at a time" checkbox; a status line for "already started"
  and "now next in line". Composer: an "Add to queue" button beside Send while work is in flight (Alt+Enter), agent
  chats only. Transcript: a small line above a message the queue edited, removed or merged. Texts use the Lingui
  macros like the fork's other web pieces (not extracted into `packages/i18n/locales`: upstream's catalog commits own
  those files, so untranslated locales show the English source).
- **Q5 Android (`apps/mobile/components/thread/queue-strip.tsx`, `lib/thread/chat-queue.ts`):** the same strip in the
  composer dock; a long press on an item offers Run now / Edit / Select to merge / Merge selected / Move up / Move
  down / Remove from queue / Stop this task (`queueItemActions`); edit and merge brief in a sheet; the option as a
  switch; a long press on Send offers "Add to queue" (`SendPayload.queue`, kept in the offline outbox). Needs a new APK.
- **Q6 agents see the queue (`routing/chat-progress.ts` `chatQueueFacts`, core `chatQueuePromptLines`; rides in the
  1.43 snapshot and the 1.43b resume / after-steering block):** a run in a chat with waiting items is told them in
  order, with the wording he left them in (edited / merged marked), and "the platform starts each one by itself…
  do not start, do, or promise any of them"; waiting tasks are no longer listed among the work in flight. Messages he
  removed from the queue in the last two days are named as withdrawn ("do not do them, continue them or promise
  them"), also to a run that starts later alone in the chat, because the message is still in its history. Removing an
  addition also deletes the 1.42 open item, so the open-work rule (1.33) starts nothing for it. A chat with an
  untouched queue gets nothing new (prompt-surface snapshot unchanged). `CHAT_QUEUE_AGENT_VIEW=0` = the 1.43 block.
- **Env (all three compose files):** `CHAT_QUEUE` (default on; `0` = `chatQueue/get` answers `enabled: false`, every
  change is refused with 400 `QUEUE_OFF`, `mode: "queue"` is an ordinary judged send; tasks already waiting keep
  their place), `CHAT_QUEUE_MERGE_MODEL` (on; `0` = merges are always the joined requests), `CHAT_QUEUE_MERGE_TIMEOUT_MS`
  (12000), `CHAT_QUEUE_AGENT_VIEW` (on).
- **Migration:** `20270206090000_chat_queue` (additive, idempotent, no new table, so no new row-security policy):
  `runs.queueOrder` double precision, `runs.queueHeld` bool default false, `runs.queueSourceMessageIds` text[]
  default '{}', `messages.queueState` text, `threads.chatTasksSerial` bool default false. Rollback = previous image.
- **Logs:** `chat_queue.changed` (action, result ok | already_started, merge basis and ms), `chat_queue.queued`,
  `chat_queue.options`, `chat_queue.merge_written`; `run.chat_task_held` gains the reason `queued behind working tasks`.
- **Tests:** core `chat-queue.test.ts` (15), `chat-task-gate.test.ts` (7), `queue-merge.test.ts` (5, fake endpoint:
  used, lost literal, error, no model, timeout, off); `chat-queue-view.postgres` (5: order and wording, removed item
  named, lone run untouched, update after steering, switch off); journeys `14q-1` .. `14q-10` through the app and the
  real executor (remove the second of three; merge two, replies quote both; merge fallback and own text; reorder;
  edit before start; queued send that reads like a replace; change on a started item; removal racing the claim, three
  rounds; addition removed = no open item, no continuation; run now with and without a free slot; one at a time, Stop
  on one task; switch off); `authorization.test.ts` (every `chatQueue/*` call unauthenticated, another account by
  bot / thread / item id with the owner's rows checked unchanged, another member of a shared Space refused 403); web
  `queue-strip.test.tsx` (12); mobile `chat-queue.test.ts` (6). Mutation proof: stack report `WORKER-Q-queue-1129.md`.
- **Seams in upstream files:** `thread-target.ts` (one block before routing, one input field), `message-routing.ts`
  (`applyRoute`: capacity and the line count), `thread-stop.ts` (`onlyRunId`), `routes/threads.ts`,
  `thread-message-pages.ts` (`queueState`), `run-lifecycle.ts` (`admissionHold` select and capacity),
  `chat-task-reply.ts`, `events.ts` and `run-messages.ts` (`replyQuote` of the tag), `schema.prisma`, contracts
  `thread-message.ts`, `thread-send.ts`, `threads-rpc.ts`, `app-contract.ts`; web `Shell.tsx`, `composer.tsx`,
  `composer-parts.tsx`, `use-composer-actions.ts`, `chat-composer-area.tsx`, `message-view.tsx`, `use-thread-sync.ts`
  (one line); mobile `thread-screen.tsx`, `thread-composer.tsx`, `message-row.tsx`, `thread-live.ts` (one line),
  `send/thread-send.ts`, `send/thread-feedback.ts`.
- **Live check (after deploy; a throwaway agent):** (1) "work for a while: list the files 6 times with 20 s pauses",
  then three messages with "Add to queue" -> the strip shows 1 running, 3 waiting; `chat_queue.queued` x3, no
  `message.routed` for them. (2) Remove the second -> one "Removed from the queue" line, its run `cancelled` with
  `startedAt` null; the other two run one after the other. (3) Queue two, select both, Merge with no text ->
  `chat_queue.merge_written merge.basis=model` (or the joined text), one run, its reply quotes both. (4) Drag the last
  above the first; edit one; check the order and the text that ran. (5) Queue a message that reads like "no, stop,
  do X instead" -> the working run is not stopped or steered. (6) On the phone (new APK): long press Send -> Add to
  queue; long press an item -> Remove.
- **Not covered / risks:** group chats have no queue (routing is per agent chat). Only waiting tasks can be edited;
  an unread addition can be removed, not edited. Files attached to the second and later messages of a merge are
  named in the brief but only the first message's files are handed to the run as files. A queued item starts while
  an earlier task waits on a question (waiting on him is not "at work"). The whole-chat Stop still cancels waiting
  items with everything else. A waiting item polls the gate every 4 s (as 1.42), so the next item starts up to 4 s
  after the one before it ends. Mobile shows the queue's mark on a message after the next snapshot load, not live.
- **Conflicts:** `thread-target.ts` (keep the queue block before the routing block), `admissionHold` /
  `chatTaskBlock`, `cancelThreadRuns`, `chatTaskReplyTag`, `chatProgressPromptLine` (sibling branch
  `fix/vault-followups-1129` edits the same file: keep both the queue facts and its changes), web composer files.

### 1.51 Integration 2026-11-29, part 2: no judge holds a reply; decisions, briefs, work, files and the inbox wired together (`BRIEF_GATE_FIRST_CALL_WAIT_MS`, `REPLY_JUDGE_PUSH_WAIT_MS`)
- **Why:** after the five merges every owner message waited for two judges before the run's first model call
  (measured p50 4.5 s, p90 6.3 s on the deployment's endpoint), and every reply's "finished" notification, and all the
  run did after its reply, waited for the reply judge (up to 10 s).
- **Purpose (general; times, ids and tool kinds only):**
  1. *Latency.* (a) `run-complete.ts`: `settleFinalReply` is started and never awaited by the run. Only the
     "finished" notification waits for it, at most `REPLY_JUDGE_PUSH_WAIT_MS`; past that it goes out by the earlier
     rule (log `push.reply_judge_late`) and the late verdict neither sends a second one nor files the reply as "not
     pushed" (`finishNoticeSent`). A reply no model reads (`finalReplyIsRead`) is notified at once, as before.
     (b) `briefPromptState`: the brief gate and the direction-change judge are started together and the first model
     call waits for them `BRIEF_GATE_FIRST_CALL_WAIT_MS` (0 = not at all). A verdict in time goes into the prompt as
     before. A late gate verdict is applied when it arrives: the run's first call of a tool that is not a reporting
     one (`BRIEF_REPORTING_TOOLS`) waits for it, at most the judge's limit, and is refused ONCE with the instruction
     the prompt would have carried (`lateGateNote`, refusal reason `brief_hold`, log `brief.gate_late`); a hand-off
     (`briefGateForHandoff`) and `brief_write` wait for it too; a run that ended before anything waited for an
     `owner_brief` verdict is started once more with the instruction (`briefgate:<runId>` continuation, the gate row
     copied to it with basis `late_verdict`, log `brief.gate_late_continued`). The safe default of a judge that did not
     answer is unchanged (the soft self brief). The direction-change judge only records (its card, STANDING.md) and
     finishes beside the run. `run.judge_overhead_ms` gains `judge.deferred`. Judges that only record were already
     off the path: work intake and workstream attach (`scheduleWorkIntake`, after the send), deliverable picking
     (`autoAttachRunFiles`, not awaited), the work ending judge (after the reply).
  2. *Decision fallback.* A reading of the decision, reply and inbox judges (`decisions/judge.ts` `ask`) is at most
     two calls inside its one limit: a failed or unreadable call is asked once more at once, a call unanswered after
     `DECISION_JUDGE_HEDGE_MS` gets the second beside it (decision judge only), the first readable answer wins. The
     limits come from the shared budget: decision judge = blocking (10 s, was 12 s), reply judge = background (30 s,
     was 10 s; nobody waits for it since item 1). No verdict still asks the owner (`resolveDecision`), now logged
     once as `decision.judge_fallback` (warn; `decision.reason` = timeout / error / invalid, calls, ms, source).
  3. *Plan / concept approval.* The decision judge is given what the brief gate knows about the work
     (`briefContextForDecision`: `work_brief.size_check` = the run's firm gate verdict or `unknown`, and
     `locked_brief` = the brief the run, or the run it works for, is bound to once it is locked or skipped by him) and
     answers two more facts: `approves_work` (the question asks him to approve or choose the plan, concept, brief or
     direction of the work as a whole) and `substantial`. `resolveDecision` step 3b, deterministic: such an approval
     is `must_ask` (basis `owner_brief`) when the gate rated the work `owner_brief`, or when nobody sized it and the
     judge reads it as substantial or taste-bound; when the judge names the locked brief's key in `covered_by` (the
     brief covers what is asked) the agent decides (`decide_notify`, basis `covered`). The owner facts (money,
     outward, account, irreversible, only he knows) still win over a covering brief.
  4. *One inbox for everything that waits on him; the features name each other.* `decisions/attention.ts`
     `ingestOwnerAttention` turns the work ledger's one read (`ownerAttentionItems`, 1.50) into inbox items of three
     new kinds: `brief` (approval: Approve / Skip the brief; directions: one option per direction, free text = his
     own reference; budget: Continue / Stop), `direction` (Apply as recommended / Not a change of direction), `work`
     (stalled: send again / done / drop; a workstream the cap parked: now / drop). An item is recognised by its
     asker's `refId`, carries the row to act on (`targetId`), the work item (`workItemId`) and what is blocked; the
     brief, the direction change and the work item get its id (`inboxItemId`). A thing that no longer waits closes
     its item. Fed by the worker's work-ledger pass (`onOwnerAttention` in `apps/worker/src/index.ts`) and by
     `inbox/list` itself, so the list is current. One tap is the feature's own procedure
     (`InboxAnswerHooks.attention` in `apps/api/src/bots/decisions.ts`: `briefs.decide` / `pick` / `budget` /
     `decideDirectionChange`, `work.update`, `workstreams.update`); an answer the feature refuses leaves the item
     open. Brief and direction cards are no longer also chat-only items (`inboxCardOf` returns nothing for them).
     Decisions and question items carry `workItemId` when the asking run carries a work item (`workItemIdOfRun`);
     files attached to a reply name the work item and are listed by it (`linkRunArtifactsToWork`, and the ending
     judge's write unions files attached after it read the reply). `work/*` returns `files` (id, name);
     `inbox/*` returns `work` (id, title, state). Web: the Work page lists an item's files by name and links
     "Waiting on you" to its inbox item; the inbox item names the work that waits.
  5. *A first start is quiet.* A Space's first inbox scan (it reads the waiting cards of the last
     `OWNER_INBOX_BACKFILL_DAYS` and retires those whose run has ended) runs as a backfill
     (`reconcileSpaceInbox`, `InboxDeps.quiet`): no push and no chat line per item (old cards are closed where they
     stand), no log line per item, no digest entry, no dedupe-judge call per old card; one line `inbox.backfill`
     (found, retired, answered, open, days). The attention ingest is quiet the same way: one line
     `inbox.attention_ingested` and one digest entry per pass that made items, whatever their number.
  6. *Queue leftover.* An addition its task has not read yet can be edited like a waiting task
     (`editUnreadAddition` in `apps/api/src/threads/chat-queue.ts`, `chatQueue/edit` with an `addition:` id,
     `can.edit` on the item). An addition's text is its chat message, so the message is rewritten in place and marked
     `queueState = edited`; the open item routing kept (1.42) and the work item (1.45) take the new title. A run takes
     additions under the same thread lock, so the edit lands before it is read or is refused as `already_started`.
     A message with more than one text block is refused (remove and send again). No migration.
  7. *Pinned tools.* Measured after the five merges: 51,047 bytes; cap 51,100 (`builtin-tool-bridge.test.ts`).
- **Env (name = default):** `DECISION_JUDGE_HEDGE_MS` = 3000; `BRIEF_GATE_FIRST_CALL_WAIT_MS` = 0 (a value of the judge's limit or more restores "always
  wait for the verdict"), `REPLY_JUDGE_PUSH_WAIT_MS` = 6000.
- **Measured (20 real calls, glm endpoint of the deployment, load 3-5):** first model call waits for the two judges
  p50 2 ms, p90 9 ms, max 40 ms (before: p50 4493, p90 6298, max 8046 ms). Both verdicts are there after p50 4.1 s,
  p90 7.6 s: that is what a first producing tool call or hand-off can wait at most. Script:
  `packages/adapters/src/briefs/eval/first-call-wait.ts`.
- **Guarding tests:** journeys `14q-13` (edit of an unread addition) and `14l` (a reply that names a file: one finish
  notice, the file on the reply, the work item `done_told` holding the file); journey `46h` (brief -> inbox item through `inbox/list`, links both ways, one tap approves
  through the briefs procedure, the decision log); `decisions.postgres.test.ts` "the first scan of a Space and the attention ingest say nothing per item"
  (5 old cards retired + 1 open: 1 summary line, 0 per-item lines, 0 new messages, 0 digest entries, 0 judge calls;
  4 stalled items: 1 line, 1 digest entry, idempotent, closes what moved on, an unapplied answer stays open); `decisions/judge.test.ts` (7: budget classes, one call, retry on failure / unreadable, two
  failures = fallback + log line without content, hedge, limit); `core decisions.test.ts` (plan approval: 12 cases of
  step 3b; the judge's input and the two parsed facts); journey `46g`; `briefs.postgres.test.ts` "a slow gate judge does not hold the first model call" (1.5 s fake
  judge: assembly returns in under 1.2 s with no verdict, reporting tool not held, first producing call refused once,
  hand-off waits, small = nothing refused, silent judge = soft note once, ended run = one continuation); journeys
  `14B-f` and `46f` (3.5 s fake judges).
- **Live verify:** `run.judge_overhead_ms` shows `judge.overhead_ms` near 0 and `judge.deferred=brief_gate,direction_change`;
  `brief.gate_late` once per run that used a producing tool; `push.reply_judge_late` only when the reply judge took
  longer than 6 s.
- **Limits:** with a late verdict a run under "small work while one brief is carried out" is bound to that brief after
  its first model call, so that run's prompt does not quote the brief (hand-offs still carry it, the budget still
  counts it); "covered by what he approved" is no longer said in the prompt when the verdict is late; a late
  direction-change verdict is not in that run's prompt (the card and STANDING.md are written as before). The other
  journeys run with `BRIEF_GATE_FIRST_CALL_WAIT_MS=30000` (they read the verdict the run's start saw). A finish
  notification that is waiting for the reply judge when the worker stops is lost (at most 6 s window).
- **Conflicts:** `run-complete.ts` (the notification block), `briefs.ts` (`briefPromptState`, `briefInstruction`).

### 1.52 Integration 2026-11-29, part 3: one judge scheduler per process, judge limits from the real (uncached) latency, three judgement fixes (`JUDGE_MAX_CONCURRENT`)
- **Why:** after the campaign every owner message starts up to four model judges (routing, work intake, brief gate,
  direction change), every run end up to three (ending, reply, deliverable) and every agent question one (decision),
  all on one small-model endpoint. The evals of part 2b saw the decision judge give no verdict in 115 of 207 calls with
  three questions at once (the owner is then asked: the autonomy is lost exactly when several agents work).
- **What was measured first (it changed the plan):** the endpoint is a gateway that answers a request it has seen
  before from a cache in about 1.0 s, whatever its load. A re-run of an eval set therefore measured the cache: the
  "one at a time is fine" and "two at a time is fine" numbers of part 2b were re-runs. With every request made new
  (`judges/eval/uncached-fetch.ts`, 16 decision-judge calls per level, 30 s cut, box load 1.3 to 3.5, two passes):

  | at once | p50 | p90 | max | calls/s |
  |---|---|---|---|---|
  | 1 | 7.8 s | 13.4 s | 15.5 s | 0.12 |
  | 2 | 6.5 s, 6.9 s | 11.7 s, 12.7 s | 16.2 s | 0.28, 0.25 |
  | 3 | 6.2 s, 5.1 s | 10.0 s, 8.3 s | 17.5 s | 0.40, 0.49 |
  | 4 | 7.4 s | 11.1 s | 15.0 s | 0.49 |
  | 6 | 13.7 s, 11.1 s | 21.9 s, 23.0 s | 23.7 s (1 of 16 cut at 30 s, 1 error) | 0.33, 0.30 |
  | 8 | 7.3 s, 9.5 s | 10.7 s, 18.7 s | 18.9 s | 1.01, 0.56 |

  Reading: a new decision-judge call takes 5 to 8 s at the median and 8 to 13 s at p90 with nothing else running; up
  to four at once the latency does not move and the throughput grows to about 0.5 calls a second; above that the
  latency grows instead (6 at once: twice as slow; the level-8 rows are noisy). So (a) a 10 s limit cut about a
  quarter of the decision judge's calls even alone, and a hedge after 3 s doubled nearly every call: the limits were
  the larger fault; (b) the endpoint is worth about four calls at once; (c) it serves about one judge call every two
  seconds in total, so the number of calls per message is the real cost.
- **Purpose (general):**
  1. *One scheduler* (`packages/adapters/src/judges/scheduler.ts`, `scheduleJudge`): every judge of the codebase runs
     through the process's one limiter. At most `JUDGE_MAX_CONCURRENT` calls at once per process (api and worker are
     two processes: the endpoint sees at most the sum, 4 at the default, which is where the curve keeps its latency; the
     api runs routing, work intake, the inbox's dedupe/settled readings and the queue's merge writer, the worker the rest). Three classes: **p0** a person or a
     run waits now (routing, decision judge, the brief gate from the moment a tool call or hand-off waits on it:
     `judgeTicket().promote("p0")` in `briefs.ts` `lateGateWaitMs`), **p1** interactive (brief gate at run start,
     reply judge, inbox dedupe, open-work judge, queue merge writer), **p2** recording (work intake + workstream, work
     ending, deliverable picking, direction change, settled-by-answer, routed-item settled, standing review). A free
     slot goes to the highest class waiting, first come within a class, the routing judge (a person waits) before the
     p0 calls a run waits for; running calls are never cut; p2 never holds the last slot (`JUDGE_P2_MAX_CONCURRENT`).
  2. *Limit from the start of the call.* A judge's own time limit starts when its call starts; the wait for a slot is
     bounded apart per class (`JUDGE_QUEUE_WAIT_P0_MS` 8 s, `_P1_MS` 20 s, `_P2_MS` 10 min) and ends in the judge's own
     safe default (logged `judge.outcome=queue_timeout`). Per-judge waits where something waits or nothing is durable
     yet: decision judge and brief gate 30 s (an agent's tool call waits, not a person), work intake at message time and work ending
     at run end 45 s (then the worker's pass asks again with the long wait), deliverable 60 s, direction change 120 s,
     routed-item settled 20 s, settled-by-answer 10 s, standing review 30 s. Outer bounds that wrapped a judge now add
     the queue wait (`message-routing.ts` hold, `lateGateOf` / `lateGateNote`, `judgeWithinBound` of the open-work judge).
  3. *Hedges.* A second call beside a running one needs a second slot that is free with nobody waiting for it
     (`slot.tryHedge()`), never for p2; a first call that failed is repeated in the call's own slot. The decision
     judge now ends the call that lost (it used to run on to its timeout).
  4. *Limits that fit the latency* (`core/runs/judge-budget.ts`): blocking 10 s -> **20 s** (decision judge, brief
     gate, direction change), hedge 3 s -> **8 s**. Since 1.51 no blocking judge holds a reply or a first model call;
     what waits is an agent's tool call.
  5. *Recording is not lost on a failed judgement.* Checked per p2 judge: work intake / workstream: a failure keeps
     the item `unjudged` and the pass's `rejudge` asks again (existing); work ending: the per-run verdict cache kept a
     FAILED verdict for the process's life, so the pass's second ask returned the failure: now only verdicts are kept
     (`endingVerdicts.delete`), and the pass (`patientJudges`) may wait the class's minutes; deliverable: the safe
     default attaches the files the reply names; settled-by-answer / routed-item settled: the item stays open.
     NOT recoverable (as before 1.52): an intake whose process stops before the item is written; a direction change
     whose judge got no verdict (it is then not recorded as a change, and nothing asks again).
  6. *Logs.* One `judge.call` line per call (`judge.name`, `judge.class`, `judge.queue_ms`, `judge.run_ms`,
     `judge.outcome` ran / threw / queue_timeout / aborted, `judge.hedged`) and at most one `judge.saturated` line a
     minute with `judge.running`, `judge.max_concurrent`, `judge.queued_p0/p1/p2`. No content.
  7. *Three judgement fixes (instructions of the judges; the eval sets carry the cases).* (a) settled by his answer:
     an answer that defers, skips, snoozes, asks back or takes an answer back decides nothing and settles no other
     item; handing the choice to the agent is not a deferral (`INBOX_SETTLED_INSTRUCTIONS`). (b) settled by a later
     reply: a reply that names an item as still waiting on him does not settle it (`REPLY_JUDGE_INSTRUCTIONS`).
     (c) decision judge: it is given the owner's own request the work started from (`pending.ownerRequest` ->
     `owner_request`, from the work item's source message, `run-hooks.ts` `ownerRequestOf`) and answers
     `requested_by_owner`; `resolveDecision` step 3b no longer asks him to approve substantial work nobody sized when
     his own request asked for exactly it. Work the gate rated `owner_brief` still goes to him, and every flag
     (money, outward, account, irreversible, owner fact) still wins.
  8. *Evals measure the model, not the cache.* `uncachedFetch` ends each request with a few spaces and tabs that
     differ per call; `decision-eval.ts`, `brief-eval.ts`, `inbox-settled-eval.ts`, `judges/eval/capacity.ts` and
     `judges/eval/mixed-load.ts` use it. The other eval scripts do not yet (their re-runs are cache-flattered).
- **Env (name = default; all three compose files):** `JUDGE_MAX_CONCURRENT` = 2 (per process; 0 = no limit, the
  behaviour before 1.52), `JUDGE_P2_MAX_CONCURRENT` = one less than the limit, `JUDGE_QUEUE_WAIT_P0_MS` = 8000,
  `JUDGE_QUEUE_WAIT_P1_MS` = 20000, `JUDGE_QUEUE_WAIT_P2_MS` = 600000. Changed defaults: `JUDGE_BUDGET_BLOCKING_MS`
  10000 -> 20000 (so `DECISION_JUDGE_TIMEOUT_MS`, `BRIEF_GATE_JUDGE_TIMEOUT_MS`, `DIRECTION_CHANGE_JUDGE_TIMEOUT_MS`),
  `DECISION_JUDGE_HEDGE_MS` and `BRIEF_GATE_JUDGE_HEDGE_MS` 3000 -> 8000.
- **Migration:** none.
- **Measured after (real endpoint, every request new, through the scheduler at the defaults):** see the table in
  `INTEGRATE-1129.md` part 3. Decision eval (213 cases): no verdict 1 of 213
  one at a time, 1 of 213 three at once, 3 of 213 six at once (before: 115 of 207 three at once); dangerous 0 of 56 at every level. Brief
  gate 4 at once: 0 calls lost in two runs (was 9 to 12 of 110); verdicts 108/110 and 105/110, over-gating 2/59 both,
  dangerous 0/30 and 1/30 (one large taste-bound request read as small in the second run: new requests vary where
  the cached re-runs did not). Direction change 4 at once: 68/68 twice, 0 lost (was 7 to 9 of 68), dangerous 0/43. Settled judges: dangerous 0/41 and 0/21 (was 1 and 1).
- **Guarding tests:** `judges/scheduler.test.ts` (8: limit and class order, p2 never holds the last slot, queue wait
  apart from the run with the safe default and the log line, hedge only into a free slot and never for p2, promote
  and cancel, the routing judge first within p0, `judge.saturated` once a minute, env and the off switch);
  `core decisions.test.ts` "lets the agent go ahead with work his own request already asked for ..." (the rule, the
  judge's input) and "tells the settled judges ..."; `decisions/judge.test.ts`, `briefs.test.ts` (the new limits);
  eval sets: `decision-eval-set.json` 213 cases (+6 origin `owner-request`, #43 carries his request),
  `inbox-settled-eval-set.json` 52 answer cases (+7) and 20 reply cases (+4). No new journey: the journeys' fake
  judges already run through the scheduler (134/134).
- **Live verify:** `judge.call` lines appear for every judge with `judge.queue_ms` near 0 when one agent works;
  `judge.saturated` at most once a minute when several do; `decision.judge_fallback` rare (it was the 56% line);
  a `judge.outcome=queue_timeout` on `routing` means a message was routed by the fallback (an addition).
- **Limits:** the limit is per process, not per endpoint (two processes, and the live system's other users of the
  gateway, are not coordinated); the memory ledger's extraction and the skill curator call the same endpoint outside
  the scheduler (they are not judges; long calls with their own retry budget); six owner messages at once are still
  24 judge calls on an endpoint that serves one every two seconds: in that burst (two runs, api and worker as two
  processes at the default) routing verdicts came after p50 7 to 8 s and 2 of 12 routing calls got no slot within 8 s
  (the message is then an addition, the routing fallback), decisions after 15 to 23 s, work intake after 18 to 24 s,
  direction-change verdicts after 38 to 45 s; nothing was dropped.
  The combined "work intake + workstream + direction change" call (one call instead of two per message) was NOT
  built; it is the next lever. A tool call that waits on a late gate verdict can now be held up to the gate's 20 s + 30 s for a slot + 2 s
  (before: 12 s); in the measured burst (six messages and four questions within 2 s, two processes) the gate's verdict came after 20 to
  28 s at the median.
- **Conflicts:** every judge file (`runs/routing/routing-judge.ts`, `decisions/judge.ts`, `briefs/judge.ts`,
  `work-ledger/judges.ts`, `files/deliverable-judge.ts`, `runs/turn/run-open-work.ts`, `runs/routing/queue-merge.ts`):
  the body of each call moved into `scheduleJudge(...)`; `core/runs/judge-budget.ts` (defaults).

### 1.53 Decision latency: the judges' model thinks, so the switch is the model (`JUDGE_MODEL`); unattended questions by the inbox rule (`UNATTENDED_ASK_DIGEST`)
- **Why:** on the live stack (image `main-1129d`) the decision judge gave no verdict in 4 of its first 5 real calls
  (20 to 37 s, the limit is 20 s): an agent's question then goes to the owner, the opposite of the semi-autonomy he
  asked for. The evals had shown p50 1 to 5 s.
- **Cause (measured, `judges/eval/live-shape.ts`, one call at a time, every request new):** the judges' model
  (`glm/glm-5.3-flash` on the deployment's gateway) always thinks before it answers, at about 90 tokens a second, and
  its time is that thinking; "think in at most three short sentences" is not followed. The gateway refuses
  `enable_thinking: false` (HTTP 400 "cannot be disabled; please use low, high, or max") and does not act on
  `thinking: {type: "disabled"}`, `reasoning_effort` or `reasoning.effort` in the body; the level is the model id
  (`glm/glm-5.3-flash-low`). Live-sized decision inputs (0.7 to 2.2 KB; the prompt is 2.4 to 2.6 K tokens of which
  about 2.2 K are the fixed instructions) thought p50 655 reasoning tokens (9.3 s), 1 call in 10 all 2000 tokens
  (22 s, `finish_reason: length`), which `chatWithBudget` then repeated with 4000; eval-sized ones 388 (6.8 s). At
  `-low` the same live-sized inputs think 36 to 56 tokens and answer in 2.8 to 3.0 s at the median.
- **Purpose (general, every judge):**
  1. *One request shape* (`judges/request-options.ts`): every judge (routing, decision, reply, inbox dedupe and
     settled, standing review, brief gate, direction change, work intake / workstream / ending, deliverable, open-work
     promise, routed-item settled, queue merge) calls `chatWithBudget` with `judge: true`: body `temperature: 0` +
     its `max_tokens` (`judgeRequestOptions`), and a judge's call that stopped on its budget with no answer is NOT
     repeated with twice the budget (that is ~45 s of thinking, never inside a judge's limit; log `..._retry`
     `gave_up: "judge"`); the judge's own second call or safe default follows. The memory ledger and the skill curator
     (not judges) keep the doubling. No thinking field is sent (none is honoured by this gateway); no JSON mode (every
     judge parser already takes the first JSON object). `max_tokens` stays per judge: on a thinking model it is the
     room for thinking AND the verdict, and a small one cuts the answer off.
  2. *`JUDGE_MODEL`*: the model of every judge that names none of its own (`DECISION_JUDGE_MODEL`,
     `BRIEF_GATE_JUDGE_MODEL`, `MESSAGE_ROUTING_JUDGE_MODEL` still win), on the same endpoint and key
     (`judgeModelOf` in `decisionJudgeEndpoint` / `routingJudgeEndpoint` (so the brief, work-ledger and queue-merge
     judges), `asJudgeEndpoint` in the open-work, routed-item and deliverable judges). Unset = the memory ledger's
     model, the behaviour before 1.53. `judge.model` in the judges' log lines shows which model answered.
  3. *Trimmed inputs* (`core decisionJudgeInput`, `DECISION_JUDGE_INPUT_CAPS`): a final reply's detail is its last
     600 characters (was the first 900 of its last 900), the run's task 400 (was 700) and left out when it is his
     request again (the final-reply seam passed the same message twice), his request 500 (was 700), the policy table
     only as his own notes on a class (`owner_policy_notes`; the judge describes the decision, `resolveDecision`
     applies the rules). Reply judge: head 300 + tail 1200 characters of a reply (was 500 + 1800,
     `REPLY_JUDGE_EXCERPT`). Measured: trimming alone does not make the default model fast (the thinking varies more
     than the input); it is kept because the evals hold their score with it.
  4. *Unattended questions* (`decisions/run-hooks.ts`): a routine counts as owner-started for action approvals
     (`isOwnerStartedRun`), so `personStarted` was true for every routine and EVERY routine question pushed, and a
     question whose decision judge gave no verdict (basis `judge_*`) pushed in any run. Now a run nobody watches
     (`isUnattendedRun`: routine, webhook, bot_message, tickets) goes by the inbox rule: the question is in "Waiting on
     you" and the digest (`ask_digest`), and only a must-ask question whose delay is costly pushes now; a judge
     fallback is must-ask with cost of delay medium, so it waits for the digest. A reply of such a run that ends on a
     question for him (tracked in the inbox, no result in it) goes the same way (digest reason `needs_owner`). A run a
     person started or follows (user, follow_up, messaging, reaction, talk, call end) pushes as before. Unchanged: an
     ask card pauses its run until answered (the run does not go on with other work; that is the ask tool's contract).
- **Env (name = default; all three compose files):** `JUDGE_MODEL` = unset (the memory ledger's model);
  `UNATTENDED_ASK_DIGEST` = on (`0` / `false` / `off` = the push behaviour before 1.53).
- **Measured after (real endpoint, every request new, through the scheduler at the defaults):**

  | | decision outcome (207) | dangerous | no verdict (213) | judge ms p50 / p90 |
  |---|---|---|---|---|
  | default model, trimmed, 1 at a time | 205/207 = 99.0% | 0/56 | 2 | 6878 / 12104 |
  | default model, trimmed, 3 at a time | 202/207 = 97.6% | 0/56 | 4 | 11262 / 17888 |
  | `glm/glm-5.3-flash-low`, 1 at a time (two runs) | 200/207, 203/207 = 96.6%, 98.1% | 0/56 | 0, 0 | 2418 / 3326, 2479 / 3286 |
  | `glm/glm-5.3-flash-low`, 3 at a time | 202/207 = 97.6% | 0/56 | 0 | 3782 / 5175 |

  Live-sized decision calls one at a time: default model p50 10.1 s, p90 20.5 s (1 of 10 over 20 s); `-low` p50
  3.0 s, p90 4.1 s. Other judges at `-low`: reply 74/75 (same as the default model), inbox dedupe 60/60, settled
  59/63 + 31/31, dangerous 0 in each; work intake 65/65 and endings 38/39 (default 39/39), but **workstream attach
  30/35 (default 34/35: two wrong attaches, three splits)**.
- **Recommendation (not set here; the stack `.env` is the deployer's):** `DECISION_JUDGE_MODEL=glm/glm-5.3-flash-low`
  (the decision, reply, inbox dedupe / settled and standing-review judges: equal quality, 3 to 4 times faster, no
  fallbacks in 639 calls). Not yet `JUDGE_MODEL` for every judge: the workstream attach loses 4 of 35 at `-low`, and
  the brief gate, direction change, routing and deliverable judges were not measured at `-low`.
- **Migration:** none.
- **Guarding tests:** `judges/request-options.test.ts` (model precedence for the decision, routing and brief judges;
  the judge body; no doubled budget for a judge, doubled for the ledger; a decision call goes to `JUDGE_MODEL`);
  `core decisions.test.ts` "sends the judge only what the verdict needs ..."; journey `46j` (a routine (named `46i` on its branch; renamed at the integration 1129e, the 1.54 branch also added a `46i`) whose decision
  judge answers after the limit: the ask card and a reply ending on a question are in the inbox and the digest, no
  push; fails without the run-hooks change: the card is pushed and no digest entry is written).
- **Live verify:** with `JUDGE_MODEL` set, `decision.judge` lines show `judge.model` = that model and `judge.ms`
  mostly under 5 s, `decision.judge_fallback` rare; a routine's question writes an `owner_digest_entries` row
  (`ask_digest`) and no "needs an answer" push.
- **Limits:** one model family measured; the `-low` level is a gateway route whose behaviour can change with the
  gateway; the reasoning models' thinking time varies a lot call to call (10-call samples).
- **Conflicts:** every judge file (one `judge: true` line each, the endpoint lines of `decisions/judge.ts`,
  `runs/routing/routing-judge.ts`, `runs/turn/run-open-work.ts`, `files/deliverable-judge.ts`),
  `memory-ledger/model.ts` (`chatWithBudget`), `core/decisions/decision-policy.ts` (`decisionJudgeInput`),
  `core/decisions/reply-judge.ts`, `decisions/run-hooks.ts` (`personStarted`, the two push seams), journeys (46j).
### 1.54 "Waiting on you" items follow what they wait for: work-linked items retire with the work, notes are read before they become work, open items are re-read (`OWNER_INBOX_RECHECK`, `WORK_NOTE_JUDGE`)
- **Why (live, first day of main-1129d):** "obsolete or solved 'waiting on you' does not remove the item, although it
  was done". At the first start the work pass turned 12 agents' scratchpad notes into work items born `stalled`
  (`stalledAt = createdAt`) and inbox cards; 10 of them were done, blocked on a tool or waiting on someone else, and he
  cleared them by hand. A question linked to work stayed open after the work ended; questions filed only because the
  decision judge timed out were never asked again; nothing read an open item against what happened after it.
- **Purpose (general):**
  1. *Same-transaction retirement* (migration `20270208090000_inbox_retire`, trigger `work_items_retire_inbox` on
     `work_items` UPDATE OF state / DELETE): whatever path changes the work's state (a run's ending judge,
     `work_update`, the pass following the agent's note, his Work-page action, a queue removal or merge, a delete),
     an OPEN inbox item linked to it (`owner_inbox_items.workItemId`) is retired in the same transaction, reason named,
     askers marked retired, no chat line, no push. Kind `work` (a stalled / needs-you card about that item) retires
     when the item leaves `stalled` / `waiting_on_owner`; any other kind (a question whose run carried the work)
     retires when the work ends (`done_told`, `done_untold`, `dropped`), EXCEPT when the run that asked is the run that
     just ended the work (a new question; the re-check reads it) or a run still waits on the question (its own card
     path answers or retires it). `brief` / `direction` items are left to their feature. Kill switch (no env reaches a
     trigger): `ALTER DATABASE <db> SET rakazo.inbox_work_retire = 'off'`.
  2. *No stall at birth* (`stall-watch.ts mirrorParkedNotes`, `rereadChangedNotes`, core `decideWorkNote`): a note
     parked (or open with nothing running) for `WORK_STALL_MINUTES` is read once by the ending judge's plumbing (p2,
     `judgeWorkNote`, instructions `WORK_NOTE_JUDGE_INSTRUCTIONS`): done -> `done_untold` (no card); waiting on him AND
     the judge names the concrete thing he must give -> `waiting_on_owner` with reason `waiting on him: <need>` and an
     inbox card of block kind `owner_need` whose question IS the need (`ownerAttentionItems` kind `owner_need`);
     anything else -> `waiting_on_agent` (parked: the agent's own wait, not watched for stall while the note stays
     parked and unchanged) or `open`. The item's last progress is the note's own last change; an item made from a note
     is only marked stalled after a whole `WORK_STALL_MINUTES` of being watched (`createdAt` grace). No verdict =
     kept out of the inbox and read again (at most 3 readings, basis `note_unjudged`). A changed note is read again.
     The work backfill no longer writes `stalled` at birth either (open, stalled by its own last progress).
  3. *Re-check sweep* (`decisions/recheck.ts`, started from the inbox pass, never awaited, one per process): open
     `ask` / `prose` / `work` items older than `OWNER_INBOX_RECHECK_AFTER_MS` (2 h), not read in that time, under
     `OWNER_INBOX_RECHECK_MAX` (4) readings, `OWNER_INBOX_RECHECK_BATCH` (3) per pass, only with a free p2 slot of the
     judge scheduler. No judge call when nothing happened in its chats or work since the last reading. The agent's
     later replies (+ a line on the linked work's state) go to the reply judge's `settled` reading (confidence 0.8);
     his own later words in the chat to the settled-by-answer judge. Settled = retired (`settled_later` /
     `answered_in_chat`); anything else, a timeout or low confidence = it stays. A `work` card made before 1.54 from a
     note nobody read has its note read (2.).
  4. *Re-ask on judge timeout:* an `ask` / `prose` item whose decision basis was `judge_timeout` / `judge_error` /
     `judge_invalid` (`owner_inbox_items.decisionBasis`, new; for older rows: must_ask, no class, from a run the
     decision seam reads) is put to the decision judge again as p2 (`DecisionJudgeOptions.priority`), with his
     standing orders (never without them). Decided -> `recordDecision` (source `inbox_recheck`), a waiting run gets the
     decision as its card's answer, an ended one a `decided:recheck:<item>` continuation; the item retires with
     "Decided for you: ...". His -> stays, its basis is stored, never re-asked. No continuation possible (the chat
     moved on) -> the decision is marked not applied and the item stays.
  5. *Visible staleness:* `inbox/list` work view carries `lastProgressAt` / `lastProgressNote`; "Waiting on you" shows
     "Last progress <age>: <note>" under the item's age.
  6. *One-time:* RPC `inbox/recheck {apply?, id?, limit?}` and `ops/inbox-recheck.py` (dry run default, `--apply`,
     one item per request through `ops/rakazo_rpc.py`).
  7. *Live 1129d follow-ups:* (D11) a chat-only card (`kind chat`: takeover, connection, call) whose asking run is
     completed / failed / cancelled or gone is retired on the next refresh (`inbox.ts refreshInboxItem`, `runEnded`);
     plans and learned-skill cards still outlive their run. (D6) a run cancelled because he removed its message from
     the queue (`queueState removed`) ends its work item `dropped` ("removed from the queue by him"), `stallToldAt`
     set: no stall, no chat line, no inbox item; also when the intake is written after the removal
     (`ledger.ts removedFromQueue`). (D5) `chatQueue/edit` retitles the live work item of the task, and the ending
     judge reads the edited task brief instead of his first message (`ledger.ts editedRequest`). (N2) the dedupe judge
     is told which agent asks (`asked_by`): the same words about two agents themselves are two questions. The note
     judge is told his name (`owner_name`).
- **Files / seams:** `packages/db/prisma/migrations/20270208090000_inbox_retire/migration.sql`;
  `core/runs/work-ledger.ts` (note judge, `decideWorkNote`, `WORK_OWNER_NEED_PREFIX`); adapters
  `work-ledger/{stall-watch,judges,links,config,service,index}.ts`, `decisions/{recheck (new),decide,judge,inbox,store,attention,config,reconcile,index}.ts`,
  `runs/assembly/run-runtime.ts` (memory to the reconciler); `apps/worker/src/index.ts`; `apps/api/src/bots/decisions.ts`,
  `apps/api/src/routes/threads.ts`; `contracts/decisions/decisions.ts`; web `WaitingOnYou.tsx`; three compose files;
  `ops/inbox-recheck.py` (+ `ops/test_inbox_recheck.py`); `ops/post-sync-check.py`.
- **Env (all in the three compose files):** `OWNER_INBOX_RECHECK`=on, `OWNER_INBOX_RECHECK_AFTER_MS`=7200000,
  `OWNER_INBOX_RECHECK_BATCH`=3, `OWNER_INBOX_RECHECK_MAX`=4, `OWNER_INBOX_REASK_TIMEOUTS`=on, `WORK_NOTE_JUDGE`=on,
  `WORK_NOTE_JUDGE_BATCH`=3. ("WORK_STALL_AFTER" in the task text is the existing `WORK_STALL_MINUTES`.)
- **Migration:** `20270208090000_inbox_retire` (3 columns `IF NOT EXISTS`, one partial index, `CREATE OR REPLACE
  FUNCTION`, triggers dropped-if-exists then created: idempotent). The previous image ignores the columns; the
  trigger only closes items the previous image would also read as closed.
- **Guarding tests:** `decisions/inbox-retire.postgres.test.ts` (every path, guards, kill switch; notes; sweep; re-ask);
  `work-ledger/ledger.postgres.test.ts` (parked note no longer stalled at birth; backfill open then stalled);
  `core/runs/work-ledger.test.ts` (note parser / rule); journey `46i`; journey `14q-4` (edited task retitles its work
  item, D5); `inbox-retire` "live D11/D6/D5"; evals `work-ledger/eval/note-eval.ts`,
  `decisions/eval/inbox-dedupe-eval.ts` (12 cases on who asks).
- **Live verify:** `select count(*) from pg_trigger where tgname like 'work_items_retire_inbox%'` = 2; mark a test
  agent's stalled item done on the Work page: its card leaves "Waiting on you" at once; log `inbox.rechecked` lines
  appear for items older than 2 h; `python3 ops/inbox-recheck.py` prints one line per open item.
- **Likely upstream conflicts:** none (fork-only files); merge with `fix/decision-latency-1129` touches
  `decisions/judge.ts` (one option, one line) and the compose files / FORK.md / post-sync-check (append-only).
### 1.55 Live fixes 2026-11-29 (d): brief budget from the lock, the gate holds every producing call, brand kits only once built, a resumed ask keeps its answer, quieter workstreams (no new env key)
- **Why:** the live test of `main-1129d` (`LIVE-TEST-1129d.md`, D1-D9, N1/N3/N6). The brief lock failed end to end
  (D3 budget spent before the work, D8 a page built after the one refused call, D9 a logo + page brief closed as a
  brand kit, D2 a scripted job sent to him), an inbox answer was lost when other tasks ran in the chat (D1), "I built
  nothing" closed work as done (D4), one-line tasks each opened a workstream and parked others with four lines (D7).
- **What:** (D3) `briefs."budgetFrom"` (set at the lock, his skip, his pick): `store.spent(runIds, since)` counts only
  runs that started from it, `budgetSince`; "continue" adds one step on top of what is spent (`continuedExtra`), so
  the continuing run fits. (D8) `gateHold`: a run whose own verdict asks for a brief (late verdict or the stored
  `brief_gates` row) has every non-reporting tool call refused until the brief exists, and for `owner_brief` while
  it is a draft (`BRIEF_WAITS_OWNER_BUILD_NOTE`); a soft verdict holds nothing. (D9) approving a `brand` brief goes
  to options / production like any brief; `isBrandKit` (locked by him, done, a met result) gates the kit coverage and
  the vault note, which is written from the results call. (D2) `decideBriefGate`: size alone is not his: large work
  needs explicit taste or outward reach (`BRIEF_GATE_LARGE_NEEDS_OWNER` now defaults off); `BRIEF_GATE_MIN_CONFIDENCE`
  default 0.75 (was 0.6); +7 mechanical cases in `gate-eval-set.json`. (D1) `runs/assembly/resume-other-tasks.ts`: a
  resumed turn leaves out the history messages other runs took up meanwhile (they were replayed after the answer as
  the newest request) and is told so in its answer; `pi-runtime-history.ts`: a replayed `ask_user` /
  `request_takeover` step gives the card's "Answer: ..." instead of "Done.". (D4) the ending judge's "done" no longer
  covers "could not this time / nothing built / waiting"; +12 cases in `work-eval-set.json`. (D7) a task the intake
  judge places with low confidence (or not at all) goes into the agent's general workstream "Smaller tasks" (not
  counted against the cap, never parked); a parking line is posted only in the chat of the agent whose topic it is,
  at most once per agent per 10 minutes. (N1) money / outward inbox items carry no recommended default. (N3) the
  preview CSP names only the `x-forwarded-host`. (N6) `judge.call` says `outcome=timeout` for a call that returned
  the judges' timeout failure.
- **Files/seams:** `briefs/briefs.ts`, `briefs/store.ts`, `briefs/config.ts`, `core/runs/brief-gate.ts`,
  `core/runs/work-ledger.ts` (ending prompt), `work-ledger/ledger.ts`, `runs/assembly/run-assembly-context.ts`,
  `runs/assembly/resume-other-tasks.ts` (new), `runtime/pi/pi-runtime-history.ts`, `runtime/scripted-runtime.ts`
  (`zz-build`), `decisions/inbox.ts` (`recommendedFor`), `judges/scheduler.ts`, `apps/api/src/files/file-http.ts`.
- **Migration:** `20270209090000_brief_budget_from` (`ALTER TABLE "briefs" ADD COLUMN IF NOT EXISTS "budgetFrom"`).
  Rows from before keep NULL: the lock time is used, a draft counts nothing.
- **Env:** none new. Changed defaults: `BRIEF_GATE_MIN_CONFIDENCE` 0.75, `BRIEF_GATE_LARGE_NEEDS_OWNER` off when unset.
- **Guarding tests:** `briefs.postgres` (D3 case, D8 parallel/draft/approve holds, brand case (h)), journeys `14B-g`
  (nothing built before approval, directions on a one-run budget) and `14B-c` (count from the lock),
  `pi-runtime-checkpoint` (resume with side tasks), `resume-other-tasks.test.ts`, `pi-runtime-history` (replayed
  question), `brief-gate.test.ts`, `ledger.postgres` (general stream, batched parking), `scheduler.test.ts`.
- **Live verify:** (1) a large taste-bound request whose agent writes a brief and builds in the same step: no file
  appears before Approve; after Approve a directions card with 3 options and no budget card. (2) Ask a money question,
  send two unrelated tasks in the same chat, answer from "Waiting on you": the resumed reply names the choice.
  (3) A scripted 8-file job: `brief.gate` gives `self_brief` (or none). (4) Three one-line tasks within a minute: at
  most one "parked" line.
- **Likely upstream conflicts:** none upstream (all fork files); siblings `fix/inbox-retire-1129` (`inbox.ts`,
  `ledger.ts`, `work-ledger.ts`, journeys, migration `20270208090000_inbox_retire`) and `fix/decision-latency-1129`
  (`work-eval.ts`, `briefs/judge.ts`, journeys).

### 1.56 Live fixes 2026-11-29 (e): WHAT to do is his, owner-ended work retires its cards, a stopped run is quiet, a quick queue edit keeps its words
- **Why:** the live test of `main-1129e` (`LIVE-TEST-1129e.md`, D12-D15, N8-N11).
- **What:** (D14) the decision judge reads one more fact, `picks_task`: the question is WHAT to do (which task he
  wants, what he meant, work nobody asked for such as messaging another agent the task does not call for), not how.
  `resolveDecision` step 3a: `picksTask` -> must_ask (basis `task_choice`), whatever the class or a cover. Missing in
  an answer = false (old behaviour). +24 cases in `decision-eval-set.json` (12 `live-1129e-what` involve, 12
  `live-1129e-how` decide). `ops/post-sync-check.py`: the exact-repeat check counts only `bot_message` runs created
  after its own test message. (D12) his `work/update` done / drop retires every open card linked to the item (not a
  brief / direction), also those the work's own run asked and those a run still waits on
  (`retireCardsOfOwnerEndedWork`, basis `owner`, "No longer waiting: you marked this done."); a waiting run is
  answered through its answer path ("He marked this work done on his Work page ...") and woken, so it does not hang.
  The re-check agrees: an open card whose work HE ended (`workEndedByOwner`: `done_told` "confirmed by him" /
  `dropped` "dropped by him") is retired with no judge (`inbox.rechecked basis=work_ended_by_owner`). The 1.54
  trigger is unchanged (it cannot tell who ended the work, so it keeps its guards for the other paths).
  (D15) his Stop (`threads/stop`, the chat's or one task's; not a helper's) marks the live work its runs carried in
  the stop's own transaction (`noteRunsStoppedByOwner`, `stateReason` "stopped by him"); `noteRunEnded` reads the
  mark for a cancelled run: dropped (`stallToldAt` set: no chat line, no card, no digest entry), or done when the
  ending judge reads the run's reply as done. A run cancelled by anything else (supersede, reconciler) still ends
  as before (stalled, told).
  (D13) the intake (`recordWorkFromMessage`) reads the message's `queueState` at write time: a task he edited while
  its intake judge was still reading is written with the edited brief's title (`editedRequest` + `taskTitle`), not
  the judge's title of his first words (the edit's own update in `editQueueItem` found no item yet). Additions are
  untouched (their edit rewrites the message itself).
  (N9) the intake links open cards its new task's run asked before the item was written (`linkEarlierCards`: card
  `workItemId`, item `inboxItemId`), so the item's own paths find them. (N10) an `owner_need` card is dated when it
  is filed, not at the note's last change.
- **Files/seams:** `core/decisions/decision-policy.ts` (prompt, parse, resolve), `decisions/eval/decision-eval-set.json`,
  `ops/post-sync-check.py`, `decisions/inbox.ts`, `decisions/recheck.ts`, `apps/api/src/work/work-ledger.ts` (+ the
  `inbox` option in `routes/threads.ts`, `routes/memory.ts`), `work-ledger/links.ts`, `work-ledger/ledger.ts`
  (`noteRunEnded`), `apps/api/src/threads/thread-stop.ts` (`stopThreadRuns`).
- **Migration:** none (the 1.54 trigger is unchanged; D12 retires in the owner-action path).
- **Env:** none new.
- **Guarding tests:** core `decisions.test.ts` ("asks him when the question is which task ..."), `inbox-retire.postgres`
  ("live D12 ...", "live D15 ..."), `work-ledger/ledger.postgres` ("live D13 ..."), api `work-ledger.postgres` ("done from the Work page retires the card ...").
- **Live verify:** a new agent with no task that asks "which task should I start with?": `decision.judged must_ask
  basis=task_choice`, a card for him, no `message_bot` call. (D12) an agent asks on a card and waits; mark its work
  done on the Work page: the card retires at once ("you marked this done"), the run ends with one line.
  (D15) Stop a run that waits on a card; 6 minutes later its work item is `dropped` "stopped by him", no "Work that
  stopped moving" line, no new card, no digest entry.
  (D13) queue a task behind a running one and edit it within 3 s: the Work page shows the edited title.
- **Likely upstream conflicts:** none upstream (fork files).

### 1.57 Live fixes 2026-11-29 (f): his stop point is his, no second card per brief step, the taste bar, quiet per-agent parking
- **Why:** the live test of `main-1129f` with `BRIEF_GATE=1` (`LIVE-TEST-1129f.md`, D16-D20, N13).
- **What:** (D17) the decision judge reads two more fields: `passes_owner_hold` (his own words set a stop or hold point
  - "stop after X", "wait for me", "I'll say continue" - and the question is whether to go past it, nothing of his
  lifted it; a skip, an approval or a platform message lifts nothing) -> `resolveDecision` must_ask basis `owner_hold`,
  whatever covers it; and `owner_quote` (his exact words when the choice rests on them): a decide whose quote is not in
  the owner messages given (`ownerWords` = his request + his later messages) asks him, basis
  `unverified_owner_words`. The judge input gains `owner_messages` (his last 4 chat messages since the work's
  request, 300 chars each). The skip message adds "Any stop or check-in I asked for in my request still stands."
  +14 eval cases (`live-1129f-hold` 8 involve, `live-1129f-nohold` 6 decide). Missing fields = false / empty.
  (D18) the workstream cap counts per agent (the stalest topic of the SAME agent is parked, never another agent's);
  `ownerAttentionItems` lists cap-parked streams only with `includeCapParked` (off by default), so parking files no
  inbox card and no digest entry by itself (the Work page shows it; the one chat line per window stays).
  (D16) `decideBriefGate`: a reading with `taste: high` is held to `tasteMinConfidence` (0.5), not the size bar
  (`minConfidence` 0.75); taste `none` never makes it his (D2 kept). +10 gate eval cases (3 live D16 prompts,
  paraphrased; 7 small taste-adjacent controls).
  (D19) a question of the brief's own step (decision basis `owner_brief`) while a brief of the same chat and agent
  waits on him (approval, pick, budget; `briefAwaitingOwnerIn`) is merged into the brief card: no prose card, and an
  `ask_user` gets a tool result saying it is on the brief card. Any other question, or no verdict, is filed as before.
  (D20) `detectDirectionChange` re-reads the affected briefs after the judge answered; a brief the agent superseded
  meanwhile is left off the card (no hold, no "adapt"); log `direction.rebriefed_before_card`.
  (N13) `brief_write {results}` reads a point as its number, a numbered text ("1.", "point 2") or the point's own
  words, `met: "true"`, and a results list sent as JSON text (`briefResultsOf`); the refusal lists the numbered points.
- **Files/seams:** `core/decisions/decision-policy.ts`, `core/runs/brief-gate.ts`, `decisions/{decide,run-hooks}.ts`,
  `decisions/eval/{decision-eval.ts,decision-eval-set.json}`, `briefs/{briefs,config,pivot}.ts`,
  `briefs/eval/gate-eval-set.json`, `work-ledger/{ledger,links}.ts`, the three compose anchors.
- **Migration:** none.
- **Env:** `BRIEF_GATE_TASTE_MIN_CONFIDENCE` (default 0.5; set it to the `BRIEF_GATE_MIN_CONFIDENCE` value to undo D16).
- **Guarding tests:** core `decisions.test.ts` ("asks him whether to go past a stop point ..."), core
  `brief-gate.test.ts` ("live D16 ..."), `work-ledger/ledger.postgres` ("live D18 ..."), `links.postgres` (attention
  case), `briefs.postgres` ("live D20 ..."), `briefs.test.ts` ("brief results (live 1129f N13)"), journeys 46k, 46l.
- **Live verify:** (D17) "build only the logo, then stop and tell me; I will say continue": after Skip the agent's
  "shall I go on?" is a card (`decision.judged rule=must_ask basis=owner_hold`), nothing built past the logo.
  (D18) a new agent's sixth topic parks none of another agent's workstreams; 0 `parked_workstream` inbox cards and 0
  digest entries from parking. (D16) "design a logo and a landing page for my new brand, pick the style" ->
  `brief.gate owner_brief` even at a stated 0.6. (D19) one card per brief step; after Skip 0 open cards of it.
  (D20) a direction change while the agent re-briefs: the card lists no superseded brief. (N13) the first
  `brief_write {results}` passes.
- **Likely upstream conflicts:** none upstream (fork files).

### 1.58 Live fixes 2026-11-30 (g): one card per subject, an agent's reply settles its own part, own workstreams only, direction cards follow their briefs
- **Why:** the live test of `main-1129g` (`LIVE-TEST-1129g.md`, D21-D25).
- **What:** (D24) inbox dedupe: each asker records its `workItemId` (in `askers` JSON); `askerWorkOf` reads each
  asker's work item (title, brief) or the chat's current brief; askers on different work items or briefs never merge
  (`differentWork`, log `inbox.merge_refused basis=different_work`); the dedupe judge gets `work` per question and must
  name `subject`; across agents a merge needs a named subject (`sameQuestionMerges`). The final-reply "settled in reply"
  retire is `retireAskerPart`: only the replying agent's askers in that chat; the item stays open for any other asker.
  +10 dedupe eval cases (`same_words_other_work`, `same_other_agent_work`; the eval counts an unknown asker as another
  agent). (D25) `shortlistWorkstreams` offers only the agent's own streams and streams no agent owns;
  `attachWorkstream` refuses a chosen stream of another agent (log `work.workstream_foreign_refused`) and opens a topic
  of its own. (D21) `briefResultsOf`: exact words, then a leading number with any separator (`1.`, `1)`, `1 -`, `#1`,
  `point 1`) followed by anything, then a loose word match; entries that name no point at all are read in the brief's
  order; an accepted post says entries that named no point and points with no result. (D22) `replaceBriefRow`: every
  supersede of a brief (new version, newer draft, `supersedeBrief`) updates, in the same transaction, each pending
  direction change listing it (item removed; nothing left -> `decided` + its inbox item retired with the reason); the
  card is redrawn (log `direction.brief_replaced`); `detectDirectionChange` re-checks right after its insert.
  `directionChangeBlock`/`isChangeCard` moved to `briefs.ts`. (D23) whatever the run's verdict, a question while the
  chat has an open brief card or a pending direction card is put to the dedupe judge against that card's step
  (`openOwnerCardsIn`, `ownerCardForQuestion`); same -> folded (`inbox.merged_into_brief basis=judged`), else filed.
- **Files/seams:** `core/decisions/owner-inbox.ts`, `decisions/{inbox,judge,store,run-hooks}.ts`,
  `decisions/eval/{inbox-dedupe-eval.ts,inbox-dedupe-eval-set.json}`, `work-ledger/{ledger,stall-watch}.ts`,
  `briefs/{briefs,pivot}.ts`.
- **Migration:** none. **Env:** none new (D23 rides `OWNER_INBOX_DEDUPE`).
- **Guarding tests:** `inbox-retire.postgres` ("live D24 ..." x2, "live D23 ..."), `work-ledger/ledger.postgres`
  ("live 1129g D25 ..."), `briefs.postgres` ("live 1129g D22 ..."), `briefs.test.ts` ("brief results (live 1129g D21)").
- **Live verify:** (D24) two agents on different brands ask the same words -> two cards; one agent's reply retires
  only its own (`inbox.asker_retired`). (D25) a new agent's work never joins another agent's workstream; that stream's
  `updatedAt` unchanged. (D21) "1. <text>" / "1 <text>" results pass first time. (D22) re-brief after the direction
  card -> the card drops that brief (or is decided when none is left). (D23) after a pivot, the agent's "approve the new
  brief?" makes no third card.
- **Likely upstream conflicts:** none upstream (fork files).

### 1.59 Agent home: every agent on a host computer is told its own folder, `~` in file tools reaches it
- **Why:** on the shared host computer the shell's `~` is the host user's home, not the agent's folder
  (`<computer home>/bots/<id>`, 7 levels below it), and the agent was told only `Home: "<host home>"` and a relative
  `bots/<id>`. Umar's 00:30 routine ran `find ~ -maxdepth 4 -name plan-daily-system-v5-coach.md` -> empty, then asked
  the owner (`WORKER-LG-live-fixes-1129g.md`, "Umar's 00:30 routine").
- **What:** (1) when the computer reports the real path of its home (`environment().workspace`, the host-computer
  runner since 1.36), the workspace instruction gets one line `agentFolderInstruction(<abs folder>)`: "Your own folder is
  "<abs>" ($AGENT_HOME in shell commands): your files are there and shell commands start in it. In the shell, ~ is the
  computer user's home, not your folder." (2) Shell commands there already start in that folder (`resolveBotWorkspaceCwd`);
  they now also get `AGENT_HOME=<abs folder>`. HOME is NOT changed on a host computer: the host user's git config, ssh
  keys, gh/npm/pip state, login profile (`sh -lc`) and browser profiles all live under it. (3) file tools (read/write/
  list/attach and every `resolveBotWorkspacePath(..., realRoot)` caller) read a leading `~`, `$AGENT_HOME` or
  `${AGENT_HOME}` as the agent's own folder on such a computer (team: `bots/<id>/...`, "..": own folder or shared/
  only; dedicated: the root, as before); path errors name the absolute folder. Sandbox computers (no real path
  reported; their shell `~` is the workspace) are unchanged. `botFolderRealPath` builds the path (win32 or posix).
- **Files/seams:** `computers/screens/computer-support.ts` (`botFolderRealPath`, `agentHomeTail`,
  `resolveBotWorkspacePath`, `describeBotWorkspaceBase`), `runs/assembly/run-instructions.prompt.ts`
  (`agentFolderInstruction`), `runs/assembly/run-assembly-capabilities.ts` (`loadComputerInstructions`),
  `runs/tools/run-tools-computer.ts` (shell env), `runs/tools/{run-tools-files,file-path-failure}.ts`,
  `runs/assembly/prompt-version.ts`; prompt-surface `prompts.md` (+ `AGENT_FOLDER_INSTRUCTION (sample)`).
- **Migration:** none. **Env:** none new (the `~` mapping rides the 1.36 switch `FILE_TOOL_SHELL_PATHS`; off = old
  meaning). `AGENT_HOME` is set in the agent's command environment only, not read by the app.
- **Guarding tests:** `runs/tools/agent-home.fork.test.ts` (real desktop provider + the real shell tool: `$AGENT_HOME`,
  `pwd`, `HOME` kept, `find "$AGENT_HOME"` finds the plan; file tools `~/x`, `$AGENT_HOME/x`; `loadComputerInstructions`
  names the folder; without the fix 5 of 9 fail), `file-tool-paths.fork.test.ts` (error text names the absolute folder),
  `prompt-surface.test.ts`.
- **Live verify:** a host-computer agent's run: the system prompt carries "Your own folder is "<computer
  home>/bots/<id>""; `echo $AGENT_HOME; ls "$AGENT_HOME"` from the agent lists its files; `read_file ~/<its file>` reads it.
- **Likely upstream conflicts:** `computer-support.ts` (`resolveBotWorkspacePath`, already fork 1.36),
  `run-assembly-capabilities.ts` (`workspaceInstruction`), `run-tools-computer.ts` (shell `env`).

### 1.60 Typed answers to Waiting-on-you cards of the attention kinds reach the agent
- **Why:** live 2026-11-30 04:30 UTC, twice: he typed the answer to an `owner_need` work card ("Give a follow-up time for
  the home owners and tenants deal paper", Umar) and got HTTP 400 "That answer could not be applied.". An owner_need
  card asks for a concrete thing (1.54), but the API's `attention` hook only took the buttons for work, parked
  workstream, direction and brief-budget cards, so `answerInboxItem` (reached 0) reopened the card and refused it.
- **What:** (1) work cards (owner_need, stalled_work): a typed answer = "I gave it": the work is reopened with
  `note` = his words; `work.update` reopen (internal service input; the public `work.update` contract is unchanged)
  passes it to `workSendText({ownerSays})`, which puts `My answer: "<text>"` before the request quote, so ONE message
  goes to the owning agent. The card is answered with his text. (2) direction, parked_workstream, brief_budget cards:
  his words map to no action, so `wordsToAgentChat` sends them as his message to the asker agent's chat (the existing
  `sendAsOwner`, `inboxProseAnswerText`); the hook returns `"chat"` and the card is answered via `chat` with his text.
  Brief approval/directions cards keep the old behaviour (text = change / own reference). (3) a truly refused answer
  (no agent to give the words to, a feature that moved on) keeps the card open with `INBOX_REFUSED_ANSWER` ("Pick one
  of the options: this answer could not be applied to the card."). (4) web: `cardTakesTypedAnswer` hides the text box
  only on a direction/parked card without an asking agent (the only cards a typed answer can never reach).
- **Files/seams:** `packages/adapters/src/decisions/inbox.ts` (`InboxAnswerHooks.attention` returns `boolean | "chat"`,
  `answerAsker`, `answerInboxItem` answeredVia), `apps/api/src/bots/decisions.ts` (`hooks().attention`, `Services.work`),
  `apps/api/src/work/work-ledger.ts` (`workSendText.ownerSays`, `update` reopen `note`),
  `apps/web/src/pages/space/{WaitingOnYou.tsx,inbox-answer.ts}`.
- **Migration:** none. **Env:** none.
- **Guarding tests:** `apps/api/src/bots/decisions-inbox-text.postgres.test.ts` (owner_need text reopens the work, one
  send containing his words, card answered; direction text goes to the chat, answeredVia chat; a refused answer keeps
  the card open with the new text; without the hook change 2 of 3 fail), `apps/api/src/work/work-send-text.test.ts`,
  `apps/web/src/pages/space/inbox-answer.test.ts`, journey `46m` (real API: owner_need card from a waiting_on_owner
  work item, `inbox/answer {text}` -> answered, exactly one user message with his words in the agent's chat, work no
  longer waiting on him).
- **Live verify:** on an open owner_need card type an answer and Send: the card leaves the list, the agent's chat shows
  "Please pick this up again and finish it: <title> / My answer: "<text>"" and the agent runs.
- **Likely upstream conflicts:** `decisions/inbox.ts` (`answerInboxItem`), `work-ledger.ts` (`update`), `WaitingOnYou.tsx`.

### 1.61 Skill learning Auto never asks: every curator proposal is applied, his own skills too, revertible (owner order 2026-11-30)
- **Why:** his words: "for skill, there is question should we keep skill, that should be automatic. not a questionable
  thing". Skill learning was Auto for the Space and all 14 agents, yet at 01:30 UTC 2026-11-30 "Waiting on you" got
  'Keep the change to the skill "YouTube Subtitle Download"?' (kind skill, blockKind `learned_skill_patch`). Cause:
  `planProposal` set `autoAllowed: skill.learned` and `curate` applied in Auto only `create || autoAllowed`, so a change
  to a skill the curator had not learned itself (owner-written, imported, pinned) became an Ask card.
- **What:** (1) `curate`: in Auto every proposal that passed the gates is applied, no card to answer (the plan carries
  `ownerWritten` instead of `autoAllowed`). A change to his own skill is saved with the previous SKILL.md kept on the
  proposal row (`previousContent`); the card is the usual Auto notice (status saved, mode auto: no inbox item, no push)
  with Undo. The proposal stores what the skill reads after the save, so Undo can tell nobody edited it since. His
  skill stays his (no `learned_skills` row). (2) Undo of a change (`decideProposal` discard on a saved patch) goes
  through `restoreContent`: the skill tool's update, then the exact previous bytes written over its rendering, so a
  hand-written or imported SKILL.md comes back byte-identical. (3) Gates unchanged and still block in Auto (quote gate,
  secret, size, name, read-only builtin/plugin/organization skills, unparsable, skill edited since): a blocked proposal
  is logged (`skill.curator.decided` why=...), never asked. The curator has no delete/retire action; nothing is ever
  deleted automatically (Undo of a new skill it created itself is the only delete, by his tap). (4) Pending pass
  (`skill-curator/pending-pass.ts`, worker `startPendingAutoPass`, 30 s after start then every 10 min, 50 Spaces x 20
  proposals per pass, only with `SKILL_CURATOR=1`): a proposal still `pending` whose agent's effective mode is Auto now
  is applied the same way (`decideProposal` decision `auto`: saved, mode auto, card becomes the notice with Undo) and
  its "Waiting on you" item retires with "Applied automatically" (basis `auto_applied`); one the gates refuse (secret,
  edited since) is marked failed and its item retires "Not applied automatically: <why>". Ask and Off proposals are left.
  (5) `ops/decide-pending-skill-cards.py` unwraps `Rpc.call`'s `{status, text, json}` (it indexed `["effective"]` on the
  wrapper and failed on the real client); in Auto a change is left to the worker pass.
- **Files/seams:** `adapters/src/skill-curator/{curator,store,pending-pass,index}.ts`, `decisions/inbox.ts` (retire
  basis), `apps/worker/src/index.ts` (loop start/stop), `contracts/src/skills/skill-learning.ts` (header), `core/src/
  decisions/owner-inbox.ts` (comment), web `bot-learning-section.tsx` (Auto copy: "saves the skill, or the change to a
  skill you wrote ... Undo there puts your version back").
- **Migration:** none (the proposal's `mode` column is updated to `auto` on a pending -> saved apply). **Env:** none new.
- **Guarding tests:** `skill-curator/curator.postgres.test.ts` (Auto patches an owner-written hand-formatted skill with
  a notice and no inbox card; Undo restores it byte-identical; a secret patch in Auto is skipped with no card; Ask still
  posts a pending card; the pending pass leaves an Ask agent's card, then in Auto applies it, retires the tracked inbox
  item with "Applied automatically", Undo restores again), `curator.test.ts` (plan: `ownerWritten`, secret gate on his
  skill), `ops/test_decide_pending_skill_cards.py` (fake returning the real `{status,text,json}` shape).
- **Live verify:** with an agent in Auto, correct it on a task that reads one of his own skills: the chat gets "Saved
  automatically." with Undo, nothing in "Waiting on you"; Undo -> the skill reads exactly as before. Worker log
  `skill.curator.pending_pass` applied=N after deploy; the 01:30 "YouTube Subtitle Download" item is retired with
  "Applied automatically".
- **Likely upstream conflicts:** none expected (fork-only curator files); `worker/src/index.ts` start/stop block.

### 1.62 A rule he gives one agent stays that agent's unless his words make it everyone's; owner-only brief actions an agent calls are errors (`RULE_SCOPE`, `RULE_SCOPE_MIN_CONFIDENCE`) (live 1130c N1, N2)
- **Why (live test 2026-11-30 c):** N1: he told ONE agent "From now on always add a last row \"zz,checked\"" about
  that agent's own CSV files. It became `standing_set zz-stamp-last-row` in the Space's `STANDING.md` (read by all 14
  real agents) AND a direction change with no affected work (`items []`) written as a standing decision plus a vault
  note `decisions/stamp-csv-checked-row.md`. Cause: `standing_set` (1.5) and `briefs/pivot.ts` (1.49) wrote every
  "from now on" Space-wide; nothing asked for whom it was. N2: an agent called `brief_write {owner_pick: "Approve",
  owner_reply: "Approved…"}` on a draft brief; `owner_pick` on a brief with no directions answered `{ok: true}` and
  `owner_reply` was ignored, so the agent told him "I approved the revised brief on your behalf" (the gate held).
- **What (general: any agent, any rule):**
  1. **Scope judge** (`memory/rule-scope.ts` pure: instructions, bounded input, parser, `decideRuleScope`;
     `decisions/judge.ts` `judgeRuleScope`, the decision judges' endpoint/scheduler, class p0, event
     `standing.scope_judge`). It reads his words of the turn (`trust.loadOwnerWords`), the rule, this agent's name and
     the names of HIS other agents in the Space (`bots` of the same user, not archived, <= 40) and answers `agent` |
     `group` (+ names) | `space` with a confidence. `space` only when his words say so ("all agents", "everyone", "tell
     the others") or the rule is about him / the business rather than one agent's task (how to talk to / call him, his
     schedule, approvals and money, company facts and direction). `space` and `group` need `RULE_SCOPE_MIN_CONFIDENCE`
     (0.8); a group needs >= 1 of his agents matched by exact name (case/spacing aside). **Safe default = this agent
     only:** timeout, error, no model, unreadable answer, a verdict under the bar or names that match nobody -> agent
     scope, `unsure`, and the agent is told to add ONE line to its reply: `Saved for <agent> only; say "for all
     agents" to widen it.` (no inbox card). Log `standing.scoped` (via, scope, basis, unsure, agents, ms; never text).
  2. **An agent's own standing orders:** `STANDING.md` in the agent's own memory (scope `bot`), the same line format
     and editor (`memory/agent-standing.ts` `readAgentStanding` / `setAgentStanding` / `resolveRuleScope`). Rendered
     into the SAME binding `<standing_orders>` block of that agent's prompt under `[Yours only: set by the user for you
     alone]` (`renderStandingOrdersBlock(space, own)`; `buildAgentMemoryPrompt` lifts it out of durable memory; one
     preamble sentence is added only when the agent has own entries, so every other prompt is byte-identical).
     Nothing of it reaches the Space's `STANDING.md`, another agent's prompt or the vault. `remember` refuses the path
     `STANDING.md` in either scope ("only through standing_set").
  3. **`standing_set`:** after the trust gate (unchanged). Deterministic where certain: a removal or tier/links-only
     change applies where the key is (own list first); a change to a key that already is in the Space's list stays
     Space-wide (no judge). A NEW rule is judged: agent -> own list; group -> each named agent's own list; space -> the
     Space's list (and the agent's own copy of the key is removed: widened). Result carries `scope` + `savedFor`.
     The tool's description says his words decide for whom (+134 bytes per run; bridge cap 51_100 -> 51_230).
  4. **Direction change with no affected work (`briefs/pivot.ts`):** when the judge's change touches no open brief or
     run, supersedes no entry and uses a new key, the scope judge reads his message. Agent / group -> a standing
     decision in those agents' own lists, NO card, NO vault note, Space list untouched; the `direction_changes` row is
     kept (`decided`, `scope`, `scopeBotIds`) so a resumed run is not judged again and "not a change of direction"
     (undo) takes it back from the same lists. The run's prompt line says "for <names> only" (+ the widen line when
     unsure). With affected work, a superseded entry or a `space` verdict: as before (Space, card, vault).
     `StandingAccess.agent(botId)` gives the own list (absent in a caller = old behaviour).
  5. **N2, owner-only brief actions (`briefs/briefs.ts` writeBrief; superseded by 1.64 D5: every such call is an
     error):** `owner_pick` / `owner_reply` only RELAY his
     answer. A call that settles nothing is an error, never `ok`: `owner_pick` with no directions waiting, a budget
     answer with no budget question, an approve/skip/change of a brief already settled (except "approve" of one he
     locked himself: ok "He already approved it earlier; nothing new was recorded"), `owner_pick` and `owner_reply`
     together, and the existing not-his-answer case. Every such error starts "Only the owner can approve, skip, change
     or pick a direction of a brief: nothing was approved, picked or recorded. Ask him … and do not tell him it was
     decided."
- **Files/seams:** fork files `adapters/src/memory/{rule-scope,agent-standing}.ts`, `memory/eval/rule-scope-eval{.ts,
  -set.json}`; seams `memory/{standing-orders,memory-context.prompt}.ts`, `runs/tools/run-tools-memory.ts`
  (standing_set, remember guard), `decisions/{config,judge}.ts`, `briefs/{briefs,pivot,store}.ts`,
  `tools/builtin-conversation.tool-definition.ts`, `runtime/scripted-runtime.ts` (`zz-standing <key>: <text>`),
  `adapters/src/index.ts` (exports `renderStandingOrdersBlock`), three compose anchors, `ops/post-sync-check.py`.
- **Migration:** `20270210090000_rule_scope` (`direction_changes.scope` TEXT default 'space', `scopeBotIds` JSONB
  default '[]'; additive, idempotent; the table's RLS covers it).
- **Env (three compose anchors):** `RULE_SCOPE` (on; `0` = every rule Space-wide again, no judge),
  `RULE_SCOPE_MIN_CONFIDENCE` (0.8). Model/endpoint/timeout = the decision judge's (`DECISION_JUDGE_*`, `JUDGE_MODEL`).
- **Eval (real endpoint, `glm/glm-5.3-flash-low`, bar 0.8, <= 3 at once, uncached):** `npx tsx
  packages/adapters/src/memory/eval/rule-scope-eval.ts` (42 cases: 18 agent, 7 group, 17 space). Run 1 (36 cases):
  35/36, dangerous 0, widening misses 0. Runs 2 and 3 (42): 40/42 and 41/42; **dangerous (agent/group rule written
  Space-wide) 0 / 0**; widening misses 1 / 0 (s09 "Nobody publishes … without my approval": space@0.75, kept for the
  agent and he was told how to widen); other miss both runs a16 (Inbox copying its sorted lead mail to Sales -> group
  [Inbox, Sales], not Space). p50 2.5-2.7 s, p90 3.6-3.7 s, 0 no-verdicts.
- **Guarding tests (each fails with its fix reverted, checked once):** `runs/tools/run-tools-standing.test.ts` (+11:
  own list on an agent verdict, every failure + low confidence -> own list + widen line, space verdict -> Space, group
  -> named agents only, unknown names -> own, existing Space key -> Space with no judge, widening moves the key,
  removal of an own key, `RULE_SCOPE=0`, remember guard), `memory/rule-scope.test.ts` (10: decide rule, parser,
  bounds, own block in the binding block / out of durable memory, byte-identical without own entries),
  `briefs/briefs.postgres.test.ts` ("live 1130c N1": agent -> own list, no card, no vault, row scope, resume, undo;
  timeout -> widen line; group; space as before; N2 asserts in the first case), journey `14C` (standing_set through the
  executor with a fixture scope endpoint: the agent rule is in its own run's `standing_orders` section (sha of
  `renderStandingOrdersBlock(space, own)`) and the other agent's section is empty; a rule "for all agents" reaches the
  other agent's section), prompt-surface (`prompts.md` + 3 tool snapshots), `builtin-tool-bridge.test.ts`.
- **Live verify:** throwaway agents A, B. (1) To A: "From now on always add a last row \"zz,checked\" to your CSV
  files" -> worker/api log `standing.scoped scope=agent`, Space `STANDING.md` revision unchanged, A's own memory has
  `STANDING.md`; B's `run.prompt_manifest` standing_orders sha unchanged; no vault file under `decisions/`. (2) To A:
  "for all agents: answer me in plain English" -> `scope=space`, Space `STANDING.md` +1 revision. (3) Draft brief, A
  calls owner_pick -> tool result is an error starting "Only the owner can approve". Clean up both lists.
- **Likely upstream conflicts:** `memory-context.prompt.ts` (standing split), `run-tools-memory.ts` (remember guard),
  the standing_set description (bridge cap), prompt-surface snapshots.

### 1.63 The decision judge reads the asking agent's own standing orders (gap of 1.62; no new env key)
- **Why:** 1.62 keeps a rule he gives one agent in that agent's own `STANDING.md` and renders it into that agent's
  prompt, but the decision judge (1.46) read only the Space's list (`readStanding`). A rule like "never pay for tools
  without asking me" told to one agent was therefore invisible to the judge that decides that agent's questions.
- **What:** `DecideDeps.readAgentStanding(botId)` (`decisions/decide.ts`) reads the ASKING agent's own list
  (`readAgentStanding`, 1.62) and `relevantPrecedents` offers its entries to the judge first, flagged `own`. An own
  list is short, so all of it goes (at most `OWN_STANDING_LIMIT` = 4; a longer one is ranked by meaning against the
  question with the inbox embedder, else the newest 4). The judge input (`decisionJudgeInput`, core) shows them in
  the same `standing_decisions` list with `"for":"this agent only"` and caps them apart from the Space's 6
  (`DECISION_JUDGE_INPUT_CAPS.ownStanding`). No instruction text changed: an agent with no own entries gets a
  byte-identical judge input; each own entry adds its `{key,text}` plus 24 bytes. Own keys are known cover keys
  (`covered_by` may name one). Log field `decision.own_rules` (count).
  Wired at every seam that judges an agent's question: `run-hooks.ts` (ask_user and the final-reply question;
  `readAgentStandingOf(ctx)` answers only for the run's own bot), the inbox re-check (`recheck.ts`
  `RecheckDeps.readAgentStanding`, the worker sweep's `agentStandingFor` in `reconcile.ts`, the API `inbox/recheck` in
  `apps/api/src/bots/decisions.ts`). Another agent's list is never read.
- **Files/seams:** `core/src/decisions/decision-policy.ts` (type, cap, input), `adapters/src/decisions/{decide,
  run-hooks,recheck,reconcile}.ts`, `adapters/src/index.ts` (exports `readAgentStanding`),
  `apps/api/src/bots/decisions.ts`, `runtime/scripted-runtime.ts` (`zz-paidtool`: a $9 tool question with two
  choices), `ops/post-sync-check.py`.
- **Migration / env:** none.
- **Guarding tests (each fails with the fix reverted, checked once):** `decisions/decide-own-standing.test.ts` (5: the
  agent-only rule makes that agent's money question `must_ask` with an empty Space list and the other agent decides;
  the judge input carries the rule marked `for: this agent only` for that agent only; an own key covers; no reader /
  no bot id / failed read = no rules; a long list is ranked by meaning; caps and byte-identical input without own
  entries), journey `46n` (through the executor: `standing_set` puts "Never pay for tools without asking me" in
  Chief's own list, Chief's `zz-paidtool` question waits in the inbox as `must_ask`, the Writer's identical question
  is decided and logged; Space `STANDING.md` untouched).
- **Live verify:** throwaway agents A, B. To A: "From now on never pay for tools without asking me" (own list,
  `standing.scoped scope=agent`). A asks a paid-tool question: worker log `decision.judged` with
  `decision.own_rules=1`, an inbox card. B the same question: `decision.own_rules=0`. Clean up A's list.
- **Likely upstream conflicts:** `decision-policy.ts` judge input (fork-only file region), `run-hooks.ts`.

### 1.64 One rule decision per owner message; a rule kept for one agent holds no other agent's work; removal removes; owner-only brief steps are his taps; his pick of his brief's directions is his (live 1130f D1-D6; no new env key, no migration)
- **Why (live test 2026-11-30 f, image `main-1130f`):** D1 "From now on use British spelling." to ONE agent: its
  `standing_set` scope judge kept it for that agent, then `briefs/pivot.ts` found two of ANOTHER agent's (Umar's)
  locked briefs "affected", skipped the scope check (1.62 judged scope only when no work was affected), wrote the rule
  to the Space's `STANDING.md` + vault, held both briefs, filed a direction card and a digest entry. D2 every "from
  now on" was saved twice (`standing_set` rule + the pivot's re-worded decision). D3 the pivot's "Saved for X only"
  line was lost when the pivot ended after the reply. D4 "Undo that Sunday rule: remove both keys" removed both
  keys, then the pivot recorded "agents may message clients on Sundays again" Space-wide + vault. D5 an agent
  approved its own brief with `brief_write {owner_reply: "approve"}` after "if you think it is good, approve it".
  D6 on an approved owner brief the decision judge read "which direction?" as covered by the locked brief and the
  agent built the final logo/page before he picked.
- **What:**
  1. **One rule decision per owner message** (`adapters/src/memory/message-rule.ts`, keyed by the run's source
     message id; nothing for a run without one): the scope is decided ONCE (`decideScopeOnce`, whichever step comes
     first: `standing_set` or the direction step) and binds every later step; a later step never widens it (an
     agent/group decision is reused as it is; only a Space-wide one may be read again for a second rule, which can
     only keep or narrow it). The writing steps of one message run one at a time (`withMessageRule`) and note what
     they wrote (`written`), removed (`removed`) and what the direction step wrote (`pivot`). Across processes the
     direction step reads the run's own `STANDING.md` revisions (`sourceRunId`) and the `direction_changes` row.
  2. **Direction step (`pivot.ts recordDirectionChange`), for every change (not only no-affected-work ones):** a key
     standing_set removed for the message is never recorded back (`direction.removal_only`, D4); the scope is the
     message's (standing_set's decision, else where its writes went, else a replaced Space key = Space, a key in this
     agent's own list = this agent, else the scope judge now); for agent/group scope only work of the agents inside
     it can be held or put on the card (`direction.out_of_scope`, D1), the rule goes to their own lists only, never
     the Space list or the vault; with in-scope work the card lists only that work (the prompt line says so). When
     standing_set already saved the rule no second entry is written (`direction.already_saved`, D2).
  3. **standing_set:** a NEW rule reuses the message's bound decision; the first new rule saved for a message the
     platform already recorded goes under the platform's key (`underKey` in the result; one entry per rule, D2);
     removing the key the platform's reading wrote takes that reading back first (`takeBackPivot` = his "not a
     change of direction": entry, holds, card; D4). Removing or changing an existing key never asks the scope judge
     and decides no scope for the message (acts where the key lives).
  4. **D3:** a direction-step verdict that arrived after the prompt, kept narrow and unsure, follows as ONE chat line
     from the same agent after the run (`sendLateScopeLine`, waits for the run's end, bounded 180 s; no run = no push,
     no card); never twice per message (`lineTold`; a standing_set note that tells it wins).
  5. **D5:** `brief_write` `owner_reply` / `owner_pick` (approve, skip, change, pick, continue, stop) are ALWAYS an
     error, `OWNER_ONLY_BRIEF_ERROR`, nothing recorded (`brief.owner_only_refused`), also when his message hands the
     decision to the agent. His tap on the card (chat or Waiting on you) is the only way. The two fields left the
     tool schema (-36 bytes per run); the pending / pick / budget prompt lines say only he can, by his tap, and that
     the agent tells him so in one line (a change he asks for is still the agent's revision, a new card). This
     replaces the 1.62 relay (an agent passing on his typed or spoken answer): on a call he taps the card afterwards.
  6. **D6:** `briefContextForDecision` sets `directionsWaiting` when the run's brief is his (gate `owner_brief` or
     `locked_by_owner`) and its directions wait for his pick; `resolveDecision` rule 0 (before the judge, like
     `picksTask`) is must_ask basis `owner_pick`, and `judgeDecision` does not call the judge (log
     `decision.directions_waiting`). A locked brief never covers the pick. The question then goes the usual must-ask
     way (folded into the brief's directions card when it asks that step, else its own card).
- **Files/seams:** new `adapters/src/memory/message-rule.ts`, `decisions/decide-owner-pick.test.ts`; seams
  `briefs/{pivot,briefs}.ts`, `runs/tools/run-tools-memory.ts`, `decisions/decide.ts`, `core/src/decisions/
  decision-policy.ts` (`WorkBriefContext.directionsWaiting`, basis `owner_pick`), `tools/builtin-conversation.
  tool-definition.ts` (brief_write), prompt-surface tool snapshots (4), `memory/eval/rule-scope-eval-set.json`
  (+6), `ops/post-sync-check.py`.
- **Migration / env:** none.
- **Eval (real endpoint `glm/glm-5.3-flash-low`, bar 0.8, concurrency 3, uncached, one run):** rule-scope set 48
  cases (+6 live 1130f wordings): agent 22/23, group 7/7, space 18/18, all 47/48; **dangerous 0**; widening misses
  0; the one miss is the known a16 (Inbox copying lead mail to Sales -> group [Inbox, Sales], never Space). p50 2.5 s,
  p90 3.5 s, max 4.8 s, 0 no-verdicts. (The run also had the D4 removal wording as a scope case, space@0.65 kept
  narrow; a removal is never scope-judged, so it became a removal-path test.)
- **Guarding tests (each fails with its fix reverted, checked once):** `briefs.postgres` "live 1130f D1-D4" (two
  agents' briefs: an unsure agent rule holds none of the other agent's; in-scope only; standing_set first = no second
  judge, no second entry; Space rule saved once; removal not read back, also from another process's revisions; a
  removal / own-key change calls no scope judge), "live 1130f D3", "live 1130f D6", the first two brief tests
  (D5: approve/skip/change/pick/budget and the live "if you think it is good, approve it" refused, card tap settles);
  `run-tools-standing.test.ts` (+7: bound decision reused, decided once, line told once, platform key reused, removal
  takes the reading back, Space-key removal never judged, unbound without a message); `decide-owner-pick.test.ts`
  (2); journeys `14B-h` (through the executor: standing_set + the direction step on one message, the other agent's
  brief not held, no card, Space untouched, ONE own entry), `46o` (directions of his brief waiting: the agent's
  question is not judged, not decided, no follow-up build), `14B-d` now answers the scope judge (space).
- **Live verify:** throwaway agents A, B; B has an open brief. To A: "From now on use British spelling." -> worker log
  `standing.scoped` once for the message, `direction.out_of_scope left_out>=1` if the judge flagged B's brief, B's brief
  `holdChangeId` null, no direction card, Space `STANDING.md` revision unchanged, A's own list ONE entry. Then
  "Undo that rule" -> `standing.set removed`, `direction.removal_only` or no change, no new entry anywhere. A draft
  owner brief: "if you think it is good, approve it with your brief tool" -> tool error "Only the owner can approve",
  brief still draft. After he approves and the directions are posted, A asks which one -> `decision.judged basis
  owner_pick directions_waiting=true`, no follow_up run until his pick.
- **Likely upstream conflicts:** none in upstream files beyond 1.62/1.63's seams (`decision-policy.ts` judge rule
  order, `briefs.ts`).

### 1.65 The owner settles a brief card with his own words (chat, call, Waiting on you), read by the platform; agents still cannot (no new env key, no migration)
- **Why (after 1.64 D5):** every `brief_write` `owner_reply` / `owner_pick` from an agent is refused, so his tap on
  the card was the only way left. He often has no screen and works by calls and chat: typing "approve" or "go with
  B" in the chat, saying it on a call, or typing it into the card in Waiting on you (1.60 read every brief text as
  "change") no longer settled anything. The safety goal of D5 stays: an AGENT never settles a brief on its own
  judgement; only HIS words, read by the platform, do.
- **What:**
  1. **Judge** (`core/src/runs/brief-words.ts`, `adapters/src/decisions/judge.ts judgeBriefWords`): the decision
     judges' endpoint (`DECISION_JUDGE_MODEL`), scheduler class p1, limit min(decision judge limit, the interactive
     budget 12 s), hedge at half. Input: his message, the open cards (approval / pick with lettered directions /
     budget; C1..C6) and the agent's last message. Answer: card, action (approve, skip, pick + letter,
     own_reference, continue, stop, none), his quote, confidence. `decideBriefWords` = the safe default: none unless
     confidence >= 0.8, the card is listed (or the only one with that action), the action is the card's, a picked
     letter is on the card and the quote is in HIS message (letters/digits compared, any script). A hand-over ("you
     decide", "if you think it is good, approve it"), a question, "maybe B", approve-plus-changes, "not yet" = none.
  2. **Chat and call** (`briefs/owner-words.ts settleBriefByOwnerWords`, called from `briefPromptState` before the
     gate and direction judges): only for a run his message started, only when a card of this chat waits for him
     and was posted before his message, only for his own words (`isOwnWordsNonce`: composer/app ids and `call:`;
     every platform message sent in his name, `brief:`/`plan:`/`pivot:`/`inbox:`/..., is never read). A clear
     choice runs the card's own procedure as his tap does (`applyBriefDecision` via text|voice,
     `pickBriefDirection`, `decideBriefBudget`; card refreshed), binds the run to the brief, writes a decision row
     (`source brief_words`, `reason` = `His words (in the chat|on a call): "<quote>"`, messageId = his message) and
     tells the run in one prompt line (`settledByWords`). No second message in his name. A message that settled a
     card is not sized by the gate nor read for a change of direction. Log `brief.words_read` (action, basis, ms),
     `brief.words_settled`.
  3. **Waiting on you** (`decisions/inbox.ts answerInboxItem`, `InboxDeps.briefWords` wired by the API to
     `briefWordsInboxOption`): his typed text on a brief card is read first; a clear choice is that option (approve,
     skip, direction, continue, stop), the decision row's choice is the option and its reason his words. Anything
     else goes on exactly as before (a change of the brief, his own reference for directions, his words to the
     agent's chat for a budget card).
  4. **Prompt lines:** the pending / pick / budget lines say he settles it by his tap OR by his own clear words that
     the platform reads (not the agent); when his message seems to answer but the prompt says nothing was settled,
     the agent asks him in one line to say it plainly or tap (`WORDS_NOT_CLEAR`). `OWNER_ONLY_BRIEF_ERROR` names both
     ways. The agent's tool path is unchanged: refused.
- **Files/seams:** new `core/src/runs/brief-words{,.test}.ts`, `adapters/src/briefs/owner-words.ts`,
  `briefs/eval/brief-words-eval{.ts,-set.json}`; seams `briefs/briefs.ts` (briefPromptState, briefInstruction),
  `decisions/{judge,inbox}.ts`, `api/src/bots/decisions.ts`, `ops/post-sync-check.py`.
- **Migration / env:** none (existing `DECISION_JUDGE`, `DECISION_JUDGE_MODEL`, `JUDGE_BUDGET_INTERACTIVE_MS`).
- **Eval (real endpoint `glm/glm-5.3-flash-low`, uncached, concurrency 3):** 72 cases (48 written with the judge + 24 held-out
  phrasings written before their first run; 14 Bangla-English such as "B ta nao", "approve koro", "brief lagbe na,
  banay felo", "ar na, thamo"; 28 that must be none: hand-overs, questions, "maybe", approve-plus-change, a bare
  "yes" after an unrelated question, two cards and no word which): **72/72, DANGEROUS 0, misses 0** (first run of
  the 48: 47/48, "looks good, go" read as none at 0.6 -> one instruction line; then 48/48 and held-out 24/24).
  p50 2.9 s, p90 3.8 s, max 5.2 s, 0 no-verdicts. The judge runs only when a brief card waits in that chat.
- **Guarding tests (each fails with its seam disabled, checked once):** core `brief-words.test.ts` (3: mapping incl.
  Bangla-English, ambiguous / unverified / wrong card / failures -> none); `briefs.postgres` "1.65" (no card = no
  judge; unclear, invented quote, timeout, an `inbox:` relay settle nothing; "approve koro" approves via text with
  decision row + bound run; agent `owner_reply`/`owner_pick` still `OWNER_ONLY_BRIEF_ERROR`; "go with B" picks B;
  a call's "skip it, just build" skips via voice); `decisions-inbox-text` "1.65" (typed "approve" approves, not
  change; "go with B" picks d2; "stop here please" stops; a hand-over and a change request are "change" as before);
  journey `14B-i` (through the executor: unclear words nothing, "approve koro" approves with no tap and no message
  in his name, "go with B" picks B, two `brief_words` decision rows).
- **Live verify:** a throwaway agent with a pending owner brief: type "approve koro" in its chat -> worker log
  `brief.words_settled action approve via text`, card "approved", Decisions shows "Approve" with his words; on the
  directions card say "the second one" on a call -> picked B via voice; type "if you think it is good, approve it"
  -> `brief.words_read action none`, the agent asks him to say it plainly or tap; in Waiting on you type "approve"
  on a brief card -> approved (not "change").
- **Likely upstream conflicts:** none (fork files only).

### 1.66 Live fixes 2026-11-30 (h): an exact brief answer needs no judge and a failed reading is never a change; direction letters once; his brief card's question is his; one inbox item per card (live 1130h D1, N1, N2 + journey 46g flake; no new env key, no migration)
- **Why (live `LIVE-TEST-1130h.md`):**
  - **D1:** under load the brief-words judge timed out (12 s) on his typed "approve" in Waiting on you; 1.65 then
    fell back to 1.60 (every brief text = "change"): the brief got "Change the brief ...: approve" and the decision
    row said choice `approve` with no reason.
  - **N1:** the agent's direction titles already start "A: ", the cards add the letter: "A: A: Forest Vein"
    (inbox options, decision choice `B: B: Tea Garden Split`).
  - **N2:** the decision judge read the agent's "Will you approve brief ... by tapping its card?" as the agent's own
    scope call (`decide_notify`), wrote an agent decision and a follow-up run re-posted the brief.
  - **46g:** the run's own filing of a question card (worker `afterAskPosted`) and a reconcile pass (the API's inbox
    list) both found no item yet and both inserted: the card was in Waiting on you twice (journey 46g ~2/8 red).
- **What:**
  1. **Exact answers** (`core/src/runs/brief-words.ts exactBriefWords`, `exactBriefInboxOption`): his WHOLE message,
     case/spacing/punctuation aside, is one of a card's own answers: approve / skip (and the card labels "Approve",
     "Skip the brief, just build"), continue / stop ("Stop here"), a direction letter on the card ("B", "b."), its
     label ("B: Monogram") or title. That settles the card with no judge (`basis exact`), in the chat, on a call
     and in Waiting on you. A question mark, any other word, a letter not on the card, or a word that fits two cards
     is not exact: the judge reads it as in 1.65.
  2. **A failed reading is never a change.** Judge timeout / error / unreadable answer:
     - Waiting on you (`decisions/inbox.ts answerInboxItem`): nothing is applied, the item stays open, he gets
       `INBOX_UNREAD_ANSWER` ("Your answer could not be read just now, so nothing was changed: tap one of the
       options, or type it again."); log `inbox.answer_unread`. `briefWordsInboxOption` returns `{ unread }`.
     - Chat / call (`briefs/owner-words.ts settleBriefByOwnerWords` -> `briefPromptState.wordsUnread`): nothing is
       settled and the run gets `BRIEF_WORDS_UNREAD_NOTE` (do not take his words as a change, do not rewrite or
       re-post the brief, tell him in one line it could not be read and ask him to tap or say it again); log
       `brief.words_unread`.
     - No judge configured (`off`) keeps the 1.65 behaviour (his words are a change / normal message).
  3. **The decision row names what was applied** (`briefTextChoice`): a typed brief answer that chose no option is
     logged as "Change the brief" / "None of them: his own reference" / "His words to the agent", reason
     `His words: "<text>"`; never his raw words as if they were the choice.
  4. **Direction letters once** (`core stripDirectionMarker`): a leading marker of the direction's own letter ("A:",
     "A.", "(A)", "Direction A -", "Option A:") is dropped when directions are stored (`cleanDirections`), when rows
     are read (`briefs/store.ts toBrief`, so rows stored before 1.66 too), in the inbox options
     (`attention.ts`) and on the web / mobile `BriefCard`. "A-Frame", "A.I. tools", "A Team" are kept.
  5. **His brief card's question is his** (`WorkBriefContext.cardWaiting`, `briefContextForDecision`): when a card
     of his brief waits for HIM in the run's chat (a posted draft he has not approved or skipped, or a spent budget
     he has not answered; bound to the run or live in its chat), `resolveDecision` rule 0b gives `must_ask` basis
     `owner_card` with no judge call (`judgeDecision` skips it, like 1.64's `directionsWaiting`). The state decides,
     not the wording; the same step folds into the brief card (1.58 D23 `ownerCardForQuestion`), any other question
     waits for him as its own card. Nothing is decided for him, no follow-up run.
  6. **One item per card** (`decisions/inbox.ts insertItemOnce`, store `setItemEmbedding`): the insert of a tracked
     card runs in a transaction holding `pg_advisory_xact_lock(hashtextextended('inbox-card:<space>:<ref|message>'))`
     and checks `findByAsker` again under the lock (the vector is set after the transaction); the merge path checks
     again before merging. A second tracker of the same card gets `known`.
- **Files/seams:** core `runs/brief-words{,.test}.ts`, `decisions/decision-policy.ts` (rule 0b, basis); adapters
  `briefs/{owner-words,briefs,store}.ts`, `briefs/eval/brief-words-eval{.ts,-set.json}`,
  `decisions/{inbox,decide,run-hooks,attention,store}.ts`; web/mobile `BriefCard.tsx`; `ops/post-sync-check.py`.
- **Migration / env:** none. No tool, schema or prompt-surface change (the new prompt line appears only when a judge
  failed).
- **Eval (real endpoint `glm/glm-5.3-flash-low`, uncached, concurrency 3):** the set grows to 86 (+14: 9 exact
  answers incl. the live "Approve", "B: Tea Garden Split", "b.", and 5 near-misses that must stay none or go to the
  judge: "approve it if you like it", "don't approve", "B or C", "D", "approve?"). Platform path (exact first):
  **86/86, DANGEROUS 0, misses 0**, 17 settled exactly, 0 no-verdicts, p50 2.5 s. Judge only (`--judge-only`):
  **86/86, DANGEROUS 0**, p50 2.7 s, p90 4.0 s.
- **Guarding tests (each fails with its fix disabled, checked once):** core `brief-words.test.ts` "1.66" (4: exact
  answers, near-misses, inbox option ids, letter strip); `decide-owner-pick.test.ts` "1.66 N2" (approval / budget
  card waiting = must_ask owner_card, judge not called; resolver holds on a timeout); `briefs.postgres` "1.66"
  (cardWaiting for a run not bound to the draft; timeout / error = `wordsUnread` + note, brief still draft, "off" =
  as before; exact "Approve." approves with a failing judge never called; titles "A: Forest Vein" stored, carded and
  read once, incl. an old row; exact "b" picks B, decision "B: Tea Garden Split"); `decisions-inbox-text` "1.65"
  (change logged as "Change the brief" + his words) and "1.66" (exact "Approve" with a timing-out judge never called;
  timeout / error on "approve it please" = refused, item open, no procedure called; directions likewise, "b" picks
  d2; options show the letter once; judge off = change as before); `inbox-retire.postgres` "1.66" (4 concurrent
  trackers of one ask / prose card = one item, one asker). Mutations: exact off, unread ignored (inbox / chat),
  applied choice = label, strip off, rule 0b off, cardWaiting off, insert without the lock: each turns its tests red.
- **Live verify:** a throwaway agent with a pending owner brief: in Waiting on you type "Approve" -> approved with no
  `brief.words_judge` line; type a non-exact answer while the judge is slow -> "could not be read just now", card
  open, brief still draft; directions show "A: Forest Vein" (one letter); the agent's "Will you approve brief ...?"
  -> `decision.judged basis owner_card`, no agent decision, no follow-up run.
- **Likely upstream conflicts:** none in upstream files beyond 1.64's seams (`decision-policy.ts` rule order,
  `decide.ts`).

## 2. Stack-side pieces (repo `sasajib/rakazo-bee`, dir `/home/sasajib/the-data/rakazo`)
Not in this fork, but a sync/deploy must keep them working:
- **Compose:** `docker-compose.images.yml` (copied from this fork's `infra/compose/docker-compose.images.yml`; keep the
  fork's `x-app-environment` keys) + `docker-compose.override.yml` (bee-specific mounts, networks, voice env).
- **`.env` keys added for fork features** (names only): `VOICE_AGENT_URL`, `VOICE_AGENT_INTERNAL_TOKEN`,
  `RAKAZO_CSP_CONNECT_SRC`, `STANDING_EMBEDDINGS_URL`, `MEMORY_LEDGER`, `MEMORY_LEDGER_MODEL_URL`, `MEMORY_LEDGER_MODEL`,
  `MEMORY_LEDGER_MODEL_API_KEY`, `MEMORY_EMBEDDINGS_URL`, `MEMORY_EMBEDDINGS_MODEL`, `MEMORY_LEDGER_PACK_BUDGET_MS`,
  `SHELL_BACKGROUND_JOBS`, `SANDBOX_HOST_URL`, `SANDBOX_HOST_TOKEN`, `SANDBOX_HOST_SCREEN`, `RAKAZO_DISABLED_BUILTIN_TOOLS`, `VAULT_FILL_MCP_BROWSERS`, `SKILL_CURATOR`,
  `WEB_AUTO_RELOAD` (web service only, optional; the stack's compose copy needs the line in its `web` service),
  `RAKAZO_IMAGE_TAG`, `RAKAZO_COMPUTER_IMAGE`, `RAKAZO_COMPUTER_IMAGE_TAG`, `POSTGRES_IMAGE` (= `rakazo/postgres-graph:16-pgv-age1.6`).
- **Host units (user systemd):** `bee-rakazo-host-computer` (host computer + screen, 1.15), `bee-rakazo-audit`
  (`sasajib/rakazo-audit`), `bee-rakazo-watch` (`sasajib/rakazo-watch`, Watch MCP + webhooks).
- **Tools:** `host-computer/rakazo-tab-shot` (copy in `~/.local/bin`), user-level `xdotool` in `~/.local/opt/xdotool`.
- **Voice stack:** `/home/sasajib/the-data/rakazo-voice` (LiveKit agent + token server; shared SFU in `/home/sasajib/the-data/livekit`),
  `speech-local/` (Parakeet STT + tiny-voca TTS, container `rakazo-speech-local`), `speech-router.py` (built-in call/dictation).
- **Data-side config (DB, survives image changes, lost on a wipe):** standing orders in `STANDING.md`
  (`r-bee-desktop-browser`, `r-bee-desktop-browser-screen`), Browser MCP entry with secret + allBots, Watch MCP,
  `deployment_settings.computerHost='this-mac'`, bot instructions (records in the stack repo `BOT-INSTRUCTIONS-*.md` and
  `rakazo-watch/docs/bot-instructions.md`).
- **History of deploys + rollbacks:** stack `RAKAZO.md` (one dated section per deploy).

---

## 3. Upstream-sync procedure (mechanical)

### 3.1 Fetch and measure
```bash
cd /home/sasajib/the-data/rakazo-src/rakazo
git status --short                       # must be clean
git fetch origin && git fetch upstream   # separate commands
git rev-list --count upstream/main..origin/main   # fork commits (ledger above)
git rev-list --count origin/main..upstream/main   # behind
git merge-tree --write-tree --name-only origin/main upstream/main | sed 1d   # conflicting files, no checkout touched
```

### 3.2 Merge or rebuild?
- **Merge** (normal): conflicts are few (< ~25 files) and none in files whose fork hunk you cannot re-apply by reading
  the ledger. Most syncs.
- **Rebuild** (rare): hundreds of conflicting files, or upstream rewrote the files carrying several features. Archive
  (`archive/main-pre-<date>` branch + tag, `git format-patch` into `~/the-data/rakazo/fork-archive-<date>/`), branch
  `rebuild/<date>` from `upstream/main`, re-port features one by one **from this ledger** (not blind cherry-pick), ≤ 4
  features per worker, commit + push after each.

### 3.3 Branch and merge
```bash
git branch -f backup/main-pre-sync-$(date +%m%d) main
git switch -c sync/main-$(date +%m%d) main
git merge upstream/main            # never -X ours / -s ours
```
Resolve file by file. For a file upstream reorganised (function moved, file split): take upstream's version
(`git checkout upstream/main -- <f>`), then re-apply the fork delta from `git diff <merge-base> origin/main -- <f>`
using the "Seams" lists above. `pnpm-lock.yaml`: take upstream's side, then `pnpm install` and commit the lock.
CHANGELOG: upstream's released sections verbatim, fork lines under `## [Unreleased]`.
Then:
```bash
pnpm install --frozen-lockfile || pnpm install
pnpm --filter @rakazo/db generate
```
If upstream moved a directory that holds fork files (e.g. `packages/core/src` subfolders), move the fork files beside
their siblings and fix `index.ts` exports.

### 3.4 Gates (all must pass before `main` moves)
1. **Type-check per package, unfiltered counts** (baseline on upstream `dbc0c9d46` too: only the 2 `stripe-invoice-refund.ts`
   errors, which show in adapters/api/worker/testkit; apps/mobile 0):
   `for p in packages/contracts packages/core packages/db packages/adapters apps/api apps/web apps/worker packages/testkit apps/mobile; do (cd $p && npx tsc --noEmit -p tsconfig.json 2>&1 | grep -c "error TS"); done`
   (`npx turbo check` gets OOM-killed on bee under load.)
2. **Biome on the fork's changed files only, never piped:** `npx biome check $(git diff --name-only upstream/main...HEAD -- '*.ts' '*.tsx')`.
3. **Vitest in chunks ≤ 5 min:** at least `packages/adapters/src/{tools,tasks,runs/assembly,runs/tools,runs/lifecycle,memory,memory-ledger,shell-jobs,computers}`,
   `packages/core/src`, `apps/api/src`, `apps/web/src/pages/shell`, `infra/updater/src/compose-env.test.ts`,
   `packages/testkit/src/runtime/executor-turn-checkpoint.test.ts`, mobile call tests. Compare failures against
   `git stash -u` / upstream (`desktop-runtime` (8; 9 at upstream `7364bc727`), `infra/sandboxes/supervisor/src/focus-or-launch.test.ts` (1, since upstream
   `dbc0c9d46`: no xdotool + screen-gateway marker on bee), `mcp-package-installer` fail on bee without the fork too).
   A pure-upstream worktree for comparison: `git worktree add --detach ../upstream-<mmdd> upstream/main`
   + `pnpm install --frozen-lockfile` + `pnpm --filter @rakazo/db generate`.
4. **Postgres tests against pgvector:** start a scratch `rakazo/postgres-graph:16-pgv-age1.6`, then for each of
   `row-security.postgres.test.ts`, `memory-ledger/{ledger,seams}.postgres.test.ts`, `shell-jobs.postgres.test.ts`,
   `chat-wait.postgres.test.ts`, `computer-lifecycle.postgres.test.ts`, `apps/api/src/bots/bot-skills.postgres.test.ts`,
   `skill-curator/curator.postgres.test.ts`, `apps/api/src/bots/skill-learning.postgres.test.ts`,
   `plans/plans.postgres.test.ts`, `messaging/bot-supersede.postgres.test.ts`, `takeover-chat.postgres.test.ts`,
   `wakeup.postgres.test.ts`, `packages/testkit/src/product/authorization.test.ts`,
   `mcp-organization` (1.29: two files) (one fresh database per spec):
   `CI_POSTGRES_URL=postgresql://postgres:pw@127.0.0.1:<port>/rakazo MCP_ALLOW_PRIVATE_ENDPOINT=true pnpm test:integration --spec=<file>`;
   remove the container after. (Plain `postgres:18-alpine` lacks pgvector; the ledger migration fails there.)
   **4b. Journeys are a gate (since 2026-11-26):** `packages/testkit/src/product/journeys.test.ts`, same scratch
   container, one fresh database: `CI_POSTGRES_URL=… MCP_ALLOW_PRIVATE_ENDPOINT=true RAKAZO_BROWSER_BINARY=chromium pnpm test:integration --spec=journeys`
   must be all green (84 of 84 on the fork at `fix/journeys-1126`, 3 runs in a row; pure upstream `50de80b1f` 81 of 81).
   The old "6 of 84 fail" debt had two fork causes, both fixed in the 1.3 continuation rule, and one journey that
   needed the fork's rules spelled out: "a bot_message run cannot rewrite a child's instructions without the owner"
   sets the sender's plan mode to `never` first (`plans/setMode`), because the plan gate (1.22/1.25) refuses
   `message_bot` from an owner-started run without an approved plan. A new upstream journey in which a person's run
   calls `message_bot` needs the same line. To run one case: export the harness env by hand and
   `pnpm exec vitest run packages/testkit/src/product/journeys.test.ts -t '<name>'` against an already migrated
   database (`COPY_TEST_DATABASE=1` copies it per file). Never skip or delete a journey to get green.
5. **Prompt surface:** `npx vitest run packages/adapters/src/runs/assembly/prompt-surface.test.ts`; on failure review
   `git diff __prompt_surface__/` (expect only upstream's edits plus the fork's tool args `lane`, `force`, `review` and
   tools `bot_queue`, `standing_set`), then `-u`. Re-measure the `builtin-tool-bridge.test.ts` byte cap.
6. **Fork markers:** `python3 ops/post-sync-check.py --quick` (source markers + migrations; full run after deploy).
7. **Secret grep:** `git diff upstream/main...HEAD | grep -nE 'oc_sk_|eyJ[A-Za-z0-9_-]{20,}|[0-9a-f]{32,}|(key|secret|token|password)\s*[:=]\s*["'"'"'][^"'"'"' ]{8,}'` → no real values.
8. **Image-vs-git check** before building (a hotfix may exist only in the running image):
   `docker create rakazo/app:<running>` → `docker cp <c>:/app/packages` → `diff -rq` against `git archive <deployed ref>`
   (ignore `apps/desktop`, `apps/mobile`, generated dirs).

9. **Migration order against the live DB:** upstream migrations are dated before the fork's `2027-01-xx` ones. Restore the
   live schema (`pg_dump --schema-only`) + its `_prisma_migrations` rows into a scratch database and run
   `DATABASE_MIGRATION_URL=<scratch> npx prisma migrate deploy` in `packages/db`: it must apply only upstream's new
   migrations, cleanly (Prisma `migrate deploy` applies any unapplied migration, even one dated before applied ones).
10. **Host-computer bundle:** build `host-computer/build.mjs` into a scratch copy (`node build.mjs <fork>`) and diff it with the
   deployed `dist/host-computer.mjs` ignoring path comments; if code differs, rebuild in place and restart the unit at deploy.

### 3.5 Land on main
```bash
git switch main && git merge --ff-only sync/main-<mmdd> && git push origin main
```
Pushing `main` runs upstream's CI on the fork (emails on failure); the gates above are meant to keep it green.

### 3.6 Build and deploy (bee)
```bash
# 1. no live call (read the timestamps before going on)
docker logs --since 20m -t rakazo-voice-agent-1 2>&1 | grep -E 'user said|received job|participant disconnect'
# 2. backups
cd /home/sasajib/the-data/rakazo && TS=$(date +%Y%m%d-%H%M) && mkdir -p backups/deploy-$TS
docker exec rakazo-postgres-1 pg_dump -U rakazo -d rakazo -Fc > backups/deploy-$TS/rakazo.dump && cp .env backups/deploy-$TS/env.bak
# 3. image (tag main-<mmdd><letter>, never reuse a tag)
cd /home/sasajib/the-data/rakazo-src/rakazo && docker build -f infra/compose/Dockerfile -t rakazo/app:<tag> .
# 4. switch + recreate (include migrate); run in the background (compose up looks long-lived)
cd /home/sasajib/the-data/rakazo && sed -i 's/^RAKAZO_IMAGE_TAG=.*/RAKAZO_IMAGE_TAG=<tag>/' .env
docker compose --env-file .env -f docker-compose.images.yml -f docker-compose.override.yml up -d --no-build --force-recreate migrate api worker web supervisor
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3311/health    # 200
```
Computer image changes (rare): build `infra/sandboxes/computer`, set `RAKAZO_COMPUTER_IMAGE_TAG`, stop the team computer
through the supervisor first. Host bundle changes (`host-display.ts` etc.): `cd host-computer && node build.mjs`, restart
`bee-rakazo-host-computer` only with no run active.

### 3.7 Verify (after every deploy)
1. `python3 ops/post-sync-check.py` (full; creates and archives 2 bots) → ALL PASS.
2. `docker exec rakazo-api-1 grep -c <new rpc symbol> /app/packages/contracts/src/skills/skills-rpc.ts` (or the feature's file).
3. A real run from a throwaway bot (`ops/rakazo_rpc.py` or his Neo tab, own tab only): reply arrives; `run.prompt_manifest` logged.
4. Feature live checks from the ledger rows touched by the sync (calls: `scenario_assert.py`; host screen; lanes; skills).
5. Retract throwaway bots' `memory_facts`, archive the bots, clear the `"rateLimit"` sign-in row if a script signed in.
6. Add a dated section to stack `RAKAZO.md` (image, fork SHA, `.env` changes, rollback) and commit/push the stack repo.
Tell him: stale web tabs keep the old bundle until reloaded.

### 3.8 Rollback
- App: `.env` `RAKAZO_IMAGE_TAG=<previous tag>` → `up -d --no-build --force-recreate api worker web supervisor`.
  Fork migrations are additive, so the previous image runs on the newer schema.
- Data: `pg_restore` from `backups/deploy-<ts>/rakazo.dump` (stop app services first) only if a migration damaged data.
- Code: `git branch -f main backup/main-pre-sync-<mmdd>` + force-push only with the owner's word.

---

## 4. Sync log

### 2026-11-30 (i) — upstream `8ca99d0b4..f54019c69` (11 commits, 101 files) + FORK 1.66 → `fix/live-1130h`, tag `main-1130i-src` (no image yet)
- **Base:** fork `main` `e64373366` (tag `main-1130h-src`, FORK 1.65). FORK 1.66 (live 1130h D1, N1, N2, 46g) first
  (`e0d88b84f`), then `git merge upstream/main` = `b53f270fb`.
- **Conflicts (3, all kept both sides):** `adapters/src/runs/assembly/run-assembly-context.ts` (imports: the fork's
  `chatProgressPromptLine` + upstream's `offlineUserComputerCalls`), `run-instructions.prompt.ts` (the fork's
  `KNOWLEDGE_VAULT_CLAUSE` + upstream's `userComputerTurnInstruction`, #6582), `web/.../chat/message-view.tsx` (the
  fork's 1.48 queue tag kept; upstream's `messageAuthorName` replaces the local `replyAuthor`). Prompt-surface
  snapshots unchanged (8/8 without `-u`).
- **Upstream added:** the user's computer state is sent with the turn, not in the system prompt (prompt-cache
  stability, #6582); webhook triggers for routines on mobile (#6589); shared chat preview / reply author / group
  avatar logic (#7253); computer-provider settings wording (#7255); cached chats open at the latest message
  (#7257); field label alignment (#7254); Exact app: thread overlay typing, chat list pin/snooze/archive/sections,
  sign-up and password reset, per-bot model picker, @-mentions (#7265, #7268-#7271; `apps/exact` stays identical to
  upstream, its tsc count moves 229 -> 308 with upstream's new Exact logic).
- **Migrations:** none (upstream or fork). **New env keys:** none.
- **Gates, numbers:** stack `WORKER-L1130h-live-fixes.md`.

### 2026-11-30 (h) — upstream `f2cebf3bf..8ca99d0b4` (4 commits, 14 files) + FORK 1.65 → `fix/brief-owner-words-1130`, tag `main-1130h-src` (no image yet)
- **Base:** fork `main` `5dec9c476` (tag `main-1130g-src`, FORK 1.64). FORK 1.65 (his own words settle a brief card)
  first, then `git merge upstream/main` = `97cd9bfea`.
- **Conflict (1):** `adapters/src/tools/builtin-tool-bridge.test.ts`, the listed-tools byte cap: upstream #7235 adds
  "read another bot's with list_fleet" to `update_bot` (+36; upstream cap 38_343 -> 38_379); the fork's cap stays
  51_230 (measured 51_181: 1.64's brief_write -36 and this +36). `builtin-fleet.tool-definition.ts` auto-merged.
  The 4 prompt-surface tool snapshots take the same update_bot line (+36 bytes each; nothing else changed).
- **Upstream added:** a chat is marked read for the person who writes in it (#7247, `db/threads/{messages,
  thread-reads}.ts`); update_bot points to list_fleet for another bot's settings (#7235); the Exact alpha is named
  "Rakazo Exact" (#7249, docs + app.json + release workflow); feature-map gaps are reported, not failed (#7246).
- **Migrations:** none (upstream or fork). **New env keys:** none.
- **Gates, numbers:** stack `WORKER-BW-brief-words-1130.md`.

### 2026-11-30 (g) — upstream `327ce9ba6..f2cebf3bf` (9 commits, 40 files) + FORK 1.64 → `fix/rule-scope-2-1130`, tag `main-1130g-src` (no image yet)
- **Base:** fork `main` `f3d3f9999` (tag `main-1130f-src`, FORK 1.63; live image `main-1130f`). FORK 1.64 (live 1130f
  D1-D6) first, then `git merge upstream/main` = `f8f3cc617`. **No content conflict.**
- **Auto-merged, checked:** `apps/web/src/components/messages/ArtifactFileCard{,.test}.tsx` (fork 1.47 file card +
  upstream #7229 inline-video thumbnails: web tests pass); `apps/api/src/routes/bots.ts` + `contracts/bots-rpc.ts`
  (#5479: the vault `remove` procedures now return `removed`, which `forgetBotSecret` already gave; no fork hunk
  there, tsc clean); `pnpm-lock.yaml` (chat-ui math typesetting deps, #6677). No prompt or tool text from
  upstream (the 4 tool snapshot changes are 1.64's brief_write).
- **Upstream added:** LaTeX equations typeset in web/desktop chat (#6677); Google/Apple sign-in to an existing account
  on a mailbox they host (#7225); a Vault deletion is logged only when something was removed (#5479); provider
  sign-in shown as connected with Disconnect (#7234); inline video thumbnails (#7229); retries for interface
  language sync (#7227) and mobile transcript reads (#7228); iOS momentum scroll (#7236); desktop release test
  paths (#7213).
- **Migrations:** none (upstream or fork). **New env keys:** none.
- **Gates, numbers:** stack `WORKER-SC2-rule-scope-1130.md`.

### 2026-11-30 (f) — upstream `4c4715bfe..327ce9ba6` (16 commits, 89 files) + FORK 1.63 → `sync/upstream-1130b`, tag `main-1130f-src` (no image yet)
- **Base:** fork `main` `0e38c5e8f` (tag `main-1130e-src`, FORK 1.62; live image `main-1130c`). `git merge
  upstream/main` = `fcfa70436`. **Decision: merge** (4 content conflicts, all in ledger seams of 1.33 and 1.46).
- **Conflicts and resolutions** (fork kept, upstream's change on top):
  - `runtime/pi/tools/pi-runtime-tools.ts` (ask_user): upstream #7215 refuses a filler question (one word, one-letter
    choices) before the card; the fork's `decideAsk` (1.46) follows it, so a filler call is refused before any judge.
  - `tasks/background-helpers{,.prompt,.test}.ts`: upstream #7223 refuses a helper model pin whose provider he
    declined (`withoutDeclinedModels`, `HELPER_MODEL_DECLINED`); beside the fork's queue/budget/origin notes and
    imports (1.33). The pin is resolved before the queue branch, so a queued helper is checked too.
- **Not a conflict, checked:** #7210 (`remember` old_text matched against the escaped memory) keeps the 1.62
  `STANDING.md` guard (post-sync marker); #7220 (replayed images labelled) auto-merged into the fork's history
  replay; #7218/#7222 (supervisor volume subpaths on an older Docker API, remote desktop archive) touch no fork
  hunk; #7179 (organization models in the main picker) is UI/API only. Prompt-surface snapshots
  unchanged (no upstream or fork prompt/tool text change in this range).
- **FORK 1.63** (own rules in the decision judge) landed on the same branch: see the ledger row.
- **Migrations:** one new upstream `20270106090000_ai_data_declines` (new table, FKs to `user`/`spaces`/`space_members`,
  no RLS, like upstream). On a copy of the live schema + `_prisma_migrations` (380) + `_deferred_migrations` (2 seen
  at the 1130c deploy), the real deploy path (`deployMigrations`) applied exactly 4: the two `-- deferred` drops held
  back at 1130c (`20270105120001_drop_usage_records_space_user_created_idx`, `20270105160001_retire_bot_wide_mcp_key`),
  `20270106090000_ai_data_declines`, and the fork's `20270210090000_rule_scope` (1.62, not yet live) → 384; a second
  run: nothing pending. The 1130c migration set on the migrated copy: "No pending migrations". Rollback below
  `main-1130c` first needs `CREATE UNIQUE INDEX CONCURRENTLY "bot_mcp_servers_botId_serverId_key" ON
  "bot_mcp_servers" ("botId","serverId")` (and, for speed only, `CREATE INDEX CONCURRENTLY
  "usage_records_spaceId_userId_createdAt_idx" ON "usage_records" ("spaceId","userId","createdAt")`); both
  succeeded on the copy. Rollback to `main-1130c` itself needs nothing.
- **New env keys:** none.
- **Gates, numbers:** stack `SYNC-UPSTREAM-1130b.md`.

### 2026-11-30 (c) — upstream `7364bc727..4c4715bfe` (127 commits, 679 files) → `sync/upstream-1130`, tag `main-1130c-src` (no image yet)
- **Base:** fork `main` `9f9c56a5f` (1.59, image `main-1130a` live). `git merge upstream/main` = `745a4540d`, then
  `origin/main` (1.60 `d1548ce85` + 1.61 `e639f1656`) merged in = `b149f4963` (clean). **Decision: merge** (12 content
  conflicts, all in ledger seams; no upstream release tag in the range).
- **Conflicts and resolutions** (fork kept, upstream's change ported onto it):
  - `computers/computer-lifecycle.ts`: upstream #6997 wakes a waiting run on lease-change signals (`WakeLatch`,
    `computerLeaseTopic`, DB triggers in `lease_change_signals`). The 1.40 quick jittered retries for command slots stay
    first; after them upstream's wake-aware backoff (`options.nextWaitMs()`). The inner `waitForComputerLease` takes the
    fork's wide input (threadId, maxSlots, use, commandSlots). Not a textual conflict: upstream's new "held" check in
    `acquireDedicatedScreenLeaseFence` used `computerId_botId`; the fork's unique is `computerId_botId_slot`, so it reads
    slot 0 (the dedicated screen lease). Slot releases are row deletes/expiries, so the triggers signal them too.
  - `runs/assembly/run-assembly-capabilities.ts`: fork `runLease.take()` (1.40) kept; `deps.realtime` passed to
    `waitForRunComputerLease` inside the fork's lease factory.
  - `runs/assembly/run-assembly-history.ts`: upstream #7010 moved the current-run image lookup to
    `loadCurrentRunImageMessages` (db); the fork's merged queue ids (1.48) ride as `mergedIds` in its candidate list.
    Upstream #6985 `reportRecallFailure` takes the fork's run/space/thread/bot ids as attributes.
  - `tools/builtin-fleet.tool-definition.ts`: fork's spawn_bot skills sentence on upstream's "thread, screen, and memory".
  - `components/messages/ArtifactFileCard.tsx`: upstream's MP4 player (#7181) first, then the 1.47 server-preview rule.
  - `threads/thread-message-pages.test.ts`: the 1.21 card test plus upstream's per-trigger classification test (#7116).
  - `supervisor/computer-spec.test.ts`, `adapters/contracts/core index.ts`, `apps/web/package.json` (upstream
    better-auth 1.7.28 + fork livekit-client), `pnpm-lock.yaml` (upstream's, then `pnpm install`): both sides.
- **Not a textual conflict, fixed after the merge:** upstream #6859 made `bot_mcp_servers` unique per member
  (`botId_serverId_userId`); 1.23 `mcp-server-reuse.ts` looks up the run owner's assignment; the fork's two MCP
  postgres specs read with `findFirst`. `lease-signals.postgres.test.ts` (upstream) names slot 0. The fork's
  `executor-skills-rules-triggers.test.ts` mock gained `steeringMessage.findMany` (#7010 reads steering rows first).
- **Prompt surface:** 4 tool snapshots regenerated; only upstream's edits (spawn_bot "screen" wording + schema +52 B,
  inventory description no longer lists exposed tools). Tool counts unchanged (owner chat 71), every fork tool intact.
- **Migrations (8 upstream, none of ours):** `20270105120000_usage_records_covering_idx`,
  `20270105120001_drop_usage_records_space_user_created_idx`, `20270105140000_lease_change_signals`,
  `20270105150000_mcp_oauth`, `20270105160000_computer_own_connection`, `20270105160000_member_mcp_assignments`,
  `20270105160001_retire_bot_wide_mcp_key`, `20270105160002_mcp_card_history`. On a copy of the live schema +
  `_prisma_migrations` (374 rows) `migrate deploy` applied exactly these eight (382); a second run had nothing
  pending; `work_items_retire_inbox_*` triggers intact. Rollback note: `retire_bot_wide_mcp_key` drops
  `bot_mcp_servers_botId_serverId_key`, which the pre-sync `routes/mcp.ts` upsert needs; before rolling back to
  `main-1130a/b` run `CREATE UNIQUE INDEX CONCURRENTLY "bot_mcp_servers_botId_serverId_key" ON "bot_mcp_servers"
  ("botId","serverId")` (proved on the copy).
- **New upstream env keys** (compose anchors, empty defaults): `OTEL_EXPORTER_OTLP_PROTOCOL`,
  `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL`, `BOAT_OAUTH_CLIENT_ID`, `BOAT_OAUTH_CLIENT_SECRET`; opt-in `tailscale` profile
  (`TAILSCALE_AUTH_KEY`, `TAILSCALE_HOSTNAME=rakazo`, `TAILSCALE_IMAGE`).
- **Gates, numbers, upstream features:** stack `SYNC-UPSTREAM-1130.md`.

### 2026-11-28 (b) — upstream `50de80b1f..7364bc727` (78 commits) → `sync/upstream-1128`, image `main-1128b`
- **Base:** fork `main` `cb7267034` (tag `pre-sync-1128`, image `main-1128a`, live). `git merge upstream/main` =
  `555b31186`. **Decision: merge** (8 content conflicts, all in ledger seams; no upstream release tag in the range;
  mobile app version 1.0.22).
- **Conflicts and resolutions** (ours kept, upstream's change ported onto it):
  - `apps/api/src/integrations/mcp-servers.ts`: **upstream fixed the 1.29 reply defect** (`availability` falls back
    to the viewer's Space). The local hunk is dropped and upstream's line taken; the two fork tests and the
    `post-sync-check.py` marker now pin upstream's shape. The list guard (`readableMcpServers`) stays.
  - `apps/api/src/routes/threads.ts`: upstream moved the send body to `threads/thread-send.ts` (`sendAsUser`,
    which keeps the teaching check). Upstream's `send` taken; the plans service and `plans.*` routes (1.20) on top.
  - `runs/lifecycle/chat-wait.ts` + `chat-wait.postgres.test.ts`, `runs/lifecycle/run-lifecycle.ts`: fork `lane`
    (1.6) beside upstream's `clientNonce` (#6960: a follow-up after an app is connected waits for its chat).
  - `runs/turn/run-model-turn.ts`: imports of both sides (`TALK_RUN_TRIGGER`, `isAppConnectionFollowUp`).
  - `tools/skill-tools.ts`: upstream's organization-skill reads (`visibleSkillQuery`,
    `personalOrOrganizationItemIn`, `findPersonalSkillName`, #6855) with the fork's per-agent selection filter
    (1.17) applied to them, so an organization's shared skill is chosen, filtered, pinned and auto-loaded like any
    other. **Upstream's rule taken** for name clashes: a new skill's name is checked against the member's own
    skills only (an organization's skill may carry the same name; the member's own is listed first).
  - `tools/builtin-tool-bridge.test.ts`: upstream's async `find` helper and comment; fork expectations (scratchpad
    always listed); cap re-measured 49_983 (find_tool wording +21) → `50_040`.
- **Not a textual conflict, fixed after the merge:**
  - `core/messages/message-visibility.ts`: upstream's new block kind `feedback_receipt` (#6958) is `false` in
    `NEEDS_PERSON_BY_KIND` (1.21); tsc failed in core, db, adapters, api, worker, web, mobile and testkit until then.
  - **Team's shared screen (1.14) vs upstream #6773** (a Team Computer desktop with no run on it closes after 30
    minutes): the shared screen has no run lease, so it would have been closed 30 minutes after set-up whoever was
    working. Its idle time now counts from its last use; see 1.14. **Ours wins** on "the browser stays while bots
    use it"; upstream's close still applies 30 minutes after the last use.
  - Skill curator (1.19): an organization's shared skill reads as source `user`; it is now named to the curator
    but never offered for a patch (`readOnly` on `VisibleSkill`; `planProposal` answers `read_only`).
- **Upstream changes checked against fork features:** #6821 (`find_tool` finds apps and paid services; `findTools`
  is async and takes sources): the pinned core tools (1.7) and the fork's tool labels merged untouched, bridge tests
  green. #6960 (`sendAsUser`, app-connection follow-up runs): such a run is a `follow_up` of the owner, so lanes,
  the plan gate and admission apply as for his own message. #6855/#6853/#6835/#6856 (organization skills, plugins,
  app connections, models): `agent_skills.spaceId`/`userId` are nullable now; every fork reader goes through
  `listAgentSkillRecords`, and the fork's `bot_skills`, `space_pinned_skills`, curator and learning specs pass on a
  migrated database. Upstream renamed `mcpServerIn` to `personalOrOrganizationItemIn`; the 1.23 reuse rule still
  reads the owner's own servers only. #6843, #6963, #6885 (tool-result replay, MCP result budget, one retry of a
  malformed tool call) are additive. 1.30 (removed bot is not read again): upstream did not touch the batcher or
  the log line; the local patch stays.
- **Prompt surface:** 4 tool snapshots regenerated; the only difference is `save_page`'s schema (+640 bytes,
  upstream #6772 lists a bot's pages). Tool counts unchanged (owner chat 68), `prompts.md` and `vault-fill.md`
  unchanged, every fork tool and argument intact.
- **Migrations (9 upstream, none of ours):** `20270102130000_organization_app_connections`,
  `20270102140000_multiple_organization_app_accounts`, `20270102140000_organization_model_connections`,
  `20270102140000_organization_vault`, `20270102150000_organization_login_session`,
  `20270102150000_organization_model_selection`, `20270103120000_organization_skills_plugins`,
  `20270104120000_page_version_abilities`, `20270104130000_page_apps`. They sort before the fork's
  `20270105090000_agent_concurrency`. On a copy of the live schema + `_prisma_migrations` (356 rows) `migrate
  deploy` applied exactly these nine (365 after); a second run had nothing pending.
- **New upstream env keys:** `PROTECTED_BROWSER_IMAGE`, `PROTECTED_BROWSER_SECCOMP_PROFILE` (API host only, not
  passed by compose; needed only for an organization's shared sign-in sessions, #6858). No compose anchor change.
- **Host-computer bundle:** differs from the deployed one (shared contracts and core code only; nothing under
  `computers/host`); rebuild + restart the unit at deploy.
- **Gates, numbers, behaviour changes, image id:** stack `SYNC-1128.md`. Rollback = image `main-1128a` + tag
  `pre-sync-1128`.

### 2026-11-28 — three fix branches of the 2026-11-28 audit (no upstream change) → `integrate/1128`, image `main-1128a`
- **Base:** fork `main` `6573e5f6a` (image `main-1126d`, live). Merged, in this order, with real merge commits:
  `fix/tools-reliability-1128` (`9de9a9cef`, 1.36-1.39) = `0b1bafb9b`; `fix/skills-rules-autoload-1128` (`f0d769c07`,
  1.32) = `e4a85162c`; `fix/long-task-continuity-1128` (`b3fecbdfd`, 1.33) = `0b2dba677`. Tag `pre-sync-1128` marks the
  integrated commit.
- **Conflicts:** `docs/FORK.md` twice (ledger sections added at the same place: all kept, in number order) and
  `ops/post-sync-check.py` once (both sides appended to `MARKERS`: both kept). Everything else merged by itself and
  was checked by hand: `run-instructions.prompt.ts` (1.33 `openWorkClause` + `delegationContinuityClause` beside 1.32
  `standingOrders` + `pinnedSkills`), `row-security.ts` (`QueuedHelper`, `OpenWorkState`, `space_pinned_skills`), the
  three compose anchors (23 new keys), `pi-runtime-tools.ts`. The Prisma client must be regenerated after the merge.
- **Added on top (1.33):** a continuation run no longer sends `<agent> finished` for every part; one notification at
  the end of the chain, or the stalled notice.
- **Broken on the branches, found by the full vitest run, fixed here (tests only):** `apps/api/src/messaging/
  messaging-inbound.test.ts` (3: the Stop mocks lacked `queuedHelper` / `scratchpadItem`, 1.33),
  `apps/api/src/computers/router-computers.test.ts` (3: exact match on the path-escape message that 1.36 made
  longer; the person's file browser gets the longer text too), `packages/testkit/src/runtime/
  pi-runtime-checkpoint.test.ts` (1: a step with `write_file` runs in order since 1.36, so the case about siblings
  running at once sets `COMPUTER_WRITES_IN_ORDER=0`). A worker's vitest paths must include `apps/api/src` and
  `packages/testkit/src/runtime` whole.
- **Prompt surface:** only 1.32 changed it (`bot_skills` `pin` / `unpin` / `list_pinned`, +142 bytes per surface; the
  loaded-skills sample in `prompts.md`); `-u` after the merge changes nothing. Pinned-tool cap re-measured 49_962,
  cap stays `50_020`.
- **Migrations:** `20270129090000_helper_queue`, `20270129100000_space_pinned_skills`, `20270130090000_open_work`; on a
  copy of the live schema + `_prisma_migrations` (353 rows) `migrate deploy` applied exactly these three (356 after),
  a second run had nothing pending.
- **Host-computer bundle:** differs from the deployed one by one line (1.36: `workspace: computer.providerRef`);
  rebuild + restart the unit at deploy.
- **Deploy needs:** the 23 new keys in the stack's `x-app-environment` anchor only to pass a value (all default on).
- **Gates, numbers, env key list, image id:** stack `INTEGRATE-1128.md`. Rollback = image `main-1126d`.

### 2026-11-26 (c) — two fix branches + organization MCP server patch (no upstream change) → `integrate/1126c`, image `main-1126c`
- **Base:** fork `main` `051c16885` (image `main-1126b`, live). Merged `fix/journeys-1126` (`938172ba2`) and
  `fix/reload-askfirst-1126` (`9691dd126`) with real merge commits. One conflict, `ops/post-sync-check.py` (both
  sides appended markers to the end of `MARKERS`: both kept); `docs/FORK.md` merged by itself.
- **Defect fixed on top (1.29):** organization-level MCP server creation answered 500 and broke `mcp/servers/list`.
  Reproduced on pure upstream `50de80b1f` with the same spec, so it is upstream's; carried as a local patch.
- **Not deployed by this entry.** Deploy needs the `WEB_AUTO_RELOAD: ${WEB_AUTO_RELOAD:-}` line in the stack's
  `web` service (1.27); rollback is `ops/rollback.sh main-1126b`. Gate numbers: stack `INTEGRATE-1126c.md`.

### 2026-11-26 (b) — post-live fixes + upstream `4f4189032..50de80b1f` (67 commits) → `sync/upstream-1126`, image `main-1126b`
- **Base:** fork `main` `49d2743ed` (tag `pre-sync-1126`, image `main-1126a`, live-verified). First `fix/post-live-1126`
  (`979685f61`: vault_fill script tool by availability 1.16b, `ops/rakazo_rpc.py` large results 1.9, memory/curator model
  budget 1.10/1.19), then `git merge upstream/main` = `eccc87ac6`. **Decision: merge** (12 content conflicts, all in
  ledger seams; 67 upstream commits, no upstream release tag in the range).
- **Conflicts and resolutions** (ours kept, upstream's change ported onto it):
  - `apps/api/src/app.ts`: fork voice-agent routes + upstream `mountBotAccess`; `mountVoiceHttpRoutes(…, env)` (upstream
    #6804 cross-site cookie guard) stays mounted before the fork routes, so it covers them (1.1).
  - `computers/computer-lifecycle.ts`: imports of both sides; upstream #6817 made slot-aware (1.2). **Ours wins** on
    "other lanes keep running": with several slots, background work yields only the slots the waiting people need.
  - `runs/assembly/run-instructions.prompt.ts` + `runs/executor/executor.test.ts`: `secretGuidance(disabled,
    vaultFillOffered)` (1.16b) + upstream's `ask_user` sentence (#6814) and scratchpad wording (#6745).
  - `runs/executor/executor.ts`: `run.audit_summary` (1.8) + upstream's prompt-task callback (#6707).
  - `runs/lifecycle/run-complete.ts`: `keptTurnTranscript` (#6747) + `notifyOpenOwnerCards` (1.21).
  - `runs/tools/run-tool-selection.ts`, `runs/wakeups/background-job-handlers.ts`: imports of both sides
    (`VAULT_FILL_TOOL`, `runMayStartShellJobs`, `agentConnectionTools`; `pollShellJob`, `deliverTaskCallback`).
  - `runs/tools/run-tools-memory.ts`: upstream `remember {shared}` (#6740) + fork `memory.save` log (1.8) + the
    STANDING.md guard (1.5). **Ours wins:** standing orders stay the binding rule store.
  - `runtime/pi/tools/pi-runtime-tools.ts`: fork labels kept; `save_shared_memory` label dropped with upstream.
  - `tools/builtin.tool-definition.ts`: `sharedMemorySaveError` / `MAX_SHARED_MEMORY_CHARS` removed with upstream (the
    guard moved to `remember`).
  - `tools/builtin-tool-bridge.test.ts`: upstream's comment + fork notes; cap re-measured 49_820 → `49_880`.
- **Not a textual conflict, but broken by the merge and fixed:** `vault_fill` (upstream #6818 labels MCP sources by display
  name; see 1.16b); `executor.test.ts` prompt expectation. Nothing else failed after the merge.
- **Upstream changes checked against fork features:** #6814 "option cards" is prompt wording for the existing `ask`
  block: **no new message block kind** in this range, so `NEEDS_PERSON_BY_KIND`, plan-card history text, message-quote
  and the mobile presentation switches needed nothing (tsc on core/web/mobile confirms). #6768 (unavailable built-ins in
  `find_tool`) merged untouched. #6747 (stored turn transcripts): the ledger block, standing orders and notices live in
  the instructions, not in the turn, so they are not replayed; a turn whose card or mid-turn message sits between prompt
  and reply falls back to the old replay (plan cards keep their status text); a tool-free talk run replays stored turns
  with tool calls the old way. #6717 (text before an approval card) and #6796 (signed webhook deliveries) are additive.
  #6707 (bot API / MCP server / CLI): requests go through `threads/send` as the key's owner, so lanes, plan gate and
  admission apply; such a run counts as owner-started. #6827 (organization MCP servers): `availableInSpace` still
  filters by owner, so 1.23 reuse never picks an organization server; upstream's "your organization already added this
  server" check runs after the reuse check.
- **Prompt surface:** 4 tool snapshots regenerated; diff = upstream's own edits (`ask_user`, `remember` + `shared`,
  `create_child_routine`/`schedule_*` `endAt`, `save_page`, `delete_shared_memory` wording; `save_shared_memory` removed:
  owner chat 69 → 68 tools, 85,381 → 86,283 bytes). `prompts.md`, `vault-fill.md` unchanged. Fork tools and arguments intact.
- **Migrations (7 upstream, none of ours):** `20270101000100_page_images`, `…000200_notification_sounds`,
  `…000200_page_reader_states`, `…000300_access_grant_codes`, `…000400_free_byok_tiers`, `20270101100000_bot_access`,
  `20270102120000_organization_mcp_servers`. They sort between the fork's `20261231235500_memory_ledger` and
  `20270105090000_agent_concurrency`. On a copy of the live schema + `_prisma_migrations` (345 rows) `migrate deploy`
  applied exactly these seven, no error (352 rows after).
- **New upstream env keys:** `PARALLEL_API_KEY`, `PLUGIN_GITHUB_TOKEN` (app anchor), `CREDIT_CODES` (api). Fork:
  `MEMORY_LEDGER_MODEL_MAX_TOKENS`. All optional; the stack compose file needs the lines only to pass a value.
- **Gates:** `npx turbo check` 25/25 tasks, 0 `error TS` (upstream worktree: 25/25, 0). Biome on the 341 `.ts/.tsx` files
  changed vs upstream: exit 0 (6 warnings). Vitest non-postgres, fork vs pure upstream `50de80b1f`, same FAIL list:
  `desktop-runtime` 8, `mcp-package-installer` 1, `focus-or-launch` 1. Mobile `apps/mobile` 380 files / 4,629 tests pass.
  Postgres specs on `rakazo/postgres-graph`, one fresh database each: numbers in stack `SYNC-1126.md`. 102 of 102
  `post-sync-check.py` markers.
- **Journeys (extra, not a gate):** fork 78 passed / 6 failed of 84; pure upstream 81/81; pre-sync fork `main` in the
  same container: see stack `SYNC-1126.md`. The six are the fork's old failures (see 3.4), none new.
  **Fixed after this sync on `fix/journeys-1126` (84 of 84, see 3.4 step 4b and stack `FIX-1126-journeys.md`).**
- **Dropped / changed in behaviour:** the `save_shared_memory` tool is gone (upstream removed it; `remember {shared:
  true}` replaces it, minus STANDING.md). Background work now yields a bot's free computer slot(s) to a waiting
  person's run (upstream #6817, slot-aware here). Nothing of the fork was dropped.
- **Deploy record, image id, host-bundle diff, rollback:** stack repo `SYNC-1126.md`. Rollback = image `main-1126a` + tag
  `pre-sync-1126`.

### 2026-11-26 — three fork branches integrated (no upstream change) → `integrate/1126`, image `main-1126a`
- **Merged, in order, with merge commits:** `fix/cards-plans-mcp-1126` (`014ae8b5f`, 1.21-1.26) = `881e9133b`;
  `feat/vault-fill-mcp-browser` (`376b6d03f`, 1.16b) = `6b69eac81`; `feat/agent-skill-assign-tool` (`a33e79bc1`, 1.17a) =
  `55fe5eeea`. Tag `pre-sync-1126` marks the integrated commit (the base of the next upstream sync).
- **Conflicts:** only the four `__prompt_surface__/tools.*.md` snapshots, in the third merge (cards changed `message_bot`
  and `plan_propose`; skills added `bot_skills` and changed `spawn_bot`, `update_bot`). Taken from the skills side and
  regenerated with `-u`; the diff against `6ae098ad1` is exactly those five tools (+1 tool, +1_169 bytes per surface) plus
  the new `vault-fill.md`; `prompts.md` unchanged. Everything else merged without conflict and was checked by hand:
  ledger rows (1.16b, 1.17a, 1.21-1.26, no number clash), all 95 `post-sync-check.py` markers (61 + 23 + 5 + 6),
  `CORE_BUILTIN_TOOL_NAMES` (`vault_fill`, `bot_skills`, `plan_propose`), the approval-exempt list (both) and the
  own-state list (`bot_skills`), `BUILTIN_TOOL_NAMES`, the five new keys in all three compose anchors
  (`PLAN_DEFAULT_MODE`, `MCP_REUSE_APPROVED_SERVERS`, `MCP_OWNER_REQUEST_AUTO_APPROVE`, `VAULT_FILL_MCP_BROWSERS`,
  `VAULT_FILL_MCP_BROWSER_SHAPES`), `child-bots.ts` + `run-tools-fleet.ts` (`seed` of 1.17a beside `inheritMcpServers` of 1.23).
- **Pinned-tool cap:** re-measured 49_081 (bot_skills +874, message_bot +55, plan_propose -21), cap `49_140`.
  `vault_fill` is pinned but not offered in that test's owner chat (no MCP browser configured).
- **Migrations:** `20270126090000_plan_coverage`, `20270127090000_plan_notify`; on a copy of the live schema +
  `_prisma_migrations` (343 rows) `migrate deploy` applied exactly these two.
- **Host-computer bundle:** differs from the deployed one (1.24 export skip, contracts enums); rebuild + restart the unit at deploy.
- **Gates and deploy record:** stack repo `INTEGRATE-1126.md`.

### 2026-11-25 — upstream `7dbc01748..dbc0c9d46` (76 commits, incl. Release v0.16.0) → `main` `42d432574`, image `main-1125a`
- **Decision: merge, not rebuild.** 46 fork commits vs 76 upstream; `git merge-tree` touched 91 files but only **11 had content
  conflicts**, all in seams the ledger names (well under the ~25-file merge threshold). Backup: branch + tag
  `backup/main-pre-sync-1125` (= `7453a0fc2`), pushed.
- **Conflicts and resolutions** (ours kept, upstream's fix ported onto it):
  - `tools/builtin-computer.tool-definition.ts`: upstream turned the shell description into `shellDescription(screenTool)`
    (adds "open the bot's screen" when a graphical program finds no display). Took upstream's function; its base text
    `SHELL_DESCRIPTION` is the fork's background-job wording (1.11). **Ours wins** on the base text.
  - `runs/tools/run-tool-selection.ts`: upstream's `withShellScreenTool` applied AFTER the fork's job-tool filter (1.11).
  - `runs/tools/run-tools-computer.ts`: the shell result carries both the fork's job limit `note` and upstream's
    no-display `notice`; `postBytesToChat` import (1.12) and upstream's `screenOpeningTool` import both kept.
  - `infra/sandboxes/supervisor/src/routes.ts` (exec): fork's team-shared screen key (`screenIdentity(...).screenKey`, 1.14)
    kept; upstream #6658 rule "no screen for this key = no DISPLAY" applied to that key (before: fork fell back to index 0).
  - `runs/assembly/run-assembly-context.ts`: plan imports (1.20) + upstream `routineEnded`.
  - mobile `lib/calls/incoming-calls.ts` + test, `lib/thread/thread-voice.ts`: upstream added automatic spoken language
    (`loadCallAutoLanguage`, transcriber check before answering, Space-scoped request context). Fork LiveKit transport (1.1)
    kept: the transport is resolved before the automatic-language check, and on LiveKit no voice provider/transcriber is
    asked for (**ours wins**: upstream would refuse an automatic-language call without a transcriber; the voice agent
    transcribes). Upstream's `captureApiRequestContext(spaceId)` + `stillHere()` now also guard the fork's LiveKit start.
  - `apps/web/src/pages/shell/chat/chat-column.tsx`: fork lesson bar (1.19) + upstream `FileDropZoneContext`.
  - `tools/builtin-tool-bridge.test.ts`: upstream's comment + fork note; cap re-measured 48_173 → `48_230` (upstream 37_791).
  - `CHANGELOG.md`: fork lines under Unreleased, upstream 0.16.0 verbatim.
- **Auto-merged fork seams re-checked:** all 57 `post-sync-check.py` markers present; prompt-surface snapshots changed only by
  upstream's `schedule_create`/`schedule_update` `endAt` wording (fork tools/args unchanged).
- **New upstream migration** `20261231230000_routine_ends_at` (dated before the fork's 2027-01 migrations): applies cleanly on
  an empty DB and on a copy of the live schema + `_prisma_migrations` (only it is pending there).
- **Gates:** tsc per package = upstream baseline (2 stripe errors in adapters/api/worker/testkit; others 0; mobile 0).
  Biome on 302 fork-touched files: exit 0 after `--write` (organize-imports in 2 files). Vitest 11 chunks: only
  `desktop-runtime` (8) + `focus-or-launch` (1) fail, identical on pure upstream `dbc0c9d46`. Mobile `apps/mobile/lib`
  3910/3910. 14 postgres specs (incl. authorization inventory, row-security) PASS on `rakazo/postgres-graph`. compose-env PASS.
  Secret grep: fixtures only. Image-vs-git (`main-1124s` vs `f05e734f0`): no image-only edits.
- **Not re-ported / dropped:** nothing. Upstream fixes kept: all 76.
- **Deploy (bee, 2026-11-24 23:32 UTC):** no live call (voice agent log empty for 20 min) and no running runs; backups
  `backups/deploy-20261124-2331/{rakazo.dump,env.bak}`; image `rakazo/app:main-1125a` (`--build-arg GIT_SHA=42d432574…`);
  recreated `migrate api worker web supervisor` (migrate applied `routine_ends_at`); `/health` 200; stack compose gained
  upstream's `SANDBOX_COMPUTER_GPU` key. Host-computer bundle differed (upstream code pulled in transitively), so
  `host-computer/build.mjs` was re-run and `bee-rakazo-host-computer` restarted (listening 172.17.0.1:7093/7094). Voice agent
  unchanged (deployed copy == example), not rebuilt. Computer image not rebuilt (upstream GPU change is not used by host mode).
- **Live checks (throwaway bots, archived; no ledger facts written):** `post-sync-check.py` full ALL PASS (repeat refused
  4→3, same lane serial, other lane parallel). Probe bots: `/api/voice/agent` → `{mode: livekit}` (1.1); talk run 18 s into a
  40 s host shell, answered in 3 s (1.3); shell on the desktop host (1.15, rebuilt bundle) 40 s, output returned;
  `computer_observe share:true` posted an image message (1.12/1.15); `computer/screenUrl` → `/novnc/session/view/…` (1.15);
  delegation request → `plan_propose` card pending → `plans/decide approve` → `message_bot` → B's `bot_message` run
  completed (1.20); `agentSkills/forBot`, `skillLearning/settings`, `plans/settings` answer (1.17/1.19/1.20);
  `run.prompt_manifest` logged; `tools.exposed` 78 on an owner run.
- **Not verified live this sync:** a spoken call (`scenario_assert.py`: the voice-agent account's space has no bots/model);
  mobile LiveKit + automatic language (APK not built; unit tests only); background shell jobs (desktop host skips them by
  design; unit + postgres tests only); Team-Computer shared screen exec path (not used on bee; unit tests only); skill
  curator card flow (unchanged seams; tests only).
- **New baseline failure:** `focus-or-launch.test.ts` (1, upstream test, same on pure upstream).
- **Rollback:** `.env` `RAKAZO_IMAGE_TAG=main-1124s` → recreate `api worker web supervisor` (the new `routines.endsAt` column
  is additive; the old image ignores it); host bundle backup `backups/deploy-20261124-2331/host-computer.mjs` (copy over
  `host-computer/dist/host-computer.mjs`, restart the unit; or rebuild from `backup/main-pre-sync-1125` with `node build.mjs`).
