# Verification — Wrapper Compatibility and Operational Fallback (2026-12-30)

Spec: [wrapper compatibility fallback design](../superpowers/specs/2026-12-30-wrapper-compatibility-fallback-design.md)
Plan: [wrapper compatibility fallback plan](../superpowers/plans/2026-12-30-wrapper-compatibility-fallback.md)

## Sandboxed cross-cwd `--resume` probe (Task 3)

Status: **PASS** — cross-cwd resume succeeded; policy set `RESUME_ACROSS_CWD = true`.

- CLI: `claude --version` → `2.1.358 (Claude Code)`.
- Sandbox: temporary root with temp `HOME`, `XDG_*`, `TMPDIR`, workspaces A and B,
  and `ANTHROPIC_BASE_URL=http://127.0.0.1:3999` pointing at a local stub HTTP
  server (dummy `ANTHROPIC_AUTH_TOKEN=probe-dummy`,
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `DISABLE_TELEMETRY=1`,
  `DISABLE_AUTOUPDATER=1`, `--setting-sources=local`). Real `~/.claude`, real
  router, and real credentials were not used.
- Created session `11111111-1111-4111-8111-111111111111` in A with
  `claude -p "probe-one" --output-format json --session-id ...` — exit 0;
  transcript under `<temp HOME>/.claude/projects/-tmp-...-a/<id>.jsonl`.
- Resumed the same id from B with `claude -p "probe-two" --output-format json
  --resume <id>` — exit 0; stub request body contained `probe-one` (prior
  history loaded); no new transcript under a B project directory.
- Real `~/.claude/projects` contained no new `tmp` project directories.
- Sandbox root removed and stub server stopped after the probe.

Policy consequence: when the attach cwd differs from the recorded cwd, the
live restart/revive path uses the latest attach cwd (`resolveResumeCwd` with
`RESUME_ACROSS_CWD = true`) and updates session cwd.
