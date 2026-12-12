id: T2PR-3
# Choose the engine from past results

Teams with several agents configured have to guess which one to use. The saved runs already show which one delivers in a given repo.

Add `--engine auto` to `t2pr run`. It picks, among the engines the machine can use, the one with the highest share of delivered runs in the ticket's repos.

- [ ] Candidates are `external` if `externalAgent` is set, every entry in `agents`, and `api` if an API key is set
- [ ] Only finished runs that touched at least one of the ticket's repos count; `running` and `needs_input` runs do not
- [ ] An engine needs at least 5 such runs to be compared
- [ ] If no engine has enough runs, the choice is the same as without `--engine`
- [ ] On a tie, the engine with more runs wins
- [ ] The command prints which engine it picked and the numbers behind it
- [ ] The README and `--help` describe it
