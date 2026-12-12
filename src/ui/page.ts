/**
 * The whole UI as one HTML document: no build step, no dependencies, no
 * external requests. Data is always inserted as text nodes, never as HTML,
 * because ticket text, diffs and agent output are untrusted.
 */
export const PAGE = /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ticket-to-pr</title>
<style>
  :root {
    --bg: #f6f5f2; --panel: #ffffff; --ink: #1c1b19; --muted: #6b6860; --line: #e4e1da;
    --accent: #2f5bd3; --ok: #1d7a46; --ok-bg: #e3f3e9; --bad: #b3261e; --bad-bg: #fbe7e5;
    --warn: #8a5a00; --warn-bg: #fbf0d9; --run: #2f5bd3; --run-bg: #e5ecfb;
    --add: #e6f4ea; --add-ink: #1d6b3a; --del: #fce8e6; --del-ink: #a1261b; --hunk: #eef1f8;
    --mono: ui-monospace, "SF Mono", "Cascadia Mono", Menlo, Consolas, monospace;
    --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #141413; --panel: #1d1c1a; --ink: #ecebe6; --muted: #9b988f; --line: #2e2d2a;
      --accent: #8aa8ff; --ok: #6fd39a; --ok-bg: #173324; --bad: #ff8a80; --bad-bg: #3a1a17;
      --warn: #f0c060; --warn-bg: #352a12; --run: #8aa8ff; --run-bg: #1b2440;
      --add: #15301f; --add-ink: #8fe0ad; --del: #3a1a17; --del-ink: #ffaaa2; --hunk: #22252e;
    }
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: var(--bg); color: var(--ink); font: 14px/1.45 var(--sans); }
  button, input, select, textarea { font: inherit; color: inherit; }
  a { color: var(--accent); }
  .app { display: grid; grid-template-columns: 340px 1fr; height: 100vh; }
  aside { border-right: 1px solid var(--line); display: flex; flex-direction: column; min-height: 0; background: var(--panel); }
  .brand { display: flex; align-items: center; justify-content: space-between; padding: 16px 16px 12px; border-bottom: 1px solid var(--line); }
  .brand b { font-family: var(--mono); font-size: 15px; letter-spacing: -0.02em; }
  .brand small { display: block; color: var(--muted); font-size: 12px; font-family: var(--mono); margin-top: 2px; max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .btn { border: 1px solid var(--line); background: var(--panel); border-radius: 8px; padding: 6px 12px; cursor: pointer; }
  .btn:hover { border-color: var(--muted); }
  .btn.primary { background: var(--ink); color: var(--bg); border-color: var(--ink); }
  .btn:disabled { opacity: .5; cursor: default; }
  .search { margin: 10px 12px; padding: 7px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); }
  .runs { overflow: auto; flex: 1; padding: 0 8px 12px; }
  .run { display: block; width: 100%; text-align: left; border: 1px solid transparent; border-radius: 10px; padding: 10px; margin: 2px 0; background: none; cursor: pointer; }
  .run:hover { background: var(--bg); }
  .run.sel { background: var(--bg); border-color: var(--line); }
  .run .top { display: flex; gap: 8px; align-items: center; justify-content: space-between; }
  .run .id { font-family: var(--mono); font-size: 12px; color: var(--muted); }
  .run .title { margin: 3px 0 4px; font-weight: 550; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .stats { padding: 10px 12px 0; }
  .run .meta, .stats { font-size: 12px; color: var(--muted); display: flex; gap: 10px; flex-wrap: wrap; }
  .pill { font-size: 11px; font-weight: 600; border-radius: 999px; padding: 2px 8px; white-space: nowrap; letter-spacing: .02em; }
  .s-ready, .s-pr_opened { color: var(--ok); background: var(--ok-bg); }
  .s-failed { color: var(--bad); background: var(--bad-bg); }
  .s-gates_failed, .s-needs_input { color: var(--warn); background: var(--warn-bg); }
  .s-running { color: var(--run); background: var(--run-bg); }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--run); display: inline-block; margin-right: 5px; animation: pulse 1.2s infinite; vertical-align: 1px; }
  @keyframes pulse { 50% { opacity: .3; } }
  main { overflow: auto; min-width: 0; }
  .wrap { max-width: 1100px; margin: 0 auto; padding: 28px 32px 60px; }
  .empty { color: var(--muted); padding: 80px 32px; text-align: center; }
  .empty code, .mono { font-family: var(--mono); font-size: 12.5px; }
  h1 { font-size: 22px; margin: 6px 0 10px; letter-spacing: -0.01em; }
  h2 { font-size: 13px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); margin: 28px 0 10px; font-weight: 600; }
  .kv { display: flex; gap: 22px; flex-wrap: wrap; color: var(--muted); font-size: 13px; }
  .kv b { color: var(--ink); font-weight: 600; }
  .banner { margin-top: 14px; padding: 10px 12px; border-radius: 8px; background: var(--bad-bg); color: var(--bad); white-space: pre-wrap; font-family: var(--mono); font-size: 12.5px; }
  .card { background: var(--panel); border: 1px solid var(--line); border-radius: 12px; }
  .summary { padding: 14px 16px; white-space: pre-wrap; }
  .repos { display: grid; grid-template-columns: repeat(auto-fill, minmax(250px, 1fr)); gap: 10px; }
  .repo { padding: 12px 14px; }
  .repo .name { font-weight: 650; font-family: var(--mono); }
  .repo dl { margin: 8px 0 0; display: grid; grid-template-columns: 64px 1fr; gap: 3px 8px; font-size: 12.5px; }
  .repo dt { color: var(--muted); } .repo dd { margin: 0; font-family: var(--mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
  .list { list-style: none; margin: 0; padding: 4px 0; }
  .list li { padding: 7px 14px; border-top: 1px solid var(--line); }
  .list li:first-child { border-top: 0; }
  .gate summary { cursor: pointer; list-style: none; display: flex; gap: 8px; align-items: baseline; }
  .gate summary::-webkit-details-marker { display: none; }
  .gate .gname { font-family: var(--mono); font-size: 12.5px; font-weight: 600; }
  .gate .gdetail { color: var(--muted); font-size: 12.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
  .gate pre { margin: 8px 0 2px; white-space: pre-wrap; font-size: 12px; max-height: 260px; overflow: auto; background: var(--bg); padding: 8px; border-radius: 6px; }
  .ok { color: var(--ok); } .bad { color: var(--bad); }
  .verdict { padding: 12px 14px; font-weight: 600; }
  .tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--line); margin-top: 28px; }
  .tab { border: 0; background: none; padding: 8px 12px; cursor: pointer; color: var(--muted); border-bottom: 2px solid transparent; margin-bottom: -1px; font-weight: 550; }
  .tab.on { color: var(--ink); border-color: var(--ink); }
  .timeline { list-style: none; margin: 14px 0 0; padding: 0; }
  .ev { display: grid; grid-template-columns: 64px 22px 1fr; gap: 6px; padding: 5px 0; align-items: start; }
  .ev .t { font-family: var(--mono); font-size: 11.5px; color: var(--muted); text-align: right; padding-top: 1px; }
  .ev .i { text-align: center; }
  .ev .body { min-width: 0; }
  .ev .what { font-weight: 550; }
  .ev .sub { color: var(--muted); font-size: 12.5px; font-family: var(--mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ev.err .what { color: var(--bad); }
  .diffrepo { margin-top: 16px; }
  .diffrepo > .hd { font-family: var(--mono); font-weight: 650; margin-bottom: 8px; }
  .file { margin-bottom: 12px; overflow: hidden; }
  .file .fh { padding: 8px 12px; font-family: var(--mono); font-size: 12.5px; border-bottom: 1px solid var(--line); display: flex; justify-content: space-between; }
  .file pre { margin: 0; font: 12px/1.55 var(--mono); overflow: auto; }
  .file pre span { display: block; padding: 0 12px; white-space: pre; }
  .l-add { background: var(--add); color: var(--add-ink); }
  .l-del { background: var(--del); color: var(--del-ink); }
  .l-hunk { background: var(--hunk); color: var(--muted); }
  .muted { color: var(--muted); }
  dialog { border: 1px solid var(--line); border-radius: 14px; padding: 0; width: min(680px, 94vw); background: var(--panel); color: var(--ink); }
  dialog::backdrop { background: rgba(0,0,0,.35); }
  .form { padding: 20px 22px; display: grid; gap: 14px; }
  .form label { display: grid; gap: 5px; font-weight: 550; font-size: 13px; }
  .form input[type=text], .form textarea, .form select { border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px; background: var(--bg); font-weight: 400; }
  .form textarea { font-family: var(--mono); font-size: 12.5px; min-height: 170px; resize: vertical; }
  .reporow { display: grid; grid-template-columns: 120px 1fr 32px; gap: 6px; margin-bottom: 6px; }
  .row { display: flex; gap: 16px; align-items: center; flex-wrap: wrap; }
  .row label { display: flex; gap: 6px; align-items: center; font-weight: 450; }
  .actions { display: flex; justify-content: flex-end; gap: 8px; padding: 14px 22px; border-top: 1px solid var(--line); }
  .formerr { color: var(--bad); font-size: 13px; white-space: pre-wrap; }
  .lock { max-width: 460px; margin: 15vh auto; text-align: center; color: var(--muted); }
  @media (max-width: 820px) {
    .app { grid-template-columns: 1fr; grid-template-rows: 42vh 1fr; height: auto; min-height: 100vh; }
    aside { border-right: 0; border-bottom: 1px solid var(--line); }
    .wrap { padding: 20px 16px 40px; } .grid2 { grid-template-columns: 1fr; }
  }
</style>
</head>
<body>
<div id="root"></div>
<dialog id="newrun"></dialog>
<script>
"use strict";
const S = { token: "", runs: [], sel: null, detail: null, diff: null, diffFor: null, tab: "timeline", info: null, filter: "" };

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  return el;
}
const safeHref = (u) => (/^https?:\\/\\//i.test(u || "") ? u : null);
const short = (sha) => (sha ? sha.slice(0, 8) : "—");
const fmtN = (n) => (n ? n.toLocaleString("en-US") : "—");
function ago(iso) {
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return s + "s ago"; if (s < 3600) return Math.round(s / 60) + "m ago";
  if (s < 86400) return Math.round(s / 3600) + "h ago"; return Math.round(s / 86400) + "d ago";
}
const STATUS = { ready: "ready", pr_opened: "PR opened", failed: "failed", gates_failed: "not ready", needs_input: "needs answer", running: "running" };
function pill(status, active) {
  return h("span", { class: "pill s-" + status }, active ? h("span", { class: "dot" }) : null, STATUS[status] || status);
}

async function api(path, init) {
  const res = await fetch(path, { ...(init || {}), headers: { "x-t2pr-token": S.token, "content-type": "application/json" } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || res.statusText);
  return body;
}

function readToken() {
  const m = location.hash.match(/token=([^&]+)/);
  if (m) {
    S.token = decodeURIComponent(m[1]);
    try { sessionStorage.setItem("t2pr-token", S.token); } catch (e) {}
    history.replaceState(null, "", location.pathname);
  } else {
    try { S.token = sessionStorage.getItem("t2pr-token") || ""; } catch (e) {}
  }
}

async function refreshList() {
  try {
    const { runs, stats } = await api("/api/runs");
    S.runs = runs;
    S.stats = stats;
    if (!S.sel && runs.length) S.sel = runs[0].runId;
  } catch (e) { S.listError = e.message; }
}

async function refreshDetail() {
  if (!S.sel) { S.detail = null; return; }
  try {
    S.detail = await api("/api/runs/" + encodeURIComponent(S.sel));
    const stamp = S.sel + "@" + S.detail.run.updatedAt;
    if (S.tab === "diff" && S.diffFor !== stamp) {
      S.diff = await api("/api/runs/" + encodeURIComponent(S.sel) + "/diff");
      S.diffFor = stamp;
    }
  } catch (e) { S.detail = { error: e.message }; }
}

function renderStats() {
  const s = S.stats, done = s ? s.delivered + s.notDelivered : 0;
  if (!done) return null;
  const top = s.stopReasons[0];
  return h("div", { class: "stats", title: "Across all finished runs" },
    h("span", {}, s.delivered + "/" + done + " delivered"),
    h("span", {}, s.firstPass + " first pass"),
    s.avgTokens ? h("span", {}, Math.round(s.avgTokens / 1000) + "k tokens/run") : null,
    top ? h("span", {}, "top stop: " + top.name) : null);
}

function renderList() {
  const q = S.filter.toLowerCase();
  const runs = S.runs.filter((r) => !q || (r.ticketId + " " + r.title + " " + r.repos.map((x) => x.name).join(" ")).toLowerCase().includes(q));
  return h("aside", {},
    h("div", { class: "brand" },
      h("div", {}, h("b", {}, "ticket-to-pr"), h("small", { title: S.info?.home || "" }, S.info?.home || "")),
      S.info?.allowStart ? h("button", { class: "btn primary", onclick: openNewRun }, "New run") : null),
    renderStats(),
    h("input", { class: "search", placeholder: "Filter runs", value: S.filter, oninput: (e) => { S.filter = e.target.value; render(true); } }),
    h("div", { class: "runs" },
      runs.length ? runs.map((r) => h("button", { class: "run" + (r.runId === S.sel ? " sel" : ""), onclick: () => select(r.runId) },
        h("div", { class: "top" }, h("span", { class: "id" }, r.ticketId), pill(r.status, r.active)),
        h("div", { class: "title" }, r.title),
        h("div", { class: "meta" },
          h("span", {}, r.repos.map((x) => x.name).join(" + ")),
          h("span", {}, r.steps + " steps"),
          r.fixAttempts ? h("span", {}, r.fixAttempts + " fixes") : null,
          h("span", {}, ago(r.updatedAt)))))
      : h("div", { class: "empty" }, S.runs.length ? "No runs match." : "No runs yet.")));
}

function renderDetail() {
  if (!S.sel) {
    return h("div", { class: "empty" },
      h("p", {}, "No runs in this folder yet."),
      h("p", {}, "Start one with ", h("code", {}, "t2pr run --ticket ticket.md --repo ../service --dry-run"),
        S.info?.allowStart ? " or the New run button." : "."));
  }
  const d = S.detail;
  if (!d) return h("div", { class: "empty" }, "Loading…");
  if (d.error) return h("div", { class: "empty" }, d.error);
  const r = d.run;
  const failedGates = r.gates.filter((g) => !g.passed && !g.advisory).length;
  return h("div", { class: "wrap" },
    h("div", { class: "row" }, h("span", { class: "mono muted" }, r.ticket.id), pill(r.status, r.active),
      r.status === "running" && !r.active ? h("span", { class: "muted", style: "font-size:12px" }, "not running in this UI; may be in a terminal, or was interrupted") : null),
    h("h1", {}, r.ticket.title),
    h("div", { class: "kv" },
      h("span", {}, "engine ", h("b", {}, r.engine)),
      h("span", {}, "steps ", h("b", {}, r.steps)),
      h("span", {}, "tokens ", h("b", {}, fmtN(r.usage.inputTokens + r.usage.outputTokens))),
      h("span", {}, "fix attempts ", h("b", {}, r.fixAttempts)),
      h("span", {}, "updated ", h("b", {}, ago(r.updatedAt))),
      h("span", { class: "mono" }, r.runId)),
    r.question ? h("div", { class: "banner" }, "The agent asks: " + r.question + (S.info?.allowStart ? "" : "  Answer with: t2pr continue " + r.runId + " --message '...'")) : null,
    r.error ? h("div", { class: "banner" }, r.error) : null,
    renderContinue(r),
    r.summary ? [h("h2", {}, "Summary"), h("div", { class: "card summary" }, r.summary)] : null,
    h("h2", {}, r.repos.length > 1 ? "Repositories (" + r.repos.length + ")" : "Repository"),
    h("div", { class: "repos" }, r.repos.map((x) => h("div", { class: "card repo" },
      h("div", { class: "name" }, x.name),
      h("dl", {},
        h("dt", {}, "branch"), h("dd", { title: x.branch }, x.branch),
        h("dt", {}, "base"), h("dd", {}, short(x.baseSha)),
        h("dt", {}, "commit"), h("dd", {}, x.commitSha ? short(x.commitSha) : "—"),
        h("dt", {}, "PR"), h("dd", {}, safeHref(x.prUrl) ? h("a", { href: x.prUrl, target: "_blank", rel: "noopener noreferrer" }, x.prUrl.replace(/^https?:\\/\\/(www\\.)?github\\.com\\//, "")) : "—"),
        h("dt", {}, "path"), h("dd", { title: x.repoRoot }, x.repoRoot))))),
    h("div", { class: "grid2" },
      h("div", {},
        h("h2", {}, "Gates", failedGates ? h("span", { class: "bad" }, " · " + failedGates + " failed") : null),
        h("div", { class: "card" }, r.gates.length ? h("ul", { class: "list" }, r.gates.map((g) => h("li", {},
          h("details", { class: "gate" },
            h("summary", {}, h("span", { class: g.passed ? "ok" : "bad" }, g.passed ? "✓" : g.advisory ? "!" : "✗"), h("span", { class: "gname" }, g.name), h("span", { class: "gdetail" }, g.detail.split("\\n")[0])),
            g.detail.includes("\\n") ? h("pre", {}, g.detail) : null))))
          : h("div", { class: "verdict muted" }, "Not run yet"))),
      h("div", {},
        h("h2", {}, "Independent review"),
        h("div", { class: "card" },
          r.review ? [h("div", { class: "verdict " + (r.review.verdict === "approve" ? "ok" : "bad") }, r.review.verdict === "approve" ? "✓ Approved" : "✗ Changes requested"),
            r.review.issues.length ? h("ul", { class: "list" }, r.review.issues.map((i) => h("li", {}, i))) : null]
          : h("div", { class: "verdict muted" }, failedGates ? "Skipped: gates must pass first" : "Not run yet")))),
    h("div", { class: "tabs" },
      h("button", { class: "tab" + (S.tab === "timeline" ? " on" : ""), onclick: () => setTab("timeline") }, "Timeline (" + d.trace.length + ")"),
      h("button", { class: "tab" + (S.tab === "diff" ? " on" : ""), onclick: () => setTab("diff") }, "Diff"),
      h("button", { class: "tab" + (S.tab === "ticket" ? " on" : ""), onclick: () => setTab("ticket") }, "Ticket")),
    S.tab === "timeline" ? renderTimeline(d.trace) : S.tab === "diff" ? renderDiff() : renderTicket(r.ticket));
}

// One form per run, kept across renders so a refresh never loses what was typed.
const forms = new Map();
function continueForm(runId) {
  if (forms.has(runId)) return forms.get(runId);
  const label = h("span", {}), note = h("div", { class: "muted", role: "status" });
  const text = h("textarea", { style: "min-height:80px" });
  const go = h("button", { class: "btn primary", type: "button" }, "Continue run");
  const form = { label, busy: false, el: h("div", { class: "card form", style: "margin-top:14px" },
    h("label", {}, label, text), h("div", { class: "row" }, go, note)) };
  const say = (msg, bad) => { note.className = bad ? "formerr" : "muted"; note.textContent = msg; };
  go.addEventListener("click", async () => {
    form.busy = go.disabled = text.readOnly = true;
    say("Checking for failing checks and new comments…");
    try {
      const res = await api("/api/runs/" + encodeURIComponent(runId) + "/continue", { method: "POST", body: JSON.stringify({ message: text.value }) });
      if (res.started) text.value = "";
      say(res.started ? "" : res.message);
    } catch (e) { say(e.message, true); }
    await refreshList(); await refreshDetail();
    form.busy = go.disabled = text.readOnly = false;
    render(true);
  });
  forms.set(runId, form);
  return form;
}

function renderContinue(r) {
  if (!S.info?.allowStart) return null;
  const form = continueForm(r.runId);
  // While its own request is pending the run counts as active, but the form must stay.
  if (!form.busy && (r.active || r.status === "running")) return null;
  form.label.textContent = r.status === "needs_input" ? "Your answer" : "Instruction for the agent (optional). CI failures and new review comments are collected as well.";
  return form.el;
}

function renderTicket(t) {
  return h("div", { class: "card summary", style: "margin-top:14px" },
    h("div", { style: "font-weight:650;margin-bottom:8px" }, t.title), t.body,
    t.acceptanceCriteria?.length ? h("ul", {}, t.acceptanceCriteria.map((c) => h("li", {}, c))) : null);
}

function describe(e) {
  switch (e.type) {
    case "run_started": return ["▶", e.resumed ? "Resumed" : "Started", (e.engine || "") + (e.repos ? " · " + e.repos.join(", ") : "")];
    case "model_call": return ["◆", "Model turn " + e.step, e.stopReason + " · " + e.inputTokens + "+" + e.outputTokens + " tokens · " + (e.ms / 1000).toFixed(1) + "s"];
    case "tool_call": return [e.ok ? "·" : "✗", e.tool + (e.input?.repo ? " (" + e.input.repo + ")" : ""), [e.input?.path, e.input?.name, e.input?.pattern, e.input?.dir].filter(Boolean).join(" ") || (e.output || "").split("\\n")[0], !e.ok];
    case "external_agent": return [e.code === 0 ? "◆" : "✗", "Agent run " + e.step, e.command + " · " + (e.timedOut ? "timed out" : "exit " + e.code) + " · " + Math.round(e.ms / 1000) + "s", e.code !== 0];
    case "guardrail": return ["⛔", "Guardrail: " + e.rule, e.detail, true];
    case "gate": return [e.passed ? "✓" : "✗", "Gate " + e.name, e.detail.split("\\n")[0], !e.passed];
    case "review": return [e.verdict === "approve" ? "✓" : "✗", "Review: " + e.verdict, e.issues.join("; "), e.verdict !== "approve"];
    case "fix_attempt": return ["↻", "Fix attempt " + e.attempt, e.reasons.join("; ")];
    case "commit": return ["●", "Commit " + (e.repo || ""), short(e.sha) + " · " + e.files.length + " files"];
    case "pr": return ["⇪", "Draft PR " + (e.repo || ""), e.url + (e.reused ? " (existing)" : "")];
    case "run_finished": return ["■", "Finished: " + (STATUS[e.status] || e.status), e.error || e.steps + " steps · " + fmtN(e.totalTokens) + " tokens", e.status === "failed"];
    default: return ["·", e.type, ""];
  }
}

function renderTimeline(trace) {
  if (!trace.length) return h("div", { class: "empty" }, "No events yet.");
  const t0 = new Date(trace[0].ts).getTime();
  return h("ol", { class: "timeline" }, trace.map((e) => {
    const [icon, what, sub, err] = describe(e);
    const dt = Math.round((new Date(e.ts).getTime() - t0) / 1000);
    return h("li", { class: "ev" + (err ? " err" : "") },
      h("span", { class: "t" }, "+" + (dt >= 60 ? Math.floor(dt / 60) + "m" + String(dt % 60).padStart(2, "0") : dt + "s")),
      h("span", { class: "i" }, icon),
      h("div", { class: "body" }, h("div", { class: "what" }, what), sub ? h("div", { class: "sub", title: sub }, sub) : null));
  }));
}

function renderDiff() {
  if (!S.diff) return h("div", { class: "empty" }, "Loading diff…");
  return h("div", {}, S.diff.repos.map((repo) => {
    const files = splitFiles(repo.diff);
    return h("div", { class: "diffrepo" },
      S.diff.repos.length > 1 ? h("div", { class: "hd" }, repo.name) : null,
      files.length ? files.map((f) => h("div", { class: "card file" },
        h("div", { class: "fh" }, h("span", {}, f.name), h("span", {}, h("span", { class: "ok" }, "+" + f.add), " ", h("span", { class: "bad" }, "−" + f.del))),
        h("pre", {}, f.lines.map((l) => h("span", { class: l[0] === "+" ? "l-add" : l[0] === "-" ? "l-del" : l.startsWith("@@") ? "l-hunk" : "" }, l || " ")))))
      : h("div", { class: "muted", style: "padding:10px 0" }, "No changes."),
      repo.truncated ? h("div", { class: "muted" }, "Diff truncated.") : null);
  }));
}

function splitFiles(diff) {
  const files = []; let cur = null;
  for (const line of diff.split("\\n")) {
    if (line.startsWith("diff --git ")) {
      const m = line.match(/ b\\/(.+)$/);
      cur = { name: m ? m[1] : line, lines: [], add: 0, del: 0 }; files.push(cur); continue;
    }
    if (!cur || /^(index |--- |\\+\\+\\+ |new file mode|deleted file mode|similarity |rename )/.test(line)) continue;
    if (line[0] === "+") cur.add++; else if (line[0] === "-") cur.del++;
    cur.lines.push(line);
  }
  return files;
}

function setTab(t) { S.tab = t; S.diffFor = null; render(true); refreshDetail().then(() => render(true)); }
function select(id) { S.sel = id; S.detail = null; S.diff = null; S.diffFor = null; render(true); refreshDetail().then(() => render(true)); }

function openNewRun() {
  const dlg = document.getElementById("newrun");
  const reposBox = h("div", {});
  const addRepo = (name, path) => {
    const row = h("div", { class: "reporow" },
      h("input", { type: "text", placeholder: "name (optional)", value: name || "", "data-k": "name" }),
      h("input", { type: "text", placeholder: "/path/to/repo", value: path || "", "data-k": "path" }),
      h("button", { class: "btn", type: "button", title: "Remove", onclick: () => { if (reposBox.children.length > 1) row.remove(); } }, "×"));
    reposBox.append(row);
  };
  addRepo();
  const ticket = h("textarea", { placeholder: "id: PAY-42\\n# Refunds lose a cent on odd amounts\\n\\nRefunding $10.01 in two parts returns $10.00.\\n\\n- [ ] Parts always add up to the total\\n- [ ] Add a test for odd amounts" });
  const engine = h("select", {}, h("option", { value: "" }, "Default (config.json, then API key)"), h("option", { value: "api" }, "API with built-in tools"), h("option", { value: "external" }, "External agent CLI"));
  const model = h("input", { type: "text", placeholder: "model id (api engine only, optional)" });
  const dry = h("input", { type: "checkbox", checked: true });
  const fresh = h("input", { type: "checkbox" });
  const err = h("div", { class: "formerr" });
  const go = h("button", { class: "btn primary", type: "button" }, "Start run");
  go.addEventListener("click", async () => {
    err.textContent = ""; go.disabled = true;
    const repos = [...reposBox.children].map((row) => ({
      name: row.querySelector("[data-k=name]").value.trim() || undefined,
      path: row.querySelector("[data-k=path]").value.trim(),
    })).filter((r) => r.path);
    try {
      const { runId } = await api("/api/runs", { method: "POST", body: JSON.stringify({ ticket: ticket.value, repos, engine: engine.value || undefined, model: model.value.trim() || undefined, dryRun: dry.checked, fresh: fresh.checked }) });
      dlg.close(); await refreshList(); select(runId);
    } catch (e) { err.textContent = e.message; } finally { go.disabled = false; }
  });
  dlg.replaceChildren(
    h("div", { class: "form" },
      h("div", { style: "font-size:17px;font-weight:650" }, "New run"),
      h("label", {}, "Ticket (Markdown)", ticket),
      h("div", {}, h("div", { style: "font-weight:550;font-size:13px;margin-bottom:5px" }, "Repositories"), reposBox,
        h("button", { class: "btn", type: "button", onclick: () => addRepo() }, "+ Add repository")),
      h("label", {}, "Engine", engine),
      model,
      h("div", { class: "row" },
        h("label", {}, dry, "Dry run: commit locally, no push or PR"),
        h("label", {}, fresh, "Start over if a run exists")),
      err),
    h("div", { class: "actions" }, h("button", { class: "btn", type: "button", onclick: () => dlg.close() }, "Cancel"), go));
  dlg.showModal();
}

let lastHtmlKey = "";
function render(force) {
  const root = document.getElementById("root");
  if (!S.token) {
    root.replaceChildren(h("div", { class: "lock" }, h("h1", {}, "ticket-to-pr"),
      h("p", {}, "Open the link printed by ", h("code", {}, "t2pr ui"), ". It carries the access token for this session.")));
    return;
  }
  const key = JSON.stringify([S.runs, S.stats, S.sel, S.detail, S.diffFor, S.tab, S.filter, S.info]);
  if (!force && key === lastHtmlKey) return;
  lastHtmlKey = key;
  const main = document.querySelector("main");
  const scroll = main ? main.scrollTop : 0;
  const focused = document.activeElement;
  const search = focused?.classList.contains("search");
  const textScroll = focused?.scrollTop;
  root.replaceChildren(h("div", { class: "app" }, renderList(), h("main", {}, renderDetail())));
  // The continue form is the same element as before, but moving it dropped its focus.
  if (focused?.isConnected && focused !== document.activeElement) { focused.focus({ preventScroll: true }); focused.scrollTop = textScroll; }
  const m2 = document.querySelector("main"); if (m2) m2.scrollTop = scroll;
  if (search) { const s = document.querySelector(".search"); s.focus(); s.setSelectionRange(s.value.length, s.value.length); }
}

async function tick() {
  await refreshList();
  const cur = S.runs.find((r) => r.runId === S.sel);
  // A run can stop being active without another save, and the form depends on it.
  if (!S.detail || !cur || cur.updatedAt !== S.detail.run?.updatedAt || cur.active !== S.detail.run?.active) await refreshDetail();
  render(false);
}

(async () => {
  readToken();
  if (!S.token) return render(true);
  try { S.info = await api("/api/info"); } catch (e) { S.token = ""; return render(true); }
  await tick();
  setInterval(tick, 2000);
})();
</script>
</body>
</html>
`;
