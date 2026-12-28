# Spec 1 — Core Session Bridge Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Harden the wrapper + daemon so the official VS Code extension chat keeps working, one daemon owns all canonical CLI workers, sessions survive extension disconnects, reattach resumes the same live session with pending prompts replayed in handshake order, and the session metadata/wire contract for later specs is fixed.

**Architecture:** Wrapper (`bin/csb-wrapper.sh` + `src/wrapper/bridge.mjs`) connects to one local daemon over a Unix socket (NDJSON protocol v2). The daemon (`src/daemon/`) owns one CLI worker process per session, buffers/replays frames, tracks pending control requests, and answers session metadata queries. Worker lifecycle is explicit: dead workers are revived with `--resume <providerSessionId>` on reattach.

**Tech Stack:** Node.js >= 20 ESM, `node:test` + `node:assert/strict`, Unix domain sockets, stream-json NDJSON, bash wrapper.

**Spec:** [docs/superpowers/specs/2026-12-28-core-session-bridge-design.md](../specs/2026-12-28-core-session-bridge-design.md)

## Global Constraints

- Official extension UI only; no extension bundle patch; integration via `claudeCode.claudeProcessWrapper` and extension-compatible stream-json.
- Wrapper preserves `~/.claude/direnv-load.sh` sourcing (`CSB_DIRENV_LOAD` override) and `claude` on `PATH` fallback when `$1` is not an executable file.
- No Anthropic account/services dependency; local harness only; router via `ANTHROPIC_BASE_URL`/`ANTHROPIC_AUTH_TOKEN`; env `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `DISABLE_TELEMETRY=1`, `DISABLE_AUTOUPDATER=1`; never set a custom `CLAUDE_CONFIG_DIR`.
- Transcripts live under `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`; do not move them.
- No secrets/tokens in repo, logs, or test fixtures; daemon logs never contain env values, tokens, prompt content, or raw frame payloads.
- Do not permanently modify `~/.vscode-server/data/Machine/settings.json` or dotfiles; backup/restore exact symlink for manual verification.
- Work stays on branch `spec1-core-session-bridge`; never commit to `main`. One logical change per commit.
- Node >= 20 (`package.json` engines). Existing test commands: `node --test test/*.test.mjs` (formal), `npm test` (formal + spike).
- Keep `src/daemon/web.mjs`, `src/daemon/history.mjs`, `web/index.html` unchanged in Spec 1 (Spec 4 assets).
- Existing prototype behavior that tests already pin stays green unless this plan explicitly changes it.

## Review Focus

- Two wrappers auto-spawn the daemon at the same moment, or a SIGKILLed daemon leaves a stale lock/socket: a reasonable user expects one live daemon, no hijacked socket, and automatic recovery next start. Pinned by Task 10.
- Extension reattaches while a pending permission/`AskUserQuestion` exists, before its initialize handshake completes: prompts must arrive after the initialize response exactly once. Pinned by Task 6.
- Worker dies at any moment — spawn failure, crash with a pending prompt, or a blank session before a provider id is known: users expect no stale answerable prompts and a clear revive-or-error result. Pinned by Tasks 4, 5.
- Malformed, partial, unknown, or oversized lines from either side: next valid frames must still work and the daemon must stay up. Pinned by Tasks 7, 8.
- Wrapper invoked with a CLI flag as `$1` or through direnv env: the right binary and environment must reach the worker. Pinned by Task 9.

---

### Task 1: Protocol helpers and version bump

**Files:**
- Modify: `src/shared/protocol.mjs`
- Create: `test/protocol.test.mjs`
- Test: `test/protocol.test.mjs`

**Interfaces:**
- Consumes: existing `protocol.mjs` exports.
- Produces:
  - `PROTOCOL_VERSION = 2`
  - `MAX_LINE_BYTES = 32 * 1024 * 1024`
  - `getMaxLineBytes(env = process.env): number` — positive integer from `env.CSB_MAX_LINE_BYTES`, else `MAX_LINE_BYTES`.
  - `extractProviderSessionId(frame): string | null` — first non-empty string from: `frame.session_id`, `frame.session_state?.session_id`, `frame.response?.response?.session_state?.session_id`.
  - `buildReviveArgs(args: string[], providerSessionId: string): string[]` — returns new array with `--continue`, `-c`, `--session-id <v>`, `--session-id=<v>`, `--resume <v>`, `--resume=<v>` removed, other args preserved in order, then `--resume <providerSessionId>` appended.

- [ ] **Step 1: Write failing unit tests in `test/protocol.test.mjs`**

Assertions:
- `PROTOCOL_VERSION === 2`.
- `extractProviderSessionId` returns id for top-level `session_id`, top-level `session_state.session_id`, and `control_response.response.response.session_state.session_id`; returns `null` for `null`, `{}`, empty string, missing.
- `buildReviveArgs(['--setting-sources=local'], 's1')` → `['--setting-sources=local', '--resume', 's1']`.
- Removes `--continue`, `-c`, `--session-id s1`, `--session-id=s1`, `--resume old`, `--resume=old` while preserving `--setting-sources=local`, `--permission-mode=default`; does not mutate input.
- `getMaxLineBytes({}) === MAX_LINE_BYTES`; `getMaxLineBytes({ CSB_MAX_LINE_BYTES: '1024' }) === 1024`; invalid/zero falls back to default.

- [ ] **Step 2: Run `node --test test/protocol.test.mjs`** — expected FAIL (helpers missing, version 1).

- [ ] **Step 3: Implement helpers in `src/shared/protocol.mjs`.**

- [ ] **Step 4: Run `node --test test/protocol.test.mjs`** — expected PASS.

- [ ] **Step 5: Commit:** `feat: add protocol v2 helpers for session metadata and revive`

---

### Task 2: Provider session id from initialize response (blank-session reattach)

**Files:**
- Modify: `src/daemon/session.mjs` (`handleWorkerLine` provider id extraction)
- Test: `test/daemon-bridge.test.mjs`

**Interfaces:**
- Consumes: `extractProviderSessionId` from Task 1.
- Produces: provider id bound from any worker frame, including the initialize `control_response` before any user frame; `--resume <providerId>` attaches to the live blank session.

- [ ] **Step 1: Add failing test** `test('blank session reattaches by provider id from initialize response', async (t) => { ... })`:
  - Start daemon; `c1` wrapper with `['--setting-sources=local']`; `initializeClient(c1, 'init-1')`.
  - Read provider id from init response at `response.response.response.session_state.session_id`; assert non-empty.
  - `c1.endInput(); await c1.waitExit();`
  - `c2` with `['--resume', providerId]`; `initializeClient(c2, 'init-2')`; send user `'pid'`; wait result `pid=`; assert same pid as `starts[0].pid`; `starts.length === 1`; daemon log matches `/reason=reattach/`.
- [ ] **Step 2: Run test** — expected FAIL (provider id null → second worker started).
- [ ] **Step 3: Implement** extraction with `extractProviderSessionId(frame)`; keep rebinding on change.
- [ ] **Step 4: Run `node --test test/daemon-bridge.test.mjs`** — expected PASS (all existing + new).
- [ ] **Step 5: Commit:** `fix: capture provider session id from initialize response`

---

### Task 3: Canonical session metadata and daemon queries

**Files:**
- Modify: `src/daemon/session.mjs` (`metadata()`), `src/daemon/daemon.mjs` (protocol handlers, `attach_ok`)
- Test: `test/daemon-bridge.test.mjs`

**Interfaces:**
- Consumes: `PROTOCOL_VERSION`, `Session.metadata()`.
- Produces:
  - Canonical metadata object exactly: `id`, `providerSessionId`, `cwd`, `pid`, `alive`, `initialized`, `attachedClients`, `pendingRequests`, `createdAt` (epoch ms), `updatedAt` (epoch ms), `bgsVisible: false`, `workerExit` (`null` until exit, then `{code, signal, at}`).
  - Client→daemon: `{type:'list_sessions', request_id}` and `{type:'session_info', request_id, sessionId? | providerSessionId?}` accepted on attached or unattached connections.
  - Daemon→client: `{type:'session_list', request_id, sessions}` sorted `updatedAt` desc (fallback `createdAt`); `{type:'session_info', request_id, session}`; errors use `{type:'error', message, request_id}`.
  - `attach_ok` includes `session: <metadata>`.
  - Protocol mismatch (`attach.protocol !== 2`) rejected with `error` before attach.
- Test helper: add `ProtocolClient` class to `test/daemon-bridge.test.mjs` (raw Unix socket, `send(message)`, `waitFor(predicate, timeoutMs, label)` over parsed NDJSON messages, `messages` array preserving order, `close()`).

- [ ] **Step 1: Add failing tests:**
  - `test('daemon exposes canonical session metadata and queries', ...)`:
    - Raw `ProtocolClient` unattached sends `list_sessions` `request_id:'ls-0'` → `session_list` with `request_id:'ls-0'`, `sessions: []`.
    - Wrapper `c1` starts session and initializes. Raw client sends `list_sessions` `'ls-1'` → one session; assert exact keys/values: `bgsVisible === false`, `workerExit === null`, `pendingRequests === 0`, `attachedClients === 1`, `initialized === true`, number timestamps.
    - Raw client sends `session_info` by `providerSessionId` and by daemon `id` → same metadata.
    - Raw client sends `session_info` with unknown id → `error` with `request_id`.
    - Raw `ProtocolClient` sends `attach` with `protocol: 1` → `error` mentioning protocol.
    - Raw `ProtocolClient` sends `attach` with `protocol: 2`, `realBinary`, `args: ['--resume', providerSessionId]`, `cwd`, `env: {}` → `attach_ok` includes canonical `session` metadata with `providerSessionId`; then send `detach`.
  - Keep the existing web tests in mind: they do not read the new fields.
- [ ] **Step 2: Run tests** — expected FAIL (queries unimplemented, missing fields).
- [ ] **Step 3: Implement** in `Session.metadata()` and `Daemon.handleConnectionLine`/`handleAttach`/`validateAttach`/`send` (allow `request_id` echo on errors).
- [ ] **Step 4: Run `node --test test/daemon-bridge.test.mjs`** — expected PASS.
- [ ] **Step 5: Commit:** `feat: expose canonical session metadata and queries`

---

### Task 4: Worker exit lifecycle

**Files:**
- Modify: `src/daemon/session.mjs` (unified worker exit handler)
- Test: `test/daemon-bridge.test.mjs`

**Interfaces:**
- Consumes: Task 3 `session_info` query.
- Produces: on worker exit (close or spawn error): `alive=false`, `worker=null`, `workerExit={code, signal, at}`, `initialized=false`, `initRequestIds` cleared, `pending` cleared, per-connection init/live-pending tracking cleared; broadcasts `worker_exit`; on spawn error also broadcasts `error` `failed to start worker: <message>` first; exit handler is idempotent per worker instance.

- [ ] **Step 1: Add failing test** `test('worker exit clears pending and initialized state and records workerExit', ...)`:
  - Start daemon; `c1` init; send user `'perm please'`; wait `control_request` (`can_use_tool`, Write).
  - Raw `ProtocolClient` `session_info` by provider id → `pendingRequests === 1`, `initialized === true`.
  - SIGKILL worker pid from `starts[0].pid`; wait `c1.exitPromise` (or daemon log `worker_exit`).
  - Raw `session_info` → `alive === false`, `initialized === false`, `pendingRequests === 0`, `workerExit.signal === 'SIGKILL'`, `workerExit.code === null`, `typeof workerExit.at === 'number'`.
- [ ] **Step 2: Run test** — expected FAIL (pending/initialized/workerExit stale).
- [ ] **Step 3: Implement** unified exit handler; ensure spawn error path emits `error` then `worker_exit` (`code: 127, signal: null`) exactly once.
- [ ] **Step 4: Run `node --test test/daemon-bridge.test.mjs`** — expected PASS.
- [ ] **Step 5: Commit:** `fix: clear session state and record workerExit on worker exit`

---

### Task 5: Worker recovery policy

**Files:**
- Modify: `src/daemon/session.mjs` (`reviveWithResume`), `src/daemon/daemon.mjs` (`handleAttach` dead/unknown/error paths)
- Test: `test/daemon-bridge.test.mjs`

**Interfaces:**
- Consumes: `buildReviveArgs` (Task 1), exit lifecycle (Task 4), metadata queries (Task 3).
- Produces:
  - `Session.reviveWithResume(resumeId): boolean` — target id = `this.providerSessionId || resumeId`; returns `false` without spawning if no target id; otherwise clears session client/pending/init state and starts worker with `buildReviveArgs(this.args, targetId)`.
  - `Daemon.handleAttach`: dead known session → revive; if revive returns false, send `error` and do **not** attach; unknown `--resume <id>` → create session and spawn worker with extension args unchanged, `providerSessionId: id`; new session as before.
  - Spawn failure: async `error` frame `failed to start worker: ...` + `worker_exit` (`127`, `null`); wrapper exits non-zero; session metadata `alive: false`.

- [ ] **Step 1: Add failing tests:**
  - `test('revive normalizes conversation flags to --resume', ...)`: `c1` args `['--setting-sources=local', '--continue']`; init; user `'pid'`; provider id from init response; end input; kill worker pid; wait exit; `c2` args `['--resume', providerId]`; init; user `'pid'`; assert `starts.length === 2`, `starts[1].args` contains `'--resume'` and `providerId`, does not contain `'--continue'`, contains `'--setting-sources=local'`; log `/reason=revive/`.
  - `test('dead session without provider id refuses revive', ...)`: raw `ProtocolClient` attach new session (no initialize sent); `attach_ok.sessionId`; kill worker pid from state; wait `session_info` alive false; raw client 2 attach args `['--resume', daemonSessionId]` → receives `error` mentioning cannot resume; `starts.length === 1`.
  - `test('session started with --session-id is matched by provider id on reattach', ...)`: `c1` args `['--setting-sources=local', '--session-id', 'fixed-session-id']`; init; user `'pid'`; end input; `c2` args `['--resume', 'fixed-session-id']`; init; user `'pid'`; same worker pid; `starts.length === 1`.
  - `test('unknown resume creates a new session from transcript', ...)`: `c1` args `['--resume', 'unknown-provider-id']`; init succeeds; user `'pid'`; result; `starts[0].args` includes `['--resume', 'unknown-provider-id']`.
  - `test('spawn failure reports error and exits non-zero', ...)`: raw `ProtocolClient` attach with `realBinary: '/nonexistent/claude', args: ['--setting-sources=local'], cwd: repoRoot, env: {}` → gets `error` containing `failed to start worker` then `worker_exit` `code: 127`; `session_info` `alive === false`. Also extend `TestClient` constructor with `realBinary = fakeWorkerPath` option; wrapper invocation with nonexistent binary exits with non-zero code.
- [ ] **Step 2: Run tests** — expected FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run `node --test test/daemon-bridge.test.mjs`** — expected PASS.
- [ ] **Step 5: Commit:** `feat: normalize worker revive and error paths`

---

### Task 6: Reattach replay ordering

**Files:**
- Modify: `src/daemon/session.mjs` (`attach`, `handleClientFrame`, frame delivery, pending replay)
- Test: `test/daemon-bridge.test.mjs` (update existing reattach-prompt assertions)

**Interfaces:**
- Consumes: existing pending map and `attach_ok`.
- Produces:
  - `attach` no longer replays pending frames immediately; it initializes per-connection `initRequestIds` (Set) and `livePendingIds` (Set).
  - `handleClientFrame` adds an initialize `control_request.request_id` to the connection's `initRequestIds` (also keeps session `initRequestIds`/`initialized` logic).
  - Worker frames are sent to every attached connection; any `control_request` frame sent live adds its `request_id` to that connection's `livePendingIds`.
  - When a worker `control_response` with `response.request_id` matching a connection's `initRequestIds` is forwarded, remove that id and replay each active pending request whose `requestId` is not in that connection's `livePendingIds`, after sending the init response, once per replay.
  - Resolved/canceled pending requests and pending cleared on worker exit are not replayed.

- [ ] **Step 1: Update existing test** `first valid control response wins...`: attach `c2` with `--resume sessionId`, call `initializeClient(c2, 'init-2')` **before** waiting for the replayed `control_request`.
- [ ] **Step 2: Add failing test** `test('pending control request is replayed after reattach initialize response', ...)`:
  - `c1` init, user `'perm please'`, wait permission `control_request` (`requestId`).
  - Raw `ProtocolClient` `c2` attach `args: ['--resume', providerId]`, wait `attach_ok`.
  - Wait 150 ms; assert `c2.messages` has no `frame` whose parsed frame is the pending `control_request`.
  - `c2` sends initialize `request_id:'init-raw-2'`; wait for both `frame` containing `control_response` `response.request_id === 'init-raw-2'` and `frame` containing the pending `control_request`; assert init-response message index < pending replay index; assert pending request appears exactly once on `c2`.
  - Resolve scenario: `c1` resolves pending; wait result `perm:allow`; then `c2` sends second initialize `'init-raw-3'`; after its response wait 150 ms and assert no `frame` with that already-resolved `requestId` is replayed.
- [ ] **Step 3: Run tests** — expected FAIL (pending arrives before init).
- [ ] **Step 4: Implement** per-connection gated replay; keep broadcast stderr/worker_exit behavior.
- [ ] **Step 5: Run `node --test test/daemon-bridge.test.mjs`** — expected PASS.
- [ ] **Step 6: Commit:** `fix: replay pending prompts after reattach initialize response`

---

### Task 7: Stream robustness (partial lines, malformed JSON, unknown frames)

**Files:**
- Modify: `src/daemon/daemon.mjs`, `src/daemon/session.mjs` (blank-line skipping, raw passthrough), `test/fixtures/fake-worker-cli.mjs`
- Modify: `test/daemon-bridge.test.mjs`

**Interfaces:**
- Consumes: `ProtocolClient` (Task 3), existing `TestClient`.
- Produces:
  - Blank/whitespace-only lines skipped on all streams; trailing `\r` stripped.
  - Malformed JSON client line forwarded raw to worker; malformed JSON worker line recorded and forwarded raw to attached clients; neither crashes or corrupts the next line.
  - Unknown frame types pass through untouched in both directions.
  - Invalid daemon-protocol JSON returns `error` to that connection and the connection stays usable.
  - Fake worker additions:
    - `start` record includes `envMarker: process.env.CSB_TEST_MARKER ?? null`.
    - Unparseable stdin line records `{event:'raw_line', line}` and continues.
    - Unknown parsed frame type records `{event:'unknown_client_frame', frameType: frame.type}` and continues.
    - User text containing `'malformed-output'`: writes raw line `not-json-{{{` to stdout, then emits assistant/result `'malformed-ok'`.
    - User text containing `'future-frame'`: emits `{type:'future_worker_frame', payload:{value:1}}`, then assistant/result `'future-ok'`.
    - User text containing `'oversized-output'` (Task 8): emits assistant text `'x'.repeat(4096)`, then result `'oversized-done'`.

- [ ] **Step 1: Add failing/coverage tests:**
  - `test('malformed and unknown frames pass through without corrupting streams', ...)`:
    - Raw `ProtocolClient` sends invalid JSON line `not json` (with `\n`) → receives `error`; then sends `{\"type\":\"ping\"}` → `pong` (connection usable).
    - Wrapper `c1` init; send raw malformed line via `c1.proc.stdin.write('not json\\n')`; wait until fake state records `raw_line`; then user `'pid'` still returns `pid=...`.
    - Wrapper sends `{type:'future_client_frame', value:7}`; fake state records `unknown_client_frame` with `frameType:'future_client_frame'`; next `'pid'` works.
    - Wrapper user `'future-frame'`: client receives JSON frame `type:'future_worker_frame'` with `payload.value === 1`, then result `'future-ok'`.
    - Raw `ProtocolClient` attach to a session (by `--resume` provider id) and initialize; send user `'malformed-output'`; collect `frame` messages: one has raw string `not-json-{{{`, then subsequent result `'malformed-ok'` arrives and next `'pid'` works.
  - Partial/CRLF test: wrapper stdin writes a JSON user frame in two chunks ending `\r\n`; works and returns result. Raw `ProtocolClient` writes `{"type":"ping"}` as two separate socket writes ending `\r\n`; receives `pong`.
  - `test('daemon log contains no env values or frame payloads', ...)`: raw `ProtocolClient` attach with `env` cloned from string-only `process.env` plus `ANTHROPIC_AUTH_TOKEN: 'super-secret-token-value'`, initialize, send user `'private prompt text'`; wait result; read daemon log and assert it does not contain `super-secret-token-value` or `private prompt text`.
- [ ] **Step 2: Run tests** — expected FAIL where behavior missing.
- [ ] **Step 3: Implement** line handling changes and fake worker fixture additions (keep `oversized-output` for Task 8).
- [ ] **Step 4: Run `node --test test/daemon-bridge.test.mjs`** — expected PASS.
- [ ] **Step 5: Commit:** `feat: harden stream framing against malformed and unknown frames`

---

### Task 8: Line-length caps

**Files:**
- Modify: `src/daemon/main.mjs`, `src/daemon/daemon.mjs`, `src/daemon/session.mjs`
- Test: `test/daemon-bridge.test.mjs`

**Interfaces:**
- Consumes: `getMaxLineBytes`/`MAX_LINE_BYTES` (Task 1), fake worker `'oversized-output'` (Task 7).
- Produces:
  - `Daemon` accepts `maxLineBytes` option passed from `main.mjs` (`getMaxLineBytes(process.env)`, env test knob `CSB_MAX_LINE_BYTES`, default 32 MiB); sessions get the same limit via daemon.
  - Client connection: any single line, or accumulated incomplete buffer, longer than `maxLineBytes` → log, send `{type:'error', message:'line too long'}`, close that connection only; daemon and other connections continue.
  - Worker stdout: line/buffer exceeding limit → log, terminate worker (`SIGTERM`, `SIGKILL` fallback after 2 s), then run exit lifecycle with `error` message `worker stdout line exceeded limit` followed by `worker_exit` (`code: 1, signal: null`); session `alive=false`, `pendingRequests=0`; further chunks from that worker ignored.

- [ ] **Step 1: Add failing test** `test('oversized lines close client connection and terminate worker safely', ...)`:
  - Start daemon with extra env `{ CSB_MAX_LINE_BYTES: '1024' }`.
  - Raw `ProtocolClient` connects, sends a JSON line of ~2000 chars + `\n` → receives `error` with `line too long`; socket closes; a second raw `ProtocolClient` can still `ping`/`pong` and `list_sessions` works.
  - Raw `ProtocolClient` attaches new session with fake worker, initialize; send user `'oversized-output'`; wait for daemon `error` message containing `worker stdout line exceeded limit` and `worker_exit` with `code === 1`; `session_info` shows `alive === false`, `pendingRequests === 0`, `workerExit.code === 1`; worker pid from state is no longer alive (`process.kill(pid, 0)` throws ESRCH after small wait).
- [ ] **Step 2: Run test** — expected FAIL.
- [ ] **Step 3: Implement** caps in `main.mjs` option parsing, `Daemon.handleConnection`, `Session.handleWorkerStdout`; wire `maxLineBytes`.
- [ ] **Step 4: Run `node --test test/daemon-bridge.test.mjs`** — expected PASS.
- [ ] **Step 5: Commit:** `feat: bound stream line lengths for clients and workers`

---

### Task 9: Wrapper direnv and fallback behavior tests

**Files:**
- Modify: `test/daemon-bridge.test.mjs` (fixture helper only if needed)
- Test: `test/daemon-bridge.test.mjs`

**Interfaces:**
- Consumes: fake worker `envMarker` from Task 7; wrapper env overrides `CSB_DIRENV_LOAD`, `CSB_SOCKET`, `CSB_DAEMON_AUTOSTART=0`, `CSB_NODE`, `FAKE_STATE_FILE`.
- Produces: verified wrapper behavior; no production changes expected in `bin/csb-wrapper.sh` or `src/wrapper/bridge.mjs` unless the test exposes a bug.

- [ ] **Step 1: Add failing/coverage test** `test('wrapper sources direnv load and falls back to claude on PATH when first arg is a flag', ...)`:
  - Start daemon; temp bin dir with executable `claude` script: `#!/usr/bin/env bash\nexec "<process.execPath>" "<fakeWorkerPath>" "$@"`; temp `direnv-load.sh` with `export CSB_TEST_MARKER=direnv-loaded\nexport PATH="<tmpbin>:$PATH"`.
  - Spawn `bash <wrapperPath> --some-flag --setting-sources=local` with env `CSB_SOCKET`, `CSB_DIRENV_LOAD=<load>`, `CSB_DAEMON_AUTOSTART=0`, `CSB_NODE=process.execPath`, `FAKE_STATE_FILE`. Drive initialize + user `'pid'` through stdin/stdout (reuse a local TestClient-like spawn with custom argv/env or extend `TestClient` with `firstArg`/`env` options).
  - Assert result starts `pid=`, exit code 0; state `start` record: `args` includes `'--some-flag'` and `'--setting-sources=local'`, `envMarker === 'direnv-loaded'`.
- [ ] **Step 2: Run test** — expected PASS if wrapper already conforms; if it fails, fix only the wrapper/bridge behavior needed (do not alter direnv semantics).
- [ ] **Step 3: Run `node --test test/daemon-bridge.test.mjs`** — expected PASS.
- [ ] **Step 4: Commit:** `test: cover wrapper direnv loading and flag fallback`

---

### Task 10: Single-instance daemon ownership

**Files:**
- Modify: `src/daemon/daemon.mjs` (lock/probe/start/stop), `src/daemon/main.mjs` (EALREADY clean exit)
- Modify: `test/daemon-bridge.test.mjs` (helpers for second daemon, spawned daemon cleanup, TestClient `autostart`/`stateDir` options)
- Test: `test/daemon-bridge.test.mjs`

**Interfaces:**
- Consumes: `getStateDir`, `daemon.log` path; existing `spawnDaemonDetached` in `src/wrapper/bridge.mjs` (unchanged).
- Produces:
  - Lock file `${socketPath}.lock` mode 0600 containing `${process.pid}\n`.
  - `Daemon.start()`:
    1. If probe connect to existing socket succeeds → throw `Error('daemon already running')` with `.code = 'EALREADY'`.
    2. Acquire lock via `openSync(lockPath, 'wx', 0o600)`. On `EEXIST`: read pid; if pid alive (`process.kill(pid, 0)` true or `EPERM`) or socket probe succeeds → throw `EALREADY`; else unlink stale lock and retry (bounded attempts).
    3. With lock held: re-probe socket; if live → unlink lock, throw `EALREADY`; if socket file exists but dead → unlink; bind server; on listen chmod socket 0600; on error unlink lock and throw.
  - `Daemon.stop()`: close server, unlink socket and lock.
  - `main.mjs`: `EALREADY` logs `daemon_already_running socket=<path>` to its log, closes log stream, exits 0; does not start web.

- [ ] **Step 1: Add failing tests:**
  - `test('second daemon exits cleanly and first keeps serving', ...)`: start daemon1; spawn daemon2 with same socket, separate `--log daemon2.log`; await exit; assert `code === 0`; daemon2 log matches `/daemon_already_running/`; raw `ProtocolClient` against daemon1 `ping` → `pong`; daemon1 log has one `daemon_listening`.
  - `test('stale socket and lock are recovered after SIGKILL', ...)`: start daemon; get pid from lock file; `process.kill(pid, 'SIGKILL')`; wait exit; assert socket file and lock file still exist; start new daemon same socket; wait connect; raw ping/pong; new lock pid === new daemon pid; stop new daemon gracefully (SIGTERM, wait exit) and assert socket file and lock file removed.
  - `test('concurrent wrapper autostart yields one daemon that outlives clients', ...)`: fresh temp dir `stateDir`; socketPath inside; start two `TestClient`s with `autostart: true`, `stateDir`, same socket, no daemon pre-started, args `['--setting-sources=local']`; both initialize concurrently; both send user `'pid'` and get results with different worker pids; read `stateDir/daemon.log`: exactly one `daemon_listening`, two `worker_start`; end both inputs; wait 200 ms; read lock pid and assert `process.kill(pid, 0)` does not throw; raw `ProtocolClient` `list_sessions` shows two sessions both `alive === true`. Cleanup in `t.after`: kill daemon pid SIGTERM, wait, rm temp dirs.
  - Extend `TestClient` options: `autostart` (default false), `stateDir` (sets `CSB_STATE_DIR`), `realBinary` (Task 5), `firstArg`/custom spawn for Task 9 as needed.
- [ ] **Step 2: Run tests** — expected FAIL (second daemon steals socket; race).
- [ ] **Step 3: Implement** lock/probe in `Daemon` and clean exit in `main.mjs`.
- [ ] **Step 4: Run `node --test test/daemon-bridge.test.mjs`** — expected PASS.
- [ ] **Step 5: Commit:** `feat: enforce single daemon instance with race-safe lock`

---

### Task 11: Verification record and full automated suite

**Files:**
- Create: `docs/verification/spec1-core-session-bridge.md`

**Interfaces:**
- Consumes: all tasks above; manual procedure from `spike/handoff.md` and design §7.
- Produces: verification document with automated results and manual checklist.

- [ ] **Step 1: Run full suite:** `npm test` and `node --test test/*.test.mjs`; capture pass/fail counts.
- [ ] **Step 2: Write `docs/verification/spec1-core-session-bridge.md`** containing:
  - Date, branch, Node version, CLI/extension version baseline `2.1.358`.
  - Automated commands + recorded results (actual counts/output summary).
  - Manual real-extension checklist with exact commands for settings backup/temporary wrapper/restore symlink from `spike/handoff.md`, and expected observations: new chat streams; permission/`AskUserQuestion`; reload/resume same session context; pending prompt replayed after handshake; worker kill → revive; router-only/no Anthropic services.
  - Result sections marked pending until manual run.
- [ ] **Step 3: Commit:** `docs: record Spec 1 automated verification results`

---

### Task 12: Manual real-extension verification and roadmap status

**Files:**
- Modify: `docs/verification/spec1-core-session-bridge.md`
- Modify: `docs/roadmap.md`

**Interfaces:**
- Consumes: Task 11 results; user available at VS Code UI on the remote host.
- Produces: completed manual checklist and honest roadmap status.

- [ ] **Step 1: Coordinate with user** to perform the real-extension click-through using the Task 11 procedure (headless server cannot click the webview). Do not modify dotfiles; restore the exact settings symlink afterward (`readlink -f` check).
- [ ] **Step 2: Record observed manual results** in `docs/verification/spec1-core-session-bridge.md` (pass/fail with notes and any captured new control frames without secrets). If a manual check fails, stop and report; do not tick items.
- [ ] **Step 3: Update `docs/roadmap.md`** — tick Spec 1 "Must deliver" items that are verified, set phase progress/status row honestly. Leave unchecked anything unverified (e.g. manual item if not run).
- [ ] **Step 4: Run `npm test`** once more — expected all PASS.
- [ ] **Step 5: Commit:** `docs: record Spec 1 manual verification and roadmap status`
