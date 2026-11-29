import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AdapterContext } from "@rakazo/adapter-kit";
import { SandboxFileTooLargeError } from "@rakazo/adapter-kit";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DesktopSandboxProvider } from "../providers/computer/desktop/desktop-sandbox.js";
import {
  ComputerFileUnavailableError,
  readComputerFileChunks,
  readComputerFileWhole,
  statComputerFile,
} from "./computer-file-stream.js";

/**
 * Fork (1.47). A real desktop provider and a real `sh`: a file larger than one provider reply is
 * read piece by piece, byte for byte, from any offset; a path the provider would refuse is refused.
 */
const context = {
  operationId: "op",
  traceId: "trace",
  spaceId: "space-1",
  userId: "user-1",
  signal: new AbortController().signal,
} as AdapterContext;

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "file-stream-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function desktop() {
  const provider = new DesktopSandboxProvider({ root });
  const computer = await provider.provision({ botId: "home-1", homePath: "" }, context);
  const home = computer.providerRef as string;
  await mkdir(path.join(home, "shared", "video"), { recursive: true });
  return { provider, computer, home };
}

async function collect(pieces: AsyncIterable<Uint8Array>) {
  const all: Uint8Array[] = [];
  let largest = 0;
  for await (const piece of pieces) {
    all.push(piece);
    largest = Math.max(largest, piece.byteLength);
  }
  return { bytes: Buffer.concat(all), largest, count: all.length };
}

describe("reading a large file from a computer in pieces", () => {
  it("returns every byte, in pieces no larger than the chunk", async () => {
    const { provider, computer, home } = await desktop();
    const content = randomBytes(700_001);
    await writeFile(path.join(home, "shared", "video", "ep 01.mp4"), content);
    expect(await statComputerFile(provider, computer, "shared/video/ep 01.mp4", context)).toEqual({
      size: content.length,
    });
    const read = await collect(
      readComputerFileChunks(provider, computer, "shared/video/ep 01.mp4", context, {
        size: content.length,
        chunkBytes: 128 * 1024,
      }),
    );
    expect(read.bytes.equals(content)).toBe(true);
    expect(read.largest).toBeLessThanOrEqual(128 * 1024);
    expect(read.count).toBeGreaterThan(4);
  });

  it("serves a range that starts and ends inside blocks", async () => {
    const { provider, computer, home } = await desktop();
    const content = randomBytes(400_000);
    await writeFile(path.join(home, "shared", "clip.bin"), content);
    for (const [offset, length] of [
      [0, 10],
      [65_530, 20],
      [123_456, 200_000],
      [399_990, 10],
    ] as const) {
      const read = await collect(
        readComputerFileChunks(provider, computer, "shared/clip.bin", context, {
          size: content.length,
          offset,
          length,
          chunkBytes: 64 * 1024,
        }),
      );
      expect(
        read.bytes.equals(content.subarray(offset, offset + length)),
        `${offset}+${length}`,
      ).toBe(true);
    }
  });

  it("reads a whole file over the provider's one-reply cap, and refuses one over the caller's cap", async () => {
    const { provider, computer, home } = await desktop();
    const content = randomBytes(300_000);
    await writeFile(path.join(home, "shared", "big.pdf"), content);
    // A provider whose single reply is capped below the file, as a host computer's is.
    const capped = {
      execute: provider.execute.bind(provider),
      listFiles: provider.listFiles.bind(provider),
      readFile: (ref: never, file: string, ctx: AdapterContext, options?: { maxBytes?: number }) =>
        provider.readFile(ref, file, ctx, {
          maxBytes: Math.min(options?.maxBytes ?? 100_000, 100_000),
        }),
    };
    const whole = await readComputerFileWhole(
      capped as never,
      computer,
      "shared/big.pdf",
      context,
      { maxBytes: 1_000_000, chunkBytes: 64 * 1024 },
    );
    expect(Buffer.from(whole).equals(content)).toBe(true);
    await expect(
      readComputerFileWhole(capped as never, computer, "shared/big.pdf", context, {
        maxBytes: 200_000,
        chunkBytes: 64 * 1024,
      }),
    ).rejects.toBeInstanceOf(SandboxFileTooLargeError);
  });

  it("refuses a link that leaves the workspace, and a missing file", async () => {
    const { provider, computer, home } = await desktop();
    const outside = path.join(root, "outside.txt");
    await writeFile(outside, "x".repeat(5000));
    await symlink(outside, path.join(home, "shared", "leak.txt"));
    await expect(
      collect(
        readComputerFileChunks(provider, computer, "shared/leak.txt", context, {
          size: 5000,
          chunkBytes: 64 * 1024,
        }),
      ),
    ).rejects.toThrow();
    await expect(
      collect(
        readComputerFileChunks(provider, computer, "shared/nope.txt", context, {
          size: 5000,
          chunkBytes: 64 * 1024,
        }),
      ),
    ).rejects.toThrow();
    expect(await statComputerFile(provider, computer, "shared/nope.txt", context)).toBeUndefined();
    expect(ComputerFileUnavailableError.name).toBe("ComputerFileUnavailableError");
  });
});
