import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const htmlPath = path.resolve(__dirname, '..', 'web', 'index.html');
const scriptSource = fs.readFileSync(htmlPath, 'utf8').match(/<script>([\s\S]*)<\/script>/)[1];

class FakeElement {
  constructor(tag = 'div', id = '') {
    this.tagName = tag.toUpperCase();
    this.id = id;
    this.children = [];
    this.listeners = {};
    this._className = '';
    this._textContent = '';
    this.style = {};
    this.disabled = false;
    this.value = '';
    this.classList = {
      add: (...names) => {
        const set = new Set(this.classes());
        names.forEach((name) => set.add(name));
        this._className = [...set].join(' ');
      },
      remove: (...names) => {
        const set = new Set(this.classes());
        names.forEach((name) => set.delete(name));
        this._className = [...set].join(' ');
      },
      toggle: (name, force) => {
        const set = new Set(this.classes());
        const on = force === undefined ? !set.has(name) : Boolean(force);
        if (on) set.add(name);
        else set.delete(name);
        this._className = [...set].join(' ');
        return on;
      },
      contains: (name) => this.classes().includes(name),
    };
  }

  classes() {
    return this._className.split(/\s+/).filter(Boolean);
  }

  get className() { return this._className; }
  set className(value) { this._className = String(value); }
  get textContent() { return this._textContent; }
  set textContent(value) { this._textContent = String(value); }
  get firstChild() { return this.children[0] || null; }

  appendChild(child) {
    this.children.push(child);
    child.parentNode = this;
    return child;
  }

  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    return child;
  }

  addEventListener(type, handler) {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(handler);
  }

  click() {
    for (const handler of this.listeners.click || []) handler({ preventDefault() {} });
  }

  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (selector === 'button' && child.tagName === 'BUTTON') out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  focus() {}
  requestSubmit() {}
}

function collectText(node, out = []) {
  if (node._textContent) out.push(node._textContent);
  for (const child of node.children) collectText(child, out);
  return out;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function waitUntil(predicate, label) {
  for (let i = 0; i < 100; i += 1) {
    if (predicate()) return;
    await tick();
  }
  throw new Error(`timeout waiting for ${label}`);
}

function makeDom() {
  const ids = [
    'backBtn', 'hideBtn', 'title', 'statusDot', 'banner', 'sessionsView', 'detailView',
    'sessionList', 'pendingArea', 'messages', 'composerHint', 'composer',
    'messageInput', 'sendBtn',
  ];
  const elements = {};
  for (const id of ids) elements[id] = new FakeElement('div', id);
  elements.sessionsView.className = 'hidden';
  elements.detailView.className = 'detail hidden';
  elements.backBtn.className = 'hidden';
  elements.banner.className = 'banner hidden';
  elements.composerHint.className = 'composer-hint hidden';

  const document = {
    documentElement: { scrollHeight: 1000 },
    getElementById: (id) => elements[id] || null,
    createElement: (tag) => new FakeElement(tag),
  };
  const window = { scrollY: 0, innerHeight: 800, scrollTo() {} };
  return { elements, document, window };
}

function jsonResponse(status, data) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return data; },
  };
}

function detailFor(id, text, pending = []) {
  return {
    session: { id, title: `Session ${id}`, alive: true },
    pending,
    history: {
      source: 'transcript',
      messages: [{ id: `${id}:1`, role: 'user', text, truncated: false, tools: [], toolsTotal: 0, toolsTruncated: false, timestamp: null }],
      hasMore: false,
      nextCursor: null,
    },
  };
}

test('history hides AskUserQuestion tool summaries while keeping other tools and text', async () => {
  const { elements, document, window } = makeDom();
  const detail = {
    session: { id: 'A', title: 'Session A', alive: true },
    pending: [],
    history: {
      source: 'transcript',
      messages: [
        {
          id: 'A:1',
          role: 'assistant',
          text: '',
          truncated: false,
          tools: [{ name: 'AskUserQuestion', inputPreview: '{"questions":[{"question":"Q?"}]}' }],
          toolsTotal: 1,
          toolsTruncated: false,
          timestamp: null,
        },
        {
          id: 'A:2',
          role: 'assistant',
          text: 'Let me check',
          truncated: false,
          tools: [
            { name: 'AskUserQuestion', inputPreview: '{"questions":[]}' },
            { name: 'Bash', inputPreview: 'ls -la' },
          ],
          toolsTotal: 2,
          toolsTruncated: false,
          timestamp: null,
        },
      ],
      hasMore: false,
      nextCursor: null,
    },
  };
  const fetchStub = async (url) => {
    if (url === '/api/sessions') {
      return jsonResponse(200, { sessions: [{ id: 'A', title: 'Session A', alive: true, pendingCount: 0 }] });
    }
    if (url.startsWith('/api/sessions/A?')) return jsonResponse(200, detail);
    throw new Error(`unexpected fetch ${url}`);
  };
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

  await waitUntil(
    () => elements.sessionList.children.length === 1 && elements.sessionList.children[0].tagName === 'BUTTON',
    'session card',
  );
  elements.sessionList.children[0].click();
  await waitUntil(() => collectText(elements.messages).includes('Let me check'), 'session detail');

  const texts = collectText(elements.messages);
  assert.equal(texts.some((text) => text.includes('AskUserQuestion')), false);
  assert.ok(texts.includes('tool: Bash ls -la'));
  assert.equal(elements.messages.children.length, 1, 'message with only AskUserQuestion must not render an empty bubble');
});

test('switching sessions clears the previous session DOM and composer draft before the new detail loads', async () => {
  const { elements, document, window } = makeDom();
  let resolveBDetail;
  const bDetail = new Promise((resolve) => { resolveBDetail = resolve; });
  const fetchStub = async (url) => {
    if (url === '/api/sessions') {
      return jsonResponse(200, { sessions: [{ id: 'A', title: 'Session A', alive: true, pendingCount: 1 }, { id: 'B', title: 'Session B', alive: true, pendingCount: 0 }] });
    }
    if (url.startsWith('/api/sessions/A?')) {
      return jsonResponse(200, detailFor('A', 'A-msg', [{ request_id: 'req-1', subtype: 'can_use_tool', tool_name: 'Write', description: '', input: {} }]));
    }
    if (url.startsWith('/api/sessions/B?')) return bDetail;
    throw new Error(`unexpected fetch ${url}`);
  };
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

  await waitUntil(() => elements.sessionList.children.length === 2, 'session cards');
  elements.sessionList.children[0].click();
  await waitUntil(() => collectText(elements.messages).includes('A-msg'), 'session A detail');
  assert.equal(elements.pendingArea.children.length, 1);
  assert.equal(elements.messageInput.value, '');
  elements.messageInput.value = 'draft from A';

  elements.sessionList.children[1].click();
  await tick();
  assert.equal(elements.pendingArea.children.length, 0);
  assert.equal(collectText(elements.messages).includes('A-msg'), false);
  assert.equal(elements.messageInput.value, '');

  resolveBDetail(jsonResponse(200, detailFor('B', 'B-msg')));
  await waitUntil(() => collectText(elements.messages).includes('B-msg'), 'session B detail');
  assert.equal(collectText(elements.messages).includes('A-msg'), false);
});

test('new pending prompt scrolls to the composer area once and resets on session switch', async () => {
  const { elements, document, window } = makeDom();
  const scrollCalls = [];
  window.scrollTo = (...args) => scrollCalls.push(args);
  let pollFn = null;
  let withPending = false;
  const fetchStub = async (url) => {
    if (url === '/api/sessions') {
      return jsonResponse(200, {
        sessions: [{ id: 'A', title: 'Session A', alive: true, pendingCount: withPending ? 1 : 0 }],
      });
    }
    if (url.startsWith('/api/sessions/A?')) {
      const pending = withPending
        ? [{ request_id: 'req-1', subtype: 'can_use_tool', tool_name: 'Write', description: '', input: {} }]
        : [];
      return jsonResponse(200, detailFor('A', 'A-msg', pending));
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const context = {
    document,
    window,
    fetch: fetchStub,
    setInterval: (fn) => { pollFn = fn; return 0; },
    setTimeout: () => 0,
    clearTimeout: () => {},
  };
  vm.createContext(context);
  vm.runInContext(scriptSource, context);

  await waitUntil(
    () => elements.sessionList.children.length === 1 && elements.sessionList.children[0].tagName === 'BUTTON',
    'session card',
  );
  elements.sessionList.children[0].click();
  await waitUntil(() => collectText(elements.messages).includes('A-msg'), 'initial detail');
  assert.equal(elements.pendingArea.children.length, 0);
  assert.equal(scrollCalls.some((args) => args[0] === 0 && args[1] === 1000), false);

  withPending = true;
  await pollFn();
  await waitUntil(() => elements.pendingArea.children.length === 1, 'pending card');
  const scrollsAfterPending = scrollCalls.length;
  assert.ok(scrollsAfterPending >= 1);
  assert.deepEqual(scrollCalls.at(-1), [0, 1000]);

  await pollFn();
  assert.equal(scrollCalls.length, scrollsAfterPending, 'same pending prompt must not re-scroll');
});

test('switching sessions resets seen pending prompt ids so the prompt scrolls again', async () => {
  const { elements, document, window } = makeDom();
  const scrollCalls = [];
  window.scrollTo = (...args) => scrollCalls.push(args);
  const pendingA = [{ request_id: 'req-a', subtype: 'can_use_tool', tool_name: 'Write', description: '', input: {} }];
  const fetchStub = async (url) => {
    if (url === '/api/sessions') {
      return jsonResponse(200, {
        sessions: [
          { id: 'A', title: 'Session A', alive: true, pendingCount: 1 },
          { id: 'B', title: 'Session B', alive: true, pendingCount: 0 },
        ],
      });
    }
    if (url.startsWith('/api/sessions/A?')) return jsonResponse(200, detailFor('A', 'A-msg', pendingA));
    if (url.startsWith('/api/sessions/B?')) return jsonResponse(200, detailFor('B', 'B-msg'));
    throw new Error(`unexpected fetch ${url}`);
  };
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

  await waitUntil(
    () => elements.sessionList.children.length === 2 && elements.sessionList.children[0].tagName === 'BUTTON',
    'session cards',
  );
  elements.sessionList.children[0].click();
  await waitUntil(() => elements.pendingArea.children.length === 1, 'session A pending card');
  const scrollsAfterFirstPending = scrollCalls.length;
  assert.ok(scrollsAfterFirstPending >= 1);
  assert.deepEqual(scrollCalls.at(-1), [0, 1000]);

  elements.sessionList.children[1].click();
  await waitUntil(() => collectText(elements.messages).includes('B-msg'), 'session B detail');
  assert.equal(elements.pendingArea.children.length, 0);

  elements.sessionList.children[0].click();
  await waitUntil(() => elements.pendingArea.children.length === 1, 'session A pending card again');
  assert.ok(scrollCalls.length > scrollsAfterFirstPending, 'returning to session A must scroll to its pending prompt again');
  assert.deepEqual(scrollCalls.at(-1), [0, 1000]);
});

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

  await waitUntil(
    () => elements.sessionList.children.length === 1 && elements.sessionList.children[0].tagName === 'BUTTON',
    'session card',
  );
  assert.equal(elements.hideBtn.classList.contains('hidden'), true);
  elements.sessionList.children[0].click();
  await waitUntil(() => collectText(elements.messages).includes('A-msg'), 'session detail');
  assert.equal(elements.hideBtn.classList.contains('hidden'), false);

  elements.hideBtn.click();
  await waitUntil(() => elements.detailView.classList.contains('hidden'), 'detail hidden after hide');
  assert.ok(requests.some((r) => r.url === '/api/sessions/A/hide' && r.method === 'POST' && r.body === '{}'));
  assert.equal(elements.sessionsView.classList.contains('hidden'), false);
  await waitUntil(
    () => !elements.sessionList.children.some((child) => child.tagName === 'BUTTON'),
    'session removed from list',
  );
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

  await waitUntil(
    () => elements.sessionList.children.length === 1 && elements.sessionList.children[0].tagName === 'BUTTON',
    'session card',
  );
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
