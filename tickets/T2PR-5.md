id: T2PR-5
# Continue a run from the web UI

The UI can start runs but not continue them. When a run needs an answer, or its gates failed, the UI only shows a command to copy into a terminal.

Add a way to continue a finished run from its page: a text box for an answer or instruction, and a button. It must do what `t2pr continue <run-id> --message "..."` does in `src/cli.ts`, including collecting CI failures and review comments. Move the shared part out of `src/cli.ts` rather than copying it.

- [ ] Runs with status `needs_input`, `gates_failed`, `failed`, `ready` and `pr_opened` can be continued; a run in progress cannot
- [ ] A run waiting for an answer shows the question above the text box
- [ ] If there is nothing new to act on, the UI says so and the run is left alone
- [ ] A run that never pushed stays local when continued, exactly as in the CLI
- [ ] The new endpoint needs the token and loopback Host like the others, and is refused with `--read-only`, where the form is not shown either
- [ ] The text box keeps its content and focus while the page refreshes every two seconds
- [ ] `t2pr continue` behaves as before
- [ ] Tests cover the endpoint: continuing with a message, nothing new, an unknown run, a run in progress, and read-only
