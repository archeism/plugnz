import { DEFAULT_HOOK_TIMEOUT_MS, type HookAdapter, type HookEvent } from '../hooks';
import { prepareCommandHookManifest } from './command-hook-manifest';

const wrapperPath = 'hooks/plugnz-cursor.mjs';
const direct = 'Interactive CLI with project or user registration. Plugin-only and --print skip this event.';

/** Cursor Agent gates prompt and stop on direct registration even when it loads the plugin. */
export const hookAdapter: HookAdapter = {
  id: 'cursor',
  baselineVersion: '2026.12.15-99da7c2',
  capabilities: {
    'session.start': {
      nativeEvent: 'sessionStart', context: true, continue: false, deny: false,
      delivery: 'additional_context on a fresh conversation. Cursor CLI skips startup on --print --resume.',
    },
    'prompt.submit': {
      nativeEvent: 'beforeSubmitPrompt', context: true, continue: false, deny: false,
      delivery: direct + ' additional_context before the model request.',
    },
    'turn.stop': {
      nativeEvent: 'stop', context: false, continue: false, deny: false,
      delivery: direct + ' Notification only.',
    },
  },
  prepare(root) {
    prepareCommandHookManifest(root, '.cursor-plugin/plugin.json', false);
  },
  emit(config) {
    const native: Record<string, { command: string; timeout: number }[]> = {};
    const events: Record<string, HookEvent> = {};
    for (const [name, handlers] of Object.entries(config.hooks)) {
      if (!handlers?.length) continue;
      const event = name as HookEvent;
      const step = this.capabilities[event]?.nativeEvent;
      if (!step) throw new Error('Unsupported Cursor hook event: ' + event);
      events[step] = event;
      const budget = handlers.reduce((sum, h) => sum + (h.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS), 0);
      native[step] = [{ command: `node "$CURSOR_PLUGIN_ROOT/${wrapperPath}"`, timeout: 1 + Math.ceil(budget / 1000) }];
    }
    const wrapper = `import { fileURLToPath } from 'node:url';
import { dirname, isAbsolute, resolve } from 'node:path';
import { runHooks } from '../hook-runtime.mjs';

const config = ${JSON.stringify(config)};
const events = new Map(Object.entries(${JSON.stringify(events)}));
const file = fileURLToPath(import.meta.url);
const root = resolve(dirname(file), '..');

// Render paths after relocation. Never install a second copy into the user's config.
function registration() {
  const quote = value => "'" + value.replaceAll("'", "'\\\\''") + "'";
  const hooks = ${JSON.stringify(native)};
  for (const [handler] of Object.values(hooks)) handler.command = quote(process.execPath) + ' ' + quote(file);
  return { version: 1, hooks };
}

async function invoke() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (Buffer.byteLength(raw) > 1048576) throw new Error('Native hook input exceeds 1 MiB');
  }
  const input = JSON.parse(raw);
  const event = events.get(input.hook_event_name);
  if (!event) throw new Error('Unregistered Cursor hook event');
  // Plugin commands start in the plugin directory, not the workspace.
  const cwd = input.cwd ?? input.workspace_roots?.[0];
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw new Error('Missing Cursor workspace');
  const result = await runHooks(config, {
    version: 1, event, harness: 'cursor', cwd, sessionId: input.session_id ?? input.conversation_id,
    ...(event === 'prompt.submit' ? { prompt: input.prompt } : {}),
    ...(event === 'turn.stop' ? { reason: input.status, stop: { active: input.loop_count > 0 } } : {}),
  }, root);
  if (result.deny !== undefined || result.continue) throw new Error('Cursor hooks cannot deny or continue');
  return result.context ? { additional_context: result.context } : {};
}

try {
  const result = process.argv[2] === '--config' ? registration() : await invoke();
  process.stdout.write(JSON.stringify(result) + '\\n');
} catch (error) {
  process.stderr.write('plugnz hook: ' + (error instanceof Error ? error.message : String(error)) + '\\n');
  process.exitCode = 1;
}
`;
    return {
      'hooks/hooks.json': JSON.stringify({ version: 1, hooks: native }, null, 2) + '\n',
      [wrapperPath]: wrapper,
    };
  },
};
