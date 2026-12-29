import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getSessionHistory, getSessionTitle } from '../src/daemon/history.mjs';

const userLine = (text) => JSON.stringify({ type: 'user', timestamp: '2026-12-29T00:00:00.000Z', message: { role: 'user', content: [{ type: 'text', text }] } });
const assistantLine = (text, extraBlocks = []) => JSON.stringify({ type: 'assistant', timestamp: '2026-12-29T00:00:01.000Z', message: { role: 'assistant', content: [{ type: 'text', text }, ...extraBlocks] } });
const toolBlock = (i) => ({ type: 'tool_use', name: 'Bash', input: { command: `echo ${i}` } });

function setupHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'csb-history-test-'));
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    process.env.HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  });
  return home;
}

function transcriptPath(home, cwd, providerId) {
  const encoded = cwd.replace(/[^A-Za-z0-9-]/g, '-');
  const dir = path.join(home, '.claude', 'projects', encoded);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${providerId}.jsonl`);
}

function writeTranscript(home, cwd, providerId, lines) {
  const file = transcriptPath(home, cwd, providerId);
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return file;
}

function makeSession({ cwd = '/proj/alpha', providerId = 'sess-123', events = [] } = {}) {
  return { cwd, providerSessionId: providerId, events };
}

function makeEvents(count) {
  const events = [];
  for (let i = 0; i < count; i += 1) {
    const isUser = i % 2 === 0;
    const frame = isUser
      ? { type: 'user', message: { role: 'user', content: [{ type: 'text', text: `event-${i}` }] } }
      : { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `event-${i}` }] } };
    events.push({
      seq: i + 1,
      ts: 1700000000000 + i * 1000,
      dir: isUser ? 'in' : 'out',
      raw: JSON.stringify(frame),
    });
  }
  return events;
}

function numericId(id) {
  return Number(String(id).split(':')[1]);
}

test('getSessionHistory pages a 120-message transcript newest-first', (t) => {
  const home = setupHome(t);
  const lines = [];
  for (let i = 0; i < 120; i += 1) {
    lines.push(i % 2 === 0 ? userLine(`msg-${i}`) : assistantLine(`msg-${i}`));
    if (i === 10) lines.push(JSON.stringify({ type: 'user', isMeta: true, message: { role: 'user', content: [{ type: 'text', text: 'meta-skip' }] } }));
    if (i === 20) lines.push(JSON.stringify({ type: 'user', isCompactSummary: true, message: { role: 'user', content: [{ type: 'text', text: 'compact-skip' }] } }));
    if (i === 30) lines.push(JSON.stringify({ type: 'system', message: { role: 'system', content: 'system-skip' } }));
  }
  writeTranscript(home, '/proj/alpha', 'sess-123', lines);
  const session = makeSession();

  const first = getSessionHistory(session);
  assert.equal(first.source, 'transcript');
  assert.equal(first.messages.length, 50);
  assert.equal(first.hasMore, true);
  assert.match(first.nextCursor, /^t:\d+$/);
  for (const message of first.messages) {
    assert.match(message.id, /^t:\d+$/);
    assert.equal(/skip/.test(message.text), false);
  }
  const firstTexts = first.messages.map((message) => Number(message.text.replace('msg-', '')));
  assert.deepEqual(firstTexts, [...firstTexts].sort((a, b) => a - b));
  assert.equal(firstTexts[0], 70);
  assert.equal(firstTexts[firstTexts.length - 1], 119);

  const second = getSessionHistory(session, { before: first.nextCursor });
  assert.equal(second.source, 'transcript');
  assert.equal(second.messages.length, 50);
  assert.equal(second.hasMore, true);
  const firstIds = new Set(first.messages.map((message) => message.id));
  assert.equal(second.messages.some((message) => firstIds.has(message.id)), false);
  const oldestFirstId = Math.min(...first.messages.map((message) => numericId(message.id)));
  for (const message of second.messages) {
    assert.ok(numericId(message.id) < oldestFirstId);
  }
  const secondTexts = second.messages.map((message) => Number(message.text.replace('msg-', '')));
  assert.equal(secondTexts[0], 20);
  assert.equal(secondTexts[secondTexts.length - 1], 69);

  const third = getSessionHistory(session, { before: second.nextCursor });
  assert.equal(third.messages.length, 20);
  assert.equal(third.hasMore, false);
  assert.equal(third.nextCursor, null);
  assert.equal(third.messages[0].text, 'msg-0');
  assert.equal(third.messages[19].text, 'msg-19');

  const repeat = getSessionHistory(session);
  assert.deepEqual(repeat.messages.map((message) => message.id), first.messages.map((message) => message.id));
});

test('getSessionHistory applies text and tool truncation caps', (t) => {
  const home = setupHome(t);
  const tools12 = Array.from({ length: 12 }, (_, i) => toolBlock(i));
  const longInput = { type: 'tool_use', name: 'Bash', input: { command: 'x'.repeat(500) } };
  const lines = [
    userLine('a'.repeat(5000)),
    assistantLine('short', [toolBlock(0)]),
    assistantLine('many', [longInput, ...tools12]),
  ];
  writeTranscript(home, '/proj/alpha', 'sess-123', lines);
  const result = getSessionHistory(makeSession(), { limit: 10 });
  assert.equal(result.messages.length, 3);

  const longMessage = result.messages[0];
  assert.equal(longMessage.text.length, 4000);
  assert.equal(longMessage.truncated, true);

  const shortMessage = result.messages[1];
  assert.equal(shortMessage.truncated, false);
  assert.equal(shortMessage.toolsTotal, 1);
  assert.equal(shortMessage.toolsTruncated, false);
  assert.equal(shortMessage.tools.length, 1);

  const manyMessage = result.messages[2];
  assert.equal(manyMessage.tools.length, 10);
  assert.equal(manyMessage.toolsTotal, 13);
  assert.equal(manyMessage.toolsTruncated, true);
  for (const tool of manyMessage.tools) {
    assert.ok(tool.inputPreview.length <= 160, `preview too long: ${tool.inputPreview.length}`);
  }
});

test('getSessionHistory falls back to events and paginates them', (t) => {
  setupHome(t);
  const session = makeSession({ providerId: 'no-transcript', events: makeEvents(60) });

  const first = getSessionHistory(session);
  assert.equal(first.source, 'events');
  assert.equal(first.messages.length, 50);
  assert.equal(first.hasMore, true);
  assert.match(first.nextCursor, /^e:\d+$/);
  for (const message of first.messages) assert.match(message.id, /^e:\d+$/);
  const firstTexts = first.messages.map((message) => Number(message.text.replace('event-', '')));
  assert.deepEqual(firstTexts, [...firstTexts].sort((a, b) => a - b));
  assert.equal(firstTexts[0], 10);
  assert.equal(firstTexts[49], 59);

  const second = getSessionHistory(session, { before: first.nextCursor });
  assert.equal(second.messages.length, 10);
  assert.equal(second.hasMore, false);
  assert.equal(second.nextCursor, null);
  const firstIds = new Set(first.messages.map((message) => message.id));
  assert.equal(second.messages.some((message) => firstIds.has(message.id)), false);
  assert.equal(second.messages[0].text, 'event-0');

  const emptyTranscriptSession = makeSession({ providerId: 'empty-transcript', events: makeEvents(5) });
  writeTranscript(process.env.HOME, '/proj/alpha', 'empty-transcript', [
    JSON.stringify({ type: 'user', isMeta: true, message: { role: 'user', content: [{ type: 'text', text: 'meta' }] } }),
  ]);
  const fallback = getSessionHistory(emptyTranscriptSession);
  assert.equal(fallback.source, 'events');
  assert.equal(fallback.messages.length, 5);
});

test('getSessionHistory rejects malformed and source-mismatched cursors', (t) => {
  const home = setupHome(t);
  writeTranscript(home, '/proj/alpha', 'sess-123', [userLine('hello')]);
  const transcriptSession = makeSession();
  const eventsSession = makeSession({ providerId: 'no-transcript', events: makeEvents(10) });

  assert.throws(
    () => getSessionHistory(transcriptSession, { before: 'bogus' }),
    (err) => err.code === 'INVALID_HISTORY_CURSOR' && err.message === 'invalid history cursor',
  );
  assert.throws(
    () => getSessionHistory(transcriptSession, { before: 'e:5' }),
    (err) => err.code === 'INVALID_HISTORY_CURSOR',
  );
  assert.throws(
    () => getSessionHistory(eventsSession, { before: 't:5' }),
    (err) => err.code === 'INVALID_HISTORY_CURSOR',
  );
});

test('getSessionTitle reads only a bounded transcript head slice', (t) => {
  const home = setupHome(t);
  const filler = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(2000) }] } });
  const lines = [];
  for (let i = 0; i < 200; i += 1) lines.push(filler);
  lines.push(userLine('far user line'));
  writeTranscript(home, '/proj/alpha', 'sess-far', lines);
  const session = makeSession({ cwd: '/proj/alpha', providerId: 'sess-far' });
  assert.equal(getSessionTitle(session), 'alpha');

  writeTranscript(home, '/proj/alpha', 'sess-title', [userLine('hello title')]);
  const titled = makeSession({ cwd: '/proj/alpha', providerId: 'sess-title' });
  assert.equal(getSessionTitle(titled), 'hello title');
});

test('getSessionHistory makes progress past oversized transcript lines', (t) => {
  const home = setupHome(t);
  const huge = 'x'.repeat(5 * 1024 * 1024);
  writeTranscript(home, '/proj/alpha', 'sess-huge-mid', [
    userLine('before-huge'),
    assistantLine(huge),
    userLine('after-huge'),
  ]);
  const midSession = makeSession({ providerId: 'sess-huge-mid' });
  const seen = [];
  let cursor = null;
  let pages = 0;
  for (;;) {
    const page = getSessionHistory(midSession, { limit: 50, before: cursor });
    pages += 1;
    for (const message of page.messages) seen.push(message.text);
    if (!page.hasMore) break;
    assert.notEqual(page.nextCursor, cursor, 'cursor must strictly progress');
    assert.ok(pages < 10, 'too many pages');
    cursor = page.nextCursor;
  }
  assert.ok(seen.includes('before-huge'));
  assert.ok(seen.includes('after-huge'));
  assert.equal(new Set(seen).size, seen.length);

  writeTranscript(home, '/proj/alpha', 'sess-huge-eof', [
    userLine('before-eof'),
    assistantLine(huge),
  ]);
  const eofSession = makeSession({ providerId: 'sess-huge-eof' });
  const eofSeen = [];
  let eofCursor = null;
  for (let i = 0; i < 10; i += 1) {
    const page = getSessionHistory(eofSession, { limit: 50, before: eofCursor });
    for (const message of page.messages) eofSeen.push(message.text);
    if (!page.hasMore) break;
    assert.notEqual(page.nextCursor, eofCursor, 'eof cursor must strictly progress');
    eofCursor = page.nextCursor;
  }
  assert.ok(eofSeen.includes('before-eof'));
});

test('getSessionHistory does not stop early when the scan window starts on a newline', (t) => {
  const home = setupHome(t);
  const budget = 4 * 1024 * 1024;
  const firstLine = userLine('OLD-BEFORE-WINDOW');
  const tailTarget = budget - 1;
  const constant = userLine('').length;
  const fillerLen = 40000;
  const lines = [];
  let remaining = tailTarget;
  while (remaining - (constant + fillerLen + 1) > constant + 1) {
    lines.push(userLine('b'.repeat(fillerLen)) + '\n');
    remaining -= constant + fillerLen + 1;
  }
  const padLen = remaining - constant - 1;
  assert.ok(padLen >= 0 && padLen < 200000, `pad length ${padLen}`);
  lines.push(userLine('p'.repeat(padLen)) + '\n');
  const content = `${firstLine}\n${lines.join('')}`;
  assert.equal(content.length, firstLine.length + budget);
  const file = transcriptPath(home, '/proj/alpha', 'sess-aligned');
  fs.writeFileSync(file, content);

  const session = makeSession({ providerId: 'sess-aligned' });
  const ids = [];
  const texts = [];
  let cursor = null;
  let pages = 0;
  for (;;) {
    const page = getSessionHistory(session, { limit: 200, before: cursor });
    pages += 1;
    for (const message of page.messages) {
      ids.push(message.id);
      texts.push(message.text);
    }
    if (!page.hasMore) break;
    assert.ok(pages < 10, 'too many pages');
    cursor = page.nextCursor;
  }
  assert.equal(ids.length, lines.length + 1);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(texts.includes('OLD-BEFORE-WINDOW'));
});

test('getSessionHistory paginates events fallback with a meta-only transcript', (t) => {
  const home = setupHome(t);
  writeTranscript(home, '/proj/alpha', 'sess-meta-only', [
    JSON.stringify({ type: 'summary', summary: 'x' }),
    JSON.stringify({ type: 'user', isMeta: true, message: { role: 'user', content: [{ type: 'text', text: 'meta' }] } }),
  ]);
  const session = makeSession({ providerId: 'sess-meta-only', events: makeEvents(60) });
  const first = getSessionHistory(session);
  assert.equal(first.source, 'events');
  assert.equal(first.messages.length, 50);
  assert.equal(first.hasMore, true);
  assert.match(first.nextCursor, /^e:\d+$/);
  const second = getSessionHistory(session, { before: first.nextCursor });
  assert.equal(second.source, 'events');
  assert.equal(second.messages.length, 10);
  assert.equal(second.hasMore, false);
});

test('getSessionHistory keeps and truncates complete lines up to the scan budget', (t) => {
  const home = setupHome(t);
  const bigText = 'y'.repeat(1.5 * 1024 * 1024);
  writeTranscript(home, '/proj/alpha', 'sess-big-line', [assistantLine(bigText)]);
  const result = getSessionHistory(makeSession({ providerId: 'sess-big-line' }));
  assert.equal(result.source, 'transcript');
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0].text.length, 4000);
  assert.equal(result.messages[0].truncated, true);
});
