# Spec 5 — Hardening, Deployment and Compatibility Acceptance

- Date: 2026-12-29
- Branch: `spec5-hardening`
- Node: `v20.20.2`
- Environment: local headless Linux host; tests use temp state dirs and fake workers;
  live default state dir at `~/.local/state/claude-session-bridge`; VS Code extension /
  CLI baseline `2.1.358`; local Anthropic-compatible router at `http://127.0.0.1:3456`.
- Spec: [design](../superpowers/specs/2026-12-29-hardening-deployment-compatibility-design.md)
- Plan: [implementation plan](../superpowers/plans/2026-12-29-hardening-deployment-compatibility.md)

## Automated verification

### Commands and results

| Command | Result | Notes |
|---|---|---|
| `node --test test/*.test.mjs` | **PASS** — 125 tests, 125 pass, 0 fail (exit 0) | Formal suite, including new `test/log.test.mjs`, extended `test/daemon-bridge.test.mjs`, `test/web-ui-static.test.mjs`, `test/web-ui-behavior.test.mjs`. |
| `npm test` | **PASS** — 133 tests, 133 pass, 0 fail (exit 0) | Formal suite plus `spike/test/*.test.mjs` (8), including new capture cap/permission tests. |

### Covered automated scenarios

- **Rotating/redacting logger** (`test/log.test.mjs`, `test/redact.test.mjs`):
  `getLogPolicy` defaults/positive-integer env overrides/invalid fallback; rotation at
  injected small limits (`.1`..`.keepFiles`, oldest dropped, each file ≤ max bytes);
  parent dir `0700`, active/rotated files `0600`; redaction preserved across rotated
  files; oversized line written once then rotated on next line; existing loose log file
  tightened to `0600`; unwritable target falls back to redacted stderr without throwing;
  timestamp/redaction format retained.
- **Daemon lifecycle diagnostics/restart** (`test/daemon-bridge.test.mjs`): wrapper
  auto-spawn passes `--log <state-dir>/daemon.log` with `stdio: 'ignore'`; autostarted
  log is `0600` with single `daemon_listening` and `daemon_start node=... protocol=2
  socket=... log_max_bytes=... log_keep_files=...`; graceful stop logs
  `worker_stop_requested session=... signal=SIGTERM`, force-kill fallback, and
  `daemon_stopped`; pre-existing loose state dir (`0775`) normalized to `0700` on
  startup; new daemon after restart has an empty session list while `--resume` creates
  a hidden session (`bgsVisible: false`); stale lock/socket recovery still works.
- **Capture cap/permissions/redaction** (`spike/test/logging-proxy.test.mjs`): capture
  dir `0700`, file `0600`; `CSB_CAPTURE_MAX_BYTES=1200` appends exactly one final
  `{kind: "capture_truncated", limit_bytes: 1200}` record, keeps capture bounded and
  redacted, and continues forwarding all 60 frames; existing redaction, non-JSON,
  exit-code, and oversized-frame tests still pass.
- **Web UI pending prompt placement** (`test/web-ui-static.test.mjs`,
  `test/web-ui-behavior.test.mjs`): `messages` precedes `pendingArea` precedes
  `composer` in HTML; new pending prompt scrolls to the bottom once and repeated
  same-pending polls do not re-scroll; session-switch reset of seen prompt ids.
- **Existing Spec 1–4 regressions**: full formal suite green (protocol, bridge,
  prompt/control-request handling, `/bgs`, history, web API guards/pagination/UI).

## Acceptance criteria mapping

| AC | Summary | Coverage |
|---|---|---|
| AC-1 | New chat through bridge; streaming; no extension patch; `/bgs` command | Relies on Spec 1–3 automated tests and manual real-extension records; Spec 5 re-checks in manual click-through (Task 8). |
| AC-2 | Disconnect/sleep survival; pending prompts in daemon memory | Relies on Spec 1–2 automated tests and manual records. |
| AC-3 | Reattach/resume without held-session error; pending prompt replay | Relies on Spec 1–2 tests/records; restart-hidden-resume behavior verified in `test/daemon-bridge.test.mjs` (Spec 5). |
| AC-4 | Shared permission/`AskUserQuestion` resolution | Relies on Spec 2–4 tests/records. |
| AC-5 | Web message enters session, visible both sides | Relies on Spec 4 tests/records; UI scroll/placement covered by Spec 5 tests. |
| AC-6 | Local harness + custom router only; no Anthropic services; telemetry/auto-update disabled | Directly verified in part by offline-defaults test (`test/daemon-bridge.test.mjs`); real-worker env/socket check recorded in Spec 1 verification; final live confirmation in Task 8 manual click-through. |
| AC-7 | Loopback/nginx auth model, CSRF guards, no secrets in repo/logs/captures | Directly verified by Spec 4 guard tests + Spec 5 redaction/rotation/capture tests + repo/log secret scan below. |
| AC-8 | Daemon independence; documented user-service operation; settings backup/restore; dotfiles untouched | Directly verified by daemon lifecycle tests, docs-only deployment/compatibility docs (`docs/deployment.md`, `docs/compatibility.md`), and manual checks below. |
| AC-9 | `/bgs` visibility lifecycle and pending replay | Relies on Spec 3–4 tests/records; restart-hidden regression covered by Spec 5 `test/daemon-bridge.test.mjs`. |
| AC-10 | Minimal web UI scope | Relies on Spec 4 static/API tests; Spec 5 pending-placement test adds no payload/API change. |

## Manual checks executed

| Check | Result | Observed |
|---|---|---|
| Settings symlink unchanged | **PASS** | `readlink -f ~/.vscode-server/data/Machine/settings.json` = `/home/ubuntu/jerome/docker-gitops/vps_oracle/dotfiles/vscode/machine-settings.json`. |
| No temporary settings backups | **PASS** | No `~/.vscode-server/data/Machine/settings.json.csb-bak-*` files. |
| No raw captures | **PASS** | `~/.local/state/claude-session-bridge/captures` absent. |
| Repo secret-pattern scan | **PASS** | `git grep` for `sk-ant-*`, raw `ANTHROPIC_AUTH_TOKEN=<value>`, and long `Bearer <token>` found only the existing redaction-test literal in `docs/superpowers/plans/2026-12-29-mobile-web-ui.md` (`ANTHROPIC_AUTH_TOKEN=secretvalue` example); no real credentials. |
| Daemon log secret scan | **PASS** | No raw secret patterns in `~/.local/state/claude-session-bridge/daemon.log` (0 matches). |
| State remnant inspection | **PASS** | State dir mode normalized `775` → `700`; `daemon.log`, `daemon.sock`, `daemon.sock.lock` are `600`; obsolete `web-token` removed; `bgs-probe/` (`0700`) and its 5 active `proxy.mjs` processes left untouched (in use by active VS Code extension hosts; remove `bgs-probe/` after those sessions close). No other remnants. |

## Local-router / no-Anthropic-services check

- Automated offline env defaults test passes: wrapper exports
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `DISABLE_TELEMETRY=1`,
  `DISABLE_AUTOUPDATER=1` when unset (`test/daemon-bridge.test.mjs`).
- Spec 1's recorded real-worker check confirmed `ANTHROPIC_BASE_URL=http://127.0.0.1:3456`,
  `ANTHROPIC_AUTH_TOKEN` set (value not logged), no `CLAUDE_CONFIG_DIR`, active worker
  sockets only to `127.0.0.1:3456`, and no token/prompt content in the daemon log
  (`docs/verification/spec1-core-session-bridge.md`).
- Worker env expectation: `ANTHROPIC_BASE_URL` points at the local router,
  `ANTHROPIC_AUTH_TOKEN` is injected by direnv, nonessential traffic/telemetry/
  auto-updater are disabled, and no custom `CLAUDE_CONFIG_DIR` is set. Real manual
  confirmation happens during the Task 8 click-through; no separate headless
  live-model run is required.

## Cleanup record

- Removed obsolete `~/.local/state/claude-session-bridge/web-token` (was present).
- Normalized `~/.local/state/claude-session-bridge` permissions to `0700`
  (was `775`; verified with `stat -c '%a'`).
- Left `~/.local/state/claude-session-bridge/bgs-probe/` and its active `proxy.mjs`
  processes untouched (active VS Code extension hosts use them); delete the directory
  after those sessions close. No processes were killed.
- No other temporary files, raw captures, or temporary machine-settings edits remain.

## Manual real-extension click-through (Task 8)

Status: **pending (Task 8)** — requires the user at the VS Code UI. Before starting,
confirm with the user that no active workers/sessions need to survive, check
`/api/sessions`/`list_sessions`, gracefully stop any old daemon, and confirm the new
daemon build logs `daemon_start node=... protocol=2 ... log_max_bytes=... log_keep_files=...`.

Checklist (from `spike/handoff.md`):

1. Back up the machine settings symlink without editing dotfiles
   (`cp -a ~/.vscode-server/data/Machine/settings.json ...csb-bak-YYYYMMDD`).
2. Replace the symlink with a regular copy of the dotfiles target and change only
   `claudeCode.claudeProcessWrapper` to
   `/home/ubuntu/jerome/claude-session-bridge/bin/csb-wrapper.sh`.
3. Open a new chat in the official extension; confirm normal streaming.
4. Trigger a tool permission request and `AskUserQuestion`; confirm prompt visible and
   answerable in the extension.
5. Send `/bgs` / `/bgs status` / `/bgs on`; confirm feedback in extension chat and
   session appears in the web UI.
6. Open the web UI: session listed, history renders, pending prompt appears near/above
   the composer (not above the history), new pending prompt scrolls into view, answering
   works, follow-up message from web shows in extension/history.
7. Reload/reopen the conversation while the daemon holds the session; confirm
   reattach/context and no `session_held_by_background`; pending prompt replays.
8. Send `/bgs off`; confirm session disappears from web UI while worker/extension
   conversation continues.
9. Confirm no Anthropic services/telemetry: local router env/worker behavior works, no
   login/cloud/auto-update traffic.
10. Restore the exact backup symlink
    (`mv -f ~/.vscode-server/data/Machine/settings.json.csb-bak-YYYYMMDD ~/.vscode-server/data/Machine/settings.json`)
    and verify `readlink -f` resolves to the dotfiles target.

Results to be filled in after execution.
