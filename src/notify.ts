import { run } from "./exec.js";

/** Shows a macOS notification. Does nothing on other systems, and never throws: it is only a courtesy. */
export async function notify(message: string, platform: string = process.platform): Promise<void> {
  if (platform !== "darwin") return;
  // The message is untrusted, so it is an argument and never part of the script. The fixed title
  // comes first because osascript stops looking for options there, even if the message starts with "-".
  const script = ["on run argv", "display notification (item 2 of argv) with title (item 1 of argv)", "end run"];
  await run(["osascript", ...script.flatMap((line) => ["-e", line]), "ticket-to-pr", message], { cwd: "/", timeoutSec: 10 }).catch(() => undefined);
}
