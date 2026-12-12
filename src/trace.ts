import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { runDir } from "./state.js";

export type TraceEvent =
  | { type: "run_started"; ticketId: string; resumed: boolean; engine: string; repos: string[] }
  | { type: "model_call"; step: number; inputTokens: number; outputTokens: number; ms: number; stopReason: string }
  | { type: "tool_call"; step: number; tool: string; input: unknown; ok: boolean; ms: number; output: string }
  | { type: "external_agent"; step: number; command: string; code: number; timedOut: boolean; ms: number; output: string }
  | { type: "guardrail"; step: number; rule: string; detail: string }
  | { type: "gate"; name: string; passed: boolean; detail: string; advisory?: boolean }
  | { type: "review"; verdict: string; issues: string[] }
  | { type: "fix_attempt"; attempt: number; reasons: string[] }
  | { type: "commit"; repo: string; sha: string; files: string[] }
  | { type: "pr"; repo: string; url: string; reused: boolean }
  | { type: "run_finished"; status: string; steps: number; totalTokens: number; error?: string };

/** An event as stored in trace.jsonl. */
export type TraceLine = TraceEvent & { ts: string; runId: string };

/**
 * Append-only JSONL trace for one run. Every model call, tool call,
 * guardrail hit and gate result lands here, so a run can be audited or
 * replayed after the fact.
 */
export class Tracer {
  private readonly file: string;

  constructor(private readonly runId: string, private readonly echo = false) {
    this.file = join(runDir(runId), "trace.jsonl");
  }

  async emit(event: TraceEvent): Promise<void> {
    await mkdir(runDir(this.runId), { recursive: true });
    const line = JSON.stringify({ ts: new Date().toISOString(), runId: this.runId, ...event });
    await appendFile(this.file, line + "\n");
    if (this.echo) console.error(format(event));
  }

  get path(): string {
    return this.file;
  }
}

/** One line per event. Never prints tool or agent output, so it is safe to show outside the machine. */
export function format(e: TraceEvent): string {
  switch (e.type) {
    case "model_call":
      return `  · step ${e.step}: model ${e.stopReason} (${e.inputTokens}+${e.outputTokens} tokens, ${e.ms}ms)`;
    case "tool_call":
      return `    ${e.ok ? "✓" : "✗"} ${e.tool} ${summarize(e.input)}`;
    case "external_agent":
      return `  · step ${e.step}: ${e.command} ${e.timedOut ? "timed out" : `exited ${e.code}`} (${Math.round(e.ms / 1000)}s)`;
    case "commit":
      return `  ✓ commit ${e.repo} ${e.sha.slice(0, 8)} (${e.files.length} files)`;
    case "pr":
      return `  ✓ pr ${e.repo}: ${e.url}${e.reused ? " (existing)" : ""}`;
    case "guardrail":
      return `    ⛔ ${e.rule}: ${e.detail}`;
    case "gate":
      return `  ${e.passed ? "✓" : "✗"} gate ${e.name}: ${e.detail.split("\n")[0]}`;
    case "review":
      return `  review: ${e.verdict}${e.issues.length ? ` (${e.issues.length} issues)` : ""}`;
    case "fix_attempt":
      return `  ↻ fix attempt ${e.attempt}: ${e.reasons.join("; ")}`;
    default:
      return `  ${e.type}`;
  }
}

function summarize(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const o = input as Record<string, unknown>;
  return String(o.path ?? o.name ?? o.pattern ?? o.dir ?? "").slice(0, 80);
}
