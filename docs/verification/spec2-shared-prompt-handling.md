# Spec 2 — Shared Prompt/Control-Request Handling Verification

- Date: 2026-12-29
- Branch: `spec2-shared-prompt-handling`
- Node: `v20.20.2`
- CLI/extension baseline: `2.1.358`
- Spec: [design](../superpowers/specs/2026-12-28-shared-prompt-handling-design.md)
- Plan: [implementation plan](../superpowers/plans/2026-12-28-shared-prompt-handling.md)

## Automated verification

### Commands and results

| Command | Result | Notes |
|---|---|---|
| `node --test test/*.test.mjs` | **PASS** — 74 tests, 74 pass, 0 fail (exit 0) | Formal suite: `protocol.test.mjs` (6), `prompts.test.mjs` (14), `daemon-bridge.test.mjs` (47), `web-api.test.mjs` (7). |
| `npm test` | **PASS** — 80 tests, 80 pass, 0 fail (exit 0) | Formal suite plus `spike/test/*.test.mjs` (6). |

### Covered automated scenarios

- Classification and canonical serialization (`test/prompts.test.mjs`): `can_use_tool` → `permission`/`question` (web-answerable), `request_user_dialog` → `dialog`, `hook_callback`/`mcp_message` → `host`, unknown/missing → `unknown` (extension-only); pending record metadata/defaults and snake_case canonical view with ISO `created_at`.
- Response validation and canonicalization (`test/prompts.test.mjs`): permission allow preserves `updatedInput`/`toolUseID` and extra payload fields; missing values default from the pending request; mismatched `toolUseID`, bad `behavior`, non-object `updatedInput`, bad envelope, missing deny `message`, non-boolean `interrupt` rejected; `AskUserQuestion` answers keyed by question text with string/multi-select array shape validation; host success preserves object payloads and rejects non-objects; error subtype accepted with non-empty error only; shared web builders produce valid canonical frames and reject bad decisions.
- Session pending lifecycle (`test/daemon-bridge.test.mjs`): classified pending views and `listWebAnswerablePending`; worker resolution emits `pending_resolved` (`worker_resolved`/`worker`), no duplicate on repeated echo; cancel marks canceled and emits `pending_resolved` (`canceled`/`cancel`); worker exit emits `pending_resolved` (`worker_exit`) for active prompts before `worker_exit` and leaves `pendingRequests: 0`.
- Other-client prompt dismissal (`test/daemon-bridge.test.mjs`): answering a prompt sends a stream-json `control_cancel_request` frame to other attached clients (not the answerer); worker-resolved prompts cancel on all attached clients.
- First valid response wins (`test/daemon-bridge.test.mjs`): canonical allow written once; duplicate/late responses ignored; mismatched `toolUseID` invalid and never written; unknown request id never written and logged `control_response_unknown`; malformed `control_response` envelopes (missing/non-object `response` or non-string `request_id`) return `invalid` and are never written; `AskUserQuestion` rejects unknown key and malformed answers, accepts valid structured answers, and a late second client answer is ignored (worker sees one response).
- Permission deny and error shapes reach the worker (`test/daemon-bridge.test.mjs`): deny canonicalizes `toolUseID`; error subtype yields worker error result.
- Host/unknown/cancel and replay (`test/daemon-bridge.test.mjs`): `hook_callback`, `mcp_message` replayed once after reattach initialize and answered with generic payloads; `future_control` answered; `control_cancel_request` clears pending, emits canceled, drops late response (no worker write/result), and is not replayed to a reconnected client; `replayActivePending` replays unresolved host/unknown requests once and skips canceled/resolved ones.
- Daemon protocol (`test/daemon-bridge.test.mjs`): `list_pending` returns canonical views by `sessionId` and `providerSessionId` on unattached and attached connections; unknown session returns `error` with echoed `request_id` and `/not found/`; empty after answer.
- Web API alignment (`test/web-api.test.mjs`): detail pending contains only answerable canonical views while summary `pendingCount` counts all active prompts; non-answerable dialog respond returns 400 `prompt is not answerable from web`; permission decision validation returns 400 for invalid/missing decision, 200 for accepted allow with canonical `updatedInput`/`toolUseID`, 409 for duplicate; question unknown key/empty answers return 400 with no worker response, valid answers return 200 and complete the turn. Existing token/message/permission/AskUserQuestion tests stay green.
- Secret hygiene: existing `daemon log contains no env values or frame payloads` test passes; new log lines contain only session/request/client ids, subtype, outcome, and validation reason; grep of log-related test assertions found no `answers`/`input`/`description`/prompt-text logging.

## Manual real-extension verification

Status: **PASS** — completed at the VS Code UI on the remote host on 2026-12-29 using the official extension (`2.1.358`) in a new window on `/home/ubuntu/jerome/csb-spec2-verify`.

### Procedure used

1. Backed up the machine settings symlink as `settings.json.csb-bak-20261228`; replaced the symlink with a regular copy of the dotfiles target and changed only `claudeCode.claudeProcessWrapper` to `/home/ubuntu/jerome/claude-session-bridge/bin/csb-wrapper.sh`.
2. Started the daemon with `--log ~/.local/state/claude-session-bridge/daemon.log --web-bind 127.0.0.1 --web-port 3888`; opened a new VS Code window on `/home/ubuntu/jerome/csb-spec2-verify` with Manual permission mode.
3. Ran the checks below, using the web API (`~/.local/state/claude-session-bridge/web-token`) to inspect and answer pending prompts.
4. Stopped the daemon, removed temporary check files/state, restored the exact backup symlink, and verified `readlink -f` plus the dotfiles sha256 unchanged.

### Results

| # | Check | Result | Observed |
|---|---|---|---|
| 1 | Tool call with hooks succeeds; `hook_callback` answered by extension, not in web pending | **PASS** | Session `c58b33dc…` initialized through the wrapper; daemon log recorded `mcp_message` and `hook_callback` `control_response_accepted` from the extension client and `can_use_tool` accepted after clicking Allow. `hello.txt` created with content `hello.`; web `pendingCount: 0`. |
| 2 | `Write` permission deny from extension | **PASS** | Second `can_use_tool` accepted from extension after clicking Deny; `denied.txt` was not created; web `pendingCount: 0`. |
| 3 | `AskUserQuestion` answered from extension | **PASS** | Question card accepted `Blue`; session history ended with `You chose Blue.`; web pending 0. |
| 4 | Reload/reopen while permission pending: replay once on same worker; web and extension see same prompt; answer in extension clears web | **PASS** | After triggering `replay.txt` permission and reloading the window without answering, log showed `reason=reattach resume=95e5c94d-…` on the same worker pid `1996775` (no new worker) and `session_initialized`; `/api/sessions/c58b33dc…` detail returned the same prompt (`request_id=638baee7-…`, `kind=permission`, `answerable_in_web=true`, `tool_name=Write`, `description=replay.txt`, `created_at` before reload) with `pendingCount: 1`. Clicking Allow in the extension created `replay.txt` (`replay.`) and the next web poll returned `pending: []`. |
| 5 | Web answers permission; extension sees resolution/turn completes; duplicate/late answer 409/ignored | **PASS** (after fix) | First attempt exposed a stale extension prompt card (see issues below). After the fix and daemon restart: `POST /respond` returned `200 {"ok":true}`, duplicate returned `409 {"error":"prompt is no longer pending"}`, `web2.txt` created (`fromweb2`), extension card auto-dismissed, log showed `control_response_accepted … client=web` then `control_response_ignored … client=3` (extension's aborted-prompt response dropped), web pending 0 and session finished. |
| 6 | Web answers `AskUserQuestion`; extension sees resolution | **PASS** | Web detail showed canonical `kind=question`, `answerable_in_web=true`, full `questions`; `POST /respond` with `answers: {"Which color do you prefer?": "Blue"}` returned 200, duplicate returned 409; extension question card auto-dismissed; history ended `You chose Blue.`; log showed accepted `client=web` then ignored `client=3`; web pending 0. |
| 7 | Host/dialog requests never appear in web pending; log records metadata only | **PASS** (hook/mcp observed; dialog not UI-triggered) | `hook_callback` and `mcp_message` control requests were observed and accepted by the extension throughout; web pending arrays contained only permission/question prompts; daemon log lines contain ids/subtypes only. `request_user_dialog` is not directly reachable from normal chat UI and was not triggered manually; its classification/validation/passthrough is covered by automated tests. |
| 8 | Restore settings and verify dotfiles unchanged | **PASS** | Stopped daemon; restored `settings.json` symlink; `readlink -f` = `/home/ubuntu/jerome/docker-gitops/vps_oracle/dotfiles/vscode/machine-settings.json`; dotfiles sha256 `1a19861c3256cf3426975137e2ff96d7c4ab54dee9f1dbddce2abfa6c372b599` unchanged; temporary verification folder and daemon state removed. |

### Issues found during manual verification and fixed

| Finding | Fix | Verification |
|---|---|---|
| After the web API answered a pending permission/`AskUserQuestion`, the extension's prompt card remained interactive even though the worker echo `control_response` was broadcast (the extension only clears its prompt on `control_cancel_request`/user input). | Daemon broadcasts a synthetic stream-json `control_cancel_request` frame to other attached clients on accepted responses (excluding the answering connection) and to all clients on worker-initiated resolution (commit `4e8a050`, test `answering or resolving a prompt cancels the prompt on other clients`). | Automated suite green; manual re-test after daemon restart: extension card auto-dismissed for permission and `AskUserQuestion`, turn completed, duplicate answer 409/ignored. |

### Post-review minor hardening (2026-12-29)

- `pending.questions` is now exposed only for `question`-kind prompts (permission/host prompts with an `input.questions` field serialize `questions: null`).
- If writing the canonical response to the worker fails, the prompt stays pending (no `answered` broadcast) and the caller gets `{status: "ignored", reason: "worker unavailable"}`, logged as `control_response_write_failed`.
- Added tests for non-web-answerable `list_pending` views, `control_cancel_ignored` duplicate/unknown cancels, and web respond returning 409 after cancel.
- Recorded settled prompt-scope and concurrency/access decisions in `docs/requirements/requirements.md` §10 open questions 4 and 6.

### Notes and intentional deferrals

- Pending prompts are in-memory only: no persistence is added, pending clears on worker exit, and loss on daemon restart was observed directly when the daemon was restarted after the fix (sessions/pending cleared, matching the documented lifetime in the design).
- `request_user_dialog` was not triggered from the real extension UI; its passthrough behavior is covered by the fake-worker integration test and design decision A1.
- No secrets or prompt payloads were written to daemon logs; only session/request/client ids and subtypes were inspected.

### Overall result

**PASS** — automated suites green and manual real-extension checklist complete, including the fix for extension prompt dismissal after web answers.
