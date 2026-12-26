# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

`claude-session-bridge` keeps the **official Claude Code VS Code extension** as the desktop UI while a local daemon owns the actual Claude Code session, so sessions survive extension/VS Code disconnects and a minimal phone-first web UI can view history, answer permission/`AskUserQuestion` prompts, and send follow-up messages.

Status: Phase 0 capture complete via probe harness; minimal daemon + bridge wrapper + phone-first web UI prototype implemented with tests (`node --test test/*.test.mjs`). Real-extension UI click-through remains manual (see `docs/handoff.md`). Layout: `bin/` (wrappers), `src/daemon/` + `src/wrapper/` + `src/shared/` + `src/spike/`, `web/index.html`, `test/`, `docs/`.

## Hard constraints

- Do not replace the official extension UI with a standalone UI (CloudCLI, Happy, etc. were evaluated and rejected).
- No Anthropic account/services dependencies: no login, Remote Control, cloud sessions, Channels, telemetry, or auto-update. Model traffic goes only through the local Claude Code harness (CLI / Agent SDK) with the custom router via `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN`.
  - Use env such as `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `DISABLE_TELEMETRY=1`, `DISABLE_AUTOUPDATER=1`.
  - Avoid custom `CLAUDE_CONFIG_DIR`; transcripts live under `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl` and tools like CloudCLI hardcode `~/.claude`.
- Do not patch the official extension bundle.
- Never commit secrets or tokens; redact captured logs.
- Keep mobile UI scope minimal: session list/history, permission + `AskUserQuestion` answers, message composer.
- Auth for mobile UI: local token/password, localhost or Tailscale-only; no public port.

## Architecture (planned)

```
Official VS Code extension chat panel
  |  stream-json over stdio (extension runs `wrapper <real-claude-binary> <args...>`)
  v
bridge wrapper (via claudeCode.claudeProcessWrapper)
  |  local Unix socket, NDJSON protocol
  v
session daemon
  |-- canonical session worker (real Claude CLI in stream-json mode or Agent SDK)
  |-- event log / replay buffer / pending control requests
  |-- session registry (extension session id, provider session id, cwd, model, status)
  +-- minimal mobile web server + future clients
```

Key mechanics:

- The extension spawns one CLI subprocess per chat using stream-json over stdio; observed args include `--output-format stream-json --verbose --input-format stream-json --permission-prompt-tool=stdio --setting-sources=user,project,local --include-partial-messages --replay-user-messages`.
- `claudeCode.claudeProcessWrapper` (machine scope) makes the extension launch `wrapper <real-claude-binary> <args...>`. It disables some extension features (session deletion, programmatic sessions, terminal context tool, telemetry). The target machine already has a direnv wrapper configured.
- `/bg` is interactive-TUI-only and unavailable in the extension's SDK/stream-json mode. Built-in background sessions cannot be attached to the extension, and resuming a held session fails with `session_held_by_background` — the wrapper must intercept before that.
- Control requests (`can_use_tool`, `request_user_dialog`, etc.) arrive as `control_request` frames and are answered with `control_response`; daemon broadcasts them to all clients, first valid response wins, resolution is broadcast.
- Extension has no public API for externally owned sessions; the wrapper/daemon must emulate the extension-facing handshake on reattach without double-initializing the worker.

## Development approach

Work is phased; follow `docs/design.md`:

- **Phase 0 (next step)**: capture real extension ↔ CLI protocol traffic with a pass-through logging wrapper before writing the bridge. Do not guess protocol details the capture can answer. Record findings in `docs/research-findings.md` or `docs/spike-capture-*.md`.
- **Phase 1**: minimal daemon + wrapper (new session, disconnect survival, reattach).
- **Phase 2**: prompts + mobile UI.
- **Phase 3**: hardening, service setup, security.

Testing strategy (once code exists): unit/integration tests for daemon protocol, replay buffering, permission resolution, wrapper framing; end-to-end against the real extension; custom-router check; log redaction test.

## Environment and safety

- Target host has Claude Code CLI + official VS Code extension (2.1.x) on Linux remote VS Code server, Node 24 available, local Anthropic-compatible router.
- `~/.vscode-server/data/Machine/settings.json` is symlinked into a dotfiles repo and holds `claudeCode.claudeProcessWrapper` pointing at the existing direnv wrapper. Back up machine settings before temporary edits, restore afterwards, and never permanently modify or commit dotfiles.
- Wrapper must preserve the existing direnv behavior so the target machine environment remains correct.

## Documentation map

- `README.md` — goal, non-goals, decisions, architecture summary.
- `docs/research-findings.md` — verified facts about extension, CLI, wrappers, protocol, evaluated alternatives.
- `docs/design.md` — requirements, acceptance criteria, component responsibilities, phase plan, open questions.
- `docs/handoff.md` — current state, environment notes, immediate next steps.
