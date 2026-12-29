import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from '../shared/redact.mjs';

export const DEFAULT_LOG_MAX_BYTES = 5 * 1024 * 1024;
export const DEFAULT_LOG_KEEP_FILES = 3;

function parsePositiveInt(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

export function getLogPolicy(env = process.env) {
  const maxBytes = parsePositiveInt(env?.CSB_LOG_MAX_BYTES);
  const keepFiles = parsePositiveInt(env?.CSB_LOG_KEEP_FILES);
  return {
    maxBytes: maxBytes ?? DEFAULT_LOG_MAX_BYTES,
    keepFiles: keepFiles ?? DEFAULT_LOG_KEEP_FILES,
  };
}

function createModeZeroSixHundred(filePath) {
  const fd = fs.openSync(filePath, 'a', 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
  } finally {
    fs.closeSync(fd);
  }
}

export function createLogger({ logFile = '', maxBytes, keepFiles } = {}) {
  const policy = getLogPolicy();
  const limit = maxBytes ?? policy.maxBytes;
  const keep = keepFiles ?? policy.keepFiles;
  let initialized = false;

  function ensureReady() {
    if (initialized) return;
    fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
    if (fs.existsSync(logFile)) {
      try {
        fs.chmodSync(logFile, 0o600);
      } catch {
        // Best effort; write still proceeds.
      }
    } else {
      createModeZeroSixHundred(logFile);
    }
    initialized = true;
  }

  function rotate() {
    const oldest = `${logFile}.${keep}`;
    if (fs.existsSync(oldest)) fs.rmSync(oldest, { force: true });
    for (let i = keep - 1; i >= 1; i -= 1) {
      const from = `${logFile}.${i}`;
      const to = `${logFile}.${i + 1}`;
      if (fs.existsSync(from)) fs.renameSync(from, to);
    }
    if (fs.existsSync(logFile)) fs.renameSync(logFile, `${logFile}.1`);
    createModeZeroSixHundred(logFile);
  }

  function attemptWrite(line) {
    ensureReady();
    const size = fs.statSync(logFile).size;
    const bytes = Buffer.byteLength(line, 'utf8');
    if (size > 0 && size + bytes > limit) rotate();
    fs.appendFileSync(logFile, line, { mode: 0o600 });
  }

  function writeStderr(line) {
    try {
      process.stderr.write(line);
    } catch {
      // Logging must never throw into the daemon.
    }
  }

  return {
    log(message) {
      const line = `${new Date().toISOString()} ${redactSecrets(message)}\n`;
      if (!logFile) {
        writeStderr(line);
        return;
      }
      try {
        attemptWrite(line);
      } catch {
        initialized = false;
        try {
          attemptWrite(line);
        } catch {
          writeStderr(line);
        }
      }
    },
    close() {
      return Promise.resolve();
    },
  };
}
