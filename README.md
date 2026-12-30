# claude-session-bridge

[![CI](https://github.com/Jeromefromcn/claude-session-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/Jeromefromcn/claude-session-bridge/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Keep the official Claude Code VS Code extension as the desktop UI while a local daemon owns the actual session, so the session survives disconnects and a minimal mobile web UI can view messages and answer prompts.

**Status:** Specs 1–5 are complete — core session bridge, shared prompt/control-request handling, `/bgs` visibility, minimal mobile web UI/API, and Spec 5 hardening/deployment/compatibility (bounded log rotation, capture size cap, lifecycle diagnostics, docs-only deployment guidance, compatibility notes, and the manual real-extension click-through recorded 2026-12-29; see [docs/roadmap.md](docs/roadmap.md) and [docs/verification/spec5-acceptance.md](docs/verification/spec5-acceptance.md)). Spike-era notes are archived under [spike/](spike/).

## Goal

- Keep the **official Claude Code VS Code extension chat panel** as the desktop client.
- Run Claude Code sessions in a **local, self-hosted daemon** on the remote machine so they continue when VS Code / the extension host disconnects.
- Let the extension **reattach or resume the same session** and reload its context.
- Provide a **minimal phone-first web UI** served by the daemon that only:
  - lists sessions and message history;
  - lets the user answer permission prompts and `AskUserQuestion`;
  - sends follow-up messages.
- Run entirely against a **custom Anthropic-compatible model router** (`ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN`) using only the local Claude Code harness (CLI / Agent SDK). **No dependency on Anthropic services or accounts**: no login, Remote Control, cloud sessions, Channels, telemetry, or auto-update.

## Non-goals

- Replacing the official VS Code extension chat UI with a standalone web/desktop UI.
- Building another agent loop, model proxy, or provider.
- Multi-channel notifications or extensive UI features beyond history and answering prompts.

## Decisions already made

- Standalone UI projects (CloudCLI, Happy, 247, etc.) were evaluated and **rejected** because the official VS Code extension UI must remain the desktop UI.
- The bridge will use the extension's existing `claudeCode.claudeProcessWrapper` hook. The official extension already launches `wrapper <real-claude-binary> <args...>` and speaks stream-json over stdio.
- `/bg` is not usable from the VS Code chat panel because the extension runs the CLI in SDK/stream-json mode; `/bg` is an interactive-TUI-only command.

## Proposed architecture

```
Official VS Code extension chat panel
        |  stream-json over stdio
        v
spike / bridge wrapper (invoked via claudeCode.claudeProcessWrapper)
        |  local Unix socket (NDJSON control + event protocol)
        v
session daemon (owns canonical Claude Code session processes, event log, pending prompts)
        +-- minimal mobile web UI (history + answer permission / AskUserQuestion)
        +-- future clients
```

Key properties:

- Daemon owns each canonical session process (local Claude Code CLI/Agent SDK) independently of any UI connection.
- Wrapper bridges the extension's stdio to the daemon; extension disconnect does not stop the session.
- On extension reconnect/resume, the wrapper attaches to the existing daemon session instead of starting a competing process (`session_held_by_background` must be avoided).
- Permission and `AskUserQuestion` control requests are broadcast to attached clients; the first valid response resolves for everyone.
- Messages sent from mobile are forwarded into the session and visible in the extension.

## Repository layout

```
bin/        wrapper entrypoints invoked by the VS Code extension (bridge + Phase 0 logging)
src/        daemon, session manager, stream-json bridge, protocol helpers, Phase 0 spike tools
web/        minimal phone-first web UI
test/       unit and integration tests
docs/       formal requirements, roadmap, and per-spec design/plan docs
spike/      archived Phase 0 capture evidence, research findings, prototype handoff
```

## Quick start

```bash
# Tests (Node 20+)
node --test test/*.test.mjs

# Daemon (loopback web UI at http://127.0.0.1:3888; no daemon token)
node src/daemon/main.mjs --web-bind 127.0.0.1 --web-port 3888
```

- Point VS Code's `claudeCode.claudeProcessWrapper` at `bin/csb-wrapper.sh` (back up/restore the machine settings symlink; do not edit dotfiles permanently). The wrapper preserves the existing direnv behavior and attaches to the daemon over a Unix socket under the state directory (`CSB_SOCKET` overrides).
- Default state/capture paths are under `~/.local/state/claude-session-bridge/` (logs stay outside the repo; mode 0600; bounded rotation — 5 MiB active log, 3 rotated files).
- The daemon is auto-spawned detached by the wrapper if not already running; keep the web UI on localhost or Tailscale only, never a public port.
- Deployment is docs-only in this repository: see [docs/deployment.md](docs/deployment.md) for topology, systemd/nginx reference snippets (copied into `docker-gitops` later), and operations.

## Documentation

- [docs/requirements/requirements.md](docs/requirements/requirements.md) — current requirements, scope, `/bgs` semantics, and open questions
- [docs/roadmap.md](docs/roadmap.md) — phased spec breakdown for implementation sessions
- [docs/deployment.md](docs/deployment.md) — deployment topology, CLI/env contract, systemd/nginx reference snippets, operations, restart policy, secrets hygiene
- [docs/compatibility.md](docs/compatibility.md) — Node/extension/CLI support range, upgrade/re-capture process, offline check
- [docs/verification/](docs/verification/) — per-spec automated and manual verification records
- [docs/superpowers/specs/](docs/superpowers/specs/) — per-spec design documents
- [docs/superpowers/plans/](docs/superpowers/plans/) — implementation plans
- [spike/README.md](spike/README.md) — archived Phase 0 spike documents (design, findings, capture evidence, handoff)

## Security

- The daemon web server binds loopback only by default (`127.0.0.1:3888`) and has no
  daemon-side token. Remote/phone access must go through an authenticating TLS reverse
  proxy (nginx) that preserves the external `Host` header
  (`proxy_set_header Host $http_host`) and lists the external hostname in
  `CSB_WEB_ALLOWED_HOSTS` (e.g. `CSB_WEB_ALLOWED_HOSTS=csb.example.ts.net`).
- Mutating API requests are guarded against CSRF/DNS rebinding: the `Host` must be
  allowlisted, a present `Origin` must match the `Host` (ports ignored), and `POST`
  requests must use `Content-Type: application/json`.
- Never expose the daemon as a public port. The old
  `~/.local/state/claude-session-bridge/web-token` file is obsolete and no longer
  generated; you may delete it.
- Logs and captures redact tokens and secrets.
- Report vulnerabilities per [SECURITY.md](SECURITY.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup, tests, and ground rules,
and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) for community expectations.

## Related work

- Builds on the official Claude Code VS Code extension's
  `claudeCode.claudeProcessWrapper` mechanism and stream-json protocol.
- Standalone UI projects (CloudCLI, Happy, and similar) were evaluated and rejected
  because the official extension must remain the desktop UI.
- Repository conventions and static open-source files reference
  [claude-code-notify](https://github.com/Jeromefromcn/claude-code-notify) (no runtime
  dependency, no shared code).

## License

[MIT](LICENSE)
