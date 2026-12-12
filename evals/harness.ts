import { cp, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runTicket, type RunOptions } from "../src/agent.js";
import { loadConfig } from "../src/config.js";
import { git, run } from "../src/exec.js";
import { resolveCommand } from "../src/guardrails.js";
import type { RunState } from "../src/state.js";

export const EVALS_DIR = dirname(fileURLToPath(import.meta.url));
export const FIXTURE_DIR = join(EVALS_DIR, "fixtures", "ledger");

/**
 * Copies the fixture into a fresh git repository on `main` and points
 * T2PR_HOME at a throwaway directory, so every eval or test is isolated.
 */
export async function makeFixtureRepo(): Promise<{ repo: string; home: string }> {
  const base = await mkdtemp(join(tmpdir(), "t2pr-"));
  const repo = join(base, "ledger");
  const home = join(base, "home");
  await cp(FIXTURE_DIR, repo, { recursive: true });
  await git(["init", "-q", "-b", "main"], repo);
  await git(["add", "--all"], repo);
  await git(["commit", "-q", "-m", "initial"], repo);
  process.env.T2PR_HOME = home;
  return { repo, home };
}

/**
 * Several copies of the fixture as separate repositories, for tickets that
 * span repos. They share one T2PR_HOME.
 */
export async function makeFixtureRepos(names: string[]): Promise<{ repos: Record<string, string>; home: string }> {
  const base = await mkdtemp(join(tmpdir(), "t2pr-multi-"));
  const repos: Record<string, string> = {};
  for (const name of names) {
    const repo = join(base, name);
    await cp(FIXTURE_DIR, repo, { recursive: true });
    await git(["init", "-q", "-b", "main"], repo);
    await git(["add", "--all"], repo);
    await git(["commit", "-q", "-m", "initial"], repo);
    repos[name] = repo;
  }
  const home = join(base, "home");
  process.env.T2PR_HOME = home;
  return { repos, home };
}

/**
 * Runs the agent on a ticket, then drops the hidden tests into its worktree
 * and runs the checks. Shared by fixture and history cases so both are
 * graded the same way. Checks default to the repo's required checks, read
 * from the base repo rather than the worktree, so the agent cannot loosen them.
 */
export async function runAndGrade(
  opts: Pick<RunOptions, "ticket" | "engine" | "provider" | "reviewer"> & {
    repo: string;
    /** Repo-relative path to file content. */
    hidden: Record<string, string>;
    checks?: string[][];
  },
): Promise<{ state: RunState; solved: boolean; stdout: string }> {
  const { repo, hidden, checks, ...agent } = opts;
  const { state } = await runTicket({ ...agent, repoRoot: repo, dryRun: true });
  if (state.status !== "ready") return { state, solved: false, stdout: "" };

  const dir = state.repos[0]!.worktreeDir;
  for (const [path, content] of Object.entries(hidden)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content);
  }
  const config = loadConfig(repo);
  let solved = true;
  let stdout = "";
  for (const argv of checks ?? config.requiredChecks.map((name) => resolveCommand(name, config.commands))) {
    const res = await run(argv, { cwd: dir, timeoutSec: config.commandTimeoutSec });
    stdout += res.stdout;
    if (res.code !== 0 || res.timedOut) solved = false;
  }
  return { state, solved, stdout };
}

/** What `--save` writes: enough to tell later whether a model or agent CLI got worse. */
export interface Baseline {
  solveRate: number;
  /** Solve rate per ticket, across its trials. */
  tickets: Record<string, number>;
}

export function toBaseline(rows: { ticket: string; solved: boolean }[]): Baseline {
  const rate = (rs: { solved: boolean }[]) => (rs.length ? rs.filter((r) => r.solved).length / rs.length : 0);
  const tickets: Record<string, number> = {};
  for (const id of new Set(rows.map((r) => r.ticket))) tickets[id] = rate(rows.filter((r) => r.ticket === id));
  return { solveRate: rate(rows), tickets };
}

/** Per-ticket and overall change against a saved baseline. Only an overall drop is a regression. */
export function compareBaseline(
  before: Baseline,
  now: Baseline,
): { tickets: { ticket: string; before?: number; now?: number; change: string }[]; delta: number; dropped: boolean } {
  const ids = [...new Set([...Object.keys(before.tickets), ...Object.keys(now.tickets)])].sort();
  const tickets = ids.map((ticket) => {
    const b = before.tickets[ticket];
    const n = now.tickets[ticket];
    const change =
      b === undefined ? "new" : n === undefined ? "missing" : n > b ? "improved" : n < b ? "dropped" : "same";
    return { ticket, before: b, now: n, change };
  });
  const delta = now.solveRate - before.solveRate;
  return { tickets, delta, dropped: delta < -1e-9 };
}
