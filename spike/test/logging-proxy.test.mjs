import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const proxyPath = path.join(repoRoot, 'spike', 'src', 'logging-proxy.mjs');
const wrapperPath = path.join(repoRoot, 'spike', 'bin', 'csb-logging-wrapper.sh');
const fakeClaudePath = path.join(__dirname, 'fixtures', 'fake-claude.mjs');
const fakeSkToken = ['sk', 'ant', 'abcdefghijklmnop'].join('-');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'csb-proxy-test-'));
}

function run(command, args, { input = '', env = {}, cwd = repoRoot, timeoutMs = 10000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`timeout running ${command}`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
    if (input) child.stdin.write(input);
    child.stdin.end();
  });
}

function readCaptureLog(captureDir) {
  const files = fs.readdirSync(captureDir).filter((name) => name.endsWith('.ndjson'));
  assert.equal(files.length, 1, 'expected exactly one capture log');
  const logPath = path.join(captureDir, files[0]);
  const raw = fs.readFileSync(logPath, 'utf8');
  const records = raw.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return { logPath, raw, records };
}

test('proxy forwards stream-json bytes unchanged and logs redacted frames', async () => {
  const captureDir = makeTempDir();
  const envToken = 'supersecret-env-token-123456';
  const frameSecret = fakeSkToken;
  const inputLines = [
    JSON.stringify({
      type: 'control_request',
      request_id: 'req-1',
      request: {
        subtype: 'initialize',
        api_key: frameSecret,
        token: 'zzz-inline-secret',
        prompt: `prompt containing ${envToken}`,
      },
    }),
    JSON.stringify({
      type: 'user',
      message: { role: 'user', content: `literal ${envToken} in prompt` },
    }),
  ];
  const input = inputLines.join('\n') + '\n';

  const result = await run(process.execPath, [proxyPath, fakeClaudePath, '--foo', '--bar'], {
    input,
    env: {
      ...process.env,
      CSB_CAPTURE_DIR: captureDir,
      ANTHROPIC_AUTH_TOKEN: envToken,
    },
  });

  assert.equal(result.code, 0);
  const outLines = result.stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(outLines[0].type, 'system');
  assert.equal(outLines[0].subtype, 'fake_ready');
  assert.deepEqual(outLines[0].argv, ['--foo', '--bar']);
  assert.equal(outLines[0].hasAuthToken, true);

  const echoes = outLines.filter((line) => line.type === 'echo');
  assert.equal(echoes.length, 2);
  assert.equal(echoes[0].raw, inputLines[0]);
  assert.equal(echoes[1].raw, inputLines[1]);
  assert.equal(outLines.at(-1).subtype, 'fake_eof');

  const { raw, records } = readCaptureLog(captureDir);
  assert.ok(!raw.includes(envToken), 'env token must not appear in capture log');
  assert.ok(!raw.includes(frameSecret), 'sk- token must not appear in capture log');
  assert.ok(!raw.includes('zzz-inline-secret'), 'sensitive key value must not appear');

  const start = records.find((record) => record.event === 'start');
  assert.ok(start);
  assert.deepEqual(start.argv, ['--foo', '--bar']);
  assert.match(start.env.ANTHROPIC_AUTH_TOKEN, /^<redacted sha256:[0-9a-f]{12} len:\d+>$/);

  const inInit = records.find((record) =>
    record.dir === 'in' && record.summary?.type === 'control_request');
  assert.ok(inInit);
  assert.equal(inInit.summary.request_subtype, 'initialize');
  assert.equal(inInit.frame.request.api_key, '<redacted>');
  assert.equal(inInit.frame.request.token, '<redacted>');
  assert.match(inInit.frame.request.prompt, /<redacted:env-secret>/);

  const outEchoes = records.filter((record) => record.dir === 'out' && record.summary?.type === 'echo');
  assert.equal(outEchoes.length, 2);

  const end = records.find((record) => record.event === 'end');
  assert.ok(end);
  assert.equal(end.exit_code, 0);
  assert.ok(end.stdin_bytes > 0);
  assert.ok(end.stdout_bytes > 0);
});

test('proxy passes non-JSON lines through and logs a redacted preview', async () => {
  const captureDir = makeTempDir();
  const result = await run(process.execPath, [proxyPath, fakeClaudePath], {
    input: `plain text line ${fakeSkToken}\n`,
    env: { ...process.env, CSB_CAPTURE_DIR: captureDir },
  });
  assert.equal(result.code, 0);
  assert.ok(result.stdout.includes(`RAW:plain text line ${fakeSkToken}`));

  const { records, raw } = readCaptureLog(captureDir);
  assert.ok(!raw.includes(fakeSkToken));
  const nonJson = records.find((record) => record.dir === 'in' && record.json === false);
  assert.ok(nonJson);
  assert.equal(nonJson.preview, 'plain text line <redacted:token>');
});

test('proxy propagates the child exit code', async () => {
  const captureDir = makeTempDir();
  const result = await run(process.execPath, [proxyPath, fakeClaudePath], {
    input: JSON.stringify({ type: 'trigger_exit' }) + '\n',
    env: { ...process.env, CSB_CAPTURE_DIR: captureDir },
  });
  assert.equal(result.code, 7);
  const { records } = readCaptureLog(captureDir);
  const end = records.find((record) => record.event === 'end');
  assert.equal(end.exit_code, 7);
});

test('proxy creates capture dir 0700 and capture file 0600', async () => {
  const root = makeTempDir();
  const captureDir = path.join(root, 'captures');
  const input = JSON.stringify({ type: 'user', message: { role: 'user', content: 'perm' } }) + '\n';
  const result = await run(process.execPath, [proxyPath, fakeClaudePath], {
    input,
    env: { ...process.env, CSB_CAPTURE_DIR: captureDir },
  });
  assert.equal(result.code, 0);
  assert.equal(fs.statSync(captureDir).mode & 0o777, 0o700);
  const files = fs.readdirSync(captureDir).filter((name) => name.endsWith('.ndjson'));
  assert.equal(files.length, 1);
  assert.equal(fs.statSync(path.join(captureDir, files[0])).mode & 0o777, 0o600);
});

test('proxy caps capture size with one final marker while forwarding continues', async () => {
  const captureDir = makeTempDir();
  const lines = [];
  for (let i = 0; i < 60; i += 1) {
    const content = i === 0
      ? 'cap-frame-0 Authorization: Bearer cap-secret-123'
      : `cap-frame-${i}`;
    lines.push(JSON.stringify({ type: 'user', message: { role: 'user', content } }));
  }
  const input = `${lines.join('\n')}\n`;
  const result = await run(process.execPath, [proxyPath, fakeClaudePath], {
    input,
    env: { ...process.env, CSB_CAPTURE_DIR: captureDir, CSB_CAPTURE_MAX_BYTES: '1200' },
  });
  assert.equal(result.code, 0);
  const echoed = result.stdout.trim().split('\n').map((line) => JSON.parse(line))
    .filter((frame) => frame.type === 'echo');
  assert.equal(echoed.length, 60, 'forwarding continues after cap');

  const { raw, records } = readCaptureLog(captureDir);
  assert.ok(Buffer.byteLength(raw) < 4000, 'capture stays bounded');
  assert.ok(!raw.includes('cap-secret-123'), 'secrets stay redacted under cap');
  const markers = records.filter((record) => record.kind === 'capture_truncated');
  assert.equal(markers.length, 1, 'exactly one truncation marker');
  assert.equal(records.at(-1).kind, 'capture_truncated', 'marker is last record');
  assert.equal(markers[0].limit_bytes, 1200);
});

test('proxy truncates oversized frames in logs without altering stdout', async () => {
  const captureDir = makeTempDir();
  const huge = 'x'.repeat(300_000);
  const input = JSON.stringify({ type: 'user', message: { role: 'user', content: huge } }) + '\n';
  const result = await run(process.execPath, [proxyPath, fakeClaudePath], {
    input,
    env: { ...process.env, CSB_CAPTURE_DIR: captureDir },
  });
  assert.equal(result.code, 0);
  assert.ok(result.stdout.length > huge.length, 'full echo should be forwarded');

  const { raw, records } = readCaptureLog(captureDir);
  assert.ok(raw.length < 50_000, 'capture log should stay small');
  assert.ok(records.some((record) => record.kind === 'oversized_line'));
});

test('wrapper preserves direnv hook shape, resolves the real binary, and logs traffic', async () => {
  const captureDir = makeTempDir();
  const input = JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' } }) + '\n';
  const result = await run('bash', [wrapperPath, fakeClaudePath, '--setting-sources=user,project,local'], {
    input,
    env: {
      ...process.env,
      CSB_CAPTURE_DIR: captureDir,
      CSB_DIRENV_LOAD: path.join(captureDir, 'missing-direnv-load.sh'),
      CSB_NODE: process.execPath,
    },
  });
  assert.equal(result.code, 0, result.stderr);
  const outLines = result.stdout.trim().split('\n').map((line) => JSON.parse(line));
  const ready = outLines.find((line) => line.subtype === 'fake_ready');
  assert.ok(ready);
  assert.deepEqual(ready.argv, ['--setting-sources=user,project,local']);

  const { records } = readCaptureLog(captureDir);
  const start = records.find((record) => record.event === 'start');
  assert.equal(start.real_binary, fakeClaudePath);
});

test('wrapper falls back to claude on PATH when $1 is not an executable file', async () => {
  const captureDir = makeTempDir();
  const binDir = makeTempDir();
  fs.symlinkSync(fakeClaudePath, path.join(binDir, 'claude'));

  const input = JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' } }) + '\n';
  const result = await run('bash', [wrapperPath, '--output-format', 'stream-json'], {
    input,
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      CSB_CAPTURE_DIR: captureDir,
      CSB_DIRENV_LOAD: path.join(captureDir, 'missing-direnv-load.sh'),
      CSB_NODE: process.execPath,
    },
  });
  assert.equal(result.code, 0, result.stderr);
  const outLines = result.stdout.trim().split('\n').map((line) => JSON.parse(line));
  const ready = outLines.find((line) => line.subtype === 'fake_ready');
  assert.ok(ready);
  assert.deepEqual(ready.argv, ['--output-format', 'stream-json']);
  const { records } = readCaptureLog(captureDir);
  const start = records.find((record) => record.event === 'start');
  assert.equal(start.real_binary, path.join(binDir, 'claude'));
});
