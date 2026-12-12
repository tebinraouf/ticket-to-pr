#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { resolveRepos, runTicket, type RepoInput, type RunResult } from "./agent.js";
import { loadLocalSettings, t2prHome } from "./config.js";
import { doctor, formatDoctor } from "./doctor.js";
import { autoEngine, pickEngine } from "./engine-select.js";
import { fetchFeedback } from "./followup.js";
import { loadIssueTicket } from "./github.js";
import { fetchOutcomes, formatOutcomeStats, loadOutcomes, outcomeStats, saveOutcomes, type Outcome } from "./outcomes.js";
import { formatLoop, loadLoop, resumeLoop, runLoop } from "./loop.js";
import { notify } from "./notify.js";
import { startUi } from "./ui/server.js";
import { loadAllStates, loadState, runDir } from "./state.js";
import { computeStats, formatStats } from "./stats.js";
import { loadTicket } from "./ticket.js";

const HELP = `ticket-to-pr: turn a ticket into reviewed, tested draft pull requests

Usage:
  t2pr run (--ticket <file.md|file.json> | --issue <number|url>) [--repo <path> | --repo name=path ...]
           [--engine api|external|auto] [--model <id>] [--dry-run] [--fresh]
  t2pr continue <run-id> [--message <text>] [--engine api|external]
  t2pr loop [status | resume]
  t2pr ui [--port 4317] [--read-only]
  t2pr doctor [--repo <path>]
  t2pr stats
  t2pr outcomes
  t2pr status <run-id>
  t2pr trace <run-id>

Options:
  --repo      Repository to change. Repeat for a ticket that spans several
              repos; name each one with name=path (default: current directory)
  --ticket    Ticket file in Markdown or JSON
  --issue     GitHub issue to use as the ticket: a number in the first repo,
              or an issue URL (needs the GitHub CLI signed in)
  --engine    api: call the model API with built-in tools (needs an API key)
              external: drive the agent CLI set in ${"$"}T2PR_HOME/config.json
              or the name of an entry under "agents" in that file
              auto (run only): the engine with the highest share of delivered
              runs in these repos, among those with at least 5 finished runs;
              if none has enough, the same choice as without --engine
  --message   With continue: an answer or instruction for the agent. Review
              comments, CI failures and issue replies are collected as well
  --model     Model id for the api engine (or T2PR_MODEL, or .t2pr.json)
  --dry-run   Commit on local branches, but do not push or open PRs
  --fresh     Discard any previous run for this ticket and start over
  --quiet     Do not print progress
  --port      Port for the UI, on 127.0.0.1 only (default 4317)
  --read-only UI shows runs but cannot start them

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
      issue: { type: "string" },
      message: { type: "string" },
      engine: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      fresh: { type: "boolean", default: false },
      model: { type: "string" },
      quiet: { type: "boolean", default: false },
      port: { type: "string", default: "4317" },
      "read-only": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [command, arg] = positionals;

  if (values.help || !command) {
    process.stdout.write(HELP);
    return 0;
  }

  if (command === "ui") {
    const ui = await startUi({ port: Number(values.port), allowStart: !values["read-only"] });
    console.error(`ticket-to-pr UI running. Open this link (it holds this session's access token):\n\n  ${ui.url}\n`);
    console.error(`Runs from ${t2prHome()}. Ctrl+C to stop.`);
    await new Promise<void>((resolve) => {
      process.once("SIGINT", resolve);
      process.once("SIGTERM", resolve);
    });
    await ui.close();
    return 0;
  }

  if (command === "loop") {
    if (arg === "status") process.stdout.write(formatLoop(await loadLoop()));
    else if (arg === "resume") await resumeLoop();
    else if (arg) throw new Error(`loop takes "status" or "resume", not "${arg}"`);
    else {
      await runLoop({
        pick: (repo) => pickEngine(values.engine, values.model, repo),
        log: (line) => console.error(`${new Date().toLocaleTimeString()} ${line}`),
        notify,
        verbose: !values.quiet,
      });
    }
    return 0;
  }

  if (command === "stats") {
    process.stdout.write(formatStats(computeStats(await loadAllStates(), loadLocalSettings().prices)));
    return 0;
  }

  if (command === "doctor") {
    const findings = await doctor(parseRepos(values.repo ?? [process.cwd()])[0]!.path);
    process.stdout.write(formatDoctor(findings));
    return findings.every((f) => f.ok) ? 0 : 1;
  }

  if (command === "outcomes") {
    const all: Outcome[] = [];
    for (const state of await loadAllStates()) {
      if (!state.repos.some((r) => r.prUrl)) continue;
      try {
        const outcomes = await fetchOutcomes(state);
        await saveOutcomes(state.runId, outcomes);
        all.push(...outcomes);
      } catch (err) {
        // One deleted repo must not hide every other result.
        console.error(`${state.runId}: ${err instanceof Error ? err.message : err} (using last saved result)`);
        all.push(...(await loadOutcomes(state.runId)));
      }
    }
    process.stdout.write(formatOutcomeStats(outcomeStats(all)));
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

  if (command === "continue") {
    if (!arg) throw new Error("continue needs a run id");
    const state = await loadState(arg);
    if (!state) throw new Error(`no run named ${arg}`);
    const at = new Date().toISOString();
    const feedback = await fetchFeedback(state, state.feedbackAt ?? state.updatedAt);
    if (values.message) feedback.unshift(`from the person in charge: ${values.message}`);
    if (feedback.length === 0 && state.status === "needs_input") {
      throw new Error(`still waiting for an answer: ${state.question}\nPass it with --message, or reply on the issue`);
    }
    if (feedback.length === 0 && ["pr_opened", "ready"].includes(state.status)) {
      console.error("Nothing new: no failing checks and no new comments from people with access to the repo.");
      return 0;
    }
    const { engine, reviewer } = pickEngine(values.engine, values.model, state.repos[0]!.repoRoot);
    return report(
      await runTicket({
        repos: state.repos.map((r) => ({ name: r.name, path: r.repoRoot })),
        ticket: state.ticket,
        engine,
        reviewer,
        config: values.model ? { model: values.model } : {},
        // A run that never pushed stays local unless it already has a PR.
        dryRun: state.dryRun ?? !state.repos.some((r) => r.prUrl),
        followUp: { feedback, at },
        verbose: !values.quiet,
      }),
    );
  }

  if (command !== "run") throw new Error(`unknown command "${command}"\n\n${HELP}`);
  if (!values.ticket === !values.issue) throw new Error("give exactly one of --ticket or --issue");

  const repos = parseRepos(values.repo ?? [process.cwd()]);
  const ticket = values.ticket ? await loadTicket(values.ticket) : await loadIssueTicket(values.issue!, repos[0]!.path);
  const auto = values.engine === "auto" ? await autoEngine(values.model, resolveRepos(repos).map((r) => r.path)) : undefined;
  const { engine, reviewer } = auto ?? pickEngine(values.engine, values.model, repos[0]!.path);
  // Shown with --quiet too: it is a decision made for the person, not progress.
  if (auto) console.error(auto.explanation);

  if (!values.quiet) {
    console.error(`▶ ${ticket.id}: ${ticket.title}`);
    console.error(`  engine ${engine.name} · repos ${repos.map((r) => r.name ?? r.path).join(", ")}`);
  }
  const result = await runTicket({
    repos,
    ticket,
    engine,
    reviewer,
    config: values.model ? { model: values.model } : {},
    dryRun: values["dry-run"],
    fresh: values.fresh,
    verbose: !values.quiet,
  });
  return report(result);
}

function report({ state, tracePath, alreadyDone }: RunResult): number {
  const tokens = state.usage.inputTokens + state.usage.outputTokens;
  console.error("");
  if (alreadyDone) console.error(`Run ${state.runId} already finished; use t2pr continue to carry on, or --fresh to redo it.`);
  console.error(`status:  ${state.status}`);
  for (const r of state.repos) {
    const what = r.prUrl ?? (r.commitSha ? `committed ${r.commitSha.slice(0, 8)}` : "no changes");
    console.error(`${r.name.padEnd(8)} ${r.branch}  ${what}`);
  }
  if (state.question) console.error(`question: ${state.question}\n          answer with: t2pr continue ${state.runId} --message "..."`);
  if (state.error) console.error(`error:   ${state.error}`);
  console.error(`steps:   ${state.steps}   tokens: ${tokens ? tokens.toLocaleString("en-US") : "n/a"}   fix attempts: ${state.fixAttempts}`);
  console.error(`trace:   ${tracePath}`);
  console.error(`handoff: ${join(runDir(state.runId), "handoff.md")}`);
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

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
