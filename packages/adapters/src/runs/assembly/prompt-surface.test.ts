import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { formatSkillsCatalogInstruction } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { buildAgentMemoryPrompt } from "../../memory/memory-context.prompt.js";
import { renderStandingOrdersBlock } from "../../memory/standing-orders.js";
import { renderPack } from "../../memory-ledger/pack.js";
import { placeLedgerBlock } from "../../memory-ledger/seams.js";
import type { Fact } from "../../memory-ledger/types.js";
import {
  renderLoadedSkills,
  renderPinnedSkills,
} from "../../skill-autoload/skill-autoload.prompt.js";
import { selectBuiltinToolsForRun } from "../tools/run-tool-selection.js";
import {
  agentFolderInstruction,
  COMPUTER_USE_INSTRUCTION,
  KNOWLEDGE_VAULT_CLAUSE,
  PRIVATE_WORKSPACE_INSTRUCTION,
  RAKAZO_PLATFORM_INSTRUCTION,
  secretGuidance,
  VOICE_CALL_INSTRUCTION,
} from "./run-instructions.prompt.js";
import {
  EVIDENCE_INSTRUCTION,
  PLAN_FIRST_INSTRUCTION,
  TALK_RUN_INSTRUCTION,
} from "./talk-run.prompt.js";

/**
 * Prompt surface: everything the model is told on every run (tool definitions and fixed prompt text),
 * rendered into committed files under __prompt_surface__/. An upstream merge or an edit that changes
 * the surface fails here until the diff is reviewed and the files are regenerated:
 *   npx vitest run packages/adapters/src/prompt-surface.test.ts -u
 * Why: the first upstream sync silently broke our queue gate, and the prompt text is where such changes hide.
 * Idea taken from Hermes Agent's prompt-surface snapshot (MIT), written fresh for this codebase.
 */
const base = {
  graphicalToolsAllowed: false,
  groupId: null,
  semanticMemoryEnabled: false,
  historyRetrievalEnabled: true,
  messagingChannelRun: false,
  fleetManagement: true,
} as const;

const SCENARIOS = {
  "owner-chat": { ...base, trigger: "user", followUpFromUser: true },
  "unattended-bot-message": { ...base, trigger: "bot_message", followUpFromUser: false },
  "routine-run": { ...base, trigger: "routine", followUpFromUser: false },
  "messaging-channel": {
    ...base,
    trigger: "user",
    messagingChannelRun: true,
    followUpFromUser: true,
  },
} as const;

const sampleSkill = { id: "sample", description: "A sample skill" };
const sampleSkillMd = (name: string, body: string) =>
  `---\nname: ${name}\ndescription: A sample skill\n---\n\n${body}\n`;

const sha = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 12);

function renderTools(name: keyof typeof SCENARIOS): string {
  const tools = selectBuiltinToolsForRun(SCENARIOS[name] as never);
  const bytes = Buffer.byteLength(
    JSON.stringify(
      tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    ),
  );
  const body = [...tools]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(
      (t) =>
        `## ${t.name}\n${t.description}\nschema ${sha(t.inputSchema)} (${Buffer.byteLength(JSON.stringify(t.inputSchema))} bytes)`,
    )
    .join("\n\n");
  return `# Tool surface: ${name}\n${tools.length} tools, ${bytes} bytes of definitions\n\n${body}\n`;
}

describe("prompt surface", () => {
  for (const name of Object.keys(SCENARIOS) as (keyof typeof SCENARIOS)[]) {
    it(`tool definitions: ${name}`, async () => {
      await expect(renderTools(name)).toMatchFileSnapshot(`./__prompt_surface__/tools.${name}.md`);
    });
  }

  it("fixed prompt text", async () => {
    const standing = [
      "# Standing orders",
      "",
      "- [rule r1-example] 2026-11-17: Be brief.",
      "- [decision rate] 2026-11-17: 50K USD per year.",
      "",
    ].join("\n");
    const memory = buildAgentMemoryPrompt([
      { scope: "user", path: "STANDING.md", revision: 1, content: standing },
      {
        scope: "bot",
        path: "MEMORY.md",
        revision: 1,
        updatedAt: "2026-11-17T00:00:00Z",
        content: "Likes short answers.",
      },
    ]).text;
    // Memory ledger on (fork): standing orders, then the ledger block, then durable memory.
    const fact = (area: Fact["area"], status: Fact["status"], text: string) =>
      ({ area, status, text, validFrom: new Date("2026-11-20T00:00:00Z") }) as Fact;
    const ledger = renderPack(
      {
        core: [fact("about", "confirmed", "The owner lives in Dhaka")],
        relevant: [fact("work", "tentative", "Acme invoices are due on the 5th")],
      },
      { coreMaxBytes: 6144, packMaxBytes: 4096 },
    );
    const text = [
      ["VOICE_CALL_INSTRUCTION", VOICE_CALL_INSTRUCTION],
      ["COMPUTER_USE_INSTRUCTION", COMPUTER_USE_INSTRUCTION],
      ["PRIVATE_WORKSPACE_INSTRUCTION", PRIVATE_WORKSPACE_INSTRUCTION],
      // Fork (1.59): on a host computer, the bot's own folder as an absolute path.
      [
        "AGENT_FOLDER_INSTRUCTION (sample)",
        agentFolderInstruction("/home/user/computers/c1/bots/bot"),
      ],
      ["RAKAZO_PLATFORM_INSTRUCTION", RAKAZO_PLATFORM_INSTRUCTION],
      ["TALK_RUN_INSTRUCTION", TALK_RUN_INSTRUCTION],
      ["EVIDENCE_INSTRUCTION", EVIDENCE_INSTRUCTION],
      ["PLAN_FIRST_INSTRUCTION", PLAN_FIRST_INSTRUCTION],
      [
        "skills catalog (sample)",
        formatSkillsCatalogInstruction([
          { name: "Sample", description: "A sample skill", source: "user", readOnly: false },
        ]),
      ],
      ["standing orders block (sample)", renderStandingOrdersBlock(standing)],
      // Fork (1.62): a rule he gave this agent alone, in its own list, under its own heading.
      [
        "standing orders block with the agent's own entries (sample)",
        renderStandingOrdersBlock(
          standing,
          "# Standing orders\n\n- [rule zz-own-example] 2026-11-30: End each CSV with a check row.\n",
        ),
      ],
      // Fork (1.32): skill bodies matched to the task, and skills pinned for every agent.
      [
        "loaded skills block (sample, one whole and one cut)",
        renderLoadedSkills(
          [
            { ...sampleSkill, name: "Sample", content: sampleSkillMd("Sample", "Step one.") },
            {
              ...sampleSkill,
              name: "Long sample",
              content: sampleSkillMd("Long sample", "A line of steps.\n".repeat(40)),
            },
          ],
          600,
        ).text,
      ],
      [
        "pinned skills block (sample)",
        renderPinnedSkills(
          [{ ...sampleSkill, name: "House rules", content: sampleSkillMd("House rules", "Rule.") }],
          1024,
        ).text,
      ],
      ["memory prompt (sample)", memory],
      ["memory prompt with the memory ledger on (sample)", placeLedgerBlock(memory, ledger)],
    ]
      .map(([title, body]) => `## ${title}\n\n${String(body)}`)
      .join("\n\n");
    await expect(`# Fixed prompt text\n\n${text}\n`).toMatchFileSnapshot(
      "./__prompt_surface__/prompts.md",
    );
  });

  // Fork: a run that browses through an MCP browser (the page browser switched off for the
  // deployment) is offered vault_fill and told how to sign in with a saved login.
  it("vault_fill: tool definition and sign-in guidance of an MCP browser run", async () => {
    const disabled = ["browser_act", "browser_navigate", "browser_snapshot"];
    const tools = selectBuiltinToolsForRun({
      ...SCENARIOS["owner-chat"],
      disabledBuiltinTools: disabled,
      vaultFillBrowser: true,
    } as never);
    const tool = tools.find((candidate) => candidate.name === "vault_fill")!;
    expect(
      selectBuiltinToolsForRun(SCENARIOS["owner-chat"] as never).map((t) => t.name),
    ).not.toContain("vault_fill");
    const text = [
      "# vault_fill surface (run with a configured MCP browser, page browser off)",
      "",
      "## tool",
      tool.description,
      "",
      "```json",
      JSON.stringify(tool.inputSchema, null, 2),
      "```",
      "",
      "## sign-in guidance in the tool usage line",
      ...secretGuidance(new Set(disabled), true).map((clause) => `- ${clause}`),
      "",
    ].join("\n");
    await expect(text).toMatchFileSnapshot("./__prompt_surface__/vault-fill.md");
  });

  // Fork (1.44): a Space with the owner's knowledge vault: the four tools, where each is offered,
  // the one guidance clause, and the pinned skill the deployer seeds (ops/knowledge-vault/).
  it("knowledge vault: tools, offering per run kind, guidance clause and pinned skill", async () => {
    const names = (options: Record<string, unknown>) =>
      selectBuiltinToolsForRun(options as never)
        .map((tool) => tool.name)
        .filter((name) => name.startsWith("knowledge_"));
    const vault = { knowledgeVault: { write: true } };
    const tools = selectBuiltinToolsForRun({
      ...SCENARIOS["owner-chat"],
      ...vault,
    } as never).filter((tool) => tool.name.startsWith("knowledge_"));
    const skillFile = readFileSync(
      path.resolve(
        import.meta.dirname,
        "../../../../../ops/knowledge-vault/knowledge-vault.SKILL.md",
      ),
      "utf8",
    );
    const pinned = renderPinnedSkills(
      [{ id: "kv", name: "knowledge-vault", description: "vault", content: skillFile }],
      16_384,
    );
    const text = [
      "# knowledge vault surface (a Space the deployment gives the vault)",
      "",
      "## offered",
      ...(Object.keys(SCENARIOS) as (keyof typeof SCENARIOS)[]).map(
        (name) => `- ${name}: ${names({ ...SCENARIOS[name], ...vault }).join(", ") || "none"}`,
      ),
      `- webhook: ${names({ ...SCENARIOS["owner-chat"], ...vault, trigger: "webhook" }).join(", ")}`,
      `- read-only vault: ${names({ ...SCENARIOS["owner-chat"], knowledgeVault: { write: false } }).join(", ")}`,
      `- no vault: ${names(SCENARIOS["owner-chat"]).join(", ") || "none"}`,
      "",
      "## tools",
      ...tools.flatMap((tool) => [
        `### ${tool.name}`,
        tool.description,
        "",
        "```json",
        JSON.stringify(tool.inputSchema, null, 2),
        "```",
        "",
      ]),
      `## guidance clause in the tool usage line (${Buffer.byteLength(KNOWLEDGE_VAULT_CLAUSE)} bytes)`,
      KNOWLEDGE_VAULT_CLAUSE,
      "",
      `## pinned skill block (${pinned.bytes} bytes)`,
      pinned.text ?? "",
      "",
    ].join("\n");
    await expect(text).toMatchFileSnapshot("./__prompt_surface__/knowledge-vault.md");
  });

  it("every scenario still offers the queue and standing tools it should", () => {
    const owner = selectBuiltinToolsForRun(SCENARIOS["owner-chat"] as never).map((t) => t.name);
    for (const tool of [
      "standing_set",
      "bot_queue",
      "message_bot",
      "search_history",
      "skill_create",
    ]) {
      expect(owner).toContain(tool);
    }
  });
});
