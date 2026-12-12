import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { doctor, formatDoctor, type Finding } from "../src/doctor.js";
import { makeFixtureRepo } from "../evals/harness.js";

const QUICK = { commands: { ok: ["node", "-e", ""] }, requiredChecks: ["ok"] };

describe("doctor", () => {
  let repo: string;
  const configure = (config: object) => writeFile(join(repo, ".t2pr.json"), JSON.stringify(config));
  const find = (findings: Finding[], check: string) => findings.find((f) => f.check === check)!;

  beforeEach(async () => {
    ({ repo } = await makeFixtureRepo());
  });

  it("passes a healthy fixture, apart from the missing remote", async () => {
    const findings = await doctor(repo);
    expect(findings.filter((f) => !f.ok).map((f) => f.check)).toEqual(["origin remote"]);
    expect(find(findings, "origin remote").fix).toMatch(/--dry-run/);
    expect(find(findings, "check:test").detail).toMatch(/passed in [\d.]+s/);
    expect(findings.filter((f) => f.ok).every((f) => f.fix === undefined)).toBe(true);
  });

  it("flags a required check that names a missing command", async () => {
    await configure({ commands: { test: ["node", "--test"], blank: [] }, requiredChecks: ["lint"] });
    const commands = find(await doctor(repo), "commands");
    expect(commands.ok).toBe(false);
    expect(commands.detail).toContain("lint");
    expect(commands.detail).toContain("blank");
    expect(commands.fix).toBeTruthy();
  });

  it("flags a failing check with its exit code", async () => {
    await configure({ commands: { test: ["node", "-e", "process.exit(3)"] }, requiredChecks: ["test"] });
    const check = find(await doctor(repo), "check:test");
    expect(check.ok).toBe(false);
    expect(check.detail).toContain("exit 3");
  });

  it("flags a denylist that drops .env", async () => {
    await configure({ ...QUICK, writeDenylist: ["infra/**"], replaceDefaultDenylist: true });
    const denylist = find(await doctor(repo), "write denylist");
    expect(denylist.ok).toBe(false);
    expect(denylist.detail).toContain(".env");
    expect(denylist.detail).not.toContain(".git/config"); // always protected
  });

  it("reports a config that does not parse instead of throwing", async () => {
    await writeFile(join(repo, ".t2pr.json"), "{ nope");
    const findings = await doctor(repo);
    expect(find(findings, "config file").ok).toBe(false);
    expect(find(findings, "commands").ok).toBe(false);
  });

  it("formats one line per finding and a summary", () => {
    const out = formatDoctor([
      { check: "a", ok: true, detail: "fine" },
      { check: "b", ok: false, detail: "broken", fix: "Mend it." },
    ]);
    expect(out).toBe("✓ a: fine\n✗ b: broken\n    fix: Mend it.\n1 of 2 checks passed\n");
  });
});
