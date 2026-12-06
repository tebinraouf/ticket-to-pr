import type {
  CompletionRequest,
  CompletionResponse,
  ModelProvider,
} from "../types.js";

export type ScriptStep =
  | CompletionResponse
  | ((req: CompletionRequest) => CompletionResponse);

/**
 * A deterministic provider that replays scripted responses.
 * Used by unit tests and dry runs so the agent loop can be exercised
 * without network access or model randomness.
 */
export class ScriptedProvider implements ModelProvider {
  readonly name = "scripted";
  readonly requests: CompletionRequest[] = [];
  private index = 0;

  constructor(private steps: ScriptStep[]) {}

  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    this.requests.push(structuredClone(req));
    const step = this.steps[this.index++];
    if (!step) {
      throw new Error(`ScriptedProvider ran out of steps after ${this.index - 1}`);
    }
    return typeof step === "function" ? step(req) : step;
  }

  get callCount(): number {
    return this.index;
  }
}

/** Helper for building scripted tool calls in tests. */
export function toolCall(
  id: string,
  name: string,
  input: Record<string, unknown>,
): CompletionResponse {
  return {
    content: [{ type: "tool_use", id, name, input }],
    stopReason: "tool_use",
    usage: { inputTokens: 100, outputTokens: 20 },
  };
}

export function textReply(text: string): CompletionResponse {
  return {
    content: [{ type: "text", text }],
    stopReason: "end_turn",
    usage: { inputTokens: 100, outputTokens: 20 },
  };
}
