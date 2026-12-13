import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeFixtureRepo } from "../evals/harness.js";
import type { LoopRepo } from "../src/config.js";
import type { Engine, EngineContext } from "../src/engines/types.js";
import { git } from "../src/exec.js";
import { ScriptedProvider, textReply } from "../src/llm/scripted.js";
import { formatLoop, inHours, loadLoop, resumeLoop, tick, trialLeft, TRIAL_PRS, type LoopRun, type LoopState } from "../src/loop.js";
import { MAX_AUTO_MERGE_LINES, reasonsToWait } from "../src/merge.js";
import { saveOutcomes } from "../src/outcomes.js";
import { saveState, type RunState } from "../src/state.js";
import { Tracer } from "../src/trace.js";
import type { GateResult } from "../src/types.js";

/** A stand-in GitHub: issues and checks live in db.json, branches and merges in a real bare repo. */
const FAKE_GH = `#!/usr/bin/env node
const fs = require("fs"), path = require("path"), { execFileSync } = require("child_process");
const a = process.argv.slice(2), file = path.join(__dirname, "db.json"), db = JSON.parse(fs.readFileSync(file, "utf8"));
const origin = path.join(__dirname, "..", "origin.git"), clone = path.join(__dirname, "..", "merger");
const git = (...x) => execFileSync("git", x, { cwd: origin, encoding: "utf8" }).trim();
const inClone = (...x) => execFileSync("git", ["-c", "user.name=m", "-c", "user.email=m@m", ...x], { cwd: clone, encoding: "utf8" }).trim();
const opt = (n) => a[a.indexOf(n) + 1], out = (x) => console.log(typeof x === "string" ? x : JSON.stringify(x));
db.log.push(a.join(" "));
const cmd = a.slice(0, 2).join(" "), pr = db.prs.find((p) => p.url === a[2]), issue = db.issues.find((i) => i.html_url === a[2]);
const head = (p) => git("rev-parse", p.head);
if (cmd === "issue edit") {
  const off = opt("--remove-label").split(",");
  issue.labels = issue.labels.filter((l) => !off.includes(l.name));
  if (a.includes("--add-label")) issue.labels.push({ name: opt("--add-label") });
} else if (cmd === "issue comment") db.comments.push(opt("--body"));
else if (cmd === "issue create") {
  if (db.refuseIssue) { console.error("no network"); process.exit(1); }
  const number = db.issues.length + 1, url = "https://github.com/acme/ledger/issues/" + number;
  db.issues.push({ number, title: opt("--title"), body: opt("--body"), html_url: url, created_at: new Date().toISOString(), author_association: "OWNER", state: "open", labels: [{ name: opt("--label") }] });
  out(url);
} else if (cmd === "issue close") issue.state = "closed";
else if (cmd === "issue view") out({ comments: issue.replies || [] });
else if (cmd === "pr create") {
  const url = "https://github.com/acme/ledger/pull/" + (100 + db.prs.length);
  db.prs.push({ url, head: opt("--head"), state: "OPEN", reviews: [], title: opt("--title") });
  out(url);
} else if (cmd === "pr list") { const p = db.prs.find((p) => p.head === opt("--head") && p.state === "OPEN"); if (p) out(p.url); }
else if (cmd === "pr view") {
  out({ state: pr.state, number: 1, comments: [], reviews: pr.reviews, statusCheckRollup: [], headRefOid: pr.state === "OPEN" ? head(pr) : "", baseRefName: "main",
    reviewDecision: "", mergedAt: pr.mergedAt, mergeCommit: pr.mergeSha && { oid: pr.mergeSha },
    commits: pr.state === "OPEN" ? git("rev-list", "main.." + pr.head).split("\\n") : [] });
} else if (cmd === "pr diff") out(git("diff", "main..." + pr.head));
else if (cmd === "pr merge") {
  if (db.refuseMerge) { console.error("not mergeable"); process.exit(1); }
  if (opt("--match-head-commit") !== head(pr)) { console.error("head moved"); process.exit(1); }
  execFileSync("git", ["clone", "-q", origin, clone]);
  inClone("cherry-pick", "--allow-empty", "origin/main..origin/" + pr.head);
  inClone("push", "-q", "origin", "main");
  Object.assign(pr, { state: "MERGED", mergedAt: db.now, mergeSha: inClone("rev-parse", "HEAD") });
} else if (a[0] === "api") {
  const url = a.find((x) => x.startsWith("repos")), sha = url.match(/commits\\/([^/]+)/)?.[1];
  if (url.includes("/issues?")) {
    const q = new URLSearchParams(url.split("?")[1]);
    out(db.issues.filter((i) => (q.get("state") === "all" || i.state === q.get("state")) && i.labels.some((l) => l.name === q.get("labels"))));
  }
  else if (url.includes("/check-runs")) {
    const c = sha === git("rev-parse", "main") ? db.mainCi : db.prCi;
    out({ total_count: c ? 1 : 0, check_runs: c ? [{ status: c === "pending" ? "in_progress" : "completed", conclusion: c === "pending" ? null : c }] : [] });
  } else if (url.includes("/status")) out({ statuses: [] });
  else if (url.includes("/compare/")) {
    const [b, h] = url.split("/compare/")[1].split("...");
    out({ behind_by: Number(git("rev-list", "--count", h + ".." + b)), base_commit: { sha: git("rev-parse", b) } });
  } else if (sha) out(git("rev-parse", sha));
  else out([]);
}
fs.writeFileSync(file, JSON.stringify(db));
`;

const label = (name: string) => ({ name });
const issue = (number: number, extra: object = {}) => ({
  number,
  title: `Add helper ${number}`,
  body: "Add it.\n- [ ] it works\n",
  html_url: `https://github.com/acme/ledger/issues/${number}`,
  created_at: `2030-01-0${number}T00:00:00Z`,
  author_association: "OWNER",
  state: "open",
  labels: [label("agent")],
  ...extra,
});
const APPROVE = '{"verdict":"approve","issues":[],"criteria":[{"criterion":"it works","met":true,"evidence":"test"}]}';

describe("the loop", () => {
  let repo: string;
  let home: string;
  let bin: string;
  let skew: number;
  let notified: string[];
  let edit: (root: string, ctx: EngineContext) => Promise<{ question?: string } | void>;
  const oldPath = process.env.PATH;
  type Db = { issues: ReturnType<typeof issue>[]; prs: { url: string; head: string; state: string; title: string; reviews: object[]; mergeSha?: string; mergedAt?: string }[]; comments: string[]; log: string[]; mainCi: string; prCi: string; refuseMerge?: boolean; refuseIssue?: boolean };
  const db = async () => JSON.parse(await readFile(join(bin, "db.json"), "utf8")) as Db;
  const update = async (change: (d: Db) => void) => {
    const d = await db();
    change(d);
    await writeFile(join(bin, "db.json"), JSON.stringify(d));
  };
  const settings = (repoSettings: Partial<LoopRepo> = {}, rest: object = {}) =>
    writeFile(join(home, "config.json"), JSON.stringify({ loop: { repos: [{ path: repo, ...repoSettings }] }, ...rest }));
  const saveLoop = (l: LoopState) => writeFile(join(home, "loop.json"), JSON.stringify(l));
  /** Ten PRs a person already decided. */
  const finishTrial = async () => {
    const runs: Record<string, LoopRun> = {};
    for (let i = 0; i < TRIAL_PRS; i++) {
      runs[`old-${i}`] = { repo, ticket: { id: `o${i}`, title: "t", body: "" }, stage: "done", followUps: 0, result: "merged", decision: { merge: true, reasons: [], head: "x" } };
    }
    await saveLoop({ failuresInARow: 0, runs });
  };
  const step = (model = "writer") =>
    tick({
      now: () => new Date(Date.now() + skew), // past the time GitHub gets to register checks
      notify: async (message) => void notified.push(message),
      pick: () => ({
        engine: { name: "outside", model, implement: async (ctx) => ({ summary: "done", ...(await edit(ctx.repos[0]!.ws.root, ctx)) }) } satisfies Engine,
        reviewer: Object.assign(new ScriptedProvider([textReply(APPROVE)]), { model: "reviewer" }),
      }),
    });
  const stages = async () => Object.values((await loadLoop()).runs).filter((r) => r.ticket.url).map((r) => r.result ?? r.stage);
  const labels = async (n: number) => (await db()).issues.find((i) => i.number === n)!.labels.map((l) => l.name);

  beforeEach(async () => {
    ({ repo, home } = await makeFixtureRepo());
    repo = (await git(["rev-parse", "--show-toplevel"], repo)).trim(); // temp folders are symlinks on macOS
    const origin = join(dirname(repo), "origin.git");
    await git(["clone", "-q", "--bare", repo, origin], dirname(repo));
    await git(["remote", "add", "origin", origin], repo);
    bin = join(dirname(repo), "bin");
    await mkdir(bin);
    await mkdir(home, { recursive: true });
    await writeFile(join(bin, "package.json"), '{"type":"commonjs"}');
    await writeFile(join(bin, "gh"), FAKE_GH);
    await chmod(join(bin, "gh"), 0o755);
    await writeFile(join(bin, "db.json"), JSON.stringify({ issues: [issue(1)], prs: [], comments: [], log: [], mainCi: "success", prCi: "success", now: new Date().toISOString() }));
    process.env.PATH = `${bin}:${oldPath}`;
    skew = 5 * 60_000;
    notified = [];
    edit = async (root) => {
      await writeFile(join(root, "src/twice.js"), "export const twice = (n) => n * 2;\n");
      await writeFile(
        join(root, "test/twice.test.js"),
        'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { twice } from "../src/twice.js";\ntest("twice", () => assert.equal(twice(2), 4));\n',
      );
    };
    await settings();
  });
  afterEach(() => {
    process.env.PATH = oldPath;
  });

  it("opens a PR and, during the trial, only records that it would have merged", async () => {
    await settings({ autoMerge: true });
    expect((await step()).did).toBe("worked");
    expect(await labels(1)).toEqual(["agent-review"]);
    expect((await step()).note).toBe("no open issues labelled agent");
    const run = Object.values((await loadLoop()).runs)[0]!;
    expect(run.decision).toMatchObject({ merge: true, reasons: [] });
    expect((await db()).log.filter((l) => l.startsWith("pr merge") || l.startsWith("pr ready"))).toEqual([]);
    expect(formatLoop(await loadLoop())).toContain("would merge");
  });

  it("merges after the trial, and closes the issue only once the base branch is green", async () => {
    await settings({ autoMerge: true });
    await finishTrial();
    await step();
    await update((d) => void (d.mainCi = "pending"));
    expect((await step()).note).toContain("merged");
    expect((await step()).note).toContain("waiting for CI on main");
    expect((await db()).issues[0]!.state).toBe("open");
    await update((d) => void (d.mainCi = "success"));
    expect((await step()).note).toContain("done");
    expect((await db()).issues[0]!.state).toBe("closed");
    expect(await labels(1)).toEqual([]);
  });

  it("never merges unless the repo turned it on, or when one model wrote and reviewed", async () => {
    await finishTrial();
    await step();
    await step();
    expect((await db()).prs[0]!.state).toBe("OPEN");
    await settings({ autoMerge: true });
    await update((d) => d.issues.push(issue(2)));
    await saveLoop({ ...(await loadLoop()), runs: Object.fromEntries(Object.entries((await loadLoop()).runs).filter(([, r]) => r.result)) });
    edit = async (root) => writeFile(join(root, "src/b.js"), "export const b = 1;\n");
    await step("reviewer");
    await step("reviewer");
    expect((await db()).prs[1]!.state).toBe("OPEN");
    expect(Object.values((await loadLoop()).runs).at(-1)!.decision!.reasons).toContain("the same model (reviewer) wrote and reviewed it");
  });

  it("opens a revert PR and pauses when the base branch breaks after its merge", async () => {
    await settings({ autoMerge: true });
    await finishTrial();
    await step();
    await step();
    await update((d) => void (d.mainCi = "failure"));
    const result = await step();
    expect(result.did).toBe("paused");
    expect(result.note).toContain("Revert: https");
    const { prs, issues } = await db();
    expect(prs[1]!.title).toContain("Revert ledger-1");
    expect(prs[1]!.state).toBe("OPEN"); // a person decides
    expect(issues[0]!.state).toBe("open");
    const origin = join(dirname(repo), "origin.git");
    expect((await git(["ls-tree", "-r", "--name-only", prs[1]!.head], origin))).not.toContain("twice");
    expect((await step()).did).toBe("paused");
  });

  it("only pauses when the base branch breaks after a person's merge", async () => {
    await step();
    await update((d) => {
      Object.assign(d.prs[0]!, { state: "MERGED", mergeSha: "0".repeat(40), mergedAt: new Date().toISOString() });
      d.prCi = "failure";
    });
    expect((await step()).did).toBe("paused");
    expect((await db()).prs).toHaveLength(1);
  });

  it("hands over the PR when GitHub refuses the merge", async () => {
    await settings({ autoMerge: true });
    await finishTrial();
    await step();
    await update((d) => void (d.refuseMerge = true));
    expect((await step()).note).toContain("GitHub refused the merge");
    const run = Object.values((await loadLoop()).runs).at(-1)!;
    expect([run.stage, run.merging, run.result]).toEqual(["review", undefined, undefined]);
  });

  it("goes back for new feedback twice, then leaves the PR to a person", async () => {
    await step();
    let n = 0;
    edit = async (root) => writeFile(join(root, "src/twice.js"), `export const twice = (n) => n * 2; // ${++n}\n`);
    const review = () => update((d) => void d.prs[0]!.reviews.push({ body: "again", authorAssociation: "OWNER", submittedAt: new Date(Date.now() + skew + 1000).toISOString() }));
    for (let i = 0; i < 3; i++) {
      await review();
      await step();
      skew += 60_000;
    }
    expect(n).toBe(2);
    expect(Object.values((await loadLoop()).runs)[0]!.handedOver).toContain("2 times");
  });

  it("merges a moved base branch into the PR without rewriting it, and checks again", async () => {
    await step();
    const before = (await git(["rev-parse", "t2pr/ledger-1"], repo)).trim();
    await writeFile(join(repo, "src/other.js"), "export const other = 1;\n");
    await git(["add", "--all"], repo);
    await git(["commit", "-qm", "other work"], repo);
    await git(["push", "-q", "origin", "main"], repo);
    edit = async () => expect.fail("no need to call the agent");
    expect((await step()).did).toBe("worked");
    const origin = join(dirname(repo), "origin.git");
    await git(["merge-base", "--is-ancestor", before, "t2pr/ledger-1"], origin);
    await git(["merge-base", "--is-ancestor", "main", "t2pr/ledger-1"], origin);
    await step();
    expect(Object.values((await loadLoop()).runs)[0]!.decision).toMatchObject({ merge: true });
  });

  it("starts from the latest base branch on origin, not a stale local one", async () => {
    const clone = join(dirname(repo), "colleague");
    await git(["clone", "-q", join(dirname(repo), "origin.git"), clone], dirname(repo));
    await writeFile(join(clone, "src/newer.js"), "export const newer = 1;\n");
    await git(["add", "--all"], clone);
    await git(["commit", "-qm", "newer"], clone);
    await git(["push", "-q"], clone);
    let seen = "";
    const write = edit;
    edit = async (root, ctx) => {
      seen = await readFile(join(root, "src/newer.js"), "utf8");
      return write(root, ctx);
    };
    await step();
    expect(seen).toContain("newer");
  });

  it("parks a question, works on the next ticket, and returns for the answer", async () => {
    await update((d) => d.issues.push(issue(2)));
    const write = edit;
    edit = async () => ({ question: "Which one?" });
    await step();
    expect(await labels(1)).toEqual(["needs-answer"]);
    edit = write;
    expect((await step()).note).toContain("ledger-2");
    await update((d) => Object.assign(d.issues[0]!, { replies: [{ body: "the first", authorAssociation: "OWNER", createdAt: new Date(Date.now() + skew + 1000).toISOString() }] }));
    expect((await step()).note).toContain("ledger-1: https");
    expect(Object.values((await loadLoop()).runs)[0]!.followUps).toBe(0);
  });

  it("pauses after two failures in a row and posts no error details", async () => {
    await update((d) => d.issues.push(issue(2)));
    edit = async () => {
      throw new Error("secret path /Users/someone");
    };
    expect((await step()).did).toBe("worked");
    expect(await labels(1)).toEqual(["agent-failed"]);
    expect((await step()).did).toBe("paused");
    expect((await db()).comments.join()).not.toContain("/Users/someone");
    expect((await step()).did).toBe("paused");
    await resumeLoop();
    expect((await step()).did).toBe("waiting");
  });

  it("notifies once per pause and once per question, not on every poll", async () => {
    edit = async () => ({ question: "Which one?" });
    await step();
    const asked = "ledger-1: waiting for an answer: Which one?";
    expect(notified).toEqual([asked]);
    expect((await step()).did).toBe("waiting");
    expect(notified).toEqual([asked]);

    await update((d) => void (d.mainCi = "failure"));
    for (let i = 0; i < 2; i++) expect((await step()).did).toBe("paused");
    expect(notified).toEqual([asked, expect.stringContaining("Paused: CI on main is red")]);
    await resumeLoop();
    await step();
    expect(notified).toHaveLength(3); // paused again, so it is news again
  });

  it("starts nothing while the base branch is red, three PRs wait, or a limit is reached", async () => {
    await settings({}, { policy: { maxRunsPerDay: 0 } });
    expect((await step()).note).toContain("limit 0");
    expect(await labels(1)).toEqual(["agent"]);
    expect((await loadLoop()).runs).toEqual({});

    await settings();
    await update((d) => {
      d.issues.push(issue(2), issue(3), issue(4));
    });
    for (let i = 0; i < 3; i++) await step();
    expect((await step()).note).toBe("3 PRs are waiting for you");

    await update((d) => void (d.mainCi = "failure"));
    expect((await step()).did).toBe("paused");
  });

  it("takes priority issues first and refuses text a stranger can still edit", async () => {
    await update((d) => d.issues.push(issue(2, { author_association: "NONE", labels: [label("agent"), label("priority")] }), issue(3, { labels: [label("agent"), label("priority")], body: "id: ledger-1\nAdd it.\n- [ ] it works" })));
    expect((await step()).note).toContain("ledger-2 skipped");
    expect(await labels(2)).toEqual(["priority", "agent-failed"]);
    // The issue claims another ticket's id; its own number wins.
    expect((await step()).note).toContain("ledger-3: https");
    expect(await stages()).toEqual(["review"]);
  });

  it("picks up a ticket again after a crash", async () => {
    await step();
    const loop = await loadLoop();
    Object.values(loop.runs)[0]!.stage = "working";
    await saveLoop(loop);
    edit = async () => expect.fail("the work was already done");
    await step();
    expect(await stages()).toEqual(["review"]);
  });

  describe("suggestions when the queue is empty", () => {
    const gate = (name: string, passed: boolean, advisory?: boolean): GateResult => ({ name, passed, advisory, detail: "secret path /Users/someone" });
    const past = (id: string, gates: GateResult[]) =>
      saveState({
        version: 2,
        runId: id,
        ticket: { id, title: "t", body: "" },
        engine: "e",
        repos: [{ name: "ledger", repoRoot: repo, worktreeDir: "/w", branch: "b", baseBranch: "main" }],
        status: "pr_opened",
        messages: [],
        steps: 1,
        usage: { inputTokens: 0, outputTokens: 0 },
        fixAttempts: 0,
        gates,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "",
      });
    const pastRuns = async (names: string[], runs: number, failures: number) => {
      for (let i = 0; i < runs; i++) await past(`past-${i}`, names.map((n) => gate(n, i >= failures)));
    };
    const outcome = (i: number, state: "open" | "merged" | "closed", humanCommits: number) =>
      saveOutcomes(`past-${i}`, [{ repo: "ledger", prUrl: `https://github.com/acme/ledger/pull/${i}`, state, humanCommits, additions: 1, deletions: 0, checkedAt: "" }]);
    const ideas = async () => (await db()).issues.filter((i) => i.labels.some((l) => l.name === "agent-idea"));
    const idle = "no open issues labelled agent";
    const DAY = 24 * 60 * 60_000;

    beforeEach(() => update((d) => void (d.issues = [])));

    it("opens an issue with its evidence, once, and never works on it", async () => {
      await pastRuns(["check:test"], 5, 4);
      edit = async () => expect.fail("nobody queued this");
      expect((await step()).note).toContain("suggested https");
      expect((await step()).note).toBe(idle);
      const [idea, ...rest] = await ideas();
      expect(rest).toEqual([]);
      expect(idea!.labels).toEqual([label("agent-idea")]);
      expect(idea!.body).toContain("`check:test` failed at least once in 4 of the 5 runs");
      expect(idea!.body).not.toContain("/Users/someone");

      // Not again later, with other numbers, after it was closed.
      await update((d) => void (d.issues[0]!.state = "closed"));
      await pastRuns(["check:test"], 7, 6);
      skew += 30 * DAY;
      expect((await step()).note).toBe(idle);
      // Nor when only GitHub remembers it.
      await saveLoop({ failuresInARow: 0, runs: {} });
      expect((await step()).note).toBe(idle);
      expect(await ideas()).toHaveLength(1);
    });

    it("opens at most three in any seven days", async () => {
      await pastRuns(["a", "b", "c", "d"], 5, 4);
      for (let i = 0; i < 3; i++) {
        expect((await step()).did).toBe("worked"); // every step reads the saved file, as after a restart
        skew += DAY;
      }
      expect((await step()).note).toBe(idle);
      skew += 3.9 * DAY;
      expect((await step()).note).toBe(idle);
      expect(await ideas()).toHaveLength(3);
      skew += 0.2 * DAY; // the first one is now over seven days old
      expect((await step()).did).toBe("worked");
      expect(await ideas()).toHaveLength(4);
    });

    it.each([
      ["too few runs", 4, 4],
      ["too few failures", 5, 2],
      ["too small a share", 10, 3],
    ])("opens nothing on %s", async (_, runs, failures) => {
      await pastRuns(["check:test"], runs, failures);
      expect((await step()).note).toBe(idle);
      expect(await ideas()).toEqual([]);
    });

    it("suggests nothing while a ticket is queued", async () => {
      await pastRuns(["check:test"], 5, 5);
      await update((d) => void d.issues.push(issue(1)));
      expect((await step()).note).toContain("ledger-1: https");
      expect(await ideas()).toEqual([]);
    });

    it("tries again after GitHub failed, without a second record", async () => {
      await pastRuns(["check:test"], 5, 4);
      await update((d) => void (d.refuseIssue = true));
      await expect(step()).rejects.toThrow("no network");
      expect((await loadLoop()).suggestions).toMatchObject([{ key: "gate:check:test" }]);
      await update((d) => void (d.refuseIssue = false));
      expect((await step()).did).toBe("worked");
      expect((await loadLoop()).suggestions).toHaveLength(1);
    });

    it("builds a suggestion once a person adds the agent label", async () => {
      await pastRuns(["check:test"], 5, 4);
      await step();
      await update((d) => void d.issues[0]!.labels.push(label("agent")));
      expect((await step()).note).toContain("ledger-1: https");
      expect(await labels(1)).toEqual(["agent-idea", "agent-review"]);
    });

    it("counts failures that a fix attempt cleared", async () => {
      await pastRuns(["check:test"], 5, 0);
      for (let i = 0; i < 3; i++) await new Tracer(`past-${i}`).emit({ type: "gate", ...gate("check:test", false) });
      await step();
      expect((await ideas())[0]!.body).toContain("in 3 of the 5 runs");
    });

    it("suggests from advisory gates people overruled and PRs they edited", async () => {
      for (let i = 0; i < 6; i++) {
        await past(`past-${i}`, [gate("dependencies", false, true)]);
        await outcome(i, i < 4 ? "merged" : i === 4 ? "closed" : "open", 1);
      }
      await step();
      await step();
      const [idea, ...rest] = await ideas();
      expect(rest).toEqual([]); // four merged PRs are too few to say anything about edits
      expect(idea!.body).toContain("`dependencies` warned on 5 PRs that have been decided, and 4 of them were merged anyway");

      await outcome(5, "merged", 0);
      await step();
      const { body } = (await ideas())[1]!;
      expect(body).toContain("4 of 5 merged PRs had commits from people");
      expect(body).toContain("/pull/0");
      expect(body).not.toContain("/pull/5");
    });
  });

  it("refuses to start from a damaged state file", async () => {
    await writeFile(join(home, "loop.json"), "{");
    await expect(step()).rejects.toThrow();
  });
});

describe("what may merge without a person", () => {
  const diff = (file: string, body: string) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n${body}\n`;
  const state = (extra: object = {}) =>
    ({
      status: "pr_opened",
      ticket: { id: "T", title: "t", body: "", acceptanceCriteria: ["works"] },
      repos: [{ name: "a", commitSha: "h", pushedSha: "h" }],
      gates: [{ name: "red_green", passed: true, detail: "" }],
      review: { verdict: "approve", issues: [], criteria: [{ criterion: "works", met: true, evidence: "" }] },
      models: { authors: ["writer"], reviewer: "reviewer" },
      ...extra,
    }) as unknown as RunState;
  const pr = (d = diff("src/a.js", "+x"), extra: object = {}) => ({ diff: d, headSha: "h", changesRequested: false, ...extra });

  it("lets a small, tested, approved change through", () => {
    expect(reasonsToWait(state(), pr())).toEqual([]);
  });

  it.each([
    ["a failed advisory gate", state({ gates: [{ name: "red_green", passed: true, detail: "" }, { name: "dependencies", passed: false, advisory: true, detail: "new" }] }), pr()],
    ["no proof the test fails without the change", state({ gates: [] }), pr()],
    ["no approval", state({ review: { verdict: "request_changes", issues: [], criteria: [{ criterion: "works", met: true, evidence: "" }] } }), pr()],
    ["an unconfirmed criterion", state({ review: { verdict: "approve", issues: [] } }), pr()],
    ["no criteria at all", state({ ticket: { id: "T", title: "t", body: "" } }), pr()],
    ["an unknown model", state({ models: undefined }), pr()],
    ["an unknown earlier author", state({ models: { authors: ["unknown", "writer"], reviewer: "reviewer" } }), pr()],
    ["the reviewer having written part of it", state({ models: { authors: ["writer", "reviewer"], reviewer: "reviewer" } }), pr()],
    ["commits the checks have not seen", state(), pr(undefined, { headSha: "other" })],
    ["a person asking for changes", state(), pr(undefined, { changesRequested: true })],
    ["an unreadable diff", state(), pr("")],
    ["a large diff", state(), pr(diff("src/a.js", "+x\n".repeat(MAX_AUTO_MERGE_LINES + 1).trimEnd()))],
    ["a risky word in a comment", state(), pr(diff("src/a.js", "+// refund"))],
    ["a risky line removed", state(), pr(diff("src/a.js", "-checkPassword(x)"))],
    ["a file on the always-ask list", state(), pr(diff("src/review.ts", "+x"))],
  ])("waits for a person on %s", (_, s, p) => {
    expect(reasonsToWait(s, p, ["src/review.ts"])).toHaveLength(1);
  });

  it("counts only PRs a person decided toward the trial", () => {
    const run = (extra: Partial<LoopRun>): LoopRun => ({ repo: "/a", ticket: { id: "t", title: "", body: "" }, stage: "done", followUps: 0, decision: { merge: true, reasons: [], head: "" }, result: "merged", ...extra });
    const runs = { a: run({}), b: run({ result: "closed" }), c: run({ merging: { before: "", commits: 1 } }), d: run({ decision: undefined }), e: run({ repo: "/b" }), f: run({ result: "failed" }) };
    expect(trialLeft({ failuresInARow: 0, runs }, "/a")).toBe(TRIAL_PRS - 2);
  });

  it("reads working hours across midnight", () => {
    const at = (h: number) => new Date(2030, 0, 1, h);
    const night = { from: "22:00", to: "07:00" };
    expect([21, 22, 3, 7].map((h) => inHours(night, at(h)))).toEqual([false, true, true, false]);
    expect(() => inHours({ from: "10pm", to: "07:00" }, at(1))).toThrow("22:00");
  });
});
