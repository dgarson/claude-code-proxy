# Local Claude subscription relay

This branch starts from Raine v0.1.52. With
`CCP_CLAUDE_SUBSCRIPTION_PASSTHROUGH=1`, the server requires a loopback
listener and forwards `claude-*` requests on `POST /v1/messages` and
`POST /v1/messages/count_tokens` to `https://api.anthropic.com`.
Claude Code supplies its own subscription bearer token. The relay does
not read or refresh the Claude login, follow upstream redirects, or
record Claude request or response bodies. The original message bytes,
beta values, tool-use IDs, and streaming response bytes are preserved.
Other model IDs use Raine's existing provider routing without the
Claude bearer token.

For normal Claude Code startup, set `ANTHROPIC_BASE_URL` to the
loopback proxy in the user's Claude settings. Keep Claude Code signed
in and leave `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` unset. Named
subagents can choose full routed model IDs, including `gpt-6.2-sol` and
`opencode-go/deepseek-v4.1-flash`.

Native Auto mode verdicts apply to the native Claude route. Codex and
OpenCode Go do not implement Anthropic's server verdict contract.
The relay does not create verdicts or modify tool-use IDs.

## Verification

```sh
cargo test --locked --lib --test smoke_cutover
```

On 2026-12-25, 1,002 library tests and 55 provider smoke tests passed.
An isolated live candidate on a different loopback port also completed
a benign Auto mode command on Claude Sonnet with no classifier warning.
A Claude-led Manual-mode test launched one Codex and one OpenCode Go
subagent, and each returned its expected reply using the existing
subscriptions. Tests used synthetic prompts.
