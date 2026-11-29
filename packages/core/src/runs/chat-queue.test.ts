import { describe, expect, it } from "vitest";
import {
  changesChatQueue,
  chatQueuePromptLines,
  compareChatQueueOrder,
  concatenatedMerge,
  mergedReplyQuote,
  mergeKeepsLiterals,
  parseMergedBrief,
  parseQueueItemId,
  QUEUE_NOTE_MARK,
  queueBriefText,
  queueEditedPrompt,
  queueItemId,
  queueLiterals,
  queueMergedPrompt,
  queueMergeInput,
  queueOrderKey,
  reorderedQueue,
} from "./chat-queue.js";

const at = (ms: number) => new Date(1_800_000_000_000 + ms);

describe("chat queue item ids", () => {
  it("round-trips a task and an addition and refuses anything else", () => {
    expect(parseQueueItemId(queueItemId({ kind: "task", id: "run_1" }))).toEqual({
      kind: "task",
      id: "run_1",
    });
    expect(parseQueueItemId("addition:abc")).toEqual({ kind: "addition", id: "abc" });
    for (const bad of ["", "task:", "run:abc", "task:a b", "task:a;drop", "abc"])
      expect(parseQueueItemId(bad)).toBeUndefined();
  });
});

describe("the waiting line's order", () => {
  it("puts tasks the person arranged before tasks nobody moved, which go by time", () => {
    const rows = [
      { id: "c", queueOrder: null, createdAt: at(3) },
      { id: "a", queueOrder: 2, createdAt: at(9) },
      { id: "b", queueOrder: 1, createdAt: at(8) },
      { id: "d", queueOrder: null, createdAt: at(1) },
    ];
    expect([...rows].sort(compareChatQueueOrder).map((row) => row.id)).toEqual([
      "b",
      "a",
      "d",
      "c",
    ]);
    expect(queueOrderKey({ queueOrder: null, createdAt: at(5) })).toBe(at(5).getTime());
  });

  it("breaks a tie of the same instant by id, so two workers agree", () => {
    const rows = [
      { id: "z", createdAt: at(1) },
      { id: "a", createdAt: at(1) },
    ];
    expect([...rows].sort(compareChatQueueOrder).map((row) => row.id)).toEqual(["a", "z"]);
  });

  it("moves an item before another, to the end, or to the front when the target has started", () => {
    expect(reorderedQueue(["a", "b", "c"], "c", "a")).toEqual(["c", "a", "b"]);
    expect(reorderedQueue(["a", "b", "c"], "a", null)).toEqual(["b", "c", "a"]);
    expect(reorderedQueue(["a", "b", "c"], "a", "c")).toEqual(["b", "a", "c"]);
    // `gone` started between the list and the call: the item becomes the next one.
    expect(reorderedQueue(["a", "b", "c"], "c", "gone")).toEqual(["c", "a", "b"]);
  });
});

describe("an edited or merged brief", () => {
  it("replaces the person's words and keeps what the send added after them", () => {
    const prompt = "write the memo\n\nAttached files: notes.pdf";
    const edited = queueEditedPrompt({
      prompt,
      original: "write the memo",
      text: " write the summary ",
    });
    expect(edited.startsWith("write the summary\n\nAttached files: notes.pdf")).toBe(true);
    expect(edited).toContain(QUEUE_NOTE_MARK);
    expect(queueBriefText(edited)).toBe("write the summary\n\nAttached files: notes.pdf");
    // Edited twice: one note, the newest text, the attachment line still there.
    const again = queueEditedPrompt({ prompt: edited, original: "write the memo", text: "v3" });
    expect(again.split(QUEUE_NOTE_MARK)).toHaveLength(2);
    expect(queueBriefText(again)).toBe("v3");
  });

  it("uses the new text alone when the stored prompt is not the message's text", () => {
    expect(
      queueBriefText(
        queueEditedPrompt({ prompt: "something else", original: "hello", text: "new" }),
      ),
    ).toBe("new");
  });

  it("the first line of a merged prompt is still the title line", () => {
    const merged = queueMergedPrompt("Do both\n1. a\n2. b", 2);
    expect(merged.split("\n")[0]).toBe("Do both");
    expect(merged).toContain("merged 2 queued requests");
    expect(queueBriefText(merged)).toBe("Do both\n1. a\n2. b");
  });
});

describe("merging requests", () => {
  it("the safe merge is every request, in order, untouched", () => {
    expect(concatenatedMerge(["first thing", "  second thing  "])).toBe(
      "1. first thing\n\n2. second thing",
    );
    expect(concatenatedMerge(["only"])).toBe("only");
  });

  it("finds the literals a brief must keep", () => {
    const literals = queueLiterals(
      'Send 3 slides to amina@example.org by 2026-12-04, see https://example.org/a?b=1 and ~/docs/q4/plan.md, title "Year in review".',
    );
    for (const expected of [
      "3",
      "amina@example.org",
      "2026-12-04",
      "https://example.org/a?b=1",
      "~/docs/q4/plan.md",
      "Year in review",
    ])
      expect(literals).toContain(expected);
  });

  it("refuses a brief that lost a number, a link or a quoted text, or that is far off in size", () => {
    const sources = [
      "Write 5 headlines for https://example.org/launch",
      'Call the file "final.md"',
    ];
    const good =
      'One task: 1. write 5 headlines for https://example.org/launch 2. name the file "final.md"';
    expect(parseMergedBrief(good, sources)).toBe(good);
    expect(parseMergedBrief(`\`\`\`\n${good}\n\`\`\``, sources)).toBe(good);
    expect(mergeKeepsLiterals(sources, good)).toBe(true);
    expect(parseMergedBrief(good.replace("5", "several"), sources)).toBeUndefined();
    expect(
      parseMergedBrief(good.replace("https://example.org/launch", "the page"), sources),
    ).toBeUndefined();
    expect(parseMergedBrief(good.replace('"final.md"', "something"), sources)).toBeUndefined();
    expect(parseMergedBrief("", sources)).toBeUndefined();
    expect(parseMergedBrief("ok", sources)).toBeUndefined();
    expect(parseMergedBrief(`${good} ${"and more ".repeat(200)}`, sources)).toBeUndefined();
  });

  it("gives the model the requests as numbered data, bounded", () => {
    const input = JSON.parse(queueMergeInput(["a", "b".repeat(50_000)], 2_000)) as {
      requests: Array<{ n: number; text: string }>;
    };
    expect(input.requests.map((request) => request.n)).toEqual([1, 2]);
    expect(input.requests[1]!.text.length).toBeLessThanOrEqual(1_001);
  });

  it("quotes every source message within the reply-quote limit", () => {
    const quote = mergedReplyQuote(["first request", "second\nrequest", "x".repeat(5_000)]);
    expect(quote.split("\n")).toHaveLength(3);
    expect(quote).toContain("1. first request");
    expect(quote).toContain("2. second request");
    expect(quote.length).toBeLessThanOrEqual(1_900);
  });
});

describe("what a run is told about the queue", () => {
  it("lists what waits with the order, marks changed wording, and names what was removed", () => {
    const lines = chatQueuePromptLines({
      waiting: [{ title: "write the poem" }, { title: "merged brief", changed: "merged" }],
      removed: ["translate the page"],
    });
    const text = lines.join("\n");
    expect(text).toContain("Waiting in this chat's queue (2)");
    expect(text).toContain("do not start, do, or promise any of them");
    expect(text).toContain('1. "write the poem"');
    expect(text).toContain('2. "merged brief" (merged by the person');
    expect(text).toContain("Removed from the queue by the person");
    expect(text).toContain('- "translate the page"');
  });

  it("says nothing when nothing waits and nothing was removed", () => {
    expect(chatQueuePromptLines({ waiting: [], removed: [] })).toEqual([]);
  });
});

describe("which live events make a client read the queue again", () => {
  it("run and message events and the queue's own marker do; progress and plain activity do not", () => {
    for (const type of ["run.started", "run.completed", "run.cancelled", "thread.message.created"])
      expect(changesChatQueue({ type })).toBe(true);
    expect(changesChatQueue({ type: "thread.meta", payload: { queue: { changed: true } } })).toBe(
      true,
    );
    expect(
      changesChatQueue({ type: "thread.meta", payload: { activity: { thinking: true } } }),
    ).toBe(false);
    for (const type of ["thread.progress", "agent.tool.called", "heartbeat", "computer.status"])
      expect(changesChatQueue({ type })).toBe(false);
  });
});
