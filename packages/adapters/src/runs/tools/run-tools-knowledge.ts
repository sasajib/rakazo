import { SandboxFileTooLargeError } from "@rakazo/adapter-kit";
import { redactSecrets } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { knowledgeConfig, knowledgeVaultForSpace } from "../../knowledge-vault/config.js";
import { knowledgeEmbedder } from "../../knowledge-vault/embed.js";
import { IMPORT_MAX_BYTES, importDocument } from "../../knowledge-vault/import.js";
import { indexVaultNoteNow } from "../../knowledge-vault/indexer.js";
import type { VaultRefusal } from "../../knowledge-vault/paths.js";
import { VaultPathError } from "../../knowledge-vault/paths.js";
import { readNote } from "../../knowledge-vault/read.js";
import { searchKnowledge } from "../../knowledge-vault/search.js";
import { createKnowledgeStore } from "../../knowledge-vault/store.js";
import type { VaultLock, WriteContext } from "../../knowledge-vault/write.js";
import {
  appendToNote,
  createNote,
  createVaultLock,
  postgresVaultLock,
  todayIn,
} from "../../knowledge-vault/write.js";
import { TOOL_RESULT_TEXT_LIMIT } from "../../runtime/pi/pi-runtime-limits.js";
import type { RunContext } from "../assembly/run-context.js";
import type { ToolHandlers } from "./run-tool-gate.js";
import { botStoredPath } from "./run-tools-files.js";

/** Fork (1.44): the knowledge vault tools. Writes of this process wait for each other per note. */
const processLock = createVaultLock();

const UNAVAILABLE = "No knowledge vault is set up for this Space.";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function vaultRoot(ctx: RunContext): string | undefined {
  const config = knowledgeConfig();
  return knowledgeVaultForSpace(ctx.run.spaceId, config) ? config.path : undefined;
}

async function writeContext(ctx: RunContext, root: string): Promise<WriteContext> {
  let timeZone: string | null | undefined;
  try {
    timeZone = (
      await ctx.deps.prisma.user.findUnique({
        where: { id: ctx.run.userId },
        select: { timezone: true },
      })
    )?.timezone;
  } catch {
    // The date falls back to UTC.
  }
  const crossProcess = postgresVaultLock(
    ctx.deps.prisma as unknown as Parameters<typeof postgresVaultLock>[0],
  );
  const lock: VaultLock = (key, fn) => processLock(key, () => crossProcess(key, fn));
  return {
    root,
    lock,
    author: `agent ${ctx.bot.name}`,
    today: todayIn(timeZone),
    run: ctx.runId,
  };
}

/** Index what was just written in the background, so the next search finds it; never awaited. */
function indexSoon(ctx: RunContext, paths: string[]) {
  const spaceId = ctx.run.spaceId;
  void (async () => {
    for (const notePath of paths) await indexVaultNoteNow(ctx.deps.prisma, spaceId, notePath);
  })();
}

function logTool(ctx: RunContext, tool: string, fields: Record<string, unknown>) {
  getLogger().info("knowledge.tool", {
    "run.id": ctx.runId,
    "bot.id": ctx.bot.id,
    "space.id": ctx.run.spaceId,
    "knowledge.tool": tool,
    ...fields,
  });
}

/**
 * Fork (1.44 follow-up, live test 1129b N1): a refused call leaves a `knowledge.tool` line too,
 * with the class of the refusal (`knowledge.refused`) and nothing the agent wrote: no path, no
 * note text, no message. Returns the error the agent gets.
 */
export function refusedKnowledgeCall(
  ctx: RunContext,
  tool: string,
  refusal: VaultRefusal | "unavailable" | "invalid_arguments" | "unreadable_file" | "failed",
  error: string,
  fields: Record<string, unknown> = {},
) {
  logTool(ctx, tool, { ...fields, "knowledge.refused": refusal });
  return { error };
}

export const knowledgeTools: ToolHandlers = {
  async knowledge_search(ctx, call) {
    const config = knowledgeConfig();
    if (!knowledgeVaultForSpace(ctx.run.spaceId, config))
      return refusedKnowledgeCall(ctx, "knowledge_search", "unavailable", UNAVAILABLE);
    const query = typeof call.args.query === "string" ? call.args.query.trim() : "";
    if (!query)
      return refusedKnowledgeCall(
        ctx,
        "knowledge_search",
        "invalid_arguments",
        "query is required",
      );
    const limit = typeof call.args.limit === "number" ? call.args.limit : undefined;
    const folder = typeof call.args.folder === "string" ? call.args.folder : undefined;
    const outcome = await searchKnowledge(
      { store: createKnowledgeStore(ctx.deps.prisma), embedder: knowledgeEmbedder(config) },
      {
        spaceId: ctx.run.spaceId,
        query,
        limit,
        folder,
        timeoutMs: config.searchTimeoutMs,
      },
    );
    logTool(ctx, "knowledge_search", {
      "knowledge.method": outcome.method,
      "knowledge.results": outcome.results.length,
      // Which notes the agent was shown (paths only), so a citation can be checked from the log.
      "knowledge.paths": outcome.results.slice(0, 5).map((result) => result.path),
      "knowledge.matches": outcome.results.slice(0, 5).map((result) => result.match),
      "knowledge.ms": outcome.ms,
    });
    const results = outcome.results.map((result) => ({
      ...result,
      excerpt: redactSecrets(result.excerpt, ctx.secrets),
    }));
    return {
      ok: true,
      search: outcome.method,
      results,
      note: results.length
        ? "Cite the notes you use by path (e.g. [[concepts/name]]). knowledge_read gives the whole note."
        : "Nothing in the vault matches. Say so if it matters, and save what you find with knowledge_write.",
    };
  },

  async knowledge_read(ctx, call) {
    const root = vaultRoot(ctx);
    if (!root) return refusedKnowledgeCall(ctx, "knowledge_read", "unavailable", UNAVAILABLE);
    try {
      const result = await readNote(
        root,
        {
          path: String(call.args.path ?? ""),
          heading: typeof call.args.heading === "string" ? call.args.heading : undefined,
        },
        Math.max(2_000, TOOL_RESULT_TEXT_LIMIT - 4_000),
      );
      logTool(ctx, "knowledge_read", { "knowledge.path": result.path });
      return { ok: true, ...result, content: redactSecrets(result.content, ctx.secrets) };
    } catch (error) {
      if (error instanceof VaultPathError)
        return refusedKnowledgeCall(ctx, "knowledge_read", error.refusal, error.message);
      throw error;
    }
  },

  async knowledge_write(ctx, call) {
    const config = knowledgeConfig();
    const root = vaultRoot(ctx);
    if (!root || !config.write)
      return call.finish(refusedKnowledgeCall(ctx, "knowledge_write", "unavailable", UNAVAILABLE));
    const mode =
      call.args.mode === "append" ? "append" : call.args.mode === "create" ? "create" : "";
    if (!mode)
      return call.finish(
        refusedKnowledgeCall(
          ctx,
          "knowledge_write",
          "invalid_arguments",
          'mode must be "create" or "append"',
        ),
      );
    // Saved secrets never reach the vault.
    const content = redactSecrets(String(call.args.content ?? ""), ctx.secrets);
    try {
      const context = await writeContext(ctx, root);
      if (mode === "create") {
        const created = await createNote(context, {
          path: String(call.args.path ?? ""),
          content,
          title: typeof call.args.title === "string" ? call.args.title : undefined,
        });
        logTool(ctx, "knowledge_write", { "knowledge.mode": mode, "knowledge.path": created.path });
        indexSoon(ctx, [created.path]);
        return call.finish({
          ok: true,
          created: created.path,
          title: created.title,
          ...(created.notes.length ? { notes: created.notes } : {}),
        });
      }
      const appended = await appendToNote(context, { path: String(call.args.path ?? ""), content });
      logTool(ctx, "knowledge_write", { "knowledge.mode": mode, "knowledge.path": appended.path });
      indexSoon(ctx, [appended.path]);
      return call.finish({ ok: true, appended: appended.path, section: appended.heading });
    } catch (error) {
      if (error instanceof VaultPathError)
        return call.finish(
          refusedKnowledgeCall(ctx, "knowledge_write", error.refusal, error.message, {
            "knowledge.mode": mode,
          }),
        );
      return call.finish(
        refusedKnowledgeCall(
          ctx,
          "knowledge_write",
          "failed",
          `The vault could not be written: ${message(error)}`,
          { "knowledge.mode": mode, "knowledge.error": message(error) },
        ),
      );
    }
  },

  async knowledge_import(ctx, call) {
    const config = knowledgeConfig();
    const root = vaultRoot(ctx);
    if (!root || !config.write)
      return call.finish(refusedKnowledgeCall(ctx, "knowledge_import", "unavailable", UNAVAILABLE));
    const file = String(call.args.file ?? "").trim();
    if (!file)
      return call.finish(
        refusedKnowledgeCall(ctx, "knowledge_import", "invalid_arguments", "file is required"),
      );
    let bytes: Uint8Array;
    try {
      bytes = await ctx.deps.sandbox.readFile(
        await ctx.computer.get("tool", call.name),
        botStoredPath(ctx, file),
        ctx.context,
        { maxBytes: IMPORT_MAX_BYTES },
      );
    } catch (error) {
      if (error instanceof SandboxFileTooLargeError)
        return call.finish({
          ...refusedKnowledgeCall(
            ctx,
            "knowledge_import",
            "too_large",
            "The file is over 2 MB; split it first.",
          ),
          file,
        });
      return call.finish({
        ...refusedKnowledgeCall(
          ctx,
          "knowledge_import",
          "unreadable_file",
          `The file cannot be read: ${message(error)}`,
        ),
        file,
      });
    }
    try {
      const context = await writeContext(ctx, root);
      // Saved secrets never reach the vault; bytes that are not text go on unchanged to be refused.
      let payload = bytes;
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        payload = new TextEncoder().encode(redactSecrets(text, ctx.secrets));
      } catch {
        // importDocument refuses it with the supported types.
      }
      const result = await importDocument(context, {
        fileName: file,
        bytes: payload,
        title: typeof call.args.title === "string" ? call.args.title : undefined,
        folder: typeof call.args.folder === "string" ? call.args.folder : undefined,
      });
      logTool(ctx, "knowledge_import", {
        "knowledge.path": result.parent,
        "knowledge.sections": result.sections.length,
      });
      indexSoon(ctx, [result.parent, ...result.sections]);
      return call.finish({ ok: true, parent: result.parent, sections: result.sections });
    } catch (error) {
      if (error instanceof VaultPathError)
        return call.finish({
          ...refusedKnowledgeCall(ctx, "knowledge_import", error.refusal, error.message),
          file,
        });
      return call.finish({
        ...refusedKnowledgeCall(
          ctx,
          "knowledge_import",
          "failed",
          `The vault could not be written: ${message(error)}`,
          { "knowledge.error": message(error) },
        ),
        file,
      });
    }
  },
};
