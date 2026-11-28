import { readFileSync } from "node:fs";
import path from "node:path";
import { parseSkillMd } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { knowledgeConfig, knowledgeVaultForSpace } from "../../knowledge-vault/config.js";
import {
  KNOWLEDGE_VAULT_CLAUSE,
  userTurnInstructions,
} from "../assembly/run-instructions.prompt.js";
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
    .filter((name) => name.startsWith("knowledge_"));
const ALL = ["knowledge_search", "knowledge_read", "knowledge_write", "knowledge_import"];

describe("knowledge vault tools offered (fork 1.44)", () => {
  it("offers all four to the owner's own runs of a Space with a vault, none without one", () => {
    expect(offered({})).toEqual([]);
    expect(offered({ knowledgeVault: { write: true } })).toEqual(ALL);
    expect(offered({ knowledgeVault: { write: true }, trigger: "routine" })).toEqual(ALL);
    expect(offered({ knowledgeVault: { write: true }, trigger: "bot_message" })).toEqual(ALL);
  });

  it("reads only where the vault is read-only or a webhook started the run; nothing in chats with others", () => {
    expect(offered({ knowledgeVault: { write: false } })).toEqual(ALL.slice(0, 2));
    expect(offered({ knowledgeVault: { write: true }, trigger: "webhook" })).toEqual(
      ALL.slice(0, 2),
    );
    expect(offered({ knowledgeVault: { write: true }, messagingChannelRun: true })).toEqual([]);
  });

  it("is on only with a vault path, per Space when KNOWLEDGE_VAULT_SPACES is set, and has switches", () => {
    expect(knowledgeConfig({}).enabled).toBe(false);
    const on = knowledgeConfig({ KNOWLEDGE_VAULT_PATH: "/knowledge-vault" });
    expect(on).toMatchObject({ enabled: true, write: true, index: true, guidance: true });
    expect(knowledgeVaultForSpace("any", on)).toBe(true);
    const scoped = knowledgeConfig({
      KNOWLEDGE_VAULT_PATH: "/knowledge-vault",
      KNOWLEDGE_VAULT_SPACES: "s1, s2",
    });
    expect([knowledgeVaultForSpace("s2", scoped), knowledgeVaultForSpace("s3", scoped)]).toEqual([
      true,
      false,
    ]);
    expect(knowledgeConfig({ KNOWLEDGE_VAULT_PATH: "/k", KNOWLEDGE_VAULT: "0" }).enabled).toBe(
      false,
    );
    expect(
      knowledgeConfig({
        KNOWLEDGE_VAULT_PATH: "/k",
        KNOWLEDGE_VAULT_WRITE: "0",
        KNOWLEDGE_VAULT_INDEX: "off",
        KNOWLEDGE_VAULT_GUIDANCE: "false",
      }),
    ).toMatchObject({ enabled: true, write: false, index: false, guidance: false });
    expect(
      knowledgeConfig({ KNOWLEDGE_VAULT_PATH: "/k", KNOWLEDGE_VAULT_INDEX_INTERVAL_MS: "10" })
        .intervalMs,
    ).toBe(5_000);
  });

  it("adds one guidance clause only to runs that have the vault tools", () => {
    const instructions = (knowledgeVaultOffered: boolean) =>
      userTurnInstructions({
        botInstructions: "",
        computerInstruction: "",
        pageBrowserAllowed: false,
        disabledBuiltinTools: new Set<string>(),
        knowledgeVaultOffered,
      } as never)
        .filter(Boolean)
        .join("\n");
    expect(instructions(true)).toContain(KNOWLEDGE_VAULT_CLAUSE);
    expect(instructions(false)).not.toContain("knowledge_");
    expect(Buffer.byteLength(KNOWLEDGE_VAULT_CLAUSE)).toBeLessThanOrEqual(260);
  });

  it("ships a pinned skill that parses as a skill and stays small", () => {
    const content = readFileSync(
      path.resolve(
        import.meta.dirname,
        "../../../../../ops/knowledge-vault/knowledge-vault.SKILL.md",
      ),
      "utf8",
    );
    const parsed = parseSkillMd(content);
    expect(parsed).toMatchObject({ name: "knowledge-vault" });
    expect(Buffer.byteLength(content)).toBeLessThanOrEqual(2_048);
  });
});
