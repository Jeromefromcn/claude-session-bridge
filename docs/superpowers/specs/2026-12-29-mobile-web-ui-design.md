# Spec 4 — Minimal mobile web UI/API: Design

- Status: **approved (2026-12-29)**
- Date: 2026-12-29
- Covers: FR-5, FR-6, FR-7, FR-8; NFR-2, NFR-3, NFR-4, NFR-9, NFR-10; AC-5,
  AC-7, AC-10; AC-4 / AC-9 at UI level
- Source of truth: [requirements.md](../../requirements/requirements.md), [roadmap.md](../../roadmap.md)
- Predecessors: [Spec 1 design](2026-12-28-core-session-bridge-design.md),
  [Spec 2 design](2026-12-28-shared-prompt-handling-design.md),
  [Spec 3 design](2026-12-29-bgs-visibility-design.md)

## 1. Intent

Finish the self-hosted, phone-first companion web UI and HTTP API so the user can
monitor and drive `/bgs`-visible sessions from a phone: list visible sessions, read
bounded conversation history, answer permission / `AskUserQuestion` prompts, and send
follow-up messages. The prototype already implements the core routes and pages; this
spec tightens them to the formal requirements: bounded/paginated history, defined
authentication posture (nginx-layer TLS + auth, no daemon token), CSRF-safe mutating
requests, redaction tests, and phone-first UI states.

## 2. Goals and non-goals

### Goals

- Remove daemon-side token auth in favour of a loopback-only daemon behind an
  authenticating TLS reverse proxy (nginx) as decided with the user; keep all other
  Spec 3 visibility enforcement (hidden sessions 404, server-side filtering).
- Protect mutating requests against browser CSRF now that no token is required.
- Paginated, bounded history API: latest 50 messages by default, cursor for older
  pages, max 200 per page, per-message text truncation and tool-summary caps.
- Phone-first UI: session list, detail history with "Load earlier", pending prompt
  cards (permission + `AskUserQuestion`), composer, loading/error/empty states, 404
  return-to-list; no login view.
- Keep pending prompts scoped to `/bgs`-visible sessions and in Spec 2's canonical
  shape; keep first-valid-response-wins and resolved/duplicate handling visible in UI.
- Message composer delivers normal user turns to live sessions; messages and responses
  appear in extension/history.
- Explicitly exclude model/provider selection, config, file browsing/editing,
  terminal, analytics, notifications, and session lifecycle controls.
- Redaction helper and tests so daemon logs never leak tokens/secrets; document
  removal of the old web-token file.
- Amend requirements/CLAUDE.md/README/handoff for the auth change.

### Non-goals (Spec 4)

- Deployment artifacts: systemd user unit, nginx config files, Tailscale setup
  (Spec 5). Only documentation notes about the proxy contract.
- Persisting sessions, pending prompts, visibility, or history across daemon restart
  (Spec 5).
- Rich markdown rendering, attachments, push notifications, search, or editing.
- Changing `/bgs` visibility control surface (Spec 3: VS Code chat only).
- Changing daemon Unix-socket protocol (`PROTOCOL_VERSION` stays 2).
- Changing wrapper/stream-json transport or extension behavior.

### Anti-goals

- Exposing `/bgs`-hidden sessions through list, detail, history, pending, messages, or
  respond endpoints, or distinguishing hidden from unknown ids.
- Letting any web UI/API request reach the worker when the session is hidden or the
  worker is dead (messages must return 409; hidden returns 404).
- Storing tokens or secrets in browser storage, logs, repo, or test fixtures.
- Adding web controls for stopping/deleting/interrupting sessions or changing models.
- Unbounded response bodies or full-file transcript reads on every poll.

## 3. Constraints

Spec 1–3 constraints continue: official extension UI only, no extension patch, local
harness + custom router, no custom `CLAUDE_CONFIG_DIR`, no secrets in repo/logs,
machine settings backup/restore rules.

**Auth change (user decision, 2026-12-29):** daemon-side token auth is removed. The
daemon must remain loopback-only (default `127.0.0.1:3888`, or Unix socket), and remote
access is only through the user's nginx layer providing TLS and authentication. This
supersedes FR-8.1 / AC-7 / NFR-2 wording and the project `CLAUDE.md` auth bullet; the
amendments are listed in §6.9 and must be applied when this design is implemented.

Node `>=20` (per `package.json`); single local OS user; no new runtime dependencies.

## 4. Recon: current state and gaps

### 4.1 Current implementation

- `src/daemon/main.mjs`: resolves token from `CSB_WEB_TOKEN` or
  `<state-dir>/web-token` (generated 0600), passes it to `WebServer`, logs
  `web_token_source`. CLI flags `--socket`, `--log`, `--web-bind`, `--web-port`,
  `--no-web`.
- `src/daemon/web.mjs`: serves `web/index.html` unauthenticated; `/api/*` requires
  `Authorization: Bearer` or `X-CSB-Token` (timing-safe compare). Routes:
  - `GET /api/sessions` — filtered to `bgsVisible === true`, sorted by updated/created
    desc, summary includes `pendingCount`, `title`, `bgsVisible`.
  - `GET /api/sessions/:id` — 404 for missing/hidden; returns `{session, pending,
    history}`; pending = `listWebAnswerablePending().map(serializePendingPrompt)`;
    history = full transcript/events via `getSessionHistory` (unbounded).
  - `POST /api/sessions/:id/messages` — JSON `{text}`, 400 if empty, 409 if worker not
    alive, 202 and forwards as a normal `user` frame (never `/bgs`-intercepted).
  - `POST /api/sessions/:id/respond` — JSON `{request_id, decision|answers, message?}`,
    validates pending state/answerability, 400/409 mapping from Spec 2 validation.
  - JSON responses set `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`,
    `Referrer-Policy: no-referrer`; HTML sets a strict CSP. No CORS headers.
  - Max body 1 MiB (413).
- `src/daemon/history.mjs`: prefers transcript file
  `~/.claude/projects/<encoded-cwd>/<providerSessionId>.jsonl` (with projects-dir scan
  fallback), else daemon events. Reads the whole transcript synchronously on every
  call. Message shape `{role, text, tools:[{name, inputPreview}], timestamp}`;
  tool previews truncated to 160 chars; no text truncation, no pagination, no message
  ids.
- `web/index.html`: single self-contained page (inline CSS/JS, no external requests).
  Login view + localStorage token + Bearer header; session list cards with alive dot,
  title, pending badge, cwd/id; detail with pending cards (permission allow/deny;
  `AskUserQuestion` single/multi-select + Submit), message bubbles with tool lines,
  composer (Enter sends, Shift+Enter newline, auto-grow), 1.5 s polling, 404 returns to
  list, basic error banner. No loading state; no history pagination; re-renders whole
  history when signature changes.
- `test/web-api.test.mjs`: 9 tests covering auth (bearer required, login page markup),
  message delivery/visibility to extension client, permission and `AskUserQuestion`
  flows, canonical pending shape, respond validation/conflict mapping, canceled prompt
  409, hidden-session 404/filtering/re-enable pending, and web `/bgs`-like text
  forwarding. Test harness starts the real daemon with `CSB_WEB_TOKEN` and a fake
  worker CLI.

### 4.2 Gaps relative to Spec 4

- History API is unbounded and re-reads the entire transcript per 1.5 s poll (NFR-4,
  FR-7.1); no cursor/pagination, no per-message truncation, no stable message ids.
- Auth is token-based in the daemon; user decided to move TLS + auth to nginx. No
  CSRF protection exists for unauthenticated mutating requests.
- No redaction helper/tests for logs; `README.md` and `spike/handoff.md` still tell the
  user to read `web-token`.
- UI has no login removal, loading state, "Load earlier", truncation markers, or
  incremental merge of older pages; 409 prompt conflicts are shown as a raw error
  banner.
- Requirements / `CLAUDE.md` still mandate daemon token auth.

## 5. Approaches and decisions

### 5.1 Decision A — history scope (user picked A)

- **A (chosen)** — latest 50 messages by default + cursor for older pages, max 200 per
  page; backward-bounded reads; per-message text cap 4000 chars with `truncated` flag;
  max 10 tool summaries per message (160-char input preview, existing format);
  UI "Load earlier".
- B — fixed hard cap, no pagination: simpler API, permanently hides older history.
- C — full transcript: unbounded, rejected.

### 5.2 Decision B — auth posture (user picked B)

- **B (chosen)** — remove daemon token auth entirely; daemon binds loopback only;
  nginx provides TLS + authentication for remote/phone access. Add same-origin /
  JSON-content-type CSRF guards. Update requirements + `CLAUDE.md` to match.
- A — keep bearer token in daemon plus nginx TLS/auth: rejected by user as
  unnecessary given nginx layer.
- C — optional auth flag: rejected; simpler to remove auth than maintain two modes.

### 5.3 Decision C — history rendering/truncation (user picked A)

- **A (chosen)** — bounded payload with explicit truncation markers: 4000-char text
  cap + `truncated` flag, ≤10 tool lines with 160-char previews, "Load earlier"
  button, plain-text bubbles + monospace tool lines.
- B — message-count pagination without text truncation: one huge message can blow up
  phone payload/render; rejected.
- C — aggressive 1000-char cap and tool names only: loses useful detail; rejected.

### 5.4 Designer calls adopted

- Keep history source precedence: transcript if present and yields messages, else
  daemon events fallback (existing behavior).
- Add stable per-message `id` (`t:<lineStartByteOffset>` for transcript,
  `e:<eventSeq>` for events) so the UI can merge polled latest pages with loaded
  older pages and dedupe.
- Cursor is opaque (`t:<offset>` / `e:<seq>` internally, returned as `nextCursor`,
  passed as `history_before`); invalid/mismatched cursor → 400.
- CSRF guard: reject `/api/*` requests whose `Origin` header is present and does not
  match the request `Host` (403); require `Content-Type: application/json` for POST
  bodies (415 otherwise). Requests without `Origin` (curl, tests, same-origin
  non-browser) are allowed; `application/json` is not a CORS-simple content type, so
  cross-origin browser requests are blocked without CORS headers.
- DNS-rebinding guard (token removal makes this necessary): require the request `Host`
  hostname to be in an allowlist — loopback names (`localhost`, `127.0.0.1`, `::1`),
  the configured bind address if it is a specific host/IP, plus any hostnames in the
  comma-separated `CSB_WEB_ALLOWED_HOSTS` env var (for the nginx external hostname).
  Unknown Host → `403 {"error":"forbidden host"}` for `/api/*`. Compare hostnames
  case-insensitively with the port ignored (so nginx `Host $host` vs Origin with a
  non-default port does not false-403).
- Events→transcript source switch: the UI resets loaded older pages when
  `history.source` changes; the API keeps returning 400 for a cursor whose source
  prefix does not match the selected source.
- `getSessionTitle` keeps the same output but its transcript fallback reads only a
  bounded head slice (e.g. 256 KiB) instead of the full file.
- Message shape adds `toolsTotal` (number of tool-use blocks in the original message)
  so the UI can show "+N more tools" as `toolsTotal - tools.length`; `toolsTruncated`
  stays for convenience (`toolsTotal > 10`).
- Timestamps stay in the API; bubbles do not render per-message timestamps (compact
  phone view).
- Keep `POST` status codes and error shapes from Spec 2/3 (`202` message accepted,
  `400` validation, `409` conflict/dead worker, `404` hidden/unknown).
- Keep `web/index.html` as a single self-contained file (no build step, no external
  assets) and keep the existing strict CSP.
- Prompt 409 on respond triggers a silent refresh (prompt already resolved/canceled);
  show a brief non-blocking banner only if refresh does not clear it.

## 6. Detailed design

### 6.1 Auth removal and proxy contract

`src/daemon/main.mjs`:
- Remove `resolveWebToken()`, `CSB_WEB_TOKEN` handling, `<state-dir>/web-token`
  generation/reading, `--web-token` if any, and the `web_token_source` log line.
- Keep defaults: `--web-bind 127.0.0.1`, `--web-port 3888`, `--no-web`.
- Startup log stays `web_listening url=http://<bind>:<port>` (no credentials).
- Do not delete an existing `<state-dir>/web-token` file automatically; document that
  it is obsolete and may be removed by the user.

`src/daemon/web.mjs`:
- Remove `token` option, `authorized()`, `tokensEqual()`, and all 401 responses.
- Before routing `/api/*`, apply guards:
  - Host allowlist: normalize the request `Host` header to a lowercase hostname
    (strip port, strip IPv6 brackets) and require it to be in the allowed set:
    `localhost`, `127.0.0.1`, `::1`, the configured bind address when it is a
    specific IP/hostname (not `0.0.0.0`/`::`), plus comma-separated hostnames from
    `CSB_WEB_ALLOWED_HOSTS`. Otherwise respond `403 {"error":"forbidden host"}`.
  - Origin check: if `req.headers.origin` is present, parse it and require its
    normalized hostname to equal the normalized `Host` hostname; otherwise respond
    `403 {"error":"forbidden origin"}` (applies to all `/api/*` methods, including
    GET). Ports are ignored on both sides.
  - Content-Type check: for `POST` with a body (all current POST routes), require
    `content-type` starting with `application/json` (case-insensitive, optional
    parameters); otherwise `415 {"error":"content-type must be application/json"}`
    before reading the body.
- HTML page remains served at `/` and `/index.html` without auth (it contains no
  session data until API calls succeed).
- No CORS headers are added; `OPTIONS` remains 404/405 (not supported).

Proxy contract (documented in README/handoff; deployment files in Spec 5):
- Daemon must stay bound to `127.0.0.1` (or Tailscale-only bind if the user prefers)
  and never be exposed as a public port.
- nginx terminates TLS and authenticates the user (e.g. Basic auth / mTLS as chosen in
  deployment), proxies to `http://127.0.0.1:3888`, and preserves the external `Host`
  header (`proxy_set_header Host $http_host`, or `$host` — the check ignores ports)
  so the Host allowlist and Origin check match browser requests. Add the external
  hostname to `CSB_WEB_ALLOWED_HOSTS` (e.g.
  `CSB_WEB_ALLOWED_HOSTS=csb.example.ts.net`).
- Anyone able to reach the daemon port directly is trusted (local single-user host).

### 6.2 Session list and detail

- `GET /api/sessions`: unchanged filtering (`bgsVisible === true`), sort, and summary
  fields (`id`, `providerSessionId`, `cwd`, `pid`, `alive`, `initialized`,
  `createdAt`, `updatedAt`, `pendingCount`, `title`, `bgsVisible`).
- `GET /api/sessions/:id`: unchanged 404 for unknown/hidden (identical response);
  response `{session, pending, history}` where `pending` is
  `listWebAnswerablePending().map(serializePendingPrompt)` and `history` is the
  paginated shape in §6.3.
- No new session lifecycle endpoints.

### 6.3 History API (`src/daemon/history.mjs`, `web.mjs`)

Query parameters on `GET /api/sessions/:id`:
- `history_limit`: integer 1–200, default 50. Invalid/out-of-range → `400
  {"error":"history_limit must be an integer between 1 and 200"}` (clamp is not used
  so clients see mistakes).
- `history_before`: opaque cursor from a previous response's `history.nextCursor`.
  Invalid or source-mismatched cursor → `400 {"error":"invalid history cursor"}`.

Response `history`:
```json
{
  "source": "transcript",
  "messages": [
    {
      "id": "t:18432",
      "role": "user",
      "text": "hello",
      "truncated": false,
      "tools": [{ "name": "Bash", "inputPreview": "ls -la" }],
      "toolsTotal": 1,
      "toolsTruncated": false,
      "timestamp": "2026-12-29T10:00:00.000Z"
    }
  ],
  "hasMore": true,
  "nextCursor": "t:18432"
}
```
- `messages` are chronological (oldest → newest within the page).
- `id` is stable: `t:<lineStartByteOffset>` for transcript lines, `e:<eventSeq>` for
  daemon events. Existing consumers that ignore new fields keep working.
- `text`: joined text blocks; if longer than 4000 chars, slice to 4000 and set
  `truncated: true`; otherwise `truncated: false`. (UI renders a marker.)
- `tools`: first 10 tool-use blocks per message, each with `name` and 160-char
  `inputPreview` (existing summarizer); `toolsTotal` is the full count of tool-use
  blocks in the message; `toolsTruncated: true` when `toolsTotal > 10`.
- `nextCursor`/`hasMore`: non-null/true when older messages may exist (page filled to
  `history_limit`, or scan budget hit before start of source); null/false when the
  start of the source was reached.

Reading behavior:
- Transcript source: locate file as today. Scan **backwards** from EOF (or from the
  cursor position when `history_before` is given) in bounded chunks, stopping at the
  first eligible message earlier than the cursor, collecting up to `history_limit`
  eligible `user`/`assistant` entries (same meta/compact-summary filtering as today).
  Limit work per request to a byte budget (e.g. 4 MiB scanned); if the budget is hit
  before finding messages, return what was found with `nextCursor` pointing at the
  scan boundary (or null if at start) so the UI can continue. Lines larger than the
  scan chunk are skipped safely (never buffer an unbounded line). Only bounded slices
  of the file are read per request; never read the full transcript for a page.
- Events source (fallback when no transcript or transcript yields no messages for the
  page): scan `session.events` backwards by `seq` from the end or cursor, collect
  eligible `in` user / `out` assistant frames up to the limit, same truncation.
- Source selection for a request: if a transcript file exists, use it (including an
  empty page with `hasMore: true` when the scan budget was hit before the start of the
  source); only when it yields zero messages with no older pages remaining and no
  cursor was given, fall back to events. An `e:` cursor selects events only when the
  transcript is absent or yields no eligible messages (otherwise 400); a `t:` cursor
  requires a transcript source; malformed or mismatched cursors are 400. `nextCursor`
  must always advance strictly toward the start of the source (never a fixed point);
  a scan-budget boundary that would coincide with the requested cursor falls back to
  the window start so the next request makes progress.
- `getSessionTitle` keeps the same output (title from first user message in events or
  transcript, 80 chars), but the transcript fallback reads only a bounded head slice
  (e.g. 256 KiB) so polling never reads the full transcript file.

### 6.4 Pending prompts and respond

- Keep Spec 2 canonical shape and `listWebAnswerablePending()` filtering (permission
  and `AskUserQuestion` only; hook/dialog/unknown remain extension-only).
- `POST /api/sessions/:id/respond` unchanged validation/status mapping:
  - `400` missing/invalid `request_id`, invalid body, non-answerable prompt,
    decision not allow/deny, missing answers object, or Spec 2 validation failure;
  - `409` prompt not pending / already resolved / canceled, or worker unavailable;
  - `200 {ok:true}` when accepted (first valid response wins; resolved state
    broadcast to other clients).
- UI: on 409, clear busy and refresh detail; if the prompt is gone, render normally;
  otherwise show a brief banner ("Prompt was already resolved or is no longer
  available."). Clear per-question selections when a request id disappears.
- Resolved/canceled prompts disappear from the next poll (pending list only returns
  active records); other clients see the same.

### 6.5 Messaging

- `POST /api/sessions/:id/messages` unchanged: JSON `{text}` required and non-blank
  (400), hidden/unknown 404, worker not alive 409, else forward a `user` frame with
  `{type:'user', session_id:'', message:{role:'user', content:[{type:'text', text}]},
  parent_tool_use_id:null}` and return `202 {ok:true}`.
- Web-origin text is never `/bgs`-intercepted (Spec 3); it reaches the worker and
  appears in extension clients and history.
- UI disables composer when `session.alive` is false and shows a muted "Session worker
  is not running" hint; failed POST shows an error banner and keeps the draft text.

### 6.6 Web UI (`web/index.html`)

- Remove login view, `TOKEN_KEY`/localStorage token, token input, and `Authorization`
  header. On load, call `refreshSessions()` immediately; keep the 1.5 s poll timer
  always running (already fixed in Spec 3 addendum).
- Loading/empty/error states:
  - Initial list load shows a muted "Loading sessions…" placeholder until the first
    response; empty list keeps "No sessions yet. Start a chat in the VS Code
    extension."; detail with no messages shows "No messages yet.".
  - Network/API errors show the existing banner and offline status dot; 404 detail
    returns to the list and refreshes (existing behavior); a session hidden via
    `/bgs off` disappears on the next poll.
- Session list: unchanged cards (alive dot, title, pending badge, cwd/short id).
- Detail:
  - Pending cards render permission and `AskUserQuestion` prompts as today, with
    buttons disabled while a request is in flight; `AskUserQuestion` supports single
    and multi-select and requires all questions answered before Submit.
  - History bubbles + monospace tool lines; truncated messages show a muted
    "… (truncated)" marker; when `toolsTruncated` is true show
    "+N more tools" where N = `toolsTotal - tools.length`.
  - When `history.hasMore`/`nextCursor` is present, show a "Load earlier" button above
    the messages; clicking fetches the page with `history_before=nextCursor` and
    prepends older messages, preserving scroll position.
  - Polling fetches the latest page (no cursor) and merges with loaded older messages
    by message `id`; switching sessions resets loaded pages; if `history.source`
    changes between polls (events → transcript switch), discard loaded older pages
    and their cursor and render the new latest page.
  - Composer: sticky bottom, Enter sends / Shift+Enter newline, auto-grow textarea,
    disabled when worker not alive or busy.
- Keep phone-first CSS (max-width 760 px, 44 px tap targets, safe-area insets, light/dark
  scheme, no external assets). No model/provider selection, configuration, file
  browsing/editing, terminal, analytics, notifications, or stop/delete/interrupt
  controls.

### 6.7 Redaction and logging

- Add `src/shared/redact.mjs` exporting `redactSecrets(text)`: redact common secret
  patterns in log strings — `Authorization: Bearer <value>`, `Bearer <value>`,
  `*_TOKEN=<value>`, `*_KEY=<value>`, `*_SECRET=<value>`, `sk-...` tokens, and URL
  userinfo (`://user:pass@`) — replacing values with `[REDACTED]`. Apply it in the
  daemon log wrapper (`main.mjs` `log()` and any direct log usage) and never log raw
  request bodies, tokens, or prompt payloads.
- API history remains bounded by §6.3 (text/tool caps); no secrets from unrelated
  files are read (history only reads the session's own transcript).
- Tests: unit test `redactSecrets` on representative strings; integration test that
  daemon log output does not contain a secret passed through a loggable message/stderr
  path, and that large history text is truncated in the API response.

### 6.8 Error and status conventions

- JSON error shape stays `{ "error": "<message>" }`.
- `401` removed; `403` for foreign Origin; `415` for non-JSON POST; `400` validation;
  `404` unknown/hidden session or route; `409` state conflicts; `413` body too large;
  `405` wrong method on a visible session route; `500` generic internal error (no
  stack/details leaked).
- All responses keep `no-store`, `nosniff`, `no-referrer`; HTML keeps CSP.

### 6.9 Documentation and requirement amendments

Apply alongside implementation (proposed text; keep requirement IDs):
- `docs/requirements/requirements.md`:
  - FR-8.1 → "The daemon web API/UI must bind loopback (or Tailscale-only) and must
    not require a daemon-side token; non-loopback access must go through an
    authenticating TLS reverse proxy (nginx). Mutating API requests must reject
    cross-origin browser requests (Origin check + JSON content type)."
  - AC-7 → "Web UI/API binds locally and relies on the nginx TLS + auth layer for
    remote access, rejects cross-origin/non-JSON mutating requests, and no secrets
    appear in repo, logs, or captures."
  - NFR-2 → replace "local-only auth" with loopback binding + authenticating reverse
    proxy + CSRF guard wording.
  - Open question 8 (auth/security model) resolved: no daemon token; nginx TLS+auth;
    old `web-token` file obsolete.
- Project `CLAUDE.md`: update the "Auth for mobile UI" bullet to: daemon loopback-only,
  nginx layer provides TLS + authentication, no daemon token, CSRF guard on API.
- `docs/roadmap.md`: Spec 4 first must-deliver bullet updated to the new auth posture
  (when checked off).
- `README.md` / `spike/handoff.md`: remove `cat web-token` instructions; document that
  the web UI is loopback-only and remote access is via the user's nginx TLS + auth
  proxy (preserve `Host` header); note `web-token` is no longer generated.

## 7. Scope by file

- `src/daemon/web.mjs` — remove token auth; add Origin/Content-Type guards; add
  `history_limit`/`history_before` parsing and validation; pass options to history;
  keep routing/status mapping.
- `src/daemon/main.mjs` — remove token resolution/logging; keep bind/port flags.
- `src/daemon/history.mjs` — backward bounded transcript/event paging, stable ids,
  truncation/tool caps, cursor encode/decode, `hasMore`/`nextCursor`.
- `src/shared/redact.mjs` (new) — `redactSecrets`.
- `src/shared/protocol.mjs` — only if needed for shared history constants (no
  protocol message changes).
- `web/index.html` — remove login/token; loading state; "Load earlier"; incremental
  merge; truncation markers; 409 prompt refresh; keep minimal scope/CSS.
- `test/web-api.test.mjs` — remove token auth test/usage; add CSRF guard tests,
  pagination/truncation/cursor tests, hidden/pending/message regressions.
- `test/history.test.mjs` or additions to `test/web-api.test.mjs` — unit/integration
  tests for backward scan, transcript/events source selection, cursor validation,
  truncation caps.
- `test/redact.test.mjs` (new) — redaction unit + log integration test.
- `docs/requirements/requirements.md`, `CLAUDE.md`, `docs/roadmap.md`, `README.md`,
  `spike/handoff.md` — §6.9 amendments.
- `test/fixtures/fake-worker-cli.mjs` — extend only if needed to generate >50
  messages/large text for pagination tests (or write transcripts directly in tests).

## 8. Test plan

Automated (`node --test test/*.test.mjs`, plus full `npm test`):
1. **Auth removal / proxy posture**: `GET /` serves HTML without token markup; API
   works with no Authorization header; no `web-token` file generated when state dir
   is empty; `web_listening` logged without secrets.
2. **CSRF / DNS-rebinding guards**: `POST /api/sessions/:id/messages` (and
   `/respond`) with `Content-Type: text/plain` → 415 and no worker delivery; with
   foreign `Origin` → 403; with matching `Origin` + JSON → normal status; GET with
   foreign `Origin` → 403; unknown `Host` → 403; allowlisted external hostname
   (`CSB_WEB_ALLOWED_HOSTS`) accepted; Origin/Host with non-default port vs bare Host
   still accepted (port ignored).
3. **Session list/detail visibility** (regression): hidden sessions omitted and all
   direct routes 404; visible detail includes pending in canonical shape; `/bgs off`
   hides, `/bgs on` replays pending.
4. **History pagination**: seed >50 messages (transcript and/or fake worker); default
   page returns latest 50 with `hasMore` + `nextCursor`; `history_before` returns
   older page without overlap; limit=200 accepted, limit=0/201/non-integer → 400;
   invalid cursor → 400; end of history yields `hasMore:false`, `nextCursor:null`;
   message ids stable across polls; chronological order within page.
5. **History truncation**: message text >4000 chars truncated with `truncated:true`;
   >10 tools keeps 10 with `toolsTotal` accurate, `toolsTruncated:true`, and 160-char
   previews; source precedence transcript → events fallback; title lookup uses a
   bounded head read.
6. **Pending/respond/messaging** (regression): permission allow/deny, AskUserQuestion
   structured answers, first-valid-wins, duplicate/late 409, canceled 409, hidden
   session can't respond, web `/bgs`-like text forwarded normally, dead worker 409.
7. **UI static checks**: page contains no token/login markup, no localStorage token
   usage, has "Load earlier"/truncated marker strings, keeps CSP meta/header.
8. **Redaction**: unit cases for Bearer, env-style `*_TOKEN=`, `sk-`, URL userinfo;
   integration log test with a secret-containing message ensures redaction.
9. Run full suite green; update roadmap checkbox/status and record manual verification.

Manual verification (record under `docs/verification/` following Spec 3 pattern):
- Start daemon on loopback with fake or real CLI; use `curl` without auth to confirm
  API and CSRF guards; open page in a phone-width viewport (browser devtools or
  Tailscale + nginx if configured), verify session list, history, Load earlier,
  pending permission/`AskUserQuestion` answers, composer message round-trip, and
  `/bgs off` → 404 → back to list. Real-extension click-through is not required by
  Spec 4 (Spec 1–3 already recorded), but a quick web/extension parity check is
  encouraged.

## 9. Acceptance mapping

- FR-5.1–5.7: token-free loopback UI behind nginx auth, visible-only list, history,
  pending cards, composer, scope exclusions, hidden 404 enforcement.
- FR-6.1–6.3: web messages as normal user turns, visible in extension/history,
  responses in both.
- FR-7.1–7.2: transcript/events history, bounded pagination/truncation, tool context.
- FR-8.1–8.4: loopback + nginx auth contract, CSRF guard, redaction, no secrets.
- NFR-2/3/4/9/10: security posture, offline/local only, bounded history work,
  phone-first controls, transcripts remain in `~/.claude`.
- AC-5, AC-7 (amended), AC-10; AC-4/AC-9 at UI level.
- Acceptance references from roadmap: AC-5, AC-7, AC-10; AC-4/AC-9 UI level.

## 10. What is left to the builder

- Exact backward-scan chunk size and byte budget (design suggests ~64 KiB chunks,
  ~4 MiB budget), the title head-slice size (suggests 256 KiB), and cursor
  encoding/validation details; keep behavior in §6.3.
- Exact transcript line-id/cursor computation details and handling of partial lines at
  chunk boundaries; oversized-line skipping.
- Exact normalization details for Host/Origin (IPv6 brackets, trailing dot, empty
  Host) and the `CSB_WEB_ALLOWED_HOSTS` parsing (trim, lowercase, ignore empty
  entries).
- UI CSS/markup details for loading placeholders, "Load earlier" placement, merge and
  scroll-preservation implementation, and exact copy strings (keep wording concise).
- Exact redaction regex set and replacement token (`[REDACTED]`).
- Test fixture approach for seeding many/large messages (fake worker commands vs
  direct transcript fixtures).
- Wording of log lines (keep non-sensitive) and README/handoff nginx example snippet.
- Whether to split history helpers into a new module or keep in `history.mjs`.

## 11. Explicitly deferred

- systemd user unit, nginx config files, Tailscale setup, and deployment procedures
  (Spec 5).
- Daemon restart/reboot recovery of sessions, pending prompts, visibility, or history
  (Spec 5).
- Multi-user auth, sessions/roles, public exposure (non-goals).
- Rich markdown rendering, attachments, notifications, search, editing, or lifecycle
  controls (non-goals).
- Rate limiting/DoS hardening beyond body-size limit (Spec 5 hardening if needed).
