import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const daemonMainPath = path.join(repoRoot, 'src', 'daemon', 'main.mjs');
const wrapperPath = path.join(repoRoot, 'bin', 'csb-wrapper.sh');
const fakeWorkerPath = path.join(__dirname, 'fixtures', 'fake-worker-cli.mjs');
const TEST_TOKEN = 'test-token-1234567890';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'csb-web-test-'));
}

async function waitFor(predicate, timeoutMs = 5000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await delay(25);
  }
  throw new Error(`timeout waiting for ${label}`);
}

async function startDaemonWithWeb(t) {
  const dir = makeTempDir();
  const socketPath = path.join(dir, 'daemon.sock');
  const logPath = path.join(dir, 'daemon.log');
  const proc = spawn(
    process.execPath,
    [daemonMainPath, '--socket', socketPath, '--log', logPath, '--web-bind', '127.0.0.1', '--web-port', '0'],
    {
      env: { ...process.env, CSB_WEB_TOKEN: TEST_TOKEN, CSB_STATE_DIR: dir },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  t.after(async () => {
    if (proc.exitCode === null) {
      proc.kill('SIGTERM');
      const exited = await Promise.race([
        new Promise((resolve) => proc.once('exit', () => resolve(true))),
        delay(2500).then(() => false),
      ]);
      if (!exited) proc.kill('SIGKILL');
    }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  let webUrl = '';
  await waitFor(() => {
    if (proc.exitCode !== null) throw new Error('daemon exited early');
    let log = '';
    try { log = fs.readFileSync(logPath, 'utf8'); } catch { /* not written yet */ }
    const match = log.match(/web_listening url=(http:\/\/127\.0\.0\.1:\d+)/);
    if (match) webUrl = match[1];
    return Boolean(webUrl);
  }, 5000, 'daemon web listener');
  return { dir, socketPath, logPath, webUrl, proc };
}

async function apiFetch(webUrl, pathname, { token = TEST_TOKEN, method = 'GET', body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${webUrl}${pathname}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = null;
  const text = await response.text();
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: response.status, data, text };
}

class TestClient {
  constructor({ socketPath, stateFile, args }) {
    this.frames = [];
    this.stderr = '';
    this.waiters = [];
    this.exitPromise = new Promise((resolve) => { this.exitResolve = resolve; });
    this.proc = spawn('bash', [wrapperPath, fakeWorkerPath, ...args], {
      env: {
        ...process.env,
        CSB_SOCKET: socketPath,
        CSB_DAEMON_AUTOSTART: '0',
        CSB_DIRENV_LOAD: path.join('/nonexistent', 'csb-direnv-load.sh'),
        CSB_NODE: process.execPath,
        FAKE_STATE_FILE: stateFile,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buffer = '';
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (!line.trim()) continue;
        try {
          this.frames.push(JSON.parse(line));
          this.notify();
        } catch { /* ignore */ }
      }
    });
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (chunk) => { this.stderr += chunk; });
    this.proc.on('close', (code, signal) => {
      this.exitResolve({ code, signal });
      this.notify();
    });
  }

  notify() {
    for (const waiter of [...this.waiters]) {
      const found = this.frames.find((frame) => waiter.predicate(frame));
      if (found !== undefined) {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        clearTimeout(waiter.timer);
        waiter.resolve(found);
      }
    }
  }

  waitFor(predicate, timeoutMs = 5000, label = 'frame') {
    const existing = this.frames.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve };
      waiter.timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        reject(new Error(`timeout waiting for ${label}; stderr: ${this.stderr}`));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  send(frame) {
    this.proc.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  endInput() {
    this.proc.stdin.end();
  }

  kill() {
    try { this.proc.kill('SIGTERM'); } catch { /* ignore */ }
  }
}

function userFrame(text) {
  return {
    type: 'user',
    session_id: '',
    message: { role: 'user', content: [{ type: 'text', text }] },
    parent_tool_use_id: null,
  };
}

function initFrame(requestId) {
  return {
    type: 'control_request',
    request_id: requestId,
    request: { subtype: 'initialize', hooks: {}, sdkMcpServers: [], supportedDialogKinds: [], agentSdkVersion: '0.3.358' },
  };
}

async function initializeClient(client, requestId) {
  client.send(initFrame(requestId));
  const response = await client.waitFor(
    (frame) => frame.type === 'control_response' && frame.response?.request_id === requestId,
    5000,
    `init response ${requestId}`,
  );
  assert.equal(response.response.subtype, 'success');
}

test('web UI is served and API requires the bearer token', async (t) => {
  const daemon = await startDaemonWithWeb(t);
  const page = await fetch(`${daemon.webUrl}/`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Claude Session Bridge/);
  assert.match(html, /Enter access token/);

  const noAuth = await apiFetch(daemon.webUrl, '/api/sessions', { token: '' });
  assert.equal(noAuth.status, 401);
  const badAuth = await apiFetch(daemon.webUrl, '/api/sessions', { token: 'wrong-token' });
  assert.equal(badAuth.status, 401);
  const goodAuth = await apiFetch(daemon.webUrl, '/api/sessions');
  assert.equal(goodAuth.status, 200);
  assert.deepEqual(goodAuth.data.sessions, []);
});

test('mobile message is delivered to the session and visible to an attached extension client', async (t) => {
  const daemon = await startDaemonWithWeb(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  const client = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => client.kill());
  await initializeClient(client, 'init-1');

  const sessions = await apiFetch(daemon.webUrl, '/api/sessions');
  assert.equal(sessions.status, 200);
  assert.equal(sessions.data.sessions.length, 1);
  const session = sessions.data.sessions[0];
  assert.equal(session.alive, true);
  assert.equal(session.title, path.basename(repoRoot));

  const posted = await apiFetch(daemon.webUrl, `/api/sessions/${session.id}/messages`, {
    method: 'POST',
    body: { text: 'hello from web' },
  });
  assert.equal(posted.status, 202);

  await client.waitFor(
    (frame) => frame.type === 'user' && frame.message?.content?.[0]?.text === 'hello from web',
    5000,
    'user echo on extension client',
  );
  await client.waitFor(
    (frame) => frame.type === 'result' && frame.result === 'echo:hello from web',
    5000,
    'assistant result on extension client',
  );

  const detail = await apiFetch(daemon.webUrl, `/api/sessions/${session.id}`);
  assert.equal(detail.status, 200);
  const messages = detail.data.history.messages;
  assert.ok(messages.some((message) => message.role === 'user' && message.text === 'hello from web'));
  assert.ok(messages.some((message) => message.role === 'assistant' && message.text === 'echo:hello from web'));

  const missing = await apiFetch(daemon.webUrl, `/api/sessions/${session.id}/messages`, { method: 'POST', body: { text: ' ' } });
  assert.equal(missing.status, 400);

  client.endInput();
  await client.exitPromise;
});

test('mobile permission decision resolves the prompt and unblocks the turn', async (t) => {
  const daemon = await startDaemonWithWeb(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  const client = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => client.kill());
  await initializeClient(client, 'init-1');
  client.send(userFrame('perm please'));

  const request = await client.waitFor(
    (frame) => frame.type === 'control_request' && frame.request?.subtype === 'can_use_tool' && frame.request?.tool_name === 'Write',
    5000,
    'permission request',
  );
  const sessionId = (await apiFetch(daemon.webUrl, '/api/sessions')).data.sessions[0].id;
  const detail = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}`);
  assert.equal(detail.data.pending.length, 1);
  assert.equal(detail.data.pending[0].request_id, request.request_id);
  assert.equal(detail.data.pending[0].tool_name, 'Write');

  const responded = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}/respond`, {
    method: 'POST',
    body: { request_id: request.request_id, decision: 'allow' },
  });
  assert.equal(responded.status, 200);

  await client.waitFor(
    (frame) => frame.type === 'control_response' && frame.response?.request_id === request.request_id && frame.response?.response?.behavior === 'allow',
    5000,
    'resolution echo on extension client',
  );
  await client.waitFor((frame) => frame.type === 'result' && frame.result === 'perm:allow', 5000, 'turn result');

  const after = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}`);
  assert.equal(after.data.pending.length, 0);

  // Mobile cannot resolve a prompt that the extension already resolved.
  client.send(userFrame('perm two'));
  const request2 = await client.waitFor(
    (frame) => frame.type === 'control_request' && frame.request_id !== request.request_id,
    5000,
    'second permission request',
  );
  client.send({
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: request2.request_id,
      response: { behavior: 'allow', updatedInput: request2.request.input, toolUseID: request2.request.tool_use_id },
    },
  });
  await client.waitFor((frame) => frame.type === 'control_response' && frame.response?.request_id === request2.request_id, 5000, 'second resolution echo');
  const late = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}/respond`, {
    method: 'POST',
    body: { request_id: request2.request_id, decision: 'deny' },
  });
  assert.equal(late.status, 409);

  client.endInput();
  await client.exitPromise;
});

test('mobile answers AskUserQuestion with structured answers', async (t) => {
  const daemon = await startDaemonWithWeb(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  const client = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => client.kill());
  await initializeClient(client, 'init-1');
  client.send(userFrame('question please'));

  const request = await client.waitFor(
    (frame) => frame.type === 'control_request' && frame.request?.tool_name === 'AskUserQuestion',
    5000,
    'AskUserQuestion request',
  );
  const sessionId = (await apiFetch(daemon.webUrl, '/api/sessions')).data.sessions[0].id;

  const bad = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}/respond`, {
    method: 'POST',
    body: { request_id: request.request_id, decision: 'allow' },
  });
  assert.equal(bad.status, 400);

  const answered = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}/respond`, {
    method: 'POST',
    body: { request_id: request.request_id, answers: { 'Which?': 'Blue' } },
  });
  assert.equal(answered.status, 200);

  await client.waitFor((frame) => frame.type === 'result' && frame.result === 'answers:{"Which?":"Blue"}', 5000, 'question result');
  const after = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}`);
  assert.equal(after.data.pending.length, 0);

  client.endInput();
  await client.exitPromise;
});
