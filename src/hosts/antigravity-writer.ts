/**
 * Antigravity 2.0 native plugin lifecycle writer.
 *
 * Manages plugnz-owned plugin directories under `~/.gemini/config/plugins/<name>/`
 * (or `<workspace>/.agents/plugins/<name>/` when a workspace context is supplied)
 * without touching unmanaged plugins or `~/.gemini/config/config.json`.
 */
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createCapabilityEvidenceProfile, type CapabilityEvidenceProfile } from '../capability-evidence';
import { fingerprintTree } from '../fingerprint';
import type { AddOptions, HostWriter, InstalledPlugin, PinOptions, PinOutcome } from '../host';
import { emitHooksToDirectory } from '../hook-build';
import { preflightPortableHooks } from '../hook-install';
import { HOOK_CONFIG_FILE, readHookConfig } from '../hooks';
import { resolveLegacyV1MarkerScopeId } from '../legacy-claim-ownership';
import type {
  CleanupDisposition,
  CleanupReference,
  DurableLifecycleOperation,
  LifecycleHostDefinition,
  LifecycleReadbackData,
  LifecycleTargetIdentity,
  TargetInventoryData,
  TargetOwnershipObservation,
  TargetVersionObservation,
} from '../lifecycle-host';
import { createLifecycleHostAdapter, createTargetInventoryObservation } from '../lifecycle-runtime';
import { collectPluginServers, readJson, specMcpServers, type PluginMcpCandidate, type RawServerDef } from '../mcp';
import { pinPluginMcpFiles } from '../mcp-write';
import { portableHookProfile } from '../portable-hook-policy';
import { recordedPriorSource } from '../prior-source-proof';
import { CryptoHasher, spawnSync } from '../runtime';
import { PACKAGE_SEMANTICS, type PackageSemantic, type SourceType } from '../semantic-inventory';
import { homeRoot } from '../paths';
import { shouldNamespaceSkills, type SkillNamespaceOption } from '../skill-namespace';
import { namespaceStagedSkills } from '../skill-namespace-write';
import type { PluginSource, ResolvedSource } from '../source';
import {
  ANTIGRAVITY_OWNERSHIP_FILE,
  antigravity,
  antigravityMcpCandidates,
  antigravityPluginsDir,
  antigravityPluginsRootForTarget,
  antigravityProbePath,
  antigravityTargetProfile,
  antigravityVersionProbeCandidates,
  locateAntigravityProbeBinary,
} from './antigravity';
import { ANTIGRAVITY_HOOK_BASELINE_VERSION, hookAdapter as antigravityHookAdapter } from './antigravity-hooks';

const OWNERSHIP = ANTIGRAVITY_OWNERSHIP_FILE;
const ANTIGRAVITY_CLI_VERSION = ANTIGRAVITY_HOOK_BASELINE_VERSION;
const ANTIGRAVITY_DESKTOP_VERSION = '2.39.0';
const ANTIGRAVITY_DIRECTORY_SURFACE = 'directory';
const ANTIGRAVITY_EVIDENCE = ['docs/hosts/antigravity.md'] as const;
const RELOAD_REQUIRED: LifecycleReadbackData['transition'] = { requirement: 'reload', status: 'effective' };

const ALLOWED_PLUGIN_FIELDS = [
  'name',
  'description',
  'displayName',
  'version',
  'author',
  'homepage',
  'repository',
  'disabled',
  'logo',
  'suggestedPrompts',
] as const;

const MANIFEST_PRECEDENCE = [
  'plugin.json',
  '.plugin/plugin.json',
  '.claude-plugin/plugin.json',
  '.codex-plugin/plugin.json',
  '.cursor-plugin/plugin.json',
  '.omp-plugin/plugin.json',
  '.zcode-plugin/plugin.json',
] as const;

const SKIPPED_TOP_DIRS = new Set([
  '.git',
  '.plugin',
  '.claude-plugin',
  '.codex-plugin',
  '.cursor-plugin',
  '.omp-plugin',
  '.zcode-plugin',
]);

const SKIPPED_TOP_FILES = new Set([
  OWNERSHIP,
  'plugin.json',
  'plugnz.hooks.json',
  'plugnz.agents.json',
  '.mcp.json',
  'mcp.json',
  'mcp_config.json',
  'hooks.json',
]);

const NATIVE_HOOK_SIBLINGS = [
  '.claude-plugin/plugin.json',
  '.codex-plugin/plugin.json',
  '.zcode-plugin/plugin.json',
  'hooks/hooks.json',
  HOOK_CONFIG_FILE,
] as const;

const PORTABLE_HOOK_SIBLINGS = [
  '.claude-plugin/plugin.json',
  '.codex-plugin/plugin.json',
  '.zcode-plugin/plugin.json',
  'hooks/hooks.json',
] as const;

type Ownership = {
  source: string;
  pluginId: string;
  fingerprint: string;
  scopeId?: string;
  sourceType?: SourceType;
  sourceRevision?: string;
  sourceLocator?: string | null;
  proof?: 'created' | 'adopted';
};

const SUPPORTED_BASE_SEMANTICS = new Set<PackageSemantic>([
  'ordinary-skills',
  'mcp',
  'agents',
  'resources',
  'auto-update-control',
  'retirement',
  'retention-safety',
  'readback',
  'rollback',
  'activation-reload',
]);

function antigravitySemantics(extra: readonly PackageSemantic[] = []): Record<PackageSemantic, 'supported' | 'unsupported'> {
  const allowed = new Set([...SUPPORTED_BASE_SEMANTICS, ...extra]);
  return Object.fromEntries(
    PACKAGE_SEMANTICS.map((semantic) => [semantic, allowed.has(semantic) ? 'supported' : 'unsupported']),
  ) as Record<PackageSemantic, 'supported' | 'unsupported'>;
}

function antigravityOrdinaryProfile(version: string): CapabilityEvidenceProfile {
  return createCapabilityEvidenceProfile({
    host: 'antigravity',
    detectedVersion: version,
    sourceTypes: ['local', 'git'],
    operations: ['install', 'update', 'retire'],
    route: 'managed',
    operationStatus: 'supported',
    semantics: antigravitySemantics(),
    evidence: [...ANTIGRAVITY_EVIDENCE],
  });
}

function antigravityNativeHookProfile(version: string): CapabilityEvidenceProfile {
  return createCapabilityEvidenceProfile({
    host: 'antigravity',
    detectedVersion: version,
    packageFormat: 'native-hooks',
    sourceTypes: ['local', 'git'],
    operations: ['install', 'update', 'retire'],
    route: 'managed',
    operationStatus: 'supported',
    semantics: antigravitySemantics(['hooks']),
    hookPolicy: {
      manifestPrecedence: ['plugin.json', '.plugin/plugin.json'],
      siblingManifests: [...NATIVE_HOOK_SIBLINGS],
      supportedForms: ['antigravity-hooks'],
      supportedEvents: ['SessionStart', 'PreInvocation', 'PostInvocation', 'PreToolUse', 'PostToolUse', 'Stop'],
      supportedHandlerTypes: ['command'],
      matcherlessEvents: ['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop'],
      supportedMatcherKinds: ['all', 'literal-set', 'pattern'],
      unsupportedHandlerFacets: [
        'async-enabled',
        'async-non-boolean',
        'argv-invalid',
        'timeout-invalid',
        'status-message-invalid',
      ],
    },
    evidence: [...ANTIGRAVITY_EVIDENCE, 'docs/hooks.md'],
  });
}

function antigravityPortableHookProfile(version: string): CapabilityEvidenceProfile {
  const base = portableHookProfile(
    { ...antigravityHookAdapter, baselineVersion: version },
    'managed',
    ['install', 'update', 'retire'],
  );
  return createCapabilityEvidenceProfile({
    ...base,
    semantics: antigravitySemantics(['hooks']),
    hookPolicy: {
      ...base.hookPolicy!,
      siblingManifests: [...PORTABLE_HOOK_SIBLINGS],
    },
    evidence: [...ANTIGRAVITY_EVIDENCE, 'docs/hooks.md', 'docs/hooks-native-evidence.json'],
  });
}

const PROVEN_VERSIONS = [ANTIGRAVITY_CLI_VERSION, ANTIGRAVITY_DESKTOP_VERSION, ANTIGRAVITY_DIRECTORY_SURFACE] as const;

export const antigravityEvidenceProfiles: readonly CapabilityEvidenceProfile[] = Object.freeze(
  PROVEN_VERSIONS.flatMap((version) => [
    antigravityOrdinaryProfile(version),
    antigravityNativeHookProfile(version),
    antigravityPortableHookProfile(version),
  ]),
);

const antigravityLifecycleDefinition: LifecycleHostDefinition = {
  id: 'antigravity',
  evidenceProfiles: [...antigravityEvidenceProfiles],
  async probeVersion(target) {
    antigravityPluginsRootForTarget(target);
    return probeAntigravityVersion();
  },
  async observeTarget(target) {
    return observePluginsStore(target);
  },
  async observeNativeMutationScope() {
    return { kind: 'unavailable' };
  },
  async observeNativeProjection(request) {
    if ('snapshot' in request) {
      if (hasPortableHooksSelected(request.snapshot.packageRoot)) {
        preflightPortableHooks(antigravityHookAdapter, request.snapshot.packageRoot);
      }
      const proof = recordedPriorSource(request.snapshot);
      if (proof !== undefined) {
        const installed = request.targetObservation.installations.find((row) => row.nativeId === request.snapshot.nativeId);
        for (const root of installed?.contentRoots ?? []) {
          const marker = readOwnership(root.path);
          if (
            marker === null
            || !ownsNativeDirectory(marker.pluginId, proof.nativeId)
            || marker.scopeId !== proof.scopeId
            || marker.source !== proof.revision
            || marker.fingerprint !== proof.sourceFingerprint
            || marker.sourceType !== 'git'
            || marker.sourceRevision !== proof.revision
            || marker.sourceLocator != null
          ) {
            throw new Error('Antigravity historical Git marker does not match recorded prior Source proof');
          }
        }
      }
    }
    return { kind: 'unverified', reasonId: 'antigravity-local-directory-only' };
  },
  async revalidateTargetPrecondition(handle) {
    antigravityPluginsRootForTarget(handle.target);
    return {
      version: probeAntigravityVersion(),
      targetObservationId: createTargetInventoryObservation('antigravity', observePluginsStore(handle.target)).observationId,
    };
  },
  async stageActivation(request) {
    assertSafeIdentity(request.snapshot.nativeId);
    const preparation = lifecycleDir(request.snapshot.target, 'prepare', request.snapshot.attemptId, request.snapshot.operationId);
    const stagingRoot = resolve(join(preparation, 'stage'));
    rmSync(stagingRoot, { recursive: true, force: true });
    mkdirSync(preparation, { recursive: true });
    stagePlugin(request.snapshot.packageRoot, stagingRoot, request.snapshot.nativeId, request.snapshot.namespaceSkills);
    writeOwnership(stagingRoot, lifecycleMarker(request));
    return {
      stagingId: operationKey(request.snapshot.attemptId, request.snapshot.operationId),
      stagingRoot,
    };
  },
  async applyLifecycleDirectives() {
    return ['antigravity-local-no-native-updater'];
  },
  async applyPins(projection) {
    return applyRecordedPins(projection.stagingRoot, projection.pins);
  },
  async captureActivationPreparation(projection, projectedFingerprint) {
    const prior = projectReadback({
      adapterId: projection.adapterId,
      target: projection.target,
      scopeId: projection.scopeId,
      packageName: projection.packageName,
      nativeId: projection.nativeId,
      routeWhenAbsent: 'none',
    });
    const active = resolve(managedPluginDir(projection.target, projection.nativeId));
    return {
      prior,
      expected: {
        adapterId: projection.adapterId,
        target: projection.target,
        scopeId: projection.scopeId,
        packageName: projection.packageName,
        nativeId: projection.nativeId,
        route: projection.route,
        presence: 'present',
        enablement: 'enabled',
        activation: 'active',
        transition: RELOAD_REQUIRED,
        installedFingerprint: projectedFingerprint,
        contentRoots: [{ label: 'plugin', path: active, fingerprint: projectedFingerprint }],
        retention: prior.retention,
      },
      rollbackReference: captureRollback(projection.target, projection.attemptId, projection.operationId, projection.nativeId, prior),
      rollbackCoverageOperationIds: projection.affectedOperationIds,
    };
  },
  async captureDisablePreparation() {
    throw new Error('Antigravity plugin directory has no reversible disable switch');
  },
  async captureRetirementPreparation(request) {
    const prior = projectReadback({
      adapterId: 'antigravity',
      target: request.activation.target,
      scopeId: request.activation.scopeId,
      packageName: request.activation.packageName,
      nativeId: request.activation.nativeId,
      routeWhenAbsent: request.selection.route,
    });
    return {
      prior,
      rollbackReference: captureRollback(request.activation.target, request.attemptId, request.operationId, request.activation.nativeId, prior),
      rollbackCoverageOperationIds: request.selection.affectedOperationIds,
      transition: RELOAD_REQUIRED,
    };
  },
  async apply(prepared) {
    const handle = prepared.handle;
    const pluginsRoot = antigravityPluginsRootForTarget(handle.target);
    const target = managedPluginDir(handle.target, handle.nativeId);
    assertManagedDirectory(pluginsRoot, target);
    refuseForeignScope(target, handle.scopeId, handle.nativeId);
    if (existsSync(target) && fingerprintTree(target) === fingerprintTree(prepared.stagingRoot)) {
      return { receiptId: receipt('apply', handle), changed: false };
    }
    mkdirSync(pluginsRoot, { recursive: true });
    const stageParent = lifecycleDir(handle.target, 'prepare', handle.attemptId, handle.operationId);
    mkdirSync(stageParent, { recursive: true });
    const scratch = join(stageParent, 'apply-copy');
    rmSync(scratch, { recursive: true, force: true });
    try {
      cpSync(prepared.stagingRoot, scratch, { recursive: true });
      activate(scratch, target, stageParent).commit();
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    return { receiptId: receipt('apply', handle), changed: true };
  },
  async disable() {
    throw new Error('Antigravity plugin directory has no reversible disable switch');
  },
  async retire(prepared) {
    const handle = prepared.handle;
    const pluginsRoot = antigravityPluginsRootForTarget(handle.target);
    const target = managedPluginDir(handle.target, handle.nativeId);
    if (!existsSync(target) && !isSymlink(target)) return { receiptId: receipt('retire', handle), changed: false };
    assertManagedDirectory(pluginsRoot, target);
    refuseForeignScope(target, handle.scopeId, handle.nativeId);
    rmSync(target, { recursive: true, force: true });
    return { receiptId: receipt('retire', handle), changed: true };
  },
  async readback(handle) {
    return projectReadback({
      adapterId: handle.adapterId,
      target: handle.target,
      scopeId: handle.scopeId,
      packageName: handle.packageName,
      nativeId: handle.nativeId,
      routeWhenAbsent: absentRoute(handle.action, handle.route),
    });
  },
  async rollback(handle) {
    const priorPath = join(handle.rollbackReference, 'prior.json');
    const prior = JSON.parse(readFileSync(priorPath, 'utf8')) as LifecycleReadbackData;
    const pluginsRoot = antigravityPluginsRootForTarget(handle.target);
    const target = managedPluginDir(handle.target, handle.nativeId);
    const backup = join(handle.rollbackReference, 'active');
    const restore = prior.presence === 'present' && existsSync(backup);
    if (!restore) {
      if (prior.presence === 'present' || (!existsSync(target) && !isSymlink(target))) {
        return { receiptId: receipt('rollback', handle), changed: false };
      }
      assertManagedDirectory(pluginsRoot, target);
      refuseForeignScope(target, handle.scopeId, handle.nativeId);
      rmSync(target, { recursive: true, force: true });
      return { receiptId: receipt('rollback', handle), changed: true };
    }
    if (existsSync(target) || isSymlink(target)) {
      assertManagedDirectory(pluginsRoot, target);
      refuseForeignScope(target, handle.scopeId, handle.nativeId);
      if (fingerprintTree(target) === fingerprintTree(backup)) {
        return { receiptId: receipt('rollback', handle), changed: false };
      }
    }
    mkdirSync(pluginsRoot, { recursive: true });
    const stageParent = handle.rollbackReference;
    const scratch = join(stageParent, 'rollback-copy');
    rmSync(scratch, { recursive: true, force: true });
    try {
      cpSync(backup, scratch, { recursive: true });
      activate(scratch, target, stageParent).commit();
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    return { receiptId: receipt('rollback', handle), changed: true };
  },
  async cleanup(reference: CleanupReference, _disposition: CleanupDisposition) {
    rmSync(lifecycleDir(reference.target, 'prepare', reference.attemptId, reference.operationId), { recursive: true, force: true });
    rmSync(lifecycleDir(reference.target, 'rollback', reference.attemptId, reference.operationId), { recursive: true, force: true });
    return { cleanupId: `cleanup:${reference.attemptId}:${reference.operationId}`, completed: true };
  },
};

export const antigravityLifecycle = createLifecycleHostAdapter(antigravityLifecycleDefinition);

export const antigravityWriter: HostWriter = {
  ...antigravity,
  supportsAdoption: true,
  plannedNativeId: (plugin) => plugin.name,
  legacyNativeIds: (plugin) => plugin.marketplace === undefined ? [] : [`${plugin.name}@${plugin.marketplace}`],
  persistedNativeIdMayAlias: (persisted, requested) => {
    const name = persisted.split('@', 1)[0] ?? persisted;
    return requested !== persisted && (requested === name || requested.startsWith(`${name}@`));
  },
  async add(plugin: PluginSource, resolved: ResolvedSource, opts?: AddOptions): Promise<void | 'unchanged'> {
    const id = plugin.name;
    assertSafeIdentity(id);
    const ownershipId = plugin.marketplace === undefined ? id : `${id}@${plugin.marketplace}`;
    const root = antigravityPluginsDir();
    const target = join(root, id);
    assertManagedDirectory(root, target);

    const storeBase = dirname(root);
    if (!opts?.dryRun) mkdirSync(storeBase, { recursive: true });
    const stage = mkdtempSync(join(opts?.dryRun ? tmpdir() : storeBase, '.plgnz-antigravity-stage-'));
    try {
      stagePlugin(plugin.dir, stage, id, opts?.namespaceSkills);
      await pinPluginMcpFiles(stage, antigravityMcpCandidates(), { dryRun: false });
      writeOwnership(stage, { source: resolved.sourceUri, pluginId: ownershipId, fingerprint: plugin.contentFingerprint ?? '' });

      if (isSymlink(target)) {
        throw new Error(`Antigravity plugin ${id} is a symlink; refusing to modify unmanaged symlink`);
      }
      const marker = readOwnership(target);
      const lifecycleLocal = marker?.sourceType === 'local';
      const differentSource = marker !== null && marker.source !== resolved.sourceUri && !lifecycleLocal;
      if (marker !== null && (differentSource || !matchesOwnership(marker.pluginId, id, ownershipId))) {
        throw new Error(`Antigravity plugin ${id} belongs to another source; refusing to replace it`);
      }
      const identicalUnowned = existsSync(target) && marker === null && sameTree(stage, target);
      if (existsSync(target) && marker === null && !identicalUnowned) {
        if (!opts?.adoptExisting) {
          throw new Error(`Antigravity plugin ${id} is unowned and differs from the staged representation; pass --adopt-existing to take ownership explicitly`);
        }
        validateExistingIdentity(target, id, sourceVersion(plugin.dir));
      }

      const unchanged = marker !== null && marker.pluginId === ownershipId && marker.fingerprint === (plugin.contentFingerprint ?? '') && sameTree(stage, target);
      if (opts?.dryRun) {
        console.log(`[antigravity] would activate directory: ${target}`);
        return unchanged ? 'unchanged' : undefined;
      }
      if (unchanged) return 'unchanged';
      mkdirSync(root, { recursive: true });
      activate(stage, target, storeBase).commit();
      return;
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  },
  async pin(plugin: InstalledPlugin, opts?: PinOptions): Promise<PinOutcome> {
    if (plugin.path === undefined || isSymlink(plugin.path) || !existsSync(plugin.path)) return { changes: [], refusals: [] };
    return pinPluginMcpFiles(plugin.path, antigravityMcpCandidates(), opts);
  },
  async remove(id: string): Promise<void> {
    const root = antigravityPluginsDir();
    if (!existsSync(root)) return;
    const candidates = existsSync(join(root, id)) ? [id] : readdirSync(root).filter((entry) => entryMatchesRemoveId(root, entry, id));
    for (const entry of candidates) {
      const target = join(root, entry);
      if (isSymlink(target)) {
        throw new Error(`Antigravity plugin ${entry} is a symlink; refusing to remove unmanaged symlink`);
      }
      assertManagedDirectory(root, target);
      const marker = readOwnership(target);
      if (marker === null || !ownsNativeDirectory(marker.pluginId, entry)) {
        throw new Error(`Antigravity plugin ${entry} has no plgnz ownership marker; refusing to remove unowned plugin`);
      }
      rmSync(target, { recursive: true, force: true });
    }
  },
};

function entryMatchesRemoveId(root: string, entry: string, id: string): boolean {
  const dir = join(root, entry);
  if (isSymlink(dir)) return false;
  const marker = readOwnership(dir);
  return marker !== null && marker.pluginId === id;
}

function probeAntigravityVersion(): TargetVersionObservation {
  const located = locateAntigravityProbeBinary();
  if (located.kind === 'refused') return { kind: 'unknown' };
  if (located.kind === 'absent') return { kind: 'detected', version: ANTIGRAVITY_DIRECTORY_SURFACE, probeId: 'antigravity-directory' };
  for (const binary of antigravityVersionProbeCandidates()) {
    try {
      const result = spawnSync([binary, '--version'], {
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 10_000,
        env: { ...process.env, HOME: homeRoot(), PATH: antigravityProbePath() },
      });
      if (result.exitCode !== 0) continue;
      const version = parseAntigravityVersion(decodeStdout(result.stdout));
      if (version !== undefined) return { kind: 'detected', version, probeId: `antigravity-${version}` };
    } catch {
      continue;
    }
  }
  return { kind: 'unparseable' };
}

function parseAntigravityVersion(stdout: string): string | undefined {
  const line = stdout.split(/\r?\n/u).map((item) => item.trim()).find((item) => item.length > 0);
  if (line === undefined) return undefined;
  const branded = /^(?:antigravity|agy)\s+(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/iu.exec(line);
  if (branded?.[1] !== undefined) return branded[1];
  const bare = /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/u.exec(line);
  return bare?.[1];
}

function decodeStdout(bytes: Uint8Array): string {
  return [...bytes].map((byte) => String.fromCharCode(byte)).join('');
}

function observePluginsStore(target: LifecycleTargetIdentity): TargetInventoryData {
  const root = antigravityPluginsRootForTarget(target);
  if (!existsSync(root)) return { target, installations: [] };
  const installations: TargetInventoryData['installations'][number][] = [];
  for (const entry of readdirSync(root).sort()) {
    if (entry.startsWith('.')) continue;
    if (!validIdentity(entry)) continue;
    const dir = join(root, entry);
    const symlink = isSymlink(dir);
    if (!symlink) {
      try {
        if (!statSync(dir).isDirectory()) continue;
      } catch {
        continue;
      }
    }
    const installation = readObservedInstallation(target, entry, dir, symlink);
    if (installation !== undefined) installations.push(installation);
  }
  return { target, installations };
}

function readObservedInstallation(
  target: LifecycleTargetIdentity,
  entry: string,
  dir: string,
  symlink: boolean,
): TargetInventoryData['installations'][number] | undefined {
  if (symlink) {
    let readableDir = false;
    try {
      readableDir = statSync(dir).isDirectory();
    } catch {
      readableDir = false;
    }
    const linkTarget = readlinkSync(dir);
    const hasMarker = readableDir && existsSync(join(dir, OWNERSHIP));
    if (hasMarker) {
      return {
        nativeId: entry,
        packageName: safeManifestString(dir, 'name') ?? entry,
        ownership: { kind: 'ambiguous', proofIds: [`antigravity-symlink-${entry}`] },
        presence: 'present',
        enablement: 'unknown',
        activation: 'unknown',
        installedFingerprint: digestString(`symlink\0${entry}\0${linkTarget}`),
        installedVersion: safeManifestString(dir, 'version') ?? null,
        source: null,
        contentRoots: [{ label: 'plugin', path: resolve(dir), fingerprint: digestString(`symlink\0${entry}\0${linkTarget}`) }],
      };
    }
    if (!readableDir) return undefined;
    const digest = digestString(`unmanaged-symlink\0${entry}\0${linkTarget}`);
    return {
      nativeId: entry,
      packageName: safeManifestString(dir, 'name'),
      ownership: { kind: 'unmanaged' },
      presence: 'present',
      enablement: safeManifestDisabled(dir) ? 'disabled' : 'enabled',
      activation: 'active',
      installedFingerprint: digest,
      installedVersion: safeManifestString(dir, 'version') ?? null,
      source: null,
      contentRoots: [{ label: 'plugin', path: resolve(dir), fingerprint: digest }],
    };
  }

  const markerPath = join(dir, OWNERSHIP);
  if (!existsSync(markerPath)) {
    let digest: string;
    try {
      digest = fingerprintTree(dir);
    } catch {
      digest = digestString(`unmanaged-dir\0${entry}`);
    }
    return {
      nativeId: entry,
      packageName: safeManifestString(dir, 'name'),
      ownership: { kind: 'unmanaged' },
      presence: 'present',
      enablement: safeManifestDisabled(dir) ? 'disabled' : 'enabled',
      activation: 'active',
      installedFingerprint: digest,
      installedVersion: safeManifestString(dir, 'version') ?? null,
      source: null,
      contentRoots: [{ label: 'plugin', path: resolve(dir), fingerprint: digest }],
    };
  }

  let manifest: { name: string; version?: string; disabled?: boolean } | undefined;
  let marker: Ownership | null = null;
  let unreadable = false;
  try {
    manifest = parseManifest(join(dir, 'plugin.json'));
  } catch {
    unreadable = true;
  }
  try {
    marker = readOwnership(dir);
  } catch {
    unreadable = true;
  }
  let digest: string;
  try {
    digest = fingerprintTree(dir);
  } catch {
    unreadable = true;
    digest = digestString(`antigravity-unreadable\0${entry}`);
  }
  if (manifest === undefined || unreadable) {
    return {
      nativeId: entry,
      packageName: manifest?.name ?? null,
      ownership: { kind: 'ambiguous', proofIds: [`antigravity-unreadable-${entry}`] },
      presence: 'present',
      enablement: 'unknown',
      activation: 'unknown',
      installedFingerprint: digest,
      installedVersion: manifest?.version ?? null,
      source: null,
      contentRoots: [{ label: 'plugin', path: resolve(dir), fingerprint: digest }],
    };
  }
  const ownership = ownershipOf(target, entry, marker, digest, dir);
  return {
    nativeId: entry,
    packageName: manifest.name,
    ownership,
    ...(ownership.kind === 'owned' ? { observedRoute: 'managed' as const } : {}),
    presence: 'present',
    enablement: manifest.disabled === true ? 'disabled' : 'enabled',
    activation: 'active',
    installedFingerprint: digest,
    installedVersion: manifest.version ?? null,
    source: sourceOf(marker),
    contentRoots: [{ label: 'plugin', path: resolve(dir), fingerprint: digest }],
  };
}

function safeManifestString(dir: string, key: 'name' | 'version'): string | null {
  const parsed = readJson(join(dir, 'plugin.json'));
  const value = parsed?.[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function safeManifestDisabled(dir: string): boolean {
  const parsed = readJson(join(dir, 'plugin.json'));
  return parsed?.['disabled'] === true;
}

function ownershipOf(
  target: LifecycleTargetIdentity,
  nativeId: string,
  marker: Ownership | null,
  installedFingerprint: string,
  installedRoot: string,
): TargetOwnershipObservation {
  if (marker === null) return { kind: 'unmanaged' };
  if (!ownsNativeDirectory(marker.pluginId, nativeId)) {
    return { kind: 'ambiguous', proofIds: [`antigravity-marker-${nativeId}`] };
  }
  const scopeId = marker.scopeId ?? resolveLegacyV1MarkerScopeId({
    target,
    nativeId,
    marker,
    installedFingerprint,
    installedRoot,
    matchesPluginId: ownsNativeDirectory,
  });
  if (scopeId === undefined) return { kind: 'unmanaged' };
  return {
    kind: 'owned',
    proof: marker.proof === 'adopted' ? 'adopted' : 'created',
    scopeId,
    proofId: `antigravity-${nativeId}-${scopeId}`,
  };
}

function sourceOf(marker: Ownership | null): TargetInventoryData['installations'][number]['source'] {
  if (marker?.sourceType === undefined || marker.sourceRevision === undefined) return null;
  switch (marker.sourceType) {
    case 'local':
      return { type: 'local', immutableRevision: marker.sourceRevision, locator: null };
    case 'git':
      return { type: 'git', immutableRevision: marker.sourceRevision, locator: marker.sourceLocator ?? null };
  }
}

function lifecycleMarker(request: {
  snapshot: {
    nativeId: string;
    collectionName?: string;
    scopeId: string;
    sourceType: SourceType;
    immutableRevision: string;
    packageFingerprint: string;
    nativeGit?: { locator: string };
  };
}): Ownership {
  const locator = request.snapshot.nativeGit?.locator ?? null;
  const qualifiedId = request.snapshot.collectionName === undefined
    ? request.snapshot.nativeId
    : `${request.snapshot.nativeId}@${request.snapshot.collectionName}`;
  return {
    source: locator ?? request.snapshot.immutableRevision,
    pluginId: ownsNativeDirectory(qualifiedId, request.snapshot.nativeId) ? qualifiedId : request.snapshot.nativeId,
    fingerprint: request.snapshot.packageFingerprint,
    scopeId: request.snapshot.scopeId,
    sourceType: request.snapshot.sourceType,
    sourceRevision: request.snapshot.immutableRevision,
    sourceLocator: request.snapshot.sourceType === 'local' ? null : locator,
    proof: 'created',
  };
}

function stagePlugin(
  sourceDir: string,
  stagingRoot: string,
  nativeId: string,
  namespaceSkills?: SkillNamespaceOption,
): void {
  assertNoSymlinks(sourceDir);
  mkdirSync(stagingRoot, { recursive: true });

  const nativeRootHooks = existsSync(join(sourceDir, 'hooks.json')) && !manifestHooksTargetsRootHooksJson(sourceDir);
  const portableHooks = !nativeRootHooks && existsSync(join(sourceDir, HOOK_CONFIG_FILE));
  const dropForeignHooksJson = nativeRootHooks || portableHooks;

  copyTreeForAntigravity(sourceDir, stagingRoot, { nativeRootHooks, dropForeignHooksJson }, '');

  if (shouldNamespaceSkills(namespaceSkills, true)) {
    namespaceStagedSkills(stagingRoot, nativeId);
  }

  const normalizedManifest = buildFilteredAntigravityManifest(sourceDir, nativeId);
  writeFileSync(join(stagingRoot, 'plugin.json'), `${JSON.stringify(normalizedManifest, null, 2)}\n`);

  const normalizedMcp = buildNormalizedMcpConfig(sourceDir);
  if (normalizedMcp !== undefined) {
    writeFileSync(join(stagingRoot, 'mcp_config.json'), `${JSON.stringify({ mcpServers: normalizedMcp }, null, 2)}\n`);
  }

  if (portableHooks) {
    const config = readHookConfig(sourceDir);
    if (config === undefined) throw new Error(`Antigravity portable hooks require ${HOOK_CONFIG_FILE}`);
    emitHooksToDirectory(antigravityHookAdapter, config, stagingRoot);
  }
}

function copyTreeForAntigravity(
  fromDir: string,
  toDir: string,
  options: { nativeRootHooks: boolean; dropForeignHooksJson: boolean },
  prefix: string,
): void {
  mkdirSync(toDir, { recursive: true });
  for (const name of readdirSync(fromDir).sort()) {
    const rel = prefix === '' ? name : `${prefix}/${name}`;
    const from = join(fromDir, name);
    const to = join(toDir, name);
    const stat = lstatSync(from);
    if (stat.isSymbolicLink()) throw new Error(`Antigravity plugin source contains symlink: ${from}`);
    if (prefix === '' && stat.isDirectory() && SKIPPED_TOP_DIRS.has(name)) continue;
    if (prefix === '' && stat.isFile()) {
      if (name === 'hooks.json') {
        if (!options.nativeRootHooks) continue;
      } else if (SKIPPED_TOP_FILES.has(name)) {
        continue;
      }
    }
    if (rel === 'hooks/hooks.json' && options.dropForeignHooksJson) continue;

    if (stat.isDirectory()) {
      copyTreeForAntigravity(from, to, options, rel);
    } else if (stat.isFile()) {
      if (isRuleMarkdownPath(rel)) {
        const stripped = stripLeadingFrontmatter(readFileSync(from, 'utf8'));
        writeFileSync(to, stripped);
      } else {
        cpSync(from, to);
        if (stat.mode & 0o111) chmodSync(to, stat.mode & 0o777);
      }
    } else {
      throw new Error(`Antigravity plugin source contains unsupported entry: ${from}`);
    }
  }
}

function isRuleMarkdownPath(rel: string): boolean {
  return rel === 'rules/AGENTS.md' || (rel.startsWith('rules/') && rel.endsWith('.md'));
}

function stripLeadingFrontmatter(raw: string): string {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(raw);
  if (!match || !/^[A-Za-z0-9_-]+:/mu.test(match[1] ?? '')) return raw;
  return raw.slice(match[0].length);
}

function buildFilteredAntigravityManifest(sourceDir: string, nativeId: string): Record<string, unknown> {
  let base: Record<string, unknown> | undefined;
  for (const rel of MANIFEST_PRECEDENCE) {
    const file = join(sourceDir, rel);
    if (!existsSync(file)) continue;
    const parsed = parseRawObject(file, 'Antigravity plugin manifest');
    base = parsed;
    break;
  }
  const out: Record<string, unknown> = {};
  if (base !== undefined) {
    for (const key of ALLOWED_PLUGIN_FIELDS) {
      if (base[key] !== undefined) out[key] = base[key];
    }
  }
  if (typeof out['name'] !== 'string' || !validIdentity(out['name'])) {
    out['name'] = nativeId;
  }
  return out;
}

function buildNormalizedMcpConfig(sourceDir: string): Record<string, Record<string, unknown>> | undefined {
  const nativeFile = join(sourceDir, 'mcp_config.json');
  if (existsSync(nativeFile)) {
    const parsed = parseRawObject(nativeFile, 'Antigravity mcp_config.json');
    const servers = parsed['mcpServers'];
    if (typeof servers !== 'object' || servers === null || Array.isArray(servers)) {
      throw new Error(`Antigravity mcp_config.json must declare a mcpServers object: ${nativeFile}`);
    }
    return normalizeMcpServerMap(servers as Record<string, unknown>, nativeFile);
  }

  const rawServers: Record<string, RawServerDef> = {};
  let foundAny = false;
  for (const rel of ['.mcp.json', 'mcp.json']) {
    const file = join(sourceDir, rel);
    if (!existsSync(file)) continue;
    const servers = specMcpServers(file);
    if (servers === null) continue;
    foundAny = true;
    for (const [name, def] of Object.entries(servers)) {
      if (!Object.hasOwn(rawServers, name)) rawServers[name] = def;
    }
  }
  if (!foundAny) {
    const candidates: PluginMcpCandidate[] = [
      { kind: 'inline', manifest: 'plugin.json' },
      { kind: 'inline', manifest: '.plugin/plugin.json' },
      { kind: 'inline', manifest: '.claude-plugin/plugin.json' },
      { kind: 'inline', manifest: '.codex-plugin/plugin.json' },
      { kind: 'inline', manifest: '.zcode-plugin/plugin.json' },
    ];
    for (const entry of collectPluginServers('antigravity', sourceDir, candidates)) {
      foundAny = true;
      rawServers[entry.name] = {
        ...(entry.transport === 'http' ? { type: 'http' } : { command: entry.command }),
        ...(entry.args !== undefined ? { args: entry.args } : {}),
        ...(entry.enabled === false ? { disabled: true } : {}),
      };
    }
  }
  if (!foundAny) return undefined;
  return normalizeMcpServerMap(rawServers, sourceDir);
}

function normalizeMcpServerMap(servers: Record<string, unknown>, label: string): Record<string, Record<string, unknown>> {
  const normalized: Record<string, Record<string, unknown>> = {};
  for (const [name, raw] of Object.entries(servers)) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new Error(`Antigravity MCP server '${name}' in ${label} must be an object`);
    }
    const def = raw as Record<string, unknown>;
    const type = typeof def['type'] === 'string' ? def['type'] : undefined;
    if (type === 'sse') {
      throw new Error(`Antigravity does not support legacy HTTP+SSE MCP transport for server '${name}'`);
    }
    const url = typeof def['url'] === 'string'
      ? def['url']
      : typeof def['serverUrl'] === 'string'
        ? def['serverUrl']
        : undefined;
    if (url !== undefined || type === 'http' || type === 'streamable-http') {
      if (url === undefined || url.length === 0) {
        throw new Error(`Antigravity HTTP MCP server '${name}' in ${label} requires 'url'`);
      }
      normalized[name] = {
        url,
        ...(def['headers'] !== undefined ? { headers: def['headers'] } : {}),
        ...(def['disabled'] !== undefined ? { disabled: def['disabled'] } : {}),
        ...(def['disabledTools'] !== undefined ? { disabledTools: def['disabledTools'] } : {}),
      };
      continue;
    }
    if (typeof def['command'] === 'string' && def['command'].length > 0) {
      normalized[name] = {
        command: def['command'],
        ...(def['args'] !== undefined ? { args: def['args'] } : {}),
        ...(def['env'] !== undefined ? { env: def['env'] } : {}),
        ...(def['cwd'] !== undefined ? { cwd: def['cwd'] } : {}),
        ...(def['disabled'] !== undefined ? { disabled: def['disabled'] } : {}),
        ...(def['disabledTools'] !== undefined ? { disabledTools: def['disabledTools'] } : {}),
      };
      continue;
    }
    throw new Error(`Antigravity MCP server '${name}' in ${label} must define 'command' (stdio) or 'url' (Streamable HTTP)`);
  }
  return normalized;
}

function manifestHooksTargetsRootHooksJson(sourceDir: string): boolean {
  for (const rel of ['.claude-plugin/plugin.json', '.codex-plugin/plugin.json', '.zcode-plugin/plugin.json']) {
    const parsed = readJson(join(sourceDir, rel));
    const hooks = parsed?.['hooks'];
    if (typeof hooks === 'string' && (hooks === './hooks.json' || hooks === 'hooks.json')) return true;
    if (Array.isArray(hooks) && hooks.some((item) => item === './hooks.json' || item === 'hooks.json')) return true;
  }
  return false;
}

function hasPortableHooksSelected(sourceDir: string): boolean {
  const nativeRootHooks = existsSync(join(sourceDir, 'hooks.json')) && !manifestHooksTargetsRootHooksJson(sourceDir);
  return !nativeRootHooks && existsSync(join(sourceDir, HOOK_CONFIG_FILE));
}

function applyRecordedPins(stage: string, pins: readonly { server: string; executable: string }[]): string[] {
  for (const pin of pins) {
    let found = false;
    for (const file of [join(stage, 'mcp_config.json'), join(stage, '.mcp.json'), join(stage, 'mcp.json')]) {
      if (!existsSync(file)) continue;
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue;
      const servers = (parsed as Record<string, unknown>)['mcpServers'];
      if (typeof servers !== 'object' || servers === null || Array.isArray(servers)) continue;
      const definition = (servers as Record<string, unknown>)[pin.server];
      if (typeof definition !== 'object' || definition === null || Array.isArray(definition)) continue;
      if (typeof (definition as Record<string, unknown>)['command'] !== 'string') continue;
      (definition as Record<string, unknown>)['command'] = pin.executable;
      writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`);
      found = true;
    }
    if (!found) throw new Error(`Antigravity pin server is absent from the staged projection: ${pin.server}`);
  }
  return pins.map((pin) => pin.server);
}

function parseRawObject(path: string, label: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`invalid ${label}: ${path} (${(error as Error).message})`);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`invalid ${label}: ${path}`);
  }
  return value as Record<string, unknown>;
}

function parseManifest(path: string): { name: string; version?: string; disabled?: boolean } {
  const record = parseRawObject(path, 'Antigravity plugin manifest');
  if (typeof record['name'] !== 'string' || !validIdentity(record['name'])) {
    throw new Error(`invalid Antigravity plugin manifest identity: ${path}`);
  }
  if (record['version'] !== undefined && typeof record['version'] !== 'string') {
    throw new Error(`invalid Antigravity plugin manifest version: ${path}`);
  }
  if (record['disabled'] !== undefined && typeof record['disabled'] !== 'boolean') {
    throw new Error(`invalid Antigravity plugin manifest disabled flag: ${path}`);
  }
  return {
    name: record['name'],
    ...(typeof record['version'] === 'string' ? { version: record['version'] } : {}),
    ...(typeof record['disabled'] === 'boolean' ? { disabled: record['disabled'] } : {}),
  };
}

function sourceVersion(root: string): string | undefined {
  for (const rel of MANIFEST_PRECEDENCE) {
    const file = join(root, rel);
    if (!existsSync(file)) continue;
    const parsed = parseManifest(file);
    return parsed.version;
  }
  return undefined;
}

function validateExistingIdentity(target: string, expectedName: string, expectedVersion: string | undefined): void {
  const manifest = join(target, 'plugin.json');
  if (!existsSync(manifest)) throw new Error(`unowned Antigravity plugin has no plugin.json: ${target}`);
  const parsed = parseManifest(manifest);
  if (parsed.name !== expectedName || parsed.version !== expectedVersion) {
    throw new Error(`unowned Antigravity plugin identity does not match ${expectedName}`);
  }
}

function readOwnership(target: string): Ownership | null {
  const marker = join(target, OWNERSHIP);
  if (!existsSync(marker)) return null;
  try {
    const value: unknown = JSON.parse(readFileSync(marker, 'utf8'));
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('marker must be an object');
    const record = value as Record<string, unknown>;
    if (typeof record['source'] !== 'string' || typeof record['pluginId'] !== 'string' || typeof record['fingerprint'] !== 'string') {
      throw new Error('marker fields are invalid');
    }
    const ownership: Ownership = {
      source: record['source'],
      pluginId: record['pluginId'],
      fingerprint: record['fingerprint'],
    };
    const scopeId = optionalMarkerString(record, 'scopeId');
    if (scopeId !== undefined) ownership.scopeId = scopeId;
    const sourceRevision = optionalMarkerString(record, 'sourceRevision');
    if (sourceRevision !== undefined) ownership.sourceRevision = sourceRevision;
    if (record['sourceType'] !== undefined) ownership.sourceType = markerSourceType(record['sourceType']);
    if (record['sourceLocator'] === null) ownership.sourceLocator = null;
    else if (typeof record['sourceLocator'] === 'string') ownership.sourceLocator = record['sourceLocator'];
    else if (record['sourceLocator'] !== undefined) throw new Error('marker fields are invalid');
    if (record['proof'] !== undefined) ownership.proof = markerProof(record['proof']);
    return ownership;
  } catch (error) {
    throw new Error(`invalid plgnz ownership marker: ${marker} (${(error as Error).message})`);
  }
}

function writeOwnership(stage: string, ownership: Ownership): void {
  writeFileSync(join(stage, OWNERSHIP), JSON.stringify(ownership));
}

function matchesOwnership(markerId: string, nativeId: string, ownershipId: string): boolean {
  return markerId === nativeId || markerId === ownershipId;
}

function ownsNativeDirectory(markerId: string, nativeId: string): boolean {
  if (markerId === nativeId) return true;
  const prefix = `${nativeId}@`;
  return markerId.startsWith(prefix) && validIdentity(markerId.slice(prefix.length));
}

function activate(stage: string, target: string, scratchBase: string): { commit(): void } {
  if (!existsSync(target) && !isSymlink(target)) {
    renameSync(stage, target);
    return { commit: () => {} };
  }
  mkdirSync(scratchBase, { recursive: true });
  const backupRoot = mkdtempSync(join(scratchBase, '.plgnz-antigravity-backup-'));
  const backup = join(backupRoot, 'previous');
  renameSync(target, backup);
  try {
    renameSync(stage, target);
  } catch (error) {
    renameSync(backup, target);
    rmSync(backupRoot, { recursive: true, force: true });
    throw error;
  }
  return { commit: () => rmSync(backupRoot, { recursive: true, force: true }) };
}

function refuseForeignScope(target: string, scopeId: string, nativeId: string): void {
  if (isSymlink(target)) {
    throw new Error(`Antigravity plugin '${nativeId}' is a symlink; refusing unmanaged target mutation`);
  }
  if (!existsSync(target)) return;
  const marker = readOwnership(target);
  if (marker === null || !ownsNativeDirectory(marker.pluginId, nativeId)) {
    throw new Error(`Antigravity plugin '${nativeId}' is not owned by plgnz`);
  }
  if (marker.scopeId !== undefined && marker.scopeId !== scopeId) {
    throw new Error(`Antigravity plugin '${nativeId}' belongs to scope '${marker.scopeId}', not '${scopeId}'`);
  }
}

function projectReadback(identity: {
  adapterId: string;
  target: LifecycleTargetIdentity;
  scopeId: string;
  packageName: string;
  nativeId: string;
  routeWhenAbsent: LifecycleReadbackData['route'];
}): LifecycleReadbackData {
  const retention = {
    pluginData: retainedResource(identity.target, identity.nativeId, 'data'),
    inactiveMetadata: retainedResource(identity.target, identity.nativeId, 'metadata'),
  };
  const dir = managedPluginDir(identity.target, identity.nativeId);
  if (!existsSync(dir)) {
    return {
      adapterId: identity.adapterId,
      target: identity.target,
      scopeId: identity.scopeId,
      packageName: identity.packageName,
      nativeId: identity.nativeId,
      route: identity.routeWhenAbsent,
      presence: 'absent',
      enablement: 'disabled',
      activation: 'inactive',
      transition: RELOAD_REQUIRED,
      installedFingerprint: null,
      contentRoots: [],
      retention,
    };
  }
  const digest = fingerprintTree(dir);
  const disabled = safeManifestDisabled(dir);
  return {
    adapterId: identity.adapterId,
    target: identity.target,
    scopeId: identity.scopeId,
    packageName: identity.packageName,
    nativeId: identity.nativeId,
    route: 'managed',
    presence: 'present',
    enablement: disabled ? 'disabled' : 'enabled',
    activation: 'active',
    transition: RELOAD_REQUIRED,
    installedFingerprint: digest,
    contentRoots: [{ label: 'plugin', path: resolve(dir), fingerprint: digest }],
    retention,
  };
}

function retainedResource(
  target: LifecycleTargetIdentity,
  nativeId: string,
  kind: 'data' | 'metadata',
): LifecycleReadbackData['retention']['pluginData'] {
  const dir = retentionDir(target, nativeId, kind);
  if (!existsSync(dir)) return { state: 'absent', fingerprint: null };
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`Antigravity retained ${kind} is not a directory: ${dir}`);
  return { state: 'present', fingerprint: fingerprintTree(dir) };
}

function retentionDir(target: LifecycleTargetIdentity, nativeId: string, kind: 'data' | 'metadata'): string {
  assertSafeIdentity(nativeId);
  const storeRoot = resolve(dirname(antigravityPluginsRootForTarget(target)));
  const dir = resolve(join(storeRoot, '.plgnz-antigravity-retained', nativeId, kind));
  if (dir !== storeRoot && !dir.startsWith(`${storeRoot}/`)) throw new Error(`Antigravity retention path escapes its store: ${dir}`);
  return dir;
}

function captureRollback(
  target: LifecycleTargetIdentity,
  attemptId: string,
  operationId: string,
  nativeId: string,
  prior: LifecycleReadbackData,
): string {
  const reference = lifecycleDir(target, 'rollback', attemptId, operationId);
  rmSync(reference, { recursive: true, force: true });
  mkdirSync(reference, { recursive: true });
  const active = managedPluginDir(target, nativeId);
  if (existsSync(active) && !isSymlink(active)) cpSync(active, join(reference, 'active'), { recursive: true });
  writeFileSync(join(reference, 'prior.json'), `${JSON.stringify(prior)}\n`);
  return reference;
}

function managedPluginDir(target: LifecycleTargetIdentity, nativeId: string): string {
  assertSafeIdentity(nativeId);
  const root = antigravityPluginsRootForTarget(target);
  const dir = join(root, nativeId);
  assertManagedDirectory(root, dir);
  return dir;
}

function lifecycleDir(
  target: LifecycleTargetIdentity,
  kind: 'prepare' | 'rollback',
  attemptId: string,
  operationId: string,
): string {
  const storeRoot = resolve(dirname(antigravityPluginsRootForTarget(target)));
  return resolve(join(storeRoot, '.plgnz-antigravity-lifecycle', kind, operationKey(attemptId, operationId)));
}

function operationKey(attemptId: string, operationId: string): string {
  const hash = new CryptoHasher('sha256');
  hash.update(attemptId);
  hash.update('\0');
  hash.update(operationId);
  return hash.digest('hex').slice(0, 24);
}

function receipt(verb: string, handle: DurableLifecycleOperation): string {
  return `antigravity:${verb}:${handle.operationId}`;
}

function absentRoute(action: DurableLifecycleOperation['action'], route: DurableLifecycleOperation['route']): LifecycleReadbackData['route'] {
  switch (action) {
    case 'remove':
    case 'retire-orphan':
      return route;
    case 'install':
    case 'update':
    case 'route-migrate':
    case 'disable-nonconforming':
      return 'none';
    default: {
      const unreachable: never = action;
      throw new Error(`unsupported antigravity lifecycle action: ${String(unreachable)}`);
    }
  }
}

function sameTree(left: string, right: string): boolean {
  if (!existsSync(right)) return false;
  const entries = (root: string): string[] => {
    const out: string[] = [];
    const walk = (dir: string, prefix: string): void => {
      for (const name of readdirSync(dir).sort()) {
        if (name === OWNERSHIP) continue;
        const path = join(dir, name);
        const rel = prefix === '' ? name : `${prefix}/${name}`;
        const stat = lstatSync(path);
        if (stat.isSymbolicLink()) throw new Error(`Antigravity managed plugin contains symlink: ${path}`);
        if (stat.isDirectory()) walk(path, rel);
        else if (stat.isFile()) out.push(`${rel}:${digestFile(path)}`);
        else throw new Error(`Antigravity managed plugin contains unsupported file: ${path}`);
      }
    };
    walk(root, '');
    return out;
  };
  return JSON.stringify(entries(left)) === JSON.stringify(entries(right));
}

function digestFile(path: string): string {
  const read = readFileSync as unknown as (file: string) => Uint8Array;
  return new CryptoHasher('sha256').update(read(path)).digest('hex');
}

function digestString(value: string): string {
  return new CryptoHasher('sha256').update(value).digest('hex');
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function assertManagedDirectory(pluginsRoot: string, target: string): void {
  const resolvedRoot = resolve(pluginsRoot);
  const resolvedTarget = resolve(target);
  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(`${resolvedRoot}/`)) {
    throw new Error(`Antigravity managed path escapes its store: ${target}`);
  }
  const storeRoot = resolve(dirname(resolvedRoot));
  let current = storeRoot;
  for (const part of resolvedTarget.slice(storeRoot.length).split('/').filter(Boolean)) {
    if (existsSync(current) || isSymlink(current)) assertDirectoryNotLink(current);
    current = join(current, part);
  }
  if (existsSync(current) || isSymlink(current)) assertDirectoryNotLink(current);
}

function assertDirectoryNotLink(path: string): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) throw new Error(`Antigravity managed path component is a symlink: ${path}`);
  if (!stat.isDirectory()) throw new Error(`Antigravity managed path component is not a directory: ${path}`);
}

function assertNoSymlinks(root: string): void {
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) throw new Error(`Antigravity plugin source contains symlink: ${path}`);
      if (stat.isDirectory()) walk(path);
    }
  };
  walk(root);
}

function assertSafeIdentity(id: string): void {
  if (!validIdentity(id)) throw new Error(`unsafe Antigravity plugin identity: ${id}`);
}

function validIdentity(id: string): boolean {
  return /^[a-z0-9][a-z0-9._-]*$/iu.test(id);
}

function optionalMarkerString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0) throw new Error('marker fields are invalid');
  return value;
}

function markerSourceType(value: unknown): SourceType {
  if (value === 'local' || value === 'git') return value;
  throw new Error('marker fields are invalid');
}

function markerProof(value: unknown): 'created' | 'adopted' {
  if (value === 'created' || value === 'adopted') return value;
  throw new Error('marker fields are invalid');
}

export { antigravityTargetProfile };
