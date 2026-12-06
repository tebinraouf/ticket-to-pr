import { existsSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename } from "node:path";
import { loadConfig, type AgentConfig } from "./config.js";
import { buildSystemPrompt, ticketMessage } from "./context.js";
import { git } from "./exec.js";
import { openDraftPr, prBody } from "./github.js";
import { Budget, BudgetExceededError } from "./guardrails.js";
import { reviewDiff, runGates } from "./review.js";
import {
  loadState,
  runDir,
  runIdFor,
  saveState,
  worktreeDirFor,
  type RunState,
} from "./state.js";
import { executeTool, TOOL_SPECS } from "./tools/index.js";
import { Tracer } from "./trace.js";
import type { Block, ModelProvider, Ticket } from "./types.js";
import { Workspace } from "./workspace.js";

export interface RunOptions {
  repoRoot: string;
  ticket: Ticket;
  provider: ModelProvider;
  /** Independent reviewer. Defaults to the main provider. */
  reviewer?: ModelProvider;
  config?: Partial<AgentConfig>;
  /** Commit locally but do not push or open a PR. */
  dryRun?: boolean;
  /** Discard any previous run for this ticket and start over. */
  fresh?: boolean;
  /** Print progress to stderr. */
  verbose?: boolean;
}

export interface RunResult {
  state: RunState;
  tracePath: string;
  /** True when a finished run was found and returned without doing work. */
  alreadyDone: boolean;
}

const MAX_NUDGES = 2;

/**
 * Runs one ticket end to end:
 *   model loop (plan → tool calls) → harness gates → independent review
 *   → fix attempts if needed → commit → draft PR.
 *
 * Safe to call again after a crash: it resumes from the last checkpoint,
 * and finished runs are returned as-is rather than repeated.
 */
export async function runTicket(opts: RunOptions): Promise<RunResult> {
  const repoRoot = realpathSync(opts.repoRoot);
  const config = loadConfig(repoRoot, opts.config);
  const runId = runIdFor(opts.ticket.id, basename(repoRoot));
  const tracer = new Tracer(runId, opts.verbose);
  const reviewer = opts.reviewer ?? opts.provider;

  if (opts.fresh) await discardRun(repoRoot, runId, Workspace.branchFor(opts.ticket.id));

  const existing = await loadState(runId);
  if (existing && ["ready", "pr_opened", "gates_failed"].includes(existing.status)) {
    return { state: existing, tracePath: tracer.path, alreadyDone: true };
  }

  const state: RunState = existing ?? {
    version: 1,
    runId,
    ticket: opts.ticket,
    repoRoot,
    worktreeDir: worktreeDirFor(runId),
    branch: Workspace.branchFor(opts.ticket.id),
    baseBranch: config.baseBranch,
    status: "running",
    messages: [{ role: "user", content: [{ type: "text", text: ticketMessage(opts.ticket) }] }],
    steps: 0,
    usage: { inputTokens: 0, outputTokens: 0 },
    fixAttempts: 0,
    gates: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  state.status = "running";
  delete state.error;
  await saveState(state);
  await tracer.emit({ type: "run_started", ticketId: opts.ticket.id, resumed: Boolean(existing) });

  const ws = await Workspace.open({
    repoRoot,
    worktreeDir: state.worktreeDir,
    branch: state.branch,
    baseBranch: state.baseBranch,
  });
  const system = await buildSystemPrompt(ws, config);
  const budget = new Budget(config.maxSteps, config.maxTotalTokens, state.steps, state.usage);

  try {
    let nudges = 0;
    for (;;) {
      // A checkpoint can end on an assistant turn whose tools never ran
      // (crash between saving and acting). Resume by running those tools;
      // they are idempotent, so running them twice is safe.
      if (state.messages.at(-1)?.role !== "assistant") {
        budget.beginStep();
        state.steps = budget.steps;
        const started = Date.now();
        const res = await opts.provider.complete({
          system,
          messages: state.messages,
          tools: TOOL_SPECS,
          maxTokens: config.maxTokensPerTurn,
        });
        budget.record(res.usage);
        state.usage = budget.usage;
        await tracer.emit({
          type: "model_call",
          step: state.steps,
          inputTokens: res.usage.inputTokens,
          outputTokens: res.usage.outputTokens,
          ms: Date.now() - started,
          stopReason: res.stopReason,
        });
        state.messages.push({
          role: "assistant",
          content: res.content.length ? res.content : [{ type: "text", text: "(no output)" }],
        });
        // Record the decision before acting on it.
        await saveState(state);
      }

      const assistant = state.messages.at(-1)!;
      const uses = assistant.content.filter(
        (b): b is Extract<Block, { type: "tool_use" }> => b.type === "tool_use",
      );

      if (uses.length === 0) {
        if (++nudges > MAX_NUDGES) throw new Error("model stopped without calling finish");
        state.messages.push({
          role: "user",
          content: [{ type: "text", text: "Continue using the tools. Call finish when the ticket is complete." }],
        });
        await saveState(state);
        continue;
      }
      nudges = 0;

      const results: Block[] = [];
      let finishSummary: string | undefined;
      for (const use of uses) {
        const started = Date.now();
        const outcome = await executeTool(use.name, use.input, { ws, config });
        await tracer.emit({
          type: "tool_call",
          step: state.steps,
          tool: use.name,
          input: redactInput(use.input),
          ok: !outcome.isError,
          ms: Date.now() - started,
          output: outcome.output.slice(0, 500),
        });
        if (outcome.guardrail) {
          await tracer.emit({ type: "guardrail", step: state.steps, rule: outcome.guardrail, detail: outcome.output });
        }
        if (outcome.finished) finishSummary = outcome.finished.summary;
        results.push({ type: "tool_result", toolUseId: use.id, content: outcome.output, isError: outcome.isError });
      }

      if (finishSummary === undefined) {
        state.messages.push({ role: "user", content: results });
        await saveState(state);
        continue;
      }

      state.summary = finishSummary;
      const problems = await evaluate(state, ws, config, reviewer, budget, tracer);
      if (problems.length === 0) {
        state.messages.push({ role: "user", content: results });
        break;
      }
      if (state.fixAttempts >= config.maxFixAttempts) {
        state.messages.push({ role: "user", content: results });
        state.status = "gates_failed";
        state.error = `not ready after ${state.fixAttempts} fix attempts: ${problems.join("; ")}`;
        await saveState(state);
        await finishTrace(tracer, state, budget);
        return { state, tracePath: tracer.path, alreadyDone: false };
      }
      state.fixAttempts += 1;
      await tracer.emit({ type: "fix_attempt", attempt: state.fixAttempts, reasons: problems });
      results.push({
        type: "text",
        text: `The change is not ready yet. Fix these problems, re-run the checks, then call finish again:\n${problems.map((p) => `- ${p}`).join("\n")}`,
      });
      state.messages.push({ role: "user", content: results });
      await saveState(state);
    }

    // Commit once. On resume, an existing commit is reused.
    if (!state.commitSha) {
      const files = await ws.changedFiles();
      state.commitSha = await ws.commit(
        `${state.ticket.id}: ${state.ticket.title}\n\n${state.summary ?? ""}\n\nRun: ${state.runId}`,
      );
      await tracer.emit({ type: "commit", sha: state.commitSha, files });
      await saveState(state);
    }

    if (opts.dryRun) {
      state.status = "ready";
    } else if (!state.prUrl) {
      const pr = await openDraftPr(state, prBody(state));
      state.prUrl = pr.url;
      state.status = "pr_opened";
      await tracer.emit({ type: "pr", url: pr.url, reused: pr.reused });
    } else {
      state.status = "pr_opened";
    }
    await saveState(state);
    await finishTrace(tracer, state, budget);
    return { state, tracePath: tracer.path, alreadyDone: false };
  } catch (err) {
    state.status = "failed";
    state.error = err instanceof BudgetExceededError ? `budget: ${err.message}` : errorMessage(err);
    state.steps = budget.steps;
    state.usage = budget.usage;
    await saveState(state);
    await finishTrace(tracer, state, budget);
    return { state, tracePath: tracer.path, alreadyDone: false };
  }
}

/** Runs harness gates, then the independent review if the gates pass. */
async function evaluate(
  state: RunState,
  ws: Workspace,
  config: AgentConfig,
  reviewer: ModelProvider,
  budget: Budget,
  tracer: Tracer,
): Promise<string[]> {
  state.gates = await runGates(ws, config);
  for (const g of state.gates) await tracer.emit({ type: "gate", ...g });
  const failed = state.gates.filter((g) => !g.passed);
  if (failed.length > 0) {
    delete state.review;
    return failed.map((g) => `${g.name}: ${g.detail}`);
  }
  const { verdict, usage } = await reviewDiff(reviewer, state.ticket, await ws.diff(), config.maxTokensPerTurn);
  budget.record(usage);
  state.usage = budget.usage;
  state.review = verdict;
  await tracer.emit({ type: "review", verdict: verdict.verdict, issues: verdict.issues });
  return verdict.verdict === "approve" ? [] : verdict.issues.map((i) => `reviewer: ${i}`);
}

async function finishTrace(tracer: Tracer, state: RunState, budget: Budget): Promise<void> {
  await tracer.emit({
    type: "run_finished",
    status: state.status,
    steps: state.steps,
    totalTokens: budget.totalTokens,
    error: state.error,
  });
}

/** Removes a previous run's worktree, branch and records. */
async function discardRun(repoRoot: string, runId: string, branch: string): Promise<void> {
  const dir = worktreeDirFor(runId);
  if (existsSync(dir)) await Workspace.remove(repoRoot, dir);
  await git(["worktree", "prune"], repoRoot);
  const branches = await git(["branch", "--list", branch], repoRoot);
  if (branches.trim()) await git(["branch", "-D", branch], repoRoot);
  await rm(runDir(runId), { recursive: true, force: true });
}

/** Keeps traces small: file contents are summarised, not copied. */
function redactInput(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input ?? {})) {
    out[k] = typeof v === "string" && v.length > 200 ? `[${v.length} chars]` : v;
  }
  return out;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
