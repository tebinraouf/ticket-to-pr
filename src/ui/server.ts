import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { resolveRepos, runTicket, type RepoInput } from "../agent.js";
import { loadLocalSettings, t2prHome } from "../config.js";
import { prepareContinue } from "../continue.js";
import { pickEngine } from "../engine-select.js";
import { run } from "../exec.js";
import { loadAllStates, loadState, runDir, runIdFor, type RunState } from "../state.js";
import { computeStats } from "../stats.js";
import { parseMarkdownTicket } from "../ticket.js";
import type { RunStatus } from "../types.js";
import { PAGE } from "./page.js";

export interface UiOptions {
  port?: number;
  /** Allow starting and continuing runs from the browser. */
  allowStart?: boolean;
  /** Fixed token, for tests. A random one is made otherwise. */
  token?: string;
}

export interface UiHandle {
  server: Server;
  url: string;
  token: string;
  close(): Promise<void>;
}

const MAX_BODY = 256 * 1024;
const RUN_ID = /^[A-Za-z0-9._+-]+$/;

/**
 * A small local web UI over the run records in $T2PR_HOME.
 *
 * It listens on 127.0.0.1 only. Every API call needs the token printed at
 * startup, and the Host header must be a loopback name, so another site in
 * the same browser cannot read runs or start one (including through DNS
 * rebinding). The page itself holds no data until it has the token.
 */
export async function startUi(opts: UiOptions = {}): Promise<UiHandle> {
  const token = opts.token ?? randomBytes(18).toString("base64url");
  const active = new Map<string, Promise<unknown>>();

  const server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      send(res, 500, { error: err instanceof Error ? err.message : String(err) });
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const host = (req.headers.host ?? "").replace(/:\d+$/, "");
    if (!["127.0.0.1", "localhost", "[::1]"].includes(host)) {
      return send(res, 403, { error: "forbidden host" });
    }
    const url = new URL(req.url ?? "/", "http://localhost");

    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      });
      res.end(PAGE);
      return;
    }

    if (!url.pathname.startsWith("/api/")) return send(res, 404, { error: "not found" });
    if (!tokenOk(req.headers["x-t2pr-token"], token)) return send(res, 401, { error: "missing or wrong token" });

    if (req.method === "GET" && url.pathname === "/api/info") {
      return send(res, 200, { home: t2prHome(), allowStart: Boolean(opts.allowStart) });
    }

    if (req.method === "GET" && url.pathname === "/api/runs") {
      const states = await loadAllStates();
      return send(res, 200, { runs: listRuns(states, active), stats: computeStats(states, loadLocalSettings().prices) });
    }

    const m = url.pathname.match(/^\/api\/runs\/([^/]+)(\/diff)?$/);
    if (req.method === "GET" && m) {
      const runId = decodeURIComponent(m[1]!);
      if (!RUN_ID.test(runId)) return send(res, 400, { error: "bad run id" });
      const state = await safeLoad(runId);
      if (!state) return send(res, 404, { error: "no such run" });
      if (m[2]) return send(res, 200, { repos: await repoDiffs(state) });
      const { messages, ...rest } = state;
      return send(res, 200, {
        run: { ...rest, active: active.has(runId), messageCount: messages.length },
        trace: await readTrace(runId),
      });
    }

    if (req.method === "POST" && url.pathname === "/api/runs") {
      if (!opts.allowStart) return send(res, 403, { error: "this UI was started read-only" });
      try {
        const body = JSON.parse(await readBody(req)) as StartRequest;
        return send(res, 202, startRun(body, active));
      } catch (err) {
        return send(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
    }

    const c = url.pathname.match(/^\/api\/runs\/([^/]+)\/continue$/);
    if (req.method === "POST" && c) {
      if (!opts.allowStart) return send(res, 403, { error: "this UI was started read-only" });
      const runId = decodeURIComponent(c[1]!);
      if (!RUN_ID.test(runId)) return send(res, 400, { error: "bad run id" });
      try {
        const { message } = JSON.parse(await readBody(req)) as { message?: unknown };
        if (message !== undefined && typeof message !== "string") throw new Error("message must be text");
        const state = await safeLoad(runId);
        if (!state) return send(res, 404, { error: "no such run" });
        if (active.has(state.runId)) return send(res, 409, { error: `run ${state.runId} is already in progress` });
        if (!CONTINUABLE.includes(state.status)) {
          return send(res, 409, { error: `run ${state.runId} is in progress. If it was interrupted, use: t2pr continue ${state.runId}` });
        }
        return send(res, ...(await continueRun(state, message?.trim(), active)));
      } catch (err) {
        return send(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
    }

    return send(res, 404, { error: "not found" });
  }

  await new Promise<void>((resolve) => server.listen(opts.port ?? 4317, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    server,
    token,
    url: `http://127.0.0.1:${port}/#token=${token}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

interface StartRequest {
  ticket: string;
  repos: RepoInput[];
  engine?: string;
  model?: string;
  dryRun?: boolean;
  fresh?: boolean;
}

/** Starts a run in this process and returns its id right away. */
function startRun(body: StartRequest, active: Map<string, Promise<unknown>>): { runId: string } {
  if (typeof body.ticket !== "string" || !body.ticket.trim()) throw new Error("ticket text is required");
  if (!Array.isArray(body.repos) || body.repos.length === 0) throw new Error("at least one repository is required");
  const ticket = parseMarkdownTicket(body.ticket, "TICKET");
  const repos = resolveRepos(body.repos.map((r) => ({ path: String(r.path), name: r.name ? String(r.name) : undefined })));
  const runId = runIdFor(ticket.id, repos.map((r) => r.name));
  if (active.has(runId)) throw new Error(`run ${runId} is already in progress`);
  const { engine, reviewer } = pickEngine(body.engine, body.model, repos[0]!.path);
  const work = runTicket({
    ticket,
    repos,
    engine,
    reviewer,
    config: body.model ? { model: body.model } : {},
    dryRun: body.dryRun !== false,
    fresh: Boolean(body.fresh),
  }).finally(() => active.delete(runId));
  active.set(runId, work);
  work.catch(() => undefined); // failures are recorded in the run state
  return { runId };
}

const CONTINUABLE: RunStatus[] = ["needs_input", "gates_failed", "failed", "ready", "pr_opened"];

/** Continues a finished run in this process, or says why there is nothing to do. */
async function continueRun(
  state: RunState,
  message: string | undefined,
  active: Map<string, Promise<unknown>>,
): Promise<[code: number, body: unknown]> {
  const { runId } = state;
  const prepared = prepareContinue(state, { message });
  // Claimed before feedback is fetched, so a second click cannot start the run twice.
  active.set(runId, prepared);
  let work: Promise<unknown> | undefined;
  try {
    const options = await prepared;
    if (!options) {
      const nothing =
        state.status === "needs_input"
          ? "Still waiting for an answer. Type it in the box, or reply on the issue."
          : "Nothing new: no failing checks and no new comments from people with access to the repo.";
      return [200, { runId, started: false, message: nothing }];
    }
    resolveRepos(options.repos!); // a repo that moved is reported here; later it would only fail in the background
    work = runTicket(options).finally(() => active.delete(runId));
    active.set(runId, work);
    work.catch(() => undefined); // failures are recorded in the run state
    return [202, { runId, started: true }];
  } finally {
    if (!work) active.delete(runId);
  }
}

interface RunSummary {
  runId: string;
  ticketId: string;
  title: string;
  status: string;
  engine: string;
  repos: { name: string; prUrl?: string; commitSha?: string }[];
  steps: number;
  tokens: number;
  fixAttempts: number;
  updatedAt: string;
  active: boolean;
  error?: string;
}

function listRuns(states: RunState[], active: Map<string, unknown>): RunSummary[] {
  const out: RunSummary[] = [];
  for (const s of states) {
    const runId = s.runId;
    out.push({
      runId,
      ticketId: s.ticket.id,
      title: s.ticket.title,
      status: s.status,
      engine: s.engine,
      repos: s.repos.map((r) => ({ name: r.name, prUrl: r.prUrl, commitSha: r.commitSha })),
      steps: s.steps,
      tokens: s.usage.inputTokens + s.usage.outputTokens,
      fixAttempts: s.fixAttempts,
      updatedAt: s.updatedAt,
      active: active.has(runId),
      error: s.error,
    });
  }
  return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** Old or half-written records are skipped rather than breaking the list. */
async function safeLoad(runId: string): Promise<RunState | undefined> {
  try {
    return await loadState(runId);
  } catch {
    return undefined;
  }
}

async function readTrace(runId: string): Promise<unknown[]> {
  const file = join(runDir(runId), "trace.jsonl");
  if (!existsSync(file)) return [];
  const lines = (await readFile(file, "utf8")).split("\n").filter(Boolean);
  const events: unknown[] = [];
  for (const line of lines.slice(-2000)) {
    try {
      events.push(JSON.parse(line));
    } catch {
      // a line being written right now
    }
  }
  return events;
}

const MAX_DIFF = 400_000;

/**
 * Each repo's change, read without touching the agent's worktree: the
 * commit if there is one, otherwise tracked changes plus untracked files.
 */
async function repoDiffs(state: RunState): Promise<{ name: string; diff: string; truncated: boolean }[]> {
  const out = [];
  for (const r of state.repos) {
    let diff = "";
    if (r.baseSha && existsSync(r.worktreeDir)) {
      const target = r.commitSha ? [r.baseSha, r.commitSha] : [r.baseSha];
      diff = (await run(["git", "diff", "--no-color", ...target], { cwd: r.worktreeDir })).stdout;
      if (!r.commitSha) {
        const untracked = (await run(["git", "ls-files", "--others", "--exclude-standard"], { cwd: r.worktreeDir })).stdout
          .split("\n")
          .filter(Boolean);
        for (const f of untracked.slice(0, 200)) {
          const res = await run(["git", "diff", "--no-color", "--no-index", "/dev/null", f], { cwd: r.worktreeDir });
          diff += res.stdout;
        }
      }
    }
    out.push({ name: r.name, diff: diff.slice(0, MAX_DIFF), truncated: diff.length > MAX_DIFF });
  }
  return out;
}

function tokenOk(given: string | string[] | undefined, expected: string): boolean {
  if (typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function send(res: ServerResponse, code: number, body: unknown): void {
  if (res.headersSent) return;
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("request too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
