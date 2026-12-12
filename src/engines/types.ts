import type { AgentConfig } from "../config.js";
import type { Budget } from "../guardrails.js";
import type { RunState } from "../state.js";
import type { RepoHandle } from "../tools/index.js";
import type { Tracer } from "../trace.js";

export interface EngineContext {
  state: RunState;
  repos: RepoHandle[];
  /** Folder holding one worktree per repo, named after the repo. */
  workRoot: string;
  /** Run-level settings (budgets, token limits), taken from the first repo. */
  config: AgentConfig;
  budget: Budget;
  tracer: Tracer;
  /** Checkpoints the run. Engines call it before acting on a decision. */
  save(): Promise<void>;
}

/**
 * Whatever writes the code. The harness around it stays the same: it owns
 * the worktrees, gates, review, fix loop, commits and PRs, and never takes
 * an engine's word that the work is done.
 */
export interface Engine {
  readonly name: string;
  /** The model behind it, when known. */
  readonly model?: string;
  /**
   * Makes changes in the worktrees until the engine believes the ticket is
   * done. `feedback` lists problems from the last gates or review, if any.
   * Returns a `question` instead of finishing when only a person can decide.
   */
  implement(ctx: EngineContext, feedback?: string[]): Promise<{ summary: string; question?: string }>;
}
