# Spec 4 — Minimal Mobile Web UI/API Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Finish the token-free, loopback-only phone-first web UI and HTTP API for `/bgs`-visible sessions: bounded paginated history, CSRF/DNS-rebinding guards, redacted logs, and UI states, with requirements/CLAUDE.md/README updated for the nginx TLS+auth posture.

**Architecture:** `web.mjs` drops token auth and adds Host/Origin/Content-Type guards; `history.mjs` reads transcripts/events backwards in bounded pages with stable ids, cursors, and truncation caps; `web/index.html` loses the login view and gains loading state, "Load earlier", merge-by-id, source-switch reset, and truncation markers; a small `redact.mjs` + `log.mjs` redacts daemon logs.

**Tech Stack:** Node.js ESM (`node:test`, `node:assert/strict`), existing daemon/fake-worker test harness, self-contained HTML/CSS/JS page, `curl`/browser for manual verification.

**Spec:** [docs/superpowers/specs/2026-12-29-mobile-web-ui-design.md](../specs/2026-12-29-mobile-web-ui-design.md)

## Global Constraints

- Create/use feature branch `spec4-mobile-web-ui`; do not commit to `main` without explicit instruction. One logical change per commit; English commit messages.
- Node `>=20`, ESM, no new runtime dependencies. `web/index.html` stays one self-contained file (inline CSS/JS, no external assets) with the existing strict CSP.
- Daemon web server stays loopback-only (`--web-bind 127.0.0.1`, `--web-port 3888` defaults). Remove all daemon token auth, `CSB_WEB_TOKEN`, `<state-dir>/web-token` generation, `Authorization`/`X-CSB-Token` handling, and `web_token_source` logging. Never delete an existing user `web-token` file automatically.
- Guards on `/api/*`: Host allowlist = `localhost`, `127.0.0.1`, `::1`, specific bind host (not `0.0.0.0`/`::`), plus comma-separated `CSB_WEB_ALLOWED_HOSTS`; compare hostnames case-insensitively ignoring ports/brackets. Exact errors: `403 {"error":"forbidden host"}`, `403 {"error":"forbidden origin"}`, `415 {"error":"content-type must be application/json"}`. Requests without `Origin` are allowed (curl/tests).
- History: `history_limit` default 50, max 200; invalid → `400 {"error":"history_limit must be an integer between 1 and 200"}`. `history_before` cursor invalid/mismatched → `400 {"error":"invalid history cursor"}`. Message text cap 4000 chars (`truncated` flag); max 10 tool summaries (`toolsTotal`, `toolsTruncated`, 160-char previews); title transcript fallback head slice 256 KiB.
- Hidden/unknown session behavior unchanged: omitted from list; every direct route `404 {"error":"session not found"}`; web-origin text resembling `/bgs` is a normal message; pending prompts only permission + `AskUserQuestion` in Spec 2 canonical shape.
- No secrets in repo/tests/logs; daemon logs redact secrets with `[REDACTED]`; never log raw bodies/prompts/tokens.
- Tests: full `npm test`; formal only `node --test test/*.test.mjs`. TDD: failing test first, minimal implementation, full suite green. Test behavior, not implementation.

## Review Focus

- Browser DNS rebinding to `127.0.0.1:3888` with attacker-controlled `Host`: expected `403 forbidden host`; allowlisted nginx hostname accepted with matching Origin. (Pinned in Task 2's host/origin tests.)
- Cross-site form/fetch POST to `/api/sessions/:id/messages` with `text/plain` or foreign `Origin`: expected 415/403 and the worker never receives the text. (Pinned in Task 2's CSRF tests.)
- `/bgs off` while phone detail is open, or worker dead: next poll 404 returns to list; composer disabled when not alive; POST message 409; 409 on prompt respond refreshes silently. (Pinned in Tasks 2/3/4.)
- New session history switches events→transcript while phone loaded older events pages: expected no cursor 400 loop or duplicate bubbles; UI discards old pages and shows latest transcript page. (Pinned in Tasks 3/4.)
- Huge transcript line or 5000-char message / >10 tool blocks: expected bounded read/payload, `truncated` / `toolsTruncated` markers, no full-file transcript read per poll. (Pinned in Task 3.)

---

### Task 1: Log redaction helper and daemon logger

**Files:**
- Create: `src/shared/redact.mjs`
- Create: `src/daemon/log.mjs`
- Modify: `src/daemon/main.mjs:1-37,55-64`
- Create: `test/redact.test.mjs`

**Interfaces:**
- Produces: `redactSecrets(text) -> string` (always returns a string; non-strings coerced via `String(text ?? '')`).
- Produces: `createLogger({ logFile = '' } = {}) -> { log(message), close(): Promise<void> }` — `log` writes `${new Date().toISOString()} ${redactSecrets(message)}\n` to an append stream (`logFile`, parent dir mode 0700, file mode 0600) or `process.stderr`; `close` ends the stream (resolves immediately when no file).

- [ ] **Step 1: Write failing tests in `test/redact.test.mjs`**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactSecrets } from '../src/shared/redact.mjs';
import { createLogger } from '../src/daemon/log.mjs';

test('redactSecrets masks bearer tokens, env secrets, sk- keys, and URL userinfo', () => {
  assert.equal(redactSecrets('Authorization: Bearer abc123'), 'Authorization: Bearer [REDACTED]');
  assert.equal(redactSecrets('Bearer abc123'), 'Bearer [REDACTED]');
  assert.equal(redactSecrets('ANTHROPIC_AUTH_TOKEN=secretvalue'), 'ANTHROPIC_AUTH_TOKEN=[REDACTED]');
  assert.equal(redactSecrets('sk-abcdefgh12345678'), '[REDACTED]');
  assert.equal(redactSecrets('http://user:pass@example.com/x'), 'http://user:[REDACTED]@example.com/x');
  assert.equal(redactSecrets('worker_start session=s1 pid=123'), 'worker_start session=s1 pid=123');
});

test('createLogger redacts before writing to the log file', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csb-log-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const logFile = path.join(dir, 'daemon.log');
  const logger = createLogger({ logFile });
  logger.log('Authorization: Bearer topsecret');
  await logger.close();
  const content = fs.readFileSync(logFile, 'utf8');
  assert.match(content, /^\d{4}-\d{2}-\d{2}T/);
  assert.match(content, /Bearer \[REDACTED\]/);
  assert.equal(content.includes('topsecret'), false);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/redact.test.mjs`
Expected: FAIL with module-not-found for `src/shared/redact.mjs`.

- [ ] **Step 3: Implement `src/shared/redact.mjs`**

Export `redactSecrets(text)` applying, in order: Authorization/Bearer values → `Bearer [REDACTED]`; URL userinfo `://user:pass@` → `://user:[REDACTED]@`; `sk-` tokens (`sk-[A-Za-z0-9_-]{8,}`) → `[REDACTED]`; env-style `NAME=(...TOKEN|KEY|SECRET|PASSWORD...)=value` → `NAME=[REDACTED]`. Keep non-matching text untouched.

- [ ] **Step 4: Implement `src/daemon/log.mjs` and wire `src/daemon/main.mjs`**

Move the log file setup/write/close from `main.mjs` into `createLogger`; `main.mjs` keeps a thin `const log = (message) => logger.log(message)` and awaits `logger.close()` in shutdown.

- [ ] **Step 5: Run tests to verify they pass**

Run: `node --test test/redact.test.mjs test/protocol.test.mjs`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git checkout -b spec4-mobile-web-ui
git add src/shared/redact.mjs src/daemon/log.mjs src/daemon/main.mjs test/redact.test.mjs
git commit -m "feat: redact secrets in daemon logs"
```

---

### Task 2: Remove token auth and add Host/Origin/Content-Type guards

**Files:**
- Modify: `src/daemon/web.mjs:1-142,153-255`
- Modify: `src/daemon/main.mjs:39-50,70-81`
- Modify: `test/web-api.test.mjs:1-248` and every `apiFetch` call (remove token usage)

**Interfaces:**
- Consumes: `redactSecrets`/logger from Task 1 (no API change).
- Produces: `WebServer(daemon, { bind = '127.0.0.1', port = 3888, allowedHosts = '' })`; `allowedHosts` accepts a comma-separated string or array. No `token` option, no `authorized()`.
- Produces: exact guard errors from Global Constraints; guard order Host → Origin → Content-Type.

- [ ] **Step 1: Update test harness and write failing tests**

In `test/web-api.test.mjs`:
- Remove `TEST_TOKEN`; `startDaemonWithWeb(t, { env = {} } = {})` spawns with `env: { ...process.env, CSB_STATE_DIR: dir, ...env }`.
- Change `apiFetch(webUrl, pathname, { method = 'GET', body, headers = {} } = {})` to send no `Authorization`; add `Content-Type: application/json` only when `body !== undefined` and caller did not set a content-type header.
- Add `import http from 'node:http'` and helper:

```js
function rawRequest(webUrl, { method = 'GET', pathname = '/', headers = {}, body } = {}) {
  const url = new URL(webUrl);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: url.hostname, port: url.port, path: pathname, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let data = null;
        try { data = JSON.parse(text); } catch { data = text; }
        resolve({ status: res.statusCode, data, text });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}
```

Replace the first test with:

```js
test('web UI is served without token and API works on loopback', async (t) => {
  const daemon = await startDaemonWithWeb(t);
  const page = await fetch(`${daemon.webUrl}/`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Claude Session Bridge/);
  assert.equal(/Enter access token/.test(html), false);
  assert.equal(fs.existsSync(path.join(daemon.dir, 'web-token')), false);

  const sessions = await apiFetch(daemon.webUrl, '/api/sessions');
  assert.equal(sessions.status, 200);
  assert.deepEqual(sessions.data.sessions, []);
});
```

Add guard tests:

```js
test('API rejects cross-origin, non-JSON, and unknown-host requests', async (t) => {
  const daemon = await startDaemonWithWeb(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  const client = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => client.kill());
  await initializeClient(client, 'init-1');
  await enableBgs(client);
  const sessions = await apiFetch(daemon.webUrl, '/api/sessions');
  const sessionId = sessions.data.sessions[0].id;
  const detailPath = `/api/sessions/${sessionId}`;
  const origin = new URL(daemon.webUrl).origin;

  const plain = await apiFetch(daemon.webUrl, `${detailPath}/messages`, {
    method: 'POST', body: { text: 'csrf-plain' }, headers: { 'Content-Type': 'text/plain' },
  });
  assert.equal(plain.status, 415);
  assert.deepEqual(plain.data, { error: 'content-type must be application/json' });

  const foreignOrigin = await apiFetch(daemon.webUrl, `${detailPath}/messages`, {
    method: 'POST', body: { text: 'csrf-origin' }, headers: { Origin: 'https://evil.example' },
  });
  assert.equal(foreignOrigin.status, 403);
  assert.deepEqual(foreignOrigin.data, { error: 'forbidden origin' });

  const badHost = await rawRequest(daemon.webUrl, { pathname: detailPath, headers: { Host: 'evil.example' } });
  assert.equal(badHost.status, 403);
  assert.deepEqual(badHost.data, { error: 'forbidden host' });

  const badOriginGet = await rawRequest(daemon.webUrl, { pathname: detailPath, headers: { Origin: 'https://evil.example' } });
  assert.equal(badOriginGet.status, 403);

  const sameOrigin = await apiFetch(daemon.webUrl, `${detailPath}/messages`, {
    method: 'POST', body: { text: 'same-origin' }, headers: { Origin: origin },
  });
  assert.equal(sameOrigin.status, 202);
  await waitFor(
    () => readState(stateFile).some((item) => item.event === 'user_message' && item.text === 'same-origin'),
    5000, 'worker got same-origin message',
  );
  assert.equal(readState(stateFile).some((item) => item.text === 'csrf-plain' || item.text === 'csrf-origin'), false);
});

test('allowed external host and port-insensitive Origin match are accepted', async (t) => {
  const daemon = await startDaemonWithWeb(t, { env: { CSB_WEB_ALLOWED_HOSTS: 'csb.example.ts.net' } });
  const proxied = await rawRequest(daemon.webUrl, {
    pathname: '/api/sessions',
    headers: { Host: 'csb.example.ts.net', Origin: 'https://csb.example.ts.net:8443' },
  });
  assert.equal(proxied.status, 200);
  const withPort = await rawRequest(daemon.webUrl, {
    pathname: '/api/sessions',
    headers: { Host: 'csb.example.ts.net:8443', Origin: 'https://csb.example.ts.net' },
  });
  assert.equal(withPort.status, 200);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/web-api.test.mjs`
Expected: FAIL — old token requirement returns 401 / guard statuses wrong.

- [ ] **Step 3: Implement guards in `src/daemon/web.mjs`**

Add `normalizeHostname(value)` (trim, lowercase, strip port, strip `[` `]` for IPv6, return `''` on failure) and allowed-set construction from loopback defaults + specific bind + `allowedHosts`. In `handle`, after the HTML branch and before `/api/` routing: check Host → 403 `forbidden host`; if `origin` header present parse via `new URL` and compare normalized hostnames → 403 `forbidden origin`; if `req.method === 'POST'` and `content-type` (lowercased) does not start with `application/json` → 415 `content-type must be application/json`. Remove `token`, `authorized`, `tokensEqual`, and the 401 branch. Keep hidden-session 404 checks, status mapping, headers, and CSP unchanged.

- [ ] **Step 4: Update `src/daemon/main.mjs`**

Delete `resolveWebToken` and its usage/imports (`randomBytes` if unused); construct `new WebServer(daemon, { bind: options.webBind, port: options.webPort, allowedHosts: process.env.CSB_WEB_ALLOWED_HOSTS || '' })`; remove `web_token_source` log.

- [ ] **Step 5: Run tests to verify they pass**

Run: `node --test test/web-api.test.mjs test/bgs.test.mjs test/prompts.test.mjs`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/daemon/web.mjs src/daemon/main.mjs test/web-api.test.mjs
git commit -m "feat: drop web token auth and guard API requests"
```

---

### Task 3: Paginated bounded history and bounded title lookup

**Files:**
- Modify: `src/daemon/history.mjs`
- Modify: `src/daemon/web.mjs` (detail route query parsing)
- Create: `test/history.test.mjs`
- Modify: `test/web-api.test.mjs` (pagination integration test)

**Interfaces:**
- Produces in `src/daemon/history.mjs`: `HISTORY_DEFAULT_LIMIT = 50`, `HISTORY_MAX_LIMIT = 200`, `getSessionHistory(session, { limit = 50, before = null } = {}) -> { source: 'transcript'|'events', messages, hasMore: boolean, nextCursor: string|null }`, `getSessionTitle(session) -> string`.
- Throws `Error` with `code = 'INVALID_HISTORY_CURSOR'`, `statusCode = 400`, `message = 'invalid history cursor'` for malformed or source-mismatched `before`.
- Message shape: `{ id, role, text, truncated, tools: [{ name, inputPreview }], toolsTotal, toolsTruncated, timestamp }`; transcript ids `t:<lineStartByteOffset>`, event ids `e:<eventSeq>`; cursors use the same `t:` / `e:` strings.
- Consumed by `web.mjs` detail route: parses `history_limit` / `history_before`, maps the cursor error to 400.

- [ ] **Step 1: Write failing unit tests in `test/history.test.mjs`**

Set `process.env.HOME` to a temp dir per test (restore in `t.after`) and write transcripts at `<home>/.claude/projects/<encoded-cwd>/<providerId>.jsonl` with lines like:

```js
const userLine = (text) => JSON.stringify({ type: 'user', timestamp: '2026-12-29T00:00:00.000Z', message: { role: 'user', content: [{ type: 'text', text }] } });
const assistantLine = (text, extraBlocks = []) => JSON.stringify({ type: 'assistant', timestamp: '2026-12-29T00:00:01.000Z', message: { role: 'assistant', content: [{ type: 'text', text }, ...extraBlocks] } });
const toolBlock = (i) => ({ type: 'tool_use', name: 'Bash', input: { command: `echo ${i}` } });
```

Tests and assertions:

1. `getSessionHistory` pages a 120-message transcript newest-first: default call returns 50 messages in chronological order, `source === 'transcript'`, `hasMore === true`, `nextCursor` matches `/^t:\d+$/`, ids match `/^t:\d+$/`; second call with `before: nextCursor` returns 50 older messages with no overlapping ids and every id numerically smaller; third call returns the oldest 20 with `hasMore === false`, `nextCursor === null`; two identical calls return identical ids (stability); `isMeta: true` / `isCompactSummary: true` lines and non-user/assistant lines are skipped.
2. Truncation caps: 5000-char user text → `text.length === 4000`, `truncated === true`; 12 tool_use blocks → `tools.length === 10`, `toolsTotal === 12`, `toolsTruncated === true`, each `inputPreview.length <= 160`; short text with 1 tool → `truncated === false`, `toolsTotal === 1`, `toolsTruncated === false`.
3. Events fallback and pagination: no transcript file, session events contain 60 user/assistant frames → `source === 'events'`, ids `/^e:\d+$/`, default page 50, `history_before` page returns older with no overlap, end gives `hasMore === false`; when a transcript exists but has no eligible messages and no `before` cursor, result comes from events.
4. Cursor validation: `before: 'bogus'` throws with `code === 'INVALID_HISTORY_CURSOR'`; `before: 'e:5'` with transcript selected throws same; `before: 't:5'` with events selected throws same.
5. Bounded title lookup: transcript with >256 KiB of non-user lines followed by a user line returns the cwd basename (far user line not read); transcript with a first user line `hello title` returns `hello title`.

- [ ] **Step 2: Run unit tests to verify they fail**

Run: `node --test test/history.test.mjs`
Expected: FAIL — `getSessionHistory` ignores options / lacks ids/truncation.

- [ ] **Step 3: Implement `src/daemon/history.mjs`**

Implement backward reading with constants: `HISTORY_DEFAULT_LIMIT = 50`, `HISTORY_MAX_LIMIT = 200`, `MAX_TEXT_CHARS = 4000`, `MAX_TOOLS = 10`, `TOOL_PREVIEW_CHARS = 160`, `TITLE_HEAD_BYTES = 256 * 1024`, chunk size ~64 KiB, per-request scan budget ~4 MiB. Transcript scan starts at EOF or `before` offset, collects eligible lines in reverse, assigns `t:<lineStartOffset>`; skip oversized lines safely (never buffer an unbounded line); `nextCursor` is the oldest returned line's id, or the scan boundary id when budget stopped early, or `null` at start. Events scan walks `session.events` descending by `seq`, filters `in` user / `out` assistant frames, assigns `e:<seq>`. Apply truncation caps to both sources. `getSessionTitle` keeps existing events-first behavior and transcript fallback reads only the first `TITLE_HEAD_BYTES` bytes. Keep `findTranscriptFile`/encoding behavior.

- [ ] **Step 4: Wire query params in `src/daemon/web.mjs`**

In the detail route (`GET /api/sessions/:id`), parse `url.searchParams.get('history_limit')` (absent → 50; must match `/^\d+$/` and be 1..200, else 400 exact message) and `history_before` (non-empty string or null); call `getSessionHistory(session, { limit, before })`; catch `err.code === 'INVALID_HISTORY_CURSOR'` → `400 {"error":"invalid history cursor"}`.

- [ ] **Step 5: Add pagination integration test in `test/web-api.test.mjs`**

Start daemon + client, `enableBgs`, get visible session id. Send 30 web messages sequentially via `POST /api/sessions/:id/messages` (each 202), waiting until the client has seen the last echo result (`echo:msg-29`). Then:
- `GET /api/sessions/:id` → `history.messages.length === 50`, `history.hasMore === true`, `history.nextCursor` string; messages chronological; ids unique.
- `GET /api/sessions/:id?history_before=<nextCursor>&history_limit=50` → 200, older page, no id overlap with first page.
- `history_limit=200` → 200; `history_limit=0`, `201`, `abc` → 400 `{ error: 'history_limit must be an integer between 1 and 200' }`.
- `history_before=bogus` → 400 `{ error: 'invalid history cursor' }`.

- [ ] **Step 6: Run tests to verify they pass**

Run: `node --test test/history.test.mjs test/web-api.test.mjs`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add src/daemon/history.mjs src/daemon/web.mjs test/history.test.mjs test/web-api.test.mjs
git commit -m "feat: paginate and bound session history API"
```

---

### Task 4: Phone-first UI updates

**Files:**
- Modify: `web/index.html`
- Create: `test/web-ui-static.test.mjs`

**Interfaces:**
- Consumes: `/api/sessions`, `/api/sessions/:id?history_limit=50&history_before=<cursor>`, `POST .../messages`, `POST .../respond` (no auth headers, JSON content type).
- Produces: static HTML guarantees tested in `test/web-ui-static.test.mjs`.

- [ ] **Step 1: Write failing static tests in `test/web-ui-static.test.mjs`**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const htmlPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'index.html');

test('web UI has no token/login code and includes pagination/truncation markers', () => {
  const html = fs.readFileSync(htmlPath, 'utf8');
  assert.equal(/Enter access token/.test(html), false);
  assert.equal(/csb_token/.test(html), false);
  assert.equal(/localStorage/.test(html), false);
  assert.equal(/Authorization/.test(html), false);
  assert.equal(/Bearer/.test(html), false);
  for (const marker of ['Load earlier', 'truncated', 'Loading', 'history_before', 'toolsTotal', 'toolsTruncated']) {
    assert.ok(html.includes(marker), `missing ${marker}`);
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/web-ui-static.test.mjs`
Expected: FAIL — login/token strings still present.

- [ ] **Step 3: Implement UI changes in `web/index.html`**

- Remove login view markup/styles, token input, `TOKEN_KEY`, localStorage usage, Bearer header, and `unauthorized` handling; `api()` sends `Content-Type: application/json` for bodies and no auth header.
- Start polling immediately on load; show a muted "Loading sessions…" placeholder until the first list response; keep empty/error banners and offline dot.
- Detail state: track `loadedOlder` messages, `olderCursor`, `historySource`; polling fetches the latest page (`?history_limit=50`) and merges by message `id` (latest page + loaded older, chronological, deduped); switching sessions resets; if `history.source` changes, discard loaded older messages/cursor and render the new latest page.
- Show "Load earlier" button above messages when `history.nextCursor` exists; clicking fetches `history_before=<nextCursor>&history_limit=50`, prepends older messages, preserves scroll position.
- Render truncated text marker "… (truncated)" when `message.truncated`; when `toolsTruncated` show `+${message.toolsTotal - message.tools.length} more tools`.
- On respond 409: refresh detail; if the prompt still exists show a brief banner "Prompt was already resolved or is no longer available."; clear question selections for disappeared request ids.
- Composer disabled when `!session.alive` with muted "Session worker is not running" hint; failed send keeps draft text.
- Keep phone-first CSS (max-width 760 px, 44 px tap targets, safe-area insets, light/dark scheme, no external assets) and strict CSP compatibility.

- [ ] **Step 4: Run static test and full web tests**

Run: `node --test test/web-ui-static.test.mjs test/web-api.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add web/index.html test/web-ui-static.test.mjs
git commit -m "feat: update mobile web UI for token-free paginated history"
```

---

### Task 5: Requirements/docs amendments, manual verification, roadmap

**Files:**
- Modify: `docs/requirements/requirements.md:295-301,342-373,402-435,456-468`
- Modify: `CLAUDE.md` (hard constraints auth bullet)
- Modify: `docs/roadmap.md:49,59,207-244`
- Modify: `README.md`, `spike/handoff.md`
- Create: `docs/verification/spec4-mobile-web-ui.md`

**Interfaces:**
- Consumes: all prior tasks' behavior.

- [ ] **Step 1: Apply §6.9 documentation amendments**

- `docs/requirements/requirements.md`: rewrite FR-8.1, AC-7, NFR-2 per design §6.9 (loopback-only daemon, nginx TLS + auth for remote access, no daemon token, Host/Origin/JSON CSRF guards); mark open question 8 resolved with the same wording.
- `CLAUDE.md`: update the "Auth for mobile UI" bullet to loopback-only daemon + nginx TLS/auth + no daemon token + CSRF guard.
- `README.md` and `spike/handoff.md`: remove `cat .../web-token` instructions; state the daemon is loopback-only, remote access goes through the user's nginx TLS+auth reverse proxy preserving `Host` (`proxy_set_header Host $http_host`), and external hostnames must be listed in `CSB_WEB_ALLOWED_HOSTS`; note `web-token` is obsolete and no longer generated.
- `docs/roadmap.md`: check off Spec 4 deliverables/phase progress after verification passes; keep Spec 5 unchecked.

- [ ] **Step 2: Run full test suite**

Run: `npm test`
Expected: all formal + spike tests PASS.

- [ ] **Step 3: Manual verification and record**

Start the daemon on loopback with a temp state dir/socket and fake or real CLI worker; verify with `curl` (no auth header):
- `GET /` serves page without login markup; `GET /api/sessions` returns 200.
- Create/enable a session via the wrapper or test client, then verify `POST` without `Content-Type: application/json` → 415, foreign `Origin` → 403, unknown `Host` → 403, allowlisted host → 200.
- Open the page in a browser/phone viewport (or curl the API) and verify session list, history, "Load earlier" with >50 messages, pending permission/`AskUserQuestion` cards, composer message round-trip, and `/bgs off` → next poll returns to list.
Record commands, observed results, environment (Node version, fake vs real CLI, browser/curl) and any caveats in `docs/verification/spec4-mobile-web-ui.md` honestly; do not claim browser checks that were not performed.

- [ ] **Step 4: Final review and commit**

Run `git status` and review diff; then:

```bash
git add docs/requirements/requirements.md CLAUDE.md docs/roadmap.md README.md spike/handoff.md docs/verification/spec4-mobile-web-ui.md docs/superpowers/specs/2026-12-29-mobile-web-ui-design.md docs/superpowers/plans/2026-12-29-mobile-web-ui.md
git commit -m "docs: record Spec 4 mobile web UI completion"
```

## Self-review notes

- Spec coverage: auth removal + nginx contract (Task 2, 5), CSRF/DNS-rebinding guards (Task 2), paginated/truncated history + bounded title (Task 3), UI states/pagination/merge/source switch (Task 4), redaction (Task 1), docs/requirements/roadmap/verification (Task 5). Every §6 subsection maps to a task.
- Type consistency: `getSessionHistory` option names (`limit`, `before`), response fields (`source`, `messages`, `hasMore`, `nextCursor`), message fields (`id`, `role`, `text`, `truncated`, `tools`, `toolsTotal`, `toolsTruncated`, `timestamp`), cursor error `INVALID_HISTORY_CURSOR`, and guard error strings match across Tasks 2–4.
- Review Focus items each have an owning test: DNS rebinding/CSRF (Task 2), hidden/worker-dead UI + 409 (Tasks 3/4), source switch (Tasks 3/4), large payload/truncation (Task 3).
