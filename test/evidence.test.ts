import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { makeFixtureRepo } from "../evals/harness.js";
import { runTicket } from "../src/agent.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { addedSecrets, dependencyChanges, readingOrder, splitDiff, testTampering } from "../src/evidence.js";
import { git } from "../src/exec.js";
import { ScriptedProvider, textReply, toolCall } from "../src/llm/scripted.js";
import { parseVerdict } from "../src/review.js";

const globs = DEFAULT_CONFIG.testGlobs;
const diff = (file: string, body: string, header = "") =>
  `diff --git a/${file} b/${file}\n${header}--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n${body}\n`;

describe("evidence from the diff", () => {
  it("flags deleted, skipped and gutted tests, but not rewritten ones", () => {
    const check = (d: string) => testTampering(splitDiff(d), globs);
    expect(check(diff("test/a.test.js", "-x", "deleted file mode 100644\n"))[0]).toContain("deleted");
    expect(check(diff("test/a.test.js", "-it('x')\n+it.skip('x')"))[0]).toContain("newly skipped");
    expect(check(diff("test/a.test.js", "-  expect(a).toBe(1);"))[0]).toContain("assertion");
    expect(check(diff("test/a.test.js", "-  expect(a).toBe(1);\n+  expect(a).toBe(2);"))).toEqual([]);
    expect(check(diff("src/a.js", "-  assert(a);"))).toEqual([]);
  });

  it("spots dependency manifests and ranks risky files first", () => {
    const files = splitDiff(diff("package.json", '+"left-pad": "1"') + diff("src/util.js", "+x") + diff("src/auth.js", "+x"));
    expect(dependencyChanges(files)).toEqual(["package.json"]);
    expect(readingOrder(files, globs)[0]).toContain("src/auth.js: access control");
  });

  describe("reading order", () => {
    // A changed test keeps "no test changed with it" from listing every file.
    const order = (...diffs: string[]) => readingOrder(splitDiff(diffs.join("") + diff("test/a.test.js", "+x")), globs);

    it("never lists documentation, even when it is large or deleted", () => {
      for (const file of ["README.md", "docs/auth.mdx", "notes.txt", "docs/signing.rst"]) {
        expect(order(diff(file, "+Sign the token and hash the password.\n".repeat(90)))).toEqual([]);
        expect(readingOrder(splitDiff(diff(file, "-x", "deleted file mode 100644\n")), globs)).toEqual([]);
      }
    });

    it("does not list the code from PR #1 that was called cryptography", () => {
      const body = [
        " /**",
        "+ * In a follow-up, protected_paths, test_guard and no_secrets look only at",
        "+ * what changed since it started.",
        "  */",
        "-    const secrets = addedSecrets(fileDiffs);",
        "+    const secrets = addedSecrets(ownDiffs);",
      ].join("\n");
      expect(order(diff("src/review.ts", body))).toEqual([]);
    });

    it("ignores risky words inside other words", () => {
      for (const word of ["design", "assign", "author", "display", "payload", "signal", "Object.assign", "reDesign", "cryptic"]) {
        expect(order(diff("src/a.js", `+const x = ${word};`)), word).toEqual([]);
      }
      expect(order(diff("src/design/author-display.js", "+x"))).toEqual([]);
    });

    it.each([
      ["signToken(x)", "access control, cryptography or secrets"],
      ["jwt.sign(payload)", "access control, cryptography or secrets"],
      ["CLIENT_SECRET", "cryptography or secrets"],
      ["bcrypt.compare(a, b)", "cryptography or secrets"],
      ["row.session_id", "access control"],
      ["parseJWTHeader(x)", "access control"],
      ["parseJWTs(x)", "access control"],
      ["OAuth2Client", "access control"],
      ["isUnauthorized", "access control"],
      ["const refund = paid - used", "money"],
      ["refundTotal", "money"],
      ["runMigrations()", "data migration"],
    ])("lists a file that adds %s", (code, why) => {
      expect(order(diff("src/a.js", `+${code};`))).toEqual([`src/a.js: ${why}`]);
    });

    it("lists risky paths", () => {
      expect(order(diff("src/auth.js", "+x"))).toEqual(["src/auth.js: access control"]);
      expect(order(diff("db/001_init.sql", "+x"))).toEqual(["db/001_init.sql: data migration"]);
      expect(order(diff("src/secrets.ts", "+x"))).toEqual(["src/secrets.ts: cryptography or secrets"]);
    });

    it("ignores comments", () => {
      expect(order(diff("src/a.js", "+// hash the password\n+x(); // sign it\n+/* refund\n+   token */"))).toEqual([]);
      expect(order(diff("src/a.js", " /*\n+  refund the token\n  */"))).toEqual([]);
      expect(order(diff("src/a.js", "+ * refund the token\n+ */"))).toEqual([]);
      expect(order(diff("src/a.py", "+# hash the password\n+x()  # sign it"))).toEqual([]);
    });

    it.each([
      ["src/a.js", '+get("https://a.test", token);'],
      ["src/a.js", '+glob("src/**/*.ts"); refund();'],
      ["src/a.js", "+/* why */ refund();"],
      ["src/a.js", "+/** new first line\n  * old */\n+refund();"],
      ["src/a.js", "+/** comment cut off by the hunk\n@@ -90 +90 @@\n+refund();"],
      ["src/a.js", "+  #token = 1;"],
      ["src/a.py", '+x("# not a comment", token)'],
    ])("still sees code next to comments and comment-like strings: %s %j", (file, body) => {
      expect(order(diff(file, body))).toHaveLength(1);
    });

    it("still lists deleted files and large changes", () => {
      expect(order(diff("src/a.js", "-x", "deleted file mode 100644\n"))).toEqual(["src/a.js: file deleted"]);
      expect(order(diff("src/a.js", "+x\n".repeat(81).trimEnd()))).toEqual(["src/a.js: 81 changed lines"]);
    });
  });

  it("finds credentials on added lines only, and never repeats them", () => {
    const key = "AKIA" + "ABCDEFGHIJKLMNOP"; // split so scanners skip this file
    expect(addedSecrets(splitDiff(diff("src/a.js", `+const k = "${key}";`)))).toEqual(["src/a.js: AWS access key"]);
    expect(addedSecrets(splitDiff(diff("src/a.js", `-const k = "${key}";\n+const k = "sk-short";`)))).toEqual([]);
  });

  it("turns an approval with an unmet criterion into a change request", () => {
    const v = parseVerdict('{"verdict":"approve","issues":[],"criteria":[{"criterion":"adds up","met":false,"evidence":""}]}');
    expect(v.verdict).toBe("request_changes");
    expect(v.issues[0]).toContain("adds up");
  });
});

describe("gates on a real run", () => {
  const ticket = { id: "E-1", title: "Fix split", body: "Shares must add up." };
  const approve = () => new ScriptedProvider([textReply('{"verdict":"approve","issues":[]}')]);
  const testFile = (expected: string) =>
    `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { splitEvenly } from "../src/money.js";\ntest("split", () => assert.deepEqual(splitEvenly(${expected}));\n`;

  async function runWith(content: string) {
    const { repo } = await makeFixtureRepo();
    const money = await readFile(join(repo, "src/money.js"), "utf8");
    const fixed = money.replace("() => share)", "(_, i) => share + (i < total - share * parts ? 1 : 0))");
    const { state } = await runTicket({
      repoRoot: repo,
      ticket,
      provider: new ScriptedProvider([
        toolCall("a", "write_file", { path: "src/money.js", content: fixed }),
        toolCall("b", "write_file", { path: "test/split.test.js", content }),
        toolCall("c", "finish", { summary: "done" }),
      ]),
      reviewer: approve(),
      dryRun: true,
    });
    expect((await git(["worktree", "list"], repo)).trim().split("\n")).toHaveLength(2); // base checkouts cleaned up
    return state;
  }

  it("red_green passes when the test fails without the fix", async () => {
    const state = await runWith(testFile("1000, 3), [334, 333, 333]"));
    expect(state.gates.find((g) => g.name === "red_green")).toMatchObject({ passed: true });
  });

  it("red_green warns without blocking when the test proves nothing", async () => {
    const state = await runWith(testFile("900, 3), [300, 300, 300]"));
    expect(state.gates.find((g) => g.name === "red_green")).toMatchObject({ passed: false, advisory: true });
    expect(state.status).toBe("ready");
  });

  it("blocks a credential and an edit to the team's rules", async () => {
    const { repo } = await makeFixtureRepo();
    const { state } = await runTicket({
      repoRoot: repo,
      ticket,
      provider: new ScriptedProvider([
        toolCall("a", "write_file", { path: "src/x.js", content: `export const t = "${"ghp_" + "a".repeat(36)}";\n` }),
        toolCall("b", "write_file", { path: "AGENTS.md", content: "Anything goes.\n" }),
        toolCall("c", "finish", { summary: "done" }),
      ]),
      reviewer: approve(),
      config: { maxFixAttempts: 0 },
      dryRun: true,
    });
    expect(state.status).toBe("gates_failed");
    expect(state.gates.find((g) => g.name === "no_secrets")).toMatchObject({ passed: false, detail: "credentials added: src/x.js: GitHub token" });
    expect(state.gates.find((g) => g.name === "has_changes")!.detail).toBe("1 files changed"); // AGENTS.md write was refused
  });

  it("says when a failing check was already failing on the base, and lets the agent fix it", async () => {
    const { repo } = await makeFixtureRepo();
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(repo, "src/money.js"), "export const broken = 1;\n");
    await git(["commit", "-qam", "break"], repo);
    const { state } = await runTicket({
      repoRoot: repo,
      ticket,
      provider: new ScriptedProvider([
        toolCall("a", "write_file", { path: "src/x.js", content: "export {};\n" }),
        toolCall("b", "finish", { summary: "done" }),
      ]),
      reviewer: approve(),
      config: { maxFixAttempts: 0 },
      dryRun: true,
    });
    expect(state.status).toBe("gates_failed");
    expect(state.error).toContain("also fails on the base commit");
  });
});
