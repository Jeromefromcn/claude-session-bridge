import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getSessionHistory, getSessionTitle } from './history.mjs';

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

function tokensEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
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

function serializePending(pending) {
  const request = pending.frame.request || {};
  return {
    request_id: pending.requestId,
    subtype: request.subtype,
    tool_name: request.tool_name || null,
    tool_use_id: request.tool_use_id || null,
    input: request.input ?? null,
    description: request.description ?? null,
    dialog_kind: request.dialog_kind ?? null,
    payload: request.payload ?? null,
    created_at: new Date(pending.createdAt).toISOString(),
  };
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
  };
}

export class WebServer {
  constructor(daemon, options) {
    this.daemon = daemon;
    this.bind = options.bind || '127.0.0.1';
    this.port = options.port ?? 3888;
    this.token = options.token || '';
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

  authorized(req) {
    if (!this.token) return false;
    const header = req.headers.authorization || '';
    if (header.startsWith('Bearer ')) {
      return tokensEqual(header.slice('Bearer '.length), this.token);
    }
    const alt = req.headers['x-csb-token'];
    if (typeof alt === 'string') return tokensEqual(alt, this.token);
    return false;
  }

  async handle(req, res) {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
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

    if (!this.authorized(req)) {
      json(res, 401, { error: 'unauthorized' });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/sessions') {
      const sessions = [...this.daemon.sessions.values()]
        .sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt))
        .map(sessionSummary);
      json(res, 200, { sessions });
      return;
    }

    const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)(?:\/(messages|respond))?$/);
    if (sessionMatch) {
      const sessionId = decodeURIComponent(sessionMatch[1]);
      const action = sessionMatch[2] || null;
      const session = this.daemon.sessions.get(sessionId);
      if (!session) {
        json(res, 404, { error: 'session not found' });
        return;
      }

      if (!action && req.method === 'GET') {
        json(res, 200, {
          session: sessionSummary(session),
          pending: session.listActivePending().map(serializePending),
          history: getSessionHistory(session),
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
        const request = pending.frame.request || {};
        let responsePayload;
        if (request.subtype === 'can_use_tool' && request.tool_name === 'AskUserQuestion') {
          const answers = parsed.answers;
          if (!answers || typeof answers !== 'object' || Array.isArray(answers)) {
            json(res, 400, { error: 'answers object is required' });
            return;
          }
          responsePayload = {
            behavior: 'allow',
            updatedInput: { ...request.input, answers },
            toolUseID: request.tool_use_id,
          };
        } else if (request.subtype === 'can_use_tool') {
          if (parsed.decision !== 'allow' && parsed.decision !== 'deny') {
            json(res, 400, { error: 'decision must be allow or deny' });
            return;
          }
          responsePayload = parsed.decision === 'allow'
            ? { behavior: 'allow', updatedInput: request.input, toolUseID: request.tool_use_id }
            : {
              behavior: 'deny',
              message: typeof parsed.message === 'string' && parsed.message
                ? parsed.message
                : 'Denied from mobile UI',
              interrupt: false,
              toolUseID: request.tool_use_id,
            };
        } else {
          json(res, 400, { error: `unsupported prompt subtype: ${request.subtype}` });
          return;
        }

        const frame = {
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: requestId,
            response: responsePayload,
          },
        };
        session.handleClientFrame({ id: 'web', socket: null }, JSON.stringify(frame));
        if (pending.resolvedBy === 'web') {
          json(res, 200, { ok: true });
        } else {
          json(res, 409, { error: 'prompt was already resolved' });
        }
        return;
      }

      json(res, 405, { error: 'method not allowed' });
      return;
    }

    json(res, 404, { error: 'not found' });
  }
}
