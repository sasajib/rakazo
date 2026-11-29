import { constants } from "node:fs";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";

/** A note the scan found. */
export interface VaultFile {
  /** Relative to the vault root, '/' separated. */
  path: string;
  size: number;
  mtimeMs: number;
}

/**
 * Why a vault tool call was refused, as a short class for the log (`knowledge.refused`): the
 * message is for the agent and may name a path; the class never carries any note text.
 */
export type VaultRefusal =
  | "outside_vault"
  | "hidden"
  | "reserved"
  | "exists"
  | "not_found"
  | "too_large"
  | "unsupported_type"
  | "empty"
  | "invalid_path";

export class VaultPathError extends Error {
  constructor(
    message: string,
    readonly refusal: VaultRefusal = "invalid_path",
  ) {
    super(message);
  }
}

/** Notes over this size are listed with an error instead of being read. */
export const VAULT_NOTE_MAX_BYTES = 2 * 1024 * 1024;
const VAULT_MAX_FILES = 20_000;
/** Root files the scan leaves out of the index. */
export const VAULT_META_FILES: ReadonlySet<string> = new Set(["schema.md", "index.md", "log.md"]);

/**
 * A path an agent gave, as a clean relative vault path. Absolute paths are taken only when they
 * point inside the vault; "..", hidden folders (.obsidian, .git, .trash) and odd characters are
 * refused, so a name can never reach outside the vault or into the app's settings.
 */
export function normalizeVaultPath(root: string, input: string): string {
  let value = String(input ?? "")
    .trim()
    .replaceAll("\\", "/");
  if (!value) throw new VaultPathError("A path inside the vault is required.");
  if (value.includes("\0")) throw new VaultPathError("The path has a NUL character.");
  const rootPosix = root.replaceAll("\\", "/").replace(/\/+$/, "");
  if (value.startsWith("/")) {
    if (value === rootPosix || value.startsWith(`${rootPosix}/`)) {
      value = value.slice(rootPosix.length);
    } else {
      throw new VaultPathError(
        "Absolute paths outside the vault are refused; give the note's path inside the vault (e.g. concepts/name.md).",
        "outside_vault",
      );
    }
  }
  const segments = value.split("/").filter((segment) => segment && segment !== ".");
  if (!segments.length) throw new VaultPathError("A path inside the vault is required.");
  for (const segment of segments) {
    if (segment === "..")
      throw new VaultPathError("Paths with .. are refused in the vault.", "outside_vault");
    if (segment.startsWith("."))
      throw new VaultPathError("Hidden folders and files are refused.", "hidden");
    if (segment.length > 200) throw new VaultPathError("A path segment is too long.");
  }
  return segments.join("/");
}

const inside = (root: string, target: string) =>
  target === root || target.startsWith(`${root}${path.sep}`);

/**
 * The absolute file for a vault path, refusing anything whose real location (symlinks followed)
 * is outside the vault, and, for writes, a target that is itself a symlink.
 */
export async function resolveInVault(
  root: string,
  relative: string,
  options: { write?: boolean } = {},
): Promise<string> {
  const rootReal = await realpath(root);
  const target = path.join(rootReal, ...relative.split("/"));
  if (!inside(rootReal, target))
    throw new VaultPathError("That path is outside the vault.", "outside_vault");
  // The deepest part of the path that exists decides where the rest would land.
  let probe = target;
  for (;;) {
    try {
      const info = await lstat(probe);
      if (options.write && probe === target && info.isSymbolicLink())
        throw new VaultPathError(
          "Writing through a symlink is refused in the vault.",
          "outside_vault",
        );
      const real = await realpath(probe);
      if (!inside(rootReal, real))
        throw new VaultPathError("That path leads outside the vault.", "outside_vault");
      return target;
    } catch (error) {
      if (error instanceof VaultPathError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      const parent = path.dirname(probe);
      if (parent === probe || !inside(rootReal, parent)) return target;
      probe = parent;
    }
  }
}

/** open() flags that refuse to follow a symlink at the final component. */
export const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

/** Every markdown note in the vault: hidden entries and symlinks are skipped, never followed. */
export async function scanVault(root: string): Promise<VaultFile[]> {
  const rootReal = await realpath(root);
  const info = await stat(rootReal);
  if (!info.isDirectory()) throw new Error(`${root} is not a folder`);
  const found: VaultFile[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (found.length >= VAULT_MAX_FILES) return;
      if (entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(full, relative);
      // The vault's own catalog, log and rules (SCHEMA.md, index.md, log.md) are not knowledge.
      else if (!prefix && VAULT_META_FILES.has(entry.name.toLowerCase())) continue;
      else if (entry.isFile() && /\.md$/i.test(entry.name)) {
        const fileInfo = await lstat(full).catch(() => undefined);
        if (fileInfo?.isFile())
          found.push({ path: relative, size: fileInfo.size, mtimeMs: fileInfo.mtimeMs });
      }
    }
  };
  await walk(rootReal, "");
  return found;
}
