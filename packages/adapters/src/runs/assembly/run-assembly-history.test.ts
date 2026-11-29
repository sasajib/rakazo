import type { MessageBlock } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { mergedSourceIds, mergedTurnBlocks } from "./run-assembly-history.js";

const text = (value: string): MessageBlock => ({ kind: "text", text: value });
const file = (name: string): MessageBlock =>
  ({
    kind: "file",
    artifactId: `a-${name}`,
    name,
    mimeType: "text/plain",
    size: 4,
  }) as MessageBlock;
const image = (name: string): MessageBlock =>
  ({ kind: "image", artifactId: `a-${name}`, name, mimeType: "image/png" }) as MessageBlock;

/** Fork (integration 1129): a merged queue task (FORK.md 1.48) is handed every merged message's files. */
describe("merged queue task attachments", () => {
  const messages = [
    { id: "m1", blocks: [text("write the article"), file("outline.txt")] },
    { id: "m2", blocks: [text("use this logo"), image("logo.png"), file("brand.pdf")] },
    { id: "m3", blocks: [text("and post it")] },
    { id: "m9", blocks: [text("another task"), file("other.txt")] },
  ];

  it("a task that is not merged names no other message", () => {
    expect(mergedSourceIds({ queueSourceMessageIds: [] })).toEqual([]);
    expect(mergedSourceIds({ queueSourceMessageIds: ["m1"] })).toEqual([]);
    expect(mergedSourceIds({})).toEqual([]);
    expect(mergedSourceIds({ queueSourceMessageIds: ["m1", "m2"] })).toEqual(["m1", "m2"]);
    const own = messages[0]!.blocks;
    expect(mergedTurnBlocks(own, [], messages)).toBe(own);
    expect(mergedTurnBlocks(undefined, ["m2"], messages)).toBeUndefined();
  });

  it("the files and pictures of the second and later messages join the turn, in queue order; their text does not", () => {
    const own = messages[0]!.blocks;
    const blocks = mergedTurnBlocks(own, ["m2", "m3"], messages)!;
    expect(blocks.map((block) => ("name" in block ? block.name : block.kind))).toEqual([
      "text",
      "outline.txt",
      "logo.png",
      "brand.pdf",
    ]);
    // Another task's message and a message that is gone add nothing.
    expect(mergedTurnBlocks(own, ["m3", "gone"], messages)).toBe(own);
  });
});
