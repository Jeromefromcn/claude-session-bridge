# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

`claude-session-bridge` keeps the **official Claude Code VS Code extension** as the desktop UI while a local daemon owns the actual Claude Code session, so sessions survive extension/VS Code disconnects and a minimal phone-first web UI can view history, answer permission/`AskUserQuestion` prompts, and send follow-up messages.

Status: Phase 0 capture complete via probe harness; minimal daemon + bridge wrapper + phone-first web UI prototype implemented with tests (`npm test` / `node --test test/*.test.mjs spike/test/*.test.mjs`). Real-extension UI click-through remains manual (see `spike/handoff.md`). Layout: `bin/` (bridge wrapper), `src/daemon/` + `src/wrapper/` + `src/shared/`, `web/index.html`, `test/` (bridge/prototype tests), `docs/` (formal), `spike/` (archived Phase 0 docs, capture tooling, and its tests).

## Formal vs spike

- Formal work lives in `docs/`: `requirements/`, `roadmap.md`, `superpowers/specs/`, `superpowers/plans/`. New spec/design/plan documents always go under `docs/superpowers/`, never `spike/`.
- `spike/` is archived Phase 0 material only (findings, capture evidence, capture tooling and its tests, prototype handoff). Do not build formal features there or mix spike tooling into formal paths.
- Prototype bridge code (`bin/csb-wrapper.sh`, `src/daemon/`, `src/wrapper/`, `src/shared/`, `web/`, `test/daemon-bridge.test.mjs`, `test/web-api.test.mjs`, `test/fixtures/fake-worker-cli.mjs`) stays in place as the existing asset for Spec 1–4.
- Roadmap uses Spec 1–5; the Phase 0–3 labels in `spike/design.md` are historical evidence only.

## Hard constraints

- Do not replace the official extension UI with a standalone UI (CloudCLI, Happy, etc. were evaluated and rejected).
- No Anthropic account/services dependencies: no login, Remote Control, cloud sessions, Channels, telemetry, or auto-update. Model traffic goes only through the local Claude Code harness (CLI / Agent SDK) with the custom router via `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN`.
  - Use env such as `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `DISABLE_TELEMETRY=1`, `DISABLE_AUTOUPDATER=1`.
  - Avoid custom `CLAUDE_CONFIG_DIR`; transcripts live under `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl` and tools like CloudCLI hardcode `~/.claude`.
- Do not patch the official extension bundle.
- Never commit secrets or tokens; redact captured logs.
- Keep mobile UI scope minimal: session list/history, permission + `AskUserQuestion` answers, message composer.
- Auth for mobile UI: daemon loopback-only, nginx layer provides TLS + authentication, no daemon token, CSRF guard on API.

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

## Phase workflow (mandatory)

Work is phased; follow `docs/roadmap.md` (formal); `spike/design.md` is archived evidence only. This workflow applies whenever asked to design, implement, or "start" a spec or phase.

1. **Recon.** Read `docs/requirements/requirements.md`, `docs/roadmap.md`, the phase section, relevant `spike/` evidence, and the existing code for the area.
2. **Brainstorm first — no design or plan files yet.** Invoke `superpowers:brainstorming`. Discuss goals, constraints, and 2–3 concrete approaches with the user; get the user's chosen approach in conversation. Do not create a spec/design/plan document before that choice.
3. **Design doc — approval gate.** Write the design under `docs/superpowers/specs/YYYY-MM-DD-<topic>-design.md` (intent, goals/non-goals, approaches considered and chosen, decisions, scope, test plan). Present it and **wait for explicit user approval**. Record `Status: approved` (with date) only after the user explicitly approves; until then it is a draft and not a work order. Do not write the implementation plan or modify production code before approval.
4. **Plan — after approval only.** Once the design is approved, invoke `superpowers:writing-plans` and write `docs/superpowers/plans/YYYY-MM-DD-<topic>.md`. Present the plan and wait for the user to review it and confirm the execution approach (e.g. subagent-driven vs inline) before touching production code.
5. **Implement with TDD.** Invoke `superpowers:test-driven-development`: failing test first, confirm it fails, minimal implementation, full suite green, refactor. Run the full test suite, update roadmap checkboxes/status honestly, and update the handoff/notes.
6. **Unconfirmed documents are inert.** A design or plan marked draft/pending approval, or lacking recorded user approval, must not be used as an approved design or to start implementation. If you find one, tell the user and restart from the appropriate gate (brainstorming or design approval).
7. Do not silently settle roadmap open decisions: propose a choice with reasoning and record it in the spec.
8. Do not commit to `main` unless instructed.

Testing: `npm test` runs both formal and spike tests; formal only is `node --test test/*.test.mjs`; spike/capture tests are `npm run test:spike`.

Testing strategy: unit/integration tests for daemon protocol, replay buffering, permission resolution, wrapper framing; end-to-end against the real extension; custom-router check; log redaction test.

## Environment and safety

- Target host has Claude Code CLI + official VS Code extension (2.1.x) on Linux remote VS Code server, Node 24 available, local Anthropic-compatible router.
- `~/.vscode-server/data/Machine/settings.json` is symlinked into a dotfiles repo and holds `claudeCode.claudeProcessWrapper` pointing at the existing direnv wrapper. Back up machine settings before temporary edits, restore afterwards, and never permanently modify or commit dotfiles.
- Wrapper must preserve the existing direnv behavior so the target machine environment remains correct.

## Documentation map

- `README.md` — goal, non-goals, decisions, architecture summary.
- `docs/requirements/requirements.md` — formal requirements and scope.
- `docs/roadmap.md` — phased spec roadmap.
- `docs/deployment.md` — operator guide (topology, CLI/env contract, systemd/nginx reference snippets, restart policy, secrets hygiene; docs-only).
- `docs/compatibility.md` — Node/extension/CLI support range, upgrade/re-capture process, offline check.
- `docs/verification/` — per-spec verification and acceptance records.
- `docs/superpowers/specs/` — per-spec design docs; `docs/superpowers/plans/` — implementation plans.
- `spike/README.md` — index of archived Phase 0 spike documents.
- `spike/research-findings.md` — verified facts about extension, CLI, wrappers, protocol, evaluated alternatives.
- `spike/design.md` — archived spike requirements, acceptance criteria, architecture, open questions.
- `spike/handoff.md` — prototype state, environment notes, manual verification steps.
