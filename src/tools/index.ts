import { existsSync, statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { AgentConfig } from "../config.js";
import { run } from "../exec.js";
import { assertWritable, GuardrailError, resolveCommand, truncate } from "../guardrails.js";
import type { ToolSpec } from "../types.js";
import type { Workspace } from "../workspace.js";

/** One repo the agent can work in, with that repo's own settings. */
export interface RepoHandle {
  ws: Workspace;
  config: AgentConfig;
  /** The commit a follow-up started from. Unset on a first run. */
  parentSha?: string;
}

export interface ToolContext {
  repos: RepoHandle[];
}

export interface ToolOutcome {
  output: string;
  isError: boolean;
  /** Set when a guardrail refused the call. */
  guardrail?: string;
  /** Set by the finish tool. */
  finished?: { summary: string };
  /** Set by the ask_human tool. Pauses the run. */
  question?: string;
}

const MAX_OUTPUT_CHARS = 12_000;

type Handler = (input: Record<string, unknown>, ctx: ToolContext) => Promise<string | ToolOutcome>;

interface Tool {
  spec: ToolSpec;
  handler: Handler;
}

function str(input: Record<string, unknown>, key: string): string {
  const v = input[key];
  if (typeof v !== "string") throw new GuardrailError(`"${key}" must be a string`);
  return v;
}

/**
 * Picks the repo a call targets. With one repo the field is optional;
 * with several it is required, so an edit never lands in the wrong repo.
 */
function pick(input: Record<string, unknown>, ctx: ToolContext): RepoHandle {
  const names = ctx.repos.map((r) => r.ws.name);
  if (typeof input.repo === "string" && input.repo) {
    const found = ctx.repos.find((r) => r.ws.name === input.repo);
    if (!found) throw new GuardrailError(`unknown repo "${input.repo}"; choose one of: ${names.join(", ")}`);
    return found;
  }
  if (ctx.repos.length === 1) return ctx.repos[0]!;
  throw new GuardrailError(`"repo" is required; choose one of: ${names.join(", ")}`);
}

const REPO_PROP = {
  repo: { type: "string", description: "Repository name. Required when the run has more than one repository." },
};

const tools: Tool[] = [
  {
    spec: {
      name: "list_files",
      description:
        "List tracked and untracked (non-ignored) files, optionally in one repository and under a directory.",
      inputSchema: {
        type: "object",
        properties: { ...REPO_PROP, dir: { type: "string", description: "Repo-relative directory, e.g. 'src'" } },
      },
    },
    handler: async (input, ctx) => {
      const dir = typeof input.dir === "string" ? input.dir.replace(/\/+$/, "") : "";
      const targets = typeof input.repo === "string" || ctx.repos.length === 1 ? [pick(input, ctx)] : ctx.repos;
      const lines: string[] = [];
      for (const { ws } of targets) {
        const prefix = ctx.repos.length > 1 ? `${ws.name}: ` : "";
        for (const f of await ws.listFiles()) {
          if (!dir || f === dir || f.startsWith(dir + "/")) lines.push(prefix + f);
        }
      }
      if (lines.length === 0) return "(no files)";
      const shown = lines.slice(0, 400);
      return shown.join("\n") + (lines.length > shown.length ? `\n…and ${lines.length - shown.length} more` : "");
    },
  },
  {
    spec: {
      name: "read_file",
      description: "Read a UTF-8 text file. Returns the content with 1-based line numbers.",
      inputSchema: {
        type: "object",
        properties: { ...REPO_PROP, path: { type: "string" } },
        required: ["path"],
      },
    },
    handler: async (input, ctx) => {
      const { ws, config } = pick(input, ctx);
      const abs = ws.resolve(str(input, "path"));
      if (!existsSync(abs)) throw new GuardrailError(`file not found: ${input.path}`);
      if (statSync(abs).size > config.maxFileBytes) {
        throw new GuardrailError(`file exceeds ${config.maxFileBytes} bytes`);
      }
      const text = await readFile(abs, "utf8");
      return text
        .split("\n")
        .map((line, i) => `${String(i + 1).padStart(4)}  ${line}`)
        .join("\n");
    },
  },
  {
    spec: {
      name: "search",
      description:
        "Search file contents with a regular expression (git grep). Searches every repository unless one is named. Returns repo: path:line:text.",
      inputSchema: {
        type: "object",
        properties: {
          ...REPO_PROP,
          pattern: { type: "string", description: "Extended regular expression" },
          path: { type: "string", description: "Optional repo-relative path to limit the search" },
        },
        required: ["pattern"],
      },
    },
    handler: async (input, ctx) => {
      const pattern = str(input, "pattern");
      const targets = typeof input.repo === "string" || ctx.repos.length === 1 ? [pick(input, ctx)] : ctx.repos;
      const lines: string[] = [];
      for (const { ws } of targets) {
        const args = ["grep", "-n", "-I", "-E", "--untracked", "-e", pattern];
        if (typeof input.path === "string" && input.path) {
          ws.resolve(input.path);
          args.push("--", input.path);
        }
        const res = await run(["git", ...args], { cwd: ws.root });
        if (res.code === 1) continue;
        if (res.code !== 0) throw new GuardrailError(`search failed: ${res.stderr.trim()}`);
        const prefix = ctx.repos.length > 1 ? `${ws.name}: ` : "";
        for (const l of res.stdout.split("\n")) if (l) lines.push(prefix + l);
      }
      if (lines.length === 0) return "(no matches)";
      return lines.slice(0, 200).join("\n") + (lines.length > 200 ? `\n…${lines.length - 200} more matches` : "");
    },
  },
  {
    spec: {
      name: "write_file",
      description:
        "Create or fully replace a file with the given content. Writing the same content twice is safe.",
      inputSchema: {
        type: "object",
        properties: { ...REPO_PROP, path: { type: "string" }, content: { type: "string" } },
        required: ["path", "content"],
      },
    },
    handler: async (input, ctx) => {
      const { ws, config } = pick(input, ctx);
      const content = str(input, "content");
      const abs = ws.resolve(str(input, "path"));
      assertWritable(ws.relative(abs), config.writeDenylist);
      if (Buffer.byteLength(content) > config.maxFileBytes) {
        throw new GuardrailError(`content exceeds ${config.maxFileBytes} bytes`);
      }
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, content);
      return `wrote ${label(ctx, ws)}${ws.relative(abs)} (${content.split("\n").length} lines)`;
    },
  },
  {
    spec: {
      name: "edit_file",
      description:
        "Replace one exact occurrence of old_text with new_text in a file. Fails if old_text is missing or appears more than once.",
      inputSchema: {
        type: "object",
        properties: {
          ...REPO_PROP,
          path: { type: "string" },
          old_text: { type: "string" },
          new_text: { type: "string" },
        },
        required: ["path", "old_text", "new_text"],
      },
    },
    handler: async (input, ctx) => {
      const { ws, config } = pick(input, ctx);
      const abs = ws.resolve(str(input, "path"));
      assertWritable(ws.relative(abs), config.writeDenylist);
      const oldText = str(input, "old_text");
      const newText = str(input, "new_text");
      if (!existsSync(abs)) throw new GuardrailError(`file not found: ${input.path}`);
      const text = await readFile(abs, "utf8");
      const count = text.split(oldText).length - 1;
      if (count === 0) {
        // Idempotency: if the edit was already applied (e.g. on resume), succeed.
        if (newText && text.includes(newText)) return "already applied";
        throw new GuardrailError("old_text not found");
      }
      if (count > 1) throw new GuardrailError(`old_text appears ${count} times; include more context`);
      await writeFile(abs, text.replace(oldText, newText));
      return `edited ${label(ctx, ws)}${ws.relative(abs)}`;
    },
  },
  {
    spec: {
      name: "run_command",
      description:
        "Run one of a repository's allow-listed commands by name (for example 'test'). Raw shell commands are not accepted.",
      inputSchema: {
        type: "object",
        properties: { ...REPO_PROP, name: { type: "string" } },
        required: ["name"],
      },
    },
    handler: async (input, ctx) => {
      const { ws, config } = pick(input, ctx);
      const argv = resolveCommand(str(input, "name"), config.commands);
      const res = await run(argv, { cwd: ws.root, timeoutSec: config.commandTimeoutSec });
      const status = res.timedOut ? "timed out" : `exit code ${res.code}`;
      const output = truncate(`${res.stdout}\n${res.stderr}`.trim(), MAX_OUTPUT_CHARS);
      return { output: `${label(ctx, ws)}$ ${argv.join(" ")}\n${status}\n${output}`, isError: res.code !== 0 };
    },
  },
  {
    spec: {
      name: "show_diff",
      description: "Show the current diff of all your changes, in every repository unless one is named.",
      inputSchema: { type: "object", properties: { ...REPO_PROP } },
    },
    handler: async (input, ctx) => {
      const targets = typeof input.repo === "string" || ctx.repos.length === 1 ? [pick(input, ctx)] : ctx.repos;
      const parts: string[] = [];
      for (const { ws } of targets) {
        const diff = await ws.diff();
        if (diff) parts.push(ctx.repos.length > 1 ? `### ${ws.name}\n${diff}` : diff);
      }
      return parts.join("\n") || "(no changes yet)";
    },
  },
  {
    spec: {
      name: "finish",
      description:
        "Call once the ticket is implemented and checks pass. Provide a short summary for the pull request description.",
      inputSchema: {
        type: "object",
        properties: { summary: { type: "string" } },
        required: ["summary"],
      },
    },
    handler: async (input) => {
      const summary = str(input, "summary");
      return { output: "finish requested; running gates", isError: false, finished: { summary } };
    },
  },
  {
    spec: {
      name: "ask_human",
      description:
        "Pause and ask a person, only when the ticket is ambiguous in a way that changes the result and the code does not settle it. Ask everything in one call.",
      inputSchema: {
        type: "object",
        properties: { question: { type: "string" } },
        required: ["question"],
      },
    },
    handler: async (input) => {
      const question = str(input, "question");
      return { output: "run paused for an answer", isError: false, question };
    },
  },
];

function label(ctx: ToolContext, ws: Workspace): string {
  return ctx.repos.length > 1 ? `${ws.name}/` : "";
}

export const TOOL_SPECS: ToolSpec[] = tools.map((t) => t.spec);

export async function executeTool(
  name: string,
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolOutcome> {
  const tool = tools.find((t) => t.spec.name === name);
  if (!tool) {
    return { output: `unknown tool "${name}"`, isError: true, guardrail: "unknown_tool" };
  }
  try {
    const result = await tool.handler(input ?? {}, ctx);
    const outcome = typeof result === "string" ? { output: result, isError: false } : result;
    return { ...outcome, output: truncate(outcome.output, MAX_OUTPUT_CHARS) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      output: message,
      isError: true,
      guardrail: err instanceof GuardrailError ? err.name : undefined,
    };
  }
}
