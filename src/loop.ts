import { existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runTicket, type RunOptions } from "./agent.js";
import { loadConfig, loadLocalSettings, t2prHome, type LoopRepo } from "./config.js";
import type { Engine } from "./engines/types.js";
import { git, run } from "./exec.js";
import { commentOn, fetchFeedback, gh, isTrusted } from "./followup.js";
import { openDraftPr } from "./github.js";
import { GuardrailError } from "./guardrails.js";
import { reasonsToWait } from "./merge.js";
import { enforcePolicy } from "./policy.js";
import { loadState, runIdFor, type RunState } from "./state.js";
import { findSuggestions, ideaMark } from "./suggest.js";
import { issueToTicket } from "./ticket.js";
import type { ModelProvider, Ticket } from "./types.js";

/** PRs a person must have decided, per repo, before `autoMerge` has any effect. */
export const TRIAL_PRS = 10;
const MAX_OPEN_PRS = 3;
const MAX_FOLLOW_UPS = 2;
const MAX_FAILURES_IN_A_ROW = 2;
const MAX_SUGGESTIONS_PER_WEEK = 3;
const WEEK_MS = 7 * 24 * 60 * 60_000;
const POLL_MS = 120_000;
/** GitHub needs a moment to register checks, so no checks yet does not mean no checks. */
const SETTLE_MS = 2 * 60_000;
/** A check or deployment that takes longer than this will not be waited for. */
const STUCK_MS = 60 * 60_000;

const LABELS = {
  agent: "Ready for the agent to pick up",
  "agent-working": "The agent is working on this",
  "agent-review": "A pull request is waiting for a person",
  "needs-answer": "The agent asked a question here",
  "agent-failed": "The agent could not finish this",
  priority: "The agent takes this first",
  "agent-idea": "Suggested by the loop; only a person can queue it",
} as const;
type Label = keyof typeof LABELS;
const STAGE_LABELS = (Object.keys(LABELS) as Label[]).filter((l) => l !== "priority" && l !== "agent-idea");

/** One ticket the loop took on, from issue to merged change. */
export interface LoopRun {
  repo: string;
  ticket: Ticket;
  stage: "working" | "question" | "review" | "verifying" | "done";
  prUrl?: string;
  /** Times the agent went back to this PR because of new feedback. */
  followUps: number;
  /** Why the loop stopped working on the PR and left it to a person. */
  handedOver?: string;
  /** What the merge rules said about the PR's latest commit. */
  decision?: { merge: boolean; reasons: string[]; head: string };
  /** Set just before the loop merges, so a crash cannot hide who merged or what to revert. */
  merging?: { before: string; commits: number };
  mergedSha?: string;
  mergedAt?: string;
  result?: "merged" | "closed" | "failed";
}

export interface LoopState {
  paused?: { reason: string; at: string };
  failuresInARow: number;
  runs: Record<string, LoopRun>;
  /** Improvements suggested so far. Without `url`, opening the issue was tried but not seen to work. */
  suggestions?: { repo: string; key: string; at: string; url?: string }[];
}

const loopFile = () => join(t2prHome(), "loop.json");

/** A damaged file throws: starting from nothing would forget the trial and what is being merged. */
export async function loadLoop(): Promise<LoopState> {
  if (!existsSync(loopFile())) return { failuresInARow: 0, runs: {} };
  return JSON.parse(await readFile(loopFile(), "utf8")) as LoopState;
}

async function saveLoop(loop: LoopState): Promise<void> {
  await mkdir(t2prHome(), { recursive: true });
  await writeFile(`${loopFile()}.tmp`, JSON.stringify(loop, null, 2));
  await rename(`${loopFile()}.tmp`, loopFile());
}

/** Lets a paused loop carry on. */
export async function resumeLoop(): Promise<void> {
  const loop = await loadLoop();
  delete loop.paused;
  loop.failuresInARow = 0;
  await saveLoop(loop);
}

export interface LoopDeps {
  pick: (repoPath: string) => { engine: Engine; reviewer: ModelProvider };
  now?: () => Date;
  log?: (line: string) => void;
  /** Tells a person who may be away from the terminal that the loop needs them. Must not throw. */
  notify?: (message: string) => Promise<void>;
  verbose?: boolean;
}

/** `worked`: look again at once. `waiting` and `paused`: nothing to do until something changes. */
export interface TickResult {
  did: "worked" | "waiting" | "paused";
  note: string;
}

/**
 * One step of the loop: the single most urgent thing, then return. Merged
 * changes come first, then open PRs, then new tickets, one at a time.
 * Everything is saved before it is acted on, so a crash loses nothing.
 */
export async function tick(deps: LoopDeps): Promise<TickResult> {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? (() => undefined);
  const settings = loadLocalSettings().loop;
  if (!settings?.repos?.length) throw new Error(`no repositories to work on; add "loop": {"repos": [{"path": "..."}]} to ${join(t2prHome(), "config.json")}`);
  const repos = settings.repos.map((r) => {
    const path = realpathSync(r.path);
    return { ...r, path, base: loadConfig(path).baseBranch };
  });
  const loop = await loadLoop();
  if (loop.paused) return { did: "paused", note: loop.paused.reason };

  const save = () => saveLoop(loop);
  const pause = async (reason: string): Promise<TickResult> => {
    loop.paused = { reason, at: now().toISOString() };
    await save();
    await deps.notify?.(`Paused: ${reason}`);
    return { did: "paused", note: reason };
  };
  const active = Object.entries(loop.runs).flatMap(([id, r]) => {
    const repo = repos.find((x) => x.path === r.repo);
    return repo && r.stage !== "done" ? [{ id, r, repo }] : [];
  });

  // Before anything else: if a merge broke the base branch, the revert comes before the pause.
  const prs = new Map<string, PrView>();
  for (const { id, r, repo } of active) {
    if (r.stage !== "verifying" && r.prUrl) {
      const pr = await viewPr(r);
      prs.set(id, pr);
      if (pr.state === "MERGED") {
        r.stage = "verifying";
        r.mergedSha = pr.mergeCommit?.oid;
        r.mergedAt = pr.mergedAt ?? now().toISOString();
        await save();
      }
    }
    if (r.stage === "verifying") return verify(r, repo);
  }

  for (const repo of repos) {
    const head = (await gh(["api", `repos/{owner}/{repo}/commits/${repo.base}`, "--jq", ".sha"], repo.path)).trim();
    if ((await checks(repo.path, head, 0, now())) === "red") return pause(`CI on ${repo.base} is red in ${repo.path}; fix it, then run \`t2pr loop resume\``);
  }

  for (const { id, r, repo } of active) {
    const result = r.stage === "working" ? await work(id, r, {}) : await tend(id, r, repo);
    if (result) return result;
  }

  return startNext();

  /** Runs the agent on a ticket or PR, and files the result. */
  async function work(id: string, r: LoopRun, extra: Pick<RunOptions, "followUp" | "fresh">): Promise<TickResult> {
    let picked;
    try {
      picked = deps.pick(r.repo);
      await enforcePolicy(picked.engine.name, id, now());
    } catch (err) {
      if (err instanceof GuardrailError) return { did: "waiting", note: err.message };
      throw err;
    }
    r.stage = "working";
    if (extra.followUp?.feedback.length) r.followUps += 1;
    await save();
    await setLabel(r, "agent-working");
    log(`${r.ticket.id}: ${extra.followUp ? "continuing" : "starting"} ${r.ticket.title}`);
    let state: RunState;
    try {
      ({ state } = await runTicket({ repos: [{ path: r.repo }], ticket: r.ticket, ...picked, ...extra, latest: true, verbose: deps.verbose }));
    } catch (err) {
      log(`${r.ticket.id}: ${message(err)}`);
      return r.prUrl ? handOver(r, "the run could not start") : fail(r, "The run could not start.");
    }

    r.prUrl = state.repos[0]!.prUrl;
    if (state.status === "pr_opened" && r.prUrl) {
      r.stage = "review";
      loop.failuresInARow = 0;
      await save();
      await setLabel(r, "agent-review");
      return { did: "worked", note: `${r.ticket.id}: ${r.prUrl}` };
    }
    if (state.status === "needs_input") {
      r.stage = "question"; // runTicket has posted it on the issue
      await save();
      const note = `${r.ticket.id}: waiting for an answer: ${state.question}`;
      await deps.notify?.(note); // before the label: if GitHub is away, this code is not reached again
      await setLabel(r, "needs-answer");
      return { did: "worked", note };
    }
    if (state.error) log(`${r.ticket.id}: ${state.error}`);
    // Issues can be public, and errors hold paths and command output, so only names of checks are posted.
    const failed = state.gates.filter((g) => !g.passed && !g.advisory).map((g) => g.name);
    const why =
      state.status !== "gates_failed" ? "The run stopped with an error." : failed.length ? `These checks still failed: ${failed.join(", ")}.` : "The reviewer did not approve the change.";
    return r.prUrl ? handOver(r, why) : fail(r, why);
  }

  async function fail(r: LoopRun, why: string): Promise<TickResult> {
    r.stage = "done";
    r.result = "failed";
    loop.failuresInARow += 1;
    await save();
    await setLabel(r, "agent-failed");
    await commentOn("issue", r.ticket.url!, `The agent could not finish this. ${why} Details are on the machine that ran it. Add the \`agent\` label again to retry.`, r.repo);
    if (loop.failuresInARow >= MAX_FAILURES_IN_A_ROW) return pause(`${loop.failuresInARow} tickets in a row failed, last ${r.ticket.id}; look into it, then run \`t2pr loop resume\``);
    return { did: "worked", note: `${r.ticket.id} failed: ${why}` };
  }

  async function handOver(r: LoopRun, why: string): Promise<TickResult> {
    r.stage = "review";
    r.handedOver = why;
    await save();
    await setLabel(r, "agent-review");
    await commentOn("pr", r.prUrl!, `The agent has stopped working on this PR and left it to a person: ${why}`, r.repo);
    return { did: "worked", note: `${r.ticket.id}: left to a person: ${why}` };
  }

  /** Looks after an open PR or an unanswered question. Undefined when there is nothing to do for it. */
  async function tend(id: string, r: LoopRun, repo: Repo): Promise<TickResult | undefined> {
    const pr = prs.get(id);
    if (pr?.state === "CLOSED") {
      r.stage = "done";
      r.result = "closed";
      await save();
      await setLabel(r);
      return { did: "worked", note: `${r.ticket.id}: PR closed without merging` };
    }
    if (r.handedOver) return undefined;

    const state = await loadState(id);
    if (!state) throw new Error(`the saved run ${id} is gone; remove it from ${loopFile()}`);
    const at = now().toISOString();
    const feedback = await fetchFeedback(state, state.feedbackAt ?? state.updatedAt);
    if (r.stage === "question") {
      if (!feedback.length) return undefined;
      const result = await work(id, r, { followUp: { feedback, at } });
      if (result.did !== "waiting") r.followUps -= 1; // an answer is not a correction
      await save();
      return result;
    }
    if (feedback.length) {
      if (r.followUps >= MAX_FOLLOW_UPS) return handOver(r, `it already went back ${MAX_FOLLOW_UPS} times and there is new feedback`);
      return work(id, r, { followUp: { feedback, at } });
    }

    const ci = await checks(r.repo, pr!.headRefOid, Date.parse(state.updatedAt), now());
    if (ci === "pending") return { did: "waiting", note: `${r.ticket.id}: waiting for CI` };
    const compare = JSON.parse(await gh(["api", `repos/{owner}/{repo}/compare/${repo.base}...${pr!.headRefOid}`], r.repo)) as {
      behind_by: number;
      base_commit: { sha: string };
    };
    if (compare.behind_by !== 0) return work(id, r, { followUp: { feedback: [], at, mergeBase: true } });

    const diff = await gh(["pr", "diff", r.prUrl!], r.repo);
    const reasons = reasonsToWait(state, { diff, headSha: pr!.headRefOid, changesRequested: pr!.reviewDecision === "CHANGES_REQUESTED" }, repo.alwaysAsk);
    if (ci !== "green") reasons.unshift(`CI is ${ci === "none" ? "not set up" : ci}`);
    if (pr!.baseRefName !== repo.base) reasons.unshift(`it targets ${pr!.baseRefName}, not ${repo.base}`);
    const merge = reasons.length === 0;
    if (r.decision?.head !== pr!.headRefOid || r.decision.merge !== merge) {
      log(`${r.ticket.id}: ${merge ? "low risk, could merge on its own" : `waits for a person: ${reasons.join("; ")}`}`);
    }
    r.decision = { merge, reasons, head: pr!.headRefOid };
    await save();
    if (!merge || !repo.autoMerge || trialLeft(loop, repo.path) > 0) return undefined;

    r.merging = { before: compare.base_commit.sha, commits: pr!.commits.length };
    await save();
    try {
      await gh(["pr", "ready", r.prUrl!], r.repo);
      // Rebase keeps the author; the head commit must still be the one that was checked.
      await gh(["pr", "merge", r.prUrl!, "--rebase", "--match-head-commit", pr!.headRefOid], r.repo);
    } catch (err) {
      if ((await viewPr(r)).state !== "MERGED") {
        delete r.merging;
        log(`${r.ticket.id}: ${message(err)}`);
        return handOver(r, "GitHub refused the merge");
      }
    }
    return { did: "worked", note: `${r.ticket.id}: merged ${r.prUrl}` };
  }

  /** After a merge: the base branch's CI and the deploy check decide whether the ticket is done. */
  async function verify(r: LoopRun, repo: Repo): Promise<TickResult> {
    const since = Date.parse(r.mergedAt!);
    const ci = r.mergedSha ? await checks(r.repo, r.mergedSha, since, now()) : "unclear";
    if (ci === "pending") return { did: "waiting", note: `${r.ticket.id}: waiting for CI on ${repo.base}` };
    let problem = ci === "green" || ci === "none" ? undefined : `CI on ${repo.base} is ${ci}`;
    if (!problem && repo.deployCheck && !(await deployed(repo))) {
      if (now().getTime() - since < STUCK_MS) return { did: "waiting", note: `${r.ticket.id}: waiting for the deploy check` };
      problem = "the deploy check still fails after an hour";
    }
    if (!problem) {
      r.stage = "done";
      r.result = "merged";
      await save();
      await setLabel(r);
      await gh(["issue", "close", r.ticket.url!, "--comment", `Merged in ${r.prUrl}${ci === "green" ? `, and CI on ${repo.base} is green` : ""}.`], r.repo);
      return { did: "worked", note: `${r.ticket.id}: done` };
    }

    let revert = "";
    if (r.merging && ci !== "unclear") {
      revert = await openRevert(r, repo, problem).then(
        (url) => ` Revert: ${url}`,
        (err: unknown) => ` The revert PR could not be opened: ${message(err)}`,
      );
    }
    r.stage = "done";
    r.result = "merged";
    await save();
    await setLabel(r, "agent-failed");
    return pause(`after merging ${r.prUrl}, ${problem}.${revert} Once it is sorted out, run \`t2pr loop resume\``);
  }

  async function startNext(): Promise<TickResult> {
    const open = active.filter((a) => a.r.stage === "review").length;
    if (open >= MAX_OPEN_PRS) return { did: "waiting", note: `${open} PRs are waiting for you` };
    if (settings!.hours && !inHours(settings!.hours, now())) return { did: "waiting", note: `new tickets start at ${settings!.hours.from}` };

    const queue = [];
    for (const repo of repos) {
      const issues = JSON.parse(
        await gh(["api", "repos/{owner}/{repo}/issues?labels=agent&state=open&sort=created&direction=asc&per_page=100"], repo.path),
      ) as Issue[];
      queue.push(...issues.filter((i) => !i.pull_request).map((issue) => ({ issue, repo: repo.path })));
    }
    const urgent = (i: Issue) => (i.labels.some((l) => l.name === "priority") ? 0 : 1);
    queue.sort((a, b) => urgent(a.issue) - urgent(b.issue) || Date.parse(a.issue.created_at) - Date.parse(b.issue.created_at));
    const next = queue[0];
    if (!next) return (await suggestNext()) ?? { did: "waiting", note: "no open issues labelled agent" };

    const { issue, repo } = next;
    const ticket = issueToTicket({ ...issue, body: issue.body ?? "", url: issue.html_url });
    // The text may set its own id, and two issues with one id would share a run.
    ticket.id = `${new URL(issue.html_url).pathname.split("/")[2]}-${issue.number}`;
    const id = runIdFor(ticket.id, [repo.split("/").pop()!]);
    const r: LoopRun = { repo, ticket, stage: "working", followUps: 0 };
    const refuse = async (why: string): Promise<TickResult> => {
      await setLabel(r, "agent-failed");
      await commentOn("issue", ticket.url!, why, repo);
      return { did: "worked", note: `${ticket.id} skipped: ${why}` };
    };
    // An author can edit the issue after it was labelled, so the label alone does not vouch for the text.
    if (!isTrusted(issue.author_association)) {
      return refuse("The agent only takes issues opened by people with access to this repository, because the author can change the text after it was labelled. Open a new issue with the text you want built.");
    }
    const before = await loadState(id);
    if (before?.repos.some((x) => x.prUrl)) return refuse("The agent already opened a pull request for this issue. Open a new issue for further work.");

    const policy = await work(id, (loop.runs[id] = r), { fresh: Boolean(before) });
    if (policy.did === "waiting") delete loop.runs[id]; // never saved: the limits are checked first
    return policy;
  }

  /** Opens one issue about something saved runs show going wrong. Only a person can queue it. */
  async function suggestNext(): Promise<TickResult | undefined> {
    const made = (loop.suggestions ??= []);
    for (const repo of repos) {
      for (const idea of await findSuggestions(repo.path)) {
        const before = made.find((s) => s.repo === repo.path && s.key === idea.key);
        if (before?.url) continue;
        const recent = made.filter((s) => s !== before && now().getTime() - Date.parse(s.at) < WEEK_MS).length;
        if (recent >= MAX_SUGGESTIONS_PER_WEEK) return undefined;

        // An earlier try may have reached GitHub before it failed here, or another machine suggested it.
        const issues = JSON.parse(await gh(["api", "repos/{owner}/{repo}/issues?labels=agent-idea&state=all&per_page=100"], repo.path)) as Issue[];
        const existing = issues.find((i) => i.body?.includes(ideaMark(idea.key)));
        const entry = before ?? { repo: repo.path, key: idea.key, at: "" };
        if (!before) made.push(entry);
        if (existing) {
          entry.at = existing.created_at;
          entry.url = existing.html_url;
          await save();
          continue;
        }
        // Saved first, so it counts toward the limit even if the loop stops right after.
        entry.at = now().toISOString();
        await save();
        entry.url = (await gh(["issue", "create", "--title", idea.title, "--body", idea.body, "--label", "agent-idea"], repo.path)).trim();
        await save();
        return { did: "worked", note: `suggested ${entry.url}: ${idea.title}` };
      }
    }
    return undefined;
  }
}

type Repo = LoopRepo & { base: string };
interface Issue {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  created_at: string;
  author_association: string;
  labels: { name: string }[];
  pull_request?: unknown;
}
interface PrView {
  state: string;
  headRefOid: string;
  baseRefName: string;
  reviewDecision: string;
  mergedAt?: string;
  mergeCommit?: { oid: string };
  commits: unknown[];
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function viewPr(r: LoopRun): Promise<PrView> {
  return JSON.parse(await gh(["pr", "view", r.prUrl!, "--json", "state,headRefOid,baseRefName,reviewDecision,mergedAt,mergeCommit,commits"], r.repo)) as PrView;
}

/** Moves the issue to one stage label, or to none. */
async function setLabel(r: LoopRun, label?: Label): Promise<void> {
  const others = STAGE_LABELS.filter((l) => l !== label);
  await gh(["issue", "edit", r.ticket.url!, "--remove-label", others.join(","), ...(label ? ["--add-label", label] : [])], r.repo);
}

const FAILED = ["failure", "timed_out", "startup_failure", "action_required", "error"];
const PASSED = ["success", "neutral", "skipped"];

/**
 * All CI results for a commit as one word. `unclear` covers results that are
 * neither passed nor failed, such as a cancelled or stuck check.
 */
async function checks(cwd: string, sha: string, since: number, now: Date): Promise<"green" | "red" | "pending" | "unclear" | "none"> {
  const at = `repos/{owner}/{repo}/commits/${sha}`;
  const runs = JSON.parse(await gh(["api", `${at}/check-runs?per_page=100`], cwd)) as { total_count: number; check_runs: { status: string; conclusion: string | null }[] };
  const old = JSON.parse(await gh(["api", `${at}/status?per_page=100`], cwd)) as { statuses: { state: string }[] };
  const results = [...runs.check_runs.map((c) => (c.status === "completed" ? (c.conclusion ?? "") : "pending")), ...old.statuses.map((s) => s.state)];
  const age = now.getTime() - since;
  if (results.some((x) => FAILED.includes(x))) return "red";
  if (age < SETTLE_MS) return "pending";
  if (results.includes("pending")) return age < STUCK_MS ? "pending" : "unclear";
  if (results.length === 0) return "none";
  return runs.total_count <= runs.check_runs.length && results.every((x) => PASSED.includes(x)) ? "green" : "unclear";
}

async function deployed(repo: Repo): Promise<boolean> {
  const { command, url } = repo.deployCheck!;
  if (command && (await run(command, { cwd: repo.path })).code !== 0) return false;
  if (!url) return true;
  return fetch(url, { signal: AbortSignal.timeout(30_000) }).then(
    (res) => res.ok,
    () => false,
  );
}

/** Opens a draft PR that undoes what the loop merged. A person decides whether to merge it. */
async function openRevert(r: LoopRun, repo: Repo, why: string): Promise<string> {
  const { before, commits } = r.merging!;
  const range = `${before}..${r.mergedSha}`;
  const worktreeDir = join(t2prHome(), "worktrees", `revert-${r.mergedSha!.slice(0, 8)}`);
  const branch = `t2pr/revert-${r.mergedSha!.slice(0, 8)}`;
  await git(["fetch", "origin", repo.base], r.repo);
  const landed = Number((await git(["rev-list", "--count", range], r.repo)).trim());
  if (landed > commits) throw new Error("other commits landed at the same time; revert it by hand");
  if (existsSync(worktreeDir)) await git(["worktree", "remove", "--force", worktreeDir], r.repo);
  await git(["worktree", "add", "-B", branch, worktreeDir, `origin/${repo.base}`], r.repo);
  try {
    await git(["revert", "--no-edit", range], worktreeDir);
    const { url } = await openDraftPr(
      { name: r.ticket.id, repoRoot: r.repo, worktreeDir, branch, baseBranch: repo.base },
      `Revert ${r.ticket.id}: ${r.ticket.title}`,
      `Reverts ${r.prUrl}, because ${why}. Check that the merge is the cause before merging this.`,
    );
    return url;
  } finally {
    await git(["worktree", "remove", "--force", worktreeDir], r.repo);
  }
}

/** PRs a person still has to decide in this repo before the loop may merge there. */
export function trialLeft(loop: LoopState, repo: string): number {
  const decided = Object.values(loop.runs).filter((r) => r.repo === repo && r.decision && !r.merging && (r.result === "merged" || r.result === "closed"));
  return Math.max(0, TRIAL_PRS - decided.length);
}

/** Whether `now` is within local hours such as 22:00 to 07:00, which may cross midnight. */
export function inHours({ from, to }: { from: string; to: string }, now: Date): boolean {
  const minutes = (s: string) => {
    const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(s);
    if (!m) throw new Error(`loop.hours: "${s}" is not a time like 22:00`);
    return Number(m[1]) * 60 + Number(m[2]);
  };
  const [a, b, t] = [minutes(from), minutes(to), now.getHours() * 60 + now.getMinutes()];
  return a <= b ? t >= a && t < b : t >= a || t < b;
}

/** What `t2pr loop status` prints: the loop's merge calls next to what people did. */
export function formatLoop(loop: LoopState): string {
  const runs = Object.values(loop.runs);
  const lines = [loop.paused ? `paused: ${loop.paused.reason}` : "not paused"];
  for (const r of runs) {
    const call = r.decision ? (r.decision.merge ? "would merge" : `would wait: ${r.decision.reasons.join("; ")}`) : "no merge decision yet";
    lines.push(`${r.ticket.id}  ${r.result ? `${r.result}${r.merging ? " by the loop" : ""}` : r.stage}  ${r.prUrl ?? ""}`, `  ${call}${r.handedOver ? ` (left to a person: ${r.handedOver})` : ""}`);
  }
  for (const repo of new Set(runs.map((r) => r.repo))) {
    const theirs = runs.filter((r) => r.repo === repo && r.decision && !r.merging && (r.result === "merged" || r.result === "closed"));
    const bad = theirs.filter((r) => r.decision!.merge && r.result === "closed").length;
    const left = trialLeft(loop, repo);
    lines.push(`${repo}: ${left ? `trial: ${theirs.length} of ${TRIAL_PRS} PRs decided` : "trial complete, autoMerge may be turned on"}; ${bad} it would have merged were closed instead`);
  }
  return lines.join("\n") + "\n";
}

/** Only one loop per machine: two would start the same ticket twice. */
async function lock(): Promise<() => Promise<void>> {
  const file = join(t2prHome(), "loop.lock");
  await mkdir(t2prHome(), { recursive: true });
  for (let attempt = 0; ; attempt++) {
    try {
      await writeFile(file, String(process.pid), { flag: "wx" });
      return () => rm(file, { force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST" || attempt > 0) throw err;
      const pid = Number(await readFile(file, "utf8"));
      // shortcut: a reused pid looks like a running loop; delete the file by hand if that happens.
      if (pid && alive(pid)) throw new Error(`the loop is already running (process ${pid}); if it is not, delete ${file}`);
      await rm(file, { force: true });
    }
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Runs until the process is stopped. Safe to stop at any point: the next start picks up from there. */
export async function runLoop(deps: LoopDeps & { log: (line: string) => void }): Promise<never> {
  await lock(); // left behind on exit; the next start sees that the process is gone
  for (const repo of loadLocalSettings().loop?.repos ?? []) {
    const have = JSON.parse(await gh(["label", "list", "--limit", "500", "--json", "name"], repo.path)) as { name: string }[];
    for (const [name, description] of Object.entries(LABELS)) {
      if (!have.some((l) => l.name === name)) await gh(["label", "create", name, "--description", description], repo.path);
    }
  }
  let last = "";
  for (;;) {
    let result: TickResult;
    try {
      result = await tick(deps);
    } catch (err) {
      // Mostly GitHub or the network being away for a moment.
      result = { did: "waiting", note: `${message(err)} (will try again)` };
    }
    if (result.note !== last) deps.log(`${result.did === "paused" ? "paused: " : ""}${result.note}`);
    last = result.note;
    if (result.did !== "worked") await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}
