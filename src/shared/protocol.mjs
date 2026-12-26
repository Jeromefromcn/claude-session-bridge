import os from 'node:os';
import path from 'node:path';

export const PROTOCOL_VERSION = 1;

export function getStateDir(env = process.env) {
  if (env.CSB_STATE_DIR) return env.CSB_STATE_DIR;
  const base = env.XDG_STATE_HOME || path.join(env.HOME || os.homedir(), '.local', 'state');
  return path.join(base, 'claude-session-bridge');
}

export function getSocketPath(env = process.env) {
  return env.CSB_SOCKET || path.join(getStateDir(env), 'daemon.sock');
}

export function parseCliArgs(args) {
  let resumeId = null;
  let continueConversation = false;
  let sessionId = null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--resume') {
      resumeId = args[i + 1] ?? null;
      i += 1;
    } else if (arg.startsWith('--resume=')) {
      resumeId = arg.slice('--resume='.length);
    } else if (arg === '--continue' || arg === '-c') {
      continueConversation = true;
    } else if (arg === '--session-id') {
      sessionId = args[i + 1] ?? null;
      i += 1;
    } else if (arg.startsWith('--session-id=')) {
      sessionId = arg.slice('--session-id='.length);
    }
  }
  return { resumeId, continueConversation, sessionId };
}

export function parseJsonLine(raw) {
  const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
  if (!text) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

export function frameKind(frame) {
  return frame?.request?.subtype || frame?.subtype || frame?.type || 'unknown';
}

export function controlResponseMatches(pending, frame) {
  if (!frame || frame.type !== 'control_response') return false;
  const response = frame.response;
  if (!response || typeof response !== 'object' || Array.isArray(response)) return false;
  if (response.request_id !== pending.requestId) return false;
  if (response.subtype === 'error') {
    return typeof response.error === 'string' && response.error.length > 0;
  }
  if (response.subtype !== 'success') return false;
  const payload = response.response;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const kind = pending.subtype;
  if (kind === 'can_use_tool') {
    return typeof payload.behavior === 'string' && (payload.behavior === 'allow' || payload.behavior === 'deny');
  }
  return true;
}

export function workerExitCode(code, signal) {
  if (typeof code === 'number') return code;
  if (!signal) return 1;
  const signalNumber = os.constants.signals[signal];
  return signalNumber ? 128 + signalNumber : 1;
}
