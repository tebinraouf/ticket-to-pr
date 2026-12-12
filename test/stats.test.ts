import { describe, expect, it } from "vitest";
import type { RunState } from "../src/state.js";
import { computeStats, formatStats } from "../src/stats.js";

const run = (over: Partial<RunState>): RunState => ({
  version: 2,
  runId: "r",
  ticket: { id: "T-1", title: "t", body: "" },
  engine: "tools",
  repos: [],
  status: "ready",
  messages: [],
  steps: 4,
  usage: { inputTokens: 900, outputTokens: 100 },
  fixAttempts: 0,
  gates: [],
  createdAt: "",
  updatedAt: "",
  ...over,
});

describe("computeStats", () => {
  it("counts delivery, first pass, tokens and why runs stopped", () => {
    const s = computeStats([
      run({}),
      run({ status: "pr_opened", fixAttempts: 1 }),
      run({ status: "gates_failed", gates: [{ name: "api/check:test", passed: false, detail: "" }, { name: "api/diff_size", passed: true, detail: "" }] }),
      run({ status: "failed", engine: "external", usage: { inputTokens: 0, outputTokens: 0 }, gates: [{ name: "web/check:test", passed: false, detail: "" }] }),
      run({ status: "running" }),
    ]);
    expect(s).toMatchObject({ runs: 5, running: 1, delivered: 2, firstPass: 1, notDelivered: 2, totalTokens: 3000, avgTokens: 1000, runsWithoutTokens: 1 });
    expect(s.stopReasons).toEqual([{ name: "check:test", count: 2 }]);
    expect(s.byEngine).toEqual({ tools: { runs: 3, delivered: 2 }, external: { runs: 1, delivered: 0 } });
    expect(formatStats(s)).toContain("delivered:     2/4 (50%)");
  });

  it("says why runs without a failed gate stopped, and prices the ones it can", () => {
    const s = computeStats(
      [run({ status: "failed", error: "budget: step budget of 40 exhausted" }), run({ status: "failed", error: "boom" }), run({ status: "gates_failed" }), run({})],
      { tools: { input: 10, output: 100 } },
    );
    expect(s.stopReasons.map((r) => r.name).sort()).toEqual(["budget", "engine or harness error", "review: changes requested"]);
    expect(s.cost).toBeCloseTo(4 * (0.009 + 0.01));
    expect(formatStats(s)).toContain("$0.08 total, $0.08 per delivered run");
  });

  it("handles no runs", () => {
    expect(formatStats(computeStats([]))).toContain("delivered:     0/0 (n/a)");
  });
});
