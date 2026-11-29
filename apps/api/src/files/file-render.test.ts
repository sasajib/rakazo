import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { parseRange, rawResponseHeaders } from "./file-http.js";
import {
  extractOfficeText,
  parseDelimited,
  parseXlsx,
  renderMarkdown,
  renderTable,
  viewDocument,
} from "./file-render.js";

const base = {
  rawUrl: "/api/v1/files/raw/tok",
  downloadUrl: "/api/v1/files/raw/tok?download=1",
  pdfScriptUrl: "/api/v1/files/assets/pdf.min.mjs",
  pdfWorkerUrl: "/api/v1/files/assets/pdf.worker.min.mjs",
  nonce: "n0nce",
};

describe("renderMarkdown", () => {
  it("renders the common shapes", () => {
    const html = renderMarkdown(
      "# Title\n\nSome **bold** and `code` and [a link](https://example.com).\n\n- one\n- [x] done\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n```js\nlet a = 1 < 2;\n```\n\n> quoted",
    );
    expect(html).toContain("<h1>Title</h1>");
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<code>code</code>");
    expect(html).toContain(
      '<a href="https://example.com" target="_blank" rel="noopener noreferrer">a link</a>',
    );
    expect(html).toContain("<li>one</li>");
    expect(html).toContain("<th>A</th>");
    expect(html).toContain("<td>2</td>");
    expect(html).toContain("let a = 1 &lt; 2;");
    expect(html).toContain("<blockquote>");
  });

  it("never passes HTML or a script link through", () => {
    const html = renderMarkdown(
      "<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n[x](javascript:alert(1)) [y](data:text/html,hi)\n\n`<b>`",
    );
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("data:text/html");
    expect(html).toContain("&lt;script&gt;");
  });
});

describe("tables", () => {
  it("parses quoted cells and caps rows", () => {
    expect(parseDelimited('a,b\n"x, y","he said ""hi"""\n', ",").rows).toEqual([
      ["a", "b"],
      ["x, y", 'he said "hi"'],
    ]);
    const big = parseDelimited(Array.from({ length: 900 }, (_v, i) => `${i},x`).join("\n"), ",");
    expect(big.rows).toHaveLength(500);
    expect(big.cut).toBe(true);
    expect(renderTable(big.rows, big.cut)).toContain("Only the first 500 rows");
  });

  it("escapes cells", () => {
    expect(renderTable([["<script>"], ["a&b"]], false)).toContain("&lt;script&gt;");
  });

  it("reads an xlsx workbook: shared strings, numbers, inline strings, gaps", () => {
    const xlsx = zipSync({
      "xl/workbook.xml": strToU8(
        '<workbook><sheets><sheet name="Budget &amp; Plan" sheetId="1"/></sheets></workbook>',
      ),
      "xl/sharedStrings.xml": strToU8(
        "<sst><si><t>Item</t></si><si><r><t>Co</t></r><r><t>st</t></r></si></sst>",
      ),
      "xl/worksheets/sheet1.xml": strToU8(
        '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>' +
          '<row r="2"><c r="A2" t="inlineStr"><is><t>Logo &lt;v2&gt;</t></is></c><c r="C2"><v>120.5</v></c></row></sheetData></worksheet>',
      ),
    });
    expect(parseXlsx(xlsx)).toEqual([
      {
        name: "Budget & Plan",
        cut: false,
        rows: [
          ["Item", "Cost"],
          ["Logo <v2>", "", "120.5"],
        ],
      },
    ]);
  });

  it("extracts the text of a docx and a pptx, and gives up on other bytes", () => {
    const docx = zipSync({
      "word/document.xml": strToU8(
        '<w:document><w:body><w:p><w:r><w:t>Hello</w:t></w:r><w:r><w:t xml:space="preserve"> world</w:t></w:r></w:p><w:p><w:r><w:t>Second &amp; last</w:t></w:r></w:p></w:body></w:document>',
      ),
    });
    expect(extractOfficeText(docx, "docx")).toBe("Hello world\nSecond & last");
    const pptx = zipSync({
      "ppt/slides/slide1.xml": strToU8("<p:sld><a:p><a:r><a:t>Pitch</a:t></a:r></a:p></p:sld>"),
    });
    expect(extractOfficeText(pptx, "pptx")).toBe("Slide 1\nPitch");
    expect(extractOfficeText(new Uint8Array([1, 2, 3]), "docx")).toBeUndefined();
  });
});

describe("viewDocument", () => {
  it("escapes the name and text of a file", () => {
    const html = viewDocument({
      ...base,
      name: '"><script>x</script>.txt',
      kind: "text",
      text: "</pre><script>alert(1)</script>",
    });
    expect(html).not.toContain("<script>alert(1)");
    expect(html).not.toContain("<script>x");
  });

  it("shows an HTML file only inside a sandboxed frame without same-origin", () => {
    const html = viewDocument({ ...base, name: "page.html", kind: "html" });
    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).not.toContain("allow-same-origin");
  });

  it("draws an SVG as an image, where it can run nothing", () => {
    const html = viewDocument({ ...base, name: "logo.svg", kind: "svg" });
    expect(html).toContain('<img class="fit" src="/api/v1/files/raw/tok"');
  });

  it("uses pdf.js with the page's nonce for a PDF and for a converted office file", () => {
    expect(viewDocument({ ...base, name: "a.pdf", kind: "pdf" })).toContain(
      '<script type="module" nonce="n0nce">',
    );
    const office = viewDocument({
      ...base,
      name: "a.docx",
      kind: "office",
      pdfUrl: "/api/v1/files/pdf/tok",
    });
    expect(office).toContain("/api/v1/files/pdf/tok");
    const fallback = viewDocument({ ...base, name: "a.docx", kind: "office", text: "Hello" });
    expect(fallback).toContain("This shows the text only");
    expect(fallback).not.toContain("<script");
  });

  it("offers a download when there is no preview", () => {
    const html = viewDocument({ ...base, name: "a.zip", kind: "none" });
    expect(html).toContain("There is no preview");
    expect(html).toContain('href="/api/v1/files/raw/tok?download=1"');
  });
});

describe("what a file is sent as", () => {
  it("sandboxes HTML with scripts on and the network closed, never same-origin", () => {
    const headers = rawResponseHeaders("page.html", "text/html", false);
    expect(headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(headers["content-security-policy"]).toMatch(
      /^sandbox allow-scripts; default-src 'none'/,
    );
    expect(headers["content-security-policy"]).not.toContain("allow-same-origin");
  });

  it("serves SVG as an image with scripts off", () => {
    const headers = rawResponseHeaders("logo.svg", "image/svg+xml", false);
    expect(headers["content-type"]).toBe("image/svg+xml");
    expect(headers["content-security-policy"]).toMatch(/^sandbox; default-src 'none'/);
    expect(headers["content-security-policy"]).not.toContain("allow-scripts");
  });

  it("sends text kinds as plain text and unknown kinds as a download", () => {
    expect(rawResponseHeaders("a.md", "text/markdown", false)["content-type"]).toBe(
      "text/plain; charset=utf-8",
    );
    expect(rawResponseHeaders("a.js", "text/javascript", false)["content-type"]).toBe(
      "text/plain; charset=utf-8",
    );
    const unknown = rawResponseHeaders("a.bin", "application/octet-stream", false);
    expect(unknown["content-type"]).toBe("application/octet-stream");
    expect(unknown["content-disposition"]).toMatch(/^attachment/);
  });

  it("a download is never a type a browser renders", () => {
    for (const [name, type] of [
      ["a.html", "text/html"],
      ["a.svg", "image/svg+xml"],
      ["a.pdf", "application/pdf"],
    ]) {
      const headers = rawResponseHeaders(name!, type!, true);
      expect(headers["content-type"]).toBe("application/octet-stream");
      expect(headers["content-disposition"]).toMatch(/^attachment/);
    }
  });

  it("keeps a hostile name out of the header", () => {
    const value = rawResponseHeaders('a"\r\nx: y.pdf', "application/pdf", true)[
      "content-disposition"
    ];
    expect(value).not.toMatch(/[\r\n]/);
    expect(value.match(/"/g)).toHaveLength(2);
  });

  it("parses byte ranges", () => {
    expect(parseRange(undefined, 100)).toBeUndefined();
    expect(parseRange("bytes=0-9", 100)).toEqual({ start: 0, end: 9 });
    expect(parseRange("bytes=90-", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=-10", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=50-500", 100)).toEqual({ start: 50, end: 99 });
    expect(parseRange("bytes=100-", 100)).toBeNull();
    expect(parseRange("lines=1-2", 100)).toBeNull();
  });
});
