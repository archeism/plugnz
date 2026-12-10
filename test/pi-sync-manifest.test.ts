import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hookIdentityKey } from '../src/native-hook-store';
import { parseLifecycleReport } from '../src/lifecycle-report';
import { parseSyncManifest, SYNC_MANIFEST_TARGET_KINDS } from '../src/sync-manifest';
import { withLifecycleCliHarness } from './lifecycle-cli-harness';
import { nativeFixture as zcodeNativeFixture } from './fixtures/historical-plugnz-75d/runtime';

function fakePi(harness: { fakeBinPath(name: string): string }, version = '1.9.0'): string {
  const bin = harness.fakeBinPath(`pi-${version}`);
  writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' '${version}'\n`);
  chmodSync(bin, 0o755);
  return bin;
}

const command = [{ hooks: [{ type: 'command', command: 'true', timeout: 8 }] }];
const omakaseShapedFiles: Record<string, string> = {
  'plugin.json': JSON.stringify({
    $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
    name: 'omakase',
    version: '0.1.104',
    description: 'Omakase multi-harness fixture',
    license: 'Apache-2.0',
    homepage: 'https://example.invalid/omakase',
    repository: 'https://example.invalid/omakase.git',
    keywords: ['omakase', 'mcp'],
  }),
  '.codex-plugin/plugin.json': JSON.stringify({
    name: 'omakase',
    description: 'Omakase multi-harness fixture',
    version: '0.1.104',
    skills: './skills/',
    hooks: './hooks/codex.json',
    mcpServers: './mcp.json',
  }),
  '.claude-plugin/plugin.json': JSON.stringify({
    name: 'omakase',
    description: 'Omakase multi-harness fixture',
    version: '0.1.104',
    skills: './skills/',
    hooks: './hooks/claude.json',
  }),
  '.zcode-plugin/plugin.json': JSON.stringify({
    name: 'omakase',
    description: 'Omakase multi-harness fixture',
    version: '0.1.104',
    skills: './skills/',
    hooks: './hooks/zcode.json',
  }),
  'hooks/codex.json': JSON.stringify({
    hooks: {
      UserPromptSubmit: command,
      PostToolUse: command,
      PreToolUse: [{ matcher: '^mcp__omakase_bound__reply$', hooks: [{ type: 'command', command: 'true', timeout: 8 }] }],
      SessionStart: command,
    },
  }),
  'hooks/claude.json': JSON.stringify({
    hooks: {
      UserPromptSubmit: command,
      PostToolUse: command,
      PreToolUse: [{ matcher: '^mcp__omakase_bound__reply$', hooks: [{ type: 'command', command: 'true', timeout: 8 }] }],
      SessionStart: command,
    },
  }),
  'hooks/zcode.json': JSON.stringify({
    hooks: {
      UserPromptSubmit: command,
      PostToolUse: command,
      PreToolUse: [{ matcher: '^mcp__omakase_bound__reply$', hooks: [{ type: 'command', command: 'true', timeout: 8 }] }],
      SessionStart: command,
    },
  }),
  'hooks/board-session.mjs': 'console.log(JSON.stringify({ context: "board" }));\n',
  'hooks/bound-reply.mjs': 'console.log("{}");\n',
  'plugnz.hooks.json': JSON.stringify({
    version: 2,
    hooks: {
      'session.start': [{ command: ['node', '${PLUGIN_ROOT}/hooks/board-session.mjs', 'portable'], timeoutMs: 8000, requires: { context: true } }],
      'prompt.submit': [{ command: ['node', '${PLUGIN_ROOT}/hooks/board-session.mjs', 'portable'], timeoutMs: 8000, requires: { context: true, deny: true } }],
      'tool.before': [{ tools: ['mcp__omakase_bound__reply'], command: ['node', '${PLUGIN_ROOT}/hooks/bound-reply.mjs', 'portable'], timeoutMs: 8000, requires: { deny: true } }],
      'tool.after': [{ command: ['node', '${PLUGIN_ROOT}/hooks/board-session.mjs', 'portable'], timeoutMs: 8000, requires: { context: true } }],
    },
  }),
  'skills/omakase-codemode/SKILL.md': '---\nname: omakase-codemode\ndescription: Codemode cells\n---\nBody\n',
  'skills/route/SKILL.md': '---\nname: route\ndescription: Route tasks\n---\nBody\n',
  'bin/omakase-mcp-client': '#!/bin/sh\nexit 0\n',
  '.mcp.json': JSON.stringify({ mcpServers: { omakase: { type: 'stdio', command: 'omakase-mcp-client', args: [] } } }),
  'mcp.json': JSON.stringify({ mcpServers: { omakase: { type: 'stdio', command: 'omakase-mcp-client', args: [] } } }),
};

describe('Pi lifecycle SPI (sync --manifest)', () => {
  test('sync manifest parser accepts pi/default and rejects non-default instance or context', () => {
    expect(SYNC_MANIFEST_TARGET_KINDS).toContain('pi');
    const parsed = parseSyncManifest({
      schemaVersion: 1,
      entries: [{
        operation: 'sync',
        source: { kind: 'local', locator: '/sources/omakase' },
        target: { kind: 'pi', instance: 'default' },
        selectors: [{ package: 'omakase', adoptExisting: false }],
      }],
    });
    expect(parsed.entries[0]).toEqual({
      operation: 'sync',
      source: { kind: 'local', locator: '/sources/omakase' },
      target: { kind: 'pi', instance: 'default' },
      selectors: [{ package: 'omakase', adoptExisting: false }],
    });
    expect(() => parseSyncManifest({
      schemaVersion: 1,
      entries: [{
        operation: 'sync',
        source: { kind: 'local', locator: '/sources/omakase' },
        target: { kind: 'pi', instance: 'work' },
      }],
    })).toThrow("pi instance must be 'default'");
    expect(() => parseSyncManifest({
      schemaVersion: 1,
      entries: [{
        operation: 'sync',
        source: { kind: 'local', locator: '/sources/omakase' },
        target: { kind: 'pi', instance: 'default', context: { root: '/tmp/pi' } },
      }],
    })).toThrow('pi does not accept target context');
  });

  test('sync --manifest drives dry-run, install, converged readback, update, list, doctor, omission pruning, and source-free retirement on Pi 1.9.0', async () => {
    await withLifecycleCliHarness(harness => {
      const piBin = fakePi(harness, '1.9.0');
      const env = { OPEN_PLUGIN_PI_BIN: piBin };
      const piStore = harness.storePath('pi');
      harness.writeHome({
        '.pi/agent/settings.json': JSON.stringify({
          theme: 'dark',
          packages: [{ source: 'npm:@example/keep', skills: [] }],
          extensions: ['/keep/user-ext.mjs'],
        }, null, 2) + '\n',
      });

      const market = harness.source('personal-market', {
        '.claude-plugin/marketplace.json': JSON.stringify({
          name: 'personal',
          owner: { name: 'Owner' },
          plugins: [
            { name: 'alpha', source: './plugins/alpha' },
            { name: 'beta', source: './plugins/beta' },
          ],
        }),
        'plugins/alpha/plugin.json': JSON.stringify({ name: 'alpha', version: '1.0.0' }),
        'plugins/alpha/skills/route/SKILL.md': '---\nname: route\ndescription: Alpha route\n---\nAlpha body\n',
        'plugins/beta/plugin.json': JSON.stringify({ name: 'beta', version: '1.0.0' }),
        'plugins/beta/skills/plan/SKILL.md': '---\nname: plan\ndescription: Beta plan\n---\nBeta body\n',
      });

      const manifestPath = join(harness.root, 'pi-manifest.json');
      writeFileSync(manifestPath, JSON.stringify({
        schemaVersion: 1,
        entries: [{
          operation: 'sync',
          source: { kind: 'local', locator: market },
          target: { kind: 'pi', instance: 'default' },
          selectors: [
            { package: 'alpha', adoptExisting: false },
            { package: 'beta', adoptExisting: false },
          ],
        }],
      }));

      // 1. Dry-run plans two installs without mutating store or state.
      const dry = harness.run(['sync', '--manifest', manifestPath, '--dry-run', '--json'], { env });
      expect(dry.exitCode).toBe(0);
      const dryReport = parseLifecycleReport(JSON.parse(dry.stdout));
      expect(dryReport.summary.result).toBe('converged');
      expect(dryReport.summary.mutationStarted).toBe(false);
      expect(dryReport.outcomes.map(o => [o.package, o.action])).toEqual([['alpha', 'install'], ['beta', 'install']]);
      expect(dry.stores.pi.after).toEqual(dry.stores.pi.before);
      expect(dry.state.after).toBeUndefined();

      // 2. Real sync installs both packages and preserves unrelated settings entries.
      const installed = harness.run(['sync', '--manifest', manifestPath, '--json'], { env });
      expect(installed.exitCode).toBe(0);
      const installedReport = parseLifecycleReport(JSON.parse(installed.stdout));
      expect(installedReport.summary.result).toBe('converged');
      expect(installedReport.summary.changed).toBe(true);
      expect(installedReport.outcomes.map(o => [o.package, o.action, o.result])).toEqual([
        ['alpha', 'install', 'succeeded'],
        ['beta', 'install', 'succeeded'],
      ]);
      const alphaDir = join(piStore, '.plgnz', 'packages', hookIdentityKey('alpha@personal'));
      const betaDir = join(piStore, '.plgnz', 'packages', hookIdentityKey('beta@personal'));
      expect(existsSync(alphaDir)).toBe(true);
      expect(existsSync(betaDir)).toBe(true);

      // 3. list --target pi --json returns exact shape expected by personal/src/cli/plgnz.ts.
      const listed = harness.run(['list', '--target', 'pi', '--json'], { env });
      expect(listed.exitCode).toBe(0);
      const listRows = JSON.parse(listed.stdout) as Array<{ host: string; plugins: Array<{ id: string; enabled?: boolean; path?: string }> }>;
      expect(listRows).toHaveLength(1);
      expect(listRows[0]!.host).toBe('pi');
      expect(listRows[0]!.plugins.map(p => ({ id: p.id, enabled: p.enabled, path: p.path })).sort((a, b) => a.id.localeCompare(b.id))).toEqual([
        { id: 'alpha@personal', enabled: true, path: alphaDir },
        { id: 'beta@personal', enabled: true, path: betaDir },
      ]);

      // 4. doctor --target pi --json reports healthy content proofs.
      const diag = harness.run(['doctor', '--target', 'pi', '--json'], { env });
      expect(diag.exitCode).toBe(0);
      const findings = JSON.parse(diag.stdout) as Array<{ host: string; mark: string; check?: string; pluginId?: string }>;
      expect(findings.filter(f => f.check === 'content' && f.mark === '✓').map(f => f.pluginId).sort()).toEqual([
        'alpha@personal',
        'beta@personal',
      ]);

      // 5. Converged dry-run readback reports unchanged (personal deploy readback pattern).
      const readback = harness.run(['sync', '--manifest', manifestPath, '--dry-run', '--json'], { env });
      expect(readback.exitCode).toBe(0);
      const readbackReport = parseLifecycleReport(JSON.parse(readback.stdout));
      expect(readbackReport.summary.result).toBe('converged');
      expect(readbackReport.summary.changed).toBe(false);
      expect(readbackReport.outcomes.map(o => [o.package, o.action])).toEqual([['alpha', 'unchanged'], ['beta', 'unchanged']]);

      // 6. Content update re-materializes alpha while leaving beta unchanged and settings bytes exact.
      const customSettings = JSON.stringify({
        theme: 'dark',
        packages: [betaDir, { source: 'npm:@example/keep', skills: [] }, alphaDir],
        extensions: ['/keep/user-ext.mjs'],
      }, null, '\t') + '\n\n';
      writeFileSync(join(piStore, 'settings.json'), customSettings);
      writeFileSync(join(market, 'plugins/alpha/skills/route/SKILL.md'), '---\nname: route\ndescription: Alpha route\n---\nUpdated alpha\n');
      const updated = harness.run(['sync', '--manifest', manifestPath, '--json'], { env });
      expect(updated.exitCode).toBe(0);
      const updatedReport = parseLifecycleReport(JSON.parse(updated.stdout));
      expect(updatedReport.outcomes.map(o => [o.package, o.action])).toEqual([['alpha', 'update'], ['beta', 'unchanged']]);
      expect(readFileSync(join(alphaDir, 'skills/route/SKILL.md'), 'utf8')).toContain('Updated alpha');
      expect(readFileSync(join(piStore, 'settings.json'), 'utf8')).toBe(customSettings);

      // 7. Omission pruning retires beta when dropped from manifest selectors.
      writeFileSync(manifestPath, JSON.stringify({
        schemaVersion: 1,
        entries: [{
          operation: 'sync',
          source: { kind: 'local', locator: market },
          target: { kind: 'pi', instance: 'default' },
          selectors: [{ package: 'alpha', adoptExisting: false }],
        }],
      }));
      const pruned = harness.run(['sync', '--manifest', manifestPath, '--json'], { env });
      expect(pruned.exitCode).toBe(0);
      const prunedReport = parseLifecycleReport(JSON.parse(pruned.stdout));
      expect(prunedReport.outcomes.map(o => [o.package, o.action, o.result])).toEqual([
        ['alpha', 'unchanged', 'succeeded'],
        ['beta', 'retire-orphan', 'succeeded'],
      ]);
      expect(existsSync(alphaDir)).toBe(true);
      expect(existsSync(betaDir)).toBe(false);
      expect(JSON.parse(readFileSync(join(piStore, 'settings.json'), 'utf8'))).toEqual({
        theme: 'dark',
        packages: [{ source: 'npm:@example/keep', skills: [] }, alphaDir],
        extensions: ['/keep/user-ext.mjs'],
      });

      // 8. Source-free retire-source via sync --manifest cleans up alpha even after source is deleted.
      const scopeId = installedReport.outcomes[0]!.scope.id;
      rmSync(market, { recursive: true, force: true });
      writeFileSync(manifestPath, JSON.stringify({
        schemaVersion: 1,
        entries: [{
          operation: 'retire-source',
          scopeId,
          target: { kind: 'pi', instance: 'default' },
        }],
      }));
      const retired = harness.run(['sync', '--manifest', manifestPath, '--json'], { env });
      expect(retired.exitCode).toBe(0);
      const retiredReport = parseLifecycleReport(JSON.parse(retired.stdout));
      expect(retiredReport.outcomes.map(o => [o.package, o.action, o.result])).toEqual([['alpha', 'retire-orphan', 'succeeded']]);
      expect(existsSync(alphaDir)).toBe(false);
      expect(JSON.parse(readFileSync(join(piStore, 'settings.json'), 'utf8'))).toEqual({
        theme: 'dark',
        packages: [{ source: 'npm:@example/keep', skills: [] }],
        extensions: ['/keep/user-ext.mjs'],
      });
    });
  }, 30_000);

  test('one sync --manifest batch converges an omakase@0.1.104-shaped multi-harness bundle across pi, codex, and claude-code (and ZCode native-hook multi-harness bundle)', async () => {
    await withLifecycleCliHarness(harness => {
      const piBin = fakePi(harness, '1.9.0');
      harness.fakeNative('codex', Array.from({ length: 30 }, () => ({ args: ['--version'], stdout: 'codex-cli 0.166.0\n' })));
      harness.fakeNative('claude', Array.from({ length: 30 }, () => ({ args: ['--version'], stdout: '2.1.246 (Claude Code)\n' })));
      const zcodeBin = zcodeNativeFixture(harness.home);

      const omakaseSource = harness.source('omakase-multi', omakaseShapedFiles);
      chmodSync(join(omakaseSource, 'bin/omakase-mcp-client'), 0o755);

      const zcodeMultiSource = harness.source('zcode-multi', {
        'plugin.json': JSON.stringify({ name: 'omakase-hooks', version: '0.1.104', description: 'ZCode multi-harness' }),
        '.zcode-plugin/plugin.json': JSON.stringify({ name: 'omakase-hooks', version: '0.1.104', hooks: './hooks/hooks.json' }),
        '.codex-plugin/plugin.json': JSON.stringify({ name: 'omakase-hooks', version: '0.1.104', hooks: './hooks/codex.json' }),
        '.claude-plugin/plugin.json': JSON.stringify({ name: 'omakase-hooks', version: '0.1.104', hooks: './hooks/claude.json' }),
        'hooks/hooks.json': JSON.stringify({ hooks: { UserPromptSubmit: command, PostToolUse: command, Stop: command } }),
        'hooks/codex.json': JSON.stringify({ hooks: { UserPromptSubmit: command } }),
        'hooks/claude.json': JSON.stringify({ hooks: { SessionStart: command } }),
        'hooks/board-session.mjs': 'console.log("{}");\n',
        'plugnz.hooks.json': omakaseShapedFiles['plugnz.hooks.json']!,
      });

      const manifestPath = join(harness.root, 'multi-harness-manifest.json');
      writeFileSync(manifestPath, JSON.stringify({
        schemaVersion: 1,
        entries: [
          { operation: 'sync', source: { kind: 'local', locator: omakaseSource }, target: { kind: 'pi', instance: 'default' }, selectors: [{ package: 'omakase', adoptExisting: false }] },
          { operation: 'sync', source: { kind: 'local', locator: omakaseSource }, target: { kind: 'codex', instance: 'default' }, selectors: [{ package: 'omakase', adoptExisting: false }] },
          { operation: 'sync', source: { kind: 'local', locator: omakaseSource }, target: { kind: 'claude-code', instance: 'default' }, selectors: [{ package: 'omakase', adoptExisting: false }] },
          { operation: 'sync', source: { kind: 'local', locator: zcodeMultiSource }, target: { kind: 'zcode-cli', instance: 'default' }, selectors: [{ package: 'omakase-hooks', adoptExisting: false }] },
        ],
      }));

      const env = { OPEN_PLUGIN_PI_BIN: piBin, OPEN_PLUGIN_ZCODE_CLI_BIN: zcodeBin };
      const applied = harness.run(['sync', '--manifest', manifestPath, '--json'], { env });
      expect(applied.exitCode).toBe(0);
      const report = parseLifecycleReport(JSON.parse(applied.stdout));
      expect(report.summary.result).toBe('converged');
      expect(report.outcomes.map(o => [o.scope.target.kind, o.action, o.result])).toEqual([
        ['pi', 'install', 'succeeded'],
        ['codex', 'install', 'succeeded'],
        ['claude-code', 'install', 'succeeded'],
        ['zcode-cli', 'install', 'succeeded'],
      ]);

      // Pi got compiled extension.mjs + hook-runtime.mjs + skills + MCP registration.
      const piPkg = join(harness.storePath('pi'), '.plgnz', 'packages', hookIdentityKey('omakase@local'));
      expect(existsSync(join(piPkg, 'extension.mjs'))).toBe(true);
      expect(existsSync(join(piPkg, 'hook-runtime.mjs'))).toBe(true);
      expect(existsSync(join(piPkg, 'plugnz.hooks.json'))).toBe(false);
      expect(readFileSync(join(piPkg, 'skills/route/SKILL.md'), 'utf8')).toContain('name: omakase-route');

      // Codex and Claude preserved their native hook manifests untouched.
      const codexCache = join(harness.storePath('codex'), 'plugins/cache/local/omakase/0.1.104');
      expect(JSON.parse(readFileSync(join(codexCache, '.codex-plugin/plugin.json'), 'utf8')).hooks).toBe('./hooks/codex.json');
      expect(existsSync(join(codexCache, 'hooks/plugnz-codex.mjs'))).toBe(false);
      const claudeCache = join(harness.storePath('claude-code'), 'plugins/cache/local/omakase/0.1.104');
      expect(JSON.parse(readFileSync(join(claudeCache, '.claude-plugin/plugin.json'), 'utf8')).hooks).toBe('./hooks/claude.json');
      expect(existsSync(join(claudeCache, 'hooks/plugnz-claude-code.mjs'))).toBe(false);

      // ZCode preserved native hooks/hooks.json untouched.
      const zcodeRegistry = JSON.parse(readFileSync(join(harness.storePath('zcode-cli'), 'plugins/installed_plugins.json'), 'utf8'));
      const zcodeInstall = zcodeRegistry.plugins[0].installPath as string;
      expect(existsSync(join(zcodeInstall, 'hooks/hooks.json'))).toBe(true);
      expect(existsSync(join(zcodeInstall, 'hooks/plugnz-zcode-cli.mjs'))).toBe(false);

      // Converged dry-run readback reports unchanged for all four targets.
      const readback = harness.run(['sync', '--manifest', manifestPath, '--dry-run', '--json'], { env });
      expect(readback.exitCode).toBe(0);
      const readbackReport = parseLifecycleReport(JSON.parse(readback.stdout));
      expect(readbackReport.summary.changed).toBe(false);
      expect(readbackReport.outcomes.map(o => [o.scope.target.kind, o.action])).toEqual([
        ['pi', 'unchanged'],
        ['codex', 'unchanged'],
        ['claude-code', 'unchanged'],
        ['zcode-cli', 'unchanged'],
      ]);
    });
  }, 30_000);
});
