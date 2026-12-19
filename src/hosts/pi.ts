/** Read-only Pi 1.9.0 package, legacy hook, and legacy standalone-skill catalog (docs/hosts/pi.md). */
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { HostReader, InstalledPlugin, McpServerEntry } from '../host';
import { isExecutableFile, which } from '../exec';
import { collectUserServers } from '../mcp';
import {
  assertHookPath,
  hookIdentityKey,
  listNativeHookPackages,
  readHookOwner,
  type NativeHookStore,
} from '../native-hook-store';
import { singleInstanceTargetProfile } from '../target-profile';
import { collectPiPackageMcpEntries } from './pi-mcp';

export const piTargetProfile = singleInstanceTargetProfile('pi');

const MARKER = '.plgnz-install.json';

export function skillsDir(): string { return join(piRoot(), 'skills'); }
export function piPackagesDir(): string { return join(piRoot(), '.plgnz', 'packages'); }
export function piSettingsPath(): string { return join(piRoot(), 'settings.json'); }

/** Pi root: host override, isolated open-plugin home, then the user's home. */
export function piRoot(): string {
  const explicit = process.env['OPEN_PLUGIN_PI_ROOT'];
  if (explicit && explicit.length > 0) return resolve(explicit);
  const native = process.env['PI_CODING_AGENT_DIR'];
  if (!process.env['OPEN_PLUGIN_HOME'] && native) return resolve(native);
  const home = process.env['OPEN_PLUGIN_HOME'] || process.env['HOME'] || '.';
  return join(home, '.pi', 'agent');
}

/**
 * Resolve the Pi CLI binary: explicit OPEN_PLUGIN_PI_BIN override (exclusive
 * when defined), then PATH (`which('pi')`), then the highest-version T3 Pi
 * binary under `<home>/.local/share/t3-pi/<ver>/node_modules/.bin/pi`.
 */
export function resolvePiBin(): string | null {
  const override = process.env['OPEN_PLUGIN_PI_BIN'];
  if (override !== undefined) return isExecutableFile(override) ? override : null;
  const onPath = which('pi');
  if (onPath !== null) return onPath;
  return findT3PiBin();
}

function findT3PiBin(): string | null {
  const home = process.env['OPEN_PLUGIN_HOME'] || process.env['HOME'];
  if (!home) return null;
  const base = join(home, '.local', 'share', 't3-pi');
  if (!existsSync(base)) return null;
  let entries: string[];
  try { entries = readdirSync(base); }
  catch { return null; }
  const candidates: Array<{ parts: [number, number, number]; pre: string; bin: string }> = [];
  for (const name of entries) {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+]([0-9A-Za-z.-]+))?$/u.exec(name);
    if (match === null) continue;
    const bin = join(base, name, 'node_modules', '.bin', 'pi');
    if (!isExecutableFile(bin)) continue;
    candidates.push({ parts: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] ?? '', bin });
  }
  candidates.sort((a, b) => {
    for (let index = 0; index < 3; index++) {
      if (a.parts[index] !== b.parts[index]) return b.parts[index]! - a.parts[index]!;
    }
    if (a.pre === '' && b.pre !== '') return -1;
    if (a.pre !== '' && b.pre === '') return 1;
    return b.pre.localeCompare(a.pre);
  });
  return candidates[0]?.bin ?? null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function entryExists(path: string): boolean {
  try { lstatSync(path); return true; }
  catch (error) { if ((error as { code?: string }).code === 'ENOENT') return false; throw error; }
}

export interface LegacyPiSkillOwner {
  pluginId: string;
  source?: string;
  fingerprint?: string;
}

export function readLegacyPiSkillOwner(dir: string): LegacyPiSkillOwner | null {
  const file = join(dir, MARKER);
  if (!existsSync(file)) return null;
  try {
    const value: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!isRecord(value)) throw new Error(`invalid Pi ownership marker: ${file}`);
    const pluginId = value['pluginId'];
    if (typeof pluginId !== 'string') throw new Error(`invalid Pi ownership marker: ${file}`);
    return {
      pluginId,
      ...(typeof value['source'] === 'string' ? { source: value['source'] } : {}),
      ...(typeof value['fingerprint'] === 'string' ? { fingerprint: value['fingerprint'] } : {}),
    };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('invalid Pi ownership marker:')) throw error;
    throw new Error(`invalid Pi ownership marker: ${file}`);
  }
}

export const piHookStore: NativeHookStore = {
  id: 'pi',
  root: piRoot,
  packages: () => join(piRoot(), '.plgnz', 'hook-packages'),
  entryFile: 'extension.mjs',
  registration: (_id, entry) => ({ kind: 'json-array', path: piSettingsPath(), field: 'extensions', entry }),
};

export function piPackagePath(id: string): string {
  return join(piPackagesDir(), hookIdentityKey(id));
}

export function assertPiPath(path: string): void {
  assertHookPath(piHookStore, path);
}

export function readPiSettingsText(): string | undefined {
  const path = piSettingsPath();
  assertPiPath(path);
  if (!entryExists(path)) return undefined;
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('Native extension settings is not a regular file: ' + path);
  return readFileSync(path, 'utf8');
}

export function parsePiSettingsDocument(raw: string | undefined): Record<string, unknown> {
  const path = piSettingsPath();
  const value: unknown = raw === undefined ? {} : JSON.parse(raw);
  if (!isRecord(value)) throw new Error('Native extension settings must be a JSON object: ' + path);
  const packages = value['packages'];
  if (packages !== undefined && (!Array.isArray(packages) || packages.some(item =>
    typeof item !== 'string' && !(isRecord(item) && typeof item['source'] === 'string')))) {
    throw new Error('Native extension settings packages must be an array of paths or { source } entries');
  }
  const extensions = value['extensions'];
  if (extensions !== undefined && (!Array.isArray(extensions) || extensions.some(item => typeof item !== 'string'))) {
    throw new Error('Native extension settings extensions must be a string array');
  }
  return value;
}

export function piSettingsPackageMatches(item: unknown, entry: string): boolean {
  return item === entry || (isRecord(item) && item['source'] === entry);
}

export function piSettingsHasPackage(doc: Record<string, unknown>, entry: string): boolean {
  const packages = doc['packages'] as unknown[] | undefined;
  return packages?.some(item => piSettingsPackageMatches(item, entry)) ?? false;
}

export function piSettingsHasExtension(doc: Record<string, unknown>, entry: string): boolean {
  const extensions = doc['extensions'] as string[] | undefined;
  return extensions?.includes(entry) ?? false;
}

function readPiPackageVersion(path: string): string | undefined {
  const pkgFile = join(path, 'package.json');
  if (!existsSync(pkgFile)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(pkgFile, 'utf8'));
    if (isRecord(parsed) && typeof parsed['version'] === 'string' && parsed['version'].length > 0) return parsed['version'];
  } catch { /* ignore malformed package.json during read-only version read */ }
  return undefined;
}

function listOwnedPiPackages(): InstalledPlugin[] {
  const dir = piPackagesDir();
  assertPiPath(dir);
  if (!existsSync(dir)) return [];
  const doc = parsePiSettingsDocument(readPiSettingsText());
  return readdirSync(dir).flatMap(name => {
    if (!/^[0-9a-f]{32}$/u.test(name)) return [];
    const path = join(dir, name);
    assertPiPath(path);
    if (!lstatSync(path).isDirectory()) return [];
    const owner = readHookOwner(path);
    if (owner === null) return [];
    if (piPackagePath(owner.pluginId) !== path) throw new Error('Native Pi package identity does not match its owned slot');
    const at = owner.pluginId.indexOf('@');
    const version = readPiPackageVersion(path);
    return [{
      id: owner.pluginId,
      name: at === -1 ? owner.pluginId : owner.pluginId.slice(0, at),
      ...(at === -1 ? {} : { marketplace: owner.pluginId.slice(at + 1) }),
      ...(version === undefined ? {} : { version }),
      path,
      sha: owner.sourceSha,
      enabled: piSettingsHasPackage(doc, path),
    }];
  });
}

export const pi: HostReader = {
  id: 'pi',
  gui: false,
  collapsesSkillNamespace: true,
  detect: () => existsSync(piRoot()) || resolvePiBin() !== null,
  stores: () => [piPackagesDir(), piHookStore.packages(), skillsDir()],
  listInstalled(): InstalledPlugin[] {
    const result: InstalledPlugin[] = [
      ...listOwnedPiPackages(),
      ...listNativeHookPackages(piHookStore),
    ];
    if (!existsSync(skillsDir())) return result;
    for (const entry of readdirSync(skillsDir())) {
      const dir = join(skillsDir(), entry);
      if (!lstatSync(dir).isDirectory()) continue;
      const marker = readLegacyPiSkillOwner(dir);
      if (marker === null) continue; // User-owned standalone skills are never claimed.
      const at = marker.pluginId.indexOf('@');
      result.push({
        id: marker.pluginId,
        name: at === -1 ? marker.pluginId : marker.pluginId.slice(0, at),
        ...(at === -1 ? {} : { marketplace: marker.pluginId.slice(at + 1) }),
        path: dir,
        enabled: true,
      });
    }
    return result;
  },
  mcpEntries(): McpServerEntry[] {
    const entries: McpServerEntry[] = [];
    entries.push(...collectUserServers(join(piRoot(), 'mcp.json'), piRoot()));
    for (const plugin of listOwnedPiPackages()) {
      if (plugin.enabled === false || plugin.path === undefined || !existsSync(plugin.path)) continue;
      entries.push(...collectPiPackageMcpEntries(plugin.id, plugin.path));
    }
    return entries;
  },
};
