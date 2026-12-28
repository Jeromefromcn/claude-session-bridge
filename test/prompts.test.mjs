import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPermissionDecision,
  buildQuestionAnswers,
  classifyControlRequest,
  createPendingRecord,
  serializePendingPrompt,
  validateControlResponse,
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

const perm = createPendingRecord({
  raw: '{}',
  frame: {
    type: 'control_request', request_id: 'p1',
    request: { subtype: 'can_use_tool', tool_name: 'Write', tool_use_id: 'call-1', input: { file_path: '/tmp/a', content: 'x' } },
  },
  now: 0,
});
const question = createPendingRecord({
  raw: '{}',
  frame: {
    type: 'control_request', request_id: 'q1',
    request: {
      subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: 'call-q',
      input: { questions: [
        { question: 'Which?', multiSelect: false },
        { question: 'Colors?', multiSelect: true },
      ] },
    },
  },
  now: 0,
});
const host = createPendingRecord({
  raw: '{}',
  frame: { type: 'control_request', request_id: 'h1', request: { subtype: 'hook_callback', callback_id: 'hook_0', input: {} } },
  now: 0,
});

function successFrame(requestId, payload, extraResponse = {}) {
  return {
    type: 'control_response',
    response: { subtype: 'success', request_id: requestId, response: payload, ...extraResponse },
  };
}

test('permission allow with updatedInput and toolUseID is valid and preserved', () => {
  const frame = successFrame('p1', {
    behavior: 'allow',
    updatedInput: { file_path: '/tmp/b' },
    toolUseID: 'call-1',
    extra: true,
  });
  const result = validateControlResponse(perm, frame);
  assert.equal(result.valid, true);
  assert.deepEqual(result.frame, {
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: 'p1',
      response: {
        behavior: 'allow',
        updatedInput: { file_path: '/tmp/b' },
        toolUseID: 'call-1',
        extra: true,
      },
    },
  });
});

test('permission allow fills missing updatedInput and toolUseID from the pending request', () => {
  const result = validateControlResponse(perm, successFrame('p1', { behavior: 'allow' }));
  assert.equal(result.valid, true);
  assert.deepEqual(result.frame.response.response, {
    behavior: 'allow',
    updatedInput: perm.input,
    toolUseID: 'call-1',
  });
});

test('permission allow rejects mismatched toolUseID, bad behavior, non-object updatedInput, bad envelope', () => {
  assert.equal(validateControlResponse(perm, successFrame('p1', { behavior: 'allow', toolUseID: 'other' })).valid, false);
  assert.equal(validateControlResponse(perm, successFrame('p1', { behavior: 'bogus' })).valid, false);
  assert.equal(validateControlResponse(perm, successFrame('p1', { behavior: 'allow', updatedInput: [] })).valid, false);
  assert.equal(validateControlResponse(perm, { type: 'not_control_response', response: { subtype: 'success', request_id: 'p1', response: { behavior: 'allow' } } }).valid, false);
  assert.equal(validateControlResponse(perm, { type: 'control_response' }).valid, false);
  assert.equal(validateControlResponse(perm, successFrame('wrong-id', { behavior: 'allow' })).valid, false);
  assert.equal(validateControlResponse(perm, successFrame('p1', null)).valid, false);
});

test('permission deny preserves message and interrupt and rejects missing message', () => {
  const ok = validateControlResponse(perm, successFrame('p1', { behavior: 'deny', message: 'no', interrupt: true }));
  assert.equal(ok.valid, true);
  assert.deepEqual(ok.frame.response.response, { behavior: 'deny', message: 'no', interrupt: true, toolUseID: 'call-1' });
  assert.equal(validateControlResponse(perm, successFrame('p1', { behavior: 'deny' })).valid, false);
  assert.equal(validateControlResponse(perm, successFrame('p1', { behavior: 'deny', message: '' })).valid, false);
  assert.equal(validateControlResponse(perm, successFrame('p1', { behavior: 'deny', message: 'no', interrupt: 'yes' })).valid, false);
});

test('error subtype is valid with a non-empty error string for any kind', () => {
  const errorFrame = (error) => ({
    type: 'control_response',
    response: { subtype: 'error', request_id: 'p1', error },
  });
  const result = validateControlResponse(perm, errorFrame('boom'));
  assert.equal(result.valid, true);
  assert.deepEqual(result.frame, {
    type: 'control_response',
    response: { subtype: 'error', request_id: 'p1', error: 'boom' },
  });
  assert.equal(validateControlResponse(perm, errorFrame('')).valid, false);
  assert.equal(validateControlResponse(host, { type: 'control_response', response: { subtype: 'error', request_id: 'h1', error: 'nope' } }).valid, true);
  assert.equal(validateControlResponse(host, { type: 'control_response', response: { subtype: 'error', request_id: 'h1', error: '' } }).valid, false);
});

test('question allow validates structured answers keyed by question text', () => {
  const answers = { 'Which?': 'Red', 'Colors?': ['Red', 'Blue'] };
  const frame = successFrame('q1', {
    behavior: 'allow',
    updatedInput: { ...question.input, answers },
    toolUseID: 'call-q',
  });
  const result = validateControlResponse(question, frame);
  assert.equal(result.valid, true);
  assert.deepEqual(result.frame.response.response.updatedInput, { ...question.input, answers });
  assert.equal(result.frame.response.response.toolUseID, 'call-q');

  assert.equal(validateControlResponse(question, successFrame('q1', {
    behavior: 'allow', updatedInput: { ...question.input, answers: { Nope: 'Red' } },
  })).valid, false);
  assert.equal(validateControlResponse(question, successFrame('q1', {
    behavior: 'allow', updatedInput: { ...question.input, answers: {} },
  })).valid, false);
  assert.equal(validateControlResponse(question, successFrame('q1', {
    behavior: 'allow', updatedInput: { ...question.input, answers: { 'Which?': 42 } },
  })).valid, false);
  assert.equal(validateControlResponse(question, successFrame('q1', {
    behavior: 'allow', updatedInput: { ...question.input, answers: { 'Colors?': 'Red' } },
  })).valid, false);
  assert.equal(validateControlResponse(question, successFrame('q1', {
    behavior: 'allow', updatedInput: { ...question.input, answers: { 'Which?': ['Red'] } },
  })).valid, false);
});

test('question deny is valid under the same rules as permission deny', () => {
  const result = validateControlResponse(question, successFrame('q1', { behavior: 'deny', message: 'no' }));
  assert.equal(result.valid, true);
  assert.deepEqual(result.frame.response.response, { behavior: 'deny', message: 'no', toolUseID: 'call-q' });
  assert.equal(validateControlResponse(question, successFrame('q1', { behavior: 'deny' })).valid, false);
});

test('host success preserves plain-object payloads and rejects non-object payloads', () => {
  const result = validateControlResponse(host, successFrame('h1', { decision: 'approve' }));
  assert.equal(result.valid, true);
  assert.deepEqual(result.frame.response.response, { decision: 'approve' });
  assert.equal(validateControlResponse(host, successFrame('h1', [])).valid, false);
  assert.equal(validateControlResponse(host, successFrame('h1', 'approve')).valid, false);
  assert.equal(validateControlResponse(host, successFrame('h1', null)).valid, false);
});

test('buildPermissionDecision builds valid allow and deny frames and rejects invalid decisions', () => {
  const allow = buildPermissionDecision(perm, { decision: 'allow' });
  const allowResult = validateControlResponse(perm, allow);
  assert.equal(allowResult.valid, true);
  assert.deepEqual(allowResult.frame.response.response, {
    behavior: 'allow',
    updatedInput: perm.input,
    toolUseID: 'call-1',
  });

  const deny = buildPermissionDecision(perm, { decision: 'deny' });
  const denyResult = validateControlResponse(perm, deny);
  assert.equal(denyResult.valid, true);
  assert.equal(denyResult.frame.response.response.message, 'Denied from mobile UI');
  assert.equal(denyResult.frame.response.response.toolUseID, 'call-1');

  assert.throws(() => buildPermissionDecision(perm, { decision: 'maybe' }), /decision must be allow or deny/);
});

test('buildQuestionAnswers builds a valid allow frame with original input and answers', () => {
  const frame = buildQuestionAnswers(question, { 'Which?': 'Red' });
  const result = validateControlResponse(question, frame);
  assert.equal(result.valid, true);
  assert.deepEqual(result.frame.response.response.updatedInput, {
    ...question.input,
    answers: { 'Which?': 'Red' },
  });
  assert.equal(result.frame.response.response.toolUseID, 'call-q');
});

test('questions are exposed only for question-kind pending requests', () => {
  const permission = createPendingRecord({
    raw: '{}',
    frame: {
      type: 'control_request', request_id: 'p-x',
      request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: '/tmp/a', questions: [{ question: 'Q?' }] } },
    },
    now: 0,
  });
  assert.equal(permission.kind, 'permission');
  assert.equal(permission.questions, null);
  assert.equal(serializePendingPrompt(permission).questions, null);

  const host = createPendingRecord({
    raw: '{}',
    frame: {
      type: 'control_request', request_id: 'h-x',
      request: { subtype: 'hook_callback', input: { questions: [{ question: 'Q?' }] } },
    },
    now: 0,
  });
  assert.equal(host.questions, null);

  const question = createPendingRecord({
    raw: '{}',
    frame: {
      type: 'control_request', request_id: 'q-x',
      request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [{ question: 'Q?' }] } },
    },
    now: 0,
  });
  assert.deepEqual(question.questions, [{ question: 'Q?' }]);
});
