# Changelog

All notable changes to this project are documented here. Format follows
[Keep a Changelog](https://keepachangelog.com/); this project adheres to
[Semantic Versioning](https://semver.org/).

## [0.1.0] - Unreleased

### Added
- Core session bridge (Spec 1): wrapper preserving direnv behavior and offline
  environment defaults; daemon-owned canonical Claude Code CLI worker per session;
  disconnect survival, reattach/resume without competing workers; session metadata
  and list/info daemon protocol.
- Shared prompt/control-request handling (Spec 2): per-session pending prompt store
  and classification; first-valid-response resolution broadcast; cancel handling and
  passthrough for extension host control requests; canonical pending view and
  `list_pending` protocol message.
- Prototype phone-first web UI and minimal web API (token auth, history, messaging,
  pending prompt answering).
- Open-source repository documentation and metadata: MIT license, contributing and
  security guides, changelog, and GitHub issue/PR templates.
