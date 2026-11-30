import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { capturePlugin, inspectPlugin } from '../src/inspect-plugin';
import { writeFiles } from './util';

const roots: string[] = [];
function temp() {
  const path = mkdtempSync(join(tmpdir(), 'plugnz-inspect-'));
  roots.push(path);
  return path;
}
afterEach(() => { for (const path of roots.splice(0)) rmSync(path, {recursive: true, force: true}); });
const skill = '---\nname: writer\ndescription: Write\n---\nExact body.\n';
function plugin(files: Record<string, string>) {
  const dir = temp();
  writeFiles(dir, { '.claude-plugin/plugin.json': '{"name":"demo"}', 'skills/writer/SKILL.md': skill, ...files });
  return dir;
}

test('returns exact skill text and literal local server declarations; no execution or transport downgrade', () => {
  const marker = join(temp(), 'started');
  const local = { command: 'touch', args: [marker], env: { FOO: '${LOCAL_VALUE}' } };
  const dir = plugin({ '.mcp.json': JSON.stringify({mcpServers: {
    local, http: { url: 'https://example.org/mcp' }, off: { enabled: false, command: 'off' },
  }}) });
  const result = inspectPlugin(dir);
  expect(result.skills).toEqual([{name: 'writer', text: skill}]);
  expect(result.mcpServers).toEqual({local});
  expect(result.revision).toMatch(/^[0-9a-f]{64}$/);
  expect(result.unsupported).toEqual(['.mcp.json#http','.mcp.json#off']);
  expect(existsSync(marker)).toBe(false);
});

test('preserves native hooks, skill policies and package settings as exposure constraints', () => {
  const dir = plugin({
    'skills/writer/SKILL.md': skill.replace('name: writer', 'name: writer\nallowed-tools: Bash\ndisable-model-invocation: true'),
    '.codex-plugin/plugin.json': '{"name":"demo","hooks":{"PreToolUse":[]}}',
    '.claude/settings.json': '{"permissions":{"deny":["Write"]},"hooks":{"SessionStart":[]}}',
  });
  const result = inspectPlugin(dir);
  expect(result.hooks).toEqual(['.claude/settings.json','.codex-plugin/plugin.json#hooks']);
  expect(result.restrictions).toEqual(['.claude/settings.json','skills/writer/SKILL.md#allowed-tools','skills/writer/SKILL.md#disable-model-invocation']);
});

test('rejects escaped declarations and symlinked manifests before opening them', () => {
  const dir = plugin({ '.codex-plugin/plugin.json': '{"name":"demo","mcpServers":"../outside"}' });
  expect(() => inspectPlugin(dir)).toThrow('outside package inventory');
  const other = temp();
  symlinkSync(dir, join(other, '.claude-plugin'));
  expect(() => inspectPlugin(other)).toThrow('symlink');
});

test('rejects ambiguous or malformed stdio declarations', () => {
  const dir = plugin({ '.mcp.json': '{"mcpServers":{"x":{"command":"a"}}}', 'mcp.json': '{"mcpServers":{"x":{"command":"b"}}}' });
  expect(() => inspectPlugin(dir)).toThrow('Conflicting');
  writeFileSync(join(dir,'mcp.json'), '{"mcpServers":{"y":{"command":"a","args":[1]}}}');
  expect(() => inspectPlugin(dir)).toThrow('Invalid MCP stdio');
});

test('pins executable bytes independently of modifications to the authored checkout', () => {
  const previous = process.env['OPEN_PLUGIN_HOME'];
  process.env['OPEN_PLUGIN_HOME'] = temp();
  try {
    const source = plugin({ 'server.js': '1;' });
    const pinned = capturePlugin(source);
    expect(inspectPlugin(pinned.directory).revision).toBe(pinned.revision);
    expect(capturePlugin(source)).toEqual(pinned);
    writeFileSync(join(source,'server.js'), '2;');
    expect(inspectPlugin(source).revision === pinned.revision).toBe(false);
    expect(readFileSync(join(pinned.directory,'server.js'),'utf8')).toBe('1;');
  } finally {
    if (previous === undefined) delete process.env['OPEN_PLUGIN_HOME']; else process.env['OPEN_PLUGIN_HOME'] = previous;
  }
});

test('accepts the conventional native skill root and surfaces skill behavior requiring a harness', () => {
  const dir = plugin({
    '.claude-plugin/plugin.json': '{"name":"demo","skills":"./skills/"}',
    'skills/writer/SKILL.md': skill.replace('name: writer','name: writer\ncontext: fork'),
  });
  expect(inspectPlugin(dir).unsupported).toEqual(['skills/writer/SKILL.md#context']);
});

test('inspects the Anthropic marketplace Playwright plugin bare-map layout', () => {
  // https://github.com/anthropics/claude-plugins-official/tree/0fbfda5a91f4adc311daca25acc99132f40f0b6e/external_plugins/playwright
  const dir = temp();
  writeFiles(dir, {
    '.claude-plugin/plugin.json': '{"name":"playwright","description":"Browser automation","author":{"name":"Microsoft"}}',
    '.mcp.json': '{"playwright":{"command":"npx","args":["@playwright/mcp@latest"]}}',
  });
  expect(inspectPlugin(dir).mcpServers).toEqual({playwright:{command:'npx',args:['@playwright/mcp@latest']}});
});

test('captures a standalone native Codex package with a file reference and reports its native requirements', () => {
  const previous = process.env['OPEN_PLUGIN_HOME'];
  process.env['OPEN_PLUGIN_HOME'] = temp();
  try {
    const source = temp();
    writeFiles(source, {
      '.codex-plugin/plugin.json': '{"name":"native","mcpServers":"./config/mcp.json","hooks":"./policy.json"}',
      'policy.json':'{"hooks":{"PreToolUse":[]}}',
      'config/mcp.json':'{"mcpServers":{"tool":{"command":"example"}}}',
      'skills/guide/SKILL.md':'---\nname: guide\n---\nSee [check](checks/check.txt)',
      'skills/guide/checks/check.txt':'needed companion',
      'skills/guide/agents/openai.yaml':'policy:\n  allow_implicit_invocation: false\n',
    });
    const snapshot = capturePlugin(source);
    const inspection = inspectPlugin(snapshot.directory);
    expect(inspection.name).toBe('native');
    expect(inspection.revision).toBe(snapshot.revision);
    expect(inspection.mcpServers).toEqual({tool:{command:'example'}});
    expect(inspection.hooks).toEqual(['policy.json']);
    expect(inspection.restrictions).toEqual(['skills/guide/agents/openai.yaml#policy.allow_implicit_invocation']);
    expect(inspection.skills[0]?.files).toEqual(['checks/check.txt']);
    expect(inspection.unsupported).toEqual([]);
  } finally {
    if (previous === undefined) delete process.env['OPEN_PLUGIN_HOME']; else process.env['OPEN_PLUGIN_HOME'] = previous;
  }
});

test('returns companion paths under the nearest owning skill without flattening or reading bodies into the result', () => {
  const dir = plugin({
    'skills/writer/SKILL.md': skill,
    'skills/writer/a.md': 'private companion bytes',
    'skills/writer/notes/b.md': 'other content',
    'skills/writer/sub/SKILL.md': skill,
    'skills/writer/sub/notes/b.md': 'nested content',
    'skills/loose.md': 'orphan',
    'skills/writer/settings.json': '{"permissions":{}}',
    'skills/writer/.mcp.json': '{}',
  });
  const result = inspectPlugin(dir);
  expect(result.skills[0]?.files).toEqual(['a.md','notes/b.md']);
  expect(result.skills[1]?.files).toEqual(['notes/b.md']);
  expect(result.unsupported).toEqual(['skills/loose.md','skills/writer/.mcp.json','skills/writer/settings.json']);
  expect(JSON.stringify(result).includes('private companion bytes')).toBe(false);
});

test('recognizes metadata-only Cursor and OMP mirrors but retains unknown fields and hooks', () => {
  const dir = plugin({
    '.cursor-plugin/plugin.json':'{"name":"demo","author":{"name":"Author"},"skills":"./skills/"}',
    '.omp-plugin/plugin.json':'{"name":"demo","description":"Info","keywords":["ui"]}',
  });
  expect(inspectPlugin(dir).unsupported).toEqual([]);
  writeFileSync(join(dir,'.omp-plugin/plugin.json'),'{"name":"demo","permissions":{"disable":true},"hooks":{},"author":{"custom":1}}');
  const guarded = inspectPlugin(dir);
  expect(guarded.hooks).toEqual(['.omp-plugin/plugin.json#hooks']);
  expect(guarded.unsupported).toEqual(['.omp-plugin/plugin.json#author','.omp-plugin/plugin.json#hooks','.omp-plugin/plugin.json#permissions']);
  writeFileSync(join(dir,'.cursor-plugin/plugin.json'),'{"name":"foreign"}');
  expect(() => inspectPlugin(dir)).toThrow('Conflicting plugin manifest identity');
});

test('keeps pointed server files private and rejects ambiguous paths and linked companion files', () => {
  const dir = plugin({
    '.codex-plugin/plugin.json':'{"name":"demo","mcpServers":"./skills/writer/config.json"}',
    'skills/writer/config.json':'{"local":{"command":"node","env":{"VAR":"private"}}}',
  });
  expect(inspectPlugin(dir).skills[0]?.files).toBeUndefined();
  const link = join(dir,'skills/writer/link');
  symlinkSync(temp(),link);
  expect(() => inspectPlugin(dir)).toThrow('symlink');
  rmSync(link);
  writeFileSync(join(dir,'skills/writer/mixed\\path.md'),'ambiguous');
  expect(() => inspectPlugin(dir)).toThrow('ambiguous path');
});
