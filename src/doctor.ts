import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, type AgentConfig } from "./config.js";
import { git, run } from "./exec.js";
import { globToRegExp, truncate } from "./guardrails.js";

export interface Finding {
  check: string;
  ok: boolean;
  detail: string;
  fix?: string;
}

/** Checks slower than this still pass, but every fix attempt re-runs them. */
const SLOW_CHECK_SEC = 120;

/**
 * Reports whether a repository is ready for a run, so a team learns why runs
 * would fail before spending tokens. Runs the repo's own required checks,
 * exactly as the gates do, and nothing else.
 */
export async function doctor(repoRoot: string): Promise<Finding[]> {
  const findings: Finding[] = [];
  const add = (check: string, ok: boolean, detail: string, fix?: string) =>
    findings.push(ok || !fix ? { check, ok, detail } : { check, ok, detail, fix });
  const tryGit = (...args: string[]) => git(args, repoRoot).then((out) => out.trim(), () => undefined);

  const head = await tryGit("rev-parse", "--verify", "HEAD");
  add(
    "git repository",
    head !== undefined,
    head !== undefined ? `HEAD is ${head.slice(0, 8)}` : "not a git repository, or it has no commits",
    "Run `git init` and make a first commit; the agent branches from a commit.",
  );

  const configFile = join(repoRoot, ".t2pr.json");
  let config: AgentConfig | undefined;
  let configError = "";
  try {
    config = loadConfig(repoRoot);
  } catch (err) {
    configError = (err as Error).message;
  }
  if (!config) {
    add("config file", false, `.t2pr.json does not parse: ${configError}`, "Fix the JSON syntax in .t2pr.json.");
  } else {
    add(
      "config file",
      existsSync(configFile),
      existsSync(configFile) ? ".t2pr.json parses" : ".t2pr.json is missing, so the defaults apply (`npm test` is the only check)",
      'Add a .t2pr.json at the repository root with at least "commands" and "requiredChecks".',
    );
  }

  const status = await tryGit("status", "--porcelain");
  const dirty = status ? status.split("\n").length : 0;
  // Uncommitted work never blocks a run: the agent gets its own worktree of the base branch.
  add(
    "working tree",
    status !== undefined,
    status === undefined
      ? "could not read git status"
      : dirty
        ? `${dirty} uncommitted changes; fine, but the agent works in a separate worktree of the base branch and will not see them`
        : "clean",
    "Fix the git repository check first.",
  );

  const origin = await tryGit("remote", "get-url", "origin");
  add(
    "origin remote",
    origin !== undefined,
    origin ?? "no remote named origin; PRs cannot be opened (--dry-run still works)",
    "Run `git remote add origin <url>`, or use --dry-run.",
  );

  if (!config) {
    for (const check of ["base branch", "commands", "standards files", "write denylist"]) {
      add(check, false, "not checked because .t2pr.json does not parse", "Fix .t2pr.json, then run doctor again.");
    }
    return findings;
  }

  const base = config.baseBranch;
  const hasBase = (await tryGit("rev-parse", "--verify", "--quiet", `refs/heads/${base}`)) !== undefined;
  add(
    "base branch",
    hasBase,
    hasBase ? `${base} exists locally` : `branch "${base}" does not exist locally`,
    `Run \`git fetch origin ${base}:${base}\`, or set "baseBranch" in .t2pr.json to the branch PRs should target.`,
  );

  const has = (name: string) => Object.prototype.hasOwnProperty.call(config.commands, name);
  const missing = config.requiredChecks.filter((name) => !has(name));
  const empty = Object.keys(config.commands).filter((name) => config.commands[name]!.length === 0);
  const problems = [
    ...(config.requiredChecks.length ? [] : ["requiredChecks is empty, so nothing would verify a change"]),
    ...(missing.length ? [`requiredChecks names commands that are not defined: ${missing.join(", ")}`] : []),
    ...(empty.length ? [`commands with an empty argv: ${empty.join(", ")}`] : []),
  ];
  add(
    "commands",
    problems.length === 0,
    problems.join("; ") || `required: ${config.requiredChecks.join(", ")}`,
    'In .t2pr.json, give every name in "requiredChecks" a non-empty argv under "commands", e.g. "test": ["npm", "test"].',
  );

  for (const name of config.requiredChecks) {
    if (!has(name) || config.commands[name]!.length === 0) continue; // already reported above
    const argv = config.commands[name]!;
    const started = Date.now();
    const res = await run(argv, { cwd: repoRoot, timeoutSec: config.commandTimeoutSec });
    const secs = Math.round((Date.now() - started) / 100) / 10;
    const cmd = `\`${argv.join(" ")}\``;
    if (res.code === 0 && !res.timedOut) {
      const slow = secs > SLOW_CHECK_SEC ? "; slow checks make every fix attempt slow" : "";
      add(`check:${name}`, true, `${cmd} passed in ${secs}s${slow}`);
    } else {
      const why = res.timedOut ? `timed out after ${config.commandTimeoutSec}s` : `exit ${res.code}`;
      const output = truncate(`${res.stdout}\n${res.stderr}`.trim(), 600);
      add(
        `check:${name}`,
        false,
        `${cmd} failed (${why}) after ${secs}s${output ? `\n${output}` : ""}`,
        res.timedOut
          ? 'Make the check faster, or raise "commandTimeoutSec" in .t2pr.json.'
          : `Make ${cmd} pass on ${base} before starting a run. It runs without a shell and with a minimal environment (PATH, HOME, CI=1), so it cannot rely on other variables.`,
      );
    }
  }

  const standards = config.standardsFiles.filter((f) => existsSync(join(repoRoot, f)));
  add(
    "standards files",
    standards.length > 0,
    standards.length ? `found ${standards.join(", ")}` : `none of ${config.standardsFiles.join(", ") || "(empty list)"} exist, so the agent gets no team rules`,
    `Add ${config.standardsFiles[0] ?? "AGENTS.md"} describing how your team writes and tests code, or list existing files in "standardsFiles".`,
  );

  // A repo config replaces the default denylist wholesale, so the essentials can vanish silently.
  const denied = (path: string) => config.writeDenylist.some((glob) => globToRegExp(glob).test(path));
  const uncovered = [".git/config", ".env"].filter((path) => !denied(path));
  add(
    "write denylist",
    uncovered.length === 0,
    uncovered.length ? `writeDenylist does not protect ${uncovered.join(" or ")}` : "covers .git/** and .env",
    'Add ".git/**" and "**/.env" to "writeDenylist" in .t2pr.json; setting the list replaces the defaults entirely.',
  );

  return findings;
}

export function formatDoctor(findings: Finding[]): string {
  const lines: string[] = [];
  for (const f of findings) {
    lines.push(`${f.ok ? "✓" : "✗"} ${f.check}: ${f.detail.replace(/\n/g, "\n    ")}`);
    if (f.fix) lines.push(`    fix: ${f.fix}`);
  }
  lines.push(`${findings.filter((f) => f.ok).length} of ${findings.length} checks passed`);
  return lines.join("\n") + "\n";
}
