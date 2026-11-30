import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildHooks } from '../src/hook-build';
import { inspectPlugin, runHooks } from '../src/inspect-plugin';
import type { HookRunOptions } from '../src/hook-api.mjs';
import { writeFiles } from './util';

declare class AbortController {
  readonly signal: NonNullable<HookRunOptions['signal']>;
  abort(): void;
}

test('one inspected package dispatches through the SDK and generated native commands', async () => {
  const root = mkdtempSync(join(tmpdir(), 'plugnz-sdk-'));
  const source = join(root, 'source');
  const command = ['node', '${PLUGIN_ROOT}/hooks/dispatch.mjs'];
  try {
    writeFiles(source, {
      'plugin.json': JSON.stringify({ name: 'dispatch', version: '1.0.0' }),
      'plugnz.hooks.json': JSON.stringify({ version: 2, hooks: {
        'prompt.submit': [
          { command, requires: { context: true, deny: true } },
          { command: ['node', '-e', "require('fs').appendFileSync('continued', '1')"] },
        ],
        'tool.before': [{ command, tools: ['write'], requires: { deny: true } }],
      } }),
      'hooks/dispatch.mjs': `import { appendFileSync } from 'node:fs';
        let raw=''; for await (const b of process.stdin) raw+=b;
        const e=JSON.parse(raw); appendFileSync('calls', e.event+'\\n');
        if (e.tool?.input?.fail) throw Error('check unavailable');
        console.log(JSON.stringify(e.event==='tool.before' || e.prompt==='hold' ? {deny:'held'} : {context:e.prompt}));`,
    });
    const { portableHooks, hooks, unsupported } = inspectPlugin(source);
    expect(hooks).toEqual(['plugnz.hooks.json']);
    expect(unsupported).toEqual([]);
    expect(existsSync(join(root, 'calls'))).toBe(false);
    const config = portableHooks!;
    const input = { version: 1, harness: 'app', cwd: root, event: 'tool.before', tool: { name: 'write' } };
    expect(await runHooks(config, input, source)).toEqual({ deny: 'held' });
    expect(await runHooks(config, { ...input, tool: { name: 'read' } }, source)).toEqual({});
    const out = join(root, 'native');
    buildHooks(source, ['codex', 'claude-code'], out);
    for (const host of ['codex', 'claude-code']) {
      const file = join(out, host, 'hooks', 'plugnz-' + host + '.mjs');
      const invoke = (envelope: Record<string, unknown>) => spawnSync('node', [file], {
        cwd: root, encoding: 'utf8', input: JSON.stringify({ cwd: root, ...envelope }),
      });
      const prompt = invoke({ hook_event_name: 'UserPromptSubmit', prompt: 'my prompt' });
      expect(prompt.status).toBe(0);
      expect(JSON.parse(prompt.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'my prompt' } });
      const before = readFileSync(join(root, 'continued'), 'utf8');
      const heldPrompt = invoke({ hook_event_name: 'UserPromptSubmit', prompt: 'hold' });
      expect(heldPrompt.status).toBe(0);
      expect(JSON.parse(heldPrompt.stdout)).toEqual({ decision: 'block', reason: 'held' });
      expect(readFileSync(join(root, 'continued'), 'utf8')).toBe(before);
      const denied = invoke({ hook_event_name: 'PreToolUse', tool_name: 'write' });
      expect(denied.status).toBe(0);
      expect(JSON.parse(denied.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'held' } });
      expect(invoke({ hook_event_name: 'PreToolUse', tool_name: 'write', tool_input: {fail:true} }).status).toBe(2);
    }
    expect(() => buildHooks(source, ['opencode'], join(root, 'unsupported'))).toThrow();
    expect(existsSync(join(root, 'unsupported'))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('cancelling a running SDK handler stops dispatch before the next handler', async () => {
  const root = mkdtempSync(join(tmpdir(), 'plugnz-cancel-'));
  const controller = new AbortController();
  try {
    const config = { version: 2, hooks: { 'tool.before': [
      { command: ['node', '-e', "require('fs').writeFileSync('started', '1'); setInterval(() => {}, 1000)"] },
      { command: ['node', '-e', "require('fs').writeFileSync('continued', '1')"] },
    ] } };
    const running = runHooks(config, { version: 1, event: 'tool.before', harness: 'sdk', cwd: root, tool: { name: 'read' } }, root, { signal: controller.signal });
    for (let attempts = 0; attempts < 200 && !existsSync(join(root, 'started')); attempts++) await new Promise<void>(resolve => setTimeout(resolve, 10));
    controller.abort();
    expect(await running.then(() => '', (error: Error) => error.message)).toContain('Hook dispatch cancelled');
    expect(existsSync(join(root, 'started'))).toBe(true);
    expect(existsSync(join(root, 'continued'))).toBe(false);
  } finally {
    controller.abort();
    rmSync(root, { recursive: true, force: true });
  }
});
