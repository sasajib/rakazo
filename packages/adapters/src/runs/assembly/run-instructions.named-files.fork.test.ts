import { describe, expect, it } from "vitest";
import { namedFilesInstruction, persistentComputerInstruction } from "./run-instructions.prompt.js";

/** Fork (1.47): agents are told once that a file they name reaches the person with the reply. */
describe("the named-files sentence", () => {
  const sentence = "A file you name in your final reply is given to the person with that reply";

  it("is given to a run whose agent can write a file, with the shell or a file tool", () => {
    expect(namedFilesInstruction({ heldForTakeover: false })).toContain(sentence);
    expect(namedFilesInstruction({ heldForTakeover: false })).toContain("never only its folder");
    expect(
      namedFilesInstruction({
        heldForTakeover: false,
        disabled: new Set(["list_files", "read_file", "write_file", "attach_file"]),
      }),
    ).toContain(sentence);
    expect(
      namedFilesInstruction({ heldForTakeover: false, disabled: new Set(["shell"]) }),
    ).toContain(sentence);
  });

  it("is left out when the agent can write no file, and while a person holds the desktop", () => {
    const none = new Set(["shell", "list_files", "read_file", "write_file", "attach_file"]);
    expect(namedFilesInstruction({ heldForTakeover: false, disabled: none })).toBe("");
    expect(namedFilesInstruction({ heldForTakeover: true })).toBe("");
  });

  it("is added after the computer paragraph, which itself stays as upstream wrote it", () => {
    const paragraph = persistentComputerInstruction({
      heldForTakeover: false,
      graphicalToolsAllowed: false,
      graphical: false,
    });
    expect(paragraph).not.toContain(sentence);
    const told = `${paragraph}${namedFilesInstruction({ heldForTakeover: false })}`;
    expect(told.split(sentence)).toHaveLength(2);
    expect(told).toMatch(/shell\. A file you name/);
  });
});
