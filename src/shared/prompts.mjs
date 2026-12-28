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
    questions: Array.isArray(request.input?.questions) ? request.input.questions : null,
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
