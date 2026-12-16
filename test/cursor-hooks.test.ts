import { afterEach, beforeEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildHooks } from '../src/hook-build';
import type { HookInput } from '../src/hooks';

let root: string;
let source: string;
let out: string;
let artifact: string;
let workspace: string;
let log: string;
const command = ['node', '${PLUGIN_ROOT}/context.mjs'];
const required = [{ command, requires: { context: true } }];
const config = { version: 2, hooks: {
  'session.start': required,
  'prompt.submit': required,
  'turn.stop': [{ command }],
} };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'plugnz-cursor-'));
  source = join(root, 'source');
  workspace = join(root, 'work space');
  out = join(root, "don't expand $HOME");
  artifact = join(out, 'cursor');
  log = join(workspace, 'event.log');
  mkdirSync(source);
  mkdirSync(workspace);
  writeFileSync(join(source, 'plugin.json'), JSON.stringify({ name: 'cursor-context', version: '1.0.0' }));
  writeFileSync(join(source, 'plugnz.hooks.json'), JSON.stringify(config));
  writeFileSync(join(source, 'context.mjs'), `
    import { appendFileSync, readFileSync } from 'node:fs';
    const input = JSON.parse(readFileSync(0, 'utf8'));
    appendFileSync('event.log', JSON.stringify(input) + '\\n');
    console.log(JSON.stringify(input.event === 'turn.stop' ? {} : { context: input.prompt ?? 'catalog' }));
  `);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function invoke(cmd: string, payload: unknown) {
  return spawnSync('/bin/sh', ['-c', cmd], {
    cwd: artifact, env: { PATH: process.env.PATH, HOME: root, CURSOR_PLUGIN_ROOT: artifact },
    encoding: 'utf8', input: JSON.stringify(payload),
  });
}

for (const registration of ['plugin', 'project']) {
  test('Cursor ' + registration + ' config maps only the three selected events and preserves workspace and input', () => {
    buildHooks(source, ['cursor'], out);
    expect(existsSync(join(artifact, '.cursor-plugin/plugin.json'))).toBe(true);
    const native = registration === 'plugin'
      ? readFileSync(join(artifact, 'hooks/hooks.json'), 'utf8')
      : spawnSync('node', [join(artifact, 'hooks/plugnz-cursor.mjs'), '--config'], { encoding: 'utf8' }).stdout;
    const { version, hooks } = JSON.parse(native);
    expect(version).toBe(1);
    expect(Object.keys(hooks).sort()).toEqual(['beforeSubmitPrompt', 'sessionStart', 'stop']);
    expect(hooks.beforeSubmitPrompt[0].timeout).toBe(11);
    if (registration === 'project') expect(native.includes('CURSOR_PLUGIN_ROOT')).toBe(false);
    const base = { workspace_roots: [workspace], conversation_id: 'main', user_email: 'private', transcript_path: 'private' };
    const prompt = '  你好\n$HOME "hello"  ';
    for (const [hook, payload, expected] of [
      ['sessionStart', {}, { additional_context: 'catalog' }],
      ['beforeSubmitPrompt', { prompt, session_id: 'child' }, { additional_context: prompt }],
      ['stop', { status: 'completed', loop_count: 0 }, {}],
      ['stop', { status: 'aborted', loop_count: 1 }, {}],
    ] as const) {
      const result = invoke(hooks[hook][0].command, { ...base, hook_event_name: hook, ...payload });
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual(expected);
    }
    const shared = { version: 1, harness: 'cursor', cwd: workspace, sessionId: 'main' };
    const events = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as HookInput);
    expect(events).toEqual([
      { ...shared, event: 'session.start' },
      { ...shared, sessionId: 'child', event: 'prompt.submit', prompt },
      { ...shared, event: 'turn.stop', reason: 'completed', stop: { active: false } },
      { ...shared, event: 'turn.stop', reason: 'aborted', stop: { active: true } },
    ]);
  });
}

test('Cursor rejects unregistered and malformed inputs before running any handler', () => {
  writeFileSync(join(source, 'plugnz.hooks.json'), JSON.stringify({ version: 2, hooks: { 'prompt.submit': required } }));
  buildHooks(source, ['cursor'], out);
  const { hooks } = JSON.parse(readFileSync(join(artifact, 'hooks/hooks.json'), 'utf8'));
  expect(Object.keys(hooks)).toEqual(['beforeSubmitPrompt']);
  for (const hook_event_name of ['sessionStart', 'constructor', 'beforeSubmitPrompt']) {
    const result = invoke(hooks.beforeSubmitPrompt[0].command, { hook_event_name, workspace_roots: [workspace] });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
  }
  expect(existsSync(log)).toBe(false);
});

test('Cursor refuses unsupported events and effects without publishing partial builds', () => {
  for (const [event, requires] of [
    ['tool.before', {}], ['tool.after', {}], ['prompt.submit', { deny: true }],
    ['turn.stop', { context: true, continue: true }],
  ] as const) {
    writeFileSync(join(source, 'plugnz.hooks.json'), JSON.stringify({ version: 2, hooks: { [event]: [{ command, requires }] } }));
    expect(() => buildHooks(source, ['pi', 'cursor'], out)).toThrow('unsupported');
    expect(existsSync(out)).toBe(false);
  }
});
