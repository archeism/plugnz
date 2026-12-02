/** Admission for compiled portable hooks; it grants no support to native hook JSON. */
import { createCapabilityEvidenceProfile, type CapabilityEvidenceProfile, type CapabilityRoute, type CapabilityStatus } from './capability-evidence';
import { HOOK_EVENTS, type HookAdapter } from './hooks';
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
  const events = HOOK_EVENTS.filter(event => adapter.capabilities[event]);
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
      supportedEffects: Object.fromEntries(events.map(event => [event, { context: adapter.capabilities[event]!.context, continue: adapter.capabilities[event]!.continue }])),
      manifestPrecedence: ['plugin.json', '.plugin/plugin.json', '.claude-plugin/plugin.json', '.codex-plugin/plugin.json', '.zcode-plugin/plugin.json'],
      supportedForms: ['portable-hooks'],
      supportedEvents: events,
      supportedHandlerTypes: ['command'],
      matcherlessEvents: ['session.start', 'prompt.submit', 'turn.stop'],
      supportedMatcherKinds: ['all', 'literal-set'],
      unsupportedHandlerFacets: ['async-enabled', 'async-non-boolean', 'argv-invalid', 'timeout-invalid', 'status-message-invalid'],
    },
    evidence: ['docs/hooks.md', 'docs/hooks-native-evidence.json'],
  });
}
