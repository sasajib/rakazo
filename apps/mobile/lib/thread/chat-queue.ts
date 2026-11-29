import type { ChatQueue, ChatQueueItem, ChatQueueMutation } from "@rakazo/contracts";
import { changesChatQueue } from "@rakazo/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { rpc } from "../api/api";

type Listener = () => void;
const listeners = new Map<string, Set<Listener>>();

/**
 * Fork (FORK.md 1.48): the open chat's live stream (thread-live.ts) tells the queue strip when to
 * read again; the strip keeps no timer and no stream of its own.
 */
export function signalChatQueue(
  botId: string,
  event: { type: string; payload?: Record<string, unknown> | null },
): void {
  if (!changesChatQueue(event)) return;
  for (const listener of listeners.get(botId) ?? []) listener();
}

function onChatQueueSignal(botId: string, listener: Listener): () => void {
  const set = listeners.get(botId) ?? new Set<Listener>();
  listeners.set(botId, set);
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) listeners.delete(botId);
  };
}

export type QueueAction =
  | "stop"
  | "runNow"
  | "edit"
  | "select"
  | "unselect"
  | "mergeSelected"
  | "moveUp"
  | "moveDown"
  | "remove";

/**
 * What a long press on a queue item offers, in the order shown. `selected` are the items already
 * chosen for a merge; "merge selected" appears on a chosen item once two or more are chosen.
 */
export function queueItemActions(
  item: ChatQueueItem,
  waiting: readonly ChatQueueItem[],
  selected: readonly string[],
): QueueAction[] {
  const actions: QueueAction[] = [];
  const index = waiting.findIndex((other) => other.id === item.id);
  const chosen = selected.includes(item.id);
  if (item.can.runNow) actions.push("runNow");
  if (item.can.edit) actions.push("edit");
  if (item.can.merge) {
    if (chosen && selected.length >= 2) actions.push("mergeSelected");
    actions.push(chosen ? "unselect" : "select");
  }
  if (item.can.reorder && index > 0) actions.push("moveUp");
  if (item.can.reorder && index >= 0 && index < waiting.length - 1) actions.push("moveDown");
  if (item.can.remove) actions.push("remove");
  if (item.can.stop) actions.push("stop");
  return actions;
}

/** The item a moved one goes before: the one above it, or the one after the one below (null = last). */
export function queueMoveTarget(
  item: ChatQueueItem,
  waiting: readonly ChatQueueItem[],
  by: -1 | 1,
): ChatQueueItem | null | undefined {
  const index = waiting.findIndex((other) => other.id === item.id);
  if (index < 0 || (by === -1 && index === 0) || (by === 1 && index === waiting.length - 1))
    return undefined;
  return (by === -1 ? waiting[index - 1] : waiting[index + 2]) ?? null;
}

/** "2 running, 3 waiting": the strip's one line. Empty when there is nothing to say. */
export function queueSummaryParts(
  queue: ChatQueue,
): Array<{ kind: keyof ChatQueue["counts"]; count: number }> {
  return (["running", "questions", "waiting", "additions"] as const)
    .map((kind) => ({ kind, count: queue.counts[kind] }))
    .filter((part) => part.count > 0);
}

/** The open agent chat's queue and the calls that change it. */
export function useChatQueue(botId: string | undefined) {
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
      const next = await rpc("chatQueue/get", { botId: target });
      if (state.current.botId === target) setQueue(next);
    } catch (error) {
      // A server without the queue answers 404 for the procedure: ask no more in this chat.
      if ((error as { status?: number } | null)?.status === 404) current.unsupported = true;
    } finally {
      current.loading = false;
      if (current.again && state.current === current) {
        current.again = false;
        void load();
      }
    }
  }, []);
  useEffect(() => {
    state.current = { botId, loading: false, again: false, unsupported: false };
    setQueue(null);
    if (!botId) return;
    void load();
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
  const settle = useCallback((result: ChatQueueMutation) => {
    if (state.current.botId === result.queue.botId) setQueue(result.queue);
    return result;
  }, []);
  return {
    queue: botId && queue?.botId === botId ? queue : null,
    reload: load,
    stop: async (item: ChatQueueItem) => {
      if (botId) {
        await rpc("threads/stop", { botId, runId: item.runId });
        await load();
      }
      return undefined;
    },
    remove: async (item: ChatQueueItem) =>
      settle(await rpc("chatQueue/remove", { itemId: item.id })),
    reorder: async (item: ChatQueueItem, before: ChatQueueItem | null) =>
      settle(await rpc("chatQueue/reorder", { itemId: item.id, before: before?.id ?? null })),
    edit: async (item: ChatQueueItem, text: string) =>
      settle(await rpc("chatQueue/edit", { itemId: item.id, text })),
    merge: async (items: readonly ChatQueueItem[], text?: string) =>
      settle(
        await rpc("chatQueue/merge", {
          itemIds: items.map((item) => item.id),
          ...(text ? { text } : {}),
        }),
      ),
    runNow: async (item: ChatQueueItem) =>
      settle(await rpc("chatQueue/runNow", { itemId: item.id })),
    setSerial: async (serial: boolean) => {
      if (botId) setQueue(await rpc("chatQueue/setOptions", { botId, serial }));
      return undefined;
    },
  };
}
