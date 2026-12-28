# Spec 1 — Core Session Bridge Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Harden the wrapper + daemon path for new sessions, disconnect survival, live reattach/resume, session metadata, and stream robustness.

**Architecture:** Keep the existing prototype modules (`bin/csb-wrapper.sh`, `src/wrapper/bridge.mjs`, `src/daemon/*`, `src/shared/protocol.mjs`). Add single-instance socket startup, richer session metadata + `list_sessions`, per-client pending replay after initialize, worker lifecycle guards, and NDJSON fault tolerance; cover each with integration tests against the fake CLI.

**Tech Stack:** Node.js ESM (>=20), built-in `node:test`, Unix domain sockets, NDJSON.

**Spec:** `docs/superpowers/specs/2026-12-28-spec1-core-session-bridge-design.md`

**Status:** draft plan — do not execute until the design doc is approved by the user.

## Global Constraints

- No extension bundle patches; `claudeCode.claudeProcessWrapper` only.
- No Anthropic account/service dependencies; no custom `CLAUDE_CONFIG_DIR`.
- No secrets/env in logs or metadata; redact/omit sensitive values.
- Linux host; Node >=20; tests via `node --test test/*.test.mjs`.
- Do not commit to `main` unless instructed (remain on working tree).
- Keep changes scoped to Spec 1; leave `/bgs` toggling/API filtering for Spec 3 and final prompt semantics for Spec 2.

## Review Focus

- Two wrappers starting simultaneously against an absent daemon must not leave two daemons or split sessions.
- A stale worker `close` firing after revival must not mark the new worker dead.
- `initialize` response provider session id must bind even before any user turn.
- Reattached client must receive pending prompts only after its initialize response, not before.
- Malformed NDJSON from either side must not poison subsequent frames or crash the daemon.

---

### Task 1: Daemon single-instance socket startup

**Files:**
- Modify: `src/daemon/daemon.mjs` (`start`)
- Test: `test/spec1-core.test.mjs` (new)

**Interfaces:**
- Produces: `Daemon.start()` rejects with `err.code === 'EALREADY'` and message `daemon already running at <socketPath>` when a live daemon owns the socket; unlinks stale socket paths (connect fails) and retries bind.

- [ ] **Step 1: Write failing test** — start daemon A at temp socket; start daemon B with same socket; assert B exits non-zero and log contains `daemon already running`; assert A still accepts `list_sessions`. Then SIGKILL A (leaving socket file), start daemon C at same path; assert C serves.
- [ ] **Step 2: Run new test, confirm failure** — B currently unlinks A's socket and starts.
- [ ] **Step 3: Implement** — in `Daemon.start`, bind with `net.Server.listen(socketPath)`; on `EADDRINUSE` probe connect to socket (short retries): success → throw `EALREADY`; failure → unlink stale path and retry (bounded retries). Remove unconditional pre-unlink.
- [ ] **Step 4: Run tests** — `node --test test/*.test.mjs`, all pass.
- [ ] **Step 5:** No commit (working tree only).

### Task 2: Wrapper direnv/fallback contract tests

**Files:**
- Test: `test/spec1-core.test.mjs`
- Modify (only if test exposes a mismatch): `bin/csb-wrapper.sh`

**Interfaces:**
- Consumes: `CSB_BRIDGE` override (existing) for stub capture; `CSB_DIRENV_LOAD`; `CSB_NODE`.

- [ ] **Step 1: Write failing/pinning tests** — create temp `bin/claude` symlink and `direnv-load.sh` that exports `CSB_TEST_ENV=from-direnv` and prepends temp bin to `PATH`; stub `CSB_BRIDGE` node script prints argv and `CSB_TEST_ENV`; invoke `bash bin/csb-wrapper.sh --resume abc` and assert fallback resolved `<bin>/claude`, args passed through, env propagated. Second test: executable `$1` is forwarded with remaining args even when PATH has another `claude`.
- [ ] **Step 2: Run tests** — fix any mismatch in `csb-wrapper.sh` (preserve sourcing order and fallback semantics).
- [ ] **Step 3: Run full suite.**

### Task 3: Session metadata, `bgsVisible` placeholder, `list_sessions`, provider id capture

**Files:**
- Modify: `src/daemon/session.mjs` (`metadata`, `attach`, `handleWorkerLine`)
- Modify: `src/daemon/daemon.mjs` (`handleConnectionLine`, add `handleListSessions`)
- Test: `test/spec1-core.test.mjs`

**Interfaces:**
- `Session.metadata()` → `SessionMetadata` per design (`pendingRequests` array of `{requestId, subtype, toolName, createdAt}`, `pendingCount`, `bgsVisible: false`, `createdAt`, `updatedAt`).
- `Session` constructor sets `this.bgsVisible = false`.
- Daemon handles `{type:"list_sessions"}` (attached or not) → `{type:"sessions", sessions:[...]}` sorted by `updatedAt` desc.
- `attach_ok` includes `session: this.metadata()`.
- `handleWorkerLine` binds provider id from `frame.session_id`, `frame.sessionId`, `frame.session_state.session_id`, and `frame.response?.response?.session_state?.session_id`.

- [ ] **Step 1: Write failing tests** — direct Unix socket helper in test: connect, send `list_sessions`, expect empty; attach wrapper client, initialize, assert `list_sessions` shows session with `bgsVisible === false`, `providerSessionId` populated from initialize response before any user frame, `pendingRequests` empty; trigger perm, expect pending summary `{requestId, subtype:'can_use_tool', toolName:'Write'}`; verify `attach_ok.session` fields; two sessions in different cwds appear separately.
- [ ] **Step 2: Run tests, confirm failure.**
- [ ] **Step 3: Implement metadata/protocol/capture.**
- [ ] **Step 4: Run tests.**

### Task 4: Worker lifecycle hardening and recovery policy

**Files:**
- Modify: `src/daemon/session.mjs` (`startWorker`, `reviveWithResume`, `stop`, add pending cancel)
- Test: `test/spec1-core.test.mjs`

**Interfaces:**
- Worker callbacks guard `if (this.worker !== child) return`.
- On worker `error` or `close`: set `alive=false`, `worker=null`, record `workerExit`, cancel active pending (`canceled=true`, `canceledReason='worker_exit'`), broadcast `worker_exit` once, update `updatedAt`.
- `reviveWithResume` closes/clears stale clients, resets `initialized/initRequestIds/initOwners/pending`, reuses stored `args/cwd/env`, appends `--resume <providerSessionId>` when original args lack resume/continue.

- [ ] **Step 1: Write failing tests** — (a) worker exit while attached broadcasts `worker_exit` once with code and wrapper exits with that code; `list_sessions` shows `alive:false`, `pendingRequests:[]`; (b) unknown `--resume unknown-id` spawns worker with incoming args including `--resume unknown-id`, `providerSessionId` set, log `reason=resume_new`; (c) existing dead-worker revive test still passes; (d) stale-close guard: hard to trigger deterministically — unit-style test spawn worker that errors/close quickly while revive spawns? If not deterministic, assert code guard via a worker that emits `error` (spawn ENOENT) then attach resume? Use fake: session for nonzero? Keep deterministic: start worker with missing binary? `attach` requires realBinary; can point to nonexistent path, assert single `worker_exit`, `alive:false`; then resume revive with valid binary? session.realBinary stored original invalid; can't change. Skip stale-close test or simulate via direct Session unit test with child swap. Prefer direct unit test importing Session and mocking? Could rely on code review; write unit test using two Session instances? Hmm plan can say test spawn error single worker_exit and no double broadcast.
- [ ] **Step 2: Run tests, confirm failure.**
- [ ] **Step 3: Implement lifecycle changes.**
- [ ] **Step 4: Run tests.**

### Task 5: Reattach pending replay after initialize response

**Files:**
- Modify: `src/daemon/session.mjs` (`attach`, `handleClientFrame`, `handleWorkerLine`)
- Test: `test/daemon-bridge.test.mjs` (update existing test expecting replay before init), `test/spec1-core.test.mjs`

**Interfaces:**
- `initOwners: Map<requestId, clientId>`; per-connection `pendingReplayDone` flag.
- On attach: send `attach_ok` + metadata; do not replay pending immediately.
- On client `initialize` control_request: register request id owner + `initRequestIds`.
- On worker success `control_response` for init request id: replay active pending raw frames to owner connection if still attached and not yet replayed, mark done.
- After init, new pending frames broadcast normally as before.

- [ ] **Step 1: Update failing test** — reattach client: wait `attach_ok`? TestClient only reads frames; after second client starts, assert no pending frame arrives before its initialize response (small delay), then send initialize, await init response, then await replayed pending `control_request`; then resolve and turn completes; no second worker.
- [ ] **Step 2: Run tests, confirm failure.**
- [ ] **Step 3: Implement deferred replay.**
- [ ] **Step 4: Run tests.**

### Task 6: Protocol robustness (frames, malformed lines, chunking)

**Files:**
- Modify: `src/daemon/session.mjs` (`handleClientFrame`)
- Modify: `test/fixtures/fake-worker-cli.mjs` (new scenarios)
- Test: `test/spec1-core.test.mjs`

**Interfaces:**
- Malformed client frame: `parseJsonLine` null → log `client_frame_invalid_json` and return without writing worker.
- Fake worker scenarios keyed by user text: `unknown-frame` emits unknown JSON frame type and completes; `garbage-line` emits non-JSON line then valid result; `split-frame` writes one JSON frame across two chunks; `unknown-client` ignored and still answers next turn.

- [ ] **Step 1: Write failing tests** — send unknown client frame type then valid user turn works; send malformed raw line then valid turn works and log has `client_frame_invalid_json`; worker malformed/split/unknown frames all forwarded/passed through without crashing and subsequent result arrives.
- [ ] **Step 2: Run tests, confirm failure.**
- [ ] **Step 3: Implement/fix.**
- [ ] **Step 4: Run full suite.**

### Task 7: Docs and roadmap status

**Files:**
- Modify: `docs/roadmap.md` (Spec 1 checkboxes/status; leave manual real-extension checkbox unchecked until verified)
- Modify: `spike/handoff.md` (current state, test count, decisions, manual steps)

- [ ] **Step 1:** Update statuses/notes accurately; do not claim manual real-extension verification complete.
- [ ] **Step 2:** Run `node --test test/*.test.mjs` and record final output.
- [ ] **Step 3:** No commit (working tree only).
