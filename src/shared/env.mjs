export const RESUME_ACROSS_CWD = true;

export const IGNORED_ENV_KEYS = Object.freeze([
  'PWD',
  'OLDPWD',
  'SHLVL',
  '_',
  'DIRENV_DIR',
  'DIRENV_DIFF',
  'DIRENV_WATCHES',
  'DIRENV_FILE',
  'DIRENV_LOG_FORMAT',
  'BASH_ENV',
  'SSH_CLIENT',
  'SSH_CONNECTION',
  'XDG_SESSION_ID',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_SSE_PORT',
  'CSB_SOCKET',
  'CSB_STATE_DIR',
  'CSB_DAEMON_AUTOSTART',
  'CSB_DIRENV_LOAD',
  'CSB_NODE',
  'CSB_BRIDGE',
  'CSB_MAX_LINE_BYTES',
  'CSB_BRIDGE_DEBUG',
  'CSB_WEB_ALLOWED_HOSTS',
  'CSB_LOG_MAX_BYTES',
  'CSB_LOG_KEEP_FILES',
]);

export const IGNORED_ENV_PREFIXES = Object.freeze(['VSCODE_']);

export const TRANSCRIPT_ENV_KEYS = Object.freeze(['CLAUDE_CONFIG_DIR', 'HOME']);

export function isIgnoredEnvKey(key, {
  ignoreKeys = IGNORED_ENV_KEYS,
  ignorePrefixes = IGNORED_ENV_PREFIXES,
} = {}) {
  if (ignoreKeys.includes(key)) return true;
  return ignorePrefixes.some((prefix) => key.startsWith(prefix));
}

export function diffTranscriptEnv(previousEnv = {}, nextEnv = {}) {
  return TRANSCRIPT_ENV_KEYS
    .filter((key) => previousEnv[key] !== nextEnv[key])
    .sort();
}

export function diffRelevantEnv(previousEnv = {}, nextEnv = {}, options = {}) {
  const transcriptKeys = new Set(TRANSCRIPT_ENV_KEYS);
  const keys = new Set([...Object.keys(previousEnv), ...Object.keys(nextEnv)]);
  const changed = [];
  for (const key of keys) {
    if (transcriptKeys.has(key)) continue;
    if (isIgnoredEnvKey(key, options)) continue;
    if (previousEnv[key] !== nextEnv[key]) changed.push(key);
  }
  return changed.sort();
}

export function preserveTranscriptEnv(sessionEnv = {}, nextEnv = {}) {
  const out = { ...nextEnv };
  for (const key of TRANSCRIPT_ENV_KEYS) {
    if (Object.prototype.hasOwnProperty.call(sessionEnv, key)) {
      out[key] = sessionEnv[key];
    } else {
      delete out[key];
    }
  }
  return out;
}

export function normalizeSpawnEnv(env = {}, cwd) {
  const out = { ...env };
  if (Object.prototype.hasOwnProperty.call(out, 'PWD')) {
    out.PWD = cwd;
  }
  return out;
}

export function resolveResumeCwd(sessionCwd, attachCwd, crossCwd = RESUME_ACROSS_CWD) {
  return {
    cwd: crossCwd ? attachCwd : sessionCwd,
    mismatch: attachCwd !== sessionCwd,
  };
}
