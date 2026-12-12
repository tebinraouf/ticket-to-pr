import { basename } from "node:path";
import type { ExternalCommand } from "../config.js";
import { buildExternalPrompt } from "../context.js";
import { git, passEnv, run, safeEnv } from "../exec.js";
import { commandFor, readOutput } from "../llm/external.js";
import type { Engine, EngineContext } from "./types.js";

/**
 * Drives a coding agent CLI the developer already has installed and signed
 * in to, so no API key is needed. The CLI brings its own tools; this
 * engine only hands it the ticket and a folder of worktrees.
 *
 * Because those tools are not ours, the guardrails that matter move to
 * the harness: gates check protected paths, diff size and tests after the
 * fact, the branch must not move, and the reviewer still has to approve.
 * Each invocation counts as one step against the budget.
 */
export class ExternalAgentEngine implements Engine {
  readonly name: string;
  readonly model?: string;

  constructor(private readonly cmd: ExternalCommand, label = basename(cmd.command[0] ?? "?")) {
    this.name = `external:${label}`;
    this.model = cmd.model;
  }

  async implement(ctx: EngineContext, feedback?: string[]): Promise<{ summary: string; question?: string }> {
    const { state, repos, budget, tracer, workRoot } = ctx;
    budget.beginStep();
    state.steps = budget.steps;
    await ctx.save();

    const prompt = buildExternalPrompt(repos, state.ticket, feedback);
    const { argv, input } = commandFor(this.cmd, prompt);
    const started = Date.now();
    const res = await run(argv, {
      cwd: workRoot,
      input,
      timeoutSec: this.cmd.timeoutSec ?? 1800,
      env: safeEnv(passEnv(this.cmd.env)),
    });
    await tracer.emit({
      type: "external_agent",
      step: state.steps,
      command: this.name,
      code: res.code,
      timedOut: res.timedOut,
      ms: Date.now() - started,
      output: res.stdout.slice(-500),
    });
    if (res.code !== 0) {
      throw new Error(
        `${argv[0]} ${res.timedOut ? "timed out" : `exited with code ${res.code}`}: ${(res.stderr || res.stdout).trim().slice(-500)}`,
      );
    }

    const { text, usage } = readOutput(this.cmd, res.stdout);
    budget.record(usage);
    state.usage = budget.usage;

    // The agent was told to stay on its branch. Check rather than trust.
    for (const { ws } of repos) {
      const head = (await git(["rev-parse", "--abbrev-ref", "HEAD"], ws.root)).trim();
      if (head !== ws.branch) {
        await tracer.emit({ type: "guardrail", step: state.steps, rule: "branch_moved", detail: `${ws.name} is on ${head}` });
        throw new Error(`external agent switched ${ws.name} to branch "${head}"; expected "${ws.branch}"`);
      }
    }

    return { summary: extractSummary(text), question: extractQuestion(text) };
  }
}

/** Uses the last "SUMMARY:" line if the agent printed one, else the tail of its output. */
export function extractSummary(stdout: string): string {
  const lines = stdout.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i]!.match(/^\s*SUMMARY:\s*(.+)$/);
    if (m) return m[1]!.trim();
  }
  const tail = stdout.trim().slice(-600).trim();
  return tail || "(the agent printed no summary)";
}

/** The "QUESTION:" line, if the agent ended on one instead of a summary. */
export function extractQuestion(stdout: string): string | undefined {
  const last = stdout.split("\n").filter((l) => /^\s*(SUMMARY|QUESTION):/.test(l)).at(-1);
  return last?.match(/^\s*QUESTION:\s*(.+)$/)?.[1]?.trim();
}
