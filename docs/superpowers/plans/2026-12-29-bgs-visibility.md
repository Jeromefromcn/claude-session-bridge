# Spec 3 — `/bgs` Visibility Command Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement the bridge-specific `/bgs` command so the VS Code chat can toggle, set, and inspect per-session web visibility without touching the worker, pending prompts, transcripts, or the built-in `/bg`.

**Architecture:** A pure helper module (`src/shared/bgs.mjs`) parses `/bgs` user frames, injects the `bgs` command descriptor into initialize responses, and builds synthetic CLI local-command lifecycle feedback. `Session` owns `bgsVisible`, interception, initialize-response rewriting, delayed `commands_changed` refresh, and sender-scoped feedback. `WebServer` filters/enforces visibility on every session route.

**Tech Stack:** Node.js ESM (`node:test`, `node:assert/strict`), existing daemon/wrapper/web code, fake worker test fixture, real extension/CLI 2.1.358 for manual verification.

**Spec:** [docs/superpowers/specs/2026-12-29-bgs-visibility-design.md](../specs/2026-12-29-bgs-visibility-design.md)

## Global Constraints

- Work on a feature branch (for example `spec3-bgs-visibility`); do not commit to `main` without explicit instruction. One logical change per commit; English commit messages.
- Official extension UI only; no extension bundle patches; wrapper launch via `claudeCode.claudeProcessWrapper`; preserve direnv behavior.
- No Anthropic account/service dependencies; local harness + custom router only; no custom `CLAUDE_CONFIG_DIR`; keep offline env defaults.
- No secrets, prompt content, or raw `/bgs` payloads in logs; no secrets in repo/tests.
- Do not permanently modify dotfiles or machine settings; back up and restore `~/.vscode-server/data/Machine/settings.json` during manual verification.
- Daemon protocol stays NDJSON at `PROTOCOL_VERSION = 2`; no new daemon message types.
- `/bgs` command grammar: `/bgs` (toggle), `/bgs on`, `/bgs off`, `/bgs status`; anything else after `/bgs` is invalid usage; `/bgsomething` is not a match. Only extension-channel connections (daemon connection with a live socket) are intercepted; web-origin frames are normal messages.
- Stable feedback text: visible `bgs: on — visible in the web UI`; hidden `bgs: off — hidden from the web UI`; invalid `bgs: usage: /bgs [on|off|status] (currently on)` or `(currently off)`.
- `bgsVisible` defaults `false`; persists across worker exit/revive in the same daemon; resets to hidden on daemon restart/new resumed session; no persistence added.
- Hidden session direct web API access returns `404 {"error":"session not found"}`; hidden sessions are omitted from `GET /api/sessions`.
- Synthetic feedback is sent only to the requesting extension connection, in this order: `command_lifecycle` queued → started → `user` replay → `assistant` → `result` → `command_lifecycle` completed. It is not recorded in `session.events`, transcript, or web history.
- Tests: `npm test` runs formal + spike tests; formal-only is `node --test test/*.test.mjs`. Test behavior, not implementation.

## Review Focus

- `/bgs` sent mid-turn while a slow tool/stream is running: expected immediate command feedback, no stuck "Queued" user-message bubble, and the turn continues to its normal result. (Pinned in Task 3's `slow work` + `/bgs off` test.)
- `/bgs on` as the very first chat action before any provider session id exists: expected feedback rendered with `session_id: ""` and state toggled to visible. (Pinned in Task 3's no-session-state test.)
- Extension whose command cache predates the bridge wrapper: expected `/bgs` to appear in the `/` slash menu via the post-initialize `commands_changed` refresh. (Pinned in Task 2's injection/refresh test; manual checklist in Task 5.)
- Direct web requests to a hidden session id (list/detail/history/messages/respond) with a valid token: expected 404 identical to unknown sessions, with no worker/pending side effects. (Pinned in Task 4's hidden-session test.)
- Worker `initialize` response whose `commands` is missing/non-array, already contains `bgs`, or includes a built-in `bg`: expected no crash, no duplicate/shadow, other commands untouched, and no `commands_changed` for invalid shapes. (Pinned in Task 2's tolerance tests.)

---

### Task 1: Shared `/bgs` helpers

**Files:**
- Create: `src/shared/bgs.mjs`
- Create: `test/bgs.test.mjs`

**Interfaces:**
- Produces:
  - `BGS_COMMAND_DESCRIPTOR` — `{ name: 'bgs', description: "Toggle this session's visibility in the bridge web UI", argumentHint: '[on|off|status]' }` (no `builtin` field).
  - `parseBgsCommand(frame)` → `null` or `{ kind: 'toggle'|'on'|'off'|'status'|'invalid', args: string }`.
  - `injectBgsCommand(frame)` → `{ changed: boolean, reason: 'shape'|'present'|null, commands: Array|null }`; mutates `frame.response.response.commands` in place when it appends the descriptor.
  - `bgsFeedbackText(kind, visible)` → string.
  - `buildBgsFeedbackSequence({ clientUuid, sessionId, kind, args, visible, message, now = Date.now(), uuid = randomUUID })` → array of six frames (see Task 3 interface for call site).
  - `buildCommandsChangedFrame({ commands, sessionId, now = Date.now(), uuid = randomUUID })` → `{ type: 'system', subtype: 'commands_changed', commands, session_id, uuid, written_at }`.

- [ ] **Step 1: Write failing unit tests**

Create `test/bgs.test.mjs` with tests for:

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BGS_COMMAND_DESCRIPTOR,
  parseBgsCommand,
  injectBgsCommand,
  bgsFeedbackText,
  buildBgsFeedbackSequence,
  buildCommandsChangedFrame,
} from '../src/shared/bgs.mjs';

const userMessage = (content) => ({
  type: 'user',
  parent_tool_use_id: null,
  message: { role: 'user', content },
});
const textFrame = (text) => userMessage([{ type: 'text', text }]);
```

Assertions to include:

- `parseBgsCommand`:
  - `/bgs` → `{ kind: 'toggle', args: '' }`
  - `/bgs on` → `{ kind: 'on', args: 'on' }`
  - `/bgs off`, `/bgs status` similarly
  - leading/trailing whitespace and `/bgs   status` accepted
  - `/bgs foo` → `{ kind: 'invalid', args: 'foo' }`
  - `/bgs on now` → `{ kind: 'invalid', args: 'on now' }`
  - `/bgsomething`, `hello`, non-user type, `parent_tool_use_id: 'p'`, string content `"/bgs on"` (accepted; content string is allowed), non-text block mixed with text → `null`
  - tool_result-only content → `null`
- `injectBgsCommand`:
  - frame with `commands: [{name:'compact', builtin:true}, {name:'bg', description:'bg'}]` → appends exactly `BGS_COMMAND_DESCRIPTOR`, returns `{ changed: true, reason: null, commands: <array> }`, leaves first two entries deep-equal
  - existing `{name:'bgs'}` or `{name:'other', aliases:['bgs']}` → `changed:false`, `reason:'present'`, list unchanged
  - missing/non-object payload or non-array/missing `commands` → `changed:false`, `reason:'shape'`, `commands:null`, frame payload untouched
- `bgsFeedbackText`:
  - `('on', true)` → `'bgs: on — visible in the web UI'`
  - `('off', false)` / `('status', false)` / `('toggle', false)` → `'bgs: off — hidden from the web UI'`
  - `('toggle', true)` / `('status', true)` → on text
  - `('invalid', true)` → `'bgs: usage: /bgs [on|off|status] (currently on)'`; `('invalid', false)` → `(currently off)`
- `buildBgsFeedbackSequence` with fixed `now = Date.parse('2026-12-29T00:00:00.000Z')` and incrementing `uuid`:
  - ordered types/states: `command_lifecycle queued`, `command_lifecycle started`, `user`, `assistant`, `result`, `command_lifecycle completed`
  - `command_uuid` on first/last lifecycle, `user.uuid`, `result.user_message_uuid`, and `result.user_message_uuids[0]` all equal `clientUuid`; `isReplay: true`; message echoed
  - all `session_id` equal passed `sessionId`; `written_at`/`timestamp` equal ISO of `now`
  - assistant has `message.model === '<synthetic>'`, `parent_tool_use_id: null`, `local_command_source` wrapping the text, `local_command_run: {command:'bgs', args}`
  - result has `subtype:'success'`, `is_error:false`, `num_turns:0`, `local_command:'bgs'`, `result` equal feedback text, `user_message_uuid`/`user_message_uuids`
  - missing `clientUuid` falls back to generated uuid shared by all frames; missing `message` falls back to a `/bgs <args>` text message; `sessionId: ''` works
- `buildCommandsChangedFrame`:
  - `{type:'system', subtype:'commands_changed', commands:<same>, session_id:'s', uuid, written_at}`

Run: `node --test test/bgs.test.mjs`
Expected: FAIL because `src/shared/bgs.mjs` does not exist.

- [ ] **Step 2: Implement `src/shared/bgs.mjs`**

Required behavior:
- `extractUserText(frame)` internal helper accepts only `type === 'user'`, `parent_tool_use_id == null`, `message.role === 'user'`; content is string or array of text blocks only (join with `\n`), else returns `null`.
- Grammar after trim: a frame matches only if text is `/bgs` or starts `/bgs` followed by whitespace (`^\/bgs(?:\s+([\s\S]*))?$`). `/bgsomething` returns `null`. `args` is trimmed capture. `on`/`off`/`status` map to kinds; empty maps toggle; anything else maps `invalid`.
- `injectBgsCommand` validates payload is plain object and `commands` is array; finds existing `bgs` by exact `name` or alias array inclusion; appends a fresh copy of `BGS_COMMAND_DESCRIPTOR`; returns the commands array reference when array is valid (even if present).
- Feedback sequence uses fresh `uuid()` for frame uuids/timestamps; `cid` from non-empty string `clientUuid` else `uuid()`. Message fallback `{ role:'user', content:[{ type:'text', text: args ? `/bgs ${args}` : '/bgs' }] }`. Exact frame fields/order per design §6.4 and §5.4 #8.
- No logging, no side effects outside passed frame mutation in `injectBgsCommand`.

Run: `node --test test/bgs.test.mjs`
Expected: PASS.

- [ ] **Step 3: Commit**

```bash
git add src/shared/bgs.mjs test/bgs.test.mjs
git commit -m "feat: add shared /bgs command helpers" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 2: Initialize command injection and slash-menu refresh

**Files:**
- Modify: `src/daemon/session.mjs`
- Modify: `test/fixtures/fake-worker-cli.mjs`
- Modify: `test/daemon-bridge.test.mjs`

**Interfaces:**
- Consumes: `injectBgsCommand`, `buildCommandsChangedFrame` from Task 1.
- Produces:
  - Fake fixture env `FAKE_INIT_COMMANDS_JSON`: JSON value (default `[]`) used as `commands` in initialize responses; when `FAKE_INIT_NO_SESSION_STATE=1`, omit `session_state` from initialize responses; a client `control_request` with `request.subtype === 'get_settings'` receives a success response `{ commands: initCommands }`.
  - `Session` adds `scheduleCommandsChanged(commands)` (100 ms unref'd timer; broadcasts `{type:'frame', frame}` with `buildCommandsChangedFrame`; no `recordEvent`).
  - On successful worker initialize response tracked by `initRequestIds`, `Session` rewrites the delivered line with injected `bgs` (when changed), logs `bgs_command_inject_skipped session=<id> reason=shape|present` when applicable, and schedules `commands_changed` when `commands` is an array.

- [ ] **Step 1: Extend fake fixture**

In `test/fixtures/fake-worker-cli.mjs`:
- Parse `FAKE_INIT_COMMANDS_JSON` once into `initCommands` (default `[]`; parse failure falls back to `[]`). Keep whatever JSON value was provided (array or non-array) so shape tests work.
- In the initialize response payload use `commands: initCommands`, and only include `session_state: { session_id: sessionId }` when `process.env.FAKE_INIT_NO_SESSION_STATE !== '1'`.
- In the stdin handler, add a branch before the unknown-frame fallback:
  ```js
  } else if (frame.type === 'control_request' && frame.request?.subtype === 'get_settings') {
    sendControlResponse(frame, { commands: initCommands });
  }
  ```

- [ ] **Step 2: Write failing integration tests**

Add to `test/daemon-bridge.test.mjs`:

1. `test('initialize response injects bgs and refreshes commands_changed', ...)`:
   - `TestClient` env `FAKE_INIT_COMMANDS_JSON: JSON.stringify([{ name: 'compact', description: 'Free up context', builtin: true }, { name: 'bg', description: 'Background', builtin: true }])`.
   - `initializeClient(c1, 'init-1')`; assert response payload `commands` has length 3; first two deep-equal originals; third deep-equals `BGS_COMMAND_DESCRIPTOR` and `builtin` is undefined.
   - Wait for `c1.waitFor((f) => f.type === 'system' && f.subtype === 'commands_changed' && Array.isArray(f.commands), 5000, 'commands_changed')`; assert names `compact`, `bg`, `bgs` once; assert `session_id` present/empty string.
   - Send second initialize `init-2` on same client; assert second response also has one `bgs` and a second `commands_changed`.
   - Send `{type:'control_request', request_id:'settings-1', request:{subtype:'get_settings'}}`; wait response `request_id === 'settings-1'`; assert its `response.response.commands` deep-equals the original two commands (no `bgs`); wait 250 ms and assert no additional `commands_changed` appeared for it.
2. `test('initialize injection tolerates existing bgs and invalid command shapes', ...)`:
   - Client with `FAKE_INIT_COMMANDS_JSON: JSON.stringify([{ name: 'other', aliases: ['bgs'], description: 'worker alias' }])` → init response commands unchanged length 1, `commands_changed` still emitted with that list, log may contain `reason=present`.
   - Second client/session with `FAKE_INIT_COMMANDS_JSON: JSON.stringify({ not: 'array' })` → init response `commands` deep-equals `{ not: 'array' }`; wait 250 ms and assert no `commands_changed` frame on that client; daemon log matches `/bgs_command_inject_skipped.*reason=shape/`.

Run: `node --test test/daemon-bridge.test.mjs`
Expected: FAIL (commands have no injected `bgs`, no `commands_changed`).

- [ ] **Step 3: Implement injection in `Session`**

In `src/daemon/session.mjs`:
- Import `injectBgsCommand` and `buildCommandsChangedFrame` from `../shared/bgs.mjs`.
- In `handleWorkerLine(rawLine)`, keep `recordEvent('out', raw, frame)` using the worker-original line; introduce `let deliverRaw = raw;`.
- Where the existing control_response branch deletes `response.request_id` from `this.initRequestIds`, capture whether it was present before deletion. If it was an initialize response with `subtype === 'success'`:
  - set `this.initialized = true` and keep existing `session_initialized` log;
  - call `const injection = injectBgsCommand(frame);`
  - if `injection.reason` log `bgs_command_inject_skipped session=${this.id} reason=${injection.reason}`;
  - if `injection.changed` set `deliverRaw = JSON.stringify(frame)`;
  - if `injection.commands` call `this.scheduleCommandsChanged(injection.commands)`.
- At the end call `this.deliverWorkerFrame(deliverRaw, frame)` instead of `deliverWorkerFrame(raw, frame)`.
- Add `scheduleCommandsChanged(commands)`:
  ```js
  const timer = setTimeout(() => {
    if (this.clients.size === 0) return;
    this.broadcastRawFrame(JSON.stringify(buildCommandsChangedFrame({
      commands,
      sessionId: this.providerSessionId || '',
    })));
  }, 100);
  timer.unref?.();
  ```
- Do not record `commands_changed` in `session.events`; do not change pending tracking, `extractProviderSessionId`, or other worker frame handling.

Run: `node --test test/daemon-bridge.test.mjs`
Expected: PASS (existing + new tests).

- [ ] **Step 4: Commit**

```bash
git add src/daemon/session.mjs test/fixtures/fake-worker-cli.mjs test/daemon-bridge.test.mjs
git commit -m "feat: inject bgs command into initialize responses" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 3: `/bgs` interception, visibility state, and synthetic feedback

**Files:**
- Modify: `src/daemon/session.mjs`
- Modify: `test/daemon-bridge.test.mjs`

**Interfaces:**
- Consumes: `parseBgsCommand`, `buildBgsFeedbackSequence` from Task 1; fixture env knobs from Task 2.
- Produces:
  - `Session.bgsVisible: boolean` (constructor default `false`), returned by `metadata().bgsVisible`.
  - `Session.handleBgsCommand(conn, frame, command)` handles parsing result; applies toggle/on/off/status/invalid; updates `updatedAt` only when `bgsVisible` value changes; logs `bgs_command session=<id> client=<connId> action=<kind> visible=<bool>`; sends all six synthetic frames only to `conn` via `this.send(conn, {type:'frame', frame: JSON.stringify(item)})`.
  - `handleClientFrame` checks `parseBgsCommand` before `recordEvent`/forwarding only when `conn` has a socket; intercepted frames are not recorded or sent to the worker.

- [ ] **Step 1: Write failing integration tests**

Add to `test/daemon-bridge.test.mjs` (reuse `ProtocolClient`, `startDaemon`, `TestClient`, `readState`, `delay`; add a small helper `userFrameWithUuid(text, uuid)` and `getSessionInfo(daemon, providerSessionId)` via `ProtocolClient` `session_info`):

1. `test('bgs commands emit full synthetic lifecycle to sender only and update visibility', ...)`:
   - Start daemon, state file; `c1` TestClient with `['--setting-sources=local']`, initialize `init-1`; capture `providerId = initResponse.response.response.session_state.session_id`.
   - Query `session_info` by `providerId`: assert `session.bgsVisible === false`.
   - Attach `c2` with `--resume providerId`; initialize `init-2`; record `const c2Start = c2.frames.length;`.
   - Record `const start = c1.frames.length;`, send `userFrameWithUuid('/bgs', 'cmd-1')`; wait for `c1.waitFor((f) => f.type === 'result' && f.local_command === 'bgs', 5000, 'bgs result')`; take `const seq = c1.frames.slice(start, start + 6);` and assert:
     - types/states exactly `command_lifecycle queued`, `command_lifecycle started`, `user`, `assistant`, `result`, `command_lifecycle completed`;
     - lifecycle/replay/result uuids share `cmd-1`; user frame `isReplay:true`; assistant `message.model === '<synthetic>'`, `local_command_run` `{command:'bgs', args:''}`, `local_command_source` wrapping `bgs: on — visible in the web UI` (default hidden + toggle -> on); result `num_turns:0`, `local_command:'bgs'`, `user_message_uuid:'cmd-1'`, `user_message_uuids:['cmd-1']`, `result` text.
   - Wait 100 ms; assert `c2.frames.slice(c2Start)` contains none of `command_lifecycle`, `local_command === 'bgs'`, or `local_command_run?.command === 'bgs'`.
   - Assert `readState(stateFile).filter((e) => e.event === 'user_message').length === 0` (nothing forwarded).
   - Assert `session_info` now `bgsVisible === true`.
   - Send `/bgs on` with uuid `cmd-2`; wait feedback result; assert visible text and state true; record `updatedAt1`.
   - Delay 10 ms; send `/bgs status` with uuid `cmd-3`; wait feedback result; assert visible text; assert `session_info` `updatedAt` equals `updatedAt1` and state true.
   - Send `/bgs off` (`cmd-4`); assert hidden text `bgs: off — hidden from the web UI`, state false.
   - Send `/bgs` (`cmd-5`); assert visible text, state true (toggle back on).
   - Send `/bgs foo` (`cmd-6`); assert invalid feedback `bgs: usage: /bgs [on|off|status] (currently on)`, six-frame sequence still emitted, state remains true, worker receives nothing.
   - Send `/bgsomething` (`cmd-7`); wait for worker result `echo:/bgsomething`; assert `readState` has a `user_message` with text `/bgsomething`; state remains true.
2. `test('bgs on as first action with no provider session id uses empty session_id', ...)`:
   - `TestClient` env `FAKE_INIT_NO_SESSION_STATE: '1'`; initialize; assert init response has no session_state; record start; send `userFrameWithUuid('/bgs on', 'first-1')`; wait result `local_command === 'bgs'`; assert six synthetic frames all have `session_id === ''` and uuid `first-1`; worker state has no user_message; query `list_sessions` via `ProtocolClient` and assert the session's `bgsVisible === true`.
3. `test('bgs state persists across worker revive and resets hidden on a new daemon', ...)`:
   - Start daemon; c1 initialize; send `/bgs on`; wait feedback; assert `bgsVisible true`; get worker pid from `readState(stateFile)` start record; `c1.endInput(); await c1.waitExit();` kill worker pid with `SIGKILL`; wait daemon log `worker_exit`.
   - c2 with `--resume providerId`; initialize; query `session_info` → still `bgsVisible true`.
   - Stop daemon (`daemon.proc.kill('SIGTERM')`, wait exit), start second daemon via `startDaemon(t)`; c3 with `--resume providerId` against second daemon; initialize; query `session_info` by providerId → `bgsVisible false`.
4. `test('bgs off during an in-flight turn keeps the worker running and completes the turn', ...)`:
   - c1 initialize; send `userFrame('slow work')`; wait assistant `slow-start`; send `/bgs off` with uuid; wait bgs result feedback; assert hidden text; assert `waitFor` worker result `slow-done` within 3000 ms; assert worker state has a result `slow-done` and no user_message `/bgs ...`; assert `session_info` `bgsVisible false` and worker still alive (`session.alive === true`).
5. `test('bgs log lines contain only action and visibility', ...)`:
   - After `/bgs off`, read daemon log; assert line matching `/bgs_command .*action=off visible=false/`; assert log does not include `/bgs off` raw text or message content.

Run: `node --test test/daemon-bridge.test.mjs`
Expected: FAIL (commands currently go to worker; no synthetic frames; metadata hardcoded false).

- [ ] **Step 2: Implement interception and state in `Session`**

In `src/daemon/session.mjs`:
- Import `parseBgsCommand`, `buildBgsFeedbackSequence` from `../shared/bgs.mjs`.
- Constructor: set `this.bgsVisible = false;`; keep `metadata()` returning `bgsVisible: this.bgsVisible`.
- In `handleClientFrame(conn, rawLine)`, after `const frame = parseJsonLine(raw)` and before `this.recordEvent('in', raw, frame)`:
  ```js
  if (frame && conn && conn.socket) {
    const command = parseBgsCommand(frame);
    if (command) {
      this.handleBgsCommand(conn, frame, command);
      return;
    }
  }
  ```
  Leave invalid-JSON forwarding and all other behavior unchanged.
- Add `handleBgsCommand(conn, frame, command)`:
  - compute `previous = this.bgsVisible`; `next`:
    - `toggle` → `!previous`
    - `on` → `true`
    - `off` → `false`
    - `status` / `invalid` → `previous`
  - assign `this.bgsVisible = next`; if `next !== previous`, set `this.updatedAt = Date.now()`.
  - log `` `bgs_command session=${this.id} client=${conn.id} action=${command.kind} visible=${next}` `` via `this.daemon.log`.
  - build sequence:
    ```js
    const frames = buildBgsFeedbackSequence({
      clientUuid: frame.uuid,
      sessionId: this.providerSessionId || '',
      kind: command.kind,
      args: command.args,
      visible: next,
      message: frame.message,
    });
    for (const item of frames) {
      this.send(conn, { type: 'frame', frame: JSON.stringify(item) });
    }
    ```
  - Return. Do not call `recordEvent`, `writeToWorker`, or `deliverWorkerFrame`.
- `reviveWithResume`, worker exit (`finishWorker`), and `stop` must leave `bgsVisible` untouched.

Run: `node --test test/daemon-bridge.test.mjs`
Expected: PASS.

- [ ] **Step 3: Commit**

```bash
git add src/daemon/session.mjs test/daemon-bridge.test.mjs
git commit -m "feat: handle /bgs visibility commands in the daemon" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 4: Web API visibility enforcement

**Files:**
- Modify: `src/daemon/web.mjs`
- Modify: `test/web-api.test.mjs`

**Interfaces:**
- Consumes: `Session.bgsVisible` from Task 3.
- Produces:
  - `sessionSummary(session)` includes additive `bgsVisible: session.bgsVisible`.
  - `GET /api/sessions` returns only sessions with `bgsVisible === true`.
  - Every `/api/sessions/:id...` route returns `404 {"error":"session not found"}` when the session is missing or `bgsVisible !== true`, before reading body/pending/history or touching the worker.

- [ ] **Step 1: Update web tests and add failing visibility tests**

In `test/web-api.test.mjs`:
- Add helper after `initializeClient`:
  ```js
  async function enableBgs(client) {
    client.send(userFrame('/bgs on'));
    await client.waitFor(
      (frame) => frame.type === 'result' && frame.local_command === 'bgs',
      5000,
      'bgs enable feedback',
    );
  }
  ```
- Call `await enableBgs(client);` after each `initializeClient(...)` in the six existing web tests (`web UI is served...` creates no client; apply to tests that create a `TestClient`, immediately after initialize and before any API fetch/session-list assertion). Existing tests must continue to exercise the same behavior for visible sessions.
- Add `test('hidden sessions are omitted and all direct web routes return 404', ...)`:
  - start daemon+web; client initialize; get session id via `ProtocolClient` `list_sessions` (`session_list` response) and assert `bgsVisible === false`;
  - `GET /api/sessions` → `{sessions: []}`;
  - `GET /api/sessions/${id}` → 404 `{error:'session not found'}`;
  - `POST /api/sessions/${id}/messages` `{text:'hidden'}` → 404; assert worker state has no `user_message` with text `hidden`;
  - `POST /api/sessions/${id}/respond` `{request_id:'x', decision:'allow'}` → 404;
  - send `userFrame('perm please')` while hidden, wait permission `control_request`; detail still 404; `list_pending` via ProtocolClient returns the pending request (daemon store untouched);
  - `await enableBgs(client);` → `GET /api/sessions` has 1 session with `bgsVisible: true`; detail 200 with `pending.length === 1` and same `request_id`; detail history messages do not contain `bgs:` or `/bgs`;
  - send `/bgs off`, wait feedback; list `[]`; detail 404; `list_pending` still has the request; send `/bgs on` again, wait feedback; detail 200 pending still 1; respond `allow` from web → 200; wait worker result `perm:allow`; detail pending 0.
- Add `test('web-origin message text resembling /bgs is forwarded as a normal message', ...)`:
  - enable visible session; `POST /api/sessions/${id}/messages` body `{text:'/bgs off'}` → 202; wait worker `user_message` with text `/bgs off` or result `echo:/bgs off`; assert session still visible (list still contains it; detail 200) and no synthetic `local_command: 'bgs'` result was sent to extension client for the web message.

Run: `node --test test/web-api.test.mjs`
Expected: FAIL (hidden sessions still listed; direct routes return 200/202; updated existing tests fail only after filtering is implemented—add the new tests and run to confirm the hidden checks fail).

- [ ] **Step 2: Implement web enforcement**

In `src/daemon/web.mjs`:
- `sessionSummary`: add `bgsVisible: session.bgsVisible` (boolean).
- `GET /api/sessions`: filter `([...this.daemon.sessions.values()].filter((session) => session.bgsVisible === true).sort(...).map(sessionSummary))`.
- Session route: after `const session = this.daemon.sessions.get(sessionId);` change guard to:
  ```js
  if (!session || session.bgsVisible !== true) {
    json(res, 404, { error: 'session not found' });
    return;
  }
  ```
  This guard must stay before body reading and before any action branch.
- Do not change auth/token handling or web HTML.

Run: `node --test test/web-api.test.mjs`
Expected: PASS.

- [ ] **Step 3: Commit**

```bash
git add src/daemon/web.mjs test/web-api.test.mjs
git commit -m "feat: enforce /bgs visibility in the web API" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 5: Verification record, docs, and roadmap update

**Files:**
- Create: `docs/verification/spec3-bgs-visibility.md`
- Modify: `docs/roadmap.md`
- Modify: `docs/requirements/requirements.md` (resolve open questions 13–15 per approved design decisions)

**Interfaces:**
- Consumes: all previous tasks' behavior and tests.

- [ ] **Step 1: Run full automated suite**

Run:
```bash
node --test test/*.test.mjs
npm test
```
Expected: all formal tests pass; `npm test` also passes spike tests. Record exact test counts/pass output for the verification doc.

- [ ] **Step 2: Manual real-extension verification**

Using the backup/restore procedure from `spike/handoff.md`:
1. Back up `~/.vscode-server/data/Machine/settings.json` without editing dotfiles (`cp -a` backup; replace symlink with regular file only for the test; restore exact symlink afterwards).
2. Point `claudeCode.claudeProcessWrapper` at `/home/ubuntu/jerome/claude-session-bridge/bin/csb-wrapper.sh`; start the daemon/web as needed; autostart is fine.
3. In the real extension create a new chat and verify:
   - `/` slash menu shows `bgs`; `/bgs status` reports hidden; `/bgs on` shows `bgs: on — visible in the web UI`; `/bgs` toggles; `/bgs off` shows hidden; repeated toggles work.
   - Session appears in web UI/API only while visible; send a message from web and confirm extension/history; create a permission/`AskUserQuestion` prompt and answer from web.
   - Send `/bgs off` during an in-flight turn and with a pending prompt: feedback appears immediately, no stuck Queued bubble, turn completes, pending prompt remains answerable in extension; `/bgs on` again makes pending prompt visible in web; hide/direct API returns 404.
4. Restore exact settings symlink (`mv -f` backup) and verify `readlink -f` resolves to dotfiles; verify dotfiles unchanged. Record results including any extension quirks.

If a step requires user interaction in VS Code, record the instructions/results in the verification doc; do not leave temporary settings behind.

- [ ] **Step 3: Write verification record and update docs**

Create `docs/verification/spec3-bgs-visibility.md` containing:
- date, scope (Spec 3), references to design/plan;
- automated commands and pass counts;
- probe evidence summary from design §4.2 (synthetic lifecycle/menu refresh/mid-turn);
- manual real-extension checklist results and machine-settings restore confirmation.

Update `docs/roadmap.md`:
- Mark Spec 3 must-deliver checkboxes `[x]` only for verified items (including `/bgs status` and tests);
- update `## Phase progress` and phase order table status to Done with date (only after manual verification);
- ensure no other phase statuses changed.

Update `docs/requirements/requirements.md` §10:
- question 13 (`/bgs` state persistence): note resolved by Spec 3 design (in-memory; persists across worker revive, resets hidden on daemon restart/new resume);
- question 14 (`/bgs` UX details): note resolved by Spec 3 design (synthetic CLI local-command lifecycle in chat; toggle + explicit on/off/status);
- question 15 (visibility control surface): note resolved by Spec 3 design (VS Code chat only; no web/API toggle).

- [ ] **Step 4: Commit**

```bash
git add docs/verification/spec3-bgs-visibility.md docs/roadmap.md docs/requirements/requirements.md
git commit -m "docs: record Spec 3 verification and update roadmap" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Self-review notes

- Spec coverage check: FR-10.1/9.4 → Tasks 1–2; FR-10.2/10.7 → Tasks 1, 3; FR-10.3/4.4/10.5 → Tasks 3–4 (pending replay via unchanged Spec 2 store + visibility filtering); FR-10.4/10.6 → Task 3 (hide-only, no `/bg` interaction); FR-5.7/AC-9 → Task 4; FR-2.4 metadata → Task 3; NFR-1/6/7 → tests + Task 5.
- Review Focus items each pinned: mid-turn → Task 3 test 4; first-action/no session id → Task 3 test 2; cached menu refresh → Task 2 test 1 + Task 5 manual; hidden direct API → Task 4 test 1; command-shape tolerance → Task 2 test 2.
- No new daemon protocol messages; `PROTOCOL_VERSION` stays 2; web tests opt in to visibility explicitly.
