import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import type { AdapterContext, ComputerRef } from "@rakazo/adapter-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  botFolderRealPath,
  resolveBotWorkspacePath,
} from "../../computers/screens/computer-support.js";
import { DesktopSandboxProvider } from "../../providers/computer/desktop/desktop-sandbox.js";
import { loadComputerInstructions } from "../assembly/run-assembly-capabilities.js";
import type { RunContext } from "../assembly/run-context.js";
import type { ToolCall } from "./run-tool-gate.js";

vi.mock("../../secrets/bot-secrets.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../secrets/bot-secrets.js")>()),
  shellCommandEnvironment: async () => ({ env: {}, unsetEnv: [], used: [] }),
}));

const { computerTools } = await import("./run-tools-computer.js");
const { fileTools } = await import("./run-tools-files.js");

/**
 * Fork (1.59). On a host computer the shell's ~ is the computer user's home, not the bot's
 * folder, so a bot that searched ~ for its own files missed them. The bot is told its folder as
 * an absolute path, its shell gets AGENT_HOME, and the file tools read ~/x from that folder.
 */
const BOT = "bot-1";
const context = {
  operationId: "op",
  traceId: "trace",
  spaceId: "space-1",
  userId: "user-1",
  signal: new AbortController().signal,
} as AdapterContext;

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "agent-home-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function hostTeamComputer() {
  const provider = new DesktopSandboxProvider({ root });
  const computer = await provider.provision({ botId: "team-1", homePath: "" }, context);
  const home = computer.providerRef as string;
  const folder = path.join(home, "bots", BOT);
  await mkdir(folder, { recursive: true });
  await mkdir(path.join(home, "shared"), { recursive: true });
  await writeFile(path.join(folder, "plan-v5.md"), "today: write the brief");
  return { provider, computer, home, folder };
}

function runCtx(
  provider: DesktopSandboxProvider,
  computer: ComputerRef,
  workspace: string | undefined,
) {
  return {
    deps: {
      prisma: {},
      secretStore: {},
      events: { append: async () => undefined },
      sandbox: provider,
      artifacts: {},
    },
    run: { id: "run-1", spaceId: "space-1" },
    runId: "run-1",
    bot: { id: BOT },
    thread: { id: "thread-1" },
    source: {},
    context,
    secrets: [],
    tools: { offered: [{ name: "shell" }] },
    computer: {
      mode: "team",
      graphical: false,
      kind: "desktop",
      stored: { id: "computer-1", kind: "desktop" },
      lazy: { ready: true },
      checkpoint: { markDirty: () => undefined },
      get: async () => computer,
      modelSeesImages: false,
      hostEnvironment: {
        platform: process.platform,
        home: homedir(),
        shell: "/bin/sh",
        ...(workspace ? { workspace } : {}),
      },
    },
  } as unknown as RunContext;
}

function call(name: string, args: Record<string, unknown>): ToolCall {
  return {
    name,
    args,
    executionId: "exec-1",
    observer: { onShellStillRunning: () => undefined },
    finish: async (value: unknown) => value,
  } as unknown as ToolCall;
}

async function shell(ctx: RunContext, command: string): Promise<string> {
  const result = (await computerTools.shell!(ctx, call("shell", { command }))) as {
    output?: string;
    stdout?: string;
    exitCode?: number;
  };
  return JSON.stringify(result);
}

describe.skipIf(process.platform === "win32")("an agent's own folder on a host computer", () => {
  it("a shell command gets AGENT_HOME = its folder, starts there, and keeps the host HOME", async () => {
    const { provider, computer, home, folder } = await hostTeamComputer();
    const ctx = runCtx(provider, computer, home);
    const out = await shell(
      ctx,
      'printf "agent=%s\\n" "$AGENT_HOME"; printf "pwd=%s\\n" "$(pwd -P)"; printf "home=%s\\n" "$HOME"; ls "$AGENT_HOME"',
    );
    const real = await import("node:fs/promises").then((fs) => fs.realpath(folder));
    expect(out).toContain(`agent=${folder}`);
    expect(out).toContain(`pwd=${real}`);
    // HOME stays the host user's: their git, ssh and browser setup keep working.
    expect(out).toContain(`home=${process.env.HOME ?? homedir()}`);
    expect(out).toContain("plan-v5.md");
    // The search the live routine ran, rooted at the named folder instead of ~, finds the file.
    const found = await shell(ctx, 'find "$AGENT_HOME" -maxdepth 4 -name plan-v5.md');
    expect(found).toContain(path.join(folder, "plan-v5.md"));
  });

  it("without the computer's real path the shell gets no AGENT_HOME (unchanged)", async () => {
    const { provider, computer } = await hostTeamComputer();
    const out = await shell(
      runCtx(provider, computer, undefined),
      'printf "agent=[%s]" "$AGENT_HOME"',
    );
    expect(out).toContain("agent=[]");
  });

  it("file tools read ~/x and $AGENT_HOME/x from the agent's folder", async () => {
    const { provider, computer, home, folder } = await hostTeamComputer();
    const ctx = runCtx(provider, computer, home);
    for (const requested of [
      "~/plan-v5.md",
      "$AGENT_HOME/plan-v5.md",
      ["$", "{AGENT_HOME}/plan-v5.md"].join(""),
    ]) {
      await expect(
        fileTools.read_file!(ctx, call("read_file", { path: requested })),
      ).resolves.toMatchObject({ content: "today: write the brief" });
    }
    await fileTools.write_file!(ctx, call("write_file", { path: "~/coach-log.md", content: "ok" }));
    await expect(readFile(path.join(folder, "coach-log.md"), "utf8")).resolves.toBe("ok");
    await expect(
      fileTools.list_files!(ctx, call("list_files", { path: "~" })),
    ).resolves.toMatchObject({
      entries: expect.arrayContaining([expect.objectContaining({ path: "bots/bot-1/plan-v5.md" })]),
    });
  });
});

describe("~ in a file tool path", () => {
  it("is the agent's folder when the computer reports its real home path", () => {
    const real = "/srv/computers/team-1";
    expect(resolveBotWorkspacePath("team", BOT, "~", real)).toBe("bots/bot-1");
    expect(resolveBotWorkspacePath("team", BOT, "~/plan.md", real)).toBe("bots/bot-1/plan.md");
    expect(resolveBotWorkspacePath("team", BOT, "~/notes/../plan.md", real)).toBe(
      "bots/bot-1/plan.md",
    );
    expect(resolveBotWorkspacePath("team", BOT, "~/../../shared/a.md", real)).toBe("shared/a.md");
    expect(() => resolveBotWorkspacePath("team", BOT, "~/../bot-2/x", real)).toThrow(
      /your folder \/srv\/computers\/team-1\/bots\/bot-1/,
    );
    expect(resolveBotWorkspacePath("dedicated", BOT, "~/plan.md", real)).toBe("/plan.md");
    // The absolute path the agent is told still maps back.
    expect(resolveBotWorkspacePath("team", BOT, `${real}/bots/bot-1/plan.md`, real)).toBe(
      "bots/bot-1/plan.md",
    );
  });

  it("keeps meaning the computer home on a sandbox whose shell ~ is that home", () => {
    expect(resolveBotWorkspacePath("team", BOT, "~/notes/x.md")).toBe("notes/x.md");
    expect(resolveBotWorkspacePath("team", BOT, "~")).toBe("");
  });

  it("is the computer home again when FILE_TOOL_SHELL_PATHS is off", () => {
    const previous = process.env.FILE_TOOL_SHELL_PATHS;
    process.env.FILE_TOOL_SHELL_PATHS = "0";
    try {
      expect(resolveBotWorkspacePath("team", BOT, "~/plan.md", "/srv/c")).toBe("plan.md");
    } finally {
      if (previous === undefined) delete process.env.FILE_TOOL_SHELL_PATHS;
      else process.env.FILE_TOOL_SHELL_PATHS = previous;
    }
  });

  it("names the folder the way the platform does on Windows and POSIX", () => {
    expect(botFolderRealPath("team", "b", "/srv/c/")).toBe("/srv/c/bots/b");
    expect(botFolderRealPath("dedicated", "b", "/srv/c")).toBe("/srv/c");
    expect(botFolderRealPath("team", "b", "C:\\Users\\u\\rakazo\\c1")).toBe(
      "C:\\Users\\u\\rakazo\\c1\\bots\\b",
    );
  });
});

describe("the prompt names the agent's folder", () => {
  async function instructions(workspace: string | undefined, mode: "team" | "dedicated") {
    const hold = {
      deps: {
        sandbox: {
          environment: async () => ({
            platform: "linux",
            home: "/home/owner",
            shell: "/bin/bash",
            ...(workspace ? { workspace } : {}),
          }),
        },
      },
      takeover: { heldForTakeover: false },
    };
    const parts = {
      records: { bot: { id: BOT } },
      connected: { context },
      computer: {
        computerKind: "desktop",
        computerMode: mode,
        graphical: false,
        runComputer: undefined,
        storedComputer: { id: "c1", homeKey: "team-1", providerRef: workspace ?? "host:team-1" },
      },
      capabilities: { disabledBuiltinTools: new Set<string>(), graphicalToolsAllowed: false },
      tools: { tools: [] },
    };
    return loadComputerInstructions(hold as never, parts as never);
  }

  it("as an absolute path next to the workspace text, and says ~ is not it", async () => {
    const team = await instructions("/srv/computers/team-1", "team");
    expect(team.workspaceInstruction).toContain(
      'Your own folder is "/srv/computers/team-1/bots/bot-1" ($AGENT_HOME in shell commands)',
    );
    expect(team.workspaceInstruction).toContain("~ is the computer user's home, not your folder");
    const own = await instructions("/srv/computers/solo", "dedicated");
    expect(own.workspaceInstruction).toContain('Your own folder is "/srv/computers/solo"');
  });

  it("adds nothing when the computer does not report its real path", async () => {
    const team = await instructions(undefined, "team");
    expect(team.workspaceInstruction).not.toContain("Your own folder is");
  });
});
