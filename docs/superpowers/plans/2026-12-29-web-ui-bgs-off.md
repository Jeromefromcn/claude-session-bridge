# Web UI Hide-from-Web Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the mobile web UI hide a `/bgs`-visible session (`POST /api/sessions/:id/hide`) with the same semantics as VS Code `/bgs off`, returning to the session list with a notice.

**Architecture:** A shared `Session.setBgsVisible()` helper owns the state transition + log line; `handleBgsCommand` uses it unchanged for extension `/bgs` commands, and a new `POST /api/sessions/:id/hide` route calls it for the web UI. The web UI adds a Hide button in the detail header with confirm + return-to-list flow.

**Tech Stack:** Node.js >= 20 ESM, `node:test`, node `http` server, dependency-free inline HTML/CSS/JS.

**Spec:** [docs/superpowers/specs/2026-12-29-web-ui-bgs-off-design.md](../specs/2026-12-29-web-ui-bgs-off-design.md)

## Global Constraints

- No new runtime dependencies; Node >= 20 ESM.
- Do not commit to `main`; work on a feature branch (e.g. `feat/web-hide-session`), one logical change per commit.
- Existing host allow-list, Origin check, JSON content-type guard (415), and 404 body `{"error":"session not found"}` apply to every `/api/*` route.
- Hidden sessions must remain 404 on every web route; no web-side un-hide.
- Do not change VS Code `/bgs` feedback frames, daemon Unix-socket protocol, worker lifetime, pending handling, or transcripts.
- Web-initiated hide emits no frames to extension clients and forwards nothing to the worker.
- All committed text (code, comments, commit messages, docs) is English.

## Review Focus

- `POST /hide` on an already-hidden or unknown id must return the exact 404 body `{"error":"session not found"}`, never 200 or a different error.
- Hide must succeed when the worker is dead (`session.alive === false`); visibility is metadata, not worker state.
- Hide must not clear pending prompts or kill/stop the worker; after VS Code `/bgs on`, pending prompts and history are still served.
- The web UI must not issue the hide request when the confirm dialog is declined, and must not leave `state.busy` stuck after any outcome (200/404/500).
- Extension `/bgs status` after a web hide must report `bgs: off — hidden from the web UI`, and the log line keeps `bgs_command ... action=off visible=false`.

---

### Task 1: Session visibility helper + web hide endpoint

**Files:**
- Modify: `src/daemon/session.mjs` (`handleBgsCommand` around line 594, add method near it)
- Modify: `src/daemon/web.mjs` (session route regex around line 194, add route before the 405 fallback around line 325)
- Test: `test/web-api.test.mjs` (add tests after the hidden-sessions test around line 780)

**Interfaces:**
- Produces: `Session#setBgsVisible(next: boolean, { client = 'unknown', action = next ? 'on' : 'off' } = {}) -> { previous: boolean, visible: boolean, changed: boolean }` — sets `bgsVisible`, bumps `updatedAt` only when the value changes, always logs `bgs_command session=<id> client=<client> action=<action> visible=<visible>`.
- Produces: `POST /api/sessions/:id/hide` (JSON body, any object; invalid JSON → 400 `{"error":"invalid JSON body"}`, non-JSON content-type → existing 415, non-POST → 405, unknown/hidden id → existing 404 `{"error":"session not found"}`; success → 200 `{"ok":true}`).

- [ ] **Step 0: Create feature branch**

```bash
git checkout -b feat/web-hide-session
```

- [ ] **Step 1: Write failing API tests**

Add two tests to `test/web-api.test.mjs`:

```js
test('POST /api/sessions/:id/hide hides a visible session without touching worker or pending', async (t) => {
  const daemon = await startDaemonWithWeb(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  const client = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => client.kill());
  await initializeClient(client, 'init-1');
  await enableBgs(client);
  const sessionId = (await apiFetch(daemon.webUrl, '/api/sessions')).data.sessions[0].id;

  client.send(userFrame('perm please'));
  const request = await client.waitFor(
    (frame) => frame.type === 'control_request' && frame.request?.subtype === 'can_use_tool' && frame.request?.tool_name === 'Write',
    5000,
    'permission request before hide',
  );
  const frameCountBefore = client.frames.length;

  const hidden = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}/hide`, { method: 'POST', body: {} });
  assert.equal(hidden.status, 200);
  assert.deepEqual(hidden.data, { ok: true });
  await delay(80);
  assert.equal(client.frames.length, frameCountBefore, 'hide must not emit extension frames');
  assert.equal(readState(stateFile).some((item) => item.event === 'user_message' && /bgs/i.test(item.text || '')), false);
  assert.match(fs.readFileSync(daemon.logPath, 'utf8'), /bgs_command .*client=web action=off visible=false/);

  const list = await apiFetch(daemon.webUrl, '/api/sessions');
  assert.equal(list.status, 200);
  assert.deepEqual(list.data.sessions, []);
  for (const [method, pathname, body] of [
    ['GET', `/api/sessions/${sessionId}`, undefined],
    ['POST', `/api/sessions/${sessionId}/messages`, { text: 'hi' }],
    ['POST', `/api/sessions/${sessionId}/respond`, { request_id: request.request_id, decision: 'allow' }],
    ['POST', `/api/sessions/${sessionId}/hide`, {}],
  ]) {
    const res = await apiFetch(daemon.webUrl, pathname, { method, body });
    assert.equal(res.status, 404, `${method} ${pathname}`);
    assert.deepEqual(res.data, { error: 'session not found' });
  }

  const status = await sendBgs(client, '/bgs status');
  assert.equal(status.result, 'bgs: off — hidden from the web UI');

  await sendBgs(client, '/bgs on');
  const detail = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.data.pending.length, 1);
  assert.equal(detail.data.pending[0].request_id, request.request_id);
  assert.equal(detail.data.session.alive, true);
  const answered = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}/respond`, {
    method: 'POST',
    body: { request_id: request.request_id, decision: 'allow' },
  });
  assert.equal(answered.status, 200);
});

test('POST hide validates method, content-type, JSON body, and hidden targets', async (t) => {
  const daemon = await startDaemonWithWeb(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  const client = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => client.kill());
  await initializeClient(client, 'init-1');
  await enableBgs(client);
  const sessionId = (await apiFetch(daemon.webUrl, '/api/sessions')).data.sessions[0].id;

  const wrongMethod = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}/hide`);
  assert.equal(wrongMethod.status, 405);

  const wrongType = await rawRequest(daemon.webUrl, {
    method: 'POST',
    pathname: `/api/sessions/${sessionId}/hide`,
    headers: { 'Content-Type': 'text/plain' },
    body: '{}',
  });
  assert.equal(wrongType.status, 415);

  const badJson = await rawRequest(daemon.webUrl, {
    method: 'POST',
    pathname: `/api/sessions/${sessionId}/hide`,
    headers: { 'Content-Type': 'application/json' },
    body: '{bad',
  });
  assert.equal(badJson.status, 400);
  assert.deepEqual(badJson.data, { error: 'invalid JSON body' });

  const unknown = await apiFetch(daemon.webUrl, '/api/sessions/does-not-exist/hide', { method: 'POST', body: {} });
  assert.equal(unknown.status, 404);
  assert.deepEqual(unknown.data, { error: 'session not found' });
  assert.equal((await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}`)).status, 200, 'invalid hide attempts must not hide');
});

test('POST hide succeeds when the session worker is not running', async (t) => {
  const daemon = await startDaemonWithWeb(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  const client = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => client.kill());
  await initializeClient(client, 'init-1');
  await enableBgs(client);
  const sessionId = (await apiFetch(daemon.webUrl, '/api/sessions')).data.sessions[0].id;

  const workerStart = readState(stateFile).find((item) => item.event === 'start');
  process.kill(workerStart.pid, 'SIGKILL');
  await waitFor(async () => {
    const res = await apiFetch(daemon.webUrl, '/api/sessions');
    return res.status === 200 && res.data.sessions[0] && res.data.sessions[0].alive === false;
  }, 5000, 'worker not alive');

  const hidden = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}/hide`, { method: 'POST', body: {} });
  assert.equal(hidden.status, 200);
  assert.deepEqual(hidden.data, { ok: true });
  const list = await apiFetch(daemon.webUrl, '/api/sessions');
  assert.deepEqual(list.data.sessions, []);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test --test-name-pattern="hide" test/web-api.test.mjs`
Expected: FAIL — `/hide` currently returns 404 for the visible session (route regex does not match `hide`; test asserts 200 or 405/415/400 and fails).

- [ ] **Step 3: Implement `setBgsVisible` and the hide route**

In `src/daemon/session.mjs`, add to `Session`:

```js
setBgsVisible(next, { client = 'unknown', action = next ? 'on' : 'off' } = {}) {
  const previous = this.bgsVisible;
  const visible = next === true;
  if (visible !== previous) {
    this.bgsVisible = visible;
    this.updatedAt = Date.now();
  }
  this.daemon.log(`bgs_command session=${this.id} client=${client} action=${action} visible=${visible}`);
  return { previous, visible, changed: visible !== previous };
}
```

In `handleBgsCommand`, replace the manual state/log block (keep the same next-state computation and feedback sequence) with:

```js
const previous = this.bgsVisible;
let next = previous;
if (command.kind === 'toggle') next = !previous;
else if (command.kind === 'on') next = true;
else if (command.kind === 'off') next = false;
this.setBgsVisible(next, { client: conn.id, action: command.kind });
```

In `src/daemon/web.mjs`, change the session route regex to include `hide`:

```js
const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)(?:\/(messages|respond|hide))?$/);
```

Then add this branch after the `respond` branch and before the final `json(res, 405, ...)`:

```js
if (action === 'hide' && req.method === 'POST') {
  const body = await readBody(req);
  try { JSON.parse(body || '{}'); } catch {
    json(res, 400, { error: 'invalid JSON body' });
    return;
  }
  session.setBgsVisible(false, { client: 'web', action: 'off' });
  json(res, 200, { ok: true });
  return;
}
```

The existing `if (!session || session.bgsVisible !== true)` check already returns the canonical 404 for hidden/unknown ids before this branch.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/web-api.test.mjs test/bgs.test.mjs test/daemon-bridge.test.mjs`
Expected: PASS (all existing tests plus the two new hide tests).

- [ ] **Step 5: Commit**

```bash
git add src/daemon/session.mjs src/daemon/web.mjs test/web-api.test.mjs
git commit -m "feat: add web API endpoint to hide a visible session"
```

---

### Task 2: Web UI Hide button and return-to-list flow

**Files:**
- Modify: `web/index.html` (header markup around line 164, `showView` around line 246, add `hideSession` near `backToSessions`, wire event listener near line 784)
- Test: `test/web-ui-behavior.test.mjs` (`makeDom` ids list around line 107, add tests at end)

**Interfaces:**
- Consumes: `POST /api/sessions/:id/hide` from Task 1.
- Produces: `#hideBtn` button, visible only in detail view; `hideSession()` uses `window.confirm(...)`, calls the hide endpoint with `{ method: 'POST', body: {} }`.

- [ ] **Step 1: Write failing UI behavior tests**

Update `makeDom()` in `test/web-ui-behavior.test.mjs` to include `'hideBtn'` in the `ids` array. Add a helper in the test (not production) for the DOM/fetch, then add:

```js
test('hide button confirms, posts hide, returns to list, and shows the notice', async () => {
  const { elements, document, window } = makeDom();
  const requests = [];
  let sessions = [{ id: 'A', title: 'Session A', alive: true, pendingCount: 0 }];
  const detail = detailFor('A', 'A-msg');
  const fetchStub = async (url, options = {}) => {
    requests.push({ url, method: options.method || 'GET', body: options.body });
    if (url === '/api/sessions') return jsonResponse(200, { sessions });
    if (url.startsWith('/api/sessions/A?')) return jsonResponse(200, detail);
    if (url === '/api/sessions/A/hide' && options.method === 'POST') {
      sessions = [];
      return jsonResponse(200, { ok: true });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  window.confirm = () => true;
  const context = {
    document,
    window,
    fetch: fetchStub,
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
  };
  vm.createContext(context);
  vm.runInContext(scriptSource, context);

  await waitUntil(() => elements.sessionList.children.length === 1, 'session card');
  assert.equal(elements.hideBtn.classList.contains('hidden'), true);
  elements.sessionList.children[0].click();
  await waitUntil(() => collectText(elements.messages).includes('A-msg'), 'session detail');
  assert.equal(elements.hideBtn.classList.contains('hidden'), false);

  elements.hideBtn.click();
  await waitUntil(() => elements.detailView.classList.contains('hidden'), 'detail hidden after hide');
  assert.ok(requests.some((r) => r.url === '/api/sessions/A/hide' && r.method === 'POST' && r.body === '{}'));
  assert.equal(elements.sessionsView.classList.contains('hidden'), false);
  assert.equal(elements.sessionList.children.length, 0);
  assert.ok(elements.banner.textContent.includes('Session hidden from the web UI'));
});

test('hide button does nothing when confirm is declined and keeps detail on server error', async () => {
  const { elements, document, window } = makeDom();
  const requests = [];
  let hideStatus = 500;
  const fetchStub = async (url, options = {}) => {
    if (options.method === 'POST') requests.push(url);
    if (url === '/api/sessions') {
      return jsonResponse(200, { sessions: [{ id: 'A', title: 'Session A', alive: true, pendingCount: 0 }] });
    }
    if (url.startsWith('/api/sessions/A?')) return jsonResponse(200, detailFor('A', 'A-msg'));
    if (url === '/api/sessions/A/hide') {
      return jsonResponse(hideStatus, hideStatus === 200 ? { ok: true } : { error: 'internal server error' });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  let confirmResult = false;
  window.confirm = () => confirmResult;
  const context = {
    document,
    window,
    fetch: fetchStub,
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
  };
  vm.createContext(context);
  vm.runInContext(scriptSource, context);

  await waitUntil(() => elements.sessionList.children.length === 1, 'session card');
  elements.sessionList.children[0].click();
  await waitUntil(() => collectText(elements.messages).includes('A-msg'), 'session detail');

  elements.hideBtn.click();
  await tick();
  assert.equal(requests.length, 0, 'declined confirm must not call the API');
  assert.equal(elements.detailView.classList.contains('hidden'), false);

  confirmResult = true;
  elements.hideBtn.click();
  await waitUntil(() => elements.banner.textContent.includes('internal server error'), 'error banner');
  assert.equal(elements.detailView.classList.contains('hidden'), false);
  assert.equal(requests.length, 1);

  hideStatus = 404;
  elements.hideBtn.click();
  await waitUntil(() => elements.detailView.classList.contains('hidden'), 'detail hidden on 404');
  assert.equal(elements.sessionsView.classList.contains('hidden'), false);
  assert.ok(elements.banner.textContent.includes('Session hidden from the web UI'));

  // busy flag must be released so a later action can proceed
  hideStatus = 200;
  elements.sessionList.children[0].click();
  await waitUntil(() => collectText(elements.messages).includes('A-msg'), 'session detail again');
  elements.hideBtn.click();
  await waitUntil(() => elements.detailView.classList.contains('hidden'), 'detail hidden on success');
  assert.equal(requests.length, 3);
});
```

Note: the last block re-selects the session; `sessions` list still contains `A` in this stub. If implementation keeps `state.selectedId` clearing correct, this passes.

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/web-ui-behavior.test.mjs`
Expected: FAIL — `hideBtn` is null / `el('hideBtn')` missing, or clicking does nothing.

- [ ] **Step 3: Implement the Hide control and flow in `web/index.html`**

Header markup: add a Hide button next to the title (same `back-btn` class so it gets the existing button style):

```html
<button id="hideBtn" class="back-btn hidden" type="button" aria-label="Hide this session from the web UI">Hide</button>
```

In `showView(name)`, alongside the existing `backBtn` toggle:

```js
el('hideBtn').classList.toggle('hidden', name !== 'detail');
```

Add `hideSession` next to `backToSessions`:

```js
async function hideSession() {
  const sessionId = state.selectedId;
  if (!sessionId || state.busy) return;
  const confirmed = window.confirm('Hide this session from the web UI? Use /bgs on in VS Code to show it again.');
  if (!confirmed) return;
  state.busy = true;
  showBanner('', false);
  try {
    await api('/api/sessions/' + encodeURIComponent(sessionId) + '/hide', { method: 'POST', body: {} });
    state.busy = false;
    state.selectedId = null;
    resetDetailState();
    showView('sessions');
    showTransientNotice('Session hidden from the web UI. Use /bgs on in VS Code to show it again.');
    await refreshSessions();
  } catch (err) {
    state.busy = false;
    if (err.status === 404) {
      state.selectedId = null;
      resetDetailState();
      showView('sessions');
      showTransientNotice('Session hidden from the web UI. Use /bgs on in VS Code to show it again.');
      await refreshSessions();
    } else {
      showBanner(err.message, true);
    }
  }
}
```

Wire the listener next to `el('backBtn').addEventListener(...)`:

```js
el('hideBtn').addEventListener('click', hideSession);
```

Important: `showTransientNotice` must be called before `refreshSessions()` because `refreshSessions` clears the banner unless `state.transientNotice` is set. Also `showView('sessions')` must run when hiding from detail so the header state matches.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/web-ui-behavior.test.mjs test/web-ui-static.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add web/index.html test/web-ui-behavior.test.mjs
git commit -m "feat: add hide-from-web control to the mobile web UI"
```

---

### Task 3: Requirements/docs updates and verification record

**Files:**
- Modify: `docs/requirements/requirements.md` (FR-10 add FR-10.8 around line 344; open question 15 around line 456)
- Modify: `CHANGELOG.md` (Added section under `[0.1.0] - Unreleased`)
- Create: `docs/verification/web-ui-bgs-off.md`

**Interfaces:** none (docs only).

- [ ] **Step 1: Amend `docs/requirements/requirements.md`**

Add after FR-10.7:

```markdown
- FR-10.8 The web UI must let the user hide a `/bgs`-visible session from the web UI
  itself (`POST /api/sessions/:id/hide`), with the same semantics as `/bgs off`
  (FR-10.4): worker, in-flight turn, pending prompts, transcript, and extension chat
  stay intact, and the session becomes 404 on all web routes. Un-hide remains
  VS Code `/bgs on` only; no web endpoint re-shows a hidden session.
```

Replace open question 15's resolved text with:

```markdown
15. **Visibility control surface:** **Resolved (Spec 3, 2026-12-29; amended by web UI
    hide design, 2026-12-29):** show/toggle/status are controlled from VS Code chat
    `/bgs`; the web UI may additionally hide an already-visible session via
    `POST /api/sessions/:id/hide` (same semantics as `/bgs off`); no web un-hide
    endpoint; the web API enforces visibility server-side (Spec 3 design §5.3 C7/C8,
    [web UI hide design](../superpowers/specs/2026-12-29-web-ui-bgs-off-design.md)).
```

- [ ] **Step 2: Update `CHANGELOG.md`**

Under `## [0.1.0] - Unreleased` → `### Added`, add a bullet:

```markdown
- Web UI hide action: `POST /api/sessions/:id/hide` and a Hide button on the session
  detail view hide a `/bgs`-visible session with `/bgs off` semantics; the UI returns
  to the session list and reminds the user to run `/bgs on` in VS Code to show it again.
```

- [ ] **Step 3: Write verification record**

Create `docs/verification/web-ui-bgs-off.md` recording: date, branch, Node version, spec/plan links, commands run (`node --test test/*.test.mjs` and `npm test`) with actual pass counts, covered automated scenarios (API hide, validation/404, no extension frames/worker frames, pending survives + `/bgs on` restores, UI confirm/decline/404/500/notice), and manual verification steps/result if performed (curl loopback check: enable `/bgs on` via wrapper, `POST /hide` returns 200, list empty, detail 404; browser click-through optional if no browser available — state honestly).

- [ ] **Step 4: Run full test suite**

Run: `npm test`
Expected: PASS (formal + spike suites).

- [ ] **Step 5: Commit**

```bash
git add docs/requirements/requirements.md CHANGELOG.md docs/verification/web-ui-bgs-off.md
git commit -m "docs: document web UI hide action and verification"
```

---

## Final check

- [ ] `npm test` green on the feature branch.
- [ ] `git status` clean; commits are English and on the feature branch, not `main`.
- [ ] No changes to `src/wrapper/`, `src/shared/bgs.mjs`, or daemon protocol.
