import type { HookAdapter } from '../hooks';

// Native return shapes: oh-my-pi 18.8.7, src/extensibility/shared-events.ts.
// Keep these translations here; the portable runtime owns command execution.
export const hookAdapter: HookAdapter = {
  id: 'omp',
  baselineVersion: '18.8.7',
  capabilities: {
    'session.start': { nativeEvent: 'session_start', context: true, continue: false, deny: false, delivery: 'user message before the next prompt' },
    'prompt.submit': { nativeEvent: 'before_agent_start / context', context: true, continue: false, deny: false, delivery: 'resolved user prompt or queued batch; request-local context on its first model request' },
    'tool.before': { nativeEvent: 'tool_call', context: true, continue: false, deny: false, delivery: 'native additional context after the tool batch' },
    'tool.after': { nativeEvent: 'tool_result', context: true, continue: false, deny: false, delivery: 'native additional context after the tool batch' },
    'turn.stop': { nativeEvent: 'session_stop', context: true, continue: true, deny: false, delivery: 'user message in one native session_stop continuation' },
  },
  emit(config) {
    return {
      'extension.mjs': `import { fileURLToPath } from 'node:url';
import { runHooks } from './hook-runtime.mjs';

const config = ${JSON.stringify(config)};
const pluginRoot = fileURLToPath(new URL('.', import.meta.url));

export default function (pi) {
  const input = (event, ctx, extra = {}) => ({
    version: 1, event, harness: 'omp', cwd: ctx.cwd,
    sessionId: ctx.sessionManager.getSessionId(), ...extra,
  });

  if (config.hooks['session.start']?.length) {
    pi.on('session_start', async (event, ctx) => {
      const result = await runHooks(config, input('session.start', ctx, {
        reason: event.reason,
      }), pluginRoot);
      if (result.context) {
        pi.sendMessage({
          customType: 'plugnz:session.start', content: result.context, display: false,
        }, { deliverAs: 'nextTurn', triggerTurn: false });
      }
    });
  }

  if (config.hooks['prompt.submit']?.length) {
    // OMP can repeat preparation when its system policy changes. Only the
    // accepted request may run the command. Print mode skips the input event.
    const pending = new WeakMap();
    pi.on('before_agent_start', ({ prompt, reason }, { sessionManager }) => {
      if (reason === 'revive') {
        pending.delete(sessionManager);
        return;
      }
      pending.set(sessionManager, { prompt, sessionId: sessionManager.getSessionId() });
    });
    pi.on('context', async ({ messages }, ctx) => {
      const { sessionManager } = ctx;
      const prepared = pending.get(sessionManager);
      if (!prepared) return;
      pending.delete(sessionManager);
      if (prepared.sessionId !== sessionManager.getSessionId()) return;

      // Match the prepared text against delivered user messages. OMP joins
      // queued submissions with two newlines and appends @file data separately.
      let prompt;
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (m.role === 'fileMention') continue;
        if (m.role === 'custom' && (m.attribution !== 'user' || m.display === false)) continue;
        if ((m.role !== 'user' && m.role !== 'custom') || m.attribution === 'agent' || m.synthetic) break;
        const text = typeof m.content === 'string' ? m.content
          : m.content.filter(p => p.type === 'text').map(p => p.text).join('');
        prompt = prompt === undefined ? text : text + '\\n\\n' + prompt;
        if (prompt.length >= prepared.prompt.length) break;
      }
      if (prompt !== prepared.prompt) return;
      const result = await runHooks(config, input('prompt.submit', ctx, { prompt }), pluginRoot);
      if (result.deny !== undefined) throw new Error('OMP prompt.submit does not support deny');
      if (result.context && prepared.sessionId === sessionManager.getSessionId()) {
        return { messages: [...messages, {
          role: 'custom', customType: 'plugnz:prompt.submit', content: result.context,
          display: false, attribution: 'agent', timestamp: Date.now(),
        }] };
      }
    });
  }

  if (config.hooks['tool.before']?.length) {
    pi.on('tool_call', async (event, ctx) => {
      const result = await runHooks(config, input('tool.before', ctx, {
        tool: { name: event.toolName, id: event.toolCallId, input: event.input },
      }), pluginRoot);
      if (result.context) return { additionalContext: result.context };
    });
  }

  if (config.hooks['tool.after']?.length) {
    pi.on('tool_result', async (event, ctx) => {
      const result = await runHooks(config, input('tool.after', ctx, {
        tool: {
          name: event.toolName, id: event.toolCallId, input: event.input,
          output: { content: event.content, details: event.details },
          isError: event.isError,
        },
      }), pluginRoot);
      if (result.context) return { additionalContext: result.context };
    });
  }

  if (config.hooks['turn.stop']?.length) {
    pi.on('session_stop', async (event, ctx) => {
      const result = await runHooks(config, input('turn.stop', ctx, {
        stop: { active: event.stop_hook_active === true },
      }), pluginRoot);
      if (result.continue && result.context) {
        return { continue: true, additionalContext: result.context };
      }
    });
  }
}
`,
    };
  },
};
