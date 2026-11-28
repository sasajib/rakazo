// @vitest-environment jsdom

import { flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ status: vi.fn(), notes: vi.fn(), search: vi.fn() }));
vi.mock("../../lib/query/rpc", () => {
  const client = { knowledgeVault: api };
  return {
    rpc: client,
    rpcForSpace: () => client,
    createSpaceRpc: () => client,
    selectedSpaceId: () => null,
  };
});
vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray, ...values: unknown[]) => String.raw(parts, ...values);
  return { useLingui: () => ({ t }), Trans: ({ children }: { children: ReactNode }) => children };
});

import { KnowledgeVaultSection } from "./KnowledgeVaultSection";

const status = (extra: Record<string, unknown> = {}) => ({
  enabled: true,
  write: true,
  indexing: true,
  intervalMs: 60_000,
  notes: 2,
  chunks: 5,
  missingEmbeddings: 0,
  errors: 1,
  lastPassAt: "2026-11-28T07:00:00.000Z",
  lastPassMs: 120,
  lastError: null,
  ...extra,
});
const note = (path: string, extra: Record<string, unknown> = {}) => ({
  path,
  title: path,
  tags: [],
  links: 2,
  chunks: 3,
  missingEmbeddings: 0,
  error: null,
  size: 10,
  mtime: "2026-11-28T07:00:00.000Z",
  indexedAt: "2026-11-28T07:00:00.000Z",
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
        <KnowledgeVaultSection />
      </QueryClientProvider>,
    ),
  );
  await act(flush);
  await act(flush);
  return { host, close: () => act(() => root.unmount()) };
}

afterEach(() => {
  api.status.mockReset();
  api.notes.mockReset();
  api.search.mockReset();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

// Fork (1.44): the owner's read-only view of the knowledge vault index.
it("lists indexed notes with their errors and the last index pass", async () => {
  api.status.mockResolvedValue(status());
  api.notes.mockResolvedValue({
    notes: [
      note("concepts/a.md"),
      note("bad.md", { error: "The note is not UTF-8 text.", chunks: 0 }),
    ],
  });
  const view = await mount();
  expect(view.host.querySelector('[data-testid="knowledge-vault-status"]')?.textContent).toContain(
    "2 notes, 5 sections indexed",
  );
  const list = view.host.querySelector('[data-testid="knowledge-vault-notes"]')!;
  expect(list.textContent).toContain("concepts/a.md");
  expect(list.textContent).toContain("The note is not UTF-8 text.");
  await view.close();
});

it("shows nothing for a Space without a vault", async () => {
  api.status.mockResolvedValue(status({ enabled: false }));
  const view = await mount();
  expect(view.host.querySelector('[data-testid="knowledge-vault-section"]')).toBeNull();
  expect(api.notes).not.toHaveBeenCalled();
  await view.close();
});

it("runs the agents' search and shows path, heading and excerpt", async () => {
  api.status.mockResolvedValue(status({ lastError: "The vault folder cannot be read: ENOENT" }));
  api.notes.mockResolvedValue({ notes: [] });
  api.search.mockResolvedValue({
    method: "meaning+words",
    ms: 80,
    results: [
      {
        path: "concepts/bee.md",
        title: "Bee",
        heading: "Ports",
        excerpt: "Port 9119",
        score: 0.61,
        similarity: 0.61,
        match: "meaning",
      },
    ],
  });
  const view = await mount();
  expect(view.host.textContent).toContain("The vault folder cannot be read: ENOENT");
  const input = view.host.querySelector<HTMLInputElement>(
    'input[aria-label="Search the vault as an agent does"]',
  )!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, "which port");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    view.host
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await act(flush);
  expect(api.search).toHaveBeenCalledWith({ query: "which port", limit: 8 });
  const results = view.host.querySelector('[data-testid="knowledge-vault-results"]')!;
  expect(results.textContent).toContain("concepts/bee.md");
  expect(results.textContent).toContain("Ports");
  expect(results.textContent).toContain("Port 9119");
  await view.close();
});
