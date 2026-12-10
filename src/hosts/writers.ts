/**
 * The writer side of the host registry — `add`/`pin`/`update`/`remove`
 * consume this list; doctor never does (see src/hosts/index.ts for why the
 * two lists live in separate modules).
 */
import type { HostWriter } from '../host';
import { claudeCodeWriter } from './claude-code-writer';
import { codexWriter } from './codex-writer';
import { kimiWriter } from './kimi-writer';
import { cursorWriter } from './cursor-writer';
import { ompWriter } from './omp-writer';
import { piHookWriter } from './pi-hook-writer';
import { dcodeWriter } from './dcode-writer';
import { opencodeHookWriter } from './opencode-hook-writer';
import { grokWriter } from './grok-writer';
import { zcodeCliWriter } from './zcode-cli-writer';
import { hermesWriter } from './hermes-writer';
import { openclawWriter } from './openclaw-writer';
import { antigravityWriter } from './antigravity-writer';

/** Active mutation routes: native plugin stores only. */
export const writers: HostWriter[] = [claudeCodeWriter, codexWriter, kimiWriter, cursorWriter, ompWriter, hermesWriter, openclawWriter, dcodeWriter, grokWriter, zcodeCliWriter, piHookWriter, opencodeHookWriter, antigravityWriter];

/** The native hook writers delegate removal of historical standalone ownership to the old removers. */
export const cleanupWriters: HostWriter[] = [...writers];
