import { join } from "node:path";
import { loadConfig, loadLocalSettings, t2prHome } from "./config.js";
import { ExternalAgentEngine } from "./engines/external.js";
import { ToolLoopEngine } from "./engines/tool-loop.js";
import type { Engine } from "./engines/types.js";
import { AnthropicProvider } from "./llm/anthropic.js";
import { ExternalCliProvider } from "./llm/external.js";
import type { ModelProvider } from "./types.js";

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
