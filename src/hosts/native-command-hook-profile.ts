import { createCapabilityEvidenceProfile, type CapabilityEvidenceProfile } from '../capability-evidence';
import { HOOK_CONFIG_FILE } from '../hooks';
import { PACKAGE_SEMANTICS, type PackageSemantic } from '../semantic-inventory';

const supported = new Set<PackageSemantic>([
  'ordinary-skills', 'mcp', 'hooks', 'resources', 'retirement', 'retention-safety', 'auto-update-control', 'readback', 'rollback', 'activation-reload',
]);

export function nativeCommandHookProfile(options: {
  host: string;
  version: string;
  manifest: string;
  siblings: string[];
  events: string[];
}): CapabilityEvidenceProfile {
  return createCapabilityEvidenceProfile({
    host: options.host,
    detectedVersion: options.version,
    packageFormat: 'native-hooks',
    sourceTypes: ['local'],
    operations: ['install', 'update', 'retire'],
    route: 'managed',
    operationStatus: 'supported',
    semantics: Object.fromEntries(PACKAGE_SEMANTICS.map(key =>
      [key, supported.has(key) ? 'supported' : 'unsupported'])) as CapabilityEvidenceProfile['semantics'],
    hookPolicy: {
      manifestPrecedence: [options.manifest],
      siblingManifests: [...new Set([...options.siblings, HOOK_CONFIG_FILE, 'hooks.json'])],
      supportedForms: ['manifest-file'],
      supportedEvents: options.events,
      supportedHandlerTypes: ['command'],
      matcherlessEvents: options.events.filter(event => event !== 'PreToolUse'),
      supportedMatcherKinds: ['all', 'pattern'],
      unsupportedHandlerFacets: [
        'async-enabled', 'async-non-boolean', 'argv-invalid', 'timeout-invalid', 'status-message-invalid',
      ],
    },
    evidence: ['docs/evidence/managed-native-hook-installs.md'],
  });
}
