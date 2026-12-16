import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildHooks } from '../src/hook-build';
import type { HookInput } from '../src/hooks';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

async function fixture(version: 1 | 2) {
  const root = mkdtempSync(join(tmpdir(), 'plugnz-opencode-prompt-'));
  roots.push(root);
  const source = join(root, 'plugin');
  mkdirSync(source);
  const log = join(root, 'events.jsonl');
  const command = [process.execPath, '${PLUGIN_ROOT}/context.mjs'];
  const handler = { command, ...(version === 2 ? { requires: { context: true } } : {}) };
  writeFileSync(join(source, 'plugnz.hooks.json'), JSON.stringify({ version, hooks: {
    'session.start': [handler], 'prompt.submit': [handler], 'turn.stop': [{ command }],
  } }));
  writeFileSync(join(source, 'context.mjs'), `
    import { appendFileSync } from 'node:fs';
    let raw = ''; for await (const chunk of process.stdin) raw += chunk;
    const input = JSON.parse(raw);
    appendFileSync(${JSON.stringify(log)}, raw);
    if (input.event === 'session.start') console.log(JSON.stringify({ context: 'catalog' }));
    if (input.event === 'prompt.submit') console.log(JSON.stringify({ context: 'hint:' + input.prompt }));
  `);
  const target = buildHooks(source, ['opencode'], join(root, 'built')).targets[0]!;
  const plugin = await import(join(target.path, 'plugin.mjs'));
  const hooks = await plugin.default({ directory: root });
  return {
    hooks,
    events: () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as HookInput),
    submit: (sessionID: string, id: string, parts: object[]) =>
      hooks['chat.message']({ sessionID }, { message: { role: 'user', sessionID, id }, parts }),
    transform: async (sessionID: string, id: string) => {
      const original = Object.freeze({ info: { role: 'user', sessionID, id }, parts: Object.freeze([{ type: 'text', text: 'input' }]) });
      const messages = [original];
      await hooks['experimental.chat.messages.transform']({}, { messages });
      // The title generator shares this array and reads through the first real user entry.
      expect(messages[0]).toBe(original);
      return messages.flatMap(message => message.parts.map(part => part.text));
    },
  };
}

for (const version of [1, 2] as const) {
  test('v' + version + ' OpenCode adds a transient hint for each submitted user message exactly once', async () => {
    const { hooks, submit, transform, events } = await fixture(version);
    const parts = [{ type: 'text', text: ' first\n' }, { type: 'file', url: 'file:///example' },
      { type: 'text', synthetic: true, text: 'file contents' }, { type: 'text', ignored: true, text: 'ignored' },
      { type: 'text', text: '后续 ' }];
    const snapshot = parts.map(part => ({ ...part }));
    await submit('a', 'one', parts);
    expect(parts).toEqual(snapshot);
    const system = { system: ['original'] };
    await hooks['experimental.chat.system.transform']({ sessionID: 'a' }, system);
    expect(system.system).toEqual(['original', 'catalog']);
    expect(await transform('b', 'one')).toEqual(['input']);
    expect(await transform('a', 'other')).toEqual(['input']);
    expect(await transform('a', 'one')).toEqual(['input', 'hint: first\n\n后续 ']);
    expect(await transform('a', 'one')).toEqual(['input']);
    await submit('a', 'two', [{ type: 'text', text: 'again' }]);
    expect(await transform('a', 'two')).toEqual(['input', 'hint:again']);
    expect(events().map(input => [input.event, input.prompt])).toEqual([
      ['session.start', undefined], ['prompt.submit', ' first\n\n后续 '], ['prompt.submit', 'again'],
    ]);
  });
}

test('OpenCode ignores generated text and attachments and discards undelivered hints at idle or deletion', async () => {
  const { hooks, submit, transform, events } = await fixture(2);
  await submit('a', 'files', [{ type: 'file' }, { type: 'text', text: 'read result', synthetic: true }]);
  await Promise.all(['a', 'b', 'c'].map(s => submit(s, 'id', [{ type: 'text', text: s }])));
  await hooks.event({ event: { type: 'session.deleted', properties: { info: { id: 'a' } } } });
  await hooks.event({ event: { type: 'session.idle', properties: { sessionID: 'b' } } });
  expect(await transform('a', 'id')).toEqual(['input']);
  expect(await transform('b', 'id')).toEqual(['input']);
  expect(await transform('c', 'id')).toEqual(['input', 'hint:c']);
  expect(events().filter(event => event.event === 'prompt.submit').map(e => e.prompt).sort()).toEqual(['a', 'b', 'c']);
});

test('OpenCode keeps a queued prompt when the previous turn goes idle during submission', async () => {
  const { hooks, submit, transform } = await fixture(2);
  await submit('a', 'one', [{ type: 'text', text: 'first' }]);
  expect(await transform('a', 'one')).toEqual(['input', 'hint:first']);
  const queued = submit('a', 'two', [{ type: 'text', text: 'second' }]);
  await hooks.event({ event: { type: 'session.idle', properties: { sessionID: 'a' } } });
  await queued;
  expect(await transform('a', 'two')).toEqual(['input', 'hint:second']);
  const removed = submit('a', 'three', [{ type: 'text', text: 'third' }]);
  await hooks.event({ event: { type: 'session.deleted', properties: { info: { id: 'a' } } } });
  await removed;
  expect(await transform('a', 'three')).toEqual(['input']);
});

test('OpenCode keeps a prepared second prompt across the first turn’s late idle event', async () => {
  const { hooks, submit, transform, events } = await fixture(2);
  const idle = () => hooks.event({ event: { type: 'session.idle', properties: { sessionID: 'a' } } });
  await submit('a', 'one', [{ type: 'text', text: 'first' }]);
  expect(await transform('a', 'one')).toEqual(['input', 'hint:first']);
  await submit('a', 'two', [{ type: 'text', text: 'queued' }]);
  await idle();
  await idle();
  await hooks.event({ event: { type: 'session.status', properties: { sessionID: 'a', status: { type: 'busy' } } } });
  expect(await transform('a', 'two')).toEqual(['input', 'hint:queued']);
  await idle();
  expect(events().filter(entry => entry.event === 'turn.stop')).toHaveLength(2);
});

test('OpenCode compaction cannot serialize or consume the next prompt hint', async () => {
  const { hooks, submit, transform } = await fixture(2);
  await submit('a', 'one', [{ type: 'text', text: 'first' }]);
  await submit('b', 'one', [{ type: 'text', text: 'other' }]);
  await hooks['experimental.session.compacting']({ sessionID: 'a' }, { context: [] });
  expect(await transform('b', 'one')).toEqual(['input', 'hint:other']);
  expect(await transform('a', 'one')).toEqual(['input']);
  expect(await transform('a', 'one')).toEqual(['input', 'hint:first']);
});
