import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function truncate(value, max = 200) {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

function summarizeToolInput(name, input) {
  if (!input || typeof input !== 'object') return '';
  if (name === 'Bash' && typeof input.command === 'string') return truncate(input.command, 160);
  if ((name === 'Read' || name === 'Write' || name === 'Edit') && typeof input.file_path === 'string') {
    return truncate(input.file_path, 160);
  }
  return truncate(JSON.stringify(input), 160);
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

function historyFromTranscript(filePath) {
  const messages = [];
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return messages;
  }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (!entry || typeof entry !== 'object') continue;
    if (entry.isMeta === true || entry.isCompactSummary === true) continue;
    if (entry.type !== 'user' && entry.type !== 'assistant') continue;
    const message = entry.message;
    if (!message || typeof message !== 'object') continue;
    const extracted = messageFromBlocks(entry.type, message.content, { timestamp: entry.timestamp || null });
    if (!extracted) continue;
    messages.push(extracted);
  }
  return messages;
}

function historyFromEvents(session) {
  const messages = [];
  for (const event of session.events) {
    let frame;
    try { frame = JSON.parse(event.raw); } catch { continue; }
    if (!frame || typeof frame !== 'object') continue;
    if (event.dir === 'in' && frame.type === 'user') {
      const extracted = messageFromBlocks('user', frame.message?.content, {
        timestamp: new Date(event.ts).toISOString(),
      });
      if (extracted) messages.push(extracted);
    } else if (event.dir === 'out' && frame.type === 'assistant') {
      const extracted = messageFromBlocks('assistant', frame.message?.content, {
        timestamp: new Date(event.ts).toISOString(),
      });
      if (extracted) messages.push(extracted);
    }
  }
  return messages;
}

export function getSessionHistory(session) {
  const transcriptFile = findTranscriptFile(session);
  if (transcriptFile) {
    const messages = historyFromTranscript(transcriptFile);
    if (messages.length > 0) {
      return { source: 'transcript', messages };
    }
  }
  return { source: 'events', messages: historyFromEvents(session) };
}

export function getSessionTitle(session) {
  for (const event of session.events) {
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
    const messages = historyFromTranscript(transcriptFile);
    const firstUser = messages.find((message) => message.role === 'user' && message.text);
    if (firstUser) return truncate(firstUser.text.replace(/\s+/g, ' ').trim(), 80);
  }
  return session.cwd ? path.basename(session.cwd) : 'session';
}
