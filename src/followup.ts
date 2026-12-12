import { passEnv, run, safeEnv } from "./exec.js";
import { truncate } from "./guardrails.js";
import type { RunState } from "./state.js";

/** Marks comments this tool posts, so it never takes its own words as feedback. */
export const COMMENT_MARK = "<!-- ticket-to-pr -->";

/** On a public repo anyone can comment. Only people with a role on it may steer the agent. */
const TRUSTED = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/** Whether GitHub says this author has a role on the repo. */
export const isTrusted = (association: string) => TRUSTED.has(association);

interface Comment {
  body: string;
  association: string;
  at: string;
  where: string;
}

/** Comments worth acting on: new, from trusted people, not empty and not ours. */
export function trustedFeedback(comments: Comment[], since: string): string[] {
  return comments
    .filter((c) => c.body.trim() && isTrusted(c.association) && !c.body.includes(COMMENT_MARK))
    .filter((c) => Date.parse(c.at) > Date.parse(since))
    .map((c) => `${c.where}: ${truncate(c.body.trim(), 2_000)}`);
}

/** Runs the GitHub CLI with only the GitHub tokens, and throws with its message if it fails. */
export async function gh(args: string[], cwd: string): Promise<string> {
  const res = await run(["gh", ...args], { cwd, env: safeEnv(passEnv(["GH_TOKEN", "GITHUB_TOKEN", "GH_HOST"])) });
  if (res.code !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${res.stderr.trim() || res.stdout.trim()}`);
  return res.stdout;
}

type Raw = Record<string, string | number | null | undefined>;
const text = (v: unknown) => (v === null || v === undefined ? "" : String(v));

/** What people and CI said about a run since `since`: PR reviews, comments, failing checks and issue replies. */
export async function fetchFeedback(state: RunState, since: string): Promise<string[]> {
  const out: string[] = [];
  for (const r of state.repos) {
    if (!r.prUrl) continue;
    const cwd = r.repoRoot;
    const pr = JSON.parse(await gh(["pr", "view", r.prUrl, "--json", "state,number,comments,reviews,statusCheckRollup"], cwd)) as {
      state: string;
      number: number;
      comments: Raw[];
      reviews: Raw[];
      statusCheckRollup: Raw[];
    };
    if (pr.state !== "OPEN") throw new Error(`the PR for ${r.name} is ${pr.state.toLowerCase()}; there is nothing to continue`);

    const path = new URL(r.prUrl).pathname.replace("/pull/", "/pulls/");
    const host = new URL(r.prUrl).host;
    const inline = JSON.parse(await gh(["api", "--hostname", host, `repos${path}/comments?per_page=100&sort=created&direction=desc`], cwd)) as Raw[];
    const tag = state.repos.length > 1 ? `${r.name} ` : "";
    out.push(
      ...trustedFeedback(
        [
          ...pr.reviews.map((c) => ({ body: text(c.body), association: text(c.authorAssociation), at: text(c.submittedAt), where: `${tag}PR review` })),
          ...pr.comments.map((c) => ({ body: text(c.body), association: text(c.authorAssociation), at: text(c.createdAt), where: `${tag}PR comment` })),
          ...inline.map((c) => ({ body: text(c.body), association: text(c.author_association), at: text(c.created_at), where: `${tag}comment on ${text(c.path)}:${text(c.line ?? c.original_line)}` })),
        ],
        since,
      ),
    );

    for (const c of pr.statusCheckRollup ?? []) {
      // Check runs report `conclusion`, older commit statuses report `state`.
      if (!["FAILURE", "ERROR", "TIMED_OUT"].includes(text(c.conclusion || c.state))) continue;
      const job = text(c.detailsUrl).match(/\/actions\/runs\/\d+\/job\/(\d+)/)?.[1];
      const log = job ? await gh(["run", "view", "--job", job, "--log-failed"], cwd).catch(() => "") : "";
      out.push(`${tag}CI check "${text(c.name || c.context)}" failed${log ? `:\n${log.trim().slice(-3_000)}` : ""}`);
    }
  }

  if (state.ticket.url) {
    const issue = JSON.parse(await gh(["issue", "view", state.ticket.url, "--json", "comments"], state.repos[0]!.repoRoot)) as { comments: Raw[] };
    out.push(
      ...trustedFeedback(
        issue.comments.map((c) => ({ body: text(c.body), association: text(c.authorAssociation), at: text(c.createdAt), where: "reply on the issue" })),
        since,
      ),
    );
  }
  return out;
}

export async function commentOn(kind: "pr" | "issue", url: string, body: string, cwd: string): Promise<void> {
  await gh([kind, "comment", url, "--body", `${body}\n\n${COMMENT_MARK}`], cwd);
}
