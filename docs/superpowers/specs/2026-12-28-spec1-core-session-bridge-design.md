# Spec 1 — Core Session Bridge Design

Date: 2026-12-28
Status: **draft — pending user approval** (not yet approved for implementation)
Requirements: FR-1, FR-2, FR-3, FR-9.1–FR-9.3; NFR-1, NFR-5, parts of NFR-6/NFR-7
Evidence: `spike/spike-capture-evidence.md`, `spike/spike-capture-protocol.md`,
`spike/research-findings.md`

## Intent

Make the wrapper + daemon path stable enough that the official VS Code extension can
open a chat, keep its remote Claude Code worker alive across extension/wrapper
disconnects, and reattach to the same live worker on `--resume <provider-session-id>`
with context and unresolved control requests intact.

The prototype already proves the path with fake and real CLI harnesses. This phase
hardens it and fixes the contract later phases consume.

## Goals

- Preserve the existing direnv wrapper behavior and `<real-binary> <args...>` /
  flag-fallback launch semantics.
- One canonical CLI worker per daemon session, owned by the daemon independent of any
  client connection; multiple concurrent sessions and workspaces.
- Capture the provider session id from both `system/init` and the `initialize`
  control response (`response.response.session_state.session_id`).
- Expose session metadata to Unix-socket clients (`attach_ok.session` and
  `list_sessions`), including ids, cwd, pid/alive status, pending request summaries,
  and the `bgsVisible` placeholder (always `false` until Spec 3).
- Define and implement worker exit/revival behavior and daemon single-instance startup.
- Reattach to a live session without a second worker or `session_held_by_background`;
  forward the new `initialize` and replay unresolved pending requests only after that
  client's initialize response.
- Robust streaming: unknown/extra frames pass through; malformed client frames are
  dropped and logged; malformed worker lines do not corrupt later frames; chunk/partial
  NDJSON lines are reassembled.

## Non-goals

- Final prompt state machine, validation/cancel semantics, or API serialization shape
  (Spec 2). Spec 1 only keeps existing pending map/replay working and defines the
  reattach replay ordering.
- `/bgs` command injection/interception, visibility toggling, or API filtering
  (Spec 3).
- Web UI/API scope, auth hardening, or history pagination (Spec 4/5).
- Daemon restart recovery, systemd deployment, log rotation, or version-support policy
  (Spec 5).
- Real-extension webview click-through is still a manual verification gate
  (`spike/handoff.md`); automated tests use the fake worker.

## Constraints

- No extension bundle patches; integration remains `claudeCode.claudeProcessWrapper`.
- No Anthropic account/service dependency; worker env comes from the adding wrapper
  (after direnv loading) and is passed to the CLI unchanged.
- Never log or include session env in metadata; no secrets in logs/captures/repo.
- Existing transcripts remain under `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`.
- Do not commit to `main` unless instructed.

## Approaches considered

1. **Harden the existing prototype in place (chosen).** The prototype already passes
   fake/real CLI proof tests and matches the captured protocol. Fix lifecycle,
   protocol-contract, and robustness gaps; keep module boundaries.
2. Rewrite around the Agent SDK / custom process supervisor. Rejected: larger risk,
   extra dependency, loses direct captured stream-json parity; prototype works.
3. Delegate sessions to built-in `claude --bg` background daemon. Rejected by
   requirements: `/bg` is TUI-only and the ownership model cannot attach to the
   extension.

### Daemon startup mode

- **Chosen:** wrapper auto-spawns the daemon detached when the socket is absent or
  refuses connections; an explicit user service is also supported and simply owns the
  same socket. Single-instance is enforced by binding the socket: if listen reports
  `EADDRINUSE`, probe connect — live daemon means fail with `daemon already running`;
  failed connect means stale socket, unlink and retry. This removes the two-daemon
  race from blind unlink-and-bind.
- Explicit-service-only was rejected because the extension must work out of the box;
  per-wrapper daemon was rejected because the worker would die with the wrapper.

### Worker exit / absent worker recovery policy

- Session registry key is the daemon session id; provider session ids map to it via
  `byProviderSession`.
- On `--resume <id>` (or `--session-id <id>`):
  - live known session → attach, never spawn a second worker;
  - known session with dead worker → revive it with `--resume <provider-id>`, reusing
    the stored original args, cwd, and env; pending requests from the dead worker are
    canceled/lost and `initialized` resets;
  - unknown id → create a session with `providerSessionId = id` and spawn the worker
    with the incoming extension args (which include `--resume <id>`), letting the CLI
    restore the transcript; CLI failure/exit is surfaced to the wrapper.
- No error-only resume mode is needed: revive is attempted whenever a provider id is
  known. If spawn fails, the worker emits an error/exit frame and the wrapper exits
  non-zero.
- Worker exit clears `alive`, cancels active pending requests, broadcasts
  `worker_exit`, and keeps the session metadata (with `alive: false`) for revival.
- Explicit daemon shutdown still stops workers; crash/restart recovery remains Spec 5.

## Wrapper decisions

- `bin/csb-wrapper.sh` keeps sourcing `${CSB_DIRENV_LOAD:-$HOME/.claude/direnv-load.sh}`
  before resolving node/binary, and keeps `$1` executable-file check with fallback to
  `claude` on `PATH`; all remaining args pass through.
- The wrapper snapshots its post-direnv environment into the daemon `attach` message.
  The daemon stores it per session and reuses it on worker revival; after a daemon
  restart a new attach supplies fresh env from the new wrapper.

## Daemon wire protocol contract (NDJSON over Unix socket, mode 0600)

Client → daemon:

- `{type:"attach", protocol, realBinary, args, cwd, env}` — exactly one per connection.
- `{type:"client_frame", frame:"<raw stream-json line>"}` — only after attach.
- `{type:"detach"}` — detach and close.
- `{type:"ping"}` — reply `{type:"pong"}`.
- `{type:"list_sessions"}` — allowed attached or not; reply `{type:"sessions", sessions:[SessionMetadata...]}`.

Daemon → client:

- `{type:"attach_ok", sessionId, providerSessionId, protocol, session: SessionMetadata}`
- `{type:"frame", frame:"<raw stream-json line>"}`
- `{type:"stderr", data}`
- `{type:"worker_exit", code, signal}`
- `{type:"error", message}`
- `{type:"sessions", sessions}`
- `{type:"pong"}`

`SessionMetadata`:

```json
{
  "id": "daemon-session-uuid",
  "providerSessionId": "provider-uuid-or-null",
  "cwd": "/abs/path",
  "pid": 12345,
  "alive": true,
  "initialized": true,
  "attachedClients": 1,
  "pendingRequests": [
    { "requestId": "...", "subtype": "can_use_tool", "toolName": "Write", "createdAt": 0 }
  ],
  "pendingCount": 1,
  "bgsVisible": false,
  "createdAt": 0,
  "updatedAt": 0
}
```

`bgsVisible` is a placeholder defaulting to `false`; Spec 3 owns toggling/persistence.
Spec 2 may extend pending-request details but preserves these fields.

## Reattach and replay ordering

- A client attaching to a session receives `attach_ok` immediately.
- Unresolved pending control requests are replayed to a newly attached client only after
  the worker's successful `control_response` for that client's `initialize` request
  (`request_id` tracked per client). This avoids delivering `can_use_tool` before the
  extension SDK handshake completes.
- New pending requests after initialization are broadcast as today.
- A second `initialize` on a live worker is forwarded unchanged (captured CLI supports
  reinitialize without dropping context).

## Protocol robustness

- Worker stdout is buffered and split on `\n`; trailing `\r` is ignored for parsing.
  Non-JSON worker lines are recorded and forwarded raw to attached clients without
  crashing or dropping later frames.
- Client frames that are not JSON objects are logged and dropped, not forwarded to the
  worker; unknown JSON frame types are forwarded unchanged.
- Daemon socket messages that are invalid JSON / non-object / wrong types produce an
  `{type:"error"}` message without crashing the daemon.
- Worker lifecycle callbacks are bound to the specific child process; stale `close`
  events from a replaced worker cannot mark a new worker dead.

## Testing

Automated (`node --test test/*.test.mjs`):

- daemon singleton: second daemon on same socket fails clearly; stale socket is
  replaced; existing daemon keeps serving;
- wrapper: direnv sourcing, executable `$1` passthrough, flag fallback to `claude` on
  `PATH`, arg fidelity;
- metadata/wire: `list_sessions` and `attach_ok.session`, `bgsVisible: false`, provider
  session id captured from initialize response before first user turn, concurrent
  sessions in different cwds;
- worker lifecycle: revive after death with `--resume`, unknown resume id creates
  resumed worker, stale close guard, pending canceled on exit, wrapper exit code;
- reattach: live session reuses worker, reinitialize forwarded, pending replayed after
  initialize response;
- robustness: unknown worker frame passthrough, malformed worker line followed by valid
  frames, split chunks, malformed/unknown client frames, stream stays usable.

Manual: real-extension new chat, disconnect/reload, and resume steps remain in
`spike/handoff.md`; mark complete only after user click-through.
