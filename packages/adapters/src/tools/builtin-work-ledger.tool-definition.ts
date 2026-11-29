import type { ConnectorTool } from "@rakazo/adapter-kit";

export const WORK_LIST_TOOL = "work_list";
export const WORK_UPDATE_TOOL = "work_update";

/**
 * Fork (FORK.md 1.45): the owner's work ledger, as an agent reads and reports on it. The platform
 * keeps the items itself (from his messages, from run endings); these two are for an agent that
 * wants to see what is still open or to say where an item stands.
 */
export const workLedgerToolDefinitions: ConnectorTool[] = [
  {
    name: WORK_LIST_TOOL,
    description:
      "List the work the owner gave that is tracked and not finished: your items and this chat's (id, title, state, last progress). Use before saying nothing is open.",
    inputSchema: {
      type: "object",
      properties: {
        includeDone: { type: "boolean", description: "Also the finished ones" },
      },
    },
    readOnly: true,
  },
  {
    name: WORK_UPDATE_TOOL,
    description:
      "Report where a tracked work item stands: a progress note, a state, or drop it with the reason. Marking it done does not tell the owner: your reply must.",
    inputSchema: {
      type: "object",
      properties: {
        itemId: { type: "string", description: "From work_list" },
        state: {
          type: "string",
          enum: ["working", "waiting_on_owner", "waiting_on_agent", "done", "dropped"],
        },
        progress: { type: "string", maxLength: 300, description: "One line: what was done" },
        nextStep: { type: "string", maxLength: 300, description: "The next concrete step" },
        reason: { type: "string", maxLength: 300, description: "Needed to drop" },
      },
      required: ["itemId"],
    },
  },
];
