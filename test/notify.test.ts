import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { notify } from "../src/notify.js";

describe("notify", () => {
  let bin: string;
  const oldPath = process.env.PATH;
  /** Puts a stand-in osascript on the PATH that records its arguments. */
  const fakeOsascript = async (exitCode = 0) => {
    await writeFile(
      join(bin, "osascript"),
      `#!/usr/bin/env node\nrequire("fs").writeFileSync(require("path").join(__dirname, "argv.json"), JSON.stringify(process.argv.slice(2)));\nprocess.exit(${exitCode});\n`,
    );
    await chmod(join(bin, "osascript"), 0o755);
  };
  const argv = async () => JSON.parse(await readFile(join(bin, "argv.json"), "utf8")) as string[];

  beforeEach(async () => {
    bin = await mkdtemp(join(tmpdir(), "t2pr-notify-"));
    await writeFile(join(bin, "package.json"), '{"type":"commonjs"}');
    process.env.PATH = `${bin}:${oldPath}`;
  });
  afterEach(async () => {
    process.env.PATH = oldPath;
    await rm(bin, { recursive: true, force: true });
  });

  it.each([`it's "done" \\" & (do shell script "id") & "`, '-e do shell script "id"', "two\nend run\nlines"])("passes %j as plain text", async (message) => {
    await fakeOsascript();
    await notify("harmless", "darwin");
    const harmless = await argv();
    await notify(message, "darwin");
    // Only the last argument differs, so nothing from the message reaches the script.
    expect(await argv()).toEqual([...harmless.slice(0, -1), message]);
    expect(harmless.slice(-2)).toEqual(["ticket-to-pr", "harmless"]);
  });

  it("does nothing on other systems", async () => {
    await fakeOsascript();
    await notify("hello", "linux");
    expect(existsSync(join(bin, "argv.json"))).toBe(false);
  });

  it("carries on when osascript fails, is missing or cannot take the message", async () => {
    await fakeOsascript(1);
    await notify("hello", "darwin");
    expect(await argv()).toContain("hello");
    await notify("a null byte \0", "darwin");
    process.env.PATH = join(bin, "nowhere");
    await notify("hello", "darwin");
  });
});
