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

## Short diagnostic captures

Run a separate loopback instance with `CCP_TRAFFIC_LOG=1` and a private
`XDG_STATE_HOME`. Native Claude requests then store the upstream body,
response headers, and a bounded summary of safety verdicts and tool-use IDs
under the regular traffic directory. The relay sends the response unchanged.

Set `CCP_FULL_REQUEST_CAPTURE=1` as well to record complete application-level
HTTP headers and JSON for Messages ingress, native Claude, Codex HTTP and
OpenCode Go HTTP. Auth and cookie headers and structured credential fields in
the body are masked. The full capture can still contain paths, identifiers,
prompts, tool inputs and any secrets embedded in ordinary text. Use synthetic
inputs and disable both switches outside the reproduction. HTTP/2 framing
headers and other transport-added metadata are outside the application capture.
Raine's existing WebSocket capture covers Codex on WebSocket.

Gzip and Brotli responses are decoded only in the bounded capture tap.
Brotli uses brotli-decompressor 6.4.2 (BSD-3-Clause or MIT) and its
alloc-no-stdlib 3.0.0 and alloc-stdlib 0.3.0 dependencies (BSD-3-Clause).

## Per-session Qwen4 shadow review

The Mac service can start the local Qwen4 observer when a completed
safety review arrives from an opted-in Claude Code session. To opt in
for one process, include this header in its environment:

```sh
ANTHROPIC_CUSTOM_HEADERS='x-raine-qwen-shadow: 1' claude --permission-mode auto
```

The same launch works with `--model gpt-6.2-sol` or
`--model opencode-go/deepseek-v4.1-flash`. Keep existing custom headers as
additional newline-separated lines when needed. Raine consumes the flag
locally. A missing flag leaves the session out of shadow review.

The observer forwards no decisions back to the client. It compares Qwen4
with an evaluated Claude inline verdict or a completed standalone
Anthropic classifier score. Native review prompts are reconstructed from
the original message history and matched proposed tool call, using a
local copy of the previously captured standalone rubric. That
reconstruction cannot see Anthropic's internal classifier context.
Standalone comparisons replay the system and conversation content. A
legacy review from a session known to use both Codex and Go is labeled
`codex-and-go` because the caller cannot always be attributed reliably.

The Mac starts an isolated llama.cpp listener on loopback when the first
observation reaches the worker. It releases Qwen4 after two idle minutes.
The queue is bounded and observations can be dropped on overload.
`~/.local/state/claude-code-proxy/qwen-shadow.jsonl` contains decision
comparisons, scores where available, IDs, and latency. It does not
contain request bodies, prompts, command arguments, or credentials.
The worker does not inherit provider API credentials from Raine.

Verification covers requests with and without the opt-in header, byte
preservation for the Claude safety verdict, and live synthetic opt-in
reviews for Claude, Codex, and Go. This remains independent of the
gateway's raw traffic capture settings.
