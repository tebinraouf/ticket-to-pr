import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { ExternalCommand } from "../config.js";
import { passEnv, run, safeEnv } from "../exec.js";
import type { CompletionRequest, CompletionResponse, ModelProvider, Usage } from "../types.js";

/** Builds argv for an external command, placing the prompt where it asked. */
export function commandFor(cmd: ExternalCommand, prompt: string): { argv: string[]; input?: string } {
  if (!cmd.command?.length) throw new Error("external command is empty");
  if ((cmd.promptVia ?? "stdin") === "arg") {
    if (!cmd.command.some((a) => a.includes("{prompt}"))) {
      throw new Error('promptVia is "arg" but no argument contains {prompt}');
    }
    return { argv: cmd.command.map((a) => a.split("{prompt}").join(prompt)) };
  }
  return { argv: cmd.command, input: prompt };
}

/** Reads the answer and token usage from a command's stdout, as its `json` setting describes. */
export function readOutput(cmd: ExternalCommand, stdout: string): { text: string; usage: Usage } {
  if (!cmd.json) return { text: stdout, usage: { inputTokens: 0, outputTokens: 0 } };
  const { text: textPath, inputTokens, outputTokens } = cmd.json;
  if (!textPath) throw new Error('the "json" setting needs "text", the path to the answer, e.g. "result"');
  let output: unknown;
  try {
    output = JSON.parse(stdout);
  } catch {
    throw new Error(
      `${cmd.command[0]} did not print JSON, but its "json" setting expects it. Make the command print one JSON object, or remove "json". Output: ${stdout.trim().slice(-300) || "(empty)"}`,
    );
  }
  const text = valueAt(output, textPath);
  if (typeof text !== "string" || !text.trim()) {
    throw new Error(`${cmd.command[0]} printed JSON with no text at "${textPath}". Point "json.text" at the field that holds the answer.`);
  }
  return { text, usage: { inputTokens: sumAt(output, inputTokens), outputTokens: sumAt(output, outputTokens) } };
}

function valueAt(root: unknown, path: string): unknown {
  let value = root;
  for (const key of path.split(".")) {
    if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

function sumAt(root: unknown, paths: string[] = []): number {
  let sum = 0;
  for (const path of paths) {
    const n = valueAt(root, path);
    // The output is untrusted: a negative count would hand budget back.
    if (typeof n === "number" && Number.isFinite(n) && n > 0) sum += n;
  }
  return sum;
}

/**
 * A ModelProvider backed by a command-line tool instead of an API. Used for
 * the review pass when there is no API key: the prompt goes to the CLI,
 * its stdout comes back as the answer.
 *
 * It runs in an empty temporary folder so the reviewer judges the diff it
 * is given and cannot wander into the repository. Tool calls are not
 * supported; token usage is zero unless the command's `json` setting says
 * where to find it.
 */
export class ExternalCliProvider implements ModelProvider {
  readonly name: string;
  readonly model?: string;

  constructor(private readonly cmd: ExternalCommand) {
    this.name = `external:${basename(cmd.command[0] ?? "?")}`;
    this.model = cmd.model;
  }

  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    const conversation = req.messages
      .map((m) =>
        m.content
          .map((b) => (b.type === "text" ? b.text : b.type === "tool_result" ? b.content : ""))
          .filter(Boolean)
          .join("\n"),
      )
      .join("\n\n");
    const prompt = `${req.system}\n\n${conversation}`;
    const { argv, input } = commandFor(this.cmd, prompt);
    const dir = await mkdtemp(join(tmpdir(), "t2pr-review-"));
    try {
      const res = await run(argv, {
        cwd: dir,
        input,
        timeoutSec: this.cmd.timeoutSec ?? 600,
        env: safeEnv(passEnv(this.cmd.env)),
      });
      if (res.code !== 0) {
        throw new Error(`${argv[0]} exited ${res.timedOut ? "(timed out)" : res.code}: ${res.stderr.trim().slice(0, 500)}`);
      }
      const { text, usage } = readOutput(this.cmd, res.stdout);
      return { content: [{ type: "text", text }], stopReason: "end_turn", usage };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
