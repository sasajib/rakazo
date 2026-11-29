import { Trans, useLingui } from "@lingui/react/macro";
import type { Brief } from "@rakazo/contracts";
import { Badge, Button, SectionHeading } from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useSpaceQueries } from "../../lib/query/query";
import { useSpaceRpc } from "../../lib/query/space-rpc";
import { errorText } from "../../lib/query/user-error";

const NO_BRIEFS: Brief[] = [];
type Filter = "open" | "locked" | "superseded";

/**
 * Fork (1.49): the Briefs list. Every brief the agents wrote: the ones waiting for him (open),
 * the locked ones that bind work and cover later similar work (a brand kit first of all), and the
 * superseded ones. He can lock an open brief or retire a locked one here; editing the text is
 * done on the brief's card in its chat.
 */
export function BriefsSection() {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const rpc = useSpaceRpc();
  const client = useQueryClient();
  const [filter, setFilter] = useState<Filter>("locked");
  const [openId, setOpenId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const listQuery = useQuery({
    ...queries.briefs.list.queryOptions({ input: { filter } }),
    refetchOnMount: "always",
  });
  const briefs = listQuery.data ?? NO_BRIEFS;
  const labels: Record<Filter, string> = {
    open: t`Waiting for you`,
    locked: t`Locked`,
    superseded: t`Superseded`,
  };
  const state = (brief: Brief) =>
    brief.state === "locked_by_owner"
      ? t`locked by you`
      : brief.state === "locked_by_agent"
        ? t`locked by the agent`
        : brief.state === "superseded"
          ? t`superseded`
          : brief.skipped
            ? t`skipped: built without a brief`
            : t`waiting for you`;

  async function run(call: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await call();
      await client.invalidateQueries({ queryKey: queries.briefs.list.key() });
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-3" data-testid="briefs-section">
      <div className="px-4">
        <SectionHeading variant="heading">
          <Trans>Briefs</Trans>
        </SectionHeading>
        <p className="mt-1 text-body-sm text-muted-foreground">
          <Trans>
            What larger work must be, agreed before it is built. A brief you locked, and above all a
            brand kit, covers later similar work, so you are not asked again.
          </Trans>
        </p>
        <div className="mt-2 flex flex-wrap gap-1.5">
          {(Object.keys(labels) as Filter[]).map((key) => (
            <Button
              key={key}
              size="sm"
              variant={filter === key ? "default" : "outline"}
              onClick={() => setFilter(key)}
            >
              {labels[key]}
            </Button>
          ))}
        </div>
        {error ? (
          <p role="alert" className="mt-2 text-body-sm text-destructive">
            {error}
          </p>
        ) : null}
      </div>
      {listQuery.isPending ? null : briefs.length === 0 ? (
        <p className="px-4 text-body-sm text-muted-foreground" data-testid="briefs-empty">
          <Trans>No briefs here.</Trans>
        </p>
      ) : (
        <ul className="divide-y divide-border" data-testid="briefs-list">
          {briefs.map((brief) => (
            <li key={brief.id} className="px-4 py-2">
              <button
                type="button"
                className="flex w-full items-center justify-between gap-2 text-left"
                onClick={() => setOpenId(openId === brief.id ? null : brief.id)}
              >
                <span className="text-body text-foreground" dir="auto">
                  {brief.title}
                  <span className="ml-2 text-caption text-muted-foreground">
                    {brief.botName ?? ""} · v{brief.version}
                  </span>
                </span>
                <span className="flex items-center gap-1.5">
                  {brief.briefKind === "brand" ? <Badge>{t`Brand kit`}</Badge> : null}
                  {brief.onHold ? <Badge>{t`on hold`}</Badge> : null}
                  <Badge>{state(brief)}</Badge>
                </span>
              </button>
              {openId === brief.id ? (
                <div className="mt-2 space-y-1 text-body-sm text-foreground" dir="auto">
                  {brief.goal ? <p>{brief.goal}</p> : null}
                  {brief.audience ? (
                    <p className="text-muted-foreground">
                      <Trans>For: {brief.audience}</Trans>
                    </p>
                  ) : null}
                  {brief.acceptance.length ? (
                    <ol className="list-decimal pl-5">
                      {brief.acceptance.map((point, i) => {
                        const result = brief.results.find((entry) => entry.point === i + 1);
                        return (
                          <li key={`${i}-${point.slice(0, 16)}`}>
                            {point}
                            {result ? (result.met ? " ✓" : ` ✗ ${result.note ?? ""}`) : ""}
                          </li>
                        );
                      })}
                    </ol>
                  ) : null}
                  {brief.questions.length ? (
                    <p className="text-muted-foreground">
                      {brief.questions
                        .map((q) => `${q.question} → ${q.answer ?? q.recommended}`)
                        .join(" · ")}
                    </p>
                  ) : null}
                  <p className="text-caption text-muted-foreground">
                    {t`Stage: ${brief.stage} · spent ${brief.spent.runs} runs, ${Math.round(brief.spent.minutes)} minutes`}
                    {brief.spent.costUsd ? `, $${brief.spent.costUsd}` : ""}
                  </p>
                  <div className="flex flex-wrap gap-2 pt-1">
                    {brief.state === "draft" && !brief.skipped ? (
                      <Button
                        size="sm"
                        disabled={busy}
                        onClick={() =>
                          void run(() =>
                            rpc.briefs.decide({
                              briefId: brief.id,
                              decision: "approve",
                              via: "click",
                            }),
                          )
                        }
                      >
                        <Trans>Approve</Trans>
                      </Button>
                    ) : null}
                    {brief.state !== "superseded" ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => void run(() => rpc.briefs.supersede({ briefId: brief.id }))}
                      >
                        <Trans>Retire (no longer covers new work)</Trans>
                      </Button>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
