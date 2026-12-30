# Implementation Roadmap

Status: **completed (2026-12-29)**
Source of truth: [requirements.md](requirements/requirements.md)
Protocol evidence: [spike-capture-evidence.md](../spike/spike-capture-evidence.md),
[spike-capture-protocol.md](../spike/spike-capture-protocol.md),
[research-findings.md](../spike/research-findings.md)

This roadmap splits the requirements into independently deliverable specs so separate
implementation sessions can pick up one phase at a time.

## How to work through this roadmap

- Implement one phase/spec at a time, in dependency order unless a phase notes that it
  can run in parallel.
- Work each phase through these gates in order; do not skip ahead:
  1. Brainstorm with the user (`superpowers:brainstorming`) from
     `docs/requirements/requirements.md`, this roadmap, and relevant `spike/` evidence; discuss
     approaches and let the user pick one before writing any design document.
  2. Write the design doc under `docs/superpowers/specs/YYYY-MM-DD-<topic>-design.md`
     and wait for explicit user approval. Do not write an implementation plan or
     production code before that approval.
  3. After design approval, write the plan under
     `docs/superpowers/plans/YYYY-MM-DD-<topic>.md` (`superpowers:writing-plans`), then
     wait for user review and confirmation of the execution approach.
  4. Implement with TDD (`superpowers:test-driven-development`), then update the phase
     status below when done.
- Unapproved drafts (marked draft/pending approval, or with no recorded user approval)
  are not authorized work; do not implement from them.
- Follow the repo constraints in `CLAUDE.md` and `docs/requirements/requirements.md` section 6:
  official VS Code extension UI only, no extension bundle patches, wrapper via
  `claudeCode.claudeProcessWrapper`, no Anthropic account/services, no secrets in repo
  or logs, transcripts stay under `~/.claude/projects/...` (no custom
  `CLAUDE_CONFIG_DIR`).
- Every phase needs automated tests (`node --test test/*.test.mjs`) plus manual
  real-extension verification where the phase changes extension-facing behavior. Use
  the backup/restore procedure in [handoff.md](../spike/handoff.md); never leave temporary
  machine settings behind or modify dotfiles.
- Do not commit to `main` unless instructed; one logical change per commit.
- Update the checkboxes and status when a phase is complete; record protocol or policy
  decisions in the phase's spec or ADR and in `docs/requirements/requirements.md` open questions
  where applicable.

## Phase progress

- [x] Spec 1 — Core session bridge
- [x] Spec 2 — Shared prompt/control-request handling
- [x] Spec 3 — `/bgs` visibility command
- [x] Spec 4 — Minimal mobile web UI/API
- [x] Spec 5 — Hardening, deployment and compatibility

## Phase order and dependencies

| Order | Phase | Depends on | Status |
|---:|---|---|---|
| 1 | Spec 1 — Core session bridge | — | Done — automated tests + manual real-extension verification recorded 2026-12-28 |
| 2 | Spec 2 — Shared prompt/control-request handling | Spec 1 | Done — automated tests + manual real-extension verification recorded 2026-12-29 |
| 3 | Spec 3 — `/bgs` visibility command | Spec 1 (uses Spec 2 replay semantics) | Done — automated tests + manual real-extension verification recorded 2026-12-29 |
| 4 | Spec 4 — Minimal mobile web UI/API | Spec 2, Spec 3 | Done — automated tests + manual loopback/curl verification recorded 2026-12-29 |
| 5 | Spec 5 — Hardening, deployment and compatibility | Spec 1; integrate S2–S4 | Done — automated tests + manual real-extension verification recorded 2026-12-29 |

Spec 5 items that do not depend on later phases (systemd unit drafting, log/state
policy, version compatibility notes) may start after Spec 1, but final verification is
last.

---

## Spec 1 — Core session bridge

**Covers:** FR-1, FR-2, FR-3, FR-9.1–FR-9.3; NFR-1, NFR-5, parts of NFR-6/NFR-7.

**Goal:** A stable wrapper + daemon path that keeps the official extension chat
working, owns each session's CLI worker on the remote host, survives laptop
sleep/extension disconnects, and reattaches the extension to the same live worker with
context and pending state intact.

**Existing assets (prototype; reuse or rewrite as appropriate):**
- `bin/csb-wrapper.sh`, `src/wrapper/bridge.mjs`
- `src/daemon/main.mjs`, `src/daemon/daemon.mjs`, `src/daemon/session.mjs`
- `src/shared/protocol.mjs`
- `test/daemon-bridge.test.mjs` (6 tests), `spike/test/logging-proxy.test.mjs`
- `spike/src/drive-cli.mjs` for probing the real CLI

**Must deliver:**
- [x] Wrapper preserves existing direnv behavior (`~/.claude/direnv-load.sh`) and
  binary/argv fallback semantics; works as `wrapper <real-claude-binary> <args...>`.
- [x] Daemon session registry and one canonical CLI worker per session; session metadata
  (ids, cwd, pid/alive status, pending requests, visibility flag placeholder) exposed
  to clients; multiple concurrent sessions/workspaces.
- [x] New session through extension-shaped stream-json: initialize handshake, `system/init`
  provider session id capture, user turns, streaming assistant/tool/hook frames.
- [x] Disconnect survival: extension wrapper/host disconnect or laptop sleep does not stop
  the worker or in-flight turn; worker exits and resume policy documented/implemented.
- [x] Reattach: `--resume <provider-session-id>` attaches to the live daemon session with
  no second worker and no `session_held_by_background`; forwards reinitialize and
  replays unresolved pending state (defined with Spec 2).
- [x] Protocol robustness: unknown/extra frames pass through without crashing; stream
  framing/NDJSON errors do not corrupt streams.
- [x] Real-extension click-through verification of new chat, disconnect/reconnect, and
  resume (manual steps documented in `spike/handoff.md`).

**Acceptance references:** AC-1, AC-2, AC-3, AC-8 (daemon behavior); real extension UI
verification.

**Decisions to settle in this phase:**
- Confirm dead/absent worker recovery policy (current prototype revives with
  `--resume`; decide whether error-only is ever needed).
- Daemon startup mode/ownership (auto-spawned detached by wrapper vs explicit user
  service; single-instance/socket path behavior).
- Session metadata and wire protocol contract consumed by later phases.

---

## Spec 2 — Shared prompt/control-request handling

**Covers:** FR-4, FR-9.2, pending-state parts of FR-2.4; NFR-1, NFR-6.

**Goal:** One authoritative prompt state machine in the daemon so extension and web
clients see the same pending permission/`AskUserQuestion` requests, and the first valid
response resolves the request for everyone.

**Existing assets:**
- pending map and control-response matching in `src/daemon/session.mjs` /
  `src/shared/protocol.mjs`
- `test/daemon-bridge.test.mjs` tests for first-valid-response-wins and
  `AskUserQuestion` forwarding; permission/AskUserQuestion tests in
  `test/web-api.test.mjs`

**Must deliver:**
- [x] Store pending control requests per session (`can_use_tool`, `AskUserQuestion`,
  generic/unknown request handling); include raw request frame, type/subtype, request
  id, tool metadata needed by UIs.
- [x] Broadcast pending requests to all attached clients and replay unresolved requests to
  newly attached/reconnected clients and to a session becoming `/bgs`-visible.
  (Spec 2 exposes the canonical active-pending store for web polling; `/bgs` visibility
  filtering itself is Spec 3.)
- [x] Validate responses: first valid response wins; duplicate/late/invalid responses are
  ignored or rejected using the captured response shapes; resolved state broadcast so
  other clients clear the prompt.
- [x] Permission semantics preserve `updatedInput` / `toolUseID`; `AskUserQuestion` returns
  structured `updatedInput.answers` keyed by question text.
- [x] Handle `control_cancel_request`; pass through hook callbacks and other host control
  requests needed by the extension without breaking them.
- [x] Pending requests remain available while the worker is alive across extension
  disconnect; state loss on worker exit/daemon restart is defined and documented (no
  idle-timeout requirement).
- [x] Clear API/serialization shape for pending prompts consumed by Spec 4.

**Acceptance references:** AC-4 (prompt behavior; extension visibility of prompts from
Spec 1/3).

**Decisions to settle in this phase:**
- Scope of `request_user_dialog` and other non-permission control requests (answer in
  web UI vs extension-only/deferred).
- Exact invalid-response handling and multi-client conflict behavior (first valid
  response wins already required).

---

## Spec 3 — `/bgs` visibility command

**Covers:** FR-10 (including FR-10.7 `/bgs status`), FR-5.7 (server-side hiding),
visibility parts of FR-2.4 and FR-4.4; parts of FR-1/FR-9.

**Goal:** Implement the bridge-specific `/bgs` command typed in the VS Code chat to
toggle per-session visibility in the self-hosted web UI, without changing worker
ownership, extension behavior, transcripts, or original `/bg`.

**Existing assets:** none for `/bgs`; reuse wrapper/daemon initialize interception and
session metadata from Spec 1/2.

**Must deliver:**
- [x] Inject `bgs` into the extension-facing `initialize` command list response without
  duplicating or shadowing built-in commands and tolerating command-list shape
  changes; leave original `/bg` untouched.
- [x] Intercept `/bgs`, `/bgs on`, `/bgs off`, `/bgs status` user frames in the
  wrapper/daemon before they reach the worker/model; return clear status feedback
  visible in the VS Code chat (verify real extension rendering; choose synthetic frame
  vs client-visible notice).
- [x] `/bgs status` reports current `bgsVisible` state without changing it, using the
  same extension-chat feedback mechanism.
- [x] Per-session `bgsVisible` state, default hidden; toggle/idempotent `on`/`off`;
  repeated enter/exit works.
- [x] Enter (`on`): session appears in web UI/API and becomes readable, answerable, and
  messagable per Spec 4 (pending unresolved prompts become visible, using Spec 2
  replay).
- [x] Exit (`off`): hide-only — worker stays alive, in-flight turn continues, pending
  prompts remain answerable in extension, transcript/extension conversation untouched.
- [x] Server-side enforcement: hidden sessions do not appear in web UI/API list/detail and
  cannot be read/messaged/prompt-answered through the API; define response behavior for
  direct access to hidden IDs.
- [x] Decide and document `bgsVisible` behavior across worker revival/daemon restart
  (suggested default: hidden unless explicitly requirement says otherwise).
- [x] Tests covering command interception, toggle state, API filtering, hide-only
  non-interference, and re-enable pending replay.

**Acceptance references:** AC-9; relevant parts of AC-4/AC-5.

**Decisions to settle in this phase:**
- Feedback rendering mechanism in extension chat.
- Visibility state persistence across daemon restart/worker revival.
- Whether visibility can also be changed through authenticated API/UI for already
  visible sessions (default assumption in requirements: trigger from VS Code chat).

---

## Spec 4 — Minimal mobile web UI/API

**Covers:** FR-5, FR-6, FR-7, FR-8; NFR-2, NFR-3, NFR-4, NFR-9, NFR-10; AC-5, AC-7,
AC-10.

**Goal:** Minimal phone-first web UI and loopback-only API (behind nginx TLS + auth
for remote access) for `/bgs`-visible sessions only: view bounded/paginated
sessions/history, answer permission/`AskUserQuestion` prompts, and exchange follow-up
messages.

**Existing assets:**
- `src/daemon/web.mjs`, `src/daemon/history.mjs`, `web/index.html`
- `test/web-api.test.mjs` (message delivery, guards, pagination,
  permission/AskUserQuestion flows), `test/history.test.mjs`,
  `test/redact.test.mjs`, `test/web-ui-static.test.mjs`

**Must deliver:**
- [x] Loopback-only daemon web server with no daemon-side token; remote access via
  authenticating TLS reverse proxy (nginx) preserving the external `Host`; Host/Origin/
  JSON-content-type CSRF/DNS-rebinding guards via `CSB_WEB_ALLOWED_HOSTS`; old
  `web-token` file obsolete and no longer generated.
- [x] Session list filtered to `/bgs`-visible sessions; session selection.
- [x] Transcript/history view consistent with local Claude transcript/daemon events;
  bounded pagination (latest 50 default, max 200, cursor), per-message 4000-char text
  cap and 10-tool summary cap, bounded title head read.
- [x] Pending prompt cards for permission and `AskUserQuestion` using Spec 2 shape;
  answering sends valid control response; resolved/duplicate handling reflected;
  pending prompts appear only for visible sessions.
- [x] Message composer: sends follow-up messages as normal user turns into live session;
  messages/results visible in extension and history.
- [x] Phone-first responsive minimal UI; explicit exclusion of model/provider selection,
  config, file browsing/editing, terminal, analytics, notifications, admin/session
  lifecycle controls; error/loading/empty states.
- [x] Tests for guards, filtering, bounded history, prompts, messaging, redaction, UI
  static checks; loopback/curl manual verification recorded.

**Acceptance references:** AC-5, AC-7, AC-10; AC-4/AC-9 at UI level.

**Decisions settled in this phase:**
- History scope: latest 50 messages by default with opaque cursor for older pages,
  max 200 per page; 4000-char text cap, 10 tool summaries per message (160-char previews).
- Auth posture: no daemon token; daemon loopback-only; nginx TLS + auth for remote
  access; Host/Origin/JSON-content-type CSRF guards (Spec 4 design §5.2).
- History rendering: plain-text bubbles + monospace tool lines with "Load earlier",
  truncation markers, and merge-by-id polling (Spec 4 design §5.3, §6.6).

---

## Spec 5 — Hardening, deployment and compatibility

**Covers:** NFR-2, NFR-7, NFR-8, NFR-10, FR-9.3; restart/compatibility parts of
FR-2.5, FR-3.5, FR-10; requirements section 9 spike artifact decision; full acceptance
verification.

**Existing assets:** basic auth/redaction/state-dir behavior in prototype; handoff
manual verification steps.

**Must deliver:**
- [x] User-service deployment (e.g. systemd user unit) documented, with no secrets committed
  and settings-edit backup/restore rules; daemon start/stop/log procedures.
- [x] State-dir permissions, log retention/rotation, capture/log redaction tests; no
  secrets in repo/logs/captures.
- [x] Daemon restart/reboot recovery policy: session metadata/transcript resume behavior,
  documented loss of in-memory pending requests and `/bgs` visibility policy; safe
  failure and diagnostics.
- [x] Extension/CLI version support range and upgrade/compatibility process; when to
  re-capture protocol (baseline CLI/extension `2.1.358`, protocol evidence in
  `spike/spike-capture-evidence.md`).
- [x] End-to-end acceptance checklist execution, including manual real-extension
  click-through and local custom-router/no-Anthropic-services check.
- [x] Decide spike artifact retention/location (keep marked experimental, move, or tag)
  and clean any temporary deployment/state remnants from testing.

**Acceptance references:** AC-6, AC-8; full acceptance criteria in
`docs/requirements/requirements.md` section 11.

**Decisions to settle in this phase:**
- Deployment topology details (Tailscale vs localhost/tunnel, single-user Linux-only
  confirmation).
- Daemon restart/reboot recovery level for MVP vs later.
- Spike artifact retention option.
