# Open-source Static Repository Files Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add the static open-source repository files (LICENSE, CONTRIBUTING, SECURITY, CODE_OF_CONDUCT, CHANGELOG, GitHub issue/PR templates) and align README, package.json, and .gitignore, with no functional, CI, or install-flow changes.

**Architecture:** Documentation and repository metadata only. No runtime code, tests, or protocol behavior changes; verification is static checks (JSON validity, relative links, file scope, secret scan) plus running the unchanged test suite.

**Tech Stack:** Markdown, MIT license text, JSON (`package.json`), GitHub issue/PR templates.

**Spec:** [docs/superpowers/specs/2026-12-29-open-source-static-files-design.md](../specs/2026-12-29-open-source-static-files-design.md)

## Global Constraints

- Work on a new branch `oss-static-files` created from `main`; never commit to `main` unless instructed. One logical change per commit; commit messages in English and end with `Co-Authored-By: Claude Code <noreply@anthropic.com>`. Do not push unless instructed.
- Static files only. Do not touch `src/`, `bin/`, `web/`, `test/`, `spike/`, `docs/requirements/requirements.md`, `docs/roadmap.md`, or the Spec 1/2 design/plan/verification docs.
- Do not add CI workflows, Dependabot, `install.sh`, systemd/deployment scripts, or ADR/lessons-learned series.
- All committed text in English. No secrets or tokens anywhere. The only email allowed is the public maintainer address `jeromefromcn@gmail.com` in `SECURITY.md`.
- License: MIT, `Copyright (c) 2026 Jerome Jiang`, same license text as `claude-code-notify/LICENSE`.
- Keep `package.json` `private: true`, `version: "0.1.0"`, `type: "module"`, `engines`, and existing scripts unchanged.
- README gets a license badge only — no CI badge. Status text must not claim unimplemented features (`/bgs` and Spec 4/5 are pending).
- Relative Markdown links in every new/updated doc must resolve to existing files.
- `node --test test/*.test.mjs` (74 tests) and `npm test` (80 tests) remain green and unchanged.

## Review Focus

- Relative links inside `.github/ISSUE_TEMPLATE/*.md` and `.github/PULL_REQUEST_TEMPLATE.md`: depth is two levels below repo root (`../../docs/roadmap.md`), so they must resolve from the `.github/...` directory, not the repo root (Task 3, Task 4).
- README claims vs implemented reality: the Status line must say Spec 1–2 complete and Spec 3–5 pending, and no text may imply `/bgs` or a finished web UI exists (Task 1, Task 2).
- `package.json` accidental damage: must remain valid JSON with `private: true` and all existing scripts preserved; no npm publish intent (Task 1, Task 4).
- Secret leakage in new docs/templates: example log paths and token guidance must never include real tokens; only `SECURITY.md` carries the public maintainer email (Task 2, Task 3, Task 4).
- `LICENSE` correctness: exact MIT warranty/permission text with `Copyright (c) 2026 Jerome Jiang` (Task 1, Task 4).

---

### Task 0: Branch setup and commit approved design/plan

**Files:**
- Add: `docs/superpowers/specs/2026-12-29-open-source-static-files-design.md`
- Add: `docs/superpowers/plans/2026-12-29-open-source-static-files.md`

- [ ] **Step 1: Create the feature branch**

```bash
git checkout -b oss-static-files
```

Expected: `Switched to a new branch 'oss-static-files'`.

- [ ] **Step 2: Commit the approved design and this plan**

```bash
git add docs/superpowers/specs/2026-12-29-open-source-static-files-design.md docs/superpowers/plans/2026-12-29-open-source-static-files.md
git commit -m "docs: add static open-source files design and plan

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 1: License and package metadata

**Files:**
- Create: `LICENSE`
- Modify: `package.json`
- Modify: `.gitignore`
- Modify: `README.md` (badge line, Status line, License section)

**Interfaces:**
- Consumes: nothing.
- Produces: `LICENSE` (MIT, `Copyright (c) 2026 Jerome Jiang`); `package.json` with `description`, `license: "MIT"`, `repository`; README badge linking `LICENSE`.

- [ ] **Step 1: Create `LICENSE`**

Write the standard MIT License text, identical in substance to `claude-code-notify/LICENSE`:

```
MIT License

Copyright (c) 2026 Jerome Jiang

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

- [ ] **Step 2: Update `package.json`**

Add these top-level fields while keeping every existing field/script unchanged and `private: true`:

```json
"description": "Bridge the official Claude Code VS Code extension to a daemon-owned session with a minimal mobile web UI.",
"license": "MIT",
"repository": "https://github.com/Jeromefromcn/claude-session-bridge",
```

- [ ] **Step 3: Harden `.gitignore`**

Append:

```
coverage/
.idea/
.vscode/
*.swp
```

- [ ] **Step 4: Update `README.md`**

- Add a license badge immediately under the `# claude-session-bridge` title:
  `[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)`
- Replace the entire Status paragraph with:
  `**Status:** In development — Spec 1 (core session bridge) and Spec 2 (shared prompt/control-request handling) are complete; Spec 3 (\`/bgs\` visibility), Spec 4 (minimal mobile web UI/API), and Spec 5 (hardening, deployment and compatibility) are pending (see [docs/roadmap.md](docs/roadmap.md)). Spike-era notes are archived under [spike/](spike/).`
- Replace the License section body (`TBD.`) with `[MIT](LICENSE)`.

- [ ] **Step 5: Verify**

```bash
node -e 'const p=require("./package.json"); if(p.license!=="MIT"||p.private!==true||!p.description||!p.repository||!p.scripts?.test) process.exit(1); console.log(p.name, p.version, p.license)'
grep -q "Copyright (c) 2026 Jerome Jiang" LICENSE
grep -q "\[MIT\](LICENSE)" README.md
```

Expected: prints `claude-session-bridge 0.1.0 MIT`; both greps exit 0.

- [ ] **Step 6: Commit**

```bash
git add LICENSE package.json .gitignore README.md
git commit -m "docs: add MIT license and package metadata

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 2: Community, security, and README sections

**Files:**
- Create: `CONTRIBUTING.md`
- Create: `SECURITY.md`
- Create: `CODE_OF_CONDUCT.md`
- Modify: `README.md`

**Interfaces:**
- Consumes: `LICENSE`, `docs/roadmap.md`, `CLAUDE.md` conventions.
- Produces: `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`; README sections `## Security`, `## Contributing`, `## Related work` placed before `## License`.

- [ ] **Step 1: Create `CONTRIBUTING.md`**

Include these sections and required content (English):

- **Development:** requires Node.js >= 20, no runtime dependencies. Test commands:
  `node --test test/*.test.mjs` (formal suite), `npm test` (formal + spike),
  `npm run test:spike`.
- **Ground rules:** official VS Code extension stays the desktop UI; never patch the
  extension bundle; integrate only through `claudeCode.claudeProcessWrapper`; no
  Anthropic account/service dependencies (custom router via `ANTHROPIC_BASE_URL` /
  `ANTHROPIC_AUTH_TOKEN`); no custom `CLAUDE_CONFIG_DIR`; transcripts stay under
  `~/.claude/projects/...`; no secrets or tokens in repo/logs/captures; all committed
  text (code, docs, commit messages, PRs) in English; follow the phase workflow and
  approval gates in [docs/roadmap.md](docs/roadmap.md) and `CLAUDE.md`.
- **Pull requests:** one logical change per PR; add/update tests; update
  `CHANGELOG.md`; update roadmap/status honestly; keep the suite green.

- [ ] **Step 2: Create `SECURITY.md`**

Mirror `claude-code-notify/SECURITY.md` structure, adapted:

- **Supported Versions:** only the latest release is supported with security fixes
  (project is currently pre-release `0.1.x`).
- **Reporting a Vulnerability:** do not open a public GitHub issue. Report privately
  via GitHub Security Advisories
  (`https://github.com/Jeromefromcn/claude-session-bridge/security/advisories/new`,
  preferred) or email `jeromefromcn@gmail.com`. Include what you found, steps to
  reproduce, and potential impact; acknowledge within 5 business days.
- **Scope:** local web API token handling and state-directory permissions
  (`~/.local/state/claude-session-bridge/`, token file mode `0600`); Unix socket
  access/permissions; wrapper environment and token handling (no token logging);
  log/capture redaction; no secrets committed to the repo; localhost/Tailscale-only
  binding expectations. No third-party runtime dependencies.

- [ ] **Step 3: Create `CODE_OF_CONDUCT.md`**

Same short form as `claude-code-notify/CODE_OF_CONDUCT.md`: states the project follows
the [Contributor Covenant](https://www.contributor-covenant.org/version/2/1/code_of_conduct/)
v2.1, asks for respectful constructive behavior, and directs reports to the repository
owner via a GitHub issue or direct contact.

- [ ] **Step 4: Modify `README.md`**

Insert before the `## License` heading:

- `## Security` — short bullets: local token auth for the web API/UI; bind loopback or
  Tailscale-only, never a public port; logs/captures redact tokens and secrets; state
  and token live under `~/.local/state/claude-session-bridge/` (mode `0600`); report
  vulnerabilities per [SECURITY.md](SECURITY.md).
- `## Contributing` — link [CONTRIBUTING.md](CONTRIBUTING.md) and
  [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
- `## Related work` — note the bridge builds on the official extension's
  `claudeCode.claudeProcessWrapper` mechanism and stream-json protocol; standalone UI
  projects (CloudCLI, Happy, and similar) were evaluated and rejected because the
  official extension must remain the desktop UI; repository conventions and static
  open-source files reference [claude-code-notify](https://github.com/Jeromefromcn/claude-code-notify)
  (no runtime dependency, no shared code).

- [ ] **Step 5: Verify**

```bash
test -f CONTRIBUTING.md && test -f SECURITY.md && test -f CODE_OF_CONDUCT.md
grep -q "\[SECURITY.md\](SECURITY.md)" README.md
grep -q "\[CONTRIBUTING.md\](CONTRIBUTING.md)" README.md
grep -q "\[CODE_OF_CONDUCT.md\](CODE_OF_CONDUCT.md)" README.md
grep -q "## Related work" README.md
```

Expected: all commands exit 0.

- [ ] **Step 6: Commit**

```bash
git add CONTRIBUTING.md SECURITY.md CODE_OF_CONDUCT.md README.md
git commit -m "docs: add contributing, security, and code of conduct guides

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 3: Changelog and GitHub templates

**Files:**
- Create: `CHANGELOG.md`
- Create: `.github/ISSUE_TEMPLATE/bug_report.md`
- Create: `.github/ISSUE_TEMPLATE/feature_request.md`
- Create: `.github/PULL_REQUEST_TEMPLATE.md`

**Interfaces:**
- Consumes: existing spec/roadmap facts (Spec 1–2 complete).
- Produces: changelog with `[0.1.0] - Unreleased`; GitHub issue/PR templates.

- [ ] **Step 1: Create `CHANGELOG.md`**

Header: Keep a Changelog format and Semantic Versioning statement. First entry:

```markdown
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
```

No release date is claimed.

- [ ] **Step 2: Create `.github/ISSUE_TEMPLATE/bug_report.md`**

Frontmatter: `name: Bug report`, `about: Something isn't working as expected`,
`title: ""`, `labels: bug`. Sections: What happened; Expected behavior; Steps to
reproduce; Environment (Node version, Claude Code CLI/extension version, OS, git
commit/version); Logs — mention daemon log path
`~/.local/state/claude-session-bridge/daemon.log`, instruct to redact tokens/secrets
and never paste the web token.

- [ ] **Step 3: Create `.github/ISSUE_TEMPLATE/feature_request.md`**

Frontmatter: `name: Feature request`, `about: Suggest an idea or improvement`,
`title: ""`, `labels: enhancement`. Sections: Problem; Proposed solution;
Alternatives considered; Additional context — link the roadmap with the
two-level-deep relative path `../../docs/roadmap.md` and note it may already be
planned.

- [ ] **Step 4: Create `.github/PULL_REQUEST_TEMPLATE.md`**

Sections: What & why (one logical change per PR); Checklist with items:
`node --test test/*.test.mjs` passes; `CHANGELOG.md` updated; docs/roadmap status
updated honestly; no secrets/tokens committed; no extension bundle patch; committed
text in English.

- [ ] **Step 5: Verify**

```bash
test -f CHANGELOG.md
test -f .github/ISSUE_TEMPLATE/bug_report.md
test -f .github/ISSUE_TEMPLATE/feature_request.md
test -f .github/PULL_REQUEST_TEMPLATE.md
test -f "$(cd .github/ISSUE_TEMPLATE && realpath -m ../../docs/roadmap.md)"
grep -q "\[0.1.0\] - Unreleased" CHANGELOG.md
```

Expected: all commands exit 0.

- [ ] **Step 6: Commit**

```bash
git add CHANGELOG.md .github/ISSUE_TEMPLATE/bug_report.md .github/ISSUE_TEMPLATE/feature_request.md .github/PULL_REQUEST_TEMPLATE.md
git commit -m "docs: add changelog and GitHub issue/PR templates

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 4: Final verification and report

**Files:** none created/modified (verification only).

- [ ] **Step 1: Validate all relative Markdown links**

```bash
node -e '
const fs = require("fs"), path = require("path");
const files = ["README.md","CONTRIBUTING.md","SECURITY.md","CODE_OF_CONDUCT.md","CHANGELOG.md",".github/ISSUE_TEMPLATE/bug_report.md",".github/ISSUE_TEMPLATE/feature_request.md",".github/PULL_REQUEST_TEMPLATE.md"];
let bad = 0;
for (const f of files) {
  const text = fs.readFileSync(f, "utf8");
  for (const m of text.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
    const link = m[1];
    if (/^[a-z]+:/i.test(link) || link.startsWith("#")) continue;
    const target = path.resolve(path.dirname(f), link);
    if (!fs.existsSync(target)) { console.error("BROKEN", f, "->", link); bad++; }
  }
}
process.exit(bad ? 1 : 0);
'
```

Expected: exit 0, no `BROKEN` lines.

- [ ] **Step 2: Run the full test suites**

```bash
node --test test/*.test.mjs
npm test
```

Expected: formal suite 74 pass / 0 fail; `npm test` 80 pass / 0 fail.

- [ ] **Step 3: Confirm changed file scope**

```bash
git diff --stat main...HEAD
git status --short
```

Expected: only `LICENSE`, `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`,
`CHANGELOG.md`, the three `.github` templates, `README.md`, `package.json`,
`.gitignore`, and the design/plan docs under `docs/superpowers/` appear; working tree
clean.

- [ ] **Step 4: Secret scan of changed files**

```bash
git diff main...HEAD -- . ':!docs/superpowers' | grep -nEi 'sk-[A-Za-z0-9]|bearer [A-Za-z0-9]|token=[A-Za-z0-9]|password=' || true
```

Expected: no matches (review any match manually; the docs may contain the word
`token` in prose/links, which this pattern does not flag).

- [ ] **Step 5: Report final state**

Report the commit list, test totals, link/JSON verification results, and confirm no
functional/CI/install files changed. If anything fails, fix in the owning task and
re-run all verification.

---

## Self-Review Notes

- **Spec coverage:** §4 new files (Task 1 LICENSE; Task 2 CONTRIBUTING/SECURITY/CODE_OF_CONDUCT; Task 3 CHANGELOG/templates), existing updates (Task 1 package.json/.gitignore/README badge+status+License; Task 2 README sections), decisions/output boundaries honored, §6 verification (Task 4).
- **Step scan:** each step names exact file, exact content requirements or verbatim text, and a checkable verification command; no TBD or placeholder steps.
- **Consistency:** README links, GitHub template relative paths (`../../docs/roadmap.md`), `package.json` fields, and `.gitignore` additions match across tasks and the spec.
- **Review Focus:** each uncovered failure mode (template link depth, README overclaims, package.json damage, secret leakage, license text) has a verification in Tasks 1–4.
- **Proportion:** plan stays near spec size; doc bodies are specified by required sections/content rather than fully transcribed except fixed text (LICENSE, changelog entry, field values).
