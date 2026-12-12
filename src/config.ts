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
  /**
   * argv run once in each new worktree, e.g. ["npm", "ci"]. A fresh worktree
   * has no installed dependencies, so most real repos need it.
   */
  setup?: string[];
  /** Command names that must pass before a PR is opened. */
  requiredChecks: string[];
  /** Globs the agent may never write to. A repo's list adds to the defaults. */
  writeDenylist: string[];
  /** Use only the repo's own `writeDenylist`, e.g. when tickets must edit the lockfile. */
  replaceDefaultDenylist?: boolean;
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
  /** Globs that mark a file as a test. Used by the test guard and the red-green check. */
  testGlobs: string[];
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
  testGlobs: ["**/*.test.*", "**/*.spec.*", "**/test/**", "**/tests/**", "**/__tests__/**", "**/*_test.*", "**/test_*.py"],
};

/** Repo-level overrides live in `.t2pr.json` at the target repo's root. */
export function loadConfig(repoRoot: string, overrides: Partial<AgentConfig> = {}): AgentConfig {
  const file = join(repoRoot, ".t2pr.json");
  let fromRepo: Partial<AgentConfig> = {};
  if (existsSync(file)) {
    fromRepo = JSON.parse(readFileSync(file, "utf8")) as Partial<AgentConfig>;
  }
  const config = { ...DEFAULT_CONFIG, ...fromRepo, ...overrides };
  const denied = [
    ...(config.replaceDefaultDenylist ? [] : DEFAULT_CONFIG.writeDenylist),
    ...config.writeDenylist,
    // The files a run is judged by. If it could edit them, one PR could drop
    // the checks or rewrite the rules for the next run. No setting allows it.
    ".git/**",
    ".t2pr.json",
    ...config.standardsFiles,
    ...(loadLocalSettings().policy?.writeDenylist ?? []),
  ];
  return { ...config, writeDenylist: [...new Set(denied)] };
}

/** Where runs, traces, worktrees and local settings live. Override with T2PR_HOME. */
export function t2prHome(): string {
  return process.env.T2PR_HOME ?? join(homedir(), ".t2pr");
}

/**
 * How to call an external coding agent CLI. Kept in local settings, never
 * in a repo, so each developer points it at whatever tool they use.
 */
export interface ExternalCommand {
  /** argv. `{prompt}` in any element is replaced with the prompt when promptVia is "arg". */
  command: string[];
  /** Send the prompt as an argument or on stdin. Default "stdin". */
  promptVia?: "arg" | "stdin";
  /** Extra environment variable names passed through to the command. */
  env?: string[];
  /** Seconds before the command is stopped. Default 1800. */
  timeoutSec?: number;
  /**
   * For a command that prints one JSON object: dot-separated paths to the
   * answer and the token counts. Several token paths are added together.
   */
  json?: { text: string; inputTokens?: string[]; outputTokens?: string[] };
  /** The model the command runs. `t2pr loop` only merges when author and reviewer differ. */
  model?: string;
}

/** A repository `t2pr loop` works on. */
export interface LoopRepo {
  path: string;
  /** Let the loop merge low-risk PRs, once the trial is over. Off by default. */
  autoMerge?: boolean;
  /** Globs of files whose changes always wait for a person. */
  alwaysAsk?: string[];
  /** Must succeed after a merge: a command that exits 0, or a URL that answers 2xx. */
  deployCheck?: { command?: string[]; url?: string };
}

/** Per-developer settings in `$T2PR_HOME/config.json`. */
export interface LocalSettings {
  /** "api" calls the model API directly; "external" drives an agent CLI. */
  engine?: "api" | "external";
  model?: string;
  externalAgent?: ExternalCommand;
  /** Command used for the review pass. Defaults to externalAgent. */
  externalReviewer?: ExternalCommand;
  /** More agent CLIs, chosen with `--engine <name>`. */
  agents?: Record<string, ExternalCommand>;
  /** Dollars per million tokens, by engine name as `t2pr stats` prints it. */
  prices?: Record<string, { input: number; output: number }>;
  /** Limits for every repo. A repo's `.t2pr.json` cannot loosen them. */
  policy?: {
    /** Globs of allowed engine names. */
    engines?: string[];
    /** Paths no run may change, on top of each repo's own list. */
    writeDenylist?: string[];
    maxRunsPerDay?: number;
    maxTokensPerDay?: number;
  };
  loop?: {
    repos: LoopRepo[];
    /** Local times between which new tickets may start, e.g. 22:00 to 07:00. */
    hours?: { from: string; to: string };
  };
}

export function loadLocalSettings(): LocalSettings {
  const file = join(t2prHome(), "config.json");
  if (!existsSync(file)) return {};
  return JSON.parse(readFileSync(file, "utf8")) as LocalSettings;
}
