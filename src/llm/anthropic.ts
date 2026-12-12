import Anthropic from "@anthropic-ai/sdk";
import type {
  Block,
  CompletionRequest,
  CompletionResponse,
  ModelProvider,
} from "../types.js";

/** Maps the provider-neutral request onto the Anthropic Messages API. */
export class AnthropicProvider implements ModelProvider {
  readonly name: string;
  private client: Anthropic;

  constructor(readonly model: string, apiKey = process.env.ANTHROPIC_API_KEY) {
    if (!apiKey) {
      throw new Error("ANTHROPIC_API_KEY is not set");
    }
    if (!model) {
      throw new Error("no model set: pass --model, set T2PR_MODEL, or add \"model\" to .t2pr.json");
    }
    this.client = new Anthropic({ apiKey });
    this.name = `anthropic:${model}`;
  }

  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    const message = await this.client.messages.create({
      model: this.model,
      max_tokens: req.maxTokens,
      system: req.system,
      messages: req.messages.map((m) => ({
        role: m.role,
        content: m.content.map(toSdkBlock),
      })),
      tools: req.tools?.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
      })),
    });

    const content: Block[] = [];
    for (const block of message.content) {
      if (block.type === "text") {
        content.push({ type: "text", text: block.text });
      } else if (block.type === "tool_use") {
        content.push({
          type: "tool_use",
          id: block.id,
          name: block.name,
          input: (block.input ?? {}) as Record<string, unknown>,
        });
      }
    }

    const stop = message.stop_reason;
    return {
      content,
      stopReason:
        stop === "tool_use" || stop === "end_turn" || stop === "max_tokens"
          ? stop
          : "other",
      usage: {
        inputTokens: message.usage.input_tokens,
        outputTokens: message.usage.output_tokens,
      },
    };
  }
}

function toSdkBlock(block: Block): Anthropic.ContentBlockParam {
  switch (block.type) {
    case "text":
      return { type: "text", text: block.text };
    case "tool_use":
      return { type: "tool_use", id: block.id, name: block.name, input: block.input };
    case "tool_result":
      return {
        type: "tool_result",
        tool_use_id: block.toolUseId,
        content: block.content,
        is_error: block.isError ?? false,
      };
  }
}
