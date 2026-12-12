import { existsSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { git } from "../src/exec.js";
import { ScriptedProvider, textReply, toolCall } from "../src/llm/scripted.js";
import { caseFromCommit, checkoutBase, runHistoryCase } from "../evals/from-history.js";
import { compareBaseline, toBaseline } from "../evals/harness.js";

const BUG = "export const double = (n) => n + 2;\n";
const FIX = "export const double = (n) => n * 2;\n";
const TEST = `import { test } from "node:test";
import assert from "node:assert/strict";
import { double } from "../src/double.js";
test("doubles", () => assert.equal(double(5), 10));
`;

let repo: string;
let bugSha: string;
let fixSha: string;
let docsSha: string;

async function commit(files: Record<string, string>, message: string): Promise<string> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(repo, path, ".."), { recursive: true });
    await writeFile(join(repo, path), content);
  }
  await git(["add", "--all"], repo);
  await git(["commit", "-q", "-m", message], repo);
  return (await git(["rev-parse", "HEAD"], repo)).trim();
}

/** A scripted "agent" that writes `source` and finishes, plus a reviewer that approves. */
const agent = (source: string) => ({
  provider: new ScriptedProvider([
    toolCall("w", "write_file", { path: "src/double.js", content: source }),
    toolCall("f", "finish", { summary: "changed double" }),
  ]),
  reviewer: new ScriptedProvider([textReply('{"verdict":"approve","issues":[]}')]),
});

beforeAll(async () => {
  repo = join(await mkdtemp(join(tmpdir(), "t2pr-evals-")), "calc");
  await mkdir(repo);
  await git(["init", "-q", "-b", "main"], repo);
  const pkg = JSON.stringify({ name: "calc", type: "module", scripts: { test: "node --test" } });
  bugSha = await commit({ "package.json": pkg, "src/double.js": BUG }, "Add double");
  fixSha = await commit(
    { "src/double.js": FIX, "test/double.test.js": TEST },
    "double adds two instead of doubling\n\ndouble(5) returns 7. It must return 10.",
  );
  docsSha = await commit({ "README.md": "# calc\n" }, "Add a README");
});

describe("caseFromCommit", () => {
  it("uses the commit as the ticket, its parent as the base and its tests as hidden tests", async () => {
    const c = await caseFromCommit(repo, fixSha);
    expect(c.base).toBe(bugSha);
    expect(c.hidden).toEqual({ "test/double.test.js": TEST });
    expect(fixSha.startsWith(c.ticket.id)).toBe(true);
    expect(c.ticket.title).toBe("double adds two instead of doubling");
    expect(c.ticket.body).toBe("double(5) returns 7. It must return 10.");
  });

  it("rejects a commit that touched no tests, and one with no parent", async () => {
    await expect(caseFromCommit(repo, docsSha)).rejects.toThrow(/no test files/);
    await expect(caseFromCommit(repo, fixSha, ["**/*.spec.*"])).rejects.toThrow(/no test files/);
    await expect(caseFromCommit(repo, bugSha)).rejects.toThrow(/no parent/);
  });

  it("gives the agent a checkout without the hidden tests or the commit that holds them", async () => {
    const base = await checkoutBase(await caseFromCommit(repo, fixSha));
    expect(existsSync(join(base, "src/double.js"))).toBe(true);
    expect(existsSync(join(base, "test/double.test.js"))).toBe(false);
    await expect(git(["cat-file", "-e", fixSha], base)).rejects.toThrow();
    expect(process.env.T2PR_HOME).toContain(tmpdir());
  });
});

describe("runHistoryCase", () => {
  it("counts a correct fix as solved", async () => {
    const { state, solved } = await runHistoryCase(await caseFromCommit(repo, fixSha), agent(FIX));
    expect(state.status).toBe("ready");
    expect(solved).toBe(true);
  });

  it("counts a wrong fix as unsolved", async () => {
    const wrong = "export const double = (n) => n + n + 1;\n";
    const { state, solved } = await runHistoryCase(await caseFromCommit(repo, fixSha), agent(wrong));
    expect(state.status).toBe("ready"); // it passed its own gates; only the hidden test catches it
    expect(solved).toBe(false);
  });
});

describe("baseline comparison", () => {
  const before = toBaseline([
    { ticket: "A", solved: true },
    { ticket: "B", solved: false },
  ]);

  it("records the solve rate overall and per ticket", () => {
    expect(before).toEqual({ solveRate: 0.5, tickets: { A: 1, B: 0 } });
  });

  it("reports an improvement", () => {
    const diff = compareBaseline(before, toBaseline([{ ticket: "A", solved: true }, { ticket: "B", solved: true }]));
    expect(diff.dropped).toBe(false);
    expect(diff.delta).toBe(0.5);
    expect(diff.tickets.map((t) => t.change)).toEqual(["same", "improved"]);
  });

  it("reports no change", () => {
    const diff = compareBaseline(before, before);
    expect(diff.dropped).toBe(false);
    expect(diff.tickets.map((t) => t.change)).toEqual(["same", "same"]);
  });

  it("flags a drop, and names tickets that are new or missing", () => {
    const diff = compareBaseline(before, toBaseline([{ ticket: "A", solved: false }, { ticket: "C", solved: false }]));
    expect(diff.dropped).toBe(true);
    expect(diff.tickets.map((t) => `${t.ticket}:${t.change}`)).toEqual(["A:dropped", "B:missing", "C:new"]);
  });
});
