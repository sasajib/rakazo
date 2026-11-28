import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { normalizeVaultPath, resolveInVault, scanVault, VaultPathError } from "./paths.js";

let base: string;
let root: string;

beforeAll(async () => {
  base = await mkdtemp(path.join(tmpdir(), "kb-paths-"));
  root = path.join(base, "vault");
  await mkdir(path.join(root, "concepts"), { recursive: true });
  await mkdir(path.join(root, ".obsidian"), { recursive: true });
  await mkdir(path.join(base, "outside"), { recursive: true });
  await writeFile(path.join(base, "outside", "secret.md"), "outside");
  await writeFile(path.join(root, "concepts", "a.md"), "# A");
  await writeFile(path.join(root, ".obsidian", "workspace.md"), "hidden");
  await writeFile(path.join(root, "notes.txt"), "not markdown");
  await writeFile(path.join(root, "index.md"), "# Index");
  await writeFile(path.join(root, "log.md"), "# Log");
  await symlink(path.join(base, "outside"), path.join(root, "escape-dir"));
  await symlink(path.join(base, "outside", "secret.md"), path.join(root, "escape.md"));
  await symlink(path.join(root, "concepts", "a.md"), path.join(root, "inner-link.md"));
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("knowledge vault paths (fork 1.44)", () => {
  it("normalizes paths and refuses traversal, hidden folders and outside absolutes", () => {
    expect(normalizeVaultPath(root, "concepts//./a.md")).toBe("concepts/a.md");
    expect(normalizeVaultPath(root, `${root}/concepts/a.md`)).toBe("concepts/a.md");
    expect(normalizeVaultPath(root, "concepts\\a.md")).toBe("concepts/a.md");
    for (const bad of [
      "../outside/secret.md",
      "concepts/../../outside/secret.md",
      "/etc/passwd",
      ".obsidian/workspace.json",
      "concepts/.hidden.md",
      "",
      "a\0b.md",
    ]) {
      expect(() => normalizeVaultPath(root, bad), bad).toThrow(VaultPathError);
    }
  });

  it("refuses a symlink that leads outside, for reads and writes", async () => {
    await expect(resolveInVault(root, "escape.md")).rejects.toThrow(VaultPathError);
    await expect(resolveInVault(root, "escape-dir/secret.md")).rejects.toThrow(VaultPathError);
    await expect(resolveInVault(root, "escape-dir/new.md", { write: true })).rejects.toThrow(
      VaultPathError,
    );
    // A link that stays inside may be read, never written through.
    await expect(resolveInVault(root, "inner-link.md")).resolves.toContain("inner-link.md");
    await expect(resolveInVault(root, "inner-link.md", { write: true })).rejects.toThrow(/symlink/);
    // A new file in a new folder is fine.
    await expect(resolveInVault(root, "new/folder/n.md", { write: true })).resolves.toBe(
      path.join(root, "new", "folder", "n.md"),
    );
  });

  it("scans markdown notes only, never hidden folders, symlinks or the vault's index and log", async () => {
    const files = await scanVault(root);
    expect(files.map((file) => file.path)).toEqual(["concepts/a.md"]);
  });
});
