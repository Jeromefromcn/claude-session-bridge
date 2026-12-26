#!/usr/bin/env node
// Fake Claude CLI used by the logging-proxy tests. Echoes each input line back
// as an NDJSON frame, exposes selected env/argv for assertions, and exits 7
// when asked to by an input line containing "exit-now".

const args = process.argv.slice(2);

process.stdout.write(JSON.stringify({
  type: 'system',
  subtype: 'fake_ready',
  argv: args,
  hasAuthToken: typeof process.env.ANTHROPIC_AUTH_TOKEN === 'string',
}) + '\n');

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newlineIndex;
  while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, newlineIndex);
    buffer = buffer.slice(newlineIndex + 1);
    let parsed = null;
    try { parsed = JSON.parse(line); } catch { /* handled below */ }
    if (parsed && parsed.type === 'trigger_exit') {
      process.stdout.write(JSON.stringify({ type: 'result', exit_requested: true }) + '\n');
      process.exit(7);
    }
    if (parsed) {
      process.stdout.write(JSON.stringify({
        type: 'echo',
        request_id: parsed.request_id,
        raw: line,
        token_echo: process.env.ANTHROPIC_AUTH_TOKEN ?? null,
        args,
      }) + '\n');
    } else {
      process.stdout.write(`RAW:${line}\n`);
    }
  }
});
process.stdin.on('end', () => {
  if (buffer.length > 0) process.stdout.write(`RAW:${buffer}\n`);
  process.stdout.write(JSON.stringify({ type: 'system', subtype: 'fake_eof' }) + '\n');
});
process.stderr.write('fake-claude stderr line\n');
