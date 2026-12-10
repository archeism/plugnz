/**
 * Pi 1.9.0 owned package writer: compiles any non-empty combination of
 * `{skills, mcp, portableHooks}` into one Pi Package under
 * `~/.pi/agent/.plgnz/packages/<hash>` registered in `~/.pi/agent/settings.json`
 * `"packages"`, while preserving Pi 1.1.0 portable-hook compatibility, loud
 * agent exclusion, and safe legacy `"extensions"` / standalone migration & removal.
 */
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import type { AddDisposition, AddOptions, HostWriter, IgnoredAddComponent, InstalledPlugin, RemoveOptions } from '../host';
import type { PluginSource, ResolvedSource } from '../source';
import { HOOK_CONFIG_FILE, HOOK_EVENTS, hookEffectGap, readHookConfig, validateHookConfig, type HookConfig } from '../hooks';
import { hookRuntimeSource } from '../hook-build';
import { CompatibilityError } from '../compatibility';
import {
  admitPackageSemanticsFromProfiles,
  createCapabilityEvidenceProfile,
  PackageCapabilityError,
  type CapabilityEvidenceProfile,
  type CapabilityStatus,
  type PackageAdmission,
} from '../capability-evidence';
import { createDeploymentScopeIdentity } from '../deployment-scope';
import { resolveLegacyV1MarkerScopeId } from '../legacy-claim-ownership';
import type {
  ActivationTransitionObservation,
  CleanupDisposition,
  DurableLifecycleOperation,
  LifecycleHostAdapter,
  LifecycleHostDefinition,
  LifecycleReadbackData,
  LifecycleTargetIdentity,
  MutationResultData,
  RetirementPreparationCapture,
  TargetInstallationData,
  TargetInventoryData,
  TargetVersionObservation,
} from '../lifecycle-host';
import { createLifecycleReason } from '../lifecycle-report';
import { createLifecycleHostAdapter, createTargetInventoryObservation, selectLifecycleRoute } from '../lifecycle-runtime';
import { recordedPriorSource } from '../prior-source-proof';
import { CryptoHasher, spawnSync } from '../runtime';
import {
  inventoryPackageSemantics,
  inventoryWithoutIgnoredComponents,
  openingFrontmatter,
  PACKAGE_SEMANTICS,
  requiredSemanticsForOperation,
  type PackageSemantic,
  type PackageSemanticInventory,
} from '../semantic-inventory';
import { readLifecycleState } from '../state';
import { PORTABLE_AGENTS_FILE, planPortableAgents } from '../portable-agents';
import { fingerprintSourceTree, fingerprintTree } from '../fingerprint';
import {
  NATIVE_HOOK_MARKER,
  hookPackagePath,
  readHookOwner,
  type NativeHookOwner,
} from '../native-hook-store';
import { probeBinaryVersion } from '../native-hook-writer';
import { assertNoAgentManifestDeclarations } from './agent-exclusion';
import {
  assertPiPath,
  parsePiSettingsDocument,
  pi,
  piHookStore,
  piPackagePath,
  piPackagesDir,
  piRoot,
  piSettingsHasPackage,
  piSettingsPackageMatches,
  piSettingsPath,
  readLegacyPiSkillOwner,
  readPiSettingsText,
  resolvePiBin,
  skillsDir,
} from './pi';
import { emitPiExtension, hookAdapter } from './pi-hooks';
import { readPiPackageMcpServers } from './pi-mcp';
import { piWriter } from './pi-writer';

declare const TextDecoder: { new (): { decode(input: Uint8Array): string } };

const AGENTS = 'agents';
const SIBLING_HOOK_MANIFESTS = ['.claude-plugin/plugin.json', '.codex-plugin/plugin.json', '.zcode-plugin/plugin.json', 'hooks.json'] as const;
const OPENING_FRONTMATTER_RE = /^(\uFEFF)?---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)([\s\S]*)$/u;

const pi110Supported = new Set<PackageSemantic>([
  'hooks', 'resources', 'auto-update-control', 'readback', 'rollback',
  'activation-reload', 'retirement', 'retention-safety',
]);

const pi190Supported = new Set<PackageSemantic>([
  'ordinary-skills', 'mcp', 'hooks', 'model-invocation-control', 'resources',
  'auto-update-control', 'readback', 'rollback', 'activation-reload',
  'retirement', 'retention-safety',
]);

const pi110HookProfile: CapabilityEvidenceProfile = createCapabilityEvidenceProfile({
  host: 'pi',
  detectedVersion: '1.1.0',
  packageFormat: 'portable-hooks',
  sourceTypes: ['local', 'git'],
  operations: ['install', 'update', 'retire'],
  route: 'managed',
  operationStatus: 'supported',
  semantics: Object.fromEntries(PACKAGE_SEMANTICS.map(semantic => [
    semantic, pi110Supported.has(semantic) ? 'supported' : 'unsupported',
  ])) as Record<PackageSemantic, CapabilityStatus>,
  hookPolicy: {
    supportedEffects: {
      'session.start': { context: true, continue: false, deny: false },
      'tool.before': { context: true, continue: false, deny: false },
      'tool.after': { context: true, continue: false, deny: false },
      'turn.stop': { context: true, continue: true, deny: false },
    },
    manifestPrecedence: ['plugin.json', '.plugin/plugin.json', ...SIBLING_HOOK_MANIFESTS],
    supportedForms: ['portable-hooks'],
    supportedEvents: ['session.start', 'tool.before', 'tool.after', 'turn.stop'],
    supportedHandlerTypes: ['command'],
    matcherlessEvents: ['session.start', 'turn.stop'],
    supportedMatcherKinds: ['all', 'literal-set'],
    unsupportedHandlerFacets: ['async-enabled', 'async-non-boolean', 'argv-invalid', 'timeout-invalid', 'status-message-invalid'],
  },
  evidence: ['docs/hooks.md', 'docs/hooks-native-evidence.json'],
});

const pi190HookEffects = Object.fromEntries(
  HOOK_EVENTS.map(event => {
    const cap = hookAdapter.capabilities[event]!;
    return [event, { context: cap.context, continue: cap.continue, deny: cap.deny ?? false }];
  }),
);

export const pi190HookProfile: CapabilityEvidenceProfile = createCapabilityEvidenceProfile({
  host: 'pi',
  detectedVersion: '1.9.0',
  packageFormat: 'portable-hooks',
  sourceTypes: ['local', 'git'],
  operations: ['install', 'update', 'retire'],
  route: 'managed',
  operationStatus: 'supported',
  semantics: Object.fromEntries(PACKAGE_SEMANTICS.map(semantic => [
    semantic, pi190Supported.has(semantic) ? 'supported' : 'unsupported',
  ])) as Record<PackageSemantic, CapabilityStatus>,
  hookPolicy: {
    supportedEffects: pi190HookEffects,
    manifestPrecedence: ['plugin.json', '.plugin/plugin.json'],
    siblingManifests: [...SIBLING_HOOK_MANIFESTS],
    supportedForms: ['portable-hooks'],
    supportedEvents: HOOK_EVENTS,
    supportedHandlerTypes: ['command'],
    matcherlessEvents: ['session.start', 'prompt.submit', 'turn.stop'],
    supportedMatcherKinds: ['all', 'literal-set'],
    unsupportedHandlerFacets: ['async-enabled', 'async-non-boolean', 'argv-invalid', 'timeout-invalid', 'status-message-invalid'],
  },
  evidence: ['docs/hosts/pi.md', 'docs/hooks.md', 'docs/evidence/pi-1.9.0-packages-and-hooks-20261210.json'],
});

export const pi190PackageProfile: CapabilityEvidenceProfile = createCapabilityEvidenceProfile({
  host: 'pi',
  detectedVersion: '1.9.0',
  sourceTypes: ['local', 'git'],
  operations: ['install', 'update', 'retire'],
  route: 'managed',
  operationStatus: 'supported',
  semantics: Object.fromEntries(PACKAGE_SEMANTICS.map(semantic => [
    semantic, pi190Supported.has(semantic) ? 'supported' : 'unsupported',
  ])) as Record<PackageSemantic, CapabilityStatus>,
  hookPolicy: {
    supportedEffects: pi190HookEffects,
    manifestPrecedence: ['plugin.json', '.plugin/plugin.json'],
    supportedForms: ['portable-hooks'],
    supportedEvents: HOOK_EVENTS,
    supportedHandlerTypes: ['command'],
    matcherlessEvents: ['session.start', 'prompt.submit', 'turn.stop'],
    supportedMatcherKinds: ['all', 'literal-set'],
    unsupportedHandlerFacets: ['async-enabled', 'async-non-boolean', 'argv-invalid', 'timeout-invalid', 'status-message-invalid'],
  },
  evidence: ['docs/hosts/pi.md', 'docs/hooks.md', 'docs/evidence/pi-1.9.0-packages-and-hooks-20261210.json'],
});

const piProfiles: readonly CapabilityEvidenceProfile[] = [pi110HookProfile, pi190HookProfile, pi190PackageProfile];

function idFor(plugin: PluginSource): string {
  return `${plugin.name}@${plugin.marketplace ?? 'local'}`;
}

interface PiPackageAnalysis {
  inventory: PackageSemanticInventory;
  delivery: PackageSemanticInventory;
  hooks: HookConfig | undefined;
  hasSkills: boolean;
  hasMcp: boolean;
  deliverable: boolean;
  ignored: IgnoredAddComponent[];
}

function analyzePiPackage(plugin: PluginSource): PiPackageAnalysis {
  // Validate portable agent contract up front so malformed definitions fail
  // before any skip or warning decision.
  const hasPortableAgents = planPortableAgents(plugin.dir, 'pi') !== null;
  const inventory = inventoryPackageSemantics(plugin);
  const hooks = readHookConfig(plugin.dir);
  const hasAgents = hasPortableAgents || inventory.components.agents.length > 0;
  if (hasAgents) {
    assertNoAgentManifestDeclarations('pi', inventory.manifestPaths.map(path => join(plugin.dir, path)));
  }
  const hasSkills = inventory.components.skills.length > 0;
  const hasMcp = inventory.components.mcp.length > 0;
  const hasHooks = hooks !== undefined;
  const deliverable = hasHooks || hasSkills || hasMcp;
  const id = idFor(plugin);
  const ignored: IgnoredAddComponent[] = !hasAgents ? [] : [{
    component: AGENTS,
    warning: !deliverable
      ? `WARNING (pi): portable agent definitions in '${id}' are NOT installed on this target — Pi has no qualified native portable-agent projection. Portable agents are excluded and no other deliverable component is present, so plugnz treats this package as skipped (not failed). plugnz does not write agent files, native agent registrations, extensions, or dependencies.`
      : hasHooks && !hasSkills && !hasMcp
        ? `WARNING (pi): portable agent definitions in '${id}' are NOT installed on this target — Pi has no qualified native portable-agent projection. Portable agents are excluded; only the portable hooks are eligible for installation. plugnz does not write agent files or native agent registrations.`
        : `WARNING (pi): agent definitions in '${id}' are NOT installed on this target — Pi has no qualified native portable-agent projection. Agents are excluded; only the other supported components are eligible for installation. plugnz does not write agent files or native agent registrations.`,
  }];
  const delivery = inventoryWithoutIgnoredComponents(inventory, ignored.map(item => item.component));
  return { inventory, delivery, hooks, hasSkills, hasMcp, deliverable, ignored };
}

function findLegacySkillDirs(id: string): string[] {
  const root = skillsDir();
  assertPiPath(root);
  if (!existsSync(root)) return [];
  const matches: string[] = [];
  for (const entry of readdirSync(root)) {
    const dir = join(root, entry);
    if (!lstatSync(dir).isDirectory()) continue;
    const owner = readLegacyPiSkillOwner(dir);
    if (owner?.pluginId === id) matches.push(dir);
  }
  return matches;
}

function checkTarget(id: string, source: string, migrateLegacy: boolean): { legacyHookTarget: string | null; legacySkillDirs: string[] } {
  const target = piPackagePath(id);
  const legacyHook = hookPackagePath(piHookStore, id);
  assertPiPath(target);
  assertPiPath(legacyHook);
  assertPiPath(piSettingsPath());

  const legacySkillDirs = findLegacySkillDirs(id);
  if (legacySkillDirs.length > 0) {
    if (!migrateLegacy) {
      throw new Error('Native hook identity already belongs to a historical standalone install; remove that owned install before retrying: ' + id);
    }
    for (const dir of legacySkillDirs) {
      assertPiPath(dir);
      const owner = readLegacyPiSkillOwner(dir);
      if (owner === null || owner.pluginId !== id || owner.source !== source) {
        throw new Error('Historical standalone Pi install does not match this source; refusing migration: ' + dir);
      }
    }
  }

  const owner = existsSync(target) ? readHookOwner(target) : null;
  if (existsSync(target) && (owner === null || owner.pluginId !== id || owner.source !== source)) {
    throw new Error('Native Pi package is not owned for this source: ' + target);
  }
  if (owner?.payloadFingerprint !== undefined && fingerprintSourceTree(target, [NATIVE_HOOK_MARKER]) !== owner.payloadFingerprint) {
    throw new Error('Native package payload was modified after installation; refusing to replace it: ' + target);
  }

  const legacyOwner = existsSync(legacyHook) ? readHookOwner(legacyHook) : null;
  if (existsSync(legacyHook)) {
    if (legacyOwner === null || legacyOwner.pluginId !== id || legacyOwner.source !== source) {
      throw new Error('Native hook package is not owned for this source: ' + legacyHook);
    }
    if (legacyOwner.payloadFingerprint !== undefined && fingerprintSourceTree(legacyHook, [NATIVE_HOOK_MARKER]) !== legacyOwner.payloadFingerprint) {
      throw new Error('Native package payload was modified after installation; refusing to replace it: ' + legacyHook);
    }
  }

  const raw = readPiSettingsText();
  const doc = parsePiSettingsDocument(raw);
  if (owner === null && legacyOwner === null && piSettingsHasPackage(doc, target)) {
    throw new Error('Native hook registration exists without its owned package');
  }
  return { legacyHookTarget: legacyOwner !== null ? legacyHook : null, legacySkillDirs };
}

function admitIgnoredOnlyPackage(inventory: PackageSemanticInventory, profile: CapabilityEvidenceProfile): void {
  const requirements = requiredSemanticsForOperation(inventory, 'install');
  const gaps: PackageAdmission['gaps'] = requirements.flatMap((semantic) => {
    if (semantic === 'hooks' && inventory.hookDeclarations.length > 0) {
      return [createLifecycleReason(
        'capability',
        'capability.unsupported',
        `target 'pi' ${profile.detectedVersion} ${profile.route} install cannot deliver authored hook declarations without portable plugnz.hooks.json`,
        'hooks',
        profile.evidenceId,
      )];
    }
    const status = profile.semantics[semantic];
    if (status === 'supported') return [];
    return [createLifecycleReason(
      'capability',
      status === 'unsupported' ? 'capability.unsupported' : 'capability.unverified',
      `target 'pi' ${profile.detectedVersion} ${profile.route} install is ${status} for ${semantic}`,
      semantic,
      profile.evidenceId,
    )];
  });
  if (inventory.autoUpdate.length > 0) {
    gaps.push(createLifecycleReason(
      'capability',
      'capability.unsupported',
      'portable hook installation does not project authored native auto-update directives',
      'auto-update-control',
      profile.evidenceId,
    ));
  }
  if (gaps.length === 0) return;
  throw new PackageCapabilityError('pi', { status: 'refused', profile, requirements, gaps });
}

function slugifySkillSegment(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '');
}

function resolvePiSkillName(pluginName: string, rawSkillName: string, skillPath: string): string {
  const pluginSlug = slugifySkillSegment(pluginName);
  const skillSlug = slugifySkillSegment(rawSkillName);
  if (!pluginSlug || !skillSlug) throw new Error(`Pi skill name cannot be normalized to lowercase-hyphenated form: ${skillPath}`);
  const finalName = skillSlug === pluginSlug || skillSlug.startsWith(`${pluginSlug}-`)
    ? skillSlug
    : `${pluginSlug}-${skillSlug}`;
  if (finalName.length > 64) throw new Error(`Pi skill name exceeds 64 characters: ${finalName}`);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(finalName)) throw new Error(`Pi skill name is not lowercase-hyphenated: ${finalName}`);
  return finalName;
}

function rewriteSkillFrontmatter(raw: string, name: string, disableModelInvocation: boolean, skillPath: string): string {
  const match = OPENING_FRONTMATTER_RE.exec(raw);
  if (match === null) throw new Error(`Pi skill frontmatter is malformed: ${skillPath}`);
  const bom = match[1] ?? '';
  let front = match[2]!;
  const sep = match[3]!;
  const body = match[4]!;
  if (/^name\s*:/mu.test(front)) {
    front = front.replace(/^name\s*:.*$/mu, `name: ${name}`);
  } else {
    front = `name: ${name}\n${front}`;
  }
  if (disableModelInvocation) {
    if (/^disable-model-invocation\s*:/mu.test(front)) {
      front = front.replace(/^disable-model-invocation\s*:.*$/mu, 'disable-model-invocation: true');
    } else {
      front = `${front}\ndisable-model-invocation: true`;
    }
  }
  return `${bom}---\n${front}\n---${sep}${body}`;
}

function stagePiSkills(compiledRoot: string, pluginName: string, inventory: PackageSemanticInventory): void {
  const root = join(compiledRoot, 'skills');
  if (!existsSync(root) || !lstatSync(root).isDirectory()) return;
  const skillFiles: string[] = [];
  const walk = (dir: string): void => {
    const entries = readdirSync(dir).sort();
    if (entries.includes('SKILL.md')) {
      const file = join(dir, 'SKILL.md');
      if (lstatSync(file).isFile()) {
        skillFiles.push(file);
        return;
      }
    }
    for (const entry of entries) {
      const path = join(dir, entry);
      if (lstatSync(path).isDirectory()) walk(path);
    }
  };
  walk(root);
  const policyByPath = new Map(inventory.invocationPolicies.map(policy => [policy.skill, policy]));
  const usedNames = new Set<string>();
  for (const file of skillFiles) {
    const rel = relative(compiledRoot, file).replaceAll('\\', '/');
    const raw = readFileSync(file, 'utf8');
    const meta = openingFrontmatter(raw, rel);
    if (meta === undefined || typeof meta['description'] !== 'string' || !meta['description'].trim()) {
      throw new Error(`Pi skill needs frontmatter description: ${rel}`);
    }
    const declaredName = typeof meta['name'] === 'string' && meta['name'].trim() ? meta['name'].trim() : basename(dirname(file));
    const finalName = resolvePiSkillName(pluginName, declaredName, rel);
    if (usedNames.has(finalName)) throw new Error(`Pi skill name collision within package: ${finalName}`);
    usedNames.add(finalName);
    const policy = policyByPath.get(rel);
    const disableModelInvocation = policy?.modelInvocable === false;
    writeFileSync(file, rewriteSkillFrontmatter(raw, finalName, disableModelInvocation, rel));
  }
}

function copyTreePreservingModes(source: string, destination: string, top = true, excludeTopControl = true): void {
  mkdirSync(destination, { recursive: true });
  for (const name of readdirSync(source).sort()) {
    if (name === '.git' || (top && excludeTopControl && (name === HOOK_CONFIG_FILE || name === NATIVE_HOOK_MARKER))) continue;
    const from = join(source, name);
    const to = join(destination, name);
    const stat = lstatSync(from);
    if (stat.isSymbolicLink()) throw new Error('Pi package source symlinks are unsupported: ' + from);
    if (stat.isDirectory()) {
      copyTreePreservingModes(from, to, false, excludeTopControl);
    } else if (stat.isFile()) {
      cpSync(from, to);
      if (stat.mode & 0o111) chmodSync(to, stat.mode & 0o777);
    } else {
      throw new Error('Pi package source contains a non-file resource: ' + from);
    }
  }
}

function piPackageNpmName(plugin: PluginSource): string {
  const market = slugifySkillSegment(plugin.marketplace ?? 'local') || 'local';
  const name = slugifySkillSegment(plugin.name) || 'plugin';
  return `@plugnz/${market}--${name}`;
}

function writePiPackageManifest(compiledRoot: string, plugin: PluginSource, piManifest: Record<string, string[]>): void {
  const pkgFile = join(compiledRoot, 'package.json');
  if (existsSync(pkgFile)) {
    let parsed: unknown;
    try { parsed = JSON.parse(readFileSync(pkgFile, 'utf8')); }
    catch (error) { throw new Error(`Invalid plugin package.json: ${pkgFile} (${error instanceof Error ? error.message : String(error)})`); }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error(`Invalid plugin package.json: expected JSON object (${pkgFile})`);
    }
    const doc = parsed as Record<string, unknown>;
    if (Object.hasOwn(doc, 'pi')) {
      throw new Error('Refusing to overwrite authored Pi manifest in package.json: ' + pkgFile);
    }
    writeFileSync(pkgFile, JSON.stringify({ ...doc, pi: piManifest }, null, 2) + '\n');
    return;
  }
  writeFileSync(pkgFile, JSON.stringify({
    name: piPackageNpmName(plugin),
    version: plugin.version ?? '0.0.0',
    private: true,
    pi: piManifest,
  }, null, 2) + '\n');
}

interface PiLifecycleProvenance {
  nativeId: string;
  scopeId: string;
  sourceType: 'local' | 'git';
  sourceRevision: string;
  sourceLocator: string | null;
}

function compilePiPackage(
  plugin: PluginSource,
  resolved: ResolvedSource,
  analysis: PiPackageAnalysis,
  outputDir: string,
  provenance?: PiLifecycleProvenance,
): string {
  copyTreePreservingModes(plugin.dir, outputDir);
  if (analysis.ignored.some(item => item.component === AGENTS)) {
    rmSync(join(outputDir, 'agents'), { recursive: true, force: true });
    rmSync(join(outputDir, '.claude', 'agents'), { recursive: true, force: true });
    rmSync(join(outputDir, PORTABLE_AGENTS_FILE), { force: true });
  }
  if (analysis.hasSkills) stagePiSkills(outputDir, plugin.name, analysis.delivery);

  const mcpDeclarations = analysis.hasMcp ? readPiPackageMcpServers(plugin.dir) : [];
  const mcpServers = Object.fromEntries(mcpDeclarations.map(item => [item.name, item.config]));
  const hasHooks = analysis.hooks !== undefined;
  const hasMcp = mcpDeclarations.length > 0;
  const hasExtension = hasHooks || hasMcp;

  if (hasHooks) {
    const config = validateHookConfig(analysis.hooks);
    for (const event of HOOK_EVENTS) {
      const handlers = config.hooks[event] ?? [];
      if (handlers.length === 0) continue;
      const cap = hookAdapter.capabilities[event];
      if (cap === undefined) {
        throw new CompatibilityError('pi', 'hooks', 'unsupported', 'docs/hooks.md', `pi: event '${event}' is unsupported`);
      }
      for (const [index, handler] of handlers.entries()) {
        const gap = hookEffectGap(handler.requires, cap);
        if (gap !== null) {
          throw new CompatibilityError('pi', 'hooks', gap.status, 'docs/hooks.md',
            `pi: ${event}[${index}] requires ${gap.effect}, but that effect is ${gap.status}`);
        }
      }
    }
  }

  if (hasExtension) {
    const extPath = join(outputDir, 'extension.mjs');
    if (existsSync(extPath)) throw new Error('Refusing to overwrite authored hook artifact: ' + extPath);
    if (hasHooks) {
      const runtimePath = join(outputDir, 'hook-runtime.mjs');
      if (existsSync(runtimePath)) throw new Error('Refusing to overwrite authored hook artifact: ' + runtimePath);
      writeFileSync(runtimePath, hookRuntimeSource());
    }
    writeFileSync(extPath, emitPiExtension({
      ...(analysis.hooks !== undefined ? { hooks: analysis.hooks } : {}),
      ...(hasMcp ? { mcpServers } : {}),
    }));
  }

  const piManifest: Record<string, string[]> = {
    ...(hasExtension ? { extensions: ['./extension.mjs'] } : {}),
    ...(analysis.hasSkills ? { skills: ['./skills'] } : {}),
  };
  writePiPackageManifest(outputDir, plugin, piManifest);

  const id = provenance?.nativeId ?? idFor(plugin);
  const owner: NativeHookOwner = {
    kind: 'pi-package',
    schemaVersion: 1,
    pluginId: id,
    source: provenance ? (provenance.sourceLocator ?? provenance.sourceRevision) : resolved.sourceUri,
    sourceSha: provenance ? provenance.sourceRevision : resolved.sha,
    fingerprint: plugin.contentFingerprint ?? fingerprintTree(plugin.dir),
    payloadFingerprint: fingerprintSourceTree(outputDir, [NATIVE_HOOK_MARKER]),
    ...(provenance === undefined ? {} : {
      scopeId: provenance.scopeId,
      sourceType: provenance.sourceType,
      sourceRevision: provenance.sourceRevision,
      sourceLocator: provenance.sourceLocator,
    }),
  };
  writeFileSync(join(outputDir, NATIVE_HOOK_MARKER), JSON.stringify(owner) + '\n');
  return outputDir;
}

function nextPiSettings(
  raw: string | undefined,
  change: { addPackage?: string; removePackage?: string; removeExtensions?: readonly string[] },
): string | undefined {
  const doc = parsePiSettingsDocument(raw);
  const currentPackages = (doc['packages'] as unknown[] | undefined) ?? [];
  const currentExtensions = (doc['extensions'] as string[] | undefined) ?? [];
  const removeExtSet = new Set(change.removeExtensions ?? []);

  let changed = false;
  let nextPackages = currentPackages;
  if (change.addPackage !== undefined && !piSettingsHasPackage(doc, change.addPackage)) {
    nextPackages = [...currentPackages, change.addPackage];
    changed = true;
  } else if (change.removePackage !== undefined && piSettingsHasPackage(doc, change.removePackage)) {
    nextPackages = currentPackages.filter(item => !piSettingsPackageMatches(item, change.removePackage!));
    changed = true;
  }

  let nextExtensions = currentExtensions;
  const hadStaleExtensions = removeExtSet.size > 0 && currentExtensions.some(item => removeExtSet.has(item));
  if (hadStaleExtensions) {
    nextExtensions = currentExtensions.filter(item => !removeExtSet.has(item));
    changed = true;
  }

  if (!changed) return raw;

  const updated: Record<string, unknown> = { ...doc };
  if (change.addPackage !== undefined || nextPackages.length > 0) {
    updated['packages'] = nextPackages;
  } else if (change.removePackage !== undefined) {
    delete updated['packages'];
  }
  if (hadStaleExtensions) {
    if (nextExtensions.length > 0) updated['extensions'] = nextExtensions;
    else delete updated['extensions'];
  }
  return JSON.stringify(updated, null, 2) + '\n';
}

function writeExactFile(path: string, text: string | undefined): void {
  if (text === undefined) { rmSync(path, { force: true }); return; }
  const mode = existsSync(path) ? lstatSync(path).mode & 0o777 : 0o644;
  mkdirSync(dirname(path), { recursive: true });
  const temporary = mkdtempSync(join(dirname(path), '.plugnz-hook-write-'));
  try {
    const staged = join(temporary, 'value');
    writeFileSync(staged, text);
    chmodSync(staged, mode);
    renameSync(staged, path);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

function writePiSettings(before: string | undefined, after: string | undefined): void {
  if (readPiSettingsText() !== before) throw new Error('Native hook registration changed concurrently: ' + piSettingsPath());
  if (after === before) return;
  writeExactFile(piSettingsPath(), after);
}

function restorePiSettings(before: string | undefined, after: string | undefined): void {
  const current = readPiSettingsText();
  if (current === before) return;
  if (current !== after) throw new Error('Native hook registration changed concurrently; preserving recovery files');
  writeExactFile(piSettingsPath(), before);
}

async function preflightPiAdd(
  plugin: PluginSource,
  resolved: ResolvedSource,
  opts?: AddOptions,
  announce = true,
): Promise<PiPackageAnalysis> {
  const analysis = analyzePiPackage(plugin);
  if (!analysis.deliverable && analysis.ignored.length === 0) {
    if (analysis.inventory.components.commands.length > 0) {
      throw new CompatibilityError('pi', 'commands', 'unsupported', 'docs/hosts/pi.md',
        'pi installation does not support commands (prompts/); supported components are skills, MCP servers, and portable plugnz.hooks.json packages');
    }
    if (analysis.inventory.hookDeclarations.length > 0) {
      throw new CompatibilityError('pi', 'hooks', 'unsupported', 'docs/hosts/pi.md',
        'pi installation requires portable plugnz.hooks.json packages for hooks; native host hook files alone are unsupported');
    }
    throw new CompatibilityError('pi', 'hooks', 'unsupported', 'docs/hosts/pi.md',
      'pi installation supports skills, MCP servers, or portable plugnz.hooks.json packages; no deliverable component was found');
  }
  const skip = !analysis.deliverable;
  if (skip) {
    admitIgnoredOnlyPackage(analysis.delivery, pi190PackageProfile);
    if (announce) for (const item of analysis.ignored) console.error(item.warning);
    return analysis;
  }

  const detectedVersion = probeBinaryVersion(resolvePiBin());
  const admission = admitPackageSemanticsFromProfiles({
    host: 'pi',
    detectedVersion,
    sourceType: resolved.isGit ? 'git' : 'local',
    route: 'managed',
    operation: 'install',
    inventory: analysis.delivery,
  }, piProfiles);
  if (admission.status === 'refused') throw new PackageCapabilityError('pi', admission);
  if (analysis.delivery.autoUpdate.length > 0) {
    throw new PackageCapabilityError('pi', {
      status: 'refused',
      profile: admission.profile,
      requirements: admission.requirements,
      gaps: [createLifecycleReason(
        'capability',
        'capability.unsupported',
        'portable hook installation does not project authored native auto-update directives',
        'auto-update-control',
        admission.profile?.evidenceId ?? null,
      )],
    });
  }
  if (existsSync(join(plugin.dir, NATIVE_HOOK_MARKER))) {
    throw new Error('Source contains reserved native hook ownership metadata');
  }

  // Dry-compile in temp to validate skills, MCP configs, hook compiler & collisions before mutation.
  const temp = mkdtempSync(join(tmpdir(), 'plugnz-pi-preflight-'));
  try { compilePiPackage(plugin, resolved, analysis, join(temp, 'compiled')); }
  finally { rmSync(temp, { recursive: true, force: true }); }

  checkTarget(idFor(plugin), resolved.sourceUri, opts?.migrateLegacy === true);
  if (announce) for (const item of analysis.ignored) console.error(item.warning);
  return analysis;
}

export const piHookWriter: HostWriter = {
  ...pi,
  plannedNativeId: idFor,
  async preflightAdd(plugin: PluginSource, resolved: ResolvedSource, opts?: AddOptions): Promise<void> {
    await preflightPiAdd(plugin, resolved, opts, true);
  },
  addDisposition(plugin: PluginSource): AddDisposition | undefined {
    const analysis = analyzePiPackage(plugin);
    if (analysis.ignored.length === 0) return undefined;
    const hasNonAgentSemantics = analysis.deliverable
      || analysis.delivery.components.commands.length > 0
      || analysis.delivery.hookDeclarations.length > 0
      || analysis.delivery.autoUpdate.length > 0
      || analysis.delivery.requiredSemantics.some(semantic => !pi190Supported.has(semantic));
    return { ignored: analysis.ignored, skip: !hasNonAgentSemantics };
  },
  async add(plugin: PluginSource, resolved: ResolvedSource, opts?: AddOptions): Promise<void | 'unchanged'> {
    const analysis = await preflightPiAdd(plugin, resolved, opts, false);
    if (analysis.ignored.length > 0 && !analysis.deliverable) {
      throw new CompatibilityError('pi', 'hooks', 'unsupported', 'docs/portable-agents.md',
        'pi cannot deliver an ignored-only package without a caller-visible skip decision; no native mutation was attempted (ignored: '
          + analysis.ignored.map(item => item.component).join(', ') + ')');
    }

    const id = idFor(plugin);
    const target = piPackagePath(id);
    const legacyHook = hookPackagePath(piHookStore, id);
    const temporary = mkdtempSync(join(tmpdir(), 'plugnz-pi-package-'));
    try {
      const compiled = compilePiPackage(plugin, resolved, analysis, join(temporary, 'compiled'));
      const { legacyHookTarget, legacySkillDirs } = checkTarget(id, resolved.sourceUri, opts?.migrateLegacy === true);
      const before = readPiSettingsText();
      const after = nextPiSettings(before, {
        addPackage: target,
        removeExtensions: [join(target, 'extension.mjs'), join(legacyHook, 'extension.mjs')],
      });
      const hasLegacyMigration = legacyHookTarget !== null || legacySkillDirs.length > 0;
      const unchanged = !hasLegacyMigration
        && existsSync(target)
        && fingerprintTree(target) === fingerprintTree(compiled)
        && after === before;
      if (opts?.dryRun) {
        console.log('[pi] would register native package: ' + target);
        return unchanged ? 'unchanged' : undefined;
      }
      if (unchanged) return 'unchanged';

      assertPiPath(piPackagesDir());
      mkdirSync(piPackagesDir(), { recursive: true });
      const transaction = mkdtempSync(join(piPackagesDir(), '.plugnz-pi-stage-'));
      const stage = join(transaction, 'candidate');
      const backup = join(transaction, 'previous');
      const legacyHookBackup = join(transaction, 'legacy-hook');
      const legacySkillBackups: Array<{ from: string; backup: string }> = [];
      copyTreePreservingModes(compiled, stage, true, false);
      const expectedFingerprint = fingerprintTree(stage);
      let activated = false;
      let movedPrevious = false;
      let movedLegacyHook = false;
      let committed = false;
      try {
        if (existsSync(target)) { renameSync(target, backup); movedPrevious = true; }
        if (legacyHookTarget !== null && existsSync(legacyHookTarget)) {
          renameSync(legacyHookTarget, legacyHookBackup);
          movedLegacyHook = true;
        }
        for (const [index, legacyDir] of legacySkillDirs.entries()) {
          const skillBackup = join(transaction, `legacy-skill-${index}`);
          renameSync(legacyDir, skillBackup);
          legacySkillBackups.push({ from: legacyDir, backup: skillBackup });
        }
        renameSync(stage, target);
        activated = true;
        writePiSettings(before, after);
        committed = true;
      } catch (error) {
        restorePiSettings(before, after);
        if (activated) {
          if (fingerprintTree(target) !== expectedFingerprint) {
            throw new Error('Native Pi package changed during failed activation; retained recovery files: ' + transaction);
          }
          rmSync(target, { recursive: true, force: true });
        }
        for (const item of legacySkillBackups.reverse()) {
          if (!existsSync(item.from)) renameSync(item.backup, item.from);
        }
        if (movedLegacyHook && legacyHookTarget !== null && !existsSync(legacyHookTarget)) {
          renameSync(legacyHookBackup, legacyHookTarget);
        }
        if (movedPrevious && !existsSync(target)) renameSync(backup, target);
        throw error;
      } finally {
        if (committed || (!existsSync(backup) && !existsSync(legacyHookBackup) && legacySkillBackups.every(i => !existsSync(i.backup)))) {
          rmSync(transaction, { recursive: true, force: true });
        }
      }
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  },
  async remove(id: string, removeOptions?: RemoveOptions): Promise<void> {
    const target = piPackagePath(id);
    const legacyHook = hookPackagePath(piHookStore, id);
    assertPiPath(target);
    assertPiPath(legacyHook);
    assertPiPath(piSettingsPath());

    if (existsSync(target)) {
      const owner = readHookOwner(target);
      if (owner === null || owner.pluginId !== id || (removeOptions?.source !== undefined && owner.source !== removeOptions.source)) {
        throw new Error('Native Pi package ownership does not authorize removal: ' + target);
      }
      if (owner.payloadFingerprint !== undefined && fingerprintSourceTree(target, [NATIVE_HOOK_MARKER]) !== owner.payloadFingerprint) {
        throw new Error('Native package payload was modified after installation; refusing removal: ' + target);
      }
      const before = readPiSettingsText();
      const after = nextPiSettings(before, {
        removePackage: target,
        removeExtensions: [join(target, 'extension.mjs'), join(legacyHook, 'extension.mjs')],
      });
      const transaction = mkdtempSync(join(piPackagesDir(), '.plugnz-pi-remove-'));
      const backup = join(transaction, 'previous');
      let committed = false;
      try {
        renameSync(target, backup);
        try {
          writePiSettings(before, after);
          committed = true;
        } catch (error) {
          restorePiSettings(before, after);
          if (!existsSync(target)) renameSync(backup, target);
          throw error;
        }
      } finally {
        if (committed || !existsSync(backup)) rmSync(transaction, { recursive: true, force: true });
      }
      return;
    }

    if (existsSync(legacyHook)) {
      const owner = readHookOwner(legacyHook);
      if (owner === null || owner.pluginId !== id || (removeOptions?.source !== undefined && owner.source !== removeOptions.source)) {
        throw new Error('Native hook package ownership does not authorize removal: ' + legacyHook);
      }
      if (owner.payloadFingerprint !== undefined && fingerprintSourceTree(legacyHook, [NATIVE_HOOK_MARKER]) !== owner.payloadFingerprint) {
        throw new Error('Native package payload was modified after installation; refusing removal: ' + legacyHook);
      }
      const before = readPiSettingsText();
      const after = nextPiSettings(before, {
        removeExtensions: [join(legacyHook, 'extension.mjs')],
      });
      const transaction = mkdtempSync(join(piHookStore.packages(), '.plugnz-hook-remove-'));
      const backup = join(transaction, 'previous');
      let committed = false;
      try {
        renameSync(legacyHook, backup);
        try {
          writePiSettings(before, after);
          committed = true;
        } catch (error) {
          restorePiSettings(before, after);
          if (!existsSync(legacyHook)) renameSync(backup, legacyHook);
          throw error;
        }
      } finally {
        if (committed || !existsSync(backup)) rmSync(transaction, { recursive: true, force: true });
      }
      return;
    }

    return piWriter.remove(id, removeOptions);
  },
  async pin() {
    return { changes: [], refusals: [] };
  },
};

const piHostTransition: ActivationTransitionObservation = { requirement: 'none', status: 'effective' };

function assertPiTarget(target: LifecycleTargetIdentity): void {
  if (target.kind !== 'pi' || target.instance !== 'default' || target.context !== undefined) {
    throw new Error('Pi lifecycle target must be the default instance without context');
  }
}

async function probePiVersion(target: LifecycleTargetIdentity): Promise<TargetVersionObservation> {
  assertPiTarget(target);
  const binary = resolvePiBin();
  if (binary === null) return { kind: 'unknown' };
  const result = spawnSync([binary, '--version'], { timeout: 5000 });
  if (result.exitCode !== 0) return { kind: 'unknown' };
  const stdout = new TextDecoder().decode(result.stdout);
  const match = stdout.match(/\d+\.\d+\.\d+/u);
  if (match === null) return { kind: 'unparseable' };
  return { kind: 'detected', version: match[0], probeId: `pi:${match[0]}` };
}

function canonicalExistingPath(value: string): string {
  const resolved = resolve(value);
  try { return realpathSync(resolved); }
  catch { return resolved; }
}

function localScopeIdForPath(locator: string): string | undefined {
  if (!locator.startsWith('/')) return undefined;
  return createDeploymentScopeIdentity({ kind: 'local', locator: canonicalExistingPath(locator) }, { kind: 'pi', instance: 'default' }).id;
}

function legacySkillScopeId(nativeId: string, markerSource: string | undefined): string | undefined {
  if (markerSource === undefined || !markerSource.startsWith('/')) return undefined;
  let loaded: ReturnType<typeof readLifecycleState>;
  try { loaded = readLifecycleState(); }
  catch { return undefined; }
  const normalized = canonicalExistingPath(markerSource);
  const matches = loaded.state.activations.filter(activation => {
    if (activation.ownership.kind !== 'legacy-claim' || activation.ownership.prior !== 'plgnz' || activation.route.kind !== 'legacy-unverified') {
      return false;
    }
    if (activation.nativeId !== nativeId) return false;
    const scope = loaded.state.scopes.find(row => row.id === activation.scopeId);
    return scope !== undefined
      && scope.target.kind === 'pi'
      && scope.target.instance === 'default'
      && scope.source.kind === 'local'
      && canonicalExistingPath(scope.source.locator) === normalized;
  });
  return matches.length === 1 ? matches[0]!.scopeId : undefined;
}

function legacySourceOf(scopeId: string, nativeId: string): TargetInstallationData['source'] {
  let loaded: ReturnType<typeof readLifecycleState>;
  try { loaded = readLifecycleState(); }
  catch { return null; }
  const activation = loaded.state.activations.find(row => row.scopeId === scopeId && row.nativeId === nativeId
    && row.ownership.kind === 'legacy-claim' && row.route.kind === 'legacy-unverified');
  const scope = loaded.state.scopes.find(row => row.id === scopeId);
  if (activation === undefined || activation.sourceRevision === undefined || scope === undefined || scope.source.kind !== 'git') return null;
  return { type: 'git', immutableRevision: activation.sourceRevision, locator: scope.source.locator };
}

function sourceOf(owner: NativeHookOwner | null): TargetInstallationData['source'] {
  if (owner?.sourceType === 'local' && owner.sourceRevision !== undefined) {
    return { type: 'local', immutableRevision: owner.sourceRevision, locator: null };
  }
  if (owner?.sourceType === 'git' && owner.sourceRevision !== undefined && typeof owner.sourceLocator === 'string') {
    return { type: 'git', immutableRevision: owner.sourceRevision, locator: owner.sourceLocator };
  }
  return null;
}

function isUnderDir(parent: string, candidate: string): boolean {
  const base = resolve(parent);
  const target = resolve(candidate);
  return target.startsWith(`${base}/`);
}

function installationOf(plugin: InstalledPlugin): TargetInstallationData | null {
  const path = plugin.path !== undefined && existsSync(plugin.path) ? resolve(plugin.path) : undefined;
  if (path === undefined) {
    return {
      nativeId: plugin.id,
      packageName: plugin.name,
      ownership: { kind: 'unmanaged' },
      presence: 'absent',
      enablement: 'unknown',
      activation: 'unknown',
      installedFingerprint: null,
      installedVersion: plugin.version ?? null,
      source: null,
      contentRoots: [],
    };
  }
  if (isUnderDir(skillsDir(), path)) {
    const marker = readLegacyPiSkillOwner(path);
    const scopeId = marker?.pluginId === plugin.id ? legacySkillScopeId(plugin.id, marker.source) : undefined;
    if (scopeId === undefined) return null;
    const digest = fingerprintTree(path);
    return {
      nativeId: plugin.id,
      packageName: plugin.name,
      ownership: { kind: 'owned', proof: 'created', scopeId, proofId: marker?.fingerprint ?? 'legacy' },
      presence: 'present',
      enablement: 'enabled',
      activation: 'active',
      installedFingerprint: digest,
      installedVersion: plugin.version ?? null,
      source: null,
      contentRoots: [{ label: 'package', path, fingerprint: digest }],
    };
  }
  const owner = readHookOwner(path);
  const digest = fingerprintTree(path);
  const enabled = plugin.enabled !== false;
  const resolvedScopeId = owner?.pluginId === plugin.id
    ? (owner.scopeId
      ?? resolveLegacyV1MarkerScopeId({ target: { kind: 'pi', instance: 'default' }, nativeId: plugin.id, marker: owner, installedFingerprint: digest, installedRoot: path })
      ?? localScopeIdForPath(owner.source))
    : undefined;
  const isOwnedPackage = owner?.scopeId !== undefined && owner.pluginId === plugin.id && path === resolve(piPackagePath(plugin.id));
  return {
    nativeId: plugin.id,
    packageName: plugin.name,
    ownership: resolvedScopeId !== undefined && owner !== null
      ? { kind: 'owned', proof: 'created', scopeId: resolvedScopeId, proofId: owner.fingerprint }
      : { kind: 'unmanaged' },
    presence: 'present',
    enablement: enabled ? 'enabled' : 'disabled',
    activation: enabled ? 'active' : 'inactive',
    ...(isOwnedPackage ? { observedRoute: 'managed' as const } : {}),
    installedFingerprint: digest,
    installedVersion: plugin.version ?? null,
    source: sourceOf(owner) ?? (owner !== null && owner.scopeId === undefined && resolvedScopeId !== undefined ? legacySourceOf(resolvedScopeId, plugin.id) : null),
    contentRoots: [{ label: 'package', path, fingerprint: digest }],
  };
}

async function observeInventory(target: LifecycleTargetIdentity): Promise<TargetInventoryData> {
  assertPiTarget(target);
  const installations: TargetInstallationData[] = [];
  const seen = new Set<string>();
  for (const plugin of pi.listInstalled()) {
    const item = installationOf(plugin);
    if (item === null) continue;
    if (seen.has(item.nativeId)) throw new Error(`Duplicate Pi native installation identity: ${item.nativeId}`);
    seen.add(item.nativeId);
    installations.push(item);
  }
  return { target, installations };
}

function checkLifecycleTarget(
  nativeId: string,
  scopeId: string,
  migrateLegacy: boolean,
): { legacyHookTarget: string | null; legacySkillDirs: string[] } {
  const target = piPackagePath(nativeId);
  const legacyHook = hookPackagePath(piHookStore, nativeId);
  assertPiPath(target);
  assertPiPath(legacyHook);
  assertPiPath(piSettingsPath());

  const legacySkillDirs = findLegacySkillDirs(nativeId);
  if (legacySkillDirs.length > 0) {
    if (!migrateLegacy) {
      throw new Error('Native hook identity already belongs to a historical standalone install; remove that owned install before retrying: ' + nativeId);
    }
    for (const dir of legacySkillDirs) {
      assertPiPath(dir);
      const owner = readLegacyPiSkillOwner(dir);
      if (owner === null || owner.pluginId !== nativeId || legacySkillScopeId(nativeId, owner.source) !== scopeId) {
        throw new Error('Historical standalone Pi install does not match this source; refusing migration: ' + dir);
      }
    }
  }

  const owner = existsSync(target) ? readHookOwner(target) : null;
  if (existsSync(target)) {
    if (owner === null || owner.pluginId !== nativeId) {
      throw new Error('Native Pi package is not owned for this source: ' + target);
    }
    if (owner.scopeId !== undefined && owner.scopeId !== scopeId) {
      throw new Error('Native Pi package is not owned for this source: ' + target);
    }
    if (owner.payloadFingerprint !== undefined && fingerprintSourceTree(target, [NATIVE_HOOK_MARKER]) !== owner.payloadFingerprint) {
      throw new Error('Native package payload was modified after installation; refusing to replace it: ' + target);
    }
  }

  const legacyOwner = existsSync(legacyHook) ? readHookOwner(legacyHook) : null;
  if (existsSync(legacyHook)) {
    if (legacyOwner === null || legacyOwner.pluginId !== nativeId) {
      throw new Error('Native hook package is not owned for this source: ' + legacyHook);
    }
    if (legacyOwner.scopeId !== undefined && legacyOwner.scopeId !== scopeId) {
      throw new Error('Native hook package is not owned for this source: ' + legacyHook);
    }
    if (legacyOwner.payloadFingerprint !== undefined && fingerprintSourceTree(legacyHook, [NATIVE_HOOK_MARKER]) !== legacyOwner.payloadFingerprint) {
      throw new Error('Native package payload was modified after installation; refusing to replace it: ' + legacyHook);
    }
  }

  const raw = readPiSettingsText();
  const doc = parsePiSettingsDocument(raw);
  if (owner === null && legacyOwner === null && piSettingsHasPackage(doc, target)) {
    throw new Error('Native hook registration exists without its owned package');
  }
  return { legacyHookTarget: legacyOwner !== null ? legacyHook : null, legacySkillDirs };
}

function assertRetirePayloadIntact(nativeId: string, scopeId: string): void {
  const target = piPackagePath(nativeId);
  const legacyHook = hookPackagePath(piHookStore, nativeId);
  assertPiPath(target);
  assertPiPath(legacyHook);
  assertPiPath(piSettingsPath());
  parsePiSettingsDocument(readPiSettingsText());
  if (existsSync(target)) {
    const owner = readHookOwner(target);
    if (owner === null || owner.pluginId !== nativeId || (owner.scopeId !== undefined && owner.scopeId !== scopeId)) {
      throw new Error('Native Pi package ownership does not authorize removal: ' + target);
    }
    if (owner.payloadFingerprint !== undefined && fingerprintSourceTree(target, [NATIVE_HOOK_MARKER]) !== owner.payloadFingerprint) {
      throw new Error('Native package payload was modified after installation; refusing removal: ' + target);
    }
  }
  if (existsSync(legacyHook)) {
    const owner = readHookOwner(legacyHook);
    if (owner === null || owner.pluginId !== nativeId || (owner.scopeId !== undefined && owner.scopeId !== scopeId)) {
      throw new Error('Native hook package ownership does not authorize removal: ' + legacyHook);
    }
    if (owner.payloadFingerprint !== undefined && fingerprintSourceTree(legacyHook, [NATIVE_HOOK_MARKER]) !== owner.payloadFingerprint) {
      throw new Error('Native package payload was modified after installation; refusing removal: ' + legacyHook);
    }
  }
}

function piPreparationDir(attemptId: string, operationId: string): string {
  return resolve(join(piRoot(), '.plgnz', '.plgnz-lifecycle', encodeURIComponent(attemptId), encodeURIComponent(operationId)));
}

function sha256Text(value: string): string {
  const hash = new CryptoHasher('sha256');
  hash.update(value);
  return hash.digest('hex');
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function retentionOf(nativeId: string): LifecycleReadbackData['retention'] {
  const raw = readPiSettingsText();
  if (raw === undefined) {
    return {
      pluginData: { state: 'absent', fingerprint: null },
      inactiveMetadata: { state: 'absent', fingerprint: null },
    };
  }
  const target = piPackagePath(nativeId);
  const legacyHook = hookPackagePath(piHookStore, nativeId);
  const doc = { ...parsePiSettingsDocument(raw) };
  const packages = ((doc['packages'] as unknown[] | undefined) ?? []).filter(item => !piSettingsPackageMatches(item, target));
  if (packages.length > 0) doc['packages'] = packages; else delete doc['packages'];
  const ownExtensions = new Set([join(target, 'extension.mjs'), join(legacyHook, 'extension.mjs')]);
  const extensions = ((doc['extensions'] as string[] | undefined) ?? []).filter(item => !ownExtensions.has(item));
  if (extensions.length > 0) doc['extensions'] = extensions; else delete doc['extensions'];
  const inactiveMetadata: LifecycleReadbackData['retention']['inactiveMetadata'] = Object.keys(doc).length === 0
    ? { state: 'absent', fingerprint: null }
    : { state: 'present', fingerprint: sha256Text(canonicalJson(doc)) };
  return {
    pluginData: { state: 'absent', fingerprint: null },
    inactiveMetadata,
  };
}

function observeReadback(
  identity: Pick<DurableLifecycleOperation, 'adapterId' | 'target' | 'scopeId' | 'packageName' | 'nativeId' | 'route'>,
): LifecycleReadbackData {
  const target = resolve(piPackagePath(identity.nativeId));
  const legacyHook = resolve(hookPackagePath(piHookStore, identity.nativeId));
  const retention = retentionOf(identity.nativeId);
  if (existsSync(target)) {
    const digest = fingerprintTree(target);
    const enabled = piSettingsHasPackage(parsePiSettingsDocument(readPiSettingsText()), target);
    return {
      adapterId: identity.adapterId,
      target: identity.target,
      scopeId: identity.scopeId,
      packageName: identity.packageName,
      nativeId: identity.nativeId,
      route: identity.route,
      presence: 'present',
      enablement: enabled ? 'enabled' : 'disabled',
      activation: enabled ? 'active' : 'inactive',
      transition: piHostTransition,
      installedFingerprint: digest,
      contentRoots: [{ label: 'package', path: target, fingerprint: digest }],
      retention,
    };
  }
  if (existsSync(legacyHook)) {
    const digest = fingerprintTree(legacyHook);
    const entry = join(legacyHook, 'extension.mjs');
    const doc = parsePiSettingsDocument(readPiSettingsText());
    const enabled = ((doc['extensions'] as string[] | undefined) ?? []).includes(entry);
    return {
      adapterId: identity.adapterId,
      target: identity.target,
      scopeId: identity.scopeId,
      packageName: identity.packageName,
      nativeId: identity.nativeId,
      route: identity.route,
      presence: 'present',
      enablement: enabled ? 'enabled' : 'disabled',
      activation: enabled ? 'active' : 'inactive',
      transition: piHostTransition,
      installedFingerprint: digest,
      contentRoots: [{ label: 'package', path: legacyHook, fingerprint: digest }],
      retention,
    };
  }
  return {
    adapterId: identity.adapterId,
    target: identity.target,
    scopeId: identity.scopeId,
    packageName: identity.packageName,
    nativeId: identity.nativeId,
    route: identity.route,
    presence: 'absent',
    enablement: 'disabled',
    activation: 'inactive',
    transition: piHostTransition,
    installedFingerprint: null,
    contentRoots: [],
    retention,
  };
}

type PiRollbackState = {
  settings: string | null;
  legacySkillPaths: string[];
};

function capturePiRollback(nativeId: string, attemptId: string, operationId: string): string {
  const parent = piPreparationDir(attemptId, operationId);
  assertPiPath(parent);
  const reference = join(parent, 'rollback');
  rmSync(reference, { recursive: true, force: true });
  mkdirSync(reference, { recursive: true });
  const target = piPackagePath(nativeId);
  const legacyHook = hookPackagePath(piHookStore, nativeId);
  const legacySkillDirs = findLegacySkillDirs(nativeId);
  if (existsSync(target)) copyTreePreservingModes(target, join(reference, 'package'), true, false);
  if (existsSync(legacyHook)) copyTreePreservingModes(legacyHook, join(reference, 'legacy-hook'), true, false);
  for (const [index, dir] of legacySkillDirs.entries()) {
    copyTreePreservingModes(dir, join(reference, 'legacy-skills', String(index)), true, false);
  }
  const state: PiRollbackState = {
    settings: readPiSettingsText() ?? null,
    legacySkillPaths: legacySkillDirs,
  };
  writeFileSync(join(reference, 'state.json'), JSON.stringify(state));
  return resolve(reference);
}

function restorePiRollback(nativeId: string, reference: string): void {
  const state = JSON.parse(readFileSync(join(reference, 'state.json'), 'utf8')) as PiRollbackState;
  const target = piPackagePath(nativeId);
  const legacyHook = hookPackagePath(piHookStore, nativeId);
  assertPiPath(target);
  assertPiPath(legacyHook);
  assertPiPath(piSettingsPath());

  rmSync(target, { recursive: true, force: true });
  const pkgBackup = join(reference, 'package');
  if (existsSync(pkgBackup)) {
    mkdirSync(dirname(target), { recursive: true });
    copyTreePreservingModes(pkgBackup, target, true, false);
  }

  rmSync(legacyHook, { recursive: true, force: true });
  const legacyBackup = join(reference, 'legacy-hook');
  if (existsSync(legacyBackup)) {
    mkdirSync(dirname(legacyHook), { recursive: true });
    copyTreePreservingModes(legacyBackup, legacyHook, true, false);
  }

  for (const [index, dir] of state.legacySkillPaths.entries()) {
    assertPiPath(dir);
    rmSync(dir, { recursive: true, force: true });
    const skillBackup = join(reference, 'legacy-skills', String(index));
    if (existsSync(skillBackup)) {
      mkdirSync(dirname(dir), { recursive: true });
      copyTreePreservingModes(skillBackup, dir, true, false);
    }
  }

  writeExactFile(piSettingsPath(), state.settings ?? undefined);
}

async function applyPiManaged(handle: DurableLifecycleOperation, stagingRoot: string): Promise<MutationResultData> {
  const receiptId = `apply:${handle.attemptId}:${handle.operationId}`;
  const nativeId = handle.nativeId;
  const target = piPackagePath(nativeId);
  const legacyHook = hookPackagePath(piHookStore, nativeId);
  const { legacyHookTarget, legacySkillDirs } = checkLifecycleTarget(nativeId, handle.scopeId, handle.action === 'update');
  const before = readPiSettingsText();
  const after = nextPiSettings(before, {
    addPackage: target,
    removeExtensions: [join(target, 'extension.mjs'), join(legacyHook, 'extension.mjs')],
  });
  const hasLegacyMigration = legacyHookTarget !== null || legacySkillDirs.length > 0;
  if (!hasLegacyMigration && existsSync(target) && existsSync(stagingRoot)
    && fingerprintTree(target) === fingerprintTree(stagingRoot) && after === before) {
    return { receiptId, changed: false };
  }

  assertPiPath(piPackagesDir());
  mkdirSync(piPackagesDir(), { recursive: true });
  const transaction = mkdtempSync(join(piPackagesDir(), '.plugnz-pi-apply-'));
  const backup = join(transaction, 'previous');
  const legacyHookBackup = join(transaction, 'legacy-hook');
  const legacySkillBackups: Array<{ from: string; backup: string }> = [];
  const expectedFingerprint = fingerprintTree(stagingRoot);
  let activated = false;
  let movedPrevious = false;
  let movedLegacyHook = false;
  let committed = false;
  try {
    if (existsSync(target)) { renameSync(target, backup); movedPrevious = true; }
    if (legacyHookTarget !== null && existsSync(legacyHookTarget)) {
      renameSync(legacyHookTarget, legacyHookBackup);
      movedLegacyHook = true;
    }
    for (const [index, legacyDir] of legacySkillDirs.entries()) {
      const skillBackup = join(transaction, `legacy-skill-${index}`);
      renameSync(legacyDir, skillBackup);
      legacySkillBackups.push({ from: legacyDir, backup: skillBackup });
    }
    renameSync(stagingRoot, target);
    activated = true;
    writePiSettings(before, after);
    committed = true;
  } catch (error) {
    restorePiSettings(before, after);
    if (activated) {
      if (fingerprintTree(target) !== expectedFingerprint) {
        throw new Error('Native Pi package changed during failed activation; retained recovery files: ' + transaction);
      }
      rmSync(target, { recursive: true, force: true });
    }
    for (const item of legacySkillBackups.reverse()) {
      if (!existsSync(item.from)) renameSync(item.backup, item.from);
    }
    if (movedLegacyHook && legacyHookTarget !== null && !existsSync(legacyHookTarget)) {
      renameSync(legacyHookBackup, legacyHookTarget);
    }
    if (movedPrevious && !existsSync(target)) renameSync(backup, target);
    throw error;
  } finally {
    if (committed || (!existsSync(backup) && !existsSync(legacyHookBackup) && legacySkillBackups.every(i => !existsSync(i.backup)))) {
      rmSync(transaction, { recursive: true, force: true });
    }
  }
  return { receiptId, changed: true };
}

async function retirePiManaged(handle: DurableLifecycleOperation): Promise<MutationResultData> {
  const receiptId = `retire:${handle.attemptId}:${handle.operationId}`;
  const nativeId = handle.nativeId;
  assertRetirePayloadIntact(nativeId, handle.scopeId);
  const target = piPackagePath(nativeId);
  const legacyHook = hookPackagePath(piHookStore, nativeId);
  const legacySkillDirs = findLegacySkillDirs(nativeId).filter(dir => {
    const owner = readLegacyPiSkillOwner(dir);
    return owner?.pluginId === nativeId && legacySkillScopeId(nativeId, owner.source) === handle.scopeId;
  });
  const before = readPiSettingsText();
  const after = nextPiSettings(before, {
    removePackage: target,
    removeExtensions: [join(target, 'extension.mjs'), join(legacyHook, 'extension.mjs')],
  });
  if (!existsSync(target) && !existsSync(legacyHook) && legacySkillDirs.length === 0 && after === before) {
    return { receiptId, changed: false };
  }

  const backupParent = existsSync(target) ? piPackagesDir() : existsSync(legacyHook) ? piHookStore.packages() : piRoot();
  assertPiPath(backupParent);
  mkdirSync(backupParent, { recursive: true });
  const transaction = mkdtempSync(join(backupParent, '.plugnz-pi-retire-'));
  const targetBackup = join(transaction, 'target');
  const legacyHookBackup = join(transaction, 'legacy-hook');
  const skillBackups: Array<{ from: string; backup: string }> = [];
  let movedTarget = false;
  let movedLegacyHook = false;
  let committed = false;
  try {
    if (existsSync(target)) { renameSync(target, targetBackup); movedTarget = true; }
    if (existsSync(legacyHook)) { renameSync(legacyHook, legacyHookBackup); movedLegacyHook = true; }
    for (const [index, dir] of legacySkillDirs.entries()) {
      const skillBackup = join(transaction, `legacy-skill-${index}`);
      renameSync(dir, skillBackup);
      skillBackups.push({ from: dir, backup: skillBackup });
    }
    writePiSettings(before, after);
    committed = true;
  } catch (error) {
    restorePiSettings(before, after);
    for (const item of skillBackups.reverse()) {
      if (!existsSync(item.from)) renameSync(item.backup, item.from);
    }
    if (movedLegacyHook && !existsSync(legacyHook)) renameSync(legacyHookBackup, legacyHook);
    if (movedTarget && !existsSync(target)) renameSync(targetBackup, target);
    throw error;
  } finally {
    if (committed || (!existsSync(targetBackup) && !existsSync(legacyHookBackup) && skillBackups.every(i => !existsSync(i.backup)))) {
      rmSync(transaction, { recursive: true, force: true });
    }
  }
  return { receiptId, changed: true };
}

function assertPiDisposition(disposition: CleanupDisposition): void {
  switch (disposition) {
    case 'aborted-preparation':
    case 'verified-commit':
    case 'verified-rollback':
      return;
    default: {
      const unreachable: never = disposition;
      throw new Error(`unknown Pi cleanup disposition: ${String(unreachable)}`);
    }
  }
}

function pruneEmptyDir(path: string): void {
  try {
    if (existsSync(path) && readdirSync(path).length === 0) rmSync(path, { recursive: true, force: true });
  } catch { /* ignore cleanup races */ }
}

function assertNoPiStageCollisions(packageRoot: string, hasHooks: boolean, hasMcp: boolean): void {
  if (existsSync(join(packageRoot, NATIVE_HOOK_MARKER))) {
    throw new Error('Source contains reserved native hook ownership metadata');
  }
  const hasExtension = hasHooks || hasMcp;
  if (hasExtension) {
    const extPath = join(packageRoot, 'extension.mjs');
    if (existsSync(extPath)) throw new Error('Refusing to overwrite authored hook artifact: ' + extPath);
    if (hasHooks) {
      const runtimePath = join(packageRoot, 'hook-runtime.mjs');
      if (existsSync(runtimePath)) throw new Error('Refusing to overwrite authored hook artifact: ' + runtimePath);
    }
  }
  const pkgFile = join(packageRoot, 'package.json');
  if (existsSync(pkgFile)) {
    let parsed: unknown;
    try { parsed = JSON.parse(readFileSync(pkgFile, 'utf8')); }
    catch (error) { throw new Error(`Invalid plugin package.json: ${pkgFile} (${error instanceof Error ? error.message : String(error)})`); }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error(`Invalid plugin package.json: expected JSON object (${pkgFile})`);
    }
    if (Object.hasOwn(parsed as Record<string, unknown>, 'pi')) {
      throw new Error('Refusing to overwrite authored Pi manifest in package.json: ' + pkgFile);
    }
  }
}

const piLifecycleDefinition: LifecycleHostDefinition = {
  id: 'pi',
  evidenceProfiles: piProfiles,
  probeVersion: (target) => probePiVersion(target),
  observeTarget: (target) => observeInventory(target),
  observeNativeMutationScope: () => Promise.resolve({ kind: 'unavailable' }),
  observeNativeProjection: async (request) => {
    assertPiTarget(request.targetObservation.target);
    if ('snapshot' in request) {
      const snapshot = request.snapshot;
      checkLifecycleTarget(snapshot.nativeId, snapshot.scopeId, snapshot.action === 'update');
      const hasHooks = snapshot.inventory.hookDeclarations.some(declaration => declaration.form === 'portable-hooks');
      const hasMcp = snapshot.inventory.components.mcp.length > 0;
      assertNoPiStageCollisions(snapshot.packageRoot, hasHooks, hasMcp);
      const proof = recordedPriorSource(snapshot);
      if (proof !== undefined) {
        const installed = request.targetObservation.installations.find(row => row.nativeId === snapshot.nativeId);
        for (const root of installed?.contentRoots ?? []) {
          const owner = readHookOwner(root.path);
          if (owner === null || owner.pluginId !== proof.nativeId || owner.scopeId !== proof.scopeId
            || owner.source !== proof.revision || owner.fingerprint !== proof.sourceFingerprint
            || owner.sourceType !== 'git' || owner.sourceRevision !== proof.revision || owner.sourceLocator != null) {
            throw new Error('Pi historical Git marker does not match recorded prior Source proof');
          }
        }
      }
      return { kind: 'requires-managed', reasonId: 'pi-managed-package-route' };
    }
    if (request.operation === 'retire') {
      assertRetirePayloadIntact(request.activation.nativeId, request.activation.scopeId);
      return { kind: 'requires-managed', reasonId: 'pi-managed-retirement' };
    }
    return { kind: 'unverified', reasonId: 'pi-disable-unsupported' };
  },
  revalidateTargetPrecondition: async (handle) => ({
    version: await probePiVersion(handle.target),
    targetObservationId: createTargetInventoryObservation('pi', await observeInventory(handle.target)).observationId,
  }),
  stageActivation: async (request) => {
    const snapshot = request.snapshot;
    const nativeId = snapshot.nativeId;
    const at = nativeId.indexOf('@');
    const marketplace = at === -1 ? undefined : nativeId.slice(at + 1);
    const plugin: PluginSource = {
      dir: snapshot.packageRoot,
      name: snapshot.packageName,
      ...(marketplace === undefined || marketplace === 'local' ? {} : { marketplace }),
      ...(snapshot.inventory.package.version === null ? {} : { version: snapshot.inventory.package.version }),
      contentFingerprint: snapshot.packageFingerprint,
    };
    if (existsSync(join(snapshot.packageRoot, NATIVE_HOOK_MARKER))) {
      throw new Error('Source contains reserved native hook ownership metadata');
    }
    checkLifecycleTarget(nativeId, snapshot.scopeId, snapshot.action === 'update');
    const analysis = analyzePiPackage(plugin);
    if (!analysis.deliverable) {
      throw new Error('Pi package has no deliverable component to stage: ' + nativeId);
    }
    const parent = piPreparationDir(snapshot.attemptId, snapshot.operationId);
    assertPiPath(parent);
    mkdirSync(parent, { recursive: true });
    const stage = join(parent, 'stage');
    rmSync(stage, { recursive: true, force: true });
    const locator = snapshot.sourceType === 'git' ? snapshot.nativeGit?.locator ?? null : null;
    const resolved: ResolvedSource = {
      sourceUri: locator ?? snapshot.immutableRevision,
      sha: snapshot.immutableRevision,
      isGit: snapshot.sourceType === 'git',
      plugins: [plugin],
    };
    compilePiPackage(plugin, resolved, analysis, stage, {
      nativeId,
      scopeId: snapshot.scopeId,
      sourceType: snapshot.sourceType,
      sourceRevision: snapshot.immutableRevision,
      sourceLocator: locator,
    });
    return { stagingId: `${snapshot.attemptId}:${snapshot.operationId}`, stagingRoot: resolve(stage) };
  },
  applyLifecycleDirectives: () => Promise.resolve([]),
  applyPins: async (projection) => {
    if (projection.pins.length > 0) throw new Error('Pi packages resolve MCP executables inside extension.mjs rather than MCP pin rewrites');
    return [];
  },
  captureActivationPreparation: async (projection, projectedFingerprint) => ({
    prior: observeReadback(projection),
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
      transition: piHostTransition,
      installedFingerprint: projectedFingerprint,
      contentRoots: [{ label: 'package', path: resolve(piPackagePath(projection.nativeId)), fingerprint: projectedFingerprint }],
      retention: retentionOf(projection.nativeId),
    },
    rollbackReference: capturePiRollback(projection.nativeId, projection.attemptId, projection.operationId),
    rollbackCoverageOperationIds: projection.affectedOperationIds,
  }),
  captureDisablePreparation: async () => {
    throw new Error('pi lifecycle disable is not supported');
  },
  captureRetirementPreparation: async (request): Promise<RetirementPreparationCapture> => ({
    prior: observeReadback({
      adapterId: 'pi',
      target: request.activation.target,
      scopeId: request.activation.scopeId,
      packageName: request.activation.packageName,
      nativeId: request.activation.nativeId,
      route: request.selection.route,
    }),
    rollbackReference: capturePiRollback(request.activation.nativeId, request.attemptId, request.operationId),
    rollbackCoverageOperationIds: request.selection.affectedOperationIds,
    transition: piHostTransition,
  }),
  apply: async (prepared) => applyPiManaged(prepared.handle, prepared.stagingRoot),
  disable: async () => {
    throw new Error('pi lifecycle disable is not supported');
  },
  retire: async (prepared) => retirePiManaged(prepared.handle),
  readback: (handle) => Promise.resolve(observeReadback(handle)),
  rollback: async (handle) => {
    restorePiRollback(handle.nativeId, handle.rollbackReference);
    return { receiptId: `rollback:${handle.attemptId}:${handle.operationId}`, changed: true };
  },
  cleanup: async (reference, disposition) => {
    assertPiDisposition(disposition);
    const dir = piPreparationDir(reference.attemptId, reference.operationId);
    rmSync(dir, { recursive: true, force: true });
    pruneEmptyDir(dirname(dir));
    pruneEmptyDir(dirname(dirname(dir)));
    return { cleanupId: `cleanup:${reference.attemptId}:${reference.operationId}`, completed: true };
  },
};

const basePiLifecycle = createLifecycleHostAdapter(piLifecycleDefinition);

export const piLifecycle: LifecycleHostAdapter = {
  ...basePiLifecycle,
  decideRoute(request) {
    if (request.operation === 'install' || request.operation === 'update') {
      const inv = request.snapshot.inventory;
      const hasPortableHooks = inv.hookDeclarations.some(declaration => declaration.form === 'portable-hooks');
      const hasDeliverable = inv.components.skills.length > 0 || inv.components.mcp.length > 0 || hasPortableHooks;
      if (!hasDeliverable) {
        const version = request.version.kind === 'detected'
          ? request.version
          : { kind: 'detected' as const, version: '1.9.0', probeId: 'pi:static-capability' };
        const checked = { ...request, version } as typeof request;
        if (inv.components.commands.length > 0 || inv.hookDeclarations.length > 0) {
          return selectLifecycleRoute('pi', piProfiles, checked);
        }
        return selectLifecycleRoute('pi', piProfiles.map(profile => createCapabilityEvidenceProfile({
          ...profile,
          operationStatus: 'unsupported',
        })), checked);
      }
      if (inv.autoUpdate.length > 0) {
        const decision = basePiLifecycle.decideRoute(request);
        if (decision.kind !== 'selected') return decision;
        return selectLifecycleRoute('pi', piProfiles.map(profile => createCapabilityEvidenceProfile({
          ...profile,
          semantics: { ...profile.semantics, 'auto-update-control': 'unsupported' },
        })), request);
      }
    }
    return basePiLifecycle.decideRoute(request);
  },
};
