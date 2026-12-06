import { execFile } from "node:child_process";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Environment variables a child process may inherit. Secrets are never passed. */
const SAFE_ENV_KEYS = ["PATH", "HOME", "LANG", "TERM", "TMPDIR", "SystemRoot", "PATHEXT"];

export function safeEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { CI: "1", NO_COLOR: "1" };
  for (const key of SAFE_ENV_KEYS) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return { ...env, ...extra };
}

/** Runs argv without a shell, so arguments are never interpreted. */
export function run(
  argv: string[],
  opts: { cwd: string; timeoutSec?: number; env?: NodeJS.ProcessEnv } ,
): Promise<ExecResult> {
  const [cmd, ...args] = argv;
  if (!cmd) throw new Error("empty command");
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      {
        cwd: opts.cwd,
        env: opts.env ?? safeEnv(),
        timeout: (opts.timeoutSec ?? 120) * 1000,
        maxBuffer: 10 * 1024 * 1024,
        shell: false,
      },
      (error, stdout, stderr) => {
        const err = error as (NodeJS.ErrnoException & { code?: number | string; killed?: boolean }) | null;
        resolve({
          code: err ? (typeof err.code === "number" ? err.code : 1) : 0,
          stdout: String(stdout),
          stderr: String(stderr) || (err && typeof err.code === "string" ? err.message : ""),
          timedOut: Boolean(err?.killed),
        });
      },
    );
  });
}

/** Runs git with a fixed identity so commits work in any environment. */
export async function git(args: string[], cwd: string): Promise<string> {
  const res = await run(
    ["git", "-c", "user.name=ticket-to-pr", "-c", "user.email=ticket-to-pr@users.noreply.github.com", ...args],
    { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
  );
  if (res.code !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr.trim() || res.stdout.trim()}`);
  }
  return res.stdout;
}
