import { readFile } from "node:fs/promises";
import { beforeEach, describe, expect, it } from "vitest";
import { runTicket } from "../src/agent.js";
import { PR_BODY_MAX, prBody } from "../src/github.js";
import { handoffNote, handoffPath, readTrace, timeline } from "../src/handoff.js";
import { ScriptedProvider, textReply, toolCall } from "../src/llm/scripted.js";
import type { RunState } from "../src/state.js";
import { Tracer, type TraceEvent, type TraceLine } from "../src/trace.js";
import type { Ticket } from "../src/types.js";
import { makeFixtureRepo } from "../evals/harness.js";

const ticket: Ticket = { id: "LEDGER-1", title: "splitEvenly loses cents", body: "Shares must add up to the total." };

const line = (e: TraceEvent): TraceLine => ({ ts: "2026-01-01T00:00:00.000Z", runId: "r", ...e });

function failedState(): RunState {
  return {
    version: 2,
    runId: "ledger--ledger-1",
    ticket,
    engine: "tool-loop",
    repos: [{ name: "ledger", repoRoot: "/src/ledger", worktreeDir: "/home/worktrees/run/ledger", branch: "t2pr/ledger-1", baseBranch: "main" }],
    status: "gates_failed",
    messages: [],
    steps: 7,
    usage: { inputTokens: 1000, outputTokens: 234 },
    fixAttempts: 2,
    gates: [
      { name: "has_changes", passed: true, detail: "2 files changed" },
      { name: "check:test", passed: false, detail: "`npm test` failed (exit 1)\nAssertionError: 1 !== 2" },
    ],
    summary: "Tried to fix the split.",
    error: "not ready after 2 fix attempts: check:test: `npm test` failed (exit 1)",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("handoffNote", () => {
  it("names the failed gate and says how to continue", () => {
    const note = handoffNote(failedState(), [line({ type: "gate", name: "check:test", passed: false, detail: "boom" })]);

    expect(note).toContain("Status: gates_failed");
    expect(note).toContain("**check:test**: `npm test` failed (exit 1)");
    expect(note).not.toContain("AssertionError"); // first detail line only
    expect(note).toContain("uncommitted changes");
    expect(note).toContain("cd /home/worktrees/run/ledger");
    expect(note).toContain("`t2pr run`");
    expect(note).toContain("`--fresh`");
    expect(note).toContain("Fix attempts: 2");
  });

  it("tells a failed run to resume from the checkpoint", () => {
    const note = handoffNote({ ...failedState(), status: "failed", gates: [], error: "budget: step budget" }, []);
    expect(note).toContain("Stopped because: budget: step budget");
    expect(note).toContain("resume from the last checkpoint");
  });
});

describe("timeline", () => {
  it("never contains tool or agent output", () => {
    const text = timeline([
      line({ type: "tool_call", step: 1, tool: "read_file", input: { path: "src/money.js" }, ok: true, ms: 3, output: "SECRET_MARKER file body" }),
      line({ type: "external_agent", step: 2, command: "agent", code: 0, timedOut: false, ms: 1500, output: "SECRET_MARKER chatter" }),
      line({ type: "gate", name: "check:test", passed: false, detail: "failed\nSECRET_MARKER test log" }),
    ]);
    expect(text).toContain("read_file src/money.js");
    expect(text.split("\n")).toHaveLength(5); // fence, three events, fence
    expect(text).not.toContain("SECRET_MARKER");
  });

  it("keeps the last 200 events and says so", () => {
    const events = Array.from({ length: 250 }, (_, i) =>
      line({ type: "tool_call", step: i, tool: "read_file", input: { path: `f${i}` }, ok: true, ms: 1, output: "" }),
    );
    const text = timeline(events);
    expect(text).toContain("last 200 of 250 events");
    expect(text).not.toContain("read_file f49\n");
    expect(text).toContain("read_file f50\n");
    expect(text).toContain("read_file f249");
  });
});

describe("prBody", () => {
  it("stays under the size cap with a huge trace, dropping the oldest events", () => {
    const events = Array.from({ length: 5000 }, (_, i) =>
      line({ type: "fix_attempt", attempt: i, reasons: [`reason ${i} ${"x".repeat(2000)}`] }),
    );
    const state = failedState();
    const body = prBody(state, state.repos[0]!, events);

    expect(body.length).toBeLessThan(PR_BODY_MAX);
    expect(body).toContain("<details><summary>Run timeline</summary>");
    expect(body).toContain("fix attempt 4999");
    expect(body).not.toContain("fix attempt 4800:");
    expect(body).toContain("of 5000 events");
    expect(body.trimEnd().endsWith("merge low-risk changes here._")).toBe(true);
  });
});

describe("runTicket handoff", () => {
  let repo: string;

  beforeEach(async () => {
    ({ repo } = await makeFixtureRepo());
  });

  it("writes handoff.md for a successful dry run", async () => {
    const provider = new ScriptedProvider([
      toolCall("t1", "read_file", { path: "src/money.js" }),
      toolCall("t2", "write_file", { path: "NOTES.md", content: "notes\n" }),
      toolCall("t3", "finish", { summary: "Added notes." }),
    ]);
    const reviewer = new ScriptedProvider([textReply('{"verdict":"approve","issues":[]}')]);
    const { state } = await runTicket({ repoRoot: repo, ticket, provider, reviewer, dryRun: true });
    expect(state.status).toBe("ready");

    const note = await readFile(handoffPath(state.runId), "utf8");
    expect(note).toContain("Status: ready");
    expect(note).toContain(state.repos[0]!.commitSha!);
    expect(note).toContain(`cd ${state.repos[0]!.worktreeDir}`);
    expect(note).toContain("run_finished");
    expect(note).not.toContain("export function"); // read_file output stays out
  });

  it("writes handoff.md for a run that exhausts its fix attempts", async () => {
    const provider = new ScriptedProvider([
      toolCall("n1", "finish", { summary: "nothing" }),
      toolCall("n2", "finish", { summary: "nothing" }),
    ]);
    const reviewer = new ScriptedProvider([]);
    const { state } = await runTicket({
      repoRoot: repo, ticket, provider, reviewer, dryRun: true, config: { maxFixAttempts: 1 },
    });
    expect(state.status).toBe("gates_failed");

    const note = await readFile(handoffPath(state.runId), "utf8");
    expect(note).toContain("Status: gates_failed");
    expect(note).toContain("**has_changes**: no changes were made");
    expect(note).toContain("no changes");
    expect(note).toContain("fix attempt 1");
    expect(note).toContain("`--fresh`");
  });

  it("reads back what the tracer wrote and skips a half-written line", async () => {
    const tracer = new Tracer("partial");
    await tracer.emit({ type: "review", verdict: "approve", issues: [] });
    const { appendFile } = await import("node:fs/promises");
    await appendFile(tracer.path, '{"type":"gate","na');
    expect((await readTrace("partial")).map((e) => e.type)).toEqual(["review"]);
  });
});
