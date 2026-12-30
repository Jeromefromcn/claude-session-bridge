import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  PROTOCOL_VERSION,
  getMaxLineBytes,
  getStateDir,
  getSocketPath,
  workerExitCode,
} from '../shared/protocol.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const daemonMainPath = path.resolve(__dirname, '..', 'daemon', 'main.mjs');

function debugLog(message) {
  if (process.env.CSB_BRIDGE_DEBUG === '1') {
    process.stderr.write(`[csb-bridge] ${message}\n`);
  }
}

const rawArgs = process.argv.slice(2);
const realBinary = rawArgs[0];
const cliArgs = rawArgs.slice(1);

if (!realBinary) {
  process.stderr.write('usage: bridge.mjs <real-claude-binary> [args...]\n');
  process.exit(2);
}

const socketPath = process.env.CSB_SOCKET || getSocketPath();
const stateDir = getStateDir();
const autostart = process.env.CSB_DAEMON_AUTOSTART !== '0';
const maxLineBytes = getMaxLineBytes(process.env);

let socket = null;
let attached = false;
let stdinEnded = false;
let finishing = false;
let pendingStdinLines = [];
let pendingStdinBytes = 0;
let stdinBuffer = '';
let socketBuffer = '';
let exitCode = 1;
let inputMode = 'buffering';
let stdinDecoder = null;
const preDecisionChunks = [];
let preDecisionBytes = 0;
let fallbackChild = null;

function sanitizedEnv(env) {
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') out[key] = value;
  }
  return out;
}

function sendMessage(message) {
  if (!socket || socket.destroyed || !socket.writable) return;
  socket.write(`${JSON.stringify(message)}\n`);
}

function failOversizedInput() {
  process.stderr.write(`csb-bridge: input line exceeded ${maxLineBytes} bytes\n`);
  if (attached) sendMessage({ type: 'detach' });
  finish(1);
}

function sendClientFrame(line) {
  if (!attached) {
    pendingStdinBytes += Buffer.byteLength(line, 'utf8');
    if (pendingStdinBytes > maxLineBytes) {
      failOversizedInput();
      return;
    }
    pendingStdinLines.push(line);
    return;
  }
  sendMessage({ type: 'client_frame', frame: line });
}

function flushPendingStdin() {
  if (!attached || pendingStdinLines.length === 0) return;
  const lines = pendingStdinLines;
  pendingStdinLines = [];
  pendingStdinBytes = 0;
  for (const line of lines) sendMessage({ type: 'client_frame', frame: line });
}

function finish(code) {
  if (finishing) return;
  finishing = true;
  exitCode = code;
  if (socket && !socket.destroyed) {
    try { socket.end(); } catch { /* ignore */ }
  }
  const flushAndExit = () => process.exit(exitCode);
  if (process.stdout.writableLength > 0) {
    process.stdout.write('', flushAndExit);
  } else {
    setImmediate(flushAndExit);
  }
}

function daemonLogFile() {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  return path.join(stateDir, 'daemon.log');
}

function spawnDaemonDetached() {
  const args = [daemonMainPath, '--socket', socketPath];
  try {
    args.push('--log', daemonLogFile());
  } catch {
    // Let the daemon start without file logging if the state dir is unavailable.
  }
  const child = spawn(process.execPath, args, {
    cwd: process.cwd(),
    env: process.env,
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  debugLog(`spawned daemon pid=${child.pid}`);
}

function connectOnce() {
  return new Promise((resolve, reject) => {
    const conn = net.connect(socketPath);
    const onError = (err) => {
      conn.removeListener('connect', onConnect);
      conn.destroy();
      reject(err);
    };
    const onConnect = () => {
      conn.removeListener('error', onError);
      resolve(conn);
    };
    conn.once('error', onError);
    conn.once('connect', onConnect);
  });
}

async function connectToDaemon() {
  try {
    return await connectOnce();
  } catch (err) {
    if (!autostart || (err.code !== 'ENOENT' && err.code !== 'ECONNREFUSED')) throw err;
    spawnDaemonDetached();
    const deadline = Date.now() + 5000;
    let lastError = err;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      try {
        return await connectOnce();
      } catch (retryErr) {
        lastError = retryErr;
      }
    }
    throw lastError;
  }
}

function handleDaemonMessage(message) {
  if (!message || typeof message !== 'object') return;
  if (message.type === 'attach_ok') {
    attached = true;
    debugLog(`attached session=${message.sessionId}`);
    flushPendingStdin();
    return;
  }
  if (message.type === 'frame') {
    if (typeof message.frame !== 'string') return;
    const ok = process.stdout.write(`${message.frame}\n`);
    if (!ok) {
      socket.pause();
      process.stdout.once('drain', () => {
        if (socket && !socket.destroyed) socket.resume();
      });
    }
    return;
  }
  if (message.type === 'stderr') {
    if (typeof message.data === 'string') process.stderr.write(message.data);
    return;
  }
  if (message.type === 'worker_exit') {
    debugLog(`worker exited code=${message.code} signal=${message.signal}`);
    finish(workerExitCode(message.code, message.signal));
    return;
  }
  if (message.type === 'error') {
    process.stderr.write(`csb-bridge: ${message.message || 'daemon error'}\n`);
    finish(1);
  }
}

function wireSocket(conn) {
  socket = conn;
  conn.setEncoding('utf8');
  conn.on('data', (chunk) => {
    socketBuffer += chunk;
    let newlineIndex;
    while ((newlineIndex = socketBuffer.indexOf('\n')) >= 0) {
      const line = socketBuffer.slice(0, newlineIndex);
      socketBuffer = socketBuffer.slice(newlineIndex + 1);
      if (!line.trim()) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      handleDaemonMessage(message);
    }
  });
  conn.on('close', () => {
    if (finishing) return;
    if (stdinEnded) {
      finish(0);
    } else {
      process.stderr.write('csb-bridge: daemon connection closed\n');
      finish(1);
    }
  });
  conn.on('error', (err) => {
    if (err.code === 'EPIPE' || err.code === 'ECONNRESET') return;
    process.stderr.write(`csb-bridge: daemon socket error: ${err.message}\n`);
  });
}

function begin() {
  sendMessage({
    type: 'attach',
    protocol: PROTOCOL_VERSION,
    realBinary,
    args: cliArgs,
    cwd: process.cwd(),
    env: sanitizedEnv(process.env),
  });
}

function handleStdinLine(line) {
  if (!line.trim()) return;
  sendClientFrame(line.endsWith('\r') ? line.slice(0, -1) : line);
}

function feedBridgedText(text) {
  stdinBuffer += text;
  let newlineIndex;
  while ((newlineIndex = stdinBuffer.indexOf('\n')) >= 0) {
    const line = stdinBuffer.slice(0, newlineIndex);
    stdinBuffer = stdinBuffer.slice(newlineIndex + 1);
    if (Buffer.byteLength(line, 'utf8') > maxLineBytes) {
      stdinBuffer = '';
      failOversizedInput();
      return;
    }
    handleStdinLine(line);
    if (finishing) return;
  }
  if (Buffer.byteLength(stdinBuffer, 'utf8') > maxLineBytes) {
    stdinBuffer = '';
    failOversizedInput();
  }
}

function completeBridgedStdinEnd() {
  if (stdinBuffer.trim()) {
    handleStdinLine(stdinBuffer);
    stdinBuffer = '';
  }
  if (attached) {
    sendMessage({ type: 'detach' });
    try { socket.end(); } catch { /* ignore */ }
  }
  finish(0);
}

function startFallback() {
  inputMode = 'fallback';
  process.stderr.write(
    `csb-bridge: daemon unavailable at ${socketPath}; running without bridge features (no persistence, no web UI, no /bgs, no shared prompts)\n`,
  );
  const child = spawn(realBinary, cliArgs, {
    cwd: process.cwd(),
    env: process.env,
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  fallbackChild = child;
  child.stdin.on('error', () => {});
  child.on('error', (err) => {
    process.stderr.write(`csb-bridge: fallback exec failed: ${err.message}\n`);
    process.exit(err.code === 'ENOENT' ? 127 : 1);
  });
  for (const chunk of preDecisionChunks) child.stdin.write(chunk);
  preDecisionChunks.length = 0;
  preDecisionBytes = 0;
  if (stdinEnded) child.stdin.end();
  child.on('exit', (code, signal) => {
    if (signal) {
      for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.removeAllListeners(sig);
      const signalNumber = os.constants.signals?.[signal];
      const exitWithSignalCode = Number.isInteger(signalNumber) ? 128 + signalNumber : 1;
      try {
        process.kill(process.pid, signal);
      } catch {
        process.exit(exitWithSignalCode);
        return;
      }
      setTimeout(() => process.exit(exitWithSignalCode), 100);
    } else {
      process.exit(code ?? 1);
    }
  });
}

process.stdin.on('data', (chunk) => {
  if (finishing) return;
  if (inputMode === 'buffering') {
    preDecisionChunks.push(chunk);
    preDecisionBytes += chunk.length;
    if (preDecisionBytes > maxLineBytes) {
      process.stderr.write(`csb-bridge: input line exceeded ${maxLineBytes} bytes\n`);
      process.exit(1);
    }
    return;
  }
  if (inputMode === 'bridged') {
    feedBridgedText(stdinDecoder.write(chunk));
    return;
  }
  fallbackChild?.stdin.write(chunk);
});

function handleStdinEnd() {
  if (stdinEnded) return;
  stdinEnded = true;
  if (inputMode === 'buffering') return;
  if (inputMode === 'fallback') {
    try { fallbackChild?.stdin.end(); } catch { /* ignore */ }
    return;
  }
  completeBridgedStdinEnd();
}

process.stdin.on('end', handleStdinEnd);
process.stdin.on('close', handleStdinEnd);
process.stdin.on('error', handleStdinEnd);

process.stdout.on('error', (err) => {
  if (inputMode === 'fallback') return;
  if (err.code === 'EPIPE') {
    // Extension closed its read end; detach but keep the daemon session alive.
    if (attached) sendMessage({ type: 'detach' });
    finish(0);
  }
});
process.stderr.on('error', () => {});

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(signal, () => {
    if (inputMode === 'fallback') {
      try { fallbackChild?.kill(signal); } catch { /* ignore */ }
      return;
    }
    if (attached) sendMessage({ type: 'detach' });
    finish(0);
  });
}

connectToDaemon()
  .then((conn) => {
    inputMode = 'bridged';
    stdinDecoder = new StringDecoder('utf8');
    for (const chunk of preDecisionChunks) feedBridgedText(stdinDecoder.write(chunk));
    preDecisionChunks.length = 0;
    preDecisionBytes = 0;
    wireSocket(conn);
    begin();
    if (stdinEnded) completeBridgedStdinEnd();
  })
  .catch((err) => {
    if (!autostart && (err.code === 'ENOENT' || err.code === 'ECONNREFUSED')) {
      startFallback();
      return;
    }
    process.stderr.write(`csb-bridge: failed to connect to daemon at ${socketPath}: ${err.message}\n`);
    process.exit(1);
  });
