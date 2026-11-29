/**
 * Fork (FORK.md 1.47): the server preview. Everything a file contains is escaped into text or
 * drawn by an element that runs nothing (img, video, audio, canvas); the one exception, an HTML
 * file, is shown in a nested frame whose own response sandboxes it (see file-http.ts).
 */
import type { FilePreviewKind } from "@rakazo/contracts";
import { unzipSync } from "fflate";

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** A link target a rendered document may carry: web and mail only, never script or data. */
function safeHref(href: string): string | undefined {
  const value = href.trim();
  return /^(https?:\/\/|mailto:)/i.test(value) ? escapeHtml(value) : undefined;
}

function inline(source: string): string {
  const codes: string[] = [];
  // U+E000 marks where a code span goes back in; the source's own are dropped first.
  let text = source.replaceAll("\uE000", "").replace(/`([^`\n]+)`/g, (_m, code: string) => {
    codes.push(`<code>${escapeHtml(code)}</code>`);
    return `\uE000${codes.length - 1}\uE000`;
  });
  text = escapeHtml(text);
  text = text.replace(
    /!\[([^\]]*)\]\(([^)\s]+)\)/g,
    (_m, alt: string) => `<em>[image: ${alt}]</em>`,
  );
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, href: string) => {
    const safe = safeHref(href.replace(/&amp;/g, "&"));
    return safe
      ? `<a href="${safe}" target="_blank" rel="noopener noreferrer">${label}</a>`
      : label;
  });
  text = text.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,;:!?]|$)/g, "$1<em>$2</em>");
  text = text.replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,;:!?]|$)/g, "$1<em>$2</em>");
  text = text.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
  return text.replace(/\uE000(\d+)\uE000/g, (_m, index: string) => codes[Number(index)] ?? "");
}

function tableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

/** Markdown as HTML. Raw HTML in the source is shown as text, never passed through. */
export function renderMarkdown(source: string): string {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length) out.push(`<p>${inline(paragraph.join("\n")).replace(/\n/g, "<br>")}</p>`);
    paragraph = [];
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const fence = /^\s*(```|~~~)/.exec(line);
    if (fence) {
      flush();
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? "").trimStart().startsWith(fence[1] ?? "```")) {
        body.push(lines[i] ?? "");
        i += 1;
      }
      out.push(`<pre><code>${escapeHtml(body.join("\n"))}</code></pre>`);
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      const level = heading[1]?.length ?? 1;
      out.push(`<h${level}>${inline(heading[2] ?? "")}</h${level}>`);
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush();
      out.push("<hr>");
      continue;
    }
    if (
      line.includes("|") &&
      /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[i + 1] ?? "")
    ) {
      flush();
      const head = tableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && (lines[i] ?? "").includes("|") && (lines[i] ?? "").trim()) {
        rows.push(tableRow(lines[i] ?? ""));
        i += 1;
      }
      i -= 1;
      out.push(
        `<div class="scroll"><table><thead><tr>${head.map((cell) => `<th>${inline(cell)}</th>`).join("")}</tr></thead><tbody>${rows
          .map((row) => `<tr>${row.map((cell) => `<td>${inline(cell)}</td>`).join("")}</tr>`)
          .join("")}</tbody></table></div>`,
      );
      continue;
    }
    if (/^\s*>/.test(line)) {
      flush();
      const body: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i] ?? "")) {
        body.push((lines[i] ?? "").replace(/^\s*>\s?/, ""));
        i += 1;
      }
      i -= 1;
      out.push(`<blockquote>${renderMarkdown(body.join("\n"))}</blockquote>`);
      continue;
    }
    const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (item) {
      flush();
      const ordered = /\d/.test(item[2] ?? "");
      const items: string[] = [];
      while (i < lines.length) {
        const next = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(lines[i] ?? "");
        if (next) {
          const task = /^\[([ xX])\]\s+(.*)$/.exec(next[3] ?? "");
          items.push(
            task
              ? `${task[1] === " " ? "&#9744;" : "&#9745;"} ${inline(task[2] ?? "")}`
              : inline(next[3] ?? ""),
          );
        } else if ((lines[i] ?? "").trim() && /^\s{2,}/.test(lines[i] ?? "") && items.length) {
          items[items.length - 1] += `<br>${inline((lines[i] ?? "").trim())}`;
        } else break;
        i += 1;
      }
      i -= 1;
      const tag = ordered ? "ol" : "ul";
      out.push(`<${tag}>${items.map((entry) => `<li>${entry}</li>`).join("")}</${tag}>`);
      continue;
    }
    paragraph.push(line);
  }
  flush();
  return out.join("\n");
}

export const TABLE_MAX_ROWS = 500;
export const TABLE_MAX_COLUMNS = 60;

/** RFC 4180 rows, cut at the row and column caps. */
export function parseDelimited(
  source: string,
  delimiter: string,
): { rows: string[][]; cut: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let cut = false;
  const text = source.replace(/^\uFEFF/, "");
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (char === '"') quoted = false;
      else cell += char;
      continue;
    }
    if (char === '"' && cell === "") quoted = true;
    else if (char === delimiter) {
      row.push(cell);
      cell = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[i + 1] === "\n") i += 1;
      row.push(cell);
      cell = "";
      rows.push(row);
      row = [];
      if (rows.length >= TABLE_MAX_ROWS) {
        cut = i + 1 < text.length;
        break;
      }
    } else cell += char;
  }
  if (!cut && (cell !== "" || row.length)) {
    row.push(cell);
    rows.push(row);
  }
  return { rows, cut };
}

export function renderTable(rows: string[][], cut: boolean, title?: string): string {
  if (rows.length === 0) return '<p class="note">This sheet is empty.</p>';
  const width = Math.min(TABLE_MAX_COLUMNS, Math.max(...rows.map((row) => row.length)));
  const cells = (row: string[], tag: string) =>
    Array.from(
      { length: width },
      (_v, index) => `<${tag}>${escapeHtml(row[index] ?? "")}</${tag}>`,
    ).join("");
  const [head, ...body] = rows;
  return [
    title ? `<h3>${escapeHtml(title)}</h3>` : "",
    `<div class="scroll"><table class="grid"><thead><tr>${cells(head ?? [], "th")}</tr></thead>`,
    `<tbody>${body.map((row) => `<tr>${cells(row, "td")}</tr>`).join("")}</tbody></table></div>`,
    cut
      ? `<p class="note">Only the first ${TABLE_MAX_ROWS} rows are shown. Download the file for all of it.</p>`
      : "",
  ].join("");
}

const ZIP_ENTRY_MAX = 40 * 1024 * 1024;

function unzip(bytes: Uint8Array, wanted: (name: string) => boolean): Record<string, Uint8Array> {
  return unzipSync(bytes, {
    filter: (file) => wanted(file.name) && file.originalSize <= ZIP_ENTRY_MAX,
  });
}

const decode = (bytes: Uint8Array | undefined) => (bytes ? new TextDecoder().decode(bytes) : "");

function xmlText(value: string): string {
  return value
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, code: string) =>
      String.fromCodePoint(Number.parseInt(code, 16)),
    )
    .replace(/&amp;/g, "&");
}

function columnIndex(reference: string): number {
  let index = 0;
  for (const char of reference.replace(/\d+/g, "")) index = index * 26 + (char.charCodeAt(0) - 64);
  return index - 1;
}

/** The sheets of an .xlsx workbook as rows of text, cut at the caps. Formulas show their value. */
export function parseXlsx(
  bytes: Uint8Array,
): Array<{ name: string; rows: string[][]; cut: boolean }> {
  const files = unzip(bytes, (name) =>
    /^xl\/(workbook\.xml|sharedStrings\.xml|worksheets\/sheet\d+\.xml)$/.test(name),
  );
  const shared = [...decode(files["xl/sharedStrings.xml"]).matchAll(/<si>([\s\S]*?)<\/si>/g)].map(
    (match) =>
      [...(match[1] ?? "").matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)]
        .map((t) => xmlText(t[1] ?? ""))
        .join(""),
  );
  const names = [
    ...decode(files["xl/workbook.xml"]).matchAll(/<sheet\b[^>]*\bname="([^"]*)"/g),
  ].map((match) => xmlText(match[1] ?? ""));
  const sheetFiles = Object.keys(files)
    .filter((name) => name.startsWith("xl/worksheets/"))
    .sort((a, b) => Number(/\d+/.exec(a)?.[0]) - Number(/\d+/.exec(b)?.[0]));
  return sheetFiles.slice(0, 20).map((file, index) => {
    const rows: string[][] = [];
    let cut = false;
    for (const rowMatch of decode(files[file]).matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      if (rows.length >= TABLE_MAX_ROWS) {
        cut = true;
        break;
      }
      const row: string[] = [];
      for (const cell of (rowMatch[1] ?? "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attributes = cell[1] ?? "";
        const body = cell[2] ?? "";
        const reference = /\br="([A-Z]+)\d+"/.exec(attributes)?.[1];
        const column = reference ? columnIndex(reference) : row.length;
        if (column >= TABLE_MAX_COLUMNS) continue;
        const type = /\bt="([^"]+)"/.exec(attributes)?.[1];
        const value = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? "";
        const textValue =
          type === "s"
            ? (shared[Number(value)] ?? "")
            : type === "inlineStr"
              ? [...body.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)]
                  .map((t) => xmlText(t[1] ?? ""))
                  .join("")
              : xmlText(value);
        while (row.length < column) row.push("");
        row[column] = textValue;
      }
      rows.push(row);
    }
    return { name: names[index] ?? `Sheet ${index + 1}`, rows, cut };
  });
}

/**
 * The words of an Office or OpenDocument file, paragraph by paragraph, with no layout. The
 * fallback preview when no converter is configured; undefined when the file is not one it reads.
 */
export function extractOfficeText(bytes: Uint8Array, extension: string): string | undefined {
  try {
    if (extension === "docx") {
      const xml = decode(unzip(bytes, (name) => name === "word/document.xml")["word/document.xml"]);
      if (!xml) return undefined;
      return [...xml.matchAll(/<w:p\b[\s\S]*?<\/w:p>/g)]
        .map((p) =>
          [...p[0].matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:tab\/>|<w:br\/>/g)]
            .map((t) => (t[1] === undefined ? " " : xmlText(t[1])))
            .join(""),
        )
        .join("\n");
    }
    if (extension === "pptx") {
      const files = unzip(bytes, (name) => /^ppt\/slides\/slide\d+\.xml$/.test(name));
      const slides = Object.keys(files).sort(
        (a, b) => Number(/\d+/.exec(a)?.[0]) - Number(/\d+/.exec(b)?.[0]),
      );
      if (!slides.length) return undefined;
      return slides
        .map(
          (name, index) =>
            `Slide ${index + 1}\n${[...decode(files[name]).matchAll(/<a:p\b[\s\S]*?<\/a:p>/g)]
              .map((p) =>
                [...p[0].matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)]
                  .map((t) => xmlText(t[1] ?? ""))
                  .join(""),
              )
              .filter(Boolean)
              .join("\n")}`,
        )
        .join("\n\n");
    }
    if (extension === "odt" || extension === "odp" || extension === "ods") {
      const xml = decode(unzip(bytes, (name) => name === "content.xml")["content.xml"]);
      if (!xml) return undefined;
      return [...xml.matchAll(/<text:(?:p|h)\b[^>]*>([\s\S]*?)<\/text:(?:p|h)>/g)]
        .map((p) => xmlText(p[1] ?? ""))
        .join("\n");
    }
    if (extension === "xlsx") {
      return parseXlsx(bytes)
        .map((sheet) => `${sheet.name}\n${sheet.rows.map((row) => row.join("\t")).join("\n")}`)
        .join("\n\n");
    }
  } catch {
    return undefined;
  }
  return undefined;
}

const STYLE = `
:root{color-scheme:light dark;--fg:#1c1c1e;--muted:#6b6b70;--bg:#fff;--line:#e2e2e6;--soft:#f5f5f7}
@media (prefers-color-scheme:dark){:root{--fg:#f2f2f4;--muted:#a0a0a8;--bg:#121214;--line:#2c2c31;--soft:#1c1c20}}
*{box-sizing:border-box}html,body{margin:0;height:100%}
body{background:var(--bg);color:var(--fg);font:16px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;-webkit-text-size-adjust:100%}
main{max-width:860px;margin:0 auto;padding:20px 16px 48px;overflow-wrap:anywhere}
main.wide{max-width:none}main.fill{padding:0;height:100%;max-width:none}
h1,h2,h3{line-height:1.25;margin:1.4em 0 .5em}h1{font-size:1.6em}h2{font-size:1.3em}h3{font-size:1.1em}
pre{background:var(--soft);border:1px solid var(--line);border-radius:8px;padding:12px;overflow:auto;font:13px/1.5 ui-monospace,Menlo,Consolas,monospace;white-space:pre-wrap;word-break:break-word}
pre.plain{border:0;background:none;padding:0}
code{font:.9em ui-monospace,Menlo,Consolas,monospace;background:var(--soft);padding:.1em .3em;border-radius:4px}pre code{background:none;padding:0}
blockquote{margin:1em 0;padding:.1em 1em;border-left:3px solid var(--line);color:var(--muted)}
a{color:#2f6fed}hr{border:0;border-top:1px solid var(--line);margin:2em 0}
.scroll{overflow:auto;max-width:100%}table{border-collapse:collapse;font-size:14px}
th,td{border:1px solid var(--line);padding:6px 10px;text-align:left;vertical-align:top}th{background:var(--soft);position:sticky;top:0}
table.grid td,table.grid th{white-space:pre-wrap;min-width:60px;max-width:360px}
.note{color:var(--muted);font-size:14px}.center{min-height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;padding:24px;text-align:center}
.btn{display:inline-block;padding:10px 18px;border-radius:10px;background:#2f6fed;color:#fff;text-decoration:none;font-weight:600}
img.fit,video.fit{max-width:100%;max-height:100vh;display:block;margin:0 auto}audio{width:min(560px,92vw)}
iframe.fill{border:0;width:100%;height:100%;display:block;background:#fff}
canvas.page{display:block;margin:0 auto 12px;max-width:100%;height:auto;box-shadow:0 1px 4px rgba(0,0,0,.25);background:#fff}
#pages{padding:12px 8px}
`;

export interface ViewInput {
  name: string;
  kind: FilePreviewKind;
  /** Signed URLs, already HTML-safe to the extent a URL is; they are escaped again here. */
  rawUrl: string;
  downloadUrl: string;
  /** The converted PDF of an office file, when a converter is configured. */
  pdfUrl?: string;
  /** pdf.js and its worker, same for every caller. */
  pdfScriptUrl: string;
  pdfWorkerUrl: string;
  nonce: string;
  /** Text content for the kinds rendered on the server. */
  text?: string;
  bytes?: Uint8Array;
  /** Why there is no rendered preview, in the reader's words. */
  notice?: string;
  textCut?: boolean;
}

function pdfViewer(url: string, input: ViewInput): string {
  const config = JSON.stringify({
    url,
    script: input.pdfScriptUrl,
    worker: input.pdfWorkerUrl,
  }).replace(/</g, "\\u003c");
  return `<div id="pages"><p class="note center" id="status">Loading…</p></div>
<script type="module" nonce="${input.nonce}">
const cfg=${config};const host=document.getElementById("pages");const status=document.getElementById("status");
try{
  const pdfjs=await import(cfg.script);pdfjs.GlobalWorkerOptions.workerSrc=cfg.worker;
  const data=new Uint8Array(await (await fetch(cfg.url)).arrayBuffer());
  const doc=await pdfjs.getDocument({data,isEvalSupported:false,enableXfa:false}).promise;
  status.remove();const width=Math.min(host.clientWidth-16,1100);const ratio=Math.min(window.devicePixelRatio||1,2);
  const draw=async(n,canvas)=>{const page=await doc.getPage(n);const base=page.getViewport({scale:1});
    const viewport=page.getViewport({scale:(width/base.width)*ratio});canvas.width=viewport.width;canvas.height=viewport.height;
    canvas.style.width=(viewport.width/ratio)+"px";await page.render({canvasContext:canvas.getContext("2d"),viewport}).promise;};
  const seen=new IntersectionObserver((entries)=>{for(const e of entries){if(e.isIntersecting){seen.unobserve(e.target);draw(Number(e.target.dataset.n),e.target);}}},{rootMargin:"800px"});
  const first=await doc.getPage(1);const fv=first.getViewport({scale:1});
  for(let n=1;n<=doc.numPages;n++){const c=document.createElement("canvas");c.className="page";c.dataset.n=String(n);
    c.width=width;c.height=Math.round(width*fv.height/fv.width);c.style.width=width+"px";host.appendChild(c);seen.observe(c);}
}catch(error){status.textContent="This PDF could not be shown here. Use Download.";console.error(error);}
</script>`;
}

/** The whole preview document for one file. */
export function viewDocument(input: ViewInput): string {
  const raw = escapeHtml(input.rawUrl);
  const download = `<a class="btn" href="${escapeHtml(input.downloadUrl)}" download>Download</a>`;
  let main = "";
  let mainClass = "";
  const cutNote = input.textCut
    ? '<p class="note">This is the start of the file. Download it for all of it.</p>'
    : "";
  if (input.notice) {
    main = `<div class="center"><p>${escapeHtml(input.notice)}</p>${download}</div>`;
    mainClass = "fill";
  } else {
    switch (input.kind) {
      case "markdown":
        main = renderMarkdown(input.text ?? "") + cutNote;
        break;
      case "text":
        main = `<pre class="plain">${escapeHtml(input.text ?? "")}</pre>${cutNote}`;
        mainClass = "wide";
        break;
      case "table": {
        mainClass = "wide";
        if (input.bytes) {
          main =
            parseXlsx(input.bytes)
              .map((sheet) => renderTable(sheet.rows, sheet.cut, sheet.name))
              .join("") || '<p class="note">This workbook has no sheets.</p>';
        } else {
          const parsed = parseDelimited(
            input.text ?? "",
            input.name.toLowerCase().endsWith(".tsv") ? "\t" : ",",
          );
          main = renderTable(parsed.rows, parsed.cut || Boolean(input.textCut));
        }
        break;
      }
      case "office":
        if (input.pdfUrl) {
          main = pdfViewer(input.pdfUrl, input);
          mainClass = "wide";
        } else {
          main = `<p class="note">This shows the text only. Download the file to see its layout.</p><pre class="plain">${escapeHtml(input.text ?? "")}</pre>`;
        }
        break;
      case "pdf":
        main = pdfViewer(input.rawUrl, input);
        mainClass = "wide";
        break;
      case "html":
        main = `<iframe class="fill" sandbox="allow-scripts" referrerpolicy="no-referrer" src="${raw}" title="${escapeHtml(input.name)}"></iframe>`;
        mainClass = "fill";
        break;
      case "svg":
      case "image":
        main = `<div class="center"><img class="fit" src="${raw}" alt="${escapeHtml(input.name)}"></div>`;
        mainClass = "fill";
        break;
      case "video":
        main = `<div class="center"><video class="fit" controls playsinline preload="metadata" src="${raw}"></video></div>`;
        mainClass = "fill";
        break;
      case "audio":
        main = `<div class="center"><p>${escapeHtml(input.name)}</p><audio controls preload="metadata" src="${raw}"></audio></div>`;
        mainClass = "fill";
        break;
      default:
        main = `<div class="center"><p>There is no preview for this kind of file.</p>${download}</div>`;
        mainClass = "fill";
    }
  }
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><title>${escapeHtml(input.name)}</title><style>${STYLE}</style></head><body><main class="${mainClass}">${main}</main></body></html>`;
}
