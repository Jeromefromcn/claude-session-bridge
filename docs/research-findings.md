# Research findings

Environment inspected: Claude Code CLI `2.1.337` / `2.1.358`, official VS Code extension `2.1.358` on Linux (remote VS Code server), custom Anthropic-compatible router via `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN`.

## `/bg` and background sessions

- `/background` (alias `/bg`) is an interactive-TUI-only (`local-jsx`) slash command in the Claude Code CLI.
- The VS Code extension launches the CLI in SDK/stream-json mode (`--input-format stream-json --output-format stream-json --permission-prompt-tool=stdio ...`). Sending `/bg` in that mode returns:
  `/bg isn't available in this environment.`
  and `slash_commands` does not include `bg`. This is unrelated to which model backend is used.
- The CLI also has a local background service (`claude --bg`, `claude agents`, `claude attach`, `claude logs`, `claude stop`, `claude rm`, `claude respawn`, `claude daemon`). It works locally with the custom router and keeps sessions on the machine.
- However, there is **no headless/extension API** to attach the official extension chat panel to a built-in background session, approve its prompts, or answer its `AskUserQuestion`. `claude attach` is TUI-only.
- Resuming a conversation that is currently running as a background session from a non-interactive / SDK session is rejected (`session_held_by_background`); the official extension cannot live-attach.
- Idle background sessions usually stop after about an hour; conversations are kept and can be reopened.

## Official VS Code extension architecture

- The extension spawns one Claude CLI subprocess per chat session and talks stream-json over stdio.
- Observed launch shape:
  `claude --output-format stream-json --verbose --input-format stream-json ... --permission-prompt-tool=stdio --setting-sources=user,project,local ... --include-partial-messages ... --replay-user-messages`
- The extension reads/writes Claude Code transcripts under `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`; transcripts are also the history source.
- The extension has **no public API** to connect to an externally owned session. In particular:
  - Remote Control requires Anthropic infrastructure and refuses custom `ANTHROPIC_BASE_URL`.
  - Cloud sessions are Anthropic-hosted.
  - Channels are an Anthropic preview feature.
  - None of these work for a self-hosted, no-Anthropic-services setup.

## Process wrapper hook

- The extension exposes `claudeCode.claudeProcessWrapper` (scope: `machine`).
- When set, the extension launches: `wrapper <real-claude-binary> <extension args...>`.
- The wrapper receives the real bundled CLI path as its first argument; fallback behavior exists if the first argument is a flag instead.
- Setting a wrapper causes the extension to disable some features (for example session deletion, programmatic sessions, terminal context tool, telemetry). This is already active on the target machine via an existing direnv wrapper.
- Existing target-machine setup: `~/.vscode-server/data/Machine/settings.json` is symlinked into a dotfiles repo and contains `claudeCode.claudeProcessWrapper` pointing at a direnv wrapper script. Any spike change must back up and restore this setting and must not commit changes to dotfiles.

## Stream-json and SDK protocol notes

- Extension ↔ CLI uses newline-delimited JSON over stdio.
- Host control requests arrive from the CLI as `control_request` frames, with `control_response` sent back. Relevant subtypes observed in the extension bundle include:
  - `can_use_tool`
  - `request_user_dialog`
  - `initialize`, settings/permission updates, etc.
- The CLI accepts `--resume <session-id>` and writes/reads transcripts; resuming a conversation held by another live process fails with `session_held_by_background`.
- Claude Agent SDK supports:
  - streaming input (`query()` with async generator prompt / `ClaudeSDKClient`);
  - session resume by ID;
  - `canUseTool` callback for tool permissions and `AskUserQuestion` (returns allow/deny/`updatedInput`, with `answers` for `AskUserQuestion`);
  - custom environment (`ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`) and executable path.
- Docs:
  - https://code.claude.com/docs/en/agent-sdk/sessions
  - https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode
  - https://code.claude.com/docs/en/agent-sdk/user-input
  - https://code.claude.com/docs/en/agent-sdk/configuration
  - https://code.claude.com/docs/en/agent-view
  - https://code.claude.com/docs/en/sessions
  - https://code.claude.com/docs/en/cross-session-messaging

## Phase 0 capture findings (CLI 2.1.358)

Detailed captured frames, field shapes, and scenarios are in [spike-capture-protocol.md](spike-capture-protocol.md). Key additions verified with the logging wrapper and probe harness:

- Extension launch argv/env shape captured; wrapper receives `<bundled-claude-binary>` first, then CLI args; `cwd` is the workspace folder; `CLAUDE_CODE_ENTRYPOINT=claude-vscode` is set by the extension.
- Initialize flow: client sends `control_request` subtype `initialize`, CLI returns `control_response` with commands/models/session state, then user prompt is sent as `{"type":"user","session_id":"","message":{"role":"user","content":[...]},"parent_tool_use_id":null}`. `system/init` with `session_id` follows the first user frame.
- `can_use_tool` permission request/response shapes captured (allow carries `updatedInput` and `toolUseID`); the CLI echoes accepted `control_response` frames on stdout.
- `AskUserQuestion` is delivered as `can_use_tool` with `tool_name:"AskUserQuestion"` and `requires_user_interaction:true`; allow response adds `updatedInput.answers` keyed by question text.
- A second `initialize` on a live worker succeeds, returns full capabilities, and keeps conversation context; `--resume <provider-session-id>` restores context.
- Resuming an idle session held by another live process succeeded in capture (no `session_held_by_background`); daemon reattach avoids spawning a competing CLI regardless.
- With `--replay-user-messages`, user frames sent into the session are echoed to attached clients, which lets mobile messages appear live in the extension.
- Extension logs confirm resume is passed as the provider session id from the transcript.

## Other findings

- Cross-session messaging sockets (`CLAUDE_CODE_MESSAGING_SOCKET`) can inject plain-text peer messages into a running session, but peer messages are not user consent, cannot approve permissions, and do not support structured `AskUserQuestion` answers. Not a control channel.
- `~/.claude/sessions/<pid>.json` and the daemon roster are internal state; `claude agents --json` is the stable script-facing list for built-in background sessions.
- No-AI-service requirement: when running through a custom router, use the local CLI binary/Agent SDK only and set env such as `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `DISABLE_TELEMETRY=1`, `DISABLE_AUTOUPDATER=1`. Do not rely on Anthropic login.
- Standalone open-source UIs were evaluated and rejected by requirement:
  - CloudCLI (siteboon/claudecodeui): functionally passed custom-router, history, AskUserQuestion, permission, reconnect, and detached-run tests, but is a standalone UI and not acceptable.
  - Happy (slopus/happy), Mobvibe, 247, cc-remote-control-server, etc.: standalone UIs or brittle CLI patching.
- CloudCLI's session synchronizer hardcodes `~/.claude` (`os.homedir()`), ignoring `CLAUDE_CONFIG_DIR`; avoid custom `CLAUDE_CONFIG_DIR` in any design that needs transcript discovery consistent with the CLI.
