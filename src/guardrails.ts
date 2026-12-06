import type { Usage } from "./types.js";

export class GuardrailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GuardrailError";
  }
}

/** Raised when a run exceeds its step or token budget. Not retryable. */
export class BudgetExceededError extends GuardrailError {
  constructor(message: string) {
    super(message);
    this.name = "BudgetExceededError";
  }
}

/** Tracks steps and tokens across the whole run, fix attempts included. */
export class Budget {
  constructor(
    private readonly maxSteps: number,
    private readonly maxTotalTokens: number,
    public steps = 0,
    public usage: Usage = { inputTokens: 0, outputTokens: 0 },
  ) {}

  /** Call before each model turn. */
  beginStep(): void {
    if (this.steps >= this.maxSteps) {
      throw new BudgetExceededError(`step budget of ${this.maxSteps} exhausted`);
    }
    this.steps += 1;
  }

  /** Call after each model turn with the reported usage. */
  record(usage: Usage): void {
    this.usage.inputTokens += usage.inputTokens;
    this.usage.outputTokens += usage.outputTokens;
    if (this.totalTokens > this.maxTotalTokens) {
      throw new BudgetExceededError(
        `token budget of ${this.maxTotalTokens} exhausted (${this.totalTokens} used)`,
      );
    }
  }

  get totalTokens(): number {
    return this.usage.inputTokens + this.usage.outputTokens;
  }
}

/** Minimal glob support: `**` crosses directories, `*` and `?` do not. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}

/** Throws if a repo-relative path matches any denylisted glob. */
export function assertWritable(relPath: string, denylist: string[]): void {
  const normalized = relPath.replace(/\\/g, "/");
  for (const glob of denylist) {
    if (globToRegExp(glob).test(normalized)) {
      throw new GuardrailError(`writes to "${relPath}" are not allowed (matches ${glob})`);
    }
  }
}

/** Resolves a command name to its allow-listed argv. */
export function resolveCommand(name: string, commands: Record<string, string[]>): string[] {
  if (!Object.prototype.hasOwnProperty.call(commands, name)) {
    throw new GuardrailError(
      `command "${name}" is not allowed; choose one of: ${Object.keys(commands).join(", ")}`,
    );
  }
  const argv = commands[name]!;
  if (argv.length === 0) {
    throw new GuardrailError(`command "${name}" is empty`);
  }
  return argv;
}

/** Counts added and removed lines in a unified diff. */
export function diffLineCount(diff: string): number {
  let count = 0;
  for (const line of diff.split("\n")) {
    if ((line.startsWith("+") && !line.startsWith("+++")) ||
        (line.startsWith("-") && !line.startsWith("---"))) {
      count += 1;
    }
  }
  return count;
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.7);
  const tail = max - head;
  return `${text.slice(0, head)}\n…[${text.length - max} characters truncated]…\n${text.slice(-tail)}`;
}
