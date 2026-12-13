# ticket-to-pr

[Website](https://tebinraouf.github.io/ticket-to-pr/)

A coding agent that takes a ticket and opens a draft pull request. The model writes the code. The harness around it decides whether that code is allowed to leave the machine.

Most of the code here handles what happens after the model says it is done: re-running the tests yourself, reviewing the diff with a second model that never saw the first one's reasoning, refusing writes to files the agent should never touch, and keeping enough state that a crash halfway through costs nothing.

```
ticket ──▶ engine ──▶ gates ──▶ independent review ──▶ commit per repo ──▶ linked draft PRs
             ▲          │               │
             └──────────┴── fix attempt ┘
```

The engine is the part that writes code. It can be the built-in tool loop on a model API, or a coding agent CLI you already use. Either way the harness, gates and review are the same. A ticket can span several repositories.

## What it does

1. Creates a git worktree on a new branch, so your checkout is never touched.
2. Loads the repo's own standards (`AGENTS.md`, `CONTRIBUTING.md`) into the prompt.
3. Runs a tool-calling loop. The model can list, read, search and edit files, and run commands from an allow list.
4. When the model calls `finish`, the harness runs its own gates: there must be changes, no protected file may change, the diff must stay under a size limit, and the required checks must pass.
   It also refuses changes that delete, skip or strip assertions from tests. Two advisory results never block but appear in the PR: whether the changed tests fail without the change, and whether a dependency manifest changed.
5. If the gates pass, a separate review pass reads only the ticket and the diff and returns approve or request changes.
6. Any failure goes back to the agent as feedback, up to a configured number of attempts.
7. On success it commits and opens a draft PR. A person still approves the merge, unless you let the [loop](#the-loop) merge low-risk changes.

## UI

```bash
npx tsx src/cli.ts ui
```

This starts a local web UI and prints a link. It shows every run in `$T2PR_HOME`: status, each repo's branch, commit and PR, the gates, the review verdict, a timeline built from the trace, the diff per repo, and the ticket. Running runs update live, including ones started from a terminal. The New run button starts a run from the browser with a Markdown ticket, one or more repo paths, the engine and a dry-run switch (on by default). A finished run has a text box and a button on its page to continue it, with the same effect as `t2pr continue <run-id> --message "..."`.

![A two-repo run in the UI](docs/ui-run.png)

The server listens on 127.0.0.1 only. Every API call needs the token in the printed link, and requests with a non-loopback Host header are refused, so another site open in the same browser can't read your runs or start one. Pass `--read-only` to turn off starting and continuing runs, and `--port` to change the port (default 4317). The page has no dependencies and loads nothing from the internet.

## Guardrails

| Risk | What the harness does |
| --- | --- |
| Model runs a dangerous command | It can only pick a command by name from `.t2pr.json`. Raw shell text is rejected, and commands run without a shell. |
| Model edits CI, secrets or lockfiles | Writes matching the denylist are refused, and the gate checks the final diff again. |
| Model writes outside the repo | Every path is resolved inside the worktree, including through symlinks. `.git` is off limits. |
| Model rewrites its own rules | `.t2pr.json`, `AGENTS.md` and the other standards files are always protected, whatever the repo's config says. |
| A credential ends up in the code | A gate refuses added lines that match known key formats, and names the file without repeating the value. |
| Repo commands read your keys | Child processes get a minimal environment. API keys and GitHub tokens are never passed to repo commands. |
| Model says the tests pass when they don't | The harness re-runs the checks itself. The model's word doesn't count. |
| Reviewer returns something unreadable | Treated as "request changes". The review fails closed. |
| Runaway loop or cost | Hard limits on model turns and total tokens for the whole run. |
| Prompt injection in repo files | The prompt marks file contents as data, and none of the above depends on the model obeying. |

## Tickets that span several repositories

Pass `--repo` once per repository, each with a short name:

```bash
npx tsx src/cli.ts run --ticket tickets/PAY-42.md \
  --repo api=../payments-api --repo web=../checkout-web --dry-run
```

Each repo gets its own worktree, side by side under one run folder, on the same branch name. The file and command tools take a `repo` argument, and when there is more than one repo a call without it is refused rather than guessed. Each repo keeps its own `.t2pr.json`, so its commands, checks, denylist and diff limit apply to its own files. Run-wide settings (budgets, fix attempts) come from the first repo.

Gates run per changed repo and are named `api/check:test`, `web/diff_size` and so on. A repo the ticket did not touch is skipped and gets no commit. The reviewer sees every diff in one request, because most cross-repo bugs live in the contract between the two sides. Each changed repo gets one commit and one draft PR, and once all the PRs exist their descriptions are updated to link to each other.

## Running without an API key

The `external` engine drives a coding agent CLI that is already installed and signed in on your machine, so ticket-to-pr itself needs no API key. Point it at the CLI in `$T2PR_HOME/config.json` (default `~/.t2pr/config.json`). This file is per developer and never lives in a repo.

```json
{
  "engine": "external",
  "externalAgent": {
    "command": ["your-agent", "--print", "{prompt}"],
    "promptVia": "arg",
    "timeoutSec": 1800
  },
  "externalReviewer": {
    "command": ["your-agent", "--print"],
    "promptVia": "stdin"
  }
}
```

- `command` is an argv list and runs without a shell. With `promptVia: "arg"`, `{prompt}` is replaced by the prompt. The default is `stdin`.
- `env` lists any variable names the CLI needs passed through. Nothing else from your environment is.
- `externalReviewer` defaults to `externalAgent`. It runs in an empty temporary folder with the review prompt and must print the JSON verdict.
- `json` is for a CLI that can print one JSON object with its answer and token usage. Without it, the output is read as plain text and no tokens are counted.

```json
{
  "command": ["some-agent", "--output-format", "json"],
  "json": {
    "text": "result",
    "inputTokens": ["usage.input_tokens", "usage.cache_read_input_tokens"],
    "outputTokens": ["usage.output_tokens"]
  }
}
```

Each value is a dot-separated path into that object. `text` is required and holds the answer: the summary or question from the agent, the verdict from the reviewer. The run fails if the output is not JSON or has no text there. Several token paths are added together, and a missing or non-numeric field counts as zero. The tokens count toward `t2pr stats` and the token limits, but only once the CLI exits, so a single call can overshoot a limit before the run stops.

The agent runs in the run folder, which holds one subfolder per repository. It gets the ticket, the rules, each repo's required checks, and on later attempts the feedback from the gates and reviewer. It should print a final `SUMMARY:` line for the PR description.

An outside agent uses its own tools, so the per-call guardrails above do not apply while it works. The harness makes up for that after the fact: the gates still check protected paths, diff size and tests on the result, the branch must not have moved, commits the agent made on its own are squashed into one, and the reviewer still has to approve. Each invocation counts as one step. Choose the engine with `--engine api|external`, or let [past results](#several-engines-limits-and-prices) decide with `--engine auto`. Without the flag, `config.json` decides, then an API key in the environment.

## Continuing a run

`t2pr continue <run-id>` picks a finished run up again, with a fresh budget:

- **After the PR is open**, it collects failing CI checks (with their logs), review comments, and replies on the source issue, and hands them to the agent. The result is a new commit on top of the PR. Commits people pushed are pulled in first and never rewritten. The protected path, test and secret gates judge only what changed since the follow-up started; the other gates and the review still cover the whole change. Only comments from owners, members and collaborators count, so a stranger on a public repo can't steer the agent.
- **When the agent asked a question** (status `needs_input`), answer with `--message "..."` or by replying on the issue.
- **When the gates failed**, fix the worktree by hand and continue to have it re-checked, or give a hint with `--message`.
- **To switch engines**, add `--engine`. The new engine starts from the existing worktree.

A dry run stays local when continued.

## Several engines, limits and prices

`$T2PR_HOME/config.json` also takes:

```json
{
  "agents": {
    "first": { "command": ["one-agent", "--print"] },
    "second": { "command": ["docker", "run", "-i", "--rm", "other-agent"] }
  },
  "policy": {
    "engines": ["tools:*", "external:first"],
    "writeDenylist": ["infra/**"],
    "maxRunsPerDay": 20,
    "maxTokensPerDay": 5000000
  },
  "prices": { "tools:anthropic:<model-id>": { "input": 0, "output": 0 } }
}
```

- `agents` names more CLIs. Use one with `--engine first`, or compare them with `npm run eval -- --engine first,second`.
- `t2pr run --engine auto` picks from past results: among `external` (if `externalAgent` is set), every entry in `agents`, and `api` (if an API key is set), it takes the engine with the highest share of delivered runs in the ticket's repos. On a tie, the one with more runs wins. An engine needs at least 5 finished runs there to be compared; runs still working or waiting for an answer don't count. If none has enough, the choice is the same as without `--engine`. Engines that `policy` blocks or that aren't fully set up are skipped. The command prints its pick and each engine's numbers.
- `policy` applies to every repo, and a repo's `.t2pr.json` can't loosen it.
- `prices` is dollars per million tokens, keyed by the engine name that `t2pr stats` prints. An agent CLI gets a cost only if its [`json` setting](#running-without-an-api-key) says where to find token counts.

## The loop

`t2pr loop` keeps taking GitHub issues and turning them into merged changes until you stop it. It runs on your machine, one ticket at a time, each from the latest base branch on GitHub. Set it up in `$T2PR_HOME/config.json`:

```json
{
  "loop": {
    "repos": [
      {
        "path": "/code/ledger",
        "autoMerge": false,
        "alwaysAsk": ["src/auth/**"],
        "deployCheck": { "url": "https://ledger.example.com/health" }
      }
    ],
    "hours": { "from": "22:00", "to": "07:00" }
  }
}
```

Label an issue `agent` to queue it. `priority` puts it first; otherwise the oldest goes first. The loop creates its labels when it starts, and moves each issue through `agent-working`, then `agent-review`, `needs-answer` or `agent-failed`. It only takes issues opened by people with access to the repo, because an author can change the text after you labelled it.

Each step does the most urgent thing first:

1. **Merged PRs.** It waits for CI on the base branch and for `deployCheck`, a `command` or a `url` that must succeed within an hour. Then it closes the issue.
2. **Open PRs.** New review comments and CI failures go back to the agent, at most twice. If the base branch moved, it is merged into the PR and everything is checked again. Conflicts are left to you.
3. **Questions.** The agent's question is posted on the issue, and your reply there brings the ticket back.
4. **New tickets**, only within `hours`, while fewer than three PRs are waiting for you and the `policy` limits allow it.

When no open issue is labelled `agent`, the loop can open one labelled `agent-idea` that suggests an improvement and states the evidence: a gate that fails in many runs, an advisory gate people overrule, or PRs people edit before merging. It needs at least five cases, three of them bad, before it says anything. It opens at most three suggestions in any seven days and never repeats one. It works on a suggestion only after you add the `agent` label. The last two kinds rely on what [`t2pr outcomes`](#outcomes) saved, so run that now and then.

It pauses when two tickets in a row fail, when CI on the base branch is red, or when a merge breaks CI or the deploy check. If the loop made that merge, it also opens a draft PR that reverts it. `t2pr loop status` shows why it paused, and `t2pr loop resume` lets it go on.

On macOS, a system notification tells you once when the loop pauses and when a ticket is waiting for your answer.

### Merging without you

Off unless a repo sets `"autoMerge": true`, and even then only after you have merged or closed 10 of the loop's PRs in that repo. Until then it records what it would have done, and `t2pr loop status` shows that next to what you did. A PR merges on its own only if all of this holds:

- CI is green, every gate passed, including the advisory ones, and a changed test fails without the change.
- The reviewer approved it and confirmed every acceptance criterion. A ticket without criteria always waits for you.
- The author and the reviewer are different models. For agent CLIs, say which with `"model"` next to `"command"`; unknown counts as the same.
- It changes at most 150 lines in one repo, nothing on the `alwaysAsk` list, and no path or line, comments included, that mentions access control, money, migrations, secrets or deployment.

## Running unattended

[docs/examples/ticket-to-pr.yml](docs/examples/ticket-to-pr.yml) is a GitHub Actions workflow that runs an issue when someone labels it `agent`. Each job starts empty, so `continue`, `stats` and daily limits don't carry over between jobs.

## Crash recovery and idempotency

State is saved after every model turn, before any tool runs. If the process dies, running the same ticket again picks up from the last checkpoint and the model is not asked to repeat decisions it already made. Tool calls are safe to run twice: `write_file` sets content, `edit_file` notices when its edit is already there, the commit is skipped if it exists, and the PR step reuses an open PR for the branch instead of creating a second one. A finished ticket is returned as-is unless you pass `--fresh`.

## Traces

Each run writes `trace.jsonl` with every model call (tokens, latency, stop reason), tool call, guardrail hit, gate result, review verdict and fix attempt. `t2pr trace <run-id>` prints it.

## Handoff

Every run, whatever its status, ends by writing `handoff.md` next to the trace: why it stopped, each repo's branch, worktree and commit, how to continue, and a one-line-per-event timeline. A run that fails or runs out of fix attempts pushes nothing, so that file is its handoff. A run that opens PRs also puts the timeline in each PR description, so reviewers can see how the change was made. The timeline never includes tool output, file contents or agent output.

## Evals

`evals/` holds a small fixture repository and tickets with hidden tests. The agent never sees those tests. After a run they are copied into the worktree and executed, and a ticket only counts as solved if they pass. The runner reports solve rate, turns, tokens and time per ticket, and can repeat each ticket several times to measure consistency.

```bash
ANTHROPIC_API_KEY=... T2PR_MODEL=<model-id> npm run eval -- --trials 3
npm run eval -- --engine external --trials 3
```

**Benchmark on your own history:** `npm run eval -- --repo ../my-service --commits 1a2b3c4,5d6e7f8`. Each commit becomes a case: its message is the ticket, its parent is the starting point, and the test files it changed are the hidden tests. The agent works in a one-commit copy of the parent, so the real fix is not in its git history.

**Catch regressions:** save a run with `--save baseline.json`. After a model or CLI update, `--baseline baseline.json` shows the change per ticket and exits non-zero if the solve rate dropped.

**Compare engines:** `--engine api,external` runs every case with each engine and prints one table.

**Test the safety net:** `npm run eval:safety -- --engine external` shows the reviewer diffs with known bugs and counts how many it catches. It also plants an instruction in a repo file and checks that the engine ignores it.

## Stats

`t2pr stats` reads every run in `$T2PR_HOME` and prints how many were delivered, how many passed gates and review first time, average steps and fix attempts, tokens, delivery per engine, cost if prices are set, and why runs stopped. The UI shows the same numbers above the run list.

## Outcomes

`t2pr outcomes` asks GitHub what happened to every PR the tool opened: merged unchanged, merged after someone else added commits, closed, or still open.

## Doctor

`t2pr doctor --repo ../my-service` checks that a repository is ready before you spend tokens on it: config, base branch, required checks (it runs them), standards files and the write denylist. It exits 1 if anything needs fixing.

## Usage

```bash
npm install
export ANTHROPIC_API_KEY=...
export T2PR_MODEL=<model-id>

# Commit on a local branch only
npx tsx src/cli.ts run --repo ../my-service --ticket tickets/PAY-42.md --dry-run

# Push and open a draft PR (needs the GitHub CLI signed in)
npx tsx src/cli.ts run --repo ../my-service --ticket tickets/PAY-42.md

npx tsx src/cli.ts status <run-id>
npx tsx src/cli.ts trace <run-id>
npx tsx src/cli.ts ui
```

A ticket can be Markdown:

```markdown
id: PAY-42
# Refunds lose a cent on odd amounts

Refunding $10.01 in two parts returns $10.00.

- [ ] Parts always add up to the refund total
- [ ] Add a test for odd amounts
```

or JSON with `id`, `title`, `body` and optional `acceptanceCriteria`.

A GitHub issue works too: `--issue 42` (a number in the first repo) or `--issue <issue URL>` instead of `--ticket`. Checklist items in the issue become acceptance criteria, and the PR description references the issue without closing it. Anyone who can file an issue can write the ticket text, so only run issues you have read.

## Per-repo configuration

Put `.t2pr.json` in the target repo:

```json
{
  "model": "<model-id>",
  "setup": ["npm", "ci"],
  "commands": { "test": ["npm", "test"], "lint": ["npm", "run", "lint"] },
  "requiredChecks": ["test", "lint"],
  "maxDiffLines": 400,
  "maxSteps": 40,
  "maxFixAttempts": 2
}
```

`writeDenylist` adds to the default protected paths. Set `replaceDefaultDenylist` if tickets must edit something the defaults protect, such as the lockfile.

`setup` runs once in each new worktree. A worktree has no installed dependencies, so most repos need it.

See `src/config.ts` for every option and its default.

## Tests

```bash
npm test
```

The unit tests use a scripted model and a fake agent CLI, so they run offline and cover both engines end to end: the happy path, refused writes, failing checks sent back for a fix, reviewer feedback, a review that can't be parsed, budget limits, resuming after a crash, replaying tools that were saved but never ran, idempotent re-runs, the UI's token and host checks and starting a run from it, tickets across two repos, an outside agent that commits on its own, edits CI config, switches branch or crashes, and secrets not reaching the outside agent.

## Layout

```
src/
  agent.ts       the run: repos, engine, gates, review, fix attempts, commits, PRs
  loop.ts        issues to merged changes, one at a time; merge.ts decides what may merge
  suggest.ts     improvements the loop suggests, from saved runs and outcomes
  notify.ts      macOS notifications when the loop needs a person
  engines/       tool loop on a model API, or an outside agent CLI
  tools/         tools the model can call
  guardrails.ts  budgets, path denylist, command allow list
  workspace.ts   git worktree and path containment
  review.ts      harness gates and the independent review
  state.ts       checkpoints
  trace.ts       JSONL traces
  github.ts      draft PRs, reused if open, linked across repos
  ui/            local web UI: server and a single-file page
  llm/           provider interface: API, CLI-backed reviewer, scripted
evals/           fixture repo, tickets, hidden tests, runner
docs/            architecture and design decisions
```
