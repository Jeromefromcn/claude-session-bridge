# Requirements Change — Wrapper Compatibility and Operational Fallback

Status: **APPROVED (2026-12-30)**
Date: 2026-12-30
Updated: 2026-12-30
Project: `claude-session-bridge`
Related: [requirements.md](requirements.md), [compatibility.md](../compatibility.md),
[deployment.md](../deployment.md)

> This document proposes changes to the approved requirements after the bridge
> wrapper replaced the previous `~/.claude/claude-direnv-wrapper.sh` as the
> VS Code extension's `claudeCode.claudeProcessWrapper` on 2026-12-29. It does
> not authorize implementation; per `CLAUDE.md`, design/plan approval gates
> still apply.
>
> Revision note (2026-12-30): review resolutions recorded in section 4. The
> three changes are scoped to be minimal, without new opt-in/opt-out switches;
> affected documentation is listed per change.

## 1. Background

The old wrapper only sourced `~/.claude/direnv-load.sh` and `exec`ed the real
Claude Code binary. The bridge wrapper (`bin/csb-wrapper.sh` plus
`src/wrapper/bridge.mjs`) preserves that direnv/argument behavior, but it also:

- exports privacy defaults before starting the worker
  (`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, `DISABLE_TELEMETRY`,
  `DISABLE_AUTOUPDATER`);
- attaches to the daemon with the wrapper process environment
  (`src/wrapper/bridge.mjs`, `attach.env`);
- requires the daemon to be reachable when `CSB_DAEMON_AUTOSTART=0`.

This surfaced three behavioral differences from the pre-bridge setup:

1. **A1 — forced nonessential-traffic default.** The wrapper sets
   `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="${CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:-1}"`.
   Claude Code treats any non-empty value (including `0`/`false`) as disabling
   feature-flag fetching; from Claude Code v2.1.319, `ANTHROPIC_BASE_URL`
   sessions without feature-flag fetching have no client-side auto-mode fallback
   classifier. On the host this makes auto mode report that it cannot check
   actions and prompts for every checked action. The variable also cannot be
   turned off from the caller environment because `${VAR:-1}` and the
   non-empty semantics both keep it disabled.
2. **A2 — stale session environment on reattach/revive.** The daemon stores
   each session's `env`/`cwd` at creation. Reattaching to a live worker or
   reviving a dead worker with `--resume` keeps that stored environment. Before
   the bridge, reopening a chat spawned a fresh process that re-read direnv, so
   provider-group (router/model `ANTHROPIC_*` environment) switches applied to
   the reopened session. The bridge keeps the old worker alive, so switches only
   affect new sessions.
3. **A3 — hard dependency on the daemon.** With
   `CSB_DAEMON_AUTOSTART=0`, the wrapper fails to start a session when the
   daemon is not running. The old wrapper had no daemon dependency and always
   started the real binary.

## 2. Proposed requirement changes

### RC-1 (A1) — Do not force `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` by default

**Affects:** wrapper env defaults (`bin/csb-wrapper.sh`); FR-1.3; NFR-3;
`requirements.md` §5.1 and §10 item 9; `docs/compatibility.md` offline check;
`docs/deployment.md` env notes; `docs/verification/spec1-core-session-bridge.md`
and `docs/verification/spec5-acceptance.md` (amendment notes; do not rewrite
historical records); wrapper tests.

Requirement:

- The wrapper MUST NOT export or default
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` when it is unset in the incoming
  environment/direnv. It MUST pass through any value explicitly set by the
  caller (direnv, wrapper caller, or machine settings) unchanged.
- No bridge-level opt-in switch (`CSB_*` env or wrapper option) is added by
  this change. Users who want strict offline hardening set
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` explicitly in their direnv or
  machine settings, where router settings already live. A future `CSB_*` opt-in
  can be added without breaking this contract.
- `DISABLE_TELEMETRY=1` and `DISABLE_AUTOUPDATER=1` defaults remain unchanged
  (they do not alter Claude Code permission behavior and NFR-3 still requires
  telemetry and auto-update to be off by default). Callers can still set
  non-empty values to override them.
- NFR-3 and offline wording MUST be amended from "disable nonessential
  traffic" as an unconditional default to "do not enable nonessential traffic
  by default and have no Anthropic account/service dependency"; explicit
  nonessential-traffic hardening is a caller-side environment choice.
- Documentation (including the privacy/offline section of `compatibility.md`
  and deployment notes) MUST state the interaction: with
  `ANTHROPIC_BASE_URL` and Claude Code v2.1.319+, disabling nonessential
  traffic removes the client-side auto-mode fallback classifier.
- Workers already running keep their original environment until they exit or
  are replaced (RC-2); only newly created/restarted workers observe the new
  default.

Rationale: the bridge's privacy goal justifies not *enabling* nonessential
traffic by itself, but it does not justify silently changing Claude Code
permission behavior in a way the caller cannot override. Users who want
auto-mode fallback during the transition window (before 2027-02-16) need the
variable unset; users who want strict offline behavior can set it explicitly
in the same environment that already provides the router variables. This
restores pre-bridge behavior; it is not a durable fix for auto mode behind a
non-Claude gateway. Adding a bridge-level opt-in now would duplicate an
existing caller-side mechanism for a single-user self-hosted tool.

Acceptance criteria:

- With the variable truly unset in the wrapper's incoming environment (the
  test deletes the key from the child environment rather than passing an empty
  string), a wrapper-started worker does not contain
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`.
- With the variable set in the incoming env (for example via direnv), the
  worker receives the identical value, including values such as `0` or `1`.
- With `DISABLE_TELEMETRY`/`DISABLE_AUTOUPDATER` unset, the worker still
  receives `1`; caller-provided values pass through unchanged.
- No bridge-level opt-in env or wrapper option is introduced.
- `compatibility.md`, `deployment.md`, `requirements.md` (NFR-3 and open
  question 9), verification-record amendment notes, and wrapper tests are
  updated to match the chosen default.

### RC-2 (A2) — Latest attach environment/cwd applies to reattached sessions

**Affects:** daemon attach/revive handling (`src/daemon/daemon.mjs`,
`src/daemon/session.mjs`); FR-2.5, FR-3; `requirements.md`; `deployment.md` and
`compatibility.md` notes on restart side effects; session tests.

Definitions for this change:

- **Relevant environment:** the attach `env` after excluding volatile or
  bridge-internal keys that can change between invocations without changing
  worker behavior (at minimum `PWD`, `OLDPWD`, `SHLVL`, `_`, wrapper/test
  internals such as `CSB_*`; the exact ignore-list is fixed in the design
  doc). An ignore-list is preferred over a whitelist so new provider variables
  are not missed. Only key **names** of differing variables may be logged;
  values/tokens are never logged.
- **cwd change:** handled separately from env change. The transcript lives
  under `~/.claude/projects/<encoded-cwd>/`, so resuming a provider session id
  from a different cwd is not known to work. The design/plan phase MUST verify
  this behavior against the baseline CLI before enabling any restart path for
  a cwd change. Until verified, a cwd mismatch MUST NOT trigger an automatic
  live-worker restart; it MUST be handled explicitly and documented (for
  example log a warning and keep the session's recorded cwd), never silently.

Requirement:

- On creating a new session, the session uses the attach `env` and `cwd` as
  today.
- On reviving a dead worker with `--resume`, the daemon MUST spawn the worker
  with the latest attach `env`, `cwd`, `realBinary`, and args (with the
  session's provider session id as `--resume`), not the original session's
  captured values.
- On reattaching to a live worker:
  - If the relevant env is unchanged, reattach behavior is unchanged: no
    restart, no pending-prompt loss.
  - If the relevant env changed, the daemon MUST restart the worker with
    `--resume <provider-session-id>` using the latest attach env/cwd/args.
    The restart is unconditional (no deferral until turn completion, no
    opt-out switch in this change); this matches pre-bridge reopen semantics.
    Sequence: stop the old worker (`SIGTERM`, existing 2 s `SIGKILL`
    fallback), wait for exit, spawn the replacement, then complete the attach
    (`attach_ok`) so the reattaching client's buffered `initialize` frame
    reaches the new worker.
  - Side effects on restart: pending control requests are cleared and
    resolved as `worker_exit`, an in-flight turn is interrupted, and other
    concurrently attached clients receive `worker_exit`. `/bgs` visibility,
    session metadata, and history stay on the session. The daemon log records
    the restart with redacted changed-key names.
- If the attach `cwd` differs from the recorded cwd, apply the verified cwd
  policy above; do not leave the requirement ambiguous at implementation time.
- **Transcript-location environment (`CLAUDE_CONFIG_DIR`, `HOME`) is not a
  restart trigger.** Switching an existing session's transcript root is
  unsupported (C5 forbids a custom `CLAUDE_CONFIG_DIR`). The daemon MUST NOT
  restart a live worker solely because these values changed; it MUST log a
  mismatch with key names only, and when a restart/revive is triggered by other
  env changes it MUST preserve the session's recorded values for these keys so
  `--resume` can still locate the transcript. New sessions use the latest
  attach values as today.
- The restart precondition is a non-null provider session id. That id may be
  known from `--session-id` before the worker's `initialize` completes; if the
  replacement `--resume` then fails (for example no transcript yet), the
  normal worker-error path reports it. Do not silently start a fresh session.

Rationale: provider-group (router/model `ANTHROPIC_*` environment) switches are
a supported deployment pattern; the bridge should not make an already-reopened
chat keep using credentials/provider settings that the user has switched away
from. Transcript-location variables are excluded because moving the transcript
root would make `--resume` unable to find existing history. Unconditional
restart is simple and predictable; conditional rules (wait for idle,
conditional on pending prompts) create hidden state and surprising behavior
for a rare interruption case.

Acceptance criteria:

- Reattach with changed relevant env restarts the worker with the new env and
  `--resume <provider-session-id>`, keeping the provider session id and
  history.
- Revive after worker exit uses the latest attach env/cwd/args.
- Reattach with identical env/cwd does not restart the worker or drop pending
  prompts.
- Changes to excluded volatile keys alone do not trigger a restart.
- Changes to `CLAUDE_CONFIG_DIR`/`HOME` alone do not trigger a restart; a
  restart/revive triggered by other env keeps the recorded values for those
  keys and logs the mismatch without values.
- Daemon log names the changed env keys without recording values/tokens.
- Tests cover changed env, unchanged env, volatile-only differences,
  transcript-location env, and revive with new env.
- The cross-cwd `--resume` behavior is verified and the resulting cwd policy
  is documented; docs record the restart side effects.

### RC-3 (A3) — Direct-exec fallback when the daemon is unavailable

**Affects:** wrapper/daemon-connect handling (`src/wrapper/bridge.mjs`,
`bin/csb-wrapper.sh`); FR-1; `deployment.md`; `compatibility.md`; wrapper
tests.

Requirement:

- When the wrapper cannot connect to the daemon (`ENOENT`/`ECONNREFUSED`) and
  daemon autostart is disabled (`CSB_DAEMON_AUTOSTART=0`), it MUST fall back
  to executing the real Claude Code binary with the same arguments, cwd, and
  environment, instead of failing the session. The fallback is always on in
  this condition; no additional gating setting is added.
- Fallback applies only to pre-attach connection failure. If a daemon
  connection was established but the handshake fails (protocol mismatch,
  daemon error response, attach rejection, or socket close after attach), the
  wrapper MUST NOT fall back and keeps current error behavior.
- The fallback MUST NOT spawn an unmanaged daemon and MUST emit exactly one
  clear diagnostic line on stderr that the session is running without bridge
  features (no daemon-owned persistence, no web UI, no `/bgs`, no shared
  prompts). Stdout is reserved for the stream-json protocol and MUST NOT
  carry diagnostics.
- All stdin bytes received before the fallback decision MUST be preserved and
  forwarded to the child; stdout, stderr, termination signals, and exit
  status MUST be passed through faithfully.
- When autostart is enabled, existing auto-spawn behavior remains; connection
  failures after a spawn attempt keep their current error behavior.
- The fallback is a degraded mode. A fallback session stays unmanaged for its
  lifetime and is not adopted when the daemon returns; after a daemon restart
  or a new wrapper invocation, the next session attaches to the daemon as
  normal.
- Existing wrapper failures unrelated to daemon reachability (for example,
  missing Node.js or missing Claude binary) keep their current behavior.

Rationale: the bridge is an enhancement; an outage of its daemon should not
make the official extension unusable on the host. Direct exec preserves the
pre-bridge startup guarantee while keeping systemd-managed daemon ownership
uncompromised. Gating the fallback behind another setting would defeat the
purpose when the daemon is down and the user cannot easily change env.

Acceptance criteria:

- With no daemon listening and `CSB_DAEMON_AUTOSTART=0`, a wrapper invocation
  runs the real binary's stdin/stdout exchange successfully—including input
  sent before the connection failure—and propagates the child's exit status;
  it does not start a daemon.
- The stderr diagnostic is present exactly once, and stdout contains only the
  real binary's output.
- With a reachable daemon whose handshake fails, no fallback occurs.
- With autostart enabled, existing daemon auto-spawn tests remain green.

## 3. Explicitly unchanged / out of scope

- Direnv loading, argument forwarding, and `$1` binary/flag fallback remain as
  required by FR-1.1 and C3.
- Session survival across extension disconnect/reload remains a bridge feature
  (FR-2.2); closing a chat still does not terminate the worker.
- `DISABLE_TELEMETRY=1` and `DISABLE_AUTOUPDATER=1` defaults are not changed by
  this document.
- No bridge-level opt-in/opt-out switches are introduced: offline hardening is
  caller-side env (RC-1); no restart-deferral switch (RC-2); fallback is
  ungated when autostart is disabled and connect fails (RC-3).
- The daemon still owns workers; `systemctl --user restart` still ends live
  workers, and live worker environment cannot be hot-swapped without the RC-2
  restart path. Restarting a live worker drops its pending prompts and
  interrupts its in-flight turn; fallback sessions have no daemon features and
  no `/bgs`.
- Server-side auto-mode review remains out of scope (gateway + non-Claude
  upstream cannot provide it); this document does not attempt to restore it.
- No changes to `docker-gitops` deployment configuration are part of this
  change; it only provides default behavior that the deployment repo may
  choose to complement with caller-side env.

## 4. Review resolutions (2026-12-30)

These resolutions reflect the 2026-12-30 discussion and are incorporated into
the RC requirements above. Design and plan were approved and implemented on
2026-12-30 and verified in
[change-2026-12-30-wrapper-compatibility.md](../verification/change-2026-12-30-wrapper-compatibility.md).

1. **RC-1:** Remove the variable default entirely; do not add a bridge-level
   opt-in. Offline hardening is set explicitly in direnv/machine env.
2. **RC-2:** Restart a live worker unconditionally when the relevant attach env
   changes (ignore-list comparison; log redacted key names). No deferral
   switch. Verify cross-cwd `--resume` behavior in design before allowing a
   cwd change to trigger a restart. Transcript-location keys (`CLAUDE_CONFIG_DIR`,
   `HOME`) are never restart triggers and keep recorded values on resume.
3. **RC-3:** Direct-exec fallback is always on when autostart is disabled and
   the daemon connection fails; it does not cover post-connect handshake
   errors.
4. **RC-1/RC-2:** Keep the `DISABLE_TELEMETRY=1` and `DISABLE_AUTOUPDATER=1`
   defaults unchanged.
5. **Open design task:** verify `--resume <provider-session-id>` from a
   different cwd against the baseline CLI and record the resulting cwd policy.
