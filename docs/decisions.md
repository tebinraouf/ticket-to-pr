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
