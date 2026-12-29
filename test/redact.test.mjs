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
  assert.equal(redactSecrets('redis://:pass@example.com/0'), 'redis://:[REDACTED]@example.com/0');
  assert.equal(redactSecrets('API_KEY="secret"'), 'API_KEY=[REDACTED]');
  assert.equal(redactSecrets("DB_PASSWORD='hunter2'"), 'DB_PASSWORD=[REDACTED]');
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
