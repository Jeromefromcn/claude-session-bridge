# Spec 1 — Core session bridge: Design

- Status: **approved (2026-12-28)**
- Date: 2026-12-28
- Branch: `spec1-core-session-bridge`
- Covers: FR-1, FR-2, FR-3, FR-9.1–FR-9.3; NFR-1, NFR-5, parts of NFR-6/NFR-7
- Source of truth: [requirements.md](../../requirements/requirements.md), [roadmap.md](../../roadmap.md)
- Evidence: [spike-capture-protocol.md](../../../spike/spike-capture-protocol.md),
  [spike-capture-evidence.md](../../../spike/spike-capture-evidence.md),
  [research-findings.md](../../../spike/research-findings.md),
  [handoff.md](../../../spike/handoff.md)

## 1. Intent

Deliver the stable wrapper + daemon path that keeps the official VS Code extension
chat working, owns one canonical Claude Code CLI worker per session on the remote
host, survives laptop sleep / extension disconnects, and reattaches the extension to
the same live worker with context and pending state intact.

A working prototype already exists in `bin/`, `src/daemon/`, `src/wrapper/`,
`src/shared/`, and `test/` (16 tests passing). This spec promotes it to a formal,
hardened Spec 1 deliverable: fix the identified gaps, define the wire/metadata
contract consumed by Spec 2–5, document the recovery policy, and verify against the
real extension.

## 2. Goals and non-goals

### Goals

- Wrapper preserves the existing direnv behavior and binary/argv fallback semantics,
  invoked as `wrapper <real-claude-binary> <args...>`.
- One daemon instance owns all sessions; one canonical CLI worker per session,
  independent of extension/client connections.
- New session works through extension-shaped stream-json (initialize handshake,
  provider session id capture, user turns, streaming assistant/tool/hook frames).
- Extension wrapper/host disconnect or laptop sleep does not stop the worker or an
  in-flight turn; the turn completes and is recorded.
- Reattaching with `--resume <provider-session-id>` attaches to the live daemon
  session (no second worker, no `session_held_by_background`) and replays unresolved
  pending prompts to the reattached client in a protocol-safe order.
- Dead/absent worker recovery policy is defined and implemented.
- Session metadata and wire protocol contract needed by later phases is fixed.
- Protocol handling tolerates unknown frames and malformed NDJSON without crashing
  or corrupting streams.

### Non-goals (Spec 1)

- Full Spec 2 prompt state machine (only the existing store/replay/first-valid-wins
  behavior is kept; no new prompt semantics).
- `/bgs` command injection/interception and visibility behavior (Spec 3); Spec 1
  only reserves `bgsVisible: false` in session metadata.
- Mobile web UI/API scope tightening, history format decisions, token UX (Spec 4).
- User-service unit files, restart/reboot persistence of metadata/pending/visibility,
  version support policy, full acceptance checklist (Spec 5).
- Persisting pending control requests or session registry across daemon restart
  (documented loss, accepted in NFR-1).
- Session delete/stop controls, model/provider configuration, rich mobile features.

### Anti-goals

- Replacing or patching the official extension UI.
- Any Anthropic account/service dependency.
- Introducing an idle timeout that kills workers or pending prompts.
- Spawning a competing CLI when a live daemon session exists.

## 3. Constraints

- Official extension UI only; no extension bundle patch.
- Integration via `claudeCode.claudeProcessWrapper` and extension-compatible
  stream-json.
- Wrapper preserves `~/.claude/direnv-load.sh` sourcing and the fallback `claude` on
  `PATH` when `$1` is not an executable file (matches existing
  `~/.claude/claude-direnv-wrapper.sh`).
- Local Claude Code harness only; router via `ANTHROPIC_BASE_URL` /
  `ANTHROPIC_AUTH_TOKEN`; nonessential traffic disabled; no custom
  `CLAUDE_CONFIG_DIR`; transcripts stay under
  `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`.
- No secrets in repo/logs; machine settings symlink is backed up and restored;
  dotfiles untouched.
- Protocol behavior validated against CLI/extension `2.1.358` captures. Unknown
  future frames pass through without breaking.

## 4. Approaches and decisions

### 4.1 Daemon startup and single-instance ownership

| Approach | Trade-off |
|---|---|
| A. Wrapper auto-spawn only | Zero setup, but no way to run as a managed service; races between wrappers can start multiple daemons unless guarded. |
| B. Explicit user service only | Predictable, but VS Code does nothing until the user starts the daemon; breaks "just open a chat". |
| C. Hybrid: wrapper auto-spawns by default, daemon also runnable manually/systemd, single-instance enforced | Zero setup for the normal path and service-ready for Spec 5. Requires a race-safe single-instance guard (chosen). |

**Decision:** C.

- The wrapper attaches to `CSB_SOCKET` / default socket. On `ENOENT`/`ECONNREFUSED`
  with `CSB_DAEMON_AUTOSTART !== '0'`, it spawns the daemon detached with stdout/stderr
  to `<state-dir>/daemon.log` and retries connect until a deadline (existing 5 s
  behavior; keep 5–10 s).
- Single-instance guard in the daemon, race-safe:
  1. Probe the socket: if a connect succeeds, another daemon is live — exit cleanly
     with an "already running" log line; do not unlink or rebind.
  2. Acquire `<socketPath>.lock` via `O_EXCL` containing the pid. If it exists:
     probe the recorded pid and the socket. If live, exit cleanly; if stale, remove
     the stale lock (verify pid is dead first) and retry acquisition.
  3. Only after holding the lock, remove a stale socket file (if any) and bind.
  4. On graceful stop, close the server, unlink socket and lock. A killed daemon
     leaves a stale lock/socket that the next start recovers via steps 1–2.
- Two wrappers racing auto-spawn: both may spawn a daemon, but only one acquires the
  lock and binds; losers exit cleanly, and both wrappers connect once the winner is
  listening (retry loop).
- An explicit second daemon start exits 0 with a logged "already running" note.
- The daemon never exits because clients detached or all sessions are idle. It stops
  only on SIGTERM/SIGINT/SIGHUP (explicit stop), which stops session workers and
  removes socket/lock.
- Sessions live only in the owning daemon's memory.

### 4.2 Provider session id capture and blank-session reattach

Found gap: the initialize `control_response` carries the provider id at
`response.response.session_state.session_id`, but the prototype only checked
top-level `frame.session_state`; a session that disconnects before the first user
frame could not be matched by `--resume <provider-session-id>`.

**Decision:** extract the provider session id from every worker frame where it can
appear, first non-empty wins and rebinding on change is kept:

- top-level `session_id`
- top-level `session_state.session_id`
- `control_response.response.response.session_state.session_id`
- `system` / `init` frame `session_id`

`--resume <id>` and `--session-id <id>` are treated as session lookup keys for
`id` (existing `parseCliArgs`); worker-side `system/init`/initialize id is bound to
the same session. Provider id binding and lookup apply to every session regardless
of how it was created (new, `--resume`, `--session-id`, `--continue`), so a live
conversation is always matched by provider id and never spawns a competing CLI.
Blank conversations (no user turn yet) keep their live worker and become resumable
as soon as the CLI exposes the id, while the worker is alive. No new user-visible
feature is added beyond removing this reattach gap.

### 4.3 Reattach replay ordering

Found gap: pending `control_request` frames are sent immediately after
`attach_ok`, before the extension's new `initialize` request has reached the worker
and returned a response. The real extension may not accept control requests before
its handshake completes.

| Approach | Trade-off |
|---|---|
| A. Replay on attach (current) | Simple, but frames can arrive before the extension is initialized. |
| B. Buffer replay per connection until that connection's initialize `control_response` has been forwarded (chosen) | Matches extension handshake order; slightly more per-connection state. |
| C. Change the extension | Not possible (no bundle patches). |

**Decision:** B.

- Each attached connection tracks its pending `initialize` request id (the wrapper
  sends `initialize` first; stdin before daemon attach is buffered by the wrapper
  and flushed after `attach_ok`).
- Worker frames keep streaming to all attached connections as today, except the
  replayed pending `control_request` frames: for each connection, replay active
  pending requests immediately after the worker's `control_response` for that
  connection's initialize request id is forwarded. Ordering: init response frame
  first, then replayed pending frames.
- Keep a client-side pending replay dedupe: do not replay a pending frame that was
  already forwarded live to that connection after it attached.
- If no initialize is ever sent by a connection (non-extension diagnostic clients),
  no replay is sent; the client can query pending state through future Spec 2
  surfaces. (The existing promise `attach_ok` carries `pendingRequests` count.)
- Reinitialize on a live worker is forwarded as today; each new initialize request id
  triggers replay of still-unresolved requests on that connection after its response.
- No change to worker lifetime, pending storage, or first-valid-response-wins
  semantics (Spec 2 owns the fuller state machine).

### 4.4 Dead/absent worker recovery policy

| Approach | Trade-off |
|---|---|
| A. Error only | Simple, but loses conversation continuity on any worker death; user must start a new chat. |
| B. Auto-revive immediately on worker exit | Could loop on crash, duplicate work, and race with pending responses. |
| C. Revive on reattach with `--resume` (chosen) | One replacement worker when the extension resumes the session; transcript restores context. Pending prompts and in-flight turn of the dead worker are lost (accepted NFR-1). |

**Decision:** C.

- Worker exits (crash, kill, host issue): session is marked `alive: false`, exit
  code/signal recorded (`workerExit` in metadata), `initialized` reset to `false`,
  and active pending requests are cleared immediately (they can no longer be
  answered; `pendingRequests` becomes 0). Attached clients get `worker_exit` and
  the wrapper exits with the mapped exit code; no automatic restart loop.
- Later attach with `--resume <providerSessionId>` matching a known dead session:
  revive — clear stale pending/init state, spawn a replacement worker using the
  stored binary, cwd, env, and args with the conversation flags normalized:
  remove `--continue`/`-c` and `--session-id <id>`/`--session-id=<id>` (and any
  existing `--resume` flag), then append `--resume <providerSessionId>`. Other
  flags are preserved. Provider id stays bound; context is restored from the local
  transcript. Attach proceeds as a normal reattach to the new worker.
- Attach with `--resume <id>` for an unknown session (e.g. daemon restarted, or a
  session started outside this daemon lifetime): create a new session record and
  spawn the worker with the extension-provided args (which already contain
  `--resume <id>`), binding the provider id. Context comes from the transcript.
- `--continue`/`-c` on a new session: treated as a new session; provider id is still
  captured and bound if the CLI exposes one, so a later `--resume` of that live
  conversation matches it. If the worker is dead and no provider id was ever
  captured, revive falls back to the error path (no resume id available).
- Error-only path: if the binary cannot be spawned, the resume id is missing for a
  dead session that needs one, or the replacement worker fails to start, return a
  protocol `error` to the attached client and make the wrapper exit non-zero. The
  session stays marked not alive in the registry.
- Daemon restart loses registry, pending prompts, and visibility; the first
  extension attach with `--resume` takes the unknown-session path above.

### 4.5 Session metadata and wire protocol contract

| Approach | Trade-off |
|---|---|
| A. Keep metadata in-process only until Spec 4 | No rework now, but later UIs/clients will force a protocol change and duplicate summary logic. |
| B. Extend the daemon protocol with metadata queries and a canonical metadata shape, including `bgsVisible: false` placeholder (chosen) | Small addition now; Spec 2–4 consume one contract. |
| C. Persist metadata to disk as source of truth | Premature; persistence/restart policy belongs to Spec 5. |

**Decision:** B. Protocol version bumps to **2** (`PROTOCOL_VERSION = 2`). NDJSON
over the local Unix socket (0600), same framing rules.

Client → daemon messages:

- `{type: "attach", protocol: 2, realBinary, args, cwd, env}` — as today.
- `{type: "client_frame", frame}` — raw stream-json line forwarded to the worker.
- `{type: "detach"}` — detach this connection; worker keeps running.
- `{type: "list_sessions", request_id}` — list all daemon sessions.
- `{type: "session_info", request_id, sessionId? | providerSessionId?}` — one session.
- `{type: "ping"}` — liveness.

Daemon → client messages:

- `{type: "attach_ok", sessionId, providerSessionId, protocol, session}` — `session`
  is the canonical metadata shape below.
- `{type: "frame", frame}` — worker stream-json line (raw string).
- `{type: "stderr", data}` — worker stderr chunk.
- `{type: "worker_exit", code, signal}` — worker process exited.
- `{type: "session_list", request_id, sessions: [metadata...]}` — ordered most
  recently updated first.
- `{type: "session_info", request_id, session: metadata}`.
- `{type: "pong"}`.
- `{type: "error", message, request_id?}` — protocol/protocol-validation errors; a
  mismatched `protocol` or missing fields is rejected with an error before attach.

Canonical session metadata (consumed by Spec 2–4; stable field names):

```json
{
  "id": "daemon session id (uuid)",
  "providerSessionId": "Claude Code session id or null",
  "cwd": "absolute workspace cwd",
  "pid": "worker pid or null",
  "alive": true,
  "initialized": true,
  "attachedClients": 1,
  "pendingRequests": 0,
  "createdAt": 1735382400000,
  "updatedAt": 1735382400000,
  "bgsVisible": false,
  "workerExit": null
}
```

- `pendingRequests` counts active (unresolved, uncanceled) control requests.
- `bgsVisible` is a placeholder fixed `false` in Spec 1; Spec 3 owns its behavior.
- `workerExit` is `null` until this session's current/last worker exits, then
  `{ "code": number|null, "signal": string|null, "at": epochMs }`.
- Timestamps are epoch milliseconds.
- Metadata queries are allowed on attached or unattached connections; `attach_ok`
  and `session_list`/`session_info` return the same shape.
- In-process consumers have a canonical metadata builder in `session.mjs` as the one
  source of truth. The existing HTTP `/api/sessions` JSON shape (`title`,
  `pendingCount`, ISO timestamps) and web UI are Spec 4 assets and stay unchanged in
  Spec 1; Spec 4 aligns the HTTP shape and its tests with the canonical metadata.
  `web.mjs` keeps its current summary code without being refactored in Spec 1.

### 4.6 Protocol robustness

**Decision:** keep tolerant pass-through; define the edges.

- Per-stream line buffering: skip blank lines, strip trailing `\r`, flush a trailing
  partial line on stream end (already for worker stdout; same for client frames).
- Malformed JSON from the client is forwarded to the worker as-is (the worker is
  the authority on its stream); the daemon does not crash or record a parsed event.
- Malformed JSON lines from the worker are passed through raw to clients and
  recorded in the event log; no crash.
- Unknown frame `type`/`subtype` values in both directions pass through untouched.
- Invalid daemon-protocol JSON (not a frame) → protocol `error` to that connection
  only; connection stays usable.
- Buffers stay bounded: events (existing 10,000), pending map (existing 2,000),
  stderr tail (existing 16 KiB); add a per-stream line-length cap (32 MiB).
  - Client frame exceeding the cap: log, send protocol `error` to that connection,
    and close that connection only.
  - Worker stdout exceeding the cap: log the error, treat the worker stream as
    corrupt — terminate the worker (SIGTERM, SIGKILL fallback), mark the session
    `alive: false`, clear `initialized`/pending as in §4.4, broadcast `error` then
    `worker_exit`, and let the normal revive path apply. The daemon does not crash
    or keep an unreadable worker. Normal extension frames are far below this.
- Logging stays structured and secret-free: log ids, counts, cwd, reason, exit
  codes; never log env values, tokens, prompt content, or raw frame payloads.

### 4.7 Wrapper

Keep `bin/csb-wrapper.sh` behavior: source `${CSB_DIRENV_LOAD:-$HOME/.claude/direnv-load.sh}`,
resolve `$1` if it is an executable file else `claude` on `PATH`, find Node, exec
`bridge.mjs`. `bridge.mjs` connects/autostarts, buffers extension stdin until
`attach_ok`, forwards frames both ways, maps worker exit code/signal, detaches
(without killing the worker) on stdin close, stdout EPIPE, signals, or socket close.

## 5. Scope by file

- `src/shared/protocol.mjs` — `PROTOCOL_VERSION = 2`; metadata builder;
  provider-id extraction helper; arg parsing unchanged (add tests).
- `src/daemon/main.mjs` — unchanged startup surface, single-instance behavior comes
  from `daemon.mjs`; keep `--socket`, `--log`, `--web-*`, `--no-web`.
- `src/daemon/daemon.mjs` — single-instance lock/probe; `list_sessions` /
  `session_info` handling; attach validation and attach_ok metadata.
- `src/daemon/session.mjs` — provider-id extraction from initialize response;
  per-connection init-gated pending replay; revive/error policy; line-length cap;
  canonical `metadata()`.
- `src/wrapper/bridge.mjs` — protocol version import; no behavioral redesign.
- `bin/csb-wrapper.sh` — unchanged semantics; test coverage for fallback.
- `test/daemon-bridge.test.mjs`, `test/fixtures/fake-worker-cli.mjs` — extend fake
  worker for initialize-response session_state, unknown frames, malformed lines,
  exit/kill scenarios; update and add tests.
- `docs/verification/spec1-core-session-bridge.md` (new) — manual real-extension
  verification checklist and recorded results.
- `docs/roadmap.md` — tick Spec 1 items/status only when done (not before).

Late-arriving requirements notes: `src/daemon/web.mjs`, `history.mjs`,
`web/index.html` are Spec 4 assets; only adjust them if a contract change requires
it (metadata shape), no feature work.

## 6. Test plan

Automated (`node --test test/*.test.mjs`; `npm test` also runs spike tests):

1. **Wrapper/direnv:** wrapper sources `CSB_DIRENV_LOAD` when present; falls back
   to `claude` on `PATH` when `$1` is a flag (fixture script); passes real binary
   plus args through to the daemon attach.
2. **Single instance:** second daemon exits cleanly without stealing the socket and
   the first keeps serving; stale socket + stale lock recovered; concurrent
   autostart from two wrappers yields exactly one daemon and one worker per session;
   daemon stays alive with zero clients attached.
3. **New session & streaming:** existing test — initialize, user turns, system/init
   id, assistant/tool frames, `--replay-user-messages`.
4. **Provider id capture:** id captured from initialize response
   `session_state.session_id` before any user frame; reattach with `--resume <id>`
   attaches to the live blank session with no second worker.
5. **Disconnect survival:** existing test — in-flight turn completes with no client
   attached; reattach to same worker; log shows no second `worker_start` and no
   `session_held_by_background`.
6. **Reattach replay ordering:** pending `control_request` is replayed only after
   the reattached client's initialize `control_response`, and is not duplicated;
   two clients attaching both get replay; resolved/canceled pending frames are not
   replayed.
7. **Dead-worker recovery:** kill worker → `worker_exit` and session `alive: false`;
   attach `--resume id` revives with `--resume` arg, stored env/cwd/binary, same
   provider id, context retained; unknown `--resume id` creates a new session with
   extension args; spawn failure returns error and wrapper exits non-zero.
8. **Concurrent sessions/workspaces:** existing test — separate workers, separate
   cwd/env.
9. **Metadata/protocol:** `list_sessions`/`session_info` return canonical metadata
   (including `bgsVisible: false`, `pendingRequests`), `request_id` echoed, attach_ok
   carries metadata, protocol mismatch rejected, unattached queries work.
10. **Robustness:** unknown frame types pass through both directions; malformed JSON
    from client and worker does not crash and does not corrupt following lines;
    partial lines across chunks and CRLF handled; oversized line handling.
11. **Prompt behavior kept (Spec 2 boundary):** existing first-valid-response-wins,
    invalid/late ignored, AskUserQuestion and `request_user_dialog` forwarding.
12. **Secret hygiene:** daemon log never contains env values/tokens or frame bodies
    from test scenarios.

Manual (real extension UI, documented and recorded in
`docs/verification/spec1-core-session-bridge.md`):

- Back up and temporarily replace `claudeProcessWrapper` using the handoff
  backup/restore procedure without editing dotfiles; restore the symlink after.
- New chat streams text/tool/prompt normally through the wrapper; `/bgs` not yet
  present (Spec 3).
- Trigger a pending permission/`AskUserQuestion`, disconnect/reload the extension
  window, reconnect/resume: same live session, context retained, no held-session
  error, pending prompt replayed and answerable.
- Kill/restart scenario: worker gone, resume revives from transcript.
- Confirm router-only traffic, telemetry/autoupdate disabled env, no Anthropic
  login/services.

## 7. Acceptance mapping

- AC-1: new chat works through bridge, streaming and `/bgs` injection is Spec 3;
  Spec 1 verifies streaming only.
- AC-2: disconnect survival and pending preservation while worker alive.
- AC-3: reattach same live session, context restored, no held-session error, pending
  prompt replayed (prompt semantics finalized in Spec 2).
- AC-8 (daemon behavior): daemon independent of connections; service deployment
  belongs to Spec 5. Machine settings backup/restore respected.
- AC-9/AC-6/AC-7 full checks land in later specs; Spec 1 keeps router/secret
  constraints.

## 8. What is left to the builder

- Exact lock/probe implementation details and log message wording.
- Internal structure of provider-id extraction and per-connection replay gate.
- Fake-worker fixtures needed to deterministically test ordering and failures.
- Error message texts for protocol validation and spawn failure.
- Test file organization within existing `test/*.test.mjs` files.
- Documentation of manual verification results format.

## 9. Designer calls made after builder check

These were settled by the designer rather than the user; they follow from the
agreed scope and are listed so they can be checked while reading:

1. **Web server shape:** Spec 1 does not change the HTTP API/web UI shape; canonical
   metadata is a daemon-protocol contract and Spec 4 converges the web API and its
   tests.
2. **Worker-exit state:** on worker exit, pending requests are cleared and
   `initialized` resets to `false` immediately; `workerExit` is added to canonical
   metadata.
3. **Provider-id matching and revive args:** provider ids are bound/looked up for
   every session kind; revive normalizes conversation flags to `--resume <id>`.
4. **Oversized worker line:** worker is terminated and treated as exited/revivable;
   oversized client line closes only that connection.

## 10. Explicitly deferred

- Pending prompt persistence across daemon restart (Spec 5 / NFR-1).
- `/bgs` visibility state and web filtering (Spec 3).
- Web UI/API changes (Spec 4).
- Version support matrix and upgrade process (Spec 5).
- Systemd user unit and token rotation guidance (Spec 5).
