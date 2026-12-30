import { spawn } from 'node:child_process';
import {
  MAX_LINE_BYTES,
  PROTOCOL_VERSION,
  buildReviveArgs,
  extractProviderSessionId,
  parseJsonLine,
} from '../shared/protocol.mjs';
import {
  diffTranscriptEnv,
  normalizeSpawnEnv,
  preserveTranscriptEnv,
} from '../shared/env.mjs';
import {
  buildQuestionAnswers,
  createPendingRecord,
  serializePendingPrompt,
  validateControlResponse,
} from '../shared/prompts.mjs';
import {
  injectBgsCommand,
  buildCommandsChangedFrame,
  parseBgsCommand,
  buildBgsFeedbackSequence,
} from '../shared/bgs.mjs';

const MAX_EVENTS = 10000;
const MAX_PENDING = 2000;
const MAX_STDERR_TAIL = 16384;

const REPLAY_SINGLE_PREFIX = 'Answering your earlier question "';
const REPLAY_MULTI_PREFIX = 'Answering your earlier questions:';

function optionLabels(question) {
  if (!Array.isArray(question?.options)) return [];
  return question.options
    .map((option) => (option && typeof option === 'object' ? option.label : option))
    .filter((label) => typeof label === 'string' && label.length > 0);
}

function parseReplayAnswerValue(question, raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value) return null;
  if (question?.multiSelect !== true) return value;
  const labels = optionLabels(question);
  if (labels.includes(value)) return [value];
  const parts = value.split(',').map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  if (labels.length > 0 && !parts.every((part) => labels.includes(part))) return null;
  return parts;
}

function parseReplayedQuestionAnswers(text, questions) {
  if (typeof text !== 'string' || !Array.isArray(questions) || questions.length === 0) return null;
  const trimmed = text.trim();
  const answers = {};
  if (trimmed.startsWith(REPLAY_SINGLE_PREFIX)) {
    if (questions.length !== 1) return null;
    const question = questions[0];
    const questionText = question?.question;
    if (typeof questionText !== 'string') return null;
    const prefix = `${REPLAY_SINGLE_PREFIX}${questionText}": `;
    if (!trimmed.startsWith(prefix)) return null;
    const parsed = parseReplayAnswerValue(question, trimmed.slice(prefix.length));
    if (parsed === null) return null;
    answers[questionText] = parsed;
    return answers;
  }
  if (!trimmed.startsWith(REPLAY_MULTI_PREFIX)) return null;
  let position = REPLAY_MULTI_PREFIX.length;
  for (const question of questions) {
    const questionText = question?.question;
    if (typeof questionText !== 'string') return null;
    const marker = ` - "${questionText}": `;
    const markerIndex = trimmed.indexOf(marker, position);
    if (markerIndex < 0) return null;
    if (trimmed.slice(position, markerIndex).trim() !== '') return null;
    const valueStart = markerIndex + marker.length;
    const nextIndex = trimmed.indexOf(' - "', valueStart);
    const raw = nextIndex < 0 ? trimmed.slice(valueStart) : trimmed.slice(valueStart, nextIndex);
    const parsed = parseReplayAnswerValue(question, raw);
    if (parsed === null) return null;
    answers[questionText] = parsed;
    position = nextIndex < 0 ? trimmed.length : nextIndex;
  }
  if (trimmed.slice(position).trim() !== '') return null;
  return Object.keys(answers).length === questions.length ? answers : null;
}

function extractUserMessageText(frame) {
  if (!frame || frame.type !== 'user') return null;
  const content = frame.message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || content.length === 0) return null;
  const texts = [];
  for (const block of content) {
    if (!block || block.type !== 'text' || typeof block.text !== 'string') return null;
    texts.push(block.text);
  }
  return texts.join('\n');
}

export class Session {
  constructor(daemon, options) {
    this.daemon = daemon;
    this.id = options.id;
    this.realBinary = options.realBinary;
    this.maxLineBytes = daemon.maxLineBytes ?? MAX_LINE_BYTES;
    this.args = [...options.args];
    this.cwd = options.cwd;
    this.env = { ...options.env };
    this.providerSessionId = options.providerSessionId || null;
    this.createdAt = Date.now();
    this.updatedAt = this.createdAt;
    this.attachedAt = null;
    this.initialized = false;
    this.bgsVisible = false;
    this.initRequestIds = new Set();
    this.clients = new Map();
    this.pending = new Map();
    this.events = [];
    this.eventSeq = 0;
    this.worker = null;
    this.workerPid = null;
    this.workerStartedAt = null;
    this.workerExit = null;
    this.alive = false;
    this.stdoutBuffer = '';
    this.stderrTail = '';
    this.resumeCount = 0;
    this.restarting = false;
    this.workerFinalize = null;
    this.lockChain = Promise.resolve();
  }

  runExclusive(fn) {
    const run = this.lockChain.then(fn, fn);
    this.lockChain = run.then(() => {}, () => {});
    return run;
  }

  terminateWorkerForRestart() {
    const worker = this.worker;
    if (!worker || !this.alive) return Promise.resolve();
    const finalizeIfPending = () => {
      if (this.worker === worker && this.alive && this.workerFinalize) this.workerFinalize();
    };
    if (worker.exitCode !== null || worker.signalCode !== null) {
      finalizeIfPending();
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let settled = false;
      let exited = false;
      let killTimer = null;
      let giveUpTimer = null;
      let graceTimer = null;
      const clearTimers = () => {
        clearTimeout(killTimer);
        clearTimeout(giveUpTimer);
        clearTimeout(graceTimer);
      };
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimers();
        resolve();
      };
      worker.once('exit', () => {
        exited = true;
        if (this.worker !== worker || !this.alive) {
          finish();
          return;
        }
        graceTimer = setTimeout(() => {
          finalizeIfPending();
          finish();
        }, 100);
      });
      worker.once('close', () => {
        if (exited && (this.worker !== worker || !this.alive)) finish();
      });
      this.daemon.log(`worker_stop_requested session=${this.id} signal=SIGTERM`);
      try {
        worker.kill('SIGTERM');
      } catch {
        finalizeIfPending();
        finish();
        return;
      }
      killTimer = setTimeout(() => {
        try {
          if (worker.exitCode === null && worker.signalCode === null) {
            this.daemon.log(`worker_force_kill session=${this.id} signal=SIGKILL`);
            worker.kill('SIGKILL');
          }
        } catch {
          // Ignore; giveUpTimer settles the wait.
        }
      }, 2000);
      giveUpTimer = setTimeout(() => {
        finalizeIfPending();
        finish();
      }, 4000);
    });
  }

  async restartWorkerForAttach({ realBinary, args, env, cwd }) {
    if (!this.providerSessionId) {
      this.daemon.log(`worker_restart_skipped session=${this.id} reason=no_provider_session_id`);
      return false;
    }
    const abortIfShuttingDown = () => {
      if (!this.daemon.shuttingDown) return false;
      this.daemon.log(`worker_restart_aborted session=${this.id} reason=daemon_stopping`);
      return true;
    };
    if (abortIfShuttingDown()) return false;
    this.restarting = true;
    try {
      await this.terminateWorkerForRestart();
      if (abortIfShuttingDown()) return false;
      for (const key of diffTranscriptEnv(this.env, env)) {
        this.daemon.log(`transcript_env_mismatch session=${this.id} name=${key}`);
      }
      const preservedEnv = preserveTranscriptEnv(this.env, env);
      this.realBinary = realBinary;
      this.cwd = cwd;
      this.env = normalizeSpawnEnv(preservedEnv, cwd);
      const spawnArgs = buildReviveArgs(args, this.providerSessionId);
      this.resumeCount += 1;
      this.startWorker(spawnArgs);
      return true;
    } finally {
      this.restarting = false;
    }
  }

  listActivePending() {
    return [...this.pending.values()].filter((pending) => !pending.resolved && !pending.canceled);
  }

  listWebAnswerablePending() {
    return this.listActivePending().filter((pending) => pending.answerableInWeb);
  }

  pendingViews() {
    return this.listActivePending().map(serializePendingPrompt);
  }

  broadcastPendingResolved(pending, outcome, resolvedBy) {
    this.broadcast({
      type: 'pending_resolved',
      sessionId: this.id,
      requestId: pending.requestId,
      subtype: pending.subtype,
      kind: pending.kind,
      outcome,
      resolvedBy,
      resolvedAt: pending.resolvedAt ?? pending.canceledAt ?? Date.now(),
    });
  }

  broadcastPendingCancel(pending) {
    const frame = JSON.stringify({ type: 'control_cancel_request', request_id: pending.requestId });
    for (const conn of this.clients.values()) {
      this.send(conn, { type: 'frame', frame });
    }
  }

  clearLivePending(requestId) {
    for (const conn of this.clients.values()) {
      if (conn.livePendingIds) conn.livePendingIds.delete(requestId);
    }
  }

  metadata() {
    return {
      id: this.id,
      providerSessionId: this.providerSessionId,
      cwd: this.cwd,
      pid: this.workerPid,
      alive: this.alive,
      initialized: this.initialized,
      attachedClients: this.clients.size,
      pendingRequests: this.listActivePending().length,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      bgsVisible: this.bgsVisible,
      workerExit: this.workerExit,
    };
  }

  startWorker(spawnArgs = this.args) {
    this.workerExit = null;
    this.stdoutBuffer = '';
    const worker = spawn(this.realBinary, spawnArgs, {
      cwd: this.cwd,
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.worker = worker;
    this.workerPid = worker.pid ?? null;
    this.workerStartedAt = Date.now();
    this.alive = true;
    this.args = [...spawnArgs];
    this.daemon.log(`worker_start session=${this.id} pid=${this.workerPid} cwd=${this.cwd}`);

    let exited = false;
    let overflowed = false;
    const finishWorker = (code, signal, { errorMessage = null, spawnFailure = false } = {}) => {
      if (exited) return;
      exited = true;
      if (this.worker !== worker) return;
      this.alive = false;
      this.worker = null;
      this.workerPid = null;
      this.workerExit = { code, signal, at: Date.now() };
      this.workerFinalize = null;
      this.initialized = false;
      this.initRequestIds.clear();
      const exitNow = Date.now();
      for (const pending of this.pending.values()) {
        if (pending.resolved || pending.canceled) continue;
        pending.resolved = true;
        pending.resolvedAt = exitNow;
        pending.resolvedBy = 'worker_exit';
        pending.outcome = 'worker_exit';
        this.broadcastPendingResolved(pending, 'worker_exit', 'worker_exit');
      }
      this.pending.clear();
      this.stdoutBuffer = '';
      for (const conn of this.clients.values()) {
        if (conn.initRequestIds) conn.initRequestIds.clear();
        if (conn.livePendingIds) conn.livePendingIds.clear();
      }
      if (errorMessage !== null) {
        this.daemon.log(`worker_error session=${this.id} message=${JSON.stringify(String(errorMessage))}`);
        const message = spawnFailure ? `failed to start worker: ${errorMessage}` : errorMessage;
        this.broadcast({ type: 'error', message });
      }
      this.daemon.log(`worker_exit session=${this.id} code=${code} signal=${signal}`);
      this.broadcast({ type: 'worker_exit', code, signal });
    };
    this.workerFinalize = () => finishWorker(worker.exitCode, worker.signalCode);

    const handleOverflow = () => {
      if (overflowed || exited) return;
      overflowed = true;
      this.daemon.log(`worker_stdout_overflow session=${this.id} limit=${this.maxLineBytes}`);
      try { worker.kill('SIGTERM'); } catch { /* ignore */ }
      const killTimer = setTimeout(() => {
        if (worker.exitCode === null && worker.signalCode === null) {
          try { worker.kill('SIGKILL'); } catch { /* ignore */ }
        }
      }, 2000);
      killTimer.unref();
      finishWorker(1, null, { errorMessage: 'worker stdout line exceeded limit' });
    };

    worker.stdout.setEncoding('utf8');
    worker.stdout.on('data', (chunk) => {
      if (overflowed || exited) return;
      this.handleWorkerStdout(chunk, handleOverflow);
    });
    worker.stdout.on('end', () => {
      if (overflowed || exited) return;
      if (this.stdoutBuffer.trim()) {
        let remainder = this.stdoutBuffer;
        this.stdoutBuffer = '';
        if (remainder.endsWith('\r')) remainder = remainder.slice(0, -1);
        if (Buffer.byteLength(remainder) > this.maxLineBytes) {
          handleOverflow();
          return;
        }
        this.handleWorkerLine(remainder);
      }
    });

    worker.stderr.setEncoding('utf8');
    worker.stderr.on('data', (chunk) => {
      if (exited || this.worker !== worker) return;
      this.stderrTail = (this.stderrTail + chunk).slice(-MAX_STDERR_TAIL);
      this.broadcast({ type: 'stderr', data: chunk });
    });

    worker.on('error', (err) => {
      finishWorker(127, null, { errorMessage: err.message, spawnFailure: true });
    });

    worker.on('close', (code, signal) => {
      finishWorker(code, signal);
    });

    worker.stdin.on('error', (err) => {
      if (err.code !== 'EPIPE') {
        this.daemon.log(`worker_stdin_error session=${this.id} code=${err.code || ''}`);
      }
    });
  }

  reviveWithResume({
    realBinary = this.realBinary,
    args = this.args,
    env = this.env,
    cwd = this.cwd,
  } = {}) {
    if (this.alive) return false;
    if (!this.providerSessionId) return false;
    if (this.daemon.shuttingDown) {
      this.daemon.log(`worker_revive_skipped session=${this.id} reason=daemon_stopping`);
      return false;
    }
    for (const conn of this.clients.values()) {
      if (conn.session === this) conn.session = null;
    }
    this.clients.clear();
    this.pending.clear();
    this.initialized = false;
    this.initRequestIds.clear();
    for (const key of diffTranscriptEnv(this.env, env)) {
      this.daemon.log(`transcript_env_mismatch session=${this.id} name=${key}`);
    }
    const preservedEnv = preserveTranscriptEnv(this.env, env);
    this.realBinary = realBinary;
    this.cwd = cwd;
    this.env = normalizeSpawnEnv(preservedEnv, cwd);
    const spawnArgs = buildReviveArgs(args, this.providerSessionId);
    this.resumeCount += 1;
    this.startWorker(spawnArgs);
    return true;
  }

  attach(conn) {
    if (!this.alive) {
      this.send(conn, { type: 'error', message: 'session worker is not running' });
      return false;
    }
    conn.initRequestIds = new Set();
    conn.livePendingIds = new Set();
    this.clients.set(conn.id, conn);
    this.attachedAt = Date.now();
    this.updatedAt = this.attachedAt;
    this.send(conn, {
      type: 'attach_ok',
      sessionId: this.id,
      providerSessionId: this.providerSessionId,
      protocol: PROTOCOL_VERSION,
      session: this.metadata(),
    });
    this.daemon.log(`client_attach session=${this.id} client=${conn.id} clients=${this.clients.size}`);
    return true;
  }

  detach(conn) {
    if (!this.clients.delete(conn.id)) return;
    this.daemon.log(`client_detach session=${this.id} client=${conn.id} clients=${this.clients.size}`);
  }

  send(conn, message) {
    if (!conn?.socket || conn.socket.destroyed || !conn.socket.writable) return;
    try {
      conn.socket.write(`${JSON.stringify(message)}\n`);
    } catch {
      // Connection teardown races are expected during reconnects.
    }
  }

  broadcast(message) {
    const encoded = `${JSON.stringify(message)}\n`;
    for (const conn of this.clients.values()) {
      if (!conn.socket || conn.socket.destroyed || !conn.socket.writable) continue;
      try {
        conn.socket.write(encoded);
      } catch {
        // Ignore dead client sockets; close handler detaches them.
      }
    }
  }

  broadcastRawFrame(raw) {
    this.broadcast({ type: 'frame', frame: raw });
  }

  scheduleCommandsChanged(commands) {
    const timer = setTimeout(() => {
      if (this.clients.size === 0) return;
      this.broadcastRawFrame(JSON.stringify(buildCommandsChangedFrame({
        commands,
        sessionId: this.providerSessionId || '',
      })));
    }, 100);
    timer.unref?.();
  }

  replayActivePending(conn) {
    if (!conn.livePendingIds) conn.livePendingIds = new Set();
    for (const pending of this.pending.values()) {
      if (pending.resolved || pending.canceled) continue;
      if (conn.livePendingIds.has(pending.requestId)) continue;
      this.send(conn, { type: 'frame', frame: pending.raw });
      conn.livePendingIds.add(pending.requestId);
    }
  }

  deliverWorkerFrame(raw, frame) {
    const encoded = `${JSON.stringify({ type: 'frame', frame: raw })}\n`;
    const isControlRequest = frame?.type === 'control_request' && typeof frame.request_id === 'string';
    const initResponseId = frame?.type === 'control_response' && typeof frame.response?.request_id === 'string'
      ? frame.response.request_id
      : null;
    for (const conn of this.clients.values()) {
      if (!conn.socket || conn.socket.destroyed || !conn.socket.writable) continue;
      try {
        conn.socket.write(encoded);
      } catch {
        continue;
      }
      if (isControlRequest) {
        if (!conn.livePendingIds) conn.livePendingIds = new Set();
        conn.livePendingIds.add(frame.request_id);
      }
      if (initResponseId !== null && conn.initRequestIds && conn.initRequestIds.delete(initResponseId)) {
        this.replayActivePending(conn);
      }
    }
  }

  recordEvent(dir, raw, frame) {
    this.updatedAt = Date.now();
    const event = {
      seq: ++this.eventSeq,
      ts: Date.now(),
      dir,
      raw,
      ...(frame ? { type: frame.type, subtype: frame.subtype } : {}),
    };
    this.events.push(event);
    if (this.events.length > MAX_EVENTS) {
      this.events.splice(0, this.events.length - MAX_EVENTS);
    }
  }

  handleWorkerStdout(chunk, onOverflow = () => {}) {
    this.stdoutBuffer += chunk;
    let newlineIndex;
    while ((newlineIndex = this.stdoutBuffer.indexOf('\n')) >= 0) {
      let line = this.stdoutBuffer.slice(0, newlineIndex);
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (Buffer.byteLength(line) > this.maxLineBytes) {
        this.stdoutBuffer = '';
        onOverflow();
        return;
      }
      if (!line.trim()) continue;
      this.handleWorkerLine(line);
    }
    if (Buffer.byteLength(this.stdoutBuffer) > this.maxLineBytes) {
      this.stdoutBuffer = '';
      onOverflow();
    }
  }

  handleWorkerLine(rawLine) {
    let raw = rawLine;
    if (raw.endsWith('\r')) raw = raw.slice(0, -1);
    if (!raw.trim()) return;
    const frame = parseJsonLine(raw);
    this.recordEvent('out', raw, frame);
    let deliverRaw = raw;

    if (frame) {
      const sessionId = extractProviderSessionId(frame);
      if (sessionId && sessionId !== this.providerSessionId) {
        this.daemon.bindProviderSession(this, sessionId);
      }
      if (frame.type === 'control_response' && typeof frame.response?.request_id === 'string') {
        const requestId = frame.response.request_id;
        const initRequest = this.initRequestIds.delete(requestId);
        if (initRequest && frame.response.subtype === 'success') {
          this.initialized = true;
          this.daemon.log(`session_initialized session=${this.id} pid=${this.workerPid}`);
          const injection = injectBgsCommand(frame);
          if (injection.reason) {
            this.daemon.log(`bgs_command_inject_skipped session=${this.id} reason=${injection.reason}`);
          }
          if (injection.changed) deliverRaw = JSON.stringify(frame);
          if (injection.commands) this.scheduleCommandsChanged(injection.commands);
        }
        const pending = this.pending.get(requestId);
        if (pending && !pending.resolved && !pending.canceled) {
          pending.resolved = true;
          pending.resolvedAt = Date.now();
          pending.resolvedBy = 'worker';
          pending.outcome = 'worker_resolved';
          pending.response = frame;
          this.clearLivePending(requestId);
          this.broadcastPendingResolved(pending, 'worker_resolved', 'worker');
          this.broadcastPendingCancel(pending);
        }
      }
      if (frame.type === 'control_request' && typeof frame.request_id === 'string') {
        const pending = createPendingRecord({ raw, frame });
        this.pending.set(frame.request_id, pending);
        if (this.pending.size > MAX_PENDING) {
          const firstKey = this.pending.keys().next().value;
          this.pending.delete(firstKey);
          this.clearLivePending(firstKey);
          this.daemon.log(`pending_evicted session=${this.id} request=${firstKey}`);
        }
      } else if (frame.type === 'control_cancel_request' && typeof frame.request_id === 'string') {
        const pending = this.pending.get(frame.request_id);
        if (pending && !pending.resolved && !pending.canceled) {
          pending.canceled = true;
          pending.canceledAt = Date.now();
          this.clearLivePending(frame.request_id);
          this.broadcastPendingResolved(pending, 'canceled', 'cancel');
        } else {
          this.daemon.log(`control_cancel_ignored session=${this.id} request=${frame.request_id}`);
          this.clearLivePending(frame.request_id);
        }
      }
    }

    this.deliverWorkerFrame(deliverRaw, frame);
  }

  writeToWorker(raw) {
    if (!this.alive || !this.worker || this.worker.killed) return false;
    try {
      this.worker.stdin.write(`${raw}\n`);
      return true;
    } catch (err) {
      this.daemon.log(`worker_write_error session=${this.id} message=${JSON.stringify(String(err.message))}`);
      return false;
    }
  }

  matchReplayedQuestionAnswer(text) {
    if (typeof text !== 'string') return null;
    const candidates = [...this.pending.values()]
      .filter((pending) => pending.kind === 'question' && Array.isArray(pending.questions))
      .sort((a, b) => {
        const aActive = !a.resolved && !a.canceled ? 0 : 1;
        const bActive = !b.resolved && !b.canceled ? 0 : 1;
        if (aActive !== bActive) return aActive - bActive;
        return (b.resolvedAt ?? b.canceledAt ?? b.createdAt) - (a.resolvedAt ?? a.canceledAt ?? a.createdAt);
      });
    for (const pending of candidates) {
      const answers = parseReplayedQuestionAnswers(text, pending.questions);
      if (!answers) continue;
      return { pending, answers, active: !pending.resolved && !pending.canceled };
    }
    return null;
  }

  handleClientFrame(conn, rawLine) {
    let raw = rawLine;
    if (raw.endsWith('\r')) raw = raw.slice(0, -1);
    if (!raw.trim()) return;
    const frame = parseJsonLine(raw);
    if (!frame) {
      this.writeToWorker(raw);
      return;
    }
    if (frame.type === 'user') {
      const replayed = this.matchReplayedQuestionAnswer(extractUserMessageText(frame));
      if (replayed) {
        if (replayed.active) {
          const responseFrame = buildQuestionAnswers(replayed.pending, replayed.answers);
          const validation = validateControlResponse(replayed.pending, responseFrame);
          if (validation.valid) {
            this.daemon.log(`replayed_question_answer session=${this.id} request=${replayed.pending.requestId} client=${conn.id}`);
            return this.handleClientControlResponse(conn, JSON.stringify(validation.frame), validation.frame);
          }
        } else {
          this.daemon.log(`replayed_question_answer_ignored session=${this.id} request=${replayed.pending.requestId} client=${conn.id}`);
          return { status: 'ignored' };
        }
      }
    }
    if (conn && conn.socket) {
      const command = parseBgsCommand(frame);
      if (command) {
        this.handleBgsCommand(conn, frame, command);
        return;
      }
    }
    this.recordEvent('in', raw, frame);

    if (frame.type === 'control_response') {
      return this.handleClientControlResponse(conn, raw, frame);
    }

    if (frame.type === 'control_request' && frame.request?.subtype === 'end_session') {
      this.daemon.log(`end_session_intercepted session=${this.id} client=${conn.id}`);
      const responseFrame = {
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: frame.request_id,
          response: {},
        },
      };
      this.send(conn, { type: 'frame', frame: JSON.stringify(responseFrame) });
      return;
    }

    if (frame.type === 'control_request' && frame.request?.subtype === 'initialize') {
      if (this.initialized) {
        this.daemon.log(`client_reinitialize session=${this.id} client=${conn.id}`);
      }
      if (typeof frame.request_id === 'string') {
        this.initRequestIds.add(frame.request_id);
        if (!conn.initRequestIds) conn.initRequestIds = new Set();
        conn.initRequestIds.add(frame.request_id);
      }
    }

    this.writeToWorker(raw);
  }

  setBgsVisible(next, { client = 'unknown', action = next ? 'on' : 'off' } = {}) {
    const previous = this.bgsVisible;
    const visible = next === true;
    if (visible !== previous) {
      this.bgsVisible = visible;
      this.updatedAt = Date.now();
    }
    this.daemon.log(`bgs_command session=${this.id} client=${client} action=${action} visible=${visible}`);
    return { previous, visible, changed: visible !== previous };
  }

  handleBgsCommand(conn, frame, command) {
    const previous = this.bgsVisible;
    let next = previous;
    if (command.kind === 'toggle') next = !previous;
    else if (command.kind === 'on') next = true;
    else if (command.kind === 'off') next = false;
    this.setBgsVisible(next, { client: conn.id, action: command.kind });
    const frames = buildBgsFeedbackSequence({
      clientUuid: frame.uuid,
      sessionId: this.providerSessionId || '',
      kind: command.kind,
      args: command.args,
      visible: next,
      message: frame.message,
    });
    for (const item of frames) {
      this.send(conn, { type: 'frame', frame: JSON.stringify(item) });
    }
  }

  handleClientControlResponse(conn, raw, frame) {
    if (this.restarting) {
      const requestId = frame.response?.request_id ?? 'invalid';
      this.daemon.log(`control_response_ignored session=${this.id} request=${requestId} client=${conn?.id ?? 'unknown'} reason=restarting`);
      return { status: 'ignored', reason: 'worker restarting' };
    }
    const requestId = frame.response?.request_id;
    if (typeof requestId !== 'string') {
      this.daemon.log(`control_response_invalid session=${this.id} request=invalid client=${conn.id} reason=invalid control_response envelope`);
      return { status: 'invalid', reason: 'invalid control_response envelope' };
    }
    const pending = this.pending.get(requestId);
    if (!pending) {
      this.daemon.log(`control_response_unknown session=${this.id} request=${requestId} client=${conn.id}`);
      return { status: 'unknown' };
    }
    if (pending.canceled) {
      this.daemon.log(`control_response_canceled session=${this.id} request=${requestId} client=${conn.id}`);
      return { status: 'canceled' };
    }
    if (pending.resolved) {
      this.daemon.log(`control_response_ignored session=${this.id} request=${requestId} client=${conn.id}`);
      return { status: 'ignored' };
    }
    const result = validateControlResponse(pending, frame);
    if (!result.valid) {
      this.daemon.log(`control_response_invalid session=${this.id} request=${requestId} client=${conn.id} reason=${result.reason}`);
      return { status: 'invalid', reason: result.reason };
    }
    if (!this.writeToWorker(JSON.stringify(result.frame))) {
      this.daemon.log(`control_response_write_failed session=${this.id} request=${requestId} client=${conn.id}`);
      return { status: 'ignored', reason: 'worker unavailable' };
    }
    const resolvedBy = String(conn.id);
    pending.resolved = true;
    pending.resolvedAt = Date.now();
    pending.resolvedBy = resolvedBy;
    pending.outcome = 'answered';
    pending.response = result.frame;
    this.clearLivePending(requestId);
    this.broadcastPendingResolved(pending, 'answered', resolvedBy);
    this.broadcastPendingCancel(pending);
    this.daemon.log(`control_response_accepted session=${this.id} request=${requestId} subtype=${pending.subtype} client=${conn.id}`);
    return { status: 'accepted' };
  }

  stop() {
    for (const conn of this.clients.values()) {
      try { conn.socket.destroy(); } catch { /* ignore */ }
    }
    this.clients.clear();
    this.pending.clear();
    if (!this.worker || !this.alive) return Promise.resolve();
    this.alive = false;
    const worker = this.worker;
    this.daemon.log(`worker_stop_requested session=${this.id} signal=SIGTERM`);
    try { worker.kill('SIGTERM'); } catch { /* already gone */ }
    if (worker.exitCode !== null || worker.signalCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          if (worker.exitCode === null && worker.signalCode === null) {
            this.daemon.log(`worker_force_kill session=${this.id} signal=SIGKILL`);
            worker.kill('SIGKILL');
          }
        } catch { /* ignore */ }
      }, 2000);
      worker.once('close', () => {
        clearTimeout(killTimer);
        resolve();
      });
    });
  }
}
