import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { t2prHome } from "./config.js";
import type { GateResult, Message, ReviewVerdict, RunStatus, Ticket, Usage } from "./types.js";

/** One repository taking part in a run. */
export interface RepoState {
  /** Short name the agent uses to address this repo, e.g. "api". */
  name: string;
  repoRoot: string;
  worktreeDir: string;
  branch: string;
  baseBranch: string;
  /** Commit the branch started from. Changes are measured against it. */
  baseSha?: string;
  commitSha?: string;
  /** Every commit the tool made, so later ones by people can be told apart. */
  commits?: string[];
  /** Set while following up: the commit the next one goes on top of. */
  parentSha?: string;
  /** The repo's setup command has run in the worktree. */
  setupDone?: boolean;
  /** Last commit pushed to the PR. */
  pushedSha?: string;
  prUrl?: string;
}

/**
 * Everything needed to resume a run. Saved after every model turn and
 * before any tool runs, so a crash never loses a decision the model made
 * and a resumed run never asks the model the same question twice.
 */
export interface RunState {
  version: 2;
  runId: string;
  ticket: Ticket;
  engine: string;
  repos: RepoState[];
  status: RunStatus;
  /** Conversation for the tool-loop engine. Empty for external engines. */
  messages: Message[];
  steps: number;
  usage: Usage;
  fixAttempts: number;
  /** Set once the agent says it is done, until gates and review finish. */
  awaitingEvaluation?: boolean;
  /** Feedback waiting to be given to the agent on its next turn. */
  pendingFeedback?: string[];
  gates: GateResult[];
  review?: ReviewVerdict;
  /** Files a human should read first, riskiest first, with the reason. */
  readFirst?: string[];
  /** What became of this engine's earlier PRs, for the PR description. */
  trackRecord?: string;
  summary?: string;
  /** What the agent needs a person to answer, when status is needs_input. */
  question?: string;
  /** Never push or open PRs, also when the run is continued later. */
  dryRun?: boolean;
  /** A follow-up has started but the worktrees are not synced with the PR yet. */
  syncPending?: boolean;
  /** Models that worked on the change, and the one that reviewed it last. */
  models?: { authors: string[]; reviewer?: string };
  /** Steps and tokens used before the current follow-up, which gets its own budget. */
  budgetBase?: { steps: number; tokens: number };
  /** When feedback was last collected. Older comments have been handled. */
  feedbackAt?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export function runDir(runId: string): string {
  return join(t2prHome(), "runs", runId);
}

/** All of a run's worktrees sit side by side in one folder, one per repo. */
export function runWorkRoot(runId: string): string {
  return join(t2prHome(), "worktrees", runId);
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/** Deterministic run id: the same ticket on the same repos resumes the same run. */
export function runIdFor(ticketId: string, repoNames: string[]): string {
  return `${[...repoNames].sort().map(slug).join("+")}--${slug(ticketId)}`;
}

/** Atomic write: a crash mid-save leaves the previous checkpoint intact. */
export async function saveState(state: RunState): Promise<void> {
  const dir = runDir(state.runId);
  await mkdir(dir, { recursive: true });
  state.updatedAt = new Date().toISOString();
  const tmp = join(dir, "state.json.tmp");
  await writeFile(tmp, JSON.stringify(state, null, 2));
  await rename(tmp, join(dir, "state.json"));
}

export async function loadState(runId: string): Promise<RunState | undefined> {
  const file = join(runDir(runId), "state.json");
  if (!existsSync(file)) return undefined;
  const state = JSON.parse(await readFile(file, "utf8")) as RunState;
  if (state.version !== 2) {
    throw new Error(`run ${runId} was saved by an older version; rerun with --fresh`);
  }
  return state;
}

/** Every readable run. Old or half-written records are skipped rather than breaking the list. */
export async function loadAllStates(): Promise<RunState[]> {
  const dir = join(t2prHome(), "runs");
  if (!existsSync(dir)) return [];
  const out: RunState[] = [];
  for (const runId of await readdir(dir)) {
    try {
      const s = await loadState(runId);
      if (s) out.push(s);
    } catch {
      // skipped
    }
  }
  return out;
}
