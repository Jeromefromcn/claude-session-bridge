# Spec 1 — Core Session Bridge Verification

- Date: 2026-12-28
- Branch: `spec1-core-session-bridge`
- Node: `v20.20.2` (shell default; Node 24 also available on the host)
- CLI/extension baseline: `2.1.358`
- Spec: [design](../superpowers/specs/2026-12-28-core-session-bridge-design.md)
- Plan: [implementation plan](../superpowers/plans/2026-12-28-core-session-bridge.md)

## Automated verification

### Commands and results

| Command | Result | Notes |
|---|---|---|
| `node --test test/*.test.mjs` | **PASS** — 43 tests, 43 pass, 0 fail (exit 0) | Formal suite: `protocol.test.mjs` (6), `daemon-bridge.test.mjs` (33), `web-api.test.mjs` (4). |
| `npm test` | **PASS** — 49 tests, 49 pass, 0 fail (exit 0) | Formal suite plus `spike/test/*.test.mjs` (6). |

### Covered automated scenarios

- Protocol v2 helpers: version bump, provider session id extraction from initialize/control frames, revive arg normalization, line-length env parsing.
- Wrapper direnv sourcing and fallback to `claude` on `PATH` when `$1` is a flag; binary/argv preservation; offline env defaults (`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `DISABLE_TELEMETRY=1`, `DISABLE_AUTOUPDATER=1`) when unset.
- Single-instance daemon ownership: second daemon exits 0 with `daemon_already_running`; stale socket/lock recovery after SIGKILL; concurrent starts against a stale lock/socket leave exactly one owner (abstract instance lock plus ownership-checked lock file); concurrent wrapper autostart yields one daemon and two workers; daemon outlives detached clients.
- New session streaming, disconnect survival, in-flight turn completion with no client, reattach to same worker without `session_held_by_background`.
- Provider session id capture from the initialize response and blank-session reattach; `--session-id` sessions matched by provider id; unknown `--resume` creates a new session from transcript.
- Canonical session metadata (`id`, `providerSessionId`, `cwd`, `pid`, `alive`, `initialized`, `attachedClients`, `pendingRequests`, `createdAt`, `updatedAt`, `bgsVisible: false`, `workerExit`), `list_sessions`/`session_info` on attached and unattached connections, `request_id` echo, protocol mismatch rejection, `attach_ok` metadata.
- Worker exit lifecycle: state cleared, pending prompts dropped, `worker_exit` broadcast, `workerExit` metadata; spawn failure reports `error` then `worker_exit` (`code: 127`) and wrapper exits non-zero.
- Revive policy: dead known session revives with normalized `--resume <providerId>` preserving other flags; dead session with no provider id refuses revive; revive/spawn errors return protocol `error`.
- Reattach replay ordering: pending control request replayed only after the client's initialize `control_response`, exactly once; resolved requests are not replayed; two clients attaching to the same pending request both receive handshake-ordered replay.
- Revive detaches lingering clients from the dead session; late worker stderr after overflow is ignored; resolved and canceled pending request ids are pruned from per-connection tracking.
- Extension `end_session` control request is intercepted by the daemon (success response returned to the requesting client) and never forwarded to the worker, keeping the worker alive across extension host reload/close.
- Stream robustness: malformed client/worker JSON, unknown frame types, partial lines, CRLF; client invalid daemon-protocol JSON returns error and keeps connection usable.
- Line-length caps: oversized client line returns `line too long` and closes only that connection; wrapper rejects oversized stdin lines before forwarding; oversized worker stdout terminates the worker with `error` then `worker_exit` (`code: 1`) and `alive: false`, `pendingRequests: 0`.
- Daemon shutdown waits for session workers, force-kills SIGTERM-ignoring workers after 2 s, removes socket/lock, and flushes the log stream before exit.
- Secret hygiene: daemon log does not contain env token values or prompt text.
- Existing prototype behavior kept: first valid control response wins and broadcasts resolution; invalid/late responses ignored; `AskUserQuestion` and `request_user_dialog` forwarding; concurrent independent sessions; web API/token flow.

## Manual real-extension verification

Status: **PASS** — completed on 2026-12-28 at the VS Code UI on the remote host using the official extension (`2.1.358`) and a new window opened on `/home/ubuntu/jerome/employment-alten-socgen`.

### Procedure used

1. Back up the machine settings symlink as `settings.json.csb-bak-20261228`; verify backup still points at the dotfiles target.
2. Replace the symlink with a regular copy of the dotfiles target and change only `claudeCode.claudeProcessWrapper` to `/home/ubuntu/jerome/claude-session-bridge/bin/csb-wrapper.sh`.
3. Start the daemon on the default socket with `--log ~/.local/state/claude-session-bridge/daemon.log --web-bind 127.0.0.1 --web-port 3888`.
4. Run the checks below at the VS Code UI with a new window/chat on the workspace folder.
5. Stop the daemon, remove temporary check files, restore the exact backup symlink, and verify `readlink -f` resolves to the dotfiles target and the dotfiles checksum is unchanged.

### Results

| # | Check | Result | Observed |
|---|---|---|---|
| 1 | New chat streams through bridge | **PASS** | New chat streamed normally through the wrapper (`worker_start` + `session_initialized` in daemon log). In Manual permission mode, `Write` showed an approval prompt and executed after approval (`control_response_accepted subtype=can_use_tool`). `AskUserQuestion` rendered the question card, accepted `Blue`, and showed the chosen answer. `/bgs` is not present (Spec 3). In Auto mode tool calls are auto-approved by the extension CLI flags (`--permission-mode=auto`). |
| 2 | Disconnect / reload survives and reattaches | **PASS** | Reloading the window while a turn was in flight intercepted `end_session`, detached the client, kept the same worker alive (`reason=reattach`, same worker pid), and the turn continued with no client attached; reopening the conversation restored context (earlier color answer retained) and showed the completed `done` reply. No `session_held_by_background`. |
| 3 | Pending prompt replayed after handshake | **PASS** | With `Write` permission pending (`pendingRequests: 1`, `alive: true`), reload/reopen replayed the pending prompt after initialize on the same live worker; approving it after reattach created the target file. A second reload/test also replayed once more without duplicating. |
| 4 | Worker kill revives from transcript | **PASS** | `SIGKILL` of the worker produced `worker_exit code=null signal=SIGKILL`; reopening the conversation used `reason=revive` and started a replacement worker with normalized `--resume bbcf5933-6a59-421a-aeaa-1752445ae6bd`, same provider session id, context retained. |
| 5 | Router-only / no Anthropic services | **PASS** | New worker environment after wrapper fix: `ANTHROPIC_BASE_URL=http://127.0.0.1:3456`, `ANTHROPIC_AUTH_TOKEN` set (value not logged), `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `DISABLE_TELEMETRY=1`, `DISABLE_AUTOUPDATER=1`, no `CLAUDE_CONFIG_DIR`. Active worker sockets went only to `127.0.0.1:3456`. Daemon log contains no token values or prompt text. Transcript stored at `~/.claude/projects/-home-ubuntu-jerome-employment-alten-socgen/<session-id>.jsonl`. |

### Issues found during manual verification and fixed

| Finding | Fix | Verification |
|---|---|---|
| Extension sends `control_request` subtype `end_session` when the window reloads/closes; daemon forwarded it to the CLI, which exited (`code 143`) and cleared pending prompts | Daemon intercepts `end_session`, returns a success `control_response` to that client, and does not forward it to the worker (commit `6247c67`) | Unit/integration test added; manual reload/pending replay/kill checks re-run PASS |
| Wrapper did not set offline env defaults; worker opened connections to `api.anthropic.com` | Wrapper exports `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, `DISABLE_TELEMETRY`, `DISABLE_AUTOUPDATER` defaulting to `1` when unset (commit `9857173`) | Test added; manual verification of new worker env/sockets PASS |

### Post-review minor hardening

Fixed with tests: revive detaches lingering clients; late stderr from a terminated worker is ignored; per-connection pending id tracking is pruned on resolve/cancel; wrapper caps buffered stdin lines before forwarding; daemon shutdown waits for worker exit with SIGKILL fallback and flushes logs; nonexistent-binary wrapper test waits deterministically; duplicate ping branch and direct provider-map set removed; two-client replay coverage added.

Intentionally deferred: PID-reuse false positive on stale lock (Spec §4.1 requires refusing a live pid) and incremental byte-length accounting for near-cap lines (performance optimization only; enforced cap still bounds memory).

### Recorded manual observations

- No secrets or raw prompt content were captured; only frame types/subtypes and session ids from daemon logs were inspected.
- Extension control-request subtypes observed during manual checks: `mcp_message`, `hook_callback`, `can_use_tool`, `end_session`.
- Settings restore verified: `readlink -f ~/.vscode-server/data/Machine/settings.json` equals `/home/ubuntu/jerome/docker-gitops/vps_oracle/dotfiles/vscode/machine-settings.json`, and the dotfiles target sha256 remained `1a19861c3256cf3426975137e2ff96d7c4ab54dee9f1dbddce2abfa6c372b599`.

### Overall result

**PASS** — automated suites green and manual real-extension checklist complete.

### Amendment — 2026-12-30 (wrapper compatibility changes)

Earlier PASS rows above record the environment at the time of that verification.
Following [requirements-change-2026-12-30.md](../requirements/requirements-change-2026-12-30.md),
the wrapper no longer exports `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`; that variable
is caller-side (direnv/machine env), while `DISABLE_TELEMETRY=1` and
`DISABLE_AUTOUPDATER=1` defaults remain. Reattach/revive use the latest attach
environment per the wrapper compatibility design; see
[change-2026-12-30-wrapper-compatibility.md](change-2026-12-30-wrapper-compatibility.md).
