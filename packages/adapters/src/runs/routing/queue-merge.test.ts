import { describe, expect, it, vi } from "vitest";
import type { FetchLike } from "../../memory-ledger/embeddings.js";
import { queueConfig } from "./queue-config.js";
import { writeMergedBrief } from "./queue-merge.js";

const env = {
  MESSAGE_ROUTING_JUDGE_URL: "http://judge.test/v1",
  MESSAGE_ROUTING_JUDGE_MODEL: "fixture",
};
const texts = ["Write 4 taglines for the launch", 'Save them as "taglines.md"'];
const plain = '1. Write 4 taglines for the launch\n\n2. Save them as "taglines.md"';

function answering(content: string, status = 200): FetchLike {
  return (async () =>
    new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }), {
      status,
      headers: { "content-type": "application/json" },
    })) as unknown as FetchLike;
}

describe("writeMergedBrief (FORK 1.48)", () => {
  it("uses the model's brief when it keeps every literal", async () => {
    const brief = 'One task: 1. write 4 taglines for the launch; 2. save them as "taglines.md".';
    const fetchImpl = vi.fn(answering(brief));
    const result = await writeMergedBrief(texts, queueConfig({}), { fetchImpl, env });
    expect(result).toMatchObject({ basis: "model", brief, model: "fixture" });
    const sent = JSON.parse(
      String(
        (fetchImpl.mock.calls[0] as unknown[])[1] &&
          ((fetchImpl.mock.calls[0] as unknown[])[1] as { body: string }).body,
      ),
    ) as {
      messages: Array<{ role: string; content: string }>;
    };
    // The requests travel as data in the user turn, never inside the instructions.
    expect(sent.messages[0]!.content).not.toContain("taglines");
    expect(JSON.parse(sent.messages[1]!.content).requests).toHaveLength(2);
  });

  it("falls back to the requests in order when the brief lost something", async () => {
    const result = await writeMergedBrief(texts, queueConfig({}), {
      fetchImpl: answering("One task: write some taglines and save them."),
      env,
    });
    expect(result).toMatchObject({ basis: "unusable", brief: plain });
  });

  it("falls back on an error answer, on a thrown call and with no model configured", async () => {
    expect(
      await writeMergedBrief(texts, queueConfig({}), { fetchImpl: answering("x", 500), env }),
    ).toMatchObject({ basis: "error", brief: plain });
    const throwing = (async () => {
      throw new Error("connection refused");
    }) as unknown as FetchLike;
    expect(
      await writeMergedBrief(texts, queueConfig({}), { fetchImpl: throwing, env }),
    ).toMatchObject({ basis: "error", brief: plain });
    expect(
      await writeMergedBrief(texts, queueConfig({}), { fetchImpl: answering("x"), env: {} }),
    ).toMatchObject({ basis: "no_model", brief: plain });
  });

  it("never waits past its timeout", async () => {
    const hanging = ((_url: string, init?: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      })) as unknown as FetchLike;
    const started = Date.now();
    const result = await writeMergedBrief(
      texts,
      queueConfig({ CHAT_QUEUE_MERGE_TIMEOUT_MS: "1000" }),
      { fetchImpl: hanging, env },
    );
    expect(result).toMatchObject({ basis: "timeout", brief: plain });
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it("asks no model when switched off or when there is one request", async () => {
    const fetchImpl = vi.fn(answering("x"));
    expect(
      await writeMergedBrief(texts, queueConfig({ CHAT_QUEUE_MERGE_MODEL: "0" }), {
        fetchImpl,
        env,
      }),
    ).toMatchObject({ basis: "off", brief: plain });
    expect(await writeMergedBrief(["only"], queueConfig({}), { fetchImpl, env })).toMatchObject({
      basis: "single",
      brief: "only",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
