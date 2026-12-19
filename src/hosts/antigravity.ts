/**
 * Antigravity 2.0 host reader.
 *
 * Reader only — the writer lives in src/hosts/antigravity-writer.ts so loading a
 * reader never evaluates writer code (`doctor` is read-only by construction).
 *
 * Verified plugin contract (`agy-customizations` & `plugin` builtin skills):
 *   ~/.gemini/config/plugins/<dir>/           — global plugins root
 *   <workspace>/.agents/plugins/<dir>/        — workspace-scoped plugins root
 *   ~/.gemini/config/mcp_config.json          — user-level MCP configuration
 *   <plugin>/mcp_config.json                  — plugin-level MCP configuration
 *   <plugin>/hooks.json                       — plugin-root lifecycle hooks
 *   <plugin>/rules/AGENTS.md                  — plain markdown rules (no frontmatter)
 *   <plugin>/skills/<skill>/SKILL.md          — skills
 *   <plugin>/agents/<agent>.md                — agents
 *
 * Antigravity discovers plugins directly by scanning the plugins directory;
 * ~/.gemini/config/config.json holds sibling user settings and permissions and
 * must never be modified.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { isExecutableFile } from '../exec';
import type { HostReader, InstalledPlugin, McpServerEntry } from '../host';
import type { LifecycleTargetIdentity } from '../lifecycle-host';
import { collectPluginServers, collectUserServers, readJson, type PluginMcpCandidate } from '../mcp';
import { antigravityDataDir, antigravityRoot, homeRoot } from '../paths';
import { parsePersistedTargetIdentity, type PersistedTargetIdentity } from '../target-identity';
import {
  canonicalProfileContext,
  invalidTargetArgument,
  invalidTargetSelection,
  type TargetProfile,
} from '../target-profile';

export const ANTIGRAVITY_OWNERSHIP_FILE = '.plgnz-install.json';

function parseAntigravityIdentity(value: unknown, label: string): PersistedTargetIdentity {
  const target = parsePersistedTargetIdentity(value, label);
  if (target.kind !== 'antigravity') invalidTargetSelection(`${label} kind must be 'antigravity'`);
  if (target.context !== undefined) {
    const keys = Object.keys(target.context);
    const unknown = keys.find((key) => key !== 'workspace' && key !== 'root');
    if (unknown !== undefined) invalidTargetArgument(`${label} antigravity context has unsupported field '${unknown}'`);
    if (keys.includes('workspace') && keys.includes('root')) {
      invalidTargetArgument(`${label} antigravity context cannot set both 'workspace' and 'root'`);
    }
    if (keys.includes('workspace')) {
      return {
        kind: 'antigravity',
        instance: target.instance,
        context: { workspace: canonicalAbsolutePath(target.context['workspace'], `${label} context workspace`) },
      };
    }
    if (keys.includes('root')) {
      return {
        kind: 'antigravity',
        instance: target.instance,
        context: { root: canonicalAbsolutePath(target.context['root'], `${label} context root`) },
      };
    }
    invalidTargetArgument(`${label} antigravity context must declare 'workspace' or 'root'`);
  }
  if (target.instance !== 'default') {
    invalidTargetArgument(`${label} antigravity instance '${target.instance}' requires target context`);
  }
  return { kind: 'antigravity', instance: 'default' };
}

function canonicalAbsolutePath(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || !isAbsolute(value) || /[\u0000-\u001f\u007f]/u.test(value)) {
    invalidTargetArgument(`${label} must be a canonical absolute filesystem path`);
  }
  const normalized = resolve(value);
  if (normalized !== value) invalidTargetArgument(`${label} must be canonical (${normalized})`);
  return normalized;
}

export function antigravityPluginsRootForTarget(target: PersistedTargetIdentity | LifecycleTargetIdentity): string {
  if (target.kind !== 'antigravity') invalidTargetSelection('antigravity target kind must be antigravity');
  const context = target.context;
  if (context === undefined) {
    if (target.instance !== 'default') {
      invalidTargetArgument(`antigravity instance '${target.instance}' requires target context`);
    }
    return antigravityPluginsDir();
  }
  const keys = Object.keys(context);
  const unknown = keys.find((key) => key !== 'workspace' && key !== 'root');
  if (unknown !== undefined) invalidTargetArgument(`antigravity context has unsupported field '${unknown}'`);
  if (keys.includes('workspace') && keys.includes('root')) {
    invalidTargetArgument(`antigravity context cannot set both 'workspace' and 'root'`);
  }
  if (keys.includes('workspace')) {
    return join(canonicalAbsolutePath(context['workspace'], 'antigravity context workspace'), '.agents', 'plugins');
  }
  if (keys.includes('root')) {
    return join(canonicalAbsolutePath(context['root'], 'antigravity context root'), 'plugins');
  }
  invalidTargetArgument(`antigravity context must declare 'workspace' or 'root'`);
}

export const antigravityTargetProfile: TargetProfile<'antigravity'> = {
  kind: 'antigravity',
  parseSyncTarget(value, label) {
    return parseAntigravityIdentity(value, label);
  },
  parseRetirementTarget(value, label) {
    const target = parsePersistedTargetIdentity(value, label);
    if (target.kind !== 'antigravity') invalidTargetSelection(`${label} kind must be 'antigravity'`);
    if (target.context !== undefined) invalidTargetArgument(`${label} antigravity retirement target must omit context`);
    return { kind: 'antigravity', instance: target.instance };
  },
  canonicalContext: canonicalProfileContext,
  physicalKey(target) {
    return resolve(antigravityPluginsRootForTarget(target));
  },
  overlaps(left, right) {
    return resolve(antigravityPluginsRootForTarget(left)) === resolve(antigravityPluginsRootForTarget(right));
  },
};

export function antigravityPluginsDir(): string {
  return join(antigravityRoot(), 'plugins');
}

export function antigravityMcpCandidates(): PluginMcpCandidate[] {
  return [
    { kind: 'spec', file: 'mcp_config.json' },
    { kind: 'spec', file: '.mcp.json' },
    { kind: 'spec', file: 'mcp.json' },
  ];
}

export function antigravityUserMcpFile(): string {
  return join(antigravityRoot(), 'mcp_config.json');
}

export function isIsolatedAntigravityEnv(env: Record<string, string | undefined> = process.env): boolean {
  const isolated = env['OPEN_PLUGIN_HOME'];
  return isolated !== undefined && isolated.length > 0;
}

export function antigravityProbePath(env: Record<string, string | undefined> = process.env): string {
  if (isIsolatedAntigravityEnv(env)) return join(homeRoot(), 'bin');
  return env['PATH'] ?? '';
}

export function antigravityProbeCandidates(env: Record<string, string | undefined> = process.env): string[] {
  const candidates: string[] = [];
  const pathDirs = antigravityProbePath(env).split(delimiter).filter((dir) => dir.length > 0);
  const exe = process.platform === 'win32' ? 'agy.exe' : 'agy';
  for (const dir of pathDirs) candidates.push(join(dir, exe));
  candidates.push(join(homeRoot(), '.local', 'bin', exe));
  if (process.platform === 'darwin' && !isIsolatedAntigravityEnv(env)) {
    candidates.push('/Applications/Antigravity.app/Contents/Resources/app/bin/agy');
  }
  return [...new Set(candidates)];
}

export function locateAntigravityProbeBinary():
  | { readonly kind: 'refused' }
  | { readonly kind: 'absent' }
  | { readonly kind: 'path'; readonly path: string } {
  const override = process.env['OPEN_PLUGIN_ANTIGRAVITY_BIN'];
  if (override !== undefined) {
    if (override.length === 0 || !isExecutableFile(override)) return { kind: 'refused' };
    return { kind: 'path', path: override };
  }
  const found = antigravityProbeCandidates().find(isExecutableFile);
  return found === undefined ? { kind: 'absent' } : { kind: 'path', path: found };
}

export function antigravityVersionProbeCandidates(): string[] {
  const located = locateAntigravityProbeBinary();
  if (located.kind !== 'path') return [];
  return process.env['OPEN_PLUGIN_ANTIGRAVITY_BIN'] !== undefined
    ? [located.path]
    : antigravityProbeCandidates().filter(isExecutableFile);
}

function hasAntigravityAppBundle(): boolean {
  if (existsSync(join(homeRoot(), 'Applications', 'Antigravity.app'))) return true;
  if (!isIsolatedAntigravityEnv() && existsSync('/Applications/Antigravity.app')) return true;
  return false;
}

export function readAntigravityOwnershipMarketplace(dir: string, entry: string): string | undefined {
  const file = join(dir, ANTIGRAVITY_OWNERSHIP_FILE);
  if (!existsSync(file)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
    const pluginId = (raw as Record<string, unknown>)['pluginId'];
    if (typeof pluginId !== 'string') return undefined;
    const prefix = `${entry}@`;
    if (pluginId.startsWith(prefix) && pluginId.length > prefix.length) return pluginId.slice(prefix.length);
  } catch {
    return undefined;
  }
  return undefined;
}

export const antigravity: HostReader = {
  id: 'antigravity',
  gui: true,
  collapsesSkillNamespace: true,

  detect(): boolean {
    return locateAntigravityProbeBinary().kind === 'path'
      || hasAntigravityAppBundle()
      || existsSync(antigravityDataDir())
      || existsSync(antigravityRoot());
  },

  detectInstalled(): boolean {
    return locateAntigravityProbeBinary().kind === 'path' || hasAntigravityAppBundle();
  },

  stores(): string[] {
    return [antigravityPluginsDir()];
  },

  listInstalled(): InstalledPlugin[] {
    const root = antigravityPluginsDir();
    if (!existsSync(root)) return [];
    const out: InstalledPlugin[] = [];
    for (const entry of readdirSync(root).sort()) {
      if (entry.startsWith('.')) continue;
      const dir = join(root, entry);
      try {
        if (!statSync(dir).isDirectory()) continue;
      } catch {
        continue;
      }
      const manifest = join(dir, 'plugin.json');
      if (!existsSync(manifest)) continue;
      const parsed = readJson(manifest);
      const name = typeof parsed?.['name'] === 'string' && parsed['name'].length > 0 ? parsed['name'] : entry;
      const plugin: InstalledPlugin = { id: entry, name, path: dir };
      if (parsed?.['disabled'] === true) plugin.enabled = false;
      const marketplace = readAntigravityOwnershipMarketplace(dir, entry);
      if (marketplace !== undefined) plugin.marketplace = marketplace;
      const version = parsed?.['version'];
      if (typeof version === 'string') plugin.version = version;
      out.push(plugin);
    }
    return out;
  },

  mcpEntries(): McpServerEntry[] {
    const entries: McpServerEntry[] = [];
    entries.push(...collectUserServers(antigravityUserMcpFile(), antigravityRoot()));
    for (const plugin of this.listInstalled()) {
      if (plugin.path === undefined || plugin.enabled === false || !existsSync(plugin.path)) continue;
      entries.push(...collectPluginServers(plugin.id, plugin.path, antigravityMcpCandidates()));
    }
    return entries;
  },
};
