import type { ChatQueue, ChatQueueItem } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";

vi.mock("../api/api", () => ({ rpc: vi.fn() }));

import {
  queueItemActions,
  queueMoveTarget,
  queueSummaryParts,
  signalChatQueue,
} from "./chat-queue";

const none = {
  stop: false,
  remove: false,
  edit: false,
  reorder: false,
  merge: false,
  runNow: false,
};
function item(id: string, extra: Partial<ChatQueueItem> = {}): ChatQueueItem {
  return {
    id: `task:${id}`,
    kind: "task",
    state: "waiting",
    runId: id,
    title: id,
    text: id,
    source: "person",
    sourceMessages: [],
    edited: false,
    merged: false,
    held: true,
    mine: true,
    startedAt: null,
    createdAt: "2026-11-29T00:00:00.000Z",
    queuedHelpers: 0,
    can: { ...none, remove: true, edit: true, reorder: true, merge: true, runNow: true },
    ...extra,
  };
}
const a = item("a");
const b = item("b");
const c = item("c");
const line = [a, b, c];

describe("the queue strip's long-press actions (FORK 1.48)", () => {
  it("offers everything a waiting item of the person's can do, by its place in the line", () => {
    expect(queueItemActions(a, line, [])).toEqual([
      "runNow",
      "edit",
      "select",
      "moveDown",
      "remove",
    ]);
    expect(queueItemActions(b, line, [])).toEqual([
      "runNow",
      "edit",
      "select",
      "moveUp",
      "moveDown",
      "remove",
    ]);
    expect(queueItemActions(c, line, [])).toEqual(["runNow", "edit", "select", "moveUp", "remove"]);
  });

  it("offers the merge once two items are chosen, on a chosen item", () => {
    expect(queueItemActions(a, line, [a.id])).toContain("unselect");
    expect(queueItemActions(a, line, [a.id])).not.toContain("mergeSelected");
    expect(queueItemActions(a, line, [a.id, c.id])[2]).toBe("mergeSelected");
    expect(queueItemActions(b, line, [a.id, c.id])).not.toContain("mergeSelected");
  });

  it("offers only Stop on running work, only Remove on an addition, nothing on another person's item", () => {
    const running = item("r", { state: "running", can: { ...none, stop: true } });
    expect(queueItemActions(running, line, [])).toEqual(["stop"]);
    const addition = item("x", {
      kind: "addition",
      state: "attached",
      can: { ...none, remove: true },
    });
    expect(queueItemActions(addition, line, [])).toEqual(["remove"]);
    expect(queueItemActions(item("t", { mine: false, can: none }), line, [])).toEqual([]);
  });

  it("moves one place: before the item above, or before the one after the item below", () => {
    expect(queueMoveTarget(b, line, -1)).toBe(a);
    expect(queueMoveTarget(a, line, 1)).toBe(c);
    expect(queueMoveTarget(b, line, 1)).toBeNull();
    expect(queueMoveTarget(a, line, -1)).toBeUndefined();
    expect(queueMoveTarget(c, line, 1)).toBeUndefined();
  });

  it("summarises only what there is", () => {
    const queue = { counts: { running: 2, waiting: 3, questions: 0, additions: 0 } } as ChatQueue;
    expect(queueSummaryParts(queue)).toEqual([
      { kind: "running", count: 2 },
      { kind: "waiting", count: 3 },
    ]);
  });

  it("ignores live events that cannot change the queue", () => {
    expect(() => signalChatQueue("bot", { type: "thread.progress" })).not.toThrow();
  });
});
