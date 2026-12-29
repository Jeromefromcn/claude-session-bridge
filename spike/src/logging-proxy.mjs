#!/usr/bin/env node
// Phase 0 pass-through logging proxy.
// Spawns the real Claude Code CLI, forwards stdin/stdout/stderr byte-for-byte,
// and records redacted, truncated NDJSON frame summaries to a log directory.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const MAX_LINE_LOG_BYTES = 256 * 1024;
const DEFAULT_CAPTURE_MAX_BYTES = 16 * 1024 * 1024;
const MAX_PREVIEW_STRING = 800;
const MAX_ARRAY_ITEMS = 30;
const MAX_OBJECT_KEYS = 80;
const MAX_DEPTH = 10;

const argv = process.argv.slice(2);
const realBinary = argv[0];
const cliArgs = argv.slice(1);

if (!realBinary) {
  process.stderr.write('usage: logging-proxy.mjs <real-claude-binary> [args...]\n');
  process.exit(2);
}

const captureDir = process.env.CSB_CAPTURE_DIR ||
  path.join(os.homedir(), '.local', 'state', 'claude-session-bridge', 'captures');

function getCaptureMaxBytes(env = process.env) {
  const raw = env.CSB_CAPTURE_MAX_BYTES;
  if (typeof raw !== 'string' || raw.trim() === '') return DEFAULT_CAPTURE_MAX_BYTES;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_CAPTURE_MAX_BYTES;
}

const captureMaxBytes = getCaptureMaxBytes(process.env);
let captureBytes = 0;
let captureFull = false;

let logFd = -1;
try {
  fs.mkdirSync(captureDir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const logPath = path.join(captureDir, `${stamp}-${process.pid}.ndjson`);
  logFd = fs.openSync(logPath, 'a', 0o600);
} catch (err) {
  process.stderr.write(`logging-proxy: cannot open capture log: ${err.message}\n`);
}

function writeLog(record) {
  if (logFd < 0 || captureFull) return;
  try {
    const line = JSON.stringify(record) + '\n';
    const bytes = Buffer.byteLength(line, 'utf8');
    if (captureBytes > 0 && captureBytes + bytes > captureMaxBytes) {
      captureFull = true;
      const marker = `${JSON.stringify({
        ts: new Date().toISOString(),
        kind: 'capture_truncated',
        limit_bytes: captureMaxBytes,
      })}\n`;
      fs.writeSync(logFd, marker);
      return;
    }
    fs.writeSync(logFd, line);
    captureBytes += bytes;
  } catch {
    // Logging must never break the proxied stream.
  }
}

const secretEnvValues = [];
for (const key of ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']) {
  const value = process.env[key];
  if (typeof value === 'string' && value.length >= 8) {
    secretEnvValues.push(value);
  }
}

const TOKEN_COUNT_KEYS = new Set([
  'max_tokens',
  'max_output_tokens',
  'max_thinking_tokens',
  'input_tokens',
  'output_tokens',
  'cache_read_input_tokens',
  'cache_creation_input_tokens',
  'total_tokens',
  'prompt_tokens',
  'completion_tokens',
  'reasoning_tokens',
  'budget_tokens',
  'token_count',
  'token_budget',
  'tokens',
]);

function isSensitiveKey(key) {
  const lower = key.toLowerCase();
  if (TOKEN_COUNT_KEYS.has(lower)) return false;
  return /token|secret|password|passwd|api[_-]?key|apikey|authorization|cookie|credential|private[_-]?key/.test(lower);
}

function redactString(value) {
  let out = value;
  for (const secret of secretEnvValues) {
    if (out.includes(secret)) out = out.split(secret).join('<redacted:env-secret>');
  }
  out = out.replace(/\b(sk-ant-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{9,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{12,}|Bearer\s+[A-Za-z0-9._~+\/-]{8,}={0,2})/g, '<redacted:token>');
  // Also redact sensitive key/value pairs embedded inside JSON-looking strings.
  out = out.replace(
    /("(?:[^"\\]|\\.)*(?:token|secret|password|passwd|api[_-]?key|apikey|authorization|cookie|credential|private[_-]?key)(?:[^"\\]|\\.)*"\s*:\s*)"(?:[^"\\]|\\.)*"/gi,
    (match, prefix) => {
      const keyMatch = prefix.match(/"([^"]+)"\s*:\s*$/);
      const key = keyMatch ? keyMatch[1] : '';
      if (key && TOKEN_COUNT_KEYS.has(key.toLowerCase())) return match;
      return `${prefix}"<redacted>"`;
    },
  );
  return out;
}

function truncateString(value, max = MAX_PREVIEW_STRING) {
  if (value.length <= max) return value;
  return `${value.slice(0, max)}...<truncated +${value.length - max} chars>`;
}

function sanitize(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return truncateString(redactString(value));
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value !== 'object') return `<${typeof value}>`;
  if (depth >= MAX_DEPTH) return '<max-depth>';
  if (seen.has(value)) return '<circular>';
  seen.add(value);

  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ARRAY_ITEMS).map((item) => sanitize(item, depth + 1, seen));
    if (value.length > MAX_ARRAY_ITEMS) items.push(`<+${value.length - MAX_ARRAY_ITEMS} items>`);
    return items;
  }

  const out = {};
  const keys = Object.keys(value);
  for (const key of keys.slice(0, MAX_OBJECT_KEYS)) {
    if (isSensitiveKey(key)) {
      out[key] = '<redacted>';
    } else {
      out[key] = sanitize(value[key], depth + 1, seen);
    }
  }
  if (keys.length > MAX_OBJECT_KEYS) out['<omitted_keys>'] = keys.length - MAX_OBJECT_KEYS;
  return out;
}

function envFingerprint(value) {
  const digest = crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 12);
  return `<redacted sha256:${digest} len:${String(value).length}>`;
}

function selectEnv(env) {
  const includeExact = new Set([
    'PATH', 'HOME', 'PWD', 'SHELL', 'TERM', 'USER', 'LOGNAME', 'TMPDIR',
    'NODE_OPTIONS', 'BASH_ENV', 'DIRENV_DIR', 'DIRENV_FILE', 'DIRENV_WATCHES',
    'XDG_RUNTIME_DIR', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT',
  ]);
  const includePrefix = ['ANTHROPIC_', 'CLAUDE_', 'DISABLE_', 'DIRENV_'];
  const out = {};
  for (const key of Object.keys(env).sort()) {
    const selected = includeExact.has(key) || includePrefix.some((p) => key.startsWith(p));
    if (!selected) continue;
    const value = env[key];
    if (value === undefined) continue;
    if (/TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL/i.test(key) && !/MODEL|TOKENS$/.test(key)) {
      out[key] = envFingerprint(value);
    } else if (key === 'DIRENV_DIFF' || key === 'DIRENV_WATCHES') {
      out[key] = `<omitted len:${String(value).length}>`;
    } else if (key === 'ANTHROPIC_BASE_URL') {
      out[key] = truncateString(redactString(String(value).replace(/\/\/[^/@]*@/, '//<redacted>@')), 400);
    } else {
      out[key] = truncateString(redactString(String(value)), 2048);
    }
  }
  return out;
}

function summarizeFrame(frame) {
  if (!frame || typeof frame !== 'object') return undefined;
  const summary = {};
  for (const key of ['type', 'subtype', 'request_id', 'session_id', 'parent_tool_use_id', 'is_error', 'event']) {
    if (frame[key] !== undefined) {
      summary[key] = typeof frame[key] === 'object' ? sanitize(frame[key]) : frame[key];
    }
  }
  if (frame.event?.type) summary.event_type = frame.event.type;
  if (frame.request?.subtype) summary.request_subtype = frame.request.subtype;
  if (frame.request?.tool_name) summary.tool_name = frame.request.tool_name;
  if (frame.request?.dialog_kind) summary.dialog_kind = frame.request.dialog_kind;
  if (frame.response?.subtype) summary.response_subtype = frame.response.subtype;
  if (frame.response?.request_id) summary.response_request_id = frame.response.request_id;
  if (frame.response?.response?.behavior) summary.response_behavior = frame.response.response.behavior;
  if (frame.message?.role) summary.role = frame.message.role;
  if (Array.isArray(frame.message?.content)) {
    summary.content_types = [...new Set(frame.message.content.map((block) => block?.type).filter(Boolean))];
    const toolNames = frame.message.content
      .filter((block) => block?.type === 'tool_use' && typeof block.name === 'string')
      .map((block) => block.name);
    if (toolNames.length > 0) summary.tool_names = toolNames;
  }
  return summary;
}

function processLine(buffer, direction, meta) {
  let text = buffer.toString('utf8');
  if (text.endsWith('\r')) text = text.slice(0, -1);
  if (text.length === 0) return;

  const record = {
    ts: new Date().toISOString(),
    dir: direction,
    line_bytes: buffer.length,
    ...meta,
  };

  try {
    const frame = JSON.parse(text);
    record.json = true;
    record.summary = summarizeFrame(frame);
    record.frame = sanitize(frame);
  } catch {
    record.json = false;
    const max = MAX_PREVIEW_STRING;
    record.preview = truncateString(redactString(text), max);
    if (text.length > max) record.truncated = true;
  }
  writeLog(record);
}

function createLineLogger(direction, meta = {}) {
  let chunks = [];
  let pendingBytes = 0;
  let overflow = false;

  function flushLine(segment, endedByNewline) {
    const lineBytes = pendingBytes + segment.length;
    if (overflow || lineBytes > MAX_LINE_LOG_BYTES) {
      writeLog({
        ts: new Date().toISOString(),
        dir: direction,
        kind: 'oversized_line',
        line_bytes: lineBytes,
        truncated: true,
        ...meta,
      });
    } else {
      const parts = chunks.length > 0 ? [...chunks, segment] : [segment];
      processLine(Buffer.concat(parts, lineBytes), direction, meta);
    }
    chunks = [];
    pendingBytes = 0;
    overflow = false;
    void endedByNewline;
  }

  return {
    push(chunk) {
      let start = 0;
      while (start < chunk.length) {
        const newlineIndex = chunk.indexOf(0x0a, start);
        if (newlineIndex === -1) {
          const remaining = chunk.length - start;
          if (!overflow) {
            if (pendingBytes + remaining > MAX_LINE_LOG_BYTES) {
              overflow = true;
              chunks = [];
            } else {
              chunks.push(chunk.subarray(start));
              pendingBytes += remaining;
            }
          }
          break;
        }
        const segment = chunk.subarray(start, newlineIndex);
        flushLine(segment, true);
        start = newlineIndex + 1;
      }
    },
    flush() {
      if (pendingBytes > 0 || overflow) flushLine(Buffer.alloc(0), false);
    },
  };
}

function summarizeArgv(args) {
  return args.map((arg) => truncateString(redactString(arg), 1024));
}

writeLog({
  ts: new Date().toISOString(),
  event: 'start',
  pid: process.pid,
  ppid: process.ppid,
  cwd: process.cwd(),
  real_binary: realBinary,
  argv: summarizeArgv(cliArgs),
  node_version: process.version,
  env: selectEnv(process.env),
});

const child = spawn(realBinary, cliArgs, {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: process.env,
  cwd: process.cwd(),
});

const inLogger = createLineLogger('in');
const outLogger = createLineLogger('out');
const errLogger = createLineLogger('err');
const logStderr = process.env.CSB_LOG_STDERR === '1';

const counters = { stdin_bytes: 0, stdout_bytes: 0, stderr_bytes: 0 };
const recentStderr = [];
let finished = false;
let exitDelivered = false;

function rememberStderr(text) {
  const line = truncateString(redactString(text), 400);
  if (!line) return;
  recentStderr.push(line);
  if (recentStderr.length > 5) recentStderr.shift();
}

process.stdin.on('data', (chunk) => {
  counters.stdin_bytes += chunk.length;
  inLogger.push(chunk);
  if (!child.stdin.destroyed && child.stdin.writable) {
    if (!child.stdin.write(chunk)) {
      process.stdin.pause();
      child.stdin.once('drain', () => process.stdin.resume());
    }
  }
});
process.stdin.on('end', () => {
  inLogger.flush();
  if (!child.stdin.destroyed) child.stdin.end();
});
process.stdin.on('error', (err) => {
  writeLog({ ts: new Date().toISOString(), kind: 'stdin_error', code: err.code || null, message: redactString(String(err.message)) });
});
child.stdin.on('error', (err) => {
  if (err.code !== 'EPIPE') {
    writeLog({ ts: new Date().toISOString(), kind: 'child_stdin_error', code: err.code || null, message: redactString(String(err.message)) });
  }
});

child.stdout.on('data', (chunk) => {
  counters.stdout_bytes += chunk.length;
  outLogger.push(chunk);
  if (!process.stdout.write(chunk)) {
    child.stdout.pause();
    process.stdout.once('drain', () => child.stdout.resume());
  }
});
child.stdout.on('end', () => outLogger.flush());
process.stdout.on('error', (err) => {
  if (err.code === 'EPIPE') return;
  writeLog({ ts: new Date().toISOString(), kind: 'stdout_error', code: err.code || null, message: redactString(String(err.message)) });
});

let stderrTextBuffer = '';
child.stderr.on('data', (chunk) => {
  counters.stderr_bytes += chunk.length;
  process.stderr.write(chunk);
  if (logStderr) errLogger.push(chunk);
  stderrTextBuffer += chunk.toString('utf8');
  const lines = stderrTextBuffer.split('\n');
  stderrTextBuffer = lines.pop() ?? '';
  for (const line of lines) rememberStderr(line);
  if (stderrTextBuffer.length > 8192) {
    rememberStderr(stderrTextBuffer);
    stderrTextBuffer = '';
  }
});
child.stderr.on('end', () => {
  if (logStderr) errLogger.flush();
  if (stderrTextBuffer) {
    rememberStderr(stderrTextBuffer);
    stderrTextBuffer = '';
  }
});
process.stderr.on('error', () => {});

child.on('error', (err) => {
  writeLog({
    ts: new Date().toISOString(),
    event: 'spawn_error',
    code: err.code || null,
    message: redactString(String(err.message)),
  });
  process.stderr.write(`logging-proxy: failed to start ${realBinary}: ${err.message}\n`);
  exitDelivered = true;
  process.exitCode = 127;
  if (finished) return;
  finished = true;
  finalize(127);
});

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT']) {
  process.on(signal, () => {
    writeLog({ ts: new Date().toISOString(), event: 'signal', signal });
    if (!child.killed) {
      try { child.kill(signal); } catch { /* child already gone */ }
    }
  });
}

function finalize(code) {
  inLogger.flush();
  outLogger.flush();
  if (logStderr) errLogger.flush();
  writeLog({
    ts: new Date().toISOString(),
    event: 'end',
    exit_code: child.exitCode,
    signal: child.signalCode,
    ...counters,
    recent_stderr: recentStderr,
  });
  if (logFd >= 0) {
    try { fs.closeSync(logFd); } catch { /* ignore */ }
    logFd = -1;
  }
  if (exitDelivered) return;
  exitDelivered = true;
  try { process.stdin.pause(); process.stdin.destroy(); } catch { /* ignore */ }
  const flushAndExit = () => process.exit(code);
  if (process.stdout.writableLength > 0) {
    process.stdout.write('', flushAndExit);
  } else {
    flushAndExit();
  }
}

child.on('close', (code, signal) => {
  if (finished) return;
  finished = true;
  let exitCode = code ?? 1;
  if (signal) {
    const signalNumber = os.constants.signals[signal];
    exitCode = signalNumber ? 128 + signalNumber : 1;
  }
  finalize(exitCode);
});
