import { expect, test } from 'bun:test';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseLifecycleReport } from '../src/lifecycle-report';
import { bytesToText, snapshotTree, withLifecycleCliHarness, type LifecycleCliHarness } from './lifecycle-cli-harness';

const skill = '---\nname: plain\ndescription: fixture\n---\n';
const demo = { 'plugin.json': '{"name":"demo","version":"1.0.0"}', 'skills/plain/SKILL.md': skill };

function binary(h: LifecycleCliHarness, host: string, response: string, policy = false) {
  const path = h.fakeBinPath(host === 'codex' ? 'codex' : 'claude');
  const banner = host === 'codex' ? 'codex-cli 0.201.0' : '2.1.400 (Claude Code)';
  writeFileSync(path, `#!/bin/sh
if [ "$1" = --version ]; then echo '${banner}'; exit; fi
[ "$HOME" = "$PWD" ] && [ -z "$OPEN_PLUGIN_HOME" ] || exit 2
case "$*" in
  "debug prompt-input "*)
    if [ "${policy}" = true ] && [ -f "$CODEX_HOME/plugins/cache/compat/plugnz-check/1.0.0/skills/manual/agents/openai.yaml" ]; then
      echo 'plugnz-check:ordinary'
    else
      echo '${response}'
    fi ;;
  "plugin details "*) echo '${response}' ;;
  "--print "*)
    [ "${policy}" = true ] || exit 1
    echo '{"response":{"subtype":"success","request_id":"initialize","response":{"commands":[{"name":"plugnz-check:ordinary"},{"name":"plugnz-check:manual"}]}}}'
    echo '{"response":{"subtype":"success","request_id":"get_context_usage","response":{"skills":{"skillFrontmatter":[{"name":"plugnz-check:ordinary"}]}}}}' ;;
  *) exit 3 ;;
esac
`);
  chmodSync(path, 0o755);
}

for (const host of ['codex', 'claude-code'] as const) {
  const output = host === 'codex' ? 'plugnz-check:ordinary' : 'Source: plugnz-check@compat\nSkills (1) ordinary';
  test(`${host}: unlisted CLI uses loader evidence for managed sync and same-version refresh`, async () => {
    await withLifecycleCliHarness(h => {
      binary(h, host, output);
      const source = h.source('demo', demo);
      const args = ['sync', source, '--target', host, '--json'];
      const first = h.run(args);
      expect(first.exitCode).toBe(0);
      expect(first.stderr).toContain('unlisted');
      expect(parseLifecycleReport(JSON.parse(first.stdout)).outcomes[0]!.route).toBe('managed');
      writeFileSync(join(source, 'skills/plain/SKILL.md'), skill + 'revised');
      const next = h.run(args);
      expect(next.exitCode).toBe(0);
      expect(parseLifecycleReport(JSON.parse(next.stdout)).outcomes[0]!.action).toBe('update');
      expect(Object.entries(next.stores[host].after.files).some(([path, bytes]) =>
        path.endsWith('/plain/SKILL.md') && bytesToText(bytes).includes('revised'))).toBe(true);
    });
  }, 20_000);

  test(`${host}: a version banner alone cannot authorize writes`, async () => {
    await withLifecycleCliHarness(h => {
      binary(h, host, 'no plugins');
      const failed = h.run(['sync', h.source('demo', demo), '--target', host, '--json']);
      expect(failed.exitCode).toBe(1);
      expect(failed.stderr).toContain('loader check failed');
      expect(parseLifecycleReport(JSON.parse(failed.stdout)).summary.mutationStarted).toBe(false);
      expect(failed.stores[host].after).toEqual(failed.stores[host].before);
    });
  });

  test(`${host}: a missing feature blocks only its package and warns once`, async () => {
    await withLifecycleCliHarness(h => {
      binary(h, host, output);
      const source = h.source('collection', {
        'marketplace.json': JSON.stringify({ name: 'fixture', plugins: ['ordinary', 'server'].map(name => ({ name, source: './' + name })) }),
        'ordinary/plugin.json': '{"name":"ordinary","version":"1.0.0"}',
        'ordinary/skills/plain/SKILL.md': skill,
        'server/plugin.json': '{"name":"server","version":"1.0.0"}',
        'server/mcp.json': '{"mcpServers":{"example":{"command":"example"}}}',
      });
      const result = h.run(['sync', source, '--target', host, '--json']);
      const report = parseLifecycleReport(JSON.parse(result.stdout));
      expect(result.exitCode).toBe(1);
      expect(result.stderr.match(/unlisted/g)).toHaveLength(1);
      expect(report.outcomes.some(row => row.reason?.capabilityId === 'mcp')).toBe(true);
      expect(Object.keys(result.stores[host].after.files).some(path => path.endsWith('/plain/SKILL.md'))).toBe(true);
      expect(Object.keys(result.stores[host].after.files).some(path => path.endsWith('/mcp.json'))).toBe(false);
    });
  }, 20_000);

  for (const policy of [false, true]) test(`${host}: manual-only requires positive policy evidence (observed: ${policy})`, async () => {
    await withLifecycleCliHarness(h => {
      binary(h, host, host === 'codex' ? 'plugnz-check:ordinary plugnz-check:manual'
        : 'Source: plugnz-check@compat\nSkills (2) ordinary, manual', policy);
      const source = h.source('demo', {
        ...demo, 'skills/restricted/SKILL.md': '---\nname: restricted\ndescription: explicit only\ndisable-model-invocation: true\n---\nTest.',
      });
      const result = h.run(['sync', source, '--target', host, '--json']);
      expect(result.exitCode).toBe(policy ? 0 : 1);
      const report = parseLifecycleReport(JSON.parse(result.stdout));
      expect(report.summary.mutationStarted).toBe(policy);
      if (!policy) {
        expect(report.outcomes[0]?.reason?.capabilityId).toBe('model-invocation-control');
        expect(result.stores[host].after).toEqual(result.stores[host].before);
      }
    });
  });
}

test('Claude loader uses the tested command directory and preserves native agent metadata', async () => {
  await withLifecycleCliHarness(h => {
    binary(h, 'claude-code', 'Source: plugnz-check@compat\nSkills (2) command-check, ordinary\nAgents (1) role-check');
    const agent = '---\nname: reviewer\ndescription: Review changes\nmodel: sonnet\n---\nReview.';
    const source = h.source('demo', { ...demo, 'commands/test.md': '---\ndescription: Check command\n---\nTest.', 'agents/reviewer.md': agent });
    const run = h.run(['sync', source, '--target', 'claude-code', '--json']);
    expect(run.exitCode).toBe(0);
    const files = Object.entries(run.stores['claude-code'].after.files);
    expect(files.some(([path, bytes]) => path.endsWith('/.claude-plugin/plugin.json')
      && JSON.parse(bytesToText(bytes)).commands === './.claude/commands/')).toBe(true);
    expect(files.some(([path, bytes]) => path.endsWith('/agents/reviewer.md') && bytesToText(bytes) === agent)).toBe(true);
  });
});

test('Claude repairs an existing file-list command projection once after a CLI upgrade', async () => {
  await withLifecycleCliHarness(h => {
    const source = h.source('demo', { ...demo, 'commands/test.md': '---\ndescription: Test\n---\nRun.' });
    const args = ['sync', source, '--target', 'claude-code', '--json'];
    const path = h.fakeBinPath('claude');
    writeFileSync(path, '#!/bin/sh\necho "2.1.296 (Claude Code)"\n');
    chmodSync(path, 0o755);
    expect(h.run(args).exitCode).toBe(0);
    binary(h, 'claude-code', 'Source: plugnz-check@compat\nSkills (2) command-check, ordinary');
    for (const action of ['update', 'unchanged']) {
      const next = h.run(args);
      expect(next.exitCode).toBe(0);
      expect(parseLifecycleReport(JSON.parse(next.stdout)).outcomes[0]?.action).toBe(action);
    }
  });
}, 20_000);

test('Claude accepts a matching registered command directory without rewriting the marketplace', async () => {
  await withLifecycleCliHarness(h => {
    binary(h, 'claude-code', 'Source: plugnz-check@compat\nSkills (2) command-check, ordinary');
    const source = h.source('market', {
      '.claude-plugin/marketplace.json': '{"name":"native","owner":{"name":"owner"},"plugins":[{"name":"demo","source":"./plugins/demo"}]}',
      'plugins/demo/plugin.json': demo['plugin.json'],
      'plugins/demo/.claude-plugin/plugin.json': '{"name":"demo","version":"1.0.0","commands":"./.claude/commands/"}',
      'plugins/demo/.claude/commands/check.md': '---\ndescription: Test\n---\nRun.',
    });
    h.writeHome({ '.claude/plugins/known_marketplaces.json': JSON.stringify({
      native: { source: { source: 'directory', path: source }, installLocation: source, lastUpdated: '' },
    }) });
    const before = snapshotTree(source);
    for (const action of ['install', 'unchanged']) {
      const result = h.run(['sync', source, '--target', 'claude-code', '--json']);
      expect(result.exitCode).toBe(0);
      expect(parseLifecycleReport(JSON.parse(result.stdout)).outcomes[0]?.action).toBe(action);
    }
    expect(snapshotTree(source)).toEqual(before);
  });
}, 20_000);
