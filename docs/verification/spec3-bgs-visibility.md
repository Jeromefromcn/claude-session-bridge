# Spec 3 — `/bgs` Visibility Command Verification

- Date: 2026-12-29
- Branch: `spec3-bgs-visibility`
- Node: `v20.20.2`
- CLI/extension baseline: `2.1.358`
- Spec: [design](../superpowers/specs/2026-12-29-bgs-visibility-design.md)
- Plan: [implementation plan](../superpowers/plans/2026-12-29-bgs-visibility.md)

## Automated verification

### Commands and results

| Command | Result | Notes |
|---|---|---|
| `node --test test/*.test.mjs` | **PASS** — 93 tests, 93 pass, 0 fail (exit 0) | Formal suite: `protocol.test.mjs` (6), `prompts.test.mjs` (14), `bgs.test.mjs` (10), `daemon-bridge.test.mjs` (54), `web-api.test.mjs` (9). |
| `npm test` | **PASS** — 99 tests, 99 pass, 0 fail (exit 0) | Formal suite plus `spike/test/*.test.mjs` (6). |

### Covered automated scenarios

- **Command parsing** (`test/bgs.test.mjs`): `/bgs`, `/bgs on`, `/bgs off`, `/bgs status` with surrounding/internal whitespace; invalid `/bgs foo`, `/bgs on now`; non-matches `/bgsomething`, `/bg on`, normal text, wrong frame type/role, nested `parent_tool_use_id`, mixed non-text blocks, tool-result-only content; string content accepted.
- **Initialize injection** (`test/bgs.test.mjs`, `test/daemon-bridge.test.mjs`): appends one non-builtin `bgs` descriptor after existing commands without touching `compact`/`bg` entries; existing `bgs` by name or alias is not duplicated (`reason=present`); missing/non-object payload or non-array `commands` is untouched (`reason=shape`) and emits no `commands_changed`; reinitialize responses are injected and refreshed; `get_settings` responses with a `commands` field are not injected; `commands_changed` carries the full single-`bgs` list; `PROTOCOL_VERSION` remains 2.
- **Interception and synthetic lifecycle** (`test/daemon-bridge.test.mjs`): `/bgs` family frames are not written to the worker and not recorded as session events; each command emits the ordered six-frame sequence `command_lifecycle` queued → started → `user` replay (`isReplay:true`) → synthetic `assistant` (`model:"<synthetic>"`, `local_command_source`, `local_command_run`) → `result` (`num_turns:0`, `local_command:"bgs"`, `user_message_uuid`/`user_message_uuids`) → `command_lifecycle` completed; feedback is sent only to the sender connection; missing client `uuid` falls back to a generated shared id; `/bgs foo` returns usage text with no state change; `/bgsomething` is forwarded to the worker as a normal message.
- **Visibility state** (`test/daemon-bridge.test.mjs`): default `bgsVisible:false`; toggle/`on`/`off` idempotent; `status` updates neither state nor `updatedAt`; `/bgs on` as the first action without a provider session id uses `session_id:""`; state persists across worker exit and revive within one daemon and resets hidden in a new daemon; `/bgs off` mid-turn leaves the worker alive and the slow turn completes; log lines contain only session/client/action/visibility and never raw command or prompt text.
- **Web API enforcement** (`test/web-api.test.mjs`): hidden session omitted from `GET /api/sessions`; `GET` detail, `POST messages`, `POST respond` all return `404 {"error":"session not found"}` with no worker/pending side effects; after `/bgs on`, list contains the session with `bgsVisible:true`, detail returns history and pending prompts, history excludes synthetic `/bgs` frames; `/bgs off` hides it again while pending requests remain in the daemon store; `/bgs on` replays the unresolved pending prompt; web answer resolves it; web-origin `/bgs off` message is forwarded to the worker as a normal message and does not toggle visibility.

## Real-extension probe evidence (design §4.2)

A temporary probe wrapper outside the repo passed frames through to real CLI/extension
`2.1.358` and verified, with machine settings backed up and restored and dotfiles
untouched:

- an injected non-builtin `bgs` descriptor in the initialize `commands` array made the
  extension recognize `/bgs` and send a normal `type:"user"` stream-json frame;
- the synthetic local-command lifecycle (`command_lifecycle` queued/started, `user`
  replay, synthetic `assistant`/`result`, `command_lifecycle` completed) rendered as
  command output (`↳` result, copy button, timestamp), not as a model reply, and cleared
  the Queued user bubble for mid-turn commands;
- a synthetic `system` `commands_changed` frame after initialize refreshed the already
  running extension's cached slash command list so `/bgs` appeared in the `/` menu;
- synthetic feedback worked as the first action in a new chat before a provider
  session id existed, and `/bgs` frames were not forwarded to the worker.

## Manual real-extension verification

Status: **PENDING** — the headless session cannot click the VS Code extension webview
to run the click-through against the final daemon build. The implementation follows the
frame shapes verified by the probe above; automated integration tests cover the daemon
and web behavior.

### Checklist to run in VS Code UI

1. Back up `~/.vscode-server/data/Machine/settings.json` with `cp -a` (symlink backup);
   replace the symlink with a regular copy of its dotfiles target containing only
   `claudeCode.claudeProcessWrapper` pointed at
   `/home/ubuntu/jerome/claude-session-bridge/bin/csb-wrapper.sh`; do not edit dotfiles.
2. Start the daemon/web (or let the wrapper auto-start it) and open a new chat in the
   official extension.
3. Verify `/` slash menu shows `bgs` without displacing `bg`/other commands, including
   on an already-running extension via `commands_changed`.
4. Verify `/bgs status` initially reports hidden; `/bgs on` shows
   `bgs: on — visible in the web UI`; `/bgs` toggles; `/bgs off` shows
   `bgs: off — hidden from the web UI`; repeated toggles work.
5. Verify session appears in web UI/API only while visible; send a web message and
   confirm extension/history; create a permission/`AskUserQuestion` prompt and answer it
   from web.
6. Send `/bgs off` during an in-flight turn and with a pending prompt: feedback appears
   immediately, no stuck Queued bubble, turn completes, pending prompt remains
   answerable in extension; `/bgs on` makes the unresolved pending prompt visible in
   web again; direct API access while hidden returns 404.
7. Restore the exact settings symlink (`mv -f` backup) and verify `readlink -f` resolves
   to the dotfiles target and dotfiles are unchanged.

### Current machine state

- Machine settings were not modified during implementation:
  `readlink -f ~/.vscode-server/data/Machine/settings.json` resolves to
  `/home/ubuntu/jerome/docker-gitops/vps_oracle/dotfiles/vscode/machine-settings.json`.
- No secrets, tokens, or temporary settings were written to the repository.

## Overall result

**Automated: PASS.** **Manual real-extension checklist: pending** (needs a user at the
VS Code UI; steps above).
