import { describe, expect, it } from "vitest";
import type { ChatTaskGateRun } from "./chat-task-gate.js";
import { CHAT_TASK_WAITS_ON_PERSON, chatTaskBlock } from "./chat-task-gate.js";

const at = (ms: number) => new Date(1_800_000_000_000 + ms);

function run(id: string, extra: Partial<ChatTaskGateRun> = {}): ChatTaskGateRun {
  return {
    id,
    botId: "bot",
    threadId: "chat",
    taskId: `task-${id}`,
    trigger: "user",
    chatTask: true,
    createdAt: at(Number(id.replace(/\D/g, "")) || 0),
    ...extra,
  };
}

describe("chatTaskBlock (FORK 1.42 capacity, 1.48 queue order and queued sends)", () => {
  it("holds a chat task while the chat is full and lets it go with a free slot", () => {
    const working = [run("w1", { chatTask: false }), run("w2"), run("w3")];
    expect(chatTaskBlock(run("c9"), 3, working, [run("c9")])).toBe("chat tasks full");
    expect(chatTaskBlock(run("c9"), 3, working.slice(1), [run("c9")])).toBeUndefined();
  });

  it("starts the waiting line oldest first", () => {
    const queued = [run("q1"), run("q2")];
    expect(chatTaskBlock(queued[1]!, 3, [], queued)).toBe("older chat task first");
    expect(chatTaskBlock(queued[0]!, 3, [], queued)).toBeUndefined();
  });

  it("follows the order the person gave over creation time", () => {
    const first = run("q1", { queueOrder: 2 });
    const second = run("q2", { queueOrder: 1 });
    const untouched = run("q0");
    const queued = [first, second, untouched];
    expect(chatTaskBlock(second, 3, [], queued)).toBeUndefined();
    expect(chatTaskBlock(first, 3, [], queued)).toBe("older chat task first");
    // Never arranged = behind every arranged one, however old.
    expect(chatTaskBlock(untouched, 3, [], queued)).toBe("older chat task first");
  });

  it("a queued send waits for the work in flight even with slots free", () => {
    const held = run("q5", { queueHeld: true });
    expect(chatTaskBlock(held, 3, [run("w1", { chatTask: false })], [held])).toBe(
      "queued behind working tasks",
    );
    expect(chatTaskBlock(held, 3, [], [held])).toBeUndefined();
  });

  it("a new task still runs beside the work when an earlier item only waits for an idle chat", () => {
    const held = run("q1", { queueHeld: true });
    const fresh = run("q2");
    const working = [run("w1", { chatTask: false })];
    expect(chatTaskBlock(fresh, 3, working, [held, fresh])).toBeUndefined();
    // Idle chat: the earlier queued item is next, the later task does not jump it.
    expect(chatTaskBlock(fresh, 3, [], [held, fresh])).toBe("older chat task first");
    expect(chatTaskBlock(held, 3, [], [held, fresh])).toBeUndefined();
  });

  it("one at a time (capacity 1) runs the line strictly in order", () => {
    const a = run("q1", { queueHeld: true });
    const b = run("q2");
    const c = run("q3", { queueHeld: true });
    const line = [a, b, c];
    const busy = [run("w1", { chatTask: false })];
    for (const item of line) expect(chatTaskBlock(item, 1, busy, line)).toBeDefined();
    expect(chatTaskBlock(a, 1, [], line)).toBeUndefined();
    expect(chatTaskBlock(b, 1, [], line)).toBe("older chat task first");
    expect(chatTaskBlock(c, 1, [], line)).toBe("older chat task first");
  });

  it("in a one-at-a-time chat a task waits behind an earlier one that waits on the person (integration 1129)", () => {
    const asked = run("w1", { chatTask: false });
    const next = run("q5", { queueHeld: true });
    // Parallel mode passes no waiting runs: the next task starts, as before.
    expect(chatTaskBlock(next, 3, [], [next])).toBeUndefined();
    expect(chatTaskBlock(next, 1, [], [next], [asked])).toBe(CHAT_TASK_WAITS_ON_PERSON);
    // A question of a later task, of another chat or of the same task holds nothing.
    expect(chatTaskBlock(next, 1, [], [next], [run("w9", { chatTask: false })])).toBeUndefined();
    expect(chatTaskBlock(next, 1, [], [next], [{ ...asked, threadId: "other" }])).toBeUndefined();
    expect(chatTaskBlock(next, 1, [], [next], [{ ...asked, taskId: next.taskId }])).toBeUndefined();
    // A helper's or a side reply's question is not a task in front.
    expect(chatTaskBlock(next, 1, [], [next], [{ ...asked, trigger: "helper" }])).toBeUndefined();
  });

  it("never holds a run that is not a chat task, and ignores other chats and its own task", () => {
    expect(chatTaskBlock(run("p1", { chatTask: false }), 1, [run("w1")], [])).toBeUndefined();
    const other = run("w1", { threadId: "elsewhere" });
    const own = run("w2", { taskId: "task-c1" });
    expect(chatTaskBlock(run("c1"), 1, [other, own], [run("c1")])).toBeUndefined();
  });
});
