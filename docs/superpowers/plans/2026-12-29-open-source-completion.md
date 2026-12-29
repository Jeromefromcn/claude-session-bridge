# Open-source Repository Completion Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Complete the repository's open-source elements with CI, Dependabot, corrected security documentation, and GitHub repository topics.

**Architecture:** Static repository changes only: a GitHub Actions workflow and Dependabot config under `.github/`, updated `SECURITY.md`/`README.md`/`CHANGELOG.md`, a verification record, and one `gh api` metadata update for topics. No production code changes.

**Tech Stack:** GitHub Actions, GitHub Dependabot, Bash, Node.js (`node --test`), `gh` CLI.

**Spec:** [docs/superpowers/specs/2026-12-29-open-source-completion-design.md](../specs/2026-12-29-open-source-completion-design.md)

## Global Constraints

- Committed text must be English only.
- No secrets, tokens, or Anthropic account/service dependencies in CI.
- No release, tag, npm publish, install script, or deployment changes.
- Do not commit to `main` unless instructed; leave changes uncommitted unless asked.
- No changes under `src/`, `bin/`, `web/`, `test/`, `spike/`.

## Review Focus

- Workflow YAML validity and that `npm test` needs no network or secrets.
- Action version tags must exist (`actions/checkout@v7`, `actions/setup-node@v7`).
- Shellcheck must cover both tracked shell scripts without failing on existing patterns.
- `SECURITY.md` must not claim a daemon token or `web-token` file exists.
- `README.md` badge links must point to the real workflow path.
- GitHub topics applied only via `gh api` and read back; no repo file holds them.

---

### Task 1: CI workflow and Dependabot

**Files:**
- Create: `.github/workflows/ci.yml`
- Create: `.github/dependabot.yml`

**Interfaces:**
- Consumes: `package.json` `test` script (`node --test test/*.test.mjs spike/test/*.test.mjs`), shell scripts `bin/csb-wrapper.sh`, `spike/bin/csb-logging-wrapper.sh`.
- Produces: workflow `CI` with jobs `test` (Node 20/24) and `shellcheck`; Dependabot weekly `github-actions` config.

- [ ] **Step 1: Create `.github/workflows/ci.yml`**

```yaml
name: CI

on:
  push:
    branches: [main]
  pull_request:

permissions:
  contents: read

concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: true

jobs:
  test:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    strategy:
      matrix:
        node-version: [20, 24]
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: ${{ matrix.node-version }}
      - run: npm test

  shellcheck:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@v7
      - run: sudo apt-get update && sudo apt-get install -y shellcheck
      - run: shellcheck --severity=warning bin/csb-wrapper.sh spike/bin/csb-logging-wrapper.sh
```

- [ ] **Step 2: Create `.github/dependabot.yml`**

```yaml
version: 2
updates:
  - package-ecosystem: "github-actions"
    directory: "/"
    schedule:
      interval: "weekly"
```

- [ ] **Step 3: Validate YAML and shell scripts locally**

Run:
```bash
python3 -c 'import yaml; [yaml.safe_load(open(f)) for f in [".github/workflows/ci.yml", ".github/dependabot.yml"]]; print("yaml ok")'
bash -n bin/csb-wrapper.sh && bash -n spike/bin/csb-logging-wrapper.sh && echo "bash syntax ok"
```
Expected: `yaml ok` and `bash syntax ok`.

- [ ] **Step 4: Verify action tags exist**

Run: `gh api repos/actions/checkout/releases/latest --jq .tag_name` and
`gh api repos/actions/setup-node/releases/latest --jq .tag_name`.
Expected: major versions `v7` / `v7` (or newer) matching the pinned tags.

### Task 2: Update security, README badge, changelog

**Files:**
- Modify: `SECURITY.md`
- Modify: `README.md`
- Modify: `CHANGELOG.md`

**Interfaces:**
- Consumes: current Spec 4 security model (loopback-only web, no daemon token, Host/Origin/JSON-content-type guards, state-dir `0700`, socket/lock/log `0600`, redaction); workflow path `.github/workflows/ci.yml`.
- Produces: accurate `SECURITY.md` scope section, CI badge in `README.md`, completion bullet in `CHANGELOG.md`.

- [ ] **Step 1: Update `SECURITY.md` Scope section**

Replace the token-protected/token-file wording with the current model:

```markdown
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
```

- [ ] **Step 2: Add CI badge to `README.md`**

Immediately before the existing MIT license badge line, add:

```markdown
[![CI](https://github.com/Jeromefromcn/claude-session-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/Jeromefromcn/claude-session-bridge/actions/workflows/ci.yml)
```

- [ ] **Step 3: Add changelog bullet**

Under `## [0.1.0] - Unreleased` → `### Added`, append:

```markdown
- Open-source repository completion: GitHub Actions CI (tests on Node 20/24, shellcheck),
  Dependabot for GitHub Actions, GitHub repository topics, and `SECURITY.md` aligned
  with the token-free loopback web model.
```

- [ ] **Step 4: Static verification**

Run:
```bash
grep -n "token-protected\|token file\|web-token" SECURITY.md || echo "no stale token claims"
grep -n "actions/workflows/ci.yml" README.md
```
Expected: no stale token claims; badge line found.

### Task 3: Verification record, GitHub topics, final checks

**Files:**
- Create: `docs/verification/open-source-completion.md`

**Interfaces:**
- Consumes: results from Tasks 1–2, `gh` authenticated access to `Jeromefromcn/claude-session-bridge`.
- Produces: verification record with observed outputs; GitHub repository topics set to `claude-code`, `vscode-extension`, `session-management`, `self-hosted`, `nodejs`, `daemon`.

- [ ] **Step 1: Set GitHub topics and read them back**

Run:
```bash
gh api -X PUT repos/Jeromefromcn/claude-session-bridge/topics --input - <<'EOF'
{"names":["claude-code","vscode-extension","session-management","self-hosted","nodejs","daemon"]}
EOF
gh api repos/Jeromefromcn/claude-session-bridge/topics -H "Accept: application/vnd.github.mercy-preview+json"
```
Expected: read-back includes exactly the six topics.

- [ ] **Step 2: Run full test suite and secret scan**

Run:
```bash
npm test
git grep -nE 'sk-ant-|ANTHROPIC_AUTH_TOKEN=[^$ ]|ghp_[A-Za-z0-9]{20}' -- .github SECURITY.md README.md CHANGELOG.md || echo "no secret patterns"
```
Expected: `npm test` all pass (140 tests); no secret patterns.

- [ ] **Step 3: Write `docs/verification/open-source-completion.md`**

Record date 2026-12-29, branch `main`, spec/plan links, observed results for YAML parse, bash syntax, action tag check, `npm test`, stale-token grep, secret scan, `gh` topics read-back, and CI run status as pending push (not yet triggered because changes are uncommitted).

- [ ] **Step 4: Confirm scope of diff**

Run: `git status --short` and `git diff --stat`.
Expected: only `.github/workflows/ci.yml`, `.github/dependabot.yml`, `SECURITY.md`, `README.md`, `CHANGELOG.md`, `docs/verification/open-source-completion.md`, the design spec, the plan, and the earlier roadmap status line.
