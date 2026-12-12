import { riskyAnywhere, splitDiff } from "./evidence.js";
import { diffLineCount, globToRegExp } from "./guardrails.js";
import type { RunState } from "./state.js";

/** Larger changes wait for a person, whatever they touch. */
export const MAX_AUTO_MERGE_LINES = 150;

/**
 * Why a PR must wait for a person. Empty means it may merge on its own.
 *
 * Written to fail closed: anything missing or unknown is a reason to wait.
 * `diff` is the whole PR as it would land on the base branch.
 */
export function reasonsToWait(
  state: RunState,
  pr: { diff: string; headSha: string; changesRequested: boolean },
  alwaysAsk: string[] = [],
): string[] {
  const reasons: string[] = [];
  const changed = state.repos.filter((r) => r.commitSha);
  if (state.status !== "pr_opened") reasons.push(`the run ended as ${state.status}`);
  if (changed.length !== 1) reasons.push("it spans several repositories");
  if (changed[0]?.pushedSha !== pr.headSha) reasons.push("the PR has commits the checks have not seen");

  // Advisory gates count here: a dependency change or an unproven test needs a person.
  for (const g of state.gates) if (!g.passed) reasons.push(`${g.name}: ${g.detail.split("\n")[0]}`);
  if (!state.gates.some((g) => g.name === "red_green" && g.passed)) reasons.push("no test is known to fail without the change");

  if (state.review?.verdict !== "approve") reasons.push("the reviewer has not approved it");
  if (pr.changesRequested) reasons.push("a person asked for changes");
  const wanted = state.ticket.acceptanceCriteria?.length ?? 0;
  const met = state.review?.criteria?.filter((c) => c.met).length ?? 0;
  if (wanted === 0) reasons.push("the ticket lists no acceptance criteria to check against");
  else if (met < wanted) reasons.push(`${met} of ${wanted} acceptance criteria are confirmed`);

  const { authors = [], reviewer } = state.models ?? {};
  if (!reviewer || authors.length === 0 || authors.includes("unknown")) reasons.push("the author's or reviewer's model is not known");
  else if (authors.includes(reviewer)) reasons.push(`the same model (${reviewer}) wrote and reviewed it`);

  const files = splitDiff(pr.diff);
  const lines = diffLineCount(pr.diff);
  if (files.length === 0) reasons.push("the diff could not be read");
  if (lines > MAX_AUTO_MERGE_LINES) reasons.push(`${lines} changed lines (limit ${MAX_AUTO_MERGE_LINES})`);
  for (const f of files) {
    if (alwaysAsk.some((g) => globToRegExp(g).test(f.file))) reasons.push(`${f.file} is on the always-ask list`);
  }
  reasons.push(...riskyAnywhere(files));
  return reasons;
}
