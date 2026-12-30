# Verification — Wrapper Compatibility and Operational Fallback (2026-12-30)

Spec: [wrapper compatibility fallback design](../superpowers/specs/2026-12-30-wrapper-compatibility-fallback-design.md)
Plan: [wrapper compatibility fallback plan](../superpowers/plans/2026-12-30-wrapper-compatibility-fallback.md)

## Sandboxed cross-cwd `--resume` probe (Task 3)

Status: **PASS** — cross-cwd resume succeeded; policy set `RESUME_ACROSS_CWD = true`.

- CLI: `claude --version` → `2.1.358 (Claude Code)`.
- Sandbox: temporary root with temp `HOME`, `XDG_*`, `TMPDIR`, workspaces A and B,
  and `ANTHROPIC_BASE_URL=http://127.0.0.1:3999` pointing at a local stub HTTP
  server (dummy `ANTHROPIC_AUTH_TOKEN=probe-dummy`,
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `DISABLE_TELEMETRY=1`,
  `DISABLE_AUTOUPDATER=1`, `--setting-sources=local`). Real `~/.claude`, real
  router, and real credentials were not used.
- Created session `11111111-1111-4111-8111-111111111111` in A with
  `claude -p "probe-one" --output-format json --session-id ...` — exit 0;
  transcript under `<temp HOME>/.claude/projects/-tmp-...-a/<id>.jsonl`.
- Resumed the same id from B with `claude -p "probe-two" --output-format json
  --resume <id>` — exit 0; stub request body contained `probe-one` (prior
  history loaded); no new transcript under a B project directory.
- Real `~/.claude/projects` contained no new `tmp` project directories.
- Sandbox root removed and stub server stopped after the probe.

Policy consequence: when the attach cwd differs from the recorded cwd, the
live restart/revive path uses the latest attach cwd (`resolveResumeCwd` with
`RESUME_ACROSS_CWD = true`) and updates session cwd.

## Automated tests (Task 7)

- `node --test test/*.test.mjs` — 170/170 formal tests pass.
- `npm test` — 178/178 formal + spike tests pass.
- Added/updated tests: wrapper env unset/pass-through; shared env diff/preserve/cwd
  policy; revive/reattach latest env, restart ordering (including grandchild-held
  pipes), transcript-env preservation, `/bgs` retention, restart serialization,
  daemon-shutdown abort, close-during-restart; wrapper direct-exec fallback (byte
  fidelity, exit code/signal propagation, SIGTERM forwarding, ignored-signal exit,
  handshake-error no-fallback, `CSB_MAX_LINE_BYTES` enforcement).

## Real-extension manual verification

Status: **PASS (2026-12-30)** — interactive verification on the host with the official
VS Code extension (`2.1.358`) and the systemd user daemon (`Restart=on-failure`,
`CSB_DAEMON_AUTOSTART=0` in the extension env).

### Environment and daemon restart

- Restarted `claude-session-bridge.service` to load the merged code (new MainPID;
  log `daemon_start node=v20.20.2 protocol=2 ...`).
- Worker env confirmed (key names only, values not recorded):
  `DISABLE_TELEMETRY=1`, `DISABLE_AUTOUPDATER=1`, `ANTHROPIC_BASE_URL` /
  `ANTHROPIC_AUTH_TOKEN` present from direnv, and
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` **absent**.
- Reloaded the VS Code window twice with unchanged env: both attaches logged
  `reason=reattach`, reused the same worker pid, and produced zero `worker_restart`
  entries.
- Changed-env reattach was exercised via a temporary repo-local `.envrc` marker
  (`CSB_VERIFY_MARKER=one`, removed after testing) and logged `worker_restart ...
  reason=env_changed changed=<key names only>` with `--resume <provider-session-id>`;
  the conversation history and provider session id survived the restarts. See the
  direnv incident below for the accidental shadowing case and the clean key-name log.

### Direnv incident and hygiene rule

- A repo-local `.envrc` without `source_up` shadowed the parent `/home/ubuntu/jerome/.envrc`
  and removed the Anthropic auth env from the wrapper, causing the extension sign-in
  screen; the daemon correctly detected the env change and restarted the worker with
  the bad env. Adding `source_up` restored the parent env.
- Cleanup initially ran `rm .envrc && direnv deny .`; with the file gone, `deny .`
  resolved to the parent `/home/ubuntu/jerome/.envrc` and blocked the machine-wide
  Claude env on the next reload. It was restored with `direnv allow /home/ubuntu/jerome`.
- Stale allow entries for the deleted repo `.envrc` were removed. **Rule:** repo-local
  `.envrc` files must start with `source_up`; clean up with
  `direnv deny /full/path/to/repo/.envrc` **before** deleting the file; never run
  `direnv deny .` from a subdirectory without its own `.envrc`; verify with
  `direnv exec . env | grep ANTHROPIC` afterwards.

### `/bgs` and pending prompt

- `/bgs on` updated visibility (`bgs_command ... action=on visible=true`), and the web
  API `GET /api/sessions` listed the session with `bgsVisible: true`.
- Created a second chat with Ask permission mode, ran `/bgs on`, and triggered a
  `Write` permission prompt (`/tmp/csb-verify-perm.txt`); web API showed
  `pendingCount: 1`.
- Reloaded the VS Code window while that prompt was pending: both sessions logged
  `reason=reattach` to the same worker pids, `pendingCount` stayed 1, and no
  `worker_restart` occurred; the permission card was shown again after reload.
- Allowed the prompt in the extension: log showed `control_response_accepted ...
  subtype=can_use_tool`, `pendingCount` became 0, and the test file contained `test`.
  The temporary file `/tmp/csb-verify-perm.txt` was removed afterwards.

### Daemon outage fallback

- Stopped `claude-session-bridge.service` from an external shell while all chats were
  idle; socket and lock were removed and the log ended with `daemon_stopped`.
- Reloaded the VS Code window: the extension launched the wrapper which fell back to
  direct CLI execution (process tree `extension -> wrapper node -> claude`, no daemon
  process, no daemon log growth). The wrapper env kept `ANTHROPIC_*`,
  `DISABLE_TELEMETRY=1`, `DISABLE_AUTOUPDATER=1`, no
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, and `CSB_DAEMON_AUTOSTART=0`.
- The extension log contained exactly one diagnostic line for that fallback wrapper:
  `csb-bridge: daemon unavailable at .../daemon.sock; running without bridge features
  (no persistence, no web UI, no /bgs, no shared prompts)`. Conversation continued in
  fallback mode; no daemon was auto-spawned.
- Started the daemon again (`daemon_start`, new socket/lock) and reloaded the window:
  log showed `attach ... reason=resume_new resume=<provider-id>`, new worker started,
  `session_initialized`; the old fallback wrapper/claude processes were gone; the web
  API returned `{"sessions":[]}` (`bgsVisible` reset hidden until `/bgs on`).

### Cleanup

- No repo-local `.envrc`; no stale direnv allow entries; parent `~/jerome/.envrc`
  allow entry active; machine settings symlink still points at the dotfiles target and
  was not modified; real `~/.claude` untouched by probes; daemon state dir contains
  only `daemon.log`, `daemon.sock`, `daemon.sock.lock`.
