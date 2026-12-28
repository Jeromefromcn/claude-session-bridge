import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyControlRequest,
  createPendingRecord,
  serializePendingPrompt,
} from '../src/shared/prompts.mjs';

test('classifyControlRequest maps subtypes and web answerability', () => {
  assert.deepEqual(classifyControlRequest({ request: { subtype: 'can_use_tool', tool_name: 'Write' } }), { kind: 'permission', answerableInWeb: true });
  assert.deepEqual(classifyControlRequest({ request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion' } }), { kind: 'question', answerableInWeb: true });
  assert.deepEqual(classifyControlRequest({ request: { subtype: 'request_user_dialog' } }), { kind: 'dialog', answerableInWeb: false });
  assert.deepEqual(classifyControlRequest({ request: { subtype: 'hook_callback' } }), { kind: 'host', answerableInWeb: false });
  assert.deepEqual(classifyControlRequest({ request: { subtype: 'mcp_message' } }), { kind: 'host', answerableInWeb: false });
  assert.deepEqual(classifyControlRequest({ request: { subtype: 'future_control' } }), { kind: 'unknown', answerableInWeb: false });
  assert.deepEqual(classifyControlRequest({ request: {} }), { kind: 'unknown', answerableInWeb: false });
});

test('createPendingRecord stores raw frame, metadata, and initial state', () => {
  const frame = {
    type: 'control_request',
    request_id: 'req-1',
    request: {
      subtype: 'can_use_tool', tool_name: 'Write', display_name: 'Write',
      tool_use_id: 'call-1', description: 'write file', input: { file_path: '/tmp/a' },
    },
  };
  const pending = createPendingRecord({ raw: JSON.stringify(frame), frame, now: 1000 });
  assert.equal(pending.requestId, 'req-1');
  assert.equal(pending.kind, 'permission');
  assert.equal(pending.answerableInWeb, true);
  assert.equal(pending.toolName, 'Write');
  assert.equal(pending.displayName, 'Write');
  assert.equal(pending.toolUseId, 'call-1');
  assert.equal(pending.description, 'write file');
  assert.deepEqual(pending.input, { file_path: '/tmp/a' });
  assert.equal(pending.questions, null);
  assert.equal(pending.createdAt, 1000);
  assert.equal(pending.resolved, false);
  assert.equal(pending.canceled, false);
});

test('serializePendingPrompt returns the canonical snake_case view with defaults', () => {
  const frame = {
    type: 'control_request',
    request_id: 'q-1',
    request: {
      subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: 'call-q',
      input: { questions: [{ question: 'Which?', header: 'Choice', options: [{ label: 'Red' }], multiSelect: false }] },
    },
  };
  const view = serializePendingPrompt(createPendingRecord({ raw: JSON.stringify(frame), frame, now: 0 }));
  assert.deepEqual(view, {
    request_id: 'q-1',
    type: 'control_request',
    subtype: 'can_use_tool',
    kind: 'question',
    answerable_in_web: true,
    tool_name: 'AskUserQuestion',
    display_name: null,
    tool_use_id: 'call-q',
    description: null,
    input: frame.request.input,
    questions: frame.request.input.questions,
    dialog_kind: null,
    payload: null,
    created_at: '1970-01-01T00:00:00.000Z',
  });
});
