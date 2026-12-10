import type { HookAdapter, HookConfig } from '../hooks';
import type { PiMcpServerConfig } from './pi-mcp';

export interface PiExtensionOptions {
  hooks?: HookConfig;
  mcpServers?: Record<string, PiMcpServerConfig>;
}

/**
 * Emit the Pi 1.9.0 extension module combining portable hooks and/or
 * `pi.registerMcpServer(...)` declarations in one package entrypoint.
 */
export function emitPiExtension(options: PiExtensionOptions): string {
  const config = options.hooks;
  const mcpServers = options.mcpServers ?? {};
  const hasHooks = config !== undefined;
  const hasMcp = Object.keys(mcpServers).length > 0;
  const imports: string[] = [];
  if (hasMcp) imports.push("import { accessSync, constants, statSync } from 'node:fs';");
  imports.push(hasMcp ? "import { delimiter, dirname, join } from 'node:path';" : "import { dirname } from 'node:path';");
  imports.push("import { fileURLToPath } from 'node:url';");
  if (hasHooks) imports.push("import { runHooks } from './hook-runtime.mjs';");

  const sections: string[] = [
    imports.join('\n'),
    '',
    ...(hasHooks ? [`const config = ${JSON.stringify(config)};`] : []),
    ...(hasMcp ? [`const mcpServers = ${JSON.stringify(mcpServers)};`] : []),
    'const pluginRoot = dirname(fileURLToPath(import.meta.url));',
  ];

  if (hasMcp) {
    sections.push(`
function isExecutable(filePath) {
  try {
    if (!statSync(filePath).isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function escapePiConfigValue(value) {
  const escaped = value.replaceAll('$', '$$');
  return escaped.startsWith('!') ? '$' + escaped : escaped;
}

function expandPluginRoot(value) {
  return value.replaceAll('$' + '{PLUGIN_ROOT}', pluginRoot);
}

function expandEnvValue(value) {
  return value.replaceAll('$' + '{PLUGIN_ROOT}', escapePiConfigValue(pluginRoot));
}

function resolveMcpConfig(raw) {
  if ('url' in raw && typeof raw.url === 'string') return { ...raw };
  const next = { ...raw };
  let command = expandPluginRoot(raw.command);
  const packagedBinDirs = [join(pluginRoot, 'node_modules', '.bin'), join(pluginRoot, 'bin')]
    .filter((dir) => { try { return statSync(dir).isDirectory(); } catch { return false; } });
  if (command.startsWith('./')) {
    command = join(pluginRoot, command);
  } else if (!command.includes('/') && !command.includes('\\\\')) {
    for (const dir of packagedBinDirs) {
      const candidate = join(dir, command);
      if (isExecutable(candidate)) {
        command = candidate;
        break;
      }
    }
  }
  next.command = command;
  if (Array.isArray(raw.args)) next.args = raw.args.map(expandPluginRoot);
  if (typeof raw.cwd === 'string') next.cwd = expandPluginRoot(raw.cwd);
  const env = raw.env
    ? Object.fromEntries(Object.entries(raw.env).map(([k, v]) => [k, expandEnvValue(v)]))
    : undefined;
  if (packagedBinDirs.length > 0) {
    const merged = { ...(env ?? {}) };
    const prefix = packagedBinDirs.map(escapePiConfigValue).join(delimiter);
    if (typeof merged.PATH === 'string' && merged.PATH.length > 0) {
      merged.PATH = prefix + delimiter + merged.PATH;
    } else if (process.env.PATH) {
      merged.PATH = prefix + delimiter + escapePiConfigValue(process.env.PATH);
    } else {
      merged.PATH = prefix;
    }
    next.env = merged;
  } else if (env !== undefined) {
    next.env = env;
  }
  return next;
}`);
  }

  const body: string[] = [];
  if (hasMcp) {
    body.push(`  for (const [name, server] of Object.entries(mcpServers)) {
    pi.registerMcpServer(name, resolveMcpConfig(server));
  }`);
  }

  if (hasHooks) {
    body.push(`  let stopActive = false;
  let pendingPromptContext;
  const input = (event, ctx, extra = {}) => ({
    version: 1, event, harness: 'pi', cwd: ctx.cwd,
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
    pi.on('input', async (event, ctx) => {
      if (event.source === 'extension') return { action: 'continue' };
      pendingPromptContext = undefined;
      const result = await runHooks(config, input('prompt.submit', ctx, {
        prompt: event.text,
      }), pluginRoot);
      if (result.deny) {
        if (ctx.hasUI) ctx.ui?.notify?.(result.deny, 'error');
        return { action: 'handled' };
      }
      if (result.context) {
        if (event.streamingBehavior === 'steer' || event.streamingBehavior === 'followUp') {
          pi.sendMessage({
            customType: 'plugnz:prompt.submit', content: result.context, display: false,
          }, { deliverAs: event.streamingBehavior, triggerTurn: false });
        } else {
          pendingPromptContext = result.context;
        }
      }
      return { action: 'continue' };
    });
  }

  if (config.hooks['tool.before']?.length) {
    pi.on('tool_call', async (event, ctx) => {
      const result = await runHooks(config, input('tool.before', ctx, {
        tool: { name: event.toolName, id: event.toolCallId, input: event.input },
      }), pluginRoot);
      if (result.deny) return { block: true, reason: result.deny };
      if (result.context) {
        // Context-only messages flush after all results, preserving tool-call/result pairing.
        pi.sendMessage({
          customType: 'plugnz:tool.before', content: result.context, display: false,
        }, { triggerTurn: false });
      }
    });
  }

  if (config.hooks['tool.after']?.length) {
    pi.on('tool_result', async (event, ctx) => {
      const result = await runHooks(config, input('tool.after', ctx, {
        tool: {
          name: event.toolName, id: event.toolCallId, input: event.input,
          output: {
            content: event.content, details: event.details,
            structuredContent: event.structuredContent, usage: event.usage,
          },
          isError: event.isError,
        },
      }), pluginRoot);
      if (result.context) {
        // Pi clears structuredContent when content is replaced without returning it.
        return {
          content: [...event.content, { type: 'text', text: result.context }],
          structuredContent: event.structuredContent,
        };
      }
    });
  }

  if (config.hooks['prompt.submit']?.length || config.hooks['turn.stop']?.length) {
    // Native continuations do not rerun before_agent_start. A new user prompt does.
    pi.on('before_agent_start', (event) => {
      stopActive = false;
      if (pendingPromptContext !== undefined && event?.messageType !== 'custom') {
        const content = pendingPromptContext;
        pendingPromptContext = undefined;
        return {
          message: { customType: 'plugnz:prompt.submit', content, display: false },
        };
      }
    });
  }

  if (config.hooks['turn.stop']?.length) {
    pi.on('agent_before_settle', async (event, ctx) => {
      const result = await runHooks(config, input('turn.stop', ctx, {
        stop: { active: stopActive },
      }), pluginRoot);
      if (result.continue && result.context) {
        stopActive = true;
        return {
          entries: [...event.entries, {
            type: 'custom_message', customType: 'plugnz:turn.stop',
            content: result.context, display: false,
          }],
          continue: true,
        };
      }
    });
  }`);
  }

  sections.push(`
export default function (pi) {
${body.join('\n\n')}
}
`);
  return sections.join('\n');
}

// Pi 1.9.0 (@earendil-works/pi-coding-agent@1.9.0).
// input handles prompt.submit (context + deny); tool_call blocks on deny;
// agent_before_settle is actionable; agent_end/agent_settled are notifications.
export const hookAdapter: HookAdapter = {
  id: 'pi',
  baselineVersion: '1.9.0',
  capabilities: {
    'session.start': { nativeEvent: 'session_start', context: true, continue: false, deny: false, delivery: 'user message before the next prompt' },
    'prompt.submit': { nativeEvent: 'input', context: true, continue: false, deny: true, delivery: 'before_agent_start custom message; deny blocks prompt via handled input' },
    'tool.before': { nativeEvent: 'tool_call', context: true, continue: false, deny: true, delivery: 'user message after the tool batch; deny blocks tool_call' },
    'tool.after': { nativeEvent: 'tool_result', context: true, continue: false, deny: false, delivery: 'text appended to the native tool result' },
    'turn.stop': { nativeEvent: 'agent_before_settle', context: true, continue: true, deny: false, delivery: 'user message in one native agent_before_settle continuation' },
  },
  emit(config) {
    return {
      'extension.mjs': emitPiExtension({ hooks: config }),
    };
  },
};
