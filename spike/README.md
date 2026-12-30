# Phase 0 Spike Archive

Status: **experimental / historical reference**. These documents describe the Phase 0
protocol capture and prototype work; they are not the formal implementation contract.

Formal documents live under [`docs/`](../docs/):

- [`docs/requirements/requirements.md`](../docs/requirements/requirements.md) — requirements and scope
- [`docs/roadmap.md`](../docs/roadmap.md) — phased spec roadmap
- [`docs/superpowers/specs/`](../docs/superpowers/specs/) — per-spec design docs
- [`docs/superpowers/plans/`](../docs/superpowers/plans/) — implementation plans

## Contents

- [`design.md`](design.md) — spike requirements, acceptance criteria, architecture, spike plan, open questions
- [`research-findings.md`](research-findings.md) — verified facts about the extension, CLI, `/bg`, wrappers, and protocol
- [`spike-capture-evidence.md`](spike-capture-evidence.md) — sanitized Phase 0 capture evidence (raw captures removed)
- [`spike-capture-protocol.md`](spike-capture-protocol.md) — capture setup, frame sequences, control-request shapes, resume/reinitialize findings
- [`handoff.md`](handoff.md) — prototype state, environment notes, manual verification steps, and remaining next steps

## Capture tooling (moved here)

- [`bin/csb-logging-wrapper.sh`](bin/csb-logging-wrapper.sh) — pass-through logging wrapper
- [`src/logging-proxy.mjs`](src/logging-proxy.mjs) — byte-forwarding redacted capture proxy
- [`src/drive-cli.mjs`](src/drive-cli.mjs) — probe harness for real CLI scenarios
- [`test/logging-proxy.test.mjs`](test/logging-proxy.test.mjs) — capture tooling tests
- [`test/fixtures/fake-claude.mjs`](test/fixtures/fake-claude.mjs) — fake CLI fixture

Run spike/capture tests with `npm run test:spike` (or `npm test` for both suites).

## Retention decision

The retention decision is Option A (2026-12-29): `spike/` stays in the repository as
experimental/archived Phase 0 evidence and capture tooling; no move, tag, or deletion.
Formal documents remain under `docs/`.

## Prototype still under formal paths

The bridge prototype is an existing asset for Spec 1–4, so it remains in place:

- `bin/csb-wrapper.sh`
- `src/daemon/`, `src/wrapper/`, `src/shared/`
- `web/index.html`
- `test/daemon-bridge.test.mjs`, `test/web-api.test.mjs`, `test/fixtures/fake-worker-cli.mjs`
