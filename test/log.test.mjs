import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createLogger,
  getLogPolicy,
  DEFAULT_LOG_MAX_BYTES,
  DEFAULT_LOG_KEEP_FILES,
} from '../src/daemon/log.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'csb-log-policy-test-'));
}

test('getLogPolicy uses defaults and positive integer env overrides', () => {
  assert.deepEqual(getLogPolicy({}), {
    maxBytes: DEFAULT_LOG_MAX_BYTES,
    keepFiles: DEFAULT_LOG_KEEP_FILES,
  });
  assert.deepEqual(
    getLogPolicy({ CSB_LOG_MAX_BYTES: '1024', CSB_LOG_KEEP_FILES: '2' }),
    { maxBytes: 1024, keepFiles: 2 },
  );
  for (const bad of ['', 'abc', '0', '-5', '1.5']) {
    assert.deepEqual(getLogPolicy({ CSB_LOG_MAX_BYTES: bad }), {
      maxBytes: DEFAULT_LOG_MAX_BYTES,
      keepFiles: DEFAULT_LOG_KEEP_FILES,
    });
  }
  assert.equal(getLogPolicy({ CSB_LOG_KEEP_FILES: '0' }).keepFiles, DEFAULT_LOG_KEEP_FILES);
});

test('logger rotates bounded files with permissions and redaction preserved', async (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const logDir = path.join(root, 'state');
  const logFile = path.join(logDir, 'daemon.log');
  const maxBytes = 260;
  const logger = createLogger({ logFile, maxBytes, keepFiles: 2 });
  for (let i = 0; i < 12; i += 1) {
    logger.log(`msg-${String(i).padStart(2, '0')} ${'x'.repeat(70)}`);
  }
  logger.log('Authorization: Bearer rotated-secret');
  await logger.close();

  assert.equal(fs.statSync(logDir).mode & 0o777, 0o700);
  const entries = fs.readdirSync(logDir).sort();
  assert.deepEqual(entries, ['daemon.log', 'daemon.log.1', 'daemon.log.2']);
  for (const name of entries) {
    const filePath = path.join(logDir, name);
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o600, `${name} mode`);
    assert.ok(fs.statSync(filePath).size <= maxBytes, `${name} within maxBytes`);
  }
  const all = entries.map((name) => fs.readFileSync(path.join(logDir, name), 'utf8')).join('');
  assert.ok(!all.includes('rotated-secret'), 'secret redacted in rotated logs');
  assert.match(all, /Bearer \[REDACTED\]/);
  assert.ok(all.includes('msg-11'), 'latest message retained');
  assert.ok(!all.includes('msg-00'), 'oldest message dropped');
  assert.match(fs.readFileSync(logFile, 'utf8'), /Bearer \[REDACTED\]/);
});

test('logger writes an oversized line once, then rotates on the next line', async (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const logFile = path.join(root, 'daemon.log');
  const logger = createLogger({ logFile, maxBytes: 80, keepFiles: 1 });
  logger.log(`big ${'y'.repeat(200)}`);
  logger.log('small-next');
  await logger.close();
  const active = fs.readFileSync(logFile, 'utf8');
  assert.match(active, /small-next/);
  const rotated = fs.readFileSync(`${logFile}.1`, 'utf8');
  assert.match(rotated, /big y+/);
});

test('logger tightens an existing loose log file to 0600', async (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const logFile = path.join(root, 'daemon.log');
  fs.writeFileSync(logFile, 'old line\n');
  fs.chmodSync(logFile, 0o644);
  const logger = createLogger({ logFile });
  logger.log('new line');
  await logger.close();
  assert.equal(fs.statSync(logFile).mode & 0o777, 0o600);
  assert.match(fs.readFileSync(logFile, 'utf8'), /old line\n[\s\S]*new line/);
});

test('logger recreates an externally removed log file on the next line', async (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const logFile = path.join(root, 'daemon.log');
  const logger = createLogger({ logFile });
  logger.log('first line');
  fs.rmSync(logFile);
  logger.log('second line');
  await logger.close();
  assert.equal(fs.existsSync(logFile), true);
  const content = fs.readFileSync(logFile, 'utf8');
  assert.match(content, /second line/);
  assert.equal(content.includes('first line'), false);
});

test('logger recovers after a rotation create failure', async (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const logFile = path.join(root, 'daemon.log');
  const logger = createLogger({ logFile, maxBytes: 80, keepFiles: 1 });
  logger.log('first');
  const originalOpenSync = fs.openSync;
  const originalWrite = process.stderr.write;
  let failOpen = true;
  let stderr = '';
  fs.openSync = (...args) => {
    if (failOpen) {
      const err = new Error('no space left on device');
      err.code = 'ENOSPC';
      throw err;
    }
    return originalOpenSync(...args);
  };
  process.stderr.write = (chunk) => { stderr += String(chunk); return true; };
  try {
    logger.log(`big ${'y'.repeat(200)}`);
  } finally {
    failOpen = false;
    fs.openSync = originalOpenSync;
    process.stderr.write = originalWrite;
  }
  assert.match(stderr, /big y+/);
  logger.log('after recovery');
  await logger.close();
  assert.equal(fs.existsSync(logFile), true);
  assert.match(fs.readFileSync(logFile, 'utf8'), /after recovery/);
  assert.match(fs.readFileSync(`${logFile}.1`, 'utf8'), /first/);
});

test('logger does not throw when stderr write fails without a log file', () => {
  const originalWrite = process.stderr.write;
  process.stderr.write = () => { throw new Error('stderr closed'); };
  try {
    const logger = createLogger({});
    assert.doesNotThrow(() => logger.log('message'));
  } finally {
    process.stderr.write = originalWrite;
  }
});

test('logger falls back to stderr when the log target cannot be opened', async () => {
  const root = makeTempDir();
  try {
    const blocker = path.join(root, 'not-a-dir');
    fs.writeFileSync(blocker, 'x');
    let captured = '';
    const originalWrite = process.stderr.write;
    process.stderr.write = (chunk) => { captured += String(chunk); return true; };
    try {
      const logger = createLogger({ logFile: path.join(blocker, 'daemon.log') });
      logger.log('Authorization: Bearer fallback-secret');
      await logger.close();
    } finally {
      process.stderr.write = originalWrite;
    }
    assert.match(captured, /Bearer \[REDACTED\]/);
    assert.ok(!captured.includes('fallback-secret'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
