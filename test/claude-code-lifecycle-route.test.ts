import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fingerprintTree } from '../src/fingerprint';
import type { FrozenPackageSnapshot, LifecycleHostAdapter, TargetInstallationData } from '../src/lifecycle-host';
import { createFrozenPackageSnapshot, createLifecyclePlanCoverage, createRecordedOwnedActivation, createResolvedLifecyclePins } from '../src/lifecycle-runtime';
import type { PackageSemanticInventory } from '../src/semantic-inventory';
import { createClaudeCodeLifecycleHost, type ClaudeNativeRemoteUpdateContract } from '../src/hosts/claude-code-writer';
import { createDeploymentScopeIdentity } from '../src/deployment-scope';

const claudeTarget = { kind: 'claude-code', instance: 'default' } as const;
const locator = 'https://github.com/example/plugins.git';
const installedRevision = '1'.repeat(40);

const passingContract: ClaudeNativeRemoteUpdateContract = {
  version: '2.1.295',
  source: 'git',
  action: 'update',
  consumesExactSnapshot: true,
  forcesSameVersionBytes: true,
  rollbackProven: true,
  readbackProven: true,
};

function binary(root: string, output: string): string {
  const path = join(root, 'claude');
  writeFileSync(path, `#!/bin/sh\nprintf '%b' ${JSON.stringify(output)}\n`);
  chmodSync(path, 0o755);
  return path;
}

function seedInstall(root: string, source: string, version: string): string {
  const install = resolve(root, 'plugins/cache/market/demo', version);
  mkdirSync(install, { recursive: true });
  writeFileSync(join(install, 'plugin.json'), `${JSON.stringify({ name: 'demo', version })}\n`);
  writeFileSync(join(install, '.plgnz-install.json'), `${JSON.stringify({
    source,
    pluginId: 'demo@market',
    fingerprint: 'seeded-fingerprint',
  })}\n`);
  mkdirSync(join(root, 'plugins'), { recursive: true });
  writeFileSync(join(root, 'plugins/installed_plugins.json'), `${JSON.stringify({
    version: 2,
    plugins: {
      'demo@market': [{
        scope: 'user',
        installPath: install,
        version,
        gitCommitSha: installedRevision,
      }],
    },
  }, null, 2)}\n`);
  writeFileSync(join(root, 'settings.json'), `${JSON.stringify({ enabledPlugins: { 'demo@market': true } })}\n`);
  return install;
}

async function withClaude(run: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'plgnz-claude-route-'));
  const savedRoot = process.env['OPEN_PLUGIN_CLAUDE_CODE_ROOT'];
  const savedBin = process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'];
  process.env['OPEN_PLUGIN_CLAUDE_CODE_ROOT'] = root;
  process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'] = binary(root, '2.1.295 (Claude Code)\n');
  try {
    await run(root);
  } finally {
    if (savedRoot === undefined) delete process.env['OPEN_PLUGIN_CLAUDE_CODE_ROOT'];
    else process.env['OPEN_PLUGIN_CLAUDE_CODE_ROOT'] = savedRoot;
    if (savedBin === undefined) delete process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'];
    else process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'] = savedBin;
    rmSync(root, { recursive: true, force: true });
  }
}

async function route(host: LifecycleHostAdapter, root: string, input: {
  attemptId: string;
  version: string;
  revision?: string;
  locator?: string;
  pin?: boolean;
  operation?: 'update' | 'retire';
  requiredSemantics?: PackageSemanticInventory['requiredSemantics'];
  invocationPolicies?: PackageSemanticInventory['invocationPolicies'];
  componentDefinitions?: PackageSemanticInventory['componentDefinitions'];
}): Promise<string> {
  seedInstall(root, input.locator ?? locator, '1.0.0');
  const version = await host.probeVersion(claudeTarget);
  const observed = await host.observeTarget(claudeTarget);
  const installed = observed.installations.find((row) => row.nativeId === 'demo@market');
  if (installed === undefined) throw new Error('seeded Claude install was not observed');
  const operation = input.operation ?? 'update';
  const scope = await host.observeNativeMutationScope({
    targetObservation: observed,
    operation,
    packageName: 'demo',
    nativeId: 'demo@market',
    sourceType: 'git',
  });
  const attemptId = input.attemptId;
  const operationId = `op-${attemptId}`;
  const coverage = createLifecyclePlanCoverage(observed, [{
    nativeId: 'demo@market',
    operationId,
    operation,
    mutationGroupId: `group-${attemptId}`,
    authorization: 'observed-owned',
  }]);
  if (operation === 'retire') {
    const projection = await host.observeNativeProjection({
      targetObservation: observed,
      operation: 'retire',
      operationId,
      attemptId,
      activation: recorded(installed),
    });
    const decision = host.decideRoute({
      target: claudeTarget,
      operationId,
      attemptId,
      scopeId: 'scope-demo',
      packageName: 'demo',
      nativeId: 'demo@market',
      version,
      sourceType: 'git',
      targetObservation: observed,
      nativeScope: scope,
      nativeProjection: projection,
      planCoverage: coverage,
      operation: 'retire',
      activation: recorded(installed),
    });
    return decision.kind === 'selected' ? decision.route : decision.kind;
  }
  const snapshot = updateSnapshot(root, attemptId, input.version, input.revision ?? '2'.repeat(40), 'update', input.requiredSemantics, 'demo', input.invocationPolicies, input.componentDefinitions);
  const pins = createResolvedLifecyclePins(input.pin ? [{ server: 'fixture', executable: '/opt/bin/fixture' }] : []);
  const projection = await host.observeNativeProjection({
    targetObservation: observed,
    operation: 'update',
    snapshot,
    pins,
  });
  const decision = host.decideRoute({
    target: snapshot.target,
    operationId,
    attemptId,
    scopeId: snapshot.scopeId,
    packageName: 'demo',
    nativeId: 'demo@market',
    version,
    sourceType: 'git',
    targetObservation: observed,
    nativeScope: scope,
    nativeProjection: projection,
    planCoverage: coverage,
    operation: 'update',
    snapshot,
    pins,
  });
  return decision.kind === 'selected' ? decision.route : decision.kind;
}

async function installRoute(host: LifecycleHostAdapter, root: string, input: {
  attemptId: string;
  version: string;
  requiredSemantics?: PackageSemanticInventory['requiredSemantics'];
}): Promise<string> {
  const version = await host.probeVersion(claudeTarget);
  const observed = await host.observeTarget(claudeTarget);
  const snapshot = updateSnapshot(root, input.attemptId, input.version, '2'.repeat(40), 'install', input.requiredSemantics);
  const pins = createResolvedLifecyclePins([]);
  const nativeScope = await host.observeNativeMutationScope({
    targetObservation: observed,
    operation: 'install',
    packageName: 'demo',
    nativeId: 'demo@market',
    sourceType: 'git',
  });
  const nativeProjection = await host.observeNativeProjection({
    targetObservation: observed,
    operation: 'install',
    snapshot,
    pins,
  });
  const decision = host.decideRoute({
    target: claudeTarget,
    operation: 'install',
    operationId: snapshot.operationId,
    attemptId: snapshot.attemptId,
    scopeId: snapshot.scopeId,
    packageName: snapshot.packageName,
    nativeId: snapshot.nativeId,
    version,
    sourceType: snapshot.sourceType,
    targetObservation: observed,
    nativeScope,
    nativeProjection,
    snapshot,
    pins,
    planCoverage: createLifecyclePlanCoverage(observed, [{
      nativeId: snapshot.nativeId,
      operationId: snapshot.operationId,
      operation: 'install',
      mutationGroupId: `group-${input.attemptId}`,
      authorization: 'planned-create',
    }]),
  });
  return decision.kind === 'selected' ? decision.route : decision.kind;
}

function recorded(installed: TargetInstallationData) {
  if (installed.ownership.kind !== 'owned' || installed.source === null || installed.installedFingerprint === null) {
    throw new Error('seeded Claude install is not an owned git activation');
  }
  return createRecordedOwnedActivation({
    scopeId: 'scope-demo',
    target: claudeTarget,
    packageName: 'demo',
    nativeId: 'demo@market',
    sourceType: 'git',
    sourceRevision: installed.source.immutableRevision,
    sourceLocator: installed.source.locator,
    installedVersion: installed.installedVersion,
    route: 'managed',
    evidenceId: 'recorded-evidence',
    ownership: { kind: 'created', proofId: installed.ownership.proofId },
    activation: 'active',
    enablement: 'enabled',
    installedFingerprint: installed.installedFingerprint,
    contentRoots: installed.contentRoots,
  });
}

describe('claude-code lifecycle route', () => {
  test('admits only the native-probed 2.1.285 semantics', async () => {
    await withClaude(async root => {
      process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'] = binary(root, '2.1.285 (Claude Code)\n');
      expect(await installRoute(createClaudeCodeLifecycleHost(), root, { attemptId: 'proven-285', version: '1.1.0', requiredSemantics: ['ordinary-skills', 'mcp', 'resources'] })).toBe('managed');
      expect(await installRoute(createClaudeCodeLifecycleHost(), root, { attemptId: 'unproven-policy-285', version: '1.1.0', requiredSemantics: ['model-invocation-control'] })).toBe('capability-gap');
      process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'] = binary(root, '2.1.284 (Claude Code)\n');
      expect(await installRoute(createClaudeCodeLifecycleHost(), root, { attemptId: 'unproven-284', version: '1.1.0' })).toBe('capability-gap');
      process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'] = binary(root, '2.1.286 (Claude Code)\n');
      expect(await installRoute(createClaudeCodeLifecycleHost(), root, { attemptId: 'unproven-286', version: '1.1.0' })).toBe('capability-gap');
      process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'] = binary(root, '2.1.285 (Claude Code)\n');
      expect(await route(createClaudeCodeLifecycleHost(), root, { attemptId: 'proven-update-285', version: '1.1.0', requiredSemantics: ['ordinary-skills', 'mcp', 'resources'] })).toBe('managed');
    });
  });

  test('admits the native-probed 2.1.296 release without opening a version range', async () => {
    await withClaude(async root => {
      process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'] = binary(root, '2.1.296 (Claude Code)\n');
      expect(await route(createClaudeCodeLifecycleHost(), root, { attemptId: 'proven-296', version: '1.1.0' })).toBe('managed');
      expect(await route(createClaudeCodeLifecycleHost(), root, { attemptId: 'model-control-296', version: '1.1.0', requiredSemantics: ['model-invocation-control'] })).toBe('managed');
      expect(await route(createClaudeCodeLifecycleHost(), root, { attemptId: 'native-agents-296', version: '1.1.0', requiredSemantics: ['agents'] })).toBe('managed');
      expect(await route(createClaudeCodeLifecycleHost(), root, { attemptId: 'hidden-agents-296', version: '1.1.0', requiredSemantics: ['agents'], componentDefinitions: [{ kind: 'agent', root: '.claude/agents', dialect: 'markdown', identity: 'demo', path: '.claude/agents/demo.md' }] })).toBe('capability-gap');
      const nativePolicy = { skill: 'skills/proof/SKILL.md', modelInvocable: false, userInvocable: true,
        declarations: [{ dialect: 'claude-frontmatter', path: 'skills/proof/SKILL.md', field: 'disable-model-invocation', direction: 'model', allowed: false }] } as const;
      expect(await route(createClaudeCodeLifecycleHost(), root, { attemptId: 'native-control-296', version: '1.1.0', requiredSemantics: ['model-invocation-control'], invocationPolicies: [{ ...nativePolicy, declarations: [...nativePolicy.declarations] }] })).toBe('managed');
      expect(await route(createClaudeCodeLifecycleHost(), root, { attemptId: 'sidecar-control-296', version: '1.1.0', requiredSemantics: ['model-invocation-control'], invocationPolicies: [{ ...nativePolicy, declarations: [{ dialect: 'codex-sidecar', path: 'skills/proof/agents/openai.yaml', field: 'policy.allow_implicit_invocation', direction: 'model', allowed: false }] }] })).toBe('capability-gap');
      expect(await route(createClaudeCodeLifecycleHost(), root, { attemptId: 'user-control-296', version: '1.1.0', requiredSemantics: ['user-invocation-control'] })).toBe('capability-gap');
      process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'] = binary(root, '2.1.297 (Claude Code)\n');
      expect(await route(createClaudeCodeLifecycleHost(), root, { attemptId: 'unproven-297', version: '1.1.0' })).toBe('capability-gap');
    });
  });

  test('keeps Managed unless a pinned version, git source, and update pass the sandbox contract', async () => {
    await withClaude(async (root) => {
      const blocked = createClaudeCodeLifecycleHost();
      const partial = createClaudeCodeLifecycleHost({
        contracts: [{ ...passingContract, rollbackProven: false }],
      });
      const proven = createClaudeCodeLifecycleHost({ contracts: [passingContract] });
      const sameVersionBlocked = createClaudeCodeLifecycleHost({
        contracts: [{ ...passingContract, forcesSameVersionBytes: false }],
      });

      expect(await blocked.probeVersion(claudeTarget)).toEqual({
        kind: 'detected',
        version: '2.1.295',
        probeId: 'claude-code-cli-2.1.295',
      });
      expect(await route(blocked, root, { attemptId: 'no-contract', version: '1.1.0' })).toBe('managed');
      expect(await route(partial, root, { attemptId: 'no-rollback', version: '1.1.0' })).toBe('managed');
      expect(await route(sameVersionBlocked, root, { attemptId: 'same-version', version: '1.0.0' })).toBe('managed');
      expect(await route(proven, root, {
        attemptId: 'other-source',
        version: '1.1.0',
        locator: 'https://github.com/example/other.git',
      })).toBe('managed');
      expect(await route(proven, root, { attemptId: 'pinned-bytes', version: '1.1.0', pin: true })).toBe('managed');
      expect(await route(proven, root, { attemptId: 'retire', version: '1.1.0', operation: 'retire' })).toBe('managed');
      expect(await route(proven, root, { attemptId: 'exact-update', version: '1.1.0' })).toBe('native');
      expect(await route(blocked, root, { attemptId: 'hooks', version: '1.1.0', requiredSemantics: ['hooks'] })).toBe('capability-gap');
      expect(await route(blocked, root, {
        attemptId: 'permissions',
        version: '1.1.0',
        requiredSemantics: ['permissions-preprocessing'],
      })).toBe('capability-gap');
    });
  });

  test('probes the default claude on PATH and keeps that observation on the route profile', async () => {
    const root = mkdtempSync(join(tmpdir(), 'plgnz-claude-path-'));
    const saved = {
      root: process.env['OPEN_PLUGIN_CLAUDE_CODE_ROOT'],
      bin: process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'],
      path: process.env['PATH'],
    };
    process.env['OPEN_PLUGIN_CLAUDE_CODE_ROOT'] = root;
    delete process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'];
    const binDir = join(root, 'bin');
    mkdirSync(binDir, { recursive: true });
    process.env['PATH'] = binDir;
    binary(binDir, '2.1.295 (Claude Code)\n');
    try {
      const host = createClaudeCodeLifecycleHost();
      expect(await host.probeVersion(claudeTarget)).toEqual({
        kind: 'detected',
        version: '2.1.295',
        probeId: 'claude-code-cli-2.1.295',
      });
      binary(binDir, '9.9.9 (Claude Code)\n');
      expect(await host.probeVersion(claudeTarget)).toEqual({
        kind: 'detected',
        version: '2.1.295',
        probeId: 'claude-code-cli-2.1.295',
      });
      expect(await route(host, root, { attemptId: 'path-managed', version: '1.1.0' })).toBe('managed');
    } finally {
      if (saved.root === undefined) delete process.env['OPEN_PLUGIN_CLAUDE_CODE_ROOT'];
      else process.env['OPEN_PLUGIN_CLAUDE_CODE_ROOT'] = saved.root;
      if (saved.bin === undefined) delete process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'];
      else process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'] = saved.bin;
      if (saved.path === undefined) delete process.env['PATH'];
      else process.env['PATH'] = saved.path;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('managed install readback rolls back, and retire keeps plugin data', async () => {
    await withClaude(async (root) => {
      const host = createClaudeCodeLifecycleHost();
      const snapshot = updateSnapshot(root, 'install', '1.2.0', '3'.repeat(40), 'install');
      const installed = await activate(host, snapshot);
      expect(installed.directiveIds.includes('claude-code.auto-update')).toBe(false);
      const readback = await host.readback(installed.handle);
      host.verify(installed.handle, readback);
      expect(readback.transition).toEqual({ requirement: 'restart', status: 'effective' });
      expect(readFileSync(join(readback.contentRoots[0]!.path, 'plugin.json'), 'utf8')).toContain('"version":"1.2.0"');

      const rolled = await host.rollback(installed.handle);
      const restored = await host.readback(installed.handle);
      host.verifyRollback(installed.handle, restored);
      expect(rolled.changed).toBe(true);
      expect(existsSync(readback.contentRoots[0]!.path)).toBe(false);
      await host.cleanup(installed.handle, 'verified-rollback');

      const again = await activate(host, updateSnapshot(root, 'reinstall', '1.2.0', '3'.repeat(40), 'install'));
      const active = await host.readback(again.handle);
      host.verify(again.handle, active);
      const dataDir = join(root, 'plugins/plugin-data/demo@market');
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(join(dataDir, 'state.txt'), 'kept\n');
      const observed = await host.observeTarget(claudeTarget);
      const row = observed.installations.find((item) => item.nativeId === 'demo@market');
      if (row === undefined) throw new Error('reinstalled Claude package was not observed');
      const retired = await retire(host, observed, row);
      const after = await host.readback(retired.handle);
      host.verify(retired.handle, after);
      expect(after.presence).toBe('absent');
      expect(after.retention.pluginData).toEqual({ state: 'present', fingerprint: fingerprintTree(dataDir) });
      expect(readFileSync(join(dataDir, 'state.txt'), 'utf8')).toBe('kept\n');
      expect(existsSync(active.contentRoots[0]!.path)).toBe(false);
      expect(after.transition).toEqual({ requirement: 'none', status: 'effective' });
    });
  });

  test('update rollback removes the new cache slot and restores the previous one', async () => {
    await withClaude(async (root) => {
      const previous = seedInstall(root, locator, '1.0.0');
      const host = createClaudeCodeLifecycleHost();
      const snapshot = updateSnapshot(root, 'bump', '1.1.0', '4'.repeat(40), 'update');
      const updated = await activate(host, snapshot, 'update');
      const readback = await host.readback(updated.handle);
      host.verify(updated.handle, readback);
      const next = join(root, 'plugins/cache/market/demo/1.1.0');
      expect(existsSync(next)).toBe(true);
      expect(readback.transition).toEqual({ requirement: 'restart', status: 'effective' });

      const rolled = await host.rollback(updated.handle);
      const restored = await host.readback(updated.handle);
      host.verifyRollback(updated.handle, restored);
      expect(rolled.changed).toBe(true);
      expect(existsSync(next)).toBe(false);
      expect(readFileSync(join(previous, 'plugin.json'), 'utf8')).toContain('"version":"1.0.0"');
    });
  });

  test('a failed registry write after staging an update leaves the slot available for verified rollback', async () => {
    await withClaude(async root => {
      const previous = seedInstall(root, locator, '1.0.0');
      const original = fingerprintTree(previous);
      const host = createClaudeCodeLifecycleHost();
      const { prepared } = await plan(host, updateSnapshot(root, 'registry-failure', '1.1.0', '4'.repeat(40)), 'update');
      const registry = join(root, 'plugins/installed_plugins.json');
      const registryBefore = readFileSync(registry, 'utf8');
      const now = Date.now;
      const timestamp = now();
      const blockedWrite = registry + '.plgnz-' + timestamp;
      mkdirSync(blockedWrite);
      let error: unknown;
      try {
        Date.now = () => timestamp;
        await host.apply(prepared);
      } catch (caught) {
        error = caught;
      } finally {
        Date.now = now;
        rmSync(blockedWrite, { recursive: true });
      }
      expect(String(error)).toContain(blockedWrite);
      await host.rollback(prepared.handle);
      host.verifyRollback(prepared.handle, await host.readback(prepared.handle));
      expect(existsSync(join(root, 'plugins/cache/market/demo/1.1.0'))).toBe(false);
      expect(fingerprintTree(previous)).toBe(original);
      expect(readFileSync(registry, 'utf8')).toBe(registryBefore);
    });
  });

  test('update rollback fails when the new cache slot is already gone', async () => {
    await withClaude(async (root) => {
      seedInstall(root, locator, '1.0.0');
      const host = createClaudeCodeLifecycleHost();
      const snapshot = updateSnapshot(root, 'missing-slot', '1.1.0', '5'.repeat(40), 'update');
      const updated = await activate(host, snapshot, 'update');
      rmSync(join(root, 'plugins/cache/market/demo/1.1.0'), { recursive: true, force: true });
      let message = '';
      try {
        await host.rollback(updated.handle);
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message.includes('cannot remove the updated cache slot')).toBe(true);
    });
  });

  test('writes Claude marketplace autoUpdate and does not claim a private marker', async () => {
    await withClaude(async (root) => {
      seedMarketplace(root, true);
      const host = createClaudeCodeLifecycleHost();
      const installed = await activate(host, updateSnapshot(root, 'autoupdate', '1.2.0', '6'.repeat(40), 'install'));
      const marketplaces = JSON.parse(readFileSync(join(root, 'plugins/known_marketplaces.json'), 'utf8')) as {
        market: { autoUpdate?: boolean };
      };
      const settings = JSON.parse(readFileSync(join(root, 'settings.json'), 'utf8')) as {
        extraKnownMarketplaces: { market: { autoUpdate?: boolean } };
      };
      expect(marketplaces.market.autoUpdate).toBe(false);
      expect(settings.extraKnownMarketplaces.market.autoUpdate).toBe(false);
      const readback = await host.readback(installed.handle);
      const marker = JSON.parse(readFileSync(join(readback.contentRoots[0]!.path, '.plgnz-lifecycle.json'), 'utf8')) as {
        autoUpdate?: boolean;
        route: string;
      };
      expect(marker).toEqual({ route: 'managed' });
      expect(installed.directiveIds).toContain('claude-code.auto-update');
    });
  });

  test('preparation leaves marketplace auto-update unchanged until apply', async () => {
    await withClaude(async (root) => {
      seedMarketplace(root, true);
      const host = createClaudeCodeLifecycleHost();
      await plan(host, updateSnapshot(root, 'prepare-only', '1.2.0', '7'.repeat(40), 'install'));
      expect(marketplaceAutoUpdate(root)).toBe(true);
      expect(settingsAutoUpdate(root)).toBe(true);
    });
  });

  test('rollback restores this plugin only and keeps a sibling edit', async () => {
    await withClaude(async (root) => {
      seedMarketplace(root, true);
      const registry = JSON.parse(readFileSync(join(root, 'plugins/installed_plugins.json'), 'utf8')) as {
        plugins: Record<string, Array<{ scope: string; installPath: string; version: string; gitCommitSha: string }>>;
      };
      registry.plugins['other@elsewhere'] = [{
        scope: 'user',
        installPath: '/tmp/other',
        version: '0.1.0',
        gitCommitSha: 'a'.repeat(40),
      }];
      writeFileSync(join(root, 'plugins/installed_plugins.json'), `${JSON.stringify(registry)}\n`);
      const host = createClaudeCodeLifecycleHost();
      const installed = await activate(host, updateSnapshot(root, 'sibling', '1.2.0', '8'.repeat(40), 'install'));
      const settings = JSON.parse(readFileSync(join(root, 'settings.json'), 'utf8')) as {
        theme: string;
        enabledPlugins: Record<string, boolean>;
      };
      settings.theme = 'light';
      settings.enabledPlugins['third@market'] = true;
      writeFileSync(join(root, 'settings.json'), `${JSON.stringify(settings)}\n`);
      const liveRegistry = JSON.parse(readFileSync(join(root, 'plugins/installed_plugins.json'), 'utf8')) as {
        plugins: Record<string, Array<{ version: string }>>;
      };
      const sibling = liveRegistry.plugins['other@elsewhere']?.[0];
      if (sibling === undefined) throw new Error('sibling Claude registry row disappeared');
      sibling.version = '0.2.0';
      writeFileSync(join(root, 'plugins/installed_plugins.json'), `${JSON.stringify(liveRegistry)}\n`);
      const markets = JSON.parse(readFileSync(join(root, 'plugins/known_marketplaces.json'), 'utf8')) as {
        market: { autoUpdate?: boolean };
        elsewhere?: { note?: string; autoUpdate?: boolean };
      };
      markets.elsewhere = { autoUpdate: false, note: 'kept' };
      writeFileSync(join(root, 'plugins/known_marketplaces.json'), `${JSON.stringify(markets)}\n`);

      await host.rollback(installed.handle);

      const restoredSettings = JSON.parse(readFileSync(join(root, 'settings.json'), 'utf8')) as {
        theme: string;
        enabledPlugins: Record<string, boolean>;
        extraKnownMarketplaces: { market: { autoUpdate?: boolean } };
      };
      const restoredRegistry = JSON.parse(readFileSync(join(root, 'plugins/installed_plugins.json'), 'utf8')) as {
        plugins: Record<string, Array<{ version: string }>>;
      };
      const restoredMarkets = JSON.parse(readFileSync(join(root, 'plugins/known_marketplaces.json'), 'utf8')) as {
        market: { autoUpdate?: boolean };
        elsewhere?: { note?: string; autoUpdate?: boolean };
      };
      expect(restoredSettings.theme).toBe('light');
      expect(restoredSettings.enabledPlugins['third@market']).toBe(true);
      expect(restoredRegistry.plugins['other@elsewhere']?.[0]?.version).toBe('0.2.0');
      expect(restoredRegistry.plugins['demo@market']).toBeUndefined();
      expect(marketplaceAutoUpdate(root)).toBe(true);
      expect(restoredMarkets.elsewhere?.note).toBe('kept');
      expect(restoredMarkets.elsewhere?.autoUpdate).toBe(false);
      expect(restoredSettings.extraKnownMarketplaces.market.autoUpdate).toBe(true);
    });
  });

  test('installs two plugins from one source and turns auto-update off', async () => {
    await withClaude(async (root) => {
      seedMarketplace(root, true);
      const host = createClaudeCodeLifecycleHost();
      await activate(host, updateSnapshot(root, 'source-demo', '1.2.0', '9'.repeat(40), 'install'));
      const markets = JSON.parse(readFileSync(join(root, 'plugins/known_marketplaces.json'), 'utf8')) as {
        market: { autoUpdate?: boolean };
      };
      markets.market.autoUpdate = true;
      writeFileSync(join(root, 'plugins/known_marketplaces.json'), `${JSON.stringify(markets)}\n`);
      const settings = JSON.parse(readFileSync(join(root, 'settings.json'), 'utf8')) as {
        extraKnownMarketplaces: { market: { autoUpdate?: boolean } };
      };
      settings.extraKnownMarketplaces.market.autoUpdate = true;
      writeFileSync(join(root, 'settings.json'), `${JSON.stringify(settings)}\n`);

      const second = await activate(host, updateSnapshot(root, 'source-other', '1.3.0', 'a'.repeat(40), 'install', [], 'other'));
      expect(existsSync(join(root, 'plugins/cache/market/demo/1.2.0'))).toBe(true);
      expect(existsSync(join(root, 'plugins/cache/market/other/1.3.0'))).toBe(true);
      expect(marketplaceAutoUpdate(root)).toBe(false);
      expect(settingsAutoUpdate(root)).toBe(false);
      expect(second.directiveIds).toContain('claude-code.auto-update');
    });
  });

  test('gaps auto-update control when another plugin shares the marketplace', async () => {
    await withClaude(async (root) => {
      seedMarketplace(root, true);
      const registry = JSON.parse(readFileSync(join(root, 'plugins/installed_plugins.json'), 'utf8')) as {
        plugins: Record<string, unknown[]>;
      };
      registry.plugins['other@market'] = [{
        scope: 'user',
        installPath: '/tmp/other',
        version: '0.1.0',
        gitCommitSha: 'b'.repeat(40),
      }];
      writeFileSync(join(root, 'plugins/installed_plugins.json'), `${JSON.stringify(registry)}\n`);
      const host = createClaudeCodeLifecycleHost();
      const decision = await decideActivation(host, updateSnapshot(root, 'shared-market', '1.2.0', '9'.repeat(40), 'install'));
      expect(decision.kind).toBe('capability-gap');
      if (decision.kind !== 'capability-gap') throw new Error('expected an auto-update capability gap');
      expect(decision.gaps.some((gap) => gap.capabilityId === 'auto-update-control' && gap.code === 'capability.unsupported')).toBe(true);
      expect(marketplaceAutoUpdate(root)).toBe(true);
      expect(settingsAutoUpdate(root)).toBe(true);
      expect(existsSync(join(root, 'plugins/cache/market/demo'))).toBe(false);
    });
  });

  test('apply refuses when the Claude version changes after planning', async () => {
    await withClaude(async (root) => {
      const host = createClaudeCodeLifecycleHost();
      const planned = await plan(host, updateSnapshot(root, 'drift', '1.2.0', 'c'.repeat(40), 'install'));
      binary(root, '9.9.9 (Claude Code)\n');
      let message = '';
      try {
        await host.apply(planned.prepared);
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message.includes('refusing mutation')).toBe(true);
      expect(await host.probeVersion(claudeTarget)).toEqual({
        kind: 'detected',
        version: '2.1.295',
        probeId: 'claude-code-cli-2.1.295',
      });
    });
  });
});

test('Claude fresh foreign catalog entry drift blocks before any native write', async () => {
  await withClaude(async root => {
    const initial = updateSnapshot(root, 'entry-first-write-proof', '1.0.0', 'c'.repeat(40), 'install');
    const sourceRoot = initial.snapshotRoot;
    mkdirSync(join(initial.packageRoot, '.claude-plugin'), { recursive: true });
    writeFileSync(join(initial.packageRoot, '.claude-plugin/plugin.json'), '{"name":"demo","version":"1.0.0","skills":"./skills/"}');
    const catalogFile = join(sourceRoot, '.claude-plugin/marketplace.json');
    mkdirSync(join(sourceRoot, '.claude-plugin'), { recursive: true });
    const document = { name: 'market', owner: { name: 'foreign' }, plugins: [{ name: 'demo', source: './packages/demo', metadata: { exact: 'first' } }] };
    writeFileSync(catalogFile, JSON.stringify(document));
    mkdirSync(join(root, 'plugins'), { recursive: true });
    writeFileSync(join(root, 'plugins/known_marketplaces.json'), JSON.stringify({ market: { source: { source: 'directory', path: sourceRoot }, installLocation: sourceRoot, autoUpdate: false, lastUpdated: '' } }));
    const scope = createDeploymentScopeIdentity({ kind: 'local', locator: sourceRoot }, claudeTarget);
    const packageFingerprint = fingerprintTree(initial.packageRoot);
    const snapshot = createFrozenPackageSnapshot({ ...initial, scopeId: scope.id, sourceType: 'local', nativeGit: undefined, snapshotFingerprint: fingerprintTree(sourceRoot), packageFingerprint, inventory: { ...initial.inventory, package: { ...initial.inventory.package, fingerprint: packageFingerprint } } });
    const host = createClaudeCodeLifecycleHost();
    const planned = await plan(host, snapshot);
    document.plugins[0]!.metadata.exact = 'changed';
    writeFileSync(catalogFile, JSON.stringify(document));
    const before = fingerprintTree(root);
    let error: unknown;
    try { await host.apply(planned.prepared); } catch (caught) { error = caught; }
    expect(String(error)).toContain('selected foreign catalog entry changed');
    expect(fingerprintTree(root)).toBe(before);
    expect(existsSync(join(root, 'plugins/installed_plugins.json'))).toBe(false);
    expect(existsSync(join(root, 'plugins/cache'))).toBe(false);
    expect(existsSync(join(root, 'settings.json'))).toBe(false);
  });
});

test('Claude global registry drift blocks apply and readback but does not overwrite it during rollback', async () => {
  await withClaude(async root => {
    const host = createClaudeCodeLifecycleHost();
    const installed = await activate(host, updateSnapshot(root, 'global-valid-first', '1.0.0', 'c'.repeat(40), 'install'));
    const update = await plan(host, updateSnapshot(root, 'global-before-drift', '1.0.0', 'd'.repeat(40), 'update'), 'update');
    const file = join(root, 'plugins/known_marketplaces.json');
    const known = JSON.parse(readFileSync(file, 'utf8'));
    const foreign = { source: { source: 'directory', path: root }, installLocation: root, lastUpdated: null, metadata: { retained: true } };
    known.foreign = foreign;
    writeFileSync(file, JSON.stringify(known));
    const before = fingerprintTree(root);
    let applyError: unknown, readbackError: unknown;
    try { await host.apply(update.prepared); } catch (error) { applyError = error; }
    try { await host.readback(installed.handle); } catch (error) { readbackError = error; }
    expect(String(applyError)).toContain('foreign.lastUpdated');
    expect(String(readbackError)).toContain('foreign.lastUpdated');
    expect(fingerprintTree(root)).toBe(before);
    await host.rollback(installed.handle);
    expect(JSON.parse(readFileSync(file, 'utf8')).foreign).toEqual(foreign);
  });
});

test('Claude foreign catalog binds the whole selected entry but not unrelated marketplace metadata', async () => {
  await withClaude(async root => {
    const initial = updateSnapshot(root, 'entry-readback-proof', '1.0.0', 'c'.repeat(40), 'install');
    const sourceRoot = initial.snapshotRoot;
    mkdirSync(join(initial.packageRoot, '.claude-plugin'), { recursive: true });
    writeFileSync(join(initial.packageRoot, '.claude-plugin/plugin.json'), '{"name":"demo","version":"1.0.0","skills":"./skills/"}');
    const catalogFile = join(sourceRoot, '.claude-plugin/marketplace.json');
    mkdirSync(join(sourceRoot, '.claude-plugin'), { recursive: true });
    writeFileSync(catalogFile, JSON.stringify({ name: 'market', owner: { name: 'foreign' }, plugins: [{ name: 'demo', source: './packages/demo', metadata: { exact: 'first' } }] }));
    mkdirSync(join(root, 'plugins'), { recursive: true });
    writeFileSync(join(root, 'plugins/known_marketplaces.json'), JSON.stringify({ market: { source: { source: 'directory', path: sourceRoot }, installLocation: sourceRoot, autoUpdate: false, lastUpdated: '' } }));
    const scope = createDeploymentScopeIdentity({ kind: 'local', locator: sourceRoot }, claudeTarget);
    const packageFingerprint = fingerprintTree(initial.packageRoot);
    const snapshot = createFrozenPackageSnapshot({ ...initial, scopeId: scope.id, sourceType: 'local', nativeGit: undefined, snapshotFingerprint: fingerprintTree(sourceRoot), packageFingerprint, inventory: { ...initial.inventory, package: { ...initial.inventory.package, fingerprint: packageFingerprint } } });
    const host = createClaudeCodeLifecycleHost();
    const planned = await plan(host, snapshot);
    const document = JSON.parse(readFileSync(catalogFile, 'utf8'));
    document.plugins.push({ name: 'foreign', source: './unrelated', metadata: { retained: true } });
    document.description = 'foreign marketplace description';
    writeFileSync(catalogFile, JSON.stringify(document));
    const installed = await host.apply(planned.prepared);
    expect(JSON.parse(readFileSync(catalogFile, 'utf8'))).toEqual(document);
    host.verify(installed.handle, await host.readback(installed.handle));

    document.plugins[0].metadata.exact = 'changed';
    writeFileSync(catalogFile, JSON.stringify(document));
    const observed = await host.readback(installed.handle);
    expect(observed.activation).toBe('active');
    let rejected = false;
    try { host.verify(installed.handle, observed); } catch { rejected = true; }
    expect(rejected).toBe(true);
  });
});

function seedMarketplace(root: string, autoUpdate: boolean): void {
  const catalog = join(root, 'plugins/marketplaces/.plgnz-market');
  mkdirSync(join(catalog, '.claude-plugin'), { recursive: true });
  writeFileSync(join(catalog, '.plgnz-install.json'), JSON.stringify({ source: 'plgnz-wrapper', pluginId: 'marketplace@market', fingerprint: '' }));
  writeFileSync(join(catalog, '.claude-plugin/marketplace.json'), JSON.stringify({ name: 'market', owner: { name: 'plgnz' }, plugins: [] }));
  mkdirSync(join(root, 'plugins'), { recursive: true });
  writeFileSync(join(root, 'plugins/installed_plugins.json'), `${JSON.stringify({ version: 2, plugins: {} })}\n`);
  writeFileSync(join(root, 'plugins/known_marketplaces.json'), `${JSON.stringify({
    market: { source: { source: 'directory', path: catalog }, installLocation: catalog, autoUpdate, lastUpdated: '' },
  })}\n`);
  writeFileSync(join(root, 'settings.json'), `${JSON.stringify({
    theme: 'dark',
    enabledPlugins: {},
    extraKnownMarketplaces: {
      market: { source: { source: 'directory', path: catalog }, autoUpdate },
    },
  })}\n`);
}

function marketplaceAutoUpdate(root: string): boolean | undefined {
  const parsed = JSON.parse(readFileSync(join(root, 'plugins/known_marketplaces.json'), 'utf8')) as {
    market: { autoUpdate?: boolean };
  };
  return parsed.market.autoUpdate;
}

function settingsAutoUpdate(root: string): boolean | undefined {
  const parsed = JSON.parse(readFileSync(join(root, 'settings.json'), 'utf8')) as {
    extraKnownMarketplaces: { market: { autoUpdate?: boolean } };
  };
  return parsed.extraKnownMarketplaces.market.autoUpdate;
}

async function decideActivation(host: LifecycleHostAdapter, snapshot: FrozenPackageSnapshot, operation: 'install' | 'update' = 'install') {
  const version = await host.probeVersion(claudeTarget);
  const observed = await host.observeTarget(claudeTarget);
  const pins = createResolvedLifecyclePins([]);
  const projection = await host.observeNativeProjection({
    targetObservation: observed,
    operation,
    snapshot,
    pins,
  });
  return host.decideRoute({
    target: claudeTarget,
    operationId: snapshot.operationId,
    attemptId: snapshot.attemptId,
    scopeId: snapshot.scopeId,
    packageName: snapshot.packageName,
    nativeId: snapshot.nativeId,
    version,
    sourceType: snapshot.sourceType,
    targetObservation: observed,
    nativeScope: await host.observeNativeMutationScope({
      targetObservation: observed,
      operation,
      packageName: snapshot.packageName,
      nativeId: snapshot.nativeId,
      sourceType: snapshot.sourceType,
    }),
    nativeProjection: projection,
    planCoverage: createLifecyclePlanCoverage(observed, [{
      nativeId: snapshot.nativeId,
      operationId: snapshot.operationId,
      operation,
      mutationGroupId: `group-${snapshot.attemptId}`,
      authorization: operation === 'install' ? 'planned-create' : 'observed-owned',
    }]),
    operation,
    snapshot,
    pins,
  });
}

async function plan(host: LifecycleHostAdapter, snapshot: FrozenPackageSnapshot, operation: 'install' | 'update' = 'install') {
  const decision = await decideActivation(host, snapshot, operation);
  if (decision.kind !== 'selected' || decision.route !== 'managed') {
    throw new Error(`expected managed ${operation}, got ${decision.kind}`);
  }
  const pins = createResolvedLifecyclePins([]);
  const staged = await host.stageActivation({ selection: decision, snapshot, pins });
  const directed = await host.applyLifecycleDirectives(staged);
  const pinned = await host.applyPins(directed);
  const prepared = await host.sealActivation(pinned);
  return { prepared, directiveIds: directed.directiveIds };
}

async function activate(host: LifecycleHostAdapter, snapshot: FrozenPackageSnapshot, operation: 'install' | 'update' = 'install') {
  const planned = await plan(host, snapshot, operation);
  const receipt = await host.apply(planned.prepared);
  return { ...receipt, directiveIds: planned.directiveIds };
}

async function retire(
  host: LifecycleHostAdapter,
  observed: Awaited<ReturnType<LifecycleHostAdapter['observeTarget']>>,
  installed: TargetInstallationData,
) {
  if (installed.ownership.kind !== 'owned' || installed.installedFingerprint === null || installed.source === null) {
    throw new Error('installed Claude package is not owned');
  }
  const version = await host.probeVersion(claudeTarget);
  const operationId = 'op-retire-data';
  const attemptId = 'retire-data';
  const activation = recorded(installed);
  const projection = await host.observeNativeProjection({
    targetObservation: observed,
    operation: 'retire',
    operationId,
    attemptId,
    activation,
  });
  const decision = host.decideRoute({
    target: claudeTarget,
    operationId,
    attemptId,
    scopeId: 'scope-demo',
    packageName: 'demo',
    nativeId: 'demo@market',
    version,
    sourceType: 'git',
    targetObservation: observed,
    nativeScope: await host.observeNativeMutationScope({
      targetObservation: observed,
      operation: 'retire',
      packageName: 'demo',
      nativeId: 'demo@market',
      sourceType: 'git',
    }),
    nativeProjection: projection,
    planCoverage: createLifecyclePlanCoverage(observed, [{
      nativeId: 'demo@market',
      operationId,
      operation: 'retire',
      mutationGroupId: 'group-retire-data',
      authorization: 'observed-owned',
    }]),
    operation: 'retire',
    activation,
  });
  if (decision.kind !== 'selected' || decision.route !== 'managed') {
    throw new Error(`expected managed retire, got ${decision.kind}`);
  }
  const prepared = await host.prepareRetirement({
    operationId,
    attemptId,
    action: 'remove',
    selection: decision,
    activation,
  });
  return host.retire(prepared);
}

function updateSnapshot(
  root: string,
  attemptId: string,
  version: string,
  revision: string,
  action: 'install' | 'update' = 'update',
  requiredSemantics: PackageSemanticInventory['requiredSemantics'] = [],
  packageName = 'demo',
  invocationPolicies: PackageSemanticInventory['invocationPolicies'] = [],
  componentDefinitions: PackageSemanticInventory['componentDefinitions'] = [],
) {
  const snapshotRoot = join(root, `snapshot-${attemptId}`);
  const packageRoot = join(snapshotRoot, 'packages', packageName);
  mkdirSync(packageRoot, { recursive: true });
  writeFileSync(join(packageRoot, 'plugin.json'), `${JSON.stringify({ name: packageName, version })}\n`);
  const packageFingerprint = fingerprintTree(packageRoot);
  const inventory: PackageSemanticInventory = {
    schemaVersion: 1,
    package: { name: packageName, version, fingerprint: packageFingerprint },
    components: { skills: [], mcp: [], hooks: [], commands: [], agents: [], resources: [], permissionsPreprocessing: [] },
    componentDefinitions,
    invocationPolicies,
    componentInvocationPolicies: [],
    autoUpdate: [],
    manifestPaths: [],
    hookDeclarations: [],
    requiredSemantics,
  };
  return createFrozenPackageSnapshot({
    operationId: `op-${attemptId}`,
    attemptId,
    scopeId: 'scope-demo',
    target: claudeTarget,
    action,
    packageName,
    nativeId: `${packageName}@market`,
    sourceType: 'git',
    immutableRevision: revision,
    snapshotRoot,
    packageRoot,
    relativePackagePath: join('packages', packageName),
    snapshotFingerprint: fingerprintTree(snapshotRoot),
    packageFingerprint,
    nativeGit: { locator, resolvedRevision: revision },
    inventory,
  });
}

test('unmanaged Claude install with symlinked .claude-plugin survives inventory and does not block sibling sync', async () => {
  await withClaude(async (root) => {
    const externalTarget = join(root, 'external-xcode-plugin/.claude-plugin');
    mkdirSync(externalTarget, { recursive: true });
    writeFileSync(join(externalTarget, 'plugin.json'), '{"name":"xcode","version":"1.0.0"}');

    const unmanagedInstall = resolve(root, 'plugins/cache/claude-plugins-official/xcode/1.0.0');
    mkdirSync(unmanagedInstall, { recursive: true });
    symlinkSync(externalTarget, join(unmanagedInstall, '.claude-plugin'));

    mkdirSync(join(root, 'plugins'), { recursive: true });
    writeFileSync(join(root, 'plugins/installed_plugins.json'), JSON.stringify({
      version: 2,
      plugins: {
        'xcode@claude-plugins-official': [{
          scope: 'user',
          installPath: unmanagedInstall,
          version: '1.0.0',
        }],
      },
    }, null, 2));
    writeFileSync(join(root, 'settings.json'), JSON.stringify({
      enabledPlugins: { 'xcode@claude-plugins-official': true },
    }));

    const host = createClaudeCodeLifecycleHost();
    const observed = await host.observeTarget(claudeTarget);
    const xcode = observed.installations.find((entry) => entry.nativeId === 'xcode@claude-plugins-official');
    expect(xcode !== undefined).toBe(true);
    expect(xcode?.ownership).toEqual({ kind: 'unmanaged' });
    expect(typeof xcode?.installedFingerprint).toBe('string');
    expect(xcode?.installedFingerprint?.length).toBe(64);

    // Sibling owned plugin install succeeds cleanly without touching the unmanaged symlink
    const siblingSnapshot = updateSnapshot(root, 'unmanaged-symlink-sibling', '1.0.0', 'e'.repeat(40), 'install');
    await activate(host, siblingSnapshot);
    expect(lstatSync(join(unmanagedInstall, '.claude-plugin')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(unmanagedInstall, '.claude-plugin'))).toBe(externalTarget);
  });
});
