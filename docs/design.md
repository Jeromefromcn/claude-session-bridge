# Design and spike plan

## Requirements

### Must have

1. Official Claude Code VS Code extension chat panel remains the desktop UI and works normally for starting/continuing sessions.
2. The actual session runs under a self-hosted daemon on the remote machine and survives extension-window/browser disconnects.
3. Reopening the extension and resuming the conversation reconnects to the same daemon session and restores prior context (no `session_held_by_background` failure).
4. A minimal phone-first web UI can:
   - list sessions and view message history;
   - answer tool permission requests;
   - answer `AskUserQuestion` prompts;
   - send follow-up messages.
5. Custom model backend only: local Claude Code harness (CLI / Agent SDK) + `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` pointing at the user's router. No Anthropic account/services/login/Remote Control/cloud/Channels/telemetry/auto-update dependencies.
6. No secrets committed to the repo.

### Must not

- Replace the official extension UI with a standalone UI.
- Add independent UI features beyond history, prompts/answers, and message sending.
- Depend on patching the official extension bundle or on Anthropic cloud services.

## Acceptance criteria

- [ ] New chat in the official extension starts normally through the bridge wrapper; assistant text and tool activity stream into the extension.
- [ ] Daemon owns the session process; killing/disconnecting the extension host or closing VS Code does not terminate a running turn.
- [ ] Reopening the extension and continuing the conversation attaches to the live daemon session when still running, and loads prior transcript/context; no session-held error.
- [ ] Permission prompt appears in the extension and in the mobile UI; approving/denying in either resolves the prompt for both and the turn continues.
- [ ] `AskUserQuestion` appears in the extension and mobile UI; answering in either returns answers to the model; both clients show the resolved state.
- [ ] A message sent from mobile enters the active/continued session and is visible when the extension views the conversation.
- [ ] A custom router model responds end-to-end with no Anthropic login or Anthropic service calls.
- [ ] Daemon remains alive independently (suitable for running as a user service later).

## Architecture

```
Official VS Code extension
  |  stream-json stdio (extension launches `wrapper <real-claude> <args...>`)
  v
bridge wrapper
  |  local Unix socket, NDJSON request/event framing
  v
session daemon
  |-- canonical session worker (real Claude CLI in stream-json mode or Agent SDK query)
  |-- per-session event log / replay buffer / pending control requests
  |-- session registry (extension session id, provider session id, cwd, model, status)
  |-- minimal mobile web server (phone-first UI + auth token)
  +-- future clients
```

### Components

**Wrapper**
- Invoked by the extension as `wrapper <real-claude-binary> <args...>` via `claudeCode.claudeProcessWrapper`.
- Must still support the existing direnv behavior (or replace it after loading direnv) so the target machine environment remains correct.
- Parses extension args to determine:
  - new session vs resume (`--resume <id>` / `--continue` / `--session-id`);
  - cwd (`process.cwd()`), flags, permission mode.
- Connects to daemon over a local Unix socket; speaks the extension-facing stream-json protocol on stdio and relays to daemon.
- If extension disconnects (stdio closes), daemon keeps the canonical session alive.

**Daemon**
- Node.js/TypeScript preferred.
- One canonical worker process per session. Prefer running the real local Claude CLI in stream-json mode with equivalent flags so the harness behavior matches the official extension, unless Agent SDK proves simpler; full harness compatibility is required (tools, plugins, skills, hooks, permissions, AskUserQuestion).
- Stores session metadata and an event log; supports replaying missed events to reconnecting clients.
- Forwards control requests (`can_use_tool`, `request_user_dialog`, etc.) to all attached clients with stable IDs; resolves with first response; broadcasts resolution/cancel.
- Handles extension reattaching to a live session by presenting a valid extension-facing handshake without double-initializing the canonical worker, and replaying/bridging required state.
- Serves the minimal mobile UI and a small HTTP/WebSocket API.

**Mobile web UI**
- Phone-first, minimal: session list, transcript/history, pending prompt/answer card, message composer.
- Auth: local token/password; bind localhost or Tailscale-only; no public port.
- No extra features beyond the requirements.

## Phase 0: capture real protocol traffic (capture complete via probe harness; extension UI click-through pending)

Before writing the bridge, capture what the official extension actually sends/receives:

1. Build a pass-through logging wrapper that logs (redacting secrets):
   - argv and selected env keys;
   - stdin/stdout NDJSON frame types, control request/response IDs and subtypes, timestamps;
   - clearly marked payload shapes (truncate large blobs).
2. Temporarily point `claudeCode.claudeProcessWrapper` at the logging wrapper:
   - back up the current machine setting file/symlink;
   - restore it after the capture.
   - Do not commit dotfiles changes.
3. In the official extension, exercise:
   - new conversation + first user message + assistant response + tool call;
   - permission prompt (allow/deny) and `AskUserQuestion` answer;
   - close VS Code / reload extension window mid-turn, reopen and resume the conversation;
   - second chat/session behavior.
4. Record findings in `docs/research-findings.md` (or a new `docs/spike-capture-*.md`).

This capture determines exact handshake, resume arguments, control-request IDs, transcript/history expectations, and how to emulate reattach safely. Do not guess the protocol when the capture answers it.

## Phase 1: minimal bridge prototype

- Daemon + wrapper capable of:
  - starting a new session via extension and streaming normal responses;
  - continuing after extension disconnect;
  - reattaching on extension resume.
- Keep scope narrow; no mobile UI yet if protocol still changing.

## Phase 2: prompts and mobile UI

- Broadcast permission and `AskUserQuestion` control requests to extension and mobile client.
- Mobile UI: history, pending prompt answers, send message.
- Verify first-response-wins and state sync across clients.

## Phase 3: hardening

- Daemon restart behavior: resume from transcript; document loss of in-flight turns/pending requests (or improve if feasible).
- Service setup (systemd or similar) documented, not committed with secrets.
- Version pinning/notes for extension/CLI upgrade compatibility.
- Security: local auth, Tailscale/reverse-proxy assumptions, no external services.

## Open questions to resolve in Phase 0

1. Exact first stdin frames sent by the extension (initialize/control requests and how settings/permissions are supplied).
2. Whether the extension loads history from transcript files, from the CLI stream, or both, when reopening/resuming.
3. What happens when a new CLI process resumes a conversation whose transcript exists and another process owns the session; how the wrapper should intercept before CLI hits `session_held_by_background`.
4. How to make messages from a second client (mobile) appear in the extension UI live.
5. How the extension tracks session IDs (its own app/session id vs CLI `session_id`) and what id it passes on `--resume`.
6. How many concurrent sessions and whether one wrapper process per chat maps 1:1 to a daemon session.
7. Which extension features are unavailable under `claudeProcessWrapper` and whether any matter for this use case.
8. Best worker implementation: direct CLI stream-json process vs Agent SDK (prefer whichever preserves extension protocol compatibility with least emulation).

## Testing strategy

- Unit/integration tests for daemon protocol, replay buffering, permission resolution, and wrapper framing.
- End-to-end manual/integration verification against the real extension using the logging/capture harness.
- Custom-router check with a small prompt to verify no Anthropic login is required.
- Redaction test for logs/debug output (no auth tokens in repo/logs).
