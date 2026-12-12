import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatOutcomeStats, loadOutcomes, outcomeStats, parseOutcome, saveOutcomes, type Outcome } from "../src/outcomes.js";
import { runDir, type RepoState } from "../src/state.js";

const NOW = "2026-01-02T03:04:05.000Z";
const repo: RepoState = {
  name: "api",
  repoRoot: "/r",
  worktreeDir: "/w",
  branch: "t2pr/t-1",
  baseBranch: "main",
  commitSha: "aaa111",
  prUrl: "https://github.com/o/api/pull/7",
};
const ours = { oid: "aaa111", messageHeadline: "T-1: t" };

describe("parseOutcome", () => {
  it("reads an open PR", () => {
    const json = { state: "OPEN", mergedAt: null, closedAt: null, commits: [ours], additions: 12, deletions: 3 };
    expect(parseOutcome(repo, json, NOW)).toEqual({
      repo: "api",
      prUrl: repo.prUrl,
      state: "open",
      humanCommits: 0,
      additions: 12,
      deletions: 3,
      checkedAt: NOW,
    });
  });

  it("reads a PR merged unchanged", () => {
    const o = parseOutcome(repo, { state: "MERGED", mergedAt: "2026-01-01T00:00:00Z", closedAt: "2026-01-01T00:00:00Z", commits: [ours], additions: 1, deletions: 0 }, NOW);
    expect(o).toMatchObject({ state: "merged", mergedAt: "2026-01-01T00:00:00Z", humanCommits: 0 });
  });

  it("counts human commits on a PR merged after edits", () => {
    const o = parseOutcome(repo, { state: "MERGED", mergedAt: "2026-01-01T00:00:00Z", commits: [ours, { oid: "bbb" }, { oid: "ccc" }] }, NOW);
    expect(o).toMatchObject({ state: "merged", humanCommits: 2 });
  });

  it("reads a closed PR", () => {
    const o = parseOutcome(repo, { state: "CLOSED", mergedAt: null, closedAt: "2026-01-01T00:00:00Z", commits: [ours] }, NOW);
    expect(o).toMatchObject({ state: "closed", closedAt: "2026-01-01T00:00:00Z", additions: 0, deletions: 0 });
    expect(o).not.toHaveProperty("mergedAt");
  });

  it("treats garbage as an open PR with nothing known", () => {
    const blank = { repo: "api", prUrl: repo.prUrl, state: "open", humanCommits: 0, additions: 0, deletions: 0, checkedAt: NOW };
    for (const junk of [null, undefined, "nope", 42, [], {}, { state: 7, commits: "x", additions: "9", mergedAt: 1 }]) {
      expect(parseOutcome(repo, junk, NOW)).toEqual(blank);
    }
    expect(parseOutcome(repo, { commits: [null, 3, {}] }, NOW).humanCommits).toBe(3);
  });
});

describe("saveOutcomes / loadOutcomes", () => {
  let home: string;
  let before: string | undefined;
  beforeEach(async () => {
    before = process.env.T2PR_HOME;
    home = await mkdtemp(join(tmpdir(), "t2pr-outcomes-"));
    process.env.T2PR_HOME = home;
  });
  afterEach(async () => {
    if (before === undefined) delete process.env.T2PR_HOME;
    else process.env.T2PR_HOME = before;
    await rm(home, { recursive: true, force: true });
  });

  it("round trips", async () => {
    const outcomes = [parseOutcome(repo, { state: "MERGED", commits: [ours] }, NOW)];
    await saveOutcomes("run-1", outcomes);
    expect(await loadOutcomes("run-1")).toEqual(outcomes);
  });

  it("gives [] for a missing or unreadable file", async () => {
    expect(await loadOutcomes("never-saved")).toEqual([]);
    await saveOutcomes("run-2", []);
    await writeFile(join(runDir("run-2"), "outcomes.json"), "{not json");
    expect(await loadOutcomes("run-2")).toEqual([]);
  });
});

describe("outcomeStats", () => {
  const o = (state: Outcome["state"], humanCommits = 0): Outcome => ({ repo: "api", prUrl: "u", state, humanCommits, additions: 0, deletions: 0, checkedAt: NOW });

  it("splits merged into unchanged and edited", () => {
    const s = outcomeStats([o("open"), o("merged"), o("merged"), o("merged", 2), o("closed")]);
    expect(s).toEqual({ tracked: 5, open: 1, merged: 3, mergedUnchanged: 2, mergedAfterEdits: 1, closed: 1 });
    const text = formatOutcomeStats(s);
    expect(text).toContain("PRs tracked:        5 (1 still open)");
    expect(text).toContain("merged:             3/4 (75%)");
    expect(text).toContain("merged unchanged:   2/4 (50%)");
    expect(text).toContain("merged after edits: 1/4 (25%)");
    expect(text).toContain("closed unmerged:    1/4 (25%)");
  });

  it("handles no outcomes", () => {
    const s = outcomeStats([]);
    expect(s).toEqual({ tracked: 0, open: 0, merged: 0, mergedUnchanged: 0, mergedAfterEdits: 0, closed: 0 });
    expect(formatOutcomeStats(s)).toContain("merged:             0/0 (n/a)");
  });
});
