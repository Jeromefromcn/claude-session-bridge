# Phase 0 capture evidence (sanitized summary)

Status: **sanitized evidence summary** extracted from the raw Phase 0 captures.
Raw capture files were stored outside the repo and deleted on 2026-12-28; this
document and [spike-capture-protocol.md](spike-capture-protocol.md) /
[research-findings.md](research-findings.md) are the retained evidence.

## Provenance

- Captured: 2026-12-26
- Claude Code CLI: `2.1.358`
- Official VS Code extension: `2.1.358`
- Node.js used by capture wrapper: `v20.20.2`
- Host: Linux remote host; cwd during captures: `claude-session-bridge` repo
- Model path: local custom Anthropic-compatible router via
  `ANTHROPIC_BASE_URL=http://127.0.0.1:3456` and `ANTHROPIC_AUTH_TOKEN`
  (token value redacted; no Anthropic login/services)
- Capture tooling: `spike/bin/csb-logging-wrapper.sh`, `spike/src/logging-proxy.mjs`,
  `spike/src/drive-cli.mjs`
- Raw records were redacted/truncated NDJSON with fields such as `dir` (`in`/`out`),
  `frame`, `summary`, `ts`, plus launch metadata `argv`, `cwd`, selected `env`,
  `real_binary`, `pid`/`ppid`, `node_version`.

No prompt text, assistant text, token values, or session IDs are reproduced in this
document. Field names and behavior are preserved; values are elided where not needed.

## Scenario matrix

| Scenario | Launch difference | Records | Observed behavior |
|---|---|---:|---|
| basic | extension-shaped argv | 23 | initialize -> control_response success -> `system/init` -> stream/assistant frames -> `user` echo (`--replay-user-messages`) -> `result` success |
| basic (repeat) | extension-shaped argv | 32 | Same shape as basic; initialize response included 31 slash commands |
| question | extension-shaped argv | 36 | `AskUserQuestion` arrived as `control_request` subtype `can_use_tool`, `requires_user_interaction: true`; allow response carried `updatedInput` with answers; CLI echoed accepted `control_response`; `result` success |
| permission | `--setting-sources=local --permission-mode=default` | 37 | Completed with `result` success; no `can_use_tool` was emitted in this run (tool auto-approved in captured environment) |
| permission-write | `--setting-sources=local --permission-mode=default` | 28 | `Write` emitted `can_use_tool`; allow response included `behavior`, `updatedInput`, `toolUseID`; CLI echoed accepted response; `result` success |
| resume | `--resume <provider-session-id>` | 16 | Prior context restored; `result` success |
| double-init | extension-shaped argv | 28 | Two `initialize` control requests on the same live worker both succeeded; conversation context retained; `result` success |
| double-init-resume | two `initialize` requests + `--resume <id>` | 25 | Both initialize requests succeeded; resume worked; `result` success |
| hold-test/holder | extension-shaped argv, worker kept alive | 23 | First session completed and stayed alive for the hold window |
| hold-test/resumer | `--resume <same-provider-session-id>` while holder alive | 16 | Resume succeeded and returned prior context; no `session_held_by_background` observed; `result` success |

## Launch shape observed

Extension-shaped argv used in captures:

```
--output-format stream-json --verbose --input-format stream-json
--max-thinking-tokens=31999 --permission-prompt-tool=stdio
--setting-sources=user,project,local --permission-mode=default
--include-partial-messages --replay-user-messages --no-chrome
```

Permission runs used `--setting-sources=local --permission-mode=default`.
Resume runs appended `--resume <provider-session-id>`.

Observed environment keys included `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`
(redacted), `ANTHROPIC_DEFAULT_*_MODEL`, `CLAUDE_AGENT_SDK_VERSION`,
`CLAUDE_CODE_ENTRYPOINT=claude-vscode`, `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING`,
`CLAUDE_CODE_MAX_CONTEXT_TOKENS`, `CLAUDE_CODE_QUESTION_PREVIEW_FORMAT`,
`CLAUDE_CODE_MESSAGING_SOCKET` / `CLAUDE_CODE_MESSAGING_TOKEN` (values redacted),
direnv variables (`DIRENV_*`, `BASH_ENV`), and normal `PATH`/`HOME`/`PWD`/`USER`.

## Key frame shapes (field names only)

### Initialize request (`in`)

```json
{
  "type": "control_request",
  "request_id": "<id>",
  "request": {
    "subtype": "initialize",
    "hooks": {},
    "sdkMcpServers": [],
    "supportedDialogKinds": [],
    "agentSdkVersion": "0.3.358"
  }
}
```

A minimal initialize works with these fields. The real extension supplies hook
callbacks; captured probe runs used `hooks: {}`.

### Initialize response (`out`)

`control_response` with `response.subtype: "success"` and an inner object containing
(at least):

```
account, agents, analytics_disabled, available_output_styles, capabilities,
claude_code_version, commands, current_permission_mode, fast_mode_state,
feedback_mode, hook_on_failure_supported, hooks_applied,
hooks_when_unanswered_kept, host_worded_ask_rules, host_worded_asks,
ide_rc_auto_enable_gate, models, other_hook_ask_outranks_host, output_style,
pid, remote_control_auto_connect_default, remote_control_auto_enable,
remote_control_auto_on_by_default, remote_control_available, sandbox_enabled,
session_state, user_output_styles_dir, work_in_flight
```

- `commands` was a 31-item array of slash-command descriptors (e.g. `compact`,
  `clear`, `goal`, `usage`, plus plugin/installed commands). Built-in `bg` /
  `/background` was not available in this stream-json mode (see
  [research-findings.md](research-findings.md)).

### User message frame (`in`)

```json
{
  "type": "user",
  "session_id": "",
  "message": { "role": "user", "content": [{ "type": "text", "text": "<elided>" }] },
  "parent_tool_use_id": null
}
```

With `--replay-user-messages`, the CLI also emitted a `user` frame containing the
echoed user content on `out`.

### System init (`out`)

`type: "system"`, `subtype: "init"`; observed keys included:

```
additional_directories, agents, analytics_disabled, apiKeySource, capabilities,
claude_code_version, cwd, fast_mode_state, mcp_servers, memory_paths,
messaging_socket_path, model, original_cwd, output_style, per_turn_effort_active,
permissionMode, plugins, product_feedback_disabled, sandbox_enabled,
served_by_anthropic, session_id, skills, slash_commands, startup_timing,
subtype, terminal_slash_commands, tools, type, ultrathink_available,
ultrathink_typed_raises, uuid, view_mode, written_at
```

This frame supplies the provider `session_id` used later for `--resume`.

### Permission request: `Write` (`out`)

```json
{
  "type": "control_request",
  "request_id": "<id>",
  "request": {
    "subtype": "can_use_tool",
    "tool_name": "Write",
    "display_name": "Write",
    "tool_use_id": "call_<elided>",
    "input": { "file_path": "<elided>", "content": "<elided>" },
    "description": "<elided>",
    "decision_reason": "<elided>",
    "decision_reason_type": "workingDir",
    "permission_suggestions": []
  }
}
```

Allow response (`in`, then echoed by CLI on `out`):

```json
{
  "type": "control_response",
  "response": {
    "subtype": "success",
    "request_id": "<same-id>",
    "response": {
      "behavior": "allow",
      "updatedInput": { "file_path": "<elided>", "content": "<elided>" },
      "toolUseID": "call_<elided>"
    }
  }
}
```

Deny response shape used `behavior: "deny"`, `message`, `interrupt`, `toolUseID`.

### Permission request: `AskUserQuestion` (`out`)

`AskUserQuestion` was delivered as `control_request` subtype `can_use_tool` with
`tool_name: "AskUserQuestion"`, `requires_user_interaction: true`, and
`input.questions[0]` keys:

```
header, multiSelect, options, question
```

The allow response carried the original input plus `updatedInput.answers` keyed by
the full question text (arrays for multi-select). The CLI accepted it and returned a
normal `tool_result`; `result` followed with subtype `success`.

### Tool results / assistant frames

- Assistant output arrived as `assistant` frames and partial `stream_event` frames
  (`message_start`, `content_block_start`, `content_block_delta`,
  `content_block_stop`, `message_delta`, `message_stop`).
- Tool results arrived as `type: "user"` frames containing `tool_result` blocks.
- `result` frame keys included `type`, `subtype`, `is_error`, `num_turns`,
  `session_id`, `result`, `stop_reason`, `duration_ms`, `usage`, `total_cost_usd`,
  and timing/build detail fields. Captured runs ended with `subtype: "success"`,
  `is_error: false`.

## Retained conclusions relevant to the bridge

1. Wrapper receives `<real-claude-binary> <extension args...>` and can leapfrog the
   extension's stdio stream-json protocol.
2. The extension-facing flow starts with `initialize` control request/response, then
   a user frame; `system/init` yields the provider session id.
3. Control requests (`can_use_tool` for tools and `AskUserQuestion`) are answered
   with `control_response`; accepted responses are echoed by the CLI, which provides
   a shared resolution signal.
4. A second `initialize` on a live worker succeeds with full capabilities and keeps
   conversation context; `--resume <provider-session-id>` restores prior context.
5. `--replay-user-messages` makes user frames injected by another client visible to
   attached extension clients.
6. A concurrent `--resume` of a session held by another live CLI succeeded in the
   captured non-TUI environment (no held-session error observed); the bridge still
   avoids spawning competing workers by attaching to its live daemon session.
7. Extension transcripts live under
   `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`; no custom
   `CLAUDE_CONFIG_DIR` was used.

## Not verified by these captures

- Real VS Code webview UI click-through (manual verification remains documented in
  [handoff.md](handoff.md)).
- Whether pending control requests are preserved across process kill/restart or an
  idle-timeout stop (in-memory pending state is not persisted in the prototype).
- Later extension/CLI versions beyond `2.1.358`.
