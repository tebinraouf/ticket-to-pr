// Stands in for a coding agent CLI in tests. Reads the prompt on stdin,
// edits the ledger repo in the current folder, and prints a SUMMARY line.
// FAKE_AGENT_MODE: "good" (default), "commit" (commits its own work),
// "protected" (also edits CI config), "switch" (changes branch), "fail".
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const prompt = readFileSync(0, "utf8");
const mode = process.env.FAKE_AGENT_MODE ?? "good";
if (process.env.FAKE_AGENT_LOG) appendFileSync(process.env.FAKE_AGENT_LOG, prompt + "\n=====\n");
if (mode === "fail") {
  console.error("agent crashed");
  process.exit(3);
}

const repo = join(process.cwd(), "ledger");
const money = join(repo, "src", "money.js");
const fixed = readFileSync(money, "utf8").replace(
  /export function splitEvenly[\s\S]*$/,
  `export function splitEvenly(total, parts) {
  if (!Number.isInteger(parts) || parts < 1) throw new RangeError("parts must be a positive integer");
  const share = Math.floor(total / parts);
  const remainder = total - share * parts;
  return Array.from({ length: parts }, (_, i) => share + (i < remainder ? 1 : 0));
}
`,
);
writeFileSync(money, fixed);
writeFileSync(
  join(repo, "test", "split.test.js"),
  `import { test } from "node:test";
import assert from "node:assert/strict";
import { splitEvenly } from "../src/money.js";
test("splitEvenly keeps every cent", () => assert.deepEqual(splitEvenly(1000, 3), [334, 333, 333]));
`,
);

const git = (...args) =>
  execFileSync("git", ["-c", "user.name=fake", "-c", "user.email=fake@example.com", ...args], { cwd: repo });
if (mode === "protected") {
  mkdirSync(join(repo, ".github", "workflows"), { recursive: true });
  writeFileSync(join(repo, ".github", "workflows", "ci.yml"), "on: push\n");
}
if (mode === "commit") {
  git("add", "--all");
  git("commit", "-q", "-m", "wip 1");
  writeFileSync(join(repo, "NOTES.md"), "split fix\n");
  git("add", "--all");
  git("commit", "-q", "-m", "wip 2");
}
if (mode === "switch") git("checkout", "-q", "-b", "somewhere-else");

console.log("Looked at the code, fixed it.");
console.log("SUMMARY: Distribute leftover cents so shares add up to the total.");
