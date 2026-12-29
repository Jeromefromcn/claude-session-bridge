# Web UI Hide-from-Web Verification

- Date: 2026-12-30
- Branch: `feat/web-hide-session`
- Node: `v20.20.2`
- Environment: local headless Linux host; daemon on `127.0.0.1` with an ephemeral port;
  fake CLI worker (`test/fixtures/fake-worker-cli.mjs`) via `bin/csb-wrapper.sh`;
  web UI verified through the Node VM DOM harness (no browser available).
- Spec: [design](../superpowers/specs/2026-12-29-web-ui-bgs-off-design.md)
- Plan: [implementation plan](../superpowers/plans/2026-12-29-web-ui-bgs-off.md)

## Automated verification

### Commands and results

| Command | Result | Notes |
|---|---|---|
| `node --test test/*.test.mjs` | **PASS** — 139 tests, 139 pass, 0 fail (exit 0) | Formal suite, including new hide API and UI behavior tests. |
| `npm test` | **PASS** — 147 tests, 147 pass, 0 fail (exit 0) | Formal suite plus `spike/test/*.test.mjs` (8). |

### Covered automated scenarios

- **Web hide API** (`test/web-api.test.mjs`): `POST /api/sessions/:id/hide` on a
  visible session returns `200 {"ok":true}`; the session leaves
  `GET /api/sessions`; detail, messages, respond, and repeated hide then return
  `404 {"error":"session not found"}`; no frames are emitted to the extension client
  and nothing is forwarded to the worker/state file; the daemon log records
  `bgs_command ... client=web action=off visible=false`; extension `/bgs status`
  reports `bgs: off — hidden from the web UI` and `/bgs on` restores history, pending
  prompt, and answering.
- **Validation and edge cases** (`test/web-api.test.mjs`): GET on `/hide` → 405;
  non-JSON content type → 415; invalid JSON → `400 {"error":"invalid JSON body"}`;
  unknown id → canonical 404; failed attempts leave the session visible; a session
  whose worker was killed (alive=false) can still be hidden; two overlapping hide
  requests (one holding its body open while the other completes) yield one 200 and
  one `404 {"error":"session not found"}`.
- **Web UI behavior** (`test/web-ui-behavior.test.mjs`): Hide button is hidden on the
  sessions view and shown in detail; confirming sends
  `POST /api/sessions/A/hide` with `{}`, returns to the session list, removes the
  session card, and shows the "Session hidden from the web UI" notice; declining the
  confirm sends no request; a 500 response keeps detail view and shows the error
  banner; a 404 returns to the list with the notice; `busy` is released for later
  actions.

## Manual verification

Loopback check with the real daemon, `bin/csb-wrapper.sh`, and the fake worker (temporary
script outside the repo; temp state dir removed afterwards):

- Enabled visibility via extension frame `/bgs on`; `GET /api/sessions` showed 1 session.
- `POST /api/sessions/<id>/hide` → `200 {"ok":true}`.
- `GET /api/sessions` → 0 sessions; `GET /api/sessions/<id>` →
  `404 {"error":"session not found"}`.
- Daemon log: `bgs_command session=<id> client=web action=off visible=false`.
- Extension feedback after `/bgs status`: `bgs: off — hidden from the web UI`.

A real-browser click-through was not performed because no browser is available on this
host; the Hide button flow is covered by the VM DOM harness tests above.
