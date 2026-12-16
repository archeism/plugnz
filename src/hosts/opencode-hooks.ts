import type { HookAdapter } from '../hooks';

/**
 * OpenCode 1.19.0 plugin API and consumers:
 * https://github.com/anomalyco/opencode/blob/733b2c627e5aec39cb33cc22373bdce33053ef2c/packages/plugin/src/index.ts
 * https://github.com/anomalyco/opencode/blob/733b2c627e5aec39cb33cc22373bdce33053ef2c/packages/opencode/src/session/prompt.ts#L193-L226
 * https://github.com/anomalyco/opencode/blob/733b2c627e5aec39cb33cc22373bdce33053ef2c/packages/opencode/src/session/prompt.ts#L999-L1009
 * https://github.com/anomalyco/opencode/blob/733b2c627e5aec39cb33cc22373bdce33053ef2c/packages/opencode/src/session/prompt.ts#L1255-L1263
 * https://github.com/anomalyco/opencode/blob/733b2c627e5aec39cb33cc22373bdce33053ef2c/packages/opencode/src/session/tools.ts
 * session.idle is an asynchronous notification, not an awaited stop gate.
 */
export const hookAdapter: HookAdapter = {
  id: 'opencode',
  baselineVersion: '1.19.0',
  capabilities: {
    'session.start': { nativeEvent: 'experimental.chat.system.transform', context: true, continue: false, deny: false, delivery: 'Awaited before the first model request; cached per session in the plugin instance and included in its system context.' },
    'prompt.submit': { nativeEvent: 'chat.message', context: true, continue: false, deny: false, delivery: 'Visible text parts joined with LF. experimental.chat.messages.transform adds context to the next request containing that message.' },
    'turn.stop': { nativeEvent: 'session.idle', context: false, continue: false, deny: false, delivery: 'session.idle notification: checks only. Feedback and continuation are unsupported.' },
    'tool.before': { nativeEvent: 'tool.execute.before', context: true, continue: false, deny: false, delivery: 'Handler runs before execution; context reaches the next model request with the tool result, or through system context when execution fails.' },
    'tool.after': { nativeEvent: 'tool.execute.after', context: true, continue: false, deny: false, delivery: 'Append context to successful native or MCP tool results; preserve existing content and metadata.' },
  },
  emit(config) {
    return {
      'plugin.mjs': `import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runHooks } from './hook-runtime.mjs';

const config = ${JSON.stringify(config)};
const pluginRoot = dirname(fileURLToPath(import.meta.url));

export default async function plugnzHooks({ directory }) {
  const starts = new Map();
  const prompts = new Map();
  const before = new Map();
  // Track whether the activity going idle already prepared a main model request.
  const active = new Map();
  const compacting = new Set();
  const begin = (sessionId) => {
    if (!active.has(sessionId)) active.set(sessionId, false);
  };

  const input = (event, sessionId, extra = {}) => ({
    version: 1, event, harness: 'opencode', sessionId, cwd: directory, ...extra,
  });
  const report = (error) => {
    console.error('[plugnz hooks: opencode] ' + (error instanceof Error ? error.message : String(error)));
  };
  const startup = (sessionId) => {
    if (!starts.has(sessionId)) {
      const pending = runHooks(config, input('session.start', sessionId, { reason: 'first-model-request' }), pluginRoot);
      starts.set(sessionId, pending);
      pending.catch(() => { if (starts.get(sessionId) === pending) starts.delete(sessionId); });
    }
    return starts.get(sessionId);
  };
  const pendingFor = (store, sessionId) => {
    if (!store.has(sessionId)) store.set(sessionId, new Map());
    return store.get(sessionId);
  };

  return {
    'chat.message': async ({ sessionID }, output) => {
      begin(sessionID);
      if (!config.hooks['prompt.submit']?.length) return;
      const { message, parts } = output;
      // OpenCode has already resolved attachments into synthetic text parts.
      const visible = parts.filter(part => part.type === 'text' && !part.synthetic && !part.ignored);
      if (!visible.length) return;
      const start = startup(sessionID);
      await start;
      const prompt = visible.map(part => part.text).join('\\n');
      const result = await runHooks(config, input('prompt.submit', sessionID, { prompt }), pluginRoot);
      if (result.deny !== undefined) throw new Error('OpenCode prompt.submit does not support deny');
      // The preceding turn can go idle while chat.message is still running.
      // Publish only after the handler returns and only for this live session.
      if (result.context && starts.get(sessionID) === start) pendingFor(prompts, sessionID).set(message.id, result.context);
    },
    'experimental.session.compacting': async ({ sessionID }) => {
      // OpenCode also runs the messages transform on the transcript it summarizes.
      if (prompts.has(sessionID)) compacting.add(sessionID);
    },
    'experimental.chat.messages.transform': async (_, { messages }) => {
      if (!config.hooks['prompt.submit']?.length) return;
      const sessionId = messages.at(-1)?.info?.sessionID;
      if (compacting.delete(sessionId)) return;
      if (active.has(sessionId)) active.set(sessionId, true);
      // chat.message is persisted. The title generator shares this array through
      // the first real user entry. Keep hints in separate, subsequent synthetic
      // messages, and insert backwards to preserve the order of queued prompts.
      for (let index = messages.length - 1; index >= 0 && prompts.size; index--) {
        const { info } = messages[index];
        const { sessionID, id, role } = info;
        if (role !== 'user') continue;
        const pending = prompts.get(sessionID);
        const context = pending?.get(id);
        if (!context) continue;
        pending.delete(id);
        if (!pending.size) prompts.delete(sessionID);
        const messageID = 'msg_' + crypto.randomUUID();
        const hint = { id: 'prt_' + crypto.randomUUID(), sessionID, messageID, type: 'text', synthetic: true, text: context };
        messages.splice(index + 1, 0, { info: { ...info, id: messageID }, parts: [hint] });
      }
    },
    'experimental.chat.system.transform': async ({ sessionID }, output) => {
      // Auxiliary model requests without a session do not start a conversation.
      if (!sessionID) return;
      // An empty compaction history has no message from which to get the ID.
      compacting.delete(sessionID);
      const result = await startup(sessionID);
      if (result.context) output.system.push(result.context);
      // Failed tools may have no after callback. Deliver their pre-tool context
      // at the next request instead of attaching it to another tool call.
      const pending = before.get(sessionID);
      if (pending?.size) {
        for (const context of pending.values()) output.system.push(context);
        pending.clear();
      }
    },
    'tool.execute.before': async ({ tool, sessionID, callID }, output) => {
      const result = await runHooks(config, input('tool.before', sessionID, {
        tool: { name: tool, id: callID, input: output.args },
      }), pluginRoot);
      if (result.context) pendingFor(before, sessionID).set(callID, result.context);
    },
    'tool.execute.after': async ({ tool, sessionID, callID, args }, output) => {
      const result = await runHooks(config, input('tool.after', sessionID, {
        tool: {
          name: tool, id: callID, input: args,
          output: typeof output.output === 'string' ? output.output : output.content,
          ...(typeof output.isError === 'boolean' ? { isError: output.isError } : {}),
        },
      }), pluginRoot);
      const pending = before.get(sessionID);
      const context = [pending?.get(callID), result.context].filter(Boolean).join('\\n\\n');
      if (!context) return;
      // Built-in tools and the MCP path pass different native result shapes.
      if (typeof output.output === 'string') output.output += '\\n\\n' + context;
      else if (Array.isArray(output.content)) output.content = [...output.content, { type: 'text', text: context }];
      else throw new Error('plugnz hooks: unsupported OpenCode tool result shape; context was not delivered');
      pending?.delete(callID);
    },
    event: async ({ event }) => {
      const sessionId = event.properties?.sessionID ?? event.properties?.info?.id;
      if (!sessionId) return;
      if (event.type === 'session.deleted') {
        prompts.delete(sessionId);
        compacting.delete(sessionId);
        starts.delete(sessionId);
        before.delete(sessionId);
        active.delete(sessionId);
        return;
      }
      if (event.type === 'session.status' && event.properties.status?.type === 'busy') begin(sessionId);
      if (event.type !== 'session.idle' || !active.has(sessionId)) return;
      // A new chat.message may already be queued behind the turn going idle.
      // Its hint survives until the matching request, without reviving abandoned turns.
      if (!active.get(sessionId)) prompts.delete(sessionId);
      active.delete(sessionId);
      compacting.delete(sessionId);
      try {
        const result = await runHooks(config, input('turn.stop', sessionId, { stop: { active: false } }), pluginRoot);
        if (result.context || result.continue) {
          throw new Error('OpenCode session.idle cannot deliver stop feedback or continue a turn; return {} from this check');
        }
      } catch (error) {
        // The native event dispatcher does not await this callback.
        // Catch explicitly to report failures without an unhandled rejection.
        report(error);
      }
    },
  };
}
`,
    };
  },
};
