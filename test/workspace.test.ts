import { mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { git } from "../src/exec.js";
import { GuardrailError } from "../src/guardrails.js";
import { Workspace } from "../src/workspace.js";
import { makeFixtureRepo } from "../evals/harness.js";

describe("Workspace", () => {
  let ws: Workspace;

  beforeEach(async () => {
    const { repo, home } = await makeFixtureRepo();
    ws = await Workspace.open({
      repoRoot: repo,
      worktreeDir: join(home, "worktrees", "w1"),
      branch: "t2pr/test",
      baseBranch: "main",
    });
  });

  it("resolves paths inside the worktree", () => {
    expect(ws.resolve("src/money.js")).toBe(join(ws.root, "src/money.js"));
    expect(ws.resolve("new/dir/file.js")).toBe(join(ws.root, "new/dir/file.js"));
  });

  it("refuses absolute paths, traversal and .git", () => {
    for (const p of ["/etc/passwd", "../outside.js", "src/../../x", ".git/config", "", "."]) {
      expect(() => ws.resolve(p), p).toThrow(GuardrailError);
    }
  });

  it("refuses paths that escape through a symlink", async () => {
    const outside = await mkdtemp(join(tmpdir(), "t2pr-outside-"));
    await symlink(outside, join(ws.root, "escape"));
    expect(() => ws.resolve("escape/secret.txt")).toThrow(GuardrailError);
  });

  it("commits as the person whose git config it runs under", async () => {
    await git(["config", "user.name", "Ada"], ws.root);
    await git(["config", "user.email", "ada@example.com"], ws.root);
    await writeFile(join(ws.root, "a.txt"), "a\n");
    const sha = await ws.commit("change");
    const env = process.env;
    const expected = `${env.GIT_AUTHOR_NAME ?? "Ada"} <${env.GIT_AUTHOR_EMAIL ?? "ada@example.com"}>`;
    expect((await git(["log", "-1", "--format=%an <%ae>", sha!], ws.root)).trim()).toBe(expected);
  });

  it("derives a safe branch name from the ticket id", () => {
    expect(Workspace.branchFor("JIRA-123")).toBe("t2pr/jira-123");
    expect(Workspace.branchFor("../../evil; rm")).toBe("t2pr/..-..-evil-rm");
  });
});
