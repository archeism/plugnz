import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { main } from '../src/cli';
import { antigravity, antigravityTargetProfile } from '../src/hosts/antigravity';
import { parseLifecycleReport } from '../src/lifecycle-report';
import { bytesToText, snapshotTree, withLifecycleCliHarness } from './lifecycle-cli-harness';
import { withHostEnvAsync } from './util';

function writeManifest(root: string, entries: Array<Record<string, unknown>>): string {
  const file = join(root, 'manifest.json');
  writeFileSync(file, `${JSON.stringify({ schemaVersion: 1, entries }, null, 2)}\n`);
  return file;
}

describe('Antigravity 2.0 host detection & CLI target', () => {
  test('detects agy binary, ~/.gemini/antigravity, ~/.gemini/config, and ~/Applications/Antigravity.app only when present in isolated home', async () => {
    await withHostEnvAsync('cursor', async (home) => {
      // Isolated cursor fixture has no .gemini/config, no .gemini/antigravity, no agy
      expect(antigravity.detect()).toBe(false);

      mkdirSync(join(home, '.gemini', 'antigravity'), { recursive: true });
      expect(antigravity.detect()).toBe(true);
    });

    await withHostEnvAsync('cursor', async (home) => {
      mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
      expect(antigravity.detect()).toBe(true);
    });

    await withHostEnvAsync('cursor', async (home) => {
      mkdirSync(join(home, 'Applications', 'Antigravity.app'), { recursive: true });
      expect(antigravity.detect()).toBe(true);
      expect(antigravity.detectInstalled?.()).toBe(true);
    });

    await withHostEnvAsync('cursor', async (home) => {
      const binDir = join(home, 'bin');
      mkdirSync(binDir, { recursive: true });
      const agy = join(binDir, 'agy');
      writeFileSync(agy, '#!/bin/sh\nprintf "1.1.10\\n"\n');
      chmodSync(agy, 0o755);

      const originalLog = console.log;
      let output = '';
      console.log = (msg: string) => { output = msg; };
      try {
        expect(await main(['targets', '--json'])).toBe(0);
      } finally {
        console.log = originalLog;
      }
      expect(JSON.parse(output)).toContain('antigravity');
    });
  });

  test('validates global and workspace target contexts and rejects overlap', () => {
    const def = antigravityTargetProfile.parseSyncTarget({ kind: 'antigravity', instance: 'default' }, 'default');
    const ws = antigravityTargetProfile.parseSyncTarget({
      kind: 'antigravity',
      instance: 'repo-a',
      context: { workspace: '/tmp/workspace-a' },
    }, 'workspace');
    expect(antigravityTargetProfile.canonicalContext(def)).toBeUndefined();
    expect(antigravityTargetProfile.canonicalContext(ws)).toEqual({ workspace: '/tmp/workspace-a' });
    expect(antigravityTargetProfile.physicalKey(ws)).toBe('/tmp/workspace-a/.agents/plugins');
    const sameRoot = antigravityTargetProfile.parseSyncTarget({
      kind: 'antigravity',
      instance: 'repo-b',
      context: { root: '/tmp/workspace-a/.agents' },
    }, 'root');
    expect(antigravityTargetProfile.overlaps(ws, sameRoot)).toBe(true);
    expect(() => antigravityTargetProfile.parseSyncTarget({ kind: 'antigravity', instance: 'named-no-ctx' }, 'bad')).toThrow();
    expect(() => antigravityTargetProfile.parseRetirementTarget({ kind: 'antigravity', instance: 'repo-a', context: { workspace: '/tmp/a' } }, 'bad')).toThrow();
  });
});

describe('Antigravity 2.0 full sync --manifest lifecycle', () => {
  test('installs, updates, prunes, lists, doctors, pins, and retires while keeping config.json & symlinked agent-bridge untouched', async () => {
    await withLifecycleCliHarness(h => {
      // Seed custom Antigravity config.json + unmanaged symlinked agent-bridge (with node_modules symlink!) + unmanaged plain plugin
      const bridgeTarget = join(h.root, 'external-agent-bridge');
      mkdirSync(join(bridgeTarget, 'rules'), { recursive: true });
      mkdirSync(join(bridgeTarget, 'node_modules', '.bin'), { recursive: true });
      writeFileSync(join(bridgeTarget, 'plugin.json'), JSON.stringify({
        name: 'agent-bridge',
        displayName: 'Agent Bridge',
        version: '0.1.0',
      }));
      writeFileSync(join(bridgeTarget, 'hooks.json'), JSON.stringify({
        'agent-bridge-relay': {
          PreInvocation: [{ type: 'command', command: './scripts/relay.sh' }],
        },
      }));
      writeFileSync(join(bridgeTarget, 'mcp_config.json'), JSON.stringify({
        mcpServers: {
          agent_bridge: { command: process.execPath, args: ['${PLUGIN_ROOT}/src/server.mjs'] },
        },
      }));
      writeFileSync(join(bridgeTarget, 'rules', 'AGENTS.md'), 'Unrelated unmanaged user plugin rules.\n');
      writeFileSync(join(bridgeTarget, 'node_modules', 'dep.js'), '// dep\n');
      symlinkSync('../dep.js', join(bridgeTarget, 'node_modules', '.bin', 'dep'));

      const configBytes = `${JSON.stringify({ permissions: { allow: ['Bash(ls)'] }, userSetting: true }, null, 2)}\n`;
      h.writeHome({
        '.gemini/config/config.json': configBytes,
        '.gemini/config/plugins/manual-unowned/plugin.json': '{"name":"manual-unowned","version":"0.2.0"}\n',
        '.gemini/config/plugins/manual-unowned/notes.txt': 'keep me\n',
      });
      symlinkSync(bridgeTarget, join(h.home, '.gemini', 'config', 'plugins', 'agent-bridge'));

      const bridgeBefore = snapshotTree(bridgeTarget);
      const manualBefore = snapshotTree(join(h.home, '.gemini', 'config', 'plugins', 'manual-unowned'));

      // Source marketplace with two plugins:
      // 1) omakase: rich native Antigravity plugin + extra noisy manifest fields + frontmatter in rules/AGENTS.md + scripts + agents + sibling Claude hooks
      // 2) portable-demo: cross-harness plugin with .mcp.json + plugnz.hooks.json
      const monorepo = join(h.root, 'sources', 'personal-mkt');
      mkdirSync(join(monorepo, '.claude-plugin'), { recursive: true });
      writeFileSync(join(monorepo, '.claude-plugin', 'marketplace.json'), JSON.stringify({
        name: 'personal',
        plugins: [
          { name: 'omakase', source: './plugins/omakase' },
          { name: 'portable-demo', source: './plugins/portable-demo' },
        ],
      }));

      const omakaseDir = join(monorepo, 'plugins', 'omakase');
      mkdirSync(join(omakaseDir, 'skills', 'review', 'scripts'), { recursive: true });
      mkdirSync(join(omakaseDir, 'skills', 'review', 'references'), { recursive: true });
      mkdirSync(join(omakaseDir, 'agents'), { recursive: true });
      mkdirSync(join(omakaseDir, 'rules'), { recursive: true });
      mkdirSync(join(omakaseDir, '.claude-plugin'), { recursive: true });
      mkdirSync(join(omakaseDir, 'hooks'), { recursive: true });

      writeFileSync(join(omakaseDir, 'plugin.json'), JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
        name: 'omakase',
        displayName: 'Omakase Suite',
        version: '1.2.0',
        description: 'Full suite',
        author: { name: 'Charles' },
        homepage: 'https://example.com/omakase',
        repository: 'https://github.com/archeism/omakase',
        logo: './assets/logo.png',
        suggestedPrompts: ['Run review'],
        disabled: false,
        license: 'MIT',
        keywords: ['extra-ignored'],
        extensions: { custom: true },
        customUnknownField: 'stripped',
      }));
      writeFileSync(join(omakaseDir, '.claude-plugin', 'plugin.json'), JSON.stringify({
        name: 'omakase',
        version: '1.2.0',
        hooks: './hooks/hooks.json',
      }));
      writeFileSync(join(omakaseDir, 'skills', 'review', 'SKILL.md'), '---\nname: review\ndescription: Review code\n---\n# Review\n');
      writeFileSync(join(omakaseDir, 'skills', 'review', 'scripts', 'check.sh'), '#!/bin/sh\necho ok\n');
      chmodSync(join(omakaseDir, 'skills', 'review', 'scripts', 'check.sh'), 0o755);
      writeFileSync(join(omakaseDir, 'skills', 'review', 'references', 'checklist.md'), '# Checklist\n');
      writeFileSync(join(omakaseDir, 'agents', 'reviewer.md'), '---\nname: reviewer\ndescription: Code reviewer\n---\nReview carefully.\n');
      writeFileSync(join(omakaseDir, 'rules', 'AGENTS.md'), '---\nscope: workspace\ntrigger: always\n---\nFollow house standards.\n');
      writeFileSync(join(omakaseDir, 'hooks.json'), JSON.stringify({
        omakase: {
          SessionStart: [{ command: './skills/review/scripts/check.sh', timeout: 10 }],
          PreToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: './skills/review/scripts/check.sh' }] }],
        },
      }));
      writeFileSync(join(omakaseDir, 'hooks', 'hooks.json'), JSON.stringify({
        hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'true' }] }] },
      }));
      writeFileSync(join(omakaseDir, 'plugnz.hooks.json'), JSON.stringify({
        version: 2,
        hooks: { 'session.start': [{ command: ['true'], requires: { context: true } }] },
      }));
      writeFileSync(join(omakaseDir, 'mcp_config.json'), JSON.stringify({
        mcpServers: {
          local_helper: { command: 'node', args: ['./skills/review/scripts/check.sh'], env: { FOO: 'bar' } },
          legacy_http: { serverUrl: 'https://mcp.example.com/mcp' },
        },
      }));

      const portableDir = join(monorepo, 'plugins', 'portable-demo');
      mkdirSync(join(portableDir, 'skills', 'ping'), { recursive: true });
      writeFileSync(join(portableDir, 'plugin.json'), JSON.stringify({
        name: 'portable-demo',
        version: '0.5.0',
        description: 'Portable package',
        license: 'MIT',
      }));
      writeFileSync(join(portableDir, 'skills', 'ping', 'SKILL.md'), '---\nname: ping\ndescription: Ping\n---\n# Ping\n');
      writeFileSync(join(portableDir, '.mcp.json'), JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
        mcpServers: {
          remote_vercel: { type: 'http', url: 'https://mcp.vercel.com' },
        },
      }));
      writeFileSync(join(portableDir, 'plugnz.hooks.json'), JSON.stringify({
        version: 2,
        hooks: {
          'session.start': [{ command: [process.execPath, '-e', 'console.log("{}")'], requires: { context: true } }],
        },
      }));

      const fakeAgy = h.fakeNative('agy', Array.from({ length: 64 }, () => ({ args: ['--version'], stdout: '1.1.10\n' })));
      const env = { OPEN_PLUGIN_ANTIGRAVITY_BIN: fakeAgy.path };

      // Step 1: Install both via sync --manifest
      const installManifest = writeManifest(h.root, [{
        operation: 'sync',
        source: { kind: 'local', locator: monorepo },
        target: { kind: 'antigravity', instance: 'default' },
        selectors: [{ package: 'omakase' }, { package: 'portable-demo' }],
      }]);
      const installed = h.run(['sync', '--manifest', installManifest, '--json'], { env });
      expect(installed.exitCode).toBe(0);
      const installReport = parseLifecycleReport(JSON.parse(installed.stdout));
      expect(installReport.outcomes.map((o) => [o.package, o.result])).toEqual([
        ['omakase', 'succeeded'],
        ['portable-demo', 'succeeded'],
      ]);

      const pluginsRoot = join(h.home, '.gemini', 'config', 'plugins');
      const installedOmakase = join(pluginsRoot, 'omakase');
      const installedPortable = join(pluginsRoot, 'portable-demo');

      // Check plugin.json field filtering (strictly 10 allowed keys max)
      const projectedOmakaseManifest = JSON.parse(readFileSync(join(installedOmakase, 'plugin.json'), 'utf8')) as Record<string, unknown>;
      expect(Object.keys(projectedOmakaseManifest).sort()).toEqual([
        'author',
        'description',
        'disabled',
        'displayName',
        'homepage',
        'logo',
        'name',
        'repository',
        'suggestedPrompts',
        'version',
      ]);
      expect(projectedOmakaseManifest['$schema']).toBeUndefined();
      expect(projectedOmakaseManifest['license']).toBeUndefined();
      expect(projectedOmakaseManifest['keywords']).toBeUndefined();
      expect(projectedOmakaseManifest['customUnknownField']).toBeUndefined();
      expect(projectedOmakaseManifest['extensions']).toBeUndefined();

      // Check rules/AGENTS.md frontmatter stripped
      expect(readFileSync(join(installedOmakase, 'rules', 'AGENTS.md'), 'utf8')).toBe('Follow house standards.\n');

      // Check skills, scripts executable mode, references, agents preserved
      expect(readFileSync(join(installedOmakase, 'skills', 'review', 'SKILL.md'), 'utf8')).toContain('# Review');
      expect((lstatSync(join(installedOmakase, 'skills', 'review', 'scripts', 'check.sh')).mode & 0o111) !== 0).toBe(true);
      expect(existsSync(join(installedOmakase, 'skills', 'review', 'references', 'checklist.md'))).toBe(true);
      expect(existsSync(join(installedOmakase, 'agents', 'reviewer.md'))).toBe(true);

      // Check root hooks.json preserved natively (not overwritten by portable sibling) & no stray hooks/hooks.json or plugnz.hooks.json
      expect(existsSync(join(installedOmakase, 'hooks.json'))).toBe(true);
      expect(Object.keys(JSON.parse(readFileSync(join(installedOmakase, 'hooks.json'), 'utf8')) as Record<string, unknown>)).toContain('omakase');
      expect(existsSync(join(installedOmakase, 'plugnz.hooks.json'))).toBe(false);
      expect(existsSync(join(installedOmakase, 'hooks', 'hooks.json'))).toBe(false);
      expect(JSON.parse(readFileSync(join(installedOmakase, 'mcp_config.json'), 'utf8'))).toEqual({
        mcpServers: {
          local_helper: { command: 'node', args: ['./skills/review/scripts/check.sh'], env: { FOO: 'bar' } },
          legacy_http: { url: 'https://mcp.example.com/mcp' },
        },
      });

      // Check portable-demo converted .mcp.json -> mcp_config.json & plugnz.hooks.json -> root hooks.json + wrapper
      expect(existsSync(join(installedPortable, '.mcp.json'))).toBe(false);
      expect(existsSync(join(installedPortable, 'plugnz.hooks.json'))).toBe(false);
      expect(JSON.parse(readFileSync(join(installedPortable, 'mcp_config.json'), 'utf8'))).toEqual({
        mcpServers: { remote_vercel: { url: 'https://mcp.vercel.com' } },
      });
      expect(existsSync(join(installedPortable, 'hooks.json'))).toBe(true);
      expect(existsSync(join(installedPortable, 'hooks', 'plugnz-antigravity.mjs'))).toBe(true);
      expect(existsSync(join(installedPortable, 'hook-runtime.mjs'))).toBe(true);

      // Check no internal staging dirs leaked into plugins/
      expect(existsSync(join(pluginsRoot, '.plgnz-antigravity-lifecycle'))).toBe(false);
      expect(existsSync(join(pluginsRoot, '.plgnz-antigravity-retained'))).toBe(false);

      // Check list --target antigravity --json
      const listed = h.run(['list', '--target', 'antigravity', '--json'], { env });
      expect(listed.exitCode).toBe(0);
      const listRows = JSON.parse(listed.stdout) as Array<{ host: string; plugins: Array<{ id: string; marketplace?: string }> }>;
      expect(listRows).toHaveLength(1);
      expect(listRows[0]!.host).toBe('antigravity');
      const byId = Object.fromEntries(listRows[0]!.plugins.map((p) => [p.id, p]));
      expect(byId['omakase']?.marketplace).toBe('personal');
      expect(byId['portable-demo']?.marketplace).toBe('personal');
      expect(byId['agent-bridge']?.marketplace).toBeUndefined();
      expect(byId['manual-unowned']?.marketplace).toBeUndefined();

      // Check config.json untouched & unmanaged agent-bridge symlink untouched
      expect(readFileSync(join(h.home, '.gemini', 'config', 'config.json'), 'utf8')).toBe(configBytes);
      expect(lstatSync(join(pluginsRoot, 'agent-bridge')).isSymbolicLink()).toBe(true);
      expect(readlinkSync(join(pluginsRoot, 'agent-bridge'))).toBe(bridgeTarget);
      expect(snapshotTree(bridgeTarget)).toEqual(bridgeBefore);
      expect(snapshotTree(join(pluginsRoot, 'manual-unowned'))).toEqual(manualBefore);

      // Step 2: Check doctor warns on bare 'node' command and pin resolves it
      const nodeBin = join(h.root, 'fake-bin', 'node');
      writeFileSync(nodeBin, '#!/bin/sh\nexit 0\n');
      chmodSync(nodeBin, 0o755);

      const docBefore = h.run(['doctor', '--target', 'antigravity', '--json'], { env });
      const beforeFindings = JSON.parse(docBefore.stdout) as Array<{ host: string; mark: string; message: string }>;
      expect(beforeFindings.some((f) => f.mark === '!' && f.message.includes('local_helper') && f.message.includes('pin'))).toBe(true);

      const pinned = h.run(['pin', '--target', 'antigravity', '--json'], { env });
      expect(pinned.exitCode).toBe(0);
      const pinnedMcp = JSON.parse(readFileSync(join(installedOmakase, 'mcp_config.json'), 'utf8')) as {
        mcpServers: { local_helper: { command: string } };
      };
      expect(pinnedMcp.mcpServers.local_helper.command).toBe(nodeBin);

      const docAfter = h.run(['doctor', '--target', 'antigravity', '--json'], { env });
      expect(docAfter.exitCode).toBe(0);
      const afterFindings = JSON.parse(docAfter.stdout) as Array<{ host: string; mark: string; message: string }>;
      expect(afterFindings.some((f) => f.mark === '!' && f.message.includes('local_helper'))).toBe(false);

      // Step 3: Update manifest to prune portable-demo while keeping omakase, agent-bridge, manual-unowned, config.json
      const prunedManifest = writeManifest(h.root, [{
        operation: 'sync',
        source: { kind: 'local', locator: monorepo },
        target: { kind: 'antigravity', instance: 'default' },
        selectors: [{ package: 'omakase' }],
      }]);
      const pruned = h.run(['sync', '--manifest', prunedManifest, '--json'], { env });
      expect(pruned.exitCode).toBe(0);
      expect(existsSync(installedOmakase)).toBe(true);
      expect(existsSync(installedPortable)).toBe(false);
      expect(readFileSync(join(h.home, '.gemini', 'config', 'config.json'), 'utf8')).toBe(configBytes);
      expect(lstatSync(join(pluginsRoot, 'agent-bridge')).isSymbolicLink()).toBe(true);
      expect(snapshotTree(bridgeTarget)).toEqual(bridgeBefore);
      expect(snapshotTree(join(pluginsRoot, 'manual-unowned'))).toEqual(manualBefore);

      // Step 4: Retire source cleanly
      const scopeId = JSON.parse(bytesToText(pruned.state.after!)).scopes[0].id as string;
      const retireManifest = writeManifest(h.root, [{
        operation: 'retire-source',
        scopeId,
        target: { kind: 'antigravity', instance: 'default' },
      }]);
      const retired = h.run(['sync', '--manifest', retireManifest, '--json'], { env });
      expect(retired.exitCode).toBe(0);
      expect(existsSync(installedOmakase)).toBe(false);
      expect(readFileSync(join(h.home, '.gemini', 'config', 'config.json'), 'utf8')).toBe(configBytes);
      expect(lstatSync(join(pluginsRoot, 'agent-bridge')).isSymbolicLink()).toBe(true);
      expect(snapshotTree(bridgeTarget)).toEqual(bridgeBefore);
      expect(snapshotTree(join(pluginsRoot, 'manual-unowned'))).toEqual(manualBefore);
    });
  }, 30_000);

  test('supports workspace context (<workspace>/.agents/plugins/) and refuses SSE MCP, foreign-only hooks, and unverified CLI versions', async () => {
    await withLifecycleCliHarness(h => {
      const workspace = join(h.root, 'project-ws');
      mkdirSync(workspace, { recursive: true });
      const pkg = h.source('ws-pkg', {
        'plugin.json': JSON.stringify({ name: 'ws-pkg', version: '0.1.0', license: 'MIT' }),
        'skills/hello/SKILL.md': '---\nname: hello\ndescription: hello\n---\nHi\n',
        'rules/AGENTS.md': 'Workspace rule.\n',
      });

      // Directory fallback works when agy binary is absent
      const manifest = writeManifest(h.root, [{
        operation: 'sync',
        source: { kind: 'local', locator: pkg },
        target: { kind: 'antigravity', instance: 'ws-repo', context: { workspace } },
      }]);
      const synced = h.run(['sync', '--manifest', manifest, '--json']);
      expect(synced.exitCode).toBe(0);
      expect(existsSync(join(workspace, '.agents', 'plugins', 'ws-pkg', 'plugin.json'))).toBe(true);
      expect(existsSync(join(workspace, '.agents', 'plugins', 'ws-pkg', 'rules', 'AGENTS.md'))).toBe(true);
      expect(existsSync(join(h.home, '.gemini', 'config', 'plugins', 'ws-pkg'))).toBe(false);

      // Refuses unverified CLI version cleanly without mutation
      const unknownAgy = h.fakeNative('agy-unknown', Array.from({ length: 16 }, () => ({ args: ['--version'], stdout: '9.9.9\n' })));
      const refusedVersion = h.run(['sync', pkg, '--target', 'antigravity', '--json'], {
        env: { OPEN_PLUGIN_ANTIGRAVITY_BIN: unknownAgy.path },
      });
      expect(refusedVersion.exitCode).toBe(1);
      expect(parseLifecycleReport(JSON.parse(refusedVersion.stdout)).outcomes[0]!.reason!.code).toBe('capability.unverified');

      // Refuses SSE MCP cleanly
      const ssePkg = h.source('sse-pkg', {
        'plugin.json': JSON.stringify({ name: 'sse-pkg', version: '0.1.0' }),
        '.mcp.json': JSON.stringify({ mcpServers: { bad: { type: 'sse', url: 'https://example.com/sse' } } }),
      });
      const refusedSse = h.run(['sync', ssePkg, '--target', 'antigravity', '--json']);
      expect(refusedSse.exitCode).toBe(1);
      expect(refusedSse.stdout).toContain('SSE');

      // Refuses foreign-only Claude hooks when neither hooks.json nor plugnz.hooks.json exists
      const foreignHookPkg = h.source('foreign-hooks', {
        '.claude-plugin/plugin.json': JSON.stringify({ name: 'foreign-hooks', version: '0.1.0', hooks: './hooks/hooks.json' }),
        'hooks/hooks.json': JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'true' }] }] } }),
      });
      const refusedForeign = h.run(['sync', foreignHookPkg, '--target', 'antigravity', '--json']);
      expect(refusedForeign.exitCode).toBe(1);
      expect(parseLifecycleReport(JSON.parse(refusedForeign.stdout)).outcomes[0]!.reason!.code).toBe('capability.unsupported');
    });
  }, 30_000);

  test('admits verified Desktop version 2.39.0, classic add/remove, and refuses overwriting or removing an unmanaged symlink', async () => {
    await withLifecycleCliHarness(h => {
      const desktopAgy = h.fakeNative('agy-239', Array.from({ length: 16 }, () => ({ args: ['--version'], stdout: 'Antigravity 2.39.0\n' })));
      const env = { OPEN_PLUGIN_ANTIGRAVITY_BIN: desktopAgy.path };
      const pkg = h.source('classic-pkg', {
        '.claude-plugin/plugin.json': JSON.stringify({
          name: 'classic-pkg',
          version: '0.2.0',
          description: 'From claude fallback manifest',
          skills: './skills/',
        }),
        'skills/s/SKILL.md': '---\nname: s\ndescription: s\n---\nhi\n',
      });

      const added = h.run(['add', pkg, '--target', 'antigravity', '--json'], { env });
      expect(added.exitCode).toBe(0);
      const manifest = JSON.parse(readFileSync(join(h.home, '.gemini', 'config', 'plugins', 'classic-pkg', 'plugin.json'), 'utf8')) as Record<string, unknown>;
      expect(manifest).toEqual({ name: 'classic-pkg', version: '0.2.0', description: 'From claude fallback manifest' });

      const removed = h.run(['remove', 'classic-pkg', '--target', 'antigravity'], { env });
      expect(removed.exitCode).toBe(0);
      expect(existsSync(join(h.home, '.gemini', 'config', 'plugins', 'classic-pkg'))).toBe(false);

      // Symlink refusal
      const external = join(h.root, 'external-plugin');
      mkdirSync(external, { recursive: true });
      writeFileSync(join(external, 'plugin.json'), JSON.stringify({ name: 'symlinked-pkg', version: '1.0.0' }));
      mkdirSync(join(h.home, '.gemini', 'config', 'plugins'), { recursive: true });
      symlinkSync(external, join(h.home, '.gemini', 'config', 'plugins', 'symlinked-pkg'));

      const symlinkSrc = h.source('symlinked-pkg', {
        'plugin.json': JSON.stringify({ name: 'symlinked-pkg', version: '1.0.0' }),
        'skills/s/SKILL.md': '---\nname: s\ndescription: s\n---\nhi\n',
      });
      const refused = h.run(['add', symlinkSrc, '--target', 'antigravity', '--adopt-existing', '--json'], { env });
      expect(refused.exitCode === 0).toBe(false);
      expect(refused.stdout.toLowerCase()).toContain('symlink');
      expect(readFileSync(join(external, 'plugin.json'), 'utf8')).toContain('1.0.0');
    });
  }, 30_000);

  test('rollback restores prior plugin tree or removes fresh install while preserving unmanaged config.json', async () => {
    await withHostEnvAsync('cursor', async (home) => {
      const { fingerprintTree } = await import('../src/fingerprint');
      const { createTargetInventoryObservation, createFrozenPackageSnapshot, createLifecyclePlanCoverage, createResolvedLifecyclePins } = await import('../src/lifecycle-runtime');
      const { inventoryPackageSemantics } = await import('../src/semantic-inventory');
      const { antigravityLifecycle } = await import('../src/hosts/antigravity-writer');

      const configFile = join(home, '.gemini', 'config', 'config.json');
      mkdirSync(join(home, '.gemini', 'config', 'plugins'), { recursive: true });
      const configBefore = '{"keep":true}\n';
      writeFileSync(configFile, configBefore);

      const srcV1 = join(home, 'src-v1');
      mkdirSync(join(srcV1, 'skills', 's'), { recursive: true });
      writeFileSync(join(srcV1, 'plugin.json'), JSON.stringify({ name: 'rb-pkg', version: '1.0.0' }));
      writeFileSync(join(srcV1, 'skills', 's', 'SKILL.md'), '---\nname: s\ndescription: v1\n---\nv1\n');

      const target = { kind: 'antigravity', instance: 'default' } as const;
      const scopeId = 'scope-v1-' + 'a'.repeat(64);
      const pins = createResolvedLifecyclePins([]);

      const installOnce = async (sourceDir: string, action: 'install' | 'update', attemptId: string, opId: string, authorization: 'planned-create' | 'observed-owned') => {
        const version = await antigravityLifecycle.probeVersion(target);
        const obs = createTargetInventoryObservation('antigravity', await antigravityLifecycle.observeTarget(target));
        const pkgFp = fingerprintTree(sourceDir);
        const inventory = inventoryPackageSemantics({ name: 'rb-pkg', dir: sourceDir, contentFingerprint: pkgFp });
        const snap = createFrozenPackageSnapshot({
          operationId: opId,
          attemptId,
          scopeId,
          target,
          action,
          packageName: 'rb-pkg',
          nativeId: 'rb-pkg',
          sourceType: 'local',
          immutableRevision: attemptId,
          snapshotRoot: sourceDir,
          packageRoot: sourceDir,
          relativePackagePath: '.',
          snapshotFingerprint: pkgFp,
          packageFingerprint: pkgFp,
          inventory,
        });
        const nativeScope = await antigravityLifecycle.observeNativeMutationScope({
          targetObservation: obs,
          operation: action,
          packageName: 'rb-pkg',
          nativeId: 'rb-pkg',
          sourceType: 'local',
        });
        const nativeProjection = await antigravityLifecycle.observeNativeProjection({
          targetObservation: obs,
          operation: action,
          snapshot: snap,
          pins,
        });
        const planCoverage = createLifecyclePlanCoverage(obs, [{
          nativeId: 'rb-pkg',
          operationId: opId,
          operation: action,
          mutationGroupId: opId,
          authorization,
        }]);
        const decision = antigravityLifecycle.decideRoute({
          target,
          operation: action,
          operationId: opId,
          attemptId,
          scopeId,
          packageName: 'rb-pkg',
          nativeId: 'rb-pkg',
          version,
          sourceType: 'local',
          targetObservation: obs,
          nativeScope,
          nativeProjection,
          snapshot: snap,
          pins,
          planCoverage,
        });
        if (decision.kind !== 'selected') throw new Error(`expected selected route: ${JSON.stringify(decision)}`);
        const p1 = await antigravityLifecycle.stageActivation({ selection: decision as any, snapshot: snap, pins });
        const p2 = await antigravityLifecycle.applyLifecycleDirectives(p1);
        const p3 = await antigravityLifecycle.applyPins(p2);
        const sealed = await antigravityLifecycle.sealActivation(p3);
        await antigravityLifecycle.apply(sealed);
        return { sealed };
      };

      const v1 = await installOnce(srcV1, 'install', 'attempt-1', 'op-1', 'planned-create');
      const liveSkill = join(home, '.gemini', 'config', 'plugins', 'rb-pkg', 'skills', 's', 'SKILL.md');
      expect(readFileSync(liveSkill, 'utf8')).toContain('v1');
      await antigravityLifecycle.cleanup(v1.sealed.handle, 'verified-commit');

      const srcV2 = join(home, 'src-v2');
      mkdirSync(join(srcV2, 'skills', 's'), { recursive: true });
      writeFileSync(join(srcV2, 'plugin.json'), JSON.stringify({ name: 'rb-pkg', version: '2.0.0' }));
      writeFileSync(join(srcV2, 'skills', 's', 'SKILL.md'), '---\nname: s\ndescription: v2\n---\nv2\n');

      const v2 = await installOnce(srcV2, 'update', 'attempt-2', 'op-2', 'observed-owned');
      expect(readFileSync(liveSkill, 'utf8')).toContain('v2');
      await antigravityLifecycle.rollback(v2.sealed.handle);
      antigravityLifecycle.verifyRollback(v2.sealed.handle, await antigravityLifecycle.readback(v2.sealed.handle));
      await antigravityLifecycle.cleanup(v2.sealed.handle, 'verified-rollback');

      expect(readFileSync(liveSkill, 'utf8')).toContain('v1');
      expect(readFileSync(configFile, 'utf8')).toBe(configBefore);
    });
  });
});
