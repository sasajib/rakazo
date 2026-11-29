// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AppRailLayout } from "./app-rail";

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.reduce((text, part, index) => text + part + (values[index] ?? ""), ""),
  }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

async function render(path: string, enabled: boolean, board = true) {
  await act(async () =>
    root.render(
      <MemoryRouter key={path} initialEntries={[path]}>
        <Routes>
          <Route element={<AppRailLayout enabled={enabled} board={board} />}>
            <Route path="/app" element={<p>chats</p>} />
            <Route path="/app/board" element={<p>board</p>} />
            <Route path="/app/files" element={<p>files</p>} />
            <Route path="/app/files/:fileId" element={<p>one file</p>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    ),
  );
}

function current() {
  return host
    .querySelector('[data-testid="app-rail"] [aria-current="page"]')
    ?.getAttribute("aria-label");
}

it("marks the section on screen", async () => {
  await render("/app", true);
  expect(host.textContent).toContain("chats");
  expect(current()).toBe("Chats");
  await render("/app/board", true);
  expect(host.textContent).toContain("board");
  expect(current()).toBe("Board");
  await render("/app/board/", true);
  expect(current()).toBe("Board");
});

it("leaves the page alone when the board is off", async () => {
  await render("/app", false);
  expect(host.textContent).toContain("chats");
  expect(host.querySelector('[data-testid="app-rail"]')).toBeNull();
});

// Fork (FORK.md 1.47): Files is a section in the main navigation, with or without the Board.
it("lists Files as a section and marks it while a file is open", async () => {
  await render("/app/files", true);
  expect(host.textContent).toContain("files");
  expect(current()).toBe("Files");
  await render("/app/files/abc", true);
  expect(current()).toBe("Files");
  await render("/app", true, false);
  const labels = [...host.querySelectorAll('[data-testid="app-rail"] a')].map((link) =>
    link.getAttribute("aria-label"),
  );
  // Work (FORK.md 1.45) is the third link; it opens outside the rail's frame and is never marked.
  expect(labels).toEqual(["Chats", "Files", "Work"]);
  expect(current()).toBe("Chats");
});
