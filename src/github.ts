import { git, run, safeEnv } from "./exec.js";
import { timeline } from "./handoff.js";
import type { RepoState, RunState } from "./state.js";
import { issueToTicket } from "./ticket.js";
import type { TraceLine } from "./trace.js";
import type { Ticket } from "./types.js";

/** GitHub rejects bodies over 65,536 characters; stay well under. */
export const PR_BODY_MAX = 60_000;

/**
 * Opens a draft pull request for one repo with the GitHub CLI. Idempotent:
 * if a PR already exists for the branch, it is reused instead of duplicated.
 * Draft is deliberate: a person approves the merge, unless `t2pr loop` was allowed to.
 */
export async function openDraftPr(
  repo: RepoState,
  title: string,
  body: string,
): Promise<{ url: string; reused: boolean }> {
  const cwd = repo.worktreeDir;
  await git(["push", "--set-upstream", "origin", repo.branch], cwd);

  const env = safeEnv(ghEnv());
  const existing = await run(
    ["gh", "pr", "list", "--head", repo.branch, "--state", "open", "--json", "url", "--jq", ".[0].url"],
    { cwd, env },
  );
  const url = existing.stdout.trim();
  if (existing.code === 0 && url) return { url, reused: true };

  const created = await run(
    ["gh", "pr", "create", "--draft", "--base", repo.baseBranch, "--head", repo.branch, "--title", title, "--body", body],
    { cwd, env },
  );
  if (created.code !== 0) {
    throw new Error(`gh pr create failed in ${repo.name}: ${created.stderr.trim() || created.stdout.trim()}`);
  }
  return { url: created.stdout.trim().split("\n").pop() ?? "", reused: false };
}

/** Rewrites a PR's description, used to add links once every PR exists. */
export async function updatePrBody(repo: RepoState, body: string): Promise<void> {
  if (!repo.prUrl) return;
  const res = await run(["gh", "pr", "edit", repo.prUrl, "--body", body], {
    cwd: repo.worktreeDir,
    env: safeEnv(ghEnv()),
  });
  if (res.code !== 0) throw new Error(`gh pr edit failed in ${repo.name}: ${res.stderr.trim()}`);
}

/** Reads a GitHub issue as the ticket. `ref` is an issue number in the repo at `cwd`, or an issue URL. */
export async function loadIssueTicket(ref: string, cwd: string): Promise<Ticket> {
  if (!/^(\d+|https:\/\/\S+\/issues\/\d+)$/.test(ref)) throw new Error("--issue takes an issue number or an issue URL");
  const res = await run(["gh", "issue", "view", ref, "--json", "number,title,body,url"], { cwd, env: safeEnv(ghEnv()) });
  if (res.code !== 0) throw new Error(`gh issue view failed: ${res.stderr.trim() || res.stdout.trim()}`);
  return issueToTicket(JSON.parse(res.stdout));
}

/** Only the GitHub tokens gh needs, passed to gh alone, never to repo commands. */
function ghEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["GH_TOKEN", "GITHUB_TOKEN", "GH_HOST"]) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return env;
}

export function prTitle(state: RunState): string {
  return `${state.ticket.id}: ${state.ticket.title}`;
}

/**
 * Description for one repo's PR. With several repos, it lists the sibling
 * PRs so reviewers see the whole change and merge them together. The run
 * timeline is included because the trace itself never leaves the author's
 * machine; its oldest lines are dropped to keep the body under the limit.
 */
export function prBody(state: RunState, repo: RepoState, events: TraceLine[]): string {
  const multi = state.repos.length > 1;
  const mine = (name: string) => !multi || name === "has_changes" || name.startsWith(`${repo.name}/`);
  const gates = state.gates
    .filter((g) => mine(g.name))
    .map((g) => `- ${g.passed ? "✅" : g.advisory ? "⚠️" : "❌"} **${g.name}**: ${g.detail.split("\n")[0]}`)
    .join("\n");
  const review = state.review
    ? `**${state.review.verdict}**${state.review.issues.length ? `\n${state.review.issues.map((i) => `- ${i}`).join("\n")}` : ""}`
    : "not run";
  const criteria = state.review?.criteria?.length
    ? `\n## Acceptance criteria\n${state.review.criteria.map((c) => `- ${c.met ? "✅" : "❌"} ${c.criterion}${c.evidence ? ` (${c.evidence})` : ""}`).join("\n")}\n`
    : "";
  const readFirst = state.readFirst?.length ? `\n## Read first\n${state.readFirst.map((f) => `- ${f}`).join("\n")}\n` : "";
  const tokens = state.usage.inputTokens + state.usage.outputTokens;
  const siblings = state.repos.filter((r) => r.name !== repo.name && r.commitSha);
  const related = siblings.length
    ? `\n## Related pull requests
This ticket changes ${siblings.length + 1} repositories. Review and merge these together:
${siblings.map((r) => `- ${r.name}: ${r.prUrl ?? "(pending)"}`).join("\n")}
`
    : "";
  const body = (runTimeline: string) => `## Summary
${state.summary ?? "(no summary)"}

## Ticket
${state.ticket.id}: ${state.ticket.title}${state.ticket.url ? `\nRefs ${state.ticket.url}` : ""}
${related}${criteria}${readFirst}
## Gates
${gates}

## Independent review
${review}${multi ? "\n\n_The review covered the change across all repositories._" : ""}

## Run
- Run id: \`${state.runId}\`
- Engine: ${state.engine}${state.trackRecord ? ` (${state.trackRecord})` : ""}
- Steps: ${state.steps}
- Tokens: ${tokens ? tokens.toLocaleString("en-US") : "not reported"}
- Fix attempts: ${state.fixAttempts}

<details><summary>Run timeline</summary>

${runTimeline}

</details>

_Opened as a draft by ticket-to-pr. A person approves the merge, unless the loop was allowed to merge low-risk changes here._`;
  return body(timeline(events, PR_BODY_MAX - 1 - body("").length));
}
