# Spec 5 — Hardening, Deployment and Compatibility Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Harden and document the MVP: bounded/rotating redacted logs, capped capture logs, restart/reboot recovery policy and diagnostics, docs-only deployment/compatibility documentation with systemd/nginx reference snippets, full acceptance verification, and safe state cleanup.

**Architecture:** No new persistence or runtime services. `log.mjs` becomes a synchronous bounded rotating append logger with env/options policy; the wrapper auto-spawns the daemon with `--log` instead of an inherited append fd; daemon startup/stop diagnostics are added to existing logs; the experimental capture proxy gains a max-bytes cap; operator/compatibility docs and the acceptance verification record are added under `docs/`.

**Tech Stack:** Node.js >=20 ESM (`node:test`, `node:assert/strict`), existing daemon/fake-worker harness, existing capture proxy tests, docs in Markdown.

**Spec:** [docs/superpowers/specs/2026-12-29-hardening-deployment-compatibility-design.md](../specs/2026-12-29-hardening-deployment-compatibility-design.md)

## Global Constraints

- Work on feature branch `spec5-hardening`; do not commit to `main` without explicit instruction. One logical change per commit; English commit messages.
- Node `>=20`, ESM, no new runtime dependencies. Do not change `PROTOCOL_VERSION` (stays 2), daemon/wrapper/web API/UI behavior, or Spec 1–4 external contracts.
- Docs-only deployment: do not add `deploy/` files, systemd units, nginx configs, `install.sh`, CI workflows, or deployment scripts; reference snippets live inside `docs/deployment.md`.
- Restart/reboot policy (Option A): no new persistence. Graceful daemon stop sends SIGTERM to workers (SIGKILL after 2 s fallback); sessions, pending prompts, in-flight turns, and `bgsVisible` are lost; extension `--resume` creates a new hidden session from transcript.
- Logging: active log max 5 MiB, keep 3 rotated files (`.1`..`.3`, oldest dropped), parent dir `0700`, file/rotated files `0600`; env `CSB_LOG_MAX_BYTES`, `CSB_LOG_KEEP_FILES` override (positive integers; invalid → defaults); `redactSecrets` applied before writing; `log()` must never throw into the daemon.
- Capture tooling: optional experimental spike proxy; `CSB_CAPTURE_MAX_BYTES` default 16 MiB (positive integer); on overflow append one final `{kind:"capture_truncated", limit_bytes}` record and stop writing capture records while proxying continues unchanged; capture dir `0700`, file `0600`.
- No secrets in repo/tests/logs/captures. Preserve machine settings symlink; back up/restore only during manual verification; never edit dotfiles. Do not kill active workers or active VS Code extension host processes (including `bgs-probe` processes).
- Tests: TDD (failing test first, confirm fail, minimal implementation, full suite green). Formal: `node --test test/*.test.mjs`; all: `npm test`.

## Review Focus

- A log line larger than `CSB_LOG_MAX_BYTES`, or a log target that cannot be created/appended: expected no throw into the daemon, the line is still emitted (redacted), and rotation never loops or loses the active file. (Pinned in Task 1.)
- Redacted secrets in rotated files and in capped capture files: expected no raw token in any `daemon.log*` or capture record/marker, including after rotation/cap. (Pinned in Tasks 1 and 3.)
- Wrapper auto-spawn with a fresh state dir: expected `0700` dir, `0600` log written through the daemon's rotating logger (no inherited append fd), single `daemon_listening`, and stop diagnostics. (Pinned in Task 2.)
- Graceful daemon stop/restart while sessions and visibility existed: expected worker termination, empty session list on the new daemon, and resumed session hidden until `/bgs on`; stale lock/socket recovery unaffected. (Pinned in Task 2.)
- Cleanup/manual verification touching live state: expected no active extension host/probe process killed, settings symlink restored to the exact dotfiles target, no old daemon silently reused during manual verification, and no secrets/temp files left behind. (Pinned in Tasks 7 and 8.)

---

### Task 1: Bounded rotating logger

**Files:**
- Modify: `src/daemon/log.mjs`
- Create: `test/log.test.mjs`

**Interfaces:**
- Produces: `DEFAULT_LOG_MAX_BYTES = 5 * 1024 * 1024`, `DEFAULT_LOG_KEEP_FILES = 3`.
- Produces: `getLogPolicy(env = process.env) -> { maxBytes: number, keepFiles: number }` — reads `CSB_LOG_MAX_BYTES` / `CSB_LOG_KEEP_FILES`; only positive integers accepted, otherwise defaults.
- Produces: `createLogger({ logFile = '', maxBytes, keepFiles } = {}) -> { log(message): void, close(): Promise<void> }` — when `maxBytes`/`keepFiles` are omitted they come from `getLogPolicy()`. Writes synchronously; before appending, if the active file is non-empty and the new line would exceed `maxBytes`, rotates (`log` → `.1` → ... → `.keepFiles`, oldest deleted), creates a fresh active file with mode `0600`, then appends. Parent dir is created `0700`. `log()` redacts via `redactSecrets` and catches open/write/rotate errors, falling back to `process.stderr.write(line)` without throwing. `close()` resolves immediately (sync writes already flushed).

- [ ] **Step 1: Write failing tests in `test/log.test.mjs`**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createLogger,
  getLogPolicy,
  DEFAULT_LOG_MAX_BYTES,
  DEFAULT_LOG_KEEP_FILES,
} from '../src/daemon/log.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'csb-log-policy-test-'));
}

test('getLogPolicy uses defaults and positive integer env overrides', () => {
  assert.deepEqual(getLogPolicy({}), {
    maxBytes: DEFAULT_LOG_MAX_BYTES,
    keepFiles: DEFAULT_LOG_KEEP_FILES,
  });
  assert.deepEqual(
    getLogPolicy({ CSB_LOG_MAX_BYTES: '1024', CSB_LOG_KEEP_FILES: '2' }),
    { maxBytes: 1024, keepFiles: 2 },
  );
  for (const bad of ['', 'abc', '0', '-5', '1.5']) {
    assert.deepEqual(getLogPolicy({ CSB_LOG_MAX_BYTES: bad }), {
      maxBytes: DEFAULT_LOG_MAX_BYTES,
      keepFiles: DEFAULT_LOG_KEEP_FILES,
    });
  }
  assert.equal(getLogPolicy({ CSB_LOG_KEEP_FILES: '0' }).keepFiles, DEFAULT_LOG_KEEP_FILES);
});

test('logger rotates bounded files with permissions and redaction preserved', async (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const logDir = path.join(root, 'state');
  const logFile = path.join(logDir, 'daemon.log');
  const maxBytes = 260;
  const logger = createLogger({ logFile, maxBytes, keepFiles: 2 });
  for (let i = 0; i < 12; i += 1) {
    logger.log(`msg-${String(i).padStart(2, '0')} ${'x'.repeat(70)}`);
  }
  logger.log('Authorization: Bearer rotated-secret');
  await logger.close();

  assert.equal(fs.statSync(logDir).mode & 0o777, 0o700);
  const entries = fs.readdirSync(logDir).sort();
  assert.deepEqual(entries, ['daemon.log', 'daemon.log.1', 'daemon.log.2']);
  for (const name of entries) {
    const filePath = path.join(logDir, name);
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o600, `${name} mode`);
    assert.ok(fs.statSync(filePath).size <= maxBytes, `${name} within maxBytes`);
  }
  const all = entries.map((name) => fs.readFileSync(path.join(logDir, name), 'utf8')).join('');
  assert.ok(!all.includes('rotated-secret'), 'secret redacted in rotated logs');
  assert.match(all, /Bearer \[REDACTED\]/);
  assert.ok(all.includes('msg-11'), 'latest message retained');
  assert.ok(!all.includes('msg-00'), 'oldest message dropped');
  assert.match(fs.readFileSync(logFile, 'utf8'), /Bearer \[REDACTED\]/);
});

test('logger writes an oversized line once, then rotates on the next line', async (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const logFile = path.join(root, 'daemon.log');
  const logger = createLogger({ logFile, maxBytes: 80, keepFiles: 1 });
  logger.log(`big ${'y'.repeat(200)}`);
  logger.log('small-next');
  await logger.close();
  const active = fs.readFileSync(logFile, 'utf8');
  assert.match(active, /small-next/);
  const rotated = fs.readFileSync(`${logFile}.1`, 'utf8');
  assert.match(rotated, /big y+/);
});

test('logger tightens an existing loose log file to 0600', async (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const logFile = path.join(root, 'daemon.log');
  fs.writeFileSync(logFile, 'old line\n');
  fs.chmodSync(logFile, 0o644);
  const logger = createLogger({ logFile });
  logger.log('new line');
  await logger.close();
  assert.equal(fs.statSync(logFile).mode & 0o777, 0o600);
  assert.match(fs.readFileSync(logFile, 'utf8'), /old line\n[\s\S]*new line/);
});

test('logger falls back to stderr when the log target cannot be opened', async () => {
  const root = makeTempDir();
  try {
    const blocker = path.join(root, 'not-a-dir');
    fs.writeFileSync(blocker, 'x');
    let captured = '';
    const originalWrite = process.stderr.write;
    process.stderr.write = (chunk) => { captured += String(chunk); return true; };
    try {
      const logger = createLogger({ logFile: path.join(blocker, 'daemon.log') });
      logger.log('Authorization: Bearer fallback-secret');
      await logger.close();
    } finally {
      process.stderr.write = originalWrite;
    }
    assert.match(captured, /Bearer \[REDACTED\]/);
    assert.ok(!captured.includes('fallback-secret'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/log.test.mjs`
Expected: FAIL — `getLogPolicy`/`DEFAULT_LOG_MAX_BYTES`/`DEFAULT_LOG_KEEP_FILES` not exported (or rotation failing).

- [ ] **Step 3: Implement `src/daemon/log.mjs`**

Export `DEFAULT_LOG_MAX_BYTES` (5 MiB), `DEFAULT_LOG_KEEP_FILES` (3), `getLogPolicy(env)` (parse env values with `Number` + `Number.isInteger(value) && value > 0`, otherwise default), and rewrite `createLogger` to use synchronous `fs.mkdirSync(..., { recursive: true, mode: 0o700 })` + `fs.statSync` size tracking + `fs.appendFileSync(logFile, line, { mode: 0o600 })`. Rotation helper renames `.keepFiles-1` → `.keepFiles` down to active → `.1`, removing the oldest, then creates an empty active file `0600`. Ensure the active file is created/opened `0600` even on first write. Defer mkdir/open until the first `log()` write and keep all setup/append/rotate operations inside one try/catch, so `createLogger` itself never throws; on error, redact and `process.stderr.write(line)`. On first open of an existing log file, best-effort `fs.chmodSync(logFile, 0o600)` (ignore failure). Keep the exact timestamp + redaction line format.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/log.test.mjs test/redact.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git checkout -b spec5-hardening
git add src/daemon/log.mjs test/log.test.mjs
git commit -m "feat: bound and rotate daemon log files"
```

---

### Task 2: Wrapper logging, startup/stop diagnostics, and restart policy tests

**Files:**
- Modify: `src/wrapper/bridge.mjs:102-125` (`daemonLogFile` / `spawnDaemonDetached`)
- Modify: `src/daemon/main.mjs`
- Modify: `src/daemon/daemon.mjs:459-486` (`stop`)
- Modify: `src/daemon/session.mjs:552-575` (`stop`)
- Modify: `test/daemon-bridge.test.mjs` (stop test, autostart test, new-daemon hidden-reset test)

**Interfaces:**
- Consumes: `createLogger`, `getLogPolicy`, `DEFAULT_LOG_MAX_BYTES`/policy behavior from Task 1; `PROTOCOL_VERSION` from `src/shared/protocol.mjs`.
- Produces: wrapper auto-spawn invokes `node <daemonMain> --socket <socketPath> --log <stateDir>/daemon.log` with `stdio: 'ignore'` (no inherited append fd).
- Produces: main startup log line `daemon_start node=<process.version> protocol=2 socket=<socket> web=<bind:port|disabled> log_max_bytes=<n> log_keep_files=<n>` after `daemon.start()` succeeds; `daemon_stopped` at the end of `Daemon.stop()`; `worker_stop_requested session=<id> signal=SIGTERM` before signalling a live worker; `uncaught_exception` / `unhandled_rejection` lines logged (message only) before exiting 1.
- Produces: `Daemon.start()` normalizes an existing socket-parent state dir to `0700` (best-effort `chmodSync`; on failure log `permissions_warn path=<dir> message=<msg>` and continue).

- [ ] **Step 1: Write failing tests in `test/daemon-bridge.test.mjs`**

1. In `daemon stop force-kills a SIGTERM-ignoring worker and flushes logs`, extend the log assertions:

```js
assert.match(log, /daemon_start node=v\d+\.\d+\.\d+ protocol=2 socket=/);
assert.match(log, /log_max_bytes=\d+ log_keep_files=\d+/);
assert.match(log, /worker_stop_requested session=\S+ signal=SIGTERM/);
assert.match(log, /daemon_stopped/);
```

2. In `concurrent wrapper autostart yields one daemon that outlives clients`, after reading `log`, add:

```js
assert.equal(fs.statSync(logPath).mode & 0o777, 0o600);
assert.match(log, /daemon_start node=v\d+\.\d+\.\d+ protocol=2 socket=/);
assert.match(log, /log_max_bytes=\d+ log_keep_files=\d+/);
```

3. In `bgs state persists across worker revive and resets hidden on a new daemon`, after `daemon2` starts and before creating `c3`, assert the new daemon has no sessions:

```js
const raw2 = new ProtocolClient(daemon2.socketPath);
t.after(() => raw2.close());
raw2.send({ type: 'list_sessions', request_id: 'ls2' });
const emptyList = await raw2.waitFor(
  (message) => message.type === 'session_list' && message.request_id === 'ls2',
  5000,
  'empty session list after restart',
);
assert.equal(emptyList.sessions.length, 0);
```

4. Add a test that normalizes a pre-existing loose state directory:

```js
test('daemon normalizes a pre-existing loose state directory to 0700', async (t) => {
  const root = makeTempDir();
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.chmodSync(stateDir, 0o775);
  const socketPath = path.join(stateDir, 'daemon.sock');
  const logPath = path.join(stateDir, 'daemon.log');
  const proc = spawn(
    process.execPath,
    [daemonMainPath, '--socket', socketPath, '--log', logPath, '--no-web'],
    { env: { ...process.env }, stdio: 'ignore' },
  );
  t.after(() => {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  try {
    await waitFor(async () => fs.existsSync(socketPath) && await tryConnect(socketPath), 5000, 'daemon socket');
    assert.equal(fs.statSync(stateDir).mode & 0o777, 0o700);
    assert.match(fs.readFileSync(logPath, 'utf8'), /daemon_start /);
  } finally {
    if (proc.exitCode === null) {
      proc.kill('SIGTERM');
      await new Promise((resolve) => proc.once('exit', resolve));
    }
  }
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/daemon-bridge.test.mjs`
Expected: FAIL on the new `daemon_start`/`worker_stop_requested`/`daemon_stopped`/session-list assertions.

- [ ] **Step 3: Implement diagnostics and wrapper spawn**

- `src/daemon/main.mjs`: import `PROTOCOL_VERSION` and `getLogPolicy`; compute `const logPolicy = getLogPolicy(process.env);` and pass `...logPolicy` to `createLogger`; log the `daemon_start ...` line in `daemon.start().then(...)` before web start; register `uncaughtException` / `unhandledRejection` handlers that log `message=${JSON.stringify(String(err?.message ?? err))}` via the logger, close, and exit 1.
- `src/daemon/daemon.mjs`: in `start()`, after ensuring the state dir exists (and before logging `daemon_listening`), best-effort `fs.chmodSync(path.dirname(this.socketPath), 0o700)`; on failure log `permissions_warn path=... message=...` and continue. At the end of `stop()` (after releasing lock/instance lock) add `this.log('daemon_stopped');`.
- `src/daemon/session.mjs`: in `stop()`, when stopping a live worker, log `worker_stop_requested session=${this.id} signal=SIGTERM` before `worker.kill('SIGTERM')`, and log `worker_force_kill session=${this.id} signal=SIGKILL` in the fallback timer.
- `src/wrapper/bridge.mjs`: `spawnDaemonDetached()` passes `--log <stateDir>/daemon.log` and uses `stdio: 'ignore'`; keep `daemonLogFile()` creating the state dir `0700`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/daemon-bridge.test.mjs test/log.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/wrapper/bridge.mjs src/daemon/main.mjs src/daemon/daemon.mjs src/daemon/session.mjs test/daemon-bridge.test.mjs
git commit -m "feat: log daemon lifecycle diagnostics and wrapper log path"
```

---

### Task 3: Capture size cap and permission tests

**Files:**
- Modify: `spike/src/logging-proxy.mjs` (capture config/writeLog)
- Modify: `spike/test/logging-proxy.test.mjs`

**Interfaces:**
- Produces: capture proxy reads `CSB_CAPTURE_MAX_BYTES` (default `16 * 1024 * 1024`, positive integer, invalid → default); tracks bytes written; when a new record would push a non-empty capture past the cap, appends exactly one `{ts, kind: "capture_truncated", limit_bytes}` record and writes no further capture records; proxied stdin/stdout/stderr forwarding is unchanged; capture dir `0700`, file `0600` unchanged.

- [ ] **Step 1: Write failing tests in `spike/test/logging-proxy.test.mjs`**

Add tests:

```js
test('proxy creates capture dir 0700 and capture file 0600', async () => {
  const root = makeTempDir();
  const captureDir = path.join(root, 'captures');
  const input = JSON.stringify({ type: 'user', message: { role: 'user', content: 'perm' } }) + '\n';
  const result = await run(process.execPath, [proxyPath, fakeClaudePath], {
    input,
    env: { ...process.env, CSB_CAPTURE_DIR: captureDir },
  });
  assert.equal(result.code, 0);
  assert.equal(fs.statSync(captureDir).mode & 0o777, 0o700);
  const files = fs.readdirSync(captureDir).filter((name) => name.endsWith('.ndjson'));
  assert.equal(files.length, 1);
  assert.equal(fs.statSync(path.join(captureDir, files[0])).mode & 0o777, 0o600);
});

test('proxy caps capture size with one final marker while forwarding continues', async () => {
  const captureDir = makeTempDir();
  const lines = [];
  for (let i = 0; i < 60; i += 1) {
    const content = i === 0
      ? 'cap-frame-0 Authorization: Bearer cap-secret-123'
      : `cap-frame-${i}`;
    lines.push(JSON.stringify({ type: 'user', message: { role: 'user', content } }));
  }
  const input = `${lines.join('\n')}\n`;
  const result = await run(process.execPath, [proxyPath, fakeClaudePath], {
    input,
    env: { ...process.env, CSB_CAPTURE_DIR: captureDir, CSB_CAPTURE_MAX_BYTES: '1200' },
  });
  assert.equal(result.code, 0);
  const echoed = result.stdout.trim().split('\n').map((line) => JSON.parse(line))
    .filter((frame) => frame.type === 'echo');
  assert.equal(echoed.length, 60, 'forwarding continues after cap');

  const { raw, records } = readCaptureLog(captureDir);
  assert.ok(Buffer.byteLength(raw) < 4000, 'capture stays bounded');
  assert.ok(!raw.includes('cap-secret-123'), 'secrets stay redacted under cap');
  const markers = records.filter((record) => record.kind === 'capture_truncated');
  assert.equal(markers.length, 1, 'exactly one truncation marker');
  assert.equal(records.at(-1).kind, 'capture_truncated', 'marker is last record');
  assert.equal(markers[0].limit_bytes, 1200);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test spike/test/logging-proxy.test.mjs`
Expected: FAIL — `capture_truncated` marker absent / capture exceeds cap.

- [ ] **Step 3: Implement cap in `spike/src/logging-proxy.mjs`**

Add `DEFAULT_CAPTURE_MAX_BYTES = 16 * 1024 * 1024` and `getCaptureMaxBytes(env)` (same positive-integer parsing style as `getMaxLineBytes`). Track `captureBytes` and `captureFull`; modify `writeLog(record)`: if `logFd < 0 || captureFull` return; serialize line; if `captureBytes > 0 && captureBytes + bytes > captureMaxBytes`, write one marker `{ts: new Date().toISOString(), kind: 'capture_truncated', limit_bytes: captureMaxBytes}` and set `captureFull = true`, then return; otherwise `fs.writeSync(logFd, line)` and add bytes. Keep all errors swallowed.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test spike/test/logging-proxy.test.mjs`
Expected: PASS (existing redaction/oversize tests still pass).

- [ ] **Step 5: Commit**

```bash
git add spike/src/logging-proxy.mjs spike/test/logging-proxy.test.mjs
git commit -m "feat: cap capture proxy log size"
```

---

### Task 4: Web UI pending prompt placement

**Files:**
- Modify: `web/index.html` (detail view DOM order ~line 175; state init/reset ~line 200/337; `renderDetail` ~line 612)
- Modify: `test/web-ui-static.test.mjs`
- Modify: `test/web-ui-behavior.test.mjs`

**Interfaces:**
- Consumes: existing `renderDetail`, `scrollToBottom`, `state`, `resetDetailState`, and pending prompt API shape.
- Produces: `#pendingArea` rendered after `#messages` and before the composer/hint in the detail view; page state tracks seen pending request ids (`state.seenPendingIds`, reset on session switch); `renderDetail()` calls `scrollToBottom()` only when a pending request id not previously seen appears (and pending is non-empty); no API/prompt payload changes.

- [ ] **Step 1: Write failing tests**

In `test/web-ui-static.test.mjs`, add:

```js
test('pending prompt area is rendered between history and composer', () => {
  const html = fs.readFileSync(htmlPath, 'utf8');
  const messagesAt = html.indexOf('id="messages"');
  const pendingAt = html.indexOf('id="pendingArea"');
  const composerAt = html.indexOf('id="composer"');
  assert.ok(messagesAt >= 0 && pendingAt >= 0 && composerAt >= 0);
  assert.ok(messagesAt < pendingAt, 'pendingArea must come after messages');
  assert.ok(pendingAt < composerAt, 'pendingArea must come before composer');
});
```

In `test/web-ui-behavior.test.mjs`, add a test using the existing `makeDom`/`detailFor` helpers with a captured poll callback:

```js
test('new pending prompt scrolls to the composer area once and resets on session switch', async () => {
  const { elements, document, window } = makeDom();
  const scrollCalls = [];
  window.scrollTo = (...args) => scrollCalls.push(args);
  let pollFn = null;
  let withPending = false;
  const fetchStub = async (url) => {
    if (url === '/api/sessions') {
      return jsonResponse(200, {
        sessions: [{ id: 'A', title: 'Session A', alive: true, pendingCount: withPending ? 1 : 0 }],
      });
    }
    if (url.startsWith('/api/sessions/A?')) {
      const pending = withPending
        ? [{ request_id: 'req-1', subtype: 'can_use_tool', tool_name: 'Write', description: '', input: {} }]
        : [];
      return jsonResponse(200, detailFor('A', 'A-msg', pending));
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const context = {
    document,
    window,
    fetch: fetchStub,
    setInterval: (fn) => { pollFn = fn; return 0; },
    setTimeout: () => 0,
    clearTimeout: () => {},
  };
  vm.createContext(context);
  vm.runInContext(scriptSource, context);

  await waitUntil(() => elements.sessionList.children.length === 1, 'session card');
  elements.sessionList.children[0].click();
  await waitUntil(() => collectText(elements.messages).includes('A-msg'), 'initial detail');
  assert.equal(elements.pendingArea.children.length, 0);
  assert.equal(scrollCalls.some((args) => args[0] === 0 && args[1] === 1000), false);

  withPending = true;
  await pollFn();
  await waitUntil(() => elements.pendingArea.children.length === 1, 'pending card');
  const scrollsAfterPending = scrollCalls.length;
  assert.ok(scrollsAfterPending >= 1);
  assert.deepEqual(scrollCalls.at(-1), [0, 1000]);

  await pollFn();
  assert.equal(scrollCalls.length, scrollsAfterPending, 'same pending prompt must not re-scroll');
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/web-ui-static.test.mjs test/web-ui-behavior.test.mjs`
Expected: FAIL — DOM order assertion fails (pendingArea currently before messages) / no scroll on new pending.

- [ ] **Step 3: Implement in `web/index.html`**

- Move `<div id="pendingArea" class="pending"></div>` from before `#messages` to immediately after `#messages` and before `#composerHint` / `#composer`.
- Add `seenPendingIds: new Set()` to initial `state`; reset `state.seenPendingIds = new Set()` in `resetDetailState()`.
- In `renderDetail()`: compute `pending = detail.pending || []`; before rendering cards capture `const hasNewPending = pending.some((prompt) => !state.seenPendingIds.has(prompt.request_id));` render cards/history as before; update `state.seenPendingIds = new Set(pending.map((prompt) => prompt.request_id));` and after updating composer state, if `hasNewPending && pending.length > 0` call `scrollToBottom()`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/web-ui-static.test.mjs test/web-ui-behavior.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add web/index.html test/web-ui-static.test.mjs test/web-ui-behavior.test.mjs
git commit -m "fix: place pending prompts near composer and scroll on new prompt"
```

---

### Task 5: Operator deployment documentation

**Files:**
- Create: `docs/deployment.md`

**Interfaces:**
- Consumes: documented behavior from Specs 1–5 and new env vars/rotation from Tasks 1–3.
- Produces: docs-only operator contract; no code files.

- [ ] **Step 1: Write `docs/deployment.md`**

Include these sections and exact facts:

1. **Topology** — single local Linux user confirmed; extension -> `bin/csb-wrapper.sh` via `claudeCode.claudeProcessWrapper`; daemon owns workers; web server binds `127.0.0.1:3888` only; remote/phone access only through nginx TLS + auth preserving external `Host` (`proxy_set_header Host $http_host`); reach nginx via Tailscale IP or SSH tunnel/localhost; no public port; one daemon per state dir (single-instance lock).
2. **CLI flags and environment contract** — `--socket`, `--log`, `--web-bind`, `--web-port`, `--no-web`, `--help`; env `CSB_STATE_DIR`, `CSB_SOCKET`, `CSB_WEB_ALLOWED_HOSTS`, `CSB_DAEMON_AUTOSTART=0`, `CSB_MAX_LINE_BYTES`, `CSB_LOG_MAX_BYTES`, `CSB_LOG_KEEP_FILES`, `CSB_BRIDGE_DEBUG`, `CSB_DIRENV_LOAD`, `CSB_NODE`, `CSB_BRIDGE`.
3. **Paths and permissions** — default `~/.local/state/claude-session-bridge` (`0700`); `daemon.sock`/`daemon.sock.lock`/`daemon.log` (`0600`); `daemon.log.1..3` rotation (5 MiB default, 3 files); captures dir `0700` / files `0600` (experimental spike tooling only; delete after sanitization); transcripts remain under `~/.claude/projects/...`.
4. **systemd user unit reference snippet** — absolute Node path (nvm example `%h/.nvm/versions/node/v24.14.0/bin/node` or explicit `Environment=PATH=`), `ExecStart=<node> <repo>/src/daemon/main.mjs --socket %h/.local/state/claude-session-bridge/daemon.sock --web-bind 127.0.0.1 --web-port 3888`, `Restart=on-failure`, `TimeoutStopSec=10`, non-secret `Environment=` examples (`CSB_WEB_ALLOWED_HOSTS=csb.example.ts.net`, `CSB_DAEMON_AUTOSTART=0`), stderr -> journald (or `--log` file with built-in rotation); no router secrets in the unit (worker env comes from direnv/extension env on attach); state that setting `CSB_DAEMON_AUTOSTART=0` avoids the wrapper auto-spawning an unmanaged daemon; note actual unit lives in `docker-gitops`.
5. **nginx reference snippet** — TLS + auth, `proxy_pass http://127.0.0.1:3888;`, `proxy_set_header Host $http_host;`, `proxy_set_header X-Forwarded-Proto $scheme;`, `client_max_body_size 2m;`; external host in `CSB_WEB_ALLOWED_HOSTS`; never expose daemon port; note actual config lives in `docker-gitops`.
6. **Operations** — `systemctl --user daemon-reload/enable --now/start/stop/status` and `journalctl --user -u ...`; manual start command; auto-spawn behavior + `CSB_DAEMON_AUTOSTART=0`; log inspection; troubleshooting checklist (service status, `daemon_start`/`daemon_listening`/`daemon_stop*`/`worker_stop_requested`/`worker_exit`/`web_start_failed`, socket probe, Host/Origin/Content-Type 403/415 errors, stale lock/socket recovery).
7. **Restart/reboot recovery** — the Option A policy verbatim: graceful stop kills workers (SIGTERM, 2 s SIGKILL fallback); sessions, pending prompts, in-flight turns, and `bgsVisible` lost; crash/reboot same; next start cleans stale lock/socket; extension `--resume <id>` creates hidden session from transcript; web list empty until `/bgs on`; pending prompts and interrupted turn lost.
8. **Settings and secrets hygiene** — settings symlink backup/unlink/copy/restore procedure (from `spike/handoff.md`), never edit dotfiles or commit machine settings; credentials only via direnv/env; delete obsolete `<state-dir>/web-token`; log/capture redaction note.

- [ ] **Step 2: Verify required content is present**

Run:

```bash
grep -q "127.0.0.1:3888" docs/deployment.md \
  && grep -q "proxy_set_header Host \$http_host" docs/deployment.md \
  && grep -q "CSB_DAEMON_AUTOSTART=0" docs/deployment.md \
  && grep -q "CSB_LOG_MAX_BYTES" docs/deployment.md \
  && grep -q "Restart=on-failure" docs/deployment.md \
  && grep -q "docker-gitops" docs/deployment.md
```
Expected: exit 0.

- [ ] **Step 3: Commit**

```bash
git add docs/deployment.md
git commit -m "docs: add deployment and operations guide"
```

---

### Task 6: Compatibility documentation and spike retention note

**Files:**
- Create: `docs/compatibility.md`
- Modify: `spike/README.md`

**Interfaces:**
- Consumes: baseline evidence paths and version facts from requirements/roadmap.
- Produces: documented support range, upgrade/re-capture process, spike retention decision.

- [ ] **Step 1: Write `docs/compatibility.md`**

Include:
- Baseline/support range: Node.js `>=20` (verified `20.20.2` and `24.14.0`); extension/CLI baseline `2.1.358`; `PROTOCOL_VERSION = 2`; other `2.1.x` best-effort/unverified; newer majors/protocol changes require re-validation; no runtime version gate.
- Integration assumptions: wrapper invocation shape `wrapper <real-claude-binary> <args...>`, stream-json NDJSON, initialize/command-list response shape with tolerant `/bgs` injection, `control_request`/`control_response`/`control_cancel_request`, `--resume`/`--session-id` args, transcript path `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`, no custom `CLAUDE_CONFIG_DIR`.
- Upgrade/compatibility process steps: update extension/CLI/Node → `npm test` → real-extension click-through checklist → inspect logs for `bgs_command_inject_skipped`, protocol errors, unknown control requests → if changed, re-capture with spike tooling (temporary settings backup/restore, sanitized evidence under `spike/`, delete raw captures) and update baseline/evidence/release notes.
- When to re-capture protocol list: extension/CLI update; initialize command list or control-request shape changes; `/bgs` injection skipped/failed; reattach/resume failures or `session_held_by_background`; new unknown control requests; unexpected telemetry/auth traffic.
- Offline/no-Anthropic-services check: wrapper defaults `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `DISABLE_TELEMETRY=1`, `DISABLE_AUTOUPDATER=1`; how to confirm worker env has local `ANTHROPIC_BASE_URL` router and no Anthropic login/service traffic; links to `test/daemon-bridge.test.mjs` offline-defaults test, `spike/spike-capture-evidence.md`, `spike/spike-capture-protocol.md`.

- [ ] **Step 2: Add retention note to `spike/README.md`**

Add a short section noting the retention decision (Option A, 2026-12-29): `spike/` stays in-repo as experimental/archived Phase 0 evidence and capture tooling; no move/tag/deletion; formal docs remain under `docs/`.

- [ ] **Step 3: Verify content**

Run:

```bash
grep -q "2.1.358" docs/compatibility.md \
  && grep -q "PROTOCOL_VERSION" docs/compatibility.md \
  && grep -q "retention" spike/README.md
```
Expected: exit 0.

- [ ] **Step 4: Commit**

```bash
git add docs/compatibility.md spike/README.md
git commit -m "docs: add version compatibility and spike retention notes"
```

---

### Task 7: Automated acceptance record, cleanup, and documentation updates

**Files:**
- Create: `docs/verification/spec5-acceptance.md`
- Modify: `docs/requirements/requirements.md` (open questions 2, 3, 9, 11)
- Modify: `docs/roadmap.md` (Spec 5 checkboxes except manual click-through; phase status pending manual)
- Modify: `README.md` (links to deployment/compatibility docs and status)
- Modify: `CLAUDE.md` (documentation map additions)
- Modify: `spike/handoff.md` (current state/commands/remnants)
- Modify: `CHANGELOG.md` (Spec 3–5 entries under Unreleased 0.1.0)

**Interfaces:**
- Consumes: completed tasks 1–6; existing verification records in `docs/verification/`.
- Produces: automated acceptance evidence, safe cleanup of obsolete state, and updated formal docs.

- [ ] **Step 1: Run full automated test suites and capture results**

Run:

```bash
node --test test/*.test.mjs
npm test
```
Record exact pass/fail counts and exit codes in `docs/verification/spec5-acceptance.md`.

- [ ] **Step 2: Write `docs/verification/spec5-acceptance.md`**

Include:
- Header (date 2026-12-29, branch `spec5-hardening`, Node version, environment, spec/plan links).
- Automated results table (formal suite + full suite counts) and covered-scenario list: rotating/redacting logger (`test/log.test.mjs`, `test/redact.test.mjs`), daemon lifecycle diagnostics/restart (`test/daemon-bridge.test.mjs`), capture cap/permissions/redaction (`spike/test/logging-proxy.test.mjs`), existing Spec 1–4 regressions.
- Acceptance criteria mapping AC-1..AC-10 to automated tests + prior `docs/verification/spec1..4` records; mark what this spec directly verifies (AC-6 offline defaults, AC-7 guards/redaction, AC-8 service docs/backup rules, AC-9 regression) and what relies on earlier records.
- Manual checks executed: settings symlink unchanged (`readlink -f` target), no temporary `.csb-bak-*` files, no raw captures, repo/logs secret-pattern scan result, state remnant inspection.
- Local-router/no-Anthropic check result: offline env defaults test passes; cite Spec 1's recorded real-worker env/socket check; document worker env expectation (`ANTHROPIC_BASE_URL` local router, `ANTHROPIC_AUTH_TOKEN` injected by direnv, disabled nonessential traffic/telemetry/autoupdater) and note real manual confirmation happens in Task 8 (no separate headless live-model run required).
- Cleanup record: obsolete `~/.local/state/claude-session-bridge/web-token` removed if present; state dir permission normalized (`chmod 700 ~/.local/state/claude-session-bridge` if still loose; verify with `stat -c '%a'`); `bgs-probe/` and its active extension-host proxy processes left untouched (in use by active VS Code extension hosts) with note to delete after those sessions close; no other remnants.
- Manual real-extension click-through section with the checklist from `spike/handoff.md` (backup symlink; temp wrapper setting; new chat; prompt/tool permission/AskUserQuestion; `/bgs on`/status/off; web UI list/history/prompt/message parity; reload/reconnect/resume with pending replay; restore symlink check) — status **pending (Task 8)**, results to be filled.

- [ ] **Step 3: Safe cleanup and checks**

Run checks and cleanup commands:

```bash
ls -la ~/.local/state/claude-session-bridge
readlink -f ~/.vscode-server/data/Machine/settings.json
ls ~/.vscode-server/data/Machine/settings.json.csb-bak-* 2>/dev/null || true
rm -f ~/.local/state/claude-session-bridge/web-token
```
Only remove `web-token`; do not kill or delete `bgs-probe/` while active extension host processes use it. Check repo/logs for obvious secret values (`git grep` over tracked files for real token patterns; inspect `daemon.log` redaction; ensure `~/.local/state/claude-session-bridge/captures` absent). Record outcomes in the verification file.

- [ ] **Step 4: Update formal docs**

- `docs/requirements/requirements.md` §10 open questions: mark resolved with dates: #2 restart/reboot recovery (in-memory, documented loss, transcript resume creates hidden session — Spec 5 §6.4); #3 version support (Node >=20, extension/CLI baseline 2.1.358, re-capture process — Spec 5 §6.5); #9 environment provisioning (workers inherit extension/direnv env on attach; daemon service needs only non-secret config — Spec 5 §6.1); #11 spike retention (keep `spike/` marked experimental — Spec 5 §6.7).
- `docs/roadmap.md`: check off completed Spec 5 checkboxes: user-service deployment documented; state-dir/log retention/redaction; restart/reboot recovery; version support; spike artifact retention. Leave "End-to-end acceptance checklist execution, including manual real-extension click-through..." unchecked and update Spec 5 phase row to "In progress — automated hardening/docs complete; manual real-extension click-through pending".
- `README.md`: add links to `docs/deployment.md`, `docs/compatibility.md`, `docs/verification/`; update status line to note Spec 5 hardening/docs complete pending manual real-extension click-through; mention log rotation and docs-only deployment.
- `CLAUDE.md`: add deployment/compatibility/verification docs to the documentation map; keep concise, no policy changes.
- `spike/handoff.md`: update current state/commands/remnants and point to new deployment/compatibility docs and Spec 5 verification.
- `CHANGELOG.md`: add Unreleased entries for Spec 3 (`/bgs`), Spec 4 (token-free mobile web UI, paginated history), Spec 5 (log rotation, capture cap, diagnostics, deployment/compatibility docs) — concise bullets.

- [ ] **Step 5: Commit**

```bash
git add docs/verification/spec5-acceptance.md docs/requirements/requirements.md docs/roadmap.md README.md CLAUDE.md spike/handoff.md CHANGELOG.md
git commit -m "docs: record Spec 5 automated verification and update docs"
```

---

### Task 8: Manual real-extension click-through and final Spec 5 sign-off

**Files:**
- Modify: `docs/verification/spec5-acceptance.md` (fill manual results)
- Modify: `docs/roadmap.md` (final checkbox + Spec 5 Done status)
- Modify: `README.md` (all specs complete status)
- Optionally modify `spike/handoff.md` / `docs/requirements/requirements.md` if manual verification reveals issues.

**Interfaces:**
- Requires the user at the VS Code UI; pause and give the user the exact steps before taking actions. Do not modify dotfiles; use backup/restore procedure.
- Manual verification must exercise the final daemon build on the default state dir: before starting, confirm with the user that no active workers/sessions need to survive, check `/api/sessions`/daemon `list_sessions`, gracefully stop any old daemon (e.g. PID from `~/.local/state/claude-session-bridge/daemon.sock.lock`), and after the click-through confirm the log shows the new `daemon_start` fields and `--log` path behavior.

- [ ] **Step 1: Prepare the temporary wrapper setting**

Show the user and execute backup/copy steps:

```bash
cp -a ~/.vscode-server/data/Machine/settings.json ~/.vscode-server/data/Machine/settings.json.csb-bak-$(date +%Y%m%d)
# unlink symlink, copy dotfiles target, change only claudeCode.claudeProcessWrapper to
# /home/ubuntu/jerome/claude-session-bridge/bin/csb-wrapper.sh
```
Verify daemon state dir/socket and web URL (`http://127.0.0.1:3888` or Tailscale/nginx URL).

- [ ] **Step 2: Restart old daemon onto the final build (user confirmation gate)**

Ask the user to confirm no active VS Code sessions/workers need to survive; check the daemon session list and `~/.local/state/claude-session-bridge/daemon.sock.lock`. Gracefully stop the old daemon (`kill -TERM <pid>`), wait for the socket/lock to disappear, then let the extension/new wrapper auto-spawn the final daemon (or start it per deployment doc). Verify the new `daemon.log` shows `daemon_start node=... protocol=2 ... log_max_bytes=... log_keep_files=...` and `daemon_listening`, and record that the final build was exercised.

- [ ] **Step 3: Execute the click-through checklist with the user**

1. Open a new chat in the official extension; confirm normal streaming.
2. Trigger a tool permission request and `AskUserQuestion`; confirm prompt visible and answerable in extension.
3. Send `/bgs` / `/bgs status` / `/bgs on`; confirm feedback in extension chat and session appears in web UI.
4. Open web UI: session listed, history renders, pending prompt appears near/above the composer (not above the history), new pending prompt scrolls into view, answering works, follow-up message from web shows in extension/history.
5. Reload/reopen the conversation while daemon holds session; confirm reattach/context, no `session_held_by_background`; pending prompt replays.
6. Send `/bgs off`; confirm session disappears from web UI while worker/extension conversation continues.
7. Confirm no Anthropic services/telemetry: local router env/worker behavior works, no login/cloud/auto-update traffic; record evidence.

- [ ] **Step 4: Restore settings and clean up**

```bash
mv -f ~/.vscode-server/data/Machine/settings.json.csb-bak-<date> ~/.vscode-server/data/Machine/settings.json
readlink -f ~/.vscode-server/data/Machine/settings.json
```
Confirm symlink resolves to the original dotfiles path; remove any temporary probe files; if safe and user confirms no active `bgs-probe` sessions remain, remove `~/.local/state/claude-session-bridge/bgs-probe` (do not kill active processes).

- [ ] **Step 5: Record results and finalize**

Fill the manual results table in `docs/verification/spec5-acceptance.md` (PASS/FAIL, observed details, issues/fixes). If issues found, fix with TDD and re-run affected checks before continuing. Then update:
- `docs/roadmap.md`: check the final acceptance checklist item; mark `[x] Spec 5 — Hardening, deployment and compatibility`; update phase table status to Done with date and verification reference.
- `README.md`: status says all Specs 1–5 complete.
- `spike/handoff.md`: mark manual click-through done; note any remaining cleanup.

- [ ] **Step 6: Final verification and commit**

Run:

```bash
node --test test/*.test.mjs
npm test
git status --short
```
Expected: all tests PASS, no stray temporary files, only intended doc/state changes.

```bash
git add docs/verification/spec5-acceptance.md docs/roadmap.md README.md spike/handoff.md
git commit -m "docs: record Spec 5 manual acceptance and mark complete"
```
