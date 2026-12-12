id: T2PR-1
# Follow-ups blame the agent for protected files a person changed

`t2pr continue` pulls in commits people pushed to the PR, then runs the gates on everything that differs from the base commit. If a colleague changed a protected file on the PR, such as `.github/workflows/ci.yml` or `AGENTS.md`, the `protected_paths` gate fails as if the agent had done it. The feedback then tells the agent to undo the colleague's work.

During a follow-up, `RepoState.parentSha` holds the PR head the follow-up started from. Files that are identical to that commit were not touched by this follow-up.

The `test_guard` and `no_secrets` gates have the same problem and need the same treatment. `diff_size`, the required checks, the red-green check and the review must keep looking at the whole change.

- [ ] A follow-up passes `protected_paths` when only a person changed a protected file
- [ ] A follow-up still fails `protected_paths` when the agent changes a protected file, including one a person also changed on the PR
- [ ] `test_guard` and `no_secrets` judge only what changed since the follow-up started
- [ ] A first run behaves exactly as before
- [ ] An end-to-end test covers a person's change to a protected file, using the bare remote set up in `test/followup.test.ts`
