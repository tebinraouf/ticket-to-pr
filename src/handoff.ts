import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { runDir, type RepoState, type RunState } from "./state.js";
import { format, type TraceLine } from "./trace.js";

const MAX_EVENTS = 200;
const MAX_LINE = 300;

export function handoffPath(runId: string): string {
  return join(runDir(runId), "handoff.md");
}

/** A run's trace events. A line cut short by a crash is skipped. */
export async function readTrace(runId: string): Promise<TraceLine[]> {
  const file = join(runDir(runId), "trace.jsonl");
  if (!existsSync(file)) return [];
  const events: TraceLine[] = [];
  for (const line of (await readFile(file, "utf8")).split("\n")) {
    try {
      if (line) events.push(JSON.parse(line) as TraceLine);
    } catch {
      // half-written line
    }
  }
  return events;
}

/**
 * The trace as a fenced block, one line per event, newest last. Only what
 * `format()` prints, cut to its first line: this text goes into PR bodies,
 * so tool output, file contents and agent output must never reach it. The
 * fence keeps model-chosen text (paths, gate details) from rendering as
 * Markdown or mentioning anyone. Drops the oldest lines to fit `maxChars`.
 */
export function timeline(events: TraceLine[], maxChars = Infinity): string {
  const lines = events.slice(-MAX_EVENTS).map((e) => format(e).split("\n")[0]!.trim().slice(0, MAX_LINE));
  const note = () => (lines.length < events.length ? `(last ${lines.length} of ${events.length} events)\n` : "");
  const render = () => `${note()}\`\`\`text\n${lines.join("\n")}\n\`\`\``;
  while (lines.length > 0 && render().length > maxChars) lines.shift();
  return lines.length ? render() : events.length ? `(${events.length} events, omitted for size)` : "(no events)";
}

/**
 * What a person needs to pick a run up, whatever its status: why it
 * stopped, what exists on disk, and what to type next.
 */
export function handoffNote(state: RunState, events: TraceLine[]): string {
  const failedGates = state.gates.filter((g) => !g.passed && !g.advisory);
  const tokens = state.usage.inputTokens + state.usage.outputTokens;
  const list = (items: string[]) => items.map((i) => `- ${i}`).join("\n");

  const why = [`**Status: ${state.status}**`];
  if (state.question) why.push(`The agent asks: ${state.question}`);
  if (state.error) why.push(`Stopped because: ${state.error}`);
  if (failedGates.length) {
    why.push(`Failed gates:\n${list(failedGates.map((g) => `**${g.name}**: ${g.detail.split("\n")[0]}`))}`);
  }
  if (state.review) {
    why.push(`Independent review: **${state.review.verdict}**${state.review.issues.length ? `\n${list(state.review.issues)}` : ""}`);
  }
  if (state.pendingFeedback?.length) {
    why.push(`Feedback the agent had not yet acted on:\n${list(state.pendingFeedback)}`);
  }

  return `# Handoff: ${state.ticket.id}: ${state.ticket.title}

${why.join("\n\n")}

## What was done
${state.summary ?? "(the agent gave no summary)"}

${state.repos.map((r) => repoLines(state, r)).join("\n")}

## Numbers
- Run id: \`${state.runId}\`
- Engine: ${state.engine}
- Steps: ${state.steps}
- Tokens: ${tokens ? tokens.toLocaleString("en-US") : "not reported"}
- Fix attempts: ${state.fixAttempts}

## How to continue
${howToContinue(state)}

## Timeline
${timeline(events)}
`;
}

function repoLines(state: RunState, r: RepoState): string {
  // Gates are the only record of whether an uncommitted repo was touched.
  const touched =
    state.repos.length > 1
      ? state.gates.some((g) => g.name.startsWith(`${r.name}/`))
      : state.gates.some((g) => g.name === "has_changes" && g.passed);
  const work = r.commitSha
    ? `commit \`${r.commitSha}\``
    : state.gates.length === 0
      ? "no commit (gates never ran; check `git status` in the worktree)"
      : touched
        ? "uncommitted changes"
        : "no changes";
  return `- **${r.name}**: branch \`${r.branch}\`, ${work}${r.prUrl ? `, PR ${r.prUrl}` : ""}\n  - worktree: \`${r.worktreeDir}\``;
}

/** Says what re-running really does for this status: only a `failed` run resumes. */
function howToContinue(state: RunState): string {
  const worktrees = `\`\`\`\n${state.repos.map((r) => `cd ${r.worktreeDir}`).join("\n")}\n\`\`\``;
  const fresh = "Add `--fresh` to start over instead. That deletes the worktrees and the branch, including any uncommitted work in them.";
  switch (state.status) {
    case "needs_input":
      return `Answer with:\n\`\`\`\nt2pr continue ${state.runId} --message "your answer"\n\`\`\`\nOr reply on the issue, if the ticket came from one, and run \`t2pr continue ${state.runId}\`.`;
    case "pr_opened":
      return `The draft PRs are open. Review, approve and merge them. To have the agent act on review comments and CI failures, run \`t2pr continue ${state.runId}\`. The work is also in:\n${worktrees}`;
    case "ready":
      return `The change is committed on the branch but nothing was pushed. Inspect or push it from:\n${worktrees}\nRe-running the same \`t2pr run\` command returns this result without doing work. ${fresh}`;
    case "gates_failed":
      return `Nothing was committed or pushed. The agent's uncommitted work is in:\n${worktrees}\nThe run used all its fix attempts, so re-running the same \`t2pr run\` command returns this result without retrying. Choose one:\n- Fix it by hand in the worktree, then \`t2pr continue ${state.runId}\` re-checks it and carries on.\n- Give the agent a hint: \`t2pr continue ${state.runId} --message "..."\`. Add \`--engine\` to hand it to a different engine.\n- Re-run with \`--fresh\` to start over, which deletes the worktrees and the branch, including that uncommitted work.`;
    default:
      return `Nothing was pushed. Work so far is in:\n${worktrees}\nRe-run the same \`t2pr run\` command to resume from the last checkpoint: finished steps are not repeated. ${fresh}`;
  }
}
