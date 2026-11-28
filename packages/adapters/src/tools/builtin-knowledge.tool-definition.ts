import type { ConnectorTool } from "@rakazo/adapter-kit";

export const KNOWLEDGE_SEARCH_TOOL = "knowledge_search";
export const KNOWLEDGE_READ_TOOL = "knowledge_read";
export const KNOWLEDGE_WRITE_TOOL = "knowledge_write";
export const KNOWLEDGE_IMPORT_TOOL = "knowledge_import";

export const KNOWLEDGE_TOOL_NAMES: ReadonlySet<string> = new Set([
  KNOWLEDGE_SEARCH_TOOL,
  KNOWLEDGE_READ_TOOL,
  KNOWLEDGE_WRITE_TOOL,
  KNOWLEDGE_IMPORT_TOOL,
]);
/** The two that change the vault: not offered when the deployment keeps it read-only. */
export const KNOWLEDGE_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  KNOWLEDGE_WRITE_TOOL,
  KNOWLEDGE_IMPORT_TOOL,
]);

/** Fork (1.44): the owner's knowledge vault; offered only where the deployment configured one. */
export const knowledgeToolDefinitions: ConnectorTool[] = [
  {
    name: KNOWLEDGE_SEARCH_TOOL,
    description:
      "Search the owner's knowledge vault (his notes: decisions, research, runbooks) by meaning and words. Returns notes with path, heading and excerpt; cite the path of what you use.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          minLength: 1,
          maxLength: 500,
          description: "What you need to know",
        },
        limit: { type: "integer", minimum: 1, maximum: 20, description: "Default 5" },
        folder: { type: "string", description: "Only notes under this folder, e.g. concepts" },
      },
      required: ["query"],
    },
    readOnly: true,
  },
  {
    name: KNOWLEDGE_READ_TOOL,
    description: "Read a note of the knowledge vault, whole or one section.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "The note's path from knowledge_search" },
        heading: { type: "string", description: "Only this section" },
      },
      required: ["path"],
    },
    readOnly: true,
  },
  {
    name: KNOWLEDGE_WRITE_TOOL,
    description:
      "Save a durable result, decision or lesson to the knowledge vault as a short linked note. create makes a new note (never overwrites); append adds a dated section to an existing one. Never store secrets.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "e.g. concepts/name.md (entities/, concepts/, comparisons/, queries/)",
        },
        content: { type: "string", minLength: 1, description: "Markdown with [[wikilinks]]" },
        mode: { type: "string", enum: ["create", "append"] },
        title: { type: "string", description: "create: the note's title" },
      },
      required: ["path", "content", "mode"],
    },
  },
  {
    name: KNOWLEDGE_IMPORT_TOOL,
    description:
      "File a text or markdown document from your computer (your folder or shared/) into the knowledge vault: a note per section under Sources/ and a parent note linking them.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", description: "Path of the file on your computer" },
        title: { type: "string" },
        folder: { type: "string", description: "Default Sources" },
      },
      required: ["file"],
    },
  },
];
