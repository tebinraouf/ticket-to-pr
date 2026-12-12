import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { passEnv, run, safeEnv } from "./exec.js";
import { runDir, type RepoState, type RunState } from "./state.js";

/** What became of one draft PR after the run ended: the real measure of whether the run helped. */
export interface Outcome {
  repo: string;
  prUrl: string;
  state: "open" | "merged" | "closed";
  mergedAt?: string;
  closedAt?: string;
  /** Commits on the PR other than the run's own. Zero on a merged PR means it merged unchanged. */
  humanCommits: number;
  additions: number;
  deletions: number;
  checkedAt: string;
}

const GH_FIELDS = "state,mergedAt,closedAt,commits,additions,deletions";

/**
 * Reads the JSON of `gh pr view --json state,mergedAt,closedAt,commits,additions,deletions`.
 * Anything missing or malformed falls back to "open" with zero counts, so
 * one odd response never claims a merge that was not seen.
 * shortcut: commits are matched by sha, so a human rebase or amend of the
 * run's commit counts as a human commit; compare patch ids if that matters.
 */
export function parseOutcome(repo: RepoState, ghJson: unknown, now: string): Outcome {
  const j = (ghJson && typeof ghJson === "object" ? ghJson : {}) as Record<string, unknown>;
  const state = String(j.state).toLowerCase();
  const commits = Array.isArray(j.commits) ? j.commits : [];
  const ours = new Set<unknown>([repo.commitSha, ...(repo.commits ?? [])]);
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return {
    repo: repo.name,
    prUrl: repo.prUrl ?? "",
    state: state === "merged" || state === "closed" ? state : "open",
    ...(typeof j.mergedAt === "string" && { mergedAt: j.mergedAt }),
    ...(typeof j.closedAt === "string" && { closedAt: j.closedAt }),
    humanCommits: commits.filter((c) => !ours.has((c as { oid?: unknown } | null)?.oid)).length,
    additions: num(j.additions),
    deletions: num(j.deletions),
    checkedAt: now,
  };
}

/** Asks GitHub about every PR the run opened. gh gets only the GitHub tokens, as in github.ts. */
export async function fetchOutcomes(state: RunState): Promise<Outcome[]> {
  const env = safeEnv(passEnv(["GH_TOKEN", "GITHUB_TOKEN", "GH_HOST"]));
  const out: Outcome[] = [];
  for (const repo of state.repos) {
    if (!repo.prUrl) continue;
    const res = await run(["gh", "pr", "view", repo.prUrl, "--json", GH_FIELDS], { cwd: repo.repoRoot, env });
    if (res.code !== 0) throw new Error(`gh pr view failed in ${repo.name}: ${res.stderr.trim() || res.stdout.trim()}`);
    let json: unknown;
    try {
      json = JSON.parse(res.stdout);
    } catch {
      throw new Error(`gh pr view in ${repo.name} printed something that is not JSON`);
    }
    out.push(parseOutcome(repo, json, new Date().toISOString()));
  }
  return out;
}

/** Atomic like saveState: a crash mid-save keeps the last outcomes readable. */
export async function saveOutcomes(runId: string, outcomes: Outcome[]): Promise<void> {
  const dir = runDir(runId);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, "outcomes.json.tmp");
  await writeFile(tmp, JSON.stringify(outcomes, null, 2));
  await rename(tmp, join(dir, "outcomes.json"));
}

/** A run nobody has checked yet, or a damaged file, simply has no outcomes. */
export async function loadOutcomes(runId: string): Promise<Outcome[]> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(runDir(runId), "outcomes.json"), "utf8"));
    return Array.isArray(parsed) ? (parsed as Outcome[]) : [];
  } catch {
    return [];
  }
}

export interface OutcomeStats {
  tracked: number;
  open: number;
  merged: number;
  mergedUnchanged: number;
  mergedAfterEdits: number;
  closed: number;
}

export function outcomeStats(all: Outcome[]): OutcomeStats {
  const merged = all.filter((o) => o.state === "merged");
  const mergedUnchanged = merged.filter((o) => o.humanCommits === 0).length;
  return {
    tracked: all.length,
    open: all.filter((o) => o.state === "open").length,
    merged: merged.length,
    mergedUnchanged,
    mergedAfterEdits: merged.length - mergedUnchanged,
    closed: all.filter((o) => o.state === "closed").length,
  };
}

const pct = (n: number, of: number) => (of ? `${Math.round((n / of) * 100)}%` : "n/a");

/** Percentages are of decided PRs (merged or closed): an open PR has no verdict yet. */
export function formatOutcomeStats(s: OutcomeStats): string {
  const decided = s.merged + s.closed;
  const row = (label: string, n: number) => `${label.padEnd(20)}${n}/${decided} (${pct(n, decided)})`;
  return (
    [
      `${"PRs tracked:".padEnd(20)}${s.tracked}${s.open ? ` (${s.open} still open)` : ""}`,
      row("merged:", s.merged),
      row("merged unchanged:", s.mergedUnchanged),
      row("merged after edits:", s.mergedAfterEdits),
      row("closed unmerged:", s.closed),
    ].join("\n") + "\n"
  );
}
