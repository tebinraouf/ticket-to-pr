id: T2PR-2
# Read token counts from agent CLIs

Runs on the external engine report no tokens, so `t2pr stats` can't show their cost and token limits don't apply to them. Many agent CLIs can print one JSON object with the answer and the token usage.

Add an optional `json` setting to `ExternalCommand` in `src/config.ts` that says where to find them, as dot-separated paths:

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

Several paths are added together. Use it in both places that run an external command: the engine in `src/engines/external.ts` and the review provider in `src/llm/external.ts`.

- [ ] With `json` set, the summary, question and review verdict are read from the text at `json.text`
- [ ] Tokens from the engine and the reviewer count toward the run's usage and its token budget
- [ ] If the output is not JSON, or has no text at that path, the run fails with a message that names the setting
- [ ] A missing or non-numeric token field counts as zero
- [ ] Without `json`, nothing changes
- [ ] The README documents the setting
