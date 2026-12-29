import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const daemonMainPath = path.join(repoRoot, 'src', 'daemon', 'main.mjs');
const wrapperPath = path.join(repoRoot, 'bin', 'csb-wrapper.sh');
const fakeWorkerPath = path.join(__dirname, 'fixtures', 'fake-worker-cli.mjs');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'csb-web-test-'));
}

function readState(stateFile) {
  try {
    return fs.readFileSync(stateFile, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

async function waitFor(predicate, timeoutMs = 5000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await delay(25);
  }
  throw new Error(`timeout waiting for ${label}`);
}

async function startDaemonWithWeb(t, { env = {} } = {}) {
  const dir = makeTempDir();
  const socketPath = path.join(dir, 'daemon.sock');
  const logPath = path.join(dir, 'daemon.log');
  const proc = spawn(
    process.execPath,
    [daemonMainPath, '--socket', socketPath, '--log', logPath, '--web-bind', '127.0.0.1', '--web-port', '0'],
    {
      env: { ...process.env, CSB_STATE_DIR: dir, ...env },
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

async function apiFetch(webUrl, pathname, { method = 'GET', body, headers = {} } = {}) {
  const requestHeaders = { ...headers };
  if (body !== undefined && !Object.keys(requestHeaders).some((key) => key.toLowerCase() === 'content-type')) {
    requestHeaders['Content-Type'] = 'application/json';
  }
  const response = await fetch(`${webUrl}${pathname}`, {
    method,
    headers: requestHeaders,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = null;
  const text = await response.text();
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: response.status, data, text };
}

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

async function sendBgs(client, text) {
  const start = client.frames.length;
  client.send(userFrame(text));
  await waitFor(
    () => client.frames.slice(start).some((frame) => frame.type === 'result' && frame.local_command === 'bgs'),
    5000,
    `bgs feedback ${text}`,
  );
  return client.frames.slice(start).find((frame) => frame.type === 'result' && frame.local_command === 'bgs');
}

async function enableBgs(client) {
  return sendBgs(client, '/bgs on');
}

function protocolRequest(socketPath, message, predicate, label = 'protocol response') {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    let buffer = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`timeout waiting for ${label}`));
    }, 5000);
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(`${JSON.stringify(message)}\n`));
    socket.on('data', (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        let parsed;
        try { parsed = JSON.parse(line); } catch { continue; }
        if (predicate(parsed)) {
          clearTimeout(timer);
          socket.end();
          resolve(parsed);
          return;
        }
      }
    });
    socket.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

test('web UI is served without token and API works on loopback', async (t) => {
  const daemon = await startDaemonWithWeb(t);
  const page = await fetch(`${daemon.webUrl}/`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Claude Session Bridge/);
  assert.equal(fs.existsSync(path.join(daemon.dir, 'web-token')), false);

  const sessions = await apiFetch(daemon.webUrl, '/api/sessions');
  assert.equal(sessions.status, 200);
  assert.deepEqual(sessions.data.sessions, []);
});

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

test('mobile message is delivered to the session and visible to an attached extension client', async (t) => {
  const daemon = await startDaemonWithWeb(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  const client = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => client.kill());
  await initializeClient(client, 'init-1');
  await enableBgs(client);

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
  await enableBgs(client);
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
  await enableBgs(client);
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

test('web pending API exposes only answerable prompts in canonical shape', async (t) => {
  const daemon = await startDaemonWithWeb(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  const client = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => client.kill());
  await initializeClient(client, 'init-1');
  await enableBgs(client);

  client.send(userFrame('perm please'));
  const permission = await client.waitFor(
    (frame) => frame.type === 'control_request' && frame.request?.subtype === 'can_use_tool' && frame.request?.tool_name === 'Write',
    5000,
    'permission request',
  );
  client.send(userFrame('dialog please'));
  const dialog = await client.waitFor(
    (frame) => frame.type === 'control_request' && frame.request?.subtype === 'request_user_dialog',
    5000,
    'dialog request',
  );

  const sessions = await apiFetch(daemon.webUrl, '/api/sessions');
  assert.equal(sessions.status, 200);
  assert.equal(sessions.data.sessions.length, 1);
  const sessionId = sessions.data.sessions[0].id;
  assert.equal(sessions.data.sessions[0].pendingCount, 2);

  const detail = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.data.pending.length, 1);
  const prompt = detail.data.pending[0];
  assert.equal(prompt.request_id, permission.request_id);
  assert.equal(prompt.type, 'control_request');
  assert.equal(prompt.subtype, 'can_use_tool');
  assert.equal(prompt.kind, 'permission');
  assert.equal(prompt.answerable_in_web, true);
  assert.equal(prompt.tool_name, 'Write');
  assert.equal(prompt.display_name, 'Write');
  assert.equal(prompt.questions, null);
  assert.equal(typeof prompt.created_at, 'string');
  assert.ok(!Number.isNaN(Date.parse(prompt.created_at)));

  const nonAnswerable = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}/respond`, {
    method: 'POST',
    body: { request_id: dialog.request_id, decision: 'allow' },
  });
  assert.equal(nonAnswerable.status, 400);
  assert.equal(nonAnswerable.data.error, 'prompt is not answerable from web');

  client.endInput();
  await client.exitPromise;
});

test('web respond validation and conflict mapping', async (t) => {
  const daemon = await startDaemonWithWeb(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  const client = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => client.kill());
  await initializeClient(client, 'init-1');
  await enableBgs(client);

  client.send(userFrame('perm please'));
  const permission = await client.waitFor(
    (frame) => frame.type === 'control_request' && frame.request?.subtype === 'can_use_tool' && frame.request?.tool_name === 'Write',
    5000,
    'permission request',
  );
  const sessionId = (await apiFetch(daemon.webUrl, '/api/sessions')).data.sessions[0].id;

  const maybe = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}/respond`, {
    method: 'POST',
    body: { request_id: permission.request_id, decision: 'maybe' },
  });
  assert.equal(maybe.status, 400);
  const missingDecision = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}/respond`, {
    method: 'POST',
    body: { request_id: permission.request_id },
  });
  assert.equal(missingDecision.status, 400);

  const allowed = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}/respond`, {
    method: 'POST',
    body: { request_id: permission.request_id, decision: 'allow' },
  });
  assert.equal(allowed.status, 200);
  await client.waitFor((frame) => frame.type === 'result' && frame.result === 'perm:allow', 5000, 'permission result');
  const permissionRecord = readState(stateFile).find((item) => item.event === 'control_response' && item.requestId === permission.request_id);
  assert.deepEqual(permissionRecord.payload.updatedInput, permission.request.input);
  assert.equal(permissionRecord.payload.toolUseID, permission.request.tool_use_id);

  const duplicate = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}/respond`, {
    method: 'POST',
    body: { request_id: permission.request_id, decision: 'deny' },
  });
  assert.equal(duplicate.status, 409);

  client.send(userFrame('question please'));
  const question = await client.waitFor(
    (frame) => frame.type === 'control_request' && frame.request?.tool_name === 'AskUserQuestion',
    5000,
    'question request',
  );
  const unknownKey = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}/respond`, {
    method: 'POST',
    body: { request_id: question.request_id, answers: { Nope: 'Blue' } },
  });
  assert.equal(unknownKey.status, 400);
  const emptyAnswers = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}/respond`, {
    method: 'POST',
    body: { request_id: question.request_id, answers: {} },
  });
  assert.equal(emptyAnswers.status, 400);
  assert.equal(readState(stateFile).filter((item) => item.event === 'control_response' && item.requestId === question.request_id).length, 0);

  const answered = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}/respond`, {
    method: 'POST',
    body: { request_id: question.request_id, answers: { 'Which?': 'Blue' } },
  });
  assert.equal(answered.status, 200);
  await client.waitFor((frame) => frame.type === 'result' && frame.result === 'answers:{"Which?":"Blue"}', 5000, 'question result');

  client.endInput();
  await client.exitPromise;
});

test('web respond returns 409 after a prompt is canceled', async (t) => {
  const daemon = await startDaemonWithWeb(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  const client = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => client.kill());
  await initializeClient(client, 'init-1');
  await enableBgs(client);

  client.send(userFrame('cancelreq please'));
  const request = await client.waitFor(
    (frame) => frame.type === 'control_request' && frame.request?.subtype === 'can_use_tool' && frame.request?.tool_name === 'Write',
    5000,
    'cancel request',
  );
  await client.waitFor((frame) => frame.type === 'control_cancel_request' && frame.request_id === request.request_id, 5000, 'cancel frame');
  const sessionId = (await apiFetch(daemon.webUrl, '/api/sessions')).data.sessions[0].id;
  const detail = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}`);
  assert.equal(detail.data.pending.length, 0);

  const responded = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}/respond`, {
    method: 'POST',
    body: { request_id: request.request_id, decision: 'allow' },
  });
  assert.equal(responded.status, 409);
  assert.equal(responded.data.error, 'prompt is no longer pending');

  client.endInput();
  await client.exitPromise;
});

test('hidden sessions are omitted and all direct web routes return 404', async (t) => {
  const daemon = await startDaemonWithWeb(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  const client = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => client.kill());
  await initializeClient(client, 'init-1');

  const list = await protocolRequest(
    daemon.socketPath,
    { type: 'list_sessions', request_id: 'ls-hidden' },
    (message) => message.type === 'session_list' && message.request_id === 'ls-hidden',
    'session_list',
  );
  assert.equal(list.sessions.length, 1);
  assert.equal(list.sessions[0].bgsVisible, false);
  const sessionId = list.sessions[0].id;

  const sessions = await apiFetch(daemon.webUrl, '/api/sessions');
  assert.equal(sessions.status, 200);
  assert.deepEqual(sessions.data.sessions, []);

  const detail = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}`);
  assert.equal(detail.status, 404);
  assert.deepEqual(detail.data, { error: 'session not found' });

  const posted = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}/messages`, {
    method: 'POST',
    body: { text: 'hidden' },
  });
  assert.equal(posted.status, 404);
  assert.deepEqual(posted.data, { error: 'session not found' });

  const responded = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}/respond`, {
    method: 'POST',
    body: { request_id: 'x', decision: 'allow' },
  });
  assert.equal(responded.status, 404);
  assert.deepEqual(responded.data, { error: 'session not found' });
  await delay(80);
  assert.equal(readState(stateFile).filter((item) => item.event === 'user_message' && item.text === 'hidden').length, 0);

  client.send(userFrame('perm please'));
  const request = await client.waitFor(
    (frame) => frame.type === 'control_request' && frame.request?.subtype === 'can_use_tool' && frame.request?.tool_name === 'Write',
    5000,
    'hidden permission request',
  );
  const hiddenDetail = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}`);
  assert.equal(hiddenDetail.status, 404);
  const pendingHidden = await protocolRequest(
    daemon.socketPath,
    { type: 'list_pending', request_id: 'lp-hidden', sessionId },
    (message) => message.type === 'pending_list' && message.request_id === 'lp-hidden',
    'pending_list hidden',
  );
  assert.equal(pendingHidden.pending.length, 1);
  assert.equal(pendingHidden.pending[0].request_id, request.request_id);

  await enableBgs(client);
  const visibleSessions = await apiFetch(daemon.webUrl, '/api/sessions');
  assert.equal(visibleSessions.status, 200);
  assert.equal(visibleSessions.data.sessions.length, 1);
  assert.equal(visibleSessions.data.sessions[0].id, sessionId);
  assert.equal(visibleSessions.data.sessions[0].bgsVisible, true);
  const visibleDetail = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}`);
  assert.equal(visibleDetail.status, 200);
  assert.equal(visibleDetail.data.pending.length, 1);
  assert.equal(visibleDetail.data.pending[0].request_id, request.request_id);
  const historyTexts = visibleDetail.data.history.messages.map((message) => String(message.text ?? ''));
  assert.equal(historyTexts.some((text) => text.includes('bgs:') || text.includes('/bgs')), false);

  await sendBgs(client, '/bgs off');
  const hiddenAgain = await apiFetch(daemon.webUrl, '/api/sessions');
  assert.equal(hiddenAgain.status, 200);
  assert.deepEqual(hiddenAgain.data.sessions, []);
  const detailAgain = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}`);
  assert.equal(detailAgain.status, 404);
  const pendingHiddenAgain = await protocolRequest(
    daemon.socketPath,
    { type: 'list_pending', request_id: 'lp-hidden-2', sessionId },
    (message) => message.type === 'pending_list' && message.request_id === 'lp-hidden-2',
    'pending_list hidden again',
  );
  assert.equal(pendingHiddenAgain.pending.length, 1);

  await sendBgs(client, '/bgs on');
  const detailReenabled = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}`);
  assert.equal(detailReenabled.status, 200);
  assert.equal(detailReenabled.data.pending.length, 1);
  assert.equal(detailReenabled.data.pending[0].request_id, request.request_id);
  const answered = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}/respond`, {
    method: 'POST',
    body: { request_id: request.request_id, decision: 'allow' },
  });
  assert.equal(answered.status, 200);
  await client.waitFor((frame) => frame.type === 'result' && frame.result === 'perm:allow', 5000, 'perm allow result');
  const after = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}`);
  assert.equal(after.status, 200);
  assert.equal(after.data.pending.length, 0);
});

test('POST /api/sessions/:id/hide hides a visible session without touching worker or pending', async (t) => {
  const daemon = await startDaemonWithWeb(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  const client = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => client.kill());
  await initializeClient(client, 'init-1');
  await enableBgs(client);
  await client.waitFor(
    (frame) => frame.type === 'system' && frame.subtype === 'commands_changed',
    5000,
    'commands_changed after init',
  );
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

test('concurrent hide requests return one 200 and one 404', async (t) => {
  const daemon = await startDaemonWithWeb(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  const client = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => client.kill());
  await initializeClient(client, 'init-1');
  await enableBgs(client);
  const sessionId = (await apiFetch(daemon.webUrl, '/api/sessions')).data.sessions[0].id;

  let slowReq;
  const slow = new Promise((resolve, reject) => {
    const url = new URL(daemon.webUrl);
    slowReq = http.request(
      { hostname: url.hostname, port: url.port, path: `/api/sessions/${sessionId}/hide`, method: 'POST', headers: { 'Content-Type': 'application/json' } },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
      },
    );
    slowReq.on('error', reject);
    slowReq.write('{');
  });
  await delay(30);

  const fast = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}/hide`, { method: 'POST', body: {} });
  assert.equal(fast.status, 200);

  slowReq.end('}');
  const slowResult = await slow;
  assert.equal(slowResult.status, 404);
  assert.deepEqual(slowResult.data, { error: 'session not found' });
});

test('web-origin message text resembling /bgs is forwarded as a normal message', async (t) => {
  const daemon = await startDaemonWithWeb(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  const client = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => client.kill());
  await initializeClient(client, 'init-1');
  await enableBgs(client);

  const sessions = await apiFetch(daemon.webUrl, '/api/sessions');
  assert.equal(sessions.status, 200);
  const sessionId = sessions.data.sessions[0].id;
  const start = client.frames.length;
  const bgsResultsBefore = client.frames.filter((frame) => frame.type === 'result' && frame.local_command === 'bgs').length;

  const posted = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}/messages`, {
    method: 'POST',
    body: { text: '/bgs off' },
  });
  assert.equal(posted.status, 202);
  await waitFor(
    () => readState(stateFile).some((item) => item.event === 'user_message' && item.text === '/bgs off'),
    5000,
    'worker received web /bgs text',
  );
  await client.waitFor(
    (frame) => frame.type === 'result' && frame.result === 'echo:/bgs off',
    5000,
    'worker echo result',
  );
  assert.equal(
    client.frames.filter((frame) => frame.type === 'result' && frame.local_command === 'bgs').length,
    bgsResultsBefore,
  );
  assert.equal(
    client.frames.slice(start).some((frame) => frame.type === 'command_lifecycle'
      || frame.local_command === 'bgs'
      || frame.local_command_run?.command === 'bgs'),
    false,
  );
  const afterList = await apiFetch(daemon.webUrl, '/api/sessions');
  assert.equal(afterList.status, 200);
  assert.equal(afterList.data.sessions.length, 1);
  assert.equal(afterList.data.sessions[0].bgsVisible, true);
  const detail = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}`);
  assert.equal(detail.status, 200);
});

test('history API paginates, bounds, and validates query parameters', async (t) => {
  const daemon = await startDaemonWithWeb(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  const client = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => client.kill());
  await initializeClient(client, 'init-1');
  await enableBgs(client);
  const sessions = await apiFetch(daemon.webUrl, '/api/sessions');
  const sessionId = sessions.data.sessions[0].id;

  for (let i = 0; i < 30; i += 1) {
    const posted = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      body: { text: `msg-${i}` },
    });
    assert.equal(posted.status, 202);
  }
  await client.waitFor(
    (frame) => frame.type === 'result' && frame.result === 'echo:msg-29',
    10000,
    'last echo result',
  );

  const first = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}`);
  assert.equal(first.status, 200);
  assert.equal(first.data.history.messages.length, 50);
  assert.equal(first.data.history.hasMore, true);
  assert.equal(typeof first.data.history.nextCursor, 'string');
  const firstIds = first.data.history.messages.map((message) => message.id);
  assert.equal(new Set(firstIds).size, firstIds.length);
  const firstSeqs = firstIds.map((id) => Number(id.split(':')[1]));
  assert.deepEqual(firstSeqs, [...firstSeqs].sort((a, b) => a - b));

  const second = await apiFetch(
    daemon.webUrl,
    `/api/sessions/${sessionId}?history_before=${encodeURIComponent(first.data.history.nextCursor)}&history_limit=50`,
  );
  assert.equal(second.status, 200);
  assert.equal(second.data.history.messages.length, 10);
  assert.equal(second.data.history.hasMore, false);
  assert.equal(second.data.history.nextCursor, null);
  const firstSet = new Set(firstIds);
  assert.equal(second.data.history.messages.some((message) => firstSet.has(message.id)), false);

  const maxLimit = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}?history_limit=200`);
  assert.equal(maxLimit.status, 200);

  for (const bad of ['0', '201', 'abc']) {
    const invalid = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}?history_limit=${bad}`);
    assert.equal(invalid.status, 400);
    assert.deepEqual(invalid.data, { error: 'history_limit must be an integer between 1 and 200' });
  }

  const badCursor = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}?history_before=bogus`);
  assert.equal(badCursor.status, 400);
  assert.deepEqual(badCursor.data, { error: 'invalid history cursor' });

  const emptyCursor = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}?history_before=`);
  assert.equal(emptyCursor.status, 400);
  assert.deepEqual(emptyCursor.data, { error: 'invalid history cursor' });
});

test('malformed Host and session id encodings are rejected cleanly', async (t) => {
  const daemon = await startDaemonWithWeb(t);
  const badHost = await rawRequest(daemon.webUrl, {
    pathname: '/api/sessions',
    headers: { Host: 'bad host' },
  });
  assert.equal(badHost.status, 403);
  assert.deepEqual(badHost.data, { error: 'forbidden host' });

  const badEncoding = await rawRequest(daemon.webUrl, {
    pathname: '/api/sessions/%E0%A4%A',
  });
  assert.equal(badEncoding.status, 404);
  assert.deepEqual(badEncoding.data, { error: 'session not found' });
});

test('web UI response sets strict CSP and security headers', async (t) => {
  const daemon = await startDaemonWithWeb(t);
  const page = await fetch(`${daemon.webUrl}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy') || '', /default-src 'none'/);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
});

test('web message returns 409 when the session worker is not running', async (t) => {
  const daemon = await startDaemonWithWeb(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  const client = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => client.kill());
  await initializeClient(client, 'init-1');
  await enableBgs(client);
  const sessions = await apiFetch(daemon.webUrl, '/api/sessions');
  const sessionId = sessions.data.sessions[0].id;

  const workerStart = readState(stateFile).find((item) => item.event === 'start');
  process.kill(workerStart.pid, 'SIGKILL');
  await waitFor(async () => {
    const list = await apiFetch(daemon.webUrl, '/api/sessions');
    return list.status === 200 && list.data.sessions[0] && list.data.sessions[0].alive === false;
  }, 5000, 'worker not alive');

  const posted = await apiFetch(daemon.webUrl, `/api/sessions/${sessionId}/messages`, {
    method: 'POST',
    body: { text: 'dead worker' },
  });
  assert.equal(posted.status, 409);
  assert.deepEqual(posted.data, { error: 'session worker is not running' });
});

test('web history API truncates large messages from the transcript', async (t) => {
  const home = makeTempDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const daemon = await startDaemonWithWeb(t, { env: { HOME: home } });
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  const client = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => client.kill());
  await initializeClient(client, 'init-1');
  await enableBgs(client);
  const sessions = await apiFetch(daemon.webUrl, '/api/sessions');
  const session = sessions.data.sessions[0];
  const encodedCwd = session.cwd.replace(/[^A-Za-z0-9-]/g, '-');
  const transcriptDir = path.join(home, '.claude', 'projects', encodedCwd);
  fs.mkdirSync(transcriptDir, { recursive: true });
  const line = JSON.stringify({
    type: 'user',
    timestamp: '2026-12-29T00:00:00.000Z',
    message: { role: 'user', content: [{ type: 'text', text: 'a'.repeat(5000) }] },
  });
  fs.writeFileSync(path.join(transcriptDir, `${session.providerSessionId}.jsonl`), `${line}\n`);

  const detail = await apiFetch(daemon.webUrl, `/api/sessions/${session.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.data.history.source, 'transcript');
  const message = detail.data.history.messages.find((item) => item.role === 'user');
  assert.equal(message.text.length, 4000);
  assert.equal(message.truncated, true);

  client.endInput();
  await client.exitPromise;
});
