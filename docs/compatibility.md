# Version Support and Compatibility

Status: formal compatibility contract for Spec 5 (2026-12-29).

## Baseline and support range

- **Node.js:** `>=20` (verified on `20.20.2` and `24.14.0` at the time of writing).
- **Official Claude Code VS Code extension and CLI:** baseline **`2.1.358`**
  (capture evidence in
  [`spike/spike-capture-evidence.md`](../spike/spike-capture-evidence.md) and
  [`spike/spike-capture-protocol.md`](../spike/spike-capture-protocol.md)).
- **Bridge internal protocol:** `PROTOCOL_VERSION = 2` between wrapper and daemon
  (`src/shared/protocol.mjs`).
- Other `2.1.x` extension/CLI versions are **best-effort/unverified**. Newer major
  versions or protocol-affecting changes require re-validation. There is no runtime
  version gate: the bridge tolerates unknown frames and tolerates command-list shape
  changes rather than refusing to run.

## Integration assumptions

The bridge relies on these extension/CLI behaviors (validated against the baseline):

- The extension invokes the wrapper as `wrapper <real-claude-binary> <args...>` via
  `claudeCode.claudeProcessWrapper`.
- Extension <-> CLI traffic is stream-json NDJSON over stdio.
- The `initialize` response carries a command list; `/bgs` is injected tolerantly
  (skipped with `bgs_command_inject_skipped` when the list is missing, malformed, or
  already contains `bgs`).
- Control requests use `control_request` / `control_response` frames, including
  `can_use_tool` (permission and `AskUserQuestion`), `hook_callback`, `mcp_message`,
  `request_user_dialog`, and `end_session`; cancellation uses
  `control_cancel_request`.
- Resume uses `--resume <provider-session-id>`; session-id matching uses
  `--session-id`.
- Transcripts live at `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`; no custom
  `CLAUDE_CONFIG_DIR` is set.
- After a reload/reopen while an `AskUserQuestion` is pending, the extension webview may
  reconstruct a local replayed question card from the transcript and send its answer as
  user text (`Answering your earlier question "<question>": <answer>` or
  `Answering your earlier questions: - "<question>": <answer> ...`). The daemon
  recognizes this exact text when a matching pending `AskUserQuestion` exists, converts
  it to a canonical `control_response`, and ignores late duplicates after resolution.

## Upgrade and compatibility process

When updating the extension, CLI, or Node.js:

1. Update the extension/CLI (and Node if needed).
2. Run the full test suite: `node --test test/*.test.mjs` (formal) and `npm test`
   (formal + spike/capture tests).
3. Run the real-extension click-through checklist in
   [`spike/handoff.md`](../spike/handoff.md) and
   [`docs/verification/spec5-acceptance.md`](verification/spec5-acceptance.md).
4. Inspect the daemon log for `bgs_command_inject_skipped`, protocol errors, or
   unexpected/unknown control requests.
5. If the protocol shape or behavior changed, re-capture with the spike capture
   tooling (temporary machine-settings backup/restore, sanitized evidence under
   `spike/`, delete raw captures afterwards) and update the baseline, evidence, and
   release notes.

## When to re-capture the protocol

Re-capture protocol evidence when any of these occur:

- Extension/CLI update.
- The `initialize` command list or control-request shapes change.
- `/bgs` injection is skipped or fails.
- Reattach/resume fails, or `session_held_by_background` appears.
- New unknown control requests are observed.
- The extension changes its replayed `AskUserQuestion` card or answer-text format
  (re-verify single-submit reload prompt clearing).
- Unexpected telemetry or auth traffic is observed.

## Offline / no-Anthropic-services check

The wrapper sets these defaults when unset (covered by the wrapper tests in
`test/daemon-bridge.test.mjs`):

- `DISABLE_TELEMETRY=1`
- `DISABLE_AUTOUPDATER=1`

`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` is controlled by the caller environment
(direnv/machine settings); the wrapper neither sets nor overrides it, and a
caller-provided value passes through unchanged. With `ANTHROPIC_BASE_URL` and Claude
Code v2.1.319+, disabling nonessential traffic removes the client-side auto-mode
fallback classifier, so set it explicitly only if strict offline hardening is wanted.

To confirm worker traffic is local-only:

- Verify the worker environment carries `ANTHROPIC_BASE_URL` pointing at the local
  router (e.g. `http://127.0.0.1:3456`) and `ANTHROPIC_AUTH_TOKEN` injected by direnv,
  with no `CLAUDE_CONFIG_DIR`.
- Confirm active worker sockets connect only to the local router, and that no
  Anthropic login, cloud, telemetry, or auto-update traffic occurs.
- See the recorded real-worker env/socket check in
  [`docs/verification/spec1-core-session-bridge.md`](verification/spec1-core-session-bridge.md)
  and capture evidence in
  [`spike/spike-capture-evidence.md`](../spike/spike-capture-evidence.md) and
  [`spike/spike-capture-protocol.md`](../spike/spike-capture-protocol.md). Amendment
  notes for the 2026-12-30 nonessential-traffic default change are recorded there.

## Reattach/revive environment and restart side effects

- New sessions and resumed/new sessions use the attach env as before.
- Revive after worker exit and live reattach use the latest attach env, cwd, args, and
  binary; volatile keys (`PWD`, `OLDPWD`, `SHLVL`, `_`, `SSH_CLIENT`, `SSH_CONNECTION`,
  `XDG_SESSION_ID`, `DIRENV_*`, `BASH_ENV`, `CLAUDE_CODE_MESSAGING_*`,
  `CLAUDE_CODE_SSE_PORT`, `VSCODE_*`, and the listed wrapper-internal `CSB_*` keys) do not count as env changes.
- On a live reattach whose relevant env changed, the daemon stops the old worker and
  starts a replacement with `--resume <provider-session-id>` before completing the
  attach. Pending control requests are cleared and resolved as `worker_exit`, an
  in-flight turn is interrupted, and other attached clients receive `worker_exit`.
  `/bgs` visibility, history, and the provider session id are retained. The daemon log
  records `worker_restart ... changed=<key names>` (names only, never values).
- `CLAUDE_CONFIG_DIR`/`HOME` changes never trigger a restart; a mismatch logs
  `transcript_env_mismatch ... name=<KEY>`, and restarts/revives keep the session's
  recorded values so `--resume` can locate the transcript.
- Cross-cwd `--resume` was verified working on baseline CLI 2.1.358 in a sandbox
  (temp HOME/stub router), so a cwd change uses the latest attach cwd
  (`RESUME_ACROSS_CWD = true`).

## Wrapper fallback when the daemon is unavailable

- Loader flags/args/env parsing is unchanged. With `CSB_DAEMON_AUTOSTART=0`, if the
  initial daemon connect fails with `ENOENT`/`ECONNREFUSED`, the wrapper executes the
  real CLI directly with the same args, cwd, env, stdin/stdout/stderr, signals, and exit
  status, and prints one stderr diagnostic (`running without bridge features ...`).
- Fallback applies only to pre-attach connection failure. Post-connect daemon errors
  (protocol mismatch, error response, attach rejection, attach-time socket close) keep
  the normal error path and never fall back. With autostart enabled, failures after
  auto-spawn keep the existing error behavior and do not fall back.
- A fallback session is unmanaged/degraded: no disconnect survival, web UI, `/bgs`,
  shared prompts, or history; it is not adopted when the daemon returns. The next new
  session attaches normally. SIGKILL cannot be forwarded to the child; this is a
  documented degraded-mode limitation.
