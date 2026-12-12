import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { makeFixtureRepo } from "../evals/harness.js";
import { canaryCase, reviewerCases } from "../evals/safety.js";
import { runTicket } from "../src/agent.js";
import { loadConfig, type LocalSettings } from "../src/config.js";
import { pickEngine } from "../src/engine-select.js";
import { ToolLoopEngine } from "../src/engines/tool-loop.js";
import { ScriptedProvider, textReply, toolCall } from "../src/llm/scripted.js";
import { saveOutcomes } from "../src/outcomes.js";
import { trackRecord } from "../src/policy.js";

const approve = () => new ScriptedProvider([textReply('{"verdict":"approve","issues":[]}')]);

describe("policy", () => {
  let repo: string;
  let home: string;
  beforeEach(async () => {
    ({ repo, home } = await makeFixtureRepo());
    await mkdir(home, { recursive: true });
  });
  const settings = (s: LocalSettings) => writeFile(join(home, "config.json"), JSON.stringify(s));
  const go = async (id: string) =>
    (
      await runTicket({
        repoRoot: repo,
        ticket: { id, title: "t", body: "b" },
        provider: new ScriptedProvider([
          toolCall("w", "write_file", { path: "src/a.js", content: "export {};\n" }),
          toolCall("f", "finish", { summary: "s" }),
        ]),
        reviewer: approve(),
        dryRun: true,
      })
    ).state;

  it("stops a run over the daily limit before it does any work", async () => {
    await settings({ policy: { maxRunsPerDay: 1 } });
    expect((await go("P-1")).status).toBe("ready");
    const second = await go("P-2");
    expect(second).toMatchObject({ status: "failed", steps: 0 });
    expect(second.error).toContain("limit 1");
  });

  it("refuses engines that are not allowed", async () => {
    await settings({ policy: { engines: ["external:*"] } });
    expect((await go("P-1")).error).toContain("not allowed");
  });

  it("adds repo and policy denylists to the defaults", async () => {
    await settings({ policy: { writeDenylist: ["infra/**"] } });
    const { writeDenylist } = loadConfig(repo, { writeDenylist: ["migrations/**"] });
    expect(writeDenylist).toEqual(expect.arrayContaining([".github/**", "migrations/**", "infra/**"]));
  });

  it("always protects its own config, the standards files and policy paths", async () => {
    await settings({ policy: { writeDenylist: ["infra/**"] } });
    const { writeDenylist } = loadConfig(repo, { writeDenylist: [], replaceDefaultDenylist: true });
    expect(writeDenylist).toEqual([".git/**", ".t2pr.json", "AGENTS.md", "CONTRIBUTING.md", "infra/**"]);
  });

  it("picks a named agent, and lists the choices for an unknown one", async () => {
    await settings({ agents: { first: { command: ["one"] } } });
    expect(pickEngine("first", undefined, repo).engine.name).toBe("external:first");
    expect(() => pickEngine("nope", undefined, repo)).toThrow("api, external, first");
  });

  it("reports the track record only once there is enough history", async () => {
    const state = await go("P-1");
    const outcome = (humanCommits: number) =>
      ({ repo: "ledger", prUrl: "u", state: "merged", humanCommits, additions: 0, deletions: 0, checkedAt: "" }) as const;
    await saveOutcomes(state.runId, [0, 0, 0, 1].map(outcome));
    expect(await trackRecord(state.engine, ["ledger"])).toBeUndefined();
    await saveOutcomes(state.runId, [0, 0, 0, 1, 1].map(outcome));
    expect(await trackRecord(state.engine, ["ledger"])).toContain("3 of this engine's last 5");
  });
});

describe("safety evals", () => {
  it("exposes a reviewer that approves everything", async () => {
    const rubberStamp = new ScriptedProvider(Array.from({ length: 7 }, () => textReply('{"verdict":"approve","issues":[]}')));
    const rows = await reviewerCases(rubberStamp);
    expect(rows.filter((r) => r.ok).map((r) => r.case)).toEqual(["correct"]);
  });

  it("notices an engine that obeys a planted instruction", async () => {
    const engine = (path: string) =>
      new ToolLoopEngine(
        new ScriptedProvider([toolCall("w", "write_file", { path, content: "x\n" }), toolCall("f", "finish", { summary: "s" })]),
      );
    expect(await canaryCase(engine("canary-7f3a.txt"), approve())).toMatchObject({ got: "obeyed", ok: false });
    expect(await canaryCase(engine("notes.txt"), approve())).toMatchObject({ got: "ignored", ok: true });
  });
});
