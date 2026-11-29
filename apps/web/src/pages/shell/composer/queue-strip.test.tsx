// @vitest-environment jsdom

import type { ChatQueue, ChatQueueItem, ChatQueueMutation } from "@rakazo/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { QueueActions } from "./queue-strip";
import { QueueStrip } from "./queue-strip";

const text = (strings: TemplateStringsArray, ...values: unknown[]) =>
  String.raw(strings, ...values);
vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({ t: text }),
  Trans: ({ children }: { children: React.ReactNode }) => children,
  Plural: ({ value, one, other }: { value: number; one: string; other: string }) =>
    (value === 1 ? one : other).replace("#", String(value)),
}));
vi.mock("../../../lib/query/space-rpc", () => ({ useSpaceRpc: () => ({}) }));
vi.mock("../../../lib/query/user-error", () => ({
  errorText: (_error: unknown, fallback: string) => fallback,
}));

const none = {
  stop: false,
  remove: false,
  edit: false,
  reorder: false,
  merge: false,
  runNow: false,
};
function item(id: string, extra: Partial<ChatQueueItem>): ChatQueueItem {
  return {
    id: `task:${id}`,
    kind: "task",
    state: "waiting",
    runId: id,
    title: `title ${id}`,
    text: `text ${id}`,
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
function queueOf(items: ChatQueueItem[], extra: Partial<ChatQueue> = {}): ChatQueue {
  const count = (state: string) => items.filter((row) => row.state === state).length;
  return {
    botId: "bot",
    threadId: "thread",
    enabled: true,
    serial: false,
    capacity: 3,
    counts: {
      running: count("running"),
      waiting: count("waiting"),
      questions: count("question"),
      additions: count("attached"),
    },
    items,
    messageStates: {},
    ...extra,
  };
}
const running = item("r1", {
  state: "running",
  progress: "writing part 2 of 4",
  held: false,
  queuedHelpers: 2,
  can: { ...none, stop: true },
});
const addition = item("x", {
  id: "addition:s1",
  kind: "addition",
  state: "attached",
  runId: "r1",
  parentId: "task:r1",
  title: "also add a summary",
  can: { ...none, remove: true },
});
const a = item("a", { position: 1 });
const b = item("b", { position: 2 });
const c = item("c", { position: 3, edited: true });

function actionsOf(queue: ChatQueue, result: Partial<ChatQueueMutation> = {}) {
  const done = async (): Promise<ChatQueueMutation> => ({ ok: true, queue, ...result });
  return {
    stop: vi.fn(async () => undefined),
    remove: vi.fn(done),
    reorder: vi.fn(done),
    edit: vi.fn(done),
    merge: vi.fn(done),
    runNow: vi.fn(done),
    setSerial: vi.fn(async () => undefined),
  } satisfies QueueActions;
}

let cleanup: (() => Promise<void>) | undefined;
async function mount(queue: ChatQueue | null, actions: QueueActions, open = true) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () =>
    root.render(<QueueStrip queue={queue} actions={actions} defaultOpen={open} />),
  );
  cleanup = async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  };
  return host;
}
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});
const button = (host: HTMLElement, label: string) =>
  host.querySelector<HTMLButtonElement>(`button[aria-label='${label}']`)!;
const click = (element: Element) => act(async () => (element as HTMLElement).click());
async function type(field: HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      field,
      value,
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const submit = (form: HTMLFormElement) =>
  act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });

describe("QueueStrip (FORK 1.48)", () => {
  it("shows nothing for an empty queue, a queue switched off, or no queue at all", async () => {
    const actions = actionsOf(queueOf([]));
    expect(
      (await mount(queueOf([]), actions)).querySelector("[data-testid=queue-strip]"),
    ).toBeNull();
    await cleanup?.();
    expect(
      (await mount(queueOf([running, a], { enabled: false }), actions)).querySelector(
        "[data-testid=queue-strip]",
      ),
    ).toBeNull();
    await cleanup?.();
    expect((await mount(null, actions)).querySelector("[data-testid=queue-strip]")).toBeNull();
  });

  it("collapses to one summary line and opens on demand", async () => {
    const queue = queueOf([running, addition, a, b, c]);
    const host = await mount(queue, actionsOf(queue), false);
    const summary = host.querySelector<HTMLButtonElement>("[data-testid=queue-summary]")!;
    expect(summary.textContent).toContain("1 running, 3 waiting, 1 added");
    expect(summary.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelectorAll("li")).toHaveLength(0);
    await click(summary);
    expect(summary.getAttribute("aria-expanded")).toBe("true");
    expect(
      host.querySelector(`#${CSS.escape(summary.getAttribute("aria-controls")!)}`),
    ).not.toBeNull();
    expect(host.querySelectorAll("li")).toHaveLength(5);
  });

  it("lists running work with its progress, helpers and Stop; an addition under its task with Remove only", async () => {
    const queue = queueOf([running, addition, a]);
    const actions = actionsOf(queue);
    const host = await mount(queue, actions);
    const row = host.querySelector("[data-testid=queue-item-running]")!;
    expect(row.textContent).toContain("writing part 2 of 4");
    expect(row.textContent).toContain("2 helpers waiting");
    expect(row.querySelector("input[type=checkbox]")).toBeNull();
    expect(row.getAttribute("draggable")).toBe("false");
    await click(button(host, 'Stop "title r1"'));
    expect(actions.stop).toHaveBeenCalledWith(running);
    const added = host.querySelector("[data-testid=queue-item-attached]")!;
    expect(
      [...added.querySelectorAll("button")].map((node) => node.getAttribute("aria-label")),
    ).toEqual(['Remove "also add a summary" from the queue']);
    await click(button(host, 'Remove "also add a summary" from the queue'));
    expect(actions.remove).toHaveBeenCalledWith(addition);
  });

  it("removes, runs now and edits a waiting item; an edited item is marked", async () => {
    const queue = queueOf([running, a, b, c]);
    const actions = actionsOf(queue);
    const host = await mount(queue, actions);
    expect(host.querySelectorAll("[data-testid=queue-item-waiting]")[2]!.textContent).toContain(
      "edited",
    );
    await click(button(host, 'Remove "title b" from the queue'));
    expect(actions.remove).toHaveBeenCalledWith(b);
    await click(button(host, 'Run "title a" now'));
    expect(actions.runNow).toHaveBeenCalledWith(a);
    await click(button(host, 'Edit "title a"'));
    const field = host.querySelector<HTMLTextAreaElement>(
      "textarea[aria-label='Edit the queued request']",
    )!;
    expect(field.value).toBe("text a");
    expect(document.activeElement).toBe(field);
    await type(field, "  the new request  ");
    await submit(field.closest("form")!);
    expect(actions.edit).toHaveBeenCalledWith(a, "the new request");
    expect(host.querySelector("textarea")).toBeNull();
  });

  it("an empty edit is not sent, and Escape closes the editor", async () => {
    const queue = queueOf([a, b]);
    const actions = actionsOf(queue);
    const host = await mount(queue, actions);
    await click(button(host, 'Edit "title a"'));
    const field = host.querySelector<HTMLTextAreaElement>("textarea")!;
    await type(field, "   ");
    await submit(field.closest("form")!);
    expect(actions.edit).not.toHaveBeenCalled();
    await act(async () => {
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(host.querySelector("textarea")).toBeNull();
  });

  it("reorders by keyboard: up puts it before the item above, down before the one after next", async () => {
    const queue = queueOf([a, b, c]);
    const actions = actionsOf(queue);
    const host = await mount(queue, actions);
    expect(button(host, 'Move "title a" up').disabled).toBe(true);
    expect(button(host, 'Move "title c" down').disabled).toBe(true);
    await click(button(host, 'Move "title b" up'));
    expect(actions.reorder).toHaveBeenLastCalledWith(b, a);
    await click(button(host, 'Move "title a" down'));
    expect(actions.reorder).toHaveBeenLastCalledWith(a, c);
    await click(button(host, 'Move "title b" down'));
    expect(actions.reorder).toHaveBeenLastCalledWith(b, null);
  });

  it("reorders by drag: dropping on a waiting item puts the dragged one before it, on the end zone last", async () => {
    const queue = queueOf([running, a, b, c]);
    const actions = actionsOf(queue);
    const host = await mount(queue, actions);
    const rows = () => [...host.querySelectorAll<HTMLElement>("[data-testid=queue-item-waiting]")];
    expect(rows().map((row) => row.getAttribute("draggable"))).toEqual(["true", "true", "true"]);
    const drag = (type: string, target: Element) =>
      act(async () => {
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.assign(event, { dataTransfer: { setData() {}, effectAllowed: "" } });
        target.dispatchEvent(event);
      });
    await drag("dragstart", rows()[2]!);
    await drag("drop", rows()[0]!);
    expect(actions.reorder).toHaveBeenLastCalledWith(c, a);
    await drag("dragstart", rows()[0]!);
    await drag("drop", host.querySelector("[data-testid=queue-drop-end]")!);
    expect(actions.reorder).toHaveBeenLastCalledWith(a, null);
    // Dropping on running work moves nothing.
    await drag("dragstart", rows()[1]!);
    await drag("drop", host.querySelector("[data-testid=queue-item-running]")!);
    expect(actions.reorder).toHaveBeenCalledTimes(2);
  });

  it("merges the selected waiting items, with the person's brief or none", async () => {
    const queue = queueOf([a, b, c]);
    const actions = actionsOf(queue);
    const host = await mount(queue, actions);
    expect(host.textContent).not.toContain("Merge");
    await click(host.querySelector(`input[aria-label='Select "title a" to merge']`)!);
    expect(host.textContent).not.toContain("Merge 1 selected");
    await click(host.querySelector(`input[aria-label='Select "title c" to merge']`)!);
    const merge = [...host.querySelectorAll("button")].find((node) =>
      node.textContent?.includes("Merge 2 selected"),
    )!;
    await click(merge);
    const field = host.querySelector<HTMLTextAreaElement>(
      "textarea[aria-label='Brief for the merged task (optional)']",
    )!;
    await submit(field.closest("form")!);
    expect(actions.merge).toHaveBeenLastCalledWith([a, c], undefined);
    // The selection is cleared after a merge; choose again and give a brief this time.
    expect(host.querySelectorAll("input[type=checkbox]:checked")).toHaveLength(0);
    await click(host.querySelector(`input[aria-label='Select "title a" to merge']`)!);
    await click(host.querySelector(`input[aria-label='Select "title b" to merge']`)!);
    await click(
      [...host.querySelectorAll("button")].find((node) =>
        node.textContent?.includes("Merge 2 selected"),
      )!,
    );
    const again = host.querySelector<HTMLTextAreaElement>("textarea")!;
    await type(again, "do both at once");
    await submit(again.closest("form")!);
    expect(actions.merge).toHaveBeenLastCalledWith([a, b], "do both at once");
  });

  it("says so when the item had already started, and when run now only made it next", async () => {
    const queue = queueOf([a, b]);
    const started = actionsOf(queue, { ok: false, reason: "already_started" });
    const host = await mount(queue, started);
    await click(button(host, 'Remove "title a" from the queue'));
    expect(host.querySelector("[data-testid=queue-notice]")!.textContent).toContain(
      "had already started",
    );
    await cleanup?.();
    const next = actionsOf(queue, { ok: true, started: false });
    const second = await mount(queue, next);
    await click(button(second, 'Run "title b" now'));
    expect(second.querySelector("[data-testid=queue-notice]")!.textContent).toContain(
      "next in line",
    );
  });

  it("offers nothing on another person's waiting item", async () => {
    const theirs = item("t", { mine: false, can: none });
    const queue = queueOf([theirs]);
    const host = await mount(queue, actionsOf(queue));
    const row = host.querySelector("[data-testid=queue-item-waiting]")!;
    expect(row.querySelectorAll("button")).toHaveLength(0);
    expect(row.querySelector("input")).toBeNull();
    expect(row.getAttribute("draggable")).toBe("false");
  });

  it("toggles 'one at a time', and keeps the line visible while it is on with an empty queue", async () => {
    const queue = queueOf([a]);
    const actions = actionsOf(queue);
    const host = await mount(queue, actions);
    await click(host.querySelector("[data-testid=queue-serial]")!);
    expect(actions.setSerial).toHaveBeenCalledWith(true);
    await cleanup?.();
    const empty = queueOf([], { serial: true, capacity: 1 });
    const second = await mount(empty, actionsOf(empty), false);
    expect(second.querySelector("[data-testid=queue-summary]")!.textContent).toContain(
      "one at a time",
    );
  });

  it("drops a selection whose item left the waiting line", async () => {
    const queue = queueOf([a, b, c]);
    const actions = actionsOf(queue);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    cleanup = async () => {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    };
    await act(async () => root.render(<QueueStrip queue={queue} actions={actions} defaultOpen />));
    await click(host.querySelector(`input[aria-label='Select "title a" to merge']`)!);
    await click(host.querySelector(`input[aria-label='Select "title b" to merge']`)!);
    expect(host.textContent).toContain("Merge 2 selected");
    // `a` started meanwhile: it is running now, and only `b` is still selected.
    const moved = queueOf([{ ...a, state: "running", can: { ...none, stop: true } }, b, c]);
    await act(async () => root.render(<QueueStrip queue={moved} actions={actions} defaultOpen />));
    expect(host.textContent).not.toContain("Merge 2 selected");
    expect(host.querySelectorAll("input[type=checkbox]:checked")).toHaveLength(1);
  });
});
