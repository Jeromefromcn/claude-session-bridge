# Security Policy

## Supported Versions

Only the latest released version is supported with security fixes. The project is
currently pre-release (`0.1.x`).

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Report privately via one of:

- [GitHub Security Advisories](https://github.com/Jeromefromcn/claude-session-bridge/security/advisories/new) (preferred)
- Email the maintainer at jeromefromcn@gmail.com

Include what you found, steps to reproduce, and the potential impact. We aim to
acknowledge reports within 5 business days.

## Scope

This project runs a local daemon that owns Claude Code session processes and serves a
token-protected web UI/API. Relevant reports include (but aren't limited to):

- web API token handling and state-directory permissions
  (`~/.local/state/claude-session-bridge/`, token file mode `0600`);
- Unix socket access and permissions;
- wrapper environment and token handling (tokens must not be logged);
- log/capture redaction and secret hygiene;
- secrets committed to the repository;
- bypasses of the localhost/Tailscale-only binding expectation.

The project has no third-party runtime dependencies.
