#!/usr/bin/env node
import { PROTOCOL_VERSION, getMaxLineBytes, getSocketPath } from '../shared/protocol.mjs';
import { Daemon } from './daemon.mjs';
import { createLogger, getLogPolicy } from './log.mjs';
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
const logPolicy = getLogPolicy(process.env);
const logger = createLogger({ logFile: options.logFile, ...logPolicy });

function log(message) {
  logger.log(message);
}

let fatalLogged = false;
function logFatal(kind, err) {
  if (fatalLogged) return;
  fatalLogged = true;
  log(`${kind} message=${JSON.stringify(String(err?.message ?? err))}`);
  logger.close().then(() => process.exit(1));
}

process.on('uncaughtException', (err) => logFatal('uncaught_exception', err));
process.on('unhandledRejection', (reason) => logFatal('unhandled_rejection', reason));

const daemon = new Daemon({ socketPath: options.socketPath, log, maxLineBytes: getMaxLineBytes(process.env) });
let webServer = null;

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log(`signal=${signal}`);
  if (webServer) await webServer.stop();
  await daemon.stop();
  await logger.close();
  process.exit(0);
}

process.on('SIGTERM', () => { shutdown('SIGTERM'); });
process.on('SIGINT', () => { shutdown('SIGINT'); });
process.on('SIGHUP', () => { shutdown('SIGHUP'); });

daemon.start().then(async () => {
  const webTarget = options.webEnabled ? `${options.webBind}:${options.webPort}` : 'disabled';
  log(`daemon_start node=${process.version} protocol=${PROTOCOL_VERSION} socket=${options.socketPath} web=${webTarget} log_max_bytes=${logPolicy.maxBytes} log_keep_files=${logPolicy.keepFiles}`);
  if (!options.webEnabled) return;
  try {
    webServer = new WebServer(daemon, {
      bind: options.webBind,
      port: options.webPort,
      allowedHosts: process.env.CSB_WEB_ALLOWED_HOSTS || '',
    });
    await webServer.start();
  } catch (err) {
    log(`web_start_failed message=${JSON.stringify(String(err.message))}`);
    try { if (webServer) await webServer.stop(); } catch { /* ignore */ }
    webServer = null;
  }
}).catch((err) => {
  if (err && err.code === 'EALREADY') {
    log(`daemon_already_running socket=${options.socketPath}`);
    logger.close().then(() => process.exit(0));
    return;
  }
  log(`daemon_start_failed message=${JSON.stringify(String(err.message))}`);
  logger.close().then(() => process.exit(1));
});

// Keep the daemon independent of wrapper stdin/stdout.
process.stdin.resume();
process.stdin.on('error', () => {});
