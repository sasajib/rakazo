import type { ChatQueueMessageState } from "@rakazo/contracts";
import { changesChatQueue } from "@rakazo/core";
import { useSyncExternalStore } from "react";

type Listener = () => void;
const listeners = new Map<string, Set<Listener>>();

/**
 * Fork (FORK.md 1.48): the open chat's live stream tells the queue strip when to read again. The
 * chat's one subscription calls `signalChatQueue` for each event; the strip listens per agent.
 */
export function signalChatQueue(
  botId: string,
  event: { type: string; payload?: Record<string, unknown> | null },
): void {
  if (!changesChatQueue(event)) return;
  for (const listener of listeners.get(botId) ?? []) listener();
}

export function onChatQueueSignal(botId: string, listener: Listener): () => void {
  const set = listeners.get(botId) ?? new Set<Listener>();
  listeners.set(botId, set);
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) listeners.delete(botId);
  };
}

let messageStates: Record<string, ChatQueueMessageState> = {};
const stateListeners = new Set<Listener>();

/** What the queue last said it did to the open chat's messages (edited, removed, merged). */
export function publishQueueMessageStates(next: Record<string, ChatQueueMessageState>): void {
  messageStates = next;
  for (const listener of stateListeners) listener();
}

function subscribeStates(listener: Listener): () => void {
  stateListeners.add(listener);
  return () => stateListeners.delete(listener);
}

/**
 * The queue's mark on a message of the person: the live one when the strip has read the queue,
 * else the one the message was loaded with.
 */
export function useQueueMessageState(
  messageId: string,
  loaded: ChatQueueMessageState | undefined,
): ChatQueueMessageState | undefined {
  const live = useSyncExternalStore(
    subscribeStates,
    () => messageStates[messageId],
    () => undefined,
  );
  return live ?? loaded;
}
