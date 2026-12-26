import type { LifecycleHostAdapter } from './lifecycle-host';
import { createLifecycleHostAdapter } from './lifecycle-runtime';
import type { PlannerHost } from './planner';
import type { PluginSource } from './source';
import { createClaudeCodeLifecycleHost, claudeCodeWriter } from './hosts/claude-code-writer';
import { createCodexLifecycleHost, codexWriter } from './hosts/codex-writer';
import { dcodeLifecycle, dcodeWriter } from './hosts/dcode-writer';
import { announceCursorDryRun, cursorManagedLifecycle, cursorWriter, proveCursorSelectedLegacyAdoption } from './hosts/cursor-writer';
import { createGrokLifecycleAdapter, grokWriter } from './hosts/grok-writer';
import { hermesLifecycle, hermesWriter } from './hosts/hermes-writer';
import { kimiLifecycle, kimiWriter, samePhysicalKimiNativeIdentity } from './hosts/kimi-writer';
import { ompLifecycle, ompWriter } from './hosts/omp-writer';
import { piHookWriter, piLifecycle } from './hosts/pi-hook-writer';
import { zcodeCliLifecycle, zcodeCliWriter } from './hosts/zcode-cli-writer';
import { openclawLifecycle, openclawWriter } from './hosts/openclaw-writer';
import { antigravityLifecycle, antigravityWriter } from './hosts/antigravity-writer';

function plannerHost(
  kind: string,
  adapter: LifecycleHostAdapter,
  plannedNativeId: (plugin: PluginSource) => string,
  announceDryRun?: PlannerHost['announceDryRun'],
  addDisposition?: PlannerHost['addDisposition'],
): PlannerHost {
  return {
    kinds: [kind],
    adapter,
    plannedNativeId,
    ...(announceDryRun === undefined ? {} : { announceDryRun }),
    ...(addDisposition === undefined ? {} : { addDisposition }),
  };
}

export const lifecyclePlannerHostKinds = [
  'claude-code',
  'codex',
  'dcode',
  'kimi',
  'cursor',
  'omp',
  'pi',
  'hermes',
  'grok',
  'zcode-cli',
  'openclaw',
  'antigravity',
] as const;

/** Fresh adapters for one command. Claude snapshots its CLI at construction. */
export function createLifecyclePlannerHosts(): readonly PlannerHost[] {
  return [
    plannerHost('claude-code', createClaudeCodeLifecycleHost(), claudeCodeWriter.plannedNativeId),
    plannerHost('codex', createCodexLifecycleHost(), codexWriter.plannedNativeId),
    plannerHost('dcode', dcodeLifecycle, dcodeWriter.plannedNativeId),
    { ...plannerHost('kimi', createLifecycleHostAdapter(kimiLifecycle), kimiWriter.plannedNativeId, undefined, kimiWriter.addDisposition), samePhysicalNativeIdentity: samePhysicalKimiNativeIdentity },
    { ...plannerHost('cursor', cursorManagedLifecycle, cursorWriter.plannedNativeId, announceCursorDryRun, cursorWriter.addDisposition), proveLegacyAdoption: proveCursorSelectedLegacyAdoption },
    plannerHost('omp', ompLifecycle, ompWriter.plannedNativeId),
    plannerHost('pi', piLifecycle, piHookWriter.plannedNativeId, undefined, piHookWriter.addDisposition),
    plannerHost('hermes', hermesLifecycle, hermesWriter.plannedNativeId),
    plannerHost('grok', createGrokLifecycleAdapter(), grokWriter.plannedNativeId),
    plannerHost('zcode-cli', zcodeCliLifecycle, zcodeCliWriter.plannedNativeId),
    plannerHost('openclaw', openclawLifecycle, openclawWriter.plannedNativeId),
    plannerHost('antigravity', antigravityLifecycle, antigravityWriter.plannedNativeId),
  ];
}
