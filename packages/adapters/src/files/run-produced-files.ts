/**
 * Fork (FORK.md 1.47): the paths a run's own tool calls wrote, kept while the run is in flight.
 * Memory only: a run resumed by another worker starts empty and falls back to the paths its reply
 * names, which is the safe default anyway.
 */
import path from "node:path";
import { extractFilePaths } from "@rakazo/core";

const MAX_RUNS = 500;
const MAX_PATHS_PER_RUN = 200;
const written = new Map<string, Set<string>>();

export function noteRunWrotePath(runId: string, filePath: string): void {
  const value = filePath.trim();
  if (!value) return;
  let paths = written.get(runId);
  if (!paths) {
    if (written.size >= MAX_RUNS) {
      const oldest = written.keys().next().value;
      if (oldest !== undefined) written.delete(oldest);
    }
    paths = new Set();
    written.set(runId, paths);
  }
  if (paths.size < MAX_PATHS_PER_RUN) paths.add(value);
}

/**
 * The file-shaped words of a shell command, as paths from the folder it ran in. Which of them the
 * command wrote is not known here; only those that exist afterwards become candidates.
 */
export function noteRunShellCommand(runId: string, command: string, cwd?: string): void {
  for (const found of extractFilePaths(command)) {
    const anchored = /^(\/|~|shared\/|bots\/)/.test(found);
    noteRunWrotePath(runId, cwd && cwd !== "." && !anchored ? path.posix.join(cwd, found) : found);
  }
}

export function runWrittenPaths(runId: string): string[] {
  return [...(written.get(runId) ?? [])];
}

export function forgetRunWrittenPaths(runId: string): void {
  written.delete(runId);
}
