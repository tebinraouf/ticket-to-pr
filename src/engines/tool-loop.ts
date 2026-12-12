import { buildSystemPrompt, ticketMessage } from "../context.js";
import { executeTool, TOOL_SPECS } from "../tools/index.js";
import type { Block, ModelProvider } from "../types.js";
import type { Engine, EngineContext } from "./types.js";

const MAX_NUDGES = 2;

/**
 * The built-in engine: a model API in a loop with our own tools. Every
 * file access and command goes through the guardrails in tools/, and the
 * conversation is checkpointed after each model turn so a crash resumes
 * where it stopped.
 */
export class ToolLoopEngine implements Engine {
  readonly name: string;
  readonly model?: string;

  constructor(private readonly provider: ModelProvider) {
    this.name = `tools:${provider.name}`;
    this.model = provider.model;
  }

  async implement(ctx: EngineContext, feedback?: string[]): Promise<{ summary: string; question?: string }> {
    const { state, repos, config, budget, tracer } = ctx;
    const system = await buildSystemPrompt(repos);

    if (state.messages.length === 0) {
      state.messages.push({ role: "user", content: [{ type: "text", text: ticketMessage(state.ticket) }] });
    }
    if (feedback?.length) {
      const text = `There is more to do. Address these points, re-run the checks, then call finish again:\n${feedback.map((p) => `- ${p}`).join("\n")}`;
      const last = state.messages.at(-1)!;
      // Keep user and assistant turns alternating: attach to the pending user turn.
      if (last.role === "user") last.content.push({ type: "text", text });
      else state.messages.push({ role: "user", content: [{ type: "text", text }] });
    }
    await ctx.save();

    let nudges = 0;
    for (;;) {
      // A checkpoint can end on an assistant turn whose tools never ran
      // (crash between saving and acting). Resume by running those tools;
      // they are idempotent, so running them twice is safe.
      if (state.messages.at(-1)?.role !== "assistant") {
        budget.beginStep();
        state.steps = budget.steps;
        const started = Date.now();
        const res = await this.provider.complete({
          system,
          messages: state.messages,
          tools: TOOL_SPECS,
          maxTokens: config.maxTokensPerTurn,
        });
        budget.record(res.usage);
        state.usage = budget.usage;
        await tracer.emit({
          type: "model_call",
          step: state.steps,
          inputTokens: res.usage.inputTokens,
          outputTokens: res.usage.outputTokens,
          ms: Date.now() - started,
          stopReason: res.stopReason,
        });
        state.messages.push({
          role: "assistant",
          content: res.content.length ? res.content : [{ type: "text", text: "(no output)" }],
        });
        // Record the decision before acting on it.
        await ctx.save();
      }

      const uses = state.messages
        .at(-1)!
        .content.filter((b): b is Extract<Block, { type: "tool_use" }> => b.type === "tool_use");

      if (uses.length === 0) {
        if (++nudges > MAX_NUDGES) throw new Error("model stopped without calling finish");
        state.messages.push({
          role: "user",
          content: [{ type: "text", text: "Continue using the tools. Call finish when the ticket is complete." }],
        });
        await ctx.save();
        continue;
      }
      nudges = 0;

      const results: Block[] = [];
      let summary: string | undefined;
      let question: string | undefined;
      for (const use of uses) {
        const started = Date.now();
        const outcome = await executeTool(use.name, use.input, { repos });
        await tracer.emit({
          type: "tool_call",
          step: state.steps,
          tool: use.name,
          input: redactInput(use.input),
          ok: !outcome.isError,
          ms: Date.now() - started,
          output: outcome.output.slice(0, 500),
        });
        if (outcome.guardrail) {
          await tracer.emit({ type: "guardrail", step: state.steps, rule: outcome.guardrail, detail: outcome.output });
        }
        if (outcome.finished) summary = outcome.finished.summary;
        if (outcome.question) question = outcome.question;
        results.push({ type: "tool_result", toolUseId: use.id, content: outcome.output, isError: outcome.isError });
      }
      state.messages.push({ role: "user", content: results });
      await ctx.save();
      if (question !== undefined) return { summary: summary ?? "", question };
      if (summary !== undefined) return { summary };
    }
  }
}

/** Keeps traces small: file contents are summarised, not copied. */
function redactInput(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input ?? {})) {
    out[k] = typeof v === "string" && v.length > 200 ? `[${v.length} chars]` : v;
  }
  return out;
}
