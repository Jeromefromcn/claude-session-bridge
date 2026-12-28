#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { getMaxLineBytes, getSocketPath, getStateDir } from '../shared/protocol.mjs';
import { Daemon } from './daemon.mjs';
import { WebServer } from './web.mjs';

function parseArgs(argv) {
  const options = { socketPath: getSocketPath(), logFile: '', webEnabled: true, webBind: '127.0.0.1', webPort: 3888 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--socket') options.socketPath = argv[++i];
    else if (arg === '--log') options.logFile = argv[++i];
    else if (arg === '--web-bind') options.webBind = argv[++i];
    else if (arg === '--web-port') options.webPort = Number(argv[++i]);
    else if (arg === '--no-web') options.webEnabled = false;
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write('usage: daemon-main.mjs [--socket path] [--log file] [--web-bind addr] [--web-port port] [--no-web]\n');
      process.exit(0);
    }
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));
let logStream = null;
if (options.logFile) {
  fs.mkdirSync(path.dirname(options.logFile), { recursive: true, mode: 0o700 });
  logStream = fs.createWriteStream(options.logFile, { flags: 'a', mode: 0o600 });
}

function log(message) {
  const line = `${new Date().toISOString()} ${message}`;
  if (logStream) logStream.write(`${line}\n`);
  else process.stderr.write(`${line}\n`);
}

function resolveWebToken() {
  if (process.env.CSB_WEB_TOKEN) return { token: process.env.CSB_WEB_TOKEN, source: 'env' };
  const tokenPath = path.join(getStateDir(), 'web-token');
  try {
    const existing = fs.readFileSync(tokenPath, 'utf8').trim();
    if (existing.length >= 16) return { token: existing, source: tokenPath };
  } catch { /* generate a new token */ }
  fs.mkdirSync(path.dirname(tokenPath), { recursive: true, mode: 0o700 });
  const token = randomBytes(32).toString('hex');
  fs.writeFileSync(tokenPath, `${token}\n`, { mode: 0o600 });
  return { token, source: tokenPath };
}

const daemon = new Daemon({ socketPath: options.socketPath, log, maxLineBytes: getMaxLineBytes(process.env) });
let webServer = null;

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log(`signal=${signal}`);
  if (webServer) await webServer.stop();
  await daemon.stop();
  if (logStream) await new Promise((resolve) => logStream.end(resolve));
  process.exit(0);
}

process.on('SIGTERM', () => { shutdown('SIGTERM'); });
process.on('SIGINT', () => { shutdown('SIGINT'); });
process.on('SIGHUP', () => { shutdown('SIGHUP'); });

daemon.start().then(async () => {
  if (!options.webEnabled) return;
  try {
    const { token, source } = resolveWebToken();
    webServer = new WebServer(daemon, { bind: options.webBind, port: options.webPort, token });
    await webServer.start();
    log(`web_token_source ${source}`);
  } catch (err) {
    log(`web_start_failed message=${JSON.stringify(String(err.message))}`);
    try { if (webServer) await webServer.stop(); } catch { /* ignore */ }
    webServer = null;
  }
}).catch((err) => {
  if (err && err.code === 'EALREADY') {
    log(`daemon_already_running socket=${options.socketPath}`);
    if (logStream) logStream.end(() => process.exit(0));
    else process.exit(0);
    return;
  }
  log(`daemon_start_failed message=${JSON.stringify(String(err.message))}`);
  if (logStream) logStream.end(() => process.exit(1));
  else process.exit(1);
});

// Keep the daemon independent of wrapper stdin/stdout.
process.stdin.resume();
process.stdin.on('error', () => {});
