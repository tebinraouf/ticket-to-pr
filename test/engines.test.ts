import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { runTicket } from "../src/agent.js";
import { extractSummary, ExternalAgentEngine } from "../src/engines/external.js";
import { git } from "../src/exec.js";
import { commandFor, ExternalCliProvider, readOutput } from "../src/llm/external.js";
import { ScriptedProvider, textReply, toolCall } from "../src/llm/scripted.js";
import { parseVerdict } from "../src/review.js";
import type { Ticket } from "../src/types.js";
import { makeFixtureRepo, makeFixtureRepos } from "../evals/harness.js";

const ticket: Ticket = { id: "LEDGER-1", title: "splitEvenly loses cents", body: "Shares must add up to the total." };

const FAKE_AGENT = resolve("test/fixtures/fake-agent.mjs");
const NODE = process.execPath;

const fixedSplit = (src: string) =>
  src.replace(
    /export function splitEvenly[\s\S]*$/,
    `export function splitEvenly(total, parts) {
  if (!Number.isInteger(parts) || parts < 1) throw new RangeError("parts must be a positive integer");
  const share = Math.floor(total / parts);
  const remainder = total - share * parts;
  return Array.from({ length: parts }, (_, i) => share + (i < remainder ? 1 : 0));
}
`,
  );

/** A reviewer CLI that prints some chatter, then an approving verdict. */
const approvingCli = () =>
  new ExternalCliProvider({
    command: [NODE, "-e", "console.log('Reviewed.'); console.log(JSON.stringify({verdict:'approve',issues:[]}))"],
  });

function fakeAgent(mode: string, log?: string): ExternalAgentEngine {
  process.env.FAKE_AGENT_MODE = mode;
  if (log) process.env.FAKE_AGENT_LOG = log;
  else delete process.env.FAKE_AGENT_LOG;
  return new ExternalAgentEngine({ command: [NODE, FAKE_AGENT], env: ["FAKE_AGENT_MODE", "FAKE_AGENT_LOG"], timeoutSec: 60 });
}

async function commitsOnBranch(repo: string, branch: string): Promise<number> {
  return Number((await git(["rev-list", "--count", `main..${branch}`], repo)).trim());
}

describe("multi-repo tickets", () => {
  it("works across repos, gates each one, reviews them together and commits per repo", async () => {
    const { repos } = await makeFixtureRepos(["api", "web"]);
    const apiMoney = await readFile(join(repos.api!, "src/money.js"), "utf8");
    const reviewer = new ScriptedProvider([textReply('{"verdict":"approve","issues":[]}')]);
    const provider = new ScriptedProvider([
      // Without a repo name the call is refused, not guessed.
      toolCall("m1", "read_file", { path: "src/money.js" }),
      toolCall("m2", "write_file", { repo: "api", path: "src/money.js", content: fixedSplit(apiMoney) }),
      toolCall("m3", "write_file", { repo: "web", path: "src/money.js", content: fixedSplit(apiMoney) }),
      toolCall("m4", "search", { pattern: "remainder" }),
      toolCall("m5", "finish", { summary: "Fix splitEvenly in both services." }),
    ]);

    const { state } = await runTicket({
      repos: [{ name: "api", path: repos.api! }, { name: "web", path: repos.web! }],
      ticket,
      provider,
      reviewer,
      dryRun: true,
    });

    expect(state.status).toBe("ready");
    expect(state.runId).toBe("api+web--ledger-1");
    const first = state.messages[2]!.content[0]!;
    expect(first).toMatchObject({ type: "tool_result", isError: true });
    expect(first.type === "tool_result" && first.content).toContain('"repo" is required');

    const search = state.messages[8]!.content[0]!;
    expect(search.type === "tool_result" && search.content).toMatch(/api: src\/money\.js.*\n[\s\S]*web: src\/money\.js/);

    const names = state.gates.map((g) => g.name);
    expect(names).toEqual(expect.arrayContaining(["has_changes", "api/check:test", "web/check:test", "api/diff_size"]));

    const reviewText = reviewer.requests[0]!.messages[0]!.content[0]!;
    expect(reviewText.type === "text" && reviewText.text).toContain('<repository name="api">');
    expect(reviewText.type === "text" && reviewText.text).toContain('<repository name="web">');

    for (const r of state.repos) {
      expect(r.commitSha).toMatch(/^[0-9a-f]{40}$/);
      expect(await commitsOnBranch(r.repoRoot, r.branch)).toBe(1);
      expect(r.worktreeDir.endsWith(`/worktrees/api+web--ledger-1/${r.name}`)).toBe(true);
    }
  });

  it("skips repos the ticket did not change", async () => {
    const { repos } = await makeFixtureRepos(["api", "docs"]);
    const apiMoney = await readFile(join(repos.api!, "src/money.js"), "utf8");
    const provider = new ScriptedProvider([
      toolCall("s1", "write_file", { repo: "api", path: "src/money.js", content: fixedSplit(apiMoney) }),
      toolCall("s2", "finish", { summary: "api only" }),
    ]);
    const { state } = await runTicket({
      repos: [{ name: "api", path: repos.api! }, { name: "docs", path: repos.docs! }],
      ticket,
      provider,
      reviewer: new ScriptedProvider([textReply('{"verdict":"approve","issues":[]}')]),
      dryRun: true,
    });
    expect(state.status).toBe("ready");
    expect(state.gates.some((g) => g.name.startsWith("docs/"))).toBe(false);
    expect(state.repos.find((r) => r.name === "docs")!.commitSha).toBeUndefined();
  });

  it("rejects two repos with the same name", async () => {
    const { repos } = await makeFixtureRepos(["a", "b"]);
    await expect(
      runTicket({
        repos: [{ name: "x", path: repos.a! }, { name: "x", path: repos.b! }],
        ticket,
        provider: new ScriptedProvider([]),
      }),
    ).rejects.toThrow(/two repositories are named "x"/);
  });
});

describe("external agent engine", () => {
  it("drives an agent CLI to a ready change with no API involved", async () => {
    const { repo } = await makeFixtureRepo();
    const { state, tracePath } = await runTicket({
      repoRoot: repo,
      ticket,
      engine: fakeAgent("good"),
      reviewer: approvingCli(),
      dryRun: true,
    });
    expect(state.error).toBeUndefined();
    expect(state.status).toBe("ready");
    expect(state.engine).toBe(`external:${basename(NODE)}`);
    expect(state.steps).toBe(1);
    expect(state.summary).toBe("Distribute leftover cents so shares add up to the total.");
    expect(state.review?.verdict).toBe("approve");
    expect(state.messages).toHaveLength(0);
    expect(await readFile(tracePath, "utf8")).toContain('"type":"external_agent"');
  });

  it("folds commits the agent made itself into one commit", async () => {
    const { repo } = await makeFixtureRepo();
    const { state } = await runTicket({ repoRoot: repo, ticket, engine: fakeAgent("commit"), reviewer: approvingCli(), dryRun: true });
    expect(state.status).toBe("ready");
    const r = state.repos[0]!;
    expect(await commitsOnBranch(repo, r.branch)).toBe(1);
    const files = (await git(["show", "--name-only", "--format=", r.branch], repo)).trim().split("\n").sort();
    expect(files).toEqual(["NOTES.md", "src/money.js", "test/split.test.js"]);
  });

  it("catches protected edits after the fact and feeds them back", async () => {
    const { repo } = await makeFixtureRepo();
    const log = join(await mkdtemp(join(tmpdir(), "t2pr-log-")), "prompts.txt");
    const { state } = await runTicket({
      repoRoot: repo,
      ticket,
      engine: fakeAgent("protected", log),
      reviewer: approvingCli(),
      dryRun: true,
    });
    expect(state.status).toBe("gates_failed");
    expect(state.steps).toBe(3); // first try + two fix attempts
    expect(state.error).toContain(".github/workflows/ci.yml");
    const prompts = (await readFile(log, "utf8")).split("=====");
    expect(prompts[0]).not.toContain("not accepted");
    expect(prompts[1]).toContain("protected_paths");
    expect(state.repos[0]!.commitSha).toBeUndefined();
  });

  it("fails the run if the agent moves the branch", async () => {
    const { repo } = await makeFixtureRepo();
    const { state } = await runTicket({ repoRoot: repo, ticket, engine: fakeAgent("switch"), reviewer: approvingCli(), dryRun: true });
    expect(state.status).toBe("failed");
    expect(state.error).toContain("switched ledger to branch");
  });

  it("fails the run when the agent exits non-zero", async () => {
    const { repo } = await makeFixtureRepo();
    const { state } = await runTicket({ repoRoot: repo, ticket, engine: fakeAgent("fail"), reviewer: approvingCli(), dryRun: true });
    expect(state.status).toBe("failed");
    expect(state.error).toContain("exited with code 3");
  });

  it("does not pass secrets from this process to the agent unless listed", async () => {
    const { repo } = await makeFixtureRepo();
    process.env.T2PR_TEST_SECRET = "hunter2";
    const out = join(await mkdtemp(join(tmpdir(), "t2pr-env-")), "env.json");
    const script = join(await mkdtemp(join(tmpdir(), "t2pr-envscript-")), "dump.mjs");
    await writeFile(script, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.env)); process.exit(1);`);
    await runTicket({
      repoRoot: repo,
      ticket,
      engine: new ExternalAgentEngine({ command: [NODE, script] }),
      reviewer: approvingCli(),
      dryRun: true,
    });
    expect(existsSync(out)).toBe(true);
    const env = JSON.parse(await readFile(out, "utf8")) as Record<string, string>;
    expect(env.T2PR_TEST_SECRET).toBeUndefined();
    expect(env.CI).toBe("1");
    delete process.env.T2PR_TEST_SECRET;
  });
});

describe("external commands that print JSON", () => {
  const json = { text: "result", inputTokens: ["usage.in", "usage.cached"], outputTokens: ["usage.out"] };
  const usage = { in: 100, cached: 20, out: 7 };
  const print = (stdout: string) => `process.stdout.write(${JSON.stringify(stdout)});`;
  /** Lets the fake agent make its edits, then prints `stdout` instead of its output. */
  const agentPrinting = (stdout: string) => {
    const edit = `require("node:child_process").execFileSync(process.execPath, [${JSON.stringify(FAKE_AGENT)}], { input: "" });`;
    return new ExternalAgentEngine({ command: [NODE, "-e", edit + print(stdout)], json });
  };
  const reviewerPrinting = (stdout: string) => new ExternalCliProvider({ command: [NODE, "-e", print(stdout)], json });
  const approve = () => reviewerPrinting(JSON.stringify({ result: '{"verdict":"approve","issues":[]}', usage }));

  it("reads the summary and verdict from the text, and counts tokens from both", async () => {
    const { repo } = await makeFixtureRepo();
    const engine = agentPrinting(JSON.stringify({ result: "Done.\nSUMMARY: fixed it", usage }));
    const { state } = await runTicket({ repoRoot: repo, ticket, engine, reviewer: approve(), dryRun: true });
    expect(state.error).toBeUndefined();
    expect(state.status).toBe("ready");
    expect(state.summary).toBe("fixed it");
    expect(state.review?.verdict).toBe("approve");
    expect(state.usage).toEqual({ inputTokens: 240, outputTokens: 14 });
  });

  it("reads a question from the text", async () => {
    const { repo } = await makeFixtureRepo();
    const engine = agentPrinting(JSON.stringify({ result: "Hm.\nQUESTION: round up?", usage }));
    const { state } = await runTicket({ repoRoot: repo, ticket, engine, reviewer: approve(), dryRun: true });
    expect(state.status).toBe("needs_input");
    expect(state.question).toBe("round up?");
    expect(state.usage).toEqual({ inputTokens: 120, outputTokens: 7 });
  });

  it.each([
    { who: "engine", maxTotalTokens: 100, used: 127 },
    { who: "reviewer", maxTotalTokens: 200, used: 254 },
  ])("stops the run when the $who goes over the token budget", async ({ maxTotalTokens, used }) => {
    const { repo } = await makeFixtureRepo();
    const engine = agentPrinting(JSON.stringify({ result: "SUMMARY: fixed it", usage }));
    const { state } = await runTicket({ repoRoot: repo, ticket, engine, reviewer: approve(), dryRun: true, config: { maxTotalTokens } });
    expect(state.status).toBe("failed");
    expect(state.error).toBe(`budget: token budget of ${maxTotalTokens} exhausted (${used} used)`);
    expect(state.usage.inputTokens + state.usage.outputTokens).toBe(used);
  });

  it("fails the run and names the setting when the agent does not print JSON", async () => {
    const { repo } = await makeFixtureRepo();
    const engine = agentPrinting("SUMMARY: plain text");
    const { state } = await runTicket({ repoRoot: repo, ticket, engine, reviewer: approve(), dryRun: true });
    expect(state.status).toBe("failed");
    expect(state.error).toContain('"json" setting');
  });

  it("fails the run and names the setting when the reviewer has no text at the path", async () => {
    const { repo } = await makeFixtureRepo();
    const engine = agentPrinting(JSON.stringify({ result: "SUMMARY: fixed it" }));
    const reviewer = reviewerPrinting('{"verdict":"approve","issues":[]}');
    const { state } = await runTicket({ repoRoot: repo, ticket, engine, reviewer, dryRun: true });
    expect(state.status).toBe("failed");
    expect(state.error).toContain('"json.text"');
  });

  it("rejects output without text at the path", () => {
    for (const out of ["null", "[]", "{}", '{"result":5}', '{"result":" "}']) {
      expect(() => readOutput({ command: ["agent"], json }, out)).toThrow(/json\.text/);
    }
    expect(() => readOutput({ command: ["agent"], json }, "")).toThrow(/"json" setting/);
  });

  it("counts missing, non-numeric and negative token fields as zero", () => {
    const read = (u: unknown) => readOutput({ command: ["agent"], json }, JSON.stringify({ result: "ok", usage: u })).usage;
    expect(read(undefined)).toEqual({ inputTokens: 0, outputTokens: 0 });
    expect(read({ in: "100", cached: 5, out: null })).toEqual({ inputTokens: 5, outputTokens: 0 });
    expect(read({ in: -100, cached: 5, out: 1 })).toEqual({ inputTokens: 5, outputTokens: 1 });
  });

  it("leaves the output alone without the setting", () => {
    const out = JSON.stringify({ result: "ok", usage });
    expect(readOutput({ command: ["agent"] }, out)).toEqual({ text: out, usage: { inputTokens: 0, outputTokens: 0 } });
  });
});

describe("external command helpers", () => {
  it("places the prompt in an argument or on stdin", () => {
    expect(commandFor({ command: ["agent", "-p", "{prompt}"], promptVia: "arg" }, "hi")).toEqual({ argv: ["agent", "-p", "hi"] });
    expect(commandFor({ command: ["agent"] }, "hi")).toEqual({ argv: ["agent"], input: "hi" });
    expect(() => commandFor({ command: ["agent"], promptVia: "arg" }, "hi")).toThrow(/\{prompt\}/);
  });

  it("finds the summary line, or falls back to the tail of the output", () => {
    expect(extractSummary("blah\nSUMMARY: did it\nbye")).toBe("did it");
    expect(extractSummary("just some output")).toBe("just some output");
  });

  it("reads the last valid verdict from noisy reviewer output", () => {
    const noisy = 'Here is {"not":"it"} and then\n{"verdict":"request_changes","issues":["x"]}';
    expect(parseVerdict(noisy)).toEqual({ verdict: "request_changes", issues: ["x"] });
    expect(parseVerdict("no json").verdict).toBe("request_changes");
  });
});
