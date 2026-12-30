#!/usr/bin/env node
// Fake stream-json Claude CLI used by daemon/bridge integration tests.
// Stores lifecycle events in FAKE_STATE_FILE so tests can assert worker behavior
// independently of connected clients.

import crypto from 'node:crypto';
import fs from 'node:fs';
import { spawn } from 'node:child_process';

const args = process.argv.slice(2);
const stateFile = process.env.FAKE_STATE_FILE || '';
let initCommands = [];
if (process.env.FAKE_INIT_COMMANDS_JSON !== undefined) {
  try {
    initCommands = JSON.parse(process.env.FAKE_INIT_COMMANDS_JSON);
  } catch {
    initCommands = [];
  }
}

function record(event, fields = {}) {
  if (!stateFile) return;
  try {
    fs.appendFileSync(stateFile, JSON.stringify({ ts: Date.now(), pid: process.pid, event, ...fields }) + '\n');
  } catch { /* ignore */ }
}

function parseArgValue(name) {
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === name && i + 1 < args.length) return args[i + 1];
    if (args[i].startsWith(`${name}=`)) return args[i].slice(name.length + 1);
  }
  return null;
}

if (process.env.FAKE_GRANDCHILD_MS) {
  const ms = Number(process.env.FAKE_GRANDCHILD_MS);
  if (Number.isFinite(ms) && ms > 0) {
    const grandchild = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${ms})`], {
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    grandchild.unref();
  }
}

const resumeId = parseArgValue('--resume');
const sessionId = resumeId || parseArgValue('--session-id') || process.env.FAKE_SESSION_ID || crypto.randomUUID();
let firstTurn = true;
let messageCount = 0;
let requestCounter = 0;
const pendingRequests = new Map();
const messageHistory = [];

record('start', {
  sessionId,
  resume: resumeId,
  args,
  cwd: process.cwd(),
  envHome: process.env.HOME ?? null,
  envConfigDir: process.env.CLAUDE_CONFIG_DIR ?? null,
  envBaseUrl: process.env.ANTHROPIC_BASE_URL ?? null,
  envPwd: process.env.PWD ?? null,
  envMarker: process.env.CSB_TEST_MARKER ?? null,
  envFlags: {
    disableNonessentialTraffic: process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC ?? null,
    disableTelemetry: process.env.DISABLE_TELEMETRY ?? null,
    disableAutoupdater: process.env.DISABLE_AUTOUPDATER ?? null,
  },
});

function writeFrame(frame) {
  process.stdout.write(JSON.stringify(frame) + '\n');
}

function sendControlResponse(frame, responsePayload) {
  writeFrame({
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: frame.request_id,
      response: responsePayload,
    },
  });
}

function emitAssistant(text) {
  writeFrame({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text }] },
    session_id: sessionId,
  });
}

function emitResult(text) {
  record('result', { text });
  writeFrame({
    type: 'result',
    subtype: 'success',
    is_error: false,
    num_turns: 1,
    session_id: sessionId,
    result: text,
  });
}

function emitControlRequest(requestId, request, pendingEntry) {
  pendingRequests.set(requestId, pendingEntry);
  record('control_request', { requestId, subtype: request.subtype, tool_name: request.tool_name || null });
  writeFrame({ type: 'control_request', request_id: requestId, request });
}

function handleUserMessage(frame) {
  const text = Array.isArray(frame.message?.content)
    ? frame.message.content.filter((block) => block.type === 'text').map((block) => block.text).join('')
    : String(frame.message?.content ?? '');
  messageCount += 1;
  messageHistory.push(text);
  record('user_message', { text, count: messageCount });
  // Real CLI with --replay-user-messages echoes the user frame back out.
  writeFrame(frame);

  if (firstTurn) {
    firstTurn = false;
    writeFrame({ type: 'system', subtype: 'init', session_id: sessionId, pid: process.pid });
  }

  if (text.includes('malformed-output')) {
    process.stdout.write('not-json-{{{' + '\n');
    emitAssistant('malformed-ok');
    emitResult('malformed-ok');
    return;
  }

  if (text.includes('oversized-output')) {
    emitAssistant('x'.repeat(4096));
    emitResult('oversized-done');
    return;
  }

  if (text.includes('future-frame')) {
    writeFrame({ type: 'future_worker_frame', payload: { value: 1 } });
    emitAssistant('future-ok');
    emitResult('future-ok');
    return;
  }

  if (text.includes('slow')) {
    emitAssistant('slow-start');
    setTimeout(() => {
      emitAssistant('slow-done');
      emitResult('slow-done');
    }, 450);
    return;
  }

  if (text.includes('perm')) {
    const requestId = `perm-${++requestCounter}`;
    emitControlRequest(requestId, {
      subtype: 'can_use_tool',
      tool_name: 'Write',
      display_name: 'Write',
      input: { file_path: '/tmp/fake-perm.txt', content: text },
      description: text,
      tool_use_id: 'fake-tool-use',
    }, { kind: 'perm', requestId, text });
    return;
  }

  if (text.includes('question')) {
    const requestId = `question-${++requestCounter}`;
    emitControlRequest(requestId, {
      subtype: 'can_use_tool',
      tool_name: 'AskUserQuestion',
      display_name: 'AskUserQuestion',
      input: {
        questions: [{
          question: 'Which?',
          header: 'Choice',
          options: [{ label: 'Red' }, { label: 'Blue' }],
          multiSelect: false,
        }],
      },
      tool_use_id: 'fake-question-tool',
    }, { kind: 'question', requestId, text });
    return;
  }

  if (text.includes('dialog')) {
    const requestId = `dialog-${++requestCounter}`;
    emitControlRequest(requestId, {
      subtype: 'request_user_dialog',
      dialog_kind: 'fake_dialog',
      payload: { message: text },
      tool_use_id: 'fake-dialog-tool',
    }, { kind: 'dialog', requestId, text });
    return;
  }

  if (text.includes('hook')) {
    const requestId = `hook-${++requestCounter}`;
    emitControlRequest(requestId, {
      subtype: 'hook_callback',
      callback_id: 'hook_0',
      hook_event: 'PreToolUse',
      input: { file_path: '/tmp/fake' },
    }, { kind: 'host', requestId, text });
    return;
  }

  if (text.includes('mcp')) {
    const requestId = `mcp-${++requestCounter}`;
    emitControlRequest(requestId, {
      subtype: 'mcp_message',
      server_name: 'fake',
      message: { method: 'ping' },
    }, { kind: 'host', requestId, text });
    return;
  }

  if (text.includes('unknownreq')) {
    const requestId = `unknown-${++requestCounter}`;
    emitControlRequest(requestId, {
      subtype: 'future_control',
      payload: { value: 1 },
    }, { kind: 'unknown', requestId, text });
    return;
  }

  if (text.includes('cancelreq')) {
    const requestId = `cancel-${++requestCounter}`;
    emitControlRequest(requestId, {
      subtype: 'can_use_tool',
      tool_name: 'Write',
      tool_use_id: 'cancel-tool',
      input: { file_path: '/tmp/cancel' },
    }, { kind: 'perm', requestId, text });
    setTimeout(() => writeFrame({ type: 'control_cancel_request', request_id: requestId }), 40);
    return;
  }

  if (text.includes('pid')) {
    emitAssistant(`pid=${process.pid} count=${messageCount}`);
    emitResult(`pid=${process.pid} count=${messageCount}`);
    return;
  }

  if (text.includes('history')) {
    const answer = `messages=${messageCount} last=${messageHistory.at(-1)}`;
    emitAssistant(answer);
    emitResult(answer);
    return;
  }

  emitAssistant(`echo:${text}`);
  emitResult(`echo:${text}`);
}

function handleControlResponse(frame) {
  const response = frame.response || {};
  const requestId = response.request_id;
  record('control_response', {
    requestId,
    subtype: response.subtype,
    behavior: response.response?.behavior ?? null,
    payload: response.response ?? null,
  });

  // Real CLI echoes accepted control_response frames back to the client.
  writeFrame({ type: 'control_response', response });

  const pending = pendingRequests.get(requestId);
  if (!pending) return;
  pendingRequests.delete(requestId);

  if (response.subtype !== 'success') {
    const text = `${pending.kind} error:${response.error || 'unknown'}`;
    emitAssistant(text);
    emitResult(text);
    return;
  }

  const payload = response.response || {};
  if (pending.kind === 'perm') {
    const text = `perm:${payload.behavior}`;
    emitAssistant(text);
    emitResult(text);
  } else if (pending.kind === 'question') {
    const answers = JSON.stringify(payload.updatedInput?.answers ?? null);
    const text = `answers:${answers}`;
    emitAssistant(text);
    emitResult(text);
  } else if (pending.kind === 'dialog') {
    const text = `dialog:${JSON.stringify(payload)}`;
    emitAssistant(text);
    emitResult(text);
  } else if (pending.kind === 'host') {
    const text = `host:${JSON.stringify(payload)}`;
    emitAssistant(text);
    emitResult(text);
  } else if (pending.kind === 'unknown') {
    const text = `unknown:${JSON.stringify(payload)}`;
    emitAssistant(text);
    emitResult(text);
  }
}

let inputBuffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  inputBuffer += chunk;
  let newlineIndex;
  while ((newlineIndex = inputBuffer.indexOf('\n')) >= 0) {
    let line = inputBuffer.slice(0, newlineIndex);
    inputBuffer = inputBuffer.slice(newlineIndex + 1);
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (!line.trim()) continue;
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      record('raw_line', { line });
      continue;
    }

    if (frame.type === 'control_request' && frame.request?.subtype === 'initialize') {
      record('initialize', { requestId: frame.request_id });
      sendControlResponse(frame, {
        commands: initCommands,
        ...(process.env.FAKE_INIT_NO_SESSION_STATE === '1' ? {} : { session_state: { session_id: sessionId } }),
        agent_sdk_version: '0.3.358',
      });
    } else if (frame.type === 'control_request' && frame.request?.subtype === 'get_settings') {
      sendControlResponse(frame, { commands: initCommands });
    } else if (frame.type === 'user') {
      handleUserMessage(frame);
    } else if (frame.type === 'control_response') {
      handleControlResponse(frame);
    } else {
      record('unknown_client_frame', { frameType: frame.type });
    }
  }
});

const ignoreShutdown = process.env.FAKE_IGNORE_SHUTDOWN === '1';
if (ignoreShutdown) setInterval(() => {}, 1000);

process.stdin.on('end', () => {
  record('stdin_end');
  if (!ignoreShutdown) process.exit(0);
});

process.on('SIGTERM', () => {
  record('sigterm');
  if (!ignoreShutdown) process.exit(0);
});
