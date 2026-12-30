# Spec 5 — Hardening, Deployment and Compatibility Acceptance

- Date: 2026-12-29
- Branch: `spec5-hardening`
- Node: automated suites on `v20.20.2`; manual click-through daemon `v24.14.0`
- Environment: local headless Linux host; tests use temp state dirs and fake workers;
  live default state dir at `~/.local/state/claude-session-bridge`; VS Code extension /
  CLI baseline `2.1.358`; local Anthropic-compatible router at `http://127.0.0.1:3456`.
- Spec: [design](../superpowers/specs/2026-12-29-hardening-deployment-compatibility-design.md)
- Plan: [implementation plan](../superpowers/plans/2026-12-29-hardening-deployment-compatibility.md)

## Automated verification

### Commands and results

| Command | Result | Notes |
|---|---|---|
| `node --test test/*.test.mjs` | **PASS** — 132 tests, 132 pass, 0 fail (exit 0) | Formal suite, including `test/log.test.mjs`, extended `test/daemon-bridge.test.mjs` (replayed-question answer handling, fresh autostart state dir, force-kill log), `test/web-ui-static.test.mjs`, `test/web-ui-behavior.test.mjs` (session-switch reset). |
| `npm test` | **PASS** — 140 tests, 140 pass, 0 fail (exit 0) | Formal suite plus `spike/test/*.test.mjs` (8), including new capture cap/permission tests. |

### Covered automated scenarios

- **Rotating/redacting logger** (`test/log.test.mjs`, `test/redact.test.mjs`):
  `getLogPolicy` defaults/positive-integer env overrides/invalid fallback; rotation at
  injected small limits (`.1`..`.keepFiles`, oldest dropped, each file ≤ max bytes);
  parent dir `0700`, active/rotated files `0600`; redaction preserved across rotated
  files; oversized line written once then rotated on next line; existing loose log file
  tightened to `0600`; externally removed log file recreated on the next line; recovery
  after a rotation create failure; no throw when stderr write fails; unwritable target
  falls back to redacted stderr without throwing; timestamp/redaction format retained.
- **Daemon lifecycle diagnostics/restart** (`test/daemon-bridge.test.mjs`): wrapper
  auto-spawn passes `--log <state-dir>/daemon.log` with `stdio: 'ignore'`; autostarted
  log is `0600` and fresh state dir is `0700` with single `daemon_listening` and
  `daemon_start node=... protocol=2 socket=... log_max_bytes=... log_keep_files=...`;
  graceful stop logs `worker_stop_requested session=... signal=SIGTERM`,
  `worker_force_kill session=... signal=SIGKILL`, and `daemon_stopped`; pre-existing
  loose state dir (`0775`) normalized to `0700` on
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
  same-pending polls do not re-scroll; switching sessions resets seen prompt ids so
  returning to a session with a pending prompt scrolls to it again.
- **Prompt replay fixes** (`test/daemon-bridge.test.mjs`): answering/resolving a
  prompt broadcasts `control_cancel_request` to all clients (including the answering
  client); replayed extension AskUserQuestion answer text (`Answering your earlier
  question ...` / `... questions:`) is converted to a canonical `control_response`
  for the matching pending question (single, multi-question, multi-select); late
  duplicate replayed-question answer text after resolution is ignored and not
  forwarded to the worker.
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
| Settings symlink restored | **PASS** | `readlink -f ~/.vscode-server/data/Machine/settings.json` = `/home/ubuntu/jerome/docker-gitops/vps_oracle/dotfiles/vscode/machine-settings.json`; temporary settings copy removed and backup symlink restored via `mv -f`. |
| No temporary settings backups | **PASS** | No `~/.vscode-server/data/Machine/settings.json.csb-bak-*` files remain. |
| No raw captures | **PASS** | `~/.local/state/claude-session-bridge/captures` absent. |
| Repo secret-pattern scan | **PASS** | `git grep` for `sk-ant-*`, raw `ANTHROPIC_AUTH_TOKEN=<value>`, and long `Bearer <token>` found only the existing redaction-test literal in `docs/superpowers/plans/2026-12-29-mobile-web-ui.md` (`ANTHROPIC_AUTH_TOKEN=secretvalue` example); no real credentials. |
| Daemon log secret scan | **PASS** | No raw secret patterns in `~/.local/state/claude-session-bridge/daemon.log` (0 matches). |
| State remnant inspection | **PASS** | State dir mode `700`; `daemon.log` `600`; verification daemon stopped cleanly (socket/lock removed; log ends with `daemon_stopped`); obsolete `web-token` removed; temp `/tmp/csb-perm-test.txt` removed; `bgs-probe/` removed after user confirmation. State dir now contains only `daemon.log`. No other remnants. |

## Local-router / no-Anthropic-services check

- Automated offline env defaults test passes: wrapper exports
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `DISABLE_TELEMETRY=1`,
  `DISABLE_AUTOUPDATER=1` when unset (`test/daemon-bridge.test.mjs`).
- Spec 1's recorded real-worker check confirmed `ANTHROPIC_BASE_URL=http://127.0.0.1:3456`,
  `ANTHROPIC_AUTH_TOKEN` set (value not logged), no `CLAUDE_CONFIG_DIR`, active worker
  sockets only to `127.0.0.1:3456`, and no token/prompt content in the daemon log
  (`docs/verification/spec1-core-session-bridge.md`).
- Worker env confirmed on the live verification worker (pid 323858):
  `ANTHROPIC_BASE_URL=http://127.0.0.1:3456`, `ANTHROPIC_AUTH_TOKEN` set (value not
  logged/printed), `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `DISABLE_TELEMETRY=1`,
  `DISABLE_AUTOUPDATER=1`, `CLAUDE_CONFIG_DIR` unset; worker sockets connected only to
  `127.0.0.1:3456`; daemon log secret scan 0 matches.

## Cleanup record

- Removed obsolete `~/.local/state/claude-session-bridge/web-token` (was present).
- Normalized `~/.local/state/claude-session-bridge` permissions to `0700`
  (was `775`; verified with `stat -c '%a'`).
- Restored the machine settings symlink to the dotfiles target and removed the temporary
  backup (`settings.json.csb-bak-20261229`); no temporary settings edits remain.
- Stopped the verification daemon cleanly after the click-through (socket/lock removed;
  log ends with `daemon_stopped`).
- Removed temp probe file `/tmp/csb-perm-test.txt`.
- Removed `~/.local/state/claude-session-bridge/bgs-probe/` after confirming no active
  `proxy.mjs` processes and with user confirmation. No processes were killed.
- No other temporary files, raw captures, or temporary machine-settings edits remain.

## Manual real-extension click-through (Task 8)

Status: **PASS** — completed 2026-12-29 with the user at the VS Code UI on the remote
host using the official extension (`2.1.358`) and the final daemon build.

### Procedure and final build

- Backed up the machine settings symlink as `settings.json.csb-bak-20261229`, replaced
  the symlink with a regular copy of the dotfiles target, and changed only
  `claudeCode.claudeProcessWrapper` to
  `/home/ubuntu/jerome/claude-session-bridge/bin/csb-wrapper.sh`.
- Gracefully stopped the old daemon (PID 100522; no active sessions to preserve after
  user confirmation), then started the final build per `docs/deployment.md` (PID 249752,
  later restarted with fixes as PID 294255, PID 319843). Log confirmed
  `daemon_start node=v24.14.0 protocol=2 socket=/home/ubuntu/.local/state/claude-session-bridge/daemon.sock web=127.0.0.1:3888 log_max_bytes=5242880 log_keep_files=3`
  and `daemon_listening`; state dir `700`, log/socket/lock `600`.
- After the click-through, restored the exact backup symlink and verified
  `readlink -f ~/.vscode-server/data/Machine/settings.json` resolves to the dotfiles
  target; stopped the verification daemon.

### Results

| # | Check | Result | Observed |
|---|---|---|---|
| 1 | New chat streams through bridge | **PASS** | New chat initialized and streamed normal replies through the wrapper/daemon. |
| 2 | Tool permission prompt | **PASS** | Manual permission mode: `Write` prompt appeared and was allowed in the extension (`control_response_accepted ... subtype=can_use_tool`); `/tmp/csb-perm-test.txt` contained `ok` (file later removed). |
| 3 | `AskUserQuestion` prompt | **PASS** | Question card rendered, selected `Blue`, submitted, and worker received the answer. |
| 4 | `/bgs` visibility commands | **PASS** | `/bgs status` reported hidden; `/bgs on` showed feedback and web API listed the session (`bgsVisible:true`). |
| 5 | Web UI pending prompt placement and answer | **PASS** | Session list/history rendered; pending prompt appeared below history and above composer; new prompt scrolled into view; answering from web was accepted (`client=web`). |
| 6 | Web UI follow-up message | **PASS** | Message sent from web composer appeared in extension chat and history. |
| 7 | Reload/reconnect and pending prompt replay | **PASS** (after fixes) | Reload/reopen reattached to the same live worker (`reason=reattach`), context retained, no `session_held_by_background`, pending prompt replayed. Initially required two submits; fixed (see issues below) and re-verified both reload and non-reload AskUserQuestion resolve on one submit. |
| 8 | `/bgs off` | **PASS** | Session disappeared from web UI/API while extension conversation continued. |
| 9 | Local router / no Anthropic services | **PASS** | Worker env/sockets local-router only (see local-router check above); offline defaults set; no Anthropic login/cloud/auto-update traffic observed. |
| 10 | Settings restore and cleanup | **PASS** | Symlink restored to `/home/ubuntu/jerome/docker-gitops/vps_oracle/dotfiles/vscode/machine-settings.json`; no backup or temp probe files remain; daemon stopped cleanly. |

### Issues found during manual verification and fixed

| Finding | Fix | Verification |
|---|---|---|
| After reload, answering a replayed prompt did not clear the extension prompt until a second submit | Root cause 1: daemon excluded the answering connection from `control_cancel_request` broadcasts. Fix `d590e1f`: broadcast cancel to all clients. | Test updated/renamed (`answering or resolving a prompt cancels the prompt on all clients`); full suite green. |
| Still required two submits because the extension webview reconstructs an unanswered `AskUserQuestion` from the transcript as a local replay card in addition to the daemon-replayed live `control_request`; the first submit sends a user text message (`Answering your earlier question ...`) instead of a control response | Root cause 2: local replay card answer was forwarded as a plain user message. Fix `ab781f6`: daemon intercepts that exact extension answer text when it matches a pending `AskUserQuestion` record, converts it to a canonical `control_response`, resolves/cancels the live card; late duplicates after resolution are ignored. | 3 new tests (`replayed AskUserQuestion answer text...`, multi-question/multi-select, late ignored); full formal 128/128 and `npm test` 136/136 green; manual re-verification PASS for reload and non-reload. |

## Amendment — 2026-12-30 (wrapper compatibility changes)

Row 9 above records the earlier offline defaults (`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`).
Per [requirements-change-2026-12-30.md](../requirements/requirements-change-2026-12-30.md),
that default was removed because it altered Claude Code auto-mode behavior and could not
be overridden by the caller; only `DISABLE_TELEMETRY=1` and `DISABLE_AUTOUPDATER=1`
remain wrapper defaults. Reattach/revive latest-env behavior, cross-cwd resume probe,
and daemon-direct-exec fallback are recorded in
[change-2026-12-30-wrapper-compatibility.md](change-2026-12-30-wrapper-compatibility.md).
