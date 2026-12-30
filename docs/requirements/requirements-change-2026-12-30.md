# Requirements Change — Wrapper Compatibility and Operational Fallback

Status: **DRAFT — proposed for review; not approved and not implemented**
Date: 2026-12-30
Project: `claude-session-bridge`
Related: [requirements.md](requirements.md), [compatibility.md](../compatibility.md),
[deployment.md](../deployment.md)

> This document proposes changes to the approved requirements after the bridge
> wrapper replaced the previous `~/.claude/claude-direnv-wrapper.sh` as the
> VS Code extension's `claudeCode.claudeProcessWrapper` on 2026-12-29. It does
> not authorize implementation; per `CLAUDE.md`, design/plan approval gates
> still apply.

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
   provider-group and `CLAUDE_CONFIG_DIR` switches applied to the reopened
   session. The bridge keeps the old worker alive, so switches only affect new
   sessions.
3. **A3 — hard dependency on the daemon.** With
   `CSB_DAEMON_AUTOSTART=0`, the wrapper fails to start a session when the
   daemon is not running. The old wrapper had no daemon dependency and always
   started the real binary.

## 2. Proposed requirement changes

### RC-1 (A1) — Do not force `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` by default

**Affects:** wrapper env defaults; NFR-3; FR-1; `docs/compatibility.md` offline
check; wrapper tests.

Requirement:

- The wrapper MUST NOT export or default
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` when it is unset in the incoming
  environment/direnv. It MUST pass through any value explicitly set by the
  caller (direnv, wrapper caller, or machine settings) unchanged.
- `DISABLE_TELEMETRY=1` and `DISABLE_AUTOUPDATER=1` defaults may remain unless
  separately reviewed; this change is scoped to the variable that alters
  Claude Code product behavior (feature flags, auto-mode fallback classifier).
- If an offline-hardening opt-in is still wanted, it MUST be an explicit
  bridge-level configuration (for example, a `CSB_*` env or wrapper option)
  that sets the variable intentionally and is documented as changing Claude
  Code feature behavior. It MUST NOT be the implicit default.
- Documentation (including the privacy/offline section of `compatibility.md`
  and deployment notes) MUST state the interaction: with
  `ANTHROPIC_BASE_URL` and Claude Code v2.1.319+, disabling nonessential
  traffic removes the client-side auto-mode fallback classifier.

Rationale: the bridge's privacy goal justifies not *enabling* nonessential
traffic by itself, but it does not justify silently changing Claude Code
permission behavior in a way the caller cannot override. Users who want
auto-mode fallback during the transition window (before 2027-02-16) need the
variable unset; users who want strict offline behavior can set it explicitly.
This restores pre-bridge behavior; it is not a durable fix for auto mode behind
a non-Claude gateway.

Acceptance criteria:

- With the variable unset, a wrapper-started worker does not contain
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`.
- With the variable set in the incoming env (for example via direnv), the
  worker receives the same value.
- An explicit opt-in, if implemented, sets the variable to `1` and is covered
  by a test.
- `compatibility.md` and wrapper tests are updated to match the chosen default.

### RC-2 (A2) — Latest attach environment/cwd applies to reattached sessions

**Affects:** daemon attach/revive handling; FR-3; session tests.

Requirement:

- On creating a new session, the session uses the attach `env` and `cwd` as
  today.
- On reviving a dead worker with `--resume`, the daemon MUST spawn the worker
  with the latest valid attach `env` and `cwd`, not the original session's
  captured values.
- On reattaching to a live worker whose attach `env` or `cwd` differs from the
  session's recorded values, the daemon MUST NOT silently keep the stale
  environment. It MUST restart the worker with `--resume` using the new
  `env`/`cwd` (matching pre-bridge reopen semantics), or expose an explicit,
  documented configuration choice for deferring the restart. Pending
  control requests are handled as on worker exit (cleared/broadcast) and the
  reason is recorded in the daemon log.
- If the attach `env`/`cwd` is unchanged, reattach behavior is unchanged.

Rationale: provider-group and `CLAUDE_CONFIG_DIR` switches are a supported
deployment pattern; the bridge should not make an already-reopened chat keep
using credentials/provider settings that the user has switched away from. An
explicit opt-out may be kept for operators who prefer uninterrupted live
sessions.

Acceptance criteria:

- Reattach with changed env/cwd results in a worker running with the new
  values (or the documented configured alternative), and the session keeps its
  provider session id via `--resume`.
- Revive after worker exit uses the latest attach env/cwd.
- Reattach with identical env/cwd does not restart the worker or drop pending
  prompts.
- Tests cover both changed and unchanged env cases; docs record the restart
  side effects.

### RC-3 (A3) — Direct-exec fallback when the daemon is unavailable

**Affects:** wrapper/daemon-connect handling; FR-1; `deployment.md`; wrapper
tests.

Requirement:

- When the wrapper cannot connect to the daemon and daemon autostart is
  disabled (`CSB_DAEMON_AUTOSTART=0`), it MUST fall back to executing the real
  Claude Code binary with the same arguments, cwd, and environment, instead of
  failing the session.
- The fallback MUST NOT spawn an unmanaged daemon and MUST emit a clear
  diagnostic on stderr that the session is running without bridge features
  (no daemon-owned persistence, no web UI).
- When autostart is enabled, existing auto-spawn behavior remains; connection
  failures after a spawn attempt keep their current error behavior.
- The fallback is a degraded mode; after a daemon restart or wrapper exit, the
  next session attaches to the daemon as normal.

Rationale: the bridge is an enhancement; an outage of its daemon should not
make the official extension unusable on the host. Direct exec preserves the
pre-bridge startup guarantee while keeping systemd-managed daemon ownership
uncompromised.

Acceptance criteria:

- With no daemon listening and `CSB_DAEMON_AUTOSTART=0`, a wrapper invocation
  runs the real binary's stdin/stdout exchange successfully and does not start
  a daemon.
- The stderr diagnostic is present once.
- With autostart enabled, existing daemon auto-spawn tests remain green.

## 3. Explicitly unchanged / out of scope

- Direnv loading, argument forwarding, and `$1` binary/flag fallback remain as
  required by FR-1.1 and C3.
- Session survival across extension disconnect/reload remains a bridge feature
  (FR-2.2); closing a chat still does not terminate the worker.
- `DISABLE_TELEMETRY=1` and `DISABLE_AUTOUPDATER=1` defaults are not changed by
  this document.
- The daemon still owns workers; `systemctl --user restart` still ends live
  workers, and live worker environment cannot be hot-swapped without the
  RC-2 restart path.
- Server-side auto-mode review remains out of scope (gateway + non-Claude
  upstream cannot provide it); this document does not attempt to restore it.
- No changes to `docker-gitops` deployment configuration are part of this
  change; it only provides default behavior and any opt-in knob that the
  deployment repo may choose to set.

## 4. Open questions for review

1. RC-1: remove the variable default entirely, or keep an explicit opt-in
   (name and mechanism: wrapper env, `CSB_*`, or configuration file)?
2. RC-2: should env/cwd changes restart a live worker unconditionally, or only
   when no turn is in flight and no pending prompts exist? What should the
   default be?
3. RC-3: should direct-exec fallback be always on when autostart is disabled,
   or gated behind an explicit wrapper setting?
4. Are `DISABLE_TELEMETRY` and `DISABLE_AUTOUPDATER` defaults acceptable to
   keep as-is for this change?
