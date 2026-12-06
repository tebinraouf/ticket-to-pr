import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { t2prHome } from "./config.js";
import type { GateResult, Message, ReviewVerdict, RunStatus, Ticket, Usage } from "./types.js";

/**
 * Everything needed to resume a run. Saved after every model turn and
 * before any tool runs, so a crash never loses a decision the model made
 * and a resumed run never asks the model the same question twice.
 */
export interface RunState {
  version: 1;
  runId: string;
  ticket: Ticket;
  repoRoot: string;
  worktreeDir: string;
  branch: string;
  baseBranch: string;
  status: RunStatus;
  messages: Message[];
  steps: number;
  usage: Usage;
  fixAttempts: number;
  gates: GateResult[];
  review?: ReviewVerdict;
  summary?: string;
  commitSha?: string;
  prUrl?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export function runDir(runId: string): string {
  return join(t2prHome(), "runs", runId);
}

export function worktreeDirFor(runId: string): string {
  return join(t2prHome(), "worktrees", runId);
}

/** Deterministic run id: same ticket and repo resume the same run. */
export function runIdFor(ticketId: string, repoName: string): string {
  const clean = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return `${clean(repoName)}--${clean(ticketId)}`;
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
  return JSON.parse(await readFile(file, "utf8")) as RunState;
}
