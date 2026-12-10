/**
 * Read-only Pi 1.9.0 MCP declaration parser, validator, and packaged binary
 * resolver. Imported by both the read-only Pi reader (doctor-safe) and the
 * Pi package writer/extension emitter.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isExecutableFile } from '../exec';
import type { McpServerEntry } from '../host';

export type PiMcpExposure = 'codemode' | 'codemode-deferred' | 'deferred' | 'direct' | 'hidden';

export interface PiMcpOAuthConfig {
  clientId?: string;
  clientSecret?: string;
  callbackPort?: number;
  callbackUrl?: string;
  scope?: string;
  clientName?: string;
  clientRegistration?: 'auto' | 'dcr' | 'cimd';
  authServerMetadataUrl?: string;
}

export interface PiMcpBaseConfig {
  enabled?: boolean;
  protocol?: 'auto' | '2026-07-28';
  description?: string;
  timeout?: number;
  exposure?: PiMcpExposure;
  toolExposure?: Record<string, PiMcpExposure>;
}

export interface PiMcpStdioConfig extends PiMcpBaseConfig {
  type?: 'stdio';
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface PiMcpHttpConfig extends PiMcpBaseConfig {
  type?: 'http' | 'streamable-http';
  url: string;
  headers?: Record<string, string>;
  oauth?: PiMcpOAuthConfig;
  auth?: { provider: string };
}

export type PiMcpServerConfig = PiMcpStdioConfig | PiMcpHttpConfig;

export interface PiMcpDeclaration {
  name: string;
  file: string;
  config: PiMcpServerConfig;
}

const SERVER_NAME = /^[A-Za-z0-9_-]+$/u;
const EXPOSURES = new Set<string>(['codemode', 'codemode-deferred', 'deferred', 'direct', 'hidden']);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const SPEC_FILES = ['.mcp.json', 'mcp.json'] as const;
const INLINE_MANIFESTS = ['plugin.json', '.plugin/plugin.json', '.claude-plugin/plugin.json'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringMap(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.entries(value).every(([k, v]) => k.length > 0 && !/[=\0]/u.test(k) && typeof v === 'string' && !v.includes('\0'));
}

function isExposure(value: unknown): value is PiMcpExposure {
  return typeof value === 'string' && EXPOSURES.has(value);
}

function parseUrl(raw: string): { protocol: string; hostname: string; port: string; search: string; hash: string } | null {
  try { return new URL(raw); }
  catch { return null; }
}

function validateOAuth(value: unknown, label: string): PiMcpOAuthConfig {
  if (!isRecord(value)) throw new Error(`${label}: oauth must be an object`);
  const out: PiMcpOAuthConfig = {};
  if (value['clientId'] !== undefined) {
    if (typeof value['clientId'] !== 'string') throw new Error(`${label}: oauth.clientId must be a string`);
    out.clientId = value['clientId'];
  }
  if (value['clientSecret'] !== undefined) {
    if (typeof value['clientSecret'] !== 'string') throw new Error(`${label}: oauth.clientSecret must be a string`);
    out.clientSecret = value['clientSecret'];
  }
  if (value['callbackPort'] !== undefined) {
    const port = value['callbackPort'];
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`${label}: oauth.callbackPort must be an integer between 1 and 65535`);
    }
    out.callbackPort = port;
  }
  if (value['callbackUrl'] !== undefined) {
    const url = value['callbackUrl'];
    const parsed = typeof url === 'string' ? parseUrl(url) : null;
    if (parsed === null || parsed.protocol !== 'http:' || !LOOPBACK_HOSTS.has(parsed.hostname) || parsed.search !== '' || parsed.hash !== '') {
      throw new Error(`${label}: oauth.callbackUrl must be an http URI on localhost, 127.0.0.1, or [::1] without query or fragment`);
    }
    if (parsed.port && out.callbackPort !== undefined && Number(parsed.port) !== out.callbackPort) {
      throw new Error(`${label}: oauth.callbackUrl and oauth.callbackPort name different ports`);
    }
    out.callbackUrl = url as string;
  }
  if (value['scope'] !== undefined) {
    if (typeof value['scope'] !== 'string') throw new Error(`${label}: oauth.scope must be a string`);
    out.scope = value['scope'];
  }
  if (value['clientName'] !== undefined) {
    if (typeof value['clientName'] !== 'string' || !value['clientName'].trim()) throw new Error(`${label}: oauth.clientName must be a non-empty string`);
    out.clientName = value['clientName'];
  }
  if (value['clientRegistration'] !== undefined) {
    const mode = value['clientRegistration'];
    if (mode !== 'auto' && mode !== 'dcr' && mode !== 'cimd') throw new Error(`${label}: oauth.clientRegistration must be "auto", "dcr", or "cimd"`);
    if (mode === 'cimd' && (out.clientId !== undefined || out.clientName !== undefined)) {
      throw new Error(`${label}: oauth.clientRegistration "cimd" cannot be combined with oauth.clientId or oauth.clientName`);
    }
    out.clientRegistration = mode;
  }
  if (value['authServerMetadataUrl'] !== undefined) {
    const meta = value['authServerMetadataUrl'];
    const parsed = typeof meta === 'string' ? parseUrl(meta) : null;
    if (parsed === null || (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname)))) {
      throw new Error(`${label}: oauth.authServerMetadataUrl must use https, or http on loopback`);
    }
    out.authServerMetadataUrl = meta as string;
  }
  return out;
}

export function validatePiMcpServer(name: string, raw: unknown, sourceLabel: string): PiMcpServerConfig {
  const label = `Pi MCP server '${name}' (${sourceLabel})`;
  if (!SERVER_NAME.test(name)) throw new Error(`${label}: invalid server name (use letters, digits, "_" and "-")`);
  if (!isRecord(raw)) throw new Error(`${label}: server entry must be an object`);
  const base: PiMcpBaseConfig = {};
  if (raw['enabled'] !== undefined) {
    if (typeof raw['enabled'] !== 'boolean') throw new Error(`${label}: enabled must be boolean`);
    base.enabled = raw['enabled'];
  }
  if (raw['protocol'] !== undefined) {
    if (raw['protocol'] !== 'auto' && raw['protocol'] !== '2026-07-28') throw new Error(`${label}: protocol must be "auto" or "2026-07-28"`);
    base.protocol = raw['protocol'];
  }
  if (raw['description'] !== undefined) {
    if (typeof raw['description'] !== 'string') throw new Error(`${label}: description must be a string`);
    base.description = raw['description'];
  }
  if (raw['timeout'] !== undefined) {
    if (typeof raw['timeout'] !== 'number' || !Number.isFinite(raw['timeout']) || raw['timeout'] <= 0) {
      throw new Error(`${label}: timeout must be a positive number of seconds`);
    }
    base.timeout = raw['timeout'];
  }
  if (raw['exposure'] !== undefined) {
    if (!isExposure(raw['exposure'])) throw new Error(`${label}: exposure must be codemode, deferred, direct, or hidden`);
    base.exposure = raw['exposure'];
  }
  if (raw['toolExposure'] !== undefined) {
    if (!isRecord(raw['toolExposure'])) throw new Error(`${label}: toolExposure must map tool names to exposures`);
    const map: Record<string, PiMcpExposure> = {};
    for (const [tool, exp] of Object.entries(raw['toolExposure'])) {
      if (!isExposure(exp)) throw new Error(`${label}: toolExposure '${tool}' has invalid exposure`);
      map[tool] = exp;
    }
    base.toolExposure = map;
  }

  const type = raw['type'];
  if (type === 'sse') throw new Error(`${label}: legacy SSE transport is not supported by Pi; use streamable HTTP`);
  if (typeof raw['url'] === 'string' && (type === undefined || type === 'http' || type === 'streamable-http')) {
    const parsedUrl = parseUrl(raw['url']);
    if (parsedUrl === null || !/^https?:$/u.test(parsedUrl.protocol)) {
      throw new Error(`${label}: url must be an http or https URL`);
    }
    const http: PiMcpHttpConfig = { ...base, url: raw['url'] };
    if (type !== undefined) http.type = type;
    if (raw['headers'] !== undefined) {
      if (!isStringMap(raw['headers'])) throw new Error(`${label}: headers must map non-empty names to strings`);
      http.headers = { ...raw['headers'] };
    }
    if (raw['oauth'] !== undefined) http.oauth = validateOAuth(raw['oauth'], label);
    if (raw['auth'] !== undefined) {
      if (!isRecord(raw['auth']) || typeof raw['auth']['provider'] !== 'string' || !raw['auth']['provider']) {
        throw new Error(`${label}: auth.provider must be a non-empty provider name`);
      }
      if (parsedUrl.protocol !== 'https:' && !LOOPBACK_HOSTS.has(parsedUrl.hostname)) {
        throw new Error(`${label}: auth requires https, or http on loopback`);
      }
      http.auth = { provider: raw['auth']['provider'] };
    }
    return http;
  }

  if (typeof raw['command'] === 'string' && (type === undefined || type === 'stdio')) {
    if (!raw['command'].trim() || raw['command'].includes('\0')) throw new Error(`${label}: command must be a nonblank string`);
    const stdio: PiMcpStdioConfig = { ...base, command: raw['command'] };
    if (type !== undefined) stdio.type = type;
    if (raw['args'] !== undefined) {
      if (!Array.isArray(raw['args']) || !raw['args'].every(arg => typeof arg === 'string' && !arg.includes('\0'))) {
        throw new Error(`${label}: args must be an array of strings`);
      }
      stdio.args = [...raw['args']];
    }
    if (raw['env'] !== undefined) {
      if (!isStringMap(raw['env'])) throw new Error(`${label}: env must map non-empty variable names to strings`);
      stdio.env = { ...raw['env'] };
    }
    if (raw['cwd'] !== undefined) {
      if (typeof raw['cwd'] !== 'string' || raw['cwd'].includes('\0')) throw new Error(`${label}: cwd must be a string`);
      stdio.cwd = raw['cwd'];
    }
    return stdio;
  }

  throw new Error(`${label}: needs either "command" (stdio) or "url" (streamable HTTP)`);
}

function parseJsonObject(path: string, label: string): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { throw new Error(`Invalid ${label}: ${path} (${error instanceof Error ? error.message : String(error)})`); }
  if (!isRecord(value)) throw new Error(`Invalid ${label}: ${path} (expected JSON object)`);
  return value;
}

/**
 * Read and strictly validate all Pi-compatible MCP server declarations in a
 * plugin directory. Deduplicates identical restatements across `.mcp.json`,
 * `mcp.json`, and canonical manifests; refuses conflicts and invalid entries.
 */
export function readPiPackageMcpServers(pluginDir: string): PiMcpDeclaration[] {
  const declarations = new Map<string, PiMcpDeclaration>();
  const normalizedNames = new Map<string, string>();

  const addMap = (servers: unknown, file: string, label: string): void => {
    if (!isRecord(servers)) throw new Error(`Invalid ${label}: mcpServers must be an object (${file})`);
    for (const [name, raw] of Object.entries(servers)) {
      const config = validatePiMcpServer(name, raw, label);
      const existing = declarations.get(name);
      if (existing !== undefined) {
        if (!isDeepStrictEqual(existing.config, config)) {
          throw new Error(`Conflicting MCP server declarations for '${name}' (${existing.file} vs ${file})`);
        }
        continue;
      }
      const norm = name.replaceAll('-', '_');
      const colliding = normalizedNames.get(norm);
      if (colliding !== undefined && colliding !== name) {
        throw new Error(`Conflicting Pi MCP server names '${colliding}' and '${name}' (differ only by '-' and '_')`);
      }
      normalizedNames.set(norm, name);
      declarations.set(name, { name, file, config });
    }
  };

  for (const rel of SPEC_FILES) {
    const file = join(pluginDir, rel);
    if (!existsSync(file)) continue;
    const doc = parseJsonObject(file, `MCP configuration ${rel}`);
    if (Object.hasOwn(doc, 'mcpServers')) {
      for (const key of Object.keys(doc)) {
        if (key !== 'mcpServers' && key !== '$schema') {
          throw new Error(`Unsupported top-level field '${key}' in ${rel}`);
        }
      }
      addMap(doc['mcpServers'], file, rel);
    } else {
      const { $schema: _schema, ...rest } = doc;
      addMap(rest, file, rel);
    }
  }

  for (const rel of INLINE_MANIFESTS) {
    const file = join(pluginDir, rel);
    if (!existsSync(file)) continue;
    const doc = parseJsonObject(file, `plugin manifest ${rel}`);
    if (isRecord(doc['mcpServers'])) addMap(doc['mcpServers'], file, `${rel}#mcpServers`);
  }

  return [...declarations.values()];
}

/**
 * Expand `${PLUGIN_ROOT}` and resolve packaged bare binaries from
 * `node_modules/.bin` or `bin` inside `pluginDir`, matching the generated Pi
 * extension's runtime command resolution.
 */
export function resolvePiPackagedCommand(command: string, pluginDir: string): string {
  const expanded = command.replaceAll('$' + '{PLUGIN_ROOT}', pluginDir);
  if (expanded.startsWith('./')) return join(pluginDir, expanded);
  if (!expanded.includes('/') && !expanded.includes('\\')) {
    for (const candidate of [join(pluginDir, 'node_modules', '.bin', expanded), join(pluginDir, 'bin', expanded)]) {
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return expanded;
}

/** Read-only MCP inventory for `pi.mcpEntries()` / `doctor`. */
export function collectPiPackageMcpEntries(pluginId: string, pluginDir: string): McpServerEntry[] {
  let declarations: PiMcpDeclaration[];
  try { declarations = readPiPackageMcpServers(pluginDir); }
  catch { return []; }
  return declarations.map(({ name, file, config }) => {
    if ('url' in config) {
      return {
        name,
        transport: 'http',
        origin: 'plugin',
        pluginId,
        file,
        baseDir: pluginDir,
        ...(config.enabled === false ? { enabled: false } : {}),
      };
    }
    const command = resolvePiPackagedCommand(config.command, pluginDir);
    const args = config.args?.map(arg => arg.replaceAll('$' + '{PLUGIN_ROOT}', pluginDir));
    return {
      name,
      transport: 'stdio',
      origin: 'plugin',
      pluginId,
      file,
      baseDir: pluginDir,
      command,
      ...(args === undefined ? {} : { args }),
      ...(config.enabled === false ? { enabled: false } : {}),
    };
  });
}
