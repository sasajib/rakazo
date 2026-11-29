import { afterEach, describe, expect, it, vi } from "vitest";
import { artifactsConfig } from "./artifacts-config.js";
import { judgeDeliverables } from "./deliverable-judge.js";

const env = {
  MEMORY_LEDGER_MODEL_URL: "http://judge.test/v1",
  MEMORY_LEDGER_MODEL: "small",
  MEMORY_LEDGER_MODEL_API_KEY: "k",
};
const config = artifactsConfig({ ARTIFACT_JUDGE_TIMEOUT_MS: "500" });
const files = [
  { path: "REPORT.md", size: 1000, namedInReply: true, writtenByRun: true },
  { path: "build.log", size: 9000, namedInReply: false, writtenByRun: true },
  { path: "final/logo.png", size: 300, namedInReply: false, writtenByRun: true },
];
const answer = (content: string) =>
  vi.fn(
    async () =>
      new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 }),
  );

afterEach(() => vi.restoreAllMocks());

describe("the deliverable judge", () => {
  it("uses the model's pick: a file the reply did not name can be chosen, a named one dropped", async () => {
    const fetchImpl = answer('{"deliverables":[1,3],"confidence":0.9}');
    const result = await judgeDeliverables("Done, see REPORT.md", files, config, {
      fetchImpl: fetchImpl as never,
      env,
    });
    expect(result.verdict).toBe("judge");
    expect(result.picked.map((file) => file.path)).toEqual(["REPORT.md", "final/logo.png"]);
    const body = JSON.parse(
      String((fetchImpl.mock.calls[0] as unknown as [string, { body: string }])[1].body),
    );
    // Paths and sizes go to the model; no file content does.
    expect(body.messages[1].content).toContain("build.log");
  });

  it.each([
    ["an answer that is not JSON", "sure, the report"],
    ["a file number that does not exist", '{"deliverables":[7],"confidence":0.9}'],
    ["low confidence", '{"deliverables":[2],"confidence":0.2}'],
  ])("falls back to the files the reply names on %s", async (_label, content) => {
    const result = await judgeDeliverables("Done, see REPORT.md", files, config, {
      fetchImpl: answer(content) as never,
      env,
    });
    expect(result.verdict).toBe("default_unusable");
    expect(result.picked.map((file) => file.path)).toEqual(["REPORT.md"]);
  });

  it("falls back when the model errors, hangs past the limit, or is not configured", async () => {
    const failing = vi.fn(async () => new Response("no", { status: 500 }));
    const hanging = vi.fn(
      (_url: string, init: { signal?: AbortSignal }) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    for (const fetchImpl of [failing, hanging]) {
      const started = Date.now();
      const result = await judgeDeliverables("see REPORT.md", files, config, {
        fetchImpl: fetchImpl as never,
        env,
      });
      expect(result.verdict).toBe("default_error");
      expect(result.picked.map((file) => file.path)).toEqual(["REPORT.md"]);
      expect(Date.now() - started).toBeLessThan(3_000);
    }
    const none = await judgeDeliverables("see REPORT.md", files, config, { env: {} });
    expect(none.verdict).toBe("default_no_endpoint");
    expect(none.picked.map((file) => file.path)).toEqual(["REPORT.md"]);
  });

  it("has a kill switch", async () => {
    const fetchImpl = answer('{"deliverables":[2]}');
    const result = await judgeDeliverables(
      "see REPORT.md",
      files,
      artifactsConfig({ ARTIFACT_JUDGE: "0" }),
      {
        fetchImpl: fetchImpl as never,
        env,
      },
    );
    expect(result.verdict).toBe("default_off");
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result.picked.map((file) => file.path)).toEqual(["REPORT.md"]);
  });
});
