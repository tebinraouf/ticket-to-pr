import { describe, expect, it } from "vitest";
import { PAGE } from "../src/ui/page.js";

/** Just enough DOM for the page's script. As in a browser, an element that leaves the document loses focus. */
class El {
  static active: El | undefined;
  static root: El;
  parent: El | undefined;
  kids: (El | string)[] = [];
  on: Record<string, () => unknown> = {};
  addEventListener = (type: string, fn: () => unknown) => (this.on[type] = fn);
  value = "";
  classList = { contains: () => false };
  constructor(readonly tag: string) {}
  get isConnected(): boolean {
    return this === El.root || Boolean(this.parent?.isConnected);
  }
  get textContent(): string {
    return this.kids.map((k) => (typeof k === "string" ? k : k.textContent)).join("");
  }
  set textContent(s: string) {
    this.replaceChildren(s);
  }
  setAttribute() {}
  append(...kids: (El | string)[]) {
    for (const k of kids) {
      if (k instanceof El) {
        k.parent?.drop(k);
        k.parent = this;
      }
      this.kids.push(k);
    }
  }
  drop(kid: El) {
    this.kids = this.kids.filter((k) => k !== kid);
    kid.parent = undefined;
    if (El.active && !El.active.isConnected) El.active = undefined;
  }
  replaceChildren(...kids: (El | string)[]) {
    for (const k of this.kids) if (k instanceof El) this.drop(k);
    this.kids = [];
    this.append(...kids);
  }
  focus() {
    if (this.isConnected) El.active = this;
  }
  find(match: (e: El) => boolean): El | undefined {
    if (match(this)) return this;
    return this.kids.flatMap((k) => (k instanceof El ? (k.find(match) ?? []) : []))[0];
  }
}

/** Runs the page against a server that has one run, and returns handles to poke it with. */
async function openPage(allowStart = true) {
  El.active = undefined;
  El.root = new El("div");
  const run = {
    runId: "r--1", status: "needs_input", question: "Cents or dollars?", active: false, updatedAt: "2030-01-01T00:00:00Z",
    ticket: { id: "T-1", title: "T", body: "b" }, engine: "e", steps: 1, fixAttempts: 0, messageCount: 0,
    usage: { inputTokens: 0, outputTokens: 0 }, gates: [], repos: [{ name: "api", branch: "b", repoRoot: "/api" }],
  } as Record<string, unknown>;
  const posts: { path: string; body: unknown }[] = [];
  const server = { reply: { status: 200, body: {} as unknown } };
  const fetch = async (path: string, init: { method?: string; body?: string }) => {
    const json = (body: unknown, status = 200) => ({ ok: status < 400, statusText: "", json: async () => structuredClone(body) });
    if (init.method === "POST") {
      posts.push({ path, body: JSON.parse(init.body!) });
      return json(server.reply.body, server.reply.status);
    }
    if (path === "/api/info") return json({ home: "/h", allowStart });
    if (path === "/api/runs") return json({ runs: [{ ...run, ticketId: "T-1", title: "T" }] });
    return json({ run, trace: [] });
  };
  const document = {
    createElement: (tag: string) => new El(tag),
    getElementById: () => El.root,
    querySelector: () => null, // only used for scroll positions and the search box
    get activeElement() { return El.active; },
  };
  let tick = async () => {};
  const script = PAGE.match(/<script>([\s\S]*)<\/script>/)![1]!;
  new Function("document", "Node", "location", "history", "sessionStorage", "fetch", "setInterval", script)(
    document, El, { hash: "#token=t", pathname: "/" }, { replaceState() {} }, { setItem() {} }, fetch, (fn: typeof tick) => (tick = fn),
  );
  await new Promise((r) => setTimeout(r, 10)); // the first load
  return {
    run, posts, server,
    refresh: () => tick(),
    box: () => El.root.find((e) => e.tag === "textarea"),
    button: () => El.root.find((e) => e.tag === "button" && e.textContent === "Continue run"),
    text: () => El.root.textContent,
  };
}

describe("the form that continues a run", () => {
  it("shows the question above the box, and keeps its text and focus across refreshes", async () => {
    const page = await openPage();
    expect(page.text().indexOf("Cents or dollars?")).toBeGreaterThan(-1);
    expect(page.text().indexOf("Cents or dollars?")).toBeLessThan(page.text().indexOf("Your answer"));

    const box = page.box()!;
    box.value = "half an ans";
    box.focus();
    page.run.updatedAt = "2030-01-01T00:00:02Z";
    page.run.steps = 42;
    await page.refresh();
    expect(page.text()).toContain("steps 42"); // it did render again
    expect(page.box()!.value).toBe("half an ans");
    expect(El.active).toBe(page.box());
  });

  it("is hidden while the run is active, and comes back when only that changes", async () => {
    const page = await openPage();
    page.run.active = true;
    await page.refresh();
    expect(page.box()).toBeUndefined();
    page.run.active = false;
    await page.refresh();
    expect(page.box()).toBeDefined();
  });

  it("keeps the text when nothing was started, and clears it when the run continues", async () => {
    const page = await openPage();
    page.box()!.value = "cents";
    page.server.reply = { status: 200, body: { started: false, message: "Nothing new here" } };
    await page.button()!.on.click!();
    expect(page.posts).toEqual([{ path: "/api/runs/r--1/continue", body: { message: "cents" } }]);
    expect(page.text()).toContain("Nothing new here");
    expect(page.box()!.value).toBe("cents");

    page.server.reply = { status: 400, body: { error: "gh is not signed in" } };
    await page.button()!.on.click!();
    expect(page.text()).toContain("gh is not signed in");
    expect(page.box()!.value).toBe("cents");

    page.server.reply = { status: 202, body: { started: true } };
    await page.button()!.on.click!();
    expect(page.box()!.value).toBe("");
  });

  it("is not shown when read-only, where the command is given instead", async () => {
    const page = await openPage(false);
    expect(page.box()).toBeUndefined();
    expect(page.text()).toContain("t2pr continue r--1 --message");
  });
});
