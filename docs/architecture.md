# Architecture

```mermaid
flowchart TD
    T[Ticket] --> W[Worktree on a new branch]
    W --> P[System prompt: rules, repo standards, file list]
    P --> L{Model turn}
    L -->|tool call| G[Tool gateway]
    G -->|guardrails| X[(Worktree)]
    G --> R[Tool results]
    R --> S[(Checkpoint)]
    S --> L
    L -->|finish| H[Harness gates]
    H -->|fail| F[Feedback to the model]
    F --> L
    H -->|pass| V[Independent review]
    V -->|request changes| F
    V -->|approve| C[Commit]
    C --> PR[Draft PR, reused if open]
```

## The pieces

**Run loop** (`src/agent.ts`). Calls the model, saves the response, runs the requested tools, saves again, repeats. The model decides what to do next. The loop decides when the work is acceptable.

**Tool gateway** (`src/tools/index.ts`). Eight tools: `list_files`, `read_file`, `search`, `write_file`, `edit_file`, `run_command`, `show_diff` and `finish`. A refused call comes back to the model as an error result with the reason, so it can change course. Output is truncated to keep the context small.

**Guardrails** (`src/guardrails.ts`, `src/workspace.ts`). Path containment, a write denylist, a command allow list and a run budget. They are plain code with unit tests, so they hold whatever the model says.

**Gates and review** (`src/review.ts`). Gates are deterministic: changes exist, protected files are untouched, the diff fits the size limit, required checks pass. The review is a separate model call that sees the ticket and diff only.

**State** (`src/state.ts`). One JSON file per run, written atomically. It holds the full message history, counters, gate results, the review and the commit and PR once they exist.

**Traces** (`src/trace.ts`). Append-only JSONL. One line per event.

**Providers** (`src/llm/`). The loop talks to a small `ModelProvider` interface. One implementation calls the API. The scripted one replays fixed responses for tests.

## Where things live

| Path | Contents |
| --- | --- |
| `$T2PR_HOME/runs/<run-id>/state.json` | Checkpoint |
| `$T2PR_HOME/runs/<run-id>/trace.jsonl` | Trace |
| `$T2PR_HOME/worktrees/<run-id>/` | The agent's working copy |

`T2PR_HOME` defaults to `~/.t2pr`. The run id comes from the repo name and ticket id, so the same ticket always maps to the same run.
