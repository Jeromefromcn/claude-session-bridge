# Phase 0 protocol capture

Captured on 2026-12-26 against Claude Code CLI `2.1.358` and official VS Code extension `2.1.358` on Linux (remote VS Code server), using the local custom Anthropic-compatible router (`ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN`). All traffic used the local CLI only; no Anthropic login or cloud service was involved.

## Capture tooling

- `spike/bin/csb-logging-wrapper.sh` — pass-through wrapper with the same direnv behavior as the existing wrapper (sources `~/.claude/direnv-load.sh`). It resolves the real binary (`$1` if executable, else `claude` on `PATH`) and runs `spike/src/logging-proxy.mjs`.
- `spike/src/logging-proxy.mjs` — spawns the real CLI, forwards stdin/stdout/stderr byte-for-byte, and writes redacted, truncated NDJSON frame records (`in` = client to CLI, `out` = CLI to client) plus argv and selected env keys to `~/.local/state/claude-session-bridge/captures/` (mode 0600, outside the repo).
- `spike/src/drive-cli.mjs` — probe harness that launches the wrapper with extension-shaped argv and drives real stream-json turns (initialize, user frames, permission/AskUserQuestion responses, resume, reinitialize, disconnect).
- `spike/test/logging-proxy.test.mjs` — verifies byte-exact passthrough, frame logging, redaction/truncation, exit-code propagation, and wrapper resolution.

Capture logs can contain conversation text; they are stored outside the repo and must not be committed. Auth tokens and token-like values are redacted. The raw captures from this run were summarized into [spike-capture-evidence.md](spike-capture-evidence.md) and deleted on 2026-12-28; the notes below retain the findings.

## Extension launch shape

Observed running CLI process launched by the official extension through `claudeCode.claudeProcessWrapper`:

```
<wrapper> <bundled-claude-binary> \
  --output-format stream-json --verbose --input-format stream-json \
  --max-thinking-tokens=31999 --permission-prompt-tool=stdio \
  --setting-sources=user,project,local --permission-mode=auto \
  --allow-dangerously-skip-permissions --include-partial-messages \
  --debug --debug-to-stderr --enable-auth-status --no-chrome \
  --replay-user-messages
```

- The first wrapper argument is the bundled CLI executable path; arguments after it are the CLI args.
- `cwd` is the workspace/project folder.
- Selected env observed: `CLAUDE_CODE_ENTRYPOINT=claude-vscode`, `CLAUDE_CODE_MAX_CONTEXT_TOKENS`, `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=true`, `CLAUDE_CODE_QUESTION_PREVIEW_FORMAT=markdown`, model overrides `ANTHROPIC_DEFAULT_*_MODEL`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN` (redacted), direnv variables, and normal `PATH`/`HOME`/`PWD`.
- `--permission-mode=auto --allow-dangerously-skip-permissions` come from this machine's user settings (`defaultMode: auto`, `allowDangerouslySkipPermissions: true`). Under `--setting-sources=local` and `--permission-mode=default`, Write prompts went through `can_use_tool`; Bash `printf` was auto-approved by the CLI in the captured environment.
- Extension log confirms resume uses the provider session id: `... resume: d70f440f-94b7-462a-b23d-7663cd5e0807`.

## Stream-json sequence (new conversation)

Client → CLI (`in`):

1. `{"type":"control_request","request_id":"...","request":{"subtype":"initialize", ...}}`
   - Fields accepted by CLI 2.1.358: `subtype`, `hooks`, `sdkMcpServers`, `sdkMcpServerConfigs`, `sdkMcpServerManifests`, `jsonSchema`, `systemPrompt`, `appendSystemPrompt`, `supportedDialogKinds`, `agentSdkVersion`, and other SDK launch fields. A minimal `initialize` with `hooks:{}`, `sdkMcpServers:[]`, `supportedDialogKinds:[]`, `agentSdkVersion:"0.3.358"` succeeds.
   - The real extension sends PreToolUse/PostToolUse hook callbacks in `initialize`; the SDK builds those callback IDs (`hook_0`, ...) and expects CLI `control_request` subtype `hook_callback` responses.
2. After the initialize response, SDK sends the user prompt:
   `{"type":"user","session_id":"","message":{"role":"user","content":[{"type":"text","text":"..."}]},"parent_tool_use_id":null}`

CLI → client (`out`):

1. `system`/`hook_started`, `system`/`hook_response` (when hooks run)
2. `control_response` for initialize:
   `{"type":"control_response","response":{"subtype":"success","request_id":"...","response":{...}}}`
   - Response object includes `commands`, `agents`, `output_style`, `models`, `account`, `pid`, `claude_code_version`, `current_permission_mode`, `hooks_applied`, `hook_on_failure_supported`, `feedback_mode`, `analytics_disabled`, `sandbox_enabled`, `session_state`, `capabilities`, `work_in_flight`, `host_worded_asks`, etc.
3. `system`/`init` (after first user frame): `session_id`, `model`, `permissionMode`, pid metadata. This `session_id` is the provider session id used later with `--resume`.
4. `system`/`status`, `system`/`thinking_tokens`, partial `stream_event` frames (`message_start`, `content_block_start`, `content_block_delta`, `content_block_stop`, `message_delta`, `message_stop`), `assistant` frames with `message.content` text/tool_use blocks.
5. With `--replay-user-messages`, the CLI echoes the user frame (`type:"user"`) back to the client.
6. Tool results arrive as `type:"user"` frames containing `tool_result` blocks.
7. Final `result` frame: `{"type":"result","subtype":"success","is_error":false,"num_turns":N,"session_id":"...","result":"..."}`.

## Control requests and responses

- Permission prompt (`can_use_tool`):
  ```json
  {"type":"control_request","request_id":"<uuid>","request":{
    "subtype":"can_use_tool","tool_name":"Write","display_name":"Write",
    "input":{"file_path":"/tmp/..."},"description":"...",
    "permission_suggestions":[...],"decision_reason":"...",
    "decision_reason_type":"workingDir","tool_use_id":"call_..."
  }}
  ```
  Response:
  ```json
  {"type":"control_response","response":{
    "subtype":"success","request_id":"<uuid>",
    "response":{"behavior":"allow","updatedInput":{...},"toolUseID":"call_..."}
  }}
  ```
  Deny uses `{"behavior":"deny","message":"...","interrupt":false,"toolUseID":"..."}`.
- `AskUserQuestion` in CLI 2.1.358 arrives as `control_request` subtype `can_use_tool` with `tool_name:"AskUserQuestion"` and `requires_user_interaction:true`; `input.questions[]` contains `question`, `header`, `options:[{label,description}]`, `multiSelect`.
  - Answer by allowing with `updatedInput` equal to the original input plus `answers` keyed by the full question text, e.g. `{"Which color do you prefer?":"Red"}` (arrays for multi-select). The CLI accepts this and returns a normal `tool_result`.
  - `request_user_dialog` exists in the protocol (`dialog_kind`, `payload`, `tool_use_id`) and is handled generically by the daemon, but was not emitted for this AskUserQuestion scenario in 2.1.358.
- Accepted `control_response` frames are echoed by the CLI on stdout as `type:"control_response"` with the same `request_id`; clients should treat this as the shared resolution signal (and a late response with the same request id must be ignored).
- The CLI also sends `control_cancel_request` for in-flight control requests that are no longer active.

## Reinitialize, resume, and concurrency findings

- Sending a second `control_request` subtype `initialize` on an already-running worker succeeds and returns a full success response; conversation context remains intact when resumed with `--resume <session-id>`. The extension SDK itself has a `reinitialize()` path that sends `initialize({first:false})`.
- `--resume <session-id>` restores prior context; asking "What did I ask you before?" returned the prior prompt's answer.
- Resuming an idle session while another process still had the session's CLI alive succeeded in the capture (no `session_held_by_background`). Prior research notes background-held sessions can reject resume; the daemon avoids competing processes by matching `--resume <id>` to the live daemon session before spawning anything.

## Findings relevant to the bridge

- The extension has no public API to attach to an externally-owned session; the wrapper must speak the same stream-json protocol on stdio and present the extension-facing handshake.
- Because the CLI accepts reinitialize on a live worker, reattach forwards the new extension `initialize` to the same worker instead of spawning a second CLI; this also refreshes hook callbacks and settings. No second worker process is started.
- The daemon owns the worker stdin/stdout; when the extension wrapper disconnects, the daemon keeps the worker and its pending control requests alive. On reattach, pending unresolved `control_request` frames are replayed to the new client.
- A user message injected from the web API is forwarded as a normal `user` frame; with `--replay-user-messages`, the CLI echoes it and all assistant frames to the attached extension client, so the extension sees mobile messages live. The transcript on disk also contains the turn for later history.
- Extension history is read from `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`; the bridge does not set a custom `CLAUDE_CONFIG_DIR`.
- Features disabled by `claudeProcessWrapper` in the extension bundle include session deletion, programmatic sessions, terminal context tool, and telemetry; these are acceptable for the bridge requirements.

## Not captured automatically

The headless server session cannot click the VS Code webview to open a fresh chat and type prompts. The capture above was produced by the probe harness using the observed extension argv and SDK frame shapes. A real-extension UI click-through remains a manual verification step; see `handoff.md` for the temporary settings backup/restore procedure. All temporary settings changes must restore the original symlink and must never be committed to dotfiles.
