# Spec 5 — Hardening, deployment and compatibility: Design

- Status: **approved (2026-12-29)**
- Date: 2026-12-29
- Covers: NFR-2, NFR-7, NFR-8, NFR-10, FR-9.3; restart/compatibility parts of
  FR-2.5, FR-3.5, FR-10; requirements section 9 spike artifact decision; full
  acceptance verification
- Source of truth: [requirements.md](../../requirements/requirements.md), [roadmap.md](../../roadmap.md)
- Predecessors: [Spec 1 design](2026-12-28-core-session-bridge-design.md),
  [Spec 2 design](2026-12-28-shared-prompt-handling-design.md),
  [Spec 3 design](2026-12-29-bgs-visibility-design.md),
  [Spec 4 design](2026-12-29-mobile-web-ui-design.md)

## 1. Intent

Close out the MVP with the operational and compatibility work the feature specs
deferred: document how the daemon is deployed and operated behind the existing nginx
TLS + auth layer, bound daemon log/capture retention and verify redaction, record the
restart/reboot recovery policy, define the extension/CLI version support and upgrade
process, and execute the end-to-end acceptance checklist (including the manual
real-extension click-through). No new user-facing features and no new runtime
dependencies.

## 2. Goals and non-goals

### Goals

- Operator documentation under `docs/` (docs-only deployment delivery):
  - deployment topology (single-user Linux; daemon loopback `127.0.0.1:3888`; nginx
    TLS + auth reverse proxy; Tailscale/SSH tunnel to reach nginx; no public port);
  - daemon CLI flags and environment-variable contract, state/log/socket paths and
    permissions;
  - reference systemd user unit and nginx server-block snippets (inside docs, not
    shipped as deploy files), to be copied into the user's `docker-gitops` repo later;
  - start/stop/status/log procedures, `CSB_DAEMON_AUTOSTART=0` guidance when the
    daemon is systemd-managed, and machine-settings backup/restore rules.
- Bounded daemon log retention/rotation and capture size cap, with permissions and
  redaction tests; normalize existing state-dir/log permissions at startup.
- UI hardening: move the web UI pending prompt cards from above the message history
  to immediately above the composer (near the thumb), and scroll to them when a new
  pending prompt appears; no prompt content/API changes.
- Explicit restart/reboot recovery policy and diagnostics (no new persistence).
- Extension/CLI version support range and upgrade/re-capture process document.
- Full acceptance verification record, including manual real-extension click-through
  (executed last, with the user at the VS Code UI) and the local-router /
  no-Anthropic-services check.
- Spike artifact retention decision and cleanup of temporary state remnants.
- Update README/requirements/roadmap/CLAUDE.md doc map and handoff notes.

### Non-goals (Spec 5)

- Persisting sessions, pending prompts, or `bgsVisible` across daemon restart.
- Keeping workers alive across daemon stop/restart/reboot (re-adoption / re-exec).
- Shipping `deploy/` files, systemd units, nginx configs, `install.sh`, CI workflows,
  or deployment scripts in this repository (owned later by `docker-gitops`).
- Changing daemon/wrapper/internal protocol or web API behavior; the web UI change is
  limited to pending-prompt placement/scroll (§6.8).
- Adding new web endpoints (no health-check endpoint needed for MVP).
- Multi-user, non-Linux, or public-port deployment.

### Anti-goals

- Committing secrets, tokens, host-specific credentials, or machine settings.
- Modifying dotfiles or leaving temporary machine-settings edits behind.
- Killing live workers or interrupting active extension sessions during verification.
- Claiming restart recovery that the implementation does not actually provide.

## 3. Constraints and decided inputs

- Spec 1–4 constraints continue: official extension UI only, no extension patch,
  local harness + custom router, no custom `CLAUDE_CONFIG_DIR`, no secrets in
  repo/logs/captures, machine settings symlink backed up/restored, never committed.
- Node `>=20`; no new runtime dependencies.
- **User decisions (2026-12-29):**
  - **Restart/reboot recovery — Option A (minimal, documented):** keep in-memory
    sessions/pending/visibility; daemon stop/restart terminates workers; resume
    recreates a hidden session from transcript.
  - **Deployment delivery — docs-only:** operator documentation with reference
    snippets in this repo; real systemd/nginx/Tailscale assets live in
    `docker-gitops` later.
  - **Topology:** single-user Linux-only confirmed; daemon loopback-only behind
    nginx TLS + auth; no public port.
  - **Spike retention — Option A:** keep `spike/` in-repo marked experimental.
  - Manual real-extension click-through is performed last by the user.

## 4. Recon: current state and gaps

### 4.1 Current implementation

- `src/daemon/log.mjs`: appends timestamped, redacted lines to `--log` file via a
  write stream (mode 0600, parent dir 0700) or stderr when no `--log`. No size limit
  or rotation; the writer-stream is held open.
- Wrapper auto-spawn (`src/wrapper/bridge.mjs` `spawnDaemonDetached`): starts the
  daemon without `--log` and redirects stdout/stderr to a `daemon.log` fd opened
  append-only. That bypasses the logger file stream and cannot rotate safely while
  the inherited fd is open.
- `src/daemon/daemon.mjs` / `session.mjs`: state dir 0700, socket 0600 under 0700
  dir, lock file 0600, instance lock, stale lock/socket cleanup, graceful
  `SIGTERM`/`SIGINT`/`SIGHUP` stop that SIGTERMs workers with 2 s SIGKILL fallback.
  Shutdown logs `daemon_stopping`, `signal=...`, `worker_exit ...`; start logs
  `daemon_listening socket=... pid=...`. No node/protocol version in startup log.
- `src/shared/redact.mjs` + `test/redact.test.mjs`: redacts Bearer, URL userinfo,
  `sk-` keys, env-style `*TOKEN*/*KEY*/*SECRET*/*PASSWORD*` assignments; tests
  cover logger redaction and flush.
- `spike/src/logging-proxy.mjs` + `spike/test/logging-proxy.test.mjs`: optional
  capture proxy writing sanitized/truncated NDJSON to `<state-dir>/captures` (0700
  dir, 0600 file); no per-file size cap/retention.
- `/bgs` visibility resets hidden on daemon restart per Spec 3 (C5); Spec 1 defines
  unknown-session `--resume` as a new hidden session from transcript. Not yet
  documented as a formal restart/reboot policy.
- No `docs/deployment.md`, no `docs/compatibility.md`, no Spec 5 verification
  record; README/CLAUDE.md/handoff mention deployment gaps only in roadmap/handoff.
- State dir currently contains obsolete `web-token` and a `bgs-probe/` directory
  whose `proxy.mjs` is in use by active VS Code extension host processes; machine
  settings symlink is intact (no leftover backup).

### 4.2 Gaps against Spec 5

1. No user-service/deployment documentation, systemd/nginx reference snippets,
   env-var contract, or settings backup/restore procedure in formal docs.
2. Unbounded daemon log; wrapper auto-spawn vs built-in rotation conflict; no
   rotation/retention tests; capture file unbounded in size.
3. Restart/reboot recovery and diagnostics not formally documented/tested.
4. No extension/CLI version support range or upgrade/re-capture process.
5. Full acceptance checklist and manual real-extension click-through not recorded.
6. Spike retention decision not recorded; temporary state remnants not cleaned.

## 5. Approaches considered

### 5.1 Restart/reboot recovery

| Approach | Trade-off |
|---|---|
| A. Documented in-memory restart policy (chosen) | Matches Spec 1 graceful-stop semantics and Spec 3 C5; cheap and honest. Workers stop on daemon stop; sessions/pending/`bgsVisible` are lost; extension `--resume` creates a new hidden session from transcript. In-flight turn and pending prompts are lost. |
| B. Persist metadata/visibility snapshot | Recreates session list after restart, but workers are dead anyway, pending prompts cannot be restored, and it changes Spec 3 C5 (reset hidden). Partial benefit for added state-file complexity/migration. |
| C. Worker re-adoption / daemon re-exec | Preserves live sessions but needs detached worker pipes, fd passing/handoff, failure recovery; far beyond MVP and not needed for the user's workflow. |

**Decision:** A. Document the policy and add diagnostics/tests; no persistence.

### 5.2 Deployment delivery and topology

| Approach | Trade-off |
|---|---|
| A. Docs-only this repo, reference snippets included (chosen) | Keeps the app repo free of host/ops assets while satisfying NFR-8 documentation; user copies snippets into `docker-gitops` for actual operations. |
| B. Ship `deploy/` unit/nginx templates here | Ready-to-copy files, but splits ops ownership and duplicates what `docker-gitops` will own. |
| C. Add install script | Most automation, but rejected as out of scope and brittle across hosts. |

**Decision:** A. Single-user Linux; daemon loopback; nginx TLS + auth in front;
Tailscale/SSH tunnel only to reach nginx; no public port.

### 5.3 Spike artifact retention

| Approach | Trade-off |
|---|---|
| A. Keep `spike/` in-repo marked experimental (chosen) | Evidence stays linked from requirements/specs; README/handoff can reference it; no history rewrite. |
| B. Move to separate archive repo/branch | Cleaner app repo, but breaks links and adds maintenance. |
| C. Delete capture tooling, keep evidence docs | Loses re-capture capability needed for compatibility checks. |

**Decision:** A. Add explicit retention note; no move/tag now.

## 6. Design

### 6.1 Operator documentation (docs-only deployment)

Add `docs/deployment.md` covering:

- **Topology:** single local Linux user; official extension via
  `claudeCode.claudeProcessWrapper` -> `bin/csb-wrapper.sh`; daemon owns workers;
  daemon web server binds `127.0.0.1:3888` only; remote/phone access only through
  nginx TLS + auth reverse proxy; nginx reachable only via Tailscale IP or SSH
  tunnel/localhost (no public port); one daemon per state dir (single-instance lock).
- **Daemon command and environment contract:** CLI flags (`--socket`, `--log`,
  `--web-bind`, `--web-port`, `--no-web`, `--help`) and env vars (`CSB_STATE_DIR`,
  `CSB_SOCKET`, `CSB_WEB_ALLOWED_HOSTS`, `CSB_DAEMON_AUTOSTART=0`,
  `CSB_MAX_LINE_BYTES`, `CSB_LOG_MAX_BYTES`, `CSB_LOG_KEEP_FILES`,
  `CSB_BRIDGE_DEBUG`, plus wrapper `CSB_DIRENV_LOAD` / `CSB_NODE` / `CSB_BRIDGE`).
- **Paths and permissions:** default state dir `~/.local/state/claude-session-bridge`
  (0700); `daemon.sock` 0600; `daemon.sock.lock` 0600; `daemon.log` 0600; captures
  dir 0700 / files 0600 (spike tooling only); transcripts stay under
  `~/.claude/projects/...` untouched.
- **systemd user unit reference snippet:** absolute Node path (e.g.
  `%h/.nvm/versions/node/v24.14.0/bin/node` or `ExecStart=/usr/bin/env node` with
  explicit `Environment=PATH=...`); `ExecStart=<node> <repo>/src/daemon/main.mjs
  --socket %h/.local/state/claude-session-bridge/daemon.sock --web-bind 127.0.0.1
  --web-port 3888`; `Restart=on-failure`; `TimeoutStopSec=10`; `Environment=` lines
  for non-secret settings (e.g. `CSB_WEB_ALLOWED_HOSTS=...`); logs via journald by
  default (stderr) or `--log` file with built-in rotation; no secrets in the unit
  (worker router env comes from direnv through the extension-attached wrapper env on
  each session; daemon itself needs no router credentials). Guidance to set
  `CSB_DAEMON_AUTOSTART=0` in the extension/worker environment (e.g. via direnv) when
  systemd owns the daemon, so the wrapper cannot auto-spawn a competing unmanaged
  daemon.
- **nginx reference snippet:** TLS + auth (e.g. `auth_basic` or existing auth layer),
  `proxy_pass http://127.0.0.1:3888;`, `proxy_set_header Host $http_host;`,
  `proxy_set_header X-Forwarded-Proto $scheme;`, body size limit >= API 1 MiB
  (e.g. `client_max_body_size 2m;`); external hostname listed in
  `CSB_WEB_ALLOWED_HOSTS`; never expose the daemon port directly.
- **Operations:** start/stop/status/logs via `systemctl --user` when managed, or
  manual `node src/daemon/main.mjs ...`; how to inspect `daemon.log`/journald; how
  auto-spawn works (`CSB_DAEMON_AUTOSTART=0` to disable); restart semantics and
  recovery per §6.4.
- **Settings and secrets hygiene:** `~/.vscode-server/data/Machine/settings.json` is
  a dotfiles symlink; exact backup/unlink/copy/restore procedure from
  `spike/handoff.md`, never commit dotfiles/machine settings; router credentials
  come from direnv/env and are never written into docs, logs, or the unit; obsolete
  `<state-dir>/web-token` should be deleted.

### 6.2 Log retention and rotation

- Rework `createLogger` to support bounded size-based rotation for `--log` files:
  - Defaults: active file max **5 MiB**, keep **3** rotated files (`.1` newest
    through `.3` oldest; total ≤ 20 MiB). Overridable via `createLogger` options and
    env `CSB_LOG_MAX_BYTES` / `CSB_LOG_KEEP_FILES`; invalid values fall back to
    defaults.
  - Before appending a line, if the active file is non-empty and appending would
    exceed the limit, rotate synchronously (`log` -> `log.1` -> `log.2` -> `log.3`,
    drop oldest), create the new active file with mode `0600`, then append. Each
    rotated file retains `0600`.
  - Use synchronous append/rotate internally (low log volume, simple ordering and
    safe rotation). Keep `log()` and `close()` API and redaction behavior; tests can
    inject small limits.
- Wrapper auto-spawn (`src/wrapper/bridge.mjs`): pass `--log <state-dir>/daemon.log`
  to the detached daemon and stop holding an append fd to `daemon.log` as stderr
  (`stdio: ['ignore', 'ignore', 'ignore']`); daemon main logs startup/shutdown/
  errors through the rotating logger and installs `uncaughtException` /
  `unhandledRejection` handlers that log via the logger before exiting non-zero.
  Wrapper's own connection errors still go to the extension-facing stderr.
- Systemd-managed mode (docs only): stderr -> journald (journald rotation) when no
  `--log` is passed, or `--log` file with built-in rotation.
- State-dir creation stays `0700`; log/socket/lock files `0600`; tests assert modes
  for active and rotated logs and that existing behavior (`redactSecrets` before
  write) still holds.
- Normalize pre-existing permissions: when the daemon starts it best-effort
  `chmod`s its state dir (socket parent) to `0700`; the logger best-effort `chmod`s
  an existing log file to `0600` on open (rotated files retain `0600`). Failures
  log a warning (`permissions_warn path=... message=...`) and do not crash the
  daemon. This makes the documented invariant true on hosts where the state dir was
  previously created with a looser umask. The logger's file setup stays deferred
  and inside its try/catch, so `createLogger` never throws and falls back to stderr
  on open/append errors.

### 6.3 Capture retention and redaction

- Capture tooling (`spike/src/logging-proxy.mjs`, experimental) keeps writing under
  `<state-dir>/captures/` (0700 dir, 0600 file) with existing sanitization.
- Add a per-file size cap `CSB_CAPTURE_MAX_BYTES` (default 16 MiB): once exceeded,
  append one final `{kind: 'capture_truncated', ...}` record and stop writing frame
  records; proxying continues unchanged.
- Strengthen/extend capture tests: env-secret and token redaction, capture
  dir/file permission bits, and max-size cap behavior. Formal daemon does not write
  captures; documentation states captures are optional diagnostics to be deleted
  after sanitization.

### 6.4 Restart/reboot recovery policy and diagnostics

Formal policy (documented in `docs/deployment.md`, applied by existing behavior):

- **Graceful daemon stop/restart** (`SIGTERM`/`SIGINT`/`SIGHUP`, systemd stop):
  daemon stops accepting connections, SIGTERMs every live worker (SIGKILL after 2 s
  fallback), closes log, exits. All sessions, pending prompts, in-flight turns, and
  `bgsVisible` state are lost.
- **Crash/kill or host reboot:** same observable result; next daemon start cleans the
  stale lock/socket (existing logic). Workers cannot be re-adopted.
- **Recovery path:** extension reconnect/resume with `--resume <provider-session-id>`
  creates a new daemon session, spawns a worker that resumes from the local Claude
  transcript, and starts **hidden** (`bgsVisible: false`); user runs `/bgs on` again
  for web visibility. History remains available from the transcript; pending prompts
  and the interrupted turn are lost. Web UI shows an empty list until an extension
  session reattaches and becomes visible.
- **Diagnostics additions (small code changes):**
  - startup log includes `node=<process.version> protocol=<PROTOCOL_VERSION>` and
    the resolved web bind/port (web already logs `web_listening`); log log-file
    rotation settings at startup when file logging is active.
  - log `worker_stop_requested session=<id> signal=SIGTERM` before stopping workers
    and `daemon_stopped` after cleanup; keep existing `daemon_stopping`,
    `worker_exit`, `attach`, `web_start_failed` lines.
  - document a troubleshooting checklist (service status, log lines, socket probe,
    web port, `CSB_WEB_ALLOWED_HOSTS`/Host guard errors, stale lock cleanup).
- Tests: graceful stop terminates workers and emits stop diagnostics; a new daemon
  after stop has no sessions and `--resume` creates a hidden session from transcript;
  log lines contain no secrets.

### 6.5 Version support and compatibility process

Add `docs/compatibility.md`:

- **Support range / baseline:**
  - Node.js `>=20` (verified on `20.20.2` and `24.14.0` at time of writing);
  - official Claude Code VS Code extension and CLI baseline **2.1.358** (capture
    evidence in `spike/spike-capture-evidence.md`,
    `spike/spike-capture-protocol.md`);
  - wrapper<->daemon internal protocol `PROTOCOL_VERSION = 2`;
  - stream-json integration assumptions: extension invokes the wrapper as
    `wrapper <real-claude-binary> <args...>`, initialize/command-list response shape
    (with defensive `/bgs` injection), control_request/control_response,
    control_cancel_request, `--resume`/`--session-id` arguments, transcript path
    layout.
  - other extension/CLI 2.1.x versions are best-effort/unverified; newer majors or
    protocol-affecting changes require re-validation. No runtime version gate.
- **Upgrade/compatibility process:** update extension/CLI -> update Node if needed ->
  run `npm test` (formal + spike) -> run real-extension click-through checklist ->
  check daemon logs for `bgs_command_inject_skipped`, protocol errors, unexpected
  control requests -> if protocol shape/behavior changed, re-capture with the spike
  capture tooling (temporary wrapper settings backup/restore, sanitized evidence
  under `spike/`, delete raw captures) and update baseline/evidence + release notes.
- **When to re-capture protocol:** extension/CLI update; `initialize` command list
  or control-request shapes change; `/bgs` injection skipped/failed; reattach/resume
  failures or `session_held_by_background`; new unknown control requests; telemetry
  or auth traffic observed.
- **Offline/no-Anthropic check:** wrapper sets `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`,
  `DISABLE_TELEMETRY=1`, `DISABLE_AUTOUPDATER=1` by default (covered by test);
  document how to confirm worker env routes to the local `ANTHROPIC_BASE_URL` router
  and performs no Anthropic login/service traffic during manual acceptance.

### 6.6 Acceptance verification and cleanup

- Create `docs/verification/spec5-acceptance.md` recording:
  - automated results (`node --test test/*.test.mjs`, `npm test`),
  - acceptance criteria AC-1..AC-10 mapping with references to automated coverage
    and earlier Spec 1–4 verification records,
  - manual checks: local-router/no-Anthropic env check, systemd/nginx contract doc
    review (actual systemd/nginx deployment is deferred to `docker-gitops`),
  - manual real-extension click-through section (executed last by the user):
    backup settings symlink, temporary wrapper setting, new chat + permission +
    `AskUserQuestion` + `/bgs` + web UI parity + reload/restore, exact restore
    verification; results filled in when complete.
  - Before the manual click-through, with user confirmation that no active
    sessions/workers need to survive, gracefully stop any old daemon (e.g. one
    auto-spawned before Spec 5) and verify the final wrapper auto-spawns/uses the
    new daemon build with `--log`/startup diagnostics on the default state dir; the
    verification record notes which daemon build was exercised.
  - The local-router / no-Anthropic check does not require a separate headless
    live-model run: cite Spec 1's recorded real-worker env/socket check plus the
    offline-defaults automated test, and confirm the local `ANTHROPIC_BASE_URL`
    router works during the manual click-through.
- Cleanup during verification (safe, non-destructive):
  - delete obsolete `<state-dir>/web-token`;
  - leave `bgs-probe/` and its processes untouched while active extension hosts
    reference them; note them in the verification record as in-use remnants to
    remove after those sessions close (do not kill active sessions);
  - confirm no temporary settings backups/edits and no raw captures/secrets remain.
- No live daemon/host changes during automated work; tests use temp state dirs and
  fake workers; manual VS Code steps only when the user is ready.

### 6.7 Spike retention

- Keep `spike/` in the repo as experimental/archived Phase 0 evidence and capture
  tooling. Add an explicit retention note to `spike/README.md` (decision recorded,
  no move/tag/deletion). Update handoff next steps to point to the new docs.

### 6.8 Web UI pending prompt placement (UI hardening)

- Move `<div id="pendingArea" class="pending">` in `web/index.html` to after the
  message history container and immediately before the composer (composer hint /
  form), so prompt cards stay near the thumb at the bottom of the detail view.
- Track seen pending request ids in the page state (reset when switching sessions);
  when the pending list contains a request id not seen before and the list is
  non-empty, scroll to the bottom (where the prompt area now sits) after rendering;
  same-pending polls do not re-scroll.
- No changes to prompt payloads, `/respond` API, or permission/`AskUserQuestion`
  card contents.

### 6.9 Documentation updates after implementation

- `README.md`: Spec 5 completion status, deployment/compatibility doc links, log
  rotation note, cleanup of obsolete web-token.
- `docs/requirements/requirements.md`: resolve open questions 2 (restart recovery policy), 3
  (version support), 9 (env provisioning: workers inherit extension/direnv env on
  attach; daemon service needs only non-secret config), 11 (spike retention),
  and note docs-only deployment ownership; keep scope unchanged.
- `docs/roadmap.md`: check off Spec 5 deliverables and mark status done once
  verification (including manual click-through) is recorded.
- `CLAUDE.md`: documentation map additions (`docs/deployment.md`,
  `docs/compatibility.md`, `docs/verification/`), logging/deployment notes; keep
  concise.
- `spike/handoff.md`: current state/commands updated with new docs and cleanup.

## 7. Test plan

| Area | Tests |
|---|---|
| Log rotation/retention | `test/log.test.mjs`: rotation at threshold with injected small limits, `.1`..`.N` ordering, oldest dropped, modes 0600, parent dir 0700, redaction applied during/after rotation, env/option parsing and invalid fallback, oversized line handling, unwritable target fallback, existing log file `chmod 0600`. |
| State-dir permissions | Daemon test: pre-existing state dir with loose mode (e.g. 0775) is normalized to 0700 on startup; logger normalizes existing log to 0600. |
| UI pending placement | `test/web-ui-static.test.mjs`: `messages` precedes `pendingArea` precedes composer in HTML. `test/web-ui-behavior.test.mjs`: new pending prompt renders and scrolls to bottom once; repeated same-pending poll does not re-scroll; switching sessions resets seen prompts. |
| Wrapper auto-spawn logging | Bridge test: auto-spawned daemon receives `--log` state-dir file and writes redacted log there; wrapper no longer shares an append fd with daemon log. |
| Restart/recording policy | Daemon test: graceful stop kills workers and logs stop diagnostics; new daemon starts empty; `--resume` creates hidden session from transcript; stale lock/socket recovery still works. |
| Capture hardening | `spike/test/logging-proxy.test.mjs`: redaction (existing + env secret), capture permissions 0700/0600, max-bytes cap stops writes after final marker while forwarding continues. |
| Diagnostics | Startup/shutdown log lines include node/protocol, worker stop, no secrets. |
| Docs/verification | Manual inspection + verification record; existing full suite `node --test test/*.test.mjs` and `npm test` green. |

## 8. Out of scope / deferred

- `docker-gitops` systemd/nginx/Tailscale implementation (future user work).
- Session/visibility/pending persistence and worker re-adoption on daemon restart.
- CI workflows, `install.sh`, npm publishing.
- Any change to Spec 1–4 behavior or external contracts.
