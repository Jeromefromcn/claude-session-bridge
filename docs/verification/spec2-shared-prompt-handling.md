# Spec 2 — Shared Prompt/Control-Request Handling Verification

- Date: 2026-12-28
- Branch: `spec2-shared-prompt-handling`
- Node: `v20.20.2`
- CLI/extension baseline: `2.1.358`
- Spec: [design](../superpowers/specs/2026-12-28-shared-prompt-handling-design.md)
- Plan: [implementation plan](../superpowers/plans/2026-12-28-shared-prompt-handling.md)

## Automated verification

### Commands and results

| Command | Result | Notes |
|---|---|---|
| `node --test test/*.test.mjs` | **PASS** — 68 tests, 68 pass, 0 fail (exit 0) | Formal suite: `protocol.test.mjs` (6), `prompts.test.mjs` (13), `daemon-bridge.test.mjs` (43), `web-api.test.mjs` (6). |
| `npm test` | **PASS** — 74 tests, 74 pass, 0 fail (exit 0) | Formal suite plus `spike/test/*.test.mjs` (6). |

### Covered automated scenarios

- Classification and canonical serialization (`test/prompts.test.mjs`): `can_use_tool` → `permission`/`question` (web-answerable), `request_user_dialog` → `dialog`, `hook_callback`/`mcp_message` → `host`, unknown/missing → `unknown` (extension-only); pending record metadata/defaults and snake_case canonical view with ISO `created_at`.
- Response validation and canonicalization (`test/prompts.test.mjs`): permission allow preserves `updatedInput`/`toolUseID` and extra payload fields; missing values default from the pending request; mismatched `toolUseID`, bad `behavior`, non-object `updatedInput`, bad envelope, missing deny `message`, non-boolean `interrupt` rejected; `AskUserQuestion` answers keyed by question text with string/multi-select array shape validation; host success preserves object payloads and rejects non-objects; error subtype accepted with non-empty error only; shared web builders produce valid canonical frames and reject bad decisions.
- Session pending lifecycle (`test/daemon-bridge.test.mjs`): classified pending views and `listWebAnswerablePending`; worker resolution emits `pending_resolved` (`worker_resolved`/`worker`), no duplicate on repeated echo; cancel marks canceled and emits `pending_resolved` (`canceled`/`cancel`); worker exit emits `pending_resolved` (`worker_exit`) for active prompts before `worker_exit` and leaves `pendingRequests: 0`.
- First valid response wins (`test/daemon-bridge.test.mjs`): canonical allow written once; duplicate/late responses ignored; mismatched `toolUseID` invalid and never written; unknown request id never written and logged `control_response_unknown`; malformed `control_response` envelopes (missing/non-object `response` or non-string `request_id`) return `invalid` and are never written; `AskUserQuestion` rejects unknown key and malformed answers, accepts valid structured answers, and a late second client answer is ignored (worker sees one response).
- Permission deny and error shapes reach the worker (`test/daemon-bridge.test.mjs`): deny canonicalizes `toolUseID`; error subtype yields worker error result.
- Host/unknown/cancel and replay (`test/daemon-bridge.test.mjs`): `hook_callback`, `mcp_message` replayed once after reattach initialize and answered with generic payloads; `future_control` answered; `control_cancel_request` clears pending, emits canceled, drops late response (no worker write/result), and is not replayed to a reconnected client; `replayActivePending` replays unresolved host/unknown requests once and skips canceled/resolved ones.
- Daemon protocol (`test/daemon-bridge.test.mjs`): `list_pending` returns canonical views by `sessionId` and `providerSessionId` on unattached and attached connections; unknown session returns `error` with echoed `request_id` and `/not found/`; empty after answer.
- Web API alignment (`test/web-api.test.mjs`): detail pending contains only answerable canonical views while summary `pendingCount` counts all active prompts; non-answerable dialog respond returns 400 `prompt is not answerable from web`; permission decision validation returns 400 for invalid/missing decision, 200 for accepted allow with canonical `updatedInput`/`toolUseID`, 409 for duplicate; question unknown key/empty answers return 400 with no worker response, valid answers return 200 and complete the turn. Existing token/message/permission/AskUserQuestion tests stay green.
- Secret hygiene: existing `daemon log contains no env values or frame payloads` test passes; new log lines contain only session/request/client ids, subtype, outcome, and validation reason; grep of log-related test assertions found no `answers`/`input`/`description`/prompt-text logging.

## Manual real-extension verification

Status: **NOT COMPLETED in this session** — the remote VS Code server is headless (`DISPLAY` empty, no `code`/`xdotool`/`wmctrl` binary) and the extension webview cannot be driven from this session. No machine settings were modified; `~/.vscode-server/data/Machine/settings.json` still resolves to `/home/ubuntu/jerome/docker-gitops/vps_oracle/dotfiles/vscode/machine-settings.json` and the dotfiles checksum remains `1a19861c3256cf3426975137e2ff96d7c4ab54dee9f1dbddce2abfa6c372b599` (matches the Spec 1 baseline).

No checklist row below is claimed as PASS without observation.

### Checklist remaining (at the VS Code UI)

Use the backup/restore procedure from [Spec 1 verification](spec1-core-session-bridge.md) / [handoff.md](../../spike/handoff.md):

| # | Check | Status |
|---|---|---|
| 1 | Tool call with hooks succeeds; `hook_callback` answered by extension and never listed in web pending | Pending manual |
| 2 | `Write` permission allow and deny from extension work; deny result is shown | Pending manual |
| 3 | `AskUserQuestion` answered from extension reaches the model | Pending manual |
| 4 | Reload/reopen while a permission is pending: prompt replays once on same worker; web and extension show the same prompt; answering in extension clears web on next poll | Pending manual |
| 5 | Web responds to permission/`AskUserQuestion`; extension sees resolution/turn completes; duplicate/late answer returns 409/ignored | Pending manual |
| 6 | `request_user_dialog`/`hook_callback`/`mcp_message` never appear in web pending; daemon log records their control requests without payloads | Pending manual |
| 7 | Restore machine settings symlink; verify `readlink -f` and dotfiles sha256 unchanged | Not run (settings were not modified) |

### Overall result

Automated verification **PASS**. Manual real-extension verification **PENDING** (headless environment; requires a human at the VS Code UI). Spec 2 roadmap status remains in progress until the manual checklist is completed and recorded here.
