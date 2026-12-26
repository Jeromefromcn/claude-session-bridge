# Handoff / next steps

## Current state

- Repository initialized; no implementation code yet.
- Requirements, research findings, and spike plan are in `README.md`, `docs/research-findings.md`, and `docs/design.md`.
- Decision: keep the official Claude Code VS Code extension as the desktop UI; do not use a standalone UI.
- First implementation step is **Phase 0: capture real extension ↔ CLI stream-json traffic** through a pass-through logging wrapper.

## Environment notes

- Local Claude Code CLI and official VS Code extension are installed on the remote host; the extension supports `claudeCode.claudeProcessWrapper` (machine scope).
- The machine already has a wrapper configured for direnv; inspect it before changing anything.
- The VS Code machine settings file may be symlinked into a dotfiles repository. Back up the original setting and restore it after the capture; do not leave or commit temporary changes.
- Node 24 is available (CloudCLI test used it); check `node --version` and use a suitable Node 22+ if needed.
- A local Anthropic-compatible router is used for model traffic (`ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN`); never commit tokens or write them into repo files.

## Immediate next steps

1. Inspect existing wrapper and extension launch behavior; confirm wrapper argv/stdin expectations.
2. Create the logging pass-through wrapper and record protocol traffic (redacted) for new session, tools, permission, AskUserQuestion, and resume/reopen.
3. Update docs with capture findings, then start the minimal daemon + wrapper bridge.
4. Build the minimal phone-first web UI only after the extension bridge is proven.

## Safety rules

- Preserve the existing VS Code extension setup; back up machine settings before temporary edits and restore them.
- Do not modify the user's dotfiles repo permanently.
- Do not commit secrets; redact tokens in any captured logs.
- No Anthropic services/accounts; local harness + custom router only.
