import { Trans, useLingui } from "@lingui/react/macro";
import type { WorkItem, WorkItemStateName, Workstream } from "@rakazo/contracts";
import { Button, buttonVariants, OptionSelect, Spinner } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { ChevronLeft } from "lucide-react";
import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { IconTooltip } from "../../components/IconTooltip";
import { Notice } from "../../components/Notice";
import { WindowChrome } from "../../components/WindowChrome";
import { takeInitialBootstrap } from "../../lib/bootstrap";
import { formatRelativeTime } from "../../lib/locale/relative-time";
import { desktopBridge } from "../../lib/platform/desktop";
import { useSpaceQueries } from "../../lib/query/query";
import { useSpaceRpc } from "../../lib/query/space-rpc";
import { errorText } from "../../lib/query/user-error";

const NO_ITEMS: WorkItem[] = [];
const NO_STREAMS: Workstream[] = [];
const NO_BOTS: Array<{ id: string; name: string }> = [];

type StateFilter = "open" | "all" | WorkItemStateName;

const LIVE: WorkItemStateName[] = [
  "open",
  "working",
  "waiting_on_owner",
  "waiting_on_agent",
  "stalled",
];

/** Where an item opens: its chat, at the message that gave the work. */
export function workItemHref(item: Pick<WorkItem, "ownerBotId" | "sourceMessageId">): string {
  return item.sourceMessageId
    ? `/app/${item.ownerBotId}?m=${encodeURIComponent(item.sourceMessageId)}`
    : `/app/${item.ownerBotId}`;
}

/**
 * Fork (FORK.md 1.45): the owner's Work page. Every piece of work he gave, grouped by workstream,
 * with its state, its agent, the last progress and the result. He can drop, park, reopen, confirm
 * or reassign an item; everything else is written by the platform.
 */
export function WorkPage() {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const rpc = useSpaceRpc();
  const [stateFilter, setStateFilter] = useState<StateFilter>("open");
  const [botFilter, setBotFilter] = useState("all");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const itemsQuery = useQuery({
    ...queries.work.list.queryOptions({
      input: {
        ...(stateFilter === "open"
          ? { open: true }
          : stateFilter === "all"
            ? {}
            : { states: [stateFilter] }),
        ...(botFilter === "all" ? {} : { botId: botFilter }),
      },
    }),
    refetchOnMount: "always",
  });
  const streamsQuery = useQuery({
    ...queries.workstreams.list.queryOptions({ input: {} }),
    refetchOnMount: "always",
  });
  const bots =
    useQuery({
      queryKey: queries.bootstrap.queryKey({ input: {} }),
      queryFn: () => takeInitialBootstrap(),
      select: (bootstrap) => bootstrap.bots,
    }).data ?? NO_BOTS;
  const items = itemsQuery.data?.items ?? NO_ITEMS;
  const streams = streamsQuery.data?.workstreams ?? NO_STREAMS;

  const stateLabel: Record<WorkItemStateName, string> = {
    open: t`Open`,
    working: t`Working`,
    waiting_on_owner: t`Waiting on you`,
    waiting_on_agent: t`Waiting on an agent`,
    stalled: t`Stalled`,
    done_told: t`Done`,
    done_untold: t`Done, not reported`,
    dropped: t`Dropped`,
  };
  const streamLabel: Record<Workstream["state"], string> = {
    now: t`Now`,
    next: t`Next`,
    parked: t`Parked`,
    done: t`Done`,
    dropped: t`Dropped`,
  };

  const groups = useMemo(() => {
    const byStream = new Map<string, WorkItem[]>();
    for (const item of items) {
      const key = item.workstreamId ?? "";
      byStream.set(key, [...(byStream.get(key) ?? []), item]);
    }
    const order = ["now", "next", "parked", "done", "dropped"];
    const known = streams
      .filter((stream) => byStream.has(stream.id))
      .sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state));
    const listed = new Set(known.map((stream) => stream.id));
    const loose = [...byStream.entries()]
      .filter(([key]) => !listed.has(key))
      .flatMap(([, list]) => list);
    return { known, byStream, loose };
  }, [items, streams]);

  async function act(key: string, change: () => Promise<unknown>) {
    if (busy) return;
    setBusy(key);
    setError(null);
    try {
      await change();
      await Promise.all([itemsQuery.refetch(), streamsQuery.refetch()]);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(null);
    }
  }

  function row(item: WorkItem) {
    const live = LIVE.includes(item.state);
    const working = item.delegations.filter((part) => part.state === "working");
    const ago = formatRelativeTime(item.lastProgressAt);
    const holders = working
      .map((part) => part.botName ?? (part.kind === "helper" ? t`a helper` : t`an agent`))
      .join(", ");
    return (
      <li
        key={item.id}
        data-testid="work-item"
        className="flex flex-col gap-1 border-b border-border px-4 py-3 last:border-b-0"
      >
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <Link
            to={workItemHref(item)}
            className="font-medium text-foreground underline-offset-2 hover:underline"
          >
            {item.title}
          </Link>
          <span
            data-testid="work-item-state"
            className={`rounded-full border px-2 py-0.5 text-caption ${item.state === "stalled" || item.state === "done_untold" ? "border-destructive/40 text-destructive" : "border-border text-muted-foreground"}`}
          >
            {stateLabel[item.state]}
          </span>
          <span className="text-caption text-muted-foreground">
            {item.ownerBotName ?? t`An agent that is gone`}
          </span>
        </div>
        {item.stateReason ? (
          <p className="text-body-sm text-muted-foreground">{item.stateReason}</p>
        ) : null}
        <p className="text-body-sm text-muted-foreground">
          {t`Last progress ${ago}`}
          {item.lastProgressNote ? `: ${item.lastProgressNote}` : ""}
        </p>
        {working.length > 0 ? (
          <p className="text-body-sm text-muted-foreground">{t`Parts with: ${holders}`}</p>
        ) : null}
        {item.resultMessageId ||
        item.resultArtifactIds.length > 0 ||
        (item.files ?? []).length > 0 ? (
          <p className="flex flex-wrap gap-x-3 text-body-sm">
            {item.resultMessageId ? (
              <Link
                className="underline underline-offset-2"
                to={`/app/${item.ownerBotId}?m=${encodeURIComponent(item.resultMessageId)}`}
              >
                <Trans>Result</Trans>
              </Link>
            ) : null}
            {(item.files ?? []).length > 0
              ? (item.files ?? []).map((file) => (
                  <Link
                    key={file.id}
                    data-testid="work-item-file"
                    className="underline underline-offset-2"
                    to={`/app/files/${file.id}`}
                  >
                    {file.name}
                  </Link>
                ))
              : item.resultArtifactIds.map((artifactId, index) => {
                  const number = index + 1;
                  return (
                    <Link
                      key={artifactId}
                      className="underline underline-offset-2"
                      to={`/app/artifacts/${artifactId}`}
                    >
                      {t`File ${number}`}
                    </Link>
                  );
                })}
          </p>
        ) : null}
        {item.inboxItemId && (live || item.state === "stalled") ? (
          <p className="text-body-sm">
            <Link
              data-testid="work-item-waiting"
              className="font-medium underline underline-offset-2"
              to={`/app/inbox?item=${encodeURIComponent(item.inboxItemId)}`}
            >
              <Trans>Waiting on you</Trans>
            </Link>
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          {live ? (
            <>
              <Button
                size="sm"
                variant="outline"
                disabled={busy !== null}
                onClick={() => act(item.id, () => rpc.work.update({ id: item.id, action: "done" }))}
              >
                <Trans>Mark done</Trans>
              </Button>
              {item.state === "stalled" ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy !== null}
                  onClick={() =>
                    act(item.id, () => rpc.work.update({ id: item.id, action: "reopen" }))
                  }
                >
                  <Trans>Send to the agent again</Trans>
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy !== null}
                  onClick={() =>
                    act(item.id, () => rpc.work.update({ id: item.id, action: "park" }))
                  }
                >
                  <Trans>Park</Trans>
                </Button>
              )}
              <Button
                size="sm"
                variant="ghost"
                disabled={busy !== null}
                onClick={() => act(item.id, () => rpc.work.update({ id: item.id, action: "drop" }))}
              >
                <Trans>Drop</Trans>
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              variant="outline"
              disabled={busy !== null}
              onClick={() => act(item.id, () => rpc.work.update({ id: item.id, action: "reopen" }))}
            >
              <Trans>Reopen</Trans>
            </Button>
          )}
          {bots.length > 1 ? (
            <OptionSelect
              aria-label={t`Give to another agent`}
              className="w-fit"
              value=""
              onValueChange={(botId: string) => {
                if (botId && botId !== item.ownerBotId)
                  void act(item.id, () =>
                    rpc.work.update({ id: item.id, action: "reassign", botId }),
                  );
              }}
              options={[
                { value: "", label: t`Give to another agent` },
                ...bots
                  .filter((bot) => bot.id !== item.ownerBotId)
                  .map((bot) => ({ value: bot.id, label: bot.name })),
              ]}
            />
          ) : null}
          {busy === item.id ? <Spinner /> : null}
        </div>
      </li>
    );
  }

  return (
    <div
      className="flex h-full min-w-0 flex-col bg-background text-foreground/90"
      data-testid="work-page"
    >
      <header className="app-drag flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-4 py-3">
        {desktopBridge() ? <WindowChrome /> : null}
        <div className="flex min-w-fit flex-1 items-center gap-1">
          <IconTooltip label={t`Back`}>
            <Link
              to="/app"
              aria-label={t`Back`}
              className={buttonVariants({
                variant: "ghost",
                size: "icon",
                className: "app-no-drag text-muted-foreground",
              })}
            >
              <ChevronLeft />
            </Link>
          </IconTooltip>
          <h1 className="font-medium text-foreground">
            <Trans>Work</Trans>
          </h1>
        </div>
        <div className="app-no-drag flex flex-wrap items-center gap-2">
          <OptionSelect
            aria-label={t`Filter by state`}
            className="w-fit"
            value={stateFilter}
            onValueChange={(value: string) => setStateFilter(value as StateFilter)}
            options={[
              { value: "open", label: t`Not finished` },
              { value: "all", label: t`Everything` },
              ...(Object.keys(stateLabel) as WorkItemStateName[]).map((state) => ({
                value: state,
                label: stateLabel[state],
              })),
            ]}
          />
          {bots.length > 1 ? (
            <OptionSelect
              aria-label={t`Filter by agent`}
              className="w-fit"
              value={botFilter}
              onValueChange={(value: string) => setBotFilter(value)}
              options={[
                { value: "all", label: t`All agents` },
                ...bots.map((bot) => ({ value: bot.id, label: bot.name })),
              ]}
            />
          ) : null}
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {error ? <Notice tone="error">{error}</Notice> : null}
        {itemsQuery.isPending ? (
          <div className="flex justify-center p-8">
            <Spinner />
          </div>
        ) : items.length === 0 ? (
          <p className="p-8 text-center text-muted-foreground" data-testid="work-empty">
            {stateFilter === "open" ? (
              <Trans>
                Nothing is open. Work you give your agents shows here until you are told it is done.
              </Trans>
            ) : (
              <Trans>No work matches these filters.</Trans>
            )}
          </p>
        ) : (
          <div className="mx-auto flex max-w-3xl flex-col gap-4 p-4">
            {groups.known.map((stream) => (
              <section
                key={stream.id}
                data-testid="workstream"
                className="rounded-lg border border-border"
              >
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 border-b border-border bg-muted/40 px-4 py-2">
                  <h2 className="font-medium text-foreground">{stream.title}</h2>
                  <span className="text-caption text-muted-foreground">
                    {streamLabel[stream.state]}
                  </span>
                  {stream.waitingOn === "owner" ? (
                    <span className="text-caption text-muted-foreground">
                      <Trans>waiting on you</Trans>
                    </span>
                  ) : null}
                  <span className="ms-auto flex items-center gap-1">
                    {stream.state === "parked" || stream.state === "next" ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy !== null}
                        onClick={() =>
                          act(stream.id, () =>
                            rpc.workstreams.update({ id: stream.id, state: "now" }),
                          )
                        }
                      >
                        <Trans>Bring back</Trans>
                      </Button>
                    ) : stream.state === "now" ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy !== null}
                        onClick={() =>
                          act(stream.id, () =>
                            rpc.workstreams.update({ id: stream.id, state: "parked" }),
                          )
                        }
                      >
                        <Trans>Park</Trans>
                      </Button>
                    ) : null}
                  </span>
                  {stream.stateReason ? (
                    <p className="w-full text-caption text-muted-foreground">
                      {stream.stateReason}
                    </p>
                  ) : null}
                </div>
                <ul>{(groups.byStream.get(stream.id) ?? []).map(row)}</ul>
              </section>
            ))}
            {groups.loose.length > 0 ? (
              <section data-testid="workstream" className="rounded-lg border border-border">
                <div className="border-b border-border bg-muted/40 px-4 py-2">
                  <h2 className="font-medium text-foreground">
                    <Trans>Not in a workstream</Trans>
                  </h2>
                </div>
                <ul>{groups.loose.map(row)}</ul>
              </section>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}
