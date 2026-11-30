import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseLifecycleReport } from '../src/lifecycle-report';
import { withLifecycleCliHarness } from './lifecycle-cli-harness';

const metadata = { name: 'demo', version: '1.0.0', description: 'Native hook fixture' };
const codexManifest = { ...metadata, skills: './skills/', hooks: './hooks/codex.json', mcpServers: './mcp.json' };
const claudeManifest = { ...metadata, skills: './skills/', hooks: './hooks/claude.json' };
const command = [{ hooks: [{ type: 'command', command: 'true', timeout: 8 }] }];
const fixture = {
  'plugin.json': JSON.stringify(metadata),
  '.codex-plugin/plugin.json': JSON.stringify(codexManifest),
  '.claude-plugin/plugin.json': JSON.stringify(claudeManifest),
  'hooks/codex.json': JSON.stringify({ hooks: { UserPromptSubmit: command } }),
  'hooks/claude.json': JSON.stringify({ hooks: { SessionStart: command } }),
  'skills/demo/SKILL.md': '---\nname: demo\ndescription: Demo skill\n---\nHello\n',
  'mcp.json': JSON.stringify({ mcpServers: { demo: { command: 'demo-client', args: [] } } }),
};

for (const [target, binary, version] of [
  ['codex', 'codex', 'codex-cli 0.166.0'],
  ['claude-code', 'claude', '2.1.246 (Claude Code)'],
] as const) {
  test(`managed ${target} projects its own hook manifest through install, update and source-free retirement`, async () => {
    await withLifecycleCliHarness(harness => {
      harness.fakeNative(binary, Array.from({ length: 20 }, () => ({ args: ['--version'], stdout: version + '\n' })));
      const source = harness.source('native-hooks', fixture);
      const args = ['sync', source, '--target', target, '--json'];
      const cache = join(harness.storePath(target), 'plugins/cache/local/demo/1.0.0');
      const installed = harness.run(args);
      expect(parseLifecycleReport(JSON.parse(installed.stdout)).outcomes[0]?.action).toBe('install');
      expect(installed.exitCode).toBe(0);
      expect(existsSync(join(cache, 'plugin.json'))).toBe(target === 'claude-code');
      const projected = join(cache, target === 'codex' ? '.plugin/plugin.json' : 'plugin.json');
      expect(readFileSync(projected, 'utf8')).toBe(fixture['plugin.json']);
      const manifest = target === 'codex' ? '.codex-plugin/plugin.json' : '.claude-plugin/plugin.json';
      expect(JSON.parse(readFileSync(join(cache, manifest), 'utf8')).hooks).toBe(JSON.parse(fixture[manifest]).hooks);
      expect(readFileSync(join(source, 'plugin.json'), 'utf8')).toBe(fixture['plugin.json']);

      const skill = fixture['skills/demo/SKILL.md'] + 'Updated\n';
      writeFileSync(join(source, 'skills/demo/SKILL.md'), skill);
      const updated = harness.run(args);
      expect(updated.exitCode).toBe(0);
      expect(parseLifecycleReport(JSON.parse(updated.stdout)).outcomes[0]?.action).toBe('update');
      expect(readFileSync(join(cache, 'skills/demo/SKILL.md'), 'utf8')).toBe(skill);
      const repeat = harness.run(args);
      expect(repeat.exitCode).toBe(0);
      expect(parseLifecycleReport(JSON.parse(repeat.stdout)).summary.changed).toBe(false);

      const scope = parseLifecycleReport(JSON.parse(installed.stdout)).outcomes[0]!.scope.id;
      const data = join(harness.storePath(target), 'plugins/data/demo@local');
      mkdirSync(data, { recursive: true });
      writeFileSync(join(data, 'sentinel'), 'user data');
      rmSync(source, { recursive: true });
      const retireArgs = ['retire-source', scope, '--target', target, '--json'];
      expect(harness.run([...retireArgs, '--dry-run']).exitCode).toBe(0);
      const retired = harness.run(retireArgs);
      expect(retired.exitCode).toBe(0);
      expect(parseLifecycleReport(JSON.parse(retired.stdout)).outcomes[0]!.action).toBe('retire-orphan');
      expect(readFileSync(join(data, 'sentinel'), 'utf8')).toBe('user data');
    });
  }, 20_000);
}

test('Codex refuses foreign-only hooks, an unsupported own handler and conflicting canonical manifests', async () => {
  await withLifecycleCliHarness(harness => {
    harness.fakeNative('codex', Array.from({ length: 25 }, () => ({ args: ['--version'], stdout: 'codex-cli 0.166.0\n' })));
    for (const [name, changes, diagnostic] of [
      ['foreign-only', { '.codex-plugin/plugin.json': JSON.stringify(metadata) }, 'masked'],
      ['unsupported-handler', { 'hooks/codex.json': JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'prompt', prompt: 'check' }] }] } }) }, 'handler type'],
      ['conflicting-alternate', { '.plugin/plugin.json': JSON.stringify({ ...metadata, description: 'Other' }) }, 'Conflicting root and alternate'],
      ['canonical-extension', { 'plugin.json': JSON.stringify({ ...metadata, extension: true }) }, 'root plugin.json field'],
    ] as const) {
      const source = harness.source(name, { ...fixture, ...changes });
      const result = harness.run(['sync', source, '--target', 'codex', '--json']);
      expect(result.exitCode).toBe(1);
      const report = parseLifecycleReport(JSON.parse(result.stdout));
      const reasons = [report.summary.reason, ...report.outcomes.map(outcome => outcome.reason)];
      expect(reasons.map(reason => reason?.diagnostic).join(' ')).toContain(diagnostic);
      expect(existsSync(join(harness.storePath('codex'), 'plugins/cache/local/demo'))).toBe(false);
    }
  });
});
