import { randomUUID } from 'node:crypto';

export const BGS_COMMAND_DESCRIPTOR = {
  name: 'bgs',
  description: "Toggle this session's visibility in the bridge web UI",
  argumentHint: '[on|off|status]',
};

const BGS_TOKEN_PATTERN = /^\/bgs\/?(?:\s+([\s\S]*))?$/;
const IDE_CONTEXT_BLOCK_PATTERN = /<(ide_opened_file|ide_selection|ide_diagnostics)>[\s\S]*?<\/\1>/g;

function extractUserText(frame) {
  if (!frame || typeof frame !== 'object') return null;
  if (frame.type !== 'user') return null;
  if (frame.parent_tool_use_id != null) return null;
  if (frame.message?.role !== 'user') return null;
  const content = frame.message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const texts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object' || block.type !== 'text' || typeof block.text !== 'string') {
      return null;
    }
    texts.push(block.text);
  }
  return texts.join('\n');
}

export function parseBgsCommand(frame) {
  const text = extractUserText(frame);
  if (text === null) return null;
  const trimmed = text.replace(IDE_CONTEXT_BLOCK_PATTERN, '').trim();
  const match = BGS_TOKEN_PATTERN.exec(trimmed);
  if (!match) return null;
  const args = (match[1] ?? '').trim();
  let kind;
  if (args === '') kind = 'toggle';
  else if (args === 'on') kind = 'on';
  else if (args === 'off') kind = 'off';
  else if (args === 'status') kind = 'status';
  else kind = 'invalid';
  return { kind, args };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasBgsEntry(commands) {
  return commands.some((entry) => {
    if (!isPlainObject(entry)) return false;
    if (entry.name === 'bgs') return true;
    return Array.isArray(entry.aliases) && entry.aliases.includes('bgs');
  });
}

export function injectBgsCommand(frame) {
  if (!isPlainObject(frame)) return { changed: false, reason: 'shape', commands: null };
  const payload = frame.response?.response;
  if (!isPlainObject(payload) || !Array.isArray(payload.commands)) {
    return { changed: false, reason: 'shape', commands: null };
  }
  const commands = payload.commands;
  if (hasBgsEntry(commands)) {
    return { changed: false, reason: 'present', commands };
  }
  commands.push({ ...BGS_COMMAND_DESCRIPTOR });
  return { changed: true, reason: null, commands };
}

export function bgsFeedbackText(kind, visible) {
  if (kind === 'invalid') {
    return `bgs: usage: /bgs [on|off|status] (currently ${visible ? 'on' : 'off'})`;
  }
  return visible ? 'bgs: on — visible in the web UI' : 'bgs: off — hidden from the web UI';
}

export function buildBgsFeedbackSequence({
  clientUuid,
  sessionId,
  kind,
  args,
  visible,
  message,
  now = Date.now(),
  uuid = randomUUID,
} = {}) {
  const cid = typeof clientUuid === 'string' && clientUuid.length > 0 ? clientUuid : uuid();
  const iso = new Date(now).toISOString();
  const text = bgsFeedbackText(kind, visible);
  const argsText = typeof args === 'string' ? args : '';
  const echoedMessage = message ?? {
    role: 'user',
    content: [{ type: 'text', text: argsText ? `/bgs ${argsText}` : '/bgs' }],
  };

  const lifecycle = (state) => ({
    type: 'command_lifecycle',
    command_uuid: cid,
    state,
    uuid: uuid(),
    session_id: sessionId,
    written_at: iso,
  });

  const queued = lifecycle('queued');
  const started = lifecycle('started');
  const completed = lifecycle('completed');
  const assistantFrameUuid = uuid();
  const resultFrameUuid = uuid();

  return [
    queued,
    started,
    {
      type: 'user',
      message: echoedMessage,
      session_id: sessionId,
      parent_tool_use_id: null,
      uuid: cid,
      timestamp: iso,
      isReplay: true,
    },
    {
      type: 'assistant',
      message: {
        id: assistantFrameUuid,
        type: 'message',
        role: 'assistant',
        model: '<synthetic>',
        content: [{ type: 'text', text }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
      parent_tool_use_id: null,
      local_command_source: `<local-command-stdout>${text}</local-command-stdout>`,
      session_id: sessionId,
      uuid: assistantFrameUuid,
      timestamp: iso,
      local_command_run: { command: 'bgs', args: argsText },
    },
    {
      type: 'result',
      subtype: 'success',
      is_error: false,
      num_turns: 0,
      duration_ms: 0,
      duration_api_ms: 0,
      result: text,
      session_id: sessionId,
      local_command: 'bgs',
      uuid: resultFrameUuid,
      user_message_uuid: cid,
      user_message_uuids: [cid],
      usage: { input_tokens: 0, output_tokens: 0 },
    },
    completed,
  ];
}

export function buildCommandsChangedFrame({
  commands,
  sessionId,
  now = Date.now(),
  uuid = randomUUID,
} = {}) {
  return {
    type: 'system',
    subtype: 'commands_changed',
    commands,
    session_id: sessionId,
    uuid: uuid(),
    written_at: new Date(now).toISOString(),
  };
}
