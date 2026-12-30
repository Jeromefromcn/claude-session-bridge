# Spec 2 — Shared prompt/control-request handling: Design

- Status: **approved (2026-12-28)**
- Date: 2026-12-28
- Covers: FR-4, FR-9.2, pending-state parts of FR-2.4; NFR-1, NFR-6
- Source of truth: [requirements.md](../../requirements/requirements.md), [roadmap.md](../../roadmap.md)
- Evidence: [spike-capture-protocol.md](../../../spike/spike-capture-protocol.md),
  [spike-capture-evidence.md](../../../spike/spike-capture-evidence.md),
  [research-findings.md](../../../spike/research-findings.md)
- Predecessor: [Spec 1 design](2026-12-28-core-session-bridge-design.md)

## 1. Intent

Make the daemon the single authoritative prompt state machine for each session.
The VS Code extension and web clients see the same pending permission /
`AskUserQuestion` requests; the first valid response wins for everyone; resolved or
canceled state is broadcast; unresolved prompts survive extension disconnects and are
replayed to reattached clients (and re-exposed when a session becomes `/bgs`-visible).
Extension-only host control requests keep working unchanged.

Spec 1 established the session/worker registry, reattach, init-gated replay, and a
prototype pending map. Spec 2 finalizes pending storage, classification, validation,
resolution events, the canonical serialization shape consumed by Spec 4, and tests.

## 2. Goals and non-goals

### Goals

- Store every worker-initiated `control_request` per session with raw frame,
  request id, subtype/type, classification, and tool metadata needed by UIs.
- Classify pending requests so permission/`AskUserQuestion` are answerable in web
  clients while host control requests (`hook_callback`, `mcp_message`),
  `request_user_dialog`, and unknown subtypes stay extension-answerable and pass
  through without breaking the extension.
- Broadcast pending requests to attached extension clients; replay unresolved
  requests to newly attached/reconnected clients after their initialize handshake;
  make unanswered web-answerable prompts visible again when a session becomes
  `/bgs`-visible (web polling reads the same canonical store).
- Validate responses with the captured response shapes; first valid response wins;
  invalid, unknown, late, duplicate, and canceled responses are dropped with
  structured logs and never forwarded to the worker.
- Broadcast canonical resolution events (`pending_resolved`) to attached clients on
  accept, worker resolution, cancel, and worker exit, independent of CLI echo.
- Preserve permission `updatedInput` / `toolUseID` semantics and structured
  `AskUserQuestion` `updatedInput.answers` keyed by question text.
- Handle `control_cancel_request`; keep host control requests working for the
  extension.
- Define and expose one canonical pending-prompt serialization shape consumed by
  Spec 4, plus daemon-protocol `list_pending`.
- Document pending lifetime: in memory while the worker is alive; cleared on worker
  exit and lost on daemon restart; no idle timeout.

### Non-goals (Spec 2)

- `/bgs` command injection/interception, visibility state, and server-side hiding
  (Spec 3). Spec 2 only provides the store/replay primitives Spec 3 uses.
- Web UI feature work: auth UX, history, message composer, responsive layout, token
  rotation (Spec 4). Only the pending serialization/validation contract and minimal
  wiring in existing web routes change.
- Persisting pending prompts across daemon restart, session metadata persistence,
  user-service units, version compatibility policy (Spec 5).
- Answering `request_user_dialog` or other host control requests from the web UI.
- Persistent web push/websocket delivery; the web UI continues to poll.
- Changing extension-facing stream-json shapes or patching the extension.

### Anti-goals

- Exposing extension hook callbacks or other host control requests to web clients
  as answerable prompts.
- Letting a late or second response reach the worker after a prompt resolved.
- Adding an idle-timeout expiration for pending prompts.
- Replacing the raw stream-json replay path the real extension depends on.

## 3. Constraints

Spec 1 constraints continue to apply: official extension UI only, no extension bundle
patch, wrapper via `claudeCode.claudeProcessWrapper`, local harness + custom router
only, no custom `CLAUDE_CONFIG_DIR`, no secrets/prompt content in logs, and no
permanent machine-settings changes. Protocol behavior is validated against CLI /
extension `2.1.358` captures; unknown future frames must continue to pass through.

Daemon protocol remains NDJSON over the local Unix socket. Spec 2 additions are
additive messages only; `PROTOCOL_VERSION` stays `2`.

## 4. Recon: current state and gaps

Existing prototype behavior (`src/daemon/session.mjs`, `src/daemon/web.mjs`,
`src/shared/protocol.mjs`):

- Worker `control_request` frames with a string `request_id` are stored in a pending
  map with `raw`, `frame`, `subtype`, `kind`, `createdAt`, and resolve/cancel flags.
  All worker frames are broadcast to attached clients; unresolved pending frames are
  replayed per connection after that connection's initialize `control_response`.
- Client `control_response` is matched by `request_id`; `control_cancel_request`
  marks the entry canceled; `control_response` echoes from the worker mark entries
  resolved; worker exit clears the map.
- Web API serializes pending requests itself (snake_case subset) and builds
  permission/`AskUserQuestion` responses itself; unsupported subtypes return 400.

Gaps relative to Spec 2:

1. **No classification or web-answerability.** `hook_callback`, `mcp_message`,
   `request_user_dialog`, and unknown subtypes are mixed with `can_use_tool` in the
   same pending list, metadata count, and web `pending` array.
2. **Incomplete validation.** Only `can_use_tool` `behavior` allow/deny is checked;
   `updatedInput`, `toolUseID`, `AskUserQuestion` answers, and generic/host payloads
   are not validated or normalized. Unknown request ids are forwarded to the worker.
3. **No canonical resolution broadcast.** Other clients rely on the CLI echoing an
   accepted `control_response`; cancel and worker-exit resolution produce no
   canonical event. Accepted responses are not normalized to preserve
   `updatedInput`/`toolUseID`.
4. **No shared serialization/query surface.** Pending serialization and response
   building live in the web server; there is no daemon-protocol `list_pending` and no
   documented shape for Spec 4 to consume.
5. **No reusable classification/replay primitives** for Spec 3's "becomes visible"
   replay path beyond init-gated extension replay.

## 5. Approaches and decisions

### 5.1 Decision A — scope of non-`can_use_tool` control requests

| Approach | Trade-off |
|---|---|
| A1. Extension-only/deferred (chosen) | Store, classify, broadcast, and replay every `control_request`, but only `can_use_tool` permission and `AskUserQuestion` are answerable from web clients. `request_user_dialog`, `hook_callback`, `mcp_message`, and unknown subtypes are answered by the extension as today. Minimal scope; no guessed dialog response shape; extension behavior preserved. |
| A2. Also allow `request_user_dialog` in web | Requires defining a generic dialog response shape that 2.1.358 never emitted; speculative and risky. |
| A3. Only store `can_use_tool` | Simplest, but hook callbacks/host requests cannot be replayed after extension reconnect and the stored metadata count no longer reflects all outstanding control requests. |

**Decision: A1.** Every worker `control_request` is stored and replayed; web clients
only see and answer `permission` and `question` kinds. Web APIs reject responses for
other kinds with a 400/409-class error. Extension-only requests still receive full
envelope/payload validation and canonical resolution events.

### 5.2 Decision B — invalid, duplicate, and conflicting responses

| Approach | Trade-off |
|---|---|
| B1. First valid wins; drop bad/late/duplicate with structured log + canonical resolved broadcast (chosen) | Matches captured protocol and existing tests; no extra frames to the extension; observability via daemon log, web HTTP 400/409, and `pending_resolved` events. |
| B2. Same plus protocol-level rejection notice to sender | Slightly more observability for daemon-protocol clients, but adds a wire message and still needs log/HTTP mapping. |

**Decision: B1.**

- Validation runs per pending kind against captured shapes (§6.4). Additional unknown
  fields in payloads are preserved.
- Evaluation is synchronous in the single-threaded daemon; the first valid response
  marks the prompt resolved before any other frame is processed. Later, duplicate,
  canceled, invalid, or unknown-id responses are dropped (never written to the
  worker) with distinct log lines.
- On accept, the daemon writes the canonical response frame to the worker and
  broadcasts a daemon-level `pending_resolved` event to all attached clients. It does
  not echo the raw response frame itself to other stream-json clients; the CLI's
  captured echo remains the stream-json resolution signal and is broadcast as today.
- Web routes map validation failures to HTTP 400 and non-pending/already-resolved
  races to HTTP 409; daemon-protocol extension connections are unaffected.

### 5.3 Designer calls adopted with the above

1. **Canonical pending serialization stays snake_case** (matching the existing web
   API and captured stream-json field names) with additive fields, so existing web
   prompt cards keep working while Spec 4 consumes the richer shape. Exact shape in
   §6.3.
2. **Unknown request ids are ignored**, not forwarded to the worker. Every
   worker-initiated `control_request` with a string `request_id` is recorded before a
   client can respond, so an unknown id is stale/invalid; forwarding would risk
   confusing the worker.
3. **No protocol version bump.** `list_pending`/`pending_list` and `pending_resolved`
   are additive daemon messages; the current wrapper ignores unknown daemon message
   types.
4. **Permission allow responses are canonicalized to carry `updatedInput` and
   `toolUseID`:** use the client's values when valid, otherwise default to the
   pending request's `input` / `tool_use_id`. A supplied `toolUseID` that conflicts
   with the request's `tool_use_id` is invalid.
5. **`AskUserQuestion` answers are validated structurally:** plain object keyed by
   the full question text from the pending request's `input.questions[].question`;
   values are strings or (for multi-select questions) arrays of strings. The
   canonical `updatedInput` keeps the original input fields plus `answers`.
6. **Web pending arrays expose only answerable kinds** (`permission`, `question`),
   while session metadata `pendingRequests` continues to count all active pending
   control requests as fixed by Spec 1.
7. **No persistent web push.** "Replay when a session becomes `/bgs`-visible" is
   satisfied by querying the same canonical active-pending store at request time once
   Spec 3 enforces visibility; extension reconnect replay remains raw-frame,
   initialize-gated.

## 6. Detailed design

### 6.1 Pending record model

Per session, `pending` is a `Map<requestId, PendingRecord>` (insertion-ordered,
bounded by existing `MAX_PENDING`; oldest entry evicted first). The record retains
resolved/canceled entries while bounded so late responses can be recognized and
ignored. Internal fields:

```text
requestId: string
raw: string                    // raw stream-json control_request line
frame: object                  // parsed control_request frame
request: object                // frame.request
type: 'control_request'
subtype: string                // request.subtype or ''
kind: 'permission' | 'question' | 'dialog' | 'host' | 'unknown'
answerableInWeb: boolean
toolName: string | null
displayName: string | null
toolUseId: string | null
description: string | null
input: object | null
questions: array | null        // AskUserQuestion input.questions when present
dialogKind: string | null
payload: unknown | null        // request.payload for dialogs
createdAt: number              // epoch ms
resolved: boolean
resolvedAt: number | null
resolvedBy: string | null      // connection id, 'web', 'worker', 'cancel', 'worker_exit'
outcome: 'answered' | 'worker_resolved' | 'canceled' | 'worker_exit' | null
response: object | null        // canonical control_response frame
canceled: boolean
canceledAt: number | null
```

Classification (`classifyControlRequest(frame)`):

- `subtype === 'can_use_tool'` and `request.tool_name === 'AskUserQuestion'` →
  `question` (answerable in web).
- `subtype === 'can_use_tool'` otherwise → `permission` (answerable in web).
- `subtype === 'request_user_dialog'` → `dialog` (extension-only).
- `subtype` in `hook_callback`, `mcp_message` → `host` (extension-only; the known
  host-callback set is a constant that can grow).
- Anything else, including missing subtype → `unknown` (extension-only).

`listActivePending()` returns records where `!resolved && !canceled`.
`listWebAnswerablePending()` returns active records with `answerableInWeb`.
`pendingViews()` maps active records through the canonical serializer (§6.3).

Lifetime:

- Created when the worker emits a `control_request` with a string `request_id`.
- Survives any number of extension client disconnects and `/bgs` visibility
  changes while the worker is alive. No idle timeout.
- On worker exit: mark every active record resolved with outcome `worker_exit`
  (and broadcast `pending_resolved` for each), then clear the map; `worker_exit` is
  broadcast as today and metadata `pendingRequests` becomes 0. Reattaching/reviving
  starts with no pending prompts.
- On daemon stop/restart: in-memory map (and session registry) is lost; documented in
  verification/design. No persistence is added (Spec 5 owns restart recovery).

### 6.2 Broadcast, replay, and visibility behavior

- **Broadcast:** worker `control_request` raw frame is broadcast to all attached
  clients as today (`frame` message) and recorded as pending. Canonical
  `pending_resolved` events are broadcast to all attached clients on every terminal
  transition (§6.5).
- **Extension reconnect replay:** unchanged ordering from Spec 1 — per connection,
  after that connection's initialize `control_response` is forwarded, replay active
  pending raw frames not already sent live to the connection (`livePendingIds`
  dedupe). Host/dialog/unknown pending frames are replayed too, since the extension
  must answer them. Replay is driven by one reusable `replayActivePending(conn)`
  helper.
- **Newly attached non-extension clients:** can query `list_pending` over the daemon
  socket at any time (attached or unattached) and receive canonical views. They do
  not need `initialize` for queries.
- **Session becomes `/bgs`-visible (Spec 3 forward contract):** web endpoints read
  active web-answerable pending from the canonical store on every request. Once
  Spec 3 adds visibility filtering, toggling `/bgs on` makes existing unresolved
  prompts appear on the next web poll without any new push mechanism. No Spec 2
  state change is required to "replay" to web clients.
- **Web polling:** `/api/sessions/:id` returns canonical pending views filtered to
  `answerable_in_web`; resolution/removal is reflected on the next poll.

### 6.3 Canonical pending prompt shape (consumed by Spec 4)

`serializePendingPrompt(pending)` returns:

```json
{
  "request_id": "string",
  "type": "control_request",
  "subtype": "can_use_tool",
  "kind": "permission",
  "answerable_in_web": true,
  "tool_name": "Write",
  "display_name": "Write",
  "tool_use_id": "call_...",
  "description": "string or null",
  "input": { },
  "questions": null,
  "dialog_kind": null,
  "payload": null,
  "created_at": "2026-12-28T00:00:00.000Z"
}
```

- `input`, `description`, `tool_name`, `display_name`, `tool_use_id`, `dialog_kind`,
  `payload` default to `null` when absent; `questions` is the original
  `input.questions` array for `question` kind and `null` otherwise.
- `created_at` is ISO 8601 (preserves existing web API compatibility).
- This exact shape is used by daemon `pending_list` and web API `pending` arrays.
  The internal raw frame is retained for replay and is not part of this view.

Daemon protocol additions (additive, protocol version 2):

- Client → daemon `{type: "list_pending", request_id?, sessionId? | providerSessionId?}`
  — resolves a session like `session_info`; allowed on attached or unattached
  connections. Response `{type: "pending_list", request_id, sessionId, pending: [view...]}`
  or `error` (including `request_id` echo) if no session matches.
- Daemon → attached clients:
  `{type: "pending_resolved", sessionId, requestId, subtype, kind, outcome,
  resolvedBy, resolvedAt}` where `outcome` is `'answered' | 'worker_resolved' |
  'canceled' | 'worker_exit'` and `resolvedAt` is epoch ms. The wrapper ignores this
  message type; stream-json clients still receive worker frames unchanged.

### 6.4 Response validation and canonicalization

Shared helper `validateControlResponse(pending, frame)` returns
`{valid: true, frame}` with a canonical `control_response` frame, or
`{valid: false, reason}`. Envelope rules for all kinds:

- `frame.type === 'control_response'`; `frame.response` is a plain object; its
  `request_id` equals `pending.requestId`.
- `response.subtype` is `'success'` or `'error'`.
- `error`: non-empty string `response.error`; valid for every kind and forwarded as
  the canonical error `control_response`.
- `success`: `response.response` must be a plain object; kind-specific rules below.
- Unknown extra fields at request/envelope/payload levels are preserved where noted.

Kind rules:

- **permission** (`can_use_tool`, not `AskUserQuestion`):
  - `behavior` must be `'allow'` or `'deny'`.
  - `allow`: `updatedInput`, if present, must be a plain object; if absent it is
    defaulted from `pending.input`. `toolUseID`, if present, must be a string and
    must equal `pending.toolUseId` when that is known; if absent and
    `pending.toolUseId` is known, it is filled from the request. Canonical payload
    keeps extra fields.
  - `deny`: `message` must be a non-empty string; `interrupt`, if present, must be
    boolean; `toolUseID` follows the same preserve/validate/default rule. Canonical
    payload keeps extra fields.
- **question** (`can_use_tool` with `tool_name === 'AskUserQuestion'`):
  - `allow`: `updatedInput` must be a plain object containing `answers`, a
    non-empty plain object. Each key must equal one of the question texts from
    `pending.questions[].question` (if questions are missing, any non-empty key is
    accepted). Values must be non-empty strings, or arrays of non-empty strings for
    questions with `multiSelect: true`. Canonical `updatedInput` starts from the
    original request input, overlays valid client-provided `updatedInput` fields, and
    sets `answers`. `toolUseID` follows the preserve/validate/default rule.
  - `deny`: same rules as permission deny.
- **dialog / host / unknown**:
  - `success`: payload must already be a plain object; forwarded verbatim in a
    canonical envelope (extra fields preserved) so hook callbacks and future host
    requests keep their exact contract.
  - `error`: dispatched as above.

Web response building lives beside validation in the shared module so the web route
does not reimplement shapes: `buildPermissionDecision(pending, {decision, message?})`
and `buildQuestionAnswers(pending, answers)` produce canonical response frames
(which still pass through the same validation when submitted). Web-origin calls mark
`resolvedBy: 'web'`.

### 6.5 Handling outcomes and events

`handleClientControlResponse(conn, raw, frame)` (and the client-frame entry point)
returns a result for callers, e.g. `{status: 'accepted' | 'invalid' | 'ignored' |
'canceled' | 'unknown', reason?}`; the extension path ignores the return value while
the web route maps it to HTTP.

- **Accepted (first valid):** set `resolved`, `resolvedAt`, `resolvedBy`,
  `outcome: 'answered'`, `response`; clear `livePendingIds`; write the canonical
  response line to the worker; broadcast `pending_resolved`
  (`outcome: 'answered'`, `resolvedBy` = connection id or `'web'`); log
  `control_response_accepted` (ids/subtype/source only, no payload).
- **Invalid:** log `control_response_invalid` with reason; no write, no state change.
- **Canceled / duplicate / late (already resolved):** log
  `control_response_canceled` / `control_response_ignored`; no write.
- **Unknown request id:** log `control_response_unknown`; no write (design call 2).
- **Worker `control_response` echo/finalization:** if the referenced record is still
  active, mark resolved with `outcome: 'worker_resolved'`, `resolvedBy: 'worker'`,
  clear live state, and broadcast `pending_resolved`; if already answered, only
  forward the worker frame as today (no duplicate event).
- **`control_cancel_request`:** if the request exists and is active, set
  `canceled`, `canceledAt`, clear live state, and broadcast `pending_resolved`
  (`outcome: 'canceled'`, `resolvedBy: 'cancel'`). The raw worker frame still streams
  to attached clients as today. Unknown/already terminal cancellations are ignored
  with a log line.
- **Worker exit:** for each active record, set resolved with
  `outcome: 'worker_exit'`, broadcast `pending_resolved`, then clear the map; keep
  existing `worker_exit` broadcast/order (`pending_resolved` before `worker_exit`).
- **Malformed frames / protocol robustness:** existing tolerance for malformed JSON,
  unknown frames, CRLF, partial lines, and line caps is unchanged.

### 6.6 Web API alignment (minimal)

Only contract-consuming wiring changes in `src/daemon/web.mjs`; no new web features.

- `GET /api/sessions/:id` pending array = canonical views for active,
  web-answerable prompts only (`serializePendingPrompt`). Host/dialog/unknown remain
  in daemon pending storage and extension replay but do not appear in the web API.
- `POST /api/sessions/:id/respond`:
  - Looks up the active pending record; if missing/resolved/canceled → 409.
  - If not `answerable_in_web` → 400 (`prompt is not answerable from web`).
  - Builds the response with the shared permission/question builder from the JSON
    body (`decision`/`message` or `answers`), validates shape; malformed/missing
    fields → 400.
  - Submits through the session handler; accepted → 200, invalid → 400, race/late/
    canceled/unknown → 409. Worker receives only canonical responses.
- Existing web UI prompt fields (`request_id`, `tool_name`, `tool_use_id`, `input`,
  `description`, `dialog_kind`, `payload`, `created_at`) remain valid; `kind` and
  `answerable_in_web` are additive. No HTML layout changes required.
- `sessionSummary`/metadata shape is unchanged (`pendingRequests` still counts all
  active pending control requests, per Spec 1).

## 7. Scope by file

- `src/shared/prompts.mjs` (new) — classification, pending view serializer,
  validation/canonicalization, web response builders, host-control subtype set.
- `src/shared/protocol.mjs` — keep version 2; optionally re-export nothing new;
  existing `controlResponseMatches` replaced by the shared validator (remove or
  delegate).
- `src/daemon/session.mjs` — pending record fields and outcome tracking; store via
  shared classification; `pending_resolved` broadcasts; canonical response write;
  cancel/worker-exit/worker-echo terminal transitions; `replayActivePending(conn)`;
  `pendingViews()`/`listWebAnswerablePending()`; result-returning response handler.
- `src/daemon/daemon.mjs` — `list_pending` handler with attached/unattached session
  lookup by `sessionId`/`providerSessionId`, `request_id` echo, error parity with
  `session_info`.
- `src/daemon/web.mjs` — use shared serializer/filter/builders; map response
  outcomes to HTTP; remove local `serializePending` and duplicate payload building.
- `src/daemon/history.mjs`, `web/index.html` — unchanged unless additive fields
  require a trivial reference fix (expected: unchanged).
- Tests: `test/prompts.test.mjs` (new unit tests for shared helpers),
  `test/daemon-bridge.test.mjs` (integration), `test/web-api.test.mjs` (HTTP),
  `test/fixtures/fake-worker-cli.mjs` (triggers for hook callback, mcp_message,
  cancel, unknown control request, deny/multiSelect paths).
- `docs/verification/spec2-shared-prompt-handling.md` (new) — automated and manual
  real-extension verification record.
- `docs/roadmap.md` — tick Spec 2 checkboxes/status only after completion.

## 8. Test plan

Automated (`node --test test/*.test.mjs`; `npm test` also runs spike tests):

1. **Classification and serialization:** all subtypes map to the right `kind` and
   `answerable_in_web`; canonical view defaults nulls, exposes `input`/`questions`,
   uses ISO `created_at`; `list_pending` returns canonical views for attached and
   unattached connections, echoes `request_id`, errors on unknown session.
2. **Permission validation/canonicalization:** allow preserves `updatedInput` and
   `toolUseID`; missing `updatedInput` defaults to request input; missing
   `toolUseID` defaults to request id; mismatched `toolUseID`, bad `behavior`,
   non-object `updatedInput`, missing deny `message`, malformed envelope are invalid
   and not forwarded; `error` subtype accepted.
3. **AskUserQuestion:** valid answers keyed by question text accepted and worker sees
   final result; multi-select arrays accepted; unknown key, empty answers, wrong
   value type rejected and not forwarded; deny accepted; web builder produces the
   same canonical frame.
4. **First valid wins across clients:** extension and web (or two extension clients)
   race; first accepted response reaches worker once; other gets rejected/ignored
   (HTTP 409 / log); duplicate/late/canceled/unknown-id responses are never written
   to the worker; worker receives one `control_response` for the request.
5. **Resolution broadcast:** accepted response emits `pending_resolved`
   (`outcome: answered`, source) to all attached daemon connections in addition to
   the worker echo; worker-initiated resolution emits `worker_resolved`; cancel emits
   `canceled`; worker exit emits `worker_exit` for each active prompt before
   `worker_exit`, leaves `pendingRequests: 0`, and drops pending from `list_pending`.
6. **Cancel:** `control_cancel_request` marks canceled, stops replay to new/reconnected
   clients, clears live pending tracking; late response ignored.
7. **Host/extension-only prompts:** `hook_callback`, `mcp_message`,
   `request_user_dialog`, and an unknown subtype are stored with the right kind,
   broadcast/replayed to extension clients (including after disconnect/reattach), can
   be answered by extension clients with generic success/error payloads, and are
   rejected by web respond (not listed in web pending, `answerable_in_web: false`).
8. **Disconnect/reconnect and visibility primitive:** pending prompts survive client
   detach while the worker is alive; reattach replays once after initialize;
   `list_pending`/web detail still return unresolved prompts; no idle timeout.
9. **Pending lifetime/documentation:** clearing on worker exit and loss on daemon
   restart covered by tests/manual notes; no persistence added.
10. **Web API:** pending list contains only answerable kinds while metadata
    `pendingRequests` counts all; status codes 400/409 for malformed, non-answerable,
    resolved, raced; existing permission/AskUserQuestion flows remain green; web
    cannot answer host prompts.
11. **Secret hygiene:** new logs contain only ids/subtypes/kinds/outcomes/sources,
    never raw payloads, prompt text, or answers.

Manual (real extension UI, recorded in
`docs/verification/spec2-shared-prompt-handling.md`, using the Spec 1 handoff
backup/restore procedure):

- Tool use with hooks still succeeds (`hook_callback` answered by extension, never
  shown in web pending).
- Permission allow/deny from extension works and preserves expected input/tool id;
  `AskUserQuestion` answers still reach the model.
- Reload/reconnect while a permission is pending replays it once; web and extension
  see the same prompt; answering in one clears it in the other; second/late answer is
  ignored.
- Web responding to permission/`AskUserQuestion` unblocks the turn and the extension
  sees resolution; host prompts do not appear in web pending.

## 9. Acceptance mapping

- FR-4.1–FR-4.4 / AC-4: shared pending store, extension + web delivery for visible
  sessions, first valid response wins, `updatedInput`/`toolUseID` and
  `AskUserQuestion` semantics, replay across disconnect and re-entry.
- FR-4.5: host control requests (`hook_callback`, `mcp_message`,
  `request_user_dialog`, unknown) validated generically and passed through for the
  extension.
- FR-9.2: unknown control requests/frames remain tolerable and non-crashing.
- FR-2.4: pending metadata count stays accurate; canonical pending view exposed.
- NFR-1 / NFR-6: pending survives disconnects while worker alive; loss on worker
  exit/daemon restart documented; module boundaries and tests cover
  reconnect/prompt validation.

## 10. What is left to the builder

- Module-internal helper names/signatures beyond the exported contract above.
- Exact log message wording and validation error reason strings.
- Exact test organization and fixture trigger phrases for host/cancel/unknown cases.
- Whether `controlResponseMatches` is deleted or kept as a thin delegate (no external
  usage expected).
- Formatting of the verification record.

## 11. Explicitly deferred

- `/bgs` visibility state, filtering, and toggle interception (Spec 3).
- Full web UI pending cards/scope/auth changes (Spec 4).
- Pending persistence across daemon restart and session restore policy (Spec 5).
- Answering `request_user_dialog` from web; any non-`can_use_tool` web response.
- Persistent push/websocket delivery for web clients.
