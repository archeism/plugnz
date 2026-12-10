import { CompatibilityError, type ConsumerCapability } from './compatibility';
import { createLifecycleReason, type LifecycleReason } from './lifecycle-report';
import {
  PACKAGE_SEMANTICS,
  requiredSemanticsForOperation,
  type CapabilityOperation,
  type HookDeclaration,
  type HookDeclarationForm,
  type HookHandlerFacet,
  type HookMatcherKind,
  type PackageSemantic,
  type PackageSemanticInventory,
  type SourceType,
} from './semantic-inventory';

import { CryptoHasher } from './runtime';
import { HOOK_EFFECTS, hookEffectGap, type HookEffects } from './hooks';


export type CapabilityStatus = 'supported' | 'unsupported' | 'unverified';
export type CapabilityRoute = 'managed' | 'native';

export interface HookCapabilityEvidence {
  /** Per-event effect evidence. Missing entries are unverified, never false support. */
  supportedEffects?: Readonly<Record<string, Readonly<HookEffects>>>;
  /** Native manifest selection order; generic inventory does not assign this precedence. */
  manifestPrecedence: readonly string[];
  /** Dedicated manifests read by other native loaders in a multi-harness bundle. */
  siblingManifests?: readonly string[];
  supportedForms: readonly HookDeclarationForm[];
  supportedEvents: readonly string[];
  supportedHandlerTypes: readonly string[];
  /** Events for which only an omitted, empty, or `*` matcher is effective. */
  matcherlessEvents: readonly string[];
  /** Matcher syntax this profile can prove without invoking the target runtime. */
  supportedMatcherKinds: readonly HookMatcherKind[];
  /** Known handler facets that make an otherwise valid declaration ineffective. */
  unsupportedHandlerFacets: readonly HookHandlerFacet[];
}

export interface CapabilityEvidenceProfile {
  schemaVersion: 1;
  /** Content address of this credential-free evidence claim. */
  evidenceId: string;
  host: string;
  detectedVersion: string;
  /** Opt-in package admission; native dialects remain qualified by host/version/route. */
  packageFormat?: 'portable-hooks' | 'native-hooks' | 'portable-agents';
  sourceTypes: readonly SourceType[];
  operations: readonly CapabilityOperation[];
  route: CapabilityRoute;
  operationStatus: CapabilityStatus;
  semantics: Readonly<Record<PackageSemantic, CapabilityStatus>>;
  hookPolicy: HookCapabilityEvidence | null;
  /** Prompt resources need authored commands; prompt-commands generate wrappers; portable-native registers roles. */
  agentPolicy?: 'prompt-resources' | 'prompt-commands' | 'portable-native';
  /** Host-owned qualification for strict bare personas without portable model metadata. */
  supportsBareAgents?: true;
  /** Repository-relative evidence references only; no locators or credentials. */
  evidence: readonly string[];
}

export type PackageAdmission = {
  status: 'admitted' | 'refused';
  profile: CapabilityEvidenceProfile | null;
  requirements: readonly PackageSemantic[];
  gaps: Array<Extract<LifecycleReason, { category: 'capability' }>>;
};

interface PackageAdmissionRequestBase {
  host: string;
  detectedVersion?: string;
  sourceType: SourceType;
  route: CapabilityRoute;
}

export type PackageAdmissionRequest =
  | (PackageAdmissionRequestBase & {
      operation: 'install' | 'update';
      inventory: PackageSemanticInventory;
    })
  | (PackageAdmissionRequestBase & {
      operation: 'disable';
      /** Disablement is authorized from a recorded owned activation, never Source bytes. */
      inventory?: never;
    })
  | (PackageAdmissionRequestBase & {
      operation: 'retire';
      /** Retirement is authorized from recorded activation state when Source is unavailable. */
      inventory?: PackageSemanticInventory;
    });

/** Legacy writer bridge; planners consume PackageAdmission directly. */
export class PackageCapabilityError extends CompatibilityError {
  readonly gaps: PackageAdmission['gaps'];

  constructor(target: string, admission: PackageAdmission) {
    const gap = admission.gaps[0];
    if (gap === undefined) throw new Error('cannot construct a package capability error without a gap');
    super(
      target,
      gap.capabilityId as ConsumerCapability,
      gap.code === 'capability.unsupported' ? 'unsupported' : 'unverified',
      gap.evidenceId ?? '',
      gap.diagnostic,
    );
    this.name = 'PackageCapabilityError';
    this.gaps = admission.gaps;
  }
}

const dcode0183Managed = createCapabilityEvidenceProfile({
  host: 'dcode',
  detectedVersion: '0.1.83',
  sourceTypes: ['local', 'git'],
  operations: ['install', 'update', 'retire'],
  route: 'managed',
  operationStatus: 'supported',
  semantics: {
    'ordinary-skills': 'supported',
    mcp: 'supported',
    hooks: 'supported',
    commands: 'unsupported',
    agents: 'unsupported',
    'model-invocation-control': 'unsupported',
    'user-invocation-control': 'unsupported',
    'auto-update-control': 'supported',
    resources: 'supported',
    'permissions-preprocessing': 'unsupported',
    retirement: 'supported',
    'retention-safety': 'supported',
    readback: 'supported',
    rollback: 'supported',
    'activation-reload': 'supported',
    'reversible-disable': 'unverified',
  },
  hookPolicy: {
    manifestPrecedence: ['plugin.json', '.claude-plugin/plugin.json', '.codex-plugin/plugin.json'],
    supportedForms: [
      'default-file',
      'manifest-file',
      'manifest-directory',
      'manifest-inline-event-map',
      'manifest-inline-wrapped',
    ],
    supportedEvents: [
      'SessionStart',
      'UserPromptSubmit',
      'SessionEnd',
      'PermissionRequest',
      'Notification',
      'PreToolUse',
      'PostToolUse',
      'PostToolUseFailure',
      'PreCompact',
      'Stop',
      'SubagentStart',
      'SubagentStop',
    ],
    supportedHandlerTypes: ['command'],
    matcherlessEvents: ['UserPromptSubmit', 'Stop'],
    supportedMatcherKinds: ['all', 'literal-set'],
    unsupportedHandlerFacets: [
      'async-enabled',
      'async-non-boolean',
      'argv-invalid',
      'timeout-invalid',
      'status-message-invalid',
    ],
  },
  evidence: [
    'docs/evidence/dcode-native-update-0.1.83-20261009.json',
    'docs/research/dcode-session-findings-2026-10-09.md',
    'docs/evidence/dcode-managed-lifecycle-20261011.md',
  ],
});

export const capabilityEvidenceProfiles: readonly CapabilityEvidenceProfile[] = Object.freeze([
  dcode0183Managed,
]);

/**
 * Admit the package as one unit. Individual gaps are diagnostic detail only;
 * this function never admits a supported subset of a refused package.
 */
export function admitPackageSemantics(request: PackageAdmissionRequest): PackageAdmission {
  return admitPackageSemanticsFromProfiles(request, capabilityEvidenceProfiles);
}

/** Pure evidence lookup used by the lifecycle route selector with its frozen profile set. */
export function admitPackageSemanticsFromProfiles(
  request: PackageAdmissionRequest,
  profiles: readonly CapabilityEvidenceProfile[],
): PackageAdmission {
  const requirements = request.operation === 'retire'
    ? requiredSemanticsForOperation(request.inventory, 'retire')
    : request.operation === 'disable'
      ? requiredSemanticsForOperation(undefined, 'disable')
      : requiredSemanticsForOperation(request.inventory, request.operation);
  const version = normalizedDetectedVersion(request.detectedVersion);
  const candidates = version === undefined ? [] : profiles.filter((candidate) =>
    candidate.host === request.host
    && candidate.detectedVersion === version
    && candidate.sourceTypes.includes(request.sourceType)
    && candidate.operations.includes(request.operation)
    && candidate.route === request.route);
  const sourceOperation = request.operation === 'install' || request.operation === 'update';
  const portable = sourceOperation
    && request.inventory.hookDeclarations.some(declaration => declaration.form === 'portable-hooks');
  const native = sourceOperation
    && !portable
    && request.inventory.hookDeclarations.some(declaration => declaration.form !== 'portable-hooks');
  const portableSpecialized = candidates.filter(candidate => candidate.packageFormat === 'portable-hooks');
  const nativeSpecialized = candidates.filter(candidate => candidate.packageFormat === 'native-hooks');
  const nativeOwnSpecialized = sourceOperation
    ? nativeSpecialized.filter(candidate => {
        if (candidate.hookPolicy === null) return false;
        const selectedManifest = candidate.hookPolicy.manifestPrecedence.find(path => request.inventory.manifestPaths.includes(path));
        if (selectedManifest !== undefined
          && request.inventory.hookDeclarations.some(declaration => declaration.manifestPath === selectedManifest)) {
          return true;
        }
        return candidate.hookPolicy.supportedForms.includes('antigravity-hooks')
          && request.inventory.hookDeclarations.some(declaration => declaration.form === 'antigravity-hooks');
      })
    : [];
  const ordinary = candidates.filter(candidate => candidate.packageFormat === undefined);
  const portableAgents = sourceOperation && request.inventory.portableAgents === true;
  const agentSpecialized = candidates.filter(candidate => candidate.packageFormat === 'portable-agents');
  const bareAgentSpecialized = agentSpecialized.filter(candidate => candidate.supportsBareAgents === true);
  const bareAgents = sourceOperation && request.inventory.components.agents.length > 0
    && !ordinary.some(candidate => candidate.semantics.agents === 'supported');
  const matching = portableAgents && agentSpecialized.length > 0 ? agentSpecialized
    : nativeOwnSpecialized.length > 0 ? nativeOwnSpecialized
    : portable && portableSpecialized.length > 0 ? portableSpecialized
    : native && nativeSpecialized.length > 0 ? nativeSpecialized
    : bareAgents && bareAgentSpecialized.length > 0 ? bareAgentSpecialized
    : sourceOperation ? ordinary
    : ordinary.length > 0 ? ordinary
    : portableSpecialized.length > 0 ? portableSpecialized : nativeSpecialized;
  if (matching.length > 1) {
    throw new Error(`ambiguous capability evidence for ${request.host} ${version} ${request.sourceType} ${request.route} ${request.operation}`);
  }
  const profile = matching[0];

  if (profile === undefined) {
    const displayVersion = version ?? 'unknown/unparseable';
    const proven = provenVersions(profiles, request);
    const hint = version !== undefined && proven.length > 0 && !proven.includes(version)
      ? `. ${request.host} needs to be ${proven.join(' or ')}`
      : '';
    return {
      status: 'refused',
      profile: null,
      requirements,
      gaps: [createLifecycleReason(
        'capability',
        'capability.unverified',
        `target '${request.host}' has no verified ${request.route} ${request.operation} profile for version '${displayVersion}' and ${request.sourceType} Sources${hint}`,
        'profile',
        null,
      )],
    };
  }

  if (profile.operationStatus !== 'supported') {
    return {
      status: 'refused',
      profile,
      requirements,
      gaps: [capabilityReason(
        profile.operationStatus,
        `operation.${request.operation}`,
        profile,
        `target '${request.host}' ${profile.detectedVersion} ${profile.route} ${request.operation} is ${profile.operationStatus}`,
      )],
    };
  }

  const gaps = requirements.flatMap((semantic) => {
    const sourceOperation = request.operation === 'install' || request.operation === 'update';
    const hookProblem = semantic === 'agents' && sourceOperation && request.inventory.portableAgents && profile.agentPolicy !== 'portable-native'
      ? { status: 'unsupported' as const, diagnostic: `target '${request.host}' has no qualified portable agent projection` }
      : semantic === 'agents' && sourceOperation && profile.agentPolicy === 'portable-native' && !request.inventory.portableAgents
      ? unsupportedPromptPersona(request.inventory, false)
      : semantic === 'agents' && sourceOperation && profile.agentPolicy === 'prompt-commands'
      ? unsupportedPromptPersona(request.inventory, false)
      : semantic === 'agents' && sourceOperation && profile.agentPolicy === 'prompt-resources'
      ? unsupportedPromptPersona(request.inventory)
      : semantic === 'hooks' && sourceOperation
      ? unsupportedHookDeclaration(request.inventory, profile.hookPolicy)
      : semantic === 'auto-update-control' && sourceOperation && profile.packageFormat === 'portable-hooks' && request.inventory.autoUpdate.length > 0
        ? unsupportedHookProblem('portable hook installation does not project authored native auto-update directives')
        : null;
    const status = profile.semantics[semantic] === 'supported' && hookProblem !== null
      ? hookProblem.status
      : profile.semantics[semantic];
    return status === 'supported'
      ? []
      : [capabilityReason(
          status,
          semantic,
          profile,
          profile.semantics[semantic] === 'supported' && hookProblem !== null
            ? hookProblem.diagnostic
            : `target '${request.host}' ${profile.detectedVersion} ${profile.route} ${request.operation} is ${status} for ${semantic}`,
        )];
  });
  return {
    status: gaps.length === 0 ? 'admitted' : 'refused',
    profile,
    requirements,
    gaps,
  };
}

function provenVersions(
  profiles: readonly CapabilityEvidenceProfile[],
  request: PackageAdmissionRequest,
): string[] {
  const versions = profiles
    .filter((candidate) =>
      candidate.host === request.host
      && candidate.sourceTypes.includes(request.sourceType)
      && candidate.operations.includes(request.operation)
      && candidate.route === request.route)
    .map((candidate) => candidate.detectedVersion);
  return [...new Set(versions)].sort();
}

export function requirePackageSemantics(request: PackageAdmissionRequest): PackageAdmission {
  const admission = admitPackageSemantics(request);
  if (admission.status === 'refused') throw new PackageCapabilityError(request.host, admission);
  return admission;
}

function capabilityReason(
  status: Exclude<CapabilityStatus, 'supported'>,
  capabilityId: string,
  profile: CapabilityEvidenceProfile,
  diagnostic: string,
): Extract<LifecycleReason, { category: 'capability' }> {
  return createLifecycleReason(
    'capability',
    status === 'unsupported' ? 'capability.unsupported' : 'capability.unverified',
    diagnostic,
    capabilityId,
    profile.evidenceId,
  );
}

export function createCapabilityEvidenceProfile(
  input: Omit<CapabilityEvidenceProfile, 'schemaVersion' | 'evidenceId' | 'hookPolicy'> & {
    hookPolicy?: HookCapabilityEvidence | null;
  },
): CapabilityEvidenceProfile {
  const sourceTypes = [...input.sourceTypes].sort();
  const operations = [...input.operations].sort();
  const evidence = [...input.evidence].sort();
  const hookPolicy = normalizeHookPolicy(input.hookPolicy ?? null);
  if (sourceTypes.length === 0 || operations.length === 0 || evidence.length === 0) throw new Error('capability evidence profile needs source types, operations, and evidence');
  for (const reference of evidence) {
    if (!reference.startsWith('docs/') || reference.includes('@') || /[\u0000-\u001f\u007f-\u009f]/u.test(reference)) {
      throw new Error('capability evidence references must be credential-free repository paths');
    }
  }
  for (const semantic of PACKAGE_SEMANTICS) {
    if (input.semantics[semantic] === undefined) throw new Error(`capability evidence profile is missing ${semantic}`);
  }
  const addressable = {
    schemaVersion: 1,
    host: input.host,
    detectedVersion: input.detectedVersion,
    ...(input.packageFormat === undefined ? {} : { packageFormat: input.packageFormat }),
    sourceTypes,
    operations,
    route: input.route,
    operationStatus: input.operationStatus,
    semantics: PACKAGE_SEMANTICS.map((semantic) => [semantic, input.semantics[semantic]]),
    hookPolicy,
    ...(input.agentPolicy === undefined ? {} : { agentPolicy: input.agentPolicy }),
    ...(input.supportsBareAgents === undefined ? {} : { supportsBareAgents: input.supportsBareAgents }),
    evidence,
  };
  const hash = new CryptoHasher('sha256');
  hash.update(JSON.stringify(addressable));
  const evidenceId = `sha256:${hash.digest('hex')}`;
  return Object.freeze({
    schemaVersion: 1,
    evidenceId,
    host: input.host,
    detectedVersion: input.detectedVersion,
    ...(input.packageFormat === undefined ? {} : { packageFormat: input.packageFormat }),
    sourceTypes: Object.freeze(sourceTypes),
    operations: Object.freeze(operations),
    route: input.route,
    operationStatus: input.operationStatus,
    semantics: Object.freeze({ ...input.semantics }),
    hookPolicy,
    ...(input.agentPolicy === undefined ? {} : { agentPolicy: input.agentPolicy }),
    ...(input.supportsBareAgents === undefined ? {} : { supportsBareAgents: input.supportsBareAgents }),
    evidence: Object.freeze(evidence),
  });
}

/** Narrow, fail-closed adaptation: no native role metadata may be discarded. */
function unsupportedPromptPersona(inventory: PackageSemanticInventory, requiresCommand = true): HookProblem | null {
  for (const path of inventory.components.agents) {
    const agent = inventory.componentDefinitions.find(item => item.kind === 'agent' && item.path === path);
    if (agent?.root !== 'agents' || agent.dialect !== 'markdown' || agent.metadataKeys === undefined) {
      return unsupportedHookProblem(`prompt-resource agent adaptation cannot prove '${path}' as a canonical Markdown persona`);
    }
    const field = agent.metadataKeys.find(key => key !== 'name' && key !== 'description');
    if (field !== undefined) return unsupportedHookProblem(`prompt-resource agent adaptation cannot preserve '${path}' metadata '${field}'; native agent registration is unsupported`);
  }
  if (requiresCommand && inventory.components.agents.length > 0 && inventory.components.commands.length === 0) {
    return unsupportedHookProblem('prompt-resource agent adaptation requires a projected command with persona loading instructions');
  }
  return null;
}

type HookProblem = {
  status: Exclude<CapabilityStatus, 'supported'>;
  diagnostic: string;
};

function unsupportedHookDeclaration(
  inventory: PackageSemanticInventory,
  policy: HookCapabilityEvidence | null,
): HookProblem | null {
  if (policy === null) return unverifiedHookProblem('target profile has no evidence for authored hook declaration dialects');
  if (inventory.hookDeclarations.length === 0) return unverifiedHookProblem('authored hook components have no validated declarations');
  const selectedManifest = policy.manifestPrecedence.find((path) => inventory.manifestPaths.includes(path));
  const hasSelectedManifestHooks = selectedManifest !== undefined
    && inventory.hookDeclarations.some(declaration => declaration.manifestPath === selectedManifest);
  const hasSelectedFormHooks = inventory.hookDeclarations.some(declaration =>
    declaration.manifestPath === null && policy.supportedForms.includes(declaration.form));
  const hasSelectedHooks = hasSelectedManifestHooks || hasSelectedFormHooks;
  const siblings = hasSelectedHooks ? policy.siblingManifests : undefined;
  const declarations = inventory.hookDeclarations.filter(({ manifestPath, source, form }) => {
    if (hasSelectedHooks && manifestPath === null && !policy.supportedForms.includes(form) && siblings?.includes(source)) {
      return false;
    }
    return manifestPath === null || manifestPath === selectedManifest || !siblings?.includes(manifestPath);
  });
  const supportedSources = new Set<string>();
  const problems = declarations.map((declaration) => {
    const problem = hookDeclarationProblem(declaration, selectedManifest, policy);
    if (problem === null) supportedSources.add(declaration.source);
    return problem;
  });
  const unsupported = declarations.find((declaration, index) =>
    problems[index] !== null && !supportedSources.has(declaration.source));
  if (unsupported === undefined) return null;
  const problem = problems[declarations.indexOf(unsupported)];
  return {
    status: problem?.status ?? 'unverified',
    diagnostic: `target hook profile cannot prove '${unsupported.source}' (${unsupported.form}): ${problem?.diagnostic ?? 'unknown incompatibility'}`,
  };
}

function hookDeclarationProblem(
  declaration: HookDeclaration,
  selectedManifest: string | undefined,
  policy: HookCapabilityEvidence,
): HookProblem | null {
  if (declaration.manifestPath !== null && declaration.manifestPath !== selectedManifest) {
    return unsupportedHookProblem(`manifest '${declaration.manifestPath}' is masked by selected manifest '${selectedManifest ?? 'none'}'`);
  }
  if (!policy.supportedForms.includes(declaration.form)) return unsupportedHookProblem(`declaration form '${declaration.form}' is unsupported`);
  const unsupportedEvent = declaration.events.find((event) => !policy.supportedEvents.includes(event));
  if (unsupportedEvent !== undefined) return unsupportedHookProblem(`event '${unsupportedEvent}' is unsupported`);
  for (const group of declaration.groups) {
    const unsupportedType = group.handlerTypes.find((type) => !policy.supportedHandlerTypes.includes(type));
    if (unsupportedType !== undefined) return unsupportedHookProblem(`handler type '${unsupportedType}' is unsupported for event '${group.event}'`);
    if (policy.matcherlessEvents.includes(group.event) && group.matcherKind !== 'all') {
      return unsupportedHookProblem(`event '${group.event}' does not support matcher '${group.matcher ?? ''}'`);
    }
    if (!policy.supportedMatcherKinds.includes(group.matcherKind)) {
      return unverifiedHookProblem(`matcher '${group.matcher ?? ''}' for event '${group.event}' uses unverified ${group.matcherKind} syntax`);
    }
    const unsupportedFacet = group.handlerFacets.find((facet) => policy.unsupportedHandlerFacets.includes(facet));
    if (unsupportedFacet !== undefined) return unsupportedHookProblem(hookHandlerFacetProblem(unsupportedFacet));
    const gap = hookEffectGap(group.requiredEffects, policy.supportedEffects?.[group.event]);
    if (gap !== null) return { status: gap.status, diagnostic: `event '${group.event}' requires ${gap.effect}, but that effect is ${gap.status}` };
  }
  return null;
}

function unsupportedHookProblem(diagnostic: string): HookProblem {
  return { status: 'unsupported', diagnostic };
}

function unverifiedHookProblem(diagnostic: string): HookProblem {
  return { status: 'unverified', diagnostic };
}

function hookHandlerFacetProblem(facet: HookHandlerFacet): string {
  switch (facet) {
    case 'async-enabled': return "handler option 'async' enables unsupported asynchronous execution";
    case 'async-non-boolean': return "handler option 'async' is not a supported boolean";
    case 'argv-invalid': return "handler option 'argv' is not a non-empty string array with an executable";
    case 'timeout-invalid': return "handler option 'timeout' is not a positive finite number";
    case 'status-message-invalid': return "handler option 'statusMessage' is not a string";
  }
}

function normalizeHookPolicy(input: HookCapabilityEvidence | null): HookCapabilityEvidence | null {
  if (input === null) return null;
  const manifestPrecedence = uniqueStrings(input.manifestPrecedence, 'hook manifest precedence');
  const supportedForms = uniqueStrings(input.supportedForms, 'hook declaration form').sort() as HookDeclarationForm[];
  const supportedEvents = uniqueStrings(input.supportedEvents, 'hook event').sort();
  const supportedHandlerTypes = uniqueStrings(input.supportedHandlerTypes, 'hook handler type').sort();
  const matcherlessEvents = uniqueStrings(input.matcherlessEvents, 'matcherless hook event').sort();
  const supportedMatcherKinds = uniqueStrings(input.supportedMatcherKinds, 'hook matcher kind').sort() as HookMatcherKind[];
  const unsupportedHandlerFacets = uniqueStrings(input.unsupportedHandlerFacets, 'unsupported hook handler facet').sort() as HookHandlerFacet[];
  let supportedEffects: Readonly<Record<string, Readonly<HookEffects>>> | undefined;
  if (input.supportedEffects !== undefined) {
    supportedEffects = Object.freeze(Object.fromEntries(Object.entries(input.supportedEffects).sort(([a], [b]) => a.localeCompare(b)).map(([event, effects]) => {
      if (!supportedEvents.includes(event) || effects === null || typeof effects !== 'object' || Array.isArray(effects)
        || Object.keys(effects).some(key => !(HOOK_EFFECTS as readonly string[]).includes(key))
        || Object.values(effects).some(value => typeof value !== 'boolean')) throw new Error('Invalid hook effect evidence for ' + event);
      return [event, Object.freeze(Object.fromEntries(HOOK_EFFECTS.filter(effect => effects[effect] !== undefined).map(effect => [effect, effects[effect]])))];
    })));
  }
  return Object.freeze({
    ...(supportedEffects === undefined ? {} : { supportedEffects }),
    manifestPrecedence: Object.freeze(manifestPrecedence),
    ...(input.siblingManifests ? { siblingManifests: Object.freeze(uniqueStrings(input.siblingManifests, 'sibling manifest').sort()) } : {}),
    supportedForms: Object.freeze(supportedForms),
    supportedEvents: Object.freeze(supportedEvents),
    supportedHandlerTypes: Object.freeze(supportedHandlerTypes),
    matcherlessEvents: Object.freeze(matcherlessEvents),
    supportedMatcherKinds: Object.freeze(supportedMatcherKinds),
    unsupportedHandlerFacets: Object.freeze(unsupportedHandlerFacets),
  });
}

function uniqueStrings(input: readonly string[], label: string): string[] {
  if (input.length === 0 || input.some((value) => value.trim() === '' || value.trim() !== value)) {
    throw new Error(`${label} evidence must contain non-empty canonical strings`);
  }
  if (new Set(input).size !== input.length) throw new Error(`${label} evidence must not contain duplicates`);
  return [...input];
}

function normalizedDetectedVersion(value: string | undefined): string | undefined {
  if (value === undefined || value === '' || value.trim() !== value || /[\u0000-\u0020\u007f-\u009f]/u.test(value)) return undefined;
  return value;
}
