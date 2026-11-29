/**
 * Fork (FORK.md 1.47): read a file of any size from a computer, a piece at a time.
 *
 * `SandboxProvider.readFile` returns the whole file in one reply, and a provider caps that reply
 * (a host computer: 8 MiB). A video an agent rendered is larger. This reads through the one
 * method every provider has, `execute`, so it needs no change to a provider or its protocol:
 * `dd` cuts the piece, `base64` carries it. Memory held here is one piece.
 *
 * The provider's own path check still decides what may be read: `assertReadable` asks `readFile`
 * for the path first, and only "too large" (which a provider answers after it resolved and
 * checked the real path) lets the pieces be read. The command also refuses a link.
 */
import path from "node:path";
import type { AdapterContext, ComputerRef, SandboxProvider } from "@rakazo/adapter-kit";
import { SandboxFileTooLargeError } from "@rakazo/adapter-kit";

type Sandbox = Pick<SandboxProvider, "execute" | "readFile" | "listFiles">;

export class ComputerFileUnavailableError extends Error {
  constructor(message = "file is not available on the computer") {
    super(message);
    this.name = "ComputerFileUnavailableError";
  }
}

function split(storedPath: string): { dir: string; base: string } {
  const normal = storedPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const base = path.posix.basename(normal);
  const dir = path.posix.dirname(normal);
  return { dir: dir === "." ? "" : dir, base };
}

/** Size of a file on the computer, or undefined when it is not there (or is a folder). */
export async function statComputerFile(
  sandbox: Pick<SandboxProvider, "listFiles">,
  computer: ComputerRef,
  storedPath: string,
  context: AdapterContext,
): Promise<{ size: number } | undefined> {
  const { dir, base } = split(storedPath);
  if (!base) return undefined;
  let entries: Awaited<ReturnType<SandboxProvider["listFiles"]>>;
  try {
    entries = await sandbox.listFiles(computer, dir || ".", context);
  } catch {
    return undefined;
  }
  const entry = entries.find(
    (candidate) =>
      candidate.kind === "file" && path.posix.basename(candidate.path.replace(/\\/g, "/")) === base,
  );
  return entry ? { size: entry.size } : undefined;
}

const READ_PIECE =
  'f="$1"; [ -f "$f" ] && [ ! -L "$f" ] || exit 44; ' +
  'dd if="$f" bs="$2" skip="$3" count="$4" 2>/dev/null | base64 | tr -d "\\n\\r"';

async function readPiece(
  sandbox: Sandbox,
  computer: ComputerRef,
  storedPath: string,
  context: AdapterContext,
  blockBytes: number,
  skipBlocks: number,
  countBlocks: number,
): Promise<Uint8Array> {
  const { dir, base } = split(storedPath);
  let out = "";
  let code: number | undefined;
  for await (const event of sandbox.execute(
    computer,
    {
      argv: [
        "sh",
        "-c",
        READ_PIECE,
        "sh",
        base,
        String(blockBytes),
        String(skipBlocks),
        String(countBlocks),
      ],
      ...(dir ? { cwd: dir } : {}),
      timeoutMs: 60_000,
    },
    context,
  )) {
    if (event.type === "stdout") out += event.data;
    else if (event.type === "exit") code = event.code;
  }
  if (code !== 0) throw new ComputerFileUnavailableError();
  return new Uint8Array(Buffer.from(out, "base64"));
}

/** Throws unless the provider itself would serve this path (were it small enough). */
async function assertReadable(
  sandbox: Sandbox,
  computer: ComputerRef,
  storedPath: string,
  context: AdapterContext,
): Promise<Uint8Array | undefined> {
  try {
    // A file of at most one byte comes back whole; anything larger answers "too large" after
    // the provider resolved the path and checked where it really points.
    return await sandbox.readFile(computer, storedPath, context, { maxBytes: 1 });
  } catch (error) {
    if (error instanceof SandboxFileTooLargeError) return undefined;
    throw error;
  }
}

/**
 * The bytes `[offset, offset + length)` of a file, piece by piece. `length` defaults to the rest
 * of the file. Each yielded piece is at most `chunkBytes`.
 */
export async function* readComputerFileChunks(
  sandbox: Sandbox,
  computer: ComputerRef,
  storedPath: string,
  context: AdapterContext,
  options: { size: number; offset?: number; length?: number; chunkBytes: number },
): AsyncGenerator<Uint8Array> {
  const small = await assertReadable(sandbox, computer, storedPath, context);
  const start = Math.max(0, options.offset ?? 0);
  const end = Math.min(options.size, start + (options.length ?? options.size));
  if (small) {
    if (end > start) yield small.subarray(start, end);
    return;
  }
  // Pieces are whole blocks of 64 KiB, so an offset inside a block is cut after the read.
  const block = 64 * 1024;
  const blocksPerPiece = Math.max(1, Math.floor(options.chunkBytes / block));
  let position = start - (start % block);
  while (position < end) {
    context.signal.throwIfAborted();
    const piece = await readPiece(
      sandbox,
      computer,
      storedPath,
      context,
      block,
      position / block,
      blocksPerPiece,
    );
    if (piece.byteLength === 0)
      throw new ComputerFileUnavailableError("file changed while it was read");
    const from = Math.max(0, start - position);
    const to = Math.min(piece.byteLength, end - position);
    if (to > from) yield piece.subarray(from, to);
    position += piece.byteLength;
    if (piece.byteLength < block * blocksPerPiece) break;
  }
}

/**
 * A whole file of up to `maxBytes`: in one reply when the provider can, in pieces when the
 * provider's own cap is lower. Throws `SandboxFileTooLargeError` when the file is over `maxBytes`.
 */
export async function readComputerFileWhole(
  sandbox: Sandbox,
  computer: ComputerRef,
  storedPath: string,
  context: AdapterContext,
  options: { maxBytes: number; chunkBytes: number; size?: number },
): Promise<Uint8Array> {
  try {
    return await sandbox.readFile(computer, storedPath, context, { maxBytes: options.maxBytes });
  } catch (error) {
    if (!(error instanceof SandboxFileTooLargeError)) throw error;
    const size =
      options.size ?? (await statComputerFile(sandbox, computer, storedPath, context))?.size;
    if (size === undefined || size > options.maxBytes) throw error;
    const pieces: Uint8Array[] = [];
    let total = 0;
    for await (const piece of readComputerFileChunks(sandbox, computer, storedPath, context, {
      size,
      chunkBytes: options.chunkBytes,
    })) {
      total += piece.byteLength;
      if (total > options.maxBytes) throw new SandboxFileTooLargeError(options.maxBytes);
      pieces.push(piece);
    }
    return new Uint8Array(Buffer.concat(pieces));
  }
}
