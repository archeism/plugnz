/**
 * Native plugin migration inventory plus retired standalone cleanup routes from
 * SPEC.md § Compatibility and lifecycle requirements. Profiles describe
 * evidence; they do not make an adapter active.
 */
import type { CompatibilityStatus, ConsumerOperationCapability } from './compatibility';
import { capabilityEvidenceProfiles } from './capability-evidence';

export const targetIds = [
  'claude-code', 'codex', 'omp', 'dcode', 'hermes', 'openclaw', 'grok', 'kimi',
  'zcode-cli', 'zcode-desktop', 'cursor', 'opencode', 'pi', 'antigravity', 'gemini-cli',
  'factory', 'grokbot',
] as const;

export type TargetId = typeof targetIds[number];

export interface ConsumerProfile {
  id: TargetId;
  scope: 'native-plugin' | 'excluded-standalone';
  surface: string;
  /** Observed version when known; otherwise evidence has not established one. */
  version: string | 'unverified';
  evidence: string;
  capabilityEvidenceIds: readonly string[];
  /** Legacy verb admission only; package semantics use versioned capability evidence. */
  capabilities: Readonly<Record<ConsumerOperationCapability, CompatibilityStatus>>;
  /**
   * True when the host's native plugin loader collapses plugin skill names into
   * bare names rather than namespacing them as `<plugin>:<skill>`.
   */
  collapsesSkillNamespace: boolean;
}

const active: Record<ConsumerOperationCapability, CompatibilityStatus> = {
  install: 'supported',
  update: 'supported',
};

const pending = (
  id: TargetId,
  surface: string,
  evidence: string,
  version: ConsumerProfile['version'] = 'unverified',
  collapsesSkillNamespace = false,
): ConsumerProfile => ({
  id,
  scope: 'native-plugin',
  surface,
  version,
  evidence,
  capabilityEvidenceIds: [],
  capabilities: { install: 'unverified', update: 'unverified' },
  collapsesSkillNamespace,
});

function profile(
  id: TargetId,
  surface: string,
  evidence: string,
  version: ConsumerProfile['version'],
  capabilities: ConsumerProfile['capabilities'],
  collapsesSkillNamespace = false,
): ConsumerProfile {
  return {
    id,
    scope: 'native-plugin',
    surface,
    version,
    evidence,
    capabilityEvidenceIds: capabilityEvidenceProfiles
      .filter((candidate) => candidate.host === id && candidate.detectedVersion === version)
      .map(({ evidenceId }) => evidenceId),
    capabilities,
    collapsesSkillNamespace,
  };
}

function excludedStandalone(id: TargetId, surface: string, evidence: string, version: ConsumerProfile['version'] = 'unverified'): ConsumerProfile {
  return {
    id, scope: 'excluded-standalone', surface, version, evidence, capabilityEvidenceIds: [],
    capabilities: { install: 'unsupported', update: 'unsupported' },
    collapsesSkillNamespace: false,
  };
}

/** Native plugin routes, with legacy standalone profiles retained only for safe read/remove cleanup. */
export const consumerProfiles: readonly ConsumerProfile[] = [
  profile('claude-code', 'Claude Code plugin loader', 'docs/hosts/claude-code.md', '2.1.275', active),
  profile('codex', 'Codex plugin loader', 'docs/evidence/codex-personal-20260922.json', '0.153.4', active),
  profile('omp', 'OMP native npm/link extension-package loader', 'docs/evidence/omp-native-extension-package-20260923.json', '18.1.4', active),
  profile('dcode', 'deepagents-code plugin loader', 'docs/evidence/dcode-native-update-0.1.83-20261009.json', '0.1.83', active),
  profile('hermes', 'Hermes portable + native directory plugin loaders', 'docs/hosts/hermes.md', 'c0d7294', active),
  profile('openclaw', 'OpenClaw Agent Plugins bundle loader (skills and MCP)', 'docs/hosts/openclaw.md', '2026.9.1', active),
  profile('grok', 'Grok Build native marketplace loader', 'docs/hosts/grok.md (isolated native lifecycle probe, 2026-09-23)', '1.0.41', active),
  profile('kimi', 'Kimi Code plugin loader', 'docs/hosts/kimi.md (isolated native probe, 2026-09-22)', '2.0.1', active),
  profile('zcode-cli', 'Official Z.ai ZCode CLI plugin loader', 'docs/evidence/zcode-official-cli-872ad960-20260923.json', '0.16.9', active),
  pending('zcode-desktop', 'Z.ai ZCode desktop plugin route', 'SPEC.md § Compatibility and lifecycle requirements'),
  profile('cursor', 'Cursor local plugin loader', 'docs/hosts/cursor.md', '2026.09.18-9a7762b', active),
  profile('antigravity', 'Antigravity 2.0 native plugin loader (skills, MCP, root hooks, agents, rules)', 'docs/hosts/antigravity.md', '1.1.10', active, true),
  profile('opencode', 'OpenCode native portable-hook plugin loader (standalone skills/commands excluded)', 'docs/hooks.md', '1.19.0', active),
  profile('pi', 'Pi native package & portable-hook extension loader (standalone commands excluded)', 'docs/hooks.md', '1.9.0', active, true),
  pending('gemini-cli', 'Gemini CLI native plugin-extension route', 'SPEC.md § Compatibility and lifecycle requirements (native extension semantics unverified)'),
  excludedStandalone('factory', 'Factory standalone skill route', 'docs/hosts/factory.md'),
  excludedStandalone('grokbot', 'Grok Bot standalone skill route', 'docs/hosts/grokbot.md'),
];

const byId = new Map(consumerProfiles.map((entry) => [entry.id, entry]));

export function findConsumerProfile(id: string): ConsumerProfile | undefined {
  return byId.get(id as TargetId);
}

/** True when the host's native plugin loader collapses plugin skill names into bare names. */
export function hostCollapsesSkillNamespace(id: string): boolean {
  return byId.get(id as TargetId)?.collapsesSkillNamespace === true;
}
