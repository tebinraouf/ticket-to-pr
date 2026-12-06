import { git, run, safeEnv } from "./exec.js";
import type { RunState } from "./state.js";

/**
 * Opens a draft pull request with the GitHub CLI. Idempotent: if a PR
 * already exists for the branch, it is reused instead of duplicated.
 * Draft is deliberate: a human approves before anything merges.
 */
export async function openDraftPr(
  state: RunState,
  body: string,
): Promise<{ url: string; reused: boolean }> {
  const cwd = state.worktreeDir;
  await git(["push", "--set-upstream", "origin", state.branch], cwd);

  const env = safeEnv(ghEnv());
  const existing = await run(
    ["gh", "pr", "list", "--head", state.branch, "--state", "open", "--json", "url", "--jq", ".[0].url"],
    { cwd, env },
  );
  const url = existing.stdout.trim();
  if (existing.code === 0 && url) return { url, reused: true };

  const created = await run(
    [
      "gh", "pr", "create",
      "--draft",
      "--base", state.baseBranch,
      "--head", state.branch,
      "--title", `${state.ticket.id}: ${state.ticket.title}`,
      "--body", body,
    ],
    { cwd, env },
  );
  if (created.code !== 0) {
    throw new Error(`gh pr create failed: ${created.stderr.trim() || created.stdout.trim()}`);
  }
  return { url: created.stdout.trim().split("\n").pop() ?? "", reused: false };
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

export function prBody(state: RunState): string {
  const gates = state.gates
    .map((g) => `- ${g.passed ? "✅" : "❌"} **${g.name}**: ${g.detail.split("\n")[0]}`)
    .join("\n");
  const review = state.review
    ? `**${state.review.verdict}**${state.review.issues.length ? `\n${state.review.issues.map((i) => `- ${i}`).join("\n")}` : ""}`
    : "not run";
  const tokens = state.usage.inputTokens + state.usage.outputTokens;
  return `## Summary
${state.summary ?? "(no summary)"}

## Ticket
${state.ticket.id}: ${state.ticket.title}

## Gates
${gates}

## Independent review
${review}

## Run
- Run id: \`${state.runId}\`
- Model turns: ${state.steps}
- Tokens: ${tokens.toLocaleString("en-US")}
- Fix attempts: ${state.fixAttempts}

_Opened as a draft by ticket-to-pr. A human reviews and approves before merge._`;
}
