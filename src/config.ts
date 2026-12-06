import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface AgentConfig {
  /** Model used for planning and editing. */
  model: string;
  /** Model used for the independent review pass. Defaults to `model`. */
  reviewModel?: string;
  /** Hard cap on model turns per run, across fix attempts. */
  maxSteps: number;
  /** Hard cap on input + output tokens per run. */
  maxTotalTokens: number;
  /** Max tokens per single model response. */
  maxTokensPerTurn: number;
  /** How many times gate failures are fed back to the agent before giving up. */
  maxFixAttempts: number;
  /**
   * Named commands the agent may run. The model picks a name, never a raw
   * command line, so it cannot run anything outside this list.
   */
  commands: Record<string, string[]>;
  /** Command names that must pass before a PR is opened. */
  requiredChecks: string[];
  /** Globs the agent may never write to. */
  writeDenylist: string[];
  /** Largest diff (added + removed lines) the agent may produce. */
  maxDiffLines: number;
  /** Largest single file the agent may read or write, in bytes. */
  maxFileBytes: number;
  /** Seconds before a command is killed. */
  commandTimeoutSec: number;
  /** Files loaded as team standards into the agent's context. */
  standardsFiles: string[];
  /** Base branch to branch from and target with the PR. */
  baseBranch: string;
}

export const DEFAULT_CONFIG: AgentConfig = {
  model: process.env.T2PR_MODEL ?? "",
  maxSteps: 40,
  maxTotalTokens: 600_000,
  maxTokensPerTurn: 8_000,
  maxFixAttempts: 2,
  commands: { test: ["npm", "test"] },
  requiredChecks: ["test"],
  writeDenylist: [
    ".git/**",
    ".github/**",
    "**/.env",
    "**/.env.*",
    "**/*.pem",
    "**/*.key",
    "package-lock.json",
    "**/node_modules/**",
  ],
  maxDiffLines: 400,
  maxFileBytes: 200_000,
  commandTimeoutSec: 300,
  standardsFiles: ["AGENTS.md", "CONTRIBUTING.md"],
  baseBranch: "main",
};

/** Repo-level overrides live in `.t2pr.json` at the target repo's root. */
export function loadConfig(repoRoot: string, overrides: Partial<AgentConfig> = {}): AgentConfig {
  const file = join(repoRoot, ".t2pr.json");
  let fromRepo: Partial<AgentConfig> = {};
  if (existsSync(file)) {
    fromRepo = JSON.parse(readFileSync(file, "utf8")) as Partial<AgentConfig>;
  }
  return { ...DEFAULT_CONFIG, ...fromRepo, ...overrides };
}

/** Where runs, traces and worktrees are kept. Override with T2PR_HOME. */
export function t2prHome(): string {
  return process.env.T2PR_HOME ?? join(homedir(), ".t2pr");
}
