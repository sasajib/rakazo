import { Trans, useLingui } from "@lingui/react/macro";
import type { DirectionChangeAction, DirectionChangeBlock } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import { useState } from "react";
import type { createSpaceRpc } from "../../lib/query/rpc";
import { errorText } from "../../lib/query/user-error";
import { BuiCard } from "../ai/primitives";

const ACTIONS: DirectionChangeAction[] = ["adapt", "continue", "drop"];

/**
 * Fork (1.49): the ONE card a change of direction raises. It says what was recorded as the new
 * standing decision (and what it replaced) and lists the open work it affects, each with the
 * platform's recommended action preselected: Adapt to the new direction / Continue unchanged /
 * Drop. Until he applies it, only the expensive and outward steps of that work wait; nothing is
 * cancelled without this tap. "Not a change of direction" puts the old decision back.
 */
export function DirectionChangeCard({
  block,
  rpc,
}: {
  block: DirectionChangeBlock;
  rpc: ReturnType<typeof createSpaceRpc>;
}) {
  const { t } = useLingui();
  const [current, setCurrent] = useState<DirectionChangeBlock>(block);
  const [chosen, setChosen] = useState<Record<string, DirectionChangeAction>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shown = block.status !== "pending" && current.status === "pending" ? block : current;
  const open = shown.status === "pending";
  const label: Record<DirectionChangeAction, string> = {
    adapt: t`Adapt`,
    continue: t`Continue unchanged`,
    drop: t`Drop`,
  };

  async function send(undo: boolean) {
    setBusy(true);
    setError(null);
    try {
      setCurrent(
        await rpc.briefs.decideDirectionChange({
          changeId: shown.changeId,
          ...(undo
            ? { undo: true }
            : {
                actions: shown.items.map((item) => ({
                  itemId: item.id,
                  action: chosen[item.id] ?? item.recommended,
                })),
              }),
        }),
      );
    } catch (cause) {
      setError(errorText(cause, t`Could not send your decision`));
    } finally {
      setBusy(false);
    }
  }

  return (
    <BuiCard data-testid="direction-change-card" className="w-[560px] max-w-full px-5 py-4">
      <div className="text-body-lg font-medium text-foreground">
        <Trans>Direction changed</Trans>
      </div>
      <div className="mt-2 text-body text-foreground" dir="auto" data-testid="direction-statement">
        {shown.statement}
      </div>
      {shown.previous ? (
        <div className="mt-1 text-body-sm text-muted-foreground" dir="auto">
          <Trans>Replaces: {shown.previous}</Trans>
        </div>
      ) : null}
      <div className="mt-1 text-caption text-muted-foreground">
        <Trans>Recorded for every agent as standing decision [{shown.key}].</Trans>
      </div>
      {shown.items.length ? (
        <div className="mt-3 space-y-2" data-testid="direction-items">
          <div className="text-caption font-medium uppercase tracking-wide text-muted-foreground">
            <Trans>Open work this affects</Trans>
          </div>
          {shown.items.map((item) => {
            const action = item.action ?? chosen[item.id] ?? item.recommended;
            return (
              <div key={item.id} className="rounded-md border border-border px-3 py-2">
                <div className="text-body-sm font-medium text-foreground" dir="auto">
                  {item.title}
                  {item.agent ? (
                    <span className="ml-2 text-caption text-muted-foreground">{item.agent}</span>
                  ) : null}
                </div>
                {item.reason ? (
                  <div className="text-caption text-muted-foreground" dir="auto">
                    {item.reason}
                  </div>
                ) : null}
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {ACTIONS.map((option) => (
                    <Button
                      key={option}
                      size="sm"
                      variant={action === option ? "default" : "outline"}
                      disabled={!open || busy}
                      onClick={() => setChosen({ ...chosen, [item.id]: option })}
                    >
                      {label[option]}
                      {option === item.recommended ? ` (${t`recommended`})` : ""}
                    </Button>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="mt-3 text-body-sm text-muted-foreground">
          <Trans>No open work was found that it affects.</Trans>
        </div>
      )}
      <div className="mt-3 text-body-sm text-muted-foreground" data-testid="direction-status">
        {shown.status === "pending"
          ? t`Until you apply this, only the expensive and outward steps of the listed work wait. Nothing is cancelled.`
          : shown.status === "undone"
            ? t`Not a change of direction: the earlier decision is back and the work carries on.`
            : shown.items.length
              ? t`Applied.`
              : t`Recorded.`}
      </div>
      {shown.status !== "undone" ? (
        <div className="mt-3 flex flex-wrap gap-2">
          {open ? (
            <Button size="sm" disabled={busy} onClick={() => void send(false)}>
              <Trans>Apply</Trans>
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void send(true)}>
            <Trans>Not a change of direction</Trans>
          </Button>
        </div>
      ) : null}
      {error ? <p className="mt-2 text-body-sm text-destructive">{error}</p> : null}
    </BuiCard>
  );
}
