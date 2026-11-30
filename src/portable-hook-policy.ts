/** Admission for compiled portable hooks; it grants no support to native hook JSON. */
import { createCapabilityEvidenceProfile, type CapabilityEvidenceProfile, type CapabilityRoute, type CapabilityStatus } from './capability-evidence';
import type { HookAdapter } from './hooks';
import { PACKAGE_SEMANTICS, type CapabilityOperation, type PackageSemantic } from './semantic-inventory';

export function portableHookProfile(
  adapter: Pick<HookAdapter, 'id' | 'baselineVersion' | 'capabilities'>,
  route: CapabilityRoute,
  operations: readonly CapabilityOperation[],
): CapabilityEvidenceProfile {
  const supported = new Set<PackageSemantic>([
    'hooks', 'resources', 'auto-update-control', 'readback', 'rollback',
    'activation-reload', 'retirement', 'retention-safety',
    ...(operations.includes('disable') ? ['reversible-disable' as const] : []),
  ]);
  return createCapabilityEvidenceProfile({
    host: adapter.id,
    detectedVersion: adapter.baselineVersion,
    packageFormat: 'portable-hooks',
    sourceTypes: ['local', 'git'],
    operations,
    route,
    operationStatus: 'supported',
    semantics: Object.fromEntries(PACKAGE_SEMANTICS.map(semantic => [
      semantic, supported.has(semantic) ? 'supported' : 'unsupported',
    ])) as Record<PackageSemantic, CapabilityStatus>,
    hookPolicy: {
      supportedEffects: Object.fromEntries(Object.entries(adapter.capabilities).map(([event, { context, continue: continuation, deny }]) =>
        [event, { context, continue: continuation, ...(deny === undefined ? {} : { deny }) }])),
      manifestPrecedence: ['plugin.json', '.plugin/plugin.json', '.claude-plugin/plugin.json', '.codex-plugin/plugin.json', '.zcode-plugin/plugin.json'],
      supportedForms: ['portable-hooks'],
      supportedEvents: Object.keys(adapter.capabilities),
      supportedHandlerTypes: ['command'],
      matcherlessEvents: ['session.start', 'turn.stop'],
      supportedMatcherKinds: ['all', 'literal-set'],
      unsupportedHandlerFacets: ['async-enabled', 'async-non-boolean', 'argv-invalid', 'timeout-invalid', 'status-message-invalid'],
    },
    evidence: ['docs/hooks.md', 'docs/hooks-native-evidence.json'],
  });
}

/** Local mixed-package route qualified against the native tool and prompt hooks. */
export function localPortableToolHookProfile(adapter: HookAdapter, version: string): CapabilityEvidenceProfile {
  const base = portableHookProfile(adapter, 'managed', ['install', 'update']);
  const events = ['tool.before', 'tool.after', 'prompt.submit'];
  const policy = base.hookPolicy!;
  return createCapabilityEvidenceProfile({
    ...base,
    detectedVersion: version,
    sourceTypes: ['local'],
    semantics: {
      ...base.semantics, 'ordinary-skills': 'supported', mcp: 'supported',
      retirement: 'unverified', 'retention-safety': 'unverified',
    },
    hookPolicy: {
      ...policy, supportedEvents: events, matcherlessEvents: ['prompt.submit'],
      supportedEffects: Object.fromEntries(Object.entries(policy.supportedEffects!).filter(([event]) => events.includes(event))),
    },
    evidence: ['docs/hooks.md', 'docs/evidence/managed-native-hook-installs.md'],
  });
}
