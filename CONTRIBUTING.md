# Contributing

Thanks for helping improve claude-session-bridge.

## Development

- Runtime requires Node.js >= 20; there are no runtime dependencies.
- Run the formal test suite: `node --test test/*.test.mjs`
- Run the full suite (formal + spike): `npm test`
- Run only the spike/capture tests: `npm run test:spike`

## Ground rules

- The official VS Code extension stays the desktop UI; never patch the extension
  bundle.
- Integrate only through `claudeCode.claudeProcessWrapper`.
- No Anthropic account or service dependencies: model traffic goes through the local
  Claude Code harness and the custom router (`ANTHROPIC_BASE_URL` /
  `ANTHROPIC_AUTH_TOKEN`).
- Do not set a custom `CLAUDE_CONFIG_DIR`; transcripts stay under
  `~/.claude/projects/...`.
- Never commit secrets or tokens; keep them out of logs and captures too.
- All committed text (code, docs, commit messages, PRs) must be in English.
- Follow the phase workflow and approval gates in [docs/roadmap.md](docs/roadmap.md)
  and `CLAUDE.md`.

## Pull requests

- One logical change per PR.
- Add or update tests for behavior changes; keep the suite green.
- Update `CHANGELOG.md`.
- Update roadmap/status honestly when a phase or deliverable changes.
