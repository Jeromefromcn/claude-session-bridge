import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_LINE_BYTES,
  PROTOCOL_VERSION,
  buildReviveArgs,
  extractProviderSessionId,
  getMaxLineBytes,
} from '../src/shared/protocol.mjs';

test('protocol version is 2', () => {
  assert.equal(PROTOCOL_VERSION, 2);
  assert.equal(MAX_LINE_BYTES, 32 * 1024 * 1024);
});

test('extractProviderSessionId reads session id from all supported locations', () => {
  assert.equal(extractProviderSessionId({ session_id: 'top' }), 'top');
  assert.equal(extractProviderSessionId({ session_state: { session_id: 'state' } }), 'state');
  assert.equal(
    extractProviderSessionId({
      type: 'control_response',
      response: { response: { session_state: { session_id: 'init' } } },
    }),
    'init',
  );
});

test('extractProviderSessionId returns null for missing or empty ids', () => {
  assert.equal(extractProviderSessionId(null), null);
  assert.equal(extractProviderSessionId({}), null);
  assert.equal(extractProviderSessionId({ session_id: '' }), null);
  assert.equal(extractProviderSessionId(undefined), null);
});

test('buildReviveArgs appends --resume and removes conversation flags', () => {
  const original = [
    '--setting-sources=local',
    '--permission-mode=default',
    '--continue',
    '-c',
    '--session-id', 's1',
    '--session-id=s1',
    '--resume', 'old',
    '--resume=old',
  ];
  const copy = [...original];
  const result = buildReviveArgs(original, 's1');
  assert.deepEqual(result, [
    '--setting-sources=local',
    '--permission-mode=default',
    '--resume',
    's1',
  ]);
  assert.deepEqual(original, copy);
});

test('buildReviveArgs handles minimal args', () => {
  assert.deepEqual(buildReviveArgs(['--setting-sources=local'], 's1'), [
    '--setting-sources=local',
    '--resume',
    's1',
  ]);
});

test('getMaxLineBytes uses env override and positive integer only', () => {
  assert.equal(getMaxLineBytes({}), MAX_LINE_BYTES);
  assert.equal(getMaxLineBytes({ CSB_MAX_LINE_BYTES: '1024' }), 1024);
  assert.equal(getMaxLineBytes({ CSB_MAX_LINE_BYTES: '0' }), MAX_LINE_BYTES);
  assert.equal(getMaxLineBytes({ CSB_MAX_LINE_BYTES: 'abc' }), MAX_LINE_BYTES);
  assert.equal(getMaxLineBytes({ CSB_MAX_LINE_BYTES: '-5' }), MAX_LINE_BYTES);
});
