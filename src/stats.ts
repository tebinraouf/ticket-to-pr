import type { LocalSettings } from "./config.js";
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
  /** Runs whose engine reported no tokens (external agents without `json`), so averages exclude them. */
  runsWithoutTokens: number;
  avgTokens: number;
  byEngine: Record<string, { runs: number; delivered: number }>;
  /** Dollars, from the prices in config.json. Undefined when no run's engine has a price. */
  cost?: number;
  /** Why undelivered runs stopped, most common first. */
  stopReasons: { name: string; count: number }[];
}

const isDelivered = (s: RunState) => s.status === "ready" || s.status === "pr_opened";

function stopReasons(s: RunState): string[] {
  const gates = s.gates.filter((g) => !g.passed && !g.advisory);
  // "api/check:test" and "web/check:test" are the same kind of failure.
  if (gates.length) return [...new Set(gates.map((g) => g.name.slice(g.name.indexOf("/") + 1)))];
  const known = s.error?.match(/^(budget|policy|setup)\b/)?.[1];
  if (known) return [known];
  return [s.status === "gates_failed" ? "review: changes requested" : "engine or harness error"];
}

/**
 * Numbers across every run in $T2PR_HOME, from the checkpoints alone.
 * shortcut: counts only the gates failing when a run stopped, not ones a fix
 * attempt later cleared; read gate events from the traces if that is needed.
 */
export function computeStats(states: RunState[], prices: LocalSettings["prices"] = {}): Stats {
  const finished = states.filter((s) => s.status !== "running" && s.status !== "needs_input");
  const delivered = finished.filter(isDelivered);
  const tokens = (s: RunState) => s.usage.inputTokens + s.usage.outputTokens;
  const withTokens = finished.filter((s) => tokens(s) > 0);
  const avg = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : 0);

  const byEngine: Stats["byEngine"] = {};
  const reasons = new Map<string, number>();
  for (const s of finished) {
    const e = (byEngine[s.engine] ??= { runs: 0, delivered: 0 });
    e.runs++;
    if (isDelivered(s)) {
      e.delivered++;
      continue;
    }
    for (const name of stopReasons(s)) reasons.set(name, (reasons.get(name) ?? 0) + 1);
  }

  const priced = states.filter((s) => prices[s.engine] && tokens(s) > 0);
  const cost = priced.length
    ? priced.reduce((sum, s) => sum + (s.usage.inputTokens * prices[s.engine]!.input + s.usage.outputTokens * prices[s.engine]!.output) / 1e6, 0)
    : undefined;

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
    cost,
    stopReasons: [...reasons].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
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
  if (s.cost !== undefined) {
    lines.push(`cost:          $${s.cost.toFixed(2)} total${s.delivered ? `, $${(s.cost / s.delivered).toFixed(2)} per delivered run` : ""}`);
  }
  for (const [name, e] of Object.entries(s.byEngine)) {
    lines.push(`engine ${name}: ${e.delivered}/${e.runs} delivered (${pct(e.delivered, e.runs)})`);
  }
  if (s.stopReasons.length) {
    lines.push("why runs stopped:");
    for (const g of s.stopReasons) lines.push(`  ${String(g.count).padStart(3)}  ${g.name}`);
  }
  return lines.join("\n") + "\n";
}
