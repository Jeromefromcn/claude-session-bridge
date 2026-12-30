import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { MAX_LINE_BYTES, PROTOCOL_VERSION, parseCliArgs, parseJsonLine } from '../shared/protocol.mjs';
import {
  RESUME_ACROSS_CWD,
  diffRelevantEnv,
  diffTranscriptEnv,
  resolveResumeCwd,
} from '../shared/env.mjs';
import { Session } from './session.mjs';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function alreadyRunningError() {
  const err = new Error('daemon already running');
  err.code = 'EALREADY';
  return err;
}

export class Daemon {
  constructor({ socketPath, log, maxLineBytes = MAX_LINE_BYTES }) {
    this.socketPath = socketPath;
    this.lockPath = `${socketPath}.lock`;
    this.log = log || (() => {});
    this.maxLineBytes = maxLineBytes;
    this.sessions = new Map();
    this.connections = new Set();
    this.byProviderSession = new Map();
    this.server = null;
    this.instanceLockServer = null;
    this.lockHeld = false;
    this.boundSocket = false;
    this.nextConnectionId = 1;
    this.shuttingDown = false;
  }

  instanceLockName() {
    const hash = createHash('sha256').update(this.socketPath).digest('hex').slice(0, 32);
    return `\0claude-session-bridge-${hash}`;
  }

  async acquireInstanceLock() {
    if (process.platform !== 'linux') return;
    const server = net.createServer();
    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off('listening', onListening);
        reject(err.code === 'EADDRINUSE' ? alreadyRunningError() : err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.instanceLockName());
    });
    server.on('error', (err) => {
      this.log(`instance_lock_error message=${JSON.stringify(String(err.message))}`);
    });
    this.instanceLockServer = server;
  }

  releaseInstanceLock() {
    const server = this.instanceLockServer;
    this.instanceLockServer = null;
    if (server) {
      try { server.close(); } catch { /* ignore */ }
    }
  }

  probeSocket() {
    return new Promise((resolve) => {
      let settled = false;
      const socket = net.connect(this.socketPath);
      const finish = (result) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve(result);
      };
      socket.setTimeout(500, () => finish(false));
      socket.once('connect', () => finish(true));
      socket.once('error', () => finish(false));
    });
  }

  releaseLock() {
    if (!this.lockHeld) return;
    this.lockHeld = false;
    try {
      const text = fs.readFileSync(this.lockPath, 'utf8').trim();
      if (text !== String(process.pid)) return;
      fs.unlinkSync(this.lockPath);
    } catch (err) {
      if (err.code !== 'ENOENT') {
        // Best effort cleanup.
      }
    }
  }

  readLockPid() {
    try {
      const text = fs.readFileSync(this.lockPath, 'utf8').trim();
      if (!text) return { status: 'empty' };
      const pid = Number(text);
      if (!Number.isInteger(pid) || pid <= 0) return { status: 'invalid' };
      return { status: 'ok', pid };
    } catch (err) {
      if (err.code === 'ENOENT') return { status: 'missing' };
      return { status: 'invalid' };
    }
  }

  isPidAlive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err.code === 'EPERM';
    }
  }

  async acquireLock() {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        const fd = fs.openSync(this.lockPath, 'wx', 0o600);
        try {
          fs.writeSync(fd, `${process.pid}\n`);
        } finally {
          fs.closeSync(fd);
        }
        this.lockHeld = true;
        return;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
      }

      let lock = this.readLockPid();
      if (lock.status === 'empty' || lock.status === 'invalid') {
        await delay(20);
        lock = this.readLockPid();
      }
      if (lock.status === 'missing') continue;
      if (lock.status === 'ok' && this.isPidAlive(lock.pid)) throw alreadyRunningError();
      if (await this.probeSocket()) throw alreadyRunningError();
      try {
        fs.unlinkSync(this.lockPath);
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
    }
    throw alreadyRunningError();
  }

  bindProviderSession(session, providerSessionId) {
    if (!providerSessionId) return;
    const previous = session.providerSessionId;
    if (previous && previous !== providerSessionId && this.byProviderSession.get(previous) === session) {
      this.byProviderSession.delete(previous);
    }
    session.providerSessionId = providerSessionId;
    this.byProviderSession.set(providerSessionId, session);
  }

  async start() {
    const stateDir = path.dirname(this.socketPath);
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(stateDir, 0o700);
    } catch (err) {
      this.log(`permissions_warn path=${stateDir} message=${JSON.stringify(String(err.message))}`);
    }
    this.lockPath = `${this.socketPath}.lock`;
    await this.acquireInstanceLock();
    try {
      if (await this.probeSocket()) throw alreadyRunningError();
      await this.acquireLock();
      if (await this.probeSocket()) throw alreadyRunningError();
      if (fs.existsSync(this.socketPath)) {
        try {
          fs.unlinkSync(this.socketPath);
        } catch (err) {
          if (err.code !== 'ENOENT') throw err;
        }
      }

      const server = net.createServer((socket) => this.handleConnection(socket));
      this.server = server;
      await new Promise((resolve, reject) => {
        const onError = (err) => {
          server.off('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.off('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(this.socketPath);
      });
      this.boundSocket = true;
      server.on('error', (err) => {
        this.log(`daemon_server_error message=${JSON.stringify(String(err.message))}`);
      });
      try {
        fs.chmodSync(this.socketPath, 0o600);
      } catch {
        // Best effort; parent directory is 0700.
      }
      this.log(`daemon_listening socket=${this.socketPath} pid=${process.pid}`);
    } catch (err) {
      if (this.server) {
        const server = this.server;
        this.server = null;
        await new Promise((resolve) => server.close(() => resolve()));
      }
      if (this.boundSocket) {
        this.boundSocket = false;
        try { fs.unlinkSync(this.socketPath); } catch { /* ignore */ }
      }
      this.releaseLock();
      this.releaseInstanceLock();
      throw err;
    }
  }

  handleConnection(socket) {
    const conn = {
      id: this.nextConnectionId++,
      socket,
      session: null,
      buffer: '',
      attaching: false,
      pendingLines: [],
    };
    this.connections.add(conn);
    socket.setEncoding('utf8');

    const closeForOversize = () => {
      if (conn.closing) return;
      conn.closing = true;
      conn.buffer = '';
      this.log(`client_line_too_long client=${conn.id} limit=${this.maxLineBytes}`);
      this.send(conn, { type: 'error', message: 'line too long' });
      try { socket.end(); } catch { /* ignore */ }
    };

    socket.on('data', (chunk) => {
      if (conn.closing) return;
      conn.buffer += chunk;
      let newlineIndex;
      while ((newlineIndex = conn.buffer.indexOf('\n')) >= 0) {
        let line = conn.buffer.slice(0, newlineIndex);
        conn.buffer = conn.buffer.slice(newlineIndex + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (Buffer.byteLength(line) > this.maxLineBytes) {
          closeForOversize();
          return;
        }
        if (!line.trim()) continue;
        if (conn.attaching) {
          conn.pendingLines.push(line);
          continue;
        }
        this.handleConnectionLine(conn, line);
      }
      if (Buffer.byteLength(conn.buffer) > this.maxLineBytes) {
        closeForOversize();
      }
    });

    socket.on('close', () => {
      this.connections.delete(conn);
      if (conn.session) {
        conn.session.detach(conn);
        conn.session = null;
      }
    });
    socket.on('error', () => {
      // Close handler performs detach.
    });
  }

  send(conn, message) {
    if (!conn.socket || conn.socket.destroyed || !conn.socket.writable) return;
    try {
      conn.socket.write(`${JSON.stringify(message)}\n`);
    } catch {
      // Ignore socket teardown races.
    }
  }

  handleConnectionLine(conn, line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      this.send(conn, { type: 'error', message: 'invalid JSON protocol message' });
      return;
    }
    if (!message || typeof message !== 'object') {
      this.send(conn, { type: 'error', message: 'protocol message must be an object' });
      return;
    }

    if (message.type === 'attach') {
      if (conn.session) {
        this.send(conn, { type: 'error', message: 'connection already attached' });
        return;
      }
      conn.attaching = true;
      this.handleAttach(conn, message)
        .catch((err) => {
          this.log(`attach_error message=${JSON.stringify(String(err?.message || err))}`);
          this.send(conn, { type: 'error', message: 'attach failed' });
        })
        .finally(() => {
          conn.attaching = false;
          const queued = conn.pendingLines;
          conn.pendingLines = [];
          for (const queuedLine of queued) {
            if (conn.closing) break;
            this.handleConnectionLine(conn, queuedLine);
          }
        });
      return;
    }

    if (message.type === 'ping') {
      this.send(conn, { type: 'pong' });
      return;
    }

    if (message.type === 'list_sessions') {
      const sessions = [...this.sessions.values()]
        .map((session) => session.metadata())
        .sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt));
      this.send(conn, { type: 'session_list', request_id: message.request_id, sessions });
      return;
    }

    if (message.type === 'session_info') {
      let session = null;
      if (typeof message.sessionId === 'string') {
        session = this.sessions.get(message.sessionId) || null;
      }
      if (!session && typeof message.providerSessionId === 'string') {
        session = this.byProviderSession.get(message.providerSessionId) || null;
      }
      if (!session) {
        this.send(conn, {
          type: 'error',
          message: 'session not found',
          ...(message.request_id !== undefined ? { request_id: message.request_id } : {}),
        });
        return;
      }
      this.send(conn, { type: 'session_info', request_id: message.request_id, session: session.metadata() });
      return;
    }

    if (message.type === 'list_pending') {
      let session = null;
      if (typeof message.sessionId === 'string') {
        session = this.sessions.get(message.sessionId) || null;
      }
      if (!session && typeof message.providerSessionId === 'string') {
        session = this.byProviderSession.get(message.providerSessionId) || null;
      }
      if (!session) {
        this.send(conn, {
          type: 'error',
          message: 'session not found',
          ...(message.request_id !== undefined ? { request_id: message.request_id } : {}),
        });
        return;
      }
      this.send(conn, {
        type: 'pending_list',
        request_id: message.request_id,
        sessionId: session.id,
        pending: session.pendingViews(),
      });
      return;
    }

    if (!conn.session) {
      this.send(conn, { type: 'error', message: 'connection is not attached' });
      return;
    }

    if (message.type === 'client_frame') {
      if (typeof message.frame !== 'string') {
        this.send(conn, { type: 'error', message: 'client_frame.frame must be a string' });
        return;
      }
      conn.session.handleClientFrame(conn, message.frame);
    } else if (message.type === 'detach') {
      conn.session.detach(conn);
      conn.session = null;
      conn.socket.end();
    } else {
      this.send(conn, { type: 'error', message: `unknown protocol message type: ${message.type}` });
    }
  }

  validateAttach(message) {
    if (message.protocol !== PROTOCOL_VERSION) {
      return `protocol mismatch: expected ${PROTOCOL_VERSION}, got ${message.protocol}`;
    }
    if (typeof message.realBinary !== 'string' || message.realBinary.length === 0) {
      return 'attach.realBinary must be a non-empty string';
    }
    if (!Array.isArray(message.args) || !message.args.every((arg) => typeof arg === 'string')) {
      return 'attach.args must be an array of strings';
    }
    if (typeof message.cwd !== 'string' || message.cwd.length === 0) {
      return 'attach.cwd must be a non-empty string';
    }
    if (!message.env || typeof message.env !== 'object' || Array.isArray(message.env)) {
      return 'attach.env must be an object';
    }
    for (const [key, value] of Object.entries(message.env)) {
      if (typeof value !== 'string') return `attach.env.${key} must be a string`;
    }
    return null;
  }

  async handleAttach(conn, message) {
    const validationError = this.validateAttach(message);
    if (validationError) {
      this.send(conn, { type: 'error', message: validationError });
      return;
    }

    const parsed = parseCliArgs(message.args);
    const resumeId = parsed.resumeId || parsed.sessionId || null;
    let session = null;
    let reason = 'new';

    const finishAttach = (targetSession, targetReason) => {
      if (conn.socket.destroyed) return;
      conn.session = targetSession;
      const attached = targetSession.attach(conn);
      if (attached) {
        this.log(`attach session=${targetSession.id} reason=${targetReason} resume=${resumeId || 'none'} cwd=${message.cwd}`);
      } else {
        conn.session = null;
      }
    };

    if (resumeId) {
      session = this.sessions.get(resumeId) || this.byProviderSession.get(resumeId) || null;
      if (session) {
        await session.runExclusive(async () => {
          if (session.alive) {
            reason = 'reattach';
            const changedKeys = diffRelevantEnv(session.env, message.env);
            for (const key of diffTranscriptEnv(session.env, message.env)) {
              this.log(`transcript_env_mismatch session=${session.id} name=${key}`);
            }
            const { cwd: effectiveCwd, mismatch } = resolveResumeCwd(session.cwd, message.cwd);
            if (mismatch && !RESUME_ACROSS_CWD) {
              this.log(`cwd_mismatch session=${session.id} kept=${effectiveCwd}`);
            }
            const cwdChanged = RESUME_ACROSS_CWD && mismatch;
            if (changedKeys.length > 0 || cwdChanged) {
              const restarted = await session.restartWorkerForAttach({
                realBinary: message.realBinary,
                args: message.args,
                env: message.env,
                cwd: effectiveCwd,
              });
              if (restarted) {
                const shown = changedKeys.slice(0, 20).join(',');
                const suffix = changedKeys.length > 20 ? `+${changedKeys.length - 20} more` : '';
                this.log(`worker_restart session=${session.id} reason=${changedKeys.length > 0 ? 'env_changed' : 'cwd_changed'} changed=${shown}${suffix}`);
              }
            }
          } else {
            reason = 'revive';
            const { cwd: effectiveCwd, mismatch } = resolveResumeCwd(session.cwd, message.cwd);
            if (mismatch && !RESUME_ACROSS_CWD) {
              this.log(`cwd_mismatch session=${session.id} kept=${effectiveCwd}`);
            }
            if (!session.reviveWithResume({
              realBinary: message.realBinary,
              args: message.args,
              env: message.env,
              cwd: effectiveCwd,
            })) {
              this.send(conn, { type: 'error', message: 'cannot resume dead session: no provider session id' });
              return;
            }
          }
          finishAttach(session, reason);
        });
        return;
      }
      reason = 'resume_new';
      session = new Session(this, {
        id: randomUUID(),
        realBinary: message.realBinary,
        args: message.args,
        cwd: message.cwd,
        env: message.env,
        providerSessionId: resumeId,
      });
      this.sessions.set(session.id, session);
      this.bindProviderSession(session, resumeId);
      session.startWorker();
    } else {
      session = new Session(this, {
        id: randomUUID(),
        realBinary: message.realBinary,
        args: message.args,
        cwd: message.cwd,
        env: message.env,
        providerSessionId: null,
      });
      this.sessions.set(session.id, session);
      session.startWorker();
    }

    finishAttach(session, reason);
  }

  async stop() {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.log('daemon_stopping');
    const sessionStops = [];
    for (const session of this.sessions.values()) {
      const stopping = session.stop();
      if (stopping && typeof stopping.then === 'function') sessionStops.push(stopping);
    }
    for (const conn of this.connections) {
      try { conn.socket.destroy(); } catch { /* ignore */ }
    }
    this.connections.clear();
    if (this.server) {
      await new Promise((resolve) => this.server.close(() => resolve()));
    }
    await Promise.all(sessionStops);
    if (this.boundSocket) {
      this.boundSocket = false;
      try {
        if (fs.existsSync(this.socketPath)) fs.unlinkSync(this.socketPath);
      } catch {
        // Best effort cleanup.
      }
    }
    this.releaseLock();
    this.releaseInstanceLock();
    this.log('daemon_stopped');
  }
}
