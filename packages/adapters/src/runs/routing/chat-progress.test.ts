import { describe, expect, it } from "vitest";
import { stepWrites } from "./chat-progress.js";

describe("files a step writes (progress snapshot, FORK.md 1.43)", () => {
  it("reads a file tool's path and a shell command's write targets, never reads", () => {
    expect(stepWrites("write_file", { path: "zza/part-3.txt", content: "x" })).toEqual([
      "zza/part-3.txt",
    ]);
    expect(stepWrites("read_file", { path: "zza/part-3.txt" })).toEqual([]);
    expect(stepWrites("list_files", { path: "" })).toEqual([]);
    expect(
      stepWrites("shell", {
        command:
          "sleep 15 && mkdir -p zza && printf 'sea\\n' > zza/part-4.txt && cat zza/part-4.txt",
      }),
    ).toEqual(["zza/part-4.txt"]);
    expect(stepWrites("shell", { command: "echo a >> log.txt 2>&1 | tee -a out.txt" })).toEqual([
      "log.txt",
      "out.txt",
    ]);
    expect(stepWrites("shell", { command: "ls > /dev/null" })).toEqual([]);
    expect(stepWrites("shell", undefined)).toEqual([]);
  });
});
