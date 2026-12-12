# Working on ticket-to-pr

This tool decides whether an agent's change may leave the machine. Treat its checks as security code.

## Rules
- Make the smallest change that does the job. Reuse the helpers in `src/` before writing new ones.
- No new dependencies. `@anthropic-ai/sdk` is the only runtime one.
- Never loosen a gate, a guardrail or a test to make something pass. When unsure, fail closed and say why.
- Everything from a ticket, diff, comment or agent output is untrusted. Never pass it to a shell, and insert it in the UI as text only.
- Run commands through `run` in `src/exec.ts` with an argv list and a minimal environment.

## Style
- TypeScript, ES modules, `.js` in import paths. Plain functions over classes.
- Comments say why, not what. One short doc comment per export.
- Error messages say what went wrong and what to do about it, in plain words.

## Tests
- `npm run typecheck` and `npm test` must pass.
- Tests run offline. Use `ScriptedProvider`, `makeFixtureRepo` and the stand-in `gh` in `test/followup.test.ts`.
- A bug fix comes with a test that fails without it.

## Docs
- Update `README.md` when a command, option or config key changes.
- New fields in saved state must be optional, so runs saved by an older version still load.
