// @vitest-environment jsdom

import type { BriefBlock, DirectionChangeBlock } from "@rakazo/contracts";
import { flush } from "@rakazo/core/test-async";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray, ...values: unknown[]) => String.raw(parts, ...values);
  return { useLingui: () => ({ t }), Trans: ({ children }: { children: ReactNode }) => children };
});

import { BriefCard } from "./BriefCard";
import { DirectionChangeCard } from "./DirectionChangeCard";

const brief = (over: Partial<BriefBlock> = {}): BriefBlock => ({
  kind: "brief",
  briefId: "b1",
  view: "brief",
  status: "pending",
  title: "Agency website",
  briefKind: "work",
  goal: "Win small-business clients.",
  audience: "Founders",
  mustHaves: ["One headline"],
  mustNot: ["Stock pictures"],
  references: [{ label: "A site he likes", url: "https://example.com" }],
  acceptance: ["Home exists", "Works on a phone"],
  budget: { runs: 6, minutes: 90 },
  questions: [
    { id: "q1", question: "Which tone?", recommended: "Plain", options: ["Plain", "Playful"] },
  ],
  briefState: "draft",
  stage: "brief",
  version: 1,
  ...over,
});

const api = {
  decide: vi.fn(),
  pick: vi.fn(),
  budget: vi.fn(),
  decideDirectionChange: vi.fn(),
};
const rpc = { briefs: api } as never;

async function mount(node: ReactNode) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(node));
  await act(flush);
  const click = async (label: string) => {
    const button = [...host.querySelectorAll("button")].find((item) =>
      item.textContent?.includes(label),
    );
    if (!button) throw new Error(`no button ${label}`);
    await act(async () => button.click());
    await act(flush);
  };
  return { host, click, close: () => act(() => root.unmount()) };
}

afterEach(() => {
  for (const mock of Object.values(api)) mock.mockReset();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

// Fork (1.49): the brief card.
it("shows the brief on one card and approves with the taste answer he picked", async () => {
  api.decide.mockResolvedValue(brief({ status: "approved", briefState: "locked_by_owner" }));
  const view = await mount(<BriefCard block={brief()} rpc={rpc} />);
  const text = view.host.textContent ?? "";
  for (const part of [
    "Brief: Agency website",
    "Which tone?",
    "Plain (recommended)",
    "Win small-business clients.",
    "Stock pictures",
    "Works on a phone",
    "Nothing is built until you approve.",
    "Skip the brief, just build",
  ])
    expect(text).toContain(part);
  await view.click("Playful");
  await view.click("Approve");
  expect(api.decide).toHaveBeenCalledWith({
    briefId: "b1",
    decision: "approve",
    via: "click",
    edit: { answers: [{ id: "q1", answer: "Playful" }] },
  });
  expect(view.host.querySelector('[data-testid="brief-status"]')?.textContent).toContain(
    "Approved and locked by you.",
  );
  // Decided: no buttons left to press twice.
  expect([...view.host.querySelectorAll("button")].some((b) => b.textContent === "Approve")).toBe(
    false,
  );
  await view.close();
});

it("approving untouched sends no answers (the recommended defaults stand); skip and edit", async () => {
  api.decide.mockResolvedValue(brief({ status: "skipped" }));
  const view = await mount(<BriefCard block={brief()} rpc={rpc} />);
  await view.click("Skip the brief, just build");
  expect(api.decide).toHaveBeenCalledWith({ briefId: "b1", decision: "skip", via: "click" });
  await view.close();

  api.decide.mockResolvedValue(brief({ status: "changes" }));
  const edit = await mount(<BriefCard block={brief()} rpc={rpc} />);
  await edit.click("Edit");
  const area = edit.host.querySelector<HTMLTextAreaElement>('[data-testid="brief-edit"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      area,
      "Audience is clinics",
    );
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await edit.click("Send changes");
  expect(api.decide).toHaveBeenLastCalledWith({
    briefId: "b1",
    decision: "change",
    via: "click",
    text: "Audience is clinics",
  });
  await edit.close();
});

it("a brief the agent locked itself is a notice without buttons", async () => {
  const view = await mount(
    <BriefCard block={brief({ status: "notice", briefState: "locked_by_agent" })} rpc={rpc} />,
  );
  expect(view.host.textContent).toContain("the agent locked this brief and is working");
  expect(
    [...view.host.querySelectorAll("button")].filter((b) =>
      ["Approve", "Edit", "Skip the brief, just build"].includes(b.textContent ?? ""),
    ),
  ).toHaveLength(0);
  await view.close();
});

it("directions: pick one, or none of these with his own reference", async () => {
  const directions = brief({
    view: "directions",
    stage: "options",
    briefState: "locked_by_owner",
    recommendedDirection: "d2",
    directions: [
      { id: "d1", letter: "A", title: "Editorial", summary: "Big type" },
      { id: "d2", letter: "B", title: "Product", summary: "Screens", differs: "proof-led" },
    ],
  });
  api.pick.mockResolvedValue({ ...directions, status: "picked", pickedDirection: "d2" });
  const view = await mount(<BriefCard block={directions} rpc={rpc} />);
  expect(view.host.textContent).toContain("Directions: Agency website");
  expect(view.host.textContent).toContain("B. Product");
  expect(view.host.textContent).toContain("proof-led");
  await view.click("Pick B");
  expect(api.pick).toHaveBeenCalledWith({ briefId: "b1", directionId: "d2", via: "click" });
  expect(view.host.textContent).toContain("Picked. Production has started.");
  await view.close();
});

it("budget spent: continue or stop", async () => {
  const spent = brief({
    view: "budget",
    stage: "production",
    briefState: "locked_by_agent",
    spent: { runs: 7, minutes: 95.4, costUsd: 3.2 },
  });
  api.budget.mockResolvedValue({ ...spent, status: "stopped" });
  const view = await mount(<BriefCard block={spent} rpc={rpc} />);
  expect(view.host.textContent).toContain("7 runs · 95 minutes");
  await view.click("Stop here");
  expect(api.budget).toHaveBeenCalledWith({ briefId: "b1", decision: "stop" });
  expect(view.host.textContent).toContain("Stopped here.");
  await view.close();
});

// Fork (1.49): the direction-change card.
const change = (over: Partial<DirectionChangeBlock> = {}): DirectionChangeBlock => ({
  kind: "direction_change",
  changeId: "c1",
  statement: "We are an AI-native software agency.",
  previous: "We are a digital agency with five services.",
  key: "positioning",
  items: [
    { id: "W1", type: "brief", title: "Agency website", agent: "Designer", recommended: "adapt" },
    { id: "W2", type: "run", title: "Service pages", recommended: "drop", reason: "old services" },
  ],
  status: "pending",
  ...over,
});

it("lists the affected work with the recommendation preselected and applies his choice per item", async () => {
  api.decideDirectionChange.mockResolvedValue(change({ status: "decided" }));
  const view = await mount(<DirectionChangeCard block={change()} rpc={rpc} />);
  const text = view.host.textContent ?? "";
  expect(text).toContain("We are an AI-native software agency.");
  expect(text).toContain("Replaces: We are a digital agency with five services.");
  expect(text).toContain("Agency website");
  expect(text).toContain("Nothing is cancelled.");
  // He keeps the first recommendation and changes the second to "continue".
  const second = view.host.querySelectorAll('[data-testid="direction-items"] > div')[2]!;
  const keep = [...second.querySelectorAll("button")].find((b) =>
    b.textContent?.includes("Continue unchanged"),
  )!;
  await act(async () => keep.click());
  await view.click("Apply");
  expect(api.decideDirectionChange).toHaveBeenCalledWith({
    changeId: "c1",
    actions: [
      { itemId: "W1", action: "adapt" },
      { itemId: "W2", action: "continue" },
    ],
  });
  expect(view.host.querySelector('[data-testid="direction-status"]')?.textContent).toBe("Applied.");
  await view.close();
});

it("not a change of direction: undo", async () => {
  api.decideDirectionChange.mockResolvedValue(change({ status: "undone" }));
  const view = await mount(<DirectionChangeCard block={change()} rpc={rpc} />);
  await view.click("Not a change of direction");
  expect(api.decideDirectionChange).toHaveBeenCalledWith({ changeId: "c1", undo: true });
  expect(view.host.textContent).toContain("the earlier decision is back");
  expect(view.host.querySelectorAll("button:not([disabled])")).toHaveLength(0);
  await view.close();
});
