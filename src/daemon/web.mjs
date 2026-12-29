import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HISTORY_DEFAULT_LIMIT,
  HISTORY_MAX_LIMIT,
  getSessionHistory,
  getSessionTitle,
} from './history.mjs';
import {
  buildPermissionDecision,
  buildQuestionAnswers,
  serializePendingPrompt,
} from '../shared/prompts.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const indexHtmlPath = path.resolve(__dirname, '..', '..', 'web', 'index.html');
const MAX_BODY_BYTES = 1024 * 1024;

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sessionSummary(session) {
  return {
    id: session.id,
    providerSessionId: session.providerSessionId,
    cwd: session.cwd,
    pid: session.workerPid,
    alive: session.alive,
    initialized: session.initialized,
    createdAt: new Date(session.createdAt).toISOString(),
    updatedAt: new Date(session.updatedAt || session.createdAt).toISOString(),
    pendingCount: session.listActivePending().length,
    title: getSessionTitle(session),
    bgsVisible: session.bgsVisible === true,
  };
}

function normalizeHostname(value) {
  if (typeof value !== 'string') return '';
  let host = value.trim().toLowerCase();
  if (!host) return '';
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    if (end < 0) return '';
    host = host.slice(1, end);
  } else if (host.includes(':')) {
    const idx = host.lastIndexOf(':');
    if (host.indexOf(':') === idx && /^\d+$/.test(host.slice(idx + 1))) {
      host = host.slice(0, idx);
    }
  }
  return host;
}

function buildAllowedHosts(allowedHosts, bind) {
  const allowed = new Set(['localhost', '127.0.0.1', '::1']);
  const bindHost = normalizeHostname(bind);
  if (bindHost && bindHost !== '0.0.0.0' && bindHost !== '::') allowed.add(bindHost);
  const entries = Array.isArray(allowedHosts)
    ? allowedHosts
    : String(allowedHosts || '').split(',');
  for (const entry of entries) {
    const host = normalizeHostname(String(entry || ''));
    if (host) allowed.add(host);
  }
  return allowed;
}

export class WebServer {
  constructor(daemon, options = {}) {
    this.daemon = daemon;
    this.bind = options.bind || '127.0.0.1';
    this.port = options.port ?? 3888;
    this.allowedHosts = buildAllowedHosts(options.allowedHosts, this.bind);
    this.server = null;
    this.indexHtml = '';
  }

  async start() {
    this.indexHtml = fs.readFileSync(indexHtmlPath, 'utf8');
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch((err) => {
        const status = err.statusCode || 500;
        json(res, status, { error: status === 500 ? 'internal server error' : err.message });
      });
    });
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.bind, () => {
        this.server.off('error', reject);
        resolve();
      });
    });
    const address = this.server.address();
    const actualPort = typeof address === 'object' && address ? address.port : this.port;
    this.daemon.log(`web_listening url=http://${this.bind}:${actualPort}`);
  }

  async stop() {
    if (!this.server) return;
    await new Promise((resolve) => this.server.close(() => resolve()));
    this.server = null;
  }

  async handle(req, res) {
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      json(res, 400, { error: 'bad request' });
      return;
    }
    const pathname = url.pathname;

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': Buffer.byteLength(this.indexHtml),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:",
      });
      res.end(this.indexHtml);
      return;
    }

    if (!pathname.startsWith('/api/')) {
      json(res, 404, { error: 'not found' });
      return;
    }

    const hostName = normalizeHostname(req.headers.host || '');
    if (!hostName || !this.allowedHosts.has(hostName)) {
      json(res, 403, { error: 'forbidden host' });
      return;
    }

    if (req.headers.origin !== undefined) {
      let originHost = '';
      try {
        originHost = normalizeHostname(new URL(req.headers.origin).hostname);
      } catch {
        originHost = '';
      }
      if (!originHost || originHost !== hostName) {
        json(res, 403, { error: 'forbidden origin' });
        return;
      }
    }

    if (req.method === 'POST' && !String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
      json(res, 415, { error: 'content-type must be application/json' });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/sessions') {
      const sessions = [...this.daemon.sessions.values()]
        .filter((session) => session.bgsVisible === true)
        .sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt))
        .map(sessionSummary);
      json(res, 200, { sessions });
      return;
    }

    const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)(?:\/(messages|respond|hide))?$/);
    if (sessionMatch) {
      let sessionId;
      try {
        sessionId = decodeURIComponent(sessionMatch[1]);
      } catch {
        json(res, 404, { error: 'session not found' });
        return;
      }
      const action = sessionMatch[2] || null;
      const session = this.daemon.sessions.get(sessionId);
      if (!session || session.bgsVisible !== true) {
        json(res, 404, { error: 'session not found' });
        return;
      }

      if (!action && req.method === 'GET') {
        const limitParam = url.searchParams.get('history_limit');
        let limit = HISTORY_DEFAULT_LIMIT;
        if (limitParam !== null) {
          if (!/^\d+$/.test(limitParam)) {
            json(res, 400, { error: `history_limit must be an integer between 1 and ${HISTORY_MAX_LIMIT}` });
            return;
          }
          limit = Number(limitParam);
          if (limit < 1 || limit > HISTORY_MAX_LIMIT) {
            json(res, 400, { error: `history_limit must be an integer between 1 and ${HISTORY_MAX_LIMIT}` });
            return;
          }
        }
        const before = url.searchParams.has('history_before')
          ? url.searchParams.get('history_before')
          : null;
        let history;
        try {
          history = getSessionHistory(session, { limit, before });
        } catch (err) {
          if (err && err.code === 'INVALID_HISTORY_CURSOR') {
            json(res, 400, { error: 'invalid history cursor' });
            return;
          }
          throw err;
        }
        json(res, 200, {
          session: sessionSummary(session),
          pending: session.listWebAnswerablePending().map(serializePendingPrompt),
          history,
        });
        return;
      }

      if (action === 'messages' && req.method === 'POST') {
        const body = await readBody(req);
        let parsed;
        try { parsed = JSON.parse(body || '{}'); } catch {
          json(res, 400, { error: 'invalid JSON body' });
          return;
        }
        const text = typeof parsed.text === 'string' ? parsed.text : '';
        if (!text.trim()) {
          json(res, 400, { error: 'text is required' });
          return;
        }
        if (!session.alive) {
          json(res, 409, { error: 'session worker is not running' });
          return;
        }
        const frame = {
          type: 'user',
          session_id: '',
          message: { role: 'user', content: [{ type: 'text', text }] },
          parent_tool_use_id: null,
        };
        session.handleClientFrame({ id: 'web', socket: null }, JSON.stringify(frame));
        json(res, 202, { ok: true });
        return;
      }

      if (action === 'respond' && req.method === 'POST') {
        const body = await readBody(req);
        let parsed;
        try { parsed = JSON.parse(body || '{}'); } catch {
          json(res, 400, { error: 'invalid JSON body' });
          return;
        }
        const requestId = typeof parsed.request_id === 'string' ? parsed.request_id : '';
        if (!requestId) {
          json(res, 400, { error: 'request_id is required' });
          return;
        }
        const pending = session.pending.get(requestId);
        if (!pending || pending.resolved || pending.canceled) {
          json(res, 409, { error: 'prompt is no longer pending' });
          return;
        }
        if (!pending.answerableInWeb) {
          json(res, 400, { error: 'prompt is not answerable from web' });
          return;
        }
        let frame;
        if (pending.kind === 'question') {
          const answers = parsed.answers;
          if (!answers || typeof answers !== 'object' || Array.isArray(answers)) {
            json(res, 400, { error: 'answers object is required' });
            return;
          }
          frame = buildQuestionAnswers(pending, answers);
        } else if (pending.kind === 'permission') {
          if (parsed.decision !== 'allow' && parsed.decision !== 'deny') {
            json(res, 400, { error: 'decision must be allow or deny' });
            return;
          }
          frame = buildPermissionDecision(pending, { decision: parsed.decision, message: parsed.message });
        } else {
          json(res, 400, { error: 'prompt is not answerable from web' });
          return;
        }
        const result = session.handleClientFrame({ id: 'web', socket: null }, JSON.stringify(frame));
        if (result?.status === 'accepted') {
          json(res, 200, { ok: true });
        } else if (result?.status === 'invalid') {
          json(res, 400, { error: result.reason || 'invalid control response' });
        } else {
          json(res, 409, { error: 'prompt was already resolved' });
        }
        return;
      }

      if (action === 'hide' && req.method === 'POST') {
        const body = await readBody(req);
        try { JSON.parse(body || '{}'); } catch {
          json(res, 400, { error: 'invalid JSON body' });
          return;
        }
        if (session.bgsVisible !== true) {
          json(res, 404, { error: 'session not found' });
          return;
        }
        session.setBgsVisible(false, { client: 'web', action: 'off' });
        json(res, 200, { ok: true });
        return;
      }

      json(res, 405, { error: 'method not allowed' });
      return;
    }

    json(res, 404, { error: 'not found' });
  }
}
