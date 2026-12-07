import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { beforeEach, describe, expect, it } from "vitest";
import { runTicket } from "../src/agent.js";
import { git } from "../src/exec.js";
import { ScriptedProvider, textReply, toolCall } from "../src/llm/scripted.js";
import { loadState } from "../src/state.js";
import type { CompletionResponse, Ticket } from "../src/types.js";
import { makeFixtureRepo } from "../evals/harness.js";

const ticket: Ticket = {
  id: "LEDGER-1",
  title: "splitEvenly loses cents",
  body: "Shares must add up to the total.",
};

const FIXED_MONEY = `export function add(a, b) {
  return a + b;
}

export function formatCents(cents) {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100);
  const rest = String(abs % 100).padStart(2, "0");
  return \`\${sign}$\${dollars}.\${rest}\`;
}

export function splitEvenly(total, parts) {
  if (!Number.isInteger(parts) || parts < 1) throw new RangeError("parts must be a positive integer");
  const share = Math.floor(total / parts);
  const remainder = total - share * parts;
  return Array.from({ length: parts }, (_, i) => share + (i < remainder ? 1 : 0));
}
`;

const NEW_TEST = `import { test } from "node:test";
import assert from "node:assert/strict";
import { splitEvenly } from "../src/money.js";

test("splitEvenly keeps every cent", () => {
  assert.deepEqual(splitEvenly(1000, 3), [334, 333, 333]);
});
`;

const BROKEN_TEST = `import { test } from "node:test";
import assert from "node:assert/strict";
test("fails", () => assert.equal(1, 2));
`;

const approve = () => new ScriptedProvider([textReply('{"verdict":"approve","issues":[]}')]);

/** The scripted "good engineer" sequence for LEDGER-1. */
function happyPath(): CompletionResponse[] {
  return [
    toolCall("t1", "read_file", { path: "src/money.js" }),
    toolCall("t2", "write_file", { path: "src/money.js", content: FIXED_MONEY }),
    toolCall("t3", "write_file", { path: "test/split.test.js", content: NEW_TEST }),
    toolCall("t4", "run_command", { name: "test" }),
    toolCall("t5", "finish", { summary: "Distribute leftover cents so shares sum to the total." }),
  ];
}

async function traceTypes(path: string): Promise<string[]> {
  const text = await readFile(path, "utf8");
  return text.trim().split("\n").map((l) => (JSON.parse(l) as { type: string }).type);
}

describe("runTicket", () => {
  let repo: string;

  beforeEach(async () => {
    ({ repo } = await makeFixtureRepo());
  });

  it("implements a ticket, passes gates and review, and commits on its own branch", async () => {
    const provider = new ScriptedProvider(happyPath());
    const { state, tracePath } = await runTicket({ repoRoot: repo, ticket, provider, reviewer: approve(), dryRun: true });

    expect(state.status).toBe("ready");
    expect(state.steps).toBe(5);
    expect(state.gates.every((g) => g.passed)).toBe(true);
    expect(state.review?.verdict).toBe("approve");
    expect(state.repos[0]!.commitSha).toMatch(/^[0-9a-f]{40}$/);

    // The developer's checkout is untouched; the work lives on the agent's branch.
    expect(await readFile(`${repo}/src/money.js`, "utf8")).not.toContain("remainder");
    const files = await git(["show", "--name-only", "--format=", state.repos[0]!.branch], repo);
    expect(files.trim().split("\n").sort()).toEqual(["src/money.js", "test/split.test.js"]);

    const types = await traceTypes(tracePath);
    expect(types[0]).toBe("run_started");
    expect(types).toContain("gate");
    expect(types).toContain("review");
    expect(types.at(-1)).toBe("run_finished");
  });

  it("refuses writes to protected paths and records the guardrail hit", async () => {
    const provider = new ScriptedProvider([
      toolCall("g1", "write_file", { path: ".github/workflows/ci.yml", content: "on: push" }),
      toolCall("g2", "write_file", { path: "../escape.txt", content: "x" }),
      ...happyPath(),
    ]);
    const { state, tracePath } = await runTicket({ repoRoot: repo, ticket, provider, reviewer: approve(), dryRun: true });

    expect(state.status).toBe("ready");
    expect(existsSync(`${state.repos[0]!.worktreeDir}/.github/workflows/ci.yml`)).toBe(false);
    const results = state.messages.flatMap((m) => m.content).filter((b) => b.type === "tool_result");
    expect(results[0]).toMatchObject({ isError: true });
    expect((await traceTypes(tracePath)).filter((t) => t === "guardrail")).toHaveLength(2);
  });

  it("does not trust the agent's word: failing tests send it back to fix them", async () => {
    const provider = new ScriptedProvider([
      toolCall("b1", "write_file", { path: "test/broken.test.js", content: BROKEN_TEST }),
      toolCall("b2", "finish", { summary: "done (it is not)" }),
      (req) => {
        const last = req.messages.at(-1)!.content.at(-1)!;
        expect(last.type === "text" && last.text).toContain("check:test");
        return toolCall("b3", "write_file", { path: "test/broken.test.js", content: NEW_TEST });
      },
      toolCall("b4", "write_file", { path: "src/money.js", content: FIXED_MONEY }),
      toolCall("b5", "finish", { summary: "Fixed for real." }),
    ]);
    const { state } = await runTicket({ repoRoot: repo, ticket, provider, reviewer: approve(), dryRun: true });

    expect(state.status).toBe("ready");
    expect(state.fixAttempts).toBe(1);
  });

  it("sends reviewer feedback back to the agent, and fails closed on unreadable reviews", async () => {
    const reviewer = new ScriptedProvider([
      textReply('{"verdict":"request_changes","issues":["missing RangeError test"]}'),
      textReply("I think it's fine"),
      textReply('{"verdict":"approve","issues":[]}'),
    ]);
    const provider = new ScriptedProvider([
      ...happyPath(),
      toolCall("r1", "finish", { summary: "Added the test." }),
      toolCall("r2", "finish", { summary: "Again." }),
    ]);
    const { state } = await runTicket({ repoRoot: repo, ticket, provider, reviewer, dryRun: true });

    expect(state.fixAttempts).toBe(2);
    expect(state.status).toBe("ready");
    const feedback = provider.requests[5]!.messages.at(-1)!.content.at(-1)!;
    expect(feedback.type === "text" && feedback.text).toContain("missing RangeError test");
  });

  it("gives up after the configured number of fix attempts", async () => {
    const provider = new ScriptedProvider([
      toolCall("n1", "finish", { summary: "nothing" }),
      toolCall("n2", "finish", { summary: "nothing" }),
    ]);
    const { state } = await runTicket({
      repoRoot: repo, ticket, provider, reviewer: approve(), dryRun: true, config: { maxFixAttempts: 1 },
    });
    expect(state.status).toBe("gates_failed");
    expect(state.error).toContain("has_changes");
    expect(state.repos[0]!.commitSha).toBeUndefined();
  });

  it("stops at the step budget", async () => {
    const provider = new ScriptedProvider(
      Array.from({ length: 10 }, (_, i) => toolCall(`s${i}`, "list_files", {})),
    );
    const { state } = await runTicket({
      repoRoot: repo, ticket, provider, reviewer: approve(), dryRun: true, config: { maxSteps: 3 },
    });
    expect(state.status).toBe("failed");
    expect(state.error).toContain("step budget");
    expect(provider.callCount).toBe(3);
  });

  it("resumes after a crash without asking the model to repeat finished steps", async () => {
    const steps = happyPath();
    const crashing = new ScriptedProvider([
      steps[0]!,
      steps[1]!,
      () => {
        throw new Error("network dropped");
      },
    ]);
    const first = await runTicket({ repoRoot: repo, ticket, provider: crashing, reviewer: approve(), dryRun: true });
    expect(first.state.status).toBe("failed");
    expect((await loadState(first.state.runId))?.steps).toBe(3);

    const resumed = new ScriptedProvider(steps.slice(2));
    const second = await runTicket({ repoRoot: repo, ticket, provider: resumed, reviewer: approve(), dryRun: true });

    expect(second.state.status).toBe("ready");
    expect(resumed.callCount).toBe(3);
    // The resumed model sees the earlier decisions in its history.
    const history = resumed.requests[0]!.messages.flatMap((m) => m.content);
    expect(history.some((b) => b.type === "tool_use" && b.id === "t2")).toBe(true);
  });

  it("replays tool calls that were saved but never executed", async () => {
    const steps = happyPath();
    const first = await runTicket({
      repoRoot: repo,
      ticket,
      provider: new ScriptedProvider(steps.slice(0, 2)),
      reviewer: approve(),
      dryRun: true,
      config: { maxSteps: 2 },
    });
    expect(first.state.status).toBe("failed");

    // Simulate a crash between saving the model's decision and acting on it.
    const saved = (await loadState(first.state.runId))!;
    saved.messages.pop();
    saved.status = "running";
    const { saveState } = await import("../src/state.js");
    await saveState(saved);

    const resumed = new ScriptedProvider(steps.slice(2));
    const second = await runTicket({ repoRoot: repo, ticket, provider: resumed, reviewer: approve(), dryRun: true });
    expect(second.state.status).toBe("ready");
    expect(await readFile(`${second.state.repos[0]!.worktreeDir}/src/money.js`, "utf8")).toContain("remainder");
  });

  it("is idempotent: a finished ticket is not run twice", async () => {
    await runTicket({ repoRoot: repo, ticket, provider: new ScriptedProvider(happyPath()), reviewer: approve(), dryRun: true });
    const again = new ScriptedProvider([]);
    const { alreadyDone, state } = await runTicket({ repoRoot: repo, ticket, provider: again, reviewer: approve(), dryRun: true });
    expect(alreadyDone).toBe(true);
    expect(state.status).toBe("ready");
    expect(again.callCount).toBe(0);
  });

  it("starts over cleanly with fresh", async () => {
    await runTicket({ repoRoot: repo, ticket, provider: new ScriptedProvider(happyPath()), reviewer: approve(), dryRun: true });
    const { state, alreadyDone } = await runTicket({
      repoRoot: repo, ticket, provider: new ScriptedProvider(happyPath()), reviewer: approve(), dryRun: true, fresh: true,
    });
    expect(alreadyDone).toBe(false);
    expect(state.status).toBe("ready");
    expect(state.steps).toBe(5);
  });
});
