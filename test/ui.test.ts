import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runTicket } from "../src/agent.js";
import { ScriptedProvider, textReply, toolCall } from "../src/llm/scripted.js";
import { startUi, type UiHandle } from "../src/ui/server.js";
import type { Ticket } from "../src/types.js";
import { makeFixtureRepo } from "../evals/harness.js";

const TOKEN = "test-token-123";
const ticket: Ticket = { id: "LEDGER-1", title: "splitEvenly loses cents", body: "Shares must add up." };

let ui: UiHandle | undefined;
afterEach(async () => {
  await ui?.close();
  ui = undefined;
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

  it("rejects requests with a non-loopback Host header", async () => {
    await makeFixtureRepo();
    ui = await startUi({ port: 0, token: TOKEN });
    const { request } = await import("node:http");
    const port = Number(new URL(base()).port);
    const status = await new Promise<number>((done) => {
      request({ host: "127.0.0.1", port, path: "/api/runs", headers: { host: "evil.example", "x-t2pr-token": TOKEN } }, (res) => {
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

  it("refuses to start runs when read-only", async () => {
    await makeFixtureRepo();
    ui = await startUi({ port: 0, token: TOKEN, allowStart: false });
    const res = await fetch(base() + "/api/runs", {
      method: "POST",
      headers: { "x-t2pr-token": TOKEN, "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(403);
  });

  it("starts a run from the browser and reports progress until it is ready", async () => {
    const { repo, home } = await makeFixtureRepo();
    process.env.FAKE_AGENT_MODE = "good";
    await mkdir(home, { recursive: true });
    await writeFile(
      join(home, "config.json"),
      JSON.stringify({
        engine: "external",
        externalAgent: { command: [process.execPath, resolve("test/fixtures/fake-agent.mjs")], env: ["FAKE_AGENT_MODE"] },
        externalReviewer: { command: [process.execPath, "-e", "console.log(JSON.stringify({verdict:'approve',issues:[]}))"] },
      }),
    );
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

    let status = "";
    for (let i = 0; i < 100 && status !== "ready"; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const r = await get(`/api/runs/${runId}`);
      if (r.status === 200) status = ((await r.json()) as { run: { status: string } }).run.status;
      if (status === "failed") break;
    }
    expect(status).toBe("ready");
  });
});
