import { spawn } from "node:child_process";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Environment variables a child process may inherit. Secrets are never passed. */
const SAFE_ENV_KEYS = ["PATH", "HOME", "USER", "LANG", "TERM", "TMPDIR", "SystemRoot", "PATHEXT", "APPDATA", "LOCALAPPDATA", "USERPROFILE"];

export function safeEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { CI: "1", NO_COLOR: "1" };
  for (const key of SAFE_ENV_KEYS) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return { ...env, ...extra };
}

/** Copies the named variables from this process, for commands that need them. */
export function passEnv(names: string[] = []): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined) out[name] = value;
  }
  return out;
}

const MAX_CAPTURE = 10 * 1024 * 1024;

/** Runs argv without a shell, so arguments are never interpreted. */
export function run(
  argv: string[],
  opts: { cwd: string; timeoutSec?: number; env?: NodeJS.ProcessEnv; input?: string },
): Promise<ExecResult> {
  const [cmd, ...args] = argv;
  if (!cmd) throw new Error("empty command");
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? safeEnv(),
      shell: false,
      stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, (opts.timeoutSec ?? 120) * 1000);
    child.stdout!.on("data", (d: Buffer) => {
      if (stdout.length < MAX_CAPTURE) stdout += d.toString();
    });
    child.stderr!.on("data", (d: Buffer) => {
      if (stderr.length < MAX_CAPTURE) stderr += d.toString();
    });
    const done = (code: number, extraErr = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr: stderr + extraErr, timedOut });
    };
    child.on("error", (err) => done(127, err.message));
    child.on("close", (code) => done(code ?? 1));
    if (opts.input !== undefined && child.stdin) {
      child.stdin.on("error", () => undefined);
      child.stdin.end(opts.input);
    }
  });
}

/**
 * Runs git as the person running the tool, so commits carry their name.
 * Where git has no identity, as on most CI machines, commits use the tool's.
 */
export async function git(args: string[], cwd: string): Promise<string> {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  const fallback =
    ["commit", "merge", "revert"].includes(args[0]!) && (await run(["git", "config", "user.email"], { cwd, env })).code !== 0
      ? ["-c", "user.name=ticket-to-pr", "-c", "user.email=ticket-to-pr@users.noreply.github.com"]
      : [];
  const res = await run(["git", ...fallback, ...args], { cwd, env });
  if (res.code !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr.trim() || res.stdout.trim()}`);
  }
  return res.stdout;
}
