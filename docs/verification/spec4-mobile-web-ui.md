# Spec 4 — Minimal Mobile Web UI/API Verification

- Date: 2026-12-29
- Branch: `spec4-mobile-web-ui`
- Node: `v20.20.2`
- Environment: local headless Linux host; daemon on `127.0.0.1` with an ephemeral port;
  fake CLI worker (`test/fixtures/fake-worker-cli.mjs`) via `bin/csb-wrapper.sh`;
  verification performed with `curl` and `python3` JSON checks (no browser available).
- Spec: [design](../superpowers/specs/2026-12-29-mobile-web-ui-design.md)
- Plan: [implementation plan](../superpowers/plans/2026-12-29-mobile-web-ui.md)

## Automated verification

### Commands and results

| Command | Result | Notes |
|---|---|---|
| `node --test test/*.test.mjs` | **PASS** — 117 tests, 117 pass, 0 fail (exit 0) | Formal suite, including new `test/redact.test.mjs`, `test/history.test.mjs`, `test/web-ui-static.test.mjs`, `test/web-ui-behavior.test.mjs` and updated `test/web-api.test.mjs`. |
| `npm test` | **PASS** — 123 tests, 123 pass, 0 fail (exit 0) | Formal suite plus `spike/test/*.test.mjs` (6). |
| Inline UI script syntax | **PASS** | Extracted `<script>` from `web/index.html` compiled with `new Function` (syntax OK). |

### Covered automated scenarios

- **Redaction** (`test/redact.test.mjs`): `redactSecrets` masks `Authorization: Bearer`
  / `Bearer` values, env-style `*_TOKEN`/`*_KEY`/`*_SECRET`/`*_PASSWORD` values,
  `sk-` keys, password-only URL userinfo (`redis://:pass@host`), quoted env values, and
  URL userinfo while leaving ordinary log lines untouched; `createLogger`
  writes timestamped, redacted lines to the log file and `close()` flushes.
- **Token removal and guards** (`test/web-api.test.mjs`): `GET /` works without token
  markup; `GET /api/sessions` works with no auth header; no `web-token` file is
  generated; non-JSON POST → `415 {"error":"content-type must be application/json"}`;
  foreign `Origin` POST/GET → `403 {"error":"forbidden origin"}`; unknown `Host` →
  `403 {"error":"forbidden host"}`; allowlisted `CSB_WEB_ALLOWED_HOSTS` host accepted
  with matching `Origin` ignoring ports; rejected requests never reach the worker.
- **Visibility regression** (`test/web-api.test.mjs`, `test/bgs.test.mjs`): hidden
  sessions omitted from list and all direct routes 404; `/bgs off` hides, `/bgs on`
  replays pending; web-origin `/bgs`-like text forwarded as a normal message.
- **Bounded history** (`test/history.test.mjs`, `test/web-api.test.mjs`): backward
  transcript paging across 120 messages (50/50/20, stable ids, no overlap, chronological);
  events fallback and paging; truncation caps (4000-char text, 10 tools, `toolsTotal`/
  `toolsTruncated`, ≤160-char previews); invalid and source-mismatched cursors reject;
  title transcript fallback reads a bounded head slice; API `history_limit` validation
  (`0`/`201`/`abc` → 400) and `history_before` paging/400; oversized >4 MiB transcript
  lines advance strictly past the scan budget without fixed-point cursors; scan-window
  boundary aligned on a newline does not end history early; complete lines up to the
  4 MiB scan budget are parsed and text-truncated; events-fallback pagination works
  with a meta-only transcript present and rejects source-mismatched cursors.
- **Pending/messaging regression** (`test/web-api.test.mjs`): permission allow/deny,
  structured `AskUserQuestion` answers, duplicate/canceled 409, canonical pending shape,
  message round-trip to attached extension client, invalid respond mapping.
- **UI static checks** (`test/web-ui-static.test.mjs`): no login/token/localStorage/
  `Authorization`/`Bearer` strings; includes `Load earlier`, truncation markers and
  `history_before`/`toolsTotal`/`toolsTruncated`.
- **UI behavior check** (`test/web-ui-behavior.test.mjs`, fake DOM): switching sessions
  clears the previous session's message/pending DOM and composer draft before the new
  detail response resolves.
- **Response and dead-worker checks** (`test/web-api.test.mjs`): HTML response sets
  strict CSP plus `no-store`/`nosniff`/`no-referrer`; malformed `Host` returns 403 and
  malformed session-id percent-encoding returns 404 (no 500); empty `history_before=`
  returns 400 invalid cursor; killing the worker makes `POST .../messages` return
  `409 {"error":"session worker is not running"}`; a 5000-char transcript message is
  truncated to 4000 with `truncated:true` through the HTTP detail route.

## Manual verification (loopback API with fake worker)

Daemon started on loopback with a temp state dir/socket, `--web-port 0`,
`CSB_WEB_ALLOWED_HOSTS=csb.example.ts.net`; fake worker attached through
`bin/csb-wrapper.sh`, initialized, then `/bgs on` sent as an extension client frame.

### Observed results

| # | Check | Result | Observed |
|---|---|---|---|
| 1 | `GET /` page without login markup; no `web-token` file created | **PASS** | `HTTP 200`, title `Claude Session Bridge` present, `Enter access token` absent, `web-token` file absent. |
| 2 | `GET /api/sessions` without auth header | **PASS** | `HTTP 200` with visible session (`bgsVisible:true`, `alive:true`). |
| 3 | `POST .../messages` with `Content-Type: text/plain` | **PASS** | `HTTP 415` `{"error":"content-type must be application/json"}`. |
| 4 | `POST .../messages` with `Origin: https://evil.example` | **PASS** | `HTTP 403` `{"error":"forbidden origin"}`. |
| 5 | `GET .../sessions/<id>` with `Host: evil.example` | **PASS** | `HTTP 403` `{"error":"forbidden host"}`. |
| 6 | `Host: csb.example.ts.net` + `Origin: https://csb.example.ts.net:8443` | **PASS** | `HTTP 200` (allowlisted host, port-insensitive Origin match). |
| 7 | Same-origin JSON message round-trip | **PASS** | `POST` → `HTTP 202 {"ok":true}`; extension/fake-worker observed `echo:hello from curl`. |
| 8 | Bounded pagination after 31 web messages (62 events) | **PASS** | Default `history_limit=50` → `source=events`, 50 messages, `hasMore=true`, `nextCursor=e:28`, unique ids, chronological; `history_limit=200` → 200 (62 messages); older page via `history_before` → 12 messages, no overlap, `hasMore=false`, `nextCursor=null`. |
| 9 | Invalid history params | **PASS** | `history_limit=0/201/abc` → `HTTP 400 {"error":"history_limit must be an integer between 1 and 200"}`; `history_before=bogus` → `HTTP 400 {"error":"invalid history cursor"}`. |
| 10 | Pending permission card + respond | **PASS** | Pending showed `can_use_tool` `Write` (`perm-1`); `POST respond {"decision":"allow"}` → `HTTP 200 {"ok":true}`; worker result `perm:allow`. |
| 11 | Pending `AskUserQuestion` card + respond | **PASS** | Pending showed `AskUserQuestion` (`question-2`); `POST respond {"answers":{"Which?":"Blue"}}` → `HTTP 200 {"ok":true}`; worker result received; pending list empty afterwards. |
| 12 | `/bgs off` hides session | **PASS** | After `/bgs off`, `GET /api/sessions/<id>` → `HTTP 404 {"error":"session not found"}`; `GET /api/sessions` → `{"sessions":[]}`. |

Representative commands:

```bash
curl -s -o /dev/null -w '%{http_code}\n' "http://127.0.0.1:<port>/"
curl -s "http://127.0.0.1:<port>/api/sessions"
curl -s -X POST -H 'Content-Type: text/plain' -d '{"text":"csrf-plain"}' \
  "http://127.0.0.1:<port>/api/sessions/<id>/messages"
curl -s -X POST -H 'Content-Type: application/json' -H 'Origin: https://evil.example' \
  -d '{"text":"csrf-origin"}' "http://127.0.0.1:<port>/api/sessions/<id>/messages"
curl -s -H 'Host: evil.example' "http://127.0.0.1:<port>/api/sessions/<id>"
curl -s -H 'Host: csb.example.ts.net' -H 'Origin: https://csb.example.ts.net:8443' \
  "http://127.0.0.1:<port>/api/sessions"
curl -s "http://127.0.0.1:<port>/api/sessions/<id>?history_limit=50"
curl -s "http://127.0.0.1:<port>/api/sessions/<id>?history_limit=50&history_before=e:28"
```

### Caveats

- **Browser / phone-viewport UI interactions were not performed.** The verification
  environment is a headless server without a browser. The page is covered by static
  tests, a fake-DOM behavior test (session-switch reset), inline-script syntax checking,
  and API-level checks; visual/interactive checks
  ("Load earlier" scrolling, prompt cards, composer states, 409 banner) should be done
  once in a phone browser (e.g. through the nginx/Tailscale setup in Spec 5).
- Manual history checks used the **events** source because the fake worker writes no
  Claude transcript. Transcript backward paging, truncation caps, and the bounded title
  read are covered by `test/history.test.mjs`.
- Verification used the **fake CLI worker**, not a live extension/real CLI session.
  Spec 4 does not require a real-extension click-through (Spec 1–3 already recorded);
  web/extension parity remains recommended in the remaining manual steps in
  `spike/handoff.md`.
- The pre-existing `web-token` file is not deleted automatically; the daemon simply no
  longer reads or generates it. Users may remove it manually.
