import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const HISTORY_DEFAULT_LIMIT = 50;
export const HISTORY_MAX_LIMIT = 200;

const MAX_TEXT_CHARS = 4000;
const MAX_TOOLS = 10;
const TOOL_PREVIEW_CHARS = 160;
const TITLE_HEAD_BYTES = 256 * 1024;
const SCAN_BUDGET_BYTES = 4 * 1024 * 1024;
const MAX_LINE_BYTES = SCAN_BUDGET_BYTES;

function truncate(value, max = 200) {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

function previewText(value) {
  const text = String(value ?? '');
  return text.length > TOOL_PREVIEW_CHARS ? `${text.slice(0, TOOL_PREVIEW_CHARS - 3)}...` : text;
}

function summarizeToolInput(name, input) {
  if (!input || typeof input !== 'object') return '';
  if (name === 'Bash' && typeof input.command === 'string') return previewText(input.command);
  if ((name === 'Read' || name === 'Write' || name === 'Edit') && typeof input.file_path === 'string') {
    return previewText(input.file_path);
  }
  return previewText(JSON.stringify(input));
}

function messageFromBlocks(role, content, extra = {}) {
  const blocks = typeof content === 'string'
    ? [{ type: 'text', text: content }]
    : Array.isArray(content) ? content : [];
  const texts = [];
  const tools = [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      texts.push(block.text);
    } else if (block.type === 'tool_use' && typeof block.name === 'string') {
      tools.push({ name: block.name, inputPreview: summarizeToolInput(block.name, block.input) });
    }
  }
  if (texts.length === 0 && tools.length === 0) return null;
  return {
    role,
    text: texts.join('\n\n'),
    tools,
    timestamp: extra.timestamp || null,
  };
}

function capMessage(id, message) {
  const fullText = message.text;
  const truncated = fullText.length > MAX_TEXT_CHARS;
  const toolsTotal = message.tools.length;
  return {
    id,
    role: message.role,
    text: truncated ? fullText.slice(0, MAX_TEXT_CHARS) : fullText,
    truncated,
    tools: message.tools.slice(0, MAX_TOOLS),
    toolsTotal,
    toolsTruncated: toolsTotal > MAX_TOOLS,
    timestamp: message.timestamp,
  };
}

function encodeProjectDir(cwd) {
  return cwd.replace(/[^A-Za-z0-9-]/g, '-');
}

function findTranscriptFile(session) {
  const providerId = session.providerSessionId;
  if (!providerId || /[\\/]/.test(providerId)) return null;
  const projectsRoot = path.join(os.homedir(), '.claude', 'projects');
  const direct = path.join(projectsRoot, encodeProjectDir(session.cwd), `${providerId}.jsonl`);
  try {
    if (fs.statSync(direct).isFile()) return direct;
  } catch { /* fall through to scan */ }
  try {
    for (const entry of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(projectsRoot, entry.name, `${providerId}.jsonl`);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch { /* keep scanning */ }
    }
  } catch { /* no projects directory */ }
  return null;
}

function cursorError() {
  return Object.assign(new Error('invalid history cursor'), {
    code: 'INVALID_HISTORY_CURSOR',
    statusCode: 400,
  });
}

function parseCursor(value) {
  if (typeof value !== 'string') throw cursorError();
  const match = /^(t|e):(\d+)$/.exec(value);
  if (!match) throw cursorError();
  return { kind: match[1], offset: Number(match[2]) };
}

function parseTranscriptLine(line, id) {
  let entry;
  try { entry = JSON.parse(line); } catch { return null; }
  if (!entry || typeof entry !== 'object') return null;
  if (entry.isMeta === true || entry.isCompactSummary === true) return null;
  if (entry.type !== 'user' && entry.type !== 'assistant') return null;
  const message = entry.message;
  if (!message || typeof message !== 'object') return null;
  const extracted = messageFromBlocks(entry.type, message.content, { timestamp: entry.timestamp || null });
  if (!extracted) return null;
  return capMessage(id, extracted);
}

function readRange(filePath, offset, length) {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  const fd = fs.openSync(filePath, 'r');
  try {
    let read = 0;
    while (read < length) {
      const count = fs.readSync(fd, buf, read, length - read, offset + read);
      if (count <= 0) break;
      read += count;
    }
    return read === length ? buf : buf.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

function scanTranscriptPage(filePath, size, endOffset, limit) {
  if (endOffset > size) throw cursorError();
  const winSize = Math.min(endOffset, SCAN_BUDGET_BYTES);
  const winStart = endOffset - winSize;
  if (winSize <= 0) return { messages: [], hasMore: false, nextCursor: null };

  let buf;
  try {
    buf = readRange(filePath, winStart, winSize);
  } catch {
    return { messages: [], hasMore: false, nextCursor: null };
  }
  if (buf.length === 0) return { messages: [], hasMore: false, nextCursor: null };

  let windowAligned = winStart === 0;
  if (winStart > 0) {
    try {
      const previous = readRange(filePath, winStart - 1, 1);
      windowAligned = previous.length === 1 && previous[0] === 0x0a;
    } catch {
      windowAligned = false;
    }
  }

  let pos = buf.length;
  if (endOffset < size && buf[buf.length - 1] !== 0x0a) {
    // Cursor landed mid-line: drop the cut trailing line, snapping back to the last newline.
    const lastNl = buf.lastIndexOf(0x0a);
    if (lastNl < 0) {
      const next = winStart > 0 ? `t:${winStart}` : null;
      return { messages: [], hasMore: winStart > 0, nextCursor: next };
    }
    pos = lastNl + 1;
  }

  const collected = [];
  let hitLimit = false;
  let partialAtWindowStart = false;

  while (pos > 0) {
    if (collected.length >= limit) {
      hitLimit = true;
      break;
    }
    let contentEnd = pos;
    if (buf[pos - 1] === 0x0a) contentEnd -= 1;
    if (contentEnd <= 0) {
      if (winStart > 0) partialAtWindowStart = !windowAligned;
      pos = 0;
      break;
    }
    const prevNl = buf.lastIndexOf(0x0a, contentEnd - 1);
    let startRel;
    let nextPos;
    if (prevNl >= 0) {
      startRel = prevNl + 1;
      nextPos = startRel;
    } else if (winStart === 0 || windowAligned) {
      startRel = 0;
      nextPos = 0;
    } else {
      partialAtWindowStart = true;
      break;
    }
    const lineLength = contentEnd - startRel;
    if (lineLength > 0 && lineLength <= MAX_LINE_BYTES) {
      const message = parseTranscriptLine(buf.toString('utf8', startRel, contentEnd), `t:${winStart + startRel}`);
      if (message) collected.push(message);
    }
    pos = nextPos;
  }

  collected.reverse();
  if (hitLimit) {
    const oldestOffset = Number(collected[0].id.split(':')[1]);
    const hasMore = oldestOffset > 0;
    return { messages: collected, hasMore, nextCursor: hasMore ? `t:${oldestOffset}` : null };
  }
  if (winStart === 0) {
    return { messages: collected, hasMore: false, nextCursor: null };
  }
  let boundary = winStart;
  if (partialAtWindowStart) {
    const firstNl = buf.indexOf(0x0a);
    const aligned = firstNl >= 0 ? winStart + firstNl + 1 : winStart;
    boundary = aligned < endOffset ? aligned : winStart;
  }
  return { messages: collected, hasMore: boundary > 0, nextCursor: boundary > 0 ? `t:${boundary}` : null };
}

function messageFromEvent(event) {
  let frame;
  try { frame = JSON.parse(event.raw); } catch { return null; }
  if (!frame || typeof frame !== 'object') return null;
  let role = null;
  if (event.dir === 'in' && frame.type === 'user') role = 'user';
  else if (event.dir === 'out' && frame.type === 'assistant') role = 'assistant';
  if (!role) return null;
  const timestamp = typeof event.ts === 'number' ? new Date(event.ts).toISOString() : null;
  return messageFromBlocks(role, frame.message?.content, { timestamp });
}

function eventsPage(session, limit, beforeSeq) {
  const events = Array.isArray(session.events) ? session.events : [];
  const collected = [];
  let index = events.length - 1;
  while (index >= 0 && collected.length < limit) {
    const event = events[index];
    index -= 1;
    if (!event || typeof event !== 'object') continue;
    const seq = Number(event.seq);
    if (!Number.isFinite(seq)) continue;
    if (beforeSeq !== null && seq >= beforeSeq) continue;
    const extracted = messageFromEvent(event);
    if (!extracted) continue;
    collected.push(capMessage(`e:${seq}`, extracted));
  }
  const hasMore = collected.length >= limit && index >= 0;
  const oldest = collected[collected.length - 1];
  collected.reverse();
  return {
    messages: collected,
    hasMore,
    nextCursor: hasMore && oldest ? oldest.id : null,
  };
}

function normalizeLimit(limit) {
  if (Number.isInteger(limit) && limit > 0) return Math.min(limit, HISTORY_MAX_LIMIT);
  return HISTORY_DEFAULT_LIMIT;
}

export function getSessionHistory(session, options = {}) {
  const limit = normalizeLimit(options.limit);
  const before = options.before ?? null;
  const cursor = before === null ? null : parseCursor(before);

  const transcriptFile = findTranscriptFile(session);
  if (cursor && cursor.kind === 'e') {
    if (transcriptFile) {
      let size = 0;
      try { size = fs.statSync(transcriptFile).size; } catch { size = 0; }
      if (size > 0) {
        const probe = scanTranscriptPage(transcriptFile, size, size, 1);
        if (probe.messages.length > 0 || probe.hasMore) throw cursorError();
      }
    }
    const page = eventsPage(session, limit, cursor.offset);
    return { source: 'events', ...page };
  }

  if (transcriptFile) {
    if (cursor && cursor.kind !== 't') throw cursorError();
    let size = 0;
    try { size = fs.statSync(transcriptFile).size; } catch { size = 0; }
    if (cursor && cursor.offset > size) throw cursorError();
    const page = scanTranscriptPage(transcriptFile, size, cursor ? cursor.offset : size, limit);
    if (page.messages.length > 0 || cursor || page.hasMore) {
      return { source: 'transcript', ...page };
    }
  }

  if (cursor && cursor.kind !== 'e') throw cursorError();
  const page = eventsPage(session, limit, cursor ? cursor.offset : null);
  return { source: 'events', ...page };
}

function titleFromTranscriptHead(filePath) {
  let fd = null;
  try {
    const size = fs.statSync(filePath).size;
    const length = Math.min(size, TITLE_HEAD_BYTES);
    if (length <= 0) return null;
    const buf = Buffer.allocUnsafe(length);
    fd = fs.openSync(filePath, 'r');
    let read = 0;
    while (read < length) {
      const count = fs.readSync(fd, buf, read, length - read, read);
      if (count <= 0) break;
      read += count;
    }
    let text = buf.toString('utf8', 0, read);
    if (size > TITLE_HEAD_BYTES) {
      const lastNl = text.lastIndexOf('\n');
      text = lastNl >= 0 ? text.slice(0, lastNl) : '';
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (!entry || typeof entry !== 'object' || entry.type !== 'user') continue;
      if (entry.isMeta === true || entry.isCompactSummary === true) continue;
      const blocks = entry.message?.content;
      let content = '';
      if (typeof blocks === 'string') content = blocks;
      else if (Array.isArray(blocks)) {
        content = blocks.filter((block) => block?.type === 'text').map((block) => block.text).join(' ');
      }
      const clean = content.replace(/\s+/g, ' ').trim();
      if (clean) return truncate(clean, 80);
    }
  } catch { /* unreadable transcript */ } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
  return null;
}

export function getSessionTitle(session) {
  for (const event of session.events || []) {
    let frame;
    try { frame = JSON.parse(event.raw); } catch { continue; }
    if (event.dir === 'in' && frame?.type === 'user') {
      const blocks = frame.message?.content;
      let text = '';
      if (typeof blocks === 'string') text = blocks;
      else if (Array.isArray(blocks)) {
        text = blocks.filter((block) => block?.type === 'text').map((block) => block.text).join(' ');
      }
      const clean = text.replace(/\s+/g, ' ').trim();
      if (clean) return truncate(clean, 80);
    }
  }
  const transcriptFile = findTranscriptFile(session);
  if (transcriptFile) {
    const title = titleFromTranscriptHead(transcriptFile);
    if (title) return title;
  }
  return session.cwd ? path.basename(session.cwd) : 'session';
}
