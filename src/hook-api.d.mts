export type HookEvent = 'session.start' | 'prompt.submit' | 'turn.stop' | 'tool.before' | 'tool.after';
export interface HookEffects { context?: boolean; continue?: boolean; deny?: boolean }
export interface HookHandler {
  command: string[];
  tools?: string[];
  timeoutMs?: number;
  requires?: HookEffects;
}
export interface HookConfig {
  version: 1 | 2;
  hooks: Partial<Record<HookEvent, HookHandler[]>>;
}
export interface HookInput {
  version: 1;
  event: HookEvent;
  harness: string;
  sessionId?: string;
  cwd: string;
  reason?: string;
  prompt?: string;
  tool?: { name: string; id?: string; input?: unknown; output?: unknown; isError?: boolean };
  stop?: { active: boolean };
}
export interface HookResult {
  deny?: string;
  context?: string;
  continue?: boolean;
}

export interface HookRunOptions {
  env?: Record<string, string | undefined>;
  signal?: {
    readonly aborted: boolean;
    addEventListener(type: 'abort', listener: () => void): void;
    removeEventListener(type: 'abort', listener: () => void): void;
  };
}
