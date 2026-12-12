import { loadLocalSettings, type LocalSettings } from "./config.js";
import { globToRegExp, GuardrailError } from "./guardrails.js";
import { loadOutcomes } from "./outcomes.js";
import { loadAllStates } from "./state.js";

/** Whether `policy.engines` lets this engine run. Without that list, every engine may. */
export function engineAllowed(engine: string, policy: LocalSettings["policy"]): boolean {
  return !policy?.engines || policy.engines.some((g) => globToRegExp(g).test(engine));
}

/**
 * Enforces the limits in `$T2PR_HOME/config.json` before any work starts.
 * They live outside the repos, so nothing in a repo can loosen them.
 * shortcut: totals come from saved runs, so `--fresh` drops the old run's
 * tokens from the day's count; keep a separate ledger if that is abused.
 */
export async function enforcePolicy(engine: string, runId: string, now = new Date()): Promise<void> {
  const policy = loadLocalSettings().policy;
  if (!policy) return;
  if (policy.engines && !engineAllowed(engine, policy)) {
    throw new GuardrailError(`policy: engine "${engine}" is not allowed; allowed: ${policy.engines.join(", ")}`);
  }
  if (policy.maxRunsPerDay === undefined && policy.maxTokensPerDay === undefined) return;

  const today = now.toISOString().slice(0, 10);
  const states = (await loadAllStates()).filter((s) => s.steps > 0);
  const runs = states.filter((s) => s.runId !== runId && s.createdAt.startsWith(today)).length;
  if (policy.maxRunsPerDay !== undefined && runs >= policy.maxRunsPerDay) {
    throw new GuardrailError(`policy: ${runs} runs already started today (limit ${policy.maxRunsPerDay})`);
  }
  const tokens = states
    .filter((s) => s.updatedAt.startsWith(today))
    .reduce((sum, s) => sum + s.usage.inputTokens + s.usage.outputTokens, 0);
  if (policy.maxTokensPerDay !== undefined && tokens >= policy.maxTokensPerDay) {
    throw new GuardrailError(`policy: ${tokens} tokens already used today (limit ${policy.maxTokensPerDay})`);
  }
}

const MIN_HISTORY = 5;

/**
 * What became of this engine's earlier PRs in the same repos, so a reviewer
 * knows how much to trust this one. Silent until there is enough history.
 */
export async function trackRecord(engine: string, repos: string[]): Promise<string | undefined> {
  const decided = [];
  for (const s of await loadAllStates()) {
    if (s.engine !== engine) continue;
    for (const o of await loadOutcomes(s.runId)) {
      if (repos.includes(o.repo) && o.state !== "open") decided.push(o);
    }
  }
  if (decided.length < MIN_HISTORY) return undefined;
  const unchanged = decided.filter((o) => o.state === "merged" && o.humanCommits === 0).length;
  return `${unchanged} of this engine's last ${decided.length} decided PRs here merged unchanged`;
}
