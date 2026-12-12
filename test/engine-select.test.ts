import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeFixtureRepo } from "../evals/harness.js";
import { resolveRepos } from "../src/agent.js";
import type { LocalSettings } from "../src/config.js";
import { autoEngine } from "../src/engine-select.js";
import { run, safeEnv } from "../src/exec.js";
import { saveState } from "../src/state.js";
import type { RunStatus } from "../src/types.js";

describe("--engine auto", () => {
  let repo: string;
  let home: string;
  let saved: number;
  beforeEach(async () => {
    const made = await makeFixtureRepo();
    home = made.home;
    repo = resolveRepos([{ path: made.repo }])[0]!.path;
    saved = 0;
    await mkdir(home, { recursive: true });
    vi.stubEnv("ANTHROPIC_API_KEY", "");
  });
  afterEach(() => vi.unstubAllEnvs());

  const agents = { first: { command: ["one"] }, second: { command: ["two"] } };
  const settings = (s: LocalSettings) => writeFile(join(home, "config.json"), JSON.stringify(s));
  const history = async (engine: string, statuses: Partial<Record<RunStatus, number>>, roots = [repo]) => {
    for (const [status, count] of Object.entries(statuses)) {
      for (let i = 0; i < count; i++) {
        const runId = `r-${saved++}`;
        await saveState({
          version: 2,
          runId,
          ticket: { id: runId, title: "t", body: "" },
          engine,
          repos: roots.map((repoRoot) => ({ name: "ledger", repoRoot, worktreeDir: "", branch: "b", baseBranch: "main" })),
          status: status as RunStatus,
          messages: [],
          steps: 1,
          usage: { inputTokens: 0, outputTokens: 0 },
          fixAttempts: 0,
          gates: [],
          createdAt: "",
          updatedAt: "",
        });
      }
    }
  };
  const pick = async (model?: string) => {
    const { engine, explanation } = await autoEngine(model, [repo]);
    return { name: engine.name, explanation };
  };

  it("picks the highest share of delivered runs and shows the numbers", async () => {
    await settings({ agents });
    await history("external:first", { ready: 6, gates_failed: 4 });
    await history("external:second", { pr_opened: 4, failed: 1 });
    const { name, explanation } = await pick();
    expect(name).toBe("external:second");
    expect(explanation).toContain("auto picked external:second");
    expect(explanation).toContain("external:first: 6/10 delivered (60%)");
    expect(explanation).toContain("external:second: 4/5 delivered (80%)");
  });

  it("considers externalAgent, and api only with an API key", async () => {
    await settings({ agents, externalAgent: { command: ["main-agent"] } });
    await history("external:first", { ready: 3, failed: 2 });
    await history("external:main-agent", { ready: 4, failed: 1 });
    await history("tools:anthropic:m", { ready: 5 });
    expect((await pick("m")).name).toBe("external:main-agent");
    vi.stubEnv("ANTHROPIC_API_KEY", "placeholder");
    expect((await pick("m")).name).toBe("tools:anthropic:m");
  });

  it("ignores engines with under 5 runs, unfinished runs and other repos", async () => {
    await settings({ agents });
    await history("external:first", { ready: 1, failed: 4 });
    await history("external:second", { ready: 4, running: 3, needs_input: 3 });
    await history("external:second", { ready: 5 }, ["/elsewhere"]);
    const { name, explanation } = await pick();
    expect(name).toBe("external:first");
    expect(explanation).toContain("external:second: 4/4 delivered (100%), needs 5 runs");
  });

  it("counts a run that shares only one repo with the ticket", async () => {
    await settings({ agents });
    await history("external:second", { ready: 5 }, ["/elsewhere", repo]);
    expect((await pick()).name).toBe("external:second");
  });

  it("prefers more runs on a tie", async () => {
    await settings({ agents });
    await history("external:first", { ready: 4, failed: 2 });
    await history("external:second", { ready: 6, failed: 3 });
    expect((await pick()).name).toBe("external:second");
  });

  it("falls back to the default choice without enough history", async () => {
    await settings({ engine: "external", externalAgent: { command: ["main-agent"] }, agents });
    await history("external:first", { ready: 4 });
    const { name, explanation } = await pick();
    expect(name).toBe("external:main-agent");
    expect(explanation).toContain("the default, because no engine has 5 finished runs");
  });

  it("skips engines that policy blocks or that are not set up", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "placeholder");
    await settings({ agents, policy: { engines: ["external:second"] } });
    // An empty model in the repo's config leaves api without one, whatever T2PR_MODEL is.
    await writeFile(join(repo, ".t2pr.json"), JSON.stringify({ model: "" }));
    await history("external:first", { ready: 5 });
    await history("external:second", { ready: 1, failed: 4 });
    const { name, explanation } = await pick();
    expect(name).toBe("external:second");
    expect(explanation).toContain("external:first: skipped, not allowed by policy");
    expect(explanation).toContain("api: skipped, no model set");
  });

  it("prints the pick from the command line and describes it in --help", async () => {
    await settings({ agents: { first: { command: ["false"] }, second: { command: ["false"] } } });
    await history("external:second", { ready: 5 });
    const ticket = join(home, "ticket.md");
    await writeFile(ticket, "id: A-1\n# Title\n\nBody\n");
    const cli = (...args: string[]) =>
      run([process.execPath, "--import", "tsx", "src/cli.ts", ...args], { cwd: process.cwd(), env: safeEnv({ T2PR_HOME: home }) });
    const res = await cli("run", "--ticket", ticket, "--repo", repo, "--engine", "auto", "--dry-run", "--quiet");
    expect(res.stderr).toContain("auto picked external:second");
    expect(res.stderr).toContain("external:second: 5/5 delivered (100%)");
    expect((await cli("--help")).stdout).toContain("auto (run only)");
  });
});
