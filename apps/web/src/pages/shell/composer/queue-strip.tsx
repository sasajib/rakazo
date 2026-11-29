import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { ChatQueue, ChatQueueItem, ChatQueueMutation } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronUp,
  GripVertical,
  Pencil,
  Play,
  Square,
  X,
} from "lucide-react";
import type { DragEvent, ReactNode } from "react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useSpaceRpc } from "../../../lib/query/space-rpc";
import { errorText } from "../../../lib/query/user-error";
import { onChatQueueSignal, publishQueueMessageStates } from "./queue-signal";

/** What the strip asks of the server; each resolves to the queue as it is afterwards. */
export interface QueueActions {
  stop: (item: ChatQueueItem) => Promise<undefined>;
  remove: (item: ChatQueueItem) => Promise<ChatQueueMutation>;
  reorder: (item: ChatQueueItem, before: ChatQueueItem | null) => Promise<ChatQueueMutation>;
  edit: (item: ChatQueueItem, text: string) => Promise<ChatQueueMutation>;
  merge: (items: ChatQueueItem[], text: string | undefined) => Promise<ChatQueueMutation>;
  runNow: (item: ChatQueueItem) => Promise<ChatQueueMutation>;
  setSerial: (serial: boolean) => Promise<undefined>;
}

/**
 * Fork (FORK.md 1.48): the chat's work queue, above the message box. One line ("2 running,
 * 3 waiting") until opened; open, it lists the tasks at work (each with Stop), the tasks waiting on
 * the person, and the waiting line, where an item can be dragged or moved by keyboard, edited,
 * removed, started now, or selected with others and merged into one task.
 */
export function QueueStrip({
  queue,
  actions,
  defaultOpen = false,
}: {
  queue: ChatQueue | null | undefined;
  actions: QueueActions;
  defaultOpen?: boolean;
}) {
  const { t } = useLingui();
  const [open, setOpen] = useState(defaultOpen);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const [merging, setMerging] = useState<string | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const listId = useId();
  const items = queue?.items ?? [];
  const waiting = items.filter((item) => item.kind === "task" && item.state === "waiting");
  const waitingIds = waiting.map((item) => item.id).join(",");
  // A selection never outlives its items (one started, was removed, or was merged away).
  useEffect(() => {
    const live = new Set(waitingIds.split(","));
    setSelected((current) => {
      const kept = current.filter((id) => live.has(id));
      return kept.length === current.length ? current : kept;
    });
    setEditing((current) => (current && !live.has(current.id) ? null : current));
  }, [waitingIds]);

  if (!queue?.enabled) return null;
  const { counts } = queue;
  const total = counts.running + counts.waiting + counts.questions + counts.additions;
  if (total === 0 && !queue.serial) return null;

  const run = async (work: () => Promise<ChatQueueMutation | undefined>) => {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const result = await work();
      if (result && !result.ok && result.reason === "already_started")
        setNotice(t`That item had already started, so nothing was changed.`);
      else if (result?.ok && result.started === false)
        setNotice(t`All slots are busy: it is now next in line.`);
    } catch (cause) {
      setNotice(errorText(cause, t`Could not change the queue`));
    } finally {
      setBusy(false);
    }
  };

  /** Keyboard reorder: one place up, or one place down. */
  const move = (item: ChatQueueItem, by: -1 | 1) => {
    const index = waiting.findIndex((other) => other.id === item.id);
    if (index < 0 || (by === -1 && index === 0) || (by === 1 && index === waiting.length - 1))
      return;
    // "Before" the item above it, or before the one after the item below it (null = last).
    const before = by === -1 ? waiting[index - 1] : waiting[index + 2];
    void run(() => actions.reorder(item, before ?? null));
  };

  const drop = (event: DragEvent, before: ChatQueueItem | null) => {
    event.preventDefault();
    const moving = waiting.find((item) => item.id === dragging);
    setDragging(null);
    if (!moving || moving.id === before?.id) return;
    void run(() => actions.reorder(moving, before));
  };

  const summary = [
    counts.running ? t`${counts.running} running` : null,
    counts.questions ? t`${counts.questions} waiting on you` : null,
    counts.waiting ? t`${counts.waiting} waiting` : null,
    counts.additions ? t`${counts.additions} added` : null,
  ]
    .filter(Boolean)
    .join(", ");
  const selectedItems = waiting.filter((item) => selected.includes(item.id));

  return (
    <section
      data-testid="queue-strip"
      aria-label={t`Work queue`}
      /* The composer below pulls itself up 1.75rem (-mt-7) over what sits above it; keep clear. */
      className="relative z-40 mx-auto mb-7 w-full max-w-3xl px-4 text-body-sm text-muted-foreground"
    >
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          data-testid="queue-summary"
          aria-expanded={open}
          aria-controls={listId}
          onClick={() => setOpen((current) => !current)}
          className="flex min-w-0 items-center gap-1 rounded px-1 py-0.5 hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
        >
          {open ? (
            <ChevronDown size={14} aria-hidden="true" />
          ) : (
            <ChevronUp size={14} aria-hidden="true" />
          )}
          <span className="truncate">{summary || t`Queue is empty`}</span>
          {queue.serial ? (
            <span className="shrink-0 rounded-full border border-border px-1.5 text-caption">
              <Trans>one at a time</Trans>
            </span>
          ) : null}
        </button>
        <span role="status" data-testid="queue-notice" className="min-w-0 truncate text-warning">
          {notice ?? ""}
        </span>
      </div>
      {open ? (
        <div
          id={listId}
          className="mt-1 max-h-64 overflow-y-auto rounded-[14px] border border-border bg-background p-2 shadow-sm"
        >
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {items.map((item) => {
              const isWaiting = item.kind === "task" && item.state === "waiting";
              const index = waiting.findIndex((other) => other.id === item.id);
              const isEditing = editing?.id === item.id;
              return (
                <li
                  key={item.id}
                  data-testid={`queue-item-${item.state}`}
                  data-item-id={item.id}
                  draggable={isWaiting && item.can.reorder && !isEditing}
                  onDragStart={(event) => {
                    setDragging(item.id);
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData("text/plain", item.id);
                  }}
                  onDragEnd={() => setDragging(null)}
                  onDragOver={(event) => {
                    if (dragging && isWaiting) event.preventDefault();
                  }}
                  onDrop={(event) => (isWaiting ? drop(event, item) : undefined)}
                  className={`flex flex-col gap-1 rounded-lg px-2 py-1 ${item.kind === "addition" ? "ms-6" : ""} ${dragging === item.id ? "opacity-50" : ""} ${selected.includes(item.id) ? "bg-accent" : "hover:bg-muted"}`}
                >
                  <div className="flex items-center gap-2">
                    {isWaiting && item.can.merge ? (
                      <input
                        type="checkbox"
                        aria-label={t`Select "${item.title}" to merge`}
                        checked={selected.includes(item.id)}
                        disabled={busy}
                        onChange={(event) =>
                          setSelected((current) =>
                            event.target.checked
                              ? [...current, item.id]
                              : current.filter((id) => id !== item.id),
                          )
                        }
                      />
                    ) : null}
                    {isWaiting && item.can.reorder ? (
                      <GripVertical size={14} aria-hidden="true" className="shrink-0 cursor-grab" />
                    ) : null}
                    <span className="shrink-0 text-caption uppercase tracking-wide">
                      {item.kind === "addition"
                        ? t`added`
                        : item.state === "running"
                          ? t`running`
                          : item.state === "question"
                            ? t`waiting on you`
                            : t`#${item.position ?? 0}`}
                    </span>
                    <span
                      className="min-w-0 flex-1 truncate text-foreground"
                      dir="auto"
                      title={item.text}
                    >
                      {item.title}
                    </span>
                    {item.merged ? (
                      <span className="shrink-0 text-caption">
                        <Trans>merged</Trans>
                      </span>
                    ) : item.edited ? (
                      <span className="shrink-0 text-caption">
                        <Trans>edited</Trans>
                      </span>
                    ) : null}
                    {item.queuedHelpers > 0 ? (
                      <span className="shrink-0 text-caption">
                        <Plural
                          value={item.queuedHelpers}
                          one="# helper waiting"
                          other="# helpers waiting"
                        />
                      </span>
                    ) : null}
                    <span className="flex shrink-0 items-center gap-0.5">
                      {isWaiting && item.can.reorder ? (
                        <>
                          <IconButton
                            label={t`Move "${item.title}" up`}
                            disabled={busy || index === 0}
                            onClick={() => move(item, -1)}
                          >
                            <ArrowUp size={13} />
                          </IconButton>
                          <IconButton
                            label={t`Move "${item.title}" down`}
                            disabled={busy || index === waiting.length - 1}
                            onClick={() => move(item, 1)}
                          >
                            <ArrowDown size={13} />
                          </IconButton>
                        </>
                      ) : null}
                      {item.can.runNow ? (
                        <IconButton
                          label={t`Run "${item.title}" now`}
                          disabled={busy}
                          onClick={() => void run(() => actions.runNow(item))}
                        >
                          <Play size={13} />
                        </IconButton>
                      ) : null}
                      {item.can.edit ? (
                        <IconButton
                          label={t`Edit "${item.title}"`}
                          disabled={busy}
                          onClick={() => setEditing({ id: item.id, text: item.text })}
                        >
                          <Pencil size={13} />
                        </IconButton>
                      ) : null}
                      {item.can.remove ? (
                        <IconButton
                          label={t`Remove "${item.title}" from the queue`}
                          disabled={busy}
                          onClick={() => void run(() => actions.remove(item))}
                        >
                          <X size={13} />
                        </IconButton>
                      ) : null}
                      {item.can.stop ? (
                        <IconButton
                          label={t`Stop "${item.title}"`}
                          disabled={busy}
                          onClick={() => void run(() => actions.stop(item))}
                        >
                          <Square size={10} strokeWidth={0} fill="currentColor" />
                        </IconButton>
                      ) : null}
                    </span>
                  </div>
                  {item.state === "running" && item.progress ? (
                    <div className="truncate ps-1 text-caption" dir="auto">
                      {item.progress}
                    </div>
                  ) : null}
                  {item.state === "question" && item.question?.text ? (
                    <div className="truncate ps-1 text-caption" dir="auto">
                      {item.question.text}
                    </div>
                  ) : null}
                  {isEditing && editing ? (
                    <QueueTextForm
                      label={t`Edit the queued request`}
                      initial={editing.text}
                      submit={t`Save`}
                      required
                      busy={busy}
                      onCancel={() => setEditing(null)}
                      onSubmit={(text) =>
                        void run(async () => {
                          const result = await actions.edit(item, text);
                          setEditing(null);
                          return result;
                        })
                      }
                    />
                  ) : null}
                </li>
              );
            })}
            {dragging ? (
              <li
                data-testid="queue-drop-end"
                onDragOver={(event) => event.preventDefault()}
                onDrop={(event) => drop(event, null)}
                className="rounded-lg border border-dashed border-border px-2 py-1 text-caption"
              >
                <Trans>Drop here to run it last</Trans>
              </li>
            ) : null}
          </ul>
          {merging !== null ? (
            <QueueTextForm
              label={t`Brief for the merged task (optional)`}
              placeholder={t`Leave empty and the requests are combined for you, keeping every requirement`}
              initial={merging}
              submit={t`Merge`}
              busy={busy}
              onCancel={() => setMerging(null)}
              onSubmit={(text) =>
                void run(async () => {
                  const result = await actions.merge(selectedItems, text || undefined);
                  setMerging(null);
                  if (result.ok) setSelected([]);
                  return result;
                })
              }
            />
          ) : null}
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
            <label className="flex items-center gap-1.5">
              <input
                type="checkbox"
                data-testid="queue-serial"
                checked={queue.serial}
                disabled={busy}
                onChange={(event) => void run(() => actions.setSerial(event.target.checked))}
              />
              <Trans>Run my tasks one at a time, in order</Trans>
            </label>
            {selectedItems.length >= 2 && merging === null ? (
              <Button size="xs" disabled={busy} onClick={() => setMerging("")}>
                <Trans>Merge {selectedItems.length} selected</Trans>
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}

function IconButton({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="grid h-6 w-6 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-40"
    >
      {children}
    </button>
  );
}

function QueueTextForm({
  label,
  placeholder,
  initial,
  submit,
  required,
  busy,
  onSubmit,
  onCancel,
}: {
  label: string;
  placeholder?: string;
  initial: string;
  submit: string;
  required?: boolean;
  busy: boolean;
  onSubmit: (text: string) => void;
  onCancel: () => void;
}) {
  const { t } = useLingui();
  const [text, setText] = useState(initial);
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => field.current?.focus(), []);
  return (
    <form
      className="mt-1 flex flex-col gap-1"
      onSubmit={(event) => {
        event.preventDefault();
        if (required && !text.trim()) return;
        onSubmit(text.trim());
      }}
    >
      <textarea
        ref={field}
        aria-label={label}
        placeholder={placeholder}
        value={text}
        rows={3}
        dir="auto"
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            onCancel();
          }
        }}
        className="w-full resize-y rounded-lg border border-border bg-background p-2 text-foreground outline-none focus-visible:border-ring"
      />
      <span className="flex justify-end gap-2">
        <Button type="button" size="xs" variant="outline" disabled={busy} onClick={onCancel}>
          {t`Cancel`}
        </Button>
        <Button type="submit" size="xs" disabled={busy || (required && !text.trim())}>
          {submit}
        </Button>
      </span>
    </form>
  );
}

/**
 * The open chat's queue, read again when the chat's own live stream says it may have changed
 * (`queue-signal.ts`, fed by the thread subscription): no timer and no second stream.
 */
export function useChatQueue(botId: string | undefined) {
  const rpc = useSpaceRpc();
  const [queue, setQueue] = useState<ChatQueue | null>(null);
  const state = useRef({ botId, loading: false, again: false, unsupported: false });
  const load = useCallback(async () => {
    const current = state.current;
    const target = current.botId;
    if (!target || current.unsupported) return;
    if (current.loading) {
      current.again = true;
      return;
    }
    current.loading = true;
    try {
      const procedure = (rpc as { chatQueue?: typeof rpc.chatQueue }).chatQueue;
      if (!procedure) {
        current.unsupported = true;
        return;
      }
      const next = await procedure.get({ botId: target });
      if (state.current.botId === target) setQueue(next);
    } catch {
      // An older server, or a chat that just closed: the strip stays as it was.
    } finally {
      current.loading = false;
      if (current.again && state.current === current) {
        current.again = false;
        void load();
      }
    }
  }, [rpc]);
  useEffect(() => {
    state.current = { botId, loading: false, again: false, unsupported: false };
    setQueue(null);
    if (!botId) return;
    void load();
    // Events arrive in bursts (a run ending writes several): one read a moment after the last.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = onChatQueueSignal(botId, () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void load(), 250);
    });
    return () => {
      if (timer) clearTimeout(timer);
      stop();
    };
  }, [botId, load]);
  // The transcript marks the messages the queue changed (edited, removed, merged) from this.
  useEffect(() => {
    publishQueueMessageStates(queue?.botId === botId ? (queue?.messageStates ?? {}) : {});
  }, [queue, botId]);
  const settle = useCallback((result: ChatQueueMutation) => {
    if (state.current.botId === result.queue.botId) setQueue(result.queue);
    return result;
  }, []);
  const actions: QueueActions | null = botId
    ? {
        stop: async (item) => {
          await rpc.threads.stop({ botId, runId: item.runId });
          await load();
          return undefined;
        },
        remove: async (item) => settle(await rpc.chatQueue.remove({ itemId: item.id })),
        reorder: async (item, before) =>
          settle(await rpc.chatQueue.reorder({ itemId: item.id, before: before?.id ?? null })),
        edit: async (item, text) => settle(await rpc.chatQueue.edit({ itemId: item.id, text })),
        merge: async (items, text) =>
          settle(
            await rpc.chatQueue.merge({
              itemIds: items.map((item) => item.id),
              ...(text ? { text } : {}),
            }),
          ),
        runNow: async (item) => settle(await rpc.chatQueue.runNow({ itemId: item.id })),
        setSerial: async (serial) => {
          setQueue(await rpc.chatQueue.setOptions({ botId, serial }));
          return undefined;
        },
      }
    : null;
  return { queue: botId && queue?.botId === botId ? queue : null, actions, reload: load };
}

/** The strip wired to the open agent chat. */
export function ChatQueueStrip({ botId }: { botId?: string }) {
  const { queue, actions } = useChatQueue(botId);
  if (!queue || !actions) return null;
  return <QueueStrip queue={queue} actions={actions} />;
}
