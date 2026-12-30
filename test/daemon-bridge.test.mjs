import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Daemon } from '../src/daemon/daemon.mjs';
import { Session } from '../src/daemon/session.mjs';
import { BGS_COMMAND_DESCRIPTOR } from '../src/shared/bgs.mjs';
import { RESUME_ACROSS_CWD } from '../src/shared/env.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const daemonMainPath = path.join(repoRoot, 'src', 'daemon', 'main.mjs');
const wrapperPath = path.join(repoRoot, 'bin', 'csb-wrapper.sh');
const fakeWorkerPath = path.join(__dirname, 'fixtures', 'fake-worker-cli.mjs');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'csb-daemon-test-'));
}

function tryConnect(socketPath) {
  return new Promise((resolve) => {
    const socket = net.connect(socketPath);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

async function waitFor(predicate, timeoutMs = 5000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await delay(25);
  }
  throw new Error(`timeout waiting for ${label}`);
}

async function startDaemon(t, extraEnv = {}) {
  const dir = makeTempDir();
  const socketPath = path.join(dir, 'daemon.sock');
  const logPath = path.join(dir, 'daemon.log');
  const proc = spawn(process.execPath, [daemonMainPath, '--socket', socketPath, '--log', logPath, '--no-web'], {
    env: { ...process.env, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let spawnError = '';
  proc.stderr.on('data', (chunk) => { spawnError += chunk.toString('utf8'); });
  proc.on('error', (err) => { spawnError += err.message; });

  t.after(async () => {
    if (proc.exitCode === null) {
      proc.kill('SIGTERM');
      const exited = await Promise.race([
        new Promise((resolve) => proc.once('exit', () => resolve(true))),
        delay(2500).then(() => false),
      ]);
      if (!exited) proc.kill('SIGKILL');
    }
  });

  await waitFor(async () => {
    if (proc.exitCode !== null) throw new Error(`daemon exited early: ${spawnError}`);
    return fs.existsSync(socketPath) && await tryConnect(socketPath);
  }, 5000, `daemon socket ${socketPath}`);

  const readLog = () => {
    try { return fs.readFileSync(logPath, 'utf8'); } catch { return ''; }
  };
  return { dir, socketPath, logPath, proc, readLog };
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

class TestClient {
  constructor({ socketPath, stateFile, args, realBinary = fakeWorkerPath, env = {}, autostart = false, stateDir, unsetEnv = [], cwd }) {
    this.frames = [];
    this.stderr = '';
    this.waiters = [];
    this.closed = false;
    this.exitPromise = new Promise((resolve) => {
      this.exitResolve = resolve;
    });
    const childEnv = {
      ...process.env,
      CSB_SOCKET: socketPath,
      CSB_DAEMON_AUTOSTART: autostart ? '1' : '0',
      ...(stateDir ? { CSB_STATE_DIR: stateDir } : {}),
      CSB_DIRENV_LOAD: path.join('/nonexistent', 'csb-direnv-load.sh'),
      CSB_NODE: process.execPath,
      FAKE_STATE_FILE: stateFile,
      ...env,
    };
    for (const key of unsetEnv) delete childEnv[key];
    this.proc = spawn('/bin/bash', [wrapperPath, realBinary, ...args], {
      ...(cwd ? { cwd } : {}),
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdoutBuffer = '';
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk;
      let newlineIndex;
      while ((newlineIndex = stdoutBuffer.indexOf('\n')) >= 0) {
        const line = stdoutBuffer.slice(0, newlineIndex);
        stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
        if (!line.trim()) continue;
        let frame;
        try { frame = JSON.parse(line); } catch { continue; }
        this.frames.push(frame);
        this.notifyWaiters();
      }
    });
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (chunk) => { this.stderr += chunk; });
    this.proc.on('close', (code, signal) => {
      this.closed = true;
      this.exitResolve({ code, signal });
      this.notifyWaiters();
    });
  }

  notifyWaiters() {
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
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        const tail = this.frames.slice(-8).map((frame) => JSON.stringify(frame).slice(0, 200)).join('\n');
        reject(new Error(`timeout waiting for ${label}\nframes:\n${tail}\nstderr:\n${this.stderr}`));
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

  waitExit(timeoutMs = 5000) {
    return Promise.race([
      this.exitPromise,
      delay(timeoutMs).then(() => { throw new Error(`client exit timeout; stderr: ${this.stderr}`); }),
    ]);
  }

  kill() {
    try { this.proc.kill('SIGTERM'); } catch { /* ignore */ }
  }
}

class ProtocolClient {
  constructor(socketPath) {
    this.messages = [];
    this.buffer = '';
    this.waiters = [];
    this.closed = false;
    this.socket = net.connect(socketPath);
    this.socket.setEncoding('utf8');
    this.socket.on('data', (chunk) => {
      this.buffer += chunk;
      let newlineIndex;
      while ((newlineIndex = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, newlineIndex);
        this.buffer = this.buffer.slice(newlineIndex + 1);
        if (!line.trim()) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        this.messages.push(message);
        this.notifyWaiters();
      }
    });
    this.socket.on('close', () => {
      this.closed = true;
      this.notifyWaiters();
    });
    this.socket.on('error', () => {});
  }

  notifyWaiters() {
    for (const waiter of [...this.waiters]) {
      const found = this.messages.find((message) => waiter.predicate(message));
      if (found !== undefined) {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        clearTimeout(waiter.timer);
        waiter.resolve(found);
      }
    }
  }

  waitFor(predicate, timeoutMs = 5000, label = 'message') {
    const existing = this.messages.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        const tail = this.messages.slice(-8).map((message) => JSON.stringify(message).slice(0, 200)).join('\n');
        reject(new Error(`timeout waiting for ${label}\nmessages:\n${tail}`));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  send(message) {
    this.socket.write(`${typeof message === 'string' ? message : JSON.stringify(message)}\n`);
  }

  close() {
    try { this.socket.end(); } catch { /* ignore */ }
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

function userFrameWithUuid(text, uuid) {
  return { ...userFrame(text), uuid };
}

let sessionInfoRequestCounter = 0;
async function getSessionInfo(daemon, providerSessionId) {
  const raw = new ProtocolClient(daemon.socketPath);
  try {
    const requestId = `si-helper-${++sessionInfoRequestCounter}`;
    raw.send({ type: 'session_info', request_id: requestId, providerSessionId });
    const message = await raw.waitFor(
      (entry) => entry.type === 'session_info' && entry.request_id === requestId,
      5000,
      'session_info helper',
    );
    return message.session;
  } finally {
    raw.close();
  }
}

const isCommandsChanged = (frame) => frame.type === 'system' && frame.subtype === 'commands_changed';

async function waitForCommandsChanged(client, minCount = 1) {
  await waitFor(
    () => client.frames.filter(isCommandsChanged).length >= minCount,
    5000,
    `commands_changed x${minCount}`,
  );
}

async function sendBgsAndWait(client, text, uuid) {
  const before = client.frames.length;
  client.send(userFrameWithUuid(text, uuid));
  await waitFor(
    () => client.frames.slice(before).some(
      (frame) => frame.type === 'result' && frame.local_command === 'bgs' && frame.user_message_uuid === uuid,
    ),
    5000,
    `bgs feedback ${uuid}`,
  );
  return client.frames.slice(before);
}

function assertBgsSequence(seq, { uuid, sessionId, feedback, args, text, message }) {
  assert.equal(seq.length, 6);
  assert.deepEqual(seq.map((frame) => [frame.type, frame.state ?? null]), [
    ['command_lifecycle', 'queued'],
    ['command_lifecycle', 'started'],
    ['user', null],
    ['assistant', null],
    ['result', null],
    ['command_lifecycle', 'completed'],
  ]);
  for (const frame of seq) assert.equal(frame.session_id, sessionId);
  for (const index of [0, 1, 5]) {
    assert.equal(seq[index].command_uuid, uuid);
    assert.equal(typeof seq[index].uuid, 'string');
  }
  assert.equal(seq[2].uuid, uuid);
  assert.equal(seq[2].isReplay, true);
  if (message !== undefined) assert.deepEqual(seq[2].message, message);
  else if (typeof seq[2].message.content === 'string') assert.equal(seq[2].message.content, text);
  else assert.equal(seq[2].message.content[0].text, text);
  assert.equal(seq[3].message.model, '<synthetic>');
  assert.deepEqual(seq[3].local_command_run, { command: 'bgs', args });
  assert.equal(seq[3].local_command_source, `<local-command-stdout>${feedback}</local-command-stdout>`);
  assert.equal(seq[3].message.content[0].text, feedback);
  assert.equal(seq[4].num_turns, 0);
  assert.equal(seq[4].local_command, 'bgs');
  assert.equal(seq[4].user_message_uuid, uuid);
  assert.deepEqual(seq[4].user_message_uuids, [uuid]);
  assert.equal(seq[4].result, feedback);
}

function initFrame(requestId) {
  return {
    type: 'control_request',
    request_id: requestId,
    request: {
      subtype: 'initialize',
      hooks: {},
      sdkMcpServers: [],
      supportedDialogKinds: [],
      agentSdkVersion: '0.3.358',
    },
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
  return response;
}

function isResult(frame, expectedText) {
  return frame.type === 'result' && (expectedText === undefined || frame.result === expectedText);
}

test('new session streams, survives disconnect, and reattaches to the same worker', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c1 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => c1.kill());
  await initializeClient(c1, 'init-1');

  c1.send(userFrame('say hello'));
  const initEvt = await c1.waitFor((frame) => frame.type === 'system' && frame.subtype === 'init', 5000, 'system init');
  assert.ok(initEvt.session_id);
  const sessionId = initEvt.session_id;
  await c1.waitFor((frame) => isResult(frame, 'echo:say hello'), 5000, 'initial result');

  c1.send(userFrame('pid'));
  const pidResult1 = await c1.waitFor((frame) => frame.type === 'result' && String(frame.result).startsWith('pid='), 5000, 'pid result 1');
  const pid1 = pidResult1.result.match(/pid=(\d+)/)[1];
  assert.match(pidResult1.result, /count=2/);

  c1.endInput();
  const exit1 = await c1.waitExit();
  assert.equal(exit1.code, 0);
  await delay(150);

  const c2 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--resume', sessionId] });
  t.after(() => c2.kill());
  await initializeClient(c2, 'init-2');
  c2.send(userFrame('pid'));
  const pidResult2 = await c2.waitFor((frame) => frame.type === 'result' && String(frame.result).startsWith('pid='), 5000, 'pid result 2');
  assert.equal(pidResult2.result.match(/pid=(\d+)/)[1], pid1);
  assert.match(pidResult2.result, /count=3/);
  c2.endInput();
  await c2.waitExit();

  const state = readState(stateFile);
  const starts = state.filter((item) => item.event === 'start');
  assert.equal(starts.length, 1, 'reattach must not spawn a second worker');
  const log = daemon.readLog();
  assert.equal((log.match(/worker_start /g) || []).length, 1);
  assert.match(log, /reason=reattach/);
  assert.doesNotMatch(log, /session_held_by_background/);
});

test('in-flight turn completes while no client is attached', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c1 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => c1.kill());
  await initializeClient(c1, 'init-1');
  c1.send(userFrame('slow work'));
  await c1.waitFor((frame) => frame.type === 'system' && frame.subtype === 'init', 5000, 'system init');
  const sessionId = c1.frames.find((frame) => frame.type === 'system' && frame.subtype === 'init').session_id;
  await c1.waitFor((frame) => frame.type === 'assistant' && frame.message?.content?.[0]?.text === 'slow-start', 5000, 'slow-start');

  c1.endInput();
  await c1.waitExit();
  assert.ok(!readState(stateFile).some((item) => item.event === 'result' && item.text === 'slow-done'));

  await waitFor(() => readState(stateFile).some((item) => item.event === 'result' && item.text === 'slow-done'), 3000, 'slow-done result');

  const c2 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--resume', sessionId] });
  t.after(() => c2.kill());
  await initializeClient(c2, 'init-2');
  c2.send(userFrame('pid'));
  const pidResult = await c2.waitFor((frame) => frame.type === 'result' && String(frame.result).startsWith('pid='), 5000, 'pid result');
  const starts = readState(stateFile).filter((item) => item.event === 'start');
  assert.equal(starts.length, 1);
  assert.equal(pidResult.result.match(/pid=(\d+)/)[1], String(starts[0].pid));
  c2.endInput();
  await c2.waitExit();
});

test('first valid control response wins and resolution is broadcast to all clients', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c1 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => c1.kill());
  await initializeClient(c1, 'init-1');
  c1.send(userFrame('perm please'));

  const initEvt = await c1.waitFor((frame) => frame.type === 'system' && frame.subtype === 'init', 5000, 'system init');
  const sessionId = initEvt.session_id;
  const controlRequest = await c1.waitFor(
    (frame) => frame.type === 'control_request' && frame.request?.subtype === 'can_use_tool' && frame.request?.tool_name === 'Write',
    5000,
    'permission control request',
  );
  const requestId = controlRequest.request_id;

  const c2 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--resume', sessionId] });
  t.after(() => c2.kill());
  await initializeClient(c2, 'init-2');
  await c2.waitFor((frame) => frame.type === 'control_request' && frame.request_id === requestId, 5000, 'replayed pending request');

  // Invalid response must be ignored and not forwarded to the worker.
  c1.send({
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: requestId,
      response: { behavior: 'bogus' },
    },
  });
  await delay(100);
  assert.equal(readState(stateFile).filter((item) => item.event === 'control_response' && item.requestId === requestId).length, 0);

  const allowResponse = {
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: requestId,
      response: {
        behavior: 'allow',
        updatedInput: controlRequest.request.input,
        toolUseID: controlRequest.request.tool_use_id,
      },
    },
  };
  c1.send(allowResponse);
  await c1.waitFor(
    (frame) => frame.type === 'control_response' && frame.response?.request_id === requestId && frame.response?.response?.behavior === 'allow',
    5000,
    'resolution echo on c1',
  );
  await c2.waitFor(
    (frame) => frame.type === 'control_response' && frame.response?.request_id === requestId && frame.response?.response?.behavior === 'allow',
    5000,
    'resolution echo on c2',
  );

  // Late response from the second client must be dropped.
  c2.send({
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: requestId,
      response: {
        behavior: 'deny',
        message: 'too late',
      },
    },
  });
  await delay(100);

  const received = readState(stateFile).filter((item) => item.event === 'control_response' && item.requestId === requestId);
  assert.equal(received.length, 1);
  assert.equal(received[0].behavior, 'allow');

  await c1.waitFor((frame) => isResult(frame, 'perm:allow'), 5000, 'c1 final result');
  await c2.waitFor((frame) => isResult(frame, 'perm:allow'), 5000, 'c2 final result');

  const log = daemon.readLog();
  assert.match(log, /control_response_invalid/);
  assert.match(log, /control_response_ignored/);

  c1.endInput();
  c2.endInput();
  await Promise.all([c1.waitExit(), c2.waitExit()]);
});

test('AskUserQuestion and request_user_dialog answers are forwarded to the worker', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c1 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => c1.kill());
  await initializeClient(c1, 'init-1');

  c1.send(userFrame('question please'));
  const questionRequest = await c1.waitFor(
    (frame) => frame.type === 'control_request' && frame.request?.subtype === 'can_use_tool' && frame.request?.tool_name === 'AskUserQuestion',
    5000,
    'AskUserQuestion request',
  );
  const questions = questionRequest.request.input.questions;
  c1.send({
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: questionRequest.request_id,
      response: {
        behavior: 'allow',
        updatedInput: { ...questionRequest.request.input, answers: { 'Which?': 'Blue' } },
        toolUseID: questionRequest.request.tool_use_id,
      },
    },
  });
  await c1.waitFor((frame) => isResult(frame, 'answers:{"Which?":"Blue"}'), 5000, 'AskUserQuestion result');
  assert.equal(questions.length, 1);

  c1.send(userFrame('dialog please'));
  const dialogRequest = await c1.waitFor(
    (frame) => frame.type === 'control_request' && frame.request?.subtype === 'request_user_dialog',
    5000,
    'request_user_dialog request',
  );
  c1.send({
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: dialogRequest.request_id,
      response: { accepted: true },
    },
  });
  await c1.waitFor((frame) => isResult(frame, 'dialog:{"accepted":true}'), 5000, 'dialog result');

  c1.endInput();
  await c1.waitExit();
});

test('two independent sessions use separate workers', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c1 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  const c2 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => { c1.kill(); c2.kill(); });
  await Promise.all([initializeClient(c1, 'init-1'), initializeClient(c2, 'init-2')]);

  c1.send(userFrame('pid'));
  c2.send(userFrame('pid'));
  const [r1, r2] = await Promise.all([
    c1.waitFor((frame) => frame.type === 'result' && String(frame.result).startsWith('pid='), 5000, 'c1 pid'),
    c2.waitFor((frame) => frame.type === 'result' && String(frame.result).startsWith('pid='), 5000, 'c2 pid'),
  ]);
  const pid1 = r1.result.match(/pid=(\d+)/)[1];
  const pid2 = r2.result.match(/pid=(\d+)/)[1];
  assert.notEqual(pid1, pid2);
  assert.equal(readState(stateFile).filter((item) => item.event === 'start').length, 2);

  c1.endInput();
  c2.endInput();
  await Promise.all([c1.waitExit(), c2.waitExit()]);
});

test('resume after worker death starts a replacement worker with --resume', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c1 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => c1.kill());
  await initializeClient(c1, 'init-1');
  c1.send(userFrame('pid'));
  const initEvt = await c1.waitFor((frame) => frame.type === 'system' && frame.subtype === 'init', 5000, 'system init');
  const sessionId = initEvt.session_id;
  const first = await c1.waitFor((frame) => frame.type === 'result' && String(frame.result).startsWith('pid='), 5000, 'first pid');
  const firstPid = Number(first.result.match(/pid=(\d+)/)[1]);
  c1.endInput();
  await c1.waitExit();

  process.kill(firstPid, 'SIGKILL');
  await waitFor(() => daemon.readLog().includes('worker_exit'), 3000, 'worker exit');

  const c2 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--resume', sessionId] });
  t.after(() => c2.kill());
  await initializeClient(c2, 'init-2');
  c2.send(userFrame('pid'));
  const second = await c2.waitFor((frame) => frame.type === 'result' && String(frame.result).startsWith('pid='), 5000, 'second pid');
  const secondPid = Number(second.result.match(/pid=(\d+)/)[1]);
  assert.notEqual(secondPid, firstPid);
  const state = readState(stateFile);
  const starts = state.filter((item) => item.event === 'start');
  assert.equal(starts.length, 2);
  assert.ok(starts[1].args.includes('--resume'));
  assert.ok(starts[1].args.includes(sessionId));
  assert.match(daemon.readLog(), /reason=revive/);
  c2.endInput();
  await c2.waitExit();
});

test('blank session reattaches by provider id from initialize response', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c1 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => c1.kill());
  const initResponse = await initializeClient(c1, 'init-1');
  const providerId = initResponse.response?.response?.session_state?.session_id;
  assert.ok(typeof providerId === 'string' && providerId.length > 0, 'init response must carry provider session id');

  c1.endInput();
  await c1.waitExit();
  await delay(100);

  const c2 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--resume', providerId] });
  t.after(() => c2.kill());
  await initializeClient(c2, 'init-2');
  c2.send(userFrame('pid'));
  const result = await c2.waitFor(
    (frame) => frame.type === 'result' && String(frame.result).startsWith('pid='),
    5000,
    'pid result',
  );
  const starts = readState(stateFile).filter((item) => item.event === 'start');
  assert.equal(starts.length, 1);
  assert.equal(result.result.match(/pid=(\d+)/)[1], String(starts[0].pid));
  assert.match(daemon.readLog(), /reason=reattach/);
  c2.endInput();
  await c2.waitExit();
});

test('daemon exposes canonical session metadata and queries', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const raw = new ProtocolClient(daemon.socketPath);
  t.after(() => raw.close());
  raw.send({ type: 'list_sessions', request_id: 'ls-0' });
  const emptyList = await raw.waitFor((message) => message.type === 'session_list' && message.request_id === 'ls-0', 5000, 'empty session_list');
  assert.deepEqual(emptyList.sessions, []);

  const c1 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => c1.kill());
  const initResponse = await initializeClient(c1, 'init-1');
  const providerId = initResponse.response.response.session_state.session_id;

  raw.send({ type: 'list_sessions', request_id: 'ls-1' });
  const list = await raw.waitFor((message) => message.type === 'session_list' && message.request_id === 'ls-1', 5000, 'session_list');
  assert.equal(list.sessions.length, 1);
  const session = list.sessions[0];
  assert.deepEqual(Object.keys(session).sort(), [
    'alive',
    'attachedClients',
    'bgsVisible',
    'createdAt',
    'cwd',
    'id',
    'initialized',
    'pendingRequests',
    'pid',
    'providerSessionId',
    'updatedAt',
    'workerExit',
  ]);
  assert.equal(session.providerSessionId, providerId);
  assert.equal(session.alive, true);
  assert.equal(session.initialized, true);
  assert.equal(session.attachedClients, 1);
  assert.equal(session.pendingRequests, 0);
  assert.equal(session.bgsVisible, false);
  assert.equal(session.workerExit, null);
  assert.equal(typeof session.createdAt, 'number');
  assert.equal(typeof session.updatedAt, 'number');
  assert.equal(typeof session.id, 'string');
  assert.equal(typeof session.pid, 'number');

  raw.send({ type: 'session_info', request_id: 'si-provider', providerSessionId: providerId });
  const byProvider = await raw.waitFor((message) => message.type === 'session_info' && message.request_id === 'si-provider', 5000, 'session_info by provider id');
  assert.deepEqual(byProvider.session, session);

  raw.send({ type: 'session_info', request_id: 'si-id', sessionId: session.id });
  const byId = await raw.waitFor((message) => message.type === 'session_info' && message.request_id === 'si-id', 5000, 'session_info by daemon id');
  assert.deepEqual(byId.session, session);

  raw.send({ type: 'session_info', request_id: 'si-missing', sessionId: 'unknown-session' });
  const missing = await raw.waitFor((message) => message.type === 'error' && message.request_id === 'si-missing', 5000, 'unknown session error');
  assert.match(missing.message, /not found|unknown/i);

  raw.send({
    type: 'attach',
    protocol: 1,
    realBinary: fakeWorkerPath,
    args: ['--setting-sources=local'],
    cwd: repoRoot,
    env: {},
  });
  const mismatch = await raw.waitFor((message) => message.type === 'error' && /protocol/i.test(message.message || ''), 5000, 'protocol mismatch error');
  assert.match(mismatch.message, /protocol/);

  raw.send({
    type: 'attach',
    protocol: 2,
    realBinary: fakeWorkerPath,
    args: ['--resume', providerId],
    cwd: repoRoot,
    env: {},
  });
  const attachOk = await raw.waitFor((message) => message.type === 'attach_ok', 5000, 'attach_ok');
  assert.equal(attachOk.session.providerSessionId, providerId);
  assert.deepEqual(Object.keys(attachOk.session).sort(), Object.keys(session).sort());
  raw.send({ type: 'detach' });

  c1.endInput();
  await c1.waitExit();
});

test('worker exit clears pending and initialized state and records workerExit', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c1 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => c1.kill());
  const initResponse = await initializeClient(c1, 'init-1');
  const providerId = initResponse.response.response.session_state.session_id;
  c1.send(userFrame('perm please'));
  const controlRequest = await c1.waitFor(
    (frame) => frame.type === 'control_request' && frame.request?.subtype === 'can_use_tool' && frame.request?.tool_name === 'Write',
    5000,
    'permission control request',
  );

  const raw = new ProtocolClient(daemon.socketPath);
  t.after(() => raw.close());
  raw.send({ type: 'session_info', request_id: 'si-1', providerSessionId: providerId });
  const before = await raw.waitFor((message) => message.type === 'session_info' && message.request_id === 'si-1', 5000, 'session_info before');
  assert.equal(before.session.pendingRequests, 1);
  assert.equal(before.session.initialized, true);

  raw.send({
    type: 'attach',
    protocol: 2,
    realBinary: fakeWorkerPath,
    args: ['--resume', providerId],
    cwd: repoRoot,
    env: { ...process.env, FAKE_STATE_FILE: stateFile, PATH: process.env.PATH, DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1' },
  });
  await raw.waitFor((message) => message.type === 'attach_ok', 5000, 'raw attach_ok');

  const pid = readState(stateFile).filter((item) => item.event === 'start')[0].pid;
  process.kill(pid, 'SIGKILL');
  await c1.waitExit();
  const resolved = await raw.waitFor(
    (message) => message.type === 'pending_resolved' && message.requestId === controlRequest.request_id,
    5000,
    'pending_resolved on worker exit',
  );
  assert.equal(resolved.outcome, 'worker_exit');
  assert.equal(resolved.resolvedBy, 'worker_exit');
  await raw.waitFor((message) => message.type === 'worker_exit', 5000, 'worker_exit message');
  const resolvedIndex = raw.messages.findIndex((message) => message.type === 'pending_resolved' && message.requestId === controlRequest.request_id);
  const exitIndex = raw.messages.findIndex((message) => message.type === 'worker_exit');
  assert.ok(resolvedIndex >= 0 && resolvedIndex < exitIndex, 'pending_resolved must precede worker_exit');

  raw.send({ type: 'session_info', request_id: 'si-2', providerSessionId: providerId });
  const after = await raw.waitFor((message) => message.type === 'session_info' && message.request_id === 'si-2', 5000, 'session_info after');
  assert.equal(after.session.alive, false);
  assert.equal(after.session.initialized, false);
  assert.equal(after.session.pendingRequests, 0);
  assert.equal(after.session.workerExit.signal, 'SIGKILL');
  assert.equal(after.session.workerExit.code, null);
  assert.equal(typeof after.session.workerExit.at, 'number');
});

test('revive normalizes conversation flags to --resume', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c1 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local', '--continue'] });
  t.after(() => c1.kill());
  const initResponse = await initializeClient(c1, 'init-1');
  const providerId = initResponse.response.response.session_state.session_id;
  c1.send(userFrame('pid'));
  const first = await c1.waitFor((frame) => frame.type === 'result' && String(frame.result).startsWith('pid='), 5000, 'first pid');
  const firstPid = Number(first.result.match(/pid=(\d+)/)[1]);
  c1.endInput();
  await c1.waitExit();

  process.kill(firstPid, 'SIGKILL');
  await waitFor(() => daemon.readLog().includes('worker_exit'), 3000, 'worker exit');

  const c2 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--resume', providerId, '--continue', '--setting-sources=local'] });
  t.after(() => c2.kill());
  await initializeClient(c2, 'init-2');
  c2.send(userFrame('pid'));
  await c2.waitFor((frame) => frame.type === 'result' && String(frame.result).startsWith('pid='), 5000, 'second pid');
  const starts = readState(stateFile).filter((item) => item.event === 'start');
  assert.equal(starts.length, 2);
  const reviveArgs = starts[1].args;
  const resumeIndex = reviveArgs.indexOf('--resume');
  assert.ok(resumeIndex >= 0);
  assert.equal(reviveArgs[resumeIndex + 1], providerId);
  assert.ok(!reviveArgs.includes('--continue'));
  assert.ok(reviveArgs.includes('--setting-sources=local'));
  assert.match(daemon.readLog(), /reason=revive/);
  c2.endInput();
  await c2.waitExit();
});

test('revive uses latest attach env, args, and cwd policy', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  const sessionCwd = fs.mkdtempSync(path.join(daemon.dir, 'session-'));
  const otherCwd = fs.mkdtempSync(path.join(daemon.dir, 'other-'));
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c1 = new TestClient({
    socketPath: daemon.socketPath,
    stateFile,
    args: ['--setting-sources=local'],
    cwd: sessionCwd,
    env: { CSB_TEST_MARKER: 'marker-one' },
  });
  t.after(() => c1.kill());
  const initResponse = await initializeClient(c1, 'init-1');
  const providerId = initResponse.response.response.session_state.session_id;
  c1.send(userFrame('pid'));
  const first = await c1.waitFor((frame) => frame.type === 'result' && String(frame.result).startsWith('pid='), 5000, 'first pid');
  const firstPid = Number(first.result.match(/pid=(\d+)/)[1]);
  c1.endInput();
  await c1.waitExit();

  process.kill(firstPid, 'SIGKILL');
  await waitFor(() => daemon.readLog().includes('worker_exit'), 3000, 'worker exit');

  const c2 = new TestClient({
    socketPath: daemon.socketPath,
    stateFile,
    args: ['--session-id', 'stale-id', '--resume', providerId, '--setting-sources=local'],
    cwd: otherCwd,
    env: { CSB_TEST_MARKER: 'marker-two' },
  });
  t.after(() => c2.kill());
  await initializeClient(c2, 'init-2');
  c2.send(userFrame('pid'));
  await c2.waitFor((frame) => frame.type === 'result' && String(frame.result).startsWith('pid='), 5000, 'second pid');

  const starts = readState(stateFile).filter((item) => item.event === 'start');
  assert.equal(starts.length, 2);
  const second = starts[1];
  const resumeIndex = second.args.indexOf('--resume');
  assert.ok(resumeIndex >= 0);
  assert.equal(second.args[resumeIndex + 1], providerId);
  assert.ok(!second.args.includes('--session-id'));
  assert.ok(!second.args.includes('stale-id'));
  assert.ok(second.args.includes('--setting-sources=local'));
  assert.equal(second.envMarker, 'marker-two');
  if (RESUME_ACROSS_CWD) {
    assert.equal(second.cwd, otherCwd);
    assert.equal(second.envPwd, otherCwd);
  } else {
    assert.equal(second.cwd, sessionCwd);
    assert.equal(second.envPwd, sessionCwd);
    assert.match(daemon.readLog(), /cwd_mismatch/);
  }
  c2.endInput();
  await c2.waitExit();
});

test('dead session without provider id refuses revive', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const raw1 = new ProtocolClient(daemon.socketPath);
  t.after(() => raw1.close());
  raw1.send({
    type: 'attach',
    protocol: 2,
    realBinary: fakeWorkerPath,
    args: ['--setting-sources=local'],
    cwd: repoRoot,
    env: { ...process.env, FAKE_STATE_FILE: stateFile, PATH: process.env.PATH, DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1' },
  });
  const attachOk = await raw1.waitFor((message) => message.type === 'attach_ok', 5000, 'attach_ok');
  const daemonSessionId = attachOk.sessionId;
  await waitFor(() => readState(stateFile).some((item) => item.event === 'start'), 3000, 'worker start record');
  const pid = readState(stateFile).filter((item) => item.event === 'start')[0].pid;
  process.kill(pid, 'SIGKILL');

  const rawPoll = new ProtocolClient(daemon.socketPath);
  t.after(() => rawPoll.close());
  await waitFor(async () => {
    rawPoll.send({ type: 'session_info', request_id: 'poll', sessionId: daemonSessionId });
    try {
      const info = await rawPoll.waitFor(
        (message) => message.type === 'session_info' && message.request_id === 'poll' && message.session.alive === false,
        100,
        'dead session_info',
      );
      return !info.session.alive;
    } catch {
      rawPoll.messages = rawPoll.messages.filter((message) => message.request_id !== 'poll');
      return false;
    }
  }, 3000, 'session dead');

  const raw2 = new ProtocolClient(daemon.socketPath);
  t.after(() => raw2.close());
  raw2.send({
    type: 'attach',
    protocol: 2,
    realBinary: fakeWorkerPath,
    args: ['--resume', daemonSessionId],
    cwd: repoRoot,
    env: { ...process.env, FAKE_STATE_FILE: stateFile, PATH: process.env.PATH, DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1' },
  });
  const errorMessage = await raw2.waitFor((message) => message.type === 'error', 5000, 'revive refused error');
  assert.match(errorMessage.message, /resume/i);
  assert.equal(readState(stateFile).filter((item) => item.event === 'start').length, 1);
});

test('session started with --session-id is matched by provider id on reattach', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c1 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local', '--session-id', 'fixed-session-id'] });
  t.after(() => c1.kill());
  await initializeClient(c1, 'init-1');
  c1.send(userFrame('pid'));
  const first = await c1.waitFor((frame) => frame.type === 'result' && String(frame.result).startsWith('pid='), 5000, 'first pid');
  const firstPid = first.result.match(/pid=(\d+)/)[1];
  c1.endInput();
  await c1.waitExit();
  await delay(100);

  const c2 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--resume', 'fixed-session-id'] });
  t.after(() => c2.kill());
  await initializeClient(c2, 'init-2');
  c2.send(userFrame('pid'));
  const second = await c2.waitFor((frame) => frame.type === 'result' && String(frame.result).startsWith('pid='), 5000, 'second pid');
  assert.equal(second.result.match(/pid=(\d+)/)[1], firstPid);
  assert.equal(readState(stateFile).filter((item) => item.event === 'start').length, 1);
  c2.endInput();
  await c2.waitExit();
});

test('unknown resume creates a new session from transcript', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c1 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--resume', 'unknown-provider-id'] });
  t.after(() => c1.kill());
  await initializeClient(c1, 'init-1');
  c1.send(userFrame('pid'));
  await c1.waitFor((frame) => frame.type === 'result' && String(frame.result).startsWith('pid='), 5000, 'pid result');
  const starts = readState(stateFile).filter((item) => item.event === 'start');
  assert.equal(starts.length, 1);
  const resumeIndex = starts[0].args.indexOf('--resume');
  assert.ok(resumeIndex >= 0);
  assert.equal(starts[0].args[resumeIndex + 1], 'unknown-provider-id');
  c1.endInput();
  await c1.waitExit();
});

test('spawn failure reports error and exits non-zero', async (t) => {
  const daemon = await startDaemon(t);
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const raw = new ProtocolClient(daemon.socketPath);
  t.after(() => raw.close());
  raw.send({
    type: 'attach',
    protocol: 2,
    realBinary: '/nonexistent/claude',
    args: ['--setting-sources=local'],
    cwd: repoRoot,
    env: {},
  });
  const attachOk = await raw.waitFor((message) => message.type === 'attach_ok', 5000, 'attach_ok');
  const errorMessage = await raw.waitFor((message) => message.type === 'error' && /failed to start worker/.test(message.message), 5000, 'spawn error');
  assert.match(errorMessage.message, /failed to start worker/);
  const workerExit = await raw.waitFor((message) => message.type === 'worker_exit', 5000, 'worker_exit');
  assert.equal(workerExit.code, 127);
  assert.equal(workerExit.signal, null);
  const errorIndex = raw.messages.findIndex((message) => message.type === 'error' && /failed to start worker/.test(message.message));
  const exitIndex = raw.messages.findIndex((message) => message.type === 'worker_exit');
  assert.ok(errorIndex < exitIndex, 'error must be sent before worker_exit');

  const infoClient = new ProtocolClient(daemon.socketPath);
  t.after(() => infoClient.close());
  infoClient.send({ type: 'session_info', request_id: 'si', sessionId: attachOk.sessionId });
  const info = await infoClient.waitFor((message) => message.type === 'session_info' && message.request_id === 'si', 5000, 'session_info');
  assert.equal(info.session.alive, false);

  const emptyPath = path.join(daemon.dir, 'empty-path');
  fs.mkdirSync(emptyPath, { recursive: true });
  const c = new TestClient({
    socketPath: daemon.socketPath,
    stateFile: path.join(daemon.dir, 'state.ndjson'),
    args: ['--setting-sources=local'],
    realBinary: '/nonexistent/claude',
    env: { PATH: emptyPath },
  });
  t.after(() => c.kill());
  const exit = await c.waitExit(5000);
  assert.notEqual(exit.code, 0);
  assert.match(c.stderr, /claude executable not found/);
});

test('pending control request is replayed after reattach initialize response', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c1 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => c1.kill());
  const initResponse = await initializeClient(c1, 'init-1');
  const providerId = initResponse.response.response.session_state.session_id;
  c1.send(userFrame('perm please'));
  const controlRequest = await c1.waitFor(
    (frame) => frame.type === 'control_request' && frame.request?.subtype === 'can_use_tool' && frame.request?.tool_name === 'Write',
    5000,
    'permission control request',
  );
  const requestId = controlRequest.request_id;

  const c2 = new ProtocolClient(daemon.socketPath);
  t.after(() => c2.close());
  c2.send({
    type: 'attach',
    protocol: 2,
    realBinary: fakeWorkerPath,
    args: ['--resume', providerId],
    cwd: repoRoot,
    env: { ...process.env, FAKE_STATE_FILE: stateFile, PATH: process.env.PATH, DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1' },
  });
  await c2.waitFor((message) => message.type === 'attach_ok', 5000, 'attach_ok');
  await delay(150);
  const parseFrameMessage = (message) => {
    if (message.type !== 'frame') return null;
    try { return JSON.parse(message.frame); } catch { return null; }
  };
  const beforeInit = c2.messages.some((message) => {
    const frame = parseFrameMessage(message);
    return frame?.type === 'control_request' && frame.request_id === requestId;
  });
  assert.equal(beforeInit, false, 'pending control request must not replay before initialize response');

  c2.send({ type: 'client_frame', frame: JSON.stringify(initFrame('init-raw-2')) });
  await c2.waitFor((message) => {
    const frame = parseFrameMessage(message);
    return frame?.type === 'control_response' && frame.response?.request_id === 'init-raw-2';
  }, 5000, 'init response on raw client');
  await c2.waitFor((message) => {
    const frame = parseFrameMessage(message);
    return frame?.type === 'control_request' && frame.request_id === requestId;
  }, 5000, 'replayed pending control request');

  const initIndex = c2.messages.findIndex((message) => {
    const frame = parseFrameMessage(message);
    return frame?.type === 'control_response' && frame.response?.request_id === 'init-raw-2';
  });
  const pendingIndexes = c2.messages
    .map((message, index) => ({ frame: parseFrameMessage(message), index }))
    .filter(({ frame }) => frame?.type === 'control_request' && frame.request_id === requestId)
    .map(({ index }) => index);
  assert.equal(pendingIndexes.length, 1, 'pending request must be replayed exactly once');
  assert.ok(initIndex < pendingIndexes[0], 'initialize response must precede pending replay');

  c1.send({
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: requestId,
      response: {
        behavior: 'allow',
        updatedInput: controlRequest.request.input,
        toolUseID: controlRequest.request.tool_use_id,
      },
    },
  });
  await c1.waitFor((frame) => isResult(frame, 'perm:allow'), 5000, 'resolution result');

  c2.send({ type: 'client_frame', frame: JSON.stringify(initFrame('init-raw-3')) });
  await c2.waitFor((message) => {
    const frame = parseFrameMessage(message);
    return frame?.type === 'control_response' && frame.response?.request_id === 'init-raw-3';
  }, 5000, 'second init response on raw client');
  await delay(150);
  const replayCount = c2.messages
    .map(parseFrameMessage)
    .filter((frame) => frame?.type === 'control_request' && frame.request_id === requestId)
    .length;
  assert.equal(replayCount, 1, 'resolved request must not replay again');

  c1.endInput();
  await c1.waitExit();
});

test('malformed and unknown frames pass through without corrupting streams', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const raw = new ProtocolClient(daemon.socketPath);
  t.after(() => raw.close());
  raw.socket.write('not json\n');
  const invalidError = await raw.waitFor((message) => message.type === 'error', 5000, 'invalid JSON error');
  assert.match(invalidError.message, /json/i);
  raw.send({ type: 'ping' });
  await raw.waitFor((message) => message.type === 'pong', 5000, 'pong after invalid JSON');

  const c1 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => c1.kill());
  const initResponse = await initializeClient(c1, 'init-1');
  const providerId = initResponse.response.response.session_state.session_id;

  c1.proc.stdin.write('not json\n');
  await waitFor(() => readState(stateFile).some((item) => item.event === 'raw_line' && item.line === 'not json'), 3000, 'raw_line event');

  c1.send(userFrame('pid'));
  await c1.waitFor((frame) => frame.type === 'result' && String(frame.result).startsWith('pid='), 5000, 'pid after raw line');

  c1.send({ type: 'future_client_frame', value: 7 });
  await waitFor(
    () => readState(stateFile).some((item) => item.event === 'unknown_client_frame' && item.frameType === 'future_client_frame'),
    3000,
    'unknown_client_frame event',
  );
  c1.send(userFrame('pid'));
  await waitFor(
    () => c1.frames.filter((frame) => frame.type === 'result' && String(frame.result).startsWith('pid=')).length >= 2,
    3000,
    'second pid result',
  );

  c1.send(userFrame('future-frame'));
  const futureFrame = await c1.waitFor(
    (frame) => frame.type === 'future_worker_frame' && frame.payload?.value === 1,
    5000,
    'future worker frame',
  );
  assert.deepEqual(futureFrame.payload, { value: 1 });
  await c1.waitFor((frame) => isResult(frame, 'future-ok'), 5000, 'future result');

  const parseFrameMessage = (message) => {
    if (message.type !== 'frame') return null;
    try { return JSON.parse(message.frame); } catch { return null; }
  };
  const raw2 = new ProtocolClient(daemon.socketPath);
  t.after(() => raw2.close());
  raw2.send({
    type: 'attach',
    protocol: 2,
    realBinary: fakeWorkerPath,
    args: ['--resume', providerId],
    cwd: repoRoot,
    env: { ...process.env, FAKE_STATE_FILE: stateFile, PATH: process.env.PATH, DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1' },
  });
  await raw2.waitFor((message) => message.type === 'attach_ok', 5000, 'attach_ok');
  raw2.send({ type: 'client_frame', frame: JSON.stringify(initFrame('init-raw-9')) });
  await raw2.waitFor((message) => {
    const frame = parseFrameMessage(message);
    return frame?.type === 'control_response' && frame.response?.request_id === 'init-raw-9';
  }, 5000, 'init response');

  raw2.send({ type: 'client_frame', frame: JSON.stringify(userFrame('malformed-output')) });
  await raw2.waitFor((message) => message.type === 'frame' && message.frame === 'not-json-{{{', 5000, 'raw malformed worker line');
  await raw2.waitFor((message) => {
    const frame = parseFrameMessage(message);
    return frame?.type === 'result' && frame.result === 'malformed-ok';
  }, 5000, 'malformed result');

  raw2.send({ type: 'client_frame', frame: JSON.stringify(userFrame('pid')) });
  await raw2.waitFor((message) => {
    const frame = parseFrameMessage(message);
    return frame?.type === 'result' && String(frame.result).startsWith('pid=');
  }, 5000, 'pid after malformed output');

  c1.endInput();
  await c1.waitExit();
});

test('partial lines and CRLF are handled on client streams', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c1 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => c1.kill());
  await initializeClient(c1, 'init-1');
  const line = JSON.stringify(userFrame('pid'));
  c1.proc.stdin.write(line.slice(0, 12));
  await delay(30);
  c1.proc.stdin.write(`${line.slice(12)}\r\n`);
  await c1.waitFor((frame) => frame.type === 'result' && String(frame.result).startsWith('pid='), 5000, 'pid result');

  const raw = new ProtocolClient(daemon.socketPath);
  t.after(() => raw.close());
  raw.socket.write('{"type":"pi');
  await delay(30);
  raw.socket.write('ng"}\r\n');
  await raw.waitFor((message) => message.type === 'pong', 5000, 'pong');

  c1.endInput();
  await c1.waitExit();
});

test('daemon log contains no env values or frame payloads', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') env[key] = value;
  }
  env.ANTHROPIC_AUTH_TOKEN = 'super-secret-token-value';
  env.FAKE_STATE_FILE = stateFile;

  const parseFrameMessage = (message) => {
    if (message.type !== 'frame') return null;
    try { return JSON.parse(message.frame); } catch { return null; }
  };
  const raw = new ProtocolClient(daemon.socketPath);
  t.after(() => raw.close());
  raw.send({
    type: 'attach',
    protocol: 2,
    realBinary: fakeWorkerPath,
    args: ['--setting-sources=local'],
    cwd: repoRoot,
    env,
  });
  await raw.waitFor((message) => message.type === 'attach_ok', 5000, 'attach_ok');
  raw.send({ type: 'client_frame', frame: JSON.stringify(initFrame('init-1')) });
  await raw.waitFor((message) => {
    const frame = parseFrameMessage(message);
    return frame?.type === 'control_response' && frame.response?.request_id === 'init-1';
  }, 5000, 'init response');
  raw.send({ type: 'client_frame', frame: JSON.stringify(userFrame('private prompt text')) });
  await raw.waitFor((message) => {
    const frame = parseFrameMessage(message);
    return frame?.type === 'result' && frame.result === 'echo:private prompt text';
  }, 5000, 'echo result');
  await delay(50);
  const log = daemon.readLog();
  assert.ok(!log.includes('super-secret-token-value'), 'log must not contain env token');
  assert.ok(!log.includes('private prompt text'), 'log must not contain prompt text');
});

test('oversized lines close client connection and terminate worker safely', async (t) => {
  const daemon = await startDaemon(t, { CSB_MAX_LINE_BYTES: '1024' });
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const raw1 = new ProtocolClient(daemon.socketPath);
  t.after(() => raw1.close());
  const huge = JSON.stringify({ type: 'ping', pad: 'y'.repeat(2000) });
  raw1.socket.write(`${huge}\n`);
  const tooLong = await raw1.waitFor((message) => message.type === 'error' && /line too long/.test(message.message), 5000, 'line too long error');
  assert.match(tooLong.message, /line too long/);
  await waitFor(() => raw1.closed, 3000, 'raw1 socket closed');

  const raw2 = new ProtocolClient(daemon.socketPath);
  t.after(() => raw2.close());
  raw2.send({ type: 'ping' });
  await raw2.waitFor((message) => message.type === 'pong', 5000, 'pong on second connection');
  raw2.send({ type: 'list_sessions', request_id: 'ls' });
  const list = await raw2.waitFor((message) => message.type === 'session_list' && message.request_id === 'ls', 5000, 'session_list after close');
  assert.deepEqual(list.sessions, []);

  const parseFrameMessage = (message) => {
    if (message.type !== 'frame') return null;
    try { return JSON.parse(message.frame); } catch { return null; }
  };
  const raw3 = new ProtocolClient(daemon.socketPath);
  t.after(() => raw3.close());
  raw3.send({
    type: 'attach',
    protocol: 2,
    realBinary: fakeWorkerPath,
    args: ['--setting-sources=local'],
    cwd: repoRoot,
    env: { FAKE_STATE_FILE: stateFile, PATH: process.env.PATH },
  });
  const attachOk = await raw3.waitFor((message) => message.type === 'attach_ok', 5000, 'attach_ok');
  raw3.send({ type: 'client_frame', frame: JSON.stringify(initFrame('init-1')) });
  await raw3.waitFor((message) => {
    const frame = parseFrameMessage(message);
    return frame?.type === 'control_response' && frame.response?.request_id === 'init-1';
  }, 5000, 'init response');
  await waitFor(() => readState(stateFile).some((item) => item.event === 'start'), 3000, 'worker start record');
  const workerPid = readState(stateFile).find((item) => item.event === 'start').pid;

  raw3.send({ type: 'client_frame', frame: JSON.stringify(userFrame('oversized-output')) });
  const overflowError = await raw3.waitFor(
    (message) => message.type === 'error' && /worker stdout line exceeded limit/.test(message.message),
    5000,
    'worker overflow error',
  );
  assert.match(overflowError.message, /worker stdout line exceeded limit/);
  const workerExit = await raw3.waitFor((message) => message.type === 'worker_exit', 5000, 'worker_exit');
  assert.equal(workerExit.code, 1);
  assert.equal(workerExit.signal, null);
  const errorIndex = raw3.messages.findIndex((message) => message.type === 'error' && /worker stdout line exceeded limit/.test(message.message));
  const exitIndex = raw3.messages.findIndex((message) => message.type === 'worker_exit');
  assert.ok(errorIndex < exitIndex, 'error must precede worker_exit');

  const infoClient = new ProtocolClient(daemon.socketPath);
  t.after(() => infoClient.close());
  infoClient.send({ type: 'session_info', request_id: 'si', sessionId: attachOk.sessionId });
  const info = await infoClient.waitFor((message) => message.type === 'session_info' && message.request_id === 'si', 5000, 'session_info');
  assert.equal(info.session.alive, false);
  assert.equal(info.session.pendingRequests, 0);
  assert.equal(info.session.workerExit.code, 1);

  await waitFor(() => {
    try {
      process.kill(workerPid, 0);
      return false;
    } catch (err) {
      return err.code === 'ESRCH';
    }
  }, 3000, 'worker process gone');
});

test('wrapper sources direnv load and falls back to claude on PATH when first arg is a flag', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  const binDir = path.join(daemon.dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const claudePath = path.join(binDir, 'claude');
  fs.writeFileSync(
    claudePath,
    `#!/usr/bin/env bash\nexec "${process.execPath}" "${fakeWorkerPath}" "$@"\n`,
    { mode: 0o755 },
  );
  const direnvLoad = path.join(daemon.dir, 'direnv-load.sh');
  fs.writeFileSync(
    direnvLoad,
    `export CSB_TEST_MARKER=direnv-loaded\nexport PATH="${binDir}:$PATH"\n`,
  );
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c = new TestClient({
    socketPath: daemon.socketPath,
    stateFile,
    realBinary: '--some-flag',
    args: ['--setting-sources=local'],
    env: { CSB_DIRENV_LOAD: direnvLoad },
  });
  t.after(() => c.kill());
  await initializeClient(c, 'init-1');
  c.send(userFrame('pid'));
  const result = await c.waitFor(
    (frame) => frame.type === 'result' && String(frame.result).startsWith('pid='),
    5000,
    'pid result',
  );
  assert.match(result.result, /^pid=\d+/);
  c.endInput();
  const exit = await c.waitExit();
  assert.equal(exit.code, 0);

  const start = readState(stateFile).find((item) => item.event === 'start');
  assert.ok(start.args.includes('--some-flag'));
  assert.ok(start.args.includes('--setting-sources=local'));
  assert.equal(start.envMarker, 'direnv-loaded');
});

test('second daemon exits cleanly and first keeps serving', async (t) => {
  const daemon = await startDaemon(t);
  const log2 = path.join(daemon.dir, 'daemon2.log');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const proc2 = spawn(process.execPath, [daemonMainPath, '--socket', daemon.socketPath, '--log', log2, '--no-web'], {
    env: { ...process.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr2 = '';
  proc2.stderr.on('data', (chunk) => { stderr2 += chunk.toString('utf8'); });
  const exit2 = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { proc2.kill('SIGKILL'); reject(new Error(`daemon2 exit timeout: ${stderr2}`)); }, 5000);
    proc2.once('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
    proc2.once('error', (err) => { clearTimeout(timer); reject(err); });
  });
  assert.equal(exit2.code, 0, stderr2);
  const log2Text = fs.readFileSync(log2, 'utf8');
  assert.match(log2Text, /daemon_already_running/);

  const raw = new ProtocolClient(daemon.socketPath);
  t.after(() => raw.close());
  raw.send({ type: 'ping' });
  await raw.waitFor((message) => message.type === 'pong', 5000, 'pong from first daemon');
  const log1 = daemon.readLog();
  assert.equal((log1.match(/daemon_listening/g) || []).length, 1);
});

test('stale socket and lock are recovered after SIGKILL', async (t) => {
  const daemon = await startDaemon(t);
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  const lockPath = `${daemon.socketPath}.lock`;
  await waitFor(() => fs.existsSync(lockPath), 3000, 'lock file');
  const pid1 = Number(fs.readFileSync(lockPath, 'utf8').trim());
  assert.equal(pid1, daemon.proc.pid);
  assert.equal(fs.statSync(lockPath).mode & 0o777, 0o600);

  process.kill(daemon.proc.pid, 'SIGKILL');
  await new Promise((resolve) => daemon.proc.once('exit', resolve));
  assert.ok(fs.existsSync(daemon.socketPath), 'socket file remains after SIGKILL');
  assert.ok(fs.existsSync(lockPath), 'lock file remains after SIGKILL');

  const log2 = path.join(daemon.dir, 'daemon2.log');
  const proc2 = spawn(process.execPath, [daemonMainPath, '--socket', daemon.socketPath, '--log', log2, '--no-web'], {
    env: { ...process.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr2 = '';
  proc2.stderr.on('data', (chunk) => { stderr2 += chunk.toString('utf8'); });
  let exited2 = false;
  proc2.once('exit', () => { exited2 = true; });
  t.after(async () => {
    if (!exited2) {
      proc2.kill('SIGTERM');
      await waitFor(() => exited2, 3000, 'proc2 exit').catch(() => {});
    }
  });
  await waitFor(() => fs.existsSync(daemon.socketPath) && (async () => true)() && !exited2 && tryConnect(daemon.socketPath), 5000, 'new daemon socket');

  const raw = new ProtocolClient(daemon.socketPath);
  t.after(() => raw.close());
  raw.send({ type: 'ping' });
  await raw.waitFor((message) => message.type === 'pong', 5000, 'pong from recovered daemon');
  await waitFor(() => {
    try { return Number(fs.readFileSync(lockPath, 'utf8').trim()) === proc2.pid; } catch { return false; }
  }, 3000, 'new lock pid');
  assert.equal(Number(fs.readFileSync(lockPath, 'utf8').trim()), proc2.pid);

  proc2.kill('SIGTERM');
  await waitFor(() => exited2, 5000, 'proc2 graceful exit');
  assert.equal(fs.existsSync(daemon.socketPath), false, 'socket removed on graceful stop');
  assert.equal(fs.existsSync(lockPath), false, 'lock removed on graceful stop');
});

test('concurrent wrapper autostart yields one daemon that outlives clients', async (t) => {
  const root = makeTempDir();
  const stateDir = path.join(root, 'state');
  const socketPath = path.join(stateDir, 'daemon.sock');
  const stateFile = path.join(stateDir, 'state.ndjson');
  const logPath = path.join(stateDir, 'daemon.log');
  const readDaemonLog = () => {
    try { return fs.readFileSync(logPath, 'utf8'); } catch { return ''; }
  };
  const readLockPid = () => {
    try { return Number(fs.readFileSync(`${socketPath}.lock`, 'utf8').trim()); } catch { return null; }
  };
  let daemonPid = null;
  t.after(async () => {
    const pid = daemonPid || readLockPid();
    if (pid) {
      try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ }
      await waitFor(() => {
        try { process.kill(pid, 0); return false; } catch { return true; }
      }, 3000, 'daemon exit').catch(() => {
        try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
      });
    }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c1 = new TestClient({ socketPath, stateFile, args: ['--setting-sources=local'], autostart: true, stateDir });
  const c2 = new TestClient({ socketPath, stateFile, args: ['--setting-sources=local'], autostart: true, stateDir });
  t.after(() => { c1.kill(); c2.kill(); });
  await Promise.all([initializeClient(c1, 'init-1'), initializeClient(c2, 'init-2')]);
  c1.send(userFrame('pid'));
  c2.send(userFrame('pid'));
  const [r1, r2] = await Promise.all([
    c1.waitFor((frame) => frame.type === 'result' && String(frame.result).startsWith('pid='), 5000, 'c1 pid'),
    c2.waitFor((frame) => frame.type === 'result' && String(frame.result).startsWith('pid='), 5000, 'c2 pid'),
  ]);
  const pid1 = r1.result.match(/pid=(\d+)/)[1];
  const pid2 = r2.result.match(/pid=(\d+)/)[1];
  assert.notEqual(pid1, pid2);

  await waitFor(() => {
    const log = readDaemonLog();
    return (log.match(/daemon_listening/g) || []).length === 1
      && (log.match(/worker_start /g) || []).length === 2;
  }, 5000, 'daemon log counts');
  const log = readDaemonLog();
  assert.equal((log.match(/daemon_listening/g) || []).length, 1);
  assert.equal((log.match(/worker_start /g) || []).length, 2);
  assert.equal(fs.statSync(stateDir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(logPath).mode & 0o777, 0o600);
  assert.match(log, /daemon_start node=v\d+\.\d+\.\d+ protocol=2 socket=/);
  assert.match(log, /log_max_bytes=\d+ log_keep_files=\d+/);

  c1.endInput();
  c2.endInput();
  await Promise.all([c1.waitExit(), c2.waitExit()]);
  await delay(200);
  const lockPid = readLockPid();
  daemonPid = lockPid;
  assert.ok(Number.isInteger(lockPid) && lockPid > 0);
  assert.doesNotThrow(() => process.kill(lockPid, 0));

  const raw = new ProtocolClient(socketPath);
  t.after(() => raw.close());
  raw.send({ type: 'list_sessions', request_id: 'ls' });
  const list = await raw.waitFor((message) => message.type === 'session_list' && message.request_id === 'ls', 5000, 'session_list');
  assert.equal(list.sessions.length, 2);
  assert.ok(list.sessions.every((session) => session.alive === true));
});

test('client end_session request is intercepted and not forwarded to the worker', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c1 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => c1.kill());
  const initResponse = await initializeClient(c1, 'init-1');
  const providerId = initResponse.response.response.session_state.session_id;
  c1.send(userFrame('perm please'));
  await c1.waitFor(
    (frame) => frame.type === 'control_request' && frame.request?.subtype === 'can_use_tool' && frame.request?.tool_name === 'Write',
    5000,
    'permission control request',
  );

  c1.send({
    type: 'control_request',
    request_id: 'end-1',
    request: { subtype: 'end_session', reason: 'host_closing' },
  });
  const endResponse = await c1.waitFor(
    (frame) => frame.type === 'control_response' && frame.response?.request_id === 'end-1',
    5000,
    'end_session response',
  );
  assert.equal(endResponse.response.subtype, 'success');
  await delay(100);
  const state = readState(stateFile);
  assert.equal(
    state.filter((item) => item.event === 'unknown_client_frame' && item.frameType === 'control_request').length,
    0,
    'end_session must not reach the worker',
  );

  const raw = new ProtocolClient(daemon.socketPath);
  t.after(() => raw.close());
  raw.send({ type: 'session_info', request_id: 'si', providerSessionId: providerId });
  const info = await raw.waitFor((message) => message.type === 'session_info' && message.request_id === 'si', 5000, 'session_info');
  assert.equal(info.session.alive, true);
  assert.equal(info.session.pendingRequests, 1);

  c1.endInput();
  await c1.waitExit();
});

test('wrapper leaves nonessential traffic unset and keeps telemetry and autoupdate defaults', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c = new TestClient({
    socketPath: daemon.socketPath,
    stateFile,
    args: ['--setting-sources=local'],
    env: {},
    unsetEnv: ['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'DISABLE_TELEMETRY', 'DISABLE_AUTOUPDATER'],
  });
  t.after(() => c.kill());
  await initializeClient(c, 'init-1');
  c.send(userFrame('pid'));
  await c.waitFor((frame) => frame.type === 'result' && String(frame.result).startsWith('pid='), 5000, 'pid result');
  const start = readState(stateFile).find((item) => item.event === 'start');
  assert.deepEqual(start.envFlags, {
    disableNonessentialTraffic: null,
    disableTelemetry: '1',
    disableAutoupdater: '1',
  });
  c.endInput();
  await c.waitExit();
});

test('wrapper passes through caller nonessential traffic values unchanged', async (t) => {
  const daemon = await startDaemon(t);
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  for (const value of ['0', '1']) {
    const stateFile = path.join(daemon.dir, `state-${value}.ndjson`);
    const c = new TestClient({
      socketPath: daemon.socketPath,
      stateFile,
      args: ['--setting-sources=local'],
      env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: value },
    });
    t.after(() => c.kill());
    await initializeClient(c, `init-${value}`);
    c.send(userFrame('pid'));
    await c.waitFor((frame) => frame.type === 'result' && String(frame.result).startsWith('pid='), 5000, 'pid result');
    const start = readState(stateFile).find((item) => item.event === 'start');
    assert.equal(start.envFlags.disableNonessentialTraffic, value);
    c.endInput();
    await c.waitExit();
  }
});

test('concurrent daemons recover one stale lock and socket owner', async (t) => {
  const first = await startDaemon(t);
  t.after(() => {
    try { fs.rmSync(first.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  const lockPath = `${first.socketPath}.lock`;
  await waitFor(() => fs.existsSync(lockPath), 3000, 'initial lock file');
  process.kill(first.proc.pid, 'SIGKILL');
  await new Promise((resolve) => first.proc.once('exit', resolve));
  assert.ok(fs.existsSync(first.socketPath), 'stale socket exists');
  assert.ok(fs.existsSync(lockPath), 'stale lock exists');

  const logs = [path.join(first.dir, 'daemon-a.log'), path.join(first.dir, 'daemon-b.log')];
  const spawnOne = (logPath) => {
    const proc = spawn(process.execPath, [daemonMainPath, '--socket', first.socketPath, '--log', logPath, '--no-web'], {
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.stderr.on('data', () => {});
    return proc;
  };
  const procs = logs.map(spawnOne);
  t.after(() => {
    for (const proc of procs) {
      if (proc.exitCode === null) {
        try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }
  });

  await waitFor(() => {
    const listening = logs.filter((logPath) => {
      try { return /daemon_listening/.test(fs.readFileSync(logPath, 'utf8')); } catch { return false; }
    }).length;
    return listening >= 1 && procs.some((proc) => proc.exitCode !== null);
  }, 5000, 'one daemon listening and contender exited').catch(() => {});
  await delay(300);

  const listeningLogs = logs.filter((logPath) => {
    try { return /daemon_listening/.test(fs.readFileSync(logPath, 'utf8')); } catch { return false; }
  });
  const aliveProcs = procs.filter((proc) => proc.exitCode === null);
  const exitedProcs = procs.filter((proc) => proc.exitCode !== null);
  assert.equal(listeningLogs.length, 1, `exactly one daemon must listen; logs=${listeningLogs.join(',')}`);
  assert.equal(aliveProcs.length, 1, 'exactly one daemon must stay alive');
  assert.equal(exitedProcs.length, 1, 'one contender must exit');
  assert.equal(exitedProcs[0].exitCode, 0, 'contender exits cleanly');
  const lockText = fs.readFileSync(lockPath, 'utf8').trim();
  assert.equal(Number(lockText), aliveProcs[0].pid);

  const raw = new ProtocolClient(first.socketPath);
  raw.send({ type: 'ping' });
  await raw.waitFor((message) => message.type === 'pong', 5000, 'pong from surviving daemon');
  raw.close();

  const winner = aliveProcs[0];
  winner.kill('SIGTERM');
  await waitFor(() => winner.exitCode !== null, 3000, 'winner exits');
  assert.equal(fs.existsSync(first.socketPath), false, 'socket removed on graceful stop');
  assert.equal(fs.existsSync(lockPath), false, 'lock removed on graceful stop');
});

test('concurrent starts against a stale lock and socket leave one owner', async (t) => {
  const first = await startDaemon(t);
  t.after(() => {
    try { fs.rmSync(first.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  const lockPath = `${first.socketPath}.lock`;
  await waitFor(() => fs.existsSync(lockPath), 3000, 'initial lock file');
  process.kill(first.proc.pid, 'SIGKILL');
  await new Promise((resolve) => first.proc.once('exit', resolve));
  assert.ok(fs.existsSync(first.socketPath), 'stale socket exists');
  assert.ok(fs.existsSync(lockPath), 'stale lock exists');

  const logs = [[], []];
  const daemons = logs.map((entries) => new Daemon({
    socketPath: first.socketPath,
    log: (message) => entries.push(message),
  }));
  const results = await Promise.allSettled(daemons.map((daemon) => daemon.start()));
  const fulfilled = results
    .map((result, index) => ({ result, daemon: daemons[index] }))
    .filter(({ result }) => result.status === 'fulfilled');
  const rejected = results.filter((result) => result.status === 'rejected');
  t.after(async () => {
    for (const { daemon } of fulfilled) {
      try { await daemon.stop(); } catch { /* ignore */ }
    }
  });

  assert.equal(fulfilled.length, 1, 'exactly one daemon must start');
  assert.equal(rejected.length, 1, 'one contender must be rejected');
  assert.equal(rejected[0].reason.code, 'EALREADY');
  const listeningLines = logs.flat().filter((line) => /daemon_listening/.test(line));
  assert.equal(listeningLines.length, 1, 'exactly one daemon must log listening');
  assert.equal(fs.readFileSync(lockPath, 'utf8').trim(), String(process.pid));

  const raw = new ProtocolClient(first.socketPath);
  raw.send({ type: 'ping' });
  await raw.waitFor((message) => message.type === 'pong', 5000, 'pong from surviving daemon');
  raw.close();

  await fulfilled[0].daemon.stop();
  assert.equal(fs.existsSync(first.socketPath), false, 'socket removed on graceful stop');
  assert.equal(fs.existsSync(lockPath), false, 'lock removed on graceful stop');
});

test('revive detaches lingering clients from a dead worker session', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  const parseFrameMessage = (message) => {
    if (message.type !== 'frame') return null;
    try { return JSON.parse(message.frame); } catch { return null; }
  };

  const raw1 = new ProtocolClient(daemon.socketPath);
  t.after(() => raw1.close());
  raw1.send({
    type: 'attach',
    protocol: 2,
    realBinary: fakeWorkerPath,
    args: ['--setting-sources=local'],
    cwd: repoRoot,
    env: { ...process.env, FAKE_STATE_FILE: stateFile, PATH: process.env.PATH, DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1' },
  });
  const attachOk1 = await raw1.waitFor((message) => message.type === 'attach_ok', 5000, 'first attach_ok');
  raw1.send({ type: 'client_frame', frame: JSON.stringify(initFrame('init-1')) });
  const initResponse = await raw1.waitFor((message) => {
    const frame = parseFrameMessage(message);
    return frame?.type === 'control_response' && frame.response?.request_id === 'init-1';
  }, 5000, 'init response');
  const providerId = parseFrameMessage(initResponse).response.response.session_state.session_id;
  await waitFor(() => readState(stateFile).some((item) => item.event === 'start'), 3000, 'worker start record');
  const firstPid = readState(stateFile).find((item) => item.event === 'start').pid;
  process.kill(firstPid, 'SIGKILL');
  await raw1.waitFor((message) => message.type === 'worker_exit', 5000, 'worker_exit');

  const raw2 = new ProtocolClient(daemon.socketPath);
  t.after(() => raw2.close());
  raw2.send({
    type: 'attach',
    protocol: 2,
    realBinary: fakeWorkerPath,
    args: ['--resume', providerId],
    cwd: repoRoot,
    env: { ...process.env, FAKE_STATE_FILE: stateFile, PATH: process.env.PATH, DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1' },
  });
  const attachOk2 = await raw2.waitFor((message) => message.type === 'attach_ok', 5000, 'second attach_ok');
  assert.equal(attachOk2.sessionId, attachOk1.sessionId);
  raw2.send({ type: 'client_frame', frame: JSON.stringify(initFrame('init-2')) });
  await raw2.waitFor((message) => {
    const frame = parseFrameMessage(message);
    return frame?.type === 'control_response' && frame.response?.request_id === 'init-2';
  }, 5000, 'revived init response');
  raw2.send({ type: 'client_frame', frame: JSON.stringify(userFrame('pid')) });
  await raw2.waitFor((message) => {
    const frame = parseFrameMessage(message);
    return frame?.type === 'result' && String(frame.result).startsWith('pid=');
  }, 5000, 'revived worker result');

  raw1.send({
    type: 'attach',
    protocol: 2,
    realBinary: fakeWorkerPath,
    args: ['--resume', providerId],
    cwd: repoRoot,
    env: { ...process.env, FAKE_STATE_FILE: stateFile, PATH: process.env.PATH, DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1' },
  });
  await waitFor(
    () => raw1.messages.filter((message) => message.type === 'attach_ok').length >= 2,
    5000,
    'detached client can reattach',
  );
});

test('late worker stderr after overflow is ignored', async (t) => {
  const workerScript = `
    process.stdout.write('x'.repeat(4096) + '\\n');
    process.on('SIGTERM', () => {
      setTimeout(() => { process.stderr.write('late-stderr\\n'); process.exit(0); }, 100);
    });
    setInterval(() => {}, 1000);
  `;
  const written = [];
  const socket = {
    destroyed: false,
    writable: true,
    write(chunk) { written.push(JSON.parse(chunk)); },
    destroy() {},
    end() {},
  };
  const conn = { id: 1, socket };
  const daemonStub = { maxLineBytes: 1024, log() {}, bindProviderSession() {} };
  const session = new Session(daemonStub, {
    id: 's1',
    realBinary: process.execPath,
    args: ['-e', workerScript],
    cwd: repoRoot,
    env: { ...process.env },
  });
  session.startWorker();
  session.attach(conn);
  await waitFor(() => written.some((message) => message.type === 'worker_exit'), 3000, 'worker_exit after overflow');
  await delay(300);
  assert.ok(written.some((message) => message.type === 'error' && /worker stdout line exceeded limit/.test(message.message)));
  assert.equal(
    written.filter((message) => message.type === 'stderr' && String(message.data).includes('late-stderr')).length,
    0,
    'stderr from the terminated worker must be ignored',
  );
  session.stop();
});

function makeCaptureSession(daemonOverrides = {}) {
  const writes = [];
  const socket = {
    destroyed: false, writable: true,
    write(chunk) { writes.push(JSON.parse(chunk)); },
    destroy() {}, end() {},
  };
  const logLines = [];
  const daemonStub = {
    maxLineBytes: 1024 * 1024,
    log(line) { logLines.push(line); },
    bindProviderSession() {},
    ...daemonOverrides,
  };
  const session = new Session(daemonStub, { id: 's1', realBinary: process.execPath, args: [], cwd: repoRoot, env: {} });
  session.alive = true;
  const writtenToWorker = [];
  session.worker = { killed: false, stdin: { write(line) { writtenToWorker.push(line); } } };
  const conn = { id: 7, socket };
  session.attach(conn);
  writes.length = 0;
  return { session, conn, writes, writtenToWorker, logLines };
}

test('worker control requests are classified and exposed as canonical pending views', () => {
  const { session } = makeCaptureSession();
  session.handleWorkerLine(JSON.stringify({
    type: 'control_request',
    request_id: 'p1',
    request: { subtype: 'can_use_tool', tool_name: 'Write', tool_use_id: 'call-1', input: { file_path: '/tmp/a' } },
  }));
  session.handleWorkerLine(JSON.stringify({
    type: 'control_request',
    request_id: 'q1',
    request: {
      subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: 'call-q',
      input: { questions: [{ question: 'Which?', multiSelect: false }] },
    },
  }));
  session.handleWorkerLine(JSON.stringify({
    type: 'control_request',
    request_id: 'h1',
    request: { subtype: 'hook_callback', callback_id: 'hook_0', input: {} },
  }));

  const views = session.pendingViews();
  assert.equal(views.length, 3);
  assert.deepEqual(
    views.map((view) => [view.request_id, view.kind, view.answerable_in_web]),
    [['p1', 'permission', true], ['q1', 'question', true], ['h1', 'host', false]],
  );
  assert.deepEqual(session.listWebAnswerablePending().map((pending) => pending.requestId), ['p1', 'q1']);
});

test('worker resolution and cancel emit pending_resolved events', () => {
  const { session, writes } = makeCaptureSession();
  session.handleWorkerLine(JSON.stringify({
    type: 'control_request',
    request_id: 'p1',
    request: { subtype: 'can_use_tool', tool_name: 'Write', tool_use_id: 'call-1', input: {} },
  }));
  writes.length = 0;
  const workerResponse = JSON.stringify({
    type: 'control_response',
    response: { subtype: 'success', request_id: 'p1', response: { behavior: 'allow' } },
  });
  session.handleWorkerLine(workerResponse);
  const resolvedEvents = writes.filter((message) => message.type === 'pending_resolved');
  assert.equal(resolvedEvents.length, 1);
  assert.equal(resolvedEvents[0].sessionId, 's1');
  assert.equal(resolvedEvents[0].requestId, 'p1');
  assert.equal(resolvedEvents[0].kind, 'permission');
  assert.equal(resolvedEvents[0].subtype, 'can_use_tool');
  assert.equal(resolvedEvents[0].outcome, 'worker_resolved');
  assert.equal(resolvedEvents[0].resolvedBy, 'worker');
  assert.equal(typeof resolvedEvents[0].resolvedAt, 'number');

  writes.length = 0;
  session.handleWorkerLine(workerResponse);
  assert.equal(writes.filter((message) => message.type === 'pending_resolved').length, 0);
  assert.deepEqual(session.pendingViews().map((view) => view.request_id), []);

  session.handleWorkerLine(JSON.stringify({
    type: 'control_request',
    request_id: 'q1',
    request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [] } },
  }));
  writes.length = 0;
  session.handleWorkerLine(JSON.stringify({ type: 'control_cancel_request', request_id: 'q1' }));
  const cancelEvents = writes.filter((message) => message.type === 'pending_resolved');
  assert.equal(cancelEvents.length, 1);
  assert.equal(cancelEvents[0].outcome, 'canceled');
  assert.equal(cancelEvents[0].resolvedBy, 'cancel');
  const record = session.pending.get('q1');
  assert.equal(record.canceled, true);
  assert.equal(typeof record.canceledAt, 'number');
  assert.deepEqual(session.pendingViews().map((view) => view.request_id), []);
});

test('resolved and canceled pending requests are pruned from livePendingIds', () => {
  const socket = { destroyed: false, writable: true, write() {}, destroy() {}, end() {} };
  const conn = { id: 1, socket };
  const daemonStub = { maxLineBytes: 1024 * 1024, log() {}, bindProviderSession() {} };
  const session = new Session(daemonStub, {
    id: 's1',
    realBinary: process.execPath,
    args: [],
    cwd: repoRoot,
    env: {},
  });
  session.alive = true;
  session.worker = { killed: false, stdin: { write() {} } };
  session.attach(conn);

  session.handleWorkerLine(JSON.stringify({
    type: 'control_request',
    request_id: 'req-1',
    request: { subtype: 'can_use_tool', tool_name: 'Write', input: {} },
  }));
  assert.ok(conn.livePendingIds.has('req-1'));
  const responseFrame = {
    type: 'control_response',
    response: { subtype: 'success', request_id: 'req-1', response: { behavior: 'allow', updatedInput: {} } },
  };
  session.handleClientControlResponse(conn, JSON.stringify(responseFrame), responseFrame);
  assert.equal(conn.livePendingIds.has('req-1'), false);

  session.handleWorkerLine(JSON.stringify({
    type: 'control_request',
    request_id: 'req-2',
    request: { subtype: 'can_use_tool', tool_name: 'Write', input: {} },
  }));
  assert.ok(conn.livePendingIds.has('req-2'));
  session.handleWorkerLine(JSON.stringify({ type: 'control_cancel_request', request_id: 'req-2' }));
  assert.equal(conn.livePendingIds.has('req-2'), false);

  session.handleWorkerLine(JSON.stringify({
    type: 'control_request',
    request_id: 'req-3',
    request: { subtype: 'can_use_tool', tool_name: 'Write', input: {} },
  }));
  assert.ok(conn.livePendingIds.has('req-3'));
  session.handleWorkerLine(JSON.stringify({
    type: 'control_response',
    response: { subtype: 'error', request_id: 'req-3', error: 'denied' },
  }));
  assert.equal(conn.livePendingIds.has('req-3'), false);
});

test('bridge rejects oversized stdin lines before forwarding', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c = new TestClient({
    socketPath: daemon.socketPath,
    stateFile,
    args: ['--setting-sources=local'],
    env: { CSB_MAX_LINE_BYTES: '1024' },
  });
  t.after(() => c.kill());
  await initializeClient(c, 'init-1');
  c.proc.stdin.write(`${'z'.repeat(2000)}\n`);
  const exit = await c.waitExit(3000);
  assert.notEqual(exit.code, 0);
  assert.match(c.stderr, /exceeded|too long/i);
  assert.equal(readState(stateFile).filter((item) => item.event === 'raw_line').length, 0);
});

test('daemon stop force-kills a SIGTERM-ignoring worker and flushes logs', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c = new TestClient({
    socketPath: daemon.socketPath,
    stateFile,
    args: ['--setting-sources=local'],
    env: { FAKE_IGNORE_SHUTDOWN: '1' },
  });
  t.after(() => c.kill());
  await initializeClient(c, 'init-1');
  await waitFor(() => readState(stateFile).some((item) => item.event === 'start'), 3000, 'worker start record');
  const workerPid = readState(stateFile).find((item) => item.event === 'start').pid;
  t.after(() => {
    try { process.kill(workerPid, 'SIGKILL'); } catch { /* already gone */ }
  });

  const started = Date.now();
  daemon.proc.kill('SIGTERM');
  const exit = await new Promise((resolve) => daemon.proc.once('exit', (code, signal) => resolve({ code, signal })));
  assert.equal(exit.code, 0);
  assert.ok(Date.now() - started >= 1500, 'daemon should wait for the SIGKILL fallback');
  await waitFor(() => {
    try { process.kill(workerPid, 0); return false; } catch (err) { return err.code === 'ESRCH'; }
  }, 3000, 'worker killed');
  assert.equal(fs.existsSync(daemon.socketPath), false, 'socket removed');
  assert.equal(fs.existsSync(`${daemon.socketPath}.lock`), false, 'lock removed');
  const log = daemon.readLog();
  assert.match(log, /signal=SIGTERM/);
  assert.match(log, /daemon_stopping/);
  assert.match(log, /worker_exit/);
  assert.match(log, /daemon_start node=v\d+\.\d+\.\d+ protocol=2 socket=/);
  assert.match(log, /log_max_bytes=\d+ log_keep_files=\d+/);
  assert.match(log, /worker_stop_requested session=\S+ signal=SIGTERM/);
  assert.match(log, /worker_force_kill session=\S+ signal=SIGKILL/);
  assert.match(log, /daemon_stopped/);
});

test('daemon normalizes a pre-existing loose state directory to 0700', async (t) => {
  const root = makeTempDir();
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.chmodSync(stateDir, 0o775);
  const socketPath = path.join(stateDir, 'daemon.sock');
  const logPath = path.join(stateDir, 'daemon.log');
  const proc = spawn(
    process.execPath,
    [daemonMainPath, '--socket', socketPath, '--log', logPath, '--no-web'],
    { env: { ...process.env }, stdio: 'ignore' },
  );
  t.after(() => {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  try {
    await waitFor(async () => fs.existsSync(socketPath) && await tryConnect(socketPath), 5000, 'daemon socket');
    assert.equal(fs.statSync(stateDir).mode & 0o777, 0o700);
    assert.match(fs.readFileSync(logPath, 'utf8'), /daemon_start /);
  } finally {
    if (proc.exitCode === null) {
      proc.kill('SIGTERM');
      await new Promise((resolve) => proc.once('exit', resolve));
    }
  }
});

test('two clients attaching to a session with a pending request both get replay after init', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  const parseFrameMessage = (message) => {
    if (message.type !== 'frame') return null;
    try { return JSON.parse(message.frame); } catch { return null; }
  };

  const c1 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => c1.kill());
  const initResponse = await initializeClient(c1, 'init-1');
  const providerId = initResponse.response.response.session_state.session_id;
  c1.send(userFrame('perm please'));
  const controlRequest = await c1.waitFor(
    (frame) => frame.type === 'control_request' && frame.request?.subtype === 'can_use_tool' && frame.request?.tool_name === 'Write',
    5000,
    'permission control request',
  );
  const requestId = controlRequest.request_id;

  const attachRaw = async (label) => {
    const raw = new ProtocolClient(daemon.socketPath);
    t.after(() => raw.close());
    raw.send({
      type: 'attach',
      protocol: 2,
      realBinary: fakeWorkerPath,
      args: ['--resume', providerId],
      cwd: repoRoot,
      env: { ...process.env, FAKE_STATE_FILE: stateFile, PATH: process.env.PATH, DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1' },
    });
    await raw.waitFor((message) => message.type === 'attach_ok', 5000, `${label} attach_ok`);
    raw.send({ type: 'client_frame', frame: JSON.stringify(initFrame(`init-raw-${label}`)) });
    await raw.waitFor((message) => {
      const frame = parseFrameMessage(message);
      return frame?.type === 'control_response' && frame.response?.request_id === `init-raw-${label}`;
    }, 5000, `${label} init response`);
    await raw.waitFor((message) => {
      const frame = parseFrameMessage(message);
      return frame?.type === 'control_request' && frame.request_id === requestId;
    }, 5000, `${label} replayed pending request`);
    const initIndex = raw.messages.findIndex((message) => {
      const frame = parseFrameMessage(message);
      return frame?.type === 'control_response' && frame.response?.request_id === `init-raw-${label}`;
    });
    const pendingIndexes = raw.messages
      .map((message, index) => ({ frame: parseFrameMessage(message), index }))
      .filter(({ frame }) => frame?.type === 'control_request' && frame.request_id === requestId)
      .map(({ index }) => index);
    assert.equal(pendingIndexes.length, 1, `${label} must receive pending request exactly once`);
    assert.ok(initIndex < pendingIndexes[0], `${label} init response must precede replay`);
    return raw;
  };

  await attachRaw('a');
  await attachRaw('b');

  c1.endInput();
  await c1.waitExit();
});

test('permission allow is canonicalized and invalid responses are never written', () => {
  const { session, conn, writes, writtenToWorker, logLines } = makeCaptureSession();
  session.handleWorkerLine(JSON.stringify({
    type: 'control_request',
    request_id: 'p1',
    request: { subtype: 'can_use_tool', tool_name: 'Write', tool_use_id: 'call-1', input: { file_path: '/tmp/a' } },
  }));
  writes.length = 0;

  const allowFrame = { type: 'control_response', response: { subtype: 'success', request_id: 'p1', response: { behavior: 'allow' } } };
  assert.deepEqual(session.handleClientControlResponse(conn, JSON.stringify(allowFrame), allowFrame), { status: 'accepted' });
  assert.equal(writtenToWorker.length, 1);
  const written = JSON.parse(writtenToWorker[0]);
  assert.deepEqual(written.response.response.updatedInput, { file_path: '/tmp/a' });
  assert.equal(written.response.response.toolUseID, 'call-1');
  const resolved = writes.filter((message) => message.type === 'pending_resolved');
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].outcome, 'answered');
  assert.equal(resolved[0].resolvedBy, '7');

  const lateDeny = { type: 'control_response', response: { subtype: 'success', request_id: 'p1', response: { behavior: 'deny', message: 'too late' } } };
  assert.deepEqual(session.handleClientControlResponse(conn, JSON.stringify(lateDeny), lateDeny), { status: 'ignored' });
  assert.equal(writtenToWorker.length, 1);

  session.handleWorkerLine(JSON.stringify({
    type: 'control_request',
    request_id: 'p2',
    request: { subtype: 'can_use_tool', tool_name: 'Write', tool_use_id: 'call-2', input: { file_path: '/tmp/b' } },
  }));
  const wrongTool = { type: 'control_response', response: { subtype: 'success', request_id: 'p2', response: { behavior: 'allow', toolUseID: 'wrong' } } };
  const invalid = session.handleClientControlResponse(conn, JSON.stringify(wrongTool), wrongTool);
  assert.equal(invalid.status, 'invalid');
  assert.equal(typeof invalid.reason, 'string');
  assert.equal(writtenToWorker.length, 1);

  const validP2 = { type: 'control_response', response: { subtype: 'success', request_id: 'p2', response: { behavior: 'allow' } } };
  assert.deepEqual(session.handleClientControlResponse(conn, JSON.stringify(validP2), validP2), { status: 'accepted' });
  assert.equal(writtenToWorker.length, 2);

  const unknown = { type: 'control_response', response: { subtype: 'success', request_id: 'nope', response: { behavior: 'allow' } } };
  assert.deepEqual(session.handleClientControlResponse(conn, JSON.stringify(unknown), unknown), { status: 'unknown' });
  assert.equal(writtenToWorker.length, 2);
  assert.ok(logLines.some((line) => /control_response_unknown/.test(line) && line.includes('request=nope')));
});

test('AskUserQuestion accepts only structured answers and first valid response wins across clients', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  const parseFrame = (message) => {
    if (message.type !== 'frame') return null;
    try { return JSON.parse(message.frame); } catch { return null; }
  };

  const c1 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => c1.kill());
  const initResponse = await initializeClient(c1, 'init-1');
  const providerId = initResponse.response.response.session_state.session_id;
  c1.send(userFrame('question please'));
  const request = await c1.waitFor(
    (frame) => frame.type === 'control_request' && frame.request?.tool_name === 'AskUserQuestion',
    5000,
    'AskUserQuestion request',
  );
  const requestId = request.request_id;

  c1.send({
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: requestId,
      response: { behavior: 'allow', updatedInput: { ...request.request.input, answers: { Nope: 'Red' } } },
    },
  });
  await delay(100);
  assert.equal(readState(stateFile).filter((item) => item.event === 'control_response' && item.requestId === requestId).length, 0);

  const raw = new ProtocolClient(daemon.socketPath);
  t.after(() => raw.close());
  raw.send({ type: 'session_info', request_id: 'si-1', providerSessionId: providerId });
  const info = await raw.waitFor((message) => message.type === 'session_info' && message.request_id === 'si-1', 5000, 'session_info pending');
  assert.equal(info.session.pendingRequests, 1);

  raw.send({
    type: 'attach',
    protocol: 2,
    realBinary: fakeWorkerPath,
    args: ['--resume', providerId],
    cwd: repoRoot,
    env: { ...process.env, FAKE_STATE_FILE: stateFile, PATH: process.env.PATH, DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1' },
  });
  await raw.waitFor((message) => message.type === 'attach_ok', 5000, 'raw attach_ok');
  raw.send({ type: 'client_frame', frame: JSON.stringify(initFrame('init-raw')) });
  await raw.waitFor((message) => {
    const frame = parseFrame(message);
    return frame?.type === 'control_response' && frame.response?.request_id === 'init-raw';
  }, 5000, 'raw init response');

  c1.send({
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: requestId,
      response: {
        behavior: 'allow',
        updatedInput: { ...request.request.input, answers: { 'Which?': 'Blue' } },
        toolUseID: request.request.tool_use_id,
      },
    },
  });
  await c1.waitFor((frame) => frame.type === 'result' && frame.result === 'answers:{"Which?":"Blue"}', 5000, 'question result');
  const resolved = await raw.waitFor((message) => message.type === 'pending_resolved' && message.requestId === requestId, 5000, 'pending_resolved');
  assert.equal(resolved.outcome, 'answered');

  const c2 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--resume', providerId] });
  t.after(() => c2.kill());
  await initializeClient(c2, 'init-2');
  c2.send({
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: requestId,
      response: {
        behavior: 'allow',
        updatedInput: { ...request.request.input, answers: { 'Which?': 'Red' } },
        toolUseID: request.request.tool_use_id,
      },
    },
  });
  await delay(150);
  const responses = readState(stateFile).filter((item) => item.event === 'control_response' && item.requestId === requestId);
  assert.equal(responses.length, 1);
});

test('permission deny and error response shapes reach the worker', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c1 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => c1.kill());
  await initializeClient(c1, 'init-1');

  c1.send(userFrame('perm please'));
  const first = await c1.waitFor(
    (frame) => frame.type === 'control_request' && frame.request?.subtype === 'can_use_tool' && frame.request?.tool_name === 'Write',
    5000,
    'first permission request',
  );
  c1.send({
    type: 'control_response',
    response: { subtype: 'success', request_id: first.request_id, response: { behavior: 'deny', message: 'no', interrupt: false } },
  });
  await c1.waitFor((frame) => frame.type === 'result' && frame.result === 'perm:deny', 5000, 'deny result');
  const denyRecord = readState(stateFile).find((item) => item.event === 'control_response' && item.requestId === first.request_id);
  assert.equal(denyRecord.payload.toolUseID, 'fake-tool-use');
  assert.equal(denyRecord.payload.message, 'no');

  c1.send(userFrame('perm please'));
  const second = await c1.waitFor(
    (frame) => frame.type === 'control_request' && frame.request_id !== first.request_id && frame.request?.tool_name === 'Write',
    5000,
    'second permission request',
  );
  c1.send({
    type: 'control_response',
    response: { subtype: 'error', request_id: second.request_id, error: 'boom' },
  });
  await c1.waitFor((frame) => frame.type === 'result' && frame.result === 'perm error:boom', 5000, 'error result');
  const errorRecord = readState(stateFile).find((item) => item.event === 'control_response' && item.requestId === second.request_id);
  assert.equal(errorRecord.subtype, 'error');
});

test('host and unknown control requests pass through, replay, and stay extension-only', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c1 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => c1.kill());
  const initResponse = await initializeClient(c1, 'init-1');
  const providerId = initResponse.response.response.session_state.session_id;

  c1.send(userFrame('hook please'));
  const hookRequest = await c1.waitFor(
    (frame) => frame.type === 'control_request' && frame.request?.subtype === 'hook_callback',
    5000,
    'hook_callback request',
  );
  c1.send({
    type: 'control_response',
    response: { subtype: 'success', request_id: hookRequest.request_id, response: { decision: 'approve' } },
  });
  await c1.waitFor((frame) => frame.type === 'result' && frame.result === 'host:{"decision":"approve"}', 5000, 'hook result');

  c1.send(userFrame('mcp please'));
  const mcpRequest = await c1.waitFor(
    (frame) => frame.type === 'control_request' && frame.request?.subtype === 'mcp_message',
    5000,
    'mcp_message request',
  );
  const raw = new ProtocolClient(daemon.socketPath);
  t.after(() => raw.close());
  raw.send({ type: 'session_info', request_id: 'si-1', providerSessionId: providerId });
  const info = await raw.waitFor((message) => message.type === 'session_info' && message.request_id === 'si-1', 5000, 'session_info');
  assert.equal(info.session.pendingRequests, 1);

  c1.endInput();
  await c1.waitExit();
  const c2 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--resume', providerId] });
  t.after(() => c2.kill());
  await initializeClient(c2, 'init-2');
  await c2.waitFor(
    (frame) => frame.type === 'control_request' && frame.request_id === mcpRequest.request_id,
    5000,
    'replayed mcp_message request',
  );
  assert.equal(c2.frames.filter((frame) => frame.type === 'control_request' && frame.request_id === mcpRequest.request_id).length, 1);
  c2.send({
    type: 'control_response',
    response: { subtype: 'success', request_id: mcpRequest.request_id, response: { ok: true } },
  });
  await c2.waitFor((frame) => frame.type === 'result' && frame.result === 'host:{"ok":true}', 5000, 'mcp result');

  c2.send(userFrame('unknownreq please'));
  const unknownRequest = await c2.waitFor(
    (frame) => frame.type === 'control_request' && frame.request?.subtype === 'future_control',
    5000,
    'future_control request',
  );
  c2.send({
    type: 'control_response',
    response: { subtype: 'success', request_id: unknownRequest.request_id, response: { ack: true } },
  });
  await c2.waitFor((frame) => frame.type === 'result' && frame.result === 'unknown:{"ack":true}', 5000, 'unknown result');
});

test('control_cancel_request clears pending, emits canceled, and ignores late responses', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  const parseFrame = (message) => {
    if (message.type !== 'frame') return null;
    try { return JSON.parse(message.frame); } catch { return null; }
  };

  const c1 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => c1.kill());
  const initResponse = await initializeClient(c1, 'init-1');
  const providerId = initResponse.response.response.session_state.session_id;

  const raw = new ProtocolClient(daemon.socketPath);
  t.after(() => raw.close());
  raw.send({
    type: 'attach',
    protocol: 2,
    realBinary: fakeWorkerPath,
    args: ['--resume', providerId],
    cwd: repoRoot,
    env: { ...process.env, FAKE_STATE_FILE: stateFile, PATH: process.env.PATH, DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1' },
  });
  await raw.waitFor((message) => message.type === 'attach_ok', 5000, 'raw attach_ok');
  raw.send({ type: 'client_frame', frame: JSON.stringify(initFrame('init-raw')) });
  await raw.waitFor((message) => {
    const frame = parseFrame(message);
    return frame?.type === 'control_response' && frame.response?.request_id === 'init-raw';
  }, 5000, 'raw init response');

  c1.send(userFrame('cancelreq please'));
  const request = await c1.waitFor(
    (frame) => frame.type === 'control_request' && frame.request?.subtype === 'can_use_tool' && frame.request?.tool_name === 'Write',
    5000,
    'cancel request',
  );
  const requestId = request.request_id;
  await c1.waitFor((frame) => frame.type === 'control_cancel_request' && frame.request_id === requestId, 5000, 'cancel frame');
  await raw.waitFor((message) => {
    const frame = parseFrame(message);
    return frame?.type === 'control_cancel_request' && frame.request_id === requestId;
  }, 5000, 'cancel frame on raw');
  const resolved = await raw.waitFor((message) => message.type === 'pending_resolved' && message.requestId === requestId, 5000, 'pending_resolved canceled');
  assert.equal(resolved.outcome, 'canceled');
  assert.equal(resolved.resolvedBy, 'cancel');
  assert.equal(typeof resolved.resolvedAt, 'number');

  c1.send({
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: requestId,
      response: { behavior: 'allow', updatedInput: request.request.input, toolUseID: request.request.tool_use_id },
    },
  });
  await delay(80);
  assert.equal(readState(stateFile).filter((item) => item.event === 'control_response' && item.requestId === requestId).length, 0);
  assert.equal(readState(stateFile).filter((item) => item.event === 'result').length, 0);

  const c2 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--resume', providerId] });
  t.after(() => c2.kill());
  await initializeClient(c2, 'init-2');
  await delay(100);
  assert.equal(c2.frames.filter((frame) => frame.type === 'control_request' && frame.request_id === requestId).length, 0);
});

test('replayActivePending replays unresolved host requests only once', () => {
  const { session, conn, writes } = makeCaptureSession();
  session.handleWorkerLine(JSON.stringify({
    type: 'control_request',
    request_id: 'h1',
    request: { subtype: 'hook_callback', callback_id: 'hook_0', input: {} },
  }));
  session.handleWorkerLine(JSON.stringify({
    type: 'control_request',
    request_id: 'u1',
    request: { subtype: 'future_control', payload: { value: 1 } },
  }));
  session.handleWorkerLine(JSON.stringify({
    type: 'control_request',
    request_id: 'c1',
    request: { subtype: 'hook_callback', input: {} },
  }));
  session.handleWorkerLine(JSON.stringify({ type: 'control_cancel_request', request_id: 'c1' }));
  session.handleWorkerLine(JSON.stringify({
    type: 'control_request',
    request_id: 'r1',
    request: { subtype: 'hook_callback', input: {} },
  }));
  session.handleWorkerLine(JSON.stringify({
    type: 'control_response',
    response: { subtype: 'success', request_id: 'r1', response: {} },
  }));
  const unknownView = session.pendingViews().find((view) => view.request_id === 'u1');
  assert.equal(unknownView.kind, 'unknown');
  assert.equal(unknownView.answerable_in_web, false);

  session.detach(conn);
  session.attach(conn);
  writes.length = 0;
  session.replayActivePending(conn);
  const frames = writes.filter((message) => message.type === 'frame');
  assert.deepEqual(frames.map((message) => JSON.parse(message.frame).request_id).sort(), ['h1', 'u1']);
  const countAfterFirst = writes.filter((message) => message.type === 'frame').length;
  session.replayActivePending(conn);
  assert.equal(writes.filter((message) => message.type === 'frame').length, countAfterFirst);
  assert.ok(session.pending.get('c1').canceled);
  assert.ok(session.pending.get('r1').resolved);
});

test('list_pending returns canonical views on attached and unattached connections', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c1 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => c1.kill());
  const initResponse = await initializeClient(c1, 'init-1');
  const providerId = initResponse.response.response.session_state.session_id;
  c1.send(userFrame('perm please'));
  const request = await c1.waitFor(
    (frame) => frame.type === 'control_request' && frame.request?.subtype === 'can_use_tool' && frame.request?.tool_name === 'Write',
    5000,
    'permission control request',
  );

  const raw = new ProtocolClient(daemon.socketPath);
  t.after(() => raw.close());
  raw.send({ type: 'session_info', request_id: 'si-1', providerSessionId: providerId });
  const info = await raw.waitFor((message) => message.type === 'session_info' && message.request_id === 'si-1', 5000, 'session_info');
  const sessionId = info.session.id;

  raw.send({ type: 'list_pending', request_id: 'lp-1', sessionId });
  const list = await raw.waitFor((message) => message.type === 'pending_list' && message.request_id === 'lp-1', 5000, 'pending_list');
  assert.equal(list.sessionId, sessionId);
  assert.equal(list.pending.length, 1);
  const view = list.pending[0];
  assert.equal(view.request_id, request.request_id);
  assert.equal(view.type, 'control_request');
  assert.equal(view.subtype, 'can_use_tool');
  assert.equal(view.kind, 'permission');
  assert.equal(view.answerable_in_web, true);
  assert.equal(view.tool_name, 'Write');
  assert.equal(view.tool_use_id, request.request.tool_use_id);
  assert.deepEqual(view.input, request.request.input);
  assert.equal(typeof view.created_at, 'string');
  assert.ok(!Number.isNaN(Date.parse(view.created_at)));

  raw.send({ type: 'list_pending', request_id: 'lp-2', providerSessionId: providerId });
  const byProvider = await raw.waitFor((message) => message.type === 'pending_list' && message.request_id === 'lp-2', 5000, 'pending_list by provider id');
  assert.equal(byProvider.sessionId, sessionId);
  assert.deepEqual(byProvider.pending, list.pending);

  raw.send({ type: 'list_pending', request_id: 'lp-404', sessionId: 'not-a-session' });
  const missing = await raw.waitFor((message) => message.type === 'error' && message.request_id === 'lp-404', 5000, 'pending_list error');
  assert.match(missing.message, /not found/);

  raw.send({
    type: 'attach',
    protocol: 2,
    realBinary: fakeWorkerPath,
    args: ['--resume', providerId],
    cwd: repoRoot,
    env: { ...process.env, FAKE_STATE_FILE: stateFile, PATH: process.env.PATH, DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1' },
  });
  await raw.waitFor((message) => message.type === 'attach_ok', 5000, 'raw attach_ok');
  raw.send({ type: 'list_pending', request_id: 'lp-attached', sessionId });
  const attachedList = await raw.waitFor((message) => message.type === 'pending_list' && message.request_id === 'lp-attached', 5000, 'attached pending_list');
  assert.equal(attachedList.pending.length, 1);

  c1.send({
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: request.request_id,
      response: {
        behavior: 'allow',
        updatedInput: request.request.input,
        toolUseID: request.request.tool_use_id,
      },
    },
  });
  await c1.waitFor((frame) => frame.type === 'result' && frame.result === 'perm:allow', 5000, 'permission result');

  raw.send({ type: 'list_pending', request_id: 'lp-3', sessionId });
  const afterList = await raw.waitFor((message) => message.type === 'pending_list' && message.request_id === 'lp-3', 5000, 'pending_list after');
  assert.deepEqual(afterList.pending, []);
});

test('malformed control_response envelopes are rejected and never written to the worker', () => {
  const { session, conn, writtenToWorker, logLines } = makeCaptureSession();
  session.handleWorkerLine(JSON.stringify({
    type: 'control_request',
    request_id: 'p1',
    request: { subtype: 'can_use_tool', tool_name: 'Write', tool_use_id: 'call-1', input: { file_path: '/tmp/a' } },
  }));

  const missingResponse = session.handleClientFrame(conn, JSON.stringify({ type: 'control_response' }));
  assert.equal(missingResponse.status, 'invalid');
  assert.equal(missingResponse.reason, 'invalid control_response envelope');
  assert.equal(writtenToWorker.length, 0);

  const nonStringId = session.handleClientFrame(conn, JSON.stringify({
    type: 'control_response',
    response: { subtype: 'success', request_id: 123, response: { behavior: 'allow' } },
  }));
  assert.equal(nonStringId.status, 'invalid');
  assert.equal(nonStringId.reason, 'invalid control_response envelope');
  assert.equal(writtenToWorker.length, 0);

  assert.ok(logLines.some((line) => /control_response_invalid/.test(line) && line.includes('reason=invalid control_response envelope')));
  assert.ok(session.pendingViews().some((view) => view.request_id === 'p1'));
});

test('answering or resolving a prompt cancels the prompt on all clients', () => {
  const { session, conn, writes } = makeCaptureSession();
  const writes2 = [];
  const conn2 = {
    id: 8,
    socket: {
      destroyed: false,
      writable: true,
      write(chunk) { writes2.push(JSON.parse(chunk)); },
      destroy() {},
      end() {},
    },
  };
  session.attach(conn2);
  writes2.length = 0;

  session.handleWorkerLine(JSON.stringify({
    type: 'control_request',
    request_id: 'p1',
    request: { subtype: 'can_use_tool', tool_name: 'Write', tool_use_id: 'call-1', input: {} },
  }));
  writes.length = 0;
  writes2.length = 0;

  const answer = { type: 'control_response', response: { subtype: 'success', request_id: 'p1', response: { behavior: 'allow' } } };
  assert.deepEqual(session.handleClientControlResponse(conn, JSON.stringify(answer), answer), { status: 'accepted' });
  const cancelsFor = (list) => list
    .filter((message) => message.type === 'frame')
    .map((message) => JSON.parse(message.frame))
    .filter((frame) => frame.type === 'control_cancel_request' && frame.request_id === 'p1');
  assert.equal(cancelsFor(writes2).length, 1);
  assert.equal(cancelsFor(writes).length, 1);

  session.handleWorkerLine(JSON.stringify({
    type: 'control_request',
    request_id: 'p2',
    request: { subtype: 'can_use_tool', tool_name: 'Write', input: {} },
  }));
  writes.length = 0;
  writes2.length = 0;
  session.handleWorkerLine(JSON.stringify({
    type: 'control_response',
    response: { subtype: 'success', request_id: 'p2', response: { behavior: 'allow' } },
  }));
  const cancelsP2 = (list) => list
    .filter((message) => message.type === 'frame')
    .map((message) => JSON.parse(message.frame))
    .filter((frame) => frame.type === 'control_cancel_request' && frame.request_id === 'p2');
  assert.equal(cancelsP2(writes).length, 1);
  assert.equal(cancelsP2(writes2).length, 1);
});

test('replayed AskUserQuestion answer text resolves pending prompt without forwarding user text', () => {
  const { session, conn, writes, writtenToWorker, logLines } = makeCaptureSession();
  session.handleWorkerLine(JSON.stringify({
    type: 'control_request',
    request_id: 'q1',
    request: {
      subtype: 'can_use_tool',
      tool_name: 'AskUserQuestion',
      tool_use_id: 'call-q',
      input: {
        questions: [{ question: 'Reload replay test?', header: 'T', multiSelect: false, options: [{ label: 'Yes' }, { label: 'No' }] }],
      },
    },
  }));
  writes.length = 0;
  const userFrame = {
    type: 'user',
    session_id: '',
    message: {
      role: 'user',
      content: [{ type: 'text', text: 'Answering your earlier question "Reload replay test?": Yes' }],
    },
    parent_tool_use_id: null,
  };
  const result = session.handleClientFrame(conn, JSON.stringify(userFrame));
  assert.deepEqual(result, { status: 'accepted' });
  assert.equal(writtenToWorker.length, 1);
  const written = JSON.parse(writtenToWorker[0]);
  assert.equal(written.type, 'control_response');
  assert.equal(written.response.request_id, 'q1');
  assert.equal(written.response.response.behavior, 'allow');
  assert.deepEqual(written.response.response.updatedInput.answers, { 'Reload replay test?': 'Yes' });
  assert.equal(written.response.response.toolUseID, 'call-q');
  assert.equal(session.pendingViews().length, 0);
  assert.ok(writes.some((message) => message.type === 'pending_resolved' && message.outcome === 'answered'));
  const cancelFrames = writes
    .filter((message) => message.type === 'frame')
    .map((message) => JSON.parse(message.frame))
    .filter((frame) => frame.type === 'control_cancel_request' && frame.request_id === 'q1');
  assert.ok(cancelFrames.length >= 1);
  assert.ok(logLines.some((line) => /replayed_question_answer /.test(line) && line.includes('request=q1')));
});

test('replayed multi-question answer text maps structured answers', () => {
  const { session, conn, writtenToWorker } = makeCaptureSession();
  session.handleWorkerLine(JSON.stringify({
    type: 'control_request',
    request_id: 'q2',
    request: {
      subtype: 'can_use_tool',
      tool_name: 'AskUserQuestion',
      tool_use_id: 'call-q2',
      input: {
        questions: [
          { question: 'Color?', multiSelect: false, options: [{ label: 'Red' }, { label: 'Blue' }] },
          { question: 'Toppings?', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }] },
        ],
      },
    },
  }));
  const userFrame = {
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'text', text: 'Answering your earlier questions: - "Color?": Blue - "Toppings?": A,C' }],
    },
  };
  const result = session.handleClientFrame(conn, JSON.stringify(userFrame));
  assert.deepEqual(result, { status: 'accepted' });
  const written = JSON.parse(writtenToWorker[0]);
  assert.deepEqual(written.response.response.updatedInput.answers, { 'Color?': 'Blue', 'Toppings?': ['A', 'C'] });
});

test('late replayed question answer text is ignored after prompt resolution', () => {
  const { session, conn, writtenToWorker, logLines } = makeCaptureSession();
  session.handleWorkerLine(JSON.stringify({
    type: 'control_request',
    request_id: 'q3',
    request: {
      subtype: 'can_use_tool',
      tool_name: 'AskUserQuestion',
      tool_use_id: 'call-q3',
      input: {
        questions: [{ question: 'Reload?', multiSelect: false, options: [{ label: 'Yes' }, { label: 'No' }] }],
      },
    },
  }));
  const answer = {
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: 'q3',
      response: {
        behavior: 'allow',
        updatedInput: { questions: [{ question: 'Reload?' }], answers: { 'Reload?': 'Yes' } },
        toolUseID: 'call-q3',
      },
    },
  };
  assert.deepEqual(session.handleClientControlResponse(conn, JSON.stringify(answer), answer), { status: 'accepted' });
  writtenToWorker.length = 0;
  const userFrame = {
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'text', text: 'Answering your earlier question "Reload?": Yes' }],
    },
  };
  const result = session.handleClientFrame(conn, JSON.stringify(userFrame));
  assert.deepEqual(result, { status: 'ignored' });
  assert.equal(writtenToWorker.length, 0);
  assert.ok(logLines.some((line) => /replayed_question_answer_ignored /.test(line)));
});

test('worker write failure leaves the prompt pending and does not broadcast resolution', () => {
  const { session, conn, writes, writtenToWorker, logLines } = makeCaptureSession();
  session.handleWorkerLine(JSON.stringify({
    type: 'control_request',
    request_id: 'p1',
    request: { subtype: 'can_use_tool', tool_name: 'Write', tool_use_id: 'call-1', input: { file_path: '/tmp/a' } },
  }));
  writes.length = 0;
  session.worker.killed = true;

  const frame = { type: 'control_response', response: { subtype: 'success', request_id: 'p1', response: { behavior: 'allow' } } };
  const result = session.handleClientControlResponse(conn, JSON.stringify(frame), frame);
  assert.equal(result.status, 'ignored');
  assert.equal(result.reason, 'worker unavailable');
  assert.equal(writtenToWorker.length, 0);
  assert.ok(session.pendingViews().some((view) => view.request_id === 'p1'));
  assert.equal(writes.filter((message) => message.type === 'pending_resolved').length, 0);
  assert.ok(logLines.some((line) => /control_response_write_failed/.test(line) && line.includes('request=p1')));
});

test('list_pending marks dialog and host control requests as not answerable in web', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c1 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => c1.kill());
  const initResponse = await initializeClient(c1, 'init-1');
  const providerId = initResponse.response.response.session_state.session_id;
  c1.send(userFrame('dialog please'));
  const dialog = await c1.waitFor(
    (frame) => frame.type === 'control_request' && frame.request?.subtype === 'request_user_dialog',
    5000,
    'dialog request',
  );
  c1.send(userFrame('hook please'));
  const hook = await c1.waitFor(
    (frame) => frame.type === 'control_request' && frame.request?.subtype === 'hook_callback',
    5000,
    'hook request',
  );

  const raw = new ProtocolClient(daemon.socketPath);
  t.after(() => raw.close());
  raw.send({ type: 'session_info', request_id: 'si-1', providerSessionId: providerId });
  const info = await raw.waitFor((message) => message.type === 'session_info' && message.request_id === 'si-1', 5000, 'session_info');
  raw.send({ type: 'list_pending', request_id: 'lp-1', sessionId: info.session.id });
  const list = await raw.waitFor((message) => message.type === 'pending_list' && message.request_id === 'lp-1', 5000, 'pending_list');
  assert.equal(list.pending.length, 2);
  const dialogView = list.pending.find((view) => view.request_id === dialog.request_id);
  const hookView = list.pending.find((view) => view.request_id === hook.request_id);
  assert.equal(dialogView.kind, 'dialog');
  assert.equal(dialogView.answerable_in_web, false);
  assert.equal(hookView.kind, 'host');
  assert.equal(hookView.answerable_in_web, false);
});

test('duplicate and unknown control_cancel_request frames log control_cancel_ignored', () => {
  const { session, logLines } = makeCaptureSession();
  session.handleWorkerLine(JSON.stringify({
    type: 'control_request',
    request_id: 'h1',
    request: { subtype: 'hook_callback', input: {} },
  }));
  session.handleWorkerLine(JSON.stringify({ type: 'control_cancel_request', request_id: 'h1' }));
  session.handleWorkerLine(JSON.stringify({ type: 'control_cancel_request', request_id: 'h1' }));
  session.handleWorkerLine(JSON.stringify({ type: 'control_cancel_request', request_id: 'missing' }));
  const ignored = logLines.filter((line) => /control_cancel_ignored/.test(line));
  assert.equal(ignored.length, 2);
  assert.ok(ignored.some((line) => line.includes('request=h1')));
  assert.ok(ignored.some((line) => line.includes('request=missing')));
});

test('initialize response injects bgs and refreshes commands_changed', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  const original = [
    { name: 'compact', description: 'Free up context', builtin: true },
    { name: 'bg', description: 'Background', builtin: true },
  ];
  const c1 = new TestClient({
    socketPath: daemon.socketPath,
    stateFile,
    args: ['--setting-sources=local'],
    env: { FAKE_INIT_COMMANDS_JSON: JSON.stringify(original) },
  });
  t.after(() => c1.kill());

  const initResponse = await initializeClient(c1, 'init-1');
  const commands = initResponse.response.response.commands;
  assert.ok(Array.isArray(commands));
  assert.equal(commands.length, 3);
  assert.deepEqual(commands.slice(0, 2), original);
  assert.deepEqual(commands[2], BGS_COMMAND_DESCRIPTOR);
  assert.equal(commands[2].builtin, undefined);
  const providerId = initResponse.response.response.session_state.session_id;

  const isCommandsChanged = (frame) => frame.type === 'system'
    && frame.subtype === 'commands_changed'
    && Array.isArray(frame.commands);
  const firstChanged = await c1.waitFor(isCommandsChanged, 5000, 'commands_changed');
  assert.deepEqual(firstChanged.commands.slice(0, 2), original);
  assert.deepEqual(firstChanged.commands[2], BGS_COMMAND_DESCRIPTOR);
  assert.equal(firstChanged.commands.filter((command) => command.name === 'compact').length, 1);
  assert.equal(firstChanged.commands.filter((command) => command.name === 'bg').length, 1);
  assert.equal(firstChanged.commands.filter((command) => command.name === 'bgs').length, 1);
  assert.equal(typeof firstChanged.session_id, 'string');
  assert.equal(firstChanged.session_id, providerId || '');

  const secondInit = await initializeClient(c1, 'init-2');
  const secondCommands = secondInit.response.response.commands;
  assert.equal(secondCommands.filter((command) => command.name === 'bgs').length, 1);
  await waitFor(() => c1.frames.filter(isCommandsChanged).length >= 2, 5000, 'second commands_changed');

  c1.send({
    type: 'control_request',
    request_id: 'settings-1',
    request: { subtype: 'get_settings' },
  });
  const settingsResponse = await c1.waitFor(
    (frame) => frame.type === 'control_response' && frame.response?.request_id === 'settings-1',
    5000,
    'get_settings response',
  );
  assert.deepEqual(settingsResponse.response.response.commands, original);
  const changedCount = c1.frames.filter(isCommandsChanged).length;
  await delay(250);
  assert.equal(c1.frames.filter(isCommandsChanged).length, changedCount);
  assert.equal(
    readState(stateFile).filter((item) => item.event === 'unknown_client_frame' && item.frameType === 'control_request').length,
    0,
    'get_settings must be handled by the worker without unknown-frame fallback',
  );
});

test('initialize injection tolerates existing bgs and invalid command shapes', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  const aliasCommands = [{ name: 'other', aliases: ['bgs'], description: 'worker alias' }];
  const c1 = new TestClient({
    socketPath: daemon.socketPath,
    stateFile,
    args: ['--setting-sources=local'],
    env: { FAKE_INIT_COMMANDS_JSON: JSON.stringify(aliasCommands) },
  });
  t.after(() => c1.kill());
  const init1 = await initializeClient(c1, 'init-1');
  assert.deepEqual(init1.response.response.commands, aliasCommands);
  const changed = await c1.waitFor(
    (frame) => frame.type === 'system' && frame.subtype === 'commands_changed',
    5000,
    'commands_changed for alias list',
  );
  assert.deepEqual(changed.commands, aliasCommands);
  assert.match(daemon.readLog(), /bgs_command_inject_skipped .*reason=present/);

  const badCommands = { not: 'array' };
  const c2 = new TestClient({
    socketPath: daemon.socketPath,
    stateFile,
    args: ['--setting-sources=local'],
    env: { FAKE_INIT_COMMANDS_JSON: JSON.stringify(badCommands) },
  });
  t.after(() => c2.kill());
  const init2 = await initializeClient(c2, 'init-2');
  assert.deepEqual(init2.response.response.commands, badCommands);
  await delay(250);
  assert.equal(
    c2.frames.filter((frame) => frame.type === 'system' && frame.subtype === 'commands_changed').length,
    0,
  );
  assert.match(daemon.readLog(), /bgs_command_inject_skipped .*reason=shape/);
});

test('bgs commands emit full synthetic lifecycle to sender only and update visibility', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c1 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => c1.kill());
  const initResponse = await initializeClient(c1, 'init-1');
  const providerId = initResponse.response.response.session_state.session_id;
  await waitForCommandsChanged(c1, 1);

  const infoBefore = await getSessionInfo(daemon, providerId);
  assert.equal(infoBefore.bgsVisible, false);

  const c2 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--resume', providerId] });
  t.after(() => c2.kill());
  await initializeClient(c2, 'init-2');
  await waitForCommandsChanged(c1, 2);
  await waitForCommandsChanged(c2, 1);
  const c2Start = c2.frames.length;

  const start = c1.frames.length;
  c1.send(userFrameWithUuid('/bgs', 'cmd-1'));
  const seq = await (async () => {
    await waitFor(
      () => c1.frames.slice(start).some((frame) => frame.type === 'result' && frame.local_command === 'bgs'),
      5000,
      'bgs toggle result',
    );
    return c1.frames.slice(start, start + 6);
  })();
  assertBgsSequence(seq, {
    uuid: 'cmd-1',
    sessionId: providerId,
    feedback: 'bgs: on — visible in the web UI',
    args: '',
    text: '/bgs',
  });

  await delay(100);
  assert.equal(
    c2.frames.slice(c2Start).some((frame) => frame.type === 'command_lifecycle'
      || frame.local_command === 'bgs'
      || frame.local_command_run?.command === 'bgs'),
    false,
    'feedback must only go to the sender connection',
  );
  assert.equal(readState(stateFile).filter((entry) => entry.event === 'user_message').length, 0);
  assert.equal((await getSessionInfo(daemon, providerId)).bgsVisible, true);

  await sendBgsAndWait(c1, '/bgs on', 'cmd-2');
  const visibleResult = c1.frames.find((frame) => frame.local_command === 'bgs' && frame.user_message_uuid === 'cmd-2');
  assert.equal(visibleResult.result, 'bgs: on — visible in the web UI');
  const infoAfterOn = await getSessionInfo(daemon, providerId);
  assert.equal(infoAfterOn.bgsVisible, true);
  const updatedAt1 = infoAfterOn.updatedAt;

  await delay(10);
  await sendBgsAndWait(c1, '/bgs status', 'cmd-3');
  const statusResult = c1.frames.find((frame) => frame.local_command === 'bgs' && frame.user_message_uuid === 'cmd-3');
  assert.equal(statusResult.result, 'bgs: on — visible in the web UI');
  const infoAfterStatus = await getSessionInfo(daemon, providerId);
  assert.equal(infoAfterStatus.updatedAt, updatedAt1);
  assert.equal(infoAfterStatus.bgsVisible, true);

  await sendBgsAndWait(c1, '/bgs off', 'cmd-4');
  const offResult = c1.frames.find((frame) => frame.local_command === 'bgs' && frame.user_message_uuid === 'cmd-4');
  assert.equal(offResult.result, 'bgs: off — hidden from the web UI');
  assert.equal((await getSessionInfo(daemon, providerId)).bgsVisible, false);

  await sendBgsAndWait(c1, '/bgs', 'cmd-5');
  const toggleResult = c1.frames.find((frame) => frame.local_command === 'bgs' && frame.user_message_uuid === 'cmd-5');
  assert.equal(toggleResult.result, 'bgs: on — visible in the web UI');
  assert.equal((await getSessionInfo(daemon, providerId)).bgsVisible, true);

  const invalidSeq = await sendBgsAndWait(c1, '/bgs foo', 'cmd-6');
  assertBgsSequence(invalidSeq.slice(0, 6), {
    uuid: 'cmd-6',
    sessionId: providerId,
    feedback: 'bgs: usage: /bgs [on|off|status] (currently on)',
    args: 'foo',
    text: '/bgs foo',
  });
  assert.equal((await getSessionInfo(daemon, providerId)).bgsVisible, true);
  assert.equal(readState(stateFile).filter((entry) => entry.event === 'user_message').length, 0);

  c1.send(userFrameWithUuid('/bgsomething', 'cmd-7'));
  await waitFor(
    () => c1.frames.some((frame) => frame.type === 'result' && frame.result === 'echo:/bgsomething'),
    5000,
    'normal message echo result',
  );
  assert.ok(readState(stateFile).some((entry) => entry.event === 'user_message' && entry.text === '/bgsomething'));
  assert.equal((await getSessionInfo(daemon, providerId)).bgsVisible, true);
});

test('bgs on as first action with no provider session id uses empty session_id', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c1 = new TestClient({
    socketPath: daemon.socketPath,
    stateFile,
    args: ['--setting-sources=local'],
    env: { FAKE_INIT_NO_SESSION_STATE: '1' },
  });
  t.after(() => c1.kill());
  const initResponse = await initializeClient(c1, 'init-1');
  assert.equal(initResponse.response.response.session_state, undefined);
  await waitForCommandsChanged(c1, 1);

  const start = c1.frames.length;
  await sendBgsAndWait(c1, '/bgs on', 'first-1');
  const seq = c1.frames.slice(start, start + 6);
  assertBgsSequence(seq, {
    uuid: 'first-1',
    sessionId: '',
    feedback: 'bgs: on — visible in the web UI',
    args: 'on',
    text: '/bgs on',
  });
  assert.equal(readState(stateFile).filter((entry) => entry.event === 'user_message').length, 0);

  const raw = new ProtocolClient(daemon.socketPath);
  t.after(() => raw.close());
  raw.send({ type: 'list_sessions', request_id: 'ls-bgs' });
  const list = await raw.waitFor(
    (message) => message.type === 'session_list' && message.request_id === 'ls-bgs',
    5000,
    'session_list for bgs first action',
  );
  assert.equal(list.sessions.length, 1);
  assert.equal(list.sessions[0].bgsVisible, true);
});

test('bgs state persists across worker revive and resets hidden on a new daemon', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c1 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => c1.kill());
  const initResponse = await initializeClient(c1, 'init-1');
  const providerId = initResponse.response.response.session_state.session_id;
  await waitForCommandsChanged(c1, 1);
  await sendBgsAndWait(c1, '/bgs on', 'persist-1');
  assert.equal((await getSessionInfo(daemon, providerId)).bgsVisible, true);

  const firstPid = readState(stateFile).find((item) => item.event === 'start').pid;
  c1.endInput();
  await c1.waitExit();
  process.kill(firstPid, 'SIGKILL');
  await waitFor(() => daemon.readLog().includes('worker_exit'), 3000, 'worker exit');

  const c2 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--resume', providerId] });
  t.after(() => c2.kill());
  await initializeClient(c2, 'init-2');
  assert.equal((await getSessionInfo(daemon, providerId)).bgsVisible, true);

  daemon.proc.kill('SIGTERM');
  await new Promise((resolve) => daemon.proc.once('exit', resolve));

  const daemon2 = await startDaemon(t);
  t.after(() => {
    try { fs.rmSync(daemon2.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  const raw2 = new ProtocolClient(daemon2.socketPath);
  t.after(() => raw2.close());
  raw2.send({ type: 'list_sessions', request_id: 'ls2' });
  const emptyList = await raw2.waitFor(
    (message) => message.type === 'session_list' && message.request_id === 'ls2',
    5000,
    'empty session list after restart',
  );
  assert.equal(emptyList.sessions.length, 0);
  const stateFile2 = path.join(daemon2.dir, 'state.ndjson');
  const c3 = new TestClient({ socketPath: daemon2.socketPath, stateFile: stateFile2, args: ['--resume', providerId] });
  t.after(() => c3.kill());
  await initializeClient(c3, 'init-3');
  const info2 = await getSessionInfo(daemon2, providerId);
  assert.equal(info2.bgsVisible, false);
});

test('bgs off during an in-flight turn keeps the worker running and completes the turn', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c1 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => c1.kill());
  const initResponse = await initializeClient(c1, 'init-1');
  const providerId = initResponse.response.response.session_state.session_id;
  await waitForCommandsChanged(c1, 1);

  c1.send(userFrame('slow work'));
  await c1.waitFor(
    (frame) => frame.type === 'assistant' && frame.message?.content?.[0]?.text === 'slow-start',
    5000,
    'slow-start',
  );
  await sendBgsAndWait(c1, '/bgs off', 'mid-1');
  const offResult = c1.frames.find((frame) => frame.local_command === 'bgs' && frame.user_message_uuid === 'mid-1');
  assert.equal(offResult.result, 'bgs: off — hidden from the web UI');

  await waitFor(
    () => readState(stateFile).some((item) => item.event === 'result' && item.text === 'slow-done'),
    3000,
    'slow-done result',
  );
  const state = readState(stateFile);
  assert.ok(state.some((item) => item.event === 'result' && item.text === 'slow-done'));
  assert.equal(
    state.filter((item) => item.event === 'user_message' && String(item.text).startsWith('/bgs')).length,
    0,
  );
  const info = await getSessionInfo(daemon, providerId);
  assert.equal(info.bgsVisible, false);
  assert.equal(info.alive, true);
});

test('bgs log lines contain only action and visibility', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c1 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => c1.kill());
  await initializeClient(c1, 'init-1');
  await waitForCommandsChanged(c1, 1);
  await sendBgsAndWait(c1, '/bgs off', 'log-1');
  const log = daemon.readLog();
  assert.match(log, /bgs_command .*action=off visible=false/);
  assert.ok(!log.includes('/bgs off'), 'log must not contain raw command text');
  assert.ok(!log.includes('message content'), 'log must not contain message content');
});

test('bgs command sent with an IDE context block is intercepted and not forwarded', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  const c1 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => c1.kill());
  const initResponse = await initializeClient(c1, 'init-1');
  const providerId = initResponse.response.response.session_state.session_id;
  await waitForCommandsChanged(c1, 1);

  const frame = {
    type: 'user',
    session_id: '',
    uuid: 'ctx-1',
    parent_tool_use_id: null,
    message: {
      role: 'user',
      content: [
        {
          type: 'text',
          text: '<ide_opened_file>The user opened the file /home/user/ROADMAP.md in the IDE. This may or may not be related to the current task.</ide_opened_file>',
        },
        { type: 'text', text: '/bgs status' },
      ],
    },
  };
  const start = c1.frames.length;
  c1.send(frame);
  await waitFor(
    () => c1.frames.slice(start).some((f) => f.type === 'result' && f.local_command === 'bgs'),
    5000,
    'bgs result with IDE context',
  );
  const seq = c1.frames.slice(start, start + 6);
  assertBgsSequence(seq, {
    uuid: 'ctx-1',
    sessionId: providerId,
    feedback: 'bgs: off — hidden from the web UI',
    args: 'status',
    message: frame.message,
  });
  assert.equal(readState(stateFile).filter((entry) => entry.event === 'user_message').length, 0);
});

test('queued slash-command form /bgs/ is intercepted and not forwarded', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  const c1 = new TestClient({ socketPath: daemon.socketPath, stateFile, args: ['--setting-sources=local'] });
  t.after(() => c1.kill());
  const initResponse = await initializeClient(c1, 'init-1');
  const providerId = initResponse.response.response.session_state.session_id;
  await waitForCommandsChanged(c1, 1);

  const start = c1.frames.length;
  c1.send({
    type: 'user',
    session_id: '',
    uuid: 'queued-1',
    parent_tool_use_id: null,
    message: { role: 'user', content: '/bgs/ on' },
  });
  await waitFor(
    () => c1.frames.slice(start).some((frame) => frame.type === 'result' && frame.local_command === 'bgs'),
    5000,
    'queued bgs result',
  );
  const seq = c1.frames.slice(start, start + 6);
  assertBgsSequence(seq, {
    uuid: 'queued-1',
    sessionId: providerId,
    feedback: 'bgs: on — visible in the web UI',
    args: 'on',
    text: '/bgs/ on',
  });
  assert.equal(readState(stateFile).filter((entry) => entry.event === 'user_message').length, 0);
  assert.equal((await getSessionInfo(daemon, providerId)).bgsVisible, true);
});

test('live reattach with changed relevant env restarts worker with new env and resume id', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c1 = new TestClient({
    socketPath: daemon.socketPath,
    stateFile,
    args: ['--setting-sources=local'],
    env: { CSB_TEST_MARKER: 'secret-old-123' },
  });
  t.after(() => c1.kill());
  const init1 = await initializeClient(c1, 'init-1');
  const providerId = init1.response.response.session_state.session_id;
  c1.send(userFrame('pid'));
  const first = await c1.waitFor((frame) => frame.type === 'result' && String(frame.result).startsWith('pid='), 5000, 'first pid');
  const firstPid = Number(first.result.match(/pid=(\d+)/)[1]);
  c1.endInput();
  await c1.waitExit();

  assert.equal((await getSessionInfo(daemon, providerId)).alive, true);

  const c2 = new TestClient({
    socketPath: daemon.socketPath,
    stateFile,
    args: ['--resume', providerId],
    env: { CSB_TEST_MARKER: 'secret-new-456' },
  });
  t.after(() => c2.kill());
  await initializeClient(c2, 'init-2');
  c2.send(userFrame('pid'));
  const second = await c2.waitFor((frame) => frame.type === 'result' && String(frame.result).startsWith('pid='), 5000, 'second pid');
  const secondPid = Number(second.result.match(/pid=(\d+)/)[1]);
  assert.notEqual(secondPid, firstPid);

  const starts = readState(stateFile).filter((item) => item.event === 'start');
  assert.equal(starts.length, 2);
  assert.equal(starts[1].resume, providerId);
  assert.equal(starts[1].envMarker, 'secret-new-456');
  const log = daemon.readLog();
  assert.match(log, /worker_restart/);
  assert.match(log, /reason=env_changed/);
  assert.match(log, /CSB_TEST_MARKER/);
  assert.ok(!log.includes('secret-old-123'));
  assert.ok(!log.includes('secret-new-456'));
  c2.endInput();
  await c2.waitExit();
});

test('live reattach with volatile-only env differences does not restart and keeps pending prompt', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c1 = new TestClient({
    socketPath: daemon.socketPath,
    stateFile,
    args: ['--setting-sources=local'],
    env: { CSB_TEST_MARKER: 'marker-same', DIRENV_DIFF: 'd1' },
  });
  t.after(() => c1.kill());
  const init1 = await initializeClient(c1, 'init-1');
  const providerId = init1.response.response.session_state.session_id;
  c1.send(userFrame('perm please'));
  const pendingFrame = await c1.waitFor(
    (frame) => frame.type === 'control_request' && frame.request?.subtype === 'can_use_tool',
    5000,
    'pending permission request',
  );
  const infoBefore = await getSessionInfo(daemon, providerId);
  c1.endInput();
  await c1.waitExit();

  const c2 = new TestClient({
    socketPath: daemon.socketPath,
    stateFile,
    args: ['--resume', providerId],
    env: {
      CSB_TEST_MARKER: 'marker-same',
      DIRENV_DIFF: 'd2',
      VSCODE_PID: '42',
      CLAUDE_CODE_MESSAGING_TOKEN: 'tok',
      PWD: '/elsewhere',
      CLAUDE_CODE_SSE_PORT: '55',
    },
  });
  t.after(() => c2.kill());
  await initializeClient(c2, 'init-2');
  const replayed = await c2.waitFor(
    (frame) => frame.type === 'control_request' && frame.request_id === pendingFrame.request_id,
    5000,
    'replayed pending permission request',
  );
  assert.equal(replayed.request_id, pendingFrame.request_id);
  const starts = readState(stateFile).filter((item) => item.event === 'start');
  assert.equal(starts.length, 1);
  const infoAfter = await getSessionInfo(daemon, providerId);
  assert.equal(infoAfter.pid, infoBefore.pid);
  assert.equal(infoAfter.pendingRequests, 1);
  c2.endInput();
  await c2.waitExit();
});

test('restartWorkerForAttach skips restart when provider session id is missing', async (t) => {
  const dir = makeTempDir();
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  const logs = [];
  const daemonStub = { maxLineBytes: 1024 * 1024, log: (message) => logs.push(message) };
  const session = new Session(daemonStub, {
    id: 's1',
    realBinary: fakeWorkerPath,
    args: ['--setting-sources=local'],
    cwd: dir,
    env: {},
    providerSessionId: null,
  });
  t.after(() => session.stop());
  session.startWorker();
  await delay(100);
  const pid = session.workerPid;
  const result = await session.restartWorkerForAttach({
    realBinary: fakeWorkerPath,
    args: [],
    env: { CSB_TEST_MARKER: 'x', PATH: process.env.PATH },
    cwd: dir,
  });
  assert.equal(result, false);
  assert.equal(session.workerPid, pid);
  assert.ok(logs.some((line) => line.includes('worker_restart_skipped') && line.includes('reason=no_provider_session_id')));
  await session.stop();
});

test('bgsVisible is preserved across env-change restart', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c1 = new TestClient({
    socketPath: daemon.socketPath,
    stateFile,
    args: ['--setting-sources=local'],
    env: { CSB_TEST_MARKER: 'bgs-one' },
  });
  t.after(() => c1.kill());
  const init1 = await initializeClient(c1, 'init-1');
  const providerId = init1.response.response.session_state.session_id;
  await sendBgsAndWait(c1, '/bgs on', 'bgs-env-1');
  assert.equal((await getSessionInfo(daemon, providerId)).bgsVisible, true);
  c1.endInput();
  await c1.waitExit();

  const c2 = new TestClient({
    socketPath: daemon.socketPath,
    stateFile,
    args: ['--resume', providerId],
    env: { CSB_TEST_MARKER: 'bgs-two' },
  });
  t.after(() => c2.kill());
  await initializeClient(c2, 'init-2');
  assert.equal((await getSessionInfo(daemon, providerId)).bgsVisible, true);
  assert.equal(readState(stateFile).filter((item) => item.event === 'start').length, 2);
  c2.endInput();
  await c2.waitExit();
});

test('control response is ignored while the worker is restarting', () => {
  const daemonStub = { maxLineBytes: 1024 * 1024, log: () => {} };
  const session = new Session(daemonStub, {
    id: 's1',
    realBinary: fakeWorkerPath,
    args: [],
    cwd: process.cwd(),
    env: {},
    providerSessionId: 'p1',
  });
  session.pending.set('req-1', { requestId: 'req-1', resolved: false, canceled: false });
  session.restarting = true;
  const result = session.handleClientControlResponse(
    { id: 'c1', socket: null },
    '{}',
    { type: 'control_response', response: { request_id: 'req-1' } },
  );
  assert.deepEqual(result, { status: 'ignored', reason: 'worker restarting' });
  assert.equal(session.pending.get('req-1').resolved, false);
});

test('runExclusive serializes callbacks and recovers after rejection', async () => {
  const daemonStub = { maxLineBytes: 1024 * 1024, log: () => {} };
  const session = new Session(daemonStub, {
    id: 's1',
    realBinary: fakeWorkerPath,
    args: [],
    cwd: process.cwd(),
    env: {},
    providerSessionId: 'p1',
  });
  const order = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const p1 = session.runExclusive(async () => {
    order.push('a-start');
    await gate;
    order.push('a-end');
    return 'a';
  });
  const p2 = session.runExclusive(async () => {
    order.push('b');
    return 'b';
  });
  await delay(20);
  assert.deepEqual(order, ['a-start']);
  release();
  assert.deepEqual(await Promise.all([p1, p2]), ['a', 'b']);
  assert.deepEqual(order, ['a-start', 'a-end', 'b']);
  await assert.rejects(session.runExclusive(async () => { throw new Error('boom'); }), /boom/);
  assert.equal(await session.runExclusive(async () => 'ok'), 'ok');
});

test('transcript-location env changes do not trigger restart and are preserved on restart', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c1 = new TestClient({
    socketPath: daemon.socketPath,
    stateFile,
    args: ['--setting-sources=local'],
    env: { CLAUDE_CONFIG_DIR: '/cfg-a', CSB_TEST_MARKER: 'same' },
  });
  t.after(() => c1.kill());
  const init1 = await initializeClient(c1, 'init-1');
  const providerId = init1.response.response.session_state.session_id;
  c1.endInput();
  await c1.waitExit();

  const c2 = new TestClient({
    socketPath: daemon.socketPath,
    stateFile,
    args: ['--resume', providerId],
    env: { CLAUDE_CONFIG_DIR: '/cfg-b', CSB_TEST_MARKER: 'same' },
  });
  t.after(() => c2.kill());
  await initializeClient(c2, 'init-2');
  assert.equal(readState(stateFile).filter((item) => item.event === 'start').length, 1);
  assert.match(daemon.readLog(), /transcript_env_mismatch/);
  assert.match(daemon.readLog(), /name=CLAUDE_CONFIG_DIR/);

  const c3 = new TestClient({
    socketPath: daemon.socketPath,
    stateFile,
    args: ['--resume', providerId],
    env: { CLAUDE_CONFIG_DIR: '/cfg-b', CSB_TEST_MARKER: 'changed' },
  });
  t.after(() => c3.kill());
  await initializeClient(c3, 'init-3');
  const starts = readState(stateFile).filter((item) => item.event === 'start');
  assert.equal(starts.length, 2);
  assert.equal(starts[1].envMarker, 'changed');
  assert.equal(starts[1].envConfigDir, '/cfg-a');
  const log = daemon.readLog();
  assert.match(log, /worker_restart/);
  const restartLine = log.split('\n').find((line) => line.includes('worker_restart')) || '';
  assert.match(restartLine, /CSB_TEST_MARKER/);
  assert.ok(!restartLine.includes('CLAUDE_CONFIG_DIR'));
  assert.ok(!log.includes('/cfg-a'));
  assert.ok(!log.includes('/cfg-b'));
  c3.endInput();
  await c3.waitExit();
});

const fallbackChildPath = path.join(__dirname, 'fixtures', 'fallback-child.mjs');

function spawnFallbackWrapper(t, { args = [], env = {}, realBinary = fallbackChildPath }) {
  const dir = makeTempDir();
  const socketPath = path.join(dir, 'missing.sock');
  const stdoutChunks = [];
  let stderr = '';
  const proc = spawn('/bin/bash', [wrapperPath, realBinary, ...args], {
    env: {
      ...process.env,
      CSB_SOCKET: socketPath,
      CSB_DAEMON_AUTOSTART: '0',
      CSB_STATE_DIR: dir,
      CSB_DIRENV_LOAD: '/nonexistent/csb-direnv-load.sh',
      CSB_NODE: process.execPath,
      ...env,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
  proc.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  const closed = new Promise((resolve) => {
    proc.on('close', (code, signal) => resolve({ code, signal }));
  });
  t.after(() => {
    try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return {
    dir,
    socketPath,
    proc,
    closed,
    stdout: () => Buffer.concat(stdoutChunks),
    stderr: () => stderr,
  };
}

test('wrapper falls back to direct exec when daemon missing and autostart disabled', async (t) => {
  const marker = path.join(makeTempDir(), 'child-started');
  t.after(() => {
    try { fs.rmSync(path.dirname(marker), { recursive: true, force: true }); } catch { /* ignore */ }
  });
  const w = spawnFallbackWrapper(t, { args: ['--echo'], env: { FALLBACK_MARKER: marker } });
  const input = Buffer.from('{"type":"user","message":"early"}\r\n\n{"x":1}\n', 'utf8');
  w.proc.stdin.write(input);
  w.proc.stdin.end();
  const { code, signal } = await w.closed;
  assert.equal(signal, null);
  assert.equal(code, 0);
  assert.deepEqual(w.stdout(), input);
  const stderr = w.stderr();
  assert.equal((stderr.match(/running without bridge features/g) || []).length, 1);
  assert.ok(!stderr.includes('failed to connect to daemon'));
  assert.ok(!fs.existsSync(w.socketPath));
  assert.ok(!fs.existsSync(`${w.socketPath}.lock`));
  assert.ok(fs.existsSync(marker));
});

test('wrapper fallback propagates child exit code', async (t) => {
  const w = spawnFallbackWrapper(t, { args: ['--echo'], env: { FALLBACK_EXIT_CODE: '7' } });
  w.proc.stdin.end();
  const { code, signal } = await w.closed;
  assert.equal(signal, null);
  assert.equal(code, 7);
  assert.equal((w.stderr().match(/running without bridge features/g) || []).length, 1);
});

test('wrapper fallback propagates child signal death as same signal', async (t) => {
  const w = spawnFallbackWrapper(t, { args: ['--self-signal', 'SIGTERM'] });
  w.proc.stdin.write('{"type":"ping"}\n');
  const { code, signal } = await w.closed;
  assert.equal(code, null);
  assert.equal(signal, 'SIGTERM');
  assert.equal((w.stderr().match(/running without bridge features/g) || []).length, 1);
});

test('wrapper fallback forwards SIGTERM to child', async (t) => {
  const w = spawnFallbackWrapper(t, { args: ['--term-marker'] });
  await waitFor(() => w.stderr().includes('child-ready'), 3000, 'fallback child ready');
  w.proc.kill('SIGTERM');
  const { code, signal } = await w.closed;
  assert.equal(signal, null);
  assert.equal(code, 0);
  assert.match(w.stderr(), /child-got-sigterm/);
  assert.equal((w.stderr().match(/running without bridge features/g) || []).length, 1);
});

test('wrapper fallback preserves input ended before connection failure', async (t) => {
  const w = spawnFallbackWrapper(t, { args: ['--echo'] });
  const input = Buffer.from('{"type":"control_request"}\n', 'utf8');
  w.proc.stdin.write(input);
  w.proc.stdin.end();
  const { code, signal } = await w.closed;
  assert.equal(signal, null);
  assert.equal(code, 0);
  assert.deepEqual(w.stdout(), input);
});

test('wrapper does not fall back when daemon handshake returns an error', async (t) => {
  const dir = makeTempDir();
  const socketPath = path.join(dir, 'sock');
  const marker = path.join(dir, 'child-started');
  const server = net.createServer((socket) => {
    socket.write(`${JSON.stringify({ type: 'error', message: 'protocol mismatch' })}\n`);
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  t.after(() => {
    try { server.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  const w = spawnFallbackWrapper(t, {
    args: ['--echo'],
    env: { CSB_SOCKET: socketPath, FALLBACK_MARKER: marker },
  });
  const { code } = await w.closed;
  assert.equal(code, 1);
  assert.equal(w.stdout().length, 0);
  assert.match(w.stderr(), /csb-bridge:/);
  assert.ok(!w.stderr().includes('running without bridge features'));
  assert.ok(!fs.existsSync(marker));
});

test('wrapper enforces CSB_MAX_LINE_BYTES without falling back when connected', async (t) => {
  const dir = makeTempDir();
  const socketPath = path.join(dir, 'sock');
  const marker = path.join(dir, 'child-started');
  const sockets = [];
  const server = net.createServer((socket) => {
    sockets.push(socket);
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    try { server.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  const w = spawnFallbackWrapper(t, {
    args: ['--echo'],
    env: { CSB_SOCKET: socketPath, CSB_MAX_LINE_BYTES: '16', FALLBACK_MARKER: marker },
  });
  w.proc.stdin.write(Buffer.from('x'.repeat(32), 'utf8'));
  const { code } = await w.closed;
  assert.equal(code, 1);
  assert.match(w.stderr(), /input line exceeded/);
  assert.equal(w.stdout().length, 0);
  assert.ok(!fs.existsSync(marker));
});

test('live env-change restart finalizes old worker even when a grandchild holds pipes', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c1 = new TestClient({
    socketPath: daemon.socketPath,
    stateFile,
    args: ['--setting-sources=local'],
    env: { CSB_TEST_MARKER: 'old', FAKE_GRANDCHILD_MS: '3000' },
  });
  t.after(() => c1.kill());
  const init1 = await initializeClient(c1, 'init-1');
  const providerId = init1.response.response.session_state.session_id;
  c1.send(userFrame('perm please'));
  const pendingFrame = await c1.waitFor(
    (frame) => frame.type === 'control_request' && frame.request?.subtype === 'can_use_tool',
    5000,
    'pending permission request',
  );
  const firstStart = readState(stateFile).find((item) => item.event === 'start');

  const startedAt = Date.now();
  const c2 = new TestClient({
    socketPath: daemon.socketPath,
    stateFile,
    args: ['--resume', providerId],
    env: { CSB_TEST_MARKER: 'new' },
  });
  t.after(() => c2.kill());
  await initializeClient(c2, 'init-2');
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 1500, `restart took ${elapsed}ms waiting for old worker stdio close`);

  const starts = readState(stateFile).filter((item) => item.event === 'start');
  assert.equal(starts.length, 2);
  assert.notEqual(starts[1].pid, firstStart.pid);
  assert.equal(starts[1].envMarker, 'new');
  const info = await getSessionInfo(daemon, providerId);
  assert.equal(info.pendingRequests, 0);
  assert.ok(!c2.frames.some((frame) => frame.type === 'control_request' && frame.request_id === pendingFrame.request_id));
  const c1Exit = await c1.waitExit(3000);
  assert.ok(c1Exit);
  assert.match(daemon.readLog(), /worker_exit/);
  c2.endInput();
  await c2.waitExit();
});

test('live reattach with only a cwd change restarts worker using latest cwd', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  const dirA = fs.mkdtempSync(path.join(daemon.dir, 'a-'));
  const dirB = fs.mkdtempSync(path.join(daemon.dir, 'b-'));
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c1 = new TestClient({
    socketPath: daemon.socketPath,
    stateFile,
    args: ['--setting-sources=local'],
    cwd: dirA,
    env: { CSB_TEST_MARKER: 'same' },
  });
  t.after(() => c1.kill());
  const init1 = await initializeClient(c1, 'init-1');
  const providerId = init1.response.response.session_state.session_id;
  c1.endInput();
  await c1.waitExit();

  const c2 = new TestClient({
    socketPath: daemon.socketPath,
    stateFile,
    args: ['--resume', providerId],
    cwd: dirB,
    env: { CSB_TEST_MARKER: 'same' },
  });
  t.after(() => c2.kill());
  await initializeClient(c2, 'init-2');
  const starts = readState(stateFile).filter((item) => item.event === 'start');
  assert.equal(starts.length, 2);
  assert.equal(starts[1].cwd, dirB);
  assert.match(daemon.readLog(), /worker_restart .*reason=cwd_changed/);
  const info = await getSessionInfo(daemon, providerId);
  assert.equal(info.cwd, dirB);
  c2.endInput();
  await c2.waitExit();
});

test('concurrent attaches during restart serialize to one restart', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c1 = new TestClient({
    socketPath: daemon.socketPath,
    stateFile,
    args: ['--setting-sources=local'],
    env: { CSB_TEST_MARKER: 'old' },
  });
  t.after(() => c1.kill());
  const init1 = await initializeClient(c1, 'init-1');
  const providerId = init1.response.response.session_state.session_id;
  c1.endInput();
  await c1.waitExit();

  const c2 = new TestClient({
    socketPath: daemon.socketPath,
    stateFile,
    args: ['--resume', providerId],
    env: { CSB_TEST_MARKER: 'new' },
  });
  const c3 = new TestClient({
    socketPath: daemon.socketPath,
    stateFile,
    args: ['--resume', providerId],
    env: { CSB_TEST_MARKER: 'new' },
  });
  t.after(() => c2.kill());
  t.after(() => c3.kill());
  await Promise.all([initializeClient(c2, 'init-2'), initializeClient(c3, 'init-3')]);
  const starts = readState(stateFile).filter((item) => item.event === 'start');
  assert.equal(starts.length, 2);
  assert.equal((daemon.readLog().match(/worker_restart/g) || []).length, 1);
  c2.endInput();
  c3.endInput();
  await Promise.all([c2.waitExit(), c3.waitExit()]);
});

test('client closing during restart is not attached to the replacement worker', async (t) => {
  const daemon = await startDaemon(t);
  const stateFile = path.join(daemon.dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(daemon.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const c1 = new TestClient({
    socketPath: daemon.socketPath,
    stateFile,
    args: ['--setting-sources=local'],
    env: { CSB_TEST_MARKER: 'old' },
  });
  t.after(() => c1.kill());
  const init1 = await initializeClient(c1, 'init-1');
  const providerId = init1.response.response.session_state.session_id;
  c1.endInput();
  await c1.waitExit();

  const raw = new ProtocolClient(daemon.socketPath);
  t.after(() => raw.close());
  raw.send({
    type: 'attach',
    protocol: 2,
    realBinary: fakeWorkerPath,
    args: ['--resume', providerId],
    cwd: repoRoot,
    env: { ...process.env, FAKE_STATE_FILE: stateFile, PATH: process.env.PATH, DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1', CSB_TEST_MARKER: 'new' },
  });
  raw.socket.end();
  await waitFor(() => readState(stateFile).filter((item) => item.event === 'start').length === 2, 5000, 'replacement start');
  await waitFor(() => daemon.readLog().includes('worker_restart'), 3000, 'worker_restart log');
  const info = await getSessionInfo(daemon, providerId);
  assert.equal(info.attachedClients, 0);
  assert.equal(info.alive, true);
});

test('restart is aborted when the daemon is shutting down', async (t) => {
  const dir = makeTempDir();
  const stateFile = path.join(dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  const logs = [];
  const daemonStub = {
    maxLineBytes: 1024 * 1024,
    shuttingDown: false,
    log: (message) => logs.push(message),
  };
  const session = new Session(daemonStub, {
    id: 's1',
    realBinary: fakeWorkerPath,
    args: ['--setting-sources=local'],
    cwd: dir,
    env: { FAKE_STATE_FILE: stateFile, CSB_TEST_MARKER: 'old', PATH: process.env.PATH },
    providerSessionId: 'p1',
  });
  t.after(() => session.stop());
  session.startWorker();
  await waitFor(() => readState(stateFile).filter((item) => item.event === 'start').length === 1, 3000, 'initial start');
  const restarting = session.restartWorkerForAttach({
    realBinary: fakeWorkerPath,
    args: ['--setting-sources=local'],
    env: { FAKE_STATE_FILE: stateFile, CSB_TEST_MARKER: 'new', PATH: process.env.PATH },
    cwd: dir,
  });
  daemonStub.shuttingDown = true;
  const result = await restarting;
  assert.equal(result, false);
  assert.equal(readState(stateFile).filter((item) => item.event === 'start').length, 1);
  assert.match(logs.join('\n'), /worker_restart_aborted/);
});

test('wrapper fallback exits when child dies by an ignored signal', async (t) => {
  const sigpipeChildPath = path.join(__dirname, 'fixtures', 'sigpipe-child.sh');
  const w = spawnFallbackWrapper(t, { realBinary: sigpipeChildPath });
  const timeout = delay(2500).then(() => { throw new Error('wrapper did not exit after child SIGPIPE'); });
  const { code, signal } = await Promise.race([w.closed, timeout]);
  assert.equal(signal, null);
  assert.equal(code, 141);
  assert.equal((w.stderr().match(/running without bridge features/g) || []).length, 1);
});

test('wrapper falls back when the daemon socket is stale and connection is refused', async (t) => {
  const dir = makeTempDir();
  const socketPath = path.join(dir, 'stale.sock');
  const marker = path.join(dir, 'child-started');
  const listenerScript = `
    const net = require('node:net');
    const server = net.createServer(() => {});
    server.listen(process.argv[1], () => process.stdout.write('ready\\n'));
  `;
  const listener = spawn(process.execPath, ['-e', listenerScript, socketPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    try { listener.kill('SIGKILL'); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  await new Promise((resolve, reject) => {
    let out = '';
    listener.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8');
      if (out.includes('ready')) resolve();
    });
    listener.once('error', reject);
    listener.once('exit', (code) => {
      if (code !== null) reject(new Error(`listener exited early: ${code}`));
    });
  });
  assert.ok(fs.existsSync(socketPath));
  listener.kill('SIGKILL');
  await new Promise((resolve) => listener.once('exit', resolve));
  assert.ok(fs.existsSync(socketPath), 'stale socket file should remain after SIGKILL');

  const w = spawnFallbackWrapper(t, {
    args: ['--echo'],
    env: { CSB_SOCKET: socketPath, FALLBACK_MARKER: marker },
  });
  const input = Buffer.from('{"type":"user","message":"stale-socket"}\n', 'utf8');
  w.proc.stdin.write(input);
  w.proc.stdin.end();
  const { code, signal } = await w.closed;
  assert.equal(signal, null);
  assert.equal(code, 0);
  assert.deepEqual(w.stdout(), input);
  assert.equal((w.stderr().match(/running without bridge features/g) || []).length, 1);
  assert.ok(fs.existsSync(marker));
});

test('reviveWithResume is skipped when the daemon is shutting down', async (t) => {
  const dir = makeTempDir();
  const stateFile = path.join(dir, 'state.ndjson');
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  const logs = [];
  const daemonStub = {
    maxLineBytes: 1024 * 1024,
    shuttingDown: true,
    log: (message) => logs.push(message),
  };
  const session = new Session(daemonStub, {
    id: 's1',
    realBinary: fakeWorkerPath,
    args: ['--setting-sources=local'],
    cwd: dir,
    env: { FAKE_STATE_FILE: stateFile },
    providerSessionId: 'provider-1',
  });
  const result = session.reviveWithResume({
    realBinary: fakeWorkerPath,
    args: ['--setting-sources=local'],
    env: { FAKE_STATE_FILE: stateFile, CSB_TEST_MARKER: 'new', PATH: process.env.PATH },
    cwd: dir,
  });
  assert.equal(result, false);
  assert.equal(session.alive, false);
  await delay(100);
  assert.equal(readState(stateFile).filter((item) => item.event === 'start').length, 0);
  assert.ok(logs.some((line) => line.includes('worker_revive_skipped') && line.includes('reason=daemon_stopping')));
});
