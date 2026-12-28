const HOST_CONTROL_SUBTYPES = new Set(['hook_callback', 'mcp_message']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stringOrNull(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export function classifyControlRequest(frame) {
  const request = isPlainObject(frame?.request) ? frame.request : {};
  const subtype = typeof request.subtype === 'string' ? request.subtype : '';
  if (subtype === 'can_use_tool') {
    if (request.tool_name === 'AskUserQuestion') {
      return { kind: 'question', answerableInWeb: true };
    }
    return { kind: 'permission', answerableInWeb: true };
  }
  if (subtype === 'request_user_dialog') {
    return { kind: 'dialog', answerableInWeb: false };
  }
  if (HOST_CONTROL_SUBTYPES.has(subtype)) {
    return { kind: 'host', answerableInWeb: false };
  }
  return { kind: 'unknown', answerableInWeb: false };
}

export function createPendingRecord({ raw, frame, now = Date.now() }) {
  const request = isPlainObject(frame?.request) ? frame.request : {};
  const classification = classifyControlRequest(frame);
  return {
    requestId: frame.request_id,
    raw,
    frame,
    request,
    type: 'control_request',
    subtype: typeof request.subtype === 'string' ? request.subtype : '',
    kind: classification.kind,
    answerableInWeb: classification.answerableInWeb,
    toolName: stringOrNull(request.tool_name),
    displayName: stringOrNull(request.display_name),
    toolUseId: stringOrNull(request.tool_use_id),
    description: stringOrNull(request.description),
    input: isPlainObject(request.input) ? request.input : null,
    questions: classification.kind === 'question' && Array.isArray(request.input?.questions)
      ? request.input.questions
      : null,
    dialogKind: stringOrNull(request.dialog_kind),
    payload: request.payload ?? null,
    createdAt: now,
    resolved: false,
    resolvedAt: null,
    resolvedBy: null,
    outcome: null,
    response: null,
    canceled: false,
    canceledAt: null,
  };
}

export function serializePendingPrompt(pending) {
  return {
    request_id: pending.requestId,
    type: pending.type,
    subtype: pending.subtype,
    kind: pending.kind,
    answerable_in_web: pending.answerableInWeb,
    tool_name: pending.toolName,
    display_name: pending.displayName,
    tool_use_id: pending.toolUseId,
    description: pending.description,
    input: pending.input,
    questions: pending.questions,
    dialog_kind: pending.dialogKind,
    payload: pending.payload,
    created_at: new Date(pending.createdAt).toISOString(),
  };
}

function invalid(reason) {
  return { valid: false, reason };
}

function successResponse(requestId, payload) {
  return {
    type: 'control_response',
    response: { subtype: 'success', request_id: requestId, response: payload },
  };
}

function resolveToolUseId(pending, payload) {
  if (payload.toolUseID !== undefined) {
    if (typeof payload.toolUseID !== 'string') {
      return { ok: false, reason: 'toolUseID must be a string' };
    }
    if (pending.toolUseId && payload.toolUseID !== pending.toolUseId) {
      return { ok: false, reason: 'toolUseID does not match pending request' };
    }
    return { ok: true, toolUseID: payload.toolUseID };
  }
  if (pending.toolUseId) {
    return { ok: true, toolUseID: pending.toolUseId };
  }
  return { ok: true, toolUseID: undefined };
}

function canonicalPayload(payload, fields, toolUseID) {
  const result = { ...payload, ...fields };
  if (toolUseID !== undefined) result.toolUseID = toolUseID;
  return result;
}

function validateDeny(pending, payload) {
  if (typeof payload.message !== 'string' || payload.message.length === 0) {
    return { ok: false, reason: 'deny message is required' };
  }
  if (payload.interrupt !== undefined && typeof payload.interrupt !== 'boolean') {
    return { ok: false, reason: 'interrupt must be a boolean' };
  }
  const tool = resolveToolUseId(pending, payload);
  if (!tool.ok) return tool;
  return { ok: true, payload: canonicalPayload(payload, { behavior: 'deny', message: payload.message }, tool.toolUseID) };
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function isNonEmptyStringArray(value) {
  return Array.isArray(value) && value.length > 0 && value.every(isNonEmptyString);
}

function validateQuestionAnswers(pending, answers) {
  if (typeof answers !== 'object' || Array.isArray(answers)) {
    return { ok: false, reason: 'answers must be an object' };
  }
  const entries = Object.entries(answers);
  if (entries.length === 0) return { ok: false, reason: 'answers must not be empty' };

  const hasQuestions = Array.isArray(pending.questions) && pending.questions.length > 0;
  const questionTexts = new Map();
  if (hasQuestions) {
    for (const question of pending.questions) {
      if (isPlainObject(question) && typeof question.question === 'string') {
        questionTexts.set(question.question, question);
      }
    }
  }

  for (const [key, value] of entries) {
    if (key.length === 0) return { ok: false, reason: 'answer key must not be empty' };
    if (hasQuestions) {
      const question = questionTexts.get(key);
      if (!question) return { ok: false, reason: 'unknown answer key' };
      if (question.multiSelect === true) {
        if (!isNonEmptyStringArray(value)) return { ok: false, reason: 'invalid multi-select answer value' };
      } else if (!isNonEmptyString(value)) {
        return { ok: false, reason: 'invalid answer value' };
      }
    } else if (!isNonEmptyString(value) && !isNonEmptyStringArray(value)) {
      return { ok: false, reason: 'invalid answer value' };
    }
  }
  return { ok: true };
}

function validatePermissionAllow(pending, payload) {
  let updatedInput;
  if (payload.updatedInput !== undefined) {
    if (!isPlainObject(payload.updatedInput)) {
      return { ok: false, reason: 'updatedInput must be an object' };
    }
    updatedInput = payload.updatedInput;
  } else {
    updatedInput = pending.input ?? {};
  }
  const tool = resolveToolUseId(pending, payload);
  if (!tool.ok) return tool;
  return { ok: true, payload: canonicalPayload(payload, { behavior: 'allow', updatedInput }, tool.toolUseID) };
}

function validateQuestionAllow(pending, payload) {
  if (!isPlainObject(payload.updatedInput)) {
    return { ok: false, reason: 'updatedInput must be an object' };
  }
  const answers = payload.updatedInput.answers;
  const answerCheck = validateQuestionAnswers(pending, answers);
  if (!answerCheck.ok) return answerCheck;
  const tool = resolveToolUseId(pending, payload);
  if (!tool.ok) return tool;
  const updatedInput = { ...(pending.input ?? {}), ...payload.updatedInput, answers };
  if (isPlainObject(pending.input) && pending.input.questions !== undefined) {
    updatedInput.questions = pending.input.questions;
  }
  return { ok: true, payload: canonicalPayload(payload, { behavior: 'allow', updatedInput }, tool.toolUseID) };
}

export function validateControlResponse(pending, frame) {
  if (!isPlainObject(frame) || frame.type !== 'control_response') {
    return invalid('invalid control_response envelope');
  }
  const response = frame.response;
  if (!isPlainObject(response)) {
    return invalid('invalid control_response envelope');
  }
  if (response.request_id !== pending.requestId) {
    return invalid('request_id mismatch');
  }
  if (response.subtype === 'error') {
    if (!isNonEmptyString(response.error)) {
      return invalid('error message is required');
    }
    return {
      valid: true,
      frame: {
        type: 'control_response',
        response: { ...response, subtype: 'error', request_id: pending.requestId, error: response.error },
      },
    };
  }
  if (response.subtype !== 'success') {
    return invalid('unsupported control_response subtype');
  }
  const payload = response.response;
  if (!isPlainObject(payload)) {
    return invalid('response payload must be an object');
  }

  let canonical = payload;
  if (pending.kind === 'permission' || pending.kind === 'question') {
    let checked;
    if (payload.behavior === 'allow') {
      checked = pending.kind === 'question'
        ? validateQuestionAllow(pending, payload)
        : validatePermissionAllow(pending, payload);
    } else if (payload.behavior === 'deny') {
      checked = validateDeny(pending, payload);
    } else {
      return invalid('behavior must be allow or deny');
    }
    if (!checked.ok) return invalid(checked.reason);
    canonical = checked.payload;
  }

  return {
    valid: true,
    frame: {
      type: 'control_response',
      response: { ...response, subtype: 'success', request_id: pending.requestId, response: canonical },
    },
  };
}

export function buildPermissionDecision(pending, { decision, message } = {}) {
  if (decision !== 'allow' && decision !== 'deny') {
    throw new Error('decision must be allow or deny');
  }
  if (decision === 'allow') {
    const payload = { behavior: 'allow', updatedInput: pending.input ?? {} };
    if (pending.toolUseId) payload.toolUseID = pending.toolUseId;
    return successResponse(pending.requestId, payload);
  }
  const denyMessage = isNonEmptyString(message) ? message : 'Denied from mobile UI';
  const payload = { behavior: 'deny', message: denyMessage, interrupt: false };
  if (pending.toolUseId) payload.toolUseID = pending.toolUseId;
  return successResponse(pending.requestId, payload);
}

export function buildQuestionAnswers(pending, answers) {
  const payload = {
    behavior: 'allow',
    updatedInput: { ...(pending.input ?? {}), answers },
  };
  if (pending.toolUseId) payload.toolUseID = pending.toolUseId;
  return successResponse(pending.requestId, payload);
}
