import { DEFAULT_HOOK_TIMEOUT_MS, type HookAdapter, type HookConfig, type HookEvent } from '../hooks';

export const ANTIGRAVITY_HOOK_BASELINE_VERSION = '1.1.10';

const NATIVE_EVENT_MAP: Record<HookEvent, 'SessionStart' | 'PreInvocation' | 'PreToolUse' | 'PostToolUse' | 'Stop'> = {
  'session.start': 'SessionStart',
  'prompt.submit': 'PreInvocation',
  'tool.before': 'PreToolUse',
  'tool.after': 'PostToolUse',
  'turn.stop': 'Stop',
};

function toolMatcher(handlers: NonNullable<HookConfig['hooks']['tool.before']>): string {
  if (handlers.some((handler) => handler.tools === undefined)) return '*';
  const names = [...new Set(handlers.flatMap((handler) => handler.tools ?? []))].sort();
  if (names.length === 0) return '(?!)';
  if (names.every((name) => /^[A-Za-z0-9_\s-]+$/u.test(name))) return names.join('|');
  return `^(?:${names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|')})$`;
}

/**
 * Antigravity 2.0 native `hooks.json` adapter:
 * - Lives at `<plugin-root>/hooks.json` with named hook map `{ plugnz: { ... } }`
 * - Uses strict camelCase protojson inputs & outputs
 * - Gates `PreInvocation` on `invocationNum === 0` so `prompt.submit` fires once per turn
 */
export const hookAdapter: HookAdapter = {
  id: 'antigravity',
  baselineVersion: ANTIGRAVITY_HOOK_BASELINE_VERSION,
  capabilities: {
    'session.start': {
      nativeEvent: 'SessionStart',
      context: true,
      continue: false,
      deny: false,
      delivery: 'injected systemMessage step at session start',
    },
    'prompt.submit': {
      nativeEvent: 'PreInvocation',
      context: true,
      continue: false,
      deny: true,
      delivery: 'systemMessage or terminating errorMessage before invocation 0',
    },
    'tool.before': {
      nativeEvent: 'PreToolUse',
      context: false,
      continue: false,
      deny: true,
      delivery: 'PreToolUse allow/deny decision only',
    },
    'tool.after': {
      nativeEvent: 'PostToolUse',
      context: false,
      continue: false,
      deny: false,
      delivery: 'observational PostToolUse notification only',
    },
    'turn.stop': {
      nativeEvent: 'Stop',
      context: true,
      continue: true,
      deny: false,
      delivery: 'Stop continue decision with reason',
    },
  },
  emit(config: HookConfig): Record<string, string> {
    const wrapperPath = 'hooks/plugnz-antigravity.mjs';
    const command = `node ./${wrapperPath}`;
    const spec: Record<string, unknown> = {};
    const eventMap: Record<string, HookEvent> = {};

    for (const [event, handlers] of Object.entries(config.hooks)) {
      if (!handlers?.length) continue;
      const hookEvent = event as HookEvent;
      const nativeEvent = NATIVE_EVENT_MAP[hookEvent];
      eventMap[nativeEvent] = hookEvent;
      const timeout = Math.ceil((handlers.reduce((sum, handler) => sum + (handler.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS), 0) + 1_000) / 1_000);
      const handlerSpec = { type: 'command', command, timeout };
      if (hookEvent === 'tool.before' || hookEvent === 'tool.after') {
        spec[nativeEvent] = [{ matcher: toolMatcher(handlers), hooks: [handlerSpec] }];
      } else {
        spec[nativeEvent] = [handlerSpec];
      }
    }

    const wrapper = `import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { runHooks } from '../hook-runtime.mjs';

const config = ${JSON.stringify(config)};
const events = ${JSON.stringify(eventMap)};
const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

try {
  let raw = '';
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (Buffer.byteLength(raw) > 1048576) throw new Error('Native hook input exceeds 1 MiB');
  }
  const native = raw.trim() === '' ? {} : JSON.parse(raw);
  const nativeEvent = native.hookEventName;
  const event = events[nativeEvent];
  if (!event) throw new Error('Unsupported native hook event: ' + nativeEvent);

  if (event === 'prompt.submit' && native.invocationNum !== undefined && native.invocationNum !== 0) {
    process.stdout.write('{}\\n');
    process.exit(0);
  }

  const isTool = event === 'tool.before' || event === 'tool.after';
  const toolCall = isObject(native.toolCall) ? native.toolCall : {};
  const input = {
    version: 1,
    event,
    harness: 'antigravity',
    cwd: typeof native.cwd === 'string' && native.cwd ? native.cwd : process.cwd(),
    ...(typeof native.conversationId === 'string' && native.conversationId ? { sessionId: native.conversationId } : {}),
    ...(event === 'prompt.submit' ? { prompt: typeof native.lastUserInput === 'string' ? native.lastUserInput : '' } : {}),
    ...(isTool ? {
      tool: {
        name: typeof toolCall.name === 'string' ? toolCall.name : '',
        ...(typeof toolCall.id === 'string' && toolCall.id ? { id: toolCall.id } : {}),
        input: toolCall.args ?? {},
        ...(event === 'tool.after' ? {
          ...(typeof native.error === 'string' && native.error.length > 0 ? { output: native.error, isError: true } : { isError: false }),
        } : {}),
      },
    } : {}),
    ...(event === 'turn.stop' ? { stop: { active: native.continuationActive === true } } : {}),
  };

  const result = await runHooks(config, input, pluginRoot);
  let output = {};
  switch (event) {
    case 'session.start': {
      if (result.deny !== undefined) throw new Error('antigravity session.start does not support deny');
      if (result.continue === true) throw new Error('antigravity session.start does not support continue');
      if (result.context !== undefined) {
        output = { injectSteps: [{ systemMessage: { systemMessage: result.context } }] };
      }
      break;
    }
    case 'prompt.submit': {
      if (result.continue === true) throw new Error('antigravity prompt.submit does not support continue');
      if (result.deny !== undefined) {
        output = {
          injectSteps: [{ errorMessage: { userMessage: result.deny } }],
          terminationBehavior: 'terminate',
        };
      } else if (result.context !== undefined) {
        output = { injectSteps: [{ systemMessage: { systemMessage: result.context } }] };
      }
      break;
    }
    case 'tool.before': {
      if (result.context !== undefined) throw new Error('antigravity tool.before does not support context');
      if (result.continue === true) throw new Error('antigravity tool.before does not support continue');
      output = result.deny !== undefined
        ? { decision: 'deny', reason: result.deny }
        : { decision: 'allow' };
      break;
    }
    case 'tool.after': {
      if (result.context !== undefined) throw new Error('antigravity tool.after does not support context');
      if (result.deny !== undefined) throw new Error('antigravity tool.after does not support deny');
      if (result.continue === true) throw new Error('antigravity tool.after does not support continue');
      output = {};
      break;
    }
    case 'turn.stop': {
      if (result.deny !== undefined) throw new Error('antigravity turn.stop does not support deny');
      if (result.continue === true) {
        output = {
          decision: 'continue',
          ...(result.context !== undefined ? { reason: result.context } : {}),
        };
      } else if (result.context !== undefined) {
        throw new Error('antigravity turn.stop context requires continue');
      } else {
        output = { decision: 'allow' };
      }
      break;
    }
  }
  process.stdout.write(JSON.stringify(output) + '\\n');
} catch (error) {
  process.stderr.write('plugnz hook: ' + (error instanceof Error ? error.message : String(error)) + '\\n');
  process.exitCode = 1;
}
`;

    return {
      'hooks.json': `${JSON.stringify({ plugnz: spec }, null, 2)}\n`,
      [wrapperPath]: wrapper,
    };
  },
};
