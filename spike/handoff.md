# Handoff / next steps

## Current state

- Phase 0 capture tooling and findings are complete through the probe harness:
  - `spike/bin/csb-logging-wrapper.sh`, `spike/src/logging-proxy.mjs`, `spike/src/drive-cli.mjs`.
  - Captured protocol notes in `spike-capture-protocol.md` and updated `research-findings.md`.
  - Phase 0 raw captures were sanitized into `spike-capture-evidence.md` and removed from `~/.local/state/claude-session-bridge/` on 2026-12-28. Capture tooling still writes redacted/truncated NDJSON outside the repo under `~/.local/state/claude-session-bridge/captures/` (mode 0600) if rerun.
- Minimal daemon + bridge wrapper prototype is implemented:
  - `src/daemon/` (`main.mjs`, `daemon.mjs`, `session.mjs`, `history.mjs`, `web.mjs`) owns canonical CLI workers, pending control requests, event logs, and a localhost web server.
  - `src/wrapper/bridge.mjs` + `bin/csb-wrapper.sh` preserve the direnv wrapper behavior, connect to the daemon over a Unix socket, buffer extension stdin until attach, forward stream-json frames, and detach without killing the worker.
  - New sessions, disconnect survival, reattach via `--resume <provider-session-id>` (same live worker, context restored), permission and `AskUserQuestion` resolution, first-valid-response-wins, and dead-worker revival are covered by `node --test test/*.test.mjs` (16 tests passing).
- Minimal phone-first mobile UI is implemented:
  - `web/index.html` served by the daemon; token-free API for session list, bounded paginated history, pending permission/`AskUserQuestion` responses, and sending messages.
  - Default bind is `127.0.0.1:3888`. The daemon is loopback-only with no daemon token; remote access goes through the user's nginx TLS + auth reverse proxy preserving the external `Host` (`proxy_set_header Host $http_host`), with the external hostname listed in `CSB_WEB_ALLOWED_HOSTS` (e.g. `CSB_WEB_ALLOWED_HOSTS=csb.example.ts.net`). Mutating requests require `Content-Type: application/json` and a matching `Origin` when present; unknown `Host` values return 403. The old `<state-dir>/web-token` file is obsolete and no longer generated.
  - Real-CLI E2E verified: mobile message sent while an extension-like client was attached appeared live in that client; transcript history loaded; permission and `AskUserQuestion` answers round-tripped through the daemon.
- Spec 5 hardening/docs are implemented (2026-12-29):
  - Bounded rotating redacted daemon log (5 MiB active, 3 rotated files, `0700` dir / `0600` files; `CSB_LOG_MAX_BYTES`/`CSB_LOG_KEEP_FILES` overrides); wrapper auto-spawn passes `--log`; lifecycle diagnostics (`daemon_start`, `worker_stop_requested`, `daemon_stopped`, fatal error handlers); state-dir permission normalization.
  - Capture proxy size cap (`CSB_CAPTURE_MAX_BYTES`, one final `capture_truncated` marker).
  - Web UI pending prompt area moved immediately above the composer with scroll-on-new behavior.
  - Formal docs: [`docs/deployment.md`](../docs/deployment.md) (docs-only deployment/operations, systemd/nginx reference snippets for `docker-gitops`), [`docs/compatibility.md`](../docs/compatibility.md), and [`docs/verification/spec5-acceptance.md`](../docs/verification/spec5-acceptance.md) (automated results recorded; manual real-extension click-through pending).
  - Cleanup: obsolete `web-token` removed; state dir normalized to `0700`; `bgs-probe/` and its active extension-host proxy processes left untouched (remove the directory after those sessions close).

## Commands

```bash
# Run tests (bridge/prototype + spike capture tests)
cd /home/ubuntu/jerome/claude-session-bridge
npm test
# or: node --test test/*.test.mjs spike/test/*.test.mjs

# Run daemon manually (example; auto-spawned by wrapper if absent)
node src/daemon/main.mjs \
  --socket "$HOME/.local/state/claude-session-bridge/daemon.sock" \
  --log "$HOME/.local/state/claude-session-bridge/daemon.log" \
  --web-bind 127.0.0.1 --web-port 3888

# Open http://127.0.0.1:3888 (no token required on loopback)

# Probe the real CLI through a wrapper
node spike/src/drive-cli.mjs --scenario basic

# Log rotation overrides (optional)
CSB_LOG_MAX_BYTES=5242880 CSB_LOG_KEEP_FILES=3 node src/daemon/main.mjs --log /tmp/daemon.log
```

To use the extension with the bridge, point `claudeCode.claudeProcessWrapper` at `/home/ubuntu/jerome/claude-session-bridge/bin/csb-wrapper.sh` so the extension invokes `csb-wrapper.sh <bundled-claude-binary> <extension args...>`. Preserve the existing direnv wrapper behavior; `bin/csb-wrapper.sh` sources `~/.claude/direnv-load.sh` and resolves the same fallback `claude` on `PATH`.

## Environment notes

- Local Claude Code CLI and official VS Code extension are installed (`2.1.358`) on the remote Linux host; Node `24.14.0` is available via nvm and Node `20.20.2` is the shell default; all scripts run on either.
- The machine's `claudeCode.claudeProcessWrapper` currently still points to the original `/home/ubuntu/.claude/claude-direnv-wrapper.sh`. `~/.vscode-server/data/Machine/settings.json` is a symlink into a dotfiles repo; it was not modified during this work.
- Custom Anthropic-compatible router is at `http://127.0.0.1:3456` via direnv; no Anthropic login/services are used.
- A VS Code extension host and live Claude sessions are running. Do not disrupt them while verifying; do not leave temporary wrapper settings behind.

## Remaining manual verification (real extension UI)

The headless server cannot click the extension webview to open/type in a fresh chat, so the real-extension UI click-through is the one remaining Spec 5 acceptance check. The full Spec 5 checklist (including new pending-prompt placement/scroll and the final daemon build restart gate) is in [`docs/verification/spec5-acceptance.md`](../docs/verification/spec5-acceptance.md) (Task 8); deployment/operations details are in [`docs/deployment.md`](../docs/deployment.md). When a user is at the VS Code UI:

1. Back up the machine settings symlink without editing dotfiles:
   `cp -a ~/.vscode-server/data/Machine/settings.json ~/.vscode-server/data/Machine/settings.json.csb-bak-YYYYMMDD`
2. Make `settings.json` a regular file copy of the dotfiles target with only `claudeCode.claudeProcessWrapper` changed to `/home/ubuntu/jerome/claude-session-bridge/bin/csb-wrapper.sh` (unlink the symlink first; keep the dotfiles target untouched).
3. Start the daemon (or let the wrapper auto-start it). In the extension: open a new chat, send a prompt, trigger a tool permission and `AskUserQuestion`, then reload/reopen the conversation while the daemon holds the session; verify context restores without `session_held_by_background`.
4. Open `http://127.0.0.1:3888` (or Tailscale-only address) and verify sessions/history/prompt/message parity.
5. Restore the exact backup symlink:
   `mv -f ~/.vscode-server/data/Machine/settings.json.csb-bak-YYYYMMDD ~/.vscode-server/data/Machine/settings.json`
   and verify `readlink -f ~/.vscode-server/data/Machine/settings.json` still resolves to the dotfiles file.

## Suggested next steps

1. Complete the manual real-extension click-through above and fill in the results table in `docs/verification/spec5-acceptance.md`; capture any extension-specific hook/control frames observed (e.g., `hook_callback`, `request_user_dialog`) and update `spike-capture-protocol.md`.
2. Copy the systemd user unit and nginx reference snippets from `docs/deployment.md` into `docker-gitops` (actual ops assets live there, not in this repo), set `CSB_WEB_ALLOWED_HOSTS` and `CSB_DAEMON_AUTOSTART=0` appropriately, and keep the daemon loopback-only.
3. After the active VS Code extension-host sessions using `~/.local/state/claude-session-bridge/bgs-probe/` close, remove that remnant directory (do not kill active processes).
4. Follow the upgrade/re-capture process in `docs/compatibility.md` when updating the extension/CLI/Node.

## Safety rules

- Preserve the existing VS Code extension setup; back up and restore machine settings before/after temporary edits.
- Do not modify the user's dotfiles repo permanently.
- Do not commit secrets; redact tokens in any captured logs.
- No Anthropic services/accounts; local harness + custom router only.
