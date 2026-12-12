/**
 * Eval cases built from a repository's own history: the commit message is
 * the ticket, the parent commit is the starting point, and the tests that
 * commit added or changed are the hidden tests.
 *
 * A case comes from a commit, not a GitHub PR number: that works offline,
 * and for a squash-merged PR the one commit is the PR.
 */
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunOptions } from "../src/agent.js";
import { DEFAULT_CONFIG, loadConfig } from "../src/config.js";
import { git, run } from "../src/exec.js";
import { globToRegExp } from "../src/guardrails.js";
import type { Ticket } from "../src/types.js";
import { runAndGrade } from "./harness.js";

export interface HistoryCase {
  ticket: Ticket;
  repoRoot: string;
  /** The commit the agent starts from: the first parent of `sha`. */
  base: string;
  sha: string;
  /** Test files as of `sha`, repo-relative path to content. The agent never sees these. */
  hidden: Record<string, string>;
}

export async function caseFromCommit(
  repoRoot: string,
  sha: string,
  testGlobs: string[] = DEFAULT_CONFIG.testGlobs,
): Promise<HistoryCase> {
  const full = (await git(["rev-parse", "--verify", `${sha}^{commit}`], repoRoot)).trim();
  const short = (await git(["rev-parse", "--short", full], repoRoot)).trim();
  const base = (await git(["rev-parse", "--verify", "--quiet", `${full}^1`], repoRoot).catch(() => "")).trim();
  if (!base) throw new Error(`commit ${short} has no parent, so there is no base to start the agent from`);

  // Against the first parent, so a merge commit counts everything the merge brought in.
  const changed = await git(["diff", "--name-only", "--no-renames", "--diff-filter=AM", "-z", base, full], repoRoot);
  const patterns = testGlobs.map(globToRegExp);
  const tests = changed.split("\0").filter((f) => f && patterns.some((p) => p.test(f)));
  if (tests.length === 0) {
    throw new Error(`commit ${short} added or changed no test files (${testGlobs.join(", ")}), so there is nothing to grade with`);
  }

  // shortcut: test files are read as text, so binary fixtures would be corrupted; read buffers if a repo needs them.
  const hidden: Record<string, string> = {};
  for (const file of tests) hidden[file] = await git(["show", `${full}:${file}`], repoRoot);

  const [title = "", body = ""] = (await git(["show", "-s", "--format=%s%x00%b", full], repoRoot)).split("\0");
  return { ticket: { id: short, title, body: body.trim() }, repoRoot, base, sha: full, hidden };
}

/**
 * A fresh one-commit repository holding the tree at the base commit, with
 * T2PR_HOME pointed at a throwaway folder. A clone or worktree would carry
 * the later commits in its object store, where an agent with a shell could
 * read the real fix and the hidden tests.
 */
export async function checkoutBase(c: HistoryCase): Promise<string> {
  const tmp = await mkdtemp(join(tmpdir(), "t2pr-history-"));
  const repo = join(tmp, "repo");
  await mkdir(repo);
  // A throwaway index, so the source repo's own index and checkout are untouched.
  const env = { ...process.env, GIT_INDEX_FILE: join(tmp, "index") };
  for (const args of [["read-tree", c.base], ["checkout-index", "--all", `--prefix=${repo}/`]]) {
    const res = await run(["git", ...args], { cwd: c.repoRoot, env });
    if (res.code !== 0) throw new Error(`git ${args[0]} failed: ${res.stderr.trim()}`);
  }
  // History from before the team adopted t2pr has no config; use today's so its checks still apply.
  const current = join(c.repoRoot, ".t2pr.json");
  if (!existsSync(join(repo, ".t2pr.json")) && existsSync(current)) await copyFile(current, join(repo, ".t2pr.json"));
  await git(["init", "-q", "-b", loadConfig(repo).baseBranch], repo);
  await git(["add", "--all", "--force"], repo);
  await git(["commit", "-q", "-m", `base ${c.base}`], repo);
  process.env.T2PR_HOME = join(tmp, "home");
  return repo;
}

/** Runs the agent at the base commit, then grades it with the hidden tests and the repo's required checks. */
export async function runHistoryCase(c: HistoryCase, agent: Pick<RunOptions, "engine" | "provider" | "reviewer">) {
  return runAndGrade({ ...agent, repo: await checkoutBase(c), ticket: c.ticket, hidden: c.hidden });
}
