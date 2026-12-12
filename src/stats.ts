import type { RunState } from "./state.js";

export interface Stats {
  runs: number;
  /** Still working, or waiting for a person to answer. */
  running: number;
  /** Finished runs that ended ready or pr_opened. */
  delivered: number;
  /** Delivered with no fix attempt: gates and review passed first time. */
  firstPass: number;
  notDelivered: number;
  avgSteps: number;
  avgFixAttempts: number;
  totalTokens: number;
  /** Runs whose engine reported no tokens (external agents), so averages exclude them. */
  runsWithoutTokens: number;
  avgTokens: number;
  byEngine: Record<string, { runs: number; delivered: number }>;
  /** Gates failing at the end of undelivered runs, most common first. */
  failedGates: { name: string; count: number }[];
}

const isDelivered = (s: RunState) => s.status === "ready" || s.status === "pr_opened";

/**
 * Numbers across every run in $T2PR_HOME, from the checkpoints alone.
 * shortcut: counts only the gates failing when a run stopped, not ones a fix
 * attempt later cleared; read gate events from the traces if that is needed.
 */
export function computeStats(states: RunState[]): Stats {
  const finished = states.filter((s) => s.status !== "running" && s.status !== "needs_input");
  const delivered = finished.filter(isDelivered);
  const tokens = (s: RunState) => s.usage.inputTokens + s.usage.outputTokens;
  const withTokens = finished.filter((s) => tokens(s) > 0);
  const avg = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : 0);

  const byEngine: Stats["byEngine"] = {};
  const gates = new Map<string, number>();
  for (const s of finished) {
    const e = (byEngine[s.engine] ??= { runs: 0, delivered: 0 });
    e.runs++;
    if (isDelivered(s)) {
      e.delivered++;
      continue;
    }
    for (const g of s.gates) {
      if (g.passed || g.advisory) continue;
      // "api/check:test" and "web/check:test" are the same kind of failure.
      const name = g.name.slice(g.name.indexOf("/") + 1);
      gates.set(name, (gates.get(name) ?? 0) + 1);
    }
  }

  return {
    runs: states.length,
    running: states.length - finished.length,
    delivered: delivered.length,
    firstPass: delivered.filter((s) => s.fixAttempts === 0).length,
    notDelivered: finished.length - delivered.length,
    avgSteps: avg(finished.map((s) => s.steps)),
    avgFixAttempts: avg(finished.map((s) => s.fixAttempts)),
    totalTokens: withTokens.reduce((a, s) => a + tokens(s), 0),
    runsWithoutTokens: finished.length - withTokens.length,
    avgTokens: Math.round(avg(withTokens.map(tokens))),
    byEngine,
    failedGates: [...gates].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
  };
}

const pct = (n: number, of: number) => (of ? `${Math.round((n / of) * 100)}%` : "n/a");

export function formatStats(s: Stats): string {
  const finished = s.delivered + s.notDelivered;
  const lines = [
    `runs:          ${s.runs}${s.running ? ` (${s.running} running or waiting)` : ""}`,
    `delivered:     ${s.delivered}/${finished} (${pct(s.delivered, finished)})`,
    `first pass:    ${s.firstPass}/${finished} (${pct(s.firstPass, finished)})`,
    `avg steps:     ${s.avgSteps}   avg fix attempts: ${s.avgFixAttempts}`,
    `tokens:        ${s.totalTokens.toLocaleString("en-US")} total, ${s.avgTokens.toLocaleString("en-US")} per run` +
      (s.runsWithoutTokens ? ` (${s.runsWithoutTokens} runs reported none)` : ""),
  ];
  for (const [name, e] of Object.entries(s.byEngine)) {
    lines.push(`engine ${name}: ${e.delivered}/${e.runs} delivered (${pct(e.delivered, e.runs)})`);
  }
  if (s.failedGates.length) {
    lines.push("why runs stopped:");
    for (const g of s.failedGates) lines.push(`  ${String(g.count).padStart(3)}  ${g.name}`);
  }
  return lines.join("\n") + "\n";
}
