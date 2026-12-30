#!/usr/bin/env node
import fs from 'node:fs';

const args = process.argv.slice(2);
if (process.env.FALLBACK_MARKER) {
  fs.writeFileSync(process.env.FALLBACK_MARKER, '');
}

const echo = args.includes('--echo');
const termMarker = args.includes('--term-marker');
let selfSignal = null;
const selfSignalIndex = args.indexOf('--self-signal');
if (selfSignalIndex >= 0) selfSignal = args[selfSignalIndex + 1] || 'SIGTERM';

if (termMarker) {
  process.on('SIGTERM', () => {
    process.stderr.write('child-got-sigterm\n', () => process.exit(0));
  });
  process.stderr.write('child-ready\n');
}

if (echo) {
  process.stdin.on('data', (chunk) => {
    process.stdout.write(chunk);
  });
  process.stdin.on('end', () => {
    process.exit(Number(process.env.FALLBACK_EXIT_CODE ?? 0));
  });
} else if (selfSignal) {
  const trigger = () => {
    process.kill(process.pid, selfSignal);
  };
  process.stdin.once('data', trigger);
  process.stdin.on('end', trigger);
  if (process.stdin.readableEnded) trigger();
  setInterval(() => {}, 1000);
} else if (termMarker) {
  process.stdin.resume();
  process.stdin.on('end', () => process.exit(0));
} else {
  process.exit(Number(process.env.FALLBACK_EXIT_CODE ?? 0));
}
