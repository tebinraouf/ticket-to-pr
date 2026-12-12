/**
 * Provider-neutral types. The agent never imports an SDK type directly,
 * so the loop, guardrails and tests work the same with any model provider.
 */

export interface Ticket {
  id: string;
  title: string;
  body: string;
  acceptanceCriteria?: string[];
  /** Where the ticket came from, e.g. a GitHub issue. Linked from the PR. */
  url?: string;
}

export type Block =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; toolUseId: string; content: string; isError?: boolean };

export interface Message {
  role: "user" | "assistant";
  content: Block[];
}

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

export interface CompletionRequest {
  system: string;
  messages: Message[];
  tools?: ToolSpec[];
  maxTokens: number;
}

export interface CompletionResponse {
  content: Block[];
  stopReason: "tool_use" | "end_turn" | "max_tokens" | "other";
  usage: Usage;
}

export interface ModelProvider {
  readonly name: string;
  /** The model behind it, when known. */
  readonly model?: string;
  complete(req: CompletionRequest): Promise<CompletionResponse>;
}

export type RunStatus =
  | "running"
  | "gates_failed"
  | "ready"
  | "pr_opened"
  | "needs_input"
  | "failed";

export interface GateResult {
  name: string;
  passed: boolean;
  detail: string;
  /** Shown to the human reviewer but never blocks the run or costs a fix attempt. */
  advisory?: boolean;
}

export interface ReviewVerdict {
  verdict: "approve" | "request_changes";
  issues: string[];
  /** One entry per acceptance criterion, when the ticket has any. */
  criteria?: { criterion: string; met: boolean; evidence: string }[];
}
