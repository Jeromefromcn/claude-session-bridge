# Spec 3 — `/bgs` visibility command: Design

- Status: **approved (2026-12-29)**
- Date: 2026-12-29
- Covers: FR-10 (including FR-10.7 `/bgs status`), FR-5.7, visibility parts of
  FR-2.4 and FR-4.4; parts of FR-1 / FR-9
- Source of truth: [requirements.md](../../requirements/requirements.md), [roadmap.md](../../roadmap.md)
- Evidence: [spike-capture-protocol.md](../../../spike/spike-capture-protocol.md),
  [spike-capture-evidence.md](../../../spike/spike-capture-evidence.md),
  [research-findings.md](../../../spike/research-findings.md), plus the 2026-12-29
  real-extension synthetic-frame probe recorded in §4.2
- Predecessors: [Spec 1 design](2026-12-28-core-session-bridge-design.md),
  [Spec 2 design](2026-12-28-shared-prompt-handling-design.md)

## 1. Intent

Add the bridge-specific `/bgs` command to the official VS Code extension chat so the
user can control, per session, whether that session is exposed to the self-hosted web
UI/API. `/bgs` is a visibility toggle only: it does not change worker ownership, stop or
interrupt a turn, resolve prompts, touch transcripts, or interact with the CLI's
built-in `/bg`.

The daemon already owns per-session metadata, pending control requests, and the web
server. Spec 3 adds:
- extension-facing injection of the `bgs` command descriptor into the initialize
  response;
- interception of `/bgs`, `/bgs on`, `/bgs off`, `/bgs status` user frames before they
  reach the worker/model, with command-output feedback in the VS Code chat;
- per-session `bgsVisible` state (default hidden) and server-side enforcement in the web
  API;
- preservation of Spec 2 pending replay so re-enabling a session makes unresolved
  prompts visible to the web again.

## 2. Goals and non-goals

### Goals

- Inject a non-builtin `bgs` command descriptor into the extension-facing
  `initialize` control response's `commands` array without duplicating or shadowing
  existing commands, tolerating shape changes, and leaving the built-in `/bg`
  untouched.
- Advertise and handle `/bgs` (toggle), `/bgs on`, `/bgs off`, `/bgs status`, plus a
  clear usage response for invalid arguments.
- Intercept matching user frames in the daemon before they reach the worker/model and
  return feedback visible in the VS Code chat using the validated synthetic
  local-command frame shape.
- Maintain per-session `bgsVisible` (default `false`) with idempotent `on`/`off`,
  toggle, status reporting, and repeated enter/exit.
- Enforce visibility server-side in the web API: hidden sessions never appear in the
  session list and cannot be read, messaged, or prompt-answered via any web endpoint;
  direct access to hidden session ids returns the same 404 as an unknown session.
- Preserve all Spec 2 and Spec 1 behavior on hide: worker stays alive, in-flight turns
  continue, pending prompts remain answerable in the extension, transcripts are
  untouched.
- On entering visible, unresolved permission/`AskUserQuestion` prompts, history, and
  messaging become available through the existing web endpoints.
- Document and test `bgsVisible` behavior across worker exit, worker revival, daemon
  restart, and resume.
- Cover parser, injection, interception, state, feedback frames, API filtering,
  non-interference, and re-enable pending visibility with automated tests and record
  real-extension verification.

### Non-goals (Spec 3)

- Any control of the built-in Claude Code `/bg` / background-session system; `/bgs` must
  not invoke it or trigger `session_held_by_background` (FR-10.6).
- Changing wrapper framing or stream-json transport; the daemon already sees and can
  rewrite extension-facing frames.
- Web UI layout/feature work beyond server-side enforcement; pending cards, composer
  UX, history formatting, auth UX, and responsive polish belong to Spec 4.
- Visibility toggling from the web UI/API (decision C7); `/bgs` is controlled from the
  VS Code chat only.
- Persisting session metadata, pending prompts, or `bgsVisible` across daemon restart
  (Spec 5); no new state files.
- Persisting `/bgs` feedback frames into the canonical Claude transcript or web
  history.
- Adding an idle-timeout or changing pending lifetime semantics from Spec 2.

### Anti-goals

- Letting `/bgs` frames reach the model or appear in the transcript/model context.
- Stopping, killing, interrupting, or restarting the worker on `/bgs off`.
- Clearing, denying, or canceling pending prompts on `/bgs off` or `/bgs on`.
- Altering or removing the existing `bg` command descriptor or any other command.
- Exposing hidden session details through API status codes, error messages, lists, or
  history/pending endpoints.
- Treating web-composed text starting with `/bgs` as a visibility command.

## 3. Constraints

Spec 1 and Spec 2 constraints continue to apply: official extension UI only, no
extension bundle patch, wrapper via `claudeCode.claudeProcessWrapper`, local harness +
custom router only, no custom `CLAUDE_CONFIG_DIR`, no secrets or prompt content in logs,
no permanent machine-settings changes. Protocol behavior is validated against CLI /
extension `2.1.358`; unknown future frames must continue to pass through.

The daemon protocol remains NDJSON over the local Unix socket at `PROTOCOL_VERSION = 2`;
Spec 3 adds no new daemon-protocol message types or required fields (session metadata
already reserves `bgsVisible`). The daemon Unix socket is trusted local IPC (mode 0600
under a 0700 state dir), not the web API; visibility enforcement applies to the HTTP
web API/UI.

## 4. Recon: current state, evidence, and gaps

### 4.1 Current implementation

- `src/daemon/session.mjs`:
  - `metadata()` already returns `bgsVisible: false` as a hardcoded placeholder.
  - `handleClientFrame(conn, rawLine)` parses each extension frame, records it in
    `events`, handles `control_response`, `end_session`, and `initialize` tracking, then
    writes everything else to the worker. There is no user-message interception.
  - `handleWorkerLine(rawLine)` records, tracks provider session ids and pending
    requests, and calls `deliverWorkerFrame(raw, frame)` for every worker line. There is
    no outbound frame mutation.
  - `this.initRequestIds` tracks client `initialize` request ids until the worker
    replies; `this.initialized` flips on a successful response. Reinitialize via
    reattach uses the same path.
- `src/daemon/web.mjs`:
  - `GET /api/sessions` lists every session in `daemon.sessions`.
  - `/api/sessions/:id` (`GET` detail/history/pending, `POST messages`, `POST respond`)
    checks only that the session exists; visibility is not consulted.
  - `sessionSummary()` returns id/provider id/cwd/pid/alive/initialized/timestamps/
    pendingCount/title, but not `bgsVisible`.
  - Web-origin messages call `session.handleClientFrame({ id: 'web', socket: null },
    frame)` directly.
- `src/shared/protocol.mjs`: no `/bgs` parsing or command-list helpers.
- `src/daemon/daemon.mjs`: daemon-protocol `list_sessions`/`session_info`/`list_pending`
  return session metadata directly; wrapper does not use them for rendering.
- `web/index.html`: lists sessions from `GET /api/sessions` and polls session detail;
  no visibility UI needed beyond server filtering.

### 4.2 Real-extension verification (2026-12-29 probe)

A temporary probe wrapper (outside the repo, backing up/restoring machine settings;
dotfiles untouched) passed frames through to the real CLI 2.1.358 while:
1. appending a non-builtin descriptor to the initialize response `commands` array:
   `{"name":"bgs","description":"Toggle this session visibility in the bridge web UI",
   "argumentHint":"[on|off]"}`;
2. intercepting `type:"user"` frames whose text was `/bgs`, `/bgs on`,
   `/bgs status`, `/bgs off` and not forwarding them to the worker;
3. emitting synthetic feedback frames modeled on the real CLI's local slash-command
   output.

Observed results:
- The extension recognized the injected `bgs` command: typing `/bgs` produced a
  slash-command user bubble (rounded `/bgs` chip), and the extension sent a normal
  `type:"user"` stream-json frame containing the command text. No special command
  frame type was needed.
- The real CLI's local command `/usage` (captured directly from CLI 2.1.358) emits:
  an `assistant` frame with `message.model:"<synthetic>"`, `parent_tool_use_id:null`,
  `local_command_source:"<local-command-stdout>…</local-command-stdout>"`,
  `local_command_run:{command:"usage",args:""}`, then a `result` frame with
  `subtype:"success"`, `is_error:false`, `num_turns:0`, `local_command:"usage"` and the
  same text. Synthetic frames using this shape (with `local_command_run.command:"bgs"`)
  rendered in the real extension chat as command output:
  `/bgs` user bubble followed by `↳ <text>` with a copy button and timestamp — not as a
  model reply and with no stuck spinner.
- Normal user messages (`hi`) continued to flow to the worker and stream back normally
  while the probe wrapper was active.
- All four commands were intercepted (`/bgs`, `/bgs on`, `/bgs status`, `/bgs off`); the
  worker received none of them.

Follow-up edge-case probes (same temporary wrapper; settings restored to the original
symlink afterwards):

- **First action in a brand-new chat:** sending `/bgs on` before any prior user message
  (and therefore before `system/init`, with an empty provider session id in the
  synthetic frames) rendered the command feedback normally.
- **Mid-turn command:** sending a Bash `sleep` turn and then `/bgs off` while the tool
  was running exposed a problem with the naïve two-frame feedback: the feedback
  rendered correctly and the turn completed, but the `/bgs off` user message stayed as
  a dashed **Queued** bubble because no lifecycle/replay frames resolved it. Direct
  probing of CLI 2.1.358 showed the real sequence for every user frame:
  `command_lifecycle` `queued` → `started` → `user` replay echo (same `uuid` as the
  client frame) → assistant/result where `result` carries `user_message_uuid` and
  `user_message_uuids` → `command_lifecycle` `completed`. Re-running the probe with
  this full synthetic sequence cleared the Queued bubble, kept the `/bgs off` feedback
  inline during the running tool, and the turn still finished with `done`.
- **Slash menu refresh:** injecting `bgs` into the chat's initialize response alone did
  not update the already-running extension's cached command list (the menu lacked
  `bgs`). Emitting a synthetic `system` frame
  `{"type":"system","subtype":"commands_changed","commands":[...full list...]}` after
  the initialize response made the extension patch/re-push its command config and
  `/bgs` appeared in the `/` slash menu.
- Machine settings were restored to the original symlink after the probes; dotfiles
  were untouched.

### 4.3 Gaps relative to Spec 3

1. No `bgs` descriptor injection into initialize responses and no handling for
   reinitialize responses or unexpected command-list shapes.
2. No `/bgs` command parser or user-frame interception; commands would reach the model.
3. `bgsVisible` is a hardcoded placeholder; there is no state/toggle/status logic.
4. No synthetic feedback frame builder or sender-scoped delivery.
5. `web.mjs` does not filter sessions or enforce hidden-session access.
6. No tests for command injection/interception/visibility; no verification record.

## 5. Approaches and decisions

### 5.1 Decision A — where `/bgs` injection, interception, and state live

| Approach | Trade-off |
|---|---|
| A1. Daemon-owned (chosen) | The daemon already owns session metadata, pending storage, reattach/reinitialize, and the web API that must enforce visibility. Wrapper remains a pure stdio↔socket pipe. One source of truth; works across wrapper reconnects; testable with existing daemon/web test harnesses. |
| A2. Wrapper-owned rewrite | Requires the wrapper to keep state synchronized with the daemon for web filtering and pending replay; multiple wrappers/reconnects would disagree; state would be lost on detach. |
| A3. Real CLI slash command / plugin | Would require installing a local command or skill affecting all sessions and the model path; violates "no custom command scope outside bridge" and risks mixing bridge control with CLI/plugin behavior. |

**Decision: A1.** The daemon injects the command descriptor into extension-facing
initialize responses, intercepts `/bgs` user frames on extension-channel connections,
owns `bgsVisible`, and enforces visibility in the web API. The wrapper is unchanged.

### 5.2 Decision B — extension-chat feedback mechanism

| Approach | Trade-off |
|---|---|
| B1. Synthetic CLI local-command frame sequence (chosen) | Verified against real extension/CLI 2.1.358 in §4.2: renders as official slash-command output, no model turn, no worker involvement, no transcript pollution. Requires sending the full CLI local-command lifecycle (`command_lifecycle` queued/started, `user` replay, `assistant` with `local_command_source` / `local_command_run`, `num_turns:0` `result` with `user_message_uuid`, `command_lifecycle` completed) and a `commands_changed` refresh after initialize injection. |
| B2. Synthetic normal assistant message | Renders as Claude's reply in the model path; risks confusing transcript/turn state and `lastReply` tracking; not command-shaped. |
| B3. System/status frame or notice | Not rendered in the extension chat webview (webview ignores `system`/`result` frames); fails FR-10.2's visible feedback requirement. |

**Decision: B1.** Feedback is emitted only to the connection that sent `/bgs`, using the
verified full local-command lifecycle sequence (§6.4). It is not broadcast, not written
to the worker, and not recorded in session events/transcript/history.

### 5.3 Decision C — visibility state and behavior choices

| Decision | Chosen behavior | Rationale |
|---|---|---|
| C1. Default state | Hidden (`bgsVisible: false`) for every new session | FR-10.2; safest privacy default. |
| C2. Commands | `/bgs` toggles; `/bgs on` sets true; `/bgs off` sets false; `/bgs status` reads without changing; invalid args return usage feedback and change nothing | FR-10.2 and FR-10.7; explicit and idempotent. |
| C3. Worker exit | `bgsVisible` is preserved on the session record; pending prompts are still cleared per Spec 2 worker-exit rules | Session metadata is independent of worker liveness; hiding is not tied to the worker. |
| C4. Worker revival in same daemon | Preserve `bgsVisible` (same Session object) | Visibility is per session, not per worker process; allows `/bgs` toggles before a revive to remain meaningful. |
| C5. Daemon restart / resume with `--resume` | New daemon starts with no sessions; resumed session is a new Session => hidden until `/bgs on` again | No new persistence in Spec 3; Spec 5 owns daemon-restart recovery. Documented in verification record. |
| C6. Direct API access to hidden id | `404 {"error":"session not found"}` for list-omitted detail/history/messages/respond; no existence leak | FR-5.7; matches unknown-session response. |
| C7. Change surface | Only VS Code chat `/bgs` commands change visibility; no web/API toggle endpoint | Requirements default assumption; minimal mobile scope; Spec 4 owns UI. |
| C8. Internal daemon protocol | `list_sessions`, `session_info`, `list_pending` remain unfiltered and include real `bgsVisible` metadata | Trusted local socket IPC used by extension-side tooling/tests; only the HTTP web API/UI is the user-facing exposure boundary. |
| C9. Web-origin message text | Web `POST messages` content (even if it looks like `/bgs …`) is sent to the worker as a normal user turn | `/bgs` is an extension-chat bridge command only; Spec 4 web composer sends ordinary messages. |
| C10. Synthetic feedback persistence | Not recorded in `session.events`, transcript, or web history; only a daemon log line with ids/action/state | Keeps canonical history consistent with Claude transcripts; avoids `/bgs` appearing as model context. |
| C11. Invalid `/bgs` args | Any extension user frame matching `/bgs` with unknown extra tokens (`/bgs foo`, `/bgs on now`) is intercepted: usage feedback, no state change, not forwarded | Prevents accidental model calls for a reserved bridge command. |

### 5.4 Designer calls adopted

1. **Command grammar is exact and lowercase:** trimmed text `^/bgs(?:\s+on|\s+off|\s+status)?$`
   maps to the four commands; `^/bgs(?:\s+(.*))?$` with any other args maps to invalid
   usage. `/bgsomething` does not match and is forwarded as a normal message. Leading/
   trailing whitespace and extra whitespace between `/bgs` and the subcommand are
   tolerated.
2. **Interception scope:** only frames received on an extension-channel connection
   (daemon connection with a live socket, i.e. wrapper connections) are intercepted.
   Web-origin synthetic frames (`socket: null`) and daemon-protocol control frames are
   unaffected.
3. **Descriptor shape:** `{name:"bgs", description:"Toggle this session's visibility in
   the bridge web UI", argumentHint:"[on|off|status]"}`; non-builtin (no `builtin:true`)
   so the webview treats it as a custom slash command (verified in §4.2).
4. **No injection if already present:** if the worker's `commands` already contains an
   entry whose `name` or `aliases` includes `bgs`, leave the list unchanged. If
   `commands` is missing or not an array, leave the frame unchanged and log the skip;
   never crash or invent a command list. Other commands (including `bg`) are untouched.
5. **Feedback is sent only to the sender connection** (first `assistant`, then
   `result`), so multiple attached extension windows do not duplicate command output;
   visibility state still changes globally for the session.
6. **`updatedAt` changes only when `bgsVisible` actually changes** (toggle, or
   `on`/`off` when the value differs). `/bgs status`, invalid/usage, and idempotent
   `on`/`off` do not change state or `updatedAt`.
7. **No new daemon protocol messages/version bump.** `bgsVisible` is already in the
   metadata shape; web uses direct daemon session objects.
8. **Feedback text is stable and testable:**
   - visible: `bgs: on — visible in the web UI`
   - hidden: `bgs: off — hidden from the web UI`
   - invalid: `bgs: usage: /bgs [on|off|status] (currently on|off)`
   `local_command_run.args` is the trimmed subcommand text typed (`""`, `"on"`,
   `"off"`, `"status"`, or the invalid args text).
9. **Feedback mirrors the full CLI local-command lifecycle, not just two frames:**
   for the intercepted user frame, emit `command_lifecycle` `queued`, `started`,
   `user` replay echo, synthetic `assistant`, synthetic `result` (with
   `user_message_uuid`/`user_message_uuids`), then `command_lifecycle` `completed`,
   all to the sender connection (§6.4). This is required so mid-turn commands do not
   leave a stuck Queued user bubble.
10. **Initialize injection also emits `commands_changed`:** after delivering an
    initialize response whose `commands` array is valid (changed or already containing
    `bgs`), send a synthetic `system` `commands_changed` frame with the full command
    list after a short delay (≈100 ms) so the extension refreshes its cached slash
    command list. This makes `/bgs` appear in the `/` menu even when the extension's
    config cache was loaded before the bridge was active.
11. **Command identity uses the client user frame's `uuid`:** `command_lifecycle`
    `command_uuid`, the replayed user frame `uuid`, and the result's
    `user_message_uuid`/`user_message_uuids` use `frame.uuid` when it is a non-empty
    string; otherwise a generated UUID is used for the synthetic sequence (test/client
    frames may omit it).

## 6. Detailed design

### 6.1 Shared `/bgs` helpers (`src/shared/bgs.mjs`)

Pure helpers used by daemon and tests:

- `BGS_COMMAND_DESCRIPTOR` constant (name/description/argumentHint as §5.4).
- `parseBgsCommand(frame)` → `null` or
  `{ kind: 'toggle'|'on'|'off'|'status'|'invalid', args: string }`:
  - requires `frame.type === 'user'`, `frame.parent_tool_use_id == null`,
    `frame.message?.role === 'user'`;
  - extracts text only from `message.content` when it is a string or an array whose
    blocks are all text blocks (joining text blocks with `\n`); any non-text block makes
    the frame a normal message (`null`);
  - trims text; non-matching prefix returns `null`; matching `/bgs` grammar returns the
    kind and trimmed args text.
- `injectBgsCommand(frame)` → `{ changed: boolean, reason?: string }` mutates an
  initialize `control_response` success frame in place (only its
  `response.response.commands` array):
  - if payload/commands shape is not an object/array → unchanged, reason `shape`;
  - if an entry with name/alias `bgs` exists → unchanged, reason `present`;
  - otherwise push descriptor → changed.
- `bgsFeedbackText(kind, visible)` returns the stable strings above.
- `buildBgsFeedbackFrames({ sessionId, kind, args, visible })` returns the two synthetic
  frame objects (`assistant`, `result`) as specified in §6.4.

### 6.2 Initialize command-list injection

In `Session.handleWorkerLine`:
- The existing initialize tracking is used as the gate: when a worker
  `control_response` has a string `response.request_id` that is in
  `this.initRequestIds` (before deletion) and `response.subtype === 'success'`, call
  `injectBgsCommand(frame)`.
- If changed, serialize the modified frame and deliver that line to clients instead of
  the original worker line. The original worker raw line is still recorded in
  `session.events` (or the event record keeps the worker-original frame) so event logs
  reflect worker output; delivery-line mutation is what the extension sees.
- After delivering an initialize success response with a valid `commands` array
  (whether `bgs` was appended or was already present), schedule a synthetic
  `{type:"system", subtype:"commands_changed", commands:<full array>,
  session_id: this.providerSessionId || ""}` frame to attached extension clients
  ≈100 ms later (timer unref'd; skip if no clients; never recorded as a worker event)
  so the extension refreshes its cached slash command list. Do not emit it when the
  command-list shape was invalid (`reason=shape`).
- Injection applies to every successful initialize response, including reinitialize on
  the same live worker after extension reattach; `initRequestIds` already tracks each
  request from `handleClientFrame`.
- No injection for non-initialize control responses (e.g. get_settings) even if they
  contain a `commands` field.
- Worker frame shape changes are tolerated: wrong payload/commands types are left
  untouched and logged (`bgs_command_inject_skipped reason=shape`); existing `bgs`
  entries are left untouched (`reason=present`); no duplicate is added.
- The built-in `bg` descriptor (when present in some CLI version) is never modified or
  removed; we only append a distinct `bgs` entry.

### 6.3 State, commands, and interception

`Session` gains `this.bgsVisible = false` and returns it from `metadata()`.

In `Session.handleClientFrame(conn, rawLine)` (before `recordEvent` and before
forwarding):
- Parse-and-forward behavior for non-JSON/malformed lines is unchanged.
- If `conn` is an extension-channel connection (has a live socket) and
  `parseBgsCommand(frame)` is non-null:
  - `toggle`: flip `bgsVisible`; `on`: set true; `off`: set false; `status`: no change;
    `invalid`: no state change.
  - For valid state-changing commands update `this.updatedAt = Date.now()`.
  - Log `bgs_command session=<id> client=<connId> action=<toggle|on|off|status|invalid>
    visible=<bool>` (no prompt content).
  - Send the full synthetic lifecycle sequence to `conn` only (see §6.4).
  - Return without recording the frame in `session.events` and without writing to the
    worker.
- All other client frames follow the existing Spec 2 path unchanged.

Behavior properties:
- Toggle/on/off are idempotent as specified; repeated enter/exit works.
- Hide (`off`) only flips the boolean; it never touches worker process, pending map,
  event log, transcript, client attachments, or in-flight frames.
- Enter (`on`) only flips the boolean; unresolved pending prompts immediately appear to
  web polling because the web API reads the existing Spec 2 canonical store; history and
  messaging become available; no new push mechanism.
- Worker exit (`finishWorker`) leaves `bgsVisible` unchanged; `reviveWithResume` uses the
  same Session object so state persists within the daemon. Daemon restart creates new
  Session objects (default hidden); no persistence is added.
- `/bgs` works before the session has a provider session id (e.g. first action in a new
  chat): feedback frames use `session_id: this.providerSessionId || ''`; state handling
  does not depend on provider id.

### 6.4 Synthetic feedback frame sequence

For each intercepted `/bgs` command, emit the following six frames in order to the
sender connection only. `cid` is the client user frame's `uuid` when non-empty,
otherwise a generated UUID; `session` is `this.providerSessionId || ""`.

1. **`command_lifecycle` queued**
```json
{ "type": "command_lifecycle", "command_uuid": "<cid>", "state": "queued",
  "uuid": "<uuid>", "session_id": "<session>", "written_at": "<ISO>" }
```
2. **`command_lifecycle` started** — same shape with `"state": "started"` and a fresh
   `uuid`.
3. **`user` replay echo** — echoes the client's message with matching `uuid` and
   `isReplay:true`:
```json
{ "type": "user", "message": { "role": "user", "content": [{ "type": "text", "text": "/bgs off" }] },
  "session_id": "<session>", "parent_tool_use_id": null, "uuid": "<cid>",
  "timestamp": "<ISO>", "isReplay": true }
```
4. **`assistant`** (local-command output frame):
```json
{
  "type": "assistant",
  "message": {
    "id": "<uuid>", "type": "message", "role": "assistant", "model": "<synthetic>",
    "content": [{ "type": "text", "text": "<feedback text>" }],
    "stop_reason": "end_turn", "stop_sequence": null,
    "usage": { "input_tokens": 0, "output_tokens": 0 }
  },
  "parent_tool_use_id": null,
  "local_command_source": "<local-command-stdout><feedback text></local-command-stdout>",
  "session_id": "<session>", "uuid": "<uuid>", "timestamp": "<ISO>",
  "local_command_run": { "command": "bgs", "args": "<args text>" }
}
```
5. **`result`**
```json
{
  "type": "result", "subtype": "success", "is_error": false, "num_turns": 0,
  "duration_ms": 0, "duration_api_ms": 0, "result": "<feedback text>",
  "session_id": "<session>", "local_command": "bgs", "uuid": "<uuid>",
  "user_message_uuid": "<cid>", "user_message_uuids": ["<cid>"],
  "usage": { "input_tokens": 0, "output_tokens": 0 }
}
```
6. **`command_lifecycle` completed** — same shape as step 1 with
   `"state": "completed"` and a fresh `uuid`.

- Fresh UUIDs are generated per frame where shown; `written_at`/`timestamp` use the
  current ISO time.
- The sequence mirrors the real CLI frames captured in §4.2. Sending only the
  `assistant` + `result` pair caused the mid-turn `/bgs` user message to remain in a
  "Queued" bubble; the full sequence (including `command_lifecycle`, the `user` replay
  echo, and `user_message_uuid` on the result) resolves the user message normally both
  when idle and while a turn is active.
- Feedback does not trigger `recordEvent`, pending tracking, `initRequestIds` cleanup,
  or `deliverWorkerFrame`; every frame is written directly to the requesting connection.
- Invalid args still return the same six-frame sequence with usage feedback text and
  `local_command_run.args` set to the trimmed invalid args text; the replayed user
  message echoes the original invalid command text.
- No synthetic feedback frames are valid for the web-origin path, since web frames are
  not intercepted (C9).

### 6.5 Web API enforcement (`src/daemon/web.mjs`)

- `GET /api/sessions`: return only sessions with `session.bgsVisible === true`, sorted
  as today. `sessionSummary` adds `bgsVisible: session.bgsVisible` (visible entries are
  always `true`; harmless additive field for Spec 4/future).
- All `/api/sessions/:id` routes (`GET` detail incl. pending/history, `POST messages`,
  `POST respond`): after resolving the session, require `session && session.bgsVisible`;
  otherwise respond `404 {"error":"session not found"}` before reading body, pending
  state, history, or touching the worker. Method-specific 405 behavior for visible
  sessions remains as today.
- Hidden-session enforcement happens before prompt-answerability checks and before
  message delivery, so a hidden session cannot be read, messaged, or prompt-answered
  even with a valid token and known id.
- No change to auth token handling; no web toggle endpoint.
- Pending replay on entering visible: `GET /api/sessions/:id` returns
  `session.listWebAnswerablePending().map(serializePendingPrompt)` as today; because
  pending records persist while the worker is alive (Spec 2), toggling `/bgs on`
  makes unresolved prompts appear on the next poll. Toggling off hides the session and
  its pending prompts from the API without modifying them; toggling on again returns
  them again (FR-4.4 / FR-10.5).
- `POST messages` continues to call `session.handleClientFrame({id:'web', socket:null},
  frame)`; per C9/§5.4 it is not intercepted even if the text resembles `/bgs`.
- `web/index.html` is expected unchanged; if an already-open UI session disappears after
  `/bgs off`, its next poll receives 404 and the existing error handling applies
  (Spec 4 may polish this).

### 6.6 Daemon protocol and metadata

- `metadata().bgsVisible` reflects real state (not hardcoded); included in
  `attach_ok.session`, `list_sessions`, and `session_info`.
- `list_sessions`/`session_info`/`list_pending` remain unfiltered (C8) and are
  documented as trusted local IPC, not the web exposure boundary.
- No new protocol message types; `PROTOCOL_VERSION` stays `2`.

### 6.7 Logging and security

- Add only non-sensitive log lines: `bgs_command` (session/client/action/resulting
  visibility) and `bgs_command_inject_skipped` (reason shape/present). Never log raw
  prompts or feedback payloads beyond fixed command text/state.
- Feedback frames contain only fixed text derived from command/state (no user secrets).
- Hidden session API responses are identical to unknown-session responses; no timing
  or listing leak intentionally added.
- No secrets, tokens, or temporary machine settings are committed or left behind.

## 7. Scope by file

- `src/shared/bgs.mjs` (new) — descriptor constant, command parser/extractor, initialize
  injector, feedback text builder, synthetic feedback lifecycle/frame builder,
  `commands_changed` frame builder.
- `src/daemon/session.mjs` — `bgsVisible` state and metadata; intercept `/bgs` frames
  in `handleClientFrame`; inject into initialize responses and schedule
  `commands_changed` in `handleWorkerLine`; sender-scoped synthetic lifecycle send;
  logging; preserve state across worker exit/revive.
- `src/daemon/web.mjs` — filter session list to visible; return 404 for hidden session
  routes; include `bgsVisible` in summary.
- `src/shared/protocol.mjs`, `src/daemon/daemon.mjs`, `src/wrapper/bridge.mjs`,
  `bin/csb-wrapper.sh` — expected unchanged.
- `web/index.html` — expected unchanged (server-side filtering; Spec 4 polish).
- Tests: `test/bgs.test.mjs` (new unit tests for shared helpers),
  `test/daemon-bridge.test.mjs` (injection, interception, state, feedback,
  revive/restart behavior), `test/web-api.test.mjs` (list filtering, 404 enforcement,
  hide-only non-interference, re-enable pending replay, hidden respond/message denial),
  `test/fixtures/fake-worker-cli.mjs` (configurable initialize commands and recording
  for command tests).
- `docs/verification/spec3-bgs-visibility.md` (new) — automated + real-extension
  verification record (include probe evidence and manual click-through steps).
- `docs/roadmap.md` — tick Spec 3 checkboxes/status only after completion; update
  `docs/requirements/requirements.md` open-question decisions if needed after implementation.

## 8. Test plan

Automated (`node --test test/*.test.mjs`; `npm test` also runs spike tests):

1. **Command parser:** `/bgs`, `/bgs on`, `/bgs off`, `/bgs status` with surrounding/
   internal whitespace; invalid `/bgs foo`, `/bgs on now`; non-matches `/bgsomething`,
   normal text, tool_result user frames, nested parent_tool_use_id frames, content with
   non-text attachments; returns null for non-matches and correct kind/args for matches.
2. **Initialize injection:** worker initialize success response gets one non-builtin
   `bgs` descriptor appended; existing commands (incl. `bg` and builtin flags) unchanged;
   existing `bgs` by name or alias not duplicated; non-array/missing `commands` leaves
   frame unchanged and emits no `commands_changed`; reinitialize response also injected
   and refreshed; non-initialize control response with commands field untouched;
   malformed/unknown frames still pass through. After a valid injected/already-present
   initialize response, a `system` `commands_changed` frame with the full command list
   (bgs once) is sent to attached clients and is not recorded as a worker event.
3. **Interception and feedback:** each valid command is not written to the worker, not
   recorded as an event, and produces the ordered six-frame synthetic sequence
   (`command_lifecycle` queued, started; `user` replay with matching uuid;
   `assistant` with `<synthetic>`/`local_command_source`/`local_command_run`; `result`
   with `num_turns:0`, `local_command:"bgs"`, `user_message_uuid`/`user_message_uuids`;
   `command_lifecycle` completed) to the sender only, with stable feedback text; client
   frame without `uuid` falls back to generated cid; invalid args produce the usage
   sequence without state change/forward; a second attached client gets no feedback
   frames; web-origin `/bgs` text is forwarded to the worker as a normal message.
4. **Visibility state:** default `false` in metadata; `/bgs` toggles true/false; `/bgs
   on`/`off` idempotent; `/bgs status` reports correct state without changing it or
   `updatedAt`; repeated cycles work; state persists across worker exit and revive within
   the same daemon; new daemon/resumed session starts hidden (no persistence).
5. **Web API filtering/enforcement:** hidden session absent from `GET /api/sessions`;
   `GET /api/sessions/:id`, `POST messages`, `POST respond` all return 404 for hidden
   ids (same body as unknown); after `/bgs on` list shows it and detail/history/pending
   work; after `/bgs off` back to 404 while session/worker/pending continue; messages
   and prompt responses succeed only when visible.
6. **Hide-only non-interference / re-enable pending replay:** create an active
   permission/`AskUserQuestion` prompt while visible; toggle `/bgs off`: pending remains
   in daemon, extension can still answer it, worker continues emitting turn frames, no
   transcript changes, API returns 404; toggle `/bgs on` again before prompt resolution:
   detail returns the same pending prompt and web can answer it; after resolution it
   disappears. Also test turning visible while a prompt created while hidden exists
   (prompt appears immediately on detail).
7. **History/message integration:** visible session history/message endpoints behave as
   before; hidden session cannot reach them; synthetic feedback frames do not appear in
   `getSessionHistory` events fallback or transcript.
8. **Protocol robustness:** unknown/extra frames, malformed command frames, and shape
   changes in initialize commands continue without crashing or corrupting streams;
   `PROTOCOL_VERSION` remains 2.
9. **Log hygiene:** `bgs_command` log lines contain ids/action/state only; no prompt text
   or tokens.

Manual real-extension verification (recorded in
`docs/verification/spec3-bgs-visibility.md`, using the handoff backup/restore procedure;
never leave temporary machine settings):

- `/bgs` appears in the `/` slash-command menu and does not displace `/bg` or other
  commands (including on an already-running extension whose config cache predates the
  bridge wrapper, via `commands_changed` refresh).
- `/bgs status` initially reports hidden; `/bgs on` as the first action in a brand-new
  chat shows visible feedback (empty provider session id); session appears in web
  UI/API; pending prompt, history, and message composer work from web.
- `/bgs off` hides from web UI/API while the worker continues an in-flight turn, pending
  prompts remain answerable in the extension, and transcript/extension conversation are
  untouched. Mid-turn `/bgs off` shows feedback immediately, does not leave a Queued
  user-message bubble, and the turn still completes normally.
- `/bgs on` again restores web visibility and replays an unresolved pending prompt.
- Repeated toggle cycles; `/bgs` toggle and explicit on/off/status feedback render as
  command output in the VS Code chat.
- Restore machine settings symlink and verify dotfiles unchanged.

## 9. Acceptance mapping

- FR-10.1 / FR-9.4: `bgs` injected into initialize `commands` without duplicating or
  shadowing existing commands (incl. `/bg`), shape-change tolerant; `/bgs` frames
  intercepted before worker/model.
- FR-10.2 / FR-10.7: per-session default hidden; toggle/on/off/status; clear chat
  feedback; status reports without change.
- FR-10.3 / FR-4.4 / AC-9: on makes session visible, readable, answerable, messagable;
  unresolved pending prompts appear via existing Spec 2 store.
- FR-10.4 / FR-10.5: off hides only; worker/turn/pending/transcript untouched; repeated
  toggles and re-enable pending replay verified.
- FR-10.6: `/bgs` does not touch built-in `/bg`/background system or trigger
  `session_held_by_background`.
- FR-5.7: hidden sessions absent from web list and all direct session API routes return
  404; fake-worker evidence shows no worker/stdin interaction.
- FR-2.4: `bgsVisible` exposed in session metadata (daemon protocol and web summary).
- AC-4/AC-5: visible session web prompt answering and messaging continue to work.
- NFR-1 / NFR-6 / NFR-7: tests cover reconnect-adjacent visibility behavior, module
  boundaries (`src/shared/bgs.mjs`), secret-free logs; verification record documented.

## 10. What is left to the builder

- Internal helper names/signatures beyond the exported behavior in §6.1.
- Exact log wording and skip reason strings (keep non-sensitive).
- Whether feedback/command-lifecycle builders share UUID/timestamp generation or accept
  injected clock/uuid for deterministic tests (deterministic tests should pattern-match
  random fields).
- Exact scheduler used for the delayed `commands_changed` refresh (timer delay around
  100 ms, unref'd) and how tests wait for it deterministically.
- Test fixture trigger/command-config shape for fake worker initialize commands and
  recording.
- Formatting of the verification record and exact manual probe steps.
- Whether to expose `bgsVisible` in web `sessionSummary` (recommended above) and exact
  field placement; no web UI markup changes expected.

## 11. Explicitly deferred

- Persisting `bgsVisible` or sessions across daemon restart and reboot recovery (Spec 5).
- Web UI/UX changes: visibility badges, selected-session 404 handling/polish, login/auth
  UX, history formatting, composer polish, pending cards refinement (Spec 4).
- Changing visibility through web UI/API (C7; not in requirements MVP).
- Extending `/bgs` with other subcommands or per-client visibility controls.
- Any integration with the built-in Claude Code `/bg`/background-agent system.


## 12. Post-approval verification addendum (2026-12-29)

Real-extension manual verification (recorded in
[spec3-bgs-visibility.md](../../verification/spec3-bgs-visibility.md)) confirmed the
designed behavior and surfaced four integration details fixed without changing Spec 3
scope:

- Extension-injected IDE context blocks (`<ide_opened_file>`, `<ide_selection>`,
  `<ide_diagnostics>`) are ignored before command parsing so a first chat message that
  carries a context chip plus `/bgs …` is still intercepted.
- The extension can emit a queued slash-command form with a trailing slash
  (`/bgs/ on`) after a busy/pending-prompt turn; the command grammar tolerates an
  optional `/` immediately after `bgs` and still rejects `/bgsomething` and
  `/bgs/foo`.
- `web/index.html` starts its polling interval at page startup regardless of whether
  the token came from localStorage or the login form.
- A detail 404 for a session hidden by `/bgs off` clears the stale detail and returns
  to the session list instead of repeatedly flashing an error banner.

Broader web styling/prompt-card polish remains deferred to Spec 4 as stated in §11.
