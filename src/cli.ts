#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { runTicket, type RepoInput } from "./agent.js";
import { loadConfig, loadLocalSettings, t2prHome } from "./config.js";
import { ExternalAgentEngine } from "./engines/external.js";
import { ToolLoopEngine } from "./engines/tool-loop.js";
import type { Engine } from "./engines/types.js";
import { AnthropicProvider } from "./llm/anthropic.js";
import { ExternalCliProvider } from "./llm/external.js";
import { loadState, runDir } from "./state.js";
import { loadTicket } from "./ticket.js";
import type { ModelProvider } from "./types.js";

const HELP = `ticket-to-pr: turn a ticket into reviewed, tested draft pull requests

Usage:
  t2pr run --ticket <file.md|file.json> [--repo <path> | --repo name=path ...]
           [--engine api|external] [--model <id>] [--dry-run] [--fresh]
  t2pr status <run-id>
  t2pr trace <run-id>

Options:
  --repo      Repository to change. Repeat for a ticket that spans several
              repos; name each one with name=path (default: current directory)
  --ticket    Ticket file in Markdown or JSON
  --engine    api: call the model API with built-in tools (needs an API key)
              external: drive the agent CLI set in ${"$"}T2PR_HOME/config.json
  --model     Model id for the api engine (or T2PR_MODEL, or .t2pr.json)
  --dry-run   Commit on local branches, but do not push or open PRs
  --fresh     Discard any previous run for this ticket and start over
  --quiet     Do not print progress

Environment:
  ANTHROPIC_API_KEY   needed by the api engine
  T2PR_MODEL          default model id
  T2PR_HOME           runs, traces, worktrees and config.json (default ~/.t2pr)
`;

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      repo: { type: "string", multiple: true },
      ticket: { type: "string" },
      engine: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      fresh: { type: "boolean", default: false },
      model: { type: "string" },
      quiet: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [command, arg] = positionals;

  if (values.help || !command) {
    process.stdout.write(HELP);
    return 0;
  }

  if (command === "status" || command === "trace") {
    if (!arg) throw new Error(`${command} needs a run id`);
    if (command === "trace") {
      process.stdout.write(await readFile(join(runDir(arg), "trace.jsonl"), "utf8"));
      return 0;
    }
    const state = await loadState(arg);
    if (!state) throw new Error(`no run named ${arg}`);
    const { messages: _messages, ...summary } = state;
    process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
    return 0;
  }

  if (command !== "run") throw new Error(`unknown command "${command}"\n\n${HELP}`);
  if (!values.ticket) throw new Error("--ticket is required");

  const repos = parseRepos(values.repo ?? [process.cwd()]);
  const ticket = await loadTicket(values.ticket);
  const { engine, reviewer } = pickEngine(values.engine, values.model, repos[0]!.path);

  if (!values.quiet) {
    console.error(`▶ ${ticket.id}: ${ticket.title}`);
    console.error(`  engine ${engine.name} · repos ${repos.map((r) => r.name ?? r.path).join(", ")}`);
  }
  const { state, tracePath, alreadyDone } = await runTicket({
    repos,
    ticket,
    engine,
    reviewer,
    config: values.model ? { model: values.model } : {},
    dryRun: values["dry-run"],
    fresh: values.fresh,
    verbose: !values.quiet,
  });

  const tokens = state.usage.inputTokens + state.usage.outputTokens;
  console.error("");
  if (alreadyDone) console.error(`Run ${state.runId} already finished; use --fresh to redo it.`);
  console.error(`status:  ${state.status}`);
  for (const r of state.repos) {
    const what = r.prUrl ?? (r.commitSha ? `committed ${r.commitSha.slice(0, 8)}` : "no changes");
    console.error(`${r.name.padEnd(8)} ${r.branch}  ${what}`);
  }
  if (state.error) console.error(`error:   ${state.error}`);
  console.error(`steps:   ${state.steps}   tokens: ${tokens ? tokens.toLocaleString("en-US") : "n/a"}   fix attempts: ${state.fixAttempts}`);
  console.error(`trace:   ${tracePath}`);
  return state.status === "ready" || state.status === "pr_opened" ? 0 : 1;
}

/** `--repo path` or `--repo name=path`. */
function parseRepos(values: string[]): RepoInput[] {
  return values.map((v) => {
    const eq = v.indexOf("=");
    // A bare path may itself contain "=", so only treat a simple prefix as a name.
    if (eq > 0 && /^[A-Za-z0-9._-]+$/.test(v.slice(0, eq))) {
      return { name: v.slice(0, eq), path: v.slice(eq + 1) };
    }
    return { path: v };
  });
}

/**
 * Engine choice: --engine, then config.json, then "api" if an API key is
 * set, else "external" if an agent command is configured.
 */
function pickEngine(flag: string | undefined, modelFlag: string | undefined, firstRepo: string): { engine: Engine; reviewer: ModelProvider } {
  const local = loadLocalSettings();
  const choice = flag ?? local.engine ?? (process.env.ANTHROPIC_API_KEY ? "api" : local.externalAgent ? "external" : "api");

  if (choice === "external") {
    if (!local.externalAgent) {
      throw new Error(
        `--engine external needs "externalAgent" in ${join(t2prHome(), "config.json")}. See README "Running without an API key".`,
      );
    }
    const reviewer = local.externalReviewer ?? local.externalAgent;
    return { engine: new ExternalAgentEngine(local.externalAgent), reviewer: new ExternalCliProvider(reviewer) };
  }
  if (choice !== "api") throw new Error(`unknown engine "${choice}"; use api or external`);

  const config = loadConfig(firstRepo, modelFlag ? { model: modelFlag } : local.model ? { model: local.model } : {});
  const provider = new AnthropicProvider(config.model);
  const reviewer = config.reviewModel ? new AnthropicProvider(config.reviewModel) : provider;
  return { engine: new ToolLoopEngine(provider), reviewer };
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
