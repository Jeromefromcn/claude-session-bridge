# Requirements Analysis and Scope Definition

Status: **DRAFT — updated after requirements review (2026-12-28), still for review**
Date: 2026-12-26
Updated: 2026-12-28
Project: `claude-session-bridge`

> This document defines the formal requirements and scope for the project. The existing
> daemon/wrapper/web prototype was built during Phase 0 research and is **spike evidence
> only**; it is not a commitment to the final implementation.
>
> Revision note (2026-12-28): the `/bg` framing was clarified and replaced by a
> bridge-specific `/bgs` command. `/bgs` toggles per-session visibility in the
> self-hosted web UI; it does **not** transfer session ownership to the built-in
> Claude Code background daemon or change the official CLI `/bg` behavior.

## 1. Purpose

Define what the project must deliver, what it explicitly will not deliver, and the
constraints and open questions that must be resolved before architecture design and
implementation begin.

## 2. Background and problem statement

The official Claude Code VS Code extension is the user's desktop chat UI. On the remote
Linux host it launches one local Claude Code CLI subprocess per chat and communicates
with it over stdio using newline-delimited stream-json frames. With VS Code Remote, the
extension host and CLI process live on the remote host. Sleeping the laptop or losing
the VS Code window connection therefore does not by itself kill a remote session, as
long as the remote process is not terminated. However, closing/reloading the extension
host can end or strand an in-progress session, and prompts can only be answered in the
desktop UI.

The user wants:

- the official VS Code extension to remain the desktop UI, with sessions continuing to
  run on the remote host while the laptop sleeps or VS Code is disconnected;
- a `/bgs` command typed in the VS Code chat to toggle, per session, whether that
  session is visible and interactive in a self-hosted web/mobile UI;
- when the laptop wakes and VS Code reconnects to the remote host, reattach to the same
  session and see any still-pending permission/`AskUserQuestion` prompts;
- a minimal phone-first web UI for `/bgs`-visible sessions that can view
  sessions/history, answer permission and `AskUserQuestion` prompts, and exchange
  follow-up messages;
- all model traffic to go through the local Claude Code harness and the user's custom
  Anthropic-compatible router, with no dependency on Anthropic accounts or services.

**Deliberate divergence from original `/bg`:** the original Claude Code `/bg`
(`/background`) is a TUI-only command that moves a conversation into the built-in
background session / agent-view system (`claude agents`, `claude attach`). It cannot be
attached to the official VS Code extension and cannot be answered from a custom remote
UI. This project instead implements `/bgs` as a bridge-specific visibility toggle: the
extension remains the primary client and owner of the conversation experience, while
`/bgs` exposes or hides the live session in the self-hosted web UI. Original `/bg`
behavior and commands are left unchanged.

## 3. Users and stakeholders

- **Primary user (self-hosting operator):** a single technical user who runs VS Code
  Remote on a Linux host and a local Anthropic-compatible model router, and occasionally
  uses a phone to monitor or answer prompts.
- **Maintainer:** the same user (and future maintainers) responsible for upgrades,
  service operation, and security.
- **Non-users / out of scope:** teams, multi-tenant hosted users, public internet users.

## 4. Goals

- G1: Preserve the official VS Code extension chat panel as the desktop experience.
- G2: Keep remote sessions running across laptop sleep, VS Code disconnects, and
  extension reloads until the user explicitly ends them; daemon/wrapper termination
  must not kill an otherwise live remote session.
- G3: Reattach/resume the same session from the extension with prior context intact and
  no competing CLI processes or session-held conflicts; replay unresolved prompts after
  reconnect.
- G4: Provide a `/bgs` command in the VS Code chat that toggles per-session visibility
  in the self-hosted web UI without affecting extension ownership, session lifetime, or
  transcript.
- G5: Provide one shared source of truth for pending permission and `AskUserQuestion`
  prompts between the extension and the web UI for `/bgs`-visible sessions.
- G6: Provide a minimal, secure, phone-first companion web UI for `/bgs`-visible
  sessions: view session list/history, answer prompts, and exchange messages only.
- G7: Operate fully locally with the local Claude Code harness and custom router; no
  Anthropic account/services dependencies.

## 5. Scope

### 5.1 In scope (MVP target, subject to review)

- **Target platform:** Linux host running the official VS Code remote server, Node.js
  runtime supplied by the host, one local OS user.
- **Extension integration:** use the extension's `claudeCode.claudeProcessWrapper` hook;
  preserve the existing direnv-loading behavior and existing binary/flag fallback
  semantics; inject and intercept the `/bgs` command through the extension-compatible
  stream-json protocol without patching the extension.
- **Session ownership:** a local user-owned daemon that owns canonical Claude Code CLI
  worker processes per session, keeps them alive independently of extension wrappers
  and web clients, and tracks session metadata (including `/bgs` visibility), pending
  control requests, and history. The bridge must not terminate a remote session merely
  because the laptop sleeps, the VS Code window disconnects, or the wrapper exits.
- **Session lifecycle:** create new sessions from the extension; continue a turn after
  the extension disconnects; reattach/resume a live daemon session when the extension
  reopens the conversation; define recovery behavior when a worker is no longer alive.
- **`/bgs` visibility toggle:** a per-session toggle typed in the VS Code chat
  (`/bgs`, with optional `on`/`off`) that shows/hides the session in the self-hosted web
  UI. Entering `/bgs` makes the session visible and answerable from the web UI; exiting
  `/bgs` only hides it from the web UI. It must not stop the worker, cancel turns,
  resolve prompts, delete transcripts, or disturb the VS Code conversation. The session
  can be entered and exited repeatedly.
- **Protocol bridging:** stream-json NDJSON over stdio between extension and wrapper;
  an internal local IPC protocol between wrapper and daemon; forwarding of normal
  stream frames and control requests; support for the extension's hook callbacks needed
  by its UI (e.g. file save/baseline hooks), while web clients only answer permission
  and `AskUserQuestion` prompts and exchange normal messages.
- **Prompts:** display and answer permission requests (`can_use_tool`) and
  `AskUserQuestion` in both extension and web UI for `/bgs`-visible sessions; first
  valid response wins; resolution/state is shared; pending prompts are preserved across
  extension disconnects and replayed to a reattached client or a newly `/bgs`-enabled
  session view. Prompts of `/bgs`-hidden sessions remain answerable in the extension
  and are not exposed to the web UI.
- **Mobile/web UI:** minimal phone-first web UI served by the daemon, limited to the
  list of `/bgs`-visible sessions, message history, answering
  permission/`AskUserQuestion` prompts, and exchanging follow-up messages in the
  session. No model/provider selection or configuration.
- **Message injection:** messages sent from the web UI enter the active/continued
  session as normal user turns, appear in the extension, and are present in the
  conversation transcript.
- **History:** view conversation history consistent with the local Claude Code
  transcripts and ongoing session events, only for `/bgs`-visible sessions.
- **Model/runtime constraints:** local Claude Code CLI/SDK only, custom router via
  `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN`; do not enable nonessential traffic
  by default (explicit nonessential-traffic hardening is caller-side environment),
  telemetry and auto-update disabled by default; no custom `CLAUDE_CONFIG_DIR`.
- **Security baseline:** loopback or Tailscale-only binding by default with no
  daemon-side token; remote access through an authenticating TLS reverse proxy (nginx)
  forwarding the external `Host`; CSRF guards (Host/Origin/JSON content-type) on
  mutating API requests; redaction of secrets in logs/captures; no secrets in the repo.
- **Operational baseline:** daemon suitable for running as a user service; documented
  start/stop/log handling; repeatable tests for protocol, connect/disconnect,
  prompt resolution, `/bgs` visibility, and redaction.
- **Spike carry-over:** existing Phase 0 capture tooling and documentation remain
  available as evidence and as a basis for verification, clearly marked as experimental.

### 5.2 Out of scope (MVP and explicit non-goals)

- Replacing or forking the official extension chat UI with a standalone UI.
- Patching, modifying, or reverse-engineering the official extension bundle.
- Building another agent loop, model proxy, router, provider, or tool runtime.
- Any dependency on Anthropic accounts or services: login, Remote Control, cloud
  sessions, Channels, telemetry, auto-update, hosted storage.
- Multi-user, team, multi-tenant, or public internet hosting.
- Public port exposure; web UI must stay localhost/Tailscale-only unless a future
  explicit security decision changes this.
- Rich web/mobile features: file browsing/editing, terminal, model/provider selection
  or configuration, session stop/delete/interrupt controls, analytics, notifications,
  or admin settings.
- Reimplementing or attaching to the original `/bg` ownership model: moving sessions
  into the built-in Claude Code background daemon/agent view, `claude agents`/`attach`
  behavior, or `session_held_by_background` conflict handling. `/bgs` only toggles web
  UI visibility; it does not change session ownership or stop a session.
- Requiring specific behavior after a pending-prompt timeout. The mechanism only needs
  to keep pending prompts available while the session worker is alive; no idle-timeout
  expiration policy is required for MVP. (The current prototype has no idle timeout.)
- Support for non-Linux host operating systems in the MVP.
- Permanent changes to the user's dotfiles repository or machine settings; temporary
  machine-settings changes require backup/restore and must not be committed.
- Attaching the extension to built-in `/bg` background sessions or replacing the
  wrapper approach with interactive-TUI attachment.
- Guaranteeing arbitrary future extension/CLI protocol features without version
  compatibility work.

## 6. Constraints

- **C1 — Official UI:** the VS Code extension chat panel must remain the desktop client.
- **C2 — No extension patch:** integration must use the supported
  `claudeCode.claudeProcessWrapper` mechanism and extension-compatible stream-json;
  `/bgs` is injected/intercepted at the protocol layer.
- **C3 — Wrapper shape and direnv:** the wrapper is invoked as
  `wrapper <real-claude-binary> <args...>`; it must preserve the existing direnv loading
  (`~/.claude/direnv-load.sh`) and fallback behavior when `$1` is a flag.
- **C4 — Local harness and router:** only the local Claude Code CLI / Agent SDK harness
  may be used; model traffic uses the custom router env vars. No Anthropic account or
  cloud dependency.
- **C5 — Config/transcript paths:** do not set a custom `CLAUDE_CONFIG_DIR`; transcripts
  live under `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`.
- **C6 — Environment/safety:** the machine's settings file may be symlinked into
  dotfiles; back up before temporary changes, restore afterward, never commit dotfiles,
  and do not disrupt active VS Code sessions.
- **C7 — Secrets:** no credentials/tokens in the repo, logs, captures, or test fixtures.
- **C8 — Protocol reality:** extension/CLI protocol behavior is version-sensitive; the
  implementation must be validated against captured traffic and real extension UI, not
  assumptions. In stream-json mode the CLI does not offer the built-in `/bg` slash
  command; `/bgs` must be injected into the `initialize` command list and its user
  frames intercepted by the wrapper. It must not collide with or alter the original
  `/bg` command.
- **C9 — Hardware/runtime:** Linux remote host with the existing official extension and
  CLI; Node.js available (version target to be confirmed).

## 7. Functional requirements

Status: proposed and updated from the 2026-12-28 requirements discussion; still requires
final review.

### FR-1 Extension launch compatibility

- FR-1.1 The wrapper must preserve the existing direnv behavior and binary/argument
  resolution used by the current machine.
- FR-1.2 Starting a new chat in the official extension must work through the wrapper;
  assistant text, tool activity, and normal prompts must stream into the extension.
- FR-1.3 The extension's existing launch flags, workspace cwd, environment (including
  custom router variables and direnv vars), and hooks must reach the worker without
  breaking extension behavior. The wrapper must not export or default
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`; a caller-provided value passes through
  unchanged. `DISABLE_TELEMETRY=1` and `DISABLE_AUTOUPDATER=1` remain defaults.
- FR-1.4 With `CSB_DAEMON_AUTOSTART=0`, if the wrapper cannot connect to the daemon it
  falls back to direct execution of the real CLI with the same args, cwd, env, stdio,
  signals, and exit status (one stderr diagnostic; no daemon spawn). Fallback applies
  only to pre-attach connection failure, not post-connect handshake errors; the
  degraded session has no persistence, web UI, `/bgs`, or shared prompts and is not
  adopted by a later daemon.

### FR-2 Daemon-owned sessions

- FR-2.1 The daemon must own one canonical worker process per session shared by the
  extension wrapper and the web UI, and keep it running independently of any extension
  wrapper/client connection.
- FR-2.2 Disconnecting or killing the extension wrapper/extension host, or sleeping the
  laptop, must not terminate an in-progress turn or the worker; the turn must be able to
  complete and be recorded. Unresolved control requests must remain available in daemon
  memory while the worker is alive.
- FR-2.3 Multiple independent sessions/workspaces must be supported concurrently.
- FR-2.4 The daemon must maintain session metadata (ids, cwd, worker status, pending
  prompts, `/bgs` visibility state) and expose it to authorized clients.
- FR-2.5 If a worker exits, the daemon must mark the session accordingly and define
  behavior for later resume/revival or error reporting.
- FR-2.6 The daemon/wrapper must not terminate a remote session that would otherwise
  remain alive on the remote host; session persistence on the remote is independent of
  `/bgs` visibility.

### FR-3 Reattach and resume

- FR-3.1 Reopening/reloading the extension and continuing the conversation with
  `--resume <provider-session-id>` must attach to the live daemon-owned session rather
  than spawning a competing CLI.
- FR-3.2 Prior conversation context must be restored/retained across reattach.
- FR-3.3 No `session_held_by_background` or equivalent held-session failure may occur
  during reattach.
- FR-3.4 Reattach must establish a valid extension-facing handshake and replay or
  bridge required state (including unresolved pending control requests) without
  corrupting the worker's session. This must work whether `/bgs` is on or off.
- FR-3.5 The exact recovery policy for a dead/absent worker on resume (resume from
  transcript vs. report error) must be documented and agreed.
- FR-3.6 Waking the laptop and reconnecting VS Code to the remote host while a
  permission/`AskUserQuestion` request is pending must surface that request in the
  extension again.
- FR-3.7 Revive and live reattach use the latest attach environment and cwd:
  volatile/bridge-internal keys are ignored; a live reattach whose relevant env
  changed unconditionally restarts the worker with `--resume <provider-session-id>`
  using the latest attach values (clearing pending prompts as `worker_exit`,
  interrupting an in-flight turn, preserving `/bgs` state and history, logging changed
  key names only). Transcript-location keys (`CLAUDE_CONFIG_DIR`, `HOME`) never trigger
  a restart and keep their recorded values on resume. The cross-cwd `--resume`
  behavior is verified against the baseline CLI and the resulting cwd policy is
  documented (verified working: latest cwd is used).
- FR-3.8 Restart precondition is a non-null provider session id; if the replacement
  `--resume` fails, the normal worker-error path reports it without silently starting
  a fresh session.

### FR-4 Prompts and shared resolution

- FR-4.1 Permission requests (`can_use_tool`) and `AskUserQuestion` prompts must be
  delivered to the extension, and to connected web clients when the session is
  `/bgs`-visible.
- FR-4.2 Either authorized client can answer; the first valid response wins;
  later/duplicate or invalid responses are ignored/rejected; prompt state is removed or
  shown resolved for all clients.
- FR-4.3 Permission allow/deny semantics must preserve tool input (`updatedInput`
  where applicable) and tool-use identifiers; `AskUserQuestion` must return structured
  answers to the model.
- FR-4.4 Unresolved prompts must survive extension disconnect and `/bgs` visibility
  changes; they must be replayed to a reattached extension client and, for unresolved
  prompts, to the web UI when the session becomes `/bgs`-visible again. Prompts for a
  `/bgs`-hidden session remain answerable in the extension and must not be exposed to
  web clients.
- FR-4.5 The extension's own hook callbacks and other host control requests required
  for normal extension behavior must continue to work.

### FR-5 Mobile/web UI

- FR-5.1 The daemon must serve a phone-first web UI without daemon-side token auth;
  it must bind loopback (or Tailscale-only) and remote access must only go through an
  authenticating TLS reverse proxy (nginx).
- FR-5.2 The UI must list only sessions currently marked `/bgs`-visible by the
  extension, and allow selecting a session.
- FR-5.3 The UI must display message history for the selected session.
- FR-5.4 The UI must display pending permission and `AskUserQuestion` prompts for
  `/bgs`-visible sessions, and allow answering them.
- FR-5.5 The UI must allow exchanging follow-up messages with a live session
  (interactive communication), including viewing resulting responses.
- FR-5.6 The UI must stay within these functions; no extra feature scope without a new
  requirements decision. In particular, no model/provider selection or configuration.
- FR-5.7 `/bgs`-hidden sessions must not appear in the session list or be readable,
  messagable, or prompt-answerable through the web UI/API.

### FR-6 Mobile-to-session messaging

- FR-6.1 Messages sent from the web UI must be delivered to the active/continued
  session as normal user turns, only when the session is `/bgs`-visible.
- FR-6.2 Messages from the web UI must be visible in the extension conversation (live
  when attached, and/or via transcript/history) and recorded in the session transcript.
- FR-6.3 Responses to those messages must be visible in both clients/history.

### FR-7 History

- FR-7.1 The web UI/API must return conversation history consistent with the canonical
  local Claude Code transcript and/or daemon event log, limited to `/bgs`-visible
  sessions.
- FR-7.2 History must include user, assistant, and tool-use context sufficient to
  understand a session without exposing unrelated files/secrets.

### FR-8 Security and privacy

- FR-8.1 The daemon web API/UI must bind loopback (or Tailscale-only) and must not
  require a daemon-side token; non-loopback access must go through an authenticating
  TLS reverse proxy (nginx). Mutating API requests must reject cross-origin browser
  requests (Origin check + JSON content type).
- FR-8.2 Default network binding must be loopback or Tailscale-only; no public port.
- FR-8.3 Logs and captures must redact credentials/tokens and truncate large payloads;
  capture files must stay out of the repo with restrictive permissions.
- FR-8.4 No secrets or user credentials may be committed to git.

### FR-9 Protocol/version compatibility

- FR-9.1 The implementation must be validated against real captured traffic from the
  official extension/CLI and against real extension UI behavior.
- FR-9.2 Protocol handling must tolerate additional/unknown control frames without
  crashing the bridge, and must not corrupt streams.
- FR-9.3 Compatibility expectations for extension/CLI version changes must be
  documented (support range/upgrade process).
- FR-9.4 `/bgs` command injection and interception must tolerate changes in the
  `initialize` command list response shape and avoid duplicating or shadowing built-in
  CLI slash commands.

### FR-10 `/bgs` visibility command

- FR-10.1 `/bgs` must be available in the official VS Code chat through wrapper
  integration: the wrapper adds `bgs` to the extension-facing `initialize` command list
  and intercepts its user frames (`/bgs`, `/bgs on`, `/bgs off`) without forwarding them
  to the worker or model. It must not alter the original `/bg` command.
- FR-10.2 `/bgs` state is per session and defaults to hidden. `/bgs` toggles visibility;
  `/bgs on` and `/bgs off` set it explicitly. The wrapper must return clear status
  feedback in the extension chat.
- FR-10.3 Entering `/bgs` (`on`): the session becomes visible in the web UI and its
  pending prompts, history, and message composer become available to authorized web
  clients. It does not change worker ownership or control.
- FR-10.4 Exiting `/bgs` (`off`): the session is hidden from the web UI/API only. It
  must not stop the worker, cancel an in-flight turn, resolve or deny pending prompts,
  close or detach the extension, delete the transcript, or interrupt the VS Code
  conversation.
- FR-10.5 Visibility can be toggled repeatedly. Re-entering `/bgs` while an unresolved
  pending prompt exists must make that pending prompt visible to the web UI again,
  subject to FR-4.
- FR-10.6 `/bgs` must not move the session into the built-in Claude Code background
  session system, invoke `claude attach`, or trigger `session_held_by_background`.
- FR-10.7 `/bgs status` must report the current session's web UI visibility state
  (visible/hidden) in the extension chat without changing it and without forwarding
  the frame to the worker or model. It is intercepted alongside `/bgs`, `/bgs on`,
  and `/bgs off` and uses the same extension-chat feedback mechanism.
- FR-10.8 The web UI must let the user hide a `/bgs`-visible session from the web UI
  itself (`POST /api/sessions/:id/hide`), with the same semantics as `/bgs off`
  (FR-10.4): worker, in-flight turn, pending prompts, transcript, and extension chat
  stay intact, and the session becomes 404 on all web routes. Un-hide remains
  VS Code `/bgs on` only; no web endpoint re-shows a hidden session.

## 8. Non-functional requirements

- **NFR-1 Reliability:** turn execution must survive extension/wrapper disconnects and
  laptop sleep; pending prompts must not be lost while the session worker is alive;
  daemon failures must fail safe and be diagnosable. Pending prompts are in-memory and
  may be lost on daemon restart unless restart recovery is later implemented; this
  limitation must be documented. No idle-timeout expiration of pending prompts is
  required (see 5.2). Daemon restart recovery requirements are a review question below.
- **NFR-2 Security:** loopback binding by default behind an authenticating TLS reverse
  proxy (nginx) for remote access, with no daemon-side token; CSRF guards (Origin check
  + JSON content type) on mutating API requests; least privilege (user service, no
  root); redaction; no secret persistence in repo/logs.
- **NFR-3 Privacy/offline operation:** do not enable nonessential traffic by default
  and have no telemetry, auto-update, cloud calls, or Anthropic service dependencies
  (telemetry and auto-update are disabled by default; explicit
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` hardening is a caller-side environment
  choice); all model traffic goes only to the configured local router via the local
  harness.
- **NFR-4 Performance:** streaming latency should remain comparable to the direct CLI
  path; per-session memory/log buffers must be bounded; concurrent session count is
  small (single-user scale).
- **NFR-5 Compatibility:** official extension UI remains functional without bundle
  patches; Linux host; Node runtime version and CLI/extension support range to be
  confirmed.
- **NFR-6 Maintainability:** clear module boundaries, documented protocol, unit and
  integration tests for reconnect/prompt/redaction/`/bgs` behavior, decisions recorded
  as ADRs.
- **NFR-7 Observability:** local structured logs with secrets redacted; enough detail
  to diagnose attach/detach/reconnect/prompt/`/bgs` issues without logging secret
  payloads.
- **NFR-8 Deployability:** daemon can run as a user service (systemd or equivalent)
  with documented setup; no public exposure; remote access only through the
  authenticating TLS reverse proxy; legacy `web-token` files are obsolete.
- **NFR-9 Mobile usability:** phone-first responsive layout; key actions (allow/deny,
  answer, send, view history) usable with one hand and small viewport.
- **NFR-10 Data handling:** conversation transcripts remain in Claude Code's normal
  `~/.claude` location; daemon-local logs/captures follow retention/size limits.

## 9. Current status of Phase 0 spike artifacts

The following are **experimental evidence**, not the formal implementation:

- `spike/bin/csb-logging-wrapper.sh`, `spike/src/logging-proxy.mjs`,
  `spike/src/drive-cli.mjs`, `spike/test/logging-proxy.test.mjs` — protocol capture
  tooling and its tests.
- `bin/csb-wrapper.sh`, `src/daemon/`, `src/wrapper/`, `src/shared/`, `web/index.html`
  — feasibility prototype tested with fake and real local CLI harnesses.
- `spike/spike-capture-protocol.md`, `spike/research-findings.md` — captured findings.
- `spike/design.md`, `spike/spike-capture-evidence.md`, `spike/handoff.md` — archived
  Phase 0 spike design, sanitized evidence, and prototype handoff.

Spike documents and capture tooling have been moved under `spike/` and marked
experimental so they stay separate from the formal documents in `docs/` (requirements,
roadmap, `docs/superpowers/specs/` and `docs/superpowers/plans/`). Prototype bridge
code remains in its existing paths as existing assets for Spec 1–4.

## 10. Open questions for review

1. **Deployment/topology:** **Resolved (Spec 5, 2026-12-29):** single-user Linux-only
   confirmed; daemon web binds `127.0.0.1:3888` only; remote/phone access goes through
   the user's nginx TLS + auth reverse proxy preserving the external `Host`, reachable
   only via Tailscale IP or SSH tunnel/localhost; no public port; docs-only deployment
   delivery with real systemd/nginx assets owned later by `docker-gitops` (Spec 5
   design §3, §5.2, §6.1).
2. **Daemon resilience:** **Resolved (Spec 5, 2026-12-29):** Option A — in-memory
   sessions/pending prompts/`bgsVisible` with no new persistence; graceful stop and
   crash/reboot terminate workers (`SIGTERM`, 2 s `SIGKILL` fallback); sessions, pending
   prompts, in-flight turns, and `bgsVisible` are lost; the next start cleans stale
   lock/socket; extension `--resume <id>` creates a hidden session from the transcript;
   the web list stays empty until `/bgs on` (Spec 5 design §6.4).
3. **Version support:** **Resolved (Spec 5, 2026-12-29):** Node.js `>=20` (verified
   `20.20.2` and `24.14.0`); extension/CLI baseline `2.1.358`; bridge
   `PROTOCOL_VERSION = 2`; other `2.1.x` best-effort/unverified; upgrade/re-capture
   process in `docs/compatibility.md`; no runtime version gate (Spec 5 design §6.5).
4. **Prompt scope:** **Resolved (Spec 2, 2026-12-28):** web UI answers only permission
   and `AskUserQuestion`; `request_user_dialog`, `hook_callback`, `mcp_message`, and
   unknown control requests stay extension-answerable only (Spec 2 design §5.1 A1).
5. **History scope:** Full transcript vs. recent history? Pagination/limits?
6. **Concurrency/access:** **Resolved (Spec 2, 2026-12-28):** multiple extension windows
   and web clients may attach to the same session; any authorized client may answer
   prompts, first valid response wins, and later/duplicate/invalid/canceled/unknown
   responses are ignored or rejected (Spec 2 design §5.2 B1). Visibility gating remains
   Spec 3.
7. **Session lifecycle APIs:** Confirm web UI has no stop/interrupt/delete controls and
   `/bgs` off is hide-only. Current assumption: mobile may view, answer prompts, and
   exchange messages; no extra lifecycle controls.
8. **Auth/security model:** **Resolved (Spec 4, 2026-12-29):** no daemon token; the
   daemon binds loopback-only and remote access goes through the user's nginx TLS +
   auth reverse proxy; mutating API requests are protected by Host/Origin/JSON
   content-type guards; the old `<state-dir>/web-token` file is obsolete and no longer
   generated (Spec 4 design §5.2, §6.1, §6.9).
9. **Environment provisioning:** **Resolved (Spec 5, 2026-12-29; amended 2026-12-30):**
   workers inherit the extension-attached wrapper environment on each attach (including
   direnv `ANTHROPIC_BASE_URL`/`ANTHROPIC_AUTH_TOKEN` and the telemetry/auto-update
   defaults); the wrapper no longer forces `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`
   (caller-side choice), and reattach/revive use the latest attach env per FR-3.7. The
   daemon service needs only non-secret configuration and no router credentials
   (Spec 5 design §6.1); see
   [requirements-change-2026-12-30.md](requirements-change-2026-12-30.md).
10. **Formal acceptance gate:** Is a manual real-extension UI click-through a mandatory
    gate before formal MVP implementation proceeds?
11. **Spike retention:** **Resolved (Spec 5, 2026-12-29):** keep `spike/` in-repo as
    experimental/archived Phase 0 evidence and capture tooling; no move, tag, or
    deletion; formal docs remain under `docs/` (Spec 5 design §6.7).
12. **Definition of MVP:** Which requirements above are MVP-blocking vs. later phases
    (e.g., daemon restart recovery, service files, compatibility tooling)?
13. **`/bgs` state persistence:** **Resolved (Spec 3, 2026-12-29):** in-memory per
    session; default hidden; persists across worker exit/revive within the same daemon;
    resets hidden on daemon restart or a new resumed session (Spec 3 design §5.3
    C1/C3–C5).
14. **`/bgs` UX details:** **Resolved (Spec 3, 2026-12-29):** toggle `/bgs` plus explicit
    `/bgs on`, `/bgs off`, and `/bgs status`; status feedback is rendered as the full
    synthetic CLI local-command lifecycle in the extension chat, with a post-initialize
    `commands_changed` refresh (Spec 3 design §5.2, §5.4, §6.4).
15. **Visibility control surface:** **Resolved (Spec 3, 2026-12-29; amended by web UI
    hide design, 2026-12-29):** show/toggle/status are controlled from VS Code chat
    `/bgs`; the web UI may additionally hide an already-visible session via
    `POST /api/sessions/:id/hide` (same semantics as `/bgs off`); no web un-hide
    endpoint; the web API enforces visibility server-side (Spec 3 design §5.3 C7/C8,
    [web UI hide design](../superpowers/specs/2026-12-29-web-ui-bgs-off-design.md)).

## 11. Acceptance criteria (to refine after review)

- AC-1: Starting a new chat in the official extension works through the bridge;
  assistant text and tool activity stream normally, with no extension bundle patch;
  `/bgs` appears in the chat command list.
- AC-2: Disconnecting the extension host or sleeping the laptop mid-turn does not
  terminate the remote worker/turn; the turn completes and is recorded; unresolved
  prompts remain available in daemon memory while the worker is alive.
- AC-3: Reopening/resuming the conversation in the extension attaches to the same live
  daemon session, restores context, and does not fail with a held-session error. If a
  permission/`AskUserQuestion` prompt is pending, it is replayed and visible in the
  extension, whether `/bgs` is on or off.
- AC-4: Permission and `AskUserQuestion` prompts appear in the extension; for a
  `/bgs`-visible session they also appear in the web UI. Answering in either resolves
  the prompt for both and returns the proper result to the model. Duplicate/late
  responses are ignored.
- AC-5: A message sent from the web UI enters a `/bgs`-visible session and is visible in
  the extension conversation/history; responses are visible in both.
- AC-6: End-to-end model responses use only the local harness + custom router with no
  Anthropic login/services; telemetry/auto-update are disabled.
- AC-7: Web UI/API binds locally and relies on the nginx TLS + auth layer for remote
  access, rejects cross-origin/non-JSON mutating requests, and no secrets appear in
  repo, logs, or captures.
- AC-8: Daemon remains alive independently and has documented user-service operation;
  machine settings changes are backed up/restored and dotfiles remain untouched.
- AC-9: `/bgs` enters/exits a session from the web UI: after `/bgs on` it is listed,
  readable, answerable, and messagable from the web UI; after `/bgs off` it disappears
  from web UI/API while the worker, transcript, extension conversation, and any pending
  prompts remain intact; re-entering `/bgs` restores web UI visibility and replays an
  unresolved pending prompt if one exists; `/bgs status` reports the current visibility
  state without changing it.
- AC-10: Web UI scope stays limited to session list/history, permission/`AskUserQuestion`
  answering, and message exchange; no model/provider selection or configuration.

## 12. Review checklist

Please confirm or amend:

- [ ] Goals and non-goals match your intent.
- [ ] Scope boundaries (especially `/bgs` visibility semantics, remote session
      persistence, web UI limits, and out-of-scope list) are correct.
- [ ] Functional requirements FR-1..FR-10 cover all required behaviors; add/remove IDs.
- [ ] Non-functional requirements NFR-1..NFR-10 are appropriate.
- [ ] Open questions in section 10 have answers or owners.
- [ ] Draft acceptance criteria are acceptable as the basis for the roadmap.
