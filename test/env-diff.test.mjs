import test from 'node:test';
import assert from 'node:assert/strict';
import {
  diffRelevantEnv,
  diffTranscriptEnv,
  isIgnoredEnvKey,
  normalizeSpawnEnv,
  preserveTranscriptEnv,
  resolveResumeCwd,
} from '../src/shared/env.mjs';

test('diffRelevantEnv reports added and changed keys sorted', () => {
  assert.deepEqual(
    diffRelevantEnv(
      { ALPHA: '1', BETA: '2' },
      { ALPHA: '1x', BETA: '2', GAMMA: '3' },
    ),
    ['ALPHA', 'GAMMA'],
  );
});

test('diffRelevantEnv reports removed keys and unset vs empty string', () => {
  assert.deepEqual(diffRelevantEnv({ ALPHA: '1' }, {}), ['ALPHA']);
  assert.deepEqual(diffRelevantEnv({}, { ALPHA: '' }), ['ALPHA']);
});

test('diffRelevantEnv ignores volatile keys and VSCODE_ prefix', () => {
  const base = { ANTHROPIC_BASE_URL: 'http://router', ANTHROPIC_AUTH_TOKEN: 'tok' };
  assert.deepEqual(
    diffRelevantEnv(
      { ...base, PWD: '/a', VSCODE_PID: '1', CLAUDE_CODE_MESSAGING_TOKEN: 'm1', DIRENV_DIFF: 'd1', CSB_SOCKET: '/s1' },
      { ...base, PWD: '/b', VSCODE_PID: '2', CLAUDE_CODE_MESSAGING_TOKEN: 'm2', DIRENV_DIFF: 'd2', CSB_SOCKET: '/s2' },
    ),
    [],
  );
});

test('diffRelevantEnv does not blanket-ignore CSB_ keys', () => {
  assert.deepEqual(
    diffRelevantEnv({ CSB_TEST_MARKER: 'a' }, { CSB_TEST_MARKER: 'b' }),
    ['CSB_TEST_MARKER'],
  );
});

test('transcript-location keys never trigger but report their own diff', () => {
  const previous = { ANTHROPIC_AUTH_TOKEN: 't', HOME: '/a', CLAUDE_CONFIG_DIR: '/x' };
  const next = { ANTHROPIC_AUTH_TOKEN: 't', HOME: '/b', CLAUDE_CONFIG_DIR: '/y' };
  assert.deepEqual(diffRelevantEnv(previous, next), []);
  assert.deepEqual(diffTranscriptEnv(previous, next), ['CLAUDE_CONFIG_DIR', 'HOME']);
});

test('isIgnoredEnvKey checks exact keys and prefixes', () => {
  assert.equal(isIgnoredEnvKey('VSCODE_IPC_HOOK'), true);
  assert.equal(isIgnoredEnvKey('ANTHROPIC_BASE_URL'), false);
  assert.equal(isIgnoredEnvKey('PWD'), true);
});

test('preserveTranscriptEnv keeps recorded values and removes new ones', () => {
  assert.deepEqual(
    preserveTranscriptEnv(
      { HOME: '/old', CLAUDE_CONFIG_DIR: '/cfg' },
      { HOME: '/new', TOKEN: 'x' },
    ),
    { HOME: '/old', CLAUDE_CONFIG_DIR: '/cfg', TOKEN: 'x' },
  );
  assert.deepEqual(
    preserveTranscriptEnv({}, { HOME: '/new', K: 'v' }),
    { K: 'v' },
  );
  const sessionEnv = { HOME: '/old' };
  const nextEnv = { HOME: '/new' };
  preserveTranscriptEnv(sessionEnv, nextEnv);
  assert.deepEqual(sessionEnv, { HOME: '/old' });
  assert.deepEqual(nextEnv, { HOME: '/new' });
});

test('normalizeSpawnEnv sets PWD only when present and does not mutate input', () => {
  const withPwd = { PWD: '/a', K: 'v' };
  assert.deepEqual(normalizeSpawnEnv(withPwd, '/b'), { PWD: '/b', K: 'v' });
  assert.deepEqual(withPwd, { PWD: '/a', K: 'v' });
  assert.deepEqual(normalizeSpawnEnv({ K: 'v' }, '/b'), { K: 'v' });
});

test('resolveResumeCwd applies cross-cwd policy and mismatch flag', () => {
  assert.deepEqual(resolveResumeCwd('/s', '/a', false), { cwd: '/s', mismatch: true });
  assert.deepEqual(resolveResumeCwd('/s', '/s', false), { cwd: '/s', mismatch: false });
  assert.deepEqual(resolveResumeCwd('/s', '/a', true), { cwd: '/a', mismatch: true });
});

test('diffRelevantEnv ignores SSH and session plumbing variables', () => {
  const base = { ANTHROPIC_BASE_URL: 'http://router' };
  assert.deepEqual(
    diffRelevantEnv(
      { ...base, SSH_CLIENT: 'a 1 22', SSH_CONNECTION: 'a 1 b 22', XDG_SESSION_ID: '1' },
      { ...base, SSH_CLIENT: 'c 2 22', SSH_CONNECTION: 'c 2 d 22', XDG_SESSION_ID: '2' },
    ),
    [],
  );
});
