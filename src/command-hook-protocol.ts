import type { HookEvent, HookResult } from './hook-api.mjs';

/** The event names in command-hook envelopes shared by Claude, Codex and ZCode.
 * The adapter's capability profile selects the subset that each version emits. */
export function commandHookEvent(name: string): HookEvent | undefined {
  switch (name) {
    case 'SessionStart': return 'session.start';
    case 'UserPromptSubmit': return 'prompt.submit';
    case 'PreToolUse': return 'tool.before';
    case 'PostToolUse':
    case 'PostToolUseFailure': return 'tool.after';
    case 'Stop': return 'turn.stop';
  }
}

/** Synchronous command-hook output. Stop continuation uses a host-specific adapter. */
export function commandHookResult(name: string, result: HookResult): Record<string, unknown> {
  const event = commandHookEvent(name);
  if (!event || event === 'turn.stop' || result.continue) throw new Error('Unsupported native command hook response');
  if (result.deny !== undefined) {
    if (!result.deny.trim() || result.context !== undefined) throw new Error('Invalid hook denial');
    if (event === 'prompt.submit') return { decision: 'block', reason: result.deny };
    if (event !== 'tool.before') throw new Error('Cannot deny after dispatch');
    return { hookSpecificOutput: { hookEventName: name, permissionDecision: 'deny', permissionDecisionReason: result.deny } };
  }
  return result.context === undefined ? {} : { hookSpecificOutput: { hookEventName: name, additionalContext: result.context } };
}
