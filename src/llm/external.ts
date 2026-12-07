import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { ExternalCommand } from "../config.js";
import { passEnv, run, safeEnv } from "../exec.js";
import type { CompletionRequest, CompletionResponse, ModelProvider } from "../types.js";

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

/**
 * A ModelProvider backed by a command-line tool instead of an API. Used for
 * the review pass when there is no API key: the prompt goes to the CLI,
 * its stdout comes back as the answer.
 *
 * It runs in an empty temporary folder so the reviewer judges the diff it
 * is given and cannot wander into the repository. Tool calls are not
 * supported; token usage is reported as zero because the CLI does not say.
 */
export class ExternalCliProvider implements ModelProvider {
  readonly name: string;

  constructor(private readonly cmd: ExternalCommand) {
    this.name = `external:${basename(cmd.command[0] ?? "?")}`;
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
      return {
        content: [{ type: "text", text: res.stdout }],
        stopReason: "end_turn",
        usage: { inputTokens: 0, outputTokens: 0 },
      };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
