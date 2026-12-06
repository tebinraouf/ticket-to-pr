import { existsSync, realpathSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { git } from "./exec.js";
import { GuardrailError } from "./guardrails.js";

/**
 * An isolated git worktree for one run. The agent only ever touches files
 * here, never the developer's checkout, and every path it supplies is
 * checked to stay inside the worktree.
 */
export class Workspace {
  private readonly realRoot: string;

  private constructor(public readonly root: string, public readonly branch: string) {
    this.realRoot = realpathSync(root);
  }

  static branchFor(ticketId: string): string {
    const slug = ticketId.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
    return `t2pr/${slug || "ticket"}`;
  }

  /** Creates the worktree, or reuses it when resuming a run. */
  static async open(opts: {
    repoRoot: string;
    worktreeDir: string;
    branch: string;
    baseBranch: string;
  }): Promise<Workspace> {
    const { repoRoot, worktreeDir, branch, baseBranch } = opts;
    if (existsSync(join(worktreeDir, ".git"))) {
      return new Workspace(worktreeDir, branch);
    }
    await mkdir(dirname(worktreeDir), { recursive: true });
    const branches = await git(["branch", "--list", branch], repoRoot);
    if (branches.trim()) {
      await git(["worktree", "add", worktreeDir, branch], repoRoot);
    } else {
      await git(["worktree", "add", "-b", branch, worktreeDir, baseBranch], repoRoot);
    }
    return new Workspace(worktreeDir, branch);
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
    // Follow symlinks on the nearest existing ancestor.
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

  /** Unified diff of everything changed in the worktree, new files included. */
  async diff(): Promise<string> {
    await git(["add", "--intent-to-add", "--all"], this.root);
    return git(["diff", "--no-color"], this.root);
  }

  async changedFiles(): Promise<string[]> {
    const out = await git(["status", "--porcelain", "--untracked-files=all"], this.root);
    return out
      .split("\n")
      .filter(Boolean)
      .map((line) => line.slice(3).trim().replace(/^"|"$/g, ""))
      .map((p) => (p.includes(" -> ") ? p.split(" -> ")[1]! : p));
  }

  async commit(message: string): Promise<string> {
    await git(["add", "--all"], this.root);
    await git(["commit", "--no-verify", "-m", message], this.root);
    return (await git(["rev-parse", "HEAD"], this.root)).trim();
  }

  static async remove(repoRoot: string, worktreeDir: string): Promise<void> {
    await git(["worktree", "remove", "--force", worktreeDir], repoRoot);
  }
}
