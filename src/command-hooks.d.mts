import type { HookEvent, HookResult } from './hook-api.mjs';
/** Map a native command event to its portable identity. */
export function commandHookEvent(name: string): HookEvent | undefined;
/** Encode a validated synchronous outcome for this native command event. */
export function commandHookResult(name: string, result: HookResult): Record<string, unknown>;
