import { join } from "node:path";
import { loadConfig, loadLocalSettings, t2prHome } from "./config.js";
import { ExternalAgentEngine } from "./engines/external.js";
import { ToolLoopEngine } from "./engines/tool-loop.js";
import type { Engine } from "./engines/types.js";
import { AnthropicProvider } from "./llm/anthropic.js";
import { ExternalCliProvider } from "./llm/external.js";
import { engineAllowed } from "./policy.js";
import { loadAllStates } from "./state.js";
import { computeStats } from "./stats.js";
import type { ModelProvider } from "./types.js";

/** Fewer finished runs than this say too little to compare an engine. */
const MIN_RUNS = 5;

/**
 * Engine choice: the explicit choice, then config.json, then "api" if an
 * API key is set, else "external" if an agent command is configured.
 */
export function pickEngine(
  choice: string | undefined,
  model: string | undefined,
  firstRepo: string,
): { engine: Engine; reviewer: ModelProvider } {
  const local = loadLocalSettings();
  const resolved = choice || local.engine || (process.env.ANTHROPIC_API_KEY ? "api" : local.externalAgent ? "external" : "api");

  if (resolved === "external") {
    if (!local.externalAgent) {
      throw new Error(
        `the external engine needs "externalAgent" in ${join(t2prHome(), "config.json")}. See README "Running without an API key".`,
      );
    }
    const reviewer = local.externalReviewer ?? local.externalAgent;
    return { engine: new ExternalAgentEngine(local.externalAgent), reviewer: new ExternalCliProvider(reviewer) };
  }
  const agent = Object.hasOwn(local.agents ?? {}, resolved) ? local.agents![resolved] : undefined;
  if (agent) {
    return { engine: new ExternalAgentEngine(agent, resolved), reviewer: new ExternalCliProvider(local.externalReviewer ?? agent) };
  }
  if (resolved !== "api") {
    throw new Error(`unknown engine "${resolved}"; use ${["api", "external", ...Object.keys(local.agents ?? {})].join(", ")}`);
  }

  const config = loadConfig(firstRepo, model ? { model } : local.model ? { model: local.model } : {});
  const provider = new AnthropicProvider(config.model);
  const reviewer = config.reviewModel ? new AnthropicProvider(config.reviewModel) : provider;
  return { engine: new ToolLoopEngine(provider), reviewer };
}

/**
 * `--engine auto`: the usable engine with the highest share of delivered runs
 * in these repos, or the default choice when none has enough runs. `repos` are
 * resolved paths, as saved in run state.
 * shortcut: a run counts for every repo it was given, because one that failed
 * has no commit to show which repos it changed.
 */
export async function autoEngine(
  model: string | undefined,
  repos: string[],
): Promise<{ engine: Engine; reviewer: ModelProvider; explanation: string }> {
  const local = loadLocalSettings();
  const choices = new Set([
    ...(local.externalAgent ? ["external"] : []),
    // pickEngine reads "external" as externalAgent, so an agent by that name cannot be chosen.
    ...Object.keys(local.agents ?? {}).filter((name) => name !== "external"),
    ...(process.env.ANTHROPIC_API_KEY ? ["api"] : []),
  ]);
  const here = (await loadAllStates()).filter((s) => s.repos.some((r) => repos.includes(r.repoRoot)));
  const { byEngine } = computeStats(here);

  const notes: string[] = [];
  const compared = [];
  for (const choice of choices) {
    let picked;
    try {
      picked = pickEngine(choice, model, repos[0]!);
    } catch (err) {
      // One engine that is not fully set up, such as api without a model, must not block the others.
      notes.push(`${choice}: skipped, ${err instanceof Error ? err.message : err}`);
      continue;
    }
    const { name } = picked.engine;
    if (!engineAllowed(name, local.policy)) {
      notes.push(`${name}: skipped, not allowed by policy`);
      continue;
    }
    const { runs, delivered } = byEngine[name] ?? { runs: 0, delivered: 0 };
    const enough = runs >= MIN_RUNS;
    const percent = runs ? ` (${Math.round((delivered / runs) * 100)}%)` : "";
    notes.push(`${name}: ${delivered}/${runs} delivered${percent}${enough ? "" : `, needs ${MIN_RUNS} runs to compare`}`);
    if (enough) compared.push({ ...picked, runs, share: delivered / runs });
  }

  const best = compared.sort((a, b) => b.share - a.share || b.runs - a.runs)[0];
  const { engine, reviewer } = best ?? pickEngine(undefined, model, repos[0]!);
  const why = best
    ? "highest share of delivered runs in these repos"
    : `the default, because no engine has ${MIN_RUNS} finished runs in these repos`;
  return { engine, reviewer, explanation: [`auto picked ${engine.name}: ${why}`, ...notes.map((n) => `  ${n}`)].join("\n") };
}
