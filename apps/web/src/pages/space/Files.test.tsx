// @vitest-environment jsdom

import { flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  list: vi.fn(),
  get: vi.fn(),
  browse: vi.fn(),
  pathLink: vi.fn(),
}));
const rpcClient = vi.hoisted(() => ({ files: api, bootstrap: vi.fn() }));
vi.mock("../../lib/query/rpc", () => ({
  rpc: rpcClient,
  rpcForSpace: () => rpcClient,
  createSpaceRpc: () => rpcClient,
  selectedSpaceId: () => null,
}));
vi.mock("../../lib/bootstrap", () => ({
  takeInitialBootstrap: vi.fn().mockResolvedValue({
    bots: [
      { id: "bot-1", name: "Writer" },
      { id: "bot-2", name: "Designer" },
    ],
  }),
}));
vi.mock("../../lib/locale/relative-time", () => ({ formatRelativeTime: () => "just now" }));
vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray, ...values: unknown[]) =>
    parts.reduce((text, part, index) => text + part + (values[index] ?? ""), "");
  return {
    useLingui: () => ({ t, i18n: { locale: "en" } }),
    Trans: ({ children }: { children: ReactNode }) => children,
  };
});
vi.mock("@rakazo/ui-web", () => ({
  Button: ({ variant: _variant, ...props }: ComponentProps<"button"> & { variant?: string }) => (
    <button {...props} />
  ),
  Spinner: () => <svg role="status" />,
  Dialog: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

import { FilesPage } from "./Files";

const links = {
  viewUrl: "/api/v1/files/view/tok",
  rawUrl: "/api/v1/files/raw/tok",
  downloadUrl: "/api/v1/files/raw/tok?download=1",
  expiresAt: "2030-01-01T00:00:00.000Z",
};
const file = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  botId: "bot-1",
  groupId: null,
  runId: "run-1",
  messageId: "m1",
  workItemId: null,
  name,
  description: null,
  mimeType: "text/markdown",
  size: 2048,
  version: 1,
  createdAt: "2026-11-28T10:00:00.000Z",
  typeClass: "document",
  previewKind: "markdown",
  linkOnly: false,
  sourcePath: `bots/bot-1/${name}`,
  origin: "auto",
  ...extra,
});

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot> | undefined;

async function render(path = "/app/files") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root = createRoot(container);
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/app/files" element={<FilesPage />} />
            <Route path="/app/files/:fileId" element={<FilesPage />} />
            <Route path="/app/:botId" element={<div data-testid="chat" />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  await act(flush);
  await act(flush);
}
const click = (element: Element | null | undefined) =>
  act(async () => {
    (element as HTMLElement).click();
    await flush();
  });
const rows = () => [...container.querySelectorAll("li button")].map((row) => row.textContent);
const change = (label: string, value: string) =>
  act(async () => {
    const field = container.querySelector<HTMLSelectElement | HTMLInputElement>(
      `[aria-label="${label}"]`,
    )!;
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!;
    setter.call(field, value);
    field.dispatchEvent(
      new Event(field.tagName === "SELECT" ? "change" : "input", { bubbles: true }),
    );
    await flush();
  });

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  for (const mock of Object.values(api)) mock.mockReset();
  api.list.mockResolvedValue({
    items: [
      file("f1", "REPORT.md"),
      file("f2", "episode.mp4", {
        typeClass: "video",
        previewKind: "video",
        size: 64 * 1024 * 1024,
        linkOnly: true,
      }),
    ],
    nextCursor: null,
  });
  api.get.mockResolvedValue({ file: file("f1", "REPORT.md"), links });
});
afterEach(async () => {
  await act(async () => root?.unmount());
  container.remove();
});

it("lists the library with the agent, size and age of each file", async () => {
  await render();
  expect(rows()).toEqual([
    "REPORT.mdWriter · 2.0 KB · just now",
    "episode.mp4Writer · 64.0 MB · just now",
  ]);
  expect(api.list).toHaveBeenCalledWith({ limit: 50 }, expect.anything());
});

it("opens a file in the sandboxed server preview, with download and a way back to its chat", async () => {
  await render();
  await click(container.querySelector("li button"));
  await act(flush);
  expect(api.get).toHaveBeenCalledWith({ fileId: "f1" }, expect.anything());
  const frame = container.querySelector("iframe")!;
  expect(frame.getAttribute("src")).toBe("/api/v1/files/view/tok");
  // Scripts may run inside the preview, but never with this page's origin.
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-downloads allow-popups");
  expect(frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
  expect(container.querySelector('a[aria-label="Download REPORT.md"]')?.getAttribute("href")).toBe(
    "/api/v1/files/raw/tok?download=1",
  );
  expect(container.querySelector('a[aria-label="Open the chat"]')?.getAttribute("href")).toBe(
    "/app/bot-1",
  );
  await click(container.querySelector('button[aria-label="Close preview"]'));
  expect(container.querySelector("iframe")).toBeNull();
});

it("filters by agent, type, date and name", async () => {
  await render();
  await change("Agent", "bot-2");
  expect(api.list).toHaveBeenLastCalledWith({ botId: "bot-2", limit: 50 }, expect.anything());
  await change("Type", "spreadsheet");
  expect(api.list).toHaveBeenLastCalledWith(
    { botId: "bot-2", typeClass: "spreadsheet", limit: 50 },
    expect.anything(),
  );
  await change("Date", "week");
  const last = api.list.mock.calls.at(-1)![0] as { from: string };
  expect(Date.now() - new Date(last.from).getTime()).toBeLessThan(7 * 86_400_000 + 1000);
  expect(Date.now() - new Date(last.from).getTime()).toBeGreaterThan(6 * 86_400_000 - 1000);
  await change("Search files by name", "logo");
  // The search waits a moment after the last key before it asks.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 330));
  });
  await act(flush);
  expect(api.list.mock.calls.at(-1)![0]).toMatchObject({ query: "logo", botId: "bot-2" });
});

it("says when nothing matches and when the library is empty", async () => {
  api.list.mockResolvedValue({ items: [], nextCursor: null });
  await render();
  expect(container.textContent).toContain("Nothing here yet");
  await change("Type", "video");
  expect(container.textContent).toContain("No files match.");
});

it("browses an agent's folder and the shared folder, read-only, and previews a file by a signed link", async () => {
  api.browse.mockImplementation(
    async ({ path, root: folderRoot }: { path: string; root: string }) =>
      path === ""
        ? {
            root: folderRoot,
            path: "",
            breadcrumb: [],
            truncated: false,
            entries: [
              {
                name: "out",
                path: "out",
                kind: "dir",
                size: 0,
                typeClass: "other",
                previewKind: "none",
                locked: false,
              },
              {
                name: ".env",
                path: ".env",
                kind: "file",
                size: 20,
                typeClass: "other",
                previewKind: "none",
                locked: true,
              },
            ],
          }
        : {
            root: folderRoot,
            path: "out",
            breadcrumb: [{ name: "out", path: "out" }],
            truncated: false,
            entries: [
              {
                name: "deck.pptx",
                path: "out/deck.pptx",
                kind: "file",
                size: 4096,
                typeClass: "presentation",
                previewKind: "office",
                locked: false,
              },
            ],
          },
  );
  api.pathLink.mockResolvedValue({ name: "deck.pptx", size: 4096, previewKind: "office", links });
  await render();
  await click(
    [...container.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent === "Folders"),
  );
  await act(flush);
  expect(api.browse).toHaveBeenLastCalledWith(
    { botId: "bot-1", root: "home", path: "" },
    expect.anything(),
  );
  expect(rows()).toEqual(["outFolder", ".envNot shown: looks like a credential"]);
  // A credential-looking file is listed but cannot be opened.
  const locked = [...container.querySelectorAll<HTMLButtonElement>("li button")][1]!;
  expect(locked.disabled).toBe(true);
  await click(container.querySelector("li button"));
  await act(flush);
  expect(api.browse).toHaveBeenLastCalledWith(
    { botId: "bot-1", root: "home", path: "out" },
    expect.anything(),
  );
  expect(container.querySelector('nav[aria-label="Folder path"]')?.textContent).toBe(
    "Agent's folderout",
  );
  await click(container.querySelector("li button"));
  await act(flush);
  expect(api.pathLink).toHaveBeenCalledWith(
    { botId: "bot-1", root: "home", path: "out/deck.pptx" },
    expect.anything(),
  );
  expect(container.querySelector("iframe")?.getAttribute("src")).toBe("/api/v1/files/view/tok");
  // No write action exists anywhere on the page.
  expect(container.querySelector('input[type="file"]')).toBeNull();
  expect(
    [...container.querySelectorAll("button")].some((button) =>
      /delete|upload|rename/i.test(button.textContent ?? ""),
    ),
  ).toBe(false);
  await change("Folder", "shared");
  expect(api.browse).toHaveBeenLastCalledWith(
    { botId: "bot-1", root: "shared", path: "" },
    expect.anything(),
  );
});

it("shows the server's reason when a file cannot be opened", async () => {
  api.get.mockRejectedValue(new Error("gone"));
  await render("/app/files/f1");
  await act(flush);
  await act(flush);
  expect(container.querySelector('[role="alert"]')?.textContent).toBeTruthy();
  expect(container.querySelector("iframe")).toBeNull();
});
