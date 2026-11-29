import { describe, expect, it } from "vitest";
import { persistentComputerInstruction } from "./run-instructions.prompt.js";

/** Fork (1.47): agents are told once that a file they name reaches the person with the reply. */
describe("the named-files sentence", () => {
  const sentence = "A file you name in your final reply is given to the person with that reply";

  it.each([
    [
      "a graphical computer with every tool",
      { heldForTakeover: false, graphicalToolsAllowed: true, graphical: true },
    ],
    [
      "a graphical computer the model cannot see",
      { heldForTakeover: false, graphicalToolsAllowed: false, graphical: true },
    ],
    [
      "a sandbox with files and shell",
      { heldForTakeover: false, graphicalToolsAllowed: false, graphical: false },
    ],
    [
      "a computer with only the shell",
      {
        heldForTakeover: false,
        graphicalToolsAllowed: true,
        graphical: true,
        disabled: new Set(["list_files", "read_file", "write_file", "attach_file"]),
      },
    ],
  ])("is in the instruction for %s, exactly once", (_label, options) => {
    const text = persistentComputerInstruction(options);
    expect(text.split(sentence)).toHaveLength(2);
    expect(text).toContain("never only its folder");
  });

  it("is left out when the agent can write no file, and while a person holds the desktop", () => {
    const none = new Set(["shell", "list_files", "read_file", "write_file", "attach_file"]);
    expect(
      persistentComputerInstruction({
        heldForTakeover: false,
        graphicalToolsAllowed: false,
        graphical: false,
        disabled: none,
      }),
    ).not.toContain(sentence);
    expect(
      persistentComputerInstruction({
        heldForTakeover: true,
        graphicalToolsAllowed: true,
        graphical: true,
      }),
    ).not.toContain(sentence);
  });
});
