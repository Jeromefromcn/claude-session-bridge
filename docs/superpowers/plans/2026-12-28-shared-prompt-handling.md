# Spec 2 — Shared Prompt/Control-Request Handling Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the daemon the single authoritative prompt state machine: classify/store pending control requests, validate and canonicalize responses with first-valid-wins resolution broadcast, handle cancel/host requests, and expose one pending shape for extension, daemon protocol, and web API.

**Architecture:** A new shared module (`src/shared/prompts.mjs`) owns classification, record creation, canonical serialization, response validation/canonicalization, and web response builders. `src/daemon/session.mjs` stores records, broadcasts `pending_resolved`, replays after initialize, and returns response outcomes. `src/daemon/daemon.mjs` adds `list_pending`; `src/daemon/web.mjs` consumes the shared serializer/builders with minimal wiring changes.

**Tech Stack:** Node.js >= 20 ESM, `node:test` + `node:assert/strict`, Unix domain sockets, stream-json NDJSON.

**Spec:** [docs/superpowers/specs/2026-12-28-shared-prompt-handling-design.md](../specs/2026-12-28-shared-prompt-handling-design.md)

## Global Constraints

- Work on a new branch `spec2-shared-prompt-handling`; never commit to `main` unless instructed. One logical change per commit; end commit messages with `Co-Authored-By: Claude Code <noreply@anthropic.com>`.
- Official extension UI only; no extension bundle patch; wrapper via `claudeCode.claudeProcessWrapper`; no Anthropic services; no custom `CLAUDE_CONFIG_DIR`; transcripts stay under `~/.claude/projects/...`.
- Keep daemon protocol version `2`; Spec 2 messages (`list_pending`/`pending_list`, `pending_resolved`) are additive.
- Logs contain ids/subtypes/kinds/outcomes/sources/reasons only — never raw frames, prompt text, tool input, answers, env values, or tokens.
- `permission` and `question` (`AskUserQuestion`) are the only web-answerable kinds. `dialog`, `host` (`hook_callback`, `mcp_message`), and `unknown` stay extension-only.
- First valid response wins; invalid/duplicate/late/canceled/unknown-id `control_response` frames are never written to the worker.
- Canonical pending view is snake_case and backward compatible with existing web prompt fields; `pendingRequests` metadata still counts all active pending control requests.
- No idle timeout; pending clears on worker exit, is lost on daemon restart (no persistence added).
- Existing behavior and tests stay green unless a task explicitly changes them.
- Tests: `node --test test/*.test.mjs` (formal), `npm test` (formal + spike).

## Review Focus

- Extension reloads while a `hook_callback`/host control request is pending: it must replay on the same live worker and stay absent from web pending (Task 5, Task 7).
- Two clients answer the same prompt, or a second answer arrives after resolution/cancel: only the first valid response reaches the worker; the other client gets 409/ignored (Task 4, Task 7).
- Permission allow response with missing or conflicting `updatedInput`/`toolUseID`: defaults are filled from the pending request, conflicts are rejected, and the worker receives one canonical allow/deny frame (Task 2, Task 4).
- Worker exits or sends `control_cancel_request` while prompts are pending: clients receive `pending_resolved`, later responses are ignored, and another reattach does not replay stale prompts (Task 3, Task 5).
- `AskUserQuestion` multi-select/unknown-question answers: valid structured `updatedInput.answers` reaches the model; malformed answers are rejected without breaking the turn (Task 2, Task 4, Task 7).

---

### Task 1: Prompt classification, records, and canonical views

**Files:**
- Create: `src/shared/prompts.mjs`
- Create: `test/prompts.test.mjs`

**Interfaces:**
- Produces in `src/shared/prompts.mjs`:
  - `classifyControlRequest(frame) -> { kind: 'permission'|'question'|'dialog'|'host'|'unknown', answerableInWeb: boolean }`
  - `createPendingRecord({ raw, frame, now = Date.now() }) -> PendingRecord` with fields from spec §6.1.
  - `serializePendingPrompt(pending) -> PendingView` with snake_case fields from spec §6.3.

- [ ] **Step 1: Write failing unit tests in `test/prompts.test.mjs`**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyControlRequest,
  createPendingRecord,
  serializePendingPrompt,
} from '../src/shared/prompts.mjs';

test('classifyControlRequest maps subtypes and web answerability', () => {
  assert.deepEqual(classifyControlRequest({ request: { subtype: 'can_use_tool', tool_name: 'Write' } }), { kind: 'permission', answerableInWeb: true });
  assert.deepEqual(classifyControlRequest({ request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion' } }), { kind: 'question', answerableInWeb: true });
  assert.deepEqual(classifyControlRequest({ request: { subtype: 'request_user_dialog' } }), { kind: 'dialog', answerableInWeb: false });
  assert.deepEqual(classifyControlRequest({ request: { subtype: 'hook_callback' } }), { kind: 'host', answerableInWeb: false });
  assert.deepEqual(classifyControlRequest({ request: { subtype: 'mcp_message' } }), { kind: 'host', answerableInWeb: false });
  assert.deepEqual(classifyControlRequest({ request: { subtype: 'future_control' } }), { kind: 'unknown', answerableInWeb: false });
  assert.deepEqual(classifyControlRequest({ request: {} }), { kind: 'unknown', answerableInWeb: false });
});

test('createPendingRecord stores raw frame, metadata, and initial state', () => {
  const frame = {
    type: 'control_request',
    request_id: 'req-1',
    request: {
      subtype: 'can_use_tool', tool_name: 'Write', display_name: 'Write',
      tool_use_id: 'call-1', description: 'write file', input: { file_path: '/tmp/a' },
    },
  };
  const pending = createPendingRecord({ raw: JSON.stringify(frame), frame, now: 1000 });
  assert.equal(pending.requestId, 'req-1');
  assert.equal(pending.kind, 'permission');
  assert.equal(pending.answerableInWeb, true);
  assert.equal(pending.toolName, 'Write');
  assert.equal(pending.displayName, 'Write');
  assert.equal(pending.toolUseId, 'call-1');
  assert.equal(pending.description, 'write file');
  assert.deepEqual(pending.input, { file_path: '/tmp/a' });
  assert.equal(pending.questions, null);
  assert.equal(pending.createdAt, 1000);
  assert.equal(pending.resolved, false);
  assert.equal(pending.canceled, false);
});

test('serializePendingPrompt returns the canonical snake_case view with defaults', () => {
  const frame = {
    type: 'control_request',
    request_id: 'q-1',
    request: {
      subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: 'call-q',
      input: { questions: [{ question: 'Which?', header: 'Choice', options: [{ label: 'Red' }], multiSelect: false }] },
    },
  };
  const view = serializePendingPrompt(createPendingRecord({ raw: JSON.stringify(frame), frame, now: 0 }));
  assert.deepEqual(view, {
    request_id: 'q-1',
    type: 'control_request',
    subtype: 'can_use_tool',
    kind: 'question',
    answerable_in_web: true,
    tool_name: 'AskUserQuestion',
    display_name: null,
    tool_use_id: 'call-q',
    description: null,
    input: frame.request.input,
    questions: frame.request.input.questions,
    dialog_kind: null,
    payload: null,
    created_at: '1970-01-01T00:00:00.000Z',
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/prompts.test.mjs`
Expected: FAIL with `Cannot find module '../src/shared/prompts.mjs'`.

- [ ] **Step 3: Implement `src/shared/prompts.mjs` classification/record/serializer**

Implement `classifyControlRequest` using the constant host set `new Set(['hook_callback', 'mcp_message'])`, `createPendingRecord` per spec §6.1 (non-string/empty metadata becomes `null`; `questions` is `Array.isArray(request.input?.questions) ? request.input.questions : null`; `payload` is `request.payload ?? null`), and `serializePendingPrompt` returning exactly the keys in spec §6.3 with `created_at: new Date(pending.createdAt).toISOString()`. Export only the three functions for now.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/prompts.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/shared/prompts.mjs test/prompts.test.mjs
git commit -m "feat: add prompt classification and canonical pending views

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 2: Response validation, canonicalization, and web response builders

**Files:**
- Modify: `src/shared/prompts.mjs`
- Modify: `test/prompts.test.mjs`

**Interfaces:**
- Produces:
  - `validateControlResponse(pending, frame) -> { valid: true, frame: object } | { valid: false, reason: string }`
  - `buildPermissionDecision(pending, { decision, message } = {}) -> control_response frame` (throws `Error('decision must be allow or deny')` for invalid decision; deny defaults `message` to `'Denied from mobile UI'` when missing/empty)
  - `buildQuestionAnswers(pending, answers) -> control_response frame`

- [ ] **Step 1: Add failing tests to `test/prompts.test.mjs`**

Cover exact matrix:

```js
const perm = createPendingRecord({
  raw: '{}',
  frame: {
    type: 'control_request', request_id: 'p1',
    request: { subtype: 'can_use_tool', tool_name: 'Write', tool_use_id: 'call-1', input: { file_path: '/tmp/a', content: 'x' } },
  },
  now: 0,
});
const question = createPendingRecord({
  raw: '{}',
  frame: {
    type: 'control_request', request_id: 'q1',
    request: {
      subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: 'call-q',
      input: { questions: [
        { question: 'Which?', multiSelect: false },
        { question: 'Colors?', multiSelect: true },
      ] },
    },
  },
  now: 0,
});
const host = createPendingRecord({
  raw: '{}',
  frame: { type: 'control_request', request_id: 'h1', request: { subtype: 'hook_callback', callback_id: 'hook_0', input: {} } },
  now: 0,
});
```

Assertions to write as individual `test(...)` cases:

- Permission allow with `updatedInput` and `toolUseID` is valid and returned verbatim in a canonical `{type:'control_response', response:{subtype:'success', request_id:'p1', response:{...}}}` with extra payload fields preserved.
- Permission allow with neither `updatedInput` nor `toolUseID` passes and fills `updatedInput: perm.input`, `toolUseID: 'call-1'`.
- Permission allow with `toolUseID: 'other'` is `{valid:false}`; `behavior: 'bogus'` invalid; `updatedInput: []` invalid; missing/error envelope invalid.
- Permission deny with non-empty `message` valid and preserves `interrupt`; missing/empty `message` invalid.
- `subtype: 'error'` with non-empty `error` string valid for permission and host; empty error invalid.
- Question allow with `updatedInput: { ...question.input, answers: { 'Which?': 'Red', 'Colors?': ['Red','Blue'] } }` valid; canonical `updatedInput` contains original questions plus answers; unknown answer key `'Nope'` invalid; empty answers `{}` invalid; value `42` invalid; multi-select string value `'Red'` for `'Colors?'` invalid; non-multi-select array invalid.
- Question deny valid same as permission deny.
- Host `success` payload `{decision: 'approve'}` valid preserved; payload non-object (`[]`, string, null) invalid.
- `buildPermissionDecision(perm, { decision: 'allow' })` returns frame that validates and has `updatedInput: perm.input` + `toolUseID: 'call-1'`; deny without message yields message `'Denied from mobile UI'`; invalid decision throws.
- `buildQuestionAnswers(question, { 'Which?': 'Red' })` returns allow frame with `updatedInput` containing original input plus answers, `toolUseID: 'call-q'`, and validates.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/prompts.test.mjs`
Expected: FAIL because exports are missing.

- [ ] **Step 3: Implement validation and builders in `src/shared/prompts.mjs`**

Add `validateControlResponse`, `buildPermissionDecision`, `buildQuestionAnswers` following spec §6.4. Helper rules:
- Plain-object check = non-null object, not array.
- Envelope requires `type === 'control_response'`, plain-object `response`, matching `request_id`, subtype `success`/`error`.
- For permission/question allow, canonical `toolUseID` = client value if provided and matching, else `pending.toolUseId` when known; provided non-string or mismatched value is invalid.
- For permission allow, canonical `updatedInput` = client value if plain object, else `pending.input` (or `{}` if null); preserve extra payload keys.
- For question allow, answers rules per spec §6.4; when `pending.questions` is non-empty, every key must match a question text and value shape must match that question's `multiSelect`; canonical `updatedInput = { ...(pending.input || {}), ...(client updatedInput without overriding original questions), answers }` and always preserves original `questions`.
- For host/dialog/unknown success, return `{ type:'control_response', response:{ subtype:'success', request_id, response: payload } }` preserving payload verbatim.
- Error returns canonical error frame with `error` string.
- Builders construct frames only; they do not call the validator.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/prompts.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/shared/prompts.mjs test/prompts.test.mjs
git commit -m "feat: validate and canonicalize prompt control responses

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 3: Session pending lifecycle, classification, and resolution events

**Files:**
- Modify: `src/daemon/session.mjs`
- Modify: `test/daemon-bridge.test.mjs`

**Interfaces:**
- Consumes: `createPendingRecord`, `serializePendingPrompt` from Task 1.
- Produces on `Session`:
  - `listActivePending() -> PendingRecord[]` (unchanged semantics)
  - `listWebAnswerablePending() -> PendingRecord[]` (active + `answerableInWeb`)
  - `pendingViews() -> PendingView[]` (all active records serialized)
  - `broadcastPendingResolved(pending, outcome, resolvedBy)` sending daemon message `{type:'pending_resolved', sessionId, requestId, subtype, kind, outcome, resolvedBy, resolvedAt}` to all attached clients.
  - Worker frames transition pending records and emit `pending_resolved`.

- [ ] **Step 1: Add failing direct `Session` tests to `test/daemon-bridge.test.mjs`**

Add a helper near the existing direct-session test (around the `resolved and canceled pending requests are pruned` test) that captures socket writes:

```js
function makeCaptureSession(daemonOverrides = {}) {
  const writes = [];
  const socket = {
    destroyed: false, writable: true,
    write(chunk) { writes.push(JSON.parse(chunk)); },
    destroy() {}, end() {},
  };
  const logLines = [];
  const daemonStub = {
    maxLineBytes: 1024 * 1024,
    log(line) { logLines.push(line); },
    bindProviderSession() {},
    ...daemonOverrides,
  };
  const session = new Session(daemonStub, { id: 's1', realBinary: process.execPath, args: [], cwd: repoRoot, env: {} });
  session.alive = true;
  const writtenToWorker = [];
  session.worker = { killed: false, stdin: { write(line) { writtenToWorker.push(line); } } };
  const conn = { id: 7, socket };
  session.attach(conn);
  writes.length = 0;
  return { session, conn, writes, writtenToWorker, logLines };
}
```

Write tests:

1. `worker control requests are classified and exposed as canonical pending views`:
   - `handleWorkerLine` Write `can_use_tool`, AskUserQuestion, `hook_callback` frames with request ids `p1`, `q1`, `h1`.
   - Assert `session.pendingViews()` length 3 with `kind` `permission`/`question`/`host` and `answerable_in_web` true/true/false; `listWebAnswerablePending().map(p => p.requestId)` equals `['p1','q1']`.
2. `worker resolution and cancel emit pending_resolved events`:
   - After `p1`, clear `writes`; feed worker `control_response` matching `p1`; assert one `pending_resolved` with `outcome:'worker_resolved'`, `resolvedBy:'worker'`, `kind:'permission'`; feed same worker response again → no second `pending_resolved`; active views exclude `p1`.
   - After `q1`, clear writes; feed `control_cancel_request` for `q1`; assert `pending_resolved` `outcome:'canceled'`, `resolvedBy:'cancel'`, record `canceled:true`, `canceledAt` number; `pendingViews()` excludes `q1`.
3. `worker exit emits pending_resolved for active prompts and clears pending`:
   - Capture existing integration test behavior in direct session? Easier extend existing integration test `worker exit clears pending...` with a `ProtocolClient` attached before kill asserting a `pending_resolved` message with `outcome:'worker_exit'` arrives before `worker_exit` (attach raw client via `attach` with same session? raw can just be a second connection attached to the session using `--resume` provider id and initialize; or simpler attach raw before using session attach? In integration test create ProtocolClient and call `attach` with `args:['--resume', providerId]` then wait `attach_ok`; it receives pending_resolved broadcasts even without initialize). Add assertion there.
   - Also a direct session test can call `session.handleWorkerLine` for a control request then directly simulate `finishWorker` only via real worker; skip direct exit test since integration covers.

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/daemon-bridge.test.mjs`
Expected: new tests FAIL (`pendingViews is not a function`, missing `pending_resolved`).

- [ ] **Step 3: Implement in `src/daemon/session.mjs`**

- Replace inline pending object construction in `handleWorkerLine` with `createPendingRecord({ raw, frame })`; remove `subtype`/`kind` local duplication.
- Add `listWebAnswerablePending()` and `pendingViews()`.
- Add `broadcastPendingResolved(pending, outcome, resolvedBy)`; set `pending.resolvedAt` from the terminal transition and use it in the event (`resolvedAt` epoch ms).
- Worker `control_response` handler: when matching active pending record, mark `resolved: true`, `resolvedAt`, `resolvedBy: 'worker'`, `outcome: 'worker_resolved'`, store response frame, clearLivePending, and `broadcastPendingResolved(pending, 'worker_resolved', 'worker')`. If already terminal, do not rebroadcast.
- `control_cancel_request` handler: if matching record exists and `!resolved && !canceled`, set `canceled: true`, `canceledAt: Date.now()`, clearLivePending, `broadcastPendingResolved(pending, 'canceled', 'cancel')`; log `control_cancel_ignored` for unknown/already-terminal ids (ids only). Keep raw frame broadcast via `deliverWorkerFrame`.
- `finishWorker`: before `this.pending.clear()`, collect active pending records, mark each `resolved: true`, `resolvedAt: Date.now()`, `resolvedBy: 'worker_exit'`, `outcome: 'worker_exit'`, call `broadcastPendingResolved(pending, 'worker_exit', 'worker_exit')`; ensure these happen before the existing `worker_exit` broadcast. Keep clearing state afterwards.
- `reviveWithResume()` clears pending as today (no pending_resolved needed; detach path clears clients).
- `MAX_PENDING` eviction still deletes oldest entry and clears live pending tracking; log `pending_evicted` with request id.

- [ ] **Step 4: Run full formal suite**

Run: `node --test test/*.test.mjs`
Expected: PASS (existing tests plus new ones).

- [ ] **Step 5: Commit**

```bash
git add src/daemon/session.mjs test/daemon-bridge.test.mjs
git commit -m "feat: track classified pending prompts and broadcast resolution

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 4: Client response validation, first-valid-wins, and canonical writes

**Files:**
- Modify: `src/daemon/session.mjs`
- Modify: `test/daemon-bridge.test.mjs`

**Interfaces:**
- Consumes: `validateControlResponse` from Task 2; Task 3 pending records/events.
- Produces:
  - `Session.handleClientControlResponse(conn, raw, frame) -> { status: 'accepted'|'invalid'|'ignored'|'canceled'|'unknown', reason?: string }`
  - `Session.handleClientFrame(conn, rawLine) -> result | undefined` (returns handler result for `control_response`, otherwise `undefined`).

- [ ] **Step 1: Add failing tests to `test/daemon-bridge.test.mjs`**

Add integration/direct tests:

1. Direct session test `permission allow is canonicalized and invalid responses are never written`:
   - Use `makeCaptureSession`; feed Write control request `p1` (tool_use_id `call-1`, input `{file_path:'/tmp/a'}`).
   - Send `control_response` allow missing `updatedInput`/`toolUseID` via `session.handleClientControlResponse(conn, raw, frame)` → `{status:'accepted'}`, `writtenToWorker` has exactly one line whose parsed frame has `response.response.updatedInput` deep-equal input and `toolUseID: 'call-1'`; broadcast `pending_resolved` with `outcome:'answered'`, `resolvedBy: 7`.
   - Send second (late/duplicate) deny response → `{status:'ignored'}`, `writtenToWorker` unchanged.
   - New request `p2`; send allow with `toolUseID: 'wrong'` → `{status:'invalid'}`, reason defined; `writtenToWorker` length still 1; new valid allow → accepted.
   - Send response for `nope` → `{status:'unknown'}`, no write; log line `control_response_unknown`.
2. Integration test `AskUserQuestion accepts only structured answers and first valid response wins across clients`:
   - Existing fake worker trigger `question please`; extension client c1 gets request.
   - Send invalid answers key `{'Nope':'Red'}` from c1 → worker state has no `control_response` for request; pending still 1 (via `session_info` or wait).
   - Send valid allow from c1 with `updatedInput: {...input, answers: {'Which?':'Blue'}}`; c1 sees result `answers:{"Which?":"Blue"}`; late second client c2 answer ignored; fake state has exactly one `control_response` event for request.
   - Also assert extension receives `pending_resolved`? Wrapper ignores daemon message; use ProtocolClient attached to same session with `--resume providerId` and initialize; assert it receives `pending_resolved` (`outcome:'answered'`). Or cover via direct session capture in test 1; do both only if simple.
3. Integration test `permission deny and error response shapes reach the worker`:
   - Trigger `perm please`; reply deny `{behavior:'deny', message:'no', interrupt:false}` missing `toolUseID`; worker receives canonical with `toolUseID` filled; fake result `perm:deny`; second `perm please` reply `subtype:'error', error:'boom'`; fake result `perm error:boom`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/daemon-bridge.test.mjs`
Expected: FAIL on canonicalization/status/log assertions.

- [ ] **Step 3: Implement in `src/daemon/session.mjs`**

- Remove `controlResponseMatches` import/use; import `validateControlResponse`.
- `handleClientControlResponse(conn, raw, frame)`:
  - unknown id → log `control_response_unknown session=... request=... client=...`, return `{status:'unknown'}` (no worker write).
  - canceled → existing log, return `{status:'canceled'}`.
  - resolved → existing log, return `{status:'ignored'}`.
  - `validateControlResponse(pending, frame)`; invalid → log `control_response_invalid session=... request=... client=... reason=<reason>`, return `{status:'invalid', reason}`.
  - accepted → set resolved fields (`outcome:'answered'`, `response: result.frame`), clearLivePending, `writeToWorker(JSON.stringify(result.frame))`, `broadcastPendingResolved(pending, 'answered', String(conn.id))`, existing accepted log, return `{status:'accepted'}`.
- `handleClientFrame`: when control_response, `return this.handleClientControlResponse(conn, raw, frame)`; other paths unchanged (`end_session`, initialize, forward), return `undefined`.
- Web passes conn `{ id: 'web', socket: null }` later; existing tests still construct `session.handleClientFrame` directly with `web` id.
- Ensure `handleClientFrame` malformed JSON/unknown frame path unchanged.
- In `src/shared/protocol.mjs`, remove `controlResponseMatches` if now unused (grep first); update any imports.

- [ ] **Step 4: Run formal suite**

Run: `node --test test/*.test.mjs`
Expected: PASS including existing first-valid-wins test (which relies on CLI echo and worker state).

- [ ] **Step 5: Commit**

```bash
git add src/daemon/session.mjs src/shared/protocol.mjs test/daemon-bridge.test.mjs
git commit -m "feat: validate prompt responses and enforce first-valid-wins

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 5: Cancel, host/unknown control requests, and replay helper

**Files:**
- Modify: `test/fixtures/fake-worker-cli.mjs`
- Modify: `src/daemon/session.mjs`
- Modify: `test/daemon-bridge.test.mjs`

**Interfaces:**
- Consumes: Task 1 classification, Task 3/4 pending handling.
- Produces: `Session.replayActivePending(conn)` (internal helper called after a connection's initialize `control_response`); fixture triggers `hook`, `mcp`, `unknownreq`, `cancelreq`.

- [ ] **Step 1: Extend fake worker fixture triggers**

In `test/fixtures/fake-worker-cli.mjs` `handleUserMessage`, before the default echo:

- `text.includes('hook')` → emit `control_request` id `hook-${n}`, request `{ subtype:'hook_callback', callback_id:'hook_0', hook_event:'PreToolUse', input:{ file_path:'/tmp/fake' } }`, pending entry kind `host`.
- `text.includes('mcp')` → emit id `mcp-${n}`, request `{ subtype:'mcp_message', server_name:'fake', message:{ method:'ping' } }`, kind `host`.
- `text.includes('unknownreq')` → emit id `unknown-${n}`, request `{ subtype:'future_control', payload:{ value:1 } }`, kind `unknown`.
- `text.includes('cancelreq')` → emit id `cancel-${n}`, request `{ subtype:'can_use_tool', tool_name:'Write', tool_use_id:'cancel-tool', input:{ file_path:'/tmp/cancel' } }`, kind `perm`; then `setTimeout(() => writeFrame({ type:'control_cancel_request', request_id: requestId }), 40)`.
- In `handleControlResponse`, extend result text mapping: for pending.kind `host` → `host:${JSON.stringify(response.response)}`, for `unknown` → `unknown:${JSON.stringify(response.response)}`. Keep existing perm/question/dialog mappings.

- [ ] **Step 2: Add failing tests to `test/daemon-bridge.test.mjs`**

1. `host and unknown control requests pass through, replay, and stay extension-only`:
   - Start client c1, initialize, send `hook please`; wait for `control_request` subtype `hook_callback`; reply with `success` response `{decision:'approve'}`; expect result `host:{"decision":"approve"}`.
   - While a `mcp please` request is pending, disconnect c1 (`endInput`), reconnect c2 with `--resume sessionId`, initialize; assert c2 receives replayed `mcp_message` frame once after initialize; answer from c2 with `{ok:true}`; expect result `host:{"ok":true}`.
   - Send `unknownreq please`; wait for `future_control`; answer `{ack:true}`; expect result `unknown:{"ack":true}`.
   - Assert direct pending view (via `session_info`/`list_pending` after Task 6 or direct Session unit) marks host/unknown `answerable_in_web: false`.
2. `control_cancel_request clears pending, emits canceled, and ignores late responses`:
   - Start client c1, initialize, send `cancelreq please`; wait for `control_request` id; also attach a ProtocolClient to the same session before the cancel: use `attach` with `args:['--resume', providerId]` and send initialize; wait for `control_cancel_request` frame and `pending_resolved` message `{outcome:'canceled', resolvedBy:'cancel'}`.
   - Send late allow response from c1 for that request; wait 80 ms; assert fake state has no `control_response` event for that request id; c1 receives no result for it.
   - Reconnect client c2 with `--resume sessionId`, initialize; assert c2 does not receive replayed frame with canceled request id.
3. Direct session test `replayActivePending replays unresolved host requests only once`:
   - Using `makeCaptureSession`, create pending host request, clear writes, call `session.replayActivePending(conn)`, assert one raw frame written with matching request id; calling again skips it because `livePendingIds` now contains it; canceled/resolved requests are skipped. (This replaces/refactors existing init-gated replay loop; existing ordering tests must stay green.)

- [ ] **Step 3: Run tests to verify they fail**

Run: `node --test test/daemon-bridge.test.mjs`
Expected: FAIL (no fixture triggers, no `replayActivePending`, no canceled event).

- [ ] **Step 4: Implement in `src/daemon/session.mjs`**

- Extract the replay loop in `deliverWorkerFrame` into `replayActivePending(conn)`:
  - iterate `this.pending.values()`; skip `resolved || canceled`; skip if `conn.livePendingIds?.has(pending.requestId)`; `send(conn, { type:'frame', frame: pending.raw })`; add to `conn.livePendingIds` (needs to ensure Set exists).
  - Call it in `deliverWorkerFrame` when a `control_response` matching `conn.initRequestIds` arrives and is deleted, before/after frame write ordering: frame first, then replay (preserve existing test ordering).
- Host/dialog/unknown responses follow the generic validation path already implemented in Task 2/4; no kind-specific gating in session for extension clients.
- Cancel behavior already added in Task 3; adjust if test requires log wording.
- Do not change `livePendingIds` add on live control_request broadcast (existing).

- [ ] **Step 5: Run formal suite**

Run: `node --test test/*.test.mjs`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add test/fixtures/fake-worker-cli.mjs src/daemon/session.mjs test/daemon-bridge.test.mjs
git commit -m "feat: handle cancel and extension-only control requests

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 6: Daemon `list_pending` protocol

**Files:**
- Modify: `src/daemon/daemon.mjs`
- Modify: `test/daemon-bridge.test.mjs`

**Interfaces:**
- Consumes: `Session.pendingViews()` (Task 1/3).
- Produces: daemon protocol `{type:'list_pending', request_id?, sessionId? | providerSessionId?}` →
  `{type:'pending_list', request_id?, sessionId, pending: [PendingView...]}` or
  `{type:'error', message:'session not found', request_id?}`.

- [ ] **Step 1: Add failing test to `test/daemon-bridge.test.mjs`**

`list_pending returns canonical views on attached and unattached connections`:
- Start daemon, client c1, initialize, send `perm please`; get session id/provider id via `session_info` or `system/init`.
- Raw ProtocolClient (unattached) sends `{type:'list_pending', request_id:'lp-1', sessionId}`; assert `pending_list` has `sessionId`, one prompt with `request_id`, `kind:'permission'`, `answerable_in_web:true`, `tool_name:'Write'`, `type:'control_request'`, `input`, `tool_use_id`, `created_at` ISO string.
- Query by `providerSessionId` with new request id returns same view.
- Unknown id query returns `error` with matching `request_id` and `/not found/`.
- After answering, query returns `pending: []`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/daemon-bridge.test.mjs`
Expected: FAIL (message `unknown protocol message type: list_pending` because connection is unattached).

- [ ] **Step 3: Implement in `src/daemon/daemon.mjs`**

In `handleConnectionLine`, alongside `session_info` before the attached check:
- Resolve `session` by `message.sessionId` in `this.sessions` else by `message.providerSessionId` in `this.byProviderSession`.
- If missing, `this.send(conn, { type:'error', message:'session not found', ...(request_id !== undefined ? {request_id} : {}) })`.
- Else `this.send(conn, { type:'pending_list', request_id: message.request_id, sessionId: session.id, pending: session.pendingViews() })` (undefined request_id omitted by JSON.stringify).
- No validation of extra fields needed; ignore non-string ids (falls through to not found).

- [ ] **Step 4: Run formal suite**

Run: `node --test test/*.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/daemon/daemon.mjs test/daemon-bridge.test.mjs
git commit -m "feat: expose canonical pending prompts over daemon protocol

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 7: Web API alignment with canonical prompt shape and validation

**Files:**
- Modify: `src/daemon/web.mjs`
- Modify: `test/web-api.test.mjs`

**Interfaces:**
- Consumes: `serializePendingPrompt`, `buildPermissionDecision`, `buildQuestionAnswers` from Tasks 1/2; `Session.handleClientFrame` result (Task 4); `listWebAnswerablePending()` (Task 3).
- Produces: `GET /api/sessions/:id` pending array of canonical web-answerable views; `POST /api/sessions/:id/respond` maps outcomes to 200/400/409.

- [ ] **Step 1: Add failing tests to `test/web-api.test.mjs`**

1. `web pending API exposes only answerable prompts in canonical shape`:
   - Start daemon+web, initialize client, send `perm please` then `dialog please` (or `hook please` after fixture change) so one permission and one extension-only request are pending.
   - `GET /api/sessions/:id` detail: `pending.length === 1`; prompt has `request_id`, `kind:'permission'`, `answerable_in_web:true`, `tool_name:'Write'`, `display_name:'Write'`, `questions:null`, `created_at` ISO; session metadata via socket/API `pendingRequests` (if exposed as summary? currently HTTP summary has `pendingCount`; use `/api/sessions` pendingCount or direct daemon session? Assert `pendingCount === 2` to show all counted while detail filters).
   - Respond to dialog request id → 400 `prompt is not answerable from web`.
2. `web respond validation and conflict mapping`:
   - Permission prompt: respond with `decision:'maybe'` → 400; respond missing decision → 400; valid allow → 200; second respond → 409.
   - Permission prompt: respond `decision:'allow'` when pending exists → worker state shows canonical `updatedInput` equal request input and `toolUseID` = request tool_use_id (fake worker records payload).
   - Question prompt: respond `answers:{'Which?':'Blue'}` → 200; malformed `answers:{'Nope':'Blue'}` → 400 and no worker `control_response` event; empty `answers:{}` → 400.
   - Extension answers first then web responds → 409 (existing test remains).
3. Keep existing token/message/permission/AskUserQuestion tests green; update only if shape/status changes (expected: no changes needed because fields remain compatible).

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/web-api.test.mjs`
Expected: FAIL (dialog appears in pending; shape missing new fields; invalid answers accepted/too permissive).

- [ ] **Step 3: Implement in `src/daemon/web.mjs`**

- Remove local `serializePending`; import `serializePendingPrompt`, `buildPermissionDecision`, `buildQuestionAnswers` from `../shared/prompts.mjs`.
- In `GET /api/sessions/:id`, `pending: session.listWebAnswerablePending().map(serializePendingPrompt)`.
- In `POST /respond`:
  - Parse body as today; require string `request_id` else 400.
  - Look up `session.pending.get(requestId)`; if `!pending || pending.resolved || pending.canceled` → 409 `prompt is no longer pending`.
  - If `!pending.answerableInWeb` → 400 `prompt is not answerable from web`.
  - Build frame:
    - `pending.kind === 'question'`: if `parsed.answers` is not a plain object → 400 `answers object is required`; `frame = buildQuestionAnswers(pending, parsed.answers)`.
    - `pending.kind === 'permission'`: if decision not `allow`/`deny` → 400 `decision must be allow or deny`; `frame = buildPermissionDecision(pending, { decision: parsed.decision, message: parsed.message })`.
  - `const result = session.handleClientFrame({ id: 'web', socket: null }, JSON.stringify(frame));`
  - Map: `result?.status === 'accepted'` → 200 `{ok:true}`; `result?.status === 'invalid'` → 400 `{error: result.reason || 'invalid control response'}`; anything else → 409 `{error:'prompt was already resolved'}`.
- Keep message injection route (`/messages`) and auth unchanged; `handleClientFrame` returning undefined for user frame is ignored.
- Do not touch `web/index.html` unless a field used by current JS changed (none: existing fields preserved; `kind`/`answerable_in_web` additive).

- [ ] **Step 4: Run formal suite**

Run: `node --test test/*.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/daemon/web.mjs test/web-api.test.mjs
git commit -m "feat: align web prompt API with shared pending contract

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 8: Full verification, manual real-extension check, docs and roadmap

**Files:**
- Create: `docs/verification/spec2-shared-prompt-handling.md`
- Modify: `docs/roadmap.md`
- Modify (if findings require): code/tests from earlier tasks

**Interfaces:**
- Consumes: all prior tasks.

- [ ] **Step 1: Run all automated suites**

Run: `node --test test/*.test.mjs` and `npm test`
Expected: all formal tests pass (`test/protocol.test.mjs`, `test/prompts.test.mjs`, `test/daemon-bridge.test.mjs`, `test/web-api.test.mjs`) and spike tests pass.

- [ ] **Step 2: Verify secret hygiene in logs from tests/manual run**

Run: `node --test test/*.test.mjs` and confirm the existing secret-hygiene test passes; grep new log assertions for `answers`, `input`, `description`, prompt text absence in the added tests. If any new log line prints frame payloads, fix before continuing.

- [ ] **Step 3: Manual real-extension verification**

Use the exact backup/restore procedure from `docs/verification/spec1-core-session-bridge.md` / `spike/handoff.md`:
1. Back up `~/.vscode-server/data/Machine/settings.json` symlink to a timestamped `.csb-bak` file; replace symlink with a regular copy of its dotfiles target and set only `claudeCode.claudeProcessWrapper` to `/home/ubuntu/jerome/claude-session-bridge/bin/csb-wrapper.sh`.
2. Start daemon with log/web options from Spec 1 verification.
3. In the official extension:
   - Run a tool call that triggers `hook_callback` (e.g. a file write/edit) — it must complete normally; web pending must not list the hook callback.
   - Trigger `Write` permission and allow from extension; trigger a second and deny; confirm deny result.
   - Trigger `AskUserQuestion`, answer from extension; confirm result.
   - Trigger a pending permission, reload/reopen the conversation: prompt replays once on same worker; web and extension show the same prompt; answer from extension and confirm web pending clears on next poll.
   - Trigger a pending prompt, answer from web (token via curl/UI) and confirm extension sees resolution/turn completes; attempt duplicate late answer returns 409/ignored.
   - Trigger `request_user_dialog`/host if reachable; at minimum observe `hook_callback`/`mcp_message` in daemon log and confirm not exposed in web pending.
4. Stop daemon, remove temporary files, restore the exact backup symlink, verify `readlink -f` points at the dotfiles target and dotfiles checksum unchanged.

Record commands, environment, results table (`PASS`/`FAIL`, observed), issues/fixes, and intentional deferrals in `docs/verification/spec2-shared-prompt-handling.md`. If the real UI checklist cannot be completed in this environment, record honestly what ran and what remains manual; do not claim PASS without observation.

- [ ] **Step 4: Update roadmap**

In `docs/roadmap.md`:
- Mark `- [x] Spec 2 — Shared prompt/control-request handling` in Phase progress.
- Change phase table status for Spec 2 to `Done — automated tests + manual real-extension verification recorded 2026-12-28` (or the actual completion date/status from Step 3).
- Tick only the Spec 2 deliverable checkboxes that are actually verified; leave other phases unchanged.

- [ ] **Step 5: Commit docs and any fixes**

```bash
git add docs/verification/spec2-shared-prompt-handling.md docs/roadmap.md <any-fix-files>
git commit -m "docs: record Spec 2 verification and roadmap status

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

- [ ] **Step 6: Report final state**

Report commit list, test totals, manual verification result (or remaining manual gap), and any deferred items.

---

## Self-Review Notes

- **Spec coverage:** §5.1 A1 classification/web-answerability (Tasks 1, 3, 5, 7); §5.2 B1 validation/logging/resolution broadcast (Tasks 2, 4); §6.1 record model/lifetime (Task 3); §6.2 replay/visibility primitives (Tasks 3, 5, 6); §6.3 canonical shape + `list_pending` (Tasks 1, 6, 7); §6.4 validation/canonicalization/builders (Tasks 2, 4, 7); §6.5 outcomes/events (Tasks 3, 4, 5); §6.6 web alignment (Task 7); verification/manual/roadmap (Task 8).
- **Type consistency:** `PendingRecord` fields, `PendingView` snake_case keys, `validateControlResponse` result, session handler statuses, and `list_pending`/`pending_list`/`pending_resolved` shapes match across tasks.
- **Proportion:** tasks specify interfaces, behaviors, and exact assertions; implementation bodies are left to the implementer per spec.
