# Open-source static repository files: Design

- Status: **approved (2026-12-29)**
- Date: 2026-12-29
- Source of truth: [requirements.md](../../requirements/requirements.md), [roadmap.md](../../roadmap.md)
- Reference: sibling project `claude-code-notify` (open-source file conventions only; not a dependency)

## 1. Intent

Make `claude-session-bridge` a complete open-source repository on the static
documentation/metadata side, using `claude-code-notify` as the reference for file
selection and format. The project is still under active development, so CI,
installation/deployment flows, and all functional (Spec 3–5) work are explicitly out
of scope for this change.

## 2. Goals and non-goals

### Goals

- Add the missing open-source static files: `LICENSE`, `CONTRIBUTING.md`,
  `SECURITY.md`, `CODE_OF_CONDUCT.md`, `CHANGELOG.md`, GitHub issue/PR templates.
- Bring existing static metadata (`README.md`, `package.json`, `.gitignore`) in line
  with those files without altering project behavior or scope.
- Keep all committed text in English, consistent with `CLAUDE.md` and the sibling
  project's rule.

### Non-goals

- CI workflows, Dependabot, `install.sh`, systemd/deployment scripts, or any install
  flow.
- Spec 3 (`/bgs`), Spec 4 (web UI/API), Spec 5 (hardening) feature work; no changes
  to `src/`, `bin/`, `web/`, `test/`, or `spike/` behavior.
- Changing requirements, roadmap statuses, or design/plan history.
- Publishing to npm or removing `private: true`.
- Adding ADR/lessons-learned document series now (only linked from docs where they
  already exist); can be introduced later with the relevant phases.

### Anti-goals

- Implying CI exists or is required before it is added (no CI badge in README).
- Committing secrets, tokens, or private host details.
- Adding claims about features not implemented (e.g. `/bgs` is still pending).

## 3. Approaches considered

- **A — Static parity with `claude-code-notify`, excluding CI/install (chosen).**
  Add the full static open-source kit adapted to this Node.js repo: license,
  contributing, security, code of conduct, changelog, issue/PR templates, plus
  README/package.json/.gitignore metadata alignment. Low cost, immediately useful for
  contributors and visitors; CI and install flow wait until the feature set settles.
- **B — Minimal license only.** Add `LICENSE`, README License section, and
  `package.json` license field; defer the rest. Less complete; contributors and
  security reporters have no guidance.
- **C — Full parity including CI, Dependabot and `install.sh`.** Rejected by the
  user for now: project is still under development; CI and install flow deferred.

## 4. Chosen approach and file plan

### New files

| File | Content |
|---|---|
| `LICENSE` | MIT License, `Copyright (c) 2026 Jerome Jiang` (same license and holder as `claude-code-notify`). |
| `CONTRIBUTING.md` | Node >= 20, no runtime deps; test commands (`node --test test/*.test.mjs`, `npm test`, `npm run test:spike`); ground rules from `CLAUDE.md` (official extension UI only, no extension bundle patches, no Anthropic account/services, no custom `CLAUDE_CONFIG_DIR`, no secrets, English-only committed text, follow the phase workflow/approval gates); PR notes (one logical change per PR, update `CHANGELOG.md`, update roadmap status honestly). |
| `SECURITY.md` | Supported versions (latest release only; currently pre-release), private reporting via GitHub Security Advisories (`https://github.com/Jeromefromcn/claude-session-bridge/security/advisories/new`) or maintainer email `jeromefromcn@gmail.com`, scope (web API token and state-dir file permissions, Unix socket access, wrapper env/token handling, log/capture redaction, local-only binding), no public-issue reports. |
| `CODE_OF_CONDUCT.md` | Contributor Covenant v2.1, same short form as `claude-code-notify`. |
| `CHANGELOG.md` | Keep a Changelog + Semantic Versioning. First entry `## [0.1.0] - Unreleased`, summarizing completed Spec 1 (core session bridge) and Spec 2 (shared prompt/control-request handling), plus repository documentation. No release dates claimed. |
| `.github/ISSUE_TEMPLATE/bug_report.md` | Frontmatter (`name`, `about`, `title`, `labels: bug`); what happened, expected behavior, steps, environment (Node version, Claude Code CLI/extension version, OS, checkout/version), daemon log excerpt reminder (redact tokens/secrets). |
| `.github/ISSUE_TEMPLATE/feature_request.md` | Frontmatter (`labels: enhancement`); problem, proposed solution, alternatives, context; point to `docs/roadmap.md` first. |
| `.github/PULL_REQUEST_TEMPLATE.md` | What & why; checklist: tests added/updated (`node --test test/*.test.mjs`), docs/roadmap/CHANGELOG updated, no secrets, no extension bundle patch, committed text in English. |

### Existing file updates

| File | Change |
|---|---|
| `README.md` | Add MIT license badge (no CI badge). Update License section from `TBD.` to `[MIT](LICENSE)`. Add a short Security section (local token auth, loopback/Tailscale-only binding, redacted logs, report via `SECURITY.md`). Add a Contributing section linking `CONTRIBUTING.md` and `CODE_OF_CONDUCT.md`. Refresh the Status line to reflect Spec 1–2 complete and Spec 3–5 pending per `docs/roadmap.md`. Add `Related work` noting the official extension/wrapper constraint, the evaluated-and-rejected standalone UIs already recorded in `CLAUDE.md` (CloudCLI, Happy, etc.), and that static repository conventions reference `claude-code-notify` (credit, no code/runtime dependency). |
| `package.json` | Add `description`, `license: "MIT"`, `repository` (`https://github.com/Jeromefromcn/claude-session-bridge`). Keep `private: true` and existing scripts unchanged. |
| `.gitignore` | Minor hardening only: add `coverage/`, `.idea/`, `.vscode/`, `*.swp`. Leave existing entries and `captures/` unchanged. |

### Decisions (calls made in this spec)

- **License:** MIT with copyright `2026 Jerome Jiang`, matching sibling project.
- **Keep `private: true`:** the repo is not published to npm; avoids accidental
  publish.
- **CHANGELOG starts at `0.1.0 - Unreleased`:** matches existing `package.json`
  version without claiming a release.
- **No CI badge / no CI workflow / no Dependabot / no install script** in this change.
- **Security contact:** reuse the maintainer email already public in
  `claude-code-notify/SECURITY.md` plus GitHub private advisories.
- **No production code changes**; tests are run only to confirm no regression.

## 5. Scope boundaries

- Touches only: `LICENSE`, `CONTRIBUTING.md`, `SECURITY.md`,
  `CODE_OF_CONDUCT.md`, `CHANGELOG.md`, `.github/ISSUE_TEMPLATE/*`,
  `.github/PULL_REQUEST_TEMPLATE.md`, `README.md`, `package.json`, `.gitignore`.
- Does not touch: `src/`, `bin/`, `web/`, `test/`, `spike/`, `docs/requirements/requirements.md`,
  `docs/roadmap.md`, `docs/superpowers/` (other than this design and its plan).

## 6. Test / verification plan

- Existing automated suites unchanged and green: `node --test test/*.test.mjs` and
  `npm test`.
- Static verification:
  - `package.json` remains valid JSON and keeps existing scripts/fields.
  - Every relative Markdown link in the new/updated docs resolves to an existing
    file (including `../../docs/roadmap.md` from `.github/ISSUE_TEMPLATE/` or
    adjusted relative paths).
  - `README.md` License section links to `LICENSE`; `LICENSE` is MIT text.
  - No secrets/tokens in any new or changed file (grep for token-like patterns).
  - `git diff --stat` confirms only the listed static files changed.
- No manual extension verification needed (no behavior change).
