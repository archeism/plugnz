/**
 * Pi 1.9.0 owned package writer: compiles any non-empty combination of
 * `{skills, mcp, portableHooks}` into one Pi Package under
 * `~/.pi/agent/.plgnz/packages/<hash>` registered in `~/.pi/agent/settings.json`
 * `"packages"`, while preserving Pi 1.1.0 portable-hook compatibility, loud
 * agent exclusion, and safe legacy `"extensions"` / standalone migration & removal.
 */
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import type { AddDisposition, AddOptions, HostWriter, IgnoredAddComponent, RemoveOptions } from '../host';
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
import { createLifecycleReason } from '../lifecycle-report';
import {
  inventoryPackageSemantics,
  inventoryWithoutIgnoredComponents,
  openingFrontmatter,
  PACKAGE_SEMANTICS,
  requiredSemanticsForOperation,
  type PackageSemantic,
  type PackageSemanticInventory,
} from '../semantic-inventory';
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
  piSettingsHasExtension,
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

const AGENTS = 'agents';
const SIBLING_HOOK_MANIFESTS = ['.claude-plugin/plugin.json', '.codex-plugin/plugin.json', '.zcode-plugin/plugin.json'] as const;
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
  operations: ['install', 'update'],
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
  operations: ['install', 'update'],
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
  operations: ['install', 'update'],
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

function compilePiPackage(
  plugin: PluginSource,
  resolved: ResolvedSource,
  analysis: PiPackageAnalysis,
  outputDir: string,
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

  const id = idFor(plugin);
  const owner: NativeHookOwner = {
    kind: 'pi-package',
    schemaVersion: 1,
    pluginId: id,
    source: resolved.sourceUri,
    sourceSha: resolved.sha,
    fingerprint: plugin.contentFingerprint ?? fingerprintTree(plugin.dir),
    payloadFingerprint: fingerprintSourceTree(outputDir, [NATIVE_HOOK_MARKER]),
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
    return { ignored: analysis.ignored, skip: !analysis.deliverable };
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
