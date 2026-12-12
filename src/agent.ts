import { existsSync, realpathSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { loadConfig, type AgentConfig } from "./config.js";
import { ToolLoopEngine } from "./engines/tool-loop.js";
import type { Engine, EngineContext } from "./engines/types.js";
import { git, run } from "./exec.js";
import { commentOn } from "./followup.js";
import { openDraftPr, prBody, prTitle, updatePrBody } from "./github.js";
import { readingOrder, splitDiff } from "./evidence.js";
import { Budget, BudgetExceededError } from "./guardrails.js";
import { handoffNote, handoffPath, readTrace } from "./handoff.js";
import { enforcePolicy, trackRecord } from "./policy.js";
import { combinedDiff, reviewDiff, runGates } from "./review.js";
import { loadState, runDir, runIdFor, runWorkRoot, saveState, type RepoState, type RunState } from "./state.js";
import type { RepoHandle } from "./tools/index.js";
import { Tracer, type TraceLine } from "./trace.js";
import type { ModelProvider, Ticket } from "./types.js";
import { Workspace } from "./workspace.js";

export interface RepoInput {
  /** Path to the git repository. */
  path: string;
  /** Short name the agent uses for it. Defaults to the folder name. */
  name?: string;
}

export interface RunOptions {
  ticket: Ticket;
  /** Repositories the ticket touches. */
  repos?: RepoInput[];
  /** Shorthand for a single repository. */
  repoRoot?: string;
  /** What writes the code. Defaults to the tool loop on `provider`. */
  engine?: Engine;
  /** Model for the tool-loop engine, and the reviewer if none is given. */
  provider?: ModelProvider;
  /** Independent reviewer. */
  reviewer?: ModelProvider;
  config?: Partial<AgentConfig>;
  /** Commit locally but do not push or open PRs. */
  dryRun?: boolean;
  /** Discard any previous run for this ticket and start over. */
  fresh?: boolean;
  /**
   * Continue a finished run. The feedback goes to the agent; an
   * empty list re-checks the worktrees as they are, for work a person did.
   */
  followUp?: {
    feedback: string[];
    /** When the feedback was collected. */
    at: string;
    /** Merge the latest base branch into the PR first. */
    mergeBase?: boolean;
  };
  /** Start from the base branch on origin instead of the local one. */
  latest?: boolean;
  /** Print progress to stderr. */
  verbose?: boolean;
}

export interface RunResult {
  state: RunState;
  tracePath: string;
  /** True when a finished run was found and returned without doing work. */
  alreadyDone: boolean;
}

/**
 * Runs one ticket end to end, across one or more repositories:
 *   engine writes code → harness gates → independent review
 *   → fix attempts if needed → one commit per repo → linked draft PRs.
 *
 * Safe to call again after a crash: it resumes from the last checkpoint,
 * and finished runs are returned as-is rather than repeated.
 */
export async function runTicket(opts: RunOptions): Promise<RunResult> {
  const inputs = resolveRepos(opts.repos?.length ? opts.repos : opts.repoRoot ? [{ path: opts.repoRoot }] : []);
  const engine = opts.engine ?? (opts.provider ? new ToolLoopEngine(opts.provider) : undefined);
  const reviewer = opts.reviewer ?? opts.provider;
  if (!engine) throw new Error("runTicket needs an engine or a provider");
  if (!reviewer) throw new Error("runTicket needs a reviewer when the engine is not a model provider");

  const runId = runIdFor(opts.ticket.id, inputs.map((r) => r.name));
  const workRoot = runWorkRoot(runId);
  const tracer = new Tracer(runId, opts.verbose);
  const branch = Workspace.branchFor(opts.ticket.id);
  const configs = new Map(inputs.map((r) => [r.name, loadConfig(r.path, opts.config)]));
  const runConfig = configs.get(inputs[0]!.name)!;

  if (opts.fresh) await discardRun(runId, inputs, branch);

  const existing = await loadState(runId);
  const finished = existing && ["ready", "pr_opened", "gates_failed", "needs_input"].includes(existing.status);
  if (opts.followUp && !existing) throw new Error(`no run named ${runId} to continue`);
  if (existing && opts.followUp) startFollowUp(existing, opts.followUp.feedback, opts.followUp.at);
  else if (finished) {
    await writeHandoff(existing); // runs finished by an older version have none
    return { state: existing, tracePath: tracer.path, alreadyDone: true };
  }

  const state: RunState = existing ?? {
    version: 2,
    runId,
    ticket: opts.ticket,
    engine: engine.name,
    repos: inputs.map<RepoState>((r) => ({
      name: r.name,
      repoRoot: r.path,
      worktreeDir: join(workRoot, r.name),
      branch,
      baseBranch: configs.get(r.name)!.baseBranch,
    })),
    status: "running",
    messages: [],
    steps: 0,
    usage: { inputTokens: 0, outputTokens: 0 },
    fixAttempts: 0,
    gates: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  state.status = "running";
  state.engine = engine.name;
  state.dryRun = Boolean(opts.dryRun);
  state.models = { authors: [...new Set([...(state.models?.authors ?? []), engine.model ?? "unknown"])], reviewer: reviewer.model };
  delete state.error;
  delete state.question;

  const used = state.budgetBase ?? { steps: 0, tokens: 0 };
  const budget = new Budget(runConfig.maxSteps + used.steps, runConfig.maxTotalTokens + used.tokens, state.steps, state.usage);
  const save = () => saveState(state);

  try {
    await enforcePolicy(engine.name, runId);
    const repos: RepoHandle[] = [];
    const merged = new Set<RepoState>();
    for (const r of state.repos) {
      const fromOrigin = opts.latest && !r.baseSha;
      if (fromOrigin) await git(["fetch", "origin", r.baseBranch], r.repoRoot);
      let ws = await Workspace.open({ ...r, startPoint: fromOrigin ? `origin/${r.baseBranch}` : undefined });
      if (state.syncPending && r.commitSha) {
        r.pushedSha ??= r.prUrl ? r.commitSha : undefined;
        r.parentSha = r.commitSha;
        if (r.prUrl) {
          const { head, baseSha } = await ws.pull(r.baseBranch, opts.followUp?.mergeBase);
          if (opts.followUp?.mergeBase && head !== r.commitSha) {
            r.commits = [...(r.commits ?? [r.commitSha]), head];
            r.commitSha = head;
            merged.add(r);
          }
          r.parentSha = head;
          r.baseSha = baseSha;
          ws = await Workspace.open(r);
        }
      }
      r.baseSha ??= ws.baseSha; // pinned on first open so a resumed run diffs against the same commit
      const config = configs.get(r.name) ?? loadConfig(r.repoRoot, opts.config);
      if (config.setup && !r.setupDone) {
        const res = await run(config.setup, { cwd: ws.root, timeoutSec: config.commandTimeoutSec });
        if (res.code !== 0) {
          throw new Error(`setup \`${config.setup.join(" ")}\` failed in ${r.name}: ${(res.stderr || res.stdout).trim().slice(-1_000)}`);
        }
        r.setupDone = true;
      }
      repos.push({ ws, config, parentSha: r.parentSha });
    }
    delete state.syncPending;
    await save();
    await tracer.emit({
      type: "run_started",
      ticketId: opts.ticket.id,
      resumed: Boolean(existing),
      engine: engine.name,
      repos: state.repos.map((r) => r.name),
    });

    const ctx: EngineContext = { state, repos, workRoot, config: runConfig, budget, tracer, save };

    for (;;) {
      if (!state.awaitingEvaluation) {
        const { summary, question } = await engine.implement(ctx, state.pendingFeedback);
        if (question) {
          state.status = "needs_input";
          state.question = question;
          delete state.pendingFeedback;
          await save();
          await finishTrace(tracer, state, budget);
          await writeHandoff(state);
          if (state.ticket.url && !opts.dryRun) {
            // The question is already saved and printed, so a failed comment is not fatal.
            await commentOn("issue", state.ticket.url, `The agent needs an answer before it can continue:\n\n${question}`, state.repos[0]!.repoRoot).catch(
              (err: unknown) => console.error(`question not posted: ${errorMessage(err)}`),
            );
          }
          return { state, tracePath: tracer.path, alreadyDone: false };
        }
        state.summary = summary;
        state.awaitingEvaluation = true;
        delete state.pendingFeedback;
        await save();
      }

      const problems = await evaluate(state, repos, runConfig, reviewer, budget, tracer);
      state.awaitingEvaluation = false;
      if (problems.length === 0) break;

      if (state.fixAttempts >= runConfig.maxFixAttempts) {
        state.status = "gates_failed";
        state.error = `not ready after ${state.fixAttempts} fix attempts: ${problems.join("; ")}`;
        await save();
        await finishTrace(tracer, state, budget);
        await writeHandoff(state);
        return { state, tracePath: tracer.path, alreadyDone: false };
      }
      state.fixAttempts += 1;
      state.pendingFeedback = problems;
      await tracer.emit({ type: "fix_attempt", attempt: state.fixAttempts, reasons: problems });
      await save();
    }

    // One commit per changed repo. On resume, existing commits are reused.
    for (const [i, r] of state.repos.entries()) {
      if (r.commitSha && !r.parentSha) continue;
      const ws = repos[i]!.ws;
      const files = await ws.changedFiles();
      if (files.length === 0) continue;
      const sha = await ws.commit(
        `${state.ticket.id}: ${state.ticket.title}\n\n${state.summary ?? ""}\n\nRun: ${state.runId}`,
        r.parentSha,
      );
      delete r.parentSha;
      if (sha) {
        r.commits = [...(r.commits ?? (r.commitSha ? [r.commitSha] : [])), sha];
        r.commitSha = sha;
        await tracer.emit({ type: "commit", repo: r.name, sha, files });
      }
      await save();
    }

    if (opts.dryRun) {
      state.status = "ready";
    } else {
      const changed = state.repos.filter((r) => r.commitSha);
      state.trackRecord = await trackRecord(engine.name, changed.map((r) => r.name));
      // Written before anything is pushed, and read once so every PR body shows the same timeline.
      const events = await writeHandoff(state);
      let opened = false;
      for (const r of changed) {
        if (r.prUrl && (r.pushedSha ?? r.commitSha) === r.commitSha) continue;
        const update = Boolean(r.prUrl);
        const pr = await openDraftPr(r, prTitle(state), prBody(state, r, events));
        r.prUrl = pr.url;
        r.pushedSha = r.commitSha;
        opened ||= !update;
        await tracer.emit({ type: "pr", repo: r.name, url: pr.url, reused: pr.reused });
        await save();
        // A comment, not a new description: people may have edited that.
        if (update) await commentOn("pr", pr.url, merged.has(r) && state.fixAttempts === 0 ? `Merged ${r.baseBranch} into this branch and ran the checks again.` : `Pushed ${r.commitSha!.slice(0, 8)}: ${state.summary ?? "follow-up"}`, r.repoRoot);
      }
      // Each PR was opened before its siblings had URLs; now link them all.
      if (opened && changed.length > 1) {
        for (const r of changed) await updatePrBody(r, prBody(state, r, events));
      }
      state.status = "pr_opened";
    }
    await save();
    await finishTrace(tracer, state, budget);
    await writeHandoff(state);
    return { state, tracePath: tracer.path, alreadyDone: false };
  } catch (err) {
    state.status = "failed";
    state.error = err instanceof BudgetExceededError ? `budget: ${err.message}` : errorMessage(err);
    state.steps = budget.steps;
    state.usage = budget.usage;
    await save();
    await finishTrace(tracer, state, budget);
    await writeHandoff(state);
    return { state, tracePath: tracer.path, alreadyDone: false };
  }
}

/** Puts a finished run back to work, with its own budget and fix attempts. */
function startFollowUp(state: RunState, feedback: string[], at: string): void {
  state.feedbackAt = at;
  // A follow-up that crashed keeps the feedback it had not handled yet.
  const pending = [...(state.pendingFeedback ?? []), ...feedback];
  if (feedback.length === 0 && ["failed", "running"].includes(state.status)) return; // plain resume
  if (pending.length) state.pendingFeedback = pending;
  state.awaitingEvaluation = pending.length === 0;
  state.syncPending = true;
  state.fixAttempts = 0;
  state.budgetBase = { steps: state.steps, tokens: state.usage.inputTokens + state.usage.outputTokens };
}

/** Runs harness gates, then the independent review if the gates pass. */
async function evaluate(
  state: RunState,
  repos: RepoHandle[],
  config: AgentConfig,
  reviewer: ModelProvider,
  budget: Budget,
  tracer: Tracer,
): Promise<string[]> {
  state.gates = await runGates(repos);
  for (const g of state.gates) await tracer.emit({ type: "gate", ...g });
  const failed = state.gates.filter((g) => !g.passed && !g.advisory);
  if (failed.length > 0) {
    delete state.review;
    return failed.map((g) => `${g.name}: ${g.detail}`);
  }
  const diff = await combinedDiff(repos);
  state.readFirst = readingOrder(splitDiff(diff), config.testGlobs);
  const { verdict, usage } = await reviewDiff(reviewer, state.ticket, diff, config.maxTokensPerTurn);
  budget.record(usage);
  state.usage = budget.usage;
  state.review = verdict;
  await tracer.emit({ type: "review", verdict: verdict.verdict, issues: verdict.issues });
  return verdict.verdict === "approve" ? [] : verdict.issues.map((i) => `reviewer: ${i}`);
}

/** Resolves paths, fills in default names and rejects bad or duplicate names. */
export function resolveRepos(raw: RepoInput[]): Required<RepoInput>[] {
  if (raw.length === 0) throw new Error("no repository given");
  const out = raw.map((r) => {
    const path = realpathSync(r.path);
    const name = r.name ?? basename(path);
    if (!/^[A-Za-z0-9._-]+$/.test(name) || name === "." || name === "..") {
      throw new Error(`invalid repo name "${name}": use letters, digits, dot, dash or underscore`);
    }
    return { path, name };
  });
  const names = out.map((r) => r.name);
  const dupe = names.find((n, i) => names.indexOf(n) !== i);
  if (dupe) throw new Error(`two repositories are named "${dupe}"; give them distinct names with name=path`);
  return out;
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

/**
 * Writes handoff.md next to state.json, atomically, and returns the trace
 * it was built from. Never throws: the note is a convenience, and failing
 * to write it must not change the run's status or hide the real error.
 */
async function writeHandoff(state: RunState): Promise<TraceLine[]> {
  try {
    const events = await readTrace(state.runId);
    const file = handoffPath(state.runId);
    await mkdir(runDir(state.runId), { recursive: true });
    await writeFile(`${file}.tmp`, handoffNote(state, events));
    await rename(`${file}.tmp`, file);
    return events;
  } catch (err) {
    console.error(`handoff note not written: ${errorMessage(err)}`);
    return [];
  }
}

/** Removes a previous run's worktrees, branches and records. */
async function discardRun(runId: string, repos: Required<RepoInput>[], branch: string): Promise<void> {
  const workRoot = runWorkRoot(runId);
  for (const r of repos) {
    const dir = join(workRoot, r.name);
    if (existsSync(dir)) await Workspace.remove(r.path, dir);
    await git(["worktree", "prune"], r.path);
    const branches = await git(["branch", "--list", branch], r.path);
    if (branches.trim()) await git(["branch", "-D", branch], r.path);
  }
  await rm(workRoot, { recursive: true, force: true });
  await rm(runDir(runId), { recursive: true, force: true });
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
