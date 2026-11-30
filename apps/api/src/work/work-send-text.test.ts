import { describe, expect, it } from "vitest";
import { workSendText } from "./work-ledger.js";

/** Fork (FORK.md 1.60): his typed answer on a work card goes to the agent with the reopen. */
describe("workSendText", () => {
  it("puts his answer before the request quote", () => {
    const text = workSendText({
      title: "Deal paper",
      request: "draft the deal paper",
      reason: "reopen",
      ownerSays: "  Follow up on Thursday at 10am ",
    });
    expect(text).toContain('My answer: "Follow up on Thursday at 10am"');
    expect(text.indexOf("My answer:")).toBeLessThan(text.indexOf("What I asked at the time"));
    expect(text.startsWith("Please pick this up again and finish it: Deal paper")).toBe(true);
  });

  it("without an answer the text is as before", () => {
    const text = workSendText({ title: "Fix it", request: "Fix it", reason: "reopen" });
    expect(text).not.toContain("My answer");
    expect(
      workSendText({ title: "Fix it", request: "Fix it", reason: "reopen", ownerSays: " " }),
    ).toBe(text);
  });
});
