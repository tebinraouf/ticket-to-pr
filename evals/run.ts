/**
 * Eval runner. Each ticket runs against a fresh copy of the fixture repo.
 * After the agent finishes, hidden tests it never saw are dropped into
 * the worktree and run. A ticket only counts as solved if those pass.
 *
 *   ANTHROPIC_API_KEY=... T2PR_MODEL=<model-id> npm run eval
 *   npm run eval -- --only LEDGER-1 --model <model-id> --trials 3
 *   npm run eval -- --engine external      # uses the agent CLI in $T2PR_HOME/config.json
 *   npm run eval -- --engine api,external  # every case with each engine, one comparison table
 *   npm run eval -- --repo ../my-service --commits 1a2b3c4,5d6e7f8   # cases from merged commits
 *   npm run eval -- --save baseline.json   # then later: --baseline baseline.json
 *
 * The external engine reads config.json from your real T2PR_HOME, which is
 * captured before each eval points T2PR_HOME at a throwaway folder.
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_CONFIG, loadLocalSettings } from "../src/config.js";
import { ExternalAgentEngine } from "../src/engines/external.js";
import { ToolLoopEngine } from "../src/engines/tool-loop.js";
import type { Engine } from "../src/engines/types.js";
import { AnthropicProvider } from "../src/llm/anthropic.js";
import { ExternalCliProvider } from "../src/llm/external.js";
import type { ModelProvider, Ticket } from "../src/types.js";
import { caseFromCommit, checkoutBase } from "./from-history.js";
import { compareBaseline, EVALS_DIR, makeFixtureRepo, runAndGrade, toBaseline, type Baseline } from "./harness.js";

interface EvalRow {
  engine: string;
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

interface EvalCase {
  ticket: Ticket;
  /** A fresh repo for one trial, the hidden tests, and the checks when they are not the repo's own. */
  prepare(): Promise<{ repo: string; hidden: Record<string, string>; checks?: string[][] }>;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      only: { type: "string" },
      model: { type: "string", default: DEFAULT_CONFIG.model },
      trials: { type: "string", default: "1" },
      engine: { type: "string", default: "api" },
      repo: { type: "string" },
      commits: { type: "string" },
      save: { type: "string" },
      baseline: { type: "string" },
    },
  });
  const trials = Math.max(1, Number(values.trials));
  const list = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);

  const names = [...new Set(list(values.engine!))];
  if (names.length === 0) throw new Error("--engine needs api, external or both");
  // A baseline answers "did this engine get worse"; pooling several engines into one number would hide that.
  if (names.length > 1 && (values.save || values.baseline)) throw new Error("--save and --baseline need a single --engine");
  if (Boolean(values.repo) !== Boolean(values.commits)) throw new Error("--repo and --commits go together");

  const engines = names.map((name): { label: string; engine: Engine; reviewer: ModelProvider } => {
    if (name === "external") {
      const local = loadLocalSettings();
      if (!local.externalAgent) throw new Error("set externalAgent in $T2PR_HOME/config.json to use --engine external");
      const engine = new ExternalAgentEngine(local.externalAgent);
      return { label: engine.name, engine, reviewer: new ExternalCliProvider(local.externalReviewer ?? local.externalAgent) };
    }
    if (name !== "api") throw new Error(`unknown engine "${name}"; use api or external`);
    const provider = new AnthropicProvider(values.model!);
    return { label: values.model!, engine: new ToolLoopEngine(provider), reviewer: provider };
  });

  let cases: EvalCase[] = [];
  if (values.repo && values.commits) {
    for (const sha of list(values.commits)) {
      const c = await caseFromCommit(values.repo, sha);
      cases.push({ ticket: c.ticket, prepare: async () => ({ repo: await checkoutBase(c), hidden: c.hidden }) });
    }
  } else {
    const files = (await readdir(join(EVALS_DIR, "tickets"))).filter((f) => f.endsWith(".json")).sort();
    for (const f of files) {
      const ticket = JSON.parse(await readFile(join(EVALS_DIR, "tickets", f), "utf8")) as Ticket;
      const hidden = await readFile(join(EVALS_DIR, "hidden", `${ticket.id}.test.js`), "utf8");
      cases.push({
        ticket,
        prepare: async () => ({
          repo: (await makeFixtureRepo()).repo,
          hidden: { "test/__hidden__.test.js": hidden },
          checks: [["node", "--test"]],
        }),
      });
    }
  }
  if (values.only) cases = cases.filter((c) => values.only!.split(",").includes(c.ticket.id));

  const rows: EvalRow[] = [];
  for (const { label, engine, reviewer } of engines) {
    for (const { ticket, prepare } of cases) {
      for (let trial = 1; trial <= trials; trial++) {
        const started = Date.now();
        process.stderr.write(`▶ ${engines.length > 1 ? `${label} ` : ""}${ticket.id} trial ${trial} … `);
        const { state, solved, stdout } = await runAndGrade({ ...(await prepare()), ticket, engine, reviewer });

        const pass = stdout.match(/# pass (\d+)/)?.[1];
        const total = stdout.match(/# tests (\d+)/)?.[1];
        const row: EvalRow = {
          engine: label,
          ticket: ticket.id,
          trial,
          status: state.status,
          solved,
          hiddenTests: state.status !== "ready" ? "not run" : pass && total ? `${pass}/${total}` : solved ? "pass" : "fail",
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
  }

  const summaries = engines.map(({ label }) => {
    const own = rows.filter((r) => r.engine === label);
    const solved = own.filter((r) => r.solved).length;
    const avg = (k: "turns" | "tokens" | "seconds") => Math.round(own.reduce((s, r) => s + r[k], 0) / Math.max(own.length, 1));
    return {
      engine: label,
      runs: own.length,
      solved,
      solveRate: own.length ? solved / own.length : 0,
      avgTurns: avg("turns"),
      avgTokens: avg("tokens"),
      avgSeconds: avg("seconds"),
    };
  });

  console.table(rows.map(({ error: _e, ...r }) => r));
  if (summaries.length > 1) {
    console.table(summaries.map((s) => ({ ...s, solveRate: pct(s.solveRate) })));
  } else {
    const s = summaries[0]!;
    console.log(
      `\nSolved ${s.solved}/${s.runs} (${pct(s.solveRate)}) · avg ${s.avgTurns} turns · avg ${s.avgTokens.toLocaleString("en-US")} tokens · avg ${s.avgSeconds}s`,
    );
  }

  const reportDir = join(EVALS_DIR, "reports");
  await mkdir(reportDir, { recursive: true });
  const file = join(reportDir, `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  await writeFile(file, JSON.stringify({ summary: summaries[0], ...(summaries.length > 1 ? { summaries } : {}), rows }, null, 2));
  console.log(`Report: ${file}`);

  const now = toBaseline(rows);
  if (values.baseline) {
    const before = JSON.parse(await readFile(values.baseline, "utf8")) as Baseline;
    const diff = compareBaseline(before, now);
    console.table(
      diff.tickets.map((t) => ({
        ticket: t.ticket,
        baseline: t.before === undefined ? "-" : pct(t.before),
        now: t.now === undefined ? "-" : pct(t.now),
        change: t.change,
      })),
    );
    console.log(`Solve rate ${pct(before.solveRate)} → ${pct(now.solveRate)} against ${values.baseline}${diff.dropped ? ": dropped" : ""}`);
    if (diff.dropped) process.exitCode = 1;
  }
  if (values.save) {
    await writeFile(values.save, JSON.stringify(now, null, 2));
    console.log(`Saved: ${values.save}`);
  }
}

const pct = (rate: number) => `${Math.round(rate * 100)}%`;

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
