# Architecture

```mermaid
flowchart TD
    T[Ticket] --> W[One worktree per repo, same branch]
    W --> E{Engine}
    E -->|tools| L[Model turn]
    L -->|tool call + repo| G[Tool gateway]
    G -->|guardrails| X[(Worktrees)]
    G --> S[(Checkpoint)]
    S --> L
    E -->|external| A[Agent CLI in the run folder]
    A --> X
    L -->|finish| H[Gates per changed repo]
    A -->|exit 0, branch unmoved| H
    H -->|fail| F[Feedback to the engine]
    F --> E
    H -->|pass| V[One review over all diffs]
    V -->|request changes| F
    V -->|approve| C[One commit per changed repo]
    C --> PR[Draft PR per repo, linked to each other]
```

## The pieces

**Run** (`src/agent.ts`). Opens a worktree per repo, asks the engine to implement the ticket, runs the gates and review, sends problems back to the engine, then commits and opens PRs. The engine decides how to write the code. The run decides when the work is acceptable.

**Engines** (`src/engines/`). `ToolLoopEngine` calls a model, saves the response, runs the requested tools, saves again and repeats until the model calls `finish`. `ExternalAgentEngine` runs a coding agent CLI once per attempt with the ticket and any feedback, then checks that it exited cleanly and left every branch where it was.

**Tool gateway** (`src/tools/index.ts`). Used by the tool loop. Eight tools, each taking a `repo` argument when the run has more than one repo: `list_files`, `read_file`, `search`, `write_file`, `edit_file`, `run_command`, `show_diff` and `finish`. A refused call comes back to the model as an error result with the reason, so it can change course. Output is truncated to keep the context small.

**Guardrails** (`src/guardrails.ts`, `src/workspace.ts`). Path containment, a write denylist, a command allow list and a run budget. They are plain code with unit tests, so they hold whatever the model says.

**Gates and review** (`src/review.ts`). Gates are deterministic and run per changed repo with that repo's config: protected files are untouched, the diff fits the size limit, required checks pass. One more gate checks that something changed at all. The review is a separate call that sees the ticket and the diffs only, labelled by repo.

**State** (`src/state.ts`). One JSON file per run, written atomically. It holds each repo's base commit, branch, commit and PR, plus the message history (tool loop only), counters, pending feedback, gate results and the review.

**Traces** (`src/trace.ts`). Append-only JSONL. One line per event.

**Providers** (`src/llm/`). The tool loop and the reviewer talk to a small `ModelProvider` interface. One implementation calls the API, one sends the prompt to a CLI and reads its output (used for reviews without an API key), and the scripted one replays fixed responses for tests.

## Where things live

| Path | Contents |
| --- | --- |
| `$T2PR_HOME/runs/<run-id>/state.json` | Checkpoint |
| `$T2PR_HOME/runs/<run-id>/trace.jsonl` | Trace |
| `$T2PR_HOME/worktrees/<run-id>/<repo>/` | The agent's working copy of each repo |
| `$T2PR_HOME/config.json` | Per-developer settings: engine, external agent and reviewer commands |

`T2PR_HOME` defaults to `~/.t2pr`. The run id comes from the sorted repo names and the ticket id (`api+web--pay-42`), so the same ticket on the same repos always maps to the same run.

Changes are measured against the commit each branch started from, not against HEAD. That makes it irrelevant whether an engine left its work uncommitted or committed it in pieces: the diff, the gates and the final single commit come out the same.
