import { nativeCommandHookProfile } from './native-command-hook-profile';
import { yamlParse } from '../yaml';
import { hookAdapter as portableHookAdapter } from './claude-code-hooks';
import { portableHookProfile } from '../portable-hook-policy';
import { compilePortableHooksInStage, hasAuthoredNativeHookManifest, preflightPortableHooks } from '../hook-install';
import { planPortableAgents, renderPortableAgentMarkdown, PORTABLE_AGENTS_FILE } from '../portable-agents';
/** Claude Code's native cache/registry writer. Kept separate from the read-only reader. */
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import type { AddOptions, HostWriter, InstalledPlugin, PinOptions, PinOutcome } from '../host';
import { shouldNamespaceSkills, type SkillNamespaceOption } from '../skill-namespace';
import { namespaceStagedSkills } from '../skill-namespace-write';
import type { PluginSource, ResolvedSource } from '../source';
import { tomlCommandMarkdown } from '../conversion';
import { managedLoaderProfiles, type LoaderFixture } from './managed-loader';
import { claudeBinary, claudeCode, mcpCandidates, observeClaudeCodeVersion, pluginsDir } from './claude-code';
import { assertClaudeMarketplaceSource } from './claude-native-schema';
import { pinPluginMcpFiles } from '../mcp-write';

import { createCapabilityEvidenceProfile, type CapabilityEvidenceProfile, type CapabilityStatus } from '../capability-evidence';
import { fingerprintLegacyV1SourceTree, fingerprintSourceTree, fingerprintTree } from '../fingerprint';
import { resolveLegacyV1MarkerScopeId } from '../legacy-claim-ownership';
import { recordedPriorSource } from '../prior-source-proof';
import { createLifecycleHostAdapter, createTargetInventoryObservation, selectLifecycleRoute } from '../lifecycle-runtime';
import type {
  DurableLifecycleOperation,
  LifecycleHostAdapter,
  LifecycleHostDefinition,
  LifecycleMutationAction,
  LifecycleReadbackData,
  NativeProjectionData,
  NativeProjectionRequest,
  SelectedLifecycleRoute,
  TargetInstallationData,
  TargetVersionObservation,
} from '../lifecycle-host';
import { PACKAGE_SEMANTICS, PERMISSION_FIELDS, type PackageSemantic, type PackageSemanticInventory } from '../semantic-inventory';
import { validateSourceBinding } from '../source-reference';
import { createDeploymentScopeIdentity } from '../deployment-scope';
import { CryptoHasher } from '../runtime';
const OWNERSHIP = '.plgnz-install.json';
type Ownership = { source: string; pluginId: string; fingerprint: string; adopted?: true; scopeId?: string };
type Registry = { version: number; plugins: Record<string, unknown> };

export const claudeCodeWriter: HostWriter = {
  ...claudeCode,
  supportsAdoption: true,
  plannedNativeId: (plugin) => `${plugin.name}@${plugin.marketplace || 'local'}`,
  legacyNativeIds: (plugin) => plugin.marketplace === undefined ? [plugin.name] : [],
  persistedNativeIdMayAlias: (persisted, requested) =>
    !persisted.includes('@') && (requested === persisted || requested === `${persisted}@local`),
  async add(plugin: PluginSource, resolved: ResolvedSource, opts?: AddOptions): Promise<void | 'unchanged'> {
    const marketplace = plugin.marketplace || 'local';
    const id = `${plugin.name}@${marketplace}`;
    const version = resolved.sha;
    const slot = join(pluginsDir(), 'cache', marketplace, plugin.name);
    const registryFile = join(pluginsDir(), 'installed_plugins.json');
    const settingsFile = join(pluginsDir(), '..', 'settings.json');
    const marketplacesFile = join(pluginsDir(), 'known_marketplaces.json');
    const snapshotRoot = resolved.snapshotDir ?? resolved.sourceUri;
    const frozenSource = resolved.snapshot !== undefined;
    const wrapper = frozenSource || !existsSync(join(snapshotRoot, '.claude-plugin', 'marketplace.json')) ? join(pluginsDir(), 'marketplaces', `.plgnz-${marketplace}`) : undefined;
    for (const path of [slot, registryFile, settingsFile, marketplacesFile]) assertManagedPath(path);
    const registry = readRegistry(registryFile);
    const settings = readSettings(settingsFile);
    const marketplaces = readMarketplaces(marketplacesFile);
    const alreadyOwned = hasAdoptedRegistryInstall(registry, id, resolved.sourceUri, slot);
    const legacy = opts?.adoptExisting && !alreadyOwned ? validateLegacyUserInstall(registry, id, slot, plugin) : undefined;
    const owned = ownedRegistryTarget(registry, id, resolved.sourceUri, slot, version);
    const matchedCatalogMember = legacy === undefined && !alreadyOwned && !hasUserRegistryInstall(registry, id) &&
      matchesNativeCatalogMember(marketplaces, marketplace, plugin, resolved);
    const preserveNativeMarketplace = legacy !== undefined || alreadyOwned || matchedCatalogMember;
    const target = owned ??
      (legacy !== undefined && existsSync(join(slot, version)) && readOwnership(join(slot, version)) === null
        ? join(slot, `${version}.plgnz`)
        : join(slot, version));
    assertManagedPath(target);
    if (existsSync(target)) assertNoSymlinks(target);
    const existing = readOwnership(target);
    assertTargetIsReplaceable(target, existing, id, resolved.sourceUri);
    assertNoForeignRegistryEntry(registry, id, target, resolved.sourceUri, legacy);
    if (!preserveNativeMarketplace && wrapper !== undefined) assertManagedPath(wrapper);
    if (!preserveNativeMarketplace) validateMarketplaceRegistration(marketplaces, marketplace, snapshotRoot, resolved.sourceUri, plugin, frozenSource);
    if (opts?.dryRun) {
      const stage = mkdtempSync(join(tmpdir(), 'plgnz-claude-dry-run-'));
      try { stagePlugin(plugin.dir, stage, plugin.name, version, opts?.namespaceSkills); }
      finally { rmSync(stage, { recursive: true, force: true }); }
      console.log(`[claude-code] would activate directory: ${target}`);
      console.log(`[claude-code] would update registry: ${registryFile}`);
      return;
    }
    mkdirSync(slot, { recursive: true });
    assertManagedPath(slot);
    const stage = mkdtempSync(join(slot, '.plgnz-stage-'));
    const ownedWrapper = preserveNativeMarketplace ? undefined : wrapper;
    const wrapperSnapshot = ownedWrapper === undefined ? undefined : snapshotDirectory(ownedWrapper);
    let durable = false;
    try {
      stagePlugin(plugin.dir, stage, plugin.name, version, opts?.namespaceSkills);
      const nextMarketplaces = preserveNativeMarketplace ? undefined : marketplacesWithLocalSource(marketplaces, marketplace, snapshotRoot, resolved.sourceUri, plugin, frozenSource);
      writeFileSync(join(stage, OWNERSHIP), JSON.stringify({ source: resolved.sourceUri, pluginId: id, fingerprint: plugin.contentFingerprint ?? '', ...(preserveNativeMarketplace ? { adopted: true } : {}) }));
      const unchanged = existing !== null && existing.fingerprint === (plugin.contentFingerprint ?? '') && sameTree(stage, target);
      if (unchanged) {
        try {
          writeRegistry(registryFile, registryWithEntry(registry, id, target, version, resolved));
          writeSettings(settingsFile, settingsWithEnabled(settings, id, true));
          if (nextMarketplaces !== undefined) writeMarketplaces(marketplacesFile, nextMarketplaces);
          durable = true;
        } catch (error) {
          restoreMetadata(registryFile, registry, settingsFile, settings, nextMarketplaces === undefined ? undefined : marketplacesFile, nextMarketplaces === undefined ? undefined : marketplaces);
          throw error;
        }
        return 'unchanged';
      }
      let activation: { commit(): void; rollback(): void } | undefined;
      try {
        activation = activate(stage, target, slot);
        writeRegistry(registryFile, registryWithEntry(registry, id, target, version, resolved));
        writeSettings(settingsFile, settingsWithEnabled(settings, id, true));
        if (nextMarketplaces !== undefined) writeMarketplaces(marketplacesFile, nextMarketplaces);
        durable = true;
      } catch (error) {
        activation?.rollback();
        restoreMetadata(registryFile, registry, settingsFile, settings, nextMarketplaces === undefined ? undefined : marketplacesFile, nextMarketplaces === undefined ? undefined : marketplaces);
        throw error;
      }
      // The registry is durable before old cache content is discarded. A cleanup
      // failure must never roll back the now-active target.
      activation.commit();
      cleanupPriorOwnedPaths(registry, id, target, resolved.sourceUri);
    } catch (error) {
      // Once metadata points at the new cache, cleanup errors must preserve the
      // durable activation rather than resurrecting its old wrapper.
      if (!durable) restoreDirectory(ownedWrapper, wrapperSnapshot);
      rmSync(stage, { recursive: true, force: true });
      throw error;
    }
    finally {
      rmSync(stage, { recursive: true, force: true });
      if (wrapperSnapshot !== undefined) rmSync(wrapperSnapshot, { recursive: true, force: true });
    }
  },
  async pin(plugin: InstalledPlugin, opts?: PinOptions): Promise<PinOutcome> {
    if (plugin.path === undefined || !existsSync(plugin.path)) return { changes: [], refusals: [] };
    return pinPluginMcpFiles(plugin.path, mcpCandidates(), opts);
  },
  async remove(id: string): Promise<void> {
    const registryFile = join(pluginsDir(), 'installed_plugins.json');
    const settingsFile = join(pluginsDir(), '..', 'settings.json');
    for (const path of [registryFile, settingsFile]) assertManagedPath(path);
    const settings = readSettings(settingsFile);
    if (!existsSync(registryFile)) {
      const enabled = settings['enabledPlugins'];
      if (typeof enabled === 'object' && enabled !== null && !Array.isArray(enabled) && (enabled as Record<string, unknown>)[id] === true) writeSettings(settingsFile, settingsWithEnabled(settings, id, false));
      return;
    }
    const registry = readRegistry(registryFile);
    const row = registry.plugins[id];
    if (!Array.isArray(row)) return;
    const ownedRows = row.filter(record => typeof record === 'object' && record !== null && (record as Record<string, unknown>)['scope'] === 'user');
    const ownedPaths = ownedRows.flatMap(record => {
      if (typeof record !== 'object' || record === null) return [];
      const path = (record as Record<string, unknown>)['installPath'];
      return typeof path === 'string' && readOwnership(path)?.pluginId === id ? [path] : [];
    });
    if (ownedRows.length === 0 || ownedPaths.length !== ownedRows.length) throw new Error(`claude-code user registry entry ${id} is not wholly plgnz-owned; refusing to remove it`);
    const backups: Array<{ commit(): void; rollback(): void }> = [];
    try {
      for (const path of ownedPaths) backups.push(moveAside(path));
      const next: Registry = { ...registry, plugins: { ...registry.plugins } };
      const retained = row.filter(record => !ownedRows.includes(record));
      if (retained.length === 0) delete next.plugins[id]; else next.plugins[id] = retained;
      writeRegistry(registryFile, next);
      writeSettings(settingsFile, settingsWithEnabled(settings, id, false));
    } catch (error) {
      for (const backup of backups.reverse()) backup.rollback();
      restoreMetadata(registryFile, registry, settingsFile, settings);
      throw error;
    }
    // Do not attempt rollback after any deletion cleanup has begun: the
    // registry removal is already durable and the active state is correct.
    for (const backup of backups) backup.commit();
    const marketplacesFile = join(pluginsDir(), 'known_marketplaces.json');
    const marketplaces = readMarketplaces(marketplacesFile);
    const at = id.indexOf('@'); const market = at === -1 ? undefined : id.slice(at + 1);
    const entry = market ? marketplaces[market] as Record<string, unknown> | undefined : undefined;
    const path = entry?.['installLocation'];
    if (typeof path === 'string') {
      const plugin = id.slice(0, id.indexOf('@'));
      const copy = join(path, 'plugins', plugin);
      if (readOwnership(copy)?.pluginId === id) {
        rmSync(copy, { recursive: true, force: true });
        const manifest = join(path, '.claude-plugin', 'marketplace.json');
        if (existsSync(manifest)) {
          const document: unknown = JSON.parse(readFileSync(manifest, 'utf8'));
          if (typeof document === 'object' && document !== null && !Array.isArray(document)) {
            const current = document as Record<string, unknown>;
            const entries = Array.isArray(current['plugins']) ? current['plugins'] : [];
            writeFileSync(manifest, JSON.stringify({ ...current, plugins: entries.filter(value => !(typeof value === 'object' && value !== null && (value as Record<string, unknown>)['name'] === plugin)) }, null, 2));
          }
        }
      }
      if (readOwnership(path)?.pluginId === `marketplace@${market}` && readdirSync(join(path, 'plugins')).length === 0) { rmSync(path, { recursive: true, force: true }); const next = { ...marketplaces }; delete next[market as string]; writeMarketplaces(marketplacesFile, next); }
    }
  },
};

function stagePlugin(
  source: string,
  stage: string,
  fallbackName: string,
  fallbackVersion: string,
  namespaceSkills?: SkillNamespaceOption,
  commandDirectory = false,
): void {
  cpSync(source, stage, { recursive: true });
  assertNoSymlinks(stage);
  if (shouldNamespaceSkills(namespaceSkills, false)) {
    namespaceStagedSkills(stage, fallbackName);
  }
  if (!hasAuthoredNativeHookManifest(stage, '.claude-plugin/plugin.json')) {
    compilePortableHooksInStage(portableHookAdapter, stage);
  }
  const agents = planPortableAgents(stage, 'claude-code');
  if (agents !== null) {
    for (const agent of agents) writeFileSync(join(stage, agent.path), renderPortableAgentMarkdown(agent));
    rmSync(join(stage, PORTABLE_AGENTS_FILE));
  }
  const root = join(stage, 'plugin.json');
  const canonical = join(stage, '.plugin', 'plugin.json');
  const manifest = existsSync(canonical) ? canonical : existsSync(root) ? root : undefined;
  if (manifest === undefined) throw new Error('Claude Code stage has no Agent Plugins manifest');
  const canonicalManifest = parseManifest(manifest, 'canonical');
  if (canonicalManifest.name !== fallbackName) throw new Error(`Claude Code canonical manifest name ${canonicalManifest.name} does not match selected plugin ${fallbackName}`);
  const native = join(stage, '.claude-plugin', 'plugin.json');
  if (agents !== null && existsSync(native)) {
    const metadata = JSON.parse(readFileSync(native, 'utf8')) as Record<string, unknown>;
    if (metadata['agents'] !== undefined) throw new Error('Portable agents use native agents/*.md discovery; omit the Claude manifest agents override');
  }
  if (!existsSync(native)) {
    mkdirSync(dirname(native), { recursive: true });
    writeFileSync(native, JSON.stringify({ name: canonicalManifest.name, version: canonicalManifest.version ?? fallbackVersion, description: canonicalManifest.description, skills: './skills/' }));
  }
  projectNativeMcp(stage);
  projectRootCommandsToNative(stage);
  projectNativeCommands(stage, native, commandDirectory);
  const nativeManifest = parseManifest(native, 'Claude Code');
  if (nativeManifest.name !== canonicalManifest.name || (canonicalManifest.version !== undefined && nativeManifest.version !== canonicalManifest.version)) throw new Error('Claude Code native manifest identity does not match the canonical manifest');
  for (const path of [join(stage, 'skills'), join(stage, 'commands'), join(stage, '.claude', 'commands')]) {
    if (existsSync(path) && !statSync(path).isDirectory()) throw new Error(`Claude Code stage native content path is not a directory: ${path}`);
  }
  if (fallbackName.length === 0) throw new Error('Claude Code plugin name is empty');
}

/** Claude's native loader reads `.mcp.json`; Agent Plugins packages author `mcp.json`. */
function projectNativeMcp(stage: string): void {
  const canonical = join(stage, 'mcp.json');
  const native = join(stage, '.mcp.json');
  const declarations = [canonical, native].filter(existsSync).map(file => {
    const value: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Claude Code MCP declaration must be an object: ${file}`);
    const servers = (value as Record<string, unknown>)['mcpServers'];
    if (servers === null || typeof servers !== 'object' || Array.isArray(servers)) throw new Error(`Claude Code MCP declaration must contain a server object: ${file}`);
    return { file, value, servers };
  });
  const projectedCanonical = declarations[0]?.file === canonical ? claudeNativeMcpValue(declarations[0].servers) : undefined;
  const nativeServers = declarations.find(declaration => declaration.file === native)?.servers;
  if (projectedCanonical !== undefined && nativeServers !== undefined && canonicalJson(projectedCanonical) !== canonicalJson(nativeServers)) {
    throw new Error('conflicting Claude Code canonical and native MCP declarations');
  }
  if (declarations[0]?.file === canonical && !existsSync(native)) {
    writeFileSync(native, JSON.stringify(claudeNativeMcpValue(declarations[0].value), null, 2));
  }
}

function claudeNativeMcpValue(value: unknown): unknown {
  if (typeof value === 'string') return value.replaceAll('${PLUGIN_ROOT}', '${CLAUDE_PLUGIN_ROOT}');
  if (Array.isArray(value)) return value.map(claudeNativeMcpValue);
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, claudeNativeMcpValue(item)]));
  return value;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return JSON.stringify(value.map(canonicalJson));
  if (value !== null && typeof value === 'object') return JSON.stringify(Object.entries(value)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, item]) => [key, canonicalJson(item)]));
  return JSON.stringify(value) ?? 'null';
}

/** Root command sources map into Claude Code's native discovery path when
 * the package has no explicit .claude/commands tree (spec §2): Markdown
 * commands pass through and TOML prompt commands convert there. The
 * package's own command bytes are never modified — Claude Code installs are
 * byte-preserving. */
function projectRootCommandsToNative(stage: string): void {
  const nativeCommands = join(stage, '.claude', 'commands');
  if (existsSync(nativeCommands)) return;
  const rootCommands = join(stage, 'commands');
  if (!existsSync(rootCommands)) return;
  const entries = readdirSync(rootCommands).sort();
  const markdown = entries.filter((file) => file.endsWith('.md'));
  const toml = entries.filter((file) => file.endsWith('.toml'));
  if (markdown.length === 0 && toml.length === 0) return;
  mkdirSync(nativeCommands, { recursive: true });
  for (const file of markdown) cpSync(join(rootCommands, file), join(nativeCommands, file));
  if (markdown.length > 0) return;
  for (const file of toml) {
    const projected = tomlCommandMarkdown(join(rootCommands, file));
    writeFileSync(join(nativeCommands, `${projected.name}.md`), projected.text);
  }
}

/** Some loaders silently skip explicit files but discover the same directory. */
function projectNativeCommands(stage: string, native: string, commandDirectory: boolean): void {
  const commandsRoot = join(stage, '.claude', 'commands');
  if (!existsSync(commandsRoot)) return;
  const commands = readdirSync(commandsRoot).filter(file => file.endsWith('.md')).sort().map(file => `./.claude/commands/${file}`);
  if (commands.length === 0) return;
  const parsed: unknown = JSON.parse(readFileSync(native, 'utf8'));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('Invalid Claude Code manifest');
  const manifest = parsed as Record<string, unknown>;
  if (manifest['commands'] !== undefined) {
    const listed = manifest['commands'];
    if (commandDirectory && listed === './.claude/commands/') return;
    if (!Array.isArray(listed) || !commands.every(command => listed.includes(command))) throw new Error('Claude Code manifest does not enumerate every native Markdown command');
    if (!commandDirectory) return;
    if (listed.length !== commands.length) throw new Error('Claude Code command directory cannot replace additional manifest entries');
  }
  manifest['commands'] = commandDirectory ? './.claude/commands/' : commands;
  writeFileSync(native, JSON.stringify(manifest, null, 2));
}

function parseManifest(file: string, kind: string): { name: string; version?: string; description?: string } {
  let value: unknown;
  try { value = JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { throw new Error(`Invalid ${kind} manifest: ${error instanceof Error ? error.message : String(error)}`); }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`Invalid ${kind} manifest`);
  const manifest = value as Record<string, unknown>;
  if (typeof manifest['name'] !== 'string' || manifest['name'] === '') throw new Error(`Invalid ${kind} manifest identity`);
  if (manifest['version'] !== undefined && (typeof manifest['version'] !== 'string' || manifest['version'] === '')) throw new Error(`Invalid ${kind} manifest identity`);
  return { name: manifest['name'], ...(typeof manifest['version'] === 'string' ? { version: manifest['version'] } : {}), ...(typeof manifest['description'] === 'string' ? { description: manifest['description'] } : {}) };
}

function readRegistry(file: string): Registry {
  if (!existsSync(file)) return { version: 2, plugins: {} };
  let value: unknown;
  try { value = JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { throw new Error(`Invalid Claude Code plugin registry: ${file} (${error instanceof Error ? error.message : String(error)})`); }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`Invalid Claude Code plugin registry: ${file}`);
  const root = value as Record<string, unknown>;
  if (typeof root['plugins'] !== 'object' || root['plugins'] === null || Array.isArray(root['plugins'])) throw new Error(`Invalid Claude Code plugin registry: ${file}`);
  return { version: typeof root['version'] === 'number' ? root['version'] : 2, plugins: root['plugins'] as Record<string, unknown> };
}

function readSettings(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  let value: unknown;
  try { value = JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { throw new Error(`Invalid Claude Code settings: ${file} (${error instanceof Error ? error.message : String(error)})`); }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`Invalid Claude Code settings: ${file}`);
  const settings = value as Record<string, unknown>;
  if (settings['enabledPlugins'] !== undefined && (typeof settings['enabledPlugins'] !== 'object' || settings['enabledPlugins'] === null || Array.isArray(settings['enabledPlugins']))) throw new Error(`Invalid Claude Code enabledPlugins setting: ${file}`);
  return settings;
}

function readMarketplaces(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  let value: unknown;
  try { value = JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { throw new Error(`Invalid Claude Code marketplace registry: ${file} (${error instanceof Error ? error.message : String(error)})`); }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`Invalid Claude Code marketplace registry: ${file}`);
  return value as Record<string, unknown>;
}

/** Pinned Claude 2.1.275/2.1.295 native registry schema; see issue35 native source evidence.
 * Native strings have no date/nonempty refinement. Unknown metadata is retained.
 * Source variants and nested settings plugins are version-aware, read-only checks.
 */
function assertLifecycleMarketplaceEnvelope(version: string | undefined): void {
  const file = join(pluginsDir(), 'known_marketplaces.json');
  for (const [name, entry] of Object.entries(readMarketplaces(file))) {
    const invalid = (field: string, expectation: string): never => {
      throw new Error(`Invalid Claude Code marketplace registry: ${file}: ${name}.${field}: expected ${expectation}; repair the native configuration before retrying (no automatic edits)`);
    };
    if (!isRecord(entry)) return invalid('entry', 'object');
    assertClaudeMarketplaceSource(entry['source'], 'source', version, invalid);
    for (const field of ['installLocation', 'lastUpdated']) if (typeof entry[field] !== 'string') invalid(field, 'string');
    if (entry['autoUpdate'] !== undefined && typeof entry['autoUpdate'] !== 'boolean') invalid('autoUpdate', 'boolean');
  }
}

function marketplacesWithLocalSource(marketplaces: Record<string, unknown>, name: string, sourcePath: string, sourceIdentity: string, plugin: PluginSource, forceWrapper: boolean): Record<string, unknown> {
  const manifest = join(sourcePath, '.claude-plugin', 'marketplace.json');
  const catalog = validateMarketplaceRegistration(marketplaces, name, sourcePath, sourceIdentity, plugin, forceWrapper);
  if (forceWrapper || !existsSync(manifest)) {
    const marker = join(catalog, OWNERSHIP);
    const copy = join(catalog, 'plugins', plugin.name);
    rmSync(copy, { recursive: true, force: true });
    cpSync(plugin.dir, copy, { recursive: true });
    writeFileSync(join(copy, OWNERSHIP), JSON.stringify({ source: sourceIdentity, pluginId: `${plugin.name}@${name}`, fingerprint: plugin.contentFingerprint ?? '' }));
    mkdirSync(join(catalog, '.claude-plugin'), { recursive: true });
    const current = existsSync(join(catalog, '.claude-plugin', 'marketplace.json')) ? JSON.parse(readFileSync(join(catalog, '.claude-plugin', 'marketplace.json'), 'utf8')) as { plugins?: unknown[] } : {};
    const plugins = Array.isArray(current.plugins) ? current.plugins.filter(entry => !(typeof entry === 'object' && entry !== null && (entry as Record<string, unknown>)['name'] === plugin.name)) : [];
    plugins.push({ name: plugin.name, source: `./plugins/${plugin.name}` });
    writeFileSync(join(catalog, '.claude-plugin', 'marketplace.json'), JSON.stringify({ name, owner: { name: 'plgnz' }, plugins }));
    writeFileSync(marker, JSON.stringify({ source: 'plgnz-wrapper', pluginId: `marketplace@${name}`, fingerprint: '' }));
  }
  let document: unknown;
  try { document = JSON.parse(readFileSync(join(catalog, '.claude-plugin', 'marketplace.json'), 'utf8')); }
  catch (error) { throw new Error(`Invalid Claude Code marketplace manifest: ${error instanceof Error ? error.message : String(error)}`); }
  if (typeof document !== 'object' || document === null || (document as Record<string, unknown>)['name'] !== name) throw new Error(`Claude Code marketplace manifest identity does not match ${name}`);
  return { ...marketplaces, [name]: { source: { source: 'directory', path: catalog }, installLocation: catalog, lastUpdated: new Date().toISOString() } };
}

/** Read-only preflight shared by real activation and dry-run. */
function validateMarketplaceRegistration(marketplaces: Record<string, unknown>, name: string, sourcePath: string, sourceIdentity: string, plugin: PluginSource, forceWrapper: boolean): string {
  if (!sourcePath.startsWith('/')) throw new Error(`Claude Code marketplace registration for remote source ${name} is unverified`);
  const manifest = join(sourcePath, '.claude-plugin', 'marketplace.json');
  const catalog = !forceWrapper && existsSync(manifest) ? sourcePath : join(pluginsDir(), 'marketplaces', `.plgnz-${name}`);
  if (!existsSync(manifest) && existsSync(catalog)) {
    assertNoSymlinks(catalog);
    const wrapper = readOwnership(catalog);
    if (wrapper?.pluginId !== `marketplace@${name}` || wrapper.source !== 'plgnz-wrapper') throw new Error(`Claude Code marketplace wrapper ${catalog} is foreign; refusing to replace it`);
    const copy = join(catalog, 'plugins', plugin.name);
    if (existsSync(copy) && readOwnership(copy)?.source !== sourceIdentity) throw new Error(`Claude Code marketplace wrapper plugin ${copy} is foreign; refusing to replace it`);
  }
  if (existsSync(join(catalog, '.claude-plugin', 'marketplace.json'))) {
    let document: unknown;
    try { document = JSON.parse(readFileSync(join(catalog, '.claude-plugin', 'marketplace.json'), 'utf8')); }
    catch (error) { throw new Error(`Invalid Claude Code marketplace manifest: ${error instanceof Error ? error.message : String(error)}`); }
    if (typeof document !== 'object' || document === null || (document as Record<string, unknown>)['name'] !== name) throw new Error(`Claude Code marketplace manifest identity does not match ${name}`);
  }
  const existing = marketplaces[name];
  if (typeof existing === 'object' && existing !== null) {
    const previous = ((existing as Record<string, unknown>)['source'] as Record<string, unknown> | undefined)?.['path'];
    if (typeof previous === 'string' && previous !== catalog && previous !== sourceIdentity) throw new Error(`Claude Code marketplace ${name} is registered from a different source; refusing to replace it`);
  }
  return catalog;
}

/** Restore durable metadata without letting a restoration failure strand a cache swap. */
function restoreMetadata(registryFile: string, registry: Registry, settingsFile: string, settings: Record<string, unknown>, marketplacesFile?: string, marketplaces?: Record<string, unknown>): void {
  try { writeRegistry(registryFile, registry); } catch { /* the failed atomic write left this file untouched */ }
  try { writeSettings(settingsFile, settings); } catch { /* preserve the original operation error */ }
  if (marketplacesFile !== undefined && marketplaces !== undefined) {
    try { writeMarketplaces(marketplacesFile, marketplaces); } catch { /* preserve the original operation error */ }
  }
}

/** Snapshot an owned wrapper so wrapper, cache, and registries share one rollback boundary. */
function snapshotDirectory(directory: string): string | undefined {
  if (!existsSync(directory)) return undefined;
  assertNoSymlinks(directory);
  const snapshot = mkdtempSync(join(tmpdir(), 'plgnz-claude-wrapper-'));
  cpSync(directory, join(snapshot, 'previous'), { recursive: true });
  return snapshot;
}

function restoreDirectory(directory: string | undefined, snapshot: string | undefined): void {
  if (directory === undefined) return;
  rmSync(directory, { recursive: true, force: true });
  const previous = snapshot === undefined ? undefined : join(snapshot, 'previous');
  if (previous !== undefined && existsSync(previous)) {
    mkdirSync(dirname(directory), { recursive: true });
    renameSync(previous, directory);
  }
}

function settingsWithEnabled(settings: Record<string, unknown>, id: string, enabled: boolean): Record<string, unknown> {
  const prior = settings['enabledPlugins'];
  const plugins = typeof prior === 'object' && prior !== null && !Array.isArray(prior) ? prior as Record<string, unknown> : {};
  return { ...settings, enabledPlugins: { ...plugins, [id]: enabled } };
}

function registryWithEntry(registry: Registry, id: string, installPath: string, version: string, resolved: ResolvedSource): Registry {
  const now = new Date().toISOString();
  const prior = Array.isArray(registry.plugins[id]) ? registry.plugins[id] : [];
  const user = prior.find(value => typeof value === 'object' && value !== null && (value as Record<string, unknown>)['scope'] === 'user');
  const entry: Record<string, unknown> = typeof user === 'object' && user !== null ? { ...(user as Record<string, unknown>) } : { scope: 'user', installedAt: now };
  entry['installPath'] = installPath; entry['version'] = version; entry['lastUpdated'] = now;
  if (resolved.isGit) entry['gitCommitSha'] = resolved.sha; else delete entry['gitCommitSha'];
  let replaced = false;
  const rows = prior.map(value => {
    if (!replaced && typeof value === 'object' && value !== null && (value as Record<string, unknown>)['scope'] === 'user') { replaced = true; return entry; }
    return value;
  });
  if (!replaced) rows.push(entry);
  return { ...registry, plugins: { ...registry.plugins, [id]: rows } };
}

function writeRegistry(file: string, registry: Registry): void {
  writeJsonAtomically(file, registry);
}

function writeSettings(file: string, settings: Record<string, unknown>): void {
  writeJsonAtomically(file, settings);
}

function writeMarketplaces(file: string, marketplaces: Record<string, unknown>): void {
  writeJsonAtomically(file, marketplaces);
}

function writeJsonAtomically(file: string, value: unknown): void {
  assertManagedPath(file);
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.plgnz-${Date.now()}`;
  assertManagedPath(temp);
  try { writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`); renameSync(temp, file); }
  finally { rmSync(temp, { force: true }); }
}

function assertNoForeignRegistryEntry(registry: Registry, id: string, target: string, source: string, adoptedLegacy?: string): void {
  const rows = registry.plugins[id]; if (!Array.isArray(rows)) return;
  for (const row of rows) {
    if (typeof row !== 'object' || row === null || (row as Record<string, unknown>)['scope'] !== 'user') continue;
    const path = (row as Record<string, unknown>)['installPath'];
    if (typeof path !== 'string' || path === target || !existsSync(path)) continue;
    if (path === adoptedLegacy) continue;
    const ownership = readOwnership(path);
    if (ownership?.pluginId !== id || ownership.source !== source) throw new Error(`claude-code user install ${id} points at ${path}; refusing to replace it`);
  }
}

/** A legacy native row may be superseded only through explicit adoption. The old cache is never marked or removed. */
function validateLegacyUserInstall(registry: Registry, id: string, slot: string, plugin: PluginSource): string | undefined {
  const rows = Array.isArray(registry.plugins[id]) ? registry.plugins[id] : [];
  const users = rows.filter((row): row is Record<string, unknown> => typeof row === 'object' && row !== null && (row as Record<string, unknown>)['scope'] === 'user');
  if (users.length === 0) return undefined;
  if (users.length !== 1) throw new Error(`claude-code user install ${id} is ambiguous; refusing adoption`);
  const row = users[0]!;
  const path = row['installPath'];
  if (typeof path !== 'string' || dirname(path) !== slot || !existsSync(path)) throw new Error(`claude-code user install ${id} is outside its native cache slot; refusing adoption`);
  assertNoSymlinks(path);
  if (readOwnership(path) !== null) throw new Error(`claude-code user install ${id} is already owned; refusing legacy adoption`);
  const manifest = parseManifest(join(path, '.claude-plugin', 'plugin.json'), 'existing native');
  const selected = parseManifest(join(plugin.dir, 'plugin.json'), 'selected canonical');
  if (manifest.name !== plugin.name || manifest.version === undefined || manifest.version !== selected.version || row['version'] !== manifest.version) {
    throw new Error(`claude-code user install ${id} native identity does not match the selected plugin; refusing adoption`);
  }
  return path;
}

/** Once a marker-owned adoption is active, updates keep using its registry-selected sibling slot. */
function ownedRegistryTarget(registry: Registry, id: string, source: string, slot: string, version: string): string | undefined {
  const rows = Array.isArray(registry.plugins[id]) ? registry.plugins[id] : [];
  const users = rows.filter((row): row is Record<string, unknown> => typeof row === 'object' && row !== null && (row as Record<string, unknown>)['scope'] === 'user');
  if (users.length !== 1) return undefined;
  const path = users[0]!['installPath'];
  if (typeof path !== 'string' || dirname(path) !== slot || path !== join(slot, `${version}.plgnz`) || !existsSync(path)) return undefined;
  const ownership = readOwnership(path);
  return ownership?.pluginId === id && ownership.source === source ? path : undefined;
}

/** A later source SHA gets a new cache slot but retains the native marketplace established before adoption. */
function hasAdoptedRegistryInstall(registry: Registry, id: string, source: string, slot: string): boolean {
  const rows = Array.isArray(registry.plugins[id]) ? registry.plugins[id] : [];
  const users = rows.filter((row): row is Record<string, unknown> => typeof row === 'object' && row !== null && (row as Record<string, unknown>)['scope'] === 'user');
  if (users.length !== 1) return false;
  const path = users[0]!['installPath'];
  if (typeof path !== 'string' || dirname(path) !== slot || !existsSync(path)) return false;
  const ownership = readOwnership(path);
  return ownership?.pluginId === id && ownership.source === source && ownership.adopted === true;
}

function hasUserRegistryInstall(registry: Registry, id: string): boolean {
  const rows = registry.plugins[id];
  return Array.isArray(rows) && rows.some(row => typeof row === 'object' && row !== null && (row as Record<string, unknown>)['scope'] === 'user');
}

/** A new member may keep a native catalog only if that catalog delivers identical staged bytes. */
function matchesNativeCatalogMember(marketplaces: Record<string, unknown>, name: string, plugin: PluginSource, resolved: ResolvedSource): boolean {
  const registration = marketplaces[name];
  if (typeof registration !== 'object' || registration === null || Array.isArray(registration)) return false;
  const record = registration as Record<string, unknown>;
  const source = record['source'];
  if (typeof source !== 'object' || source === null || Array.isArray(source)) return false;
  const sourceRecord = source as Record<string, unknown>;
  const catalog = sourceRecord['path'];
  if (sourceRecord['source'] !== 'directory' || typeof catalog !== 'string' || catalog !== record['installLocation'] || !catalog.startsWith('/') || catalog === resolved.sourceUri) return false;
  if (!containedPath(resolved.sourceUri, plugin.sourceDir ?? plugin.dir)) return false;
  const manifest = join(catalog, '.claude-plugin', 'marketplace.json');
  if (!existsSync(manifest)) return false;
  assertCatalogPath(catalog, manifest);
  let document: unknown;
  try { document = JSON.parse(readFileSync(manifest, 'utf8')); } catch { return false; }
  if (typeof document !== 'object' || document === null || Array.isArray(document)) return false;
  const catalogManifest = document as Record<string, unknown>;
  if (catalogManifest['name'] !== name || !Array.isArray(catalogManifest['plugins'])) return false;
  const selected = catalogManifest['plugins'].filter(item => typeof item === 'object' && item !== null && (item as Record<string, unknown>)['name'] === plugin.name);
  if (selected.length !== 1) return false;
  const memberSource = (selected[0] as Record<string, unknown>)['source'];
  if (typeof memberSource !== 'string' || !memberSource.startsWith('./')) return false;
  const nativeDir = resolve(catalog, memberSource);
  if (!containedPath(catalog, nativeDir) || nativeDir === resolve(catalog)) return false;
  assertCatalogPath(catalog, nativeDir);
  if (!existsSync(nativeDir) || !lstatSync(nativeDir).isDirectory()) return false;
  const stages = mkdtempSync(join(tmpdir(), 'plgnz-claude-catalog-proof-'));
  try {
    const incoming = join(stages, 'incoming');
    const native = join(stages, 'native');
    stagePlugin(plugin.dir, incoming, plugin.name, resolved.sha);
    stagePlugin(nativeDir, native, plugin.name, resolved.sha);
    return sameTree(incoming, native);
  } finally { rmSync(stages, { recursive: true, force: true }); }
}

function containedPath(root: string, path: string): boolean {
  if (!root.startsWith('/') || !path.startsWith('/')) return false;
  const suffix = relative(resolve(root), resolve(path));
  return suffix !== '..' && !suffix.startsWith('../') && !suffix.startsWith('..\\');
}

function assertCatalogPath(root: string, path: string): void {
  if (!containedPath(root, path)) throw new Error(`Claude Code native catalog member escapes catalog: ${path}`);
  const target = resolve(path);
  let current = resolve(root);
  for (const part of ['', ...relative(current, target).split('/').filter(Boolean)]) {
    if (part !== '') current = join(current, part);
    const stat = lstatSync(current);
    if (stat.isSymbolicLink()) throw new Error(`Claude Code native catalog path contains symlink: ${current}`);
    if (current !== target && !stat.isDirectory()) throw new Error(`Claude Code native catalog path is not a directory: ${current}`);
  }
}

function assertTargetIsReplaceable(target: string, ownership: Ownership | null, id: string, source: string): void {
  if (existsSync(target) && ownership === null) throw new Error(`claude-code cache slot ${target} is unowned; refusing to replace it`);
  if (ownership !== null && (ownership.pluginId !== id || ownership.source !== source)) throw new Error(`claude-code cache slot ${target} has a different owned source identity; refusing to replace it`);
}

/** Check only path components this operation will read or write, including dangling links. */
function assertManagedPath(path: string): void {
  const root = resolve(join(pluginsDir(), '..'));
  const target = resolve(path);
  const suffix = relative(root, target);
  if (suffix === '..' || suffix.startsWith('../') || suffix.startsWith('..\\')) throw new Error(`Claude Code managed path escapes its root: ${path}`);
  let current = root;
  for (const part of ['', ...suffix.split('/').filter(Boolean)]) {
    if (part !== '') current = join(current, part);
    let stat: ReturnType<typeof lstatSync>;
    try { stat = lstatSync(current); }
    catch (error) { if ((error as { code?: string }).code === 'ENOENT') return; throw error; }
    if (stat.isSymbolicLink()) throw new Error(`Claude Code managed path component is a symlink: ${current}`);
    if (current !== target && !stat.isDirectory()) throw new Error(`Claude Code managed path component is not a directory: ${current}`);
  }
}

function cleanupPriorOwnedPaths(registry: Registry, id: string, active: string, source: string): void {
  const rows = registry.plugins[id];
  if (!Array.isArray(rows)) return;
  for (const row of rows) {
    if (typeof row !== 'object' || row === null) continue;
    const path = (row as Record<string, unknown>)['installPath'];
    if (typeof path !== 'string' || path === active || !existsSync(path)) continue;
    const ownership = readOwnership(path);
    if (ownership?.pluginId === id && ownership.source === source) rmSync(path, { recursive: true, force: true });
  }
}

function readOwnership(dir: string): Ownership | null {
  const file = join(dir, OWNERSHIP); if (!existsSync(file)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null) return null;
    const value = parsed as Record<string, unknown>;
    if (typeof value['source'] !== 'string' || typeof value['pluginId'] !== 'string' || typeof value['fingerprint'] !== 'string') return null;
    if (value['adopted'] !== undefined && value['adopted'] !== true) return null;
    if (value['scopeId'] !== undefined && typeof value['scopeId'] !== 'string') return null;
    return {
      source: value['source'],
      pluginId: value['pluginId'],
      fingerprint: value['fingerprint'],
      ...(value['adopted'] === true ? { adopted: true as const } : {}),
      ...(typeof value['scopeId'] === 'string' ? { scopeId: value['scopeId'] } : {}),
    };
  } catch { return null; }
}

function activate(stage: string, target: string, slot: string): { commit(): void; rollback(): void } {
  if (!existsSync(target)) { renameSync(stage, target); return { commit: () => {}, rollback: () => rmSync(target, { recursive: true, force: true }) }; }
  const backup = moveAside(target, slot);
  try { renameSync(stage, target); } catch (error) { backup.rollback(); throw error; }
  return { commit: backup.commit, rollback: () => { rmSync(target, { recursive: true, force: true }); backup.rollback(); } };
}

function moveAside(path: string, parent = dirname(path)): { commit(): void; rollback(): void } {
  const backupRoot = mkdtempSync(join(parent, '.plgnz-backup-')); const backup = join(backupRoot, 'previous'); renameSync(path, backup);
  return { commit: () => rmSync(backupRoot, { recursive: true, force: true }), rollback: () => { if (existsSync(backup)) renameSync(backup, path); rmSync(backupRoot, { recursive: true, force: true }); } };
}

function sameTree(left: string, right: string): boolean {
  if (!existsSync(right)) return false;
  const listing = (root: string): string[] => {
    const out: string[] = []; const visit = (dir: string, prefix: string): void => {
      for (const entry of readdirSync(dir).sort()) { if (entry === OWNERSHIP) continue; const path = join(dir, entry); const relative = prefix === '' ? entry : `${prefix}/${entry}`; if (statSync(path).isDirectory()) visit(path, relative); else if (statSync(path).isFile()) out.push(`${relative}:${bytesKey(path)}`); }
    }; visit(root, ''); return out;
  };
  return JSON.stringify(listing(left)) === JSON.stringify(listing(right));
}

function bytesKey(path: string): string {
  const readBytes = readFileSync as unknown as (file: string) => Uint8Array;
  const hash = new CryptoHasher('sha256');
  hash.update(readBytes(path));
  return hash.digest('hex');
}

function assertNoSymlinks(dir: string): void {
  if (lstatSync(dir).isSymbolicLink()) throw new Error(`Claude Code cache contains symlink: ${dir}`);
  for (const entry of readdirSync(dir)) { const path = join(dir, entry); const stat = lstatSync(path); if (stat.isSymbolicLink()) throw new Error(`Claude Code cache contains symlink: ${path}`); if (stat.isDirectory()) assertNoSymlinks(path); }
}

export interface ClaudeNativeRemoteUpdateContract {
  readonly version: string;
  readonly source: 'git';
  readonly action: 'update';
  readonly consumesExactSnapshot: boolean;
  readonly forcesSameVersionBytes: boolean;
  readonly rollbackProven: boolean;
  readonly readbackProven: boolean;
}

export type ClaudeManagedHold =
  | 'snapshot-not-exact'
  | 'same-version-bytes'
  | 'rollback-unproven'
  | 'readback-unproven'
  | 'retirement-discards-metadata'
  | 'native-not-pinned';

export type ClaudeRouteEvidence =
  | { readonly route: 'native'; readonly proofId: string }
  | { readonly route: 'managed'; readonly hold: ClaudeManagedHold };

interface ClaudeRouteFacts {
  readonly detectedVersion: string | undefined;
  readonly operation: 'install' | 'update' | 'disable' | 'retire';
  readonly sourceType: 'local' | 'git';
  readonly pins: readonly { readonly server: string }[];
  readonly snapshot: {
    readonly immutableRevision: string;
    readonly packageVersion: string | null;
    readonly nativeGit: { readonly locator: string; readonly resolvedRevision: string } | undefined;
  } | undefined;
  readonly installed: {
    readonly version: string | null;
    readonly sourceType: 'local' | 'git';
    readonly immutableRevision: string;
    readonly locator: string | null;
  } | undefined;
}

export const claudeProvenNativeRemoteUpdates: readonly ClaudeNativeRemoteUpdateContract[] = [];

/** Both skills must be user-callable. Only the ordinary skill may enter model context. */
function probeClaudeInvocationPolicy(run: LoaderFixture['run']): boolean {
  const input = ['initialize', 'get_context_usage'].map(subtype => JSON.stringify({
    type: 'control_request', request_id: subtype, request: { subtype },
  }) + '\n').join('');
  const output = run(['--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'], input);
  let user = false;
  let model = false;
  for (const line of output.trim().split('\n')) {
    try {
      const result = JSON.parse(line)?.response;
      if (result?.subtype !== 'success') continue;
      const has = (items: unknown, name: string) =>
        Array.isArray(items) && items.some(item => item?.name === 'plugnz-check:' + name);
      if (result.request_id === 'initialize') {
        const commands = result.response?.commands;
        user = has(commands, 'ordinary') && has(commands, 'manual');
      }
      if (result.request_id === 'get_context_usage') {
        const skills = result.response?.skills?.skillFrontmatter;
        model = has(skills, 'ordinary') && !has(skills, 'manual');
      }
    } catch { return false; }
  }
  return user && model;
}

function probeClaudeLoader({ home, write, run }: LoaderFixture): PackageSemantic[] {
  const root = join(home, '.claude');
  const store = join(root, 'plugins');
  const market = join(store, 'marketplaces', 'compat');
  const plugin = join(market, 'plugnz-check');
  const id = 'plugnz-check@compat';
  const version = '1.0.0';
  const now = new Date().toISOString();
  write(join(root, 'settings.json'), JSON.stringify({ enabledPlugins: { [id]: true } }));
  write(join(store, 'known_marketplaces.json'), JSON.stringify({ compat: {
    source: { source: 'directory', path: market }, installLocation: market, lastUpdated: now, autoUpdate: false,
  } }));
  write(join(store, 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: {
    [id]: [{ scope: 'user', installPath: plugin, version, installedAt: now, lastUpdated: now }],
  } }));
  write(join(market, '.claude-plugin/marketplace.json'), JSON.stringify({
    name: 'compat', owner: { name: 'plugnz' }, plugins: [{ name: 'plugnz-check', source: './plugnz-check' }],
  }));
  const manifest = { name: 'plugnz-check', version, description: 'Loader fixture', skills: './skills/' };
  const native = join(plugin, '.claude-plugin/plugin.json');
  write(native, JSON.stringify(manifest));
  write(join(plugin, 'skills/ordinary/SKILL.md'), '---\nname: ordinary\ndescription: Loader check\n---\nFixture.');
  write(join(plugin, 'skills/manual/SKILL.md'), '---\nname: manual\ndescription: Explicit check\ndisable-model-invocation: true\n---\nFixture.');
  const inventory = () => {
    const details = run(['plugin', 'details', id]);
    return details.includes(id) ? details : '';
  };
  const listedSkills = (details: string) => /^\s*Skills \(\d+\) +(.+)$/mu.exec(details)?.[1]?.split(/,\s*/u) ?? [];
  const skills = listedSkills(inventory());
  if (!skills.includes('ordinary')) return [];
  const features: PackageSemantic[] = ['ordinary-skills'];
  // Query the SDK before adding the inert MCP declaration. No user turn or provider call.
  if (skills.includes('manual') && probeClaudeInvocationPolicy(run)) features.push('model-invocation-control');

  write(native, JSON.stringify({ ...manifest, commands: './.claude/commands/' }));
  write(join(plugin, '.claude/commands/command-check.md'), 'Fixture.');
  write(join(plugin, 'agents/role-check.md'), '---\nname: role-check\ndescription: Agent check\n---\nFixture.');
  write(join(plugin, '.mcp.json'), '{"mcpServers":{"mcp-check":{"command":"plugnz-inert-fixture"}}}');
  const details = inventory();
  if (listedSkills(details).includes('command-check')) features.push('commands');
  if (/^\s*Agents \(1\) +role-check\b/mu.test(details)) features.push('agents');
  if (/^\s*MCP servers \(1\) +mcp-check\b/mu.test(details)) features.push('mcp');
  return features;
}

export function createClaudeCodeLifecycleHost(input?: {
  contracts?: readonly ClaudeNativeRemoteUpdateContract[];
}): LifecycleHostAdapter {
  const definition = claudeCodeLifecycleDefinition(input?.contracts ?? claudeProvenNativeRemoteUpdates);
  const adapter = createLifecycleHostAdapter(definition);
  const profilesFor = managedLoaderProfiles(definition, claudeBinary, probeClaudeLoader, 'native-markdown');
  return {
    ...adapter,
    decideRoute(request) {
      const profiles = profilesFor(request);
      const decision = selectLifecycleRoute(definition.id, profiles, request);
      if (decision.kind !== 'selected') return decision;
      if (request.operation !== 'install' && request.operation !== 'update') return decision;
      const selectedProfile = profiles.find(profile => profile.evidenceId === decision.evidenceId);
      if (selectedProfile?.packageFormat === 'portable-hooks'
        && request.snapshot.inventory.hookDeclarations.some(declaration => declaration.form === 'portable-hooks')
        && !claudeReflectionPermissionsSupported(request.snapshot.inventory, request.snapshot.packageRoot)) {
        return selectLifecycleRoute(definition.id, profiles.map(profile => ({
          ...profile, semantics: { ...profile.semantics, 'ordinary-skills': 'unsupported', agents: 'unsupported', 'permissions-preprocessing': 'unsupported' },
        })), request);
      }
      if (request.snapshot.inventory.componentDefinitions.some(component =>
        component.kind === 'agent' && (component.root !== 'agents' || component.dialect !== 'markdown'))) {
        return selectLifecycleRoute(definition.id, profiles.map(profile => ({
          ...profile, semantics: { ...profile.semantics, agents: 'unsupported' },
        })), request);
      }
      const policies = [...request.snapshot.inventory.invocationPolicies, ...request.snapshot.inventory.componentInvocationPolicies];
      // Only native dashed frontmatter is proven. A Codex-only sidecar is inert here.
      if (policies.some(policy => !policy.modelInvocable && !policy.declarations.some(declaration =>
        declaration.dialect === 'claude-frontmatter' && declaration.field === 'disable-model-invocation' &&
        declaration.direction === 'model' && declaration.allowed === false))) {
        return selectLifecycleRoute(definition.id, profiles.map(profile => ({
          ...profile, semantics: { ...profile.semantics, 'model-invocation-control': 'unsupported' },
        })), request);
      }
      if (!autoUpdateControlBlocked(request.nativeId)) return decision;
      return selectLifecycleRoute(definition.id, profilesWithoutAutoUpdate(profiles), request);
    },
  };
}

function profilesWithoutAutoUpdate(profiles: readonly CapabilityEvidenceProfile[]): readonly CapabilityEvidenceProfile[] {
  return profiles.map((profile) => ({
    ...profile,
    semantics: { ...profile.semantics, 'auto-update-control': 'unsupported' },
  }));
}

export function claudeRouteEvidence(
  contracts: readonly ClaudeNativeRemoteUpdateContract[],
  facts: ClaudeRouteFacts,
): ClaudeRouteEvidence {
  if (facts.operation === 'retire') return { route: 'managed', hold: 'retirement-discards-metadata' };
  const contract = contracts.find((candidate) =>
    candidate.version === facts.detectedVersion && candidate.source === 'git' && candidate.action === 'update');
  if (facts.operation !== 'update' || facts.sourceType !== 'git' || contract === undefined) {
    return { route: 'managed', hold: 'native-not-pinned' };
  }
  if (!contract.rollbackProven) return { route: 'managed', hold: 'rollback-unproven' };
  if (!contract.readbackProven) return { route: 'managed', hold: 'readback-unproven' };
  if (!contract.consumesExactSnapshot || !exactPinnedSnapshot(facts)) {
    return { route: 'managed', hold: 'snapshot-not-exact' };
  }
  if (!contract.forcesSameVersionBytes) return { route: 'managed', hold: 'same-version-bytes' };
  return { route: 'native', proofId: `claude-native-update-${contract.version}-git` };
}

/** The qualification proves only inherited-model Read/Write agent restrictions,
 * not arbitrary permissions, shell preprocessing or permissions on skills. */
export function claudeReflectionPermissionsSupported(inventory: PackageSemanticInventory, root: string): boolean {
  const agents = inventory.componentDefinitions.filter(component => component.kind === 'agent');
  const agentPaths = new Set(agents.map(component => component.path));
  if (inventory.components.permissionsPreprocessing.some(path => !agentPaths.has(path))) return false;
  // Skill permission fields were historically outside the component-path inventory.
  // Inspect them explicitly rather than inheriting that gap into this qualification.
  if (!inventory.components.skills.every(path => {
    try {
      const raw = readFileSync(join(root, path), 'utf8');
      const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/u.exec(raw);
      if (!match || /!`[\s\S]*?`/u.test(raw)) return false;
      const header = yamlParse(match[1] ?? '') as Record<string, unknown>;
      return !PERMISSION_FIELDS.some(field => Object.hasOwn(header, field));
    } catch { return false; }
  })) return false;
  return agents.every(component => {
    if (component.root !== 'agents' || component.dialect !== 'markdown') return false;
    try {
      const raw = readFileSync(join(root, component.path), 'utf8');
      const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/u.exec(raw);
      if (!match || /!`[\s\S]*?`/u.test(raw)) return false;
      const header = yamlParse(match[1] ?? '') as Record<string, unknown>;
      if (Object.keys(header).some(key => !['name', 'description', 'model', 'tools'].includes(key)) || header['model'] !== 'inherit') return false;
      const tools = typeof header['tools'] === 'string' ? header['tools'].split(',').map(tool => tool.trim()).sort() : [];
      return tools.length === 2 && tools[0] === 'Read' && tools[1] === 'Write';
    } catch { return false; }
  });
}

/** Exact native 2.1.285 evidence for Stop + skill + inherited-model reflection agents.
 * Other hook hosts and unqualified native agent dialects retain their existing gates. */
export function claudeReflectionHookProfile(): CapabilityEvidenceProfile {
  const hooks = portableHookProfile(portableHookAdapter, 'managed', ['install', 'update', 'disable', 'retire']);
  return createCapabilityEvidenceProfile({
    ...hooks,
    semantics: { ...hooks.semantics, 'ordinary-skills': 'supported', agents: 'supported', 'permissions-preprocessing': 'supported' },
    evidence: [...hooks.evidence, 'docs/evidence/claude-code-2.1.285-reflection-20261016.json'],
  });
}

/** Narrow candidate compatibility profile for Claude Code 2.1.285 native advisor hook lifecycle:
 * UserPromptSubmit, PostToolUse, PostToolUseFailure, Stop. */
export function claudeAdvisorCandidateHookProfile(): CapabilityEvidenceProfile {
  return createCapabilityEvidenceProfile({
    host: 'claude-code',
    detectedVersion: '2.1.285',
    packageFormat: 'native-hooks',
    sourceTypes: ['local', 'git'],
    operations: ['install', 'update', 'retire'],
    route: 'managed',
    operationStatus: 'supported',
    semantics: Object.fromEntries(PACKAGE_SEMANTICS.map((semantic) => [
      semantic,
      ['hooks', 'auto-update-control', 'readback', 'rollback', 'activation-reload', 'retirement', 'retention-safety'].includes(semantic)
        ? 'supported' : 'unsupported',
    ])) as Record<PackageSemantic, CapabilityStatus>,
    hookPolicy: {
      manifestPrecedence: ['.claude-plugin/plugin.json', 'plugin.json'],
      supportedForms: ['manifest-file'],
      supportedEvents: ['UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure', 'Stop'],
      supportedHandlerTypes: ['command'],
      matcherlessEvents: ['UserPromptSubmit', 'Stop', 'PostToolUse', 'PostToolUseFailure'],
      supportedMatcherKinds: ['all'],
      unsupportedHandlerFacets: [
        'async-enabled',
        'async-non-boolean',
        'argv-invalid',
        'timeout-invalid',
        'status-message-invalid',
      ],
    },
    evidence: [
      'docs/hosts/claude-code.md',
      'docs/research/native-plugin-update-capabilities-2026-10-09.md',
      'docs/evidence/claude-code-2.1.285-advisor-candidate-20261019.json',
    ],
  });
}

function claudeCodeLifecycleDefinition(contracts: readonly ClaudeNativeRemoteUpdateContract[]): LifecycleHostDefinition {
  const version = claudeVersionObservation(observeClaudeCodeVersion());
  const detectedVersion = version.kind === 'detected' ? version.version : undefined;
  return {
    id: 'claude-code',
    evidenceProfiles: [
      ...claudeEvidenceProfiles(detectedVersion, contracts),
      ...(['2.1.285', '2.1.296'].includes(detectedVersion ?? '') ? [claudePortableAgentProfile(detectedVersion!)] : []),
      nativeCommandHookProfile({
        host: 'claude-code', version: '2.1.246', manifest: '.claude-plugin/plugin.json',
        siblings: ['.codex-plugin/plugin.json', '.zcode-plugin/plugin.json'],
        events: ['UserPromptSubmit', 'PostToolUse', 'PreToolUse', 'SessionStart'],
      }),
      claudeReflectionHookProfile(),
      ...(detectedVersion === '2.1.285' ? [claudeAdvisorCandidateHookProfile()] : []),
    ],
    probeVersion: async () => version,
    observeTarget: async (target) => ({ target, installations: observeClaudeInstallations(target, detectedVersion) }),
    observeNativeMutationScope: async (request) => ({
      kind: 'bounded',
      mode: 'exact-package',
      affectedNativeIds: [request.nativeId],
    }),
    observeNativeProjection: async (request) => {
      const result = nativeProjection(contracts, request, detectedVersion);
      if ('snapshot' in request && result.kind === 'requires-managed') {
        for (const path of ['known_marketplaces.json', 'installed_plugins.json', '../settings.json']) assertManagedPath(resolve(join(pluginsDir(), path)));
        assertManagedPath(cacheSlot(request.snapshot.nativeId, slotVersion(request.snapshot.inventory.package.version, request.snapshot.immutableRevision)));
        if (!matchingForeignLifecycleCatalog(request.snapshot.nativeId, request.snapshot.scopeId, request.snapshot.target, request.snapshot.packageRoot, request.snapshot.inventory.package.version ?? request.snapshot.immutableRevision, detectedVersion)) validateLifecycleCatalog(request.snapshot.nativeId, request.snapshot.scopeId);
      }
      if (!('snapshot' in request) && request.operation === 'retire') validateLifecycleCatalogRetirement(request.activation.nativeId, request.activation.scopeId);
      return result;
    },
    revalidateTargetPrecondition: async (handle) => ({
      version: claudeVersionObservation(observeClaudeCodeVersion()),
      targetObservationId: createTargetInventoryObservation('claude-code', {
        target: handle.target,
        installations: observeClaudeInstallations(handle.target, detectedVersion),
      }).observationId,
    }),
    stageActivation: async (request) => {
      const stagingRoot = lifecyclePath('.plgnz-lifecycle', request.snapshot.attemptId, request.snapshot.operationId);
      rmSync(stagingRoot, { recursive: true, force: true });
      mkdirSync(dirname(stagingRoot), { recursive: true });
      stagePlugin(
        request.snapshot.packageRoot,
        stagingRoot,
        request.snapshot.packageName,
        slotVersion(request.snapshot.inventory.package.version, request.snapshot.immutableRevision),
        request.snapshot.namespaceSkills,
        usesCommandDirectory(detectedVersion) && request.selection.route === 'managed',
      );
      return { stagingId: `${request.snapshot.attemptId}:${request.snapshot.operationId}`, stagingRoot };
    },
    applyLifecycleDirectives: async (projection) => {
      writeFileSync(join(projection.stagingRoot, OWNERSHIP), JSON.stringify({
        source: projection.sourceLocator ?? projection.sourceRevision,
        pluginId: projection.nativeId,
        fingerprint: projection.snapshot.packageFingerprint,
        scopeId: projection.scopeId,
      }));
      writeFileSync(join(projection.stagingRoot, '.plgnz-lifecycle.json'), JSON.stringify({ route: projection.route }));
      return marketplaceAutoUpdateTarget(projection.nativeId)
        ? ['claude-code.auto-update', 'claude-code.ownership']
        : ['claude-code.ownership'];
    },
    applyPins: async (projection) => {
      pinPluginMcpFiles(projection.stagingRoot, mcpCandidates());
      return projection.pins.map(({ server }) => server);
    },
    captureActivationPreparation: async (projection, projectedFingerprint) => {
      const installPath = cacheSlot(projection.nativeId, slotVersion(projection.packageVersion, projection.sourceRevision));
      const prior = claudeReadback(projection, 'none', detectedVersion);
      const nativeCatalog = matchingForeignLifecycleCatalog(projection.nativeId, projection.scopeId, projection.target, projection.stagingRoot, slotVersion(projection.packageVersion, projection.sourceRevision), projection.detectedVersion);
      return {
        prior,
        expected: {
          ...prior,
          route: projection.route,
          presence: 'present' as const,
          enablement: 'enabled' as const,
          activation: 'active' as const,
          transition: sessionRestart(),
          installedFingerprint: projectedFingerprint,
          contentRoots: [
            { label: 'plugin', path: installPath, fingerprint: projectedFingerprint },
            { label: 'catalog-plugin', path: nativeCatalog ?? lifecycleCatalogCopy(projection.nativeId), fingerprint: nativeCatalog === null ? projectedFingerprint : fingerprintTree(nativeCatalog) },
            ...(nativeCatalog === null
              ? [{ label: 'selected-catalog-entry', path: join(lifecycleCatalogRoot(projection.nativeId), '.claude-plugin', 'marketplace.json'), fingerprint: catalogEntryFingerprint(ownedLifecycleCatalogEntry(projection.nativeId)) }]
              : lifecycleCatalogEntryObservation(projection.nativeId)),
          ],
        },
        rollbackReference: captureRollback(projection.attemptId, projection.operationId, projection.nativeId),
        rollbackCoverageOperationIds: [...projection.affectedOperationIds],
      };
    },
    captureDisablePreparation: async (request) => ({
      prior: claudeReadback(activationIdentity(request.activation), 'none', detectedVersion),
      rollbackReference: captureRollback(request.attemptId, request.operationId, request.activation.nativeId),
      rollbackCoverageOperationIds: [...request.selection.affectedOperationIds],
      transition: sessionRestart(),
    }),
    captureRetirementPreparation: async (request) => ({
      prior: claudeReadback(activationIdentity(request.activation), 'none', detectedVersion),
      rollbackReference: captureRollback(request.attemptId, request.operationId, request.activation.nativeId),
      rollbackCoverageOperationIds: [...request.selection.affectedOperationIds],
      transition: settledTransition(),
    }),
    apply: async (prepared) => {
      if (prepared.handle.route === 'native') throw new Error('claude-code native update is not invoked without a sandbox command');
      return mutateInstall(prepared.handle, prepared.stagingRoot);
    },
    disable: async (prepared) => setEnabled(prepared.handle, false, `claude-disable-${prepared.handle.operationId}`),
    retire: async (prepared) => {
      retireLifecycleCatalog(prepared.handle.nativeId, prepared.handle.scopeId);
      const installPath = recordedInstallPath(prepared.handle.nativeId);
      const existed = installPath !== undefined && existsSync(installPath);
      if (installPath !== undefined) rmSync(installPath, { recursive: true, force: true });
      dropUserRow(prepared.handle.nativeId);
      setEnabled(prepared.handle, false, `claude-retire-${prepared.handle.operationId}`);
      return { receiptId: `claude-retire-${prepared.handle.operationId}`, changed: existed };
    },
    readback: async (handle) => {
      const observed = claudeReadback(
        handle,
        handle.action === 'remove' || handle.action === 'retire-orphan' ? handle.route : 'none',
        detectedVersion,
      );
      return { ...observed, transition: readbackTransition(handle, observed) };
    },
    rollback: async (handle) => restoreRollback(handle),
    cleanup: async (reference) => {
      rmSync(lifecyclePath('.plgnz-lifecycle', reference.attemptId, reference.operationId), { recursive: true, force: true });
      rmSync(lifecyclePath('.plgnz-rollback', reference.attemptId, reference.operationId), { recursive: true, force: true });
      return { cleanupId: `claude-cleanup-${reference.operationId}`, completed: true as const };
    },
  };
}

function nativeProjection(
  contracts: readonly ClaudeNativeRemoteUpdateContract[],
  request: NativeProjectionRequest,
  detectedVersion: string | undefined,
): NativeProjectionData {
  if ('snapshot' in request) {
    if (shouldNamespaceSkills(request.snapshot.namespaceSkills, false)) {
      return { kind: 'requires-managed', reasonId: 'skill-namespace-projection' };
    }
    if (request.snapshot.inventory.portableAgents) {
      return { kind: 'requires-managed', reasonId: 'portable-agent-model-projection' };
    }
    const proof = recordedPriorSource(request.snapshot);
    if (proof !== undefined) {
      const installed = request.targetObservation.installations.find(row => row.nativeId === request.snapshot.nativeId);
      for (const root of installed?.contentRoots ?? []) {
        const marker = readOwnership(root.path);
        if (marker === null || marker.pluginId !== proof.nativeId || marker.scopeId !== proof.scopeId
          || marker.source !== proof.revision || marker.fingerprint !== proof.sourceFingerprint) {
          throw new Error('Claude historical Git marker does not match recorded prior Source proof');
        }
      }
      return { kind: 'requires-managed', reasonId: 'recorded-prior-origin-repair' };
    }
  }
  const evidence = claudeRouteEvidence(contracts, routeFacts(request, detectedVersion));
  switch (evidence.route) {
    case 'native':
      return { kind: 'equivalent', proofId: evidence.proofId };
    case 'managed':
      return { kind: 'requires-managed', reasonId: evidence.hold };
    default: {
      const unreachable: never = evidence;
      return unreachable;
    }
  }
}

function routeFacts(request: NativeProjectionRequest, detectedVersion: string | undefined): ClaudeRouteFacts {
  if ('snapshot' in request && !hasAuthoredNativeHookManifest(request.snapshot.packageRoot, '.claude-plugin/plugin.json')) {
    preflightPortableHooks(portableHookAdapter, request.snapshot.packageRoot);
  }
  const activation = 'snapshot' in request ? undefined : request.activation;
  const snapshot = 'snapshot' in request ? request.snapshot : undefined;
  const nativeId = snapshot?.nativeId ?? activation?.nativeId ?? '';
  const installed = request.targetObservation.installations.find((row) => row.nativeId === nativeId);
  return {
    detectedVersion,
    operation: request.operation,
    sourceType: snapshot?.sourceType ?? activation?.sourceType ?? 'local',
    pins: 'snapshot' in request ? request.pins : [],
    snapshot: snapshot === undefined ? undefined : {
      immutableRevision: snapshot.immutableRevision,
      packageVersion: snapshot.inventory.package.version,
      nativeGit: snapshot.nativeGit,
    },
    installed: installed?.source == null ? undefined : {
      version: installed.installedVersion,
      sourceType: installed.source.type,
      immutableRevision: installed.source.immutableRevision,
      locator: installed.source.locator,
    },
  };
}

function exactPinnedSnapshot(facts: ClaudeRouteFacts): boolean {
  const git = facts.snapshot?.nativeGit;
  const installed = facts.installed;
  return facts.pins.length === 0
    && git !== undefined
    && facts.snapshot !== undefined
    && git.resolvedRevision === facts.snapshot.immutableRevision
    && installed !== undefined
    && installed.sourceType === 'git'
    && installed.locator === git.locator;
}

function claudeVersionObservation(observed: ReturnType<typeof observeClaudeCodeVersion>): TargetVersionObservation {
  if (observed.kind === 'detected') return { kind: 'detected', version: observed.version, probeId: observed.probeId };
  return { kind: observed.kind };
}

// These are loader/store observations, not a semver compatibility range.
// 2.1.275: docs/hosts/claude-code.md and native root-command probe.
// 2.1.295: native-plugin-update-capabilities-2026-10-09.md sandbox probe.
// 2.1.296: docs/evidence/claude-code-2.1.296-native-20261013.json isolated native loader/refresh probe.
const CLAUDE_MANAGED_RELEASES = new Set(['2.1.275', '2.1.285', '2.1.295', '2.1.296']);

export function claudePortableAgentProfile(version: string): CapabilityEvidenceProfile {
  return createCapabilityEvidenceProfile({
    host: 'claude-code', detectedVersion: version, packageFormat: 'portable-agents', agentPolicy: 'portable-native',
    sourceTypes: ['local', 'git'], operations: ['install', 'update'], route: 'managed', operationStatus: 'supported',
    semantics: { ...claudeSemantics(version), agents: 'supported' },
    hookPolicy: null,
    evidence: ['docs/portable-agents.md'],
  });
}

export function claudeEvidenceProfiles(
  version: string | undefined,
  contracts: readonly ClaudeNativeRemoteUpdateContract[],
): readonly CapabilityEvidenceProfile[] {
  if (version === undefined) return [];
  const managed = CLAUDE_MANAGED_RELEASES.has(version)
    ? [claudeProfile(version, 'managed', ['local', 'git'], version === '2.1.285' ? ['install', 'update', 'retire'] : ['install', 'update', 'disable', 'retire'])]
    : [];
  const native = contracts.filter((contract) => contract.version === version && sandboxPasses(contract));
  if (native.length > 1) throw new Error(`ambiguous Claude Code native update contract for ${version}`);
  return native.length === 0 ? managed : [...managed, claudeProfile(version, 'native', ['git'], ['update'])];
}

function sandboxPasses(contract: ClaudeNativeRemoteUpdateContract): boolean {
  return contract.source === 'git'
    && contract.action === 'update'
    && contract.consumesExactSnapshot
    && contract.forcesSameVersionBytes
    && contract.rollbackProven
    && contract.readbackProven;
}

function claudeProfile(
  version: string,
  route: 'managed' | 'native',
  sourceTypes: readonly ['local' | 'git', ...('local' | 'git')[]],
  operations: readonly ['install' | 'update' | 'disable' | 'retire', ...('install' | 'update' | 'disable' | 'retire')[]],
): CapabilityEvidenceProfile {
  return createCapabilityEvidenceProfile({
    host: 'claude-code',
    detectedVersion: version,
    sourceTypes,
    operations,
    route,
    operationStatus: 'supported',
    semantics: claudeSemantics(version),
    evidence: [
      'docs/hosts/claude-code.md',
      'docs/research/native-plugin-update-capabilities-2026-10-09.md',
      ...(version === '2.1.296' ? [
        'docs/evidence/claude-code-2.1.296-native-20261013.json',
        'docs/evidence/claude-code-2.1.296-invocation-20261013.json',
        'docs/evidence/claude-code-2.1.296-agents-20261013.json',
      ] : []),
      ...(version === '2.1.285' ? ['docs/evidence/oh-my-ai-native-host-compat-20261015.json'] : []),
    ],
  });
}

const CLAUDE_PROJECTED_SEMANTICS = new Set<PackageSemantic>([
  'ordinary-skills',
  'mcp',
  'commands',
  'auto-update-control',
  'resources',
  'retirement',
  'retention-safety',
  'readback',
  'rollback',
  'activation-reload',
  'reversible-disable',
]);

function claudeSemantics(version: string): Record<PackageSemantic, CapabilityStatus> {
  const supported = version === '2.1.285' ? OH_MY_AI_INSTALL_SEMANTICS : CLAUDE_PROJECTED_SEMANTICS;
  return Object.fromEntries(PACKAGE_SEMANTICS.map((semantic) => [
    semantic,
    supported.has(semantic) ||
      (version === '2.1.296' && (semantic === 'model-invocation-control' || semantic === 'agents')) ? 'supported' : 'unsupported',
  ])) as Record<PackageSemantic, CapabilityStatus>;
}

const OH_MY_AI_INSTALL_SEMANTICS = new Set<PackageSemantic>([
  'ordinary-skills',
  'mcp',
  'resources',
  'auto-update-control',
  'readback',
  'rollback',
  'activation-reload',
  'retirement',
  'retention-safety',
]);

function usesCommandDirectory(version: string | undefined): boolean {
  return version !== undefined && !CLAUDE_MANAGED_RELEASES.has(version);
}

function observeClaudeInstallations(target: LifecycleReadbackData['target'], version: string | undefined): TargetInstallationData[] {
  assertLifecycleMarketplaceEnvelope(version);
  const registry = readRegistry(join(pluginsDir(), 'installed_plugins.json'));
  const settings = readSettings(join(pluginsDir(), '..', 'settings.json'));
  const enabled = settings['enabledPlugins'];
  const enabledPlugins = typeof enabled === 'object' && enabled !== null && !Array.isArray(enabled)
    ? enabled as Record<string, unknown>
    : {};
  const installations: TargetInstallationData[] = [];
  for (const [id, rows] of Object.entries(registry.plugins)) {
    if (!Array.isArray(rows)) continue;
    const users = rows.flatMap((row) => {
      if (typeof row !== 'object' || row === null || Array.isArray(row)) return [];
      const record = row as Record<string, unknown>;
      return record['scope'] === 'user' ? [record] : [];
    });
    const row = users[0];
    if (users.length !== 1 || row === undefined) continue;
    const recordedPath = row['installPath'];
    if (typeof recordedPath !== 'string') continue;
    const installPath = resolve(recordedPath);
    if (!existsSync(installPath)) continue;
    const marker = readOwnership(installPath);
    const owned = marker?.pluginId === id;
    let digest: string;
    if (owned) {
      digest = fingerprintTree(installPath);
    } else {
      try {
        digest = fingerprintTree(installPath);
      } catch {
        digest = new CryptoHasher('sha256').update(`unmanaged-claude\0${id}\0${installPath}`).digest('hex');
      }
    }
    const sha = row['gitCommitSha'];
    const revision = typeof sha === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(sha) ? sha : undefined;
    const locator = marker === null ? undefined : gitLocator(marker.source);
    const resolvedScopeId = owned
      ? (marker.scopeId ?? resolveLegacyV1MarkerScopeId({ target, nativeId: id, marker, installedFingerprint: digest, installedRoot: installPath }))
      : undefined;
    const observedRoute = owned && marker.scopeId !== undefined ? observedOwnedRoute(installPath) : undefined;
    const on = enabledPlugins[id] === true;
    const at = id.indexOf('@');
    installations.push({
      nativeId: id,
      packageName: at === -1 ? id : id.slice(0, at),
      ownership: owned
        ? {
          kind: 'owned',
          proof: marker.adopted === true ? 'adopted' : 'created',
          scopeId: resolvedScopeId ?? `claude-code:${id}`,
          proofId: `claude-code:${id}`,
        }
        : { kind: 'unmanaged' },
      presence: 'present',
      enablement: on ? 'enabled' : 'disabled',
      activation: on ? (lifecycleCatalogConforms(id, installPath, target, version) ? 'active' : 'nonconforming') : 'inactive',
      ...(observedRoute !== undefined ? { observedRoute } : {}),
      installedFingerprint: digest,
      installedVersion: typeof row['version'] === 'string' ? row['version'] : null,
      source: revision !== undefined && locator !== undefined
        ? { type: 'git', immutableRevision: revision, locator }
        : null,
      contentRoots: lifecycleContentRoots(id, installPath, digest, owned),
    });
  }
  return installations;
}

function gitLocator(source: string): string | undefined {
  try {
    validateSourceBinding({ kind: 'git', locator: source, ref: 'a'.repeat(40) });
    return source;
  } catch {
    return undefined;
  }
}

function sessionRestart(): LifecycleReadbackData['transition'] {
  return { requirement: 'restart', status: 'effective' };
}

function settledTransition(): LifecycleReadbackData['transition'] {
  return { requirement: 'none', status: 'effective' };
}

function readbackTransition(
  handle: DurableLifecycleOperation,
  observed: LifecycleReadbackData,
): LifecycleReadbackData['transition'] {
  if (sameReadbackState(observed, handle.expected)) return handle.expected.transition;
  if (sameReadbackState(observed, handle.prior)) return handle.prior.transition;
  return unmatchedTransition(handle.action);
}

function unmatchedTransition(action: LifecycleMutationAction): LifecycleReadbackData['transition'] {
  switch (action) {
    case 'install':
    case 'update':
    case 'route-migrate':
    case 'disable-nonconforming':
      return sessionRestart();
    case 'remove':
    case 'retire-orphan':
      return settledTransition();
    default: {
      const unreachable: never = action;
      return unreachable;
    }
  }
}

function sameReadbackState(observed: LifecycleReadbackData, target: LifecycleReadbackData): boolean {
  return observed.presence === target.presence
    && observed.enablement === target.enablement
    && observed.activation === target.activation
    && observed.installedFingerprint === target.installedFingerprint;
}

function activationIdentity(activation: {
  target: LifecycleReadbackData['target'];
  scopeId: string;
  packageName: string;
  nativeId: string;
}): Pick<LifecycleReadbackData, 'adapterId' | 'target' | 'scopeId' | 'packageName' | 'nativeId'> {
  return { adapterId: 'claude-code', ...activation };
}

function claudeReadback(
  identity: Pick<LifecycleReadbackData, 'adapterId' | 'target' | 'scopeId' | 'packageName' | 'nativeId'>,
  absentRoute: SelectedLifecycleRoute | 'none',
  version: string | undefined,
): LifecycleReadbackData {
  assertLifecycleMarketplaceEnvelope(version);
  const installPath = recordedInstallPath(identity.nativeId);
  const present = installPath !== undefined && existsSync(installPath);
  const retention = {
    pluginData: retained(resolve(join(pluginsDir(), 'plugin-data', identity.nativeId))),
    inactiveMetadata: retained(resolve(join(pluginsDir(), 'inactive-metadata', identity.nativeId))),
  };
  if (!present || installPath === undefined) {
    return {
      ...identity,
      route: absentRoute,
      presence: 'absent',
      enablement: 'disabled',
      activation: 'inactive',
      transition: settledTransition(),
      installedFingerprint: null,
      contentRoots: [],
      retention,
    };
  }
  const digest = fingerprintTree(installPath);
  const enabled = enabledPlugins()[identity.nativeId] === true;
  return {
    ...identity,
    route: installedRoute(installPath),
    presence: 'present',
    enablement: enabled ? 'enabled' : 'disabled',
    activation: enabled ? (lifecycleCatalogConforms(identity.nativeId, installPath, identity.target, version) ? 'active' : 'unknown') : 'inactive',
    transition: settledTransition(),
    installedFingerprint: digest,
    contentRoots: lifecycleContentRoots(identity.nativeId, installPath, digest),
    retention,
  };
}

function installedRoute(installPath: string): SelectedLifecycleRoute {
  const file = join(installPath, '.plgnz-lifecycle.json');
  if (!existsSync(file)) return 'managed';
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof parsed === 'object' && parsed !== null && (parsed as Record<string, unknown>)['route'] === 'native') return 'native';
  } catch {
    return 'managed';
  }
  return 'managed';
}

function observedOwnedRoute(installPath: string): SelectedLifecycleRoute | undefined {
  const file = join(installPath, '.plgnz-lifecycle.json');
  if (!existsSync(file)) return undefined;
  const value: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Claude owned lifecycle receipt is malformed');
  const route = (value as Record<string, unknown>)['route'];
  if (route !== 'managed' && route !== 'native') throw new Error('Claude owned lifecycle receipt route is invalid');
  return route;
}

function retained(path: string): LifecycleReadbackData['retention']['pluginData'] {
  if (!existsSync(path)) return { state: 'absent', fingerprint: null };
  return { state: 'present', fingerprint: fingerprintTree(path) };
}

function enabledPlugins(): Record<string, unknown> {
  const enabled = readSettings(join(pluginsDir(), '..', 'settings.json'))['enabledPlugins'];
  return typeof enabled === 'object' && enabled !== null && !Array.isArray(enabled)
    ? enabled as Record<string, unknown>
    : {};
}

function recordedInstallPath(nativeId: string): string | undefined {
  const rows = readRegistry(join(pluginsDir(), 'installed_plugins.json')).plugins[nativeId];
  if (!Array.isArray(rows)) return undefined;
  for (const row of rows) {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) continue;
    const record = row as Record<string, unknown>;
    if (record['scope'] === 'user' && typeof record['installPath'] === 'string') return resolve(record['installPath']);
  }
  return undefined;
}

function cacheSlot(nativeId: string, version: string): string {
  const at = nativeId.indexOf('@');
  const name = at === -1 ? nativeId : nativeId.slice(0, at);
  const market = at === -1 ? 'local' : nativeId.slice(at + 1);
  return resolve(join(pluginsDir(), 'cache', market, name, version));
}

/** Managed catalogs are shared containers; ownership belongs to each selected member. */
function lifecycleCatalogRoot(nativeId: string): string {
  const market = marketplaceName(nativeId);
  if (market === undefined || market.includes('/') || market.includes('\\')) throw new Error('Claude Code lifecycle native identity has no safe marketplace');
  return resolve(join(pluginsDir(), 'marketplaces', `.plgnz-${market}`));
}

function lifecycleCatalogCopy(nativeId: string): string {
  const name = nativeId.slice(0, nativeId.indexOf('@'));
  if (!name || name.includes('/') || name.includes('\\')) throw new Error('Claude Code lifecycle native identity has no safe package name');
  return join(lifecycleCatalogRoot(nativeId), 'plugins', name);
}

/** Resolve one native catalog member without adopting or modifying its catalog. */
function registeredLifecycleCatalogMember(nativeId: string): { root: string; member: string; entry: Record<string, unknown> } | null {
  const market = marketplaceName(nativeId);
  if (market === undefined) return null;
  const entry = readMarketplaces(join(pluginsDir(), 'known_marketplaces.json'))[market];
  if (!isRecord(entry) || !isRecord(entry['source']) || entry['source']['source'] !== 'directory' || typeof entry['source']['path'] !== 'string' || entry['installLocation'] !== entry['source']['path']) return null;
  const root = entry['source']['path'];
  if (!root.startsWith('/') || resolve(root) !== root || !existsSync(root)) return null;
  assertCatalogPath(root, join(root, '.claude-plugin', 'marketplace.json'));
  const selected = catalogEntries(lifecycleCatalogDocument(root, market)).filter(item => isCatalogMember(item, nativeId));
  if (selected.length !== 1 || !isRecord(selected[0]) || typeof selected[0]['source'] !== 'string' || !selected[0]['source'].startsWith('./')) return null;
  const member = resolve(root, selected[0]['source']);
  if (!containedPath(root, member) || root === member || !existsSync(member)) return null;
  assertCatalogPath(root, member);
  assertNoSymlinks(member);
  return { root, member, entry: selected[0] };
}

function matchingForeignLifecycleCatalog(nativeId: string, scopeId: string, target: LifecycleReadbackData['target'], packageRoot: string, version: string, cliVersion: string | undefined): string | null {
  const catalog = registeredLifecycleCatalogMember(nativeId);
  if (catalog === null || catalog.root === lifecycleCatalogRoot(nativeId)) return null;
  // The canonical Source scope is the binding proof; matching names or matching bytes alone never grant ownership.
  if (createDeploymentScopeIdentity({ kind: 'local', locator: catalog.root }, target).id !== scopeId) return null;
  if (!foreignLifecycleEntryEquivalent(catalog.entry)) return null;
  if (!existsSync(join(catalog.member, '.claude-plugin', 'plugin.json'))) return null;
  const proof = mkdtempSync(join(tmpdir(), 'plgnz-claude-native-member-'));
  try {
    stagePlugin(packageRoot, join(proof, 'incoming'), nativeId.slice(0, nativeId.indexOf('@')), version, undefined, usesCommandDirectory(cliVersion));
    // The foreign catalog is the runtime input, not an input to our projector.
    // Synthesizing its missing native declarations would prove a different plugin.
    cpSync(catalog.member, join(proof, 'native'), { recursive: true });
    for (const path of [join(proof, 'incoming'), join(proof, 'native')]) {
      rmSync(join(path, '.plgnz-lifecycle.json'), { force: true });
      rmSync(join(path, OWNERSHIP), { force: true });
    }
    return fingerprintTree(join(proof, 'incoming')) === fingerprintTree(join(proof, 'native')) ? catalog.member : null;
  } finally { rmSync(proof, { recursive: true, force: true }); }
}

function lifecycleCatalogDocument(root: string, market: string): Record<string, unknown> | null {
  const file = join(root, '.claude-plugin', 'marketplace.json');
  if (!existsSync(file)) return null;
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!isRecord(parsed) || parsed['name'] !== market || !Array.isArray(parsed['plugins'])) throw new Error(`Invalid Claude Code lifecycle catalog identity: ${file}`);
  return parsed;
}

function catalogEntries(document: Record<string, unknown> | null): unknown[] {
  return document === null ? [] : document['plugins'] as unknown[];
}

function isCatalogMember(entry: unknown, nativeId: string): boolean {
  return isRecord(entry) && entry['name'] === nativeId.slice(0, nativeId.indexOf('@'));
}

function ownedLifecycleCatalogEntry(nativeId: string): Record<string, string> {
  const name = nativeId.slice(0, nativeId.indexOf('@'));
  return { name, source: `./plugins/${name}` };
}

/** Whole selected-entry binding, not the shared manifest: even future/opaque keys cannot drift unnoticed. */
function catalogEntryFingerprint(entry: unknown): string {
  const canonical = (value: unknown): string => Array.isArray(value)
    ? `[${value.map(canonical).join(',')}]`
    : isRecord(value)
      ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
      : JSON.stringify(value);
  const hash = new CryptoHasher('sha256'); hash.update(canonical(entry)); return hash.digest('hex');
}

/** With plugin.json present, these six fields change/conflict with the native component manifest.
 * Official contract: docs/en/plugins/marketplace-reference#strict-mode.
 * Display/opaque entry metadata is retained; it is still bound by the complete entry digest.
 */
function foreignLifecycleEntryEquivalent(entry: Record<string, unknown>): boolean {
  if (['commands', 'agents', 'skills', 'hooks', 'outputStyles', 'themes'].some(key => Object.hasOwn(entry, key))) return false;
  if (entry['strict'] !== undefined && typeof entry['strict'] !== 'boolean') return false;
  if (entry['dependencies'] !== undefined && (!Array.isArray(entry['dependencies']) || entry['dependencies'].length !== 0)) return false;
  // Activation writes an explicit enabledPlugins=true; this setting outranks the entry default.
  if (entry['defaultEnabled'] !== undefined && typeof entry['defaultEnabled'] !== 'boolean') return false;
  return true;
}

function lifecycleCatalogEntryObservation(nativeId: string): LifecycleReadbackData['contentRoots'] {
  const root = registeredLifecycleCatalogMember(nativeId)?.root ?? lifecycleCatalogRoot(nativeId);
  const document = lifecycleCatalogDocument(root, marketplaceName(nativeId)!);
  const entries = catalogEntries(document).filter(entry => isCatalogMember(entry, nativeId));
  return entries.length === 1 ? [{ label: 'selected-catalog-entry', path: join(root, '.claude-plugin', 'marketplace.json'), fingerprint: catalogEntryFingerprint(entries[0]) }] : [];
}

/** Read-only global plan preflight, repeated at apply to close the plan/apply window. */
function validateLifecycleCatalog(nativeId: string, scopeId: string): void {
  const root = lifecycleCatalogRoot(nativeId);
  const copy = lifecycleCatalogCopy(nativeId);
  const market = marketplaceName(nativeId)!;
  assertManagedPath(root);
  assertManagedPath(join(root, '.claude-plugin', 'marketplace.json'));
  assertManagedPath(join(root, OWNERSHIP));
  assertManagedPath(copy);
  if (existsSync(root)) {
    const owner = readOwnership(root);
    if (owner?.source !== 'plgnz-wrapper' || owner.pluginId !== `marketplace@${market}`) throw new Error(`Claude Code marketplace wrapper ${root} is foreign; refusing to replace it`);
  }
  const document = lifecycleCatalogDocument(root, market);
  const selected = catalogEntries(document).filter(entry => isCatalogMember(entry, nativeId));
  if (selected.length > 1 || selected.some(entry => !isRecord(entry) || entry['source'] !== `./plugins/${nativeId.slice(0, nativeId.indexOf('@'))}`)) throw new Error(`Claude Code marketplace member ${nativeId} is foreign or ambiguous; refusing to replace it`);
  const installed = recordedInstallPath(nativeId);
  const installedOwner = installed === undefined || !existsSync(installed) ? null : readOwnership(installed);
  const installedScopeId = installed === undefined || installedOwner === null
    ? undefined
    : (installedOwner.scopeId ?? resolveLegacyV1MarkerScopeId({ target: { kind: 'claude-code', instance: 'default' }, nativeId, marker: installedOwner, installedFingerprint: fingerprintTree(installed), installedRoot: installed }));
  if (existsSync(copy)) {
    assertNoSymlinks(copy);
    const owner = readOwnership(copy);
    const copyScopeId = owner?.scopeId !== undefined
      ? owner.scopeId
      : (owner?.pluginId === nativeId && installed !== undefined && existsSync(installed) && installedScopeId === scopeId && owner.source === installedOwner?.source && owner.fingerprint === installedOwner?.fingerprint && (fingerprintTree(copy) === fingerprintTree(installed) || ((fingerprintSourceTree(copy, [OWNERSHIP]) === owner.fingerprint || fingerprintLegacyV1SourceTree(copy, [OWNERSHIP]) === owner.fingerprint) && readFileSync(join(copy, OWNERSHIP), 'utf8') === readFileSync(join(installed, OWNERSHIP), 'utf8'))) ? scopeId : undefined);
    if (owner?.pluginId !== nativeId || copyScopeId !== scopeId) throw new Error(`Claude Code marketplace member ${copy} has a different owned scope; refusing to replace it`);
  } else if (selected.length > 0) {
    if (installedOwner?.pluginId !== nativeId || installedScopeId !== scopeId) throw new Error(`Claude Code marketplace member ${nativeId} has no ownership proof; refusing to replace it`);
  }
  const known = readMarketplaces(join(pluginsDir(), 'known_marketplaces.json'));
  const extra = readSettings(join(pluginsDir(), '..', 'settings.json'))['extraKnownMarketplaces'];
  const sameLegacyLocalSource = (candidatePath: unknown): boolean =>
    installedScopeId === scopeId
    && typeof candidatePath === 'string'
    && candidatePath.startsWith('/')
    && createDeploymentScopeIdentity({ kind: 'local', locator: candidatePath }, { kind: 'claude-code', instance: 'default' }).id === scopeId;
  for (const entry of [known[market], isRecord(extra) ? extra[market] : undefined]) {
    if (entry === undefined) continue;
    const sourcePath = isRecord(entry) && isRecord(entry['source']) ? entry['source']['path'] : undefined;
    const allowedPath = sourcePath === root || sameLegacyLocalSource(sourcePath);
    const installLoc = isRecord(entry) ? entry['installLocation'] : undefined;
    const allowedInstallLoc = installLoc === undefined || installLoc === root || (installLoc === sourcePath && sameLegacyLocalSource(sourcePath));
    if (!isRecord(entry) || !isRecord(entry['source']) || entry['source']['source'] !== 'directory' || !allowedPath || !allowedInstallLoc) throw new Error(`Claude Code marketplace ${market} is registered from a different source; refusing to replace it`);
  }
}

function installLifecycleCatalog(nativeId: string, scopeId: string, stagingRoot: string): void {
  validateLifecycleCatalog(nativeId, scopeId);
  const root = lifecycleCatalogRoot(nativeId);
  const copy = lifecycleCatalogCopy(nativeId);
  const market = marketplaceName(nativeId)!;
  const document = lifecycleCatalogDocument(root, market) ?? { name: market, owner: { name: 'plgnz' }, plugins: [] };
  rmSync(copy, { recursive: true, force: true });
  mkdirSync(dirname(copy), { recursive: true });
  cpSync(stagingRoot, copy, { recursive: true });
  mkdirSync(join(root, '.claude-plugin'), { recursive: true });
  writeFileSync(join(root, '.claude-plugin', 'marketplace.json'), JSON.stringify({ ...document, plugins: [...catalogEntries(document).filter(entry => !isCatalogMember(entry, nativeId)), ownedLifecycleCatalogEntry(nativeId)] }));
  writeFileSync(join(root, OWNERSHIP), JSON.stringify({ source: 'plgnz-wrapper', pluginId: `marketplace@${market}`, fingerprint: '' }));
  const file = join(pluginsDir(), 'known_marketplaces.json');
  const known = readMarketplaces(file);
  const previous = isRecord(known[market]) ? known[market] : {};
  writeMarketplaces(file, { ...known, [market]: { ...previous, source: { source: 'directory', path: root }, installLocation: root, lastUpdated: new Date().toISOString() } });
}

function lifecycleCatalogConforms(nativeId: string, installPath: string, target: LifecycleReadbackData['target'], version: string | undefined): boolean {
  const market = marketplaceName(nativeId);
  if (market === undefined) return false;
  const registered = registeredLifecycleCatalogMember(nativeId);
  const owner = readOwnership(installPath);
  if (owner?.pluginId !== nativeId) return false;
  // Re-project old command file lists even if the authored package is byte-identical.
  if (usesCommandDirectory(version) && existsSync(join(installPath, '.claude', 'commands'))) {
    const manifest = join(installPath, '.claude-plugin', 'plugin.json');
    if (!existsSync(manifest) || Array.isArray(JSON.parse(readFileSync(manifest, 'utf8')).commands)) return false;
  }
  const ownerScopeId = owner.scopeId ?? resolveLegacyV1MarkerScopeId({ target, nativeId, marker: owner, installedFingerprint: fingerprintTree(installPath), installedRoot: installPath });
  if (registered !== null && registered.root !== lifecycleCatalogRoot(nativeId)) {
    if (ownerScopeId === undefined) return false;
    const manifest = existsSync(join(installPath, '.plugin', 'plugin.json')) ? join(installPath, '.plugin', 'plugin.json') : join(installPath, 'plugin.json');
    return matchingForeignLifecycleCatalog(nativeId, ownerScopeId, target, installPath, parseManifest(manifest, 'canonical').version ?? '', version) !== null;
  }
  const known = readMarketplaces(join(pluginsDir(), 'known_marketplaces.json'))[market];
  if (!isRecord(known) || !isRecord(known['source']) || known['source']['source'] !== 'directory' || known['source']['path'] !== lifecycleCatalogRoot(nativeId) || known['installLocation'] !== lifecycleCatalogRoot(nativeId)) return false;
  const entries = catalogEntries(lifecycleCatalogDocument(lifecycleCatalogRoot(nativeId), market)).filter(entry => isCatalogMember(entry, nativeId));
  if (entries.length !== 1 || catalogEntryFingerprint(entries[0]) !== catalogEntryFingerprint(ownedLifecycleCatalogEntry(nativeId))) return false;
  const copy = lifecycleCatalogCopy(nativeId);
  if (!existsSync(copy)) return false;
  assertManagedPath(copy);
  assertNoSymlinks(copy);
  const catalogOwner = readOwnership(copy);
  return owner?.pluginId === nativeId && catalogOwner?.pluginId === nativeId && owner.scopeId === catalogOwner.scopeId && fingerprintTree(copy) === fingerprintTree(installPath);
}

function lifecycleContentRoots(nativeId: string, installPath: string, digest: string, owned = true): LifecycleReadbackData['contentRoots'] {
  const copy = registeredLifecycleCatalogMember(nativeId)?.member ?? lifecycleCatalogCopy(nativeId);
  let copyRoot: LifecycleReadbackData['contentRoots'][number] | undefined;
  if (existsSync(copy)) {
    if (owned) {
      copyRoot = { label: 'catalog-plugin', path: copy, fingerprint: fingerprintTree(copy) };
    } else {
      try {
        copyRoot = { label: 'catalog-plugin', path: copy, fingerprint: fingerprintTree(copy) };
      } catch {
        copyRoot = { label: 'catalog-plugin', path: copy, fingerprint: new CryptoHasher('sha256').update(`unmanaged-claude-catalog\0${nativeId}\0${copy}`).digest('hex') };
      }
    }
  }
  return [{ label: 'plugin', path: installPath, fingerprint: digest }, ...(copyRoot ? [copyRoot] : []), ...lifecycleCatalogEntryObservation(nativeId)];
}

function retireLifecycleCatalog(nativeId: string, scopeId: string): void {
  validateLifecycleCatalogRetirement(nativeId, scopeId);
  const root = lifecycleCatalogRoot(nativeId);
  const copy = lifecycleCatalogCopy(nativeId);
  if (!existsSync(root)) return;
  assertManagedPath(root);
  const market = marketplaceName(nativeId)!;
  const owner = readOwnership(root);
  if (owner?.source !== 'plgnz-wrapper' || owner.pluginId !== `marketplace@${market}`) return; // A foreign catalog is retained, never retired by ownership of its cache.
  const document = lifecycleCatalogDocument(root, market);
  if (existsSync(copy)) {
    const member = readOwnership(copy);
    if (member?.pluginId !== nativeId || member.scopeId !== scopeId) throw new Error(`Claude Code catalog retirement cannot prove ownership: ${copy}`);
    rmSync(copy, { recursive: true, force: true });
  }
  const entries = catalogEntries(document).filter(entry => !isCatalogMember(entry, nativeId));
  if (document !== null) writeFileSync(join(root, '.claude-plugin', 'marketplace.json'), JSON.stringify({ ...document, plugins: entries }));
  // Empty means both manifest and physical directory: a newly appeared foreign member prevents deletion.
  if (entries.length === 0 && emptyOwnedCatalogContainer(root)) {
    rmSync(root, { recursive: true, force: true });
    const file = join(pluginsDir(), 'known_marketplaces.json');
    const known = readMarketplaces(file);
    const entry = known[market];
    if (isRecord(entry) && isRecord(entry['source']) && entry['source']['path'] === root) {
      const next = { ...known }; delete next[market]; writeMarketplaces(file, next);
    }
  }
}

/** A shared wrapper is removable only when nothing outside its known owned scaffolding remains. */
function emptyOwnedCatalogContainer(root: string): boolean {
  if (!existsSync(root)) return true;
  if (readdirSync(root).some(name => ![OWNERSHIP, '.claude-plugin', 'plugins'].includes(name))) return false;
  if (existsSync(join(root, '.claude-plugin')) && readdirSync(join(root, '.claude-plugin')).some(name => name !== 'marketplace.json')) return false;
  return !existsSync(join(root, 'plugins')) || readdirSync(join(root, 'plugins')).length === 0;
}

function validateLifecycleCatalogRetirement(nativeId: string, scopeId: string): void {
  const root = lifecycleCatalogRoot(nativeId);
  if (!existsSync(root)) return;
  assertManagedPath(root);
  assertManagedPath(join(root, OWNERSHIP));
  const owner = readOwnership(root);
  if (owner?.source !== 'plgnz-wrapper' || owner.pluginId !== `marketplace@${marketplaceName(nativeId)}`) {
    const member = readOwnership(lifecycleCatalogCopy(nativeId));
    if (member?.pluginId === nativeId && member.scopeId === scopeId) throw new Error(`Claude Code catalog retirement lost its container ownership proof: ${root}`);
    return;
  }
  assertManagedPath(join(root, '.claude-plugin', 'marketplace.json'));
  const copy = lifecycleCatalogCopy(nativeId);
  assertManagedPath(copy);
  const selected = catalogEntries(lifecycleCatalogDocument(root, marketplaceName(nativeId)!)).filter(entry => isCatalogMember(entry, nativeId));
  if (selected.length > 1 || selected.some(entry => !isRecord(entry) || entry['source'] !== `./plugins/${nativeId.slice(0, nativeId.indexOf('@'))}`)) throw new Error(`Claude Code catalog retirement found a foreign or ambiguous member: ${nativeId}`);
  if (existsSync(copy)) {
    assertNoSymlinks(copy);
    const member = readOwnership(copy);
    if (member?.pluginId !== nativeId || member.scopeId !== scopeId) throw new Error(`Claude Code catalog retirement cannot prove ownership: ${copy}`);
  }
}

function captureLifecycleCatalog(reference: string, nativeId: string): void {
  const root = lifecycleCatalogRoot(nativeId);
  const market = marketplaceName(nativeId)!;
  const document = lifecycleCatalogDocument(root, market);
  writeFileSync(join(reference, 'catalog.json'), JSON.stringify({ document, selected: catalogEntries(document).filter(entry => isCatalogMember(entry, nativeId)), marker: existsSync(join(root, OWNERSHIP)) ? readFileSync(join(root, OWNERSHIP), 'utf8') : null }));
  const copy = lifecycleCatalogCopy(nativeId);
  if (existsSync(copy)) { assertNoSymlinks(copy); cpSync(copy, join(reference, 'catalog-plugin'), { recursive: true }); }
}

function restoreLifecycleCatalog(reference: string, nativeId: string, scopeId: string): void {
  const saved = JSON.parse(readFileSync(join(reference, 'catalog.json'), 'utf8')) as { document: Record<string, unknown> | null; selected: unknown[]; marker: string | null };
  const root = lifecycleCatalogRoot(nativeId);
  assertManagedPath(root);
  if (existsSync(root)) {
    assertManagedPath(join(root, OWNERSHIP));
    const owner = readOwnership(root);
    if (owner?.source !== 'plgnz-wrapper' || owner.pluginId !== `marketplace@${marketplaceName(nativeId)}`) throw new Error(`Claude Code rollback refuses a foreign catalog: ${root}`);
  }
  assertManagedPath(join(root, '.claude-plugin', 'marketplace.json'));
  const market = marketplaceName(nativeId)!;
  const current = lifecycleCatalogDocument(root, market);
  const siblings = catalogEntries(current).filter(entry => !isCatalogMember(entry, nativeId));
  const copy = lifecycleCatalogCopy(nativeId);
  assertManagedPath(copy);
  if (existsSync(copy)) {
    assertNoSymlinks(copy);
    const owner = readOwnership(copy);
    if (owner?.pluginId !== nativeId || owner.scopeId !== scopeId) throw new Error(`Claude Code rollback refuses a foreign catalog member: ${copy}`);
  }
  rmSync(copy, { recursive: true, force: true });
  if (existsSync(join(reference, 'catalog-plugin'))) { mkdirSync(dirname(copy), { recursive: true }); cpSync(join(reference, 'catalog-plugin'), copy, { recursive: true }); }
  if (saved.document === null && siblings.length === 0 && emptyOwnedCatalogContainer(root)) { rmSync(root, { recursive: true, force: true }); return; }
  const document = current ?? saved.document;
  if (document === null) throw new Error('Claude Code catalog rollback has no manifest');
  mkdirSync(join(root, '.claude-plugin'), { recursive: true });
  writeFileSync(join(root, '.claude-plugin', 'marketplace.json'), JSON.stringify({ ...document, plugins: [...siblings, ...saved.selected] }));
  if (saved.marker !== null) writeFileSync(join(root, OWNERSHIP), saved.marker);
}

function slotVersion(version: string | null, revision: string): string {
  const selected = version ?? revision;
  if (selected.length === 0 || selected.includes('/') || selected.includes('\\')) {
    throw new Error(`claude-code cache version is not a single path segment: ${selected}`);
  }
  return selected;
}

function lifecyclePath(kind: '.plgnz-lifecycle' | '.plgnz-rollback', attemptId: string, operationId: string): string {
  return resolve(join(pluginsDir(), kind, attemptId, operationId));
}

function captureRollback(attemptId: string, operationId: string, nativeId: string): string {
  const reference = lifecyclePath('.plgnz-rollback', attemptId, operationId);
  rmSync(reference, { recursive: true, force: true });
  mkdirSync(reference, { recursive: true });
  const registry = readRegistry(join(pluginsDir(), 'installed_plugins.json'));
  writeFileSync(join(reference, 'registry-entry.json'), JSON.stringify(registry.plugins[nativeId] ?? null));
  const enabled = enabledPlugins();
  writeFileSync(join(reference, 'enabled.json'), JSON.stringify(
    Object.hasOwn(enabled, nativeId) ? { state: 'present', value: enabled[nativeId] } : { state: 'absent' },
  ));
  const marketplace = marketplaceName(nativeId);
  const extra = readSettings(join(pluginsDir(), '..', 'settings.json'))['extraKnownMarketplaces'];
  const entry = marketplace !== undefined && isRecord(extra) ? extra[marketplace] ?? null : null;
  writeFileSync(join(reference, 'marketplace-setting.json'), JSON.stringify({ marketplace: marketplace ?? null, entry }));
  const known = readMarketplaces(join(pluginsDir(), 'known_marketplaces.json'));
  const knownEntry = marketplace !== undefined && Object.hasOwn(known, marketplace) ? known[marketplace] ?? null : null;
  writeFileSync(join(reference, 'known-marketplace.json'), JSON.stringify({ marketplace: marketplace ?? null, entry: knownEntry }));
  captureLifecycleCatalog(reference, nativeId);
  const installPath = recordedInstallPath(nativeId);
  if (installPath !== undefined && existsSync(installPath)) {
    cpSync(installPath, join(reference, 'install'), { recursive: true });
    writeFileSync(join(reference, 'install-path.txt'), installPath);
  }
  return reference;
}

function mutateInstall(handle: DurableLifecycleOperation, stagingRoot: string): { receiptId: string; changed: boolean } {
  if (handle.projectedFingerprint === null) throw new Error('claude-code activation is missing its sealed fingerprint');
  const nativeCatalog = matchingForeignLifecycleCatalog(handle.nativeId, handle.scopeId, handle.target, stagingRoot, slotVersion(handle.packageVersion, handle.sourceRevision), handle.detectedVersion);
  if (nativeCatalog === null) validateLifecycleCatalog(handle.nativeId, handle.scopeId);
  const capturedEntry = handle.expected.contentRoots.find(root => root.label === 'selected-catalog-entry');
  const ownedEntryPath = join(lifecycleCatalogRoot(handle.nativeId), '.claude-plugin', 'marketplace.json');
  // Fresh installs have no installation row in the target inventory. Bind the
  // actual foreign entry captured at seal before the first native write too.
  // Owned entries may deliberately need repair, so their generated expectation
  // is not a compare-and-swap precondition on the old owned catalog.
  if (nativeCatalog !== null || (capturedEntry !== undefined && capturedEntry.path !== ownedEntryPath)) {
    const liveEntry = lifecycleCatalogEntryObservation(handle.nativeId)[0];
    if (nativeCatalog === null || capturedEntry === undefined || capturedEntry.path === ownedEntryPath
      || liveEntry?.path !== capturedEntry.path || liveEntry.fingerprint !== capturedEntry.fingerprint) {
      throw new Error('claude-code selected foreign catalog entry changed after preparation; re-plan before applying');
    }
  }
  const beforeCatalog = lifecycleSelectedMutationState(handle.nativeId);
  const installPath = cacheSlot(handle.nativeId, slotVersion(handle.packageVersion, handle.sourceRevision));
  const before = existsSync(installPath) ? fingerprintTree(installPath) : null;
  rmSync(installPath, { recursive: true, force: true });
  mkdirSync(dirname(installPath), { recursive: true });
  cpSync(stagingRoot, installPath, { recursive: true });
  const registryFile = join(pluginsDir(), 'installed_plugins.json');
  const settingsFile = join(pluginsDir(), '..', 'settings.json');
  const source: ResolvedSource = {
    sourceUri: handle.sourceLocator ?? handle.sourceRevision,
    sha: handle.sourceRevision,
    isGit: handle.sourceType === 'git',
    plugins: [],
  };
  // The lifecycle rollback owns the new slot together with the registry and
  // catalog. Removing the slot here made a recoverable write failure look
  // like an external deletion to the rollback verifier.
  if (nativeCatalog === null) installLifecycleCatalog(handle.nativeId, handle.scopeId, stagingRoot);
  writeRegistry(registryFile, registryWithEntry(readRegistry(registryFile), handle.nativeId, installPath, slotVersion(handle.packageVersion, handle.sourceRevision), source));
  writeSettings(settingsFile, settingsWithEnabled(readSettings(settingsFile), handle.nativeId, true));
  disableMarketplaceAutoUpdate(handle.nativeId);
  return {
    receiptId: `claude-apply-${handle.operationId}`,
    changed: before !== handle.projectedFingerprint || beforeCatalog !== lifecycleSelectedMutationState(handle.nativeId),
  };
}

/** Receipt covers actual selected native state, including a catalog-only repair. No sibling slice is included. */
function lifecycleSelectedMutationState(nativeId: string): string {
  const market = marketplaceName(nativeId)!;
  const known = readMarketplaces(join(pluginsDir(), 'known_marketplaces.json'));
  const settings = readSettings(join(pluginsDir(), '..', 'settings.json'));
  const extra = settings['extraKnownMarketplaces'];
  const member = registeredLifecycleCatalogMember(nativeId)?.member ?? lifecycleCatalogCopy(nativeId);
  return catalogEntryFingerprint({
    catalogEntry: lifecycleCatalogEntryObservation(nativeId),
    member: existsSync(member) ? fingerprintTree(member) : null,
    registration: known[market] ?? null,
    extraRegistration: isRecord(extra) ? extra[market] ?? null : null,
    installedRows: readRegistry(join(pluginsDir(), 'installed_plugins.json')).plugins[nativeId] ?? null,
    enabled: enabledPlugins()[nativeId] ?? null,
  });
}

function setEnabled(handle: DurableLifecycleOperation, enabled: boolean, receiptId: string): { receiptId: string; changed: boolean } {
  const settingsFile = join(pluginsDir(), '..', 'settings.json');
  const was = enabledPlugins()[handle.nativeId] === true;
  writeSettings(settingsFile, settingsWithEnabled(readSettings(settingsFile), handle.nativeId, enabled));
  return { receiptId, changed: was !== enabled };
}

function dropUserRow(nativeId: string): void {
  const registryFile = join(pluginsDir(), 'installed_plugins.json');
  const registry = readRegistry(registryFile);
  const rows = registry.plugins[nativeId];
  if (!Array.isArray(rows)) return;
  const retained = rows.filter((row) => typeof row !== 'object' || row === null || (row as Record<string, unknown>)['scope'] !== 'user');
  const next: Registry = { ...registry, plugins: { ...registry.plugins } };
  if (retained.length === 0) delete next.plugins[nativeId];
  else next.plugins[nativeId] = retained;
  writeRegistry(registryFile, next);
}

function restoreRollback(handle: DurableLifecycleOperation): { receiptId: string; changed: boolean } {
  const reference = handle.rollbackReference;
  const registryFile = join(pluginsDir(), 'installed_plugins.json');
  const appliedSlot = cacheSlot(handle.nativeId, slotVersion(handle.packageVersion, handle.sourceRevision));
  const savedPath = join(reference, 'install-path.txt');
  const previousSlot = existsSync(savedPath) ? readFileSync(savedPath, 'utf8') : undefined;
  if (previousSlot !== undefined && resolve(previousSlot) !== appliedSlot && !existsSync(appliedSlot)) {
    throw new Error(`claude-code rollback cannot remove the updated cache slot: ${appliedSlot}`);
  }
  const beforeEntry = JSON.stringify(readRegistry(registryFile).plugins[handle.nativeId] ?? null);
  const beforeEnabled = JSON.stringify(enabledPlugins()[handle.nativeId] ?? null);
  const beforeMarkets = existsSync(join(pluginsDir(), 'known_marketplaces.json'))
    ? readFileSync(join(pluginsDir(), 'known_marketplaces.json'), 'utf8')
    : '';
  const beforeApplied = existsSync(appliedSlot) ? fingerprintTree(appliedSlot) : null;
  const beforePrevious = previousSlot !== undefined && existsSync(previousSlot) ? fingerprintTree(previousSlot) : null;
  restoreLifecycleCatalog(reference, handle.nativeId, handle.scopeId);
  restorePluginSlice(handle.nativeId, reference);
  if (previousSlot !== undefined && resolve(previousSlot) !== appliedSlot) rmSync(appliedSlot, { recursive: true, force: true });
  const installPath = previousSlot ?? recordedInstallPath(handle.nativeId) ?? appliedSlot;
  const backup = join(reference, 'install');
  rmSync(installPath, { recursive: true, force: true });
  if (existsSync(backup)) {
    mkdirSync(dirname(installPath), { recursive: true });
    cpSync(backup, installPath, { recursive: true });
  }
  const afterEntry = JSON.stringify(readRegistry(registryFile).plugins[handle.nativeId] ?? null);
  const afterEnabled = JSON.stringify(enabledPlugins()[handle.nativeId] ?? null);
  const afterMarkets = existsSync(join(pluginsDir(), 'known_marketplaces.json'))
    ? readFileSync(join(pluginsDir(), 'known_marketplaces.json'), 'utf8')
    : '';
  const afterApplied = existsSync(appliedSlot) ? fingerprintTree(appliedSlot) : null;
  const afterPrevious = previousSlot !== undefined && existsSync(previousSlot) ? fingerprintTree(previousSlot) : null;
  return {
    receiptId: `claude-rollback-${handle.operationId}`,
    changed: beforeEntry !== afterEntry || beforeEnabled !== afterEnabled || beforeMarkets !== afterMarkets || beforeApplied !== afterApplied || beforePrevious !== afterPrevious,
  };
}

function restorePluginSlice(nativeId: string, reference: string): void {
  const registryFile = join(pluginsDir(), 'installed_plugins.json');
  const savedRows: unknown = JSON.parse(readFileSync(join(reference, 'registry-entry.json'), 'utf8'));
  const registry = readRegistry(registryFile);
  const plugins = { ...registry.plugins };
  if (savedRows === null) delete plugins[nativeId];
  else plugins[nativeId] = savedRows;
  writeRegistry(registryFile, { ...registry, plugins });

  const enabledState = JSON.parse(readFileSync(join(reference, 'enabled.json'), 'utf8')) as { state?: unknown; value?: unknown };
  const settingsFile = join(pluginsDir(), '..', 'settings.json');
  const settings = readSettings(settingsFile);
  const enabledMap = isRecord(settings['enabledPlugins']) ? { ...settings['enabledPlugins'] } : {};
  if (enabledState.state === 'absent') delete enabledMap[nativeId];
  else enabledMap[nativeId] = enabledState.value;
  writeSettings(settingsFile, { ...settings, enabledPlugins: enabledMap });

  const savedMarket = JSON.parse(readFileSync(join(reference, 'marketplace-setting.json'), 'utf8')) as {
    marketplace?: unknown;
    entry?: unknown;
  };
  if (typeof savedMarket.marketplace === 'string') {
    const current = readSettings(settingsFile);
    const extraRaw = current['extraKnownMarketplaces'];
    const hadParent = isRecord(extraRaw);
    const extra = hadParent ? { ...extraRaw } : {};
    if (savedMarket.entry === null) {
      if (hadParent && Object.hasOwn(extra, savedMarket.marketplace)) {
        delete extra[savedMarket.marketplace];
        writeSettings(settingsFile, { ...current, extraKnownMarketplaces: extra });
      }
    } else {
      extra[savedMarket.marketplace] = savedMarket.entry;
      writeSettings(settingsFile, { ...current, extraKnownMarketplaces: extra });
    }
  }
  restoreKnownMarketplace(reference);
}

function restoreKnownMarketplace(reference: string): void {
  const saved = JSON.parse(readFileSync(join(reference, 'known-marketplace.json'), 'utf8')) as {
    marketplace?: unknown;
    entry?: unknown;
  };
  if (typeof saved.marketplace !== 'string') return;
  const file = join(pluginsDir(), 'known_marketplaces.json');
  const hadFile = existsSync(file);
  const current = hadFile ? readMarketplaces(file) : {};
  if (saved.entry === null) {
    if (!hadFile || !Object.hasOwn(current, saved.marketplace)) return;
    const root = lifecycleCatalogRoot(`rollback@${saved.marketplace}`);
    if (existsSync(root) && (catalogEntries(lifecycleCatalogDocument(root, saved.marketplace)).length > 0 || !emptyOwnedCatalogContainer(root))) return;
    const next = { ...current };
    delete next[saved.marketplace];
    writeMarketplaces(file, next);
    return;
  }
  writeMarketplaces(file, { ...current, [saved.marketplace]: saved.entry });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function marketplaceName(nativeId: string): string | undefined {
  const at = nativeId.indexOf('@');
  if (at <= 0 || at === nativeId.length - 1) return undefined;
  return nativeId.slice(at + 1);
}

function marketplaceAutoUpdateTarget(nativeId: string): boolean {
  const marketplace = marketplaceName(nativeId);
  if (marketplace === undefined) return false;
  return autoUpdateNeedsControl(marketplace) && !hasForeignMarketplaceSibling(nativeId, marketplace);
}

function autoUpdateControlBlocked(nativeId: string): boolean {
  const marketplace = marketplaceName(nativeId);
  if (marketplace === undefined) return false;
  return autoUpdateNeedsControl(marketplace) && hasForeignMarketplaceSibling(nativeId, marketplace);
}

function autoUpdateNeedsControl(marketplace: string): boolean {
  const records = marketplaceAutoUpdateRecords(marketplace);
  return records.length > 0 && records.some((record) => record['autoUpdate'] !== false);
}

function marketplaceAutoUpdateRecords(marketplace: string): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = [];
  const known = readMarketplaces(join(pluginsDir(), 'known_marketplaces.json'))[marketplace];
  if (isRecord(known)) records.push(known);
  const extra = readSettings(join(pluginsDir(), '..', 'settings.json'))['extraKnownMarketplaces'];
  if (isRecord(extra) && isRecord(extra[marketplace])) records.push(extra[marketplace]);
  return records;
}

function hasForeignMarketplaceSibling(nativeId: string, marketplace: string): boolean {
  const registry = readRegistry(join(pluginsDir(), 'installed_plugins.json'));
  if (Object.entries(registry.plugins).some(([id, rows]) => {
    if (id === nativeId || marketplaceName(id) !== marketplace || !Array.isArray(rows)) return false;
    return rows.some((row) => isRecord(row) && row['scope'] === 'user' && !plgnzOwnedInstall(id, row['installPath']));
  })) return true;
  const registration = readMarketplaces(join(pluginsDir(), 'known_marketplaces.json'))[marketplace];
  if (!isRecord(registration) || !isRecord(registration['source']) || registration['source']['source'] !== 'directory' || typeof registration['source']['path'] !== 'string') return false;
  const root = registration['source']['path'];
  if (!root.startsWith('/') || !existsSync(root)) return false;
  const document = lifecycleCatalogDocument(root, marketplace);
  return catalogEntries(document).some(entry => {
    if (isCatalogMember(entry, nativeId)) return false;
    if (!isRecord(entry) || typeof entry['name'] !== 'string' || typeof entry['source'] !== 'string' || !entry['source'].startsWith('./')) return true;
    const member = resolve(root, entry['source']);
    if (!containedPath(root, member) || member === root || !existsSync(member)) return true;
    assertCatalogPath(root, member);
    return readOwnership(member)?.pluginId !== `${entry['name']}@${marketplace}`;
  });
}

function plgnzOwnedInstall(id: string, installPath: unknown): boolean {
  if (typeof installPath !== 'string' || !existsSync(installPath)) return false;
  return readOwnership(installPath)?.pluginId === id;
}

function disableMarketplaceAutoUpdate(nativeId: string): boolean {
  if (!marketplaceAutoUpdateTarget(nativeId)) return false;
  const marketplace = marketplaceName(nativeId);
  if (marketplace === undefined) return false;
  const marketplacesFile = join(pluginsDir(), 'known_marketplaces.json');
  const marketplaces = readMarketplaces(marketplacesFile);
  const current = marketplaces[marketplace];
  if (isRecord(current) && current['autoUpdate'] !== false) {
    writeMarketplaces(marketplacesFile, { ...marketplaces, [marketplace]: { ...current, autoUpdate: false } });
  }
  const settingsFile = join(pluginsDir(), '..', 'settings.json');
  const settings = readSettings(settingsFile);
  const extra = settings['extraKnownMarketplaces'];
  if (isRecord(extra) && isRecord(extra[marketplace]) && extra[marketplace]['autoUpdate'] !== false) {
    writeSettings(settingsFile, {
      ...settings,
      extraKnownMarketplaces: { ...extra, [marketplace]: { ...extra[marketplace], autoUpdate: false } },
    });
  }
  return true;
}
