#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { runTicket } from "./agent.js";
import { loadConfig } from "./config.js";
import { AnthropicProvider } from "./llm/anthropic.js";
import { loadState, runDir } from "./state.js";
import { loadTicket } from "./ticket.js";

const HELP = `ticket-to-pr: turn a ticket into a reviewed, tested draft pull request

Usage:
  t2pr run --ticket <file.md|file.json> [--repo <path>] [--dry-run] [--fresh] [--model <id>]
  t2pr status <run-id>
  t2pr trace <run-id>

Options:
  --repo      Target git repository (default: current directory)
  --ticket    Ticket file in Markdown or JSON
  --dry-run   Commit on a local branch, but do not push or open a PR
  --fresh     Discard any previous run for this ticket and start over
  --model     Model id (or set T2PR_MODEL, or "model" in .t2pr.json)
  --quiet     Do not print progress

Environment:
  ANTHROPIC_API_KEY   required for run
  T2PR_MODEL          default model id
  T2PR_HOME           where runs, traces and worktrees live (default ~/.t2pr)
`;

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      repo: { type: "string", default: process.cwd() },
      ticket: { type: "string" },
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

  const ticket = await loadTicket(values.ticket);
  const config = loadConfig(values.repo!, values.model ? { model: values.model } : {});
  const provider = new AnthropicProvider(config.model);
  const reviewer = config.reviewModel ? new AnthropicProvider(config.reviewModel) : provider;

  if (!values.quiet) console.error(`▶ ${ticket.id}: ${ticket.title}`);
  const { state, tracePath, alreadyDone } = await runTicket({
    repoRoot: values.repo!,
    ticket,
    provider,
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
  console.error(`branch:  ${state.branch}`);
  if (state.prUrl) console.error(`pr:      ${state.prUrl}`);
  if (state.error) console.error(`error:   ${state.error}`);
  console.error(`turns:   ${state.steps}   tokens: ${tokens.toLocaleString("en-US")}   fix attempts: ${state.fixAttempts}`);
  console.error(`trace:   ${tracePath}`);
  return state.status === "ready" || state.status === "pr_opened" ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
