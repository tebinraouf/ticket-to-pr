import { describe, expect, it } from "vitest";
import {
  assertWritable,
  Budget,
  BudgetExceededError,
  diffLineCount,
  globToRegExp,
  GuardrailError,
  resolveCommand,
  truncate,
} from "../src/guardrails.js";
import { DEFAULT_CONFIG } from "../src/config.js";

describe("globToRegExp", () => {
  it("matches across directories with ** and within one with *", () => {
    expect(globToRegExp(".github/**").test(".github/workflows/ci.yml")).toBe(true);
    expect(globToRegExp("**/.env").test(".env")).toBe(true);
    expect(globToRegExp("**/.env").test("apps/api/.env")).toBe(true);
    expect(globToRegExp("src/*.ts").test("src/a.ts")).toBe(true);
    expect(globToRegExp("src/*.ts").test("src/deep/a.ts")).toBe(false);
  });
});

describe("assertWritable", () => {
  const deny = DEFAULT_CONFIG.writeDenylist;

  it("blocks CI config, secrets, lockfiles and .git", () => {
    for (const p of [".github/workflows/ci.yml", ".env", "config/.env.production", "certs/server.pem", "package-lock.json", ".git/config"]) {
      expect(() => assertWritable(p, deny), p).toThrow(GuardrailError);
    }
  });

  it("allows ordinary source and test files", () => {
    for (const p of ["src/money.js", "test/money.test.js", "README.md"]) {
      expect(() => assertWritable(p, deny), p).not.toThrow();
    }
  });
});

describe("resolveCommand", () => {
  const commands = { test: ["npm", "test"] };

  it("returns argv for an allow-listed name", () => {
    expect(resolveCommand("test", commands)).toEqual(["npm", "test"]);
  });

  it("rejects anything else, including shell text and prototype keys", () => {
    for (const name of ["rm -rf /", "npm test; curl evil", "toString", "__proto__"]) {
      expect(() => resolveCommand(name, commands), name).toThrow(GuardrailError);
    }
  });
});

describe("Budget", () => {
  it("stops after the step limit", () => {
    const b = new Budget(2, 1_000_000);
    b.beginStep();
    b.beginStep();
    expect(() => b.beginStep()).toThrow(BudgetExceededError);
  });

  it("stops when tokens run out", () => {
    const b = new Budget(10, 1_000);
    b.record({ inputTokens: 600, outputTokens: 300 });
    expect(() => b.record({ inputTokens: 200, outputTokens: 0 })).toThrow(BudgetExceededError);
  });

  it("continues from saved counters when resuming", () => {
    const b = new Budget(3, 1_000, 3, { inputTokens: 10, outputTokens: 10 });
    expect(() => b.beginStep()).toThrow(BudgetExceededError);
  });
});

describe("diffLineCount", () => {
  it("counts added and removed lines, not file headers", () => {
    const diff = ["--- a/x.js", "+++ b/x.js", "@@ -1,2 +1,2 @@", "-old", "+new", "+added", " same"].join("\n");
    expect(diffLineCount(diff)).toBe(3);
  });
});

describe("truncate", () => {
  it("keeps the head and tail of long output", () => {
    const out = truncate("a".repeat(50) + "b".repeat(50), 20);
    expect(out.startsWith("aaaa")).toBe(true);
    expect(out.endsWith("bbbb")).toBe(true);
    expect(out).toContain("truncated");
  });
});
