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
loopback-only web UI/API with no daemon-side token. Relevant reports include (but
aren't limited to):

- web API authorization model: loopback-only binding by default, reverse-proxy TLS +
  authentication for remote access, and Host/Origin/JSON-content-type CSRF guards
  (`CSB_WEB_ALLOWED_HOSTS`);
- state-directory permissions (`~/.local/state/claude-session-bridge/`, mode `0700`)
  and Unix socket/lock/log permissions (`0600`);
- wrapper environment and token handling (router credentials from direnv must not be
  logged);
- log/capture redaction and secret hygiene;
- secrets committed to the repository;
- bypasses of the loopback-only or reverse-proxy authentication expectations.

The project has no third-party runtime dependencies.
