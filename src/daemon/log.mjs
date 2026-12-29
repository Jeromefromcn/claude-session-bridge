import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from '../shared/redact.mjs';

export function createLogger({ logFile = '' } = {}) {
  let stream = null;
  if (logFile) {
    fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
    stream = fs.createWriteStream(logFile, { flags: 'a', mode: 0o600 });
  }
  return {
    log(message) {
      const line = `${new Date().toISOString()} ${redactSecrets(message)}\n`;
      if (stream) stream.write(line);
      else process.stderr.write(line);
    },
    close() {
      if (!stream) return Promise.resolve();
      const current = stream;
      stream = null;
      return new Promise((resolve) => current.end(resolve));
    },
  };
}
