import { Trans, useLingui } from "@lingui/react/macro";
import type {
  Decision,
  DecisionClassName,
  DecisionPolicyRowView,
  DecisionRuleName,
  InboxItem,
} from "@rakazo/contracts";
import { Button, buttonVariants, Input, OptionSelect, Spinner } from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft } from "lucide-react";
import { useId, useState } from "react";
import { Link, useMatch, useNavigate } from "react-router-dom";
import { WindowChrome } from "../../components/WindowChrome";
import { formatRelativeTime } from "../../lib/locale/relative-time";
import { desktopBridge } from "../../lib/platform/desktop";
import { useSpaceQueries } from "../../lib/query/query";
import { useSpaceRpc } from "../../lib/query/space-rpc";
import { errorText } from "../../lib/query/user-error";
import { useAppRail } from "../shell/app-rail";
import { cardTakesTypedAnswer } from "./inbox-answer";

/**
 * Fork (FORK.md 1.46): "Waiting on you" and "Decisions". One list of everything that waits on the
 * owner across agents and chats (one tap per option, a free-text answer, what is blocked), and
 * the log of what was decided, by him or for him, with one tap to take a decision back. The
 * table of who decides what sits under the log.
 */
export function WaitingOnYouPage() {
  const { t } = useLingui();
  const rail = useAppRail();
  const onDecisions = useMatch("/app/decisions") !== null;
  const queries = useSpaceQueries();
  const count = useQuery({
    ...queries.inbox.count.queryOptions(),
    refetchInterval: 60_000,
  }).data?.open;
  const tab = (to: string, label: string, active: boolean) => (
    <Link
      to={to}
      aria-current={active ? "page" : undefined}
      className={buttonVariants({
        variant: active ? "secondary" : "ghost",
        size: "sm",
        className: "app-no-drag",
      })}
    >
      {label}
    </Link>
  );
  return (
    <div className="flex h-full min-w-0 flex-col overflow-hidden bg-background text-foreground">
      <header className="app-drag flex flex-wrap items-center gap-2 border-b px-3 py-3 sm:px-4">
        {desktopBridge() ? <WindowChrome className={rail ? "md:hidden" : undefined} /> : null}
        <Link
          to="/app"
          aria-label={t`Back to chats`}
          className={buttonVariants({
            variant: "ghost",
            size: "icon",
            className: "app-no-drag text-muted-foreground",
          })}
        >
          <ChevronLeft aria-hidden="true" />
        </Link>
        <nav className="flex items-center gap-1" aria-label={t`Waiting on you and decisions`}>
          {tab(
            "/app/inbox",
            count === undefined ? t`Waiting on you` : t`Waiting on you (${count})`,
            !onDecisions,
          )}
          {tab("/app/decisions", t`Decisions`, onDecisions)}
        </nav>
      </header>
      <main className="min-h-0 flex-1 overflow-y-auto px-3 py-4 sm:px-4">
        <div className="mx-auto flex max-w-3xl flex-col gap-3">
          {onDecisions ? <DecisionsList /> : <InboxList />}
        </div>
      </main>
    </div>
  );
}

function useRefreshAll() {
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: queries.inbox.key() });
    void queryClient.invalidateQueries({ queryKey: queries.decisions.key() });
  };
}

function InboxList() {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const query = useQuery({
    ...queries.inbox.list.queryOptions({ input: { state: "open" } }),
    refetchOnMount: "always",
    refetchInterval: 60_000,
  });
  if (query.isPending) return <Spinner />;
  if (query.error) return <p className="text-destructive">{errorText(query.error)}</p>;
  const now = Date.now();
  const items = query.data ?? [];
  const waiting = items.filter(
    (item) => !item.snoozedUntil || Date.parse(item.snoozedUntil) <= now,
  );
  const snoozed = items.filter((item) => item.snoozedUntil && Date.parse(item.snoozedUntil) > now);
  if (!items.length)
    return (
      <p className="py-10 text-center text-muted-foreground" data-testid="inbox-empty">
        <Trans>Nothing is waiting on you.</Trans>
      </p>
    );
  return (
    <>
      {waiting.map((item) => (
        <InboxCard key={item.id} item={item} />
      ))}
      {snoozed.length ? (
        <h2 className="pt-3 text-caption text-muted-foreground">{t`Snoozed`}</h2>
      ) : null}
      {snoozed.map((item) => (
        <InboxCard key={item.id} item={item} />
      ))}
    </>
  );
}

function InboxCard({ item }: { item: InboxItem }) {
  const { t } = useLingui();
  const rpc = useSpaceRpc();
  const navigate = useNavigate();
  const refresh = useRefreshAll();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      refresh();
    } catch (cause) {
      setError(errorText(cause, t`Could not save your answer`));
    } finally {
      setBusy(false);
    }
  };
  const names = [...new Set(item.askers.map((asker) => asker.botName).filter(Boolean))];
  const chat = item.askers.find((asker) => asker.botId);
  // A secret, a sign-in or another card that needs its own screen is answered in its chat.
  const chatOnly = item.kind === "chat";
  // Fork (FORK.md 1.60): hide the box only on a card no typed answer can be applied to.
  const typed = cardTakesTypedAnswer(item);
  return (
    <section
      data-testid="inbox-item"
      data-inbox-kind={item.kind}
      className="flex flex-col gap-2 rounded-xl border bg-card p-4"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-muted-foreground">
        {names.length ? <span>{names.join(", ")}</span> : null}
        <span>{formatRelativeTime(item.createdAt)}</span>
        {item.askers.length > 1 ? <span>{t`asked ${item.askers.length} times`}</span> : null}
        {item.costOfDelay === "high" ? (
          <span className="font-medium text-destructive">{t`Urgent`}</span>
        ) : null}
        {item.deadlineAt && item.recommended ? (
          <span>{t`The recommended option applies ${formatRelativeTime(item.deadlineAt)}`}</span>
        ) : null}
      </div>
      <p className="font-medium">{item.question}</p>
      {item.detail ? (
        <p className="max-h-48 overflow-y-auto whitespace-pre-wrap text-body text-muted-foreground">
          {item.detail}
        </p>
      ) : null}
      {item.blocked ? (
        <p className="text-caption text-muted-foreground">{t`Blocked: ${item.blocked}`}</p>
      ) : null}
      {item.work ? (
        <p className="text-caption">
          <button
            type="button"
            data-testid="inbox-item-work"
            className="underline underline-offset-2"
            onClick={() => navigate("/app/work")}
          >
            {t`Work waiting for this: ${item.work.title}`}
          </button>
        </p>
      ) : null}
      {item.work?.lastProgressAt ? (
        // Fork (FORK.md 1.54): where the work stands, so an item that went stale shows as stale.
        <p data-testid="inbox-item-progress" className="text-caption text-muted-foreground">
          {item.work.lastProgressNote
            ? t`Last progress ${formatRelativeTime(item.work.lastProgressAt)}: ${item.work.lastProgressNote}`
            : t`Last progress ${formatRelativeTime(item.work.lastProgressAt)}`}
        </p>
      ) : null}
      {chatOnly ? null : (
        <>
          <div className="flex flex-wrap gap-2">
            {item.options.map((option) => (
              <Button
                key={option.id}
                size="sm"
                variant={option.id === item.recommended ? "default" : "outline"}
                disabled={busy}
                onClick={() => run(() => rpc.inbox.answer({ id: item.id, optionId: option.id }))}
              >
                {option.id === item.recommended ? t`${option.label} (recommended)` : option.label}
              </Button>
            ))}
          </div>
          {typed ? (
            <form
              className="flex gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (text.trim())
                  void run(() => rpc.inbox.answer({ id: item.id, text: text.trim() }));
              }}
            >
              <Input
                value={text}
                onChange={(event) => setText(event.target.value)}
                placeholder={t`Answer in your own words`}
                aria-label={t`Answer in your own words`}
                disabled={busy}
              />
              <Button type="submit" size="sm" variant="outline" disabled={busy || !text.trim()}>
                <Trans>Send</Trans>
              </Button>
            </form>
          ) : null}
        </>
      )}
      <div className="flex flex-wrap gap-2">
        {chat ? (
          <Button
            size="sm"
            variant={chatOnly ? "default" : "ghost"}
            onClick={() => navigate(`/app/${encodeURIComponent(chat.botId)}`)}
          >
            <Trans>Open the chat</Trans>
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() =>
            run(() => rpc.inbox.snooze({ id: item.id, hours: item.snoozedUntil ? 0 : 24 }))
          }
        >
          {item.snoozedUntil ? t`Bring back` : t`Tomorrow`}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => run(() => rpc.inbox.retire({ id: item.id }))}
        >
          <Trans>Not needed</Trans>
        </Button>
      </div>
      {error ? <p className="text-caption text-destructive">{error}</p> : null}
    </section>
  );
}

type DecisionFilter = "all" | "for_you" | "by_you";

function DecisionsList() {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const [filter, setFilter] = useState<DecisionFilter>("for_you");
  const query = useQuery({
    ...queries.decisions.list.queryOptions({ input: { filter, limit: 100 } }),
    refetchOnMount: "always",
  });
  const filters: Array<[DecisionFilter, string]> = [
    ["for_you", t`Decided for you`],
    ["by_you", t`By you`],
    ["all", t`All`],
  ];
  return (
    <>
      <div className="flex flex-wrap gap-1">
        {filters.map(([value, label]) => (
          <Button
            key={value}
            size="sm"
            variant={filter === value ? "secondary" : "ghost"}
            aria-pressed={filter === value}
            onClick={() => setFilter(value)}
          >
            {label}
          </Button>
        ))}
      </div>
      {query.isPending ? <Spinner /> : null}
      {query.error ? <p className="text-destructive">{errorText(query.error)}</p> : null}
      {query.data && !query.data.length ? (
        <p className="py-10 text-center text-muted-foreground">
          <Trans>No decisions yet.</Trans>
        </p>
      ) : null}
      {(query.data ?? []).map((decision) => (
        <DecisionRow key={decision.id} decision={decision} />
      ))}
      <DecisionPolicyTable />
    </>
  );
}

function DecisionRow({ decision }: { decision: Decision }) {
  const { t } = useLingui();
  const rpc = useSpaceRpc();
  const refresh = useRefreshAll();
  const [asking, setAsking] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const who =
    decision.decidedBy === "owner"
      ? t`You`
      : decision.decidedBy === "default_on_timeout"
        ? t`Default, no answer in time`
        : (decision.botName ?? t`Agent`);
  async function reverse() {
    setBusy(true);
    setError(null);
    try {
      await rpc.decisions.reverse({
        id: decision.id,
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      setAsking(false);
      refresh();
    } catch (cause) {
      setError(errorText(cause, t`Could not reverse this decision`));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section
      data-testid="decision-row"
      className="flex flex-col gap-1 rounded-xl border bg-card p-4"
    >
      <div className="flex flex-wrap items-center gap-x-2 text-caption text-muted-foreground">
        <span>{who}</span>
        <span>{formatRelativeTime(decision.createdAt)}</span>
        {decision.status === "reversed" ? <span>{t`Reversed`}</span> : null}
      </div>
      <p className="text-body text-muted-foreground">{decision.question}</p>
      <p className={`font-medium ${decision.status === "reversed" ? "line-through" : ""}`}>
        {decision.choice}
      </p>
      {decision.reason ? (
        <p className="text-caption text-muted-foreground">{decision.reason}</p>
      ) : null}
      {decision.status === "active" && decision.decidedBy !== "owner" ? (
        asking ? (
          <form
            className="flex flex-wrap gap-2 pt-1"
            onSubmit={(event) => {
              event.preventDefault();
              void reverse();
            }}
          >
            <Input
              value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder={t`What should happen instead? (optional)`}
              aria-label={t`What should happen instead? (optional)`}
              disabled={busy}
              className="min-w-48 flex-1"
            />
            <Button type="submit" size="sm" disabled={busy}>
              <Trans>Reverse</Trans>
            </Button>
          </form>
        ) : (
          <div>
            <Button size="sm" variant="outline" onClick={() => setAsking(true)}>
              <Trans>Reverse</Trans>
            </Button>
          </div>
        )
      ) : null}
      {error ? <p className="text-caption text-destructive">{error}</p> : null}
    </section>
  );
}

/** Who decides what: one rule per class of decision, editable. */
function DecisionPolicyTable() {
  const { t } = useLingui();
  const rpc = useSpaceRpc();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const options = queries.decisionPolicy.get.queryOptions();
  const ids = useId();
  const query = useQuery(options);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  if (!query.data) return null;
  const classLabel: Record<DecisionClassName, string> = {
    money: t`Money and spending`,
    outward: t`Sending and publishing`,
    account: t`Accounts, logins and permissions`,
    deletion: t`Deleting and other hard-to-undo changes`,
    brand_taste: t`Brand and taste`,
    strategy: t`Direction and priorities`,
    scope: t`Details inside a task you gave`,
    technical: t`How to do the work`,
    internal: t`Internal organisation`,
  };
  const ruleLabel: Record<DecisionRuleName, string> = {
    decide_log: t`The agent decides; it is logged`,
    decide_notify: t`The agent decides; you are told in the digest`,
    propose_default: t`You are asked; the recommended option applies if you do not answer`,
    must_ask: t`Always ask you`,
  };
  async function save(row: DecisionPolicyRowView, rule: DecisionRuleName) {
    setSaving(true);
    setError(null);
    try {
      queryClient.setQueryData(
        options.queryKey,
        await rpc.decisionPolicy.set({ class: row.class, rule }),
      );
      void queryClient.invalidateQueries({ queryKey: queries.decisions.key() });
    } catch (cause) {
      setError(errorText(cause, t`Could not save this rule`));
    } finally {
      setSaving(false);
    }
  }
  return (
    <section
      data-testid="decision-policy"
      className="mt-6 flex flex-col gap-2 rounded-xl border p-4"
    >
      <h2 className="font-medium">
        <Trans>Who decides what</Trans>
      </h2>
      {query.data.enabled ? null : (
        <p className="text-caption text-muted-foreground">
          <Trans>Deciding for you is switched off on this server; agents ask as before.</Trans>
        </p>
      )}
      {query.data.rows.map((row) => (
        <div
          key={row.class}
          className="flex flex-wrap items-center justify-between gap-2 text-body"
        >
          <label htmlFor={`${ids}-${row.class}`}>{classLabel[row.class]}</label>
          <OptionSelect
            id={`${ids}-${row.class}`}
            className="w-fit max-w-full"
            disabled={saving}
            value={row.rule}
            onValueChange={(value) => void save(row, value as DecisionRuleName)}
            options={(Object.keys(ruleLabel) as DecisionRuleName[]).map((rule) => ({
              value: rule,
              label: rule === row.defaultRule ? t`${ruleLabel[rule]} (default)` : ruleLabel[rule],
            }))}
          />
        </div>
      ))}
      {error ? <p className="text-caption text-destructive">{error}</p> : null}
    </section>
  );
}
