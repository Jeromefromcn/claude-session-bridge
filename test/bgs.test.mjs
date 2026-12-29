import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BGS_COMMAND_DESCRIPTOR,
  parseBgsCommand,
  injectBgsCommand,
  bgsFeedbackText,
  buildBgsFeedbackSequence,
  buildCommandsChangedFrame,
} from '../src/shared/bgs.mjs';

const userMessage = (content) => ({
  type: 'user',
  parent_tool_use_id: null,
  message: { role: 'user', content },
});
const textFrame = (text) => userMessage([{ type: 'text', text }]);

test('parseBgsCommand recognizes valid commands and whitespace', () => {
  assert.deepEqual(parseBgsCommand(textFrame('/bgs')), { kind: 'toggle', args: '' });
  assert.deepEqual(parseBgsCommand(textFrame('/bgs on')), { kind: 'on', args: 'on' });
  assert.deepEqual(parseBgsCommand(textFrame('/bgs off')), { kind: 'off', args: 'off' });
  assert.deepEqual(parseBgsCommand(textFrame('/bgs status')), { kind: 'status', args: 'status' });
  assert.deepEqual(parseBgsCommand(textFrame('  /bgs on  ')), { kind: 'on', args: 'on' });
  assert.deepEqual(parseBgsCommand(textFrame('/bgs   status')), { kind: 'status', args: 'status' });
  assert.deepEqual(parseBgsCommand(userMessage('/bgs on')), { kind: 'on', args: 'on' });
});

test('parseBgsCommand maps unknown arguments to invalid usage', () => {
  assert.deepEqual(parseBgsCommand(textFrame('/bgs foo')), { kind: 'invalid', args: 'foo' });
  assert.deepEqual(parseBgsCommand(textFrame('/bgs on now')), { kind: 'invalid', args: 'on now' });
  assert.deepEqual(parseBgsCommand(textFrame('/bgs   foo  bar ')), { kind: 'invalid', args: 'foo  bar' });
});

test('parseBgsCommand accepts queued slash-command form with a trailing slash', () => {
  assert.deepEqual(parseBgsCommand(userMessage('/bgs/ on')), { kind: 'on', args: 'on' });
  assert.deepEqual(parseBgsCommand(userMessage('/bgs/ off')), { kind: 'off', args: 'off' });
  assert.deepEqual(parseBgsCommand(userMessage('/bgs/ status')), { kind: 'status', args: 'status' });
  assert.deepEqual(parseBgsCommand(userMessage('/bgs/')), { kind: 'toggle', args: '' });
  assert.deepEqual(parseBgsCommand(textFrame('/bgs/ foo')), { kind: 'invalid', args: 'foo' });
  assert.equal(parseBgsCommand(userMessage('/bgs/foo')), null);
  assert.equal(parseBgsCommand(userMessage('/bgsomething/ on')), null);
});

test('parseBgsCommand ignores non-matching and non-user frames', () => {
  assert.equal(parseBgsCommand(textFrame('/bgsomething')), null);
  assert.equal(parseBgsCommand(textFrame('hello')), null);
  assert.equal(parseBgsCommand(textFrame('/bg on')), null);
  assert.equal(parseBgsCommand({ ...textFrame('/bgs on'), type: 'assistant' }), null);
  assert.equal(parseBgsCommand({ ...textFrame('/bgs on'), parent_tool_use_id: 'p' }), null);
  assert.equal(parseBgsCommand({ ...textFrame('/bgs on'), message: { role: 'assistant', content: '/bgs on' } }), null);
  assert.equal(parseBgsCommand(userMessage([
    { type: 'text', text: '/bgs' },
    { type: 'image', source: {} },
  ])), null);
  assert.equal(parseBgsCommand(userMessage([
    { type: 'tool_result', tool_use_id: 't1', content: '/bgs on' },
  ])), null);
  assert.equal(parseBgsCommand(null), null);
});

test('parseBgsCommand ignores extension IDE context blocks before the command', () => {
  const ideContext = (tag, text) => ({ type: 'text', text: `<${tag}>${text}</${tag}>` });
  const withOpenedFile = userMessage([
    ideContext('ide_opened_file', 'The user opened the file /home/user/ROADMAP.md in the IDE.'),
    { type: 'text', text: '/bgs status' },
  ]);
  assert.deepEqual(parseBgsCommand(withOpenedFile), { kind: 'status', args: 'status' });
  assert.deepEqual(
    parseBgsCommand(userMessage([
      ideContext('ide_selection', 'The user selected the lines 1 to 3 from foo.js'),
      { type: 'text', text: '  /bgs on  ' },
    ])),
    { kind: 'on', args: 'on' },
  );
  assert.deepEqual(
    parseBgsCommand(userMessage([
      ideContext('ide_diagnostics', 'No diagnostics found'),
      { type: 'text', text: '/bgs foo' },
    ])),
    { kind: 'invalid', args: 'foo' },
  );
  assert.deepEqual(
    parseBgsCommand({
      ...textFrame(`<ide_opened_file>opened</ide_opened_file>\n/bgs status`),
    }),
    { kind: 'status', args: 'status' },
  );
  assert.equal(
    parseBgsCommand(userMessage([
      ideContext('ide_opened_file', 'opened'),
      { type: 'text', text: 'hello' },
    ])),
    null,
  );
  assert.equal(
    parseBgsCommand(userMessage([
      ideContext('ide_opened_file', 'opened'),
      { type: 'image', source: {} },
    ])),
    null,
  );
});

test('injectBgsCommand appends descriptor without touching existing commands', () => {
  const frame = {
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: 'init-1',
      response: {
        commands: [
          { name: 'compact', builtin: true },
          { name: 'bg', description: 'bg' },
        ],
      },
    },
  };
  const original = structuredClone(frame.response.response.commands);
  const result = injectBgsCommand(frame);
  assert.equal(result.changed, true);
  assert.equal(result.reason, null);
  assert.equal(result.commands, frame.response.response.commands);
  assert.equal(result.commands.length, 3);
  assert.deepEqual(result.commands.slice(0, 2), original);
  assert.deepEqual(result.commands[2], BGS_COMMAND_DESCRIPTOR);
  assert.equal(result.commands[2].builtin, undefined);
});

test('injectBgsCommand does not duplicate an existing bgs by name or alias', () => {
  for (const entry of [{ name: 'bgs' }, { name: 'other', aliases: ['bgs'] }]) {
    const commands = [entry, { name: 'bg' }];
    const frame = { response: { response: { commands } } };
    const snapshot = structuredClone(commands);
    const result = injectBgsCommand(frame);
    assert.equal(result.changed, false);
    assert.equal(result.reason, 'present');
    assert.equal(result.commands, commands);
    assert.deepEqual(frame.response.response.commands, snapshot);
  }
});

test('injectBgsCommand leaves invalid shapes untouched', () => {
  const cases = [
    null,
    {},
    { response: {} },
    { response: { response: null } },
    { response: { response: [] } },
    { response: { response: {} } },
    { response: { response: { commands: null } } },
    { response: { response: { commands: { not: 'array' } } } },
  ];
  for (const frame of cases) {
    const before = frame ? structuredClone(frame) : frame;
    const result = injectBgsCommand(frame);
    assert.equal(result.changed, false);
    assert.equal(result.reason, 'shape');
    assert.equal(result.commands, null);
    assert.deepEqual(frame, before);
  }
});

test('bgsFeedbackText returns stable text for state and kind', () => {
  const on = 'bgs: on — visible in the web UI';
  const off = 'bgs: off — hidden from the web UI';
  assert.equal(bgsFeedbackText('on', true), on);
  assert.equal(bgsFeedbackText('off', false), off);
  assert.equal(bgsFeedbackText('status', false), off);
  assert.equal(bgsFeedbackText('toggle', false), off);
  assert.equal(bgsFeedbackText('toggle', true), on);
  assert.equal(bgsFeedbackText('status', true), on);
  assert.equal(bgsFeedbackText('invalid', true), 'bgs: usage: /bgs [on|off|status] (currently on)');
  assert.equal(bgsFeedbackText('invalid', false), 'bgs: usage: /bgs [on|off|status] (currently off)');
});

test('buildBgsFeedbackSequence emits the full ordered local-command lifecycle', () => {
  const now = Date.parse('2026-12-29T00:00:00.000Z');
  let counter = 0;
  const uuid = () => `u-${++counter}`;
  const message = { role: 'user', content: [{ type: 'text', text: '/bgs off' }] };
  const frames = buildBgsFeedbackSequence({
    clientUuid: 'client-1',
    sessionId: 'sess-1',
    kind: 'off',
    args: 'off',
    visible: false,
    message,
    now,
    uuid,
  });
  assert.equal(frames.length, 6);
  assert.deepEqual(frames.map((frame) => [frame.type, frame.state ?? null]), [
    ['command_lifecycle', 'queued'],
    ['command_lifecycle', 'started'],
    ['user', null],
    ['assistant', null],
    ['result', null],
    ['command_lifecycle', 'completed'],
  ]);

  const iso = new Date(now).toISOString();
  const [queued, started, user, assistant, result, completed] = frames;
  for (const frame of frames) {
    assert.equal(frame.session_id, 'sess-1');
  }
  for (const lifecycle of [queued, started, completed]) {
    assert.equal(lifecycle.command_uuid, 'client-1');
    assert.equal(lifecycle.written_at, iso);
    assert.equal(typeof lifecycle.uuid, 'string');
    assert.ok(lifecycle.uuid.length > 0);
  }
  assert.notEqual(queued.uuid, started.uuid);
  assert.notEqual(started.uuid, completed.uuid);

  assert.deepEqual(user, {
    type: 'user',
    message,
    session_id: 'sess-1',
    parent_tool_use_id: null,
    uuid: 'client-1',
    timestamp: iso,
    isReplay: true,
  });

  assert.equal(assistant.parent_tool_use_id, null);
  assert.equal(assistant.message.model, '<synthetic>');
  assert.equal(assistant.message.type, 'message');
  assert.equal(assistant.message.role, 'assistant');
  assert.equal(assistant.message.stop_reason, 'end_turn');
  assert.equal(assistant.message.stop_sequence, null);
  assert.deepEqual(assistant.message.usage, { input_tokens: 0, output_tokens: 0 });
  assert.deepEqual(assistant.message.content, [{ type: 'text', text: 'bgs: off — hidden from the web UI' }]);
  assert.equal(assistant.local_command_source, '<local-command-stdout>bgs: off — hidden from the web UI</local-command-stdout>');
  assert.deepEqual(assistant.local_command_run, { command: 'bgs', args: 'off' });
  assert.equal(assistant.timestamp, iso);
  assert.equal(typeof assistant.message.id, 'string');
  assert.equal(typeof assistant.uuid, 'string');

  assert.equal(result.subtype, 'success');
  assert.equal(result.is_error, false);
  assert.equal(result.num_turns, 0);
  assert.equal(result.duration_ms, 0);
  assert.equal(result.duration_api_ms, 0);
  assert.equal(result.local_command, 'bgs');
  assert.equal(result.result, 'bgs: off — hidden from the web UI');
  assert.equal(result.user_message_uuid, 'client-1');
  assert.deepEqual(result.user_message_uuids, ['client-1']);
  assert.deepEqual(result.usage, { input_tokens: 0, output_tokens: 0 });
  assert.equal(typeof result.uuid, 'string');
});

test('buildBgsFeedbackSequence generates fallback uuid, message, and works with empty session id', () => {
  const now = Date.parse('2026-12-29T00:00:00.000Z');
  let counter = 0;
  const uuid = () => `gen-${++counter}`;
  const frames = buildBgsFeedbackSequence({
    clientUuid: undefined,
    sessionId: '',
    kind: 'invalid',
    args: 'foo bar',
    visible: true,
    now,
    uuid,
  });
  const cid = frames[0].command_uuid;
  assert.ok(typeof cid === 'string' && cid.length > 0);
  assert.equal(frames[5].command_uuid, cid);
  assert.equal(frames[2].uuid, cid);
  assert.notEqual(frames[3].uuid, cid);
  assert.equal(frames[4].user_message_uuid, cid);
  assert.deepEqual(frames[4].user_message_uuids, [cid]);
  assert.deepEqual(frames[2].message, {
    role: 'user',
    content: [{ type: 'text', text: '/bgs foo bar' }],
  });
  assert.equal(frames[4].result, 'bgs: usage: /bgs [on|off|status] (currently on)');
  assert.equal(frames[3].local_command_run.args, 'foo bar');
  for (const frame of frames) assert.equal(frame.session_id, '');

  const toggleFrames = buildBgsFeedbackSequence({
    clientUuid: undefined,
    sessionId: '',
    kind: 'toggle',
    args: '',
    visible: true,
    message: undefined,
    now,
  });
  assert.deepEqual(toggleFrames[2].message, { role: 'user', content: [{ type: 'text', text: '/bgs' }] });
  assert.ok(toggleFrames[0].command_uuid.length > 0);
});

test('buildCommandsChangedFrame builds a system commands_changed frame', () => {
  const now = Date.parse('2026-12-29T01:02:03.004Z');
  const commands = [{ name: 'bgs' }];
  const frame = buildCommandsChangedFrame({
    commands,
    sessionId: 's',
    now,
    uuid: () => 'fixed-uuid',
  });
  assert.deepEqual(frame, {
    type: 'system',
    subtype: 'commands_changed',
    commands,
    session_id: 's',
    uuid: 'fixed-uuid',
    written_at: new Date(now).toISOString(),
  });
});
