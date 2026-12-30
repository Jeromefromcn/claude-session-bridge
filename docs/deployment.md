# Deployment and Operations Guide

Status: formal operator documentation for Spec 5 (2026-12-29).

This guide is **docs-only delivery**: it describes the supported deployment and
provides reference snippets to copy into the user's `docker-gitops` repository later.
No systemd units, nginx configs, or install scripts are shipped in this repository.

## 1. Topology

- **Single local Linux user** (confirmed for MVP); one daemon per state directory
  (enforced by the single-instance lock and socket ownership checks).
- Official Claude Code VS Code extension -> `claudeCode.claudeProcessWrapper` ->
  `bin/csb-wrapper.sh` -> bridge wrapper -> local Unix socket -> session daemon.
- The daemon owns one canonical Claude Code CLI worker per session and survives
  extension/VS Code disconnects.
- The daemon web server binds **`127.0.0.1:3888`** only by default. It has no
  daemon-side token.
- Remote/phone access is **only** through an nginx TLS + auth reverse proxy. nginx must
  preserve the external `Host` header (`proxy_set_header Host $http_host`), and the
  external hostname must be listed in `CSB_WEB_ALLOWED_HOSTS`.
- Reach nginx only via a Tailscale IP or SSH tunnel/localhost. **Never expose a public
  port** and never expose the daemon port directly.
- Worker environment (including the local router `ANTHROPIC_BASE_URL` /
  `ANTHROPIC_AUTH_TOKEN` from direnv) arrives through the extension-attached wrapper
  environment on each session. The daemon itself needs no router credentials.

## 2. CLI flags and environment contract

Daemon CLI flags (`src/daemon/main.mjs`):

| Flag | Meaning |
|---|---|
| `--socket <path>` | Daemon Unix socket path (default `CSB_SOCKET` or `<state-dir>/daemon.sock`). |
| `--log <file>` | Log file path; enables built-in bounded rotation. Without it, logs go to stderr. |
| `--web-bind <addr>` | Web server bind address (default `127.0.0.1`). |
| `--web-port <port>` | Web server port (default `3888`). |
| `--no-web` | Disable the web server. |
| `--help`, `-h` | Print usage and exit. |

Environment variables:

| Variable | Component | Meaning |
|---|---|---|
| `CSB_STATE_DIR` | wrapper/daemon | Override default state directory (`~/.local/state/claude-session-bridge`). |
| `CSB_SOCKET` | wrapper/daemon | Override daemon socket path. |
| `CSB_WEB_ALLOWED_HOSTS` | daemon web | Comma-separated allowlisted external `Host` names (e.g. `csb.example.ts.net`). |
| `CSB_DAEMON_AUTOSTART=0` | wrapper | Disable wrapper auto-spawn; wrapper connects to an existing daemon and falls back to direct CLI execution (degraded, one stderr diagnostic) when the daemon is unreachable. |
| `CSB_MAX_LINE_BYTES` | wrapper/daemon | Override maximum NDJSON line size (default 32 MiB; positive integer). |
| `CSB_LOG_MAX_BYTES` | daemon logger | Active log file size limit before rotation (default 5 MiB; positive integer; invalid values fall back to default). |
| `CSB_LOG_KEEP_FILES` | daemon logger | Number of rotated log files kept (default 3; positive integer; invalid values fall back to default). |
| `CSB_BRIDGE_DEBUG=1` | wrapper | Write bridge debug lines to stderr. |
| `CSB_DIRENV_LOAD` | wrapper script | Path to direnv load script (default `~/.claude/direnv-load.sh`). |
| `CSB_NODE` | wrapper script | Node executable used to launch the bridge. |
| `CSB_BRIDGE` | wrapper script | Path to `src/wrapper/bridge.mjs`. |
| `CSB_CAPTURE_DIR`, `CSB_CAPTURE_MAX_BYTES` | spike capture proxy only | Capture directory (default `~/.local/state/claude-session-bridge/captures`, independent of `CSB_STATE_DIR`; override with `CSB_CAPTURE_DIR`) and per-file cap (default 16 MiB). Experimental diagnostics only. |

## 3. Paths and permissions

- State directory: `~/.local/state/claude-session-bridge` (or `CSB_STATE_DIR`) —
  **`0700`**. The daemon normalizes a pre-existing loose state directory to `0700` at
  startup (best-effort; failure logs `permissions_warn` and continues).
- `daemon.sock` — `0600`.
- `daemon.sock.lock` — `0600`.
- `daemon.log` — `0600`; rotated files `daemon.log.1` .. `daemon.log.3` — `0600`.
  Rotation defaults: active file max **5 MiB**, keep **3** rotated files (oldest dropped).
  The logger tightens an existing loose log file to `0600` on first write.
- Captures (experimental spike tooling only): `~/.local/state/claude-session-bridge/captures`
  directory `0700` (fixed default; does not follow `CSB_STATE_DIR`; `CSB_CAPTURE_DIR` overrides),
  capture files `0600`, per-file cap `CSB_CAPTURE_MAX_BYTES` default 16 MiB with one
  final `capture_truncated` record. Captures are optional diagnostics; **delete them
  after sanitization**.
- Claude Code transcripts remain under `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`;
  do not set a custom `CLAUDE_CONFIG_DIR`.

## 4. systemd user unit reference snippet

Copy and adapt into `docker-gitops`; the actual unit lives in `docker-gitops`, not in
this repository. Use an absolute Node path (nvm example) or an explicit `PATH`.

```ini
[Unit]
Description=Claude Session Bridge daemon
After=network.target

[Service]
Type=simple
# Use the absolute node path, e.g. the nvm Node 24 binary, and adjust the repo checkout path:
ExecStart=%h/.nvm/versions/node/v24.14.0/bin/node %h/claude-session-bridge/src/daemon/main.mjs --socket %h/.local/state/claude-session-bridge/daemon.sock --web-bind 127.0.0.1 --web-port 3888
# Alternative: ExecStart=/usr/bin/env node ... with Environment=PATH=%h/.nvm/versions/node/v24.14.0/bin:/usr/local/bin:/usr/bin:/bin
Restart=on-failure
TimeoutStopSec=10
# Non-secret settings only. Router credentials are NOT placed in this unit.
Environment=CSB_WEB_ALLOWED_HOSTS=csb.example.ts.net
# Set CSB_DAEMON_AUTOSTART=0 in the extension/worker environment (e.g. via direnv)
# when systemd owns the daemon, so the wrapper cannot auto-spawn a competing unmanaged daemon.
# Logging: with no --log, stderr goes to journald (journald rotation). To use file
# logging with built-in rotation, add --log %h/.local/state/claude-session-bridge/daemon.log.

[Install]
WantedBy=default.target
```

- No router secrets or tokens in the unit. Worker environment comes from direnv through
  the extension-attached wrapper env on each session; the daemon itself needs no router
  credentials.
- Setting `CSB_DAEMON_AUTOSTART=0` avoids the wrapper auto-spawning an unmanaged daemon
  while systemd manages the service; if the systemd daemon is unavailable, the wrapper
  runs the real CLI directly in degraded mode (no persistence, web UI, `/bgs`, or shared
  prompts) and prints one stderr diagnostic.
- Worker environment comes from the extension-attached wrapper env. `DISABLE_TELEMETRY=1`
  and `DISABLE_AUTOUPDATER=1` default in the wrapper; `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`
  is not set by the wrapper (set it explicitly via direnv/machine env for strict offline
  hardening; with `ANTHROPIC_BASE_URL` and Claude Code v2.1.319+ it removes the
  auto-mode fallback classifier).
- On a live reattach whose relevant env changed, the daemon restarts the worker with
  `--resume` (pending prompts cleared as `worker_exit`, in-flight turn interrupted,
  other attached windows receive `worker_exit`; `/bgs` state and history retained).
  Volatile plumbing keys are ignored; `CLAUDE_CONFIG_DIR`/`HOME` changes never trigger
  a restart and keep recorded values on resume. See `docs/compatibility.md`.
- Actual unit files belong in `docker-gitops`.

## 5. nginx reference snippet

Copy and adapt into `docker-gitops`; the actual config lives in `docker-gitops`, not in
this repository. Provide TLS + auth (e.g. `auth_basic` or the existing auth layer) and
preserve the external `Host`.

```nginx
server {
    listen 443 ssl;
    server_name csb.example.ts.net;

    ssl_certificate     /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;

    # Authentication layer (example: basic auth; use the existing auth mechanism)
    auth_basic           "claude-session-bridge";
    auth_basic_user_file /path/to/htpasswd;

    client_max_body_size 2m;

    location / {
        proxy_pass http://127.0.0.1:3888;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
}
```

- The external hostname (`csb.example.ts.net` above) must be listed in
  `CSB_WEB_ALLOWED_HOSTS` on the daemon.
- `client_max_body_size 2m` is above the API's 1 MiB request limit.
- Never expose the daemon port (`3888`) directly; expose only nginx, reachable via
  Tailscale IP or SSH tunnel/localhost.
- Actual nginx configs belong in `docker-gitops`.

## 6. Operations

### systemd-managed

```bash
systemctl --user daemon-reload
systemctl --user enable --now claude-session-bridge.service
systemctl --user status claude-session-bridge.service
systemctl --user stop claude-session-bridge.service
systemctl --user restart claude-session-bridge.service
journalctl --user -u claude-session-bridge.service -f
```

### Manual start

```bash
node src/daemon/main.mjs \
  --socket "$HOME/.local/state/claude-session-bridge/daemon.sock" \
  --log "$HOME/.local/state/claude-session-bridge/daemon.log" \
  --web-bind 127.0.0.1 --web-port 3888
```

Open `http://127.0.0.1:3888` locally (no token required on loopback), or the
nginx/Tailscale URL for remote access.

### Auto-spawn

- If no daemon is listening on the socket, the wrapper spawns one detached with
  `--socket <socket> --log <state-dir>/daemon.log` and `stdio: 'ignore'`.
- Set `CSB_DAEMON_AUTOSTART=0` (in the extension/direnv environment) when systemd owns
  the daemon so the wrapper never starts a competing unmanaged daemon. If the daemon
  is down, the wrapper falls back to direct CLI execution (degraded; stderr diagnostic
  once, no `/bgs`/web UI/persistence/shared prompts); the fallback session is not
  adopted when the daemon restarts.

### Log inspection

```bash
tail -n 100 ~/.local/state/claude-session-bridge/daemon.log
ls -la ~/.local/state/claude-session-bridge/
```

With systemd/journald logging (no `--log`), use `journalctl --user -u ...`. Logs are
redacted before writing; rotated files keep the same redaction and `0600` permissions.

### Troubleshooting checklist

1. Service status: `systemctl --user status claude-session-bridge.service` (or check the
   lock PID in `daemon.sock.lock`).
2. Startup log: look for `daemon_listening socket=... pid=...` followed by
   `daemon_start node=... protocol=2 socket=... web=... log_max_bytes=... log_keep_files=...`;
   web failures log `web_start_failed`.
3. Stop/worker diagnostics: `daemon_stopping`, `signal=...`,
   `worker_stop_requested session=... signal=SIGTERM`,
   `worker_force_kill session=... signal=SIGKILL`, `worker_exit`, `daemon_stopped`.
4. Socket probe: confirm the socket exists and accepts connections, and that the lock
   PID is alive.
5. Web errors: `403` for unknown `Host` or mismatched `Origin`, `415` for non-JSON
   `POST`; verify `CSB_WEB_ALLOWED_HOSTS` and that nginx forwards the external `Host`.
6. Stale lock/socket after crash or reboot: the next daemon start cleans up stale
   lock/socket files automatically (ownership checked); do not delete a live daemon's
   lock.
7. Permission warnings: `permissions_warn path=... message=...` indicates the state
   directory could not be normalized to `0700`; fix ownership/mode manually.

## 7. Restart/reboot recovery

Policy (Option A — minimal, documented; no new persistence):

- **Graceful daemon stop/restart** (`SIGTERM`/`SIGINT`/`SIGHUP`, systemd stop): the
  daemon stops accepting connections, sends `SIGTERM` to every live worker (`SIGKILL`
  after a 2 s fallback), closes the log, and exits. All sessions, pending prompts,
  in-flight turns, and `bgsVisible` state are lost.
- **Crash/kill or host reboot:** the same observable result; the next daemon start
  cleans the stale lock/socket. Workers cannot be re-adopted.
- **Recovery path:** extension reconnect/resume with `--resume <provider-session-id>`
  creates a new daemon session, spawns a worker that resumes from the local Claude
  transcript, and starts **hidden** (`bgsVisible: false`); run `/bgs on` again for web
  visibility. History remains available from the transcript; pending prompts and the
  interrupted turn are lost. The web UI shows an empty list until an extension session
  reattaches and becomes visible.

## 8. Settings and secrets hygiene

- `~/.vscode-server/data/Machine/settings.json` is a symlink into a dotfiles repo
  (managed in `docker-gitops`). Never edit the dotfiles target permanently and never
  commit machine settings.
- **Local direnv hygiene:** do not add a repo-local `.envrc` unless it starts with
  `source_up`; otherwise direnv stops loading the parent `~/jerome/.envrc` (Anthropic
  auth, `PATH`, `GH_TOKEN`) and the wrapper worker starts without credentials. To
  remove a temporary local `.envrc`, run `direnv deny /full/path/to/.envrc` **before**
  deleting it; never run `direnv deny .` from a directory without its own `.envrc`,
  because it resolves to and blocks the parent `.envrc`. After cleanup verify with
  `direnv exec . env | grep ANTHROPIC`.

Temporary wrapper-setting change (backup/unlink/copy/restore):

```bash
cp -a ~/.vscode-server/data/Machine/settings.json \
  ~/.vscode-server/data/Machine/settings.json.csb-bak-$(date +%Y%m%d)
# unlink the symlink, then copy the dotfiles target into place:
#   rm ~/.vscode-server/data/Machine/settings.json
#   cp ~/.vscode-server/data/Machine/settings.json.csb-bak-<date> ~/.vscode-server/data/Machine/settings.json
# and change ONLY claudeCode.claudeProcessWrapper to
#   /home/ubuntu/jerome/claude-session-bridge/bin/csb-wrapper.sh
# After testing, restore the exact backup symlink:
mv -f ~/.vscode-server/data/Machine/settings.json.csb-bak-<date> \
  ~/.vscode-server/data/Machine/settings.json
readlink -f ~/.vscode-server/data/Machine/settings.json
```

- Router credentials (`ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`) come only from
  direnv/env; never write them into docs, logs, captures, or the systemd unit.
- Delete the obsolete `<state-dir>/web-token` file if present; the daemon no longer
  generates or reads it.
- Logs and captures redact tokens/secrets; still delete raw captures after use and
  never commit captures or environment secrets.
