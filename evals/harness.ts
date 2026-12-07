import { cp, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { git } from "../src/exec.js";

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
