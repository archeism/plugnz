import { test, expect, describe } from 'bun:test';
import { join } from 'node:path';
import { chmodSync, existsSync, readFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { writeFiles, materialize, materializeInto, withHostEnvAsync, initGitRepo, repoRoot, writeLedger, isolatedHostEnv } from './util';
import { main } from '../src/cli';
import { readState } from '../src/state';
import { claudeCode } from '../src/hosts/claude-code';
import { codex } from '../src/hosts/codex';
import { kimi } from '../src/hosts/kimi';
import { cursor } from '../src/hosts/cursor';
import { omp } from '../src/hosts/omp';
import { writers } from '../src/hosts/writers';
import type { HostWriter } from '../src/host';
import { CompatibilityError } from '../src/compatibility';
import { kimiNativeEnv, withKimiNative } from './kimi-fixture';
import { LifecycleReportValidationError, parseLifecycleReport } from '../src/lifecycle-report';
import { hermesRuntimeFixture } from './hermes-runtime-fixture';
import { snapshotTree } from './lifecycle-cli-harness';

const plannedNativeId: HostWriter['plannedNativeId'] = (plugin) => plugin.name;

function versionShim(home: string, name: string, stdout: string): string {
  const path = join(home, name);
  writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' ${JSON.stringify(stdout)}\n`);
  chmodSync(path, 0o755);
  return path;
}

const pluginsMap = {
  'plugin.json': JSON.stringify({ name: "new-plugin", mcpServers: { demo: { command: "demo" } } }, null, 2),
  'mcp.json': JSON.stringify({ mcpServers: { demo: { command: "demo" } } }, null, 2)
};

const hermesPluginsMap = {
  'plugin.json': JSON.stringify({ $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'new-plugin', version: '1.0.0' }, null, 2),
  'mcp.json': JSON.stringify({ $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json', mcpServers: { demo: { type: 'stdio', command: 'demo' } } }, null, 2),
};

describe('add', () => {
  test('reports a target detection exception as a preflight defect', async () => {
    await withHostEnvAsync('codex', async (home) => {
      const sourceDir = join(home, 'detect-exception-source');
      initGitRepo(sourceDir, pluginsMap);
      const originalWriters = [...writers];
      const exploding: HostWriter = {
        id: 'codex',
        gui: false, plannedNativeId,
        detect: () => {
          throw new Proxy(Object.create(null), {
            getPrototypeOf: () => { throw new Error('prototype trap'); },
            get: () => { throw new Error('property trap'); },
          });
        },
        stores: () => [],
        listInstalled: () => [],
        mcpEntries: () => [],
        add: async () => {},
        remove: async () => {},
        pin: async () => ({ changes: [], refusals: [] }),
      };
      const output: string[] = [];
      const originalLog = console.log;
      writers.splice(0, writers.length, exploding);
      console.log = (value: string) => output.push(value);
      try {
        expect(await main(['add', sourceDir, '--target', 'codex', '--json'])).toBe(1);
      } finally {
        writers.splice(0, writers.length, ...originalWriters);
        console.log = originalLog;
      }
      const report = parseLifecycleReport(JSON.parse(output.join('')));
      expect(report.outcomes).toEqual([]);
      expect(report.summary).toEqual({
        result: 'incomplete',
        terminalPhase: 'preflight',
        mutationStarted: false,
        changed: false,
        failureCategory: 'internal',
        reason: {
          category: 'internal',
          code: 'internal.defect',
          diagnostic: 'unknown thrown value',
          capabilityId: null,
          evidenceId: null,
        },
        recoveryId: null,
        readbackId: null,
      });
    });
  });

  test('captures canonical and legacy native identity exactly once before dry or applied add', async () => {
    for (const dryRun of [true, false]) {
      for (const failingHook of ['planned', 'legacy'] as const) {
        for (const throwOn of [1, 2, 3]) {
          await withHostEnvAsync('codex', async (home) => {
            const sourceDir = join(home, `identity-${failingHook}-${throwOn}-${String(dryRun)}`);
            initGitRepo(sourceDir, pluginsMap);
            let plannedCalls = 0;
            let legacyCalls = 0;
            let addCalls = 0;
            const writer: HostWriter = {
              id: 'codex',
              gui: false,
              plannedNativeId: (plugin) => {
                plannedCalls += 1;
                if (failingHook === 'planned' && plannedCalls === throwOn) throw new Error(`planned identity failure ${throwOn}`);
                return plugin.name;
              },
              legacyNativeIds: () => {
                legacyCalls += 1;
                if (failingHook === 'legacy' && legacyCalls === throwOn) throw new Error(`legacy identity failure ${throwOn}`);
                return [];
              },
              detect: () => true,
              stores: () => [],
              listInstalled: () => [{ id: 'new-plugin', name: 'new-plugin', enabled: true, path: sourceDir }],
              mcpEntries: () => [],
              add: async () => { addCalls += 1; },
              remove: async () => {},
              pin: async () => ({ changes: [], refusals: [] }),
            };
            const originalWriters = [...writers];
            const output: string[] = [];
            const originalLog = console.log;
            writers.splice(0, writers.length, writer);
            console.log = (value: string) => output.push(value);
            let code: number;
            try {
              code = await main(['add', sourceDir, '--target', 'codex', ...(dryRun ? ['--dry-run'] : []), '--json']);
            } finally {
              writers.splice(0, writers.length, ...originalWriters);
              console.log = originalLog;
            }
            const report = parseLifecycleReport(JSON.parse(output.join('')));
            const failsOnOnlyAllowedCall = throwOn === 1;

            expect({
              code,
              plannedCalls,
              legacyCalls,
              addCalls,
              planLength: report.plan.length,
              outcomeLength: report.outcomes.length,
              nativeId: report.plan[0]?.nativeId,
              action: report.plan[0]?.action,
              route: report.plan[0]?.route,
              result: report.outcomes[0]?.result,
              reasonCode: report.outcomes[0]?.reason?.code,
              terminalPhase: report.summary.terminalPhase,
              mutationStarted: report.summary.mutationStarted,
              stateLength: readState().length,
            }).toEqual({
              code: failsOnOnlyAllowedCall ? 1 : 0,
              plannedCalls: 1,
              legacyCalls: 1,
              addCalls: failsOnOnlyAllowedCall ? 0 : 1,
              planLength: 1,
              outcomeLength: 1,
              nativeId: failsOnOnlyAllowedCall && failingHook === 'planned' ? null : 'new-plugin',
              action: failsOnOnlyAllowedCall ? 'not-attempted' : 'install',
              route: failsOnOnlyAllowedCall ? 'none' : 'managed',
              result: failsOnOnlyAllowedCall ? 'failed' : 'succeeded',
              reasonCode: failsOnOnlyAllowedCall ? 'internal.defect' : undefined,
              terminalPhase: failsOnOnlyAllowedCall ? 'preflight' : 'complete',
              mutationStarted: failsOnOnlyAllowedCall ? false : !dryRun,
              stateLength: failsOnOnlyAllowedCall || dryRun ? 0 : 1,
            });
          });
        }
      }
    }
  });

  test('claude-code > refuses a local add when the CLI version is not detected', async () => {
    await withHostEnvAsync('claude-code', async () => {
      const sourceDir = mkdtempSync(join(tmpdir(), 'open-plugin-source-'));
      initGitRepo(sourceDir, pluginsMap);
      const before = claudeCode.listInstalled().map((plugin) => plugin.id);
      const output: string[] = [];
      const originalLog = console.log;
      console.log = (value: string) => output.push(value);
      try {
        expect(await main(['add', sourceDir, '--target', 'claude-code'])).toBe(1);
      } finally { console.log = originalLog; }
      expect(output.join('\n')).toContain("target 'claude-code' has no verified native install profile for version 'unknown/unparseable' and local Sources");
      expect(claudeCode.listInstalled().map((plugin) => plugin.id)).toEqual(before);
      expect(readState().some((record) => record.host === 'claude-code')).toBe(false);
    });
  });

  test('claude-code > copies a local plugin when the CLI version is detected', async () => {
    await withHostEnvAsync('claude-code', async (home) => {
      const saved = process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'];
      process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'] = versionShim(home, 'claude', '2.1.295 (Claude Code)');
      try {
        const sourceDir = mkdtempSync(join(tmpdir(), 'open-plugin-source-'));
        initGitRepo(sourceDir, pluginsMap);
        expect(await main(['add', sourceDir, '--target', 'claude-code'])).toBe(0);
        const plugin = claudeCode.listInstalled().find((row) => row.name === 'new-plugin');
        expect(plugin !== undefined).toBe(true);
        expect(plugin?.path !== undefined && existsSync(plugin.path)).toBe(true);
        expect(readState().some((record) => record.host === 'claude-code')).toBe(true);
      } finally {
        if (saved === undefined) delete process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'];
        else process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'] = saved;
      }
    });
  });

  test('codex > refuses a local add when the CLI version is not detected', async () => {
    await withHostEnvAsync('codex', async () => {
      const sourceDir = mkdtempSync(join(tmpdir(), 'open-plugin-source-'));
      initGitRepo(sourceDir, pluginsMap);
      const before = codex.listInstalled().map((plugin) => plugin.id);
      const output: string[] = [];
      const originalLog = console.log;
      console.log = (value: string) => output.push(value);
      try {
        expect(await main(['add', sourceDir, '--target', 'codex'])).toBe(1);
      } finally { console.log = originalLog; }
      expect(output.join('\n')).toContain("target 'codex' has no verified native install profile for version 'unknown/unparseable' and local Sources");
      expect(codex.listInstalled().map((plugin) => plugin.id)).toEqual(before);
      expect(readState().some((record) => record.host === 'codex')).toBe(false);
    });
  });

  test('kimi > writes registry and copies files', async () => {
    await withHostEnvAsync('kimi', async (home) => {
      await withKimiNative(home, async () => {
      const sourceDir = mkdtempSync(join(tmpdir(), 'open-plugin-source-'));
      initGitRepo(sourceDir, pluginsMap);
      
      const code = await main(['add', sourceDir, '--target', 'kimi']);
      expect(code).toBe(0);

      const installed = kimi.listInstalled();
      expect(installed.find(p => p.name === 'new-plugin') !== undefined).toBe(true);

      const state = readState();
      expect(state.find(r => r.id === 'new-plugin' && r.host === 'kimi') !== undefined).toBe(true);
      });
    });
  });

  test('kimi > explicit current binary installs before its selected native root exists', async () => {
    const home = mkdtempSync(join(tmpdir(), 'open-plugin-kimi-empty-root-'));
    const sourceDir = mkdtempSync(join(tmpdir(), 'open-plugin-source-'));
    const root = join(home, '.kimi-code');
    const saved = Object.fromEntries(['OPEN_PLUGIN_HOME', 'OPEN_PLUGIN_KIMI_ROOT', 'OPEN_PLUGIN_KIMI_BIN'].map(key => [key, process.env[key]]));
    process.env.OPEN_PLUGIN_HOME = home;
    process.env.OPEN_PLUGIN_KIMI_ROOT = root;
    try {
      process.env.OPEN_PLUGIN_KIMI_BIN = join(home, 'missing-kimi');
      expect(kimi.detect()).toBe(false);
      const nonExecutable = join(home, 'non-executable-kimi'); writeFileSync(nonExecutable, '#!/bin/sh\necho 2.0.1\n');
      process.env.OPEN_PLUGIN_KIMI_BIN = nonExecutable;
      expect(kimi.detect()).toBe(false);
      const legacy = join(home, 'legacy-kimi'); writeFileSync(legacy, '#!/bin/sh\necho 0.16.0\n'); chmodSync(legacy, 0o755);
      process.env.OPEN_PLUGIN_KIMI_BIN = legacy;
      expect(kimi.detect()).toBe(false);
      process.env.OPEN_PLUGIN_KIMI_BIN = kimiNativeEnv(home).OPEN_PLUGIN_KIMI_BIN;
      expect(existsSync(root)).toBe(false);
      expect(kimi.detect()).toBe(true);
      initGitRepo(sourceDir, pluginsMap);
      expect(await main(['add', sourceDir, '--target', 'kimi'])).toBe(0);
      expect(kimi.listInstalled().some(plugin => plugin.name === 'new-plugin')).toBe(true);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      rmSync(home, { recursive: true, force: true });
      rmSync(sourceDir, { recursive: true, force: true });
    }
  });

  test('cursor > refuses a directory add when the plugin uses unverified mcp', async () => {
    await withHostEnvAsync('cursor', async () => {
      const sourceDir = mkdtempSync(join(tmpdir(), 'open-plugin-source-'));
      initGitRepo(sourceDir, pluginsMap);
      const before = cursor.listInstalled().map((plugin) => plugin.id);
      const output: string[] = [];
      const originalLog = console.log;
      console.log = (value: string) => output.push(value);
      try {
        expect(await main(['add', sourceDir, '--target', 'cursor'])).toBe(1);
      } finally { console.log = originalLog; }
      expect(output.join('\n')).toContain("target 'cursor' directory managed install is unverified for mcp");
      expect(cursor.listInstalled().map((plugin) => plugin.id)).toEqual(before);
      expect(readState().some((record) => record.host === 'cursor' && record.id === 'new-plugin')).toBe(false);
    });
  });

  test('cursor > copies a local plugin when the managed CLI admits mcp', async () => {
    await withHostEnvAsync('cursor', async (home) => {
      const saved = process.env['OPEN_PLUGIN_CURSOR_BIN'];
      process.env['OPEN_PLUGIN_CURSOR_BIN'] = versionShim(home, 'cursor', '2.4.0');
      try {
        const sourceDir = mkdtempSync(join(tmpdir(), 'open-plugin-source-'));
        initGitRepo(sourceDir, pluginsMap);
        expect(await main(['add', sourceDir, '--target', 'cursor'])).toBe(0);
        expect(cursor.listInstalled().some((row) => row.name === 'new-plugin')).toBe(true);
        expect(readState().some((record) => record.host === 'cursor')).toBe(true);
      } finally {
        if (saved === undefined) delete process.env['OPEN_PLUGIN_CURSOR_BIN'];
        else process.env['OPEN_PLUGIN_CURSOR_BIN'] = saved;
      }
    });
  });

  test('cursor > marketplace collection survives ordinary add, list, doctor, repair, update failures, and removal', async () => {
    await withHostEnvAsync('cursor', async (home) => {
      rmSync(join(home, '.cursor', 'plugins', 'local', 'demo-plugin'), { recursive: true, force: true });
      const sourceDir = mkdtempSync(join(tmpdir(), 'open-plugin-cursor-marketplace-'));
      initGitRepo(sourceDir, {
        '.claude-plugin/marketplace.json': JSON.stringify({ name: 'personal', plugins: [{ name: 'personal', source: './plugins/personal' }] }),
        'plugins/personal/plugin.json': JSON.stringify({ name: 'personal', version: '0.2.0' }),
        'plugins/personal/skills/skill/SKILL.md': '# Personal\n',
      });

      expect(await main(['add', sourceDir, '--target', 'cursor', '--plugin', 'personal', '--adopt-existing', '--legacy-json'])).toBe(0);
      expect(cursor.listInstalled().some((plugin) => plugin.id === 'personal' && plugin.name === 'personal' && plugin.marketplace === 'personal')).toBe(true);

      const output: string[] = [];
      const originalLog = console.log;
      console.log = (value: string) => output.push(value);
      try {
        expect(await main(['list', '--target', 'cursor', '--json'])).toBe(0);
        const listed = JSON.parse(output.join('')) as Array<{ host: string; plugins: Array<{ id: string; marketplace?: string }> }>;
        expect(listed).toHaveLength(1);
        expect(listed[0]?.host).toBe('cursor');
        expect(listed[0]?.plugins.some((plugin) => plugin.id === 'personal' && plugin.marketplace === 'personal')).toBe(true);

        output.length = 0;
        expect(await main(['doctor', '--target', 'cursor', '--json'])).toBe(0);
        const findings = JSON.parse(output.join('')) as Array<{ host: string; mark: string }>;
        expect(findings.some((finding) => finding.host === 'cursor' && finding.mark === '✗')).toBe(false);

        const original = readState().find((record) => record.host === 'cursor' && record.id === 'personal');
        expect(original === undefined).toBe(false);
        const target = join(home, '.cursor', 'plugins', 'local', 'personal');
        output.length = 0;
        expect(await main(['add', sourceDir, '--target', 'cursor', '--plugin', 'personal', '--adopt-existing', '--legacy-json'])).toBe(0);
        const outcomes = JSON.parse(output.join('')) as Array<{ status: string; nativeId: string }>;
        const nativeId = cursor.listInstalled().find((plugin) => plugin.name === 'personal')?.id;
        expect(nativeId).toBe('personal');
        expect(outcomes.some((outcome) => outcome.status === 'unchanged' && outcome.nativeId === nativeId)).toBe(true);

        // Ordinary owned same-version repair is distinct from legacy adoption.
        writeFileSync(join(target, 'skills', 'skill', 'SKILL.md'), '# tampered installed bytes\n');
        output.length = 0;
        expect(await main(['add', sourceDir, '--target', 'cursor', '--plugin', 'personal', '--legacy-json'])).toBe(0);
        expect(readFileSync(join(target, 'skills', 'skill', 'SKILL.md'), 'utf8')).toBe('# Personal\n');
        expect((JSON.parse(readFileSync(join(target, '.cursor-plugin', 'plugin.json'), 'utf8')) as { version: string }).version).toBe('0.2.0');

        writeFileSync(join(sourceDir, 'plugins', 'personal', 'skills', 'skill', 'SKILL.md'), '# Personal v2\n');
        output.length = 0;
        expect(await main(['update', 'personal', '--target', 'cursor', '--legacy-json'])).toBe(0);
        expect(readFileSync(join(target, 'skills', 'skill', 'SKILL.md'), 'utf8')).toBe('# Personal v2\n');

        mkdirSync(join(sourceDir, 'plugins', 'personal', '.claude', 'commands'), { recursive: true });
        writeFileSync(join(sourceDir, 'plugins', 'personal', '.claude', 'commands', 'unverified.md'), '# command\n');
        output.length = 0;
        expect(await main(['update', 'personal', '--target', 'cursor', '--legacy-json'])).toBe(1);
        expect(readFileSync(join(target, 'skills', 'skill', 'SKILL.md'), 'utf8')).toBe('# Personal v2\n');
        expect(readState().some((record) => record.host === 'cursor' && record.id === 'personal' && record.pending === 'install')).toBe(true);

        rmSync(join(sourceDir, 'plugins', 'personal', '.claude'), { recursive: true, force: true });
        output.length = 0;
        expect(await main(['update', 'personal', '--target', 'cursor', '--legacy-json'])).toBe(0);
        expect(readState().find((record) => record.host === 'cursor' && record.id === 'personal')?.pending).toBeUndefined();

        output.length = 0;
        expect(await main(['remove', nativeId!, '--target', 'cursor', '--legacy-json'])).toBe(0);
        expect(existsSync(target)).toBe(false);
        expect(readState().find((record) => record.host === 'cursor' && record.id === 'personal')).toBeUndefined();
      } finally {
        console.log = originalLog;
      }
    });
  });

  test('cursor > qualified legacy pending adoption fails loudly without native, cache, or ledger writes', async () => {
    await withHostEnvAsync('cursor', async (home) => {
      rmSync(join(home, '.cursor', 'plugins', 'local', 'demo-plugin'), { recursive: true, force: true });
      const sourceDir = join(home, 'legacy-cursor-source');
      initGitRepo(sourceDir, {
        '.claude-plugin/marketplace.json': JSON.stringify({ name: 'personal', plugins: [{ name: 'personal', source: './plugins/personal' }] }),
        'plugins/personal/plugin.json': JSON.stringify({ name: 'personal', version: '0.2.0' }),
        'plugins/personal/skills/skill/SKILL.md': '# Personal\n',
      });
      const output: string[] = [], originalLog = console.log;
      console.log = (value: string) => output.push(value);
      try {
        expect(await main(['add', sourceDir, '--target', 'cursor', '--plugin', 'personal', '--json'])).toBe(0);
        const original = readState().find(record => record.host === 'cursor' && record.id === 'personal');
        expect(original === undefined).toBe(false);
        const target = join(home, '.cursor', 'plugins', 'local', 'personal');
        // Preserve the original mixed-test fixture: bare old marker and exact
        // marketplace-qualified imported pending ledger claim, not modern ownership.
        writeFileSync(join(target, '.plgnz-install.json'), JSON.stringify({ source: sourceDir, pluginId: 'personal', fingerprint: original!.fingerprint }));
        writeLedger(home, [{ ...original!, id: 'personal@personal', pending: 'install' }]);
        const before = snapshotTree(home);
        for (let retry = 0; retry < 2; retry++) {
          output.length = 0;
          expect(await main(['add', sourceDir, '--target', 'cursor', '--plugin', 'personal', '--adopt-existing', '--json'])).toBe(1);
          const report = parseLifecycleReport(JSON.parse(output.join('')));
          expect(report.summary.reason?.category).toBe('internal');
          expect(report.summary.reason?.code).toBe('internal.invariant');
          expect(report.summary.reason?.diagnostic).toContain('no verified mutation fence and atomic adoption executor');
          expect(report.plan[0]?.adoption?.original.nativeId).toBe('personal@personal');
          expect(report.summary.mutationStarted).toBe(false);
          expect(report.summary.changed).toBe(false);
          expect(snapshotTree(home)).toEqual(before);
          expect(readState().find(record => record.host === 'cursor' && record.id === 'personal@personal')?.pending).toBe('install');
        }
      } finally { console.log = originalLog; }
    });
  });

  test('omp > refuses a local add when the CLI version is not detected', async () => {
    await withHostEnvAsync('omp', async () => {
      const sourceDir = mkdtempSync(join(tmpdir(), 'open-plugin-source-'));
      initGitRepo(sourceDir, pluginsMap);
      const before = omp.listInstalled().map((plugin) => plugin.id);
      const output: string[] = [];
      const originalLog = console.log;
      console.log = (value: string) => output.push(value);
      try {
        expect(await main(['add', sourceDir, '--target', 'omp'])).toBe(1);
      } finally { console.log = originalLog; }
      expect(output.join('\n')).toContain("target 'omp' has no verified native install profile for version 'unknown/unparseable' and local Sources");
      expect(omp.listInstalled().map((plugin) => plugin.id)).toEqual(before);
      expect(readState().some((record) => record.host === 'omp' && record.id === 'new-plugin@local')).toBe(false);
    });
  });

  test('omp > writes registry, lockfile and copies files', async () => {
    await withHostEnvAsync('omp', async (home) => {
      const saved = process.env['OPEN_PLUGIN_OMP_BIN'];
      process.env['OPEN_PLUGIN_OMP_BIN'] = versionShim(home, 'omp', '18.1.4');
      try {
        const sourceDir = mkdtempSync(join(tmpdir(), 'open-plugin-source-'));
        initGitRepo(sourceDir, pluginsMap);
        const code = await main(['add', sourceDir, '--target', 'omp']);
        expect(code).toBe(0);

        const installed = omp.listInstalled();
        expect(installed.find(p => p.name === 'new-plugin') !== undefined).toBe(true);

        const state = readState();
        expect(state.find(r => r.id === 'new-plugin@local' && r.host === 'omp') !== undefined).toBe(true);
      } finally {
        if (saved === undefined) delete process.env['OPEN_PLUGIN_OMP_BIN'];
        else process.env['OPEN_PLUGIN_OMP_BIN'] = saved;
      }
    });
  });

  test('idempotency > running twice works and produces same result', async () => {
    await withHostEnvAsync('claude-code', async (home) => {
      const saved = process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'];
      process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'] = versionShim(home, 'claude', '2.1.295 (Claude Code)');
      try {
        const sourceDir = mkdtempSync(join(tmpdir(), 'open-plugin-source-'));
        initGitRepo(sourceDir, pluginsMap);

        const code1 = await main(['add', sourceDir, '--target', 'claude-code']);
        expect(code1).toBe(0);
        const state1 = readState();

        const code2 = await main(['add', sourceDir, '--target', 'claude-code']);
        expect(code2).toBe(0);
        const state2 = readState();

        expect(state1.length).toBe(state2.length);
      } finally {
        if (saved === undefined) delete process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'];
        else process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'] = saved;
      }
    });
  });

  test('json dry-run refuses an unprofiled Codex install without writing state or host content', async () => {
    await withHostEnvAsync('codex', async () => {
      const sourceDir = mkdtempSync(join(tmpdir(), 'open-plugin-source-'));
      initGitRepo(sourceDir, pluginsMap);
      const output: string[] = [];
      const originalLog = console.log;
      console.log = (value: string) => output.push(value);
      try {
        expect(await main(['add', sourceDir, '--target', 'codex', '--dry-run', '--legacy-json'])).toBe(1);
      } finally {
        console.log = originalLog;
      }

      const outcomes = JSON.parse(output.join('')) as Array<{ plugin: string; target: string; status: string; dryRun: boolean; diagnostic?: string; nativeId?: string; action?: string }>;
      expect(outcomes).toEqual([{
        plugin: 'new-plugin',
        target: 'codex',
        status: 'unverified',
        dryRun: true,
        diagnostic: "target 'codex' has no verified native install profile for version 'unknown/unparseable' and local Sources",
        nativeId: 'new-plugin@local',
        action: 'install',
      }]);
      expect(readState().find((record) => record.host === 'codex' && record.id === 'new-plugin@local')).toBeUndefined();
      expect(codex.listInstalled().find((plugin) => plugin.name === 'new-plugin')).toBeUndefined();
    });
  });

  test('rejects duplicate or absent requested targets before writing', async () => {
    await withHostEnvAsync('codex', async () => {
      const sourceDir = mkdtempSync(join(tmpdir(), 'open-plugin-source-'));
      initGitRepo(sourceDir, pluginsMap);
      const originalLog = console.log;
      const output: string[] = [];
      console.log = (value: string) => output.push(value);
      try {
        expect(await main(['add', sourceDir, '--target', 'codex', '--target', 'codex', '--json'])).toBe(2);
      } finally {
        console.log = originalLog;
      }
      const report = parseLifecycleReport(JSON.parse(output.join('')));
      expect(report.summary.result).toBe('usage-error');
      expect(report.summary.reason?.diagnostic).toContain('duplicate target');
      expect(readState()).toEqual([]);
      expect(codex.listInstalled().find((plugin) => plugin.name === 'new-plugin')).toBeUndefined();
    });
  });

  test('reports an explicitly requested but absent dcode target without creating a native store', async () => {
    await withHostEnvAsync('codex', async (home) => {
      const sourceDir = mkdtempSync(join(tmpdir(), 'open-plugin-source-'));
      initGitRepo(sourceDir, pluginsMap);
      const output: string[] = [];
      const originalLog = console.log;
      console.log = (value: string) => output.push(value);
      try { expect(await main(['add', sourceDir, '--target', 'dcode', '--json'])).toBe(2); }
      finally { console.log = originalLog; }
      const report = parseLifecycleReport(JSON.parse(output.join('')));
      expect(report.plan).toHaveLength(0); expect(report.outcomes).toHaveLength(0); expect(report.summary.reason?.diagnostic).toContain("requested target 'dcode' is not present on this machine");
      expect(readState()).toEqual([]); expect(existsSync(join(home, '.deepagents'))).toBe(false);
    });
  });

  test('rejects a name outside the frozen target inventory before source or native writes', async () => {
    await withHostEnvAsync('codex', async () => {
      const before = codex.listInstalled().map((plugin) => plugin.id);
      const output: string[] = [];
      const originalLog = console.log;
      console.log = (value: string) => output.push(value);
      try {
        expect(await main(['add', '/not/read', '--target', 'not-a-target', '--json'])).toBe(2);
      } finally { console.log = originalLog; }
      const report = parseLifecycleReport(JSON.parse(output.join('')));
      expect(report.summary.reason?.code).toBe('usage.invalid-selection');
      expect(report.summary.reason?.diagnostic).toContain("unknown target 'not-a-target'");
      expect(readState()).toEqual([]);
      expect(codex.listInstalled().map((plugin) => plugin.id)).toEqual(before);
    });
  });

  test('selects one plugin from a marketplace and rejects unknown selectors before writing', async () => {
    await withHostEnvAsync('codex', async () => {
      const sourceDir = mkdtempSync(join(tmpdir(), 'open-plugin-marketplace-'));
      mkdirSync(join(sourceDir, '.claude-plugin'), { recursive: true });
      for (const name of ['one', 'two']) {
        mkdirSync(join(sourceDir, name));
        writeFileSync(join(sourceDir, name, 'plugin.json'), JSON.stringify({ name }));
      }
      writeFileSync(join(sourceDir, '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: 'personal', plugins: [{ source: 'one' }, { source: 'two' }] }));
      const output: string[] = [];
      const originalLog = console.log;
      console.log = (value: string) => output.push(value);
      try {
        expect(await main(['add', sourceDir, '--target', 'codex', '--plugin', 'one', '--dry-run', '--legacy-json'])).toBe(1);
      } finally { console.log = originalLog; }
      const outcomes = JSON.parse(output.join('')) as Array<{ plugin: string; target: string; status: string; dryRun: boolean; diagnostic?: string; nativeId?: string; action?: string }>;
      expect(outcomes).toEqual([{
        plugin: 'one',
        target: 'codex',
        status: 'unverified',
        dryRun: true,
        diagnostic: "target 'codex' has no verified native install profile for version 'unknown/unparseable' and local Sources",
        nativeId: 'one@personal',
        action: 'install',
      }]);
      expect(codex.listInstalled().find((plugin) => plugin.name === 'one')).toBeUndefined();
    });
  });

  test('rejects an unknown plugin selector and unknown option before writing', async () => {
    await withHostEnvAsync('codex', async () => {
      const sourceDir = mkdtempSync(join(tmpdir(), 'open-plugin-source-'));
      initGitRepo(sourceDir, pluginsMap);
      for (const args of [
        ['add', sourceDir, '--target', 'codex', '--plugin', 'missing', '--json'],
        ['add', sourceDir, '--target', 'codex', '--unknown', '--json'],
      ]) {
        const output: string[] = [];
        const originalLog = console.log;
        console.log = (value: string) => output.push(value);
        try { expect(await main(args)).toBe(2); } finally { console.log = originalLog; }
        const report = parseLifecycleReport(JSON.parse(output.join('')));
        expect(report.summary.result).toBe('usage-error');
      }
      expect(readState()).toEqual([]);
      expect(codex.listInstalled().find((plugin) => plugin.name === 'new-plugin')).toBeUndefined();
    });
  });

  test('claude-code accepts --adopt-existing in a public dry-run without state writes', async () => {
    await withHostEnvAsync('claude-code', async (home) => {
      const saved = process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'];
      process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'] = versionShim(home, 'claude', '2.1.295 (Claude Code)');
      const sourceDir = mkdtempSync(join(tmpdir(), 'open-plugin-source-'));
      initGitRepo(sourceDir, pluginsMap);
      const output: string[] = [];
      const originalLog = console.log;
      console.log = (value: string) => output.push(value);
      try {
        expect(await main(['add', sourceDir, '--target', 'claude-code', '--adopt-existing', '--dry-run', '--legacy-json'])).toBe(0);
      } finally {
        console.log = originalLog;
        if (saved === undefined) delete process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'];
        else process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'] = saved;
      }
      const outcomes = JSON.parse(output.join('')) as Array<{ plugin: string; target: string; status: string; dryRun: boolean }>;
      expect(outcomes).toEqual([{ plugin: 'new-plugin', target: 'claude-code', status: 'installed', action: 'install', dryRun: true, nativeId: 'new-plugin@local' }]);
      expect(readState()).toEqual([]);
    });
  });

  test('claude-code accepts repeated public adoption for its already-owned native install', async () => {
    await withHostEnvAsync('claude-code', async (home) => {
      const saved = process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'];
      process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'] = versionShim(home, 'claude', '2.1.295 (Claude Code)');
      const sourceDir = mkdtempSync(join(tmpdir(), 'open-plugin-source-'));
      initGitRepo(sourceDir, { ...pluginsMap, 'plugin.json': JSON.stringify({ name: 'new-plugin', version: '1.0.0' }) });
      const legacy = join(home, '.claude/plugins/cache/local/new-plugin/1.0.0');
      mkdirSync(legacy, { recursive: true });
      writeFileSync(join(legacy, 'plugin.json'), JSON.stringify({ name: 'new-plugin', version: '1.0.0' }));
      mkdirSync(join(legacy, '.claude-plugin'), { recursive: true });
      writeFileSync(join(legacy, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'new-plugin', version: '1.0.0', skills: './skills/' }));
      writeFileSync(join(home, '.claude/plugins/installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'new-plugin@local': [{ scope: 'user', installPath: legacy, version: '1.0.0' }] } }));
      const output: string[] = [];
      const originalLog = console.log;
      try {
        expect(await main(['add', sourceDir, '--target', 'claude-code', '--adopt-existing'])).toBe(0);
        console.log = (value: string) => output.push(value);
        expect(await main(['add', sourceDir, '--target', 'claude-code', '--adopt-existing', '--legacy-json'])).toBe(0);
      } finally {
        console.log = originalLog;
        if (saved === undefined) delete process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'];
        else process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'] = saved;
      }
      const nativeId = claudeCode.listInstalled().find((plugin) => plugin.name === 'new-plugin')?.id;
      expect(nativeId).toBe('new-plugin@local');
      expect(JSON.parse(output.join(''))).toEqual([{ plugin: 'new-plugin', target: 'claude-code', status: 'unchanged', action: 'install', dryRun: false, nativeId }]);
    });
  });

  test('installs through the active Hermes native adapter', async () => {
    await withHostEnvAsync('codex', async (home) => {
      mkdirSync(join(home, '.hermes'), { recursive: true });
      writeFileSync(join(home, '.hermes', 'config.yaml'), 'model: fixture\n');
      const sourceDir = mkdtempSync(join(tmpdir(), 'open-plugin-source-'));
      initGitRepo(sourceDir, hermesPluginsMap);
      const output: string[] = [];
      const originalLog = console.log;
      const cleanupRuntime = hermesRuntimeFixture();
      console.log = (value: string) => output.push(value);
      try {
        expect(await main(['add', sourceDir, '--target', 'hermes', '--legacy-json'])).toBe(0);
      } finally { console.log = originalLog; cleanupRuntime(); }
      const outcomes = JSON.parse(output.join('')) as Array<{ plugin: string; target: string; status: string; action: string; dryRun: boolean; diagnostic?: string }>;
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]?.plugin).toBe('new-plugin');
      expect(outcomes[0]?.target).toBe('hermes');
      expect(outcomes[0]?.status).toBe('installed');
      expect(outcomes[0]?.action).toBe('install');
      expect(outcomes[0]?.dryRun).toBe(false);
      expect(outcomes[0]?.diagnostic).toBeUndefined();
      expect(readState().find(record => record.host === 'hermes') !== undefined).toBe(true);
      expect(codex.listInstalled().find((plugin) => plugin.name === 'new-plugin')).toBeUndefined();
    });
  });

  test('refuses an explicitly selected unverified adapter without mutation', async () => {
    await withHostEnvAsync('codex', async () => {
      const sourceDir = mkdtempSync(join(tmpdir(), 'open-plugin-source-'));
      initGitRepo(sourceDir, pluginsMap);
      const output: string[] = [];
      const originalLog = console.log;
      console.log = (value: string) => output.push(value);
      try {
        expect(await main(['add', sourceDir, '--target', 'gemini-cli', '--legacy-json'])).toBe(1);
      } finally { console.log = originalLog; }
      const outcomes = JSON.parse(output.join('')) as Array<{ plugin: string; target: string; status: string; action: string; dryRun: boolean; diagnostic?: string }>;
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]?.plugin).toBe('new-plugin');
      expect(outcomes[0]?.target).toBe('gemini-cli');
      expect(outcomes[0]?.status).toBe('unverified');
      expect(outcomes[0]?.action).toBe('install');
      expect(outcomes[0]?.dryRun).toBe(false);
      expect(outcomes[0]?.diagnostic).toContain('unverified for install');
      expect(readState()).toEqual([]);
      expect(codex.listInstalled().find((plugin) => plugin.name === 'new-plugin')).toBeUndefined();
    });
  });

  test('installs Hermes and refuses Codex when both native adapters are selected', async () => {
    await withHostEnvAsync('codex', async (home) => {
      mkdirSync(join(home, '.hermes', 'plugins'), { recursive: true });
      writeFileSync(join(home, '.hermes', 'config.yaml'), 'model: fixture\n');
      const sourceDir = mkdtempSync(join(tmpdir(), 'open-plugin-source-'));
      initGitRepo(sourceDir, hermesPluginsMap);
      const output: string[] = [];
      const originalLog = console.log;
      const cleanupRuntime = hermesRuntimeFixture();
      console.log = (value: string) => output.push(value);
      try {
        expect(await main(['add', sourceDir, '--target', 'codex', '--target', 'hermes', '--legacy-json'])).toBe(1);
      } finally { console.log = originalLog; cleanupRuntime(); }
      const outcomes = JSON.parse(output.join('')) as Array<{ target: string; status: string; diagnostic?: string }>;
      expect(outcomes.find((outcome) => outcome.target === 'hermes')?.status).toBe('installed');
      expect(outcomes.find((outcome) => outcome.target === 'codex')).toEqual({
        plugin: 'new-plugin',
        target: 'codex',
        status: 'unverified',
        dryRun: false,
        diagnostic: "target 'codex' has no verified native install profile for version 'unknown/unparseable' and local Sources",
        nativeId: 'new-plugin@local',
        action: 'install',
      });
      expect(readState().map((record) => record.host)).toEqual(['hermes']);
      expect(codex.listInstalled().find((plugin) => plugin.name === 'new-plugin')).toBeUndefined();
    });
  });

  test('refuses unsupported Pi commands and unverified Pi versions without writing an install record or skill tree', async () => {
    await withHostEnvAsync('codex', async (home) => {
      const commandSource = join(home, 'command-source');
      writeFiles(commandSource, { 'plugin.json': JSON.stringify({ name: 'new-plugin', version: '1.0.0' }), 'commands/run.md': '---\ndescription: run\n---\nbody\n' });
      writeFiles(join(home, '.pi', 'agent'), { 'settings.json': '{}' });
      const output: string[] = [];
      const originalLog = console.log;
      console.log = (value: string) => output.push(value);
      try {
        expect(await main(['add', commandSource, '--target', 'pi', '--legacy-json'])).toBe(1);
      } finally {
        console.log = originalLog;
      }
      const outcomes = JSON.parse(output.join('')) as Array<{ target: string; status: string; action: string; diagnostic?: string }>;
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]?.target).toBe('pi');
      expect(outcomes[0]?.status).toBe('unsupported');
      expect(outcomes[0]?.action).toBe('install');
      expect(outcomes[0]?.diagnostic).toContain('commands');
      expect(readState()).toEqual([]);
      expect(existsSync(join(home, '.pi', 'agent', 'skills', 'local___new-plugin'))).toBe(false);

      const skillSource = join(home, 'ordinary-source');
      writeFiles(skillSource, { 'plugin.json': JSON.stringify({ name: 'new-plugin', version: '1.0.0' }), 'skills/demo/SKILL.md': '---\nname: demo\ndescription: demo\n---\nbody\n' });
      output.length = 0;
      console.log = (value: string) => output.push(value);
      try {
        expect(await main(['add', skillSource, '--target', 'pi', '--legacy-json'])).toBe(1);
      } finally {
        console.log = originalLog;
      }
      const skillOutcomes = JSON.parse(output.join('')) as Array<{ target: string; status: string; action: string }>;
      expect(skillOutcomes).toHaveLength(1);
      expect(skillOutcomes[0]?.status).toBe('unverified');
      expect(readState()).toEqual([]);
      expect(existsSync(join(home, '.pi', 'agent', 'skills', 'local___new-plugin'))).toBe(false);
    });
  });

  test('reclassifies a post-intent writer refusal and stops later adds', async () => {
    for (const scenario of [
      { evidence: 'test evidence', expectedEvidenceId: 'test evidence' },
      { evidence: '', expectedEvidenceId: null },
    ] as const) {
      await withHostEnvAsync('codex', async () => {
        const sourceDir = mkdtempSync(join(tmpdir(), 'open-plugin-source-'));
        initGitRepo(sourceDir, pluginsMap);
        const originalWriters = [...writers];
        const refusing: HostWriter = {
          id: 'codex', gui: false, plannedNativeId, detect: () => true, stores: () => [], listInstalled: () => [], mcpEntries: () => [],
          add: async () => { throw new CompatibilityError('codex', 'install', 'unsupported', scenario.evidence); },
          remove: async () => {}, pin: async () => ({ changes: [], refusals: [] }),
        };
        let laterAddCalls = 0;
        const later: HostWriter = {
          id: 'cursor', gui: false, plannedNativeId, detect: () => true, stores: () => [], listInstalled: () => [], mcpEntries: () => [],
          add: async () => { laterAddCalls += 1; },
          remove: async () => {}, pin: async () => ({ changes: [], refusals: [] }),
        };
        const output: string[] = [];
        const originalLog = console.log;
        writers.splice(0, writers.length, refusing, later);
        console.log = (value: string) => output.push(value);
        try {
          expect(await main(['add', sourceDir, '--target', 'codex', '--target', 'cursor', '--json'])).toBe(1);
        } finally {
          writers.splice(0, writers.length, ...originalWriters);
          console.log = originalLog;
        }
        const report = parseLifecycleReport(JSON.parse(output.join('')));
        expect({
          laterAddCalls,
          plan: report.plan.map(({ action, route }) => ({ action, route })),
          outcomes: report.outcomes.map(({ result, action, route, resourceState, reason }) => ({ result, action, route, resourceState, reason })),
          summary: report.summary,
          pending: readState().map(({ host, pending }) => ({ host, pending })),
        }).toEqual({
          laterAddCalls: 0,
          plan: [
            { action: 'install', route: 'managed' },
            { action: 'install', route: 'managed' },
          ],
          outcomes: [{
            result: 'pending',
            action: 'install',
            route: 'managed',
            resourceState: 'potentially-changed',
            reason: {
              category: 'recovery',
              code: 'recovery.required',
              diagnostic: `target 'codex' refused install after pending intent was persisted — target 'codex' is unsupported for install; evidence: ${scenario.evidence}`,
              capabilityId: null,
              evidenceId: null,
            },
          }, {
            result: 'not-attempted',
            action: 'install',
            route: 'managed',
            resourceState: 'unknown',
            reason: {
              category: 'runtime',
              code: 'runtime.operation-failed',
              diagnostic: 'not attempted after an earlier install failure',
              capabilityId: null,
              evidenceId: null,
            },
          }],
          summary: {
            result: 'incomplete',
            terminalPhase: 'apply',
            mutationStarted: true,
            changed: false,
            failureCategory: 'recovery',
            reason: report.outcomes[0]!.reason,
            recoveryId: report.plan[0]!.operationId,
            readbackId: null,
          },
          pending: [{ host: 'codex', pending: 'install' }],
        });
      });
    }
  });

  test('classifies missing and failed native inspection as readback failures', async () => {
    for (const scenario of [
      {
        listInstalled: (): ReturnType<HostWriter['listInstalled']> => [],
        code: 'readback.mismatch',
        diagnostic: 'native install readback is missing new-plugin',
      },
      {
        listInstalled: (): ReturnType<HostWriter['listInstalled']> => { throw new Error('forced inventory readback failure'); },
        code: 'readback.failed',
        diagnostic: 'forced inventory readback failure',
      },
    ] as const) {
      await withHostEnvAsync('codex', async () => {
        const sourceDir = mkdtempSync(join(tmpdir(), 'open-plugin-source-'));
        initGitRepo(sourceDir, pluginsMap);
        const originalWriters = [...writers];
        const probing: HostWriter = {
          id: 'codex',
          gui: false, plannedNativeId,
          detect: () => true,
          stores: () => [],
          listInstalled: scenario.listInstalled,
          mcpEntries: () => [],
          add: async () => {},
          remove: async () => {},
          pin: async () => ({ changes: [], refusals: [] }),
        };
        const output: string[] = [];
        const originalLog = console.log;
        writers.splice(0, writers.length, probing);
        console.log = (value: string) => output.push(value);
        try {
          expect(await main(['add', sourceDir, '--target', 'codex', '--json'])).toBe(1);
        } finally {
          writers.splice(0, writers.length, ...originalWriters);
          console.log = originalLog;
        }
        const report = parseLifecycleReport(JSON.parse(output.join('')));
        expect({
          result: report.outcomes[0]?.result,
          changed: report.outcomes[0]?.changed,
          resourceState: report.outcomes[0]?.resourceState,
          reasonCode: report.outcomes[0]?.reason?.code,
          diagnostic: report.outcomes[0]?.reason?.diagnostic,
          terminalPhase: report.summary.terminalPhase,
          mutationStarted: report.summary.mutationStarted,
          recoveryId: report.summary.recoveryId,
          readbackId: report.summary.readbackId,
        }).toEqual({
          result: 'pending',
          changed: true,
          resourceState: 'potentially-changed',
          reasonCode: scenario.code,
          diagnostic: scenario.diagnostic,
          terminalPhase: 'readback',
          mutationStarted: true,
          recoveryId: report.plan[0]!.operationId,
          readbackId: report.plan[0]!.operationId,
        });
      });
    }
  });

  test('classifies a post-readback ledger failure as recovery-required finalization', async () => {
    await withHostEnvAsync('codex', async (home) => {
      const sourceDir = mkdtempSync(join(tmpdir(), 'open-plugin-add-finalize-'));
      initGitRepo(sourceDir, pluginsMap);
      const originalWriters = [...writers];
      const writer: HostWriter = {
        id: 'codex',
        gui: false, plannedNativeId,
        detect: () => true,
        stores: () => [],
        listInstalled: () => {
          chmodSync(home, 0o555);
          return [{ id: 'new-plugin', name: 'new-plugin', enabled: true, path: sourceDir }];
        },
        mcpEntries: () => [],
        add: async () => {},
        remove: async () => {},
        pin: async () => ({ changes: [], refusals: [] }),
      };
      const output: string[] = [];
      const originalLog = console.log;
      writers.splice(0, writers.length, writer);
      console.log = (value: string) => output.push(value);
      let code: number;
      try {
        code = await main(['add', sourceDir, '--target', 'codex', '--json']);
      } finally {
        chmodSync(home, 0o755);
        writers.splice(0, writers.length, ...originalWriters);
        console.log = originalLog;
      }
      const report = parseLifecycleReport(JSON.parse(output.join('')));
      expect({
        code,
        result: report.outcomes[0]?.result,
        changed: report.outcomes[0]?.changed,
        resourceState: report.outcomes[0]?.resourceState,
        activationState: report.outcomes[0]?.activationState,
        reasonCode: report.outcomes[0]?.reason?.code,
        terminalPhase: report.summary.terminalPhase,
        mutationStarted: report.summary.mutationStarted,
        recoveryId: report.summary.recoveryId,
      }).toEqual({
        code: 1,
        result: 'pending',
        changed: true,
        resourceState: 'present',
        activationState: 'active-conforming',
        reasonCode: 'recovery.required',
        terminalPhase: 'finalize',
        mutationStarted: true,
        recoveryId: report.plan[0]!.operationId,
      });
    });
  });

  test('migrates Kimi marketplace ledger and marker identities transactionally', async () => {
    await withHostEnvAsync('kimi', async (home) => {
      await withKimiNative(home, async () => {
        const sourceDir = mkdtempSync(join(tmpdir(), 'open-plugin-kimi-legacy-'));
        initGitRepo(sourceDir, {
          '.claude-plugin/marketplace.json': JSON.stringify({
            name: 'personal',
            plugins: [{ name: 'demo', source: './plugins/demo' }],
          }),
          'plugins/demo/plugin.json': JSON.stringify({ name: 'demo', version: '1.0.0' }),
        });
        const run = async () => {
          const output: string[] = [];
          const originalLog = console.log;
          console.log = (value: string) => output.push(value);
          try {
            const exitCode = await main(['add', sourceDir, '--target', 'kimi', '--json']);
            return { exitCode, report: parseLifecycleReport(JSON.parse(output.join(''))) };
          } finally {
            console.log = originalLog;
          }
        };

        expect((await run()).exitCode).toBe(0);
        const target = join(home, '.kimi-code', 'plugins', 'managed', 'demo');
        const marker = join(target, '.plgnz-install.json');
        const legacyMarker = { ...JSON.parse(readFileSync(marker, 'utf8')), pluginId: 'demo' };
        writeFileSync(marker, JSON.stringify(legacyMarker));
        writeLedger(home, readState().map((record) => ({ ...record, id: 'demo' })));

        const migrated = await run();
        expect({
          exitCode: migrated.exitCode,
          plan: migrated.report.plan.map(({ nativeId }) => nativeId),
          outcomes: migrated.report.outcomes.map(({ nativeId, result }) => ({ nativeId, result })),
          records: readState().map(({ id, pending }) => ({ id, pending })),
          markerId: JSON.parse(readFileSync(marker, 'utf8')).pluginId,
        }).toEqual({
          exitCode: 0,
          plan: ['demo@personal'],
          outcomes: [{ nativeId: 'demo@personal', result: 'succeeded' }],
          records: [{ id: 'demo@personal', pending: undefined }],
          markerId: 'demo@personal',
        });

        writeFileSync(marker, JSON.stringify(legacyMarker));
        writeLedger(home, readState().map((record) => ({ ...record, id: 'demo' })));
        chmodSync(target, 0o555);
        let failed: Awaited<ReturnType<typeof run>>;
        try {
          failed = await run();
        } finally {
          chmodSync(target, 0o755);
        }
        expect({
          exitCode: failed.exitCode,
          outcome: failed.report.outcomes.map(({ nativeId, result, reason }) => ({ nativeId, result, reasonCode: reason?.code })),
          recoveryId: failed.report.summary.recoveryId,
          records: readState().map(({ id, pending }) => ({ id, pending })),
          markerId: JSON.parse(readFileSync(marker, 'utf8')).pluginId,
        }).toEqual({
          exitCode: 1,
          outcome: [{ nativeId: 'demo@personal', result: 'pending', reasonCode: 'recovery.required' }],
          recoveryId: failed.report.plan[0]!.operationId,
          records: [{ id: 'demo@personal', pending: 'install' }],
          markerId: 'demo',
        });
      });
    });
  });

  test('does not mutate a host when pending intent cannot be persisted', async () => {
    await withHostEnvAsync('codex', async (home) => {
      const sourceDir = mkdtempSync(join(tmpdir(), 'open-plugin-source-'));
      initGitRepo(sourceDir, pluginsMap);
      writeFileSync(join(home, 'state.json'), JSON.stringify({ version: 1, installs: [] }));
      chmodSync(home, 0o555);
      try {
        expect(await main(['add', sourceDir, '--target', 'codex', '--legacy-json'])).toBe(1);
        expect(codex.listInstalled().some((plugin) => plugin.name === 'new-plugin')).toBe(false);
      } finally {
        chmodSync(home, 0o755);
      }
    });
  });

  test('persists the desired source before a writer failure leaves install pending', async () => {
    await withHostEnvAsync('codex', async (home) => {
      const oldSource = mkdtempSync(join(tmpdir(), 'open-plugin-old-source-'));
      initGitRepo(oldSource, pluginsMap);
      const nextSource = mkdtempSync(join(tmpdir(), 'open-plugin-new-source-'));
      writeFileSync(join(nextSource, 'plugin.json'), JSON.stringify({ name: 'new-plugin', version: 'unsafe/version' }));
      writeFileSync(join(home, 'state.json'), JSON.stringify({ version: 1, installs: [
        { host: 'codex', id: 'new-plugin@local', source: oldSource, sourceSha: 'old', ownership: 'plgnz' },
      ] }));
      const output: string[] = [];
      const originalLog = console.log;
      console.log = (value: string) => output.push(value);
      try {
        expect(await main(['add', nextSource, '--target', 'codex'])).toBe(1);
      } finally {
        console.log = originalLog;
      }
      expect(output.join('\n')).toContain("target 'codex' has no verified native install profile for version 'unknown/unparseable' and local Sources");
      const pending = readState().find((record) => record.host === 'codex' && record.id === 'new-plugin@local');
      expect(pending?.source).toBe(oldSource);
      expect(pending?.pending).toBeUndefined();
      expect(codex.listInstalled().some((plugin) => plugin.name === 'new-plugin')).toBe(false);
    });
  });

  test('actual CLI keeps every selected pair in the frozen plan after a later matrix failure', () => {
    const { home, env } = materialize('codex');
    materializeInto(home, 'cursor');
    const sourceDir = mkdtempSync(join(tmpdir(), 'open-plugin-invalid-codex-source-'));
    writeFileSync(join(sourceDir, 'plugin.json'), JSON.stringify({ name: 'new-plugin', version: 'unsafe/version' }));
    const result = spawnSync(process.execPath, [join(repoRoot, 'bin', 'plgnz.mjs'), 'add', sourceDir, '--target', 'codex', '--target', 'cursor', '--json'], {
      cwd: repoRoot, env: { ...process.env, ...env }, encoding: 'utf8',
    });
    expect(result.status).toBe(1);
    const report = parseLifecycleReport(JSON.parse(result.stdout));
    expect(report.plan.map(({ action, route }) => ({ action, route }))).toEqual([
      { action: 'not-attempted', route: 'none' },
      { action: 'install', route: 'managed' },
    ]);
    expect(report.outcomes[0]?.action).toBe('not-attempted');
    expect(report.outcomes[0]?.route).toBe('none');
    expect(report.outcomes[0]?.reason?.diagnostic).toContain("target 'codex' has no verified native install profile for version 'unknown/unparseable' and local Sources");

    const missingOutcome = JSON.parse(JSON.stringify(report)) as typeof report;
    missingOutcome.outcomes.pop();
    let missingCode = 'accepted';
    try { parseLifecycleReport(missingOutcome); }
    catch (error) { missingCode = (error as LifecycleReportValidationError).reason.code; }
    expect(missingCode).toBe('protocol.missing-outcome');
  });

  test('actual CLI ignores absent unverified adapters and fails cleanly when no writer target is detected', () => {
    const home = mkdtempSync(join(tmpdir(), 'open-plugin-empty-home-'));
    const sourceDir = mkdtempSync(join(tmpdir(), 'open-plugin-source-'));
    initGitRepo(sourceDir, pluginsMap);
    const result = spawnSync(process.execPath, [join(repoRoot, 'bin', 'plgnz.mjs'), 'add', sourceDir, '--legacy-json'], {
      cwd: repoRoot,
      env: { ...process.env, ...isolatedHostEnv(home) },
      encoding: 'utf8',
    });
    expect(result.status).toBe(1);
    const outcomes = JSON.parse(result.stdout) as Array<{ status: string; diagnostic?: string }>;
    expect(outcomes[0]?.status).toBe('failed');
    expect(outcomes[0]?.diagnostic).toContain('No detected writer targets');
  });

  test('doctor content proof follows install, local source refresh, and native tampering', async () => {
    await withHostEnvAsync('codex', async () => {
      const sourceDir = mkdtempSync(join(tmpdir(), 'open-plugin-content-proof-'));
      initGitRepo(sourceDir, { ...pluginsMap, 'resource.txt': 'one\n' });
      const before = codex.listInstalled().map((plugin) => plugin.id);
      const output: string[] = [];
      const originalLog = console.log;
      console.log = (value: string) => output.push(value);
      try {
        expect(await main(['add', sourceDir, '--target', 'codex'])).toBe(1);
      } finally {
        console.log = originalLog;
      }
      expect(output.join('\n')).toContain("target 'codex' has no verified native install profile for version 'unknown/unparseable' and local Sources");
      expect(codex.listInstalled().map((plugin) => plugin.id)).toEqual(before);
      expect(readState().some((record) => record.host === 'codex')).toBe(false);
    });
  });
});
