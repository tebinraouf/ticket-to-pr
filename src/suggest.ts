import { readTrace } from "./handoff.js";
import { loadOutcomes } from "./outcomes.js";
import { loadAllStates } from "./state.js";
import type { GateResult } from "./types.js";

/** Fewer cases than this say nothing, however bad they look. */
const MIN_CASES = 5;
const MIN_HITS = 3;
const MAX_LINKS = 10;

/** An improvement worth an issue, with the numbers behind it. */
export interface Suggestion {
  /** The same problem always gives the same key, whatever the numbers are by then. */
  key: string;
  title: string;
  body: string;
}

/** Hidden in the issue, so a suggestion is recognised when the local record of it is missing. */
export const ideaMark = (key: string) => `<!-- ticket-to-pr idea ${key} -->`;

interface Tally {
  hits: number;
  total: number;
  prs: string[];
}

/**
 * What saved runs and outcomes say should improve in one repo, most frequent
 * problem first. Issues can be public, so only gate names, counts and links to
 * the repo's own PRs go in: gate details hold paths and command output.
 */
export async function findSuggestions(repoPath: string): Promise<Suggestion[]> {
  const failing = new Map<string, Tally>();
  const overruled = new Map<string, Tally>();
  const edited: Tally = { hits: 0, total: 0, prs: [] };

  for (const state of await loadAllStates()) {
    const repo = state.repos.find((r) => r.repoRoot === repoPath);
    if (!repo) continue;
    // With several repos, gates are named `<repo>/<gate>`; the rest belong to another repo or to none.
    const prefix = state.repos.length > 1 ? `${repo.name}/` : "";
    const own = (gates: GateResult[]) => gates.filter((g) => g.name.startsWith(prefix)).map((g) => ({ ...g, name: g.name.slice(prefix.length) }));

    // The state holds only each gate's last result; the trace also has failures a fix attempt cleared.
    const traced = (await readTrace(state.runId)).filter((e) => e.type === "gate");
    const failed = new Map<string, boolean>();
    for (const g of own([...traced, ...state.gates])) {
      if (!g.advisory) failed.set(g.name, Boolean(failed.get(g.name)) || !g.passed);
    }
    for (const [gate, hit] of failed) add(tallyOf(failing, gate), hit);

    const outcome = (await loadOutcomes(state.runId)).find((o) => o.repo === repo.name);
    if (!outcome || outcome.state === "open") continue;
    const merged = outcome.state === "merged";
    if (merged) add(edited, outcome.humanCommits > 0, outcome.prUrl);
    for (const g of own(state.gates)) {
      if (g.advisory && !g.passed) add(tallyOf(overruled, g.name), merged, outcome.prUrl);
    }
  }

  const found: (Suggestion & { hits: number })[] = [];
  const consider = (t: Tally, minShare: number, idea: { key: string; title: string; evidence: string; advice: string; criterion: string }) => {
    if (t.total < MIN_CASES || t.hits < MIN_HITS || t.hits / t.total < minShare) return;
    const links = t.prs.slice(0, MAX_LINKS).map((url) => `\n- ${url}`).join("");
    const body = `**Evidence:** ${idea.evidence}${links}

${idea.advice}

- [ ] ${idea.criterion}

Suggested by \`t2pr loop\` from its saved runs. Nothing happens unless a person adds the \`agent\` label. Close this if it is not useful; it will not be suggested again.

${ideaMark(idea.key)}`;
    found.push({ key: idea.key, title: idea.title, body, hits: t.hits });
  };

  for (const [gate, t] of failing) {
    consider(t, 1 / 3, {
      key: `gate:${gate}`,
      title: `Find out why the ${gate} gate fails so often`,
      evidence: `the gate \`${gate}\` failed at least once in ${t.hits} of the ${t.total} runs that reached it.`,
      advice: "Look for a cause in this repository, such as a flaky check, confusing code or a rule that is not written down. Do not loosen the gate.",
      criterion: `The common cause of \`${gate}\` failures is fixed, and the gate is as strict as before`,
    });
  }
  for (const [gate, t] of overruled) {
    consider(t, 1 / 2, {
      key: `advisory:${gate}`,
      title: `Agree on when the ${gate} warning matters`,
      evidence: `the advisory gate \`${gate}\` warned on ${t.total} PRs that have been decided, and ${t.hits} of them were merged anyway.`,
      advice: "A warning people are used to ignoring hides the one that matters. Find out what these PRs have in common.",
      criterion: `It is written down when a \`${gate}\` warning is fine to merge and when it is not`,
    });
  }
  consider(edited, 1 / 3, {
    key: "edited",
    title: "Find out what people keep fixing in the agent's PRs",
    evidence: `${edited.hits} of ${edited.total} merged PRs had commits from people on top of the agent's.`,
    advice: "Compare those commits with the agent's and look for corrections that repeat.",
    criterion: "Corrections that repeat are covered by a test, a check or a written rule",
  });
  return found.sort((a, b) => b.hits - a.hits);
}

function tallyOf(tallies: Map<string, Tally>, gate: string): Tally {
  const t = tallies.get(gate) ?? { hits: 0, total: 0, prs: [] };
  tallies.set(gate, t);
  return t;
}

function add(t: Tally, hit: boolean, pr?: string): void {
  t.total += 1;
  if (!hit) return;
  t.hits += 1;
  if (pr) t.prs.push(pr);
}
