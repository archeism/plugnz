import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { capturePlugin as CapturePlugin, inspectPlugin as InspectPlugin, StdioServerDeclaration } from './inspection.mjs';
import { readHookConfig } from './hooks';
export { commandHookEvent, commandHookResult } from './command-hook-protocol';
export { runHooks } from './hooks';
import { readJson } from './mcp';
import { inventoryPackageSemantics, listPackageFiles, openingFrontmatter, PERMISSION_FIELDS } from './semantic-inventory';
import { fingerprintSourceTree } from './fingerprint';
import { freezeLocalSource, readPluginManifest } from './source';

const metadataManifests = ['.cursor-plugin/plugin.json', '.omp-plugin/plugin.json'];
const nativeManifests = ['.codex-plugin/plugin.json', '.zcode-plugin/plugin.json', ...metadataManifests];
const descriptiveFields = new Set([
  '$schema', 'name', 'version', 'description', 'author', 'license', 'homepage', 'repository', 'keywords',
  'hooks', 'mcpServers',
]);
const skillFields = new Set([
  'name', 'description', 'license', 'compatibility', 'metadata', 'argument-hint',
  // Invocation policies are interpreted separately by the shared inventory.
  'disable-model-invocation', 'disable_model_invocation', 'user-invocable', 'user_invocable',
  ...PERMISSION_FIELDS,
]);
const stdioFields = new Set(['type', 'command', 'args', 'env', 'enabled']);

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Cursor and OMP also write metadata mirrors alongside the canonical package.
// Only the descriptive fields we understand can be ignored on those mirrors.
function isMetadataField(key: string, value: unknown): boolean {
  if (key === 'skills') return typeof value === 'string' && /^(?:\.\/)?skills\/?$/u.test(value);
  if (key === 'author') return typeof value === 'string' || (record(value) && typeof value.name === 'string' &&
    Object.entries(value).every(([k,v]) => ['name','email','url'].includes(k) && typeof v === 'string'));
  if (key === 'keywords') return Array.isArray(value) && value.every(item => typeof item === 'string');
  return descriptiveFields.has(key) && key !== 'hooks' && key !== 'mcpServers' && typeof value === 'string';
}

function isControlFile(path: string): boolean {
  return path.split('/').some(part => part.startsWith('.') || part === 'hooks' ||
    /^(?:settings(?:\.local)?|hooks|mcp|plugin|plugnz\.(?:hooks|agents))\.json$/u.test(part));
}

function readStdio(value: unknown, label: string, unsupported: Set<string>): StdioServerDeclaration | undefined {
  if (!record(value)) throw new Error(`Invalid MCP configuration: ${label}`);
  if (value.enabled === false || 'url' in value || ('type' in value && value.type !== 'stdio') ||
      Object.keys(value).some(key => !stdioFields.has(key))) {
    unsupported.add(label);
    return undefined;
  }
  if (typeof value.command !== 'string' || !value.command.trim() || value.command.includes('\0') ||
      ('enabled' in value && value.enabled !== true) ||
      ('args' in value && (!Array.isArray(value.args) || !value.args.every(a => typeof a === 'string' && !a.includes('\0')))) ||
      ('env' in value && (!record(value.env) || Object.entries(value.env).some(([k,v]) =>
        !k || /[=\0]/u.test(k) || typeof v !== 'string' || v.includes('\0'))))) {
    throw new Error(`Invalid MCP stdio declaration: ${label}`);
  }
  return {
    command: value.command,
    ...(value.args === undefined ? {} : { args: value.args as string[] }),
    ...(value.env === undefined ? {} : { env: value.env as Record<string, string> }),
  };
}

export const inspectPlugin: typeof InspectPlugin = directory => {
  const root = resolve(directory);
  if (!lstatSync(root).isDirectory()) throw new Error('Plugin source must be a local directory');
  // Walk before opening even the manifest. Hidden input files follow the same
  // regular-file/no-symlink checks as visible package components.
  const files = listPackageFiles(root);
  const manifest = readPluginManifest(root, nativeManifests);
  if (!manifest) throw new Error('Plugin source needs a plugin manifest');
  const inventory = inventoryPackageSemantics({ dir: root, ...manifest }, { files, allowMcpFileReference: true });
  const { components } = inventory;
  const portableHooks = readHookConfig(root);
  const hooks = new Set(components.hooks);
  const restrictions = new Set(components.permissionsPreprocessing);
  const unsupported = new Set([...components.commands, ...components.agents, ...components.resources]);
  for (const policy of [...inventory.invocationPolicies, ...inventory.componentInvocationPolicies]) {
    for (const decl of policy.declarations) if (!decl.allowed) restrictions.add(`${decl.path}#${decl.field}`);
  }
  // Some native hosts look outside the canonical hooks/hooks.json. Preserve
  // these declarations as native-only even when their dialect is unknown.
  for (const path of files) {
    if (/^(?:\.[^/]+\/)?(?:hooks\/.*\.json|hooks\.json)$/u.test(path)) hooks.add(path);
    if (metadataManifests.includes(path)) {
      const data = readJson(join(root, path))!;
      for (const [key, value] of Object.entries(data)) {
        if (!isMetadataField(key, value)) unsupported.add(`${path}#${key}`);
        if (key === 'hooks') hooks.add(`${path}#hooks`);
      }
    } else if (/^\.[^/]+-plugin\/plugin\.json$/u.test(path) && !inventory.manifestPaths.includes(path)) unsupported.add(path);
    if (/^\.(?:codex|opencode)\/config\.(?:json|toml)$/u.test(path)) restrictions.add(path);
    if (/^(?:\.[^/]+\/)?settings(?:\.local)?\.json$/u.test(path)) {
      restrictions.add(path);
      if (Object.hasOwn(readJson(join(root, path)) ?? {}, 'hooks')) hooks.add(path);
    }
  }

  const declarations = new Map<string, unknown>();
  const servers = new Map<string, StdioServerDeclaration>();
  function addServers(value: unknown, path: string) {
    if (!record(value)) throw new Error(`Invalid MCP server map: ${path}`);
    for (const [name, config] of Object.entries(value)) {
      if (!name.trim()) throw new Error(`Empty MCP server name: ${path}`);
      if (declarations.has(name)) {
        if (!isDeepStrictEqual(declarations.get(name), config)) throw new Error(`Conflicting MCP server declarations: ${name}`);
        continue;
      }
      declarations.set(name, config);
      const server = readStdio(config, `${path}#${name}`, unsupported);
      if (server) servers.set(name, server);
    }
  }
  const mcpFiles = new Set<string>();
  function addMcpFile(path: string) {
    mcpFiles.add(path);
    const contents = readJson(join(root, path));
    if (!record(contents)) throw new Error(`Invalid MCP file: ${path}`);
    // Agent Plugins §7.2.1 uses mcpServers. The official Claude marketplace
    // also ships .mcp.json files with server names directly at the root.
    if (Object.hasOwn(contents, 'mcpServers')) {
      for (const key of Object.keys(contents)) {
        if (key !== 'mcpServers' && key !== '$schema') unsupported.add(`${path}#${key}`);
      }
      addServers(contents.mcpServers, path);
    } else {
      const { $schema: _schema, ...declarations } = contents;
      addServers(declarations, path);
    }
  }
  for (const file of ['.mcp.json', 'mcp.json']) {
    if (files.includes(file)) addMcpFile(file);
  }
  for (const path of inventory.manifestPaths) {
    const data = readJson(join(root, path))!;
    for (const key of Object.keys(data)) {
      if (key === 'skills' && typeof data.skills === 'string' && /^(?:\.\/)?skills\/?$/u.test(data.skills)) continue;
      if (!descriptiveFields.has(key)) unsupported.add(`${path}#${key}`);
    }
    if (data.mcpServers !== undefined) {
      if (typeof data.mcpServers === 'string') {
        const pointer = data.mcpServers.replace(/^\.\//u, '');
        if (!files.includes(pointer)) throw new Error(`MCP target outside package inventory: ${path}`);
        addMcpFile(pointer);
      } else addServers(data.mcpServers, `${path}#mcpServers`);
    }
  }
  // Match each resource to its nearest skill, so nested skills own their
  // files exactly once. The inventory already excludes hook documents and
  // native policy sidecars. Keep other control files outside this read view.
  const companions = new Map(components.skills.map(path => [dirname(path), [] as string[]]));
  for (const path of components.resources) {
    if (mcpFiles.has(path)) {
      unsupported.delete(path); // Already represented by the local server declaration.
      continue;
    }
    if (!path.startsWith('skills/') || isControlFile(path)) continue;
    let owner = dirname(path);
    while (owner !== 'skills' && !companions.has(owner)) owner = dirname(owner);
    const entries = companions.get(owner);
    if (entries) {
      entries.push(path.slice(owner.length + 1));
      unsupported.delete(path);
    }
  }
  // An executable explicitly named by a portable handler belongs to that declaration.
  for (const handlers of Object.values(portableHooks?.hooks ?? {})) {
    for (const handler of handlers) for (const arg of handler.command) {
      const prefix = '${PLUGIN_ROOT}/hooks/';
      if (arg.startsWith(prefix)) unsupported.delete('hooks/' + arg.slice(prefix.length));
    }
  }
  const skills = components.skills.map(path => {
    const text = readFileSync(join(root, path), 'utf8');
    const meta = openingFrontmatter(text, path) ?? {};
    for (const key of PERMISSION_FIELDS) if (Object.hasOwn(meta, key)) restrictions.add(`${path}#${key}`);
    for (const key of Object.keys(meta)) if (!skillFields.has(key)) unsupported.add(`${path}#${key}`);
    if (/!`[\s\S]*?`/u.test(text)) restrictions.add(`${path}#preprocessing`);
    const companionFiles = companions.get(dirname(path))!;
    return { ...(companionFiles.length ? { files: companionFiles } : {}), name: path.slice('skills/'.length, -'/SKILL.md'.length), text };
  });

  return {
    name: manifest.name, revision: fingerprintSourceTree(root), skills, mcpServers: Object.fromEntries(servers),
    ...(portableHooks ? { portableHooks } : {}),
    hooks: [...hooks].sort(), restrictions: [...restrictions].sort(), unsupported: [...unsupported].sort(),
  };
};

export const capturePlugin: typeof CapturePlugin = directory => {
  const source = resolve(directory);
  if (!lstatSync(source).isDirectory()) throw new Error('Plugin source must be a local directory');
  const snapshot = freezeLocalSource(realpathSync(source));
  if (!readPluginManifest(snapshot, nativeManifests)) throw new Error('Plugin source needs a plugin manifest');
  return { directory: snapshot, revision: basename(snapshot) };
};
