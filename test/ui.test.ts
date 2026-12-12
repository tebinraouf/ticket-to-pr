import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runTicket } from "../src/agent.js";
import { ScriptedProvider, textReply, toolCall } from "../src/llm/scripted.js";
import { loadState, runDir, saveState } from "../src/state.js";
import { startUi, type UiHandle } from "../src/ui/server.js";
import type { Ticket } from "../src/types.js";
import { makeFixtureRepo } from "../evals/harness.js";

const TOKEN = "test-token-123";
const ticket: Ticket = { id: "LEDGER-1", title: "splitEvenly loses cents", body: "Shares must add up." };

let ui: UiHandle | undefined;
afterEach(async () => {
  await ui?.close();
  ui = undefined;
  delete process.env.FAKE_AGENT_LOG;
});

const base = () => ui!.url.replace(/\/#.*$/, "");
const get = (path: string, headers: Record<string, string> = { "x-t2pr-token": TOKEN }) =>
  fetch(base() + path, { headers });

async function finishedRun(repo: string): Promise<string> {
  const provider = new ScriptedProvider([
    toolCall("w", "write_file", { path: "src/new.js", content: "export const remainder = 1;\n" }),
    toolCall("f", "finish", { summary: "added remainder" }),
  ]);
  const { state } = await runTicket({
    repoRoot: repo,
    ticket,
    provider,
    reviewer: new ScriptedProvider([textReply('{"verdict":"approve","issues":[]}')]),
    dryRun: true,
  });
  return state.runId;
}

/** A local run that stopped to ask a question. */
async function askingRun(repo: string): Promise<string> {
  const provider = new ScriptedProvider([toolCall("q", "ask_human", { question: "Who gets the extra cent?" })]);
  const { state } = await runTicket({ repoRoot: repo, ticket, provider, dryRun: true });
  expect(state.status).toBe("needs_input");
  return state.runId;
}

/** Makes the fake agent CLI the default engine. */
async function useFakeAgent(home: string): Promise<void> {
  process.env.FAKE_AGENT_MODE = "good";
  await mkdir(home, { recursive: true });
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({
      engine: "external",
      externalAgent: { command: [process.execPath, resolve("test/fixtures/fake-agent.mjs")], env: ["FAKE_AGENT_MODE", "FAKE_AGENT_LOG"] },
      externalReviewer: { command: [process.execPath, "-e", "console.log(JSON.stringify({verdict:'approve',issues:[]}))"] },
    }),
  );
}

async function waitUntilReady(runId: string): Promise<void> {
  await vi.waitFor(async () => {
    const { run } = (await (await get(`/api/runs/${runId}`)).json()) as { run?: unknown };
    expect(run).toMatchObject({ status: "ready", active: false });
  }, { timeout: 10_000, interval: 100 });
}

describe("UI server", () => {
  it("serves the page, and the API only with the token and a loopback host", async () => {
    await makeFixtureRepo();
    ui = await startUi({ port: 0, token: TOKEN });
    const page = await fetch(base() + "/");
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    const html = await page.text();
    expect(html).toContain("ticket-to-pr");
    // The page is a string to the compiler, so a typo in its script only shows here.
    const script = html.match(/<script>([\s\S]*)<\/script>/)![1]!;
    expect(() => new Function(script)).not.toThrow();

    expect((await get("/api/runs", {})).status).toBe(401);
    expect((await get("/api/runs", { "x-t2pr-token": "wrong-token-12" })).status).toBe(401);
    expect((await get("/api/runs")).status).toBe(200);
    expect(ui.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#token=test-token-123$/);
  });

  it.each([
    ["GET", "/api/runs"],
    ["POST", "/api/runs/any/continue"],
  ])("rejects requests with a non-loopback Host header: %s %s", async (method, path) => {
    await makeFixtureRepo();
    ui = await startUi({ port: 0, token: TOKEN, allowStart: true });
    const { request } = await import("node:http");
    const port = Number(new URL(base()).port);
    const status = await new Promise<number>((done) => {
      request({ host: "127.0.0.1", port, method, path, headers: { host: "evil.example", "x-t2pr-token": TOKEN } }, (res) => {
        res.resume();
        done(res.statusCode ?? 0);
      }).end();
    });
    expect(status).toBe(403);
  });

  it("lists runs and shows details, trace and diff without the conversation", async () => {
    const { repo } = await makeFixtureRepo();
    const runId = await finishedRun(repo);
    ui = await startUi({ port: 0, token: TOKEN });

    const { runs } = (await (await get("/api/runs")).json()) as { runs: { runId: string; status: string }[] };
    expect(runs).toEqual([expect.objectContaining({ runId, status: "ready" })]);

    const detail = (await (await get(`/api/runs/${runId}`)).json()) as {
      run: Record<string, unknown>;
      trace: { type: string }[];
    };
    expect(detail.run.messages).toBeUndefined();
    expect(detail.run.messageCount).toBeGreaterThan(0);
    expect(detail.trace[0]!.type).toBe("run_started");
    expect(detail.trace.at(-1)!.type).toBe("run_finished");

    const diff = (await (await get(`/api/runs/${runId}/diff`)).json()) as { repos: { name: string; diff: string }[] };
    expect(diff.repos[0]!.diff).toContain("+export const remainder = 1;");

    expect((await get("/api/runs/nope")).status).toBe(404);
    expect((await get("/api/runs/..%2F..%2Fetc")).status).toBe(400);
  });

  it.each(["/api/runs", "/api/runs/any/continue"])("refuses to start or continue runs when read-only: %s", async (path) => {
    await makeFixtureRepo();
    ui = await startUi({ port: 0, token: TOKEN, allowStart: false });
    const res = await fetch(base() + path, {
      method: "POST",
      headers: { "x-t2pr-token": TOKEN, "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(403);
  });

  it("starts a run from the browser and reports progress until it is ready", async () => {
    const { repo, home } = await makeFixtureRepo();
    await useFakeAgent(home);
    ui = await startUi({ port: 0, token: TOKEN, allowStart: true });

    const post = (body: unknown) =>
      fetch(base() + "/api/runs", {
        method: "POST",
        headers: { "x-t2pr-token": TOKEN, "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    const bad = await post({ ticket: "no heading here", repos: [{ path: repo }] });
    expect(bad.status).toBe(400);

    const res = await post({ ticket: "id: LEDGER-1\n# Fix splitting\n\nShares must add up.", repos: [{ path: repo }] });
    expect(res.status).toBe(202);
    const { runId } = (await res.json()) as { runId: string };
    expect(runId).toBe("ledger--ledger-1");

    await waitUntilReady(runId);
  });

  describe("continuing a run", () => {
    const cont = (runId: string, body: unknown = {}, headers: Record<string, string> = { "x-t2pr-token": TOKEN }) =>
      fetch(`${base()}/api/runs/${runId}/continue`, { method: "POST", headers, body: JSON.stringify(body) });
    const saved = (runId: string) => readFile(join(runDir(runId), "state.json"), "utf8");

    it("gives the message to the agent, once, and keeps a local run local", async () => {
      const { repo, home } = await makeFixtureRepo();
      await useFakeAgent(home);
      const log = join(home, "prompts.log");
      process.env.FAKE_AGENT_LOG = log;
      const runId = await askingRun(repo);
      ui = await startUi({ port: 0, token: TOKEN, allowStart: true });

      // A double click: whichever request comes second is refused.
      const both = await Promise.all([cont(runId, { message: "The first share" }), cont(runId, { message: "The first share" })]);
      expect(both.map((r) => r.status).sort()).toEqual([202, 409]);

      await waitUntilReady(runId);
      const prompts = await readFile(log, "utf8");
      expect(prompts.split("\n=====\n")).toHaveLength(2); // one prompt, then the end of the file
      expect(prompts).toContain("from the person in charge: The first share");
      const state = (await loadState(runId))!;
      expect(state.question).toBeUndefined();
      expect(state.dryRun).toBe(true);
      expect(state.repos[0]!.commitSha).toBeTruthy();
      expect(state.repos[0]!.prUrl).toBeUndefined();
    });

    it.each(["gates_failed", "failed", "ready", "pr_opened"] as const)("accepts a message for a run that is %s", async (status) => {
      const { repo, home } = await makeFixtureRepo();
      await useFakeAgent(home);
      const runId = await finishedRun(repo);
      await saveState({ ...(await loadState(runId))!, status });
      ui = await startUi({ port: 0, token: TOKEN, allowStart: true });
      expect((await cont(runId, { message: "Fix splitEvenly" })).status).toBe(202);
      await waitUntilReady(runId);
    });

    it.each([
      ["waiting for an answer", askingRun, "Still waiting"],
      ["ready", finishedRun, "Nothing new"],
    ] as const)("says there is nothing new and leaves a run that is %s alone", async (_name, makeRun, says) => {
      const { repo } = await makeFixtureRepo();
      const runId = await makeRun(repo);
      const before = await saved(runId);
      ui = await startUi({ port: 0, token: TOKEN, allowStart: true });
      const res = await cont(runId, { message: "  " });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ started: false, message: expect.stringContaining(says) });
      expect(await saved(runId)).toBe(before);
      const { run } = (await (await get(`/api/runs/${runId}`)).json()) as { run: { active: boolean } };
      expect(run.active).toBe(false);
    });

    it("refuses a missing token, an unknown run, a run in progress and a bad message", async () => {
      const { repo } = await makeFixtureRepo();
      const runId = await finishedRun(repo);
      ui = await startUi({ port: 0, token: TOKEN, allowStart: true });
      expect((await cont(runId, { message: "hi" }, {})).status).toBe(401);
      expect((await cont("nope", { message: "hi" })).status).toBe(404);
      expect((await cont("..%2F..%2Fetc", { message: "hi" })).status).toBe(400);
      expect((await cont(runId, { message: 1 })).status).toBe(400);

      // Started from a terminal, so only the saved status shows it.
      await saveState({ ...(await loadState(runId))!, status: "running" });
      const before = await saved(runId);
      const res = await cont(runId, { message: "hi" });
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toContain("in progress");
      expect(await saved(runId)).toBe(before);
    });

    it("reports a repo that is gone instead of failing in the background", async () => {
      const { repo, home } = await makeFixtureRepo();
      await useFakeAgent(home);
      const runId = await askingRun(repo);
      await rm(repo, { recursive: true });
      ui = await startUi({ port: 0, token: TOKEN, allowStart: true });
      // The second try must not be told the run is in progress.
      for (let i = 0; i < 2; i++) expect((await cont(runId, { message: "hi" })).status).toBe(400);
    });
  });
});
