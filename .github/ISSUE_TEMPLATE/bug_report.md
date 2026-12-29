---
name: Bug report
about: Something isn't working as expected
title: ""
labels: bug
---

## What happened

A clear description of the incorrect behavior.

## Expected behavior

What you expected to happen instead.

## Steps to reproduce

1. ...
2. ...

## Environment

- Node.js version:
- Claude Code CLI / VS Code extension version:
- OS:
- Commit / version:

## Logs

If possible, include the relevant (secret-redacted) lines from
`~/.local/state/claude-session-bridge/daemon.log`.

Never paste tokens, secrets, or environment credentials. The old
`~/.local/state/claude-session-bridge/web-token` file is obsolete; the daemon no
longer reads or generates it.
