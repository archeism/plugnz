import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hookIdentityKey } from '../src/native-hook-store';
import { parseLifecycleReport } from '../src/lifecycle-report';
import { pi, piPackagePath, resolvePiBin } from '../src/hosts/pi';
import { isolatedHostEnv, repoRoot, writeFiles } from './util';

let root: string;
let home: string;
let env: Record<string, string | undefined>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'plugnz-pi-packages-'));
  home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('OPEN_PLUGIN_')) delete env[key];
  Object.assign(env, isolatedHostEnv(home), { HOME: home, XDG_CONFIG_HOME: join(home, '.config') });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function fakePi(version = '1.9.0'): string {
  const bin = join(home, `fake-pi-${version}`);
  writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' '${version}'\n`);
  chmodSync(bin, 0o755);
  env['OPEN_PLUGIN_PI_BIN'] = bin;
  return bin;
}

function cli(args: string[], cwd = root, extraEnv: Record<string, string | undefined> = {}) {
  const merged: Record<string, string | undefined> = { ...env, ...extraEnv };
  for (const [key, value] of Object.entries(merged)) {
    if (value === undefined) delete merged[key];
  }
  return spawnSync(process.execPath, [join(repoRoot, 'bin', 'plugnz.mjs'), ...args], {
    cwd,
    env: merged,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

function runJson(args: string[], cwd = root, extraEnv: Record<string, string | undefined> = {}) {
  const result = cli([...args, '--json'], cwd, extraEnv);
  if (result.status !== 0) throw new Error(`CLI failed (${result.status}):\nSTDOUT: ${result.stdout}\nSTDERR: ${result.stderr}`);
  return { result, json: JSON.parse(result.stdout) };
}

describe('Pi 1.9.0 owned package bundles', () => {
  test('installs skills-only package with companion dirs, executable scripts, manual-only policy, object settings preservation, update, doctor, and remove', () => {
    fakePi('1.9.0');
    const piDir = join(home, '.pi', 'agent');
    mkdirSync(piDir, { recursive: true });
    const existingSettings = JSON.stringify({
      theme: 'dark',
      packages: [{ source: 'npm:@example/other', skills: [] }],
    }, null, '\t') + '\n\n';
    writeFileSync(join(piDir, 'settings.json'), existingSettings);

    const src = join(root, 'csuite-plugin');
    writeFiles(src, {
      'plugin.json': JSON.stringify({ name: 'csuite', version: '1.0.0', description: 'House skills' }),
      'skills/route/SKILL.md': '---\nname: route\ndescription: Route work\n---\nRead references/map.md and run scripts/check.sh\n',
      'skills/route/references/map.md': '# Routing map\n',
      'skills/route/scripts/check.sh': '#!/bin/sh\necho ok\n',
      'skills/route/assets/data.json': '{"ok":true}\n',
      'skills/csuite-manual/SKILL.md': '---\nname: csuite-manual\ndescription: Explicit command\ndisable-model-invocation: true\n---\nManual only\n',
      'skills/sidecar/SKILL.md': '---\nname: sidecar\ndescription: Codex sidecar manual\n---\nSidecar body\n',
      'skills/sidecar/agents/openai.yaml': 'policy:\n  allow_implicit_invocation: false\n',
    });
    chmodSync(join(src, 'skills/route/scripts/check.sh'), 0o755);

    const installed = runJson(['install', src, '--target', 'pi']);
    expect(parseLifecycleReport(installed.json).summary.result).toBe('converged');

    const pkgDir = join(piDir, '.plgnz', 'packages', hookIdentityKey('csuite@local'));
    expect(existsSync(pkgDir)).toBe(true);
    expect(existsSync(join(pkgDir, 'extension.mjs'))).toBe(false);
    expect(existsSync(join(pkgDir, 'hook-runtime.mjs'))).toBe(false);

    const pkgJson = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
    expect(pkgJson.pi).toEqual({ skills: ['./skills'] });

    expect(readFileSync(join(pkgDir, 'skills/route/SKILL.md'), 'utf8')).toContain('name: csuite-route');
    expect(readFileSync(join(pkgDir, 'skills/route/references/map.md'), 'utf8')).toBe('# Routing map\n');
    expect(readFileSync(join(pkgDir, 'skills/route/assets/data.json'), 'utf8')).toBe('{"ok":true}\n');
    expect(lstatSync(join(pkgDir, 'skills/route/scripts/check.sh')).mode & 0o111).toBeGreaterThan(0);
    // Already-prefixed skill name is not double-prefixed.
    expect(readFileSync(join(pkgDir, 'skills/csuite-manual/SKILL.md'), 'utf8')).toContain('name: csuite-manual');
    expect(readFileSync(join(pkgDir, 'skills/csuite-manual/SKILL.md'), 'utf8')).toContain('disable-model-invocation: true');
    // Codex sidecar allow_implicit_invocation: false is projected to Pi disable-model-invocation: true.
    const sidecarSkill = readFileSync(join(pkgDir, 'skills/sidecar/SKILL.md'), 'utf8');
    expect(sidecarSkill).toContain('name: csuite-sidecar');
    expect(sidecarSkill).toContain('disable-model-invocation: true');

    // Settings preserves unrelated object package entries.
    const settingsAfterInstall = JSON.parse(readFileSync(join(piDir, 'settings.json'), 'utf8'));
    expect(settingsAfterInstall.packages).toEqual([{ source: 'npm:@example/other', skills: [] }, pkgDir]);

    // Custom formatted settings.json bytes are preserved verbatim on no-op update and content-only update.
    const customSettings = JSON.stringify({
      theme: 'dark',
      packages: [pkgDir, { source: 'npm:@example/other', skills: [] }],
    }, null, '\t') + '\n\n';
    writeFileSync(join(piDir, 'settings.json'), customSettings);
    const noop = runJson(['update', 'csuite', '--target', 'pi']);
    expect(parseLifecycleReport(noop.json).summary.changed).toBe(false);
    expect(readFileSync(join(piDir, 'settings.json'), 'utf8')).toBe(customSettings);

    writeFileSync(join(src, 'skills/route/references/map.md'), '# Updated map\n');
    const updated = runJson(['update', 'csuite', '--target', 'pi']);
    expect(parseLifecycleReport(updated.json).summary.changed).toBe(true);
    expect(readFileSync(join(pkgDir, 'skills/route/references/map.md'), 'utf8')).toBe('# Updated map\n');
    expect(readFileSync(join(piDir, 'settings.json'), 'utf8')).toBe(customSettings);

    // List and doctor succeed cleanly.
    const listed = runJson(['list', '--target', 'pi']);
    expect(listed.json[0].plugins.map((row: { id: string }) => row.id)).toEqual(['csuite@local']);
    const diag = runJson(['doctor', '--target', 'pi']);
    expect(diag.json.some((f: { mark: string; check?: string }) => f.check === 'content' && f.mark === '✓')).toBe(true);

    // Remove cleans package dir and removes only our settings entry.
    runJson(['remove', 'csuite@local', '--target', 'pi']);
    expect(existsSync(pkgDir)).toBe(false);
    expect(JSON.parse(readFileSync(join(piDir, 'settings.json'), 'utf8'))).toEqual({
      theme: 'dark',
      packages: [{ source: 'npm:@example/other', skills: [] }],
    });
  }, 30_000);

  test('installs full product package (skills + MCP + v2 portable hooks + sibling host hooks + node_modules/.bin + package.json) and verifies pi.mcpEntries() + doctor', () => {
    fakePi('1.9.0');
    const piDir = join(home, '.pi', 'agent');
    mkdirSync(piDir, { recursive: true });

    const src = join(root, 'omakase-like');
    writeFiles(src, {
      'plugin.json': JSON.stringify({ name: 'omakase', version: '2.0.0', description: 'Full product bundle' }),
      'package.json': JSON.stringify({ name: 'omakase', version: '2.0.0', type: 'module', dependencies: { 'fake-dep': '1.0.0' } }),
      '.claude-plugin/plugin.json': JSON.stringify({ name: 'omakase', version: '2.0.0', skills: './skills/', hooks: './hooks/claude.json', mcpServers: './.mcp.json' }),
      '.codex-plugin/plugin.json': JSON.stringify({ name: 'omakase', version: '2.0.0', skills: './skills/', hooks: './hooks/codex.json', mcpServers: './.mcp.json' }),
      '.zcode-plugin/plugin.json': JSON.stringify({ name: 'omakase', version: '2.0.0', skills: './skills/', hooks: './hooks/zcode.json' }),
      'hooks/claude.json': JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'true' }] }] } }),
      'hooks/codex.json': JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'true' }] }] } }),
      'hooks/zcode.json': JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'true' }] }] } }),
      'hooks/run.mjs': 'console.log(JSON.stringify({ context: "ok" }));\n',
      'session/state.txt': 'runtime data\n',
      'node_modules/.bin/omakase-mcp-client': '#!/bin/sh\nexit 0\n',
      'bin/extra-helper': '#!/bin/sh\nexit 0\n',
      '.mcp.json': JSON.stringify({
        mcpServers: {
          omakase: {
            command: 'omakase-mcp-client',
            args: ['--session', '${PLUGIN_ROOT}/session/state.txt'],
            env: { ROOT: '${PLUGIN_ROOT}' },
            cwd: '${PLUGIN_ROOT}',
          },
          remote_docs: {
            type: 'streamable-http',
            url: 'https://docs.example.com/mcp',
            headers: { Authorization: 'Bearer ${DOCS_TOKEN}' },
            exposure: 'deferred',
          },
        },
      }),
      'plugnz.hooks.json': JSON.stringify({
        version: 2,
        hooks: {
          'session.start': [{ command: [process.execPath, '${PLUGIN_ROOT}/hooks/run.mjs'], requires: { context: true } }],
          'prompt.submit': [{ command: [process.execPath, '${PLUGIN_ROOT}/hooks/run.mjs'], requires: { context: true, deny: true } }],
          'tool.before': [{ command: [process.execPath, '${PLUGIN_ROOT}/hooks/run.mjs'], requires: { context: true, deny: true } }],
          'tool.after': [{ command: [process.execPath, '${PLUGIN_ROOT}/hooks/run.mjs'], requires: { context: true } }],
          'turn.stop': [{ command: [process.execPath, '${PLUGIN_ROOT}/hooks/run.mjs'], requires: { context: true, continue: true } }],
        },
      }),
      'skills/omakase-codemode/SKILL.md': '---\nname: omakase-codemode\ndescription: Codemode orchestration\n---\nUse omakase.\n',
    });
    chmodSync(join(src, 'node_modules/.bin/omakase-mcp-client'), 0o755);
    chmodSync(join(src, 'bin/extra-helper'), 0o755);

    const installed = runJson(['install', src, '--target', 'pi']);
    expect(parseLifecycleReport(installed.json).summary.result).toBe('converged');

    const pkgDir = join(piDir, '.plgnz', 'packages', hookIdentityKey('omakase@local'));
    const pkgJson = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
    expect(pkgJson.type).toBe('module');
    expect(pkgJson.dependencies).toEqual({ 'fake-dep': '1.0.0' });
    expect(pkgJson.pi).toEqual({ extensions: ['./extension.mjs'], skills: ['./skills'] });
    expect(existsSync(join(pkgDir, 'extension.mjs'))).toBe(true);
    expect(existsSync(join(pkgDir, 'hook-runtime.mjs'))).toBe(true);
    expect(existsSync(join(pkgDir, 'plugnz.hooks.json'))).toBe(false);
    expect(existsSync(join(pkgDir, 'session/state.txt'))).toBe(true);
    expect(lstatSync(join(pkgDir, 'node_modules/.bin/omakase-mcp-client')).mode & 0o111).toBeGreaterThan(0);
    expect(lstatSync(join(pkgDir, 'bin/extra-helper')).mode & 0o111).toBeGreaterThan(0);

    // Doctor passes even though omakase-mcp-client is NOT on PATH (resolved to packaged bin).
    const diag = runJson(['doctor', '--target', 'pi']);
    expect(diag.json.some((f: { mark: string; message: string }) => f.mark === '✓' && f.message.includes("server 'omakase'") && f.message.includes('node_modules/.bin/omakase-mcp-client'))).toBe(true);

    // Direct reader pi.mcpEntries() reports both plugin servers cleanly.
    const prevRoot = process.env['OPEN_PLUGIN_PI_ROOT'];
    process.env['OPEN_PLUGIN_PI_ROOT'] = piDir;
    try {
      const entries = pi.mcpEntries();
      expect(entries.map(e => ({ name: e.name, transport: e.transport, origin: e.origin, pluginId: e.pluginId }))).toEqual([
        { name: 'omakase', transport: 'stdio', origin: 'plugin', pluginId: 'omakase@local' },
        { name: 'remote_docs', transport: 'http', origin: 'plugin', pluginId: 'omakase@local' },
      ]);
      expect(entries[0]!.command).toBe(join(pkgDir, 'node_modules/.bin/omakase-mcp-client'));
      expect(entries[0]!.args).toEqual(['--session', join(pkgDir, 'session/state.txt')]);
    } finally {
      if (prevRoot === undefined) delete process.env['OPEN_PLUGIN_PI_ROOT'];
      else process.env['OPEN_PLUGIN_PI_ROOT'] = prevRoot;
    }

    // Shadowing in user ~/.pi/agent/mcp.json is caught by doctor.
    writeFileSync(join(piDir, 'mcp.json'), JSON.stringify({ mcpServers: { omakase: { command: process.execPath } } }));
    const shadowed = cli(['doctor', '--target', 'pi', '--json']);
    expect(shadowed.status).toBe(1);
    expect(shadowed.stdout).toContain("server 'omakase' is defined both in user config and in plugin 'omakase@local'");
  }, 30_000);

  test('refuses native-only sibling hooks when plugnz.hooks.json is absent and refuses SSE MCP or authored package.json#pi', () => {
    fakePi('1.9.0');
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });

    const nativeOnly = join(root, 'native-only-hooks');
    writeFiles(nativeOnly, {
      'plugin.json': JSON.stringify({ name: 'native-only', version: '1.0.0' }),
      '.codex-plugin/plugin.json': JSON.stringify({ name: 'native-only', version: '1.0.0', skills: './skills/', hooks: './hooks/codex.json' }),
      'hooks/codex.json': JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'true' }] }] } }),
      'skills/demo/SKILL.md': '---\nname: demo\ndescription: demo\n---\nbody\n',
    });
    const refusedHooks = cli(['install', nativeOnly, '--target', 'pi', '--json']);
    expect(refusedHooks.status).toBe(1);
    expect(parseLifecycleReport(JSON.parse(refusedHooks.stdout)).outcomes[0]!.reason!.code).toBe('capability.unsupported');

    const ssePkg = join(root, 'sse-pkg');
    writeFiles(ssePkg, {
      'plugin.json': JSON.stringify({ name: 'sse-pkg', version: '1.0.0' }),
      '.mcp.json': JSON.stringify({ mcpServers: { legacy: { type: 'sse', url: 'https://example.com/sse' } } }),
    });
    const refusedSse = cli(['install', ssePkg, '--target', 'pi', '--json']);
    expect(refusedSse.status).toBe(1);
    expect(refusedSse.stdout).toContain('SSE');

    const authoredPiPkg = join(root, 'authored-pi');
    writeFiles(authoredPiPkg, {
      'plugin.json': JSON.stringify({ name: 'authored-pi', version: '1.0.0' }),
      'package.json': JSON.stringify({ name: 'authored-pi', pi: { extensions: ['./custom.ts'] } }),
      'skills/demo/SKILL.md': '---\nname: demo\ndescription: demo\n---\nbody\n',
    });
    const refusedPkgJson = cli(['install', authoredPiPkg, '--target', 'pi', '--json']);
    expect(refusedPkgJson.status).toBe(1);
    expect(refusedPkgJson.stdout).toContain('authored Pi manifest');
  }, 30_000);

  test('warns and prunes bare Markdown or portable agents in mixed skills/MCP packages on Pi 1.9.0', () => {
    fakePi('1.9.0');
    const piDir = join(home, '.pi', 'agent');
    mkdirSync(piDir, { recursive: true });

    const src = join(root, 'mixed-agents-skills');
    writeFiles(src, {
      'plugin.json': JSON.stringify({ name: 'addy', version: '1.0.0' }),
      'skills/plan/SKILL.md': '---\nname: plan\ndescription: Plan feature\n---\nPlan body\n',
      'agents/reviewer.md': '---\nname: reviewer\ndescription: Review code\n---\nReview body\n',
      '.mcp.json': JSON.stringify({ mcpServers: { tools: { url: 'https://example.com/mcp' } } }),
    });
    const { result, json } = runJson(['install', src, '--target', 'pi']);
    const report = parseLifecycleReport(json);
    expect(report.summary.result).toBe('converged');
    expect(report.outcomes[0]!.ignoredComponents).toEqual(['agents']);
    expect(result.stderr).toContain('WARNING (pi)');
    const pkgDir = join(piDir, '.plgnz', 'packages', hookIdentityKey('addy@local'));
    expect(existsSync(join(pkgDir, 'agents'))).toBe(false);
    expect(existsSync(join(pkgDir, 'skills/plan/SKILL.md'))).toBe(true);
    expect(existsSync(join(pkgDir, 'extension.mjs'))).toBe(true);
  }, 30_000);

  test('migrates legacy extensions hook-packages and legacy standalone skills cleanly on update/remove and detects payload tampering', () => {
    fakePi('1.9.0');
    const piDir = join(home, '.pi', 'agent');
    const src = join(root, 'migrate-hooks');
    writeFiles(src, {
      'plugin.json': JSON.stringify({ name: 'legacy-hook', version: '1.0.0' }),
      'plugnz.hooks.json': JSON.stringify({ version: 1, hooks: { 'session.start': [{ command: [process.execPath, '${PLUGIN_ROOT}/ctx.mjs'] }] } }),
      'ctx.mjs': 'console.log(JSON.stringify({ context: "v2" }));\n',
    });

    // Seed a plugnz 0.0.41 legacy hook-package registered in settings.json "extensions".
    const id = 'legacy-hook@local';
    const legacyDir = join(piDir, '.plgnz', 'hook-packages', hookIdentityKey(id));
    const legacyEntry = join(legacyDir, 'extension.mjs');
    writeFiles(legacyDir, {
      'extension.mjs': 'export default function() {}\n',
      'hook-runtime.mjs': 'export async function runHooks() { return {}; }\n',
      '.plgnz-install.json': JSON.stringify({
        kind: 'portable-hooks', schemaVersion: 1, pluginId: id, source: src, sourceSha: 'local', fingerprint: 'old',
      }) + '\n',
    });
    writeFileSync(join(piDir, 'settings.json'), JSON.stringify({
      theme: 'dark',
      extensions: ['/keep/user-ext.mjs', legacyEntry],
    }, null, 2) + '\n');

    // list sees the legacy hook package before migration.
    expect(runJson(['list', '--target', 'pi']).json[0].plugins.map((r: { id: string }) => r.id)).toEqual([id]);

    // Install migrates it to .plgnz/packages/<hash> + settings.json "packages" and drops old extension entry & dir.
    runJson(['install', src, '--target', 'pi']);
    const newDir = join(piDir, '.plgnz', 'packages', hookIdentityKey(id));
    expect(existsSync(newDir)).toBe(true);
    expect(existsSync(legacyDir)).toBe(false);
    expect(JSON.parse(readFileSync(join(piDir, 'settings.json'), 'utf8'))).toEqual({
      theme: 'dark',
      extensions: ['/keep/user-ext.mjs'],
      packages: [newDir],
    });

    // Payload tampering inside the owned package refuses both update and remove.
    writeFileSync(join(newDir, 'ctx.mjs'), '// tampered by user\n');
    expect(cli(['update', 'legacy-hook', '--target', 'pi', '--json']).status).toBe(1);
    expect(cli(['remove', id, '--target', 'pi', '--json']).status).toBe(1);
    expect(readFileSync(join(newDir, 'ctx.mjs'), 'utf8')).toBe('// tampered by user\n');

    // Legacy standalone skills install migrates cleanly on `update` (when ledger owns it).
    const skillSrc = join(root, 'legacy-skill-src');
    writeFiles(skillSrc, {
      'plugin.json': JSON.stringify({ name: 'old-skill', version: '1.0.0' }),
      'skills/hello/SKILL.md': '---\nname: hello\ndescription: Hello skill\n---\nUpdated body\n',
    });
    const legacySkillDir = join(piDir, 'skills', 'local___old-skill');
    writeFiles(legacySkillDir, {
      '.plgnz-install.json': JSON.stringify({ pluginId: 'old-skill@local', source: skillSrc, fingerprint: 'old' }),
      'skills/hello/SKILL.md': '---\nname: old-skill-hello\ndescription: Old\n---\nOld\n',
    });
    // Record legacy install in state.json so `update` refreshes it.
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      installs: [{ host: 'pi', id: 'old-skill@local', source: skillSrc, sourceSha: 'local', ownership: 'plgnz' }],
    }));
    const migrated = runJson(['update', 'old-skill', '--target', 'pi']);
    expect(parseLifecycleReport(migrated.json).summary.result).toBe('converged');
    expect(existsSync(legacySkillDir)).toBe(false);
    const migratedPkg = join(piDir, '.plgnz', 'packages', hookIdentityKey('old-skill@local'));
    expect(existsSync(join(migratedPkg, 'skills/hello/SKILL.md'))).toBe(true);
    expect(JSON.parse(readFileSync(join(piDir, 'settings.json'), 'utf8')).packages).toContain(migratedPkg);
  }, 30_000);

  test('discovers highest-version T3 Pi binary when PATH lacks pi, while keeping explicit OPEN_PLUGIN_PI_BIN exclusive', () => {
    const t3 = join(home, '.local', 'share', 't3-pi');
    const v11 = join(t3, '1.1.0', 'node_modules', '.bin', 'pi');
    const v19 = join(t3, '1.9.0', 'node_modules', '.bin', 'pi');
    const v20NonExec = join(t3, '2.0.0', 'node_modules', '.bin', 'pi');
    writeFiles(t3, {
      '1.1.0/node_modules/.bin/pi': "#!/bin/sh\nprintf '1.1.0\\n'\n",
      '1.9.0/node_modules/.bin/pi': "#!/bin/sh\nprintf '1.9.0\\n'\n",
      '2.0.0/node_modules/.bin/pi': "#!/bin/sh\nprintf '2.0.0\\n'\n",
      'pre-settings-abc/README': 'ignored non-semver dir\n',
    });
    chmodSync(v11, 0o755);
    chmodSync(v19, 0o755);
    chmodSync(v20NonExec, 0o644);

    // Strip pi from PATH and unset OPEN_PLUGIN_PI_BIN to test T3 fallback.
    const cleanEnv: Record<string, string | undefined> = { PATH: '/usr/bin:/bin', OPEN_PLUGIN_PI_BIN: undefined };

    const detected = cli(['targets', '--json'], root, cleanEnv);
    expect(detected.status).toBe(0);
    expect(JSON.parse(detected.stdout)).toContain('pi');

    const src = join(root, 't3-skill');
    writeFiles(src, {
      'plugin.json': JSON.stringify({ name: 't3-demo', version: '1.0.0' }),
      'skills/demo/SKILL.md': '---\nname: demo\ndescription: Discovered via T3\n---\nBody\n',
    });
    const installed = cli(['install', src, '--target', 'pi', '--json'], root, cleanEnv);
    expect(installed.status).toBe(0);
    expect(parseLifecycleReport(JSON.parse(installed.stdout)).summary.result).toBe('converged');

    // Explicit missing OPEN_PLUGIN_PI_BIN remains exclusive even when T3 binary exists.
    const prevHome = process.env['OPEN_PLUGIN_HOME'];
    const prevBin = process.env['OPEN_PLUGIN_PI_BIN'];
    const prevPath = process.env['PATH'];
    process.env['OPEN_PLUGIN_HOME'] = home;
    process.env['PATH'] = '/usr/bin:/bin';
    try {
      delete process.env['OPEN_PLUGIN_PI_BIN'];
      expect(resolvePiBin()).toBe(v19);
      process.env['OPEN_PLUGIN_PI_BIN'] = join(home, 'nonexistent-pi');
      expect(resolvePiBin()).toBe(null);
    } finally {
      if (prevHome === undefined) delete process.env['OPEN_PLUGIN_HOME']; else process.env['OPEN_PLUGIN_HOME'] = prevHome;
      if (prevBin === undefined) delete process.env['OPEN_PLUGIN_PI_BIN']; else process.env['OPEN_PLUGIN_PI_BIN'] = prevBin;
      if (prevPath === undefined) delete process.env['PATH']; else process.env['PATH'] = prevPath;
    }
    expect(piPackagePath('t3-demo@local')).toContain('/.plgnz/packages/');
  }, 30_000);

  test('installs MCP-only package without hook-runtime.mjs and removes un-migrated legacy hook-packages cleanly', () => {
    fakePi('1.9.0');
    const piDir = join(home, '.pi', 'agent');
    mkdirSync(piDir, { recursive: true });

    const mcpSrc = join(root, 'mcp-only');
    writeFiles(mcpSrc, {
      'plugin.json': JSON.stringify({ name: 'mcp-only', version: '1.0.0' }),
      'bin/my-mcp': '#!/bin/sh\nexit 0\n',
      'mcp.json': JSON.stringify({ mcpServers: { my_mcp: { command: 'my-mcp', args: ['--serve'] } } }),
    });
    chmodSync(join(mcpSrc, 'bin/my-mcp'), 0o755);

    const installed = runJson(['install', mcpSrc, '--target', 'pi']);
    expect(parseLifecycleReport(installed.json).summary.result).toBe('converged');
    const pkgDir = join(piDir, '.plgnz', 'packages', hookIdentityKey('mcp-only@local'));
    expect(existsSync(join(pkgDir, 'extension.mjs'))).toBe(true);
    expect(existsSync(join(pkgDir, 'hook-runtime.mjs'))).toBe(false);
    expect(JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')).pi).toEqual({ extensions: ['./extension.mjs'] });
    expect(runJson(['doctor', '--target', 'pi']).json.some((f: { mark: string; message: string }) =>
      f.mark === '✓' && f.message.includes("server 'my_mcp'") && f.message.includes('bin/my-mcp'))).toBe(true);

    // Direct remove of an un-migrated legacy hook-package cleans up dir and settings.extensions entry.
    const legacyId = 'unmigrated@local';
    const legacyDir = join(piDir, '.plgnz', 'hook-packages', hookIdentityKey(legacyId));
    const legacyEntry = join(legacyDir, 'extension.mjs');
    writeFiles(legacyDir, {
      'extension.mjs': 'export default function() {}\n',
      '.plgnz-install.json': JSON.stringify({
        kind: 'portable-hooks', schemaVersion: 1, pluginId: legacyId, source: join(root, 'gone'), sourceSha: 'local', fingerprint: 'old',
      }) + '\n',
    });
    const currentSettings = JSON.parse(readFileSync(join(piDir, 'settings.json'), 'utf8'));
    writeFileSync(join(piDir, 'settings.json'), JSON.stringify({
      ...currentSettings,
      extensions: ['/keep/user.mjs', legacyEntry],
    }, null, 2) + '\n');
    const state = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'));
    state.installs.push({ host: 'pi', id: legacyId, source: join(root, 'gone'), sourceSha: 'local', ownership: 'plgnz' });
    writeFileSync(join(home, 'state.json'), JSON.stringify(state));

    runJson(['remove', legacyId, '--target', 'pi']);
    expect(existsSync(legacyDir)).toBe(false);
    const afterRemove = JSON.parse(readFileSync(join(piDir, 'settings.json'), 'utf8'));
    expect(afterRemove.extensions).toEqual(['/keep/user.mjs']);
    expect(afterRemove.packages).toEqual([pkgDir]);
  }, 30_000);
});
