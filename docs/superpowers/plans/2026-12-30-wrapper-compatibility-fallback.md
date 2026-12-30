# Wrapper Compatibility and Operational Fallback Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Remove the wrapper's forced nonessential-traffic env var, make reattach/revive use the latest attach environment, and fall back to direct CLI execution when the daemon is unavailable with autostart disabled.

**Architecture:** All three changes stay inside the existing wrapper (`bin/csb-wrapper.sh`, `src/wrapper/bridge.mjs`) and daemon (`src/daemon/daemon.mjs`, `src/daemon/session.mjs`); shared pure helpers for env comparison and cwd policy live in a new `src/shared/env.mjs`. No wrapper↔daemon protocol change and no new settings.

**Tech Stack:** Node.js ESM (>=20), `node:test` + `node:assert/strict`, existing fake CLI fixture.

**Spec:** `docs/superpowers/specs/2026-12-30-wrapper-compatibility-fallback-design.md`

## Global Constraints

- Node.js `>=20`; no npm dependencies.
- No new `CSB_*` switches or wrapper options; no wrapper↔daemon protocol version bump.
- Never log env values or tokens; only env key names (redacted-key logging).
- Stdout of wrapper is the stream-json channel; diagnostics only on stderr.
- Never touch real `~/.claude`, real router, dotfiles, or active sessions during probes/verification.
- English only in repo files (docs, comments, commit messages).
- Test commands: `node --test test/*.test.mjs` (formal) and `npm test` (all).
- Do not commit to `main` unless instructed; if committing, use a feature branch.
- `DISABLE_TELEMETRY=1` and `DISABLE_AUTOUPDATER=1` defaults stay unchanged.

## Review Focus

- Reattach **unchanged** session when VS Code per-window vars (`VSCODE_*`, `CLAUDE_CODE_MESSAGING_*`, `CLAUDE_CODE_SSE_PORT`, `DIRENV_DIFF`) change: must NOT restart or drop pending prompts. (Task 5)
- Stdin bytes written **immediately** (or EOF) before the daemon connection decision in fallback: must all reach the child and the wrapper must not exit early. (Task 6)
- Fallback child dies by **signal** or wrapper receives SIGTERM: signal is propagated, not converted into a generic exit code; child stdout stays byte-exact. (Task 6)
- Reattach with **changed relevant env** while a pending prompt exists / another client is attached: old pending cleared as `worker_exit`, other client receives `worker_exit`, reattaching client only gets `attach_ok` after the replacement worker is spawned. (Task 5)
- Daemon **reachable but rejects handshake**: no fallback and no double process. (Task 6)

---

### Task 1: RC-1 — wrapper stops forcing `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`

**Files:**
- Modify: `bin/csb-wrapper.sh:13-16`
- Modify: `test/daemon-bridge.test.mjs` (`TestClient` constructor ~line 91-112 and offline-defaults test ~line 1592)
- Test: `test/daemon-bridge.test.mjs`

**Interfaces:**
- Produces: `TestClient({ ..., unsetEnv = [] })` deletes listed keys from the merged child environment before spawning `/bin/bash bin/csb-wrapper.sh`.
- Produces: worker start state `envFlags.disableNonessentialTraffic` is `null` when unset.

- [x] **Step 1: Extend `TestClient` with `unsetEnv`**

In `test/daemon-bridge.test.mjs`, add `unsetEnv = []` to the constructor object, build `const childEnv = { ...process.env, CSB_SOCKET: socketPath, CSB_DAEMON_AUTOSTART: ..., CSB_DIRENV_LOAD: ..., CSB_NODE: process.execPath, FAKE_STATE_FILE: stateFile, ...env }`, `for (const key of unsetEnv) delete childEnv[key];`, and pass `env: childEnv` to `spawn`.

- [x] **Step 2: Replace the offline-defaults test and add a pass-through test (failing first)**

Replace the test at ~line 1592 with:

```js
test('wrapper leaves nonessential traffic unset and keeps telemetry and autoupdate defaults', async (t) => {
  // start daemon + client with
  // env: {}, unsetEnv: ['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'DISABLE_TELEMETRY', 'DISABLE_AUTOUPDATER']
  // initialize, send userFrame('pid'), wait result pid=
  // assert start.envFlags deepEqual { disableNonessentialTraffic: null, disableTelemetry: '1', disableAutoupdater: '1' }
});

test('wrapper passes through caller nonessential traffic values unchanged', async (t) => {
  // for value of ['0', '1']: new client env { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: value }
  // initialize, send userFrame('pid'), wait result, assert the new start event's
  // envFlags.disableNonessentialTraffic === value
});
```

Use unique `stateFile` per case and kill/end each client like existing tests do.

- [x] **Step 3: Run tests to verify they fail**

Run: `node --test --test-name-pattern="nonessential traffic" test/daemon-bridge.test.mjs`
Expected: FAIL — unset case gets `'1'` instead of `null`; `'0'` case gets `'0'` (pass-through already passes because `${VAR:-1}` keeps non-empty values; the unset test is the failing one).

- [x] **Step 4: Remove the export from `bin/csb-wrapper.sh`**

Delete the `export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=...` line and adjust the comment above the remaining two exports to say telemetry/auto-update defaults only. Keep `DISABLE_TELEMETRY` and `DISABLE_AUTOUPDATER` lines unchanged.

- [x] **Step 5: Run tests to verify they pass**

Run: `node --test --test-name-pattern="nonessential traffic" test/daemon-bridge.test.mjs`
Expected: PASS.

- [x] **Step 6: Checkpoint**

Run `node --test test/daemon-bridge.test.mjs`. Do not commit to `main`; if committing, create a feature branch and commit `fix(wrapper): stop forcing CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`.

---

### Task 2: Shared env comparison and cwd policy helpers

**Files:**
- Create: `src/shared/env.mjs`
- Test: `test/env-diff.test.mjs`

**Interfaces:**
- Produces: `RESUME_ACROSS_CWD` (boolean const, initial `false`, flipped only by Task 3 result).
- Produces: `IGNORED_ENV_KEYS` (frozen string array): `PWD`, `OLDPWD`, `SHLVL`, `_`, `DIRENV_DIR`, `DIRENV_DIFF`, `DIRENV_WATCHES`, `DIRENV_FILE`, `DIRENV_LOG_FORMAT`, `BASH_ENV`, `CLAUDE_CODE_MESSAGING_SOCKET`, `CLAUDE_CODE_MESSAGING_TOKEN`, `CLAUDE_CODE_SSE_PORT`, `CSB_SOCKET`, `CSB_STATE_DIR`, `CSB_DAEMON_AUTOSTART`, `CSB_DIRENV_LOAD`, `CSB_NODE`, `CSB_BRIDGE`, `CSB_MAX_LINE_BYTES`, `CSB_BRIDGE_DEBUG`, `CSB_WEB_ALLOWED_HOSTS`, `CSB_LOG_MAX_BYTES`, `CSB_LOG_KEEP_FILES`.
- Produces: `IGNORED_ENV_PREFIXES` = frozen `['VSCODE_']`.
- Produces: `isIgnoredEnvKey(key, { ignoreKeys = IGNORED_ENV_KEYS, ignorePrefixes = IGNORED_ENV_PREFIXES } = {}) -> boolean`.
- Produces: `TRANSCRIPT_ENV_KEYS = Object.freeze(['CLAUDE_CONFIG_DIR', 'HOME'])`; `diffTranscriptEnv(previousEnv = {}, nextEnv = {}) -> string[]` (sorted changed names among `TRANSCRIPT_ENV_KEYS`, exact string / presence comparison, names only).
- Produces: `diffRelevantEnv(previousEnv = {}, nextEnv = {}, options = {}) -> string[]` — union of keys, ignored keys and `TRANSCRIPT_ENV_KEYS` excluded, exact string comparison, returns sorted changed key names only (added, removed, value-changed). Key absent vs `''` is a change.
- Produces: `preserveTranscriptEnv(sessionEnv = {}, nextEnv = {}) -> object` — shallow copy of `nextEnv`; for each key of `TRANSCRIPT_ENV_KEYS`: if `sessionEnv` has the key, set the copy to `sessionEnv`'s value; otherwise delete the key from the copy.
- Produces: `normalizeSpawnEnv(env = {}, cwd) -> object` — shallow copy; if `PWD` is an own key of `env`, sets it to `cwd`; does not mutate input.
- Produces: `resolveResumeCwd(sessionCwd, attachCwd, crossCwd = RESUME_ACROSS_CWD) -> { cwd, mismatch }` — `cwd` is `attachCwd` when `crossCwd` else `sessionCwd`; `mismatch` is `attachCwd !== sessionCwd`.

- [x] **Step 1: Write failing unit tests in `test/env-diff.test.mjs`**

Cover exactly:
- `diffRelevantEnv({ ALPHA: '1', BETA: '2' }, { ALPHA: '1x', BETA: '2', GAMMA: '3' })` → `['ALPHA', 'GAMMA']`.
- removal: `{ ALPHA: '1' } -> {}` → `['ALPHA']`.
- unset vs empty: `{} -> { ALPHA: '' }` → `['ALPHA']`.
- ignored keys: unchanged relevant env plus changed `PWD`, `VSCODE_PID`, `CLAUDE_CODE_MESSAGING_TOKEN`, `DIRENV_DIFF`, `CSB_SOCKET` → `[]`.
- transcript keys never trigger: `{ ANTHROPIC_AUTH_TOKEN: 't', HOME: '/a', CLAUDE_CONFIG_DIR: '/x' } -> { ANTHROPIC_AUTH_TOKEN: 't', HOME: '/b', CLAUDE_CONFIG_DIR: '/y' }` → `diffRelevantEnv` `[]`; `diffTranscriptEnv` → `['CLAUDE_CONFIG_DIR', 'HOME']`.
- non-blanket `CSB_`: `{ CSB_TEST_MARKER: 'a' } -> { CSB_TEST_MARKER: 'b' }` → `['CSB_TEST_MARKER']`.
- `isIgnoredEnvKey('VSCODE_IPC_HOOK', ...)` true; `'ANTHROPIC_BASE_URL'` false.
- `preserveTranscriptEnv({ HOME: '/old', CLAUDE_CONFIG_DIR: '/cfg' }, { HOME: '/new', TOKEN: 'x' })` → `{ HOME: '/old', CLAUDE_CONFIG_DIR: '/cfg', TOKEN: 'x' }`; recorded-absent key is removed from copy: `preserveTranscriptEnv({}, { HOME: '/new', K: 'v' })` → `{ K: 'v' }`; inputs unchanged.
- `normalizeSpawnEnv({ PWD: '/a', K: 'v' }, '/b')` → `{ PWD: '/b', K: 'v' }`; `{ K: 'v' }` with cwd `/b` leaves no `PWD` key; input object unchanged.
- `resolveResumeCwd('/s', '/a', false)` → `{ cwd: '/s', mismatch: true }`; `('/s','/s',false)` → `{ cwd: '/s', mismatch: false }`; `('/s','/a',true)` → `{ cwd: '/a', mismatch: true }`.
- Result of diff contains only key names (assert deepEqual against key literals; never values).

- [x] **Step 2: Run test to verify it fails**

Run: `node --test test/env-diff.test.mjs`
Expected: FAIL — cannot find module `../src/shared/env.mjs`.

- [x] **Step 3: Implement `src/shared/env.mjs`**

Export the constants/functions with the exact signatures above. `diffRelevantEnv` iterates `new Set([...Object.keys(previousEnv), ...Object.keys(nextEnv)])`, skips ignored keys, compares `previousEnv[key] !== nextEnv[key]`, returns `.sort()`.

- [x] **Step 4: Run test to verify it passes**

Run: `node --test test/env-diff.test.mjs`
Expected: PASS.

- [x] **Step 5: Checkpoint**

Leave uncommitted unless told; commit message if committing: `feat(shared): add env diff and cwd policy helpers`.

---

### Task 3: Sandboxed cross-cwd `--resume` probe (verification, no production code)

**Files:**
- Create (throwaway, outside repo): temp dir via `mktemp -d`
- Create: `docs/verification/change-2026-12-30-wrapper-compatibility.md` (verification record)

**Interfaces:**
- Consumes: `RESUME_ACROSS_CWD` from Task 2.
- Produces: recorded probe result; flip `RESUME_ACROSS_CWD` to `true` only if cross-cwd resume demonstrably keeps prior history.

- [x] **Step 1: Set up sandbox**

Create `ROOT=$(mktemp -d)`, `HOME_DIR=$ROOT/home`, `A=$ROOT/a`, `B=$ROOT/b`, `TMP=$ROOT/tmp`; `mkdir -p` all. All probe CLI runs use `env HOME=$HOME_DIR XDG_CONFIG_HOME=$HOME_DIR/.config XDG_CACHE_HOME=$HOME_DIR/.cache XDG_STATE_HOME=$HOME_DIR/.state TMPDIR=$TMP ANTHROPIC_BASE_URL=http://127.0.0.1:3999 ANTHROPIC_AUTH_TOKEN=probe-dummy CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_TELEMETRY=1 DISABLE_AUTOUPDATER=1`.

- [x] **Step 2: Write a stub router in `$ROOT/stub.mjs`**

Node `http` server on `127.0.0.1:3999` logging each request body (method + path + whether body contains prior message text) to `$ROOT/stub.log`. On `POST /v1/messages` return HTTP 200 JSON Anthropic message `{ id: 'msg_probe', type: 'message', role: 'assistant', model: 'probe', content: [{ type: 'text', text: 'pong' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }`; if CLI requires streaming, return SSE `message_start`/`content_block_start`/`content_block_delta`/`content_block_stop`/`message_delta`/`message_stop` events for `stream: true`. Start it with `node $ROOT/stub.mjs &` and stop it afterwards.

- [x] **Step 3: Create a session in A and resume from B**

Run in `A`: `claude -p "probe-one" --output-format json --session-id 11111111-1111-4111-8111-111111111111 --setting-sources=local` (no permission prompts needed for a text-only prompt). Confirm transcript exists at `$HOME_DIR/.claude/projects/$(echo $A | sed 's#/#-#g')/11111111-1111-4111-8111-111111111111.jsonl` (project dir encoding per CLI; list `$HOME_DIR/.claude/projects` to locate it).

Then run in `B`: `claude -p "probe-two" --output-format json --resume 11111111-1111-4111-8111-111111111111 --setting-sources=local`. Record: exit code, stderr/stdout error text, whether `$ROOT/stub.log` shows a second request containing prior transcript/history (`probe-one`), and whether any transcript was created under `$HOME_DIR/.claude/projects/` for `B`.

- [x] **Step 4: Record result and apply policy**

Write the results (CLI version `2.1.358`, commands, redacted observations) into `docs/verification/change-2026-12-30-wrapper-compatibility.md`. Confirm real `~/.claude` untouched (no new project dirs from the probe; sandbox HOME proves paths). If cross-cwd resume returned prior context and succeeded, set `RESUME_ACROSS_CWD = true` in `src/shared/env.mjs` and re-run `node --test test/env-diff.test.mjs`; otherwise leave `false` (expected). Clean up `$ROOT` (`rm -rf "$ROOT"`).

- [x] **Step 5: Checkpoint**

Verification record saved; no commit to `main` unless instructed.

---

### Task 4: RC-2 — revive uses latest attach env/args/cwd

**Files:**
- Modify: `src/daemon/session.mjs` (`reviveWithResume` ~line 290)
- Modify: `src/daemon/daemon.mjs` (`handleAttach` resume-existing dead branch ~line 423)
- Modify: `test/fixtures/fake-worker-cli.mjs` (`record('start', ...)` ~line 49)
- Test: `test/daemon-bridge.test.mjs`

**Interfaces:**
- Produces: fake worker start event adds `cwd: process.cwd()`, `envHome: process.env.HOME ?? null`, `envBaseUrl: process.env.ANTHROPIC_BASE_URL ?? null`, `envPwd: process.env.PWD ?? null` (keep existing `envMarker`, `envFlags`).
- Produces: `Session.reviveWithResume({ realBinary = this.realBinary, args = this.args, env = this.env, cwd = this.cwd } = {}) -> boolean` — computes `preserveTranscriptEnv(this.env, env)` and logs `transcript_env_mismatch session=<id> name=<KEY>` for each key from `diffTranscriptEnv(this.env, env)`; updates `realBinary`, `cwd`, `env = normalizeSpawnEnv(preservedEnv, cwd)`, then spawns `buildReviveArgs(args, this.providerSessionId)`.
- Consumes: `normalizeSpawnEnv`, `resolveResumeCwd`, `preserveTranscriptEnv`, `diffTranscriptEnv` from `src/shared/env.mjs`.

- [x] **Step 1: Extend fake worker start record and write failing test**

In `test/daemon-bridge.test.mjs`, add test `revive uses latest attach env, args, and cwd policy`:
- Create temp `sessionCwd` and `otherCwd`.
- `TestClient` c1 args `['--setting-sources=local']` (daemon launched with cwd? TestClient spawns wrapper with process.cwd; wrapper uses process.cwd() as attach cwd — to control cwd, spawn TestClient wrapper with `{ cwd }`? Add optional `cwd` to TestClient constructor and pass to `spawn`; if omitted keep default). Use c1 with `cwd: sessionCwd`; initialize; send `userFrame('pid')`; read worker pid from result; capture provider id from start event `sessionId`.
- End c1 input (`c1.endInput()`), then kill worker pid with `process.kill(pid, 'SIGTERM')`; wait via `ProtocolClient` `session_info` `alive === false`.
- Start c2 with `cwd: otherCwd`, args `['--session-id', 'stale-id', '--resume', providerId, '--setting-sources=local']`, env `{ ANTHROPIC_BASE_URL: 'http://127.0.0.1:4567' }`; initialize and send `pid`; wait result.
- Assert start events: second start has `resume === providerId`, `args` contains `--resume` and `providerId`, does NOT contain `--session-id` or `stale-id`, `args` contains `--setting-sources=local`, `envBaseUrl === 'http://127.0.0.1:4567'`, `cwd === sessionCwd` (when `RESUME_ACROSS_CWD` false), `envPwd === sessionCwd`.
- Assert daemon log contains `cwd_mismatch` with `session=` and `kept=${sessionCwd}` when policy false (skip if Task 3 set `RESUME_ACROSS_CWD` true; in that case assert `cwd === otherCwd` and restart/revive updated cwd; write the assertion branching on imported `RESUME_ACROSS_CWD`).

- [x] **Step 2: Run test to verify it fails**

Run: `node --test --test-name-pattern="revive uses latest attach" test/daemon-bridge.test.mjs`
Expected: FAIL — start event lacks `envBaseUrl` first, then after adding fixture shows old env/cwd/args.

- [x] **Step 3: Implement**

- `fake-worker-cli.mjs`: add the four fields to `record('start', ...)`.
- `session.mjs`: `reviveWithResume({ realBinary, args, env, cwd } = {})` as above, including `preserveTranscriptEnv`/`diffTranscriptEnv` and logging; import from `../shared/env.mjs`.
- `daemon.mjs` dead session branch: compute `const { cwd: effectiveCwd, mismatch } = resolveResumeCwd(session.cwd, message.cwd);` if `mismatch && !RESUME_ACROSS_CWD` log ``cwd_mismatch session=${session.id} kept=${effectiveCwd}``; call `session.reviveWithResume({ realBinary: message.realBinary, args: message.args, env: message.env, cwd: effectiveCwd })`.

- [x] **Step 4: Run test and existing revive tests**

Run: `node --test --test-name-pattern="revive" test/daemon-bridge.test.mjs`
Expected: PASS (existing revive tests still pass; if `TestClient` defaults omitted, existing tests keep process.cwd — only add optional `cwd` passthrough).

- [x] **Step 5: Checkpoint**

Run full `node --test test/daemon-bridge.test.mjs`. Commit (feature branch only) `feat(daemon): use latest attach env and cwd on revive`.

---

### Task 5: RC-2 — live reattach env-change restart with serialization

**Files:**
- Modify: `src/daemon/session.mjs` (constructor, new helpers, control-response guard, `reviveWithResume`/`startWorker` interplay)
- Modify: `src/daemon/daemon.mjs` (`handleAttach` async + per-session lock + live branch)
- Test: `test/daemon-bridge.test.mjs`

**Interfaces:**
- Consumes: `diffRelevantEnv`, `normalizeSpawnEnv`, `resolveResumeCwd`, `RESUME_ACROSS_CWD`.
- Produces: `Session.restarting` boolean (default `false`), `Session.runExclusive(fn) -> Promise<result>` (serializes per session, recovers after rejection), `Session.terminateWorkerForRestart() -> Promise<void>`, `Session.restartWorkerForAttach({ realBinary, args, env, cwd }) -> Promise<boolean>`.
  - `restartWorkerForAttach`: if `!this.providerSessionId` logs `worker_restart_skipped session=<id> reason=no_provider_session_id` and returns `false`; else sets `restarting = true`, awaits `terminateWorkerForRestart()`, computes `preservedEnv = preserveTranscriptEnv(this.env, env)`, logs `transcript_env_mismatch session=<id> name=<KEY>` for each `diffTranscriptEnv(this.env, env)`, updates `realBinary/cwd/env` (`env = normalizeSpawnEnv(preservedEnv, cwd)`), spawns `buildReviveArgs(args, providerSessionId)` with `resumeCount += 1` via `startWorker`, returns `true`; resets `restarting` in `finally`.
- Produces: `handleClientControlResponse` returns `{ status: 'ignored', reason: 'worker restarting' }` when `this.restarting`.
- Produces: daemon log lines `worker_restart session=<id> reason=env_changed changed=<first20 sorted joined by comma>[+N more]` and `worker_restart_skipped ...`; keys only, never values.
- Produces: `handleAttach` becomes `async`; existing-session work runs inside `session.runExclusive(...)`; `conn.session = session` only after successful attach and only if `!conn.socket.destroyed`.

- [x] **Step 1: Add failing tests in `test/daemon-bridge.test.mjs`**

1. `live reattach with changed relevant env restarts worker with new env and resume id`:
   - c1 (`cwd: dirA`, args `['--setting-sources=local']`, env `{ ANTHROPIC_AUTH_TOKEN: 'secret-old-123' }`): initialize, capture provider id and old pid via `userFrame('pid')`, `c1.endInput()` (worker stays alive). Confirm via ProtocolClient `session_info` alive true and pending 0.
   - c2 (`cwd: dirA`, args `['--resume', providerId]`, env `{ ANTHROPIC_AUTH_TOKEN: 'secret-new-456' }`): initialize and `userFrame('pid')`, wait result.
   - Assert: new result pid !== old pid; last start event has `resume === providerId`, `pid === newPid`; there are 2 start events; daemon log contains `worker_restart` with `reason=env_changed` and `ANTHROPIC_AUTH_TOKEN`; log does NOT contain `secret-old-123` or `secret-new-456`.
2. `live reattach with volatile-only env differences does not restart and keeps pending prompt`:
   - c1 initialize; send `userFrame('perm-test')`; wait `control_request` frame (can_use_tool Write) and capture pending id; `c1.endInput()`.
   - c2 same relevant env, args `['--resume', providerId]`, env `{ DIRENV_DIFF: 'changed', VSCODE_PID: '42', CLAUDE_CODE_MESSAGING_TOKEN: 'tok', PWD: '/elsewhere', CSB_SOCKET: '/ignored' }`; keep same env marker/relevant values as c1; attach.
   - Assert only 1 start event; pid unchanged (compare via ProtocolClient session_info `pid`); c2 receives replayed `control_request` with same request_id; `pending_list` has 1 active pending.
3. `live reattach with no provider session id skips restart`:
   - Unit test using `Session` with stub daemon `{ log: () => {}, maxLineBytes: 1024 * 1024 }`, options `{ id: 's1', realBinary: fakeWorkerPath, args: ['--setting-sources=local'], cwd: tmp, env: {}, providerSessionId: null }`; `session.startWorker()`; await short delay for spawn pid; call `await session.restartWorkerForAttach({ realBinary: fakeWorkerPath, args: [], env: { ALPHA: '1' }, cwd: tmp })` → resolves `false`, worker pid unchanged, then `await session.stop()`.
4. `bgsVisible preserved across env-change restart`:
   - c1 initialize; send a synthetic user frame with `/bgs on` via wrapper? Use existing pattern from bgs tests (grep `bgs` in daemon-bridge.test.mjs / bgs.test.mjs) or ProtocolClient? Simplest via c1 `send(userFrame('/bgs on'))`; wait frames; assert via ProtocolClient `session_info` `bgsVisible === true`; end c1; c2 changed env attach resume id; assert `session_info` `bgsVisible === true`.
5. `control response is ignored while restarting`:
   - Unit test on a `Session` instance: set a fake pending entry in `session.pending` map with resolved false; set `session.restarting = true`; call `session.handleClientControlResponse({ id: 'c', socket: null }, '{}', { response: { request_id: 'req-1' } })` → returns `{ status: 'ignored', reason: 'worker restarting' }` and pending stays unresolved.
6. `runExclusive serializes callbacks`:
   - Unit test: start two async callbacks with a deferred promise in first; second must not start until first resolves; both results returned; a rejected first does not block second.
7. `transcript-location env changes do not trigger restart and are preserved on restart`:
   - c1 (`env: { HOME: '/tmp/home-a', ANTHROPIC_AUTH_TOKEN: 'same', ANTHROPIC_BASE_URL: 'http://old' }`) initialize; capture provider id; endInput.
   - c2 same relevant env but `HOME: '/tmp/home-b'` → no restart (1 start event), daemon log contains `transcript_env_mismatch` with `name=HOME` and no value strings.
   - c3 `HOME: '/tmp/home-b', ANTHROPIC_AUTH_TOKEN: 'same', ANTHROPIC_BASE_URL: 'http://new'` → restart (2 start events), new start event has `envHome === '/tmp/home-a'` and `envBaseUrl === 'http://new'`; log has `worker_restart ... ANTHROPIC_BASE_URL` only (HOME is not listed as a trigger? if included in diff? it is excluded) and `transcript_env_mismatch ... name=HOME`.

Use the existing test helpers (`startDaemon`, `TestClient`, `ProtocolClient`, `initializeClient`, `userFrame`, `readState`, `waitFor`, `delay`). For the pending replay assertion reuse the existing initialize + frame wait pattern already used in pending tests.

- [x] **Step 2: Run new tests to verify they fail**

Run: `node --test --test-name-pattern="live reattach|provider session id skips|bgsVisible preserved|restarting|runExclusive" test/daemon-bridge.test.mjs`
Expected: FAIL (missing restart behavior).

- [x] **Step 3: Implement session helpers**

In `src/daemon/session.mjs`:
- Constructor: `this.restarting = false; this.lockChain = Promise.resolve();`
- `runExclusive(fn)`: chain `const next = this.lockChain.then(fn, fn); this.lockChain = next.then(() => {}, () => {}); return next;`
- `terminateWorkerForRestart()`: if no worker/alive false/return; create promise resolved on worker `exit` event (or immediately if `exitCode !== null || signalCode !== null`); send `SIGTERM`; timer 2000 ms sends `SIGKILL`; second timer 2000 ms resolves anyway; clear timers on exit. Log `worker_stop_requested`/`worker_force_kill` as appropriate (reuse messages) but do not touch clients/pending directly.
- `restartWorkerForAttach({ realBinary, args, env, cwd })` as in Interfaces; import `diffRelevantEnv`/`normalizeSpawnEnv` as needed (diff used in daemon).
- `handleClientControlResponse`: at top after envelope requestId check? Guard before consulting pending: `if (this.restarting) return { status: 'ignored', reason: 'worker restarting' };` (do not log token values; log `control_response_ignored ... reason=restarting`).

- [x] **Step 4: Implement daemon attach flow**

In `src/daemon/daemon.mjs`:
- Import `RESUME_ACROSS_CWD, diffRelevantEnv, resolveResumeCwd` from `../shared/env.mjs`.
- Restart precondition is `providerSessionId !== null` (as stated in `restartWorkerForAttach`); do not add an `initialized` or transcript-existence gate.
- Make `handleAttach` async; keep validation synchronous first. Compute `resumeId` as today.
- For `session` found (existing): wrap dead/revive/live handling in `await session.runExclusive(async () => { ... })`; re-check `session.alive` inside because it may have changed while queued.
- Live branch:
  ```js
  const changedKeys = diffRelevantEnv(session.env, message.env);
  const { cwd: effectiveCwd, mismatch } = resolveResumeCwd(session.cwd, message.cwd);
  if (mismatch && !RESUME_ACROSS_CWD) this.log(`cwd_mismatch session=${session.id} kept=${session.cwd}`);
  const cwdChanged = RESUME_ACROSS_CWD && mismatch;
  let restarted = false;
  if (changedKeys.length > 0 || cwdChanged) {
    restarted = await session.restartWorkerForAttach({
      realBinary: message.realBinary,
      args: message.args,
      env: message.env,
      cwd: effectiveCwd,
    });
    if (restarted) {
      const shown = changedKeys.slice(0, 20).join(',');
      const suffix = changedKeys.length > 20 ? `+${changedKeys.length - 20} more` : '';
      this.log(`worker_restart session=${session.id} reason=${changedKeys.length ? 'env_changed' : 'cwd_changed'} changed=${shown}${suffix}`);
    }
  }
  ```
- Before `session.attach(conn)` and before assigning `conn.session`: if `conn.socket.destroyed` return.
- New-session branches unchanged.
- Ensure a thrown error inside locked work logs and does not leave the connection attached (`try/catch` in handleAttach or caller; keep process stable, send error to conn if possible).

- [x] **Step 5: Run new tests and existing daemon tests**

Run: `node --test test/daemon-bridge.test.mjs`
Expected: PASS; if existing same-env reattach tests now restart, check which env key leaked into `diffRelevantEnv` and only add that known-volatile key to `IGNORED_ENV_KEYS` (documented reason) — do not loosen by ignoring relevant keys.

- [x] **Step 6: Checkpoint**

Commit (feature branch only) `feat(daemon): restart live worker on relevant env change at reattach`.

---

### Task 6: RC-3 — direct-exec fallback in `bridge.mjs`

**Files:**
- Modify: `src/wrapper/bridge.mjs`
- Create: `test/fixtures/fallback-child.mjs`
- Test: `test/daemon-bridge.test.mjs` (wrapper tests section)

**Interfaces:**
- Produces fixture `test/fixtures/fallback-child.mjs`:
  - `--echo`: raw stdin bytes piped to stdout unchanged; on stdin end exits with `Number(process.env.FALLBACK_EXIT_CODE ?? 0)`.
  - `--self-signal SIGTERM`: on first stdin data (or immediately if stdin already closed) sends itself that signal.
  - `--term-marker`: installs SIGTERM handler writing `child-got-sigterm\n` to stderr and exiting 0; otherwise stays alive until stdin ends or signal.
  - If `FALLBACK_MARKER` env is set, creates/touches that file at startup before anything else.
- Produces wrapper behavior constants in `bridge.mjs`: input mode `'buffering' | 'bridged' | 'fallback'`, fallback stderr line containing `running without bridge features (no persistence, no web UI, no /bgs, no shared prompts)`.

- [x] **Step 1: Create the fixture and failing tests**

Write `test/fixtures/fallback-child.mjs` (chmod not required when invoked via `node`? wrapper expects executable path as `$1`; existing fake worker is executable — make fixture executable `chmod +x` and add shebang `#!/usr/bin/env node`; alternatively tests pass `process.execPath`? Wrapper treats `$1` as real binary, so pass fixture path with exec bit checked `fs.accessSync(fixture, X_OK)`; add `chmod +x` in repo/commit).

Tests in `test/daemon-bridge.test.mjs` using a helper to spawn `/bin/bash bin/csb-wrapper.sh <fallbackChild> <args...>` with `CSB_DAEMON_AUTOSTART: '0'`, `CSB_SOCKET: <temp>/missing.sock`, `CSB_STATE_DIR: <temp>`, `CSB_DIRENV_LOAD: '/nonexistent'`, `CSB_NODE: process.execPath`, plus per-test env; collect stdout bytes, stderr, close `{code, signal}`:

1. `wrapper falls back to direct exec when daemon missing and autostart disabled`:
   - args `['--echo']`; write two NDJSON lines immediately after spawn (`{"type":"user","message":"early"}\n` twice, including one with `\r\n` to check byte fidelity) then `stdin.end()`;
   - expect stdout bytes === exactly the written bytes; exit code 0; stderr contains exactly one line matching `/running without bridge features/`; `fs.existsSync(socket)` false and no `.lock` file; stderr contains no `failed to connect to daemon`.
2. `wrapper fallback propagates child exit code`:
   - env `FALLBACK_EXIT_CODE: '7'`; args `['--echo']`; end stdin; expect exit code 7.
3. `wrapper fallback propagates child signal death as same signal`:
   - args `['--self-signal', 'SIGTERM']`; write one line; wait close; expect `code === null`, `signal === 'SIGTERM'`; stderr has fallback line once.
4. `wrapper fallback forwards SIGTERM to child`:
   - args `['--term-marker']`; spawn; wait 100 ms; send `proc.kill('SIGTERM')`; expect stderr includes `child-got-sigterm` and wrapper exits code 0 (child exit code), not 143; fallback line present.
5. `wrapper fallback preserves input ended before connection failure`:
   - args `['--echo']`; write one line and immediately `stdin.end()`; expect echoed line and exit 0.
6. `wrapper does not fall back when daemon handshake returns an error`:
   - start `net.createServer` on `<temp>/sock`; on connection write `{"type":"error","message":"protocol mismatch"}\n`; close server after; spawn wrapper with autostart `'0'`, args `['--echo']`, env `FALLBACK_MARKER: <temp>/child-started`; end stdin; expect exit code 1, stderr contains `csb-bridge:` and does NOT match `/running without bridge features/`, marker file does not exist, stdout empty.
7. `wrapper bounds buffered input before connection decision`:
   - env `CSB_MAX_LINE_BYTES: '16'`; write 32 bytes before connect fails (use nonexistent socket; write immediately); expect exit 1, stderr mentions `input line exceeded`, child marker file absent (no fallback with dropped/partial input). Implement spawn only after decision, and pre-decision cap trigger fails before decision.

- [x] **Step 2: Run tests to verify they fail**

Run: `node --test --test-name-pattern="wrapper falls back|wrapper fallback|wrapper does not fall back|wrapper bounds buffered" test/daemon-bridge.test.mjs`
Expected: FAIL — current wrapper prints `failed to connect to daemon` and exits 1.

- [x] **Step 3: Implement input modes and fallback in `src/wrapper/bridge.mjs`**

Restructure per design §5.5:
- Remove top-level `process.stdin.setEncoding('utf8')`; keep `process.stdin` in raw `Buffer` mode. Track `let inputMode = 'buffering';`, `const preDecisionChunks = []; let preDecisionBytes = 0;`, `let stdinDecoder = null;`, `let fallbackChild = null;`.
- Keep existing buffered-line logic for bridged mode (`stdinBuffer`, `pendingStdinLines`, `handleStdinLine`, `sendClientFrame`, `flushPendingStdin`), but feed it via `feedBridgedText(text)` from `stdinDecoder.write(chunk)` when `inputMode === 'bridged'`.
- `process.stdin.on('data', (chunk) => { ... })`:
  - buffering: push chunk; `preDecisionBytes += chunk.length`; if `preDecisionBytes > maxLineBytes` → write `csb-bridge: input line exceeded ${maxLineBytes} bytes\n` to stderr and `process.exit(1)` (no fallback).
  - bridged: `feedBridgedText(stdinDecoder.write(chunk))`.
  - fallback: `if (fallbackChild?.stdin.writable) fallbackChild.stdin.write(chunk)`.
- Record `stdinEnded = true` on `end`/`close`/`error`:
  - buffering: return (wait for decision).
  - bridged: existing detach + finish(0) behavior (guard once).
  - fallback: `fallbackChild?.stdin.end()`.
- On connect success (`connectToDaemon().then`): `inputMode = 'bridged'; stdinDecoder = new StringDecoder('utf8'); for (const chunk of preDecisionChunks) feedBridgedText(stdinDecoder.write(chunk)); preDecisionChunks.length = 0;` then `wireSocket(conn); begin();` (if `stdinEnded` already true, after flushing buffered parsed lines let the existing end handling run once attached? Ensure buffered lines still sent: call existing end behavior after attach? Simpler: if stdinEnded while buffering, keep existing `handleStdinEnd` semantics: once attached and `attach_ok`, call existing end handler which sends detach/finish(0). Store flag and invoke in `attach_ok` handler after `flushPendingStdin()` if `stdinEnded`.)
- On connect failure in `.catch(err)`:
  - If `!autostart && (err.code === 'ENOENT' || err.code === 'ECONNREFUSED')` → `startFallback()`; else existing stderr error + `process.exit(1)`.
- `startFallback()`:
  - `inputMode = 'fallback'`;
  - `process.stderr.write(\`csb-bridge: daemon unavailable at ${socketPath}; running without bridge features (no persistence, no web UI, no /bgs, no shared prompts)\n\`);`
  - `fallbackChild = spawn(realBinary, cliArgs, { cwd: process.cwd(), env: process.env, stdio: ['pipe', 'inherit', 'inherit'] });`
  - `fallbackChild.stdin.on('error', () => {});`
  - `fallbackChild.on('error', (e) => { process.stderr.write(\`csb-bridge: fallback exec failed: ${e.message}\n\`); process.exit(e.code === 'ENOENT' ? 127 : 1); });`
  - write each `preDecisionChunks` to `fallbackChild.stdin`; clear; if `stdinEnded` call `fallbackChild.stdin.end()`.
  - `fallbackChild.on('exit', (code, signal) => { if (signal) { removeSignalForwarders(); process.kill(process.pid, signal); } else process.exit(code ?? 1); });`
  - Signal handlers already registered at module scope: make them mode-aware — if `inputMode === 'fallback'`, `fallbackChild?.kill(sig)` and return (do not detach/finish). Same guard for stdout EPIPE handler (`if (inputMode === 'fallback') return;`).
  - `connectOnce` `onError`: `conn.destroy()` before reject (avoids open handle).
  - Do not call `finish()` on fallback path.
- Ensure `handleDaemonMessage`/`wireSocket` unchanged for bridged path.

- [x] **Step 4: Run fallback tests and existing wrapper tests**

Run: `node --test --test-name-pattern="wrapper" test/daemon-bridge.test.mjs`
Expected: PASS all wrapper tests including existing autostart, inline `/bgs`, offline/pass-through, missing node/binary tests.

- [x] **Step 5: Checkpoint**

Run full `node --test test/daemon-bridge.test.mjs`. Commit (feature branch only) `feat(wrapper): fall back to direct exec when daemon is unavailable`.

---

### Task 7: Documentation updates and full verification

**Files:**
- Modify: `docs/requirements/requirements.md` (§5.1, FR-1.3, FR-2.5, FR-3, NFR-3, §10 Q9)
- Modify: `docs/requirements/requirements-change-2026-12-30.md` (status/approval record if approved)
- Modify: `docs/compatibility.md` (offline check, restart side effects, fallback degraded mode, cwd policy)
- Modify: `docs/deployment.md` (env contract, restart side effects, fallback behavior)
- Modify: `docs/verification/spec1-core-session-bridge.md`, `docs/verification/spec5-acceptance.md` (dated amendment notes)
- Create/Modify: `docs/verification/change-2026-12-30-wrapper-compatibility.md`
- Modify: `CHANGELOG.md`
- Modify: `docs/superpowers/specs/2026-12-30-wrapper-compatibility-fallback-design.md` (status per approval)
- Modify: `docs/superpowers/plans/2026-12-30-wrapper-compatibility-fallback.md` (checkboxes as executed)

**Interfaces:** none (documentation and verification).

- [x] **Step 1: Update requirements and change doc**

Amend `requirements.md`: NFR-3 and §5.1 now say nonessential traffic is not enabled by default and explicit hardening is caller-side env; FR-1.3 documents wrapper env pass-through; FR-2.5/FR-3 document revive/reattach latest attach env, unconditional restart on relevant env change with side effects, and cwd policy; Q9 notes wrapper offline defaults removed for nonessential traffic. Update the requirements-change doc status/notes per approval state (do not mark approved without explicit user approval).

- [x] **Step 2: Update operator/compatibility docs**

`compatibility.md`: offline check lists only `DISABLE_TELEMETRY=1`, `DISABLE_AUTOUPDATER=1` defaults; note `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` is caller-controlled, v2.1.319+ auto-mode interaction, restart side effects (pending cleared, in-flight turn interrupted, other clients get `worker_exit`), fallback degraded mode and cwd policy result (from Task 3). `deployment.md`: env table/notes updated accordingly; state no new switches. Add dated amendment notes to the two historical verification records instead of rewriting PASS rows.

- [x] **Step 3: Run automated suites**

Run: `node --test test/*.test.mjs` and `npm test`
Expected: all PASS, no skipped new tests.

- [ ] **Step 4: Run real-extension verification (manual)** (pending — requires user interaction with the VS Code extension; see verification record)

Record under `docs/verification/change-2026-12-30-wrapper-compatibility.md`:
- New chat + `/bgs` + pending permission prompt works; worker env has `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` absent (unless set via direnv) and telemetry/autoupdate defaults present.
- Idle live session: reload VS Code window twice; daemon log has no `worker_restart` for the unchanged-env reattach. If it does, add the logged key names (only volatile plumbing) to `IGNORED_ENV_KEYS`, add a unit case, re-run tests, re-verify.
- Changed-env reattach: with a live session, change a relevant env value (e.g. temporarily export a different `ANTHROPIC_BASE_URL`); reopen/resume the same conversation; confirm daemon log shows `worker_restart ... reason=env_changed` with key names only and history intact via `--resume`.
- Daemon outage: stop daemon with `CSB_DAEMON_AUTOSTART=0`; open a chat; confirm it works unmanaged and stderr diagnostic appears once; restart daemon; confirm next new chat attaches normally and `/bgs`/web UI resume working.
- Confirm probe/setup left no changes to real `~/.claude`, dotfiles, machine settings, or temp state remnants.

- [x] **Step 5: Update CHANGELOG and checkpoint**

Add English changelog entries summarizing the three fixes and manual verification result. Commit (feature branch only if instructed) `docs: document wrapper compatibility and fallback changes`.
