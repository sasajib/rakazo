import { describe, expect, it } from "vitest";
import { otherTasksMessageIds, resumeOtherTasksNote } from "./resume-other-tasks.js";

// Live fix 1129d (D1): the run waited on a card while two other tasks ran in the same chat.
describe("a resumed turn leaves out the messages other tasks took up", () => {
  const rows = [
    { id: "own-request", runId: "paused" },
    { id: "side-1", runId: "side-run-1" },
    { id: "side-1-reply", runId: "side-run-1" },
    { id: "side-2", runId: null },
    { id: "side-2-reply", runId: "side-run-2" },
    { id: "steer", runId: "paused" },
    { id: "loose", runId: null },
  ];
  const prisma = {
    message: {
      findMany: async ({ where }: { where: { id: { in: string[] } } }) =>
        rows.filter((row) => where.id.in.includes(row.id)),
    },
    run: {
      findMany: async () => [{ sourceMessageId: "side-2" }],
    },
  } as never;
  it("drops what other runs started from or wrote; keeps its own and unclaimed messages", async () => {
    const history = rows.map((row) => ({ id: row.id, role: "user" as const, content: row.id }));
    expect(await otherTasksMessageIds(prisma, { id: "paused", threadId: "t" }, history)).toEqual([
      "side-1",
      "side-1-reply",
      "side-2",
      "side-2-reply",
    ]);
    expect(await otherTasksMessageIds(prisma, { id: "paused", threadId: "t" }, [])).toEqual([]);
  });
  it("tells the resumed run once, only when something was left out", () => {
    expect(resumeOtherTasksNote(0)).toBeUndefined();
    expect(resumeOtherTasksNote(4)).toContain("4 other messages");
    expect(resumeOtherTasksNote(1)).toContain("1 other message in this chat was");
  });
});
