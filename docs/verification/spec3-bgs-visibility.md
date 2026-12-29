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
| `node --test test/*.test.mjs` | **PASS** — 97 tests, 97 pass, 0 fail (exit 0) | Formal suite: `protocol.test.mjs` (6), `prompts.test.mjs` (14), `bgs.test.mjs` (12), `daemon-bridge.test.mjs` (56), `web-api.test.mjs` (9). |
| `npm test` | **PASS** — 103 tests, 103 pass, 0 fail (exit 0) | Formal suite plus `spike/test/*.test.mjs` (6). |

### Covered automated scenarios

- **Command parsing** (`test/bgs.test.mjs`): `/bgs`, `/bgs on`, `/bgs off`, `/bgs status` with surrounding/internal whitespace; invalid `/bgs foo`, `/bgs on now`; non-matches `/bgsomething`, `/bg on`, normal text, wrong frame type/role, nested `parent_tool_use_id`, mixed non-text blocks, tool-result-only content; string content accepted; extension-injected IDE context blocks (`<ide_opened_file>`, `<ide_selection>`, `<ide_diagnostics>`) ignored before matching while non-text blocks still return null; queued slash-command trailing-slash form (`/bgs/ on`, `/bgs/ off`, `/bgs/ status`, `/bgs/`) accepted and `/bgs/foo` rejected.
- **Initialize injection** (`test/bgs.test.mjs`, `test/daemon-bridge.test.mjs`): appends one non-builtin `bgs` descriptor after existing commands without touching `compact`/`bg` entries; existing `bgs` by name or alias is not duplicated (`reason=present`); missing/non-object payload or non-array `commands` is untouched (`reason=shape`) and emits no `commands_changed`; reinitialize responses are injected and refreshed; `get_settings` responses with a `commands` field are not injected; `commands_changed` carries the full single-`bgs` list; `PROTOCOL_VERSION` remains 2.
- **Interception and synthetic lifecycle** (`test/daemon-bridge.test.mjs`): `/bgs` family frames are not written to the worker and not recorded as session events; each command emits the ordered six-frame sequence `command_lifecycle` queued → started → `user` replay (`isReplay:true`) → synthetic `assistant` (`model:"<synthetic>"`, `local_command_source`, `local_command_run`) → `result` (`num_turns:0`, `local_command:"bgs"`, `user_message_uuid`/`user_message_uuids`) → `command_lifecycle` completed; feedback is sent only to the sender connection; missing client `uuid` falls back to a generated shared id; `/bgs foo` returns usage text with no state change; `/bgsomething` is forwarded to the worker as a normal message; IDE context-block frames and queued `/bgs/` frames are intercepted too.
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

Status: **PASS** — completed interactively in the real VS Code extension (`2.1.358`)
on the remote host on 2026-12-29 against the final daemon build, using
`/home/ubuntu/jerome/lab-environment` and the temporary wrapper setting (restored
afterwards).

### Results

| # | Check | Result | Observed |
|---|---|---|---|
| 1 | First `/bgs status` in a new chat with `ROADMAP.md` open (extension sends an `<ide_opened_file>` text block with the command) | **PASS** (after fix) | Initial run was forwarded to the model because the parser joined the context block with the command text. Fixed in `aebfec9` (ignore IDE context wrapper blocks); retested: bubble carried the `ROADMAP.md` context chip but produced command output `↳ bgs: off — hidden from the web UI`, not a model reply. |
| 2 | `/bgs on` appears visible; session appears in web UI | **PASS** | Feedback `↳ bgs: on — visible in the web UI`; web sessions list showed `lab-environment` (port-forwarded `127.0.0.1:3888`). |
| 3 | Web UI updates history/reply after login without manual refresh | **PASS** (after fix) | Initial login via token form rendered only the first user message; polling timer was only started when a token already existed at load. Fixed in `db00557`; retested in a private window: `poll test` reply and later VS chat messages appeared automatically every poll. |
| 4 | Web message delivered to session and visible in extension/history | **PASS** | `hello from web` sent from web, echoed and answered in VS chat, present in web history; later web `poll test` also round-tripped. |
| 5 | Permission prompt visible from extension and web; answer from web | **PASS** | Write permission for `/tmp/csb-spec3-perm.txt` appeared in both VS Code and web (`Permission requested: Write`). Allow from web cleared the VS Code prompt, completed the turn, and created `/tmp/csb-spec3-perm.txt` containing `hello` (verified on disk). |
| 6 | Pending prompt remains answerable in extension while hidden; `/bgs off` hides only | **PASS** | While Write prompt pending, `/bgs off` showed `↳ bgs: off — hidden from the web UI` inline with no Queued bubble and left the VS Code prompt intact; API returned 404. Existing prototype UI initially flickered `session not found` over a stale prompt card; fixed in `af91b5a` (detail 404 clears selection and returns to session list); retested after page reload: returned to sessions list with no flashing/stale prompt. |
| 7 | `/bgs on` restores visibility and replays unresolved pending prompt | **PASS** | While prompt still pending and session hidden, `/bgs on` showed visible feedback; web sessions list auto-updated, clicking the session showed the same Write prompt; answering Allow in VS Code completed the turn and cleared web pending. |
| 8 | Mid-turn `/bgs off` during a slow tool | **PASS** | During `sleep 12 && echo slow-done`, `/bgs off` feedback rendered immediately, `/bgs off` did not stick as a Queued bubble, and the turn finished with `slow-done`. Canonical transcript contains the Bash tool call/result and `slow-done`, no `/bgs` frames. |
| 9 | Bare `/bgs` toggle and explicit commands render as command output | **PASS** | `/bgs` twice produced `↳ bgs: off — hidden from the web UI` then `↳ bgs: on — visible in the web UI`; `/bgs status`, `/bgs on`, `/bgs off`, `/bgs foo` usage covered by automated tests and manual status/on/off runs. |
| 10 | Canonical transcript untouched by `/bgs` commands/feedback | **PASS** (after fix) | Transcript contained normal Write/Bash messages and results, no synthetic `bgs:` replies. An earlier manual typo `/bgs/ on` was forwarded to the model; parser was hardened in `eee22ce` to intercept queued-style `/bgs/` frames as well; retested session transcript contained only the Write prompt/tool/Done and no `/bgs` or "I don't recognize" text. |
| 11 | Restore machine settings and verify dotfiles unchanged | **PASS** | Exact backup symlink restored; `readlink -f ~/.vscode-server/data/Machine/settings.json` = `/home/ubuntu/jerome/docker-gitops/vps_oracle/dotfiles/vscode/machine-settings.json`; wrapper setting back to `/home/ubuntu/.claude/claude-direnv-wrapper.sh`; dotfiles sha256 `1a19861c3256cf3426975137e2ff96d7c4ab54dee9f1dbddce2abfa6c372b599` unchanged; temporary check files and backup removed. |

### Findings fixed during manual verification

| Finding | Fix | Verification |
|---|---|---|
| First command with extension-injected `<ide_opened_file>` block was forwarded to the model | Ignore `ide_opened_file`/`ide_selection`/`ide_diagnostics` context wrappers before parsing (`aebfec9`) | Unit + integration tests; manual retest produced command output with context chip. |
| Web UI stopped auto-updating after logging in via the token form | Start the poll interval unconditionally at page startup (`db00557`) | Manual private-window retest: sessions list and detail updated automatically. |
| Hidden session 404 caused a flickering error banner over stale detail/prompt card | On detail 404 clear selection/detail and refresh sessions list (`af91b5a`) | Manual retest after page reload: clean return to sessions list. |
| `/bgs/ on` variant reached the model/transcript | Accept optional trailing slash in the `/bgs` command grammar (`eee22ce`) | Unit + integration tests; manual transcript recheck clean. |

### Notes and intentional deferrals

- Web UI pending-prompt card layout (raw JSON summary at top of page) is existing
  prototype presentation owned by Spec 4; not changed beyond the polling and 404 fixes.
- `AskUserQuestion` web answering was manually verified in Spec 2 and remains covered by
  automated tests; Spec 3 manual focus was permission prompt visibility/replay.
- The verification daemon was left running after restoring settings because other VS
  Code chats were attached to sessions in other directories; new chats use the restored
  original wrapper.
- No secrets or prompt payloads were written to daemon logs; only session/client/action
  and visibility were logged.
- Node/CLI environment: Node `v20.20.2`; extension/CLI `2.1.358` on the remote Linux
  host.

## Overall result

**PASS** — automated suites green (97 formal / 103 total) and manual real-extension
verification complete, including the fixes found during verification.
