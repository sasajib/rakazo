import { Trans, useLingui } from "@lingui/react/macro";
import type { BriefBlock } from "@rakazo/contracts";
// Fork (FORK.md 1.66, live 1130h N1): cards posted before 1.66 may hold "A: Forest Vein".
import { stripDirectionMarker } from "@rakazo/core";
import { Button, Textarea } from "@rakazo/ui-web";
import { useState } from "react";
import type { createSpaceRpc } from "../../lib/query/rpc";
import { errorText } from "../../lib/query/user-error";
import { BuiCard } from "../ai/primitives";

type Rpc = ReturnType<typeof createSpaceRpc>;

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="mt-2">
      <div className="text-caption font-medium uppercase tracking-wide text-muted-foreground">
        {label}
      </div>
      <div className="text-body-sm text-foreground" dir="auto">
        {children}
      </div>
    </div>
  );
}

function Points({ items, results }: { items: string[]; results?: BriefBlock["results"] }) {
  return (
    <ol className="list-decimal space-y-0.5 pl-5">
      {items.map((item, i) => {
        const result = results?.find((entry) => entry.point === i + 1);
        return (
          <li key={`${i}-${item.slice(0, 16)}`}>
            {item}
            {result ? (
              <span className={result.met ? "ml-1 text-success" : "ml-1 text-destructive"}>
                {result.met ? "✓" : "✗"}
                {result.note ? ` ${result.note}` : ""}
              </span>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}

/**
 * Fork (1.49): the card of a brief, one screen. Three views of the same brief:
 * - brief: what the work must be, with the open taste questions and the agent's recommended
 *   default for each. Approve (the defaults stand unless he picks another) / Edit (says what to
 *   change) / "Skip the brief, just build". A brief the agent locked itself is a notice.
 * - directions: the cheap directions shown before production; pick one, or "None of these" with
 *   his own reference.
 * - budget: the budget is spent; continue with the same allowance once more, or stop here.
 * Saying it in the chat or on a call does the same. Nothing waits on the card.
 */
export function BriefCard({ block, rpc }: { block: BriefBlock; rpc: Rpc }) {
  const { t } = useLingui();
  const [current, setCurrent] = useState<BriefBlock>(block);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [reference, setReference] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A newer copy from the server (decided by voice, text or another tab) wins over local state.
  const shown = block.status !== "pending" && current.status === "pending" ? block : current;
  const open = shown.status === "pending";

  async function act(call: () => Promise<BriefBlock>) {
    setBusy(true);
    setError(null);
    try {
      setCurrent(await call());
      setEditing(false);
    } catch (cause) {
      setError(errorText(cause, t`Could not send your decision`));
    } finally {
      setBusy(false);
    }
  }
  const decide = (decision: "approve" | "change" | "skip", text?: string) =>
    act(() =>
      rpc.briefs.decide({
        briefId: shown.briefId,
        decision,
        via: "click",
        ...(text ? { text } : {}),
        ...(decision === "approve" && Object.keys(answers).length
          ? { edit: { answers: Object.entries(answers).map(([id, answer]) => ({ id, answer })) } }
          : {}),
      }),
    );

  const status: Record<BriefBlock["status"], string> = {
    pending:
      shown.view === "directions"
        ? t`Which direction? Production starts after your pick.`
        : shown.view === "budget"
          ? t`The budget is spent. Continue or stop?`
          : shown.builtBeforeLock
            ? t`A first version was built before you approved this brief. Take it as a draft: approve to go on from it, or edit to say what must change.`
            : t`Nothing is built until you approve.`,
    notice: t`For your information: the agent locked this brief and is working. Say what to change if you want it different.`,
    approved: t`Approved and locked by you.`,
    skipped: t`You said: skip the brief, just build.`,
    changes: t`You asked for changes; a revised brief follows.`,
    picked: t`Picked. Production has started.`,
    own_reference: t`None of these: your own reference is used.`,
    continued: t`Continued with the same budget once more.`,
    stopped: t`Stopped here.`,
    replaced: t`Replaced by a newer version.`,
  };
  const title =
    shown.view === "directions"
      ? t`Directions: ${shown.title}`
      : shown.view === "budget"
        ? t`Budget spent: ${shown.title}`
        : shown.briefKind === "brand"
          ? t`Brand kit: ${shown.title}`
          : t`Brief: ${shown.title}`;
  const budget = [
    shown.budget.runs ? t`${shown.budget.runs} runs` : "",
    shown.budget.minutes ? t`${shown.budget.minutes} minutes` : "",
    shown.budget.costUsd ? `$${shown.budget.costUsd}` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <BuiCard data-testid="brief-card" className="w-[560px] max-w-full px-5 py-4">
      <div className="text-body-lg font-medium text-foreground" dir="auto">
        {title}
        {shown.version > 1 ? (
          <span className="ml-2 text-caption text-muted-foreground">
            <Trans>version {shown.version}</Trans>
          </span>
        ) : null}
      </div>

      {shown.view === "brief" ? (
        <>
          {shown.questions.length ? (
            <div className="mt-3 space-y-3" data-testid="brief-questions">
              {shown.questions.map((question) => {
                const chosen = answers[question.id] ?? question.answer ?? question.recommended;
                const options = [
                  question.recommended,
                  ...(question.options ?? []).filter((option) => option !== question.recommended),
                ];
                return (
                  <div key={question.id}>
                    <div className="text-body-sm font-medium text-foreground" dir="auto">
                      {question.question}
                    </div>
                    <div className="mt-1 flex flex-wrap gap-1.5">
                      {options.map((option) => (
                        <Button
                          key={option}
                          size="sm"
                          variant={chosen === option ? "default" : "outline"}
                          disabled={!open || busy}
                          onClick={() => setAnswers({ ...answers, [question.id]: option })}
                        >
                          {option}
                          {option === question.recommended ? ` (${t`recommended`})` : ""}
                        </Button>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : null}
          {shown.goal ? <Field label={t`Goal`}>{shown.goal}</Field> : null}
          {shown.audience ? <Field label={t`For whom`}>{shown.audience}</Field> : null}
          {shown.mustHaves.length ? (
            <Field label={t`Must have`}>
              <Points items={shown.mustHaves} />
            </Field>
          ) : null}
          {shown.mustNot.length ? (
            <Field label={t`Must not`}>
              <Points items={shown.mustNot} />
            </Field>
          ) : null}
          {shown.references.length ? (
            <Field label={t`References you gave or approved`}>
              <ul className="list-disc pl-5">
                {shown.references.map((ref) => (
                  <li key={`${ref.label}-${ref.url ?? ""}`}>
                    {ref.url ? (
                      <a className="underline" href={ref.url} target="_blank" rel="noreferrer">
                        {ref.label}
                      </a>
                    ) : (
                      ref.label
                    )}
                  </li>
                ))}
              </ul>
            </Field>
          ) : null}
          {shown.acceptance.length ? (
            <Field label={t`Done means`}>
              <Points items={shown.acceptance} results={shown.results} />
            </Field>
          ) : null}
          {budget ? <Field label={t`Budget`}>{budget}</Field> : null}
          {shown.reliesOn?.length ? (
            <Field label={t`Already decided (covers this)`}>
              {shown.reliesOn.map((item) => item.title).join(" · ")}
            </Field>
          ) : null}
        </>
      ) : null}

      {shown.view === "directions" ? (
        <div className="mt-3 space-y-2" data-testid="brief-directions">
          {(shown.directions ?? []).map((direction) => (
            <div
              key={direction.id}
              className={`rounded-md border px-3 py-2 ${
                shown.pickedDirection === direction.id ? "border-primary" : "border-border"
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="text-body font-medium text-foreground" dir="auto">
                  {direction.letter}. {stripDirectionMarker(direction.title, direction.letter)}
                  {shown.recommendedDirection === direction.id ? (
                    <span className="ml-2 text-caption text-muted-foreground">
                      <Trans>recommended</Trans>
                    </span>
                  ) : null}
                </div>
                {open ? (
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      void act(() =>
                        rpc.briefs.pick({
                          briefId: shown.briefId,
                          directionId: direction.id,
                          via: "click",
                        }),
                      )
                    }
                  >
                    <Trans>Pick {direction.letter}</Trans>
                  </Button>
                ) : null}
              </div>
              <div className="mt-1 text-body-sm text-foreground" dir="auto">
                {direction.summary}
              </div>
              {direction.differs ? (
                <div className="mt-1 text-caption text-muted-foreground" dir="auto">
                  {direction.differs}
                </div>
              ) : null}
              {direction.url ? (
                <a
                  className="mt-1 block text-caption underline"
                  href={direction.url}
                  target="_blank"
                  rel="noreferrer"
                >
                  <Trans>Open the sketch</Trans>
                </a>
              ) : direction.artifactId ? (
                <div className="mt-1 text-caption text-muted-foreground">
                  {direction.artifactId}
                </div>
              ) : null}
            </div>
          ))}
          {open ? (
            <div className="pt-1">
              <Textarea
                data-testid="brief-own-reference"
                className="min-h-16 text-body-sm"
                placeholder={t`None of these: describe or link what you want instead`}
                value={reference}
                onChange={(event) => setReference(event.target.value)}
              />
              <Button
                className="mt-2"
                size="sm"
                variant="outline"
                disabled={busy || !reference.trim()}
                onClick={() =>
                  void act(() =>
                    rpc.briefs.pick({
                      briefId: shown.briefId,
                      reference: reference.trim(),
                      via: "click",
                    }),
                  )
                }
              >
                <Trans>None of these, use my reference</Trans>
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {shown.view === "budget" && shown.spent ? (
        <Field label={t`Spent so far`}>
          {t`${shown.spent.runs} runs · ${Math.round(shown.spent.minutes)} minutes`}
          {shown.spent.costUsd ? ` · $${shown.spent.costUsd}` : ""}
          {budget ? ` (${t`budget`}: ${budget})` : ""}
        </Field>
      ) : null}

      {editing ? (
        <Textarea
          data-testid="brief-edit"
          className="mt-3 min-h-24 text-body-sm"
          placeholder={t`What should change in this brief?`}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
        />
      ) : null}
      <div className="mt-3 text-body-sm text-muted-foreground" data-testid="brief-status">
        {status[shown.status]}
      </div>
      {open && shown.view === "brief" ? (
        <div className="mt-3 flex flex-wrap gap-2">
          {editing ? (
            <>
              <Button
                size="sm"
                disabled={busy || !draft.trim()}
                onClick={() => void decide("change", draft.trim())}
              >
                <Trans>Send changes</Trans>
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(false)}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          ) : (
            <>
              <Button size="sm" disabled={busy} onClick={() => void decide("approve")}>
                <Trans>Approve</Trans>
              </Button>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => setEditing(true)}>
                <Trans>Edit</Trans>
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => void decide("skip")}>
                <Trans>Skip the brief, just build</Trans>
              </Button>
            </>
          )}
        </div>
      ) : null}
      {open && shown.view === "budget" ? (
        <div className="mt-3 flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() =>
              void act(() => rpc.briefs.budget({ briefId: shown.briefId, decision: "continue" }))
            }
          >
            <Trans>Continue (same budget again)</Trans>
          </Button>
          <Button
            size="sm"
            disabled={busy}
            onClick={() =>
              void act(() => rpc.briefs.budget({ briefId: shown.briefId, decision: "stop" }))
            }
          >
            <Trans>Stop here</Trans>
          </Button>
        </div>
      ) : null}
      {error ? <p className="mt-2 text-body-sm text-destructive">{error}</p> : null}
    </BuiCard>
  );
}
