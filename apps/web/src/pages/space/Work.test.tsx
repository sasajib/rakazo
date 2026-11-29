// @vitest-environment jsdom

import { flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  work: { list: vi.fn(), update: vi.fn() },
  workstreams: { list: vi.fn(), update: vi.fn() },
  bootstrap: vi.fn(),
}));
vi.mock("../../lib/query/rpc", () => {
  const client = api;
  return {
    rpc: client,
    rpcForSpace: () => client,
    createSpaceRpc: () => client,
    selectedSpaceId: () => null,
  };
});
vi.mock("../../lib/bootstrap", () => ({
  takeInitialBootstrap: async () => ({
    bots: [
      { id: "bot-chief", name: "Chief" },
      { id: "bot-dev", name: "Developer" },
    ],
  }),
}));
vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray, ...values: unknown[]) => String.raw(parts, ...values);
  return { useLingui: () => ({ t }), Trans: ({ children }: { children: ReactNode }) => children };
});

import { WorkPage, workItemHref } from "./Work";

const item = (extra: Record<string, unknown> = {}) => ({
  id: "w1",
  title: "Add him as named content writer",
  state: "stalled",
  stateReason: "no progress for 40 minutes, also after 1 reminder to the agent",
  kind: "addition",
  ownerBotId: "bot-chief",
  ownerBotName: "Chief",
  threadId: "t1",
  sourceMessageId: "m1",
  sourceKind: "message",
  runId: null,
  delegations: [],
  lastProgressAt: "2026-11-29T00:40:00.000Z",
  lastProgressNote: "the platform reminded the agent",
  resultMessageId: null,
  resultArtifactIds: [],
  workstreamId: "ws1",
  nudges: 1,
  stalledAt: "2026-11-29T01:20:00.000Z",
  closedAt: null,
  createdAt: "2026-11-29T00:40:00.000Z",
  decisionId: null,
  inboxItemId: null,
  briefId: null,
  ...extra,
});
const stream = (extra: Record<string, unknown> = {}) => ({
  id: "ws1",
  title: "Safwa Studio website",
  state: "now",
  stateReason: null,
  ownerBotId: "bot-chief",
  ownerBotName: "Chief",
  nextStep: null,
  waitingOn: "nothing",
  lastProgressAt: "2026-11-29T00:40:00.000Z",
  lastProgressNote: null,
  closedAt: null,
  createdAt: "2026-11-28T00:00:00.000Z",
  openItems: 1,
  doneItems: 0,
  briefId: null,
  ...extra,
});

async function mount() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <WorkPage />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  await act(flush);
  await act(flush);
  return { host, close: () => act(() => root.unmount()) };
}
const button = (host: HTMLElement, label: string) =>
  [...host.querySelectorAll("button")].find((entry) => entry.textContent === label);

afterEach(() => {
  for (const mock of [api.work.list, api.work.update, api.workstreams.list, api.workstreams.update])
    mock.mockReset();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

it("groups his open work by workstream and opens each item's chat at the message that gave it", async () => {
  api.work.list.mockResolvedValue({
    items: [
      item(),
      item({
        id: "w2",
        title: "Write the terms page",
        state: "done_told",
        stateReason: null,
        sourceMessageId: "m2",
        resultMessageId: "m9",
        resultArtifactIds: ["a1"],
        workstreamId: null,
      }),
    ],
  });
  api.workstreams.list.mockResolvedValue({ workstreams: [stream()] });
  const page = await mount();
  expect(api.work.list).toHaveBeenCalledWith({ open: true }, expect.anything());
  const sections = [...page.host.querySelectorAll('[data-testid="workstream"]')];
  expect(sections.map((section) => section.querySelector("h2")?.textContent)).toEqual([
    "Safwa Studio website",
    "Not in a workstream",
  ]);
  const links = [...page.host.querySelectorAll("a")].map((link) => [
    link.textContent,
    link.getAttribute("href"),
  ]);
  expect(links).toContainEqual(["Add him as named content writer", "/app/bot-chief?m=m1"]);
  expect(links).toContainEqual(["Result", "/app/bot-chief?m=m9"]);
  expect(links).toContainEqual(["File 1", "/app/artifacts/a1"]);
  expect(page.host.textContent).toContain("Stalled");
  expect(page.host.textContent).toContain("no progress for 40 minutes");
  expect(page.host.textContent).toContain("the platform reminded the agent");
  expect(workItemHref({ ownerBotId: "b", sourceMessageId: null })).toBe("/app/b");
  await page.close();
});

it("sends a stalled item to its agent again, drops one, and refreshes the list", async () => {
  api.work.list.mockResolvedValue({ items: [item()] });
  api.workstreams.list.mockResolvedValue({ workstreams: [stream()] });
  api.work.update.mockResolvedValue({ item: null });
  const page = await mount();
  await act(async () => button(page.host, "Send to the agent again")!.click());
  await act(flush);
  expect(api.work.update).toHaveBeenCalledWith({ id: "w1", action: "reopen" });
  await act(async () => button(page.host, "Drop")!.click());
  await act(flush);
  expect(api.work.update).toHaveBeenLastCalledWith({ id: "w1", action: "drop" });
  expect(api.work.list.mock.calls.length).toBeGreaterThanOrEqual(3);
  await page.close();
});

it("says so when nothing is open, and shows the server's error when a change fails", async () => {
  api.work.list.mockResolvedValue({ items: [] });
  api.workstreams.list.mockResolvedValue({ workstreams: [] });
  const empty = await mount();
  expect(empty.host.querySelector('[data-testid="work-empty"]')?.textContent).toContain(
    "Nothing is open",
  );
  await empty.close();
  api.work.list.mockResolvedValue({ items: [item({ state: "working", stateReason: null })] });
  api.work.update.mockRejectedValue(new Error("That agent is not in this Space."));
  const page = await mount();
  await act(async () => button(page.host, "Park")!.click());
  await act(flush);
  expect(page.host.textContent).toContain("That agent is not in this Space.");
  await page.close();
});
