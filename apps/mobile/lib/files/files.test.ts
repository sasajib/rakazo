import { describe, expect, it, vi } from "vitest";

vi.mock("../api/api", () => ({ rpc: vi.fn() }));

import { absoluteFileUrl, isFileRouteUrl, opensServerPreview } from "./files";

describe("file links on the phone", () => {
  it("puts a relative link on the server the app talks to and keeps a full one", () => {
    expect(absoluteFileUrl("https://rakazo.example/", "/api/v1/files/view/tok")).toBe(
      "https://rakazo.example/api/v1/files/view/tok",
    );
    expect(
      absoluteFileUrl("https://rakazo.example", "https://files.example/api/v1/files/view/tok"),
    ).toBe("https://files.example/api/v1/files/view/tok");
  });

  it("lets the preview load only the signed file routes of its own server", () => {
    const first = "https://rakazo.example/api/v1/files/view/tok";
    expect(isFileRouteUrl("https://rakazo.example/api/v1/files/raw/tok", first)).toBe(true);
    expect(isFileRouteUrl("https://rakazo.example/api/v1/files/assets/pdf.min.mjs", first)).toBe(
      true,
    );
    expect(isFileRouteUrl("https://rakazo.example/app", first)).toBe(false);
    expect(isFileRouteUrl("https://rakazo.example/rpc/me", first)).toBe(false);
    expect(isFileRouteUrl("https://evil.example/api/v1/files/raw/tok", first)).toBe(false);
    expect(isFileRouteUrl("javascript:alert(1)", first)).toBe(false);
    expect(isFileRouteUrl("file:///data/data/app/secret", first)).toBe(false);
  });

  it("sends office files, spreadsheets and SVG to the server preview, and leaves the rest to the app", () => {
    expect(
      opensServerPreview(
        "Proposal.docx",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      ),
    ).toBe(true);
    expect(
      opensServerPreview(
        "budget.xlsx",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      ),
    ).toBe(true);
    expect(
      opensServerPreview(
        "deck.pptx",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      ),
    ).toBe(true);
    expect(opensServerPreview("data.csv", "text/csv")).toBe(true);
    expect(opensServerPreview("logo.svg", "image/svg+xml")).toBe(true);
    expect(opensServerPreview("REPORT.md", "text/markdown")).toBe(false);
    expect(opensServerPreview("doc.pdf", "application/pdf")).toBe(false);
    expect(opensServerPreview("bundle.zip", "application/zip")).toBe(false);
  });
});
