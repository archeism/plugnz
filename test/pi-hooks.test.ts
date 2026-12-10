import { expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { HookConfig, HookInput } from '../src/hooks';
import { emitPiExtension, hookAdapter } from '../src/hosts/pi-hooks';

type Handler = (event: Record<string, unknown>, ctx: typeof context) => unknown | Promise<unknown>;
const context = { cwd: '/fixture/project', sessionManager: { getSessionId: () => 'session-pi' } };

for (const version of [1, 2] as const) {
test('v' + version + ' Pi generated callbacks deliver context, preserve result metadata, and continue once per prompt', async () => {
  const root = mkdtempSync(join(tmpdir(), 'plugnz-pi-hooks-'));
  const ctx = { ...context, cwd: root };
  try {
    const command = [process.execPath, '${PLUGIN_ROOT}/handler.mjs', '${PLUGIN_ROOT}/inputs.jsonl'];
    const config: HookConfig = { version, hooks: {
      'session.start': [{ command }],
      'tool.before': [{ command, tools: ['read'] }],
      'tool.after': [{ command, tools: ['read'] }],
      'turn.stop': [{ command }],
    } };
    if (version === 2) for (const [event, handlers] of Object.entries(config.hooks)) {
      for (const handler of handlers) handler.requires = event === 'turn.stop' ? { context: true, continue: true } : { context: true };
    }
    writeFileSync(join(root, 'handler.mjs'), `import { readFileSync, appendFileSync } from 'node:fs';
const input = JSON.parse(readFileSync(0, 'utf8'));
appendFileSync(process.argv[2], JSON.stringify(input) + '\\n');
const result = input.event === 'turn.stop'
  ? (input.stop.active ? {} : {context: 'STOP_CONTEXT', continue: true})
  : {context: input.event + '_CONTEXT'};
process.stdout.write(JSON.stringify(result));
`);
    writeFileSync(join(root, 'hook-runtime.mjs'),
      'export { runHooks } from ' + JSON.stringify(pathToFileURL(join(import.meta.dir, '../src/hooks.ts')).href) + ';\n');
    writeFileSync(join(root, 'extension.mjs'), hookAdapter.emit(config)['extension.mjs']!);
    const handlers = new Map<string, Handler>();
    const messages: { message: unknown; options: unknown }[] = [];
    const extension = await import(pathToFileURL(join(root, 'extension.mjs')).href);
    extension.default({
      on: (event: string, handler: Handler) => handlers.set(event, handler),
      sendMessage: (message: unknown, options: unknown) => messages.push({ message, options }),
    });
    await handlers.get('session_start')!({ reason: 'startup' }, ctx);
    expect(messages[0]).toEqual({
      message: { customType: 'plugnz:session.start', content: 'session.start_CONTEXT', display: false },
      options: { deliverAs: 'nextTurn', triggerTurn: false },
    });

    const input = Object.freeze({ path: 'readme.txt' });
    await handlers.get('tool_call')!({ toolName: 'write', toolCallId: 'skip', input }, ctx);
    expect(messages.length).toBe(1);
    await handlers.get('tool_call')!({ toolName: 'read', toolCallId: 'call-1', input }, ctx);
    expect(messages[1]).toEqual({
      message: { customType: 'plugnz:tool.before', content: 'tool.before_CONTEXT', display: false },
      options: { triggerTurn: false },
    });

    const content = Object.freeze([{ type: 'text', text: 'ORIGINAL' }, { type: 'image', data: 'image', mimeType: 'image/png' }]);
    const details = Object.freeze({ source: 'readme.txt' });
    const structuredContent = Object.freeze({ original: [1, 2] });
    const result = await handlers.get('tool_result')!({
      toolName: 'read', toolCallId: 'call-1', input, content, details, structuredContent, isError: true,
      usage: { input: 4, output: 2 },
    }, ctx) as { content: unknown[]; structuredContent: unknown; details?: unknown; isError?: unknown };
    expect(result.content).toEqual([...content, { type: 'text', text: 'tool.after_CONTEXT' }]);
    expect(result.structuredContent).toBe(structuredContent);
    expect(result.details).toBeUndefined();
    expect(result.isError).toBeUndefined();
    expect(content.length).toBe(2);

    const priorEntries = Object.freeze([{ type: 'custom', customType: 'other-extension', data: 'keep' }]);
    await handlers.get('before_agent_start')!({}, ctx);
    const stop = await handlers.get('agent_before_settle')!({ entries: priorEntries, continue: false }, ctx);
    expect(stop).toEqual({
      entries: [...priorEntries, { type: 'custom_message', customType: 'plugnz:turn.stop', content: 'STOP_CONTEXT', display: false }],
      continue: true,
    });
    expect(await handlers.get('agent_before_settle')!({ entries: priorEntries, continue: true }, ctx)).toBeUndefined();
    await handlers.get('before_agent_start')!({}, ctx);
    expect(await handlers.get('agent_before_settle')!({ entries: [], continue: false }, ctx)).toEqual({
      entries: [{ type: 'custom_message', customType: 'plugnz:turn.stop', content: 'STOP_CONTEXT', display: false }],
      continue: true,
    });

    const inputs = readFileSync(join(root, 'inputs.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as HookInput);
    expect(inputs.map(item => item.event)).toEqual(['session.start', 'tool.before', 'tool.after', 'turn.stop', 'turn.stop', 'turn.stop']);
    expect(inputs.every(item => item.harness === 'pi' && item.cwd === root && item.sessionId === 'session-pi')).toBe(true);
    expect(inputs[2]!.tool).toEqual({
      name: 'read', id: 'call-1', input,
      output: { content, details, structuredContent, usage: { input: 4, output: 2 } }, isError: true,
    });
    expect(inputs.slice(3).map(item => item.stop?.active)).toEqual([false, true, false]);
    expect(handlers.has('agent_end')).toBe(false);
    expect(handlers.has('agent_settled')).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

}

for (const version of [1, 2] as const) {
test('v' + version + ' Pi prompt.submit and tool.before support context, deny, UI notify, and extension-source filtering', async () => {
  const root = mkdtempSync(join(tmpdir(), 'plugnz-pi-prompt-deny-'));
  const notifications: Array<{ message: string; level: string }> = [];
  const uiCtx = {
    ...context,
    cwd: root,
    hasUI: true,
    ui: { notify: (message: string, level: string) => notifications.push({ message, level }) },
  };
  const headlessCtx = { ...context, cwd: root, hasUI: false };
  try {
    const command = [process.execPath, '${PLUGIN_ROOT}/handler.mjs', '${PLUGIN_ROOT}/inputs.jsonl'];
    const config: HookConfig = {
      version,
      hooks: {
        'prompt.submit': [{ command, ...(version === 2 ? { requires: { context: true, deny: true } } : {}) }],
        'tool.before': [{ command, ...(version === 2 ? { requires: { context: true, deny: true } } : {}) }],
      },
    };
    writeFileSync(join(root, 'handler.mjs'), `import { readFileSync, appendFileSync } from 'node:fs';
const input = JSON.parse(readFileSync(0, 'utf8'));
appendFileSync(process.argv[2], JSON.stringify(input) + '\\n');
if (input.event === 'prompt.submit') {
  if (input.prompt.includes('BLOCK')) process.stdout.write(JSON.stringify({ deny: 'prompt denied by policy' }));
  else if (input.prompt.includes('CONTEXT')) process.stdout.write(JSON.stringify({ context: 'PROMPT_CONTEXT:' + input.prompt }));
  else process.stdout.write(JSON.stringify({}));
} else if (input.event === 'tool.before') {
  if (input.tool.name === 'bash' && String(input.tool.input?.command ?? '').includes('rm -rf')) {
    process.stdout.write(JSON.stringify({ deny: 'dangerous bash blocked' }));
  } else {
    process.stdout.write(JSON.stringify({ context: 'TOOL_BEFORE_OK' }));
  }
}
`);
    writeFileSync(join(root, 'hook-runtime.mjs'),
      'export { runHooks } from ' + JSON.stringify(pathToFileURL(join(import.meta.dir, '../src/hooks.ts')).href) + ';\n');
    writeFileSync(join(root, 'extension.mjs'), hookAdapter.emit(config)['extension.mjs']!);

    const handlers = new Map<string, Handler>();
    const messages: { message: unknown; options: unknown }[] = [];
    const extension = await import(pathToFileURL(join(root, 'extension.mjs')).href);
    extension.default({
      on: (event: string, handler: Handler) => handlers.set(event, handler),
      sendMessage: (message: unknown, options: unknown) => messages.push({ message, options }),
    });

    // Extension-injected messages never invoke prompt.submit hooks.
    expect(await handlers.get('input')!({ text: 'BLOCK', source: 'extension' }, uiCtx)).toEqual({ action: 'continue' });
    expect(notifications).toHaveLength(0);

    // Idle human prompt returning context stashes for before_agent_start (ignoring custom turns).
    expect(await handlers.get('input')!({ text: 'CONTEXT please', source: 'interactive' }, uiCtx)).toEqual({ action: 'continue' });
    expect(await handlers.get('before_agent_start')!({ messageType: 'custom' }, uiCtx)).toBeUndefined();
    expect(await handlers.get('before_agent_start')!({ messageType: 'user', prompt: 'CONTEXT please' }, uiCtx)).toEqual({
      message: { customType: 'plugnz:prompt.submit', content: 'PROMPT_CONTEXT:CONTEXT please', display: false },
    });
    // Consumed once: subsequent turn gets nothing.
    expect(await handlers.get('before_agent_start')!({ messageType: 'user', prompt: 'plain' }, uiCtx)).toBeUndefined();

    // Streaming steer prompt delivers via pi.sendMessage with matching deliverAs.
    expect(await handlers.get('input')!({ text: 'CONTEXT steer', source: 'rpc', streamingBehavior: 'steer' }, uiCtx)).toEqual({ action: 'continue' });
    expect(messages[0]).toEqual({
      message: { customType: 'plugnz:prompt.submit', content: 'PROMPT_CONTEXT:CONTEXT steer', display: false },
      options: { deliverAs: 'steer', triggerTurn: false },
    });

    // Denied prompt notifies in UI mode and returns { action: 'handled' }; stale context is cleared.
    expect(await handlers.get('input')!({ text: 'CONTEXT stale', source: 'interactive' }, uiCtx)).toEqual({ action: 'continue' });
    expect(await handlers.get('input')!({ text: 'BLOCK now', source: 'interactive' }, uiCtx)).toEqual({ action: 'handled' });
    expect(notifications).toEqual([{ message: 'prompt denied by policy', level: 'error' }]);
    expect(await handlers.get('before_agent_start')!({ messageType: 'user', prompt: 'after' }, uiCtx)).toBeUndefined();

    // Denied prompt in headless mode skips notify cleanly and still returns { action: 'handled' }.
    expect(await handlers.get('input')!({ text: 'BLOCK headless', source: 'rpc' }, headlessCtx)).toEqual({ action: 'handled' });
    expect(notifications).toHaveLength(1);

    // tool.before deny returns { block: true, reason } and emits no context message.
    const msgCountBefore = messages.length;
    expect(await handlers.get('tool_call')!({ toolName: 'bash', toolCallId: 'c1', input: { command: 'rm -rf /' } }, uiCtx)).toEqual({
      block: true,
      reason: 'dangerous bash blocked',
    });
    expect(messages.length).toBe(msgCountBefore);

    // Allowed tool.before still delivers context.
    expect(await handlers.get('tool_call')!({ toolName: 'bash', toolCallId: 'c2', input: { command: 'ls' } }, uiCtx)).toBeUndefined();
    expect(messages[messages.length - 1]).toEqual({
      message: { customType: 'plugnz:tool.before', content: 'TOOL_BEFORE_OK', display: false },
      options: { triggerTurn: false },
    });

    const inputs = readFileSync(join(root, 'inputs.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as HookInput);
    expect(inputs.filter(item => item.event === 'prompt.submit').map(item => item.prompt)).toEqual([
      'CONTEXT please', 'CONTEXT steer', 'CONTEXT stale', 'BLOCK now', 'BLOCK headless',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
}

test('emitPiExtension registers stdio and HTTP MCP servers with PLUGIN_ROOT expansion and packaged binary resolution', async () => {
  const root = mkdtempSync(join(tmpdir(), 'plugnz-pi-mcp-emit-'));
  try {
    mkdirSync(join(root, 'node_modules', '.bin'), { recursive: true });
    mkdirSync(join(root, 'bin'), { recursive: true });
    const nmBin = join(root, 'node_modules', '.bin', 'omakase-mcp-client');
    const localBin = join(root, 'bin', 'helper-mcp');
    writeFileSync(nmBin, '#!/bin/sh\nexit 0\n');
    writeFileSync(localBin, '#!/bin/sh\nexit 0\n');
    chmodSync(nmBin, 0o755);
    chmodSync(localBin, 0o755);

    const code = emitPiExtension({
      mcpServers: {
        omakase: {
          command: 'omakase-mcp-client',
          args: ['--root', '${PLUGIN_ROOT}/session'],
          env: { DATA_DIR: '${PLUGIN_ROOT}/data', TOKEN: '${USER_TOKEN}' },
          cwd: '${PLUGIN_ROOT}',
          exposure: 'codemode',
        },
        helper: {
          command: 'helper-mcp',
        },
        rel: {
          command: './bin/helper-mcp',
        },
        docs: {
          type: 'streamable-http',
          url: 'https://example.com/mcp',
          headers: { Authorization: 'Bearer ${DOCS_TOKEN}' },
          oauth: { clientId: 'cid', scope: 'read' },
          timeout: 30,
          description: 'Remote docs',
          enabled: true,
          exposure: 'deferred',
          toolExposure: { search: 'direct' },
        },
      },
    });
    const extPath = join(root, 'extension.mjs');
    writeFileSync(extPath, code);
    const registered: Array<{ name: string; config: Record<string, unknown> }> = [];
    const mod = await import(pathToFileURL(extPath).href);
    mod.default({
      registerMcpServer: (name: string, config: Record<string, unknown>) => registered.push({ name, config }),
    });

    expect(registered.map(r => r.name)).toEqual(['omakase', 'helper', 'rel', 'docs']);
    const omakase = registered[0]!.config;
    expect(omakase['command']).toBe(nmBin);
    expect(omakase['args']).toEqual(['--root', `${root}/session`]);
    expect(omakase['cwd']).toBe(root);
    const env = omakase['env'] as Record<string, string>;
    expect(env['DATA_DIR']).toBe(`${root}/data`);
    expect(env['TOKEN']).toBe('${USER_TOKEN}');
    expect(env['PATH']!.startsWith(`${join(root, 'node_modules', '.bin')}${delimiter}${join(root, 'bin')}`)).toBe(true);

    expect(registered[1]!.config['command']).toBe(localBin);
    expect(registered[2]!.config['command']).toBe(localBin);
    expect(registered[3]!.config).toEqual({
      type: 'streamable-http',
      url: 'https://example.com/mcp',
      headers: { Authorization: 'Bearer ${DOCS_TOKEN}' },
      oauth: { clientId: 'cid', scope: 'read' },
      timeout: 30,
      description: 'Remote docs',
      enabled: true,
      exposure: 'deferred',
      toolExposure: { search: 'direct' },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
