#!/usr/bin/env node
// Phase 0 probe harness: launches the logging wrapper with extension-like CLI
// arguments and exercises stream-json scenarios against the real local CLI.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');

const bundledClaude = '/home/ubuntu/.vscode-server/extensions/anthropic.claude-code-2.1.358-linux-arm64/resources/native-binary/claude';

function parseArgs(argv) {
  const options = {
    scenario: 'basic',
    cwd: repoRoot,
    captureDir: process.env.CSB_CAPTURE_DIR ||
      path.join(os.homedir(), '.local', 'state', 'claude-session-bridge', 'captures'),
    wrapper: path.join(repoRoot, 'spike', 'bin', 'csb-logging-wrapper.sh'),
    realClaude: process.env.CSB_REAL_CLAUDE || (fs.existsSync(bundledClaude) ? bundledClaude : 'claude'),
    permissionMode: 'default',
    settingSources: 'user,project,local',
    skipPermissions: false,
    resume: '',
    timeoutMs: 180000,
    model: '',
    extraArgs: [],
    allowPrompt: true,
    doubleInit: false,
    keepAliveMs: 0,
    detachOnInit: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    switch (arg) {
      case '--scenario': options.scenario = next(); break;
      case '--cwd': options.cwd = next(); break;
      case '--capture-dir': options.captureDir = next(); break;
      case '--wrapper': options.wrapper = next(); break;
      case '--real-claude': options.realClaude = next(); break;
      case '--permission-mode': options.permissionMode = next(); break;
      case '--setting-sources': options.settingSources = next(); break;
      case '--skip-permissions': options.skipPermissions = true; break;
      case '--resume': options.resume = next(); break;
      case '--timeout-ms': options.timeoutMs = Number(next()); break;
      case '--model': options.model = next(); break;
      case '--extra-arg': options.extraArgs.push(next()); break;
      case '--deny': options.allowPrompt = false; break;
      case '--double-init': options.doubleInit = true; break;
      case '--keep-alive-ms': options.keepAliveMs = Number(next()); break;
      case '--detach-on-init': options.detachOnInit = true; break;
      default: throw new Error(`unknown option: ${arg}`);
    }
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));

const scenarioPrompts = {
  basic: 'Reply with exactly the single word: PONG. Do not use any tools.',
  tool: 'Use the Bash tool to run exactly: printf csb-tool-ok. Then reply with the output.',
  permission: 'Use the Bash tool to run exactly: printf csb-perm-ok. Then reply with the output.',
  write: 'Use the Write tool to create the file /tmp/csb-probe-write.txt with content exactly: csb-write-ok. Then reply with one word: DONE.',
  question: 'Use the AskUserQuestion tool to ask me which color I prefer, using the header "Color" and the options "Red" and "Blue". Do not ask in plain text; call the tool.',
  resume: 'What did I ask you before? Reply with one short sentence.',
};

const prompt = scenarioPrompts[options.scenario] || options.scenario;
const cliArgs = [
  '--output-format', 'stream-json',
  '--verbose',
  '--input-format', 'stream-json',
  '--max-thinking-tokens=31999',
  '--permission-prompt-tool=stdio',
  `--setting-sources=${options.settingSources}`,
  `--permission-mode=${options.permissionMode}`,
  '--include-partial-messages',
  '--replay-user-messages',
  '--no-chrome',
];
if (options.skipPermissions) cliArgs.push('--allow-dangerously-skip-permissions');
if (options.resume) cliArgs.push('--resume', options.resume);
if (options.model) cliArgs.push('--model', options.model);
cliArgs.push(...options.extraArgs);

const child = spawn(options.wrapper, [options.realClaude, ...cliArgs], {
  cwd: options.cwd,
  env: {
    ...process.env,
    CSB_CAPTURE_DIR: options.captureDir,
  },
  stdio: ['pipe', 'pipe', 'pipe'],
});

function log(message) {
  process.stderr.write(`[drive] ${message}\n`);
}

function sendFrame(frame) {
  child.stdin.write(JSON.stringify(frame) + '\n');
}

const pendingInitIds = new Set();
let secondInitSent = false;
let initialized = false;
let promptSent = false;
let sawResult = false;
let sessionId = '';
let finished = false;
const handledControlRequests = new Set();
let detaching = false;

function saveSession() {
  if (!sessionId) return;
  try {
    fs.mkdirSync(options.captureDir, { recursive: true });
    fs.writeFileSync(
      path.join(options.captureDir, 'last-session.json'),
      JSON.stringify({ sessionId, scenario: options.scenario, at: new Date().toISOString() }, null, 2),
    );
  } catch { /* ignore */ }
}

function finish(exitCode = 0) {
  if (finished) return;
  finished = true;
  clearTimeout(overallTimer);
  saveSession();
  try { child.stdin.end(); } catch { /* ignore */ }
  setTimeout(() => {
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
  }, 1500).unref();
  setTimeout(() => {
    process.exit(exitCode);
  }, 3000).unref();
}

const overallTimer = setTimeout(() => {
  log(`timeout after ${options.timeoutMs}ms; terminating`);
  try { child.kill('SIGTERM'); } catch { /* ignore */ }
  setTimeout(() => process.exit(124), 1500).unref();
}, options.timeoutMs);

function sendUserPrompt() {
  if (promptSent) return;
  promptSent = true;
  log(`sending user prompt for scenario=${options.scenario}: ${JSON.stringify(prompt.slice(0, 120))}`);
  sendFrame({
    type: 'user',
    session_id: '',
    message: { role: 'user', content: [{ type: 'text', text: prompt }] },
    parent_tool_use_id: null,
  });
}

function sendInitialize() {
  const requestId = `csb-init-${crypto.randomBytes(6).toString('hex')}`;
  pendingInitIds.add(requestId);
  sendFrame({
    type: 'control_request',
    request_id: requestId,
    request: {
      subtype: 'initialize',
      hooks: {},
      sdkMcpServers: [],
      supportedDialogKinds: [],
      agentSdkVersion: '0.3.358',
    },
  });
}

function answerCanUseTool(frame) {
  const request = frame.request || {};
  const toolName = request.tool_name || '';
  const toolUseId = request.tool_use_id;
  const input = request.input ?? {};
  const makeSuccess = (response) => {
    sendFrame({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: frame.request_id,
        response: { ...response, toolUseID: toolUseId },
      },
    });
  };

  if (toolName === 'AskUserQuestion') {
    const answers = {};
    for (const question of input.questions ?? []) {
      const key = question.question || question.header || 'question';
      const first = question.options?.[0];
      const label = first?.label ?? 'Red';
      answers[key] = question.multiSelect ? [label] : label;
    }
    log(`answer AskUserQuestion ${frame.request_id} answers=${JSON.stringify(answers)}`);
    makeSuccess({ behavior: 'allow', updatedInput: { ...input, answers } });
    return;
  }

  if (!options.allowPrompt) {
    log(`deny can_use_tool ${frame.request_id} tool=${toolName}`);
    makeSuccess({ behavior: 'deny', message: 'Denied by csb probe', interrupt: false });
    return;
  }

  log(`allow can_use_tool ${frame.request_id} tool=${toolName}`);
  makeSuccess({ behavior: 'allow', updatedInput: input });
}

function handleControlRequest(frame) {
  if (handledControlRequests.has(frame.request_id)) return;
  handledControlRequests.add(frame.request_id);
  const subtype = frame.request?.subtype;
  log(`control_request ${frame.request_id} subtype=${subtype}`);
  if (subtype === 'can_use_tool') {
    answerCanUseTool(frame);
  } else if (subtype === 'request_user_dialog') {
    const dialogKind = frame.request?.dialog_kind;
    const payload = frame.request?.payload;
    log(`request_user_dialog kind=${dialogKind} payload=${JSON.stringify(payload).slice(0, 500)}`);
    // Leave unanswered probes visible instead of guessing; recorded in the capture log.
    sendFrame({
      type: 'control_response',
      response: {
        subtype: 'error',
        request_id: frame.request_id,
        error: `csb probe does not auto-answer request_user_dialog kind=${dialogKind}`,
      },
    });
  } else if (subtype === 'initialize') {
    // Host-side initialize; not expected from the CLI.
    sendFrame({
      type: 'control_response',
      response: { subtype: 'error', request_id: frame.request_id, error: 'unexpected initialize from CLI' },
    });
  } else {
    sendFrame({
      type: 'control_response',
      response: {
        subtype: 'error',
        request_id: frame.request_id,
        error: `csb probe does not handle control_request subtype=${subtype}`,
      },
    });
  }
}

let stdoutBuffer = '';
child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  stdoutBuffer += chunk;
  let newlineIndex;
  while ((newlineIndex = stdoutBuffer.indexOf('\n')) >= 0) {
    const line = stdoutBuffer.slice(0, newlineIndex);
    stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
    if (!line.trim()) continue;
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      log(`non-json stdout line: ${line.slice(0, 200)}`);
      continue;
    }

    if (frame.type === 'control_request') {
      handleControlRequest(frame);
    } else if (frame.type === 'control_response') {
      const rid = frame.response?.request_id;
      const subtype = frame.response?.subtype;
      log(`control_response ${rid} subtype=${subtype}`);
      if (pendingInitIds.has(rid)) {
        pendingInitIds.delete(rid);
        if (subtype === 'success') {
          initialized = true;
          const response = frame.response?.response;
          if (response && typeof response === 'object') {
            log(`initialize response keys=${Object.keys(response).join(',')}`);
          }
          if (options.doubleInit && !secondInitSent) {
            secondInitSent = true;
            log('sending second initialize on the same live worker');
            sendInitialize();
          } else if (pendingInitIds.size === 0) {
            sendUserPrompt();
          }
        } else {
          log(`initialize failed: ${JSON.stringify(frame.response).slice(0, 500)}`);
          finish(1);
        }
      }
    } else if (frame.type === 'system' && frame.subtype === 'init') {
      sessionId = frame.session_id || frame.sessionId || sessionId;
      saveSession();
      log(`init session_id=${sessionId} model=${frame.model ?? ''} permissionMode=${frame.permissionMode ?? ''}`);
      if (options.detachOnInit && !detaching) {
        detaching = true;
        log('detaching right after system/init (simulated extension close)');
        setTimeout(() => {
          try { child.stdin.end(); } catch { /* ignore */ }
          setTimeout(() => process.exit(0), 300).unref();
        }, 100).unref();
      }
    } else if (frame.type === 'assistant') {
      const blocks = frame.message?.content ?? [];
      const text = blocks.filter((block) => block.type === 'text').map((block) => block.text).join('');
      const toolUses = blocks.filter((block) => block.type === 'tool_use').map((block) => `${block.name}(${JSON.stringify(block.input).slice(0, 200)})`);
      if (text) log(`assistant text: ${JSON.stringify(text.slice(0, 240))}`);
      if (toolUses.length > 0) log(`assistant tool_use: ${toolUses.join(' ')}`);
    } else if (frame.type === 'user') {
      const blocks = frame.message?.content;
      if (Array.isArray(blocks)) {
        for (const block of blocks) {
          if (block.type === 'tool_result') {
            log(`tool_result id=${block.tool_use_id} is_error=${block.is_error === true}`);
          }
        }
      }
    } else if (frame.type === 'result') {
      sawResult = true;
      log(`result subtype=${frame.subtype} is_error=${frame.is_error === true} num_turns=${frame.num_turns} session_id=${frame.session_id ?? ''}`);
      if (frame.result) log(`result text: ${JSON.stringify(String(frame.result).slice(0, 300))}`);
      if (options.keepAliveMs > 0) {
        log(`keeping worker alive for ${options.keepAliveMs}ms`);
        setTimeout(() => finish(frame.is_error ? 2 : 0), options.keepAliveMs);
      } else {
        finish(frame.is_error ? 2 : 0);
      }
    } else if (frame.type === 'control_cancel_request') {
      log(`control_cancel_request ${frame.request_id}`);
    } else if (frame.type === 'stream_event') {
      // Partial streaming frames are intentionally not logged individually here.
    } else {
      const subtype = frame.subtype ? `/${frame.subtype}` : '';
      log(`frame ${frame.type}${subtype}`);
    }
  }
});

child.stderr.setEncoding('utf8');
child.stderr.on('data', (chunk) => {
  for (const line of chunk.split('\n')) {
    if (line.trim()) process.stderr.write(`[cli] ${line.slice(0, 400)}\n`);
  }
});

child.on('error', (err) => {
  log(`failed to spawn wrapper: ${err.message}`);
  process.exit(127);
});

child.on('close', (code, signal) => {
  log(`wrapper exited code=${code} signal=${signal} sawResult=${sawResult} sessionId=${sessionId}`);
  clearTimeout(overallTimer);
  if (detaching) process.exit(0);
  process.exit(sawResult ? 0 : (code ?? 1));
});

log(`launching wrapper=${options.wrapper} real=${options.realClaude} cwd=${options.cwd}`);
log(`cli args: ${cliArgs.join(' ')}`);
sendInitialize();
