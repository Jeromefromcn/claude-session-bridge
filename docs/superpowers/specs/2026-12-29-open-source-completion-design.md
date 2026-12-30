# Open-source repository completion: Design

- Status: **approved (2026-12-29)**
- Date: 2026-12-29
- Source of truth: [requirements.md](../../requirements/requirements.md), [roadmap.md](../../roadmap.md)
- Related: [open-source static files design](2026-12-29-open-source-static-files-design.md)

## 1. Intent

Finish the remaining open-source repository elements after the static open-source kit
(LICENSE, CONTRIBUTING, SECURITY, CODE_OF_CONDUCT, CHANGELOG, issue/PR templates,
README/package metadata) landed. This change adds the repository-side automation,
fixes one outdated security document, and completes GitHub repository metadata.
Releases, tags, npm publishing, install scripts, and deployment remain out of scope
and are handled separately.

## 2. Goals and non-goals

### Goals

- Add a GitHub Actions CI workflow running the test suite and shellcheck.
- Add Dependabot for GitHub Actions updates.
- Update `SECURITY.md` to match the current Spec 4 security model (no daemon token).
- Add a CI badge to `README.md` now that CI exists.
- Record the change in `CHANGELOG.md` and add a verification record.
- Set GitHub repository topics via `gh api` (metadata only, not committed).

### Non-goals

- Releases, git tags, GitHub Releases, or date-stamping `CHANGELOG.md`.
- Removing `private: true`, npm publishing, or install/deployment scripts.
- Adding `docs/adr/` or `docs/lessons-learned/` series.
- Production code changes under `src/`, `bin/`, `web/`, `test/`, or `spike/`.
- Roadmap/requirements behavior changes.
- Changing the GitHub description or homepage (description already matches).

### Anti-goals

- A CI workflow that requires Anthropic services, secrets, or the local router.
- Claiming macOS or Windows support; the supported deployment target is Linux.
- Stale claims in `SECURITY.md` (tokens, token files) that no longer exist.

## 3. Approaches considered

- **A — Repo-side completion plus GitHub metadata (chosen).** Add CI, Dependabot,
  fix `SECURITY.md`, README CI badge, changelog/verification records, and set GitHub
  topics. Everything stays in-repo except the topics, which are one `gh api` call.
  Low risk, no release or installation commitment.
- **B — Full parity including release workflow and install script.** Rejected by the
  user in this session: no release now; deployment will be handled separately.
- **C — CI only.** Leaves outdated `SECURITY.md` and empty repo topics, so not a
  complete open-source kit.

## 4. Chosen approach details

### New files

| File | Content |
|---|---|
| `.github/workflows/ci.yml` | Triggers on `push` to `main` and on `pull_request`; `permissions: contents: read`; workflow `concurrency` cancels superseded runs on the same ref. Job `test` (timeout 15 min) on `ubuntu-latest` with Node matrix `[20, 24]`: `actions/checkout@v7`, `actions/setup-node@v7`, `npm test`. Job `shellcheck` (timeout 15 min) on `ubuntu-latest`: install `shellcheck` and lint `bin/csb-wrapper.sh` and `spike/bin/csb-logging-wrapper.sh` with `--severity=warning` (existing scripts report only info-level SC2012). No secrets, no network beyond action/package setup. |
| `.github/dependabot.yml` | Schema `version: 2`; weekly `github-actions` updates for `/` (same shape as sibling `claude-code-notify`). No `npm` ecosystem entry: the repo has no dependencies or lockfile. |
| `docs/verification/open-source-completion.md` | Verification record: static checks, test suite result, shellcheck result, GitHub topics read-back, and push/CI-run status. |

### Existing file updates

| File | Change |
|---|---|
| `SECURITY.md` | Replace outdated token-protected web UI/token file wording with the current Spec 4 model: loopback-only daemon web server with no daemon-side token; remote access only through an authenticating TLS reverse proxy; Host/Origin/JSON-content-type CSRF guards; state-dir `0700`, socket/lock/log `0600`; log/capture redaction; wrapper environment/token handling. Keep reporting channels and pre-release supported-versions policy. |
| `README.md` | Add CI status badge next to the MIT license badge, linking to the workflow. |
| `CHANGELOG.md` | Add a bullet under `## [0.1.0] - Unreleased` describing CI workflow, Dependabot, GitHub topics, and `SECURITY.md` alignment. |

### GitHub repository metadata

Set repository topics with `gh api -X PUT repos/Jeromefromcn/claude-session-bridge/topics`
to a small descriptive set, e.g. `claude-code`, `vscode-extension`,
`session-management`, `self-hosted`, `nodejs`, `daemon`.

### Decisions (calls made in this spec)

- **CI matrix:** Linux only (`ubuntu-latest`), Node 20 and 24 — matches
  `engines.node >= 20`, testing the supported floor and the deployment Node version.
- **No npm Dependabot:** zero runtime/dev dependencies, no lockfile.
- **No CI badge before CI:** now that the workflow exists, the README badge is
  accurate.
- **No release/tag/install:** explicitly deferred per user decision.
- **Topics are GitHub settings, not repo files:** applied with `gh api`, read back to
  verify.

## 5. Scope boundaries

- Touches only: `.github/workflows/ci.yml`, `.github/dependabot.yml`, `SECURITY.md`,
  `README.md`, `CHANGELOG.md`, `docs/verification/open-source-completion.md`, this
  design doc, and its plan.
- Does not touch production code under `src/`, `bin/`, `web/`, or archived `spike/`;
  nor `docs/requirements/requirements.md`, `docs/roadmap.md`, or spawning/install flow. The only
  `test/` change is adding `PATH: process.env.PATH` to raw attach payloads in
  `test/daemon-bridge.test.mjs` after the first CI run surfaced a runner PATH
  portability failure.

## 6. Test / verification plan

- `python3 -c` YAML parse check for both new `.github` YAML files.
- `npm test` green (existing suites unchanged).
- `shellcheck bin/csb-wrapper.sh spike/bin/csb-logging-wrapper.sh` (install shellcheck
  locally if available; otherwise verify in CI after push).
- Static checks: README badge link resolves, `SECURITY.md` has no stale token claims,
  no secrets in new/changed files, `git diff --stat` limited to the listed files.
- GitHub topics read back via `gh api .../topics`.
- CI execution itself can only be confirmed after the change is pushed; record that
  status honestly in the verification doc.
