import type { RunOptions } from "./agent.js";
import { pickEngine } from "./engine-select.js";
import { fetchFeedback } from "./followup.js";
import type { RunState } from "./state.js";

/**
 * Collects what is new about a finished run and returns the options that
 * continue it, or undefined when there is nothing to act on. Changes nothing
 * itself, so callers can still leave the run alone.
 */
export async function prepareContinue(
  state: RunState,
  opts: { message?: string; engine?: string; model?: string } = {},
): Promise<RunOptions | undefined> {
  const at = new Date().toISOString();
  const feedback = await fetchFeedback(state, state.feedbackAt ?? state.updatedAt);
  if (opts.message) feedback.unshift(`from the person in charge: ${opts.message}`);
  // The other statuses are worth resuming or re-checking without feedback.
  if (feedback.length === 0 && ["needs_input", "pr_opened", "ready"].includes(state.status)) return undefined;
  const { engine, reviewer } = pickEngine(opts.engine, opts.model, state.repos[0]!.repoRoot);
  return {
    repos: state.repos.map((r) => ({ name: r.name, path: r.repoRoot })),
    ticket: state.ticket,
    engine,
    reviewer,
    config: opts.model ? { model: opts.model } : {},
    // A run that never pushed stays local unless it already has a PR.
    dryRun: state.dryRun ?? !state.repos.some((r) => r.prUrl),
    followUp: { feedback, at },
  };
}
