import type { HookConfig, HookInput, HookResult, HookRunOptions } from './hook-api.mjs';
export type { HookConfig, HookEvent, HookEffects, HookHandler, HookInput, HookResult, HookRunOptions } from './hook-api.mjs';
export { commandHookEvent, commandHookResult } from './command-hooks.mjs';
export function runHooks(config: HookConfig, input: HookInput, pluginRoot: string, options?: HookRunOptions): Promise<HookResult>;

/** A local stdio declaration. Values are authored strings and may contain credentials. */
export interface StdioServerDeclaration {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface PluginInspection {
  name: string;
  /** SHA-256 of package files, paths and executable bits, excluding Git metadata. */
  revision: string;
  skills: Array<{
    name: string;
    text: string;
    /** Sorted paths of companion files relative to this skill. Read from the captured revision. */
    files?: string[];
  }>;
  mcpServers: Record<string, StdioServerDeclaration>;
  /** Hook declaration paths, including any validated portable declaration. */
  hooks: string[];
  /** Validated portable declarations for the captured revision. Inspecting never runs them. */
  portableHooks?: HookConfig;
  /** Authored restrictions that a consumer must preserve before exposure. */
  restrictions: string[];
  /** Components or fields outside this projection, identified by source. */
  unsupported: string[];
}

/** Inspect one stable local plugin directory. Throws on invalid or ambiguous source. */
export function inspectPlugin(directory: string): PluginInspection;

/** Capture a stable local plugin tree in the existing plugnz snapshot cache. */
export function capturePlugin(directory: string): { directory: string; revision: string };
