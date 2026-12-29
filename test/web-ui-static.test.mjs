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

test('pending prompt area is rendered between history and composer', () => {
  const html = fs.readFileSync(htmlPath, 'utf8');
  const messagesAt = html.indexOf('id="messages"');
  const pendingAt = html.indexOf('id="pendingArea"');
  const composerAt = html.indexOf('id="composer"');
  assert.ok(messagesAt >= 0 && pendingAt >= 0 && composerAt >= 0);
  assert.ok(messagesAt < pendingAt, 'pendingArea must come after messages');
  assert.ok(pendingAt < composerAt, 'pendingArea must come before composer');
});
