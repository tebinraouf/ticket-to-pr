# Design decisions

Short records of the choices that shape this project and why they were made.

## 1. The model picks commands by name

The model never sends a command line. It sends a name such as `test`, and the harness looks up the argv in `.t2pr.json`. Commands run without a shell.

A model that can build command strings can be talked into building a harmful one, and filtering shell text is a losing game. A fixed list removes the problem instead of trying to detect it. The cost is flexibility: if the agent needs a new command, a person adds it to the config.

## 2. The harness re-runs the checks

When the model calls `finish`, its own claim that tests pass is ignored. The harness runs the required checks again in the worktree and reads the exit code.

Models do report success when tests are failing, or run only part of the suite. Re-running is cheap compared with a broken PR.

## 3. A separate reviewer that sees only the diff

The review call gets the ticket and the diff, and nothing from the agent's conversation. If the reviewer reads the author's explanation first, it tends to agree with it.

The review runs after the deterministic gates, so its tokens are not spent on work that would fail anyway. Unparseable output counts as "request changes".

## 4. Save before acting

The checkpoint is written after the model responds and before its tool calls run. If the process dies in between, the resumed run executes the saved calls instead of asking the model again. A second model call could return a different plan, and the earlier one may already be partly applied.

This only works if every tool is safe to repeat, so each new tool has to be idempotent.

## 5. Draft PRs only

The agent opens draft PRs and never merges. People stay accountable for what ships. The PR body lists gate results, the review verdict, turns, tokens and the run id, so a reviewer can see how the change was made and pull the trace.

## 6. Secrets stay with the harness

Repo commands run with a minimal environment. API keys and GitHub tokens are not inherited. The GitHub token is passed only to the `gh` call that opens the PR. A test script, or anything it installs, cannot read keys that are not there.

## 7. Hidden tests for evals

Eval tickets carry tests the agent never sees. Passing its own tests shows the agent is consistent with itself. Passing hidden tests shows it did what the ticket asked. Each ticket can run several times, because one success says little about a process that varies from run to run.

## 8. A provider interface instead of the SDK in the loop

The loop depends on a small interface. That keeps the guardrails and the loop testable offline with a scripted model, and swapping providers touches one file.

## 9. The engine is replaceable, the harness is not

Writing the code is one step in the run, behind an `Engine` interface. The built-in tool loop is one engine; a coding agent CLI the developer already uses is another. Worktrees, gates, review, fix attempts, commits and PRs belong to the harness and do not change with the engine.

Coding agents improve quickly and teams already pay for one. What they don't provide out of the box is the part a team needs before letting one open PRs: checks it can't skip, a review it can't talk its way past, limits, and a record of what happened. Keeping those in the harness means the agent can be swapped without loosening them.

The trade-off is that an outside agent's own tools are not ours to guard call by call. So the checks that matter for it run on the result: protected paths, diff size, tests, the branch not moving, and the review. The agent also runs with a minimal environment that only passes the variables named in `config.json`.

## 10. One review across all repos, one PR per repo

A ticket that touches an API and its client is one change, even though it lands as two PRs. Gates run per repo because each repo has its own tests and rules. The review sees every diff together, because the likeliest bug in a cross-repo change is the two sides disagreeing, and a reviewer that sees one side can't catch that. PRs stay one per repo so each team reviews and merges in its own repo, and each PR links to the others.

## 11. Diff against the starting commit

Every diff, gate and commit is measured from the commit the branch started at. The tool loop never commits, but an outside agent might, possibly several times. Measuring from the start means both cases produce the same diff, and the final commit squashes whatever the agent did into one reviewable commit.

## 12. A local UI with no build step

The UI is one HTML page served by a small Node server, with no framework and no bundler. It reads the same state and trace files the CLI writes, so it needs no database and shows runs started anywhere. Untrusted text (tickets, diffs, agent output) is always inserted as text, never as HTML.

It can start runs, which means a web page can make the machine run commands. So it binds to 127.0.0.1, every API call needs a random token from the startup link, and the Host header must be a loopback name to block DNS rebinding. `--read-only` removes the start endpoint entirely.

## 13. Follow-ups add commits, never rewrite them

Once a PR is open, people read it and may push to it. A follow-up pulls their commits in, fast-forward only, and puts its own commit on top. If someone rewrote the branch, the run stops and says so.

Feedback counts only from owners, members and collaborators of the repo. On a public repo anyone can comment, and a comment becomes an instruction to the agent.

## 14. Evidence that advises, evidence that blocks

Weakened tests block, because there is rarely a good reason and the agent can undo it. The red-green result and dependency changes only advise: a refactor has no failing test to show, and some tickets need a new dependency. A gate that is often wrong teaches people to ignore gates.

## 15. Limits live outside the repos

Allowed engines, protected paths and daily limits can be set in `$T2PR_HOME/config.json`. A repo's own config cannot loosen them, and the agent never sees a path to that file.

## 16. The loop merges only what is boring

A loop that waits for a person on every change is safe but stalls. One that merges whatever passes will sooner or later merge something its author and reviewer both got wrong. So merging is off by default, needs ten PRs decided by a person first, and then covers only small, tested changes with no sign of risk, reviewed by a different model than the one that wrote them. The risk check for merging searches every changed line, comments included. The "Read first" list skips comments, which is fine for advice, but unusual code could hide a line from it.

When the base branch breaks after its own merge, the loop opens a revert PR and stops. It does not merge the revert: the merge may not be the cause, and a wrong revert makes things worse.

The merge rules and the loop are on this repo's own always-ask list, so the tool cannot loosen them unseen.
