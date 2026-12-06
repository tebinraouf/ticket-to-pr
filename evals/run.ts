/**
 * Eval runner. Each ticket runs against a fresh copy of the fixture repo.
 * After the agent finishes, hidden tests it never saw are dropped into
 * the worktree and run. A ticket only counts as solved if those pass.
 *
 *   ANTHROPIC_API_KEY=... T2PR_MODEL=<model-id> npm run eval
 *   npm run eval -- --only LEDGER-1 --model <model-id> --trials 3
 */
import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { runTicket } from "../src/agent.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { run } from "../src/exec.js";
import { AnthropicProvider } from "../src/llm/anthropic.js";
import type { Ticket } from "../src/types.js";
import { EVALS_DIR, makeFixtureRepo } from "./harness.js";

interface EvalRow {
  ticket: string;
  trial: number;
  status: string;
  solved: boolean;
  hiddenTests: string;
  review: string;
  turns: number;
  tokens: number;
  fixAttempts: number;
  seconds: number;
  error?: string;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      only: { type: "string" },
      model: { type: "string", default: DEFAULT_CONFIG.model },
      trials: { type: "string", default: "1" },
    },
  });
  const trials = Math.max(1, Number(values.trials));
  const provider = new AnthropicProvider(values.model!);

  const files = (await readdir(join(EVALS_DIR, "tickets"))).filter((f) => f.endsWith(".json")).sort();
  const tickets: Ticket[] = [];
  for (const f of files) {
    const t = JSON.parse(await readFile(join(EVALS_DIR, "tickets", f), "utf8")) as Ticket;
    if (!values.only || values.only.split(",").includes(t.id)) tickets.push(t);
  }

  const rows: EvalRow[] = [];
  for (const ticket of tickets) {
    for (let trial = 1; trial <= trials; trial++) {
      const { repo } = await makeFixtureRepo();
      const started = Date.now();
      process.stderr.write(`▶ ${ticket.id} trial ${trial} … `);
      const { state } = await runTicket({ repoRoot: repo, ticket, provider, dryRun: true });

      let hidden = "not run";
      let solved = false;
      if (state.status === "ready") {
        const dest = join(state.worktreeDir, "test", "__hidden__.test.js");
        await mkdir(join(state.worktreeDir, "test"), { recursive: true });
        await copyFile(join(EVALS_DIR, "hidden", `${ticket.id}.test.js`), dest);
        const res = await run(["node", "--test"], { cwd: state.worktreeDir, timeoutSec: 120 });
        solved = res.code === 0;
        const pass = res.stdout.match(/# pass (\d+)/)?.[1] ?? "?";
        const total = res.stdout.match(/# tests (\d+)/)?.[1] ?? "?";
        hidden = `${pass}/${total}`;
      }

      const row: EvalRow = {
        ticket: ticket.id,
        trial,
        status: state.status,
        solved,
        hiddenTests: hidden,
        review: state.review?.verdict ?? "-",
        turns: state.steps,
        tokens: state.usage.inputTokens + state.usage.outputTokens,
        fixAttempts: state.fixAttempts,
        seconds: Math.round((Date.now() - started) / 1000),
        error: state.error,
      };
      rows.push(row);
      process.stderr.write(`${solved ? "solved" : "not solved"} (${row.status}, ${row.turns} turns, ${row.tokens} tokens)\n`);
    }
  }

  const solved = rows.filter((r) => r.solved).length;
  const avg = (k: "turns" | "tokens" | "seconds") =>
    Math.round(rows.reduce((s, r) => s + r[k], 0) / Math.max(rows.length, 1));
  const summary = {
    model: values.model,
    runs: rows.length,
    solved,
    solveRate: rows.length ? solved / rows.length : 0,
    avgTurns: avg("turns"),
    avgTokens: avg("tokens"),
    avgSeconds: avg("seconds"),
  };

  console.table(rows.map(({ error: _e, ...r }) => r));
  console.log(
    `\nSolved ${solved}/${rows.length} (${Math.round(summary.solveRate * 100)}%) · avg ${summary.avgTurns} turns · avg ${summary.avgTokens.toLocaleString("en-US")} tokens · avg ${summary.avgSeconds}s`,
  );

  const reportDir = join(EVALS_DIR, "reports");
  await mkdir(reportDir, { recursive: true });
  const file = join(reportDir, `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  await writeFile(file, JSON.stringify({ summary, rows }, null, 2));
  console.log(`Report: ${file}`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
