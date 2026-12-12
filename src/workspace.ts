import { existsSync, realpathSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { git } from "./exec.js";
import { GuardrailError } from "./guardrails.js";

/**
 * An isolated git worktree for one repo in one run. The agent only ever
 * touches files here, never the developer's checkout, and every path it
 * supplies is checked to stay inside the worktree.
 *
 * Changes are always measured against `baseSha`, the commit the branch
 * started from. That way it makes no difference whether the agent left
 * its work uncommitted or committed it itself.
 */
export class Workspace {
  private readonly realRoot: string;

  private constructor(
    public readonly name: string,
    public readonly root: string,
    public readonly branch: string,
    public readonly baseSha: string,
  ) {
    this.realRoot = realpathSync(root);
  }

  static branchFor(ticketId: string): string {
    const slug = ticketId.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
    return `t2pr/${slug || "ticket"}`;
  }

  /** Creates the worktree, or reuses it when resuming a run. */
  static async open(opts: {
    name?: string;
    repoRoot: string;
    worktreeDir: string;
    branch: string;
    baseBranch: string;
    baseSha?: string;
    /** Where a new branch starts, when not at the local base branch. */
    startPoint?: string;
  }): Promise<Workspace> {
    const { repoRoot, worktreeDir, branch, baseBranch, startPoint = baseBranch } = opts;
    const name = opts.name ?? "repo";
    if (!existsSync(join(worktreeDir, ".git"))) {
      await mkdir(dirname(worktreeDir), { recursive: true });
      const branches = await git(["branch", "--list", branch], repoRoot);
      if (branches.trim()) {
        await git(["worktree", "add", worktreeDir, branch], repoRoot);
      } else {
        await git(["worktree", "add", "-b", branch, worktreeDir, startPoint], repoRoot);
      }
    }
    const baseSha = opts.baseSha ?? (await git(["rev-parse", startPoint], repoRoot)).trim();
    return new Workspace(name, worktreeDir, branch, baseSha);
  }

  /**
   * Resolves a repo-relative path and refuses anything that escapes the
   * worktree, including through symlinks, or that touches .git.
   */
  resolve(relPath: string): string {
    if (typeof relPath !== "string" || relPath.trim() === "") {
      throw new GuardrailError("path must be a non-empty string");
    }
    if (isAbsolute(relPath)) {
      throw new GuardrailError(`absolute paths are not allowed: ${relPath}`);
    }
    const abs = resolve(this.root, relPath);
    const rel = relative(this.root, abs);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
      throw new GuardrailError(`path escapes the workspace: ${relPath}`);
    }
    if (rel.split(sep)[0] === ".git") {
      throw new GuardrailError("the .git directory is off limits");
    }
    let probe = abs;
    while (!existsSync(probe)) probe = dirname(probe);
    const real = realpathSync(probe);
    if (real !== this.realRoot && !real.startsWith(this.realRoot + sep)) {
      throw new GuardrailError(`path resolves outside the workspace: ${relPath}`);
    }
    return abs;
  }

  relative(absPath: string): string {
    return relative(this.root, absPath).split(sep).join("/");
  }

  async listFiles(): Promise<string[]> {
    const out = await git(["ls-files", "--cached", "--others", "--exclude-standard"], this.root);
    return out.split("\n").filter(Boolean);
  }

  /** Unified diff from `since` (the base commit by default) to the working tree, new files included. */
  async diff(since = this.baseSha): Promise<string> {
    await git(["add", "--intent-to-add", "--all"], this.root);
    return git(["diff", "--no-color", since], this.root);
  }

  /** Files that differ from `since` (the base commit by default), committed or not. */
  async changedFiles(since = this.baseSha): Promise<string[]> {
    await git(["add", "--intent-to-add", "--all"], this.root);
    const out = await git(["diff", "--name-only", since], this.root);
    return out.split("\n").filter(Boolean);
  }

  /**
   * Commits all changes as one commit on top of the base. Commits the agent
   * made on its own are folded in, so the branch always has exactly one
   * reviewable commit. A follow-up passes the PR's head as `parent`, so it
   * adds a commit and never rewrites what people have already seen.
   * Returns undefined when there is nothing to commit.
   */
  async commit(message: string, parent = this.baseSha): Promise<string | undefined> {
    const head = (await git(["rev-parse", "HEAD"], this.root)).trim();
    if (head !== parent) await git(["reset", "--soft", parent], this.root);
    await git(["add", "--all"], this.root);
    const staged = await git(["diff", "--cached", "--name-only"], this.root);
    if (!staged.trim()) return undefined;
    await git(["commit", "--no-verify", "-m", message], this.root);
    return (await git(["rev-parse", "HEAD"], this.root)).trim();
  }

  /**
   * Brings in commits people pushed to the PR. Returns the PR's head and the
   * commit to measure the change against, which moves if they merged the
   * base branch in. Fast-forward only: a rewritten branch needs a person.
   * With `mergeBase`, also merges the latest base branch in, and the head is
   * that merge commit. Conflicts are left for a person.
   */
  async pull(baseBranch: string, mergeBase = false): Promise<{ head: string; baseSha: string }> {
    await git(["fetch", "origin", this.branch], this.root);
    await git(["merge", "--ff-only", "FETCH_HEAD"], this.root);
    // Not HEAD: an agent may have left unpushed commits there, and the gates
    // take everything up to this commit as already on the PR.
    const head = (await git(["rev-parse", "FETCH_HEAD"], this.root)).trim();
    await git(["fetch", "origin", baseBranch], this.root);
    if (mergeBase) {
      if ((await git(["rev-parse", "HEAD"], this.root)).trim() !== head) {
        throw new Error(`${this.name} has commits that are not on the PR; push or drop them before merging ${baseBranch} in`);
      }
      try {
        await git(["merge", "--no-edit", "FETCH_HEAD"], this.root);
      } catch {
        await git(["merge", "--abort"], this.root).catch(() => undefined);
        throw new Error(`${this.branch} conflicts with ${baseBranch}; merge ${baseBranch} into it by hand`);
      }
    }
    const baseSha = (await git(["merge-base", "HEAD", "FETCH_HEAD"], this.root)).trim();
    return { head: mergeBase ? (await git(["rev-parse", "HEAD"], this.root)).trim() : head, baseSha };
  }

  static async remove(repoRoot: string, worktreeDir: string): Promise<void> {
    await git(["worktree", "remove", "--force", worktreeDir], repoRoot);
  }
}
