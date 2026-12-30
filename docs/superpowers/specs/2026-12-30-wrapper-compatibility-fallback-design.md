# Wrapper Compatibility and Operational Fallback — Design

- Status: **approved (2026-12-30)**
- Date: 2026-12-30
- Covers: [requirements change RC-1, RC-2, RC-3](../../requirements/requirements-change-2026-12-30.md);
  FR-1, FR-1.3, FR-2.5, FR-3, NFR-3
- Source of truth: [requirements-change-2026-12-30.md](../../requirements/requirements-change-2026-12-30.md),
  [requirements.md](../../requirements/requirements.md)
- Related: [core session bridge design](2026-12-28-core-session-bridge-design.md),
  [hardening/deployment/compatibility design](2026-12-29-hardening-deployment-compatibility-design.md)

## 1. Intent

The bridge wrapper replaced `~/.claude/claude-direnv-wrapper.sh` on 2026-12-29 and
introduced three behavioral differences from the pre-bridge setup:

1. It forces `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` in a way the caller cannot
   override, which (Claude Code v2.1.319+ with `ANTHROPIC_BASE_URL`) removes the
   client-side auto-mode fallback classifier and makes auto mode prompt for every
   checked action.
2. It keeps a session's creation-time environment, so provider/direnv switches and
   revived workers do not pick up the latest wrapper environment.
3. With `CSB_DAEMON_AUTOSTART=0`, the wrapper fails to start a session when the
   daemon is unavailable, making the extension unusable during daemon outages.

This design implements the three requirements changes minimally, restores the
pre-bridge transparency, keeps the bridge's existing session/bridge features on the
normal path, and avoids adding new switches.

## 2. Goals and non-goals

### Goals

- **RC-1:** The wrapper no longer sets `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`;
  a caller-provided value passes through unchanged. Telemetry and auto-updater
  defaults stay.
- **RC-2:** New sessions, revived workers, and live workers whose relevant attach
  environment changed use the latest attach values; a live restart uses `--resume`
  so history and provider session id are kept. Unchanged (or volatile-only) env
  reattach does not restart the worker.
- **RC-3:** With autostart disabled, a pre-attach daemon connection failure falls back
  to direct execution of the real Claude binary with faithful stdio, signals, and
  exit status, and one stderr diagnostic.

### Non-goals

- No new bridge-level opt-in/opt-out env vars or wrapper options (offline hardening
  is caller-side env; no restart-deferral knob; fallback is ungated).
- No wrapper↔daemon protocol version bump or new message types; env comparison
  happens daemon-side.
- No change to `DISABLE_TELEMETRY=1` / `DISABLE_AUTOUPDATER=1` defaults.
- No changes to session survival, `/bgs` visibility, web UI, prompt sharing, auth,
  or history features on the normal path.
- No server-side auto-mode review or durable fix for non-Claude gateways.
- No `docker-gitops` changes; no commits to `main` without instruction.

### Anti-goals

- Silently keeping stale environment on reattach/revive.
- Restarting a live worker on unchanged or volatile-only env differences, or on
  args/realBinary differences alone.
- Writing diagnostics to stdout or corrupting stream-json framing.
- Falling back after a daemon connection/handshake already happened.
- Logging env values or tokens; touching the real `~/.claude`, real router, or active
  sessions during probes.

## 3. Constraints

- Repo constraints in `CLAUDE.md` and requirements §6: official extension UI only,
  no bundle patch, no Anthropic account/services, transcripts under `~/.claude`, no
  secrets in repo/logs, no permanent dotfiles changes.
- Node.js `>=20`; wrapper and daemon run as the same OS user.
- Existing automated suite (`node --test test/*.test.mjs`, `npm test`) stays green.
- Design/plan approval gates apply before production code changes; requirements
  document updates land with the implementation, not before approval.

## 4. Approaches considered (chosen approaches marked)

### 4.1 RC-3 — where the fallback lives

| Approach | Trade-off |
|---|---|
| **A. Inside `bridge.mjs` (chosen)** | Connect error codes, stdio, signals already owned in one place; can distinguish pre-attach connect failure from post-connect errors. Requires splitting stdin handling into raw-buffer and line-parser modes. |
| B. Shell/Node probe in `csb-wrapper.sh`, then `exec` real binary | Simpler data path but TOCTOU race between probe and connect; stale-socket false positives unless another Node probe is started; cannot distinguish failure stage. |

### 4.2 RC-2 — how to detect changed environment

| Approach | Trade-off |
|---|---|
| **A. Daemon-side full-env compare with empirically grounded ignore-list (chosen)** | No protocol change; future provider variables are included automatically; needs a carefully captured volatile-key ignore-list and unit tests. |
| B. Whitelist of known provider variables | Fewer false positives, but misses new provider variables; every new router variable needs a code change. |
| C. Wrapper computes env fingerprint and sends it | Protocol change and duplicate comparison rules; no benefit over A. |

### 4.3 RC-2 — cross-cwd `--resume`

| Approach | Trade-off |
|---|---|
| **A. Sandboxed probe against real CLI 2.1.358, then branch policy (chosen)** | Establishes fact first; policy branches are defined below; probe must be isolated (temp HOME, stub router) to avoid touching real profile/credentials. |
| B. Conservative no-restart on cwd mismatch without probing | Safe but may leave a supported behavior unimplemented; the fact remains unknown. |

## 5. Decisions

### 5.1 RC-1 — remove the forced nonessential-traffic default

1. Delete the `export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=...` line from
   `bin/csb-wrapper.sh`. No conditional export and no `CSB_*` opt-in. A value
   exported by direnv/machine settings/caller is naturally inherited.
2. Keep `DISABLE_TELEMETRY` and `DISABLE_AUTOUPDATER` default-`1` lines unchanged.
3. Update documentation and the offline check:
   - `requirements.md`: NFR-3 and §5.1 wording become "do not enable nonessential
     traffic by default; explicit hardening is caller-side env"; open question 9's
     "wrapper offline defaults" note is amended.
   - `docs/compatibility.md`: offline/no-Anthropic-services section lists only the
     two remaining defaults, explains that `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`
     is caller-controlled, and records the v2.1.319+ auto-mode fallback interaction.
   - `docs/deployment.md`: env table/notes updated for the same.
   - `docs/verification/spec1-core-session-bridge.md` and
     `docs/verification/spec5-acceptance.md` get dated amendment notes referencing
     this change rather than rewriting historical PASS text.
4. Live workers unaffected; only new/restarted workers observe the new default.

### 5.2 RC-2 — shared env comparison

1. Add `src/shared/env.mjs` exporting:
   - `IGNORED_ENV_KEYS` / `IGNORED_ENV_PREFIXES` (frozen), and
   - `diffRelevantEnv(previousEnv, nextEnv, options?)`: compares the union of keys,
     exact string equality, returns a sorted array of changed key names only (added,
     removed, or value-changed all count). Never returns or logs values. Unset (key
     absent) and empty string are distinct values.
2. Initial ignore-list (grounded in `spike/spike-capture-evidence.md` and
   `spike/spike-capture-protocol.md` observed env):
   - Process/shell volatile: `PWD`, `OLDPWD`, `SHLVL`, `_`.
   - direnv plumbing: `DIRENV_DIR`, `DIRENV_DIFF`, `DIRENV_WATCHES`, `DIRENV_FILE`,
     `DIRENV_LOG_FORMAT`, `BASH_ENV`.
   - Extension/window plumbing: `CLAUDE_CODE_MESSAGING_SOCKET`,
     `CLAUDE_CODE_MESSAGING_TOKEN`, `CLAUDE_CODE_SSE_PORT`, and keys with prefix
     `VSCODE_`.
   - Bridge/wrapper internal names (explicit list, **not** a blanket `CSB_*` ignore
     so test/fixture markers remain comparable): `CSB_SOCKET`, `CSB_STATE_DIR`,
     `CSB_DAEMON_AUTOSTART`, `CSB_DIRENV_LOAD`, `CSB_NODE`, `CSB_BRIDGE`,
     `CSB_MAX_LINE_BYTES`, `CSB_BRIDGE_DEBUG`, `CSB_WEB_ALLOWED_HOSTS`,
     `CSB_LOG_MAX_BYTES`, `CSB_LOG_KEEP_FILES`.
   - Transcript-location keys (`TRANSCRIPT_ENV_KEYS = ['CLAUDE_CONFIG_DIR', 'HOME']`)
     are handled separately from both lists: they never trigger a restart, a
     mismatch with the attach env logs `transcript_env_mismatch session=<id>
     name=<KEY>` (key name only), and resume spawns preserve the session's recorded
     values for these keys. Rationale: moving the transcript root makes
     `--resume` unable to locate the existing transcript; C5 forbids a custom
     `CLAUDE_CONFIG_DIR`. New sessions use the latest attach values.
   - Everything else is relevant: `ANTHROPIC_*`, other `CLAUDE_*` (model/context/env
     settings), `DISABLE_*`, `PATH`, proxy variables, `NODE_EXTRA_CA_CERTS`,
     direnv-provided provider variables, etc.
3. **Required real-extension verification before RC-2 is accepted:** with a live,
   idle session, reload the VS Code window twice and confirm the daemon log records
   no `worker_restart` for the unchanged-env reattach. If it does, the logged
   changed key names identify any missed volatile key; extend the ignore-list and
   re-verify. This uses the redacted key-name log line, needs no extra capture
   tooling, and is run when no pending prompt/turn could be lost.
4. New env-comparison tests use a non-internal marker variable where possible;
   existing fixture marker behavior is preserved because `CSB_*` is not blanketed.

### 5.3 RC-2 — live reattach restart and revive

1. **Serialization:** each session gets an attach/restart serialization mechanism
   (per-session promise/flag) so concurrent attach requests during a restart wait,
   and a worker exiting concurrently takes the revive path. A second attach while a
   restart is in progress must not spawn a second worker.
2. **Live reattach flow** (resume id matches a live session):
   - Compare `diffRelevantEnv(session.env, message.env)`. Apply the cwd policy
     (§5.4).
   - Unchanged relevant env: existing attach behavior, no restart, pending prompts
     intact.
   - Relevant env changed:
     - The restart precondition is a non-null `session.providerSessionId` (same
       precondition as revive). Note that `providerSessionId` can be non-null from
       `--session-id` before the worker's `initialize` completes; this guard is
       not keyed on `session.initialized` or on a transcript existing. If
       `providerSessionId` is null, there is no id to `--resume`: do not restart;
       log `worker_restart_skipped session=<id> reason=no_provider_session_id`;
       attach to the existing worker. If the replacement `--resume` fails (for
       example the transcript was never written), the normal worker-error path
       reports it; do not silently start a fresh session.
     - Otherwise run a dedicated `restartWorkerForAttach(...)` helper (not
       `session.stop()`, which tears down clients and clears pending silently):
       1. Mark `session.restarting = true`.
       2. SIGTERM the old worker (existing 2 s SIGKILL fallback); await exit with a
          bounded wait (wait for process exit, not only stdio `close`, in case
          grandchildren hold pipes open). Let the existing `finishWorker` path run so
          pending is cleared and resolved as `worker_exit`, `initialized` and
          `livePendingIds` reset, and `pending_resolved`/`worker_exit` are broadcast
          to already attached clients.
       3. While `restarting`, client control responses from any connection must not
          resolve pending as `answered` (return ignored/worker-unavailable).
       4. Prepare the spawn env copy: take the latest attach env, copy the
          session's recorded values for `TRANSCRIPT_ENV_KEYS` when that key is
          present in either env (so `--resume` still finds its transcript), and if
          `PWD` is present set it to the effective cwd used for the spawn.
       5. Spawn the replacement with the latest attach `realBinary`, latest `args`
          passed through `buildReviveArgs(latestAttachArgs, providerSessionId)`,
          effective cwd, and that prepared env. Update session fields (`env`,
          `cwd`, `realBinary`, `args`) only after the spawn starts successfully
          (recorded `env` is the prepared env, keeping transcript keys consistent
          with the spawn).
       6. Attach the reattaching connection only after the replacement is spawned,
          then send `attach_ok`. If that connection closed during the restart, do not
          add it to `session.clients`. The wrapper buffers extension stdin until
          `attach_ok`, so its `initialize` reaches the new worker after spawn.
       7. Close the restart state, log
          `worker_restart session=<id> reason=env_changed changed=<A,B,...>` (key names
          only, sorted, bounded length). The attribute is `changed=` rather than
          `keys=` because the log redactor treats any `*key*=`/`*token*=` attribute as
          a secret value; `transcript_env_mismatch` similarly uses `name=<KEY>`.
   - `args`/`realBinary` differences alone (with unchanged relevant env) do not
     trigger a live restart. A restart already triggered by env uses the latest args
     and realBinary.
3. **Revive flow** (resume id matches a dead session):
   - Update the session's `realBinary`, `env`, and effective cwd from the latest
     attach (subject to §5.4 and the transcript-key preservation above), then
     spawn with `buildReviveArgs(latestAttachArgs, session.providerSessionId)`. Do
     not reuse the stored `this.args` (it may carry old `--session-id`/`--continue`
     flags or omit the latest flags). Log `transcript_env_mismatch` key names when
     recorded and attach transcript keys differ.
   - Existing `cannot resume dead session: no provider session id` behavior stays.
4. **New session / `resume_new`** paths are unchanged (they already use latest
   attach values).
5. **Preserved state:** `/bgs` visibility, session id, provider session id, created
   timestamp, event history, and web history stay on the session across restart.
6. **Documented side effects:** pending prompts cleared (`worker_exit`), in-flight
   turn interrupted, other concurrently attached extension windows receive
   `worker_exit`, restart logged with changed key names. Update
   `docs/compatibility.md` / `docs/deployment.md` notes.

### 5.4 RC-2 — cwd policy and sandboxed probe

1. **Sandboxed probe procedure** (run before implementing the cwd branch; deliverables
   recorded under `docs/verification/`, keep only synthetic evidence):
   - Temp root with temp `HOME`, temp `XDG_*`, workspaces A and B; optional
     `CLAUDE_CONFIG_DIR` inside the temp root (probe-only, never production); minimal
     `--setting-sources=local`/no real user settings/hooks/MCP.
   - Local stub HTTP server as `ANTHROPIC_BASE_URL` recording request bodies and
     returning a minimal valid response; dummy `ANTHROPIC_AUTH_TOKEN`; set
     `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `DISABLE_TELEMETRY=1`,
     `DISABLE_AUTOUPDATER=1`. No real router or credentials.
   - In A, create a session with `--session-id <uuid>` and a trivial prompt; confirm
     the transcript lands under `<temp HOME>/.claude/projects/<encoded-A>/`. Then run
     `--resume <uuid>` from B and record: error text (if any), whether the stub
     request carried prior history, whether a transcript appears under `<encoded-B>`,
     and that real `~/.claude` was untouched. Record `claude --version` (2.1.358).
   - Clean up the temp root afterwards.
2. **Policy branches:**
   - If cross-cwd `--resume` works: a cwd change is treated like a relevant env
     change (triggers live restart; revive/restart use the latest cwd; session `cwd`
     updated).
   - If it does not work (expected default until proven otherwise): restart/revive
     spawns with the session's **recorded cwd** and latest env; a differing attach
     cwd logs one `cwd_mismatch session=<id> kept=<recorded>` warning per attach and
     does not trigger a restart by itself. If the recorded cwd no longer exists, the
     normal spawn-error path reports it; no silent fallback to attach cwd.
   - Implement the policy as one named constant/helper so the branch is obvious and
     covered by tests.
3. **Probe result (2026-12-30):** the sandboxed probe on CLI `2.1.358` succeeded —
   resuming from a different cwd loaded prior history and reused the original
   transcript. `RESUME_ACROSS_CWD = true`; see
   [change verification record](../../verification/change-2026-12-30-wrapper-compatibility.md).

### 5.5 RC-3 — direct-exec fallback

1. **Input modes in `bridge.mjs`:** replace startup stdin line parsing with an explicit
   mode state machine:
   - `buffering` (initial): collect raw `Buffer` chunks without UTF-8 decoding, line
     splitting, CR stripping, or blank-line dropping. Cap total buffered bytes at
     `maxLineBytes`; exceeding it before a decision fails with the existing oversize
     error on stderr and exit 1.
   - `bridged`: on successful connect, feed buffered bytes plus live data through a
     `StringDecoder('utf8')` into the existing line parser and existing
     pending/buffer/oversize/detach behavior.
   - `fallback`: on connect failure `ENOENT`/`ECONNREFUSED` with
     `CSB_DAEMON_AUTOSTART=0`, write buffered bytes verbatim to the child's stdin,
     then pipe remaining raw stdin.
2. **Fallback scope:** only the initial connect failure qualifies. Daemon reachable
   but handshake/attach fails (protocol mismatch, error response, attach rejection,
   socket close after attach), any `autostart=true` failure after spawn attempts,
   and missing Node/binary errors keep current error behavior and never fall back.
3. **Fallback execution:**
   - Emit exactly one stderr line before spawning, e.g.
     `csb-bridge: daemon unavailable at <socket>; running without bridge features
     (no persistence, no web UI, no /bgs, no shared prompts)`. Never write diagnostics
     to stdout.
   - Spawn `realBinary` with the same `cliArgs`, `cwd`, and `env`, using
     `stdio: ['pipe', 'inherit', 'inherit']` so child stdout/stderr are the original
     file descriptors (byte-exact, no extra EPIPE/backpressure handling).
   - Never call `spawnDaemonDetached()` on this path.
   - Child spawn `error`: print one stderr message and exit 127 (ENOENT) or 1.
4. **stdin/EOF/signals/exit:**
   - If stdin ends/errors while still `buffering`, record it instead of exiting;
     after deciding, a bridged attach keeps existing end-of-input behavior, while
     fallback writes buffered bytes, ends child stdin, and waits for the child.
   - In fallback, do not use `finish()`, the bridged detach/close handlers, or the
     stdout-EPIPE handler. Forward SIGTERM/SIGINT/SIGHUP to the child and wait.
   - Propagate child exit: numeric exit code becomes the wrapper's exit code; if the
     child died by signal, remove handlers and re-raise the same signal on the
     wrapper so the extension observes a signal. SIGKILL cannot be forwarded; document
     this in the degraded-mode notes.
5. **Diagnostic/behavior docs:** update `deployment.md` and `compatibility.md` with
   the fallback conditions, stderr diagnostic, degraded-mode limits (no persistence,
   web UI, `/bgs`, shared prompts; unmanaged session not adopted when daemon
   returns; next session attaches normally).

### 5.6 Documentation and requirement updates (with implementation)

- `requirements.md`: FR-1, FR-2.5, FR-3 clarifications (latest attach env; restart
  side effects; fallback) and NFR-3 wording; open questions 9 and related notes.
- Requirements-change document: status updated per approval record after approval.
- `compatibility.md`, `deployment.md`, verification records, `CHANGELOG.md`.
- Roadmap checkbox/status update only if the project tracks this change there; not
  part of this design's code.

## 6. Test plan

Automated unit/integration (`node --test test/*.test.mjs`):

- **Env diff (`test/env-diff.test.mjs` or `protocol.test.mjs`):** added/removed/
  changed keys sorted; ignored exact keys and `VSCODE_`/prefix handling;
  transcript-location keys never trigger and resume env preserves recorded
  values; unset vs empty string distinct; result contains key names only, never
  values.
- **RC-1 (`test/daemon-bridge.test.mjs`):**
  - Variable deleted from child env: worker reports `disableNonessentialTraffic:
    null`; telemetry/autoupdater still `'1'`.
  - Caller-set values `0` and `1` pass through unchanged.
- **RC-2 (`test/daemon-bridge.test.mjs`):**
  - Live reattach with changed relevant env restarts worker with new env and
    `--resume <provider-session-id>`; pending cleared with `worker_exit`; log contains
    key names and no values/tokens; `/bgs` visibility preserved.
  - Identical env and volatile-only differences (e.g. `PWD`, `DIRENV_DIFF`,
    `CLAUDE_CODE_MESSAGING_TOKEN`, `VSCODE_*`) do not restart; pending prompt stays.
  - Revive dead worker with changed env/args uses latest env and
    `buildReviveArgs` (no stale `--session-id`/`--continue`).
  - Live worker with no provider session id + env change: no restart, skipped log,
    attach succeeds.
  - `CLAUDE_CONFIG_DIR`/`HOME` attach changes alone do not restart; a restart
    triggered by another relevant env key preserves the recorded values for those
    keys and logs `transcript_env_mismatch` with key names only.
  - cwd mismatch policy branch (both outcomes if the probe is mocked; unit test for
    chosen branch), `PWD` normalized to effective spawn cwd.
  - Concurrent attach during restart serialized; client control response during
    restart does not resolve pending as answered.
  - Existing resume/reattach tests stay green (TestClient env is volatile-ignored).
- **RC-3 (wrapper tests in `test/daemon-bridge.test.mjs`):**
  - No daemon + autostart=0: fake/real child stdin/stdout exchange succeeds
    including input written immediately after spawn; bytes preserved; child exit code
    and signal propagation; no daemon spawn (no socket/lock created); stderr
    diagnostic exactly once; stdout only child protocol output.
  - stdin already closed before connect failure: buffered bytes still delivered,
    child stdout captured, wrapper exits with child code.
  - Daemon reachable but handshake fails (protocol mismatch/error response): no
    fallback; existing error path.
  - autostart=true failure path unchanged (existing auto-spawn tests green).
  - Existing missing Node/binary tests unchanged.
- Full suite: `npm test` green.

Manual / host verification (recorded under `docs/verification/`):

- Sandboxed cross-cwd resume probe (§5.4) with result and chosen policy branch.
- Real-extension checks: new chat, `/bgs`, pending prompt; idle-session window reload
  twice with no `worker_restart` log (extends ignore-list if needed); changed-env
  reattach restarts with `--resume` and history intact; daemon stopped with
  autostart=0 still lets a chat run with the stderr diagnostic; daemon restart →
  next chat attaches normally.
- Docs/offline check updated; no real `~/.claude` or dotfiles modified by probes.

## 7. Expected file touch list

- `bin/csb-wrapper.sh` — RC-1 env default removal.
- `src/shared/env.mjs` (new) — env ignore-list and diff helper.
- `src/wrapper/bridge.mjs` — input mode state machine, fallback path.
- `src/daemon/daemon.mjs` — attach serialization, env/cwd comparison, revive
  update, restart coordination.
- `src/daemon/session.mjs` — restart helper, restarting flag, revive spawn fields,
  redacted restart logging.
- `test/daemon-bridge.test.mjs`, `test/fixtures/fake-worker-cli.mjs` (if needed),
  `test/env-diff.test.mjs` (new) — tests.
- `docs/requirements/requirements.md`,
  `docs/requirements/requirements-change-2026-12-30.md` (status after approval),
  `docs/compatibility.md`, `docs/deployment.md`,
  `docs/verification/` records, `CHANGELOG.md`.

## 8. Approval

This document is approved (2026-12-30) per user instruction to proceed to the
implementation plan. Implementation still follows the plan review/execution gate.
