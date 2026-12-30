# Changelog

All notable changes to this project are documented here. Format follows
[Keep a Changelog](https://keepachangelog.com/); this project adheres to
[Semantic Versioning](https://semver.org/).

## [0.1.0] - Unreleased

### Added
- Core session bridge (Spec 1): wrapper preserving direnv behavior and offline
  environment defaults; daemon-owned canonical Claude Code CLI worker per session;
  disconnect survival, reattach/resume without competing workers; session metadata
  and list/info daemon protocol.
- Shared prompt/control-request handling (Spec 2): per-session pending prompt store
  and classification; first-valid-response resolution broadcast; cancel handling and
  passthrough for extension host control requests; canonical pending view and
  `list_pending` protocol message.
- Prototype phone-first web UI and minimal web API (token auth, history, messaging,
  pending prompt answering).
- `/bgs` visibility command (Spec 3): injected into the extension-facing `initialize`
  command list; `/bgs`, `/bgs on`, `/bgs off`, and `/bgs status` intercepted with
  synthetic extension-chat feedback; per-session `bgsVisible` (default hidden) with
  server-side web API filtering and pending prompt replay on re-enable.
- Minimal token-free mobile web UI/API (Spec 4): loopback-only API behind nginx TLS +
  auth, Host/Origin/JSON-content-type CSRF guards, bounded paginated transcript history,
  pending permission/`AskUserQuestion` cards, and follow-up message composer.
- Web UI hide action: `POST /api/sessions/:id/hide` and a Hide button on the session
  detail view hide a `/bgs`-visible session with `/bgs off` semantics; the UI returns
  to the session list and reminds the user to run `/bgs on` in VS Code to show it again.
- Hardening, deployment and compatibility (Spec 5): bounded rotating redacted daemon
  log (5 MiB active, 3 rotated files, `0600`/`0700` permissions); wrapper auto-spawn
  passes `--log`; lifecycle diagnostics (`daemon_start`, `worker_stop_requested`,
  `daemon_stopped`, fatal error handlers); state-dir permission normalization; capture
  proxy size cap (`CSB_CAPTURE_MAX_BYTES`, one `capture_truncated` marker); web UI
  pending prompts moved next to the composer with scroll-on-new; docs-only deployment
  and operations guide; version compatibility and spike retention docs; Spec 5
  acceptance record.
- Open-source repository documentation and metadata: MIT license, contributing and
  security guides, changelog, and GitHub issue/PR templates.
- Open-source repository completion: GitHub Actions CI (tests on Node 20/24, shellcheck),
  Dependabot for GitHub Actions, GitHub repository topics, and `SECURITY.md` aligned
  with the token-free loopback web model.

### Changed
- Wrapper no longer forces `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`;
  `DISABLE_TELEMETRY=1` and `DISABLE_AUTOUPDATER=1` defaults remain, and explicit
  nonessential-traffic hardening is caller-side env.
- Reattach/revive use the latest attach environment and cwd: volatile/internal keys are
  ignored, live env changes restart the worker via `--resume` (pending cleared as
  `worker_exit`, in-flight turn interrupted, `/bgs` state kept), and transcript-location
  keys (`CLAUDE_CONFIG_DIR`, `HOME`) never trigger a restart and keep recorded values.
- Cross-cwd `--resume` verified working on baseline CLI 2.1.358 (sandboxed probe);
  cwd policy uses the latest attach cwd.
- With `CSB_DAEMON_AUTOSTART=0` and an unreachable daemon (pre-attach connect failure),
  the wrapper falls back to direct CLI execution with one stderr diagnostic and no
  daemon spawn; handshake errors still fail without fallback.

### Fixed
- Ignore `SSH_CLIENT`, `SSH_CONNECTION`, and `XDG_SESSION_ID` plumbing env changes on
  reattach so SSH/session reconnects do not trigger spurious worker restarts; skip
  reviving a dead worker while the daemon is shutting down; cover `ECONNREFUSED`
  stale-socket wrapper fallback with a test.
- Answered prompts broadcast `control_cancel_request` to all clients, including the
  answering client, so replayed prompts clear after reload.
- Replayed extension `AskUserQuestion` answer text is converted to a canonical
  `control_response` for the matching pending prompt; late duplicates are ignored.
