import { describe, expect, it } from "vitest";
import { CORE_BUILTIN_TOOL_NAMES } from "../../tools/builtin-tool-bridge.js";
import { workLedgerToolDefinitions } from "../../tools/builtin-work-ledger.tool-definition.js";
import { selectBuiltinToolsForRun } from "./run-tool-selection.js";

const base = {
  graphicalToolsAllowed: false,
  groupId: null,
  trigger: "user",
  semanticMemoryEnabled: false,
  historyRetrievalEnabled: true,
  messagingChannelRun: false,
  followUpFromUser: true,
};
const offered = (options: Record<string, unknown>) =>
  selectBuiltinToolsForRun({ ...base, ...options } as never)
    .map((tool) => tool.name)
    .filter((name) => name.startsWith("work_"));

describe("work ledger tools (fork 1.45)", () => {
  it("are offered to the owner's runs and to runs agents start, never in a chat with other people", () => {
    expect(offered({})).toEqual(["work_list", "work_update"]);
    expect(offered({ trigger: "bot_message" })).toEqual(["work_list", "work_update"]);
    expect(offered({ trigger: "follow_up" })).toEqual(["work_list", "work_update"]);
    expect(offered({ messagingChannelRun: true })).toEqual([]);
  });

  it("are deferred, not pinned: they cost no bytes in a run until an agent looks them up", () => {
    for (const tool of workLedgerToolDefinitions)
      expect(CORE_BUILTIN_TOOL_NAMES.has(tool.name)).toBe(false);
    // What pinning both would add to every run of every agent (measured, see FORK.md 1.45).
    const bytes = Buffer.byteLength(
      JSON.stringify(
        workLedgerToolDefinitions.map(({ name, description, inputSchema }) => ({
          name,
          description,
          inputSchema,
        })),
      ),
    );
    expect(bytes).toBeGreaterThan(900);
    expect(bytes).toBeLessThanOrEqual(1_000);
  });
});
