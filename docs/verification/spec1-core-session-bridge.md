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
| `node --test test/*.test.mjs` | **PASS** — 33 tests, 33 pass, 0 fail (exit 0) | Formal suite: `protocol.test.mjs` (6), `daemon-bridge.test.mjs` (23), `web-api.test.mjs` (4). |
| `npm test` | **PASS** — 39 tests, 39 pass, 0 fail (exit 0) | Formal suite plus `spike/test/*.test.mjs` (6). |

### Covered automated scenarios

- Protocol v2 helpers: version bump, provider session id extraction from initialize/control frames, revive arg normalization, line-length env parsing.
- Wrapper direnv sourcing and fallback to `claude` on `PATH` when `$1` is a flag; binary/argv preservation.
- Single-instance daemon ownership: second daemon exits 0 with `daemon_already_running`; stale socket/lock recovery after SIGKILL; concurrent wrapper autostart yields one daemon and two workers; daemon outlives detached clients.
- New session streaming, disconnect survival, in-flight turn completion with no client, reattach to same worker without `session_held_by_background`.
- Provider session id capture from the initialize response and blank-session reattach; `--session-id` sessions matched by provider id; unknown `--resume` creates a new session from transcript.
- Canonical session metadata (`id`, `providerSessionId`, `cwd`, `pid`, `alive`, `initialized`, `attachedClients`, `pendingRequests`, `createdAt`, `updatedAt`, `bgsVisible: false`, `workerExit`), `list_sessions`/`session_info` on attached and unattached connections, `request_id` echo, protocol mismatch rejection, `attach_ok` metadata.
- Worker exit lifecycle: state cleared, pending prompts dropped, `worker_exit` broadcast, `workerExit` metadata; spawn failure reports `error` then `worker_exit` (`code: 127`) and wrapper exits non-zero.
- Revive policy: dead known session revives with normalized `--resume <providerId>` preserving other flags; dead session with no provider id refuses revive; revive/spawn errors return protocol `error`.
- Reattach replay ordering: pending control request replayed only after the client's initialize `control_response`, exactly once; resolved requests are not replayed.
- Stream robustness: malformed client/worker JSON, unknown frame types, partial lines, CRLF; client invalid daemon-protocol JSON returns error and keeps connection usable.
- Line-length caps: oversized client line returns `line too long` and closes only that connection; oversized worker stdout terminates the worker with `error` then `worker_exit` (`code: 1`) and `alive: false`, `pendingRequests: 0`.
- Secret hygiene: daemon log does not contain env token values or prompt text.
- Existing prototype behavior kept: first valid control response wins and broadcasts resolution; invalid/late responses ignored; `AskUserQuestion` and `request_user_dialog` forwarding; concurrent independent sessions; web API/token flow.

## Manual real-extension verification

Status: **PENDING** — requires a user at the VS Code UI on the remote host (headless server cannot click the extension webview).

### Procedure

Back up the machine settings symlink without editing dotfiles, and restore it exactly afterwards:

```bash
SETTINGS="$HOME/.vscode-server/data/Machine/settings.json"
STAMP="$(date +%Y%m%d)"
DOTFILES_TARGET="$(readlink -f "$SETTINGS")"
cp -a "$SETTINGS" "$SETTINGS.csb-bak-$STAMP"
readlink "$SETTINGS.csb-bak-$STAMP"   # expect: points at the dotfiles file

# Replace the symlink with a regular file copy; edit ONLY claudeCode.claudeProcessWrapper.
rm "$SETTINGS"
cp "$DOTFILES_TARGET" "$SETTINGS"
chmod u+w "$SETTINGS"
# Set claudeCode.claudeProcessWrapper to:
#   /home/ubuntu/jerome/claude-session-bridge/bin/csb-wrapper.sh
```

Start the daemon (or let the wrapper auto-spawn it):

```bash
cd /home/ubuntu/jerome/claude-session-bridge
node src/daemon/main.mjs \
  --socket "$HOME/.local/state/claude-session-bridge/daemon.sock" \
  --log "$HOME/.local/state/claude-session-bridge/daemon.log" \
  --web-bind 127.0.0.1 --web-port 3888
```

Inspect the daemon log:

```bash
tail -n 100 ~/.local/state/claude-session-bridge/daemon.log
```

Restore the exact backup symlink after all checks:

```bash
mv -f "$SETTINGS.csb-bak-$STAMP" "$SETTINGS"
readlink -f "$SETTINGS"   # must equal "$DOTFILES_TARGET"
```

Also confirm no temporary settings file remains and the dotfiles repo is unchanged:

```bash
ls -l "$HOME/.vscode-server/data/Machine/settings.json"
```

### Checklist

| # | Check | Steps | Expected observation | Result |
|---|---|---|---|---|
| 1 | New chat streams through bridge | Reload VS Code window so the wrapper setting applies; open a new chat; send a prompt that streams text and a tool call; answer a permission prompt and an `AskUserQuestion` prompt. | Text/tool frames stream normally; permission and `AskUserQuestion` prompts render and can be answered; `/bgs` is not present (Spec 3). Daemon log shows one `worker_start` for the session. | PENDING |
| 2 | Disconnect / reload survives and reattaches | With a session open, send a long-running turn; reload/reopen the VS Code window (or disconnect the extension host) while the worker stays alive; reopen the conversation. | Turn completes without a client attached; resume attaches to the same worker/context; no `session_held_by_background` error; daemon log shows `reason=reattach` and no second `worker_start` for that session. | PENDING |
| 3 | Pending prompt replayed after handshake | Trigger a permission or `AskUserQuestion` prompt, leave it unanswered, reload/reopen the VS Code window, resume the conversation. | The pending prompt appears after the initialize handshake and remains answerable; answering resolves the turn normally; daemon log shows the prompt replayed once. | PENDING |
| 4 | Worker kill revives from transcript | While a session is open, kill its worker process (`kill -9 <worker pid>` from `daemon.log`, or stop it externally). Then resume/reopen the conversation in VS Code. | Daemon records `worker_exit`; next resume starts a replacement worker with `--resume <provider-session-id>` (`reason=revive`); conversation context is restored from the local transcript and continues. | PENDING |
| 5 | Router-only / no Anthropic services | Verify environment/services and inspect logs during checks 1–4. | Traffic goes only to the local router (`ANTHROPIC_BASE_URL=http://127.0.0.1:3456` via direnv); no Anthropic login/Remote Control/cloud session; `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `DISABLE_TELEMETRY=1`, `DISABLE_AUTOUPDATER=1`; no custom `CLAUDE_CONFIG_DIR`; transcripts remain under `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`; daemon log contains no env tokens, prompt text, or raw frame payloads. | PENDING |

### Recorded manual observations

_Pending manual run (Task 12). Any captured new control frames must be redacted of secrets before recording._

### Overall result

**PENDING** manual real-extension verification.
