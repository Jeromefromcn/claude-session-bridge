# claude-session-bridge

Keep the official Claude Code VS Code extension as the desktop UI while a local daemon owns the actual session, so the session survives disconnects and a minimal mobile web UI can view messages and answer prompts.

**Status:** research/spike planning; no implementation yet.

## Goal

- Keep the **official Claude Code VS Code extension chat panel** as the desktop client.
- Run Claude Code sessions in a **local, self-hosted daemon** on the remote machine so they continue when VS Code / the extension host disconnects.
- Let the extension **reattach or resume the same session** and reload its context.
- Provide a **minimal phone-first web UI** served by the daemon that only:
  - lists sessions and message history;
  - lets the user answer permission prompts and `AskUserQuestion`;
  - sends follow-up messages.
- Run entirely against a **custom Anthropic-compatible model router** (`ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN`) using only the local Claude Code harness (CLI / Agent SDK). **No dependency on Anthropic services or accounts**: no login, Remote Control, cloud sessions, Channels, telemetry, or auto-update.

## Non-goals

- Replacing the official VS Code extension chat UI with a standalone web/desktop UI.
- Building another agent loop, model proxy, or provider.
- Multi-channel notifications or extensive UI features beyond history and answering prompts.

## Decisions already made

- Standalone UI projects (CloudCLI, Happy, 247, etc.) were evaluated and **rejected** because the official VS Code extension UI must remain the desktop UI.
- The bridge will use the extension's existing `claudeCode.claudeProcessWrapper` hook. The official extension already launches `wrapper <real-claude-binary> <args...>` and speaks stream-json over stdio.
- `/bg` is not usable from the VS Code chat panel because the extension runs the CLI in SDK/stream-json mode; `/bg` is an interactive-TUI-only command.

## Proposed architecture

```
Official VS Code extension chat panel
        |  stream-json over stdio
        v
spike / bridge wrapper (invoked via claudeCode.claudeProcessWrapper)
        |  local Unix socket (NDJSON control + event protocol)
        v
session daemon (owns canonical Claude Code session processes, event log, pending prompts)
        +-- minimal mobile web UI (history + answer permission / AskUserQuestion)
        +-- future clients
```

Key properties:

- Daemon owns each canonical session process (local Claude Code CLI/Agent SDK) independently of any UI connection.
- Wrapper bridges the extension's stdio to the daemon; extension disconnect does not stop the session.
- On extension reconnect/resume, the wrapper attaches to the existing daemon session instead of starting a competing process (`session_held_by_background` must be avoided).
- Permission and `AskUserQuestion` control requests are broadcast to attached clients; the first valid response resolves for everyone.
- Messages sent from mobile are forwarded into the session and visible in the extension.

## Repository layout (planned)

```
bin/        wrapper entrypoint invoked by the VS Code extension
src/        daemon, session manager, stream-json bridge, protocol adapters
web/        minimal phone-first web UI
test/       tests
docs/       research findings, design, handoff notes
```

## Documentation

- [docs/research-findings.md](docs/research-findings.md) — verified facts about the extension, CLI, `/bg`, wrappers, and protocol
- [docs/design.md](docs/design.md) — requirements, acceptance criteria, architecture, spike plan, open questions
- [docs/handoff.md](docs/handoff.md) — current state and next steps for the next implementation session

## License

TBD.
