import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/cli';
import { findConsumerProfile, hostCollapsesSkillNamespace } from '../src/consumer-profiles';
import { antigravity } from '../src/hosts/antigravity';
import { antigravityWriter } from '../src/hosts/antigravity-writer';
import { claudeCode } from '../src/hosts/claude-code';
import { claudeCodeWriter } from '../src/hosts/claude-code-writer';
import { codex } from '../src/hosts/codex';
import { codexWriter } from '../src/hosts/codex-writer';
import {
  extractSkillFrontmatterName,
  normalizeSkillNamespaceMode,
  parseSkillNamespaceMode,
  projectCollapsedSkillName,
  rewriteSkillFrontmatterName,
  shouldNamespaceSkills,
} from '../src/skill-namespace';
import { namespaceStagedSkills } from '../src/skill-namespace-write';
import { resolveSource } from '../src/source';
import { readLifecycleState, type InstallRecord } from '../src/state';
import { runUpdate } from '../src/update';
import { withHostEnvAsync } from './util';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createOmakasePluginFixture(root: string, options: {
  extraSkills?: Record<string, string>;
  codemodeBody?: string;
  disableModelInvocation?: boolean;
} = {}): string {
  const dir = join(root, 'omakase');
  mkdirSync(join(dir, 'skills', 'codemode', 'references'), { recursive: true });
  mkdirSync(join(dir, 'skills', 'codemode', 'scripts'), { recursive: true });
  mkdirSync(join(dir, 'skills', 'omakase-already'), { recursive: true });
  mkdirSync(join(dir, 'skills', 'omakase'), { recursive: true });
  writeFileSync(join(dir, 'plugin.json'), `${JSON.stringify({
    name: 'omakase',
    version: '1.0.0',
    description: 'Omakase test plugin',
  }, null, 2)}\n`);

  const codemodeBody = options.codemodeBody ?? '\n# Codemode\n\nUse `references/guide.md` and `scripts/run.sh`.\n';
  const invocationLine = options.disableModelInvocation === false ? '' : 'disable-model-invocation: true\n';
  writeFileSync(
    join(dir, 'skills', 'codemode', 'SKILL.md'),
    `---\nname: codemode\ndescription: >\n  Run Omakase strict TypeScript cells\n  for repository research.\n${invocationLine}metadata:\n  name: nested-metadata-name\n  owner: omakase\n---\n${codemodeBody}`,
  );
  writeFileSync(join(dir, 'skills', 'codemode', 'references', 'guide.md'), '# Guide\nExact sibling content.\n');
  const scriptPath = join(dir, 'skills', 'codemode', 'scripts', 'run.sh');
  writeFileSync(scriptPath, '#!/bin/sh\necho ok\n');
  chmodSync(scriptPath, 0o755);

  writeFileSync(
    join(dir, 'skills', 'omakase-already', 'SKILL.md'),
    '---\nname: omakase-already\ndescription: Already prefixed skill\n---\n\nKeep single prefix.\n',
  );
  writeFileSync(
    join(dir, 'skills', 'omakase', 'SKILL.md'),
    '---\nname: omakase\ndescription: Exact plugin name skill\n---\n\nKeep exact plugin name.\n',
  );

  for (const [skillDir, content] of Object.entries(options.extraSkills ?? {})) {
    mkdirSync(join(dir, 'skills', skillDir), { recursive: true });
    writeFileSync(join(dir, 'skills', skillDir, 'SKILL.md'), content);
  }
  return dir;
}

async function runCliCapture(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const origLog = console.log;
  const origErr = console.error;
  const out: string[] = [];
  const err: string[] = [];
  console.log = (...args: unknown[]) => out.push(args.map(String).join(' '));
  console.error = (...args: unknown[]) => err.push(args.map(String).join(' '));
  try {
    const code = await main(argv);
    return { code, stdout: out.join('\n'), stderr: err.join('\n') };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

describe('skill-namespace pure helpers', () => {
  test('projectCollapsedSkillName prefixes bare names and is idempotent', () => {
    expect(projectCollapsedSkillName('omakase', 'codemode')).toBe('omakase-codemode');
    expect(projectCollapsedSkillName('omakase', 'omakase-codemode')).toBe('omakase-codemode');
    expect(projectCollapsedSkillName('omakase', 'omakase')).toBe('omakase');
    expect(projectCollapsedSkillName('csuite', 'rsi-loop')).toBe('csuite-rsi-loop');
    expect(projectCollapsedSkillName('csuite', 'csuite-rsi-loop')).toBe('csuite-rsi-loop');
  });

  test('normalizeSkillNamespaceMode, parseSkillNamespaceMode, and shouldNamespaceSkills', () => {
    expect(normalizeSkillNamespaceMode(undefined)).toBe('never');
    expect(normalizeSkillNamespaceMode(false)).toBe('never');
    expect(normalizeSkillNamespaceMode(true)).toBe('auto');
    expect(normalizeSkillNamespaceMode('auto')).toBe('auto');
    expect(normalizeSkillNamespaceMode('always')).toBe('always');
    expect(normalizeSkillNamespaceMode('never')).toBe('never');

    expect(parseSkillNamespaceMode('auto')).toBe('auto');
    expect(parseSkillNamespaceMode('always')).toBe('always');
    expect(parseSkillNamespaceMode('never')).toBe('never');
    expect(parseSkillNamespaceMode('bogus')).toBeUndefined();
    expect(parseSkillNamespaceMode('')).toBeUndefined();

    expect(shouldNamespaceSkills(undefined, true)).toBe(false);
    expect(shouldNamespaceSkills(false, true)).toBe(false);
    expect(shouldNamespaceSkills('never', true)).toBe(false);
    expect(shouldNamespaceSkills(true, true)).toBe(true);
    expect(shouldNamespaceSkills('auto', true)).toBe(true);
    expect(shouldNamespaceSkills(true, false)).toBe(false);
    expect(shouldNamespaceSkills('auto', false)).toBe(false);
    expect(shouldNamespaceSkills('always', false)).toBe(true);
    expect(shouldNamespaceSkills('always', true)).toBe(true);
  });

  test('rewriteSkillFrontmatterName edits only top-level name and preserves everything else verbatim', () => {
    const raw = [
      '---',
      'metadata:',
      '  name: keep-nested-name',
      '  version: "2.0"',
      'name: "codemode"',
      'description: >',
      '  Multiline folded description',
      '  with preserved indentation.',
      'disable-model-invocation: true',
      '# comment preserved',
      '---',
      '',
      '# Skill Title',
      '',
      'Body with `name: codemode` inside markdown stays untouched.',
      '',
    ].join('\n');

    expect(extractSkillFrontmatterName(raw)).toBe('codemode');
    const rewritten = rewriteSkillFrontmatterName(raw, 'omakase-codemode');
    expect(rewritten).toContain('  name: keep-nested-name\n');
    expect(rewritten).toContain('\nname: omakase-codemode\n');
    expect(rewritten).toContain('description: >\n  Multiline folded description\n  with preserved indentation.\n');
    expect(rewritten).toContain('disable-model-invocation: true\n');
    expect(rewritten).toContain('# comment preserved\n');
    expect(rewritten).toContain('Body with `name: codemode` inside markdown stays untouched.\n');
    expect(extractSkillFrontmatterName(rewritten)).toBe('omakase-codemode');

    // Idempotent when already matching
    expect(rewriteSkillFrontmatterName(rewritten, 'omakase-codemode')).toBe(rewritten);
  });

  test('rewriteSkillFrontmatterName handles multiline YAML name, missing name, CRLF, and missing frontmatter', () => {
    const multilineName = '---\r\nname: >-\r\n  codemode\r\n\r\ndescription: kept\r\n---\r\nBody\r\n';
    expect(rewriteSkillFrontmatterName(multilineName, 'omakase-codemode'))
      .toBe('---\r\nname: omakase-codemode\r\n\r\ndescription: kept\r\n---\r\nBody\r\n');

    const missingName = '---\ndescription: no name field\ndisable-model-invocation: true\n---\nBody\n';
    expect(rewriteSkillFrontmatterName(missingName, 'omakase-codemode'))
      .toBe('---\nname: omakase-codemode\ndescription: no name field\ndisable-model-invocation: true\n---\nBody\n');

    const noFrontmatter = '# Plain skill body\n';
    expect(rewriteSkillFrontmatterName(noFrontmatter, 'omakase-codemode'))
      .toBe('---\nname: omakase-codemode\n---\n# Plain skill body\n');
  });

  test('host metadata marks antigravity as collapsing skill namespaces and claude-code/codex as false', () => {
    expect(findConsumerProfile('antigravity')?.collapsesSkillNamespace).toBe(true);
    expect(antigravity.collapsesSkillNamespace).toBe(true);
    expect(hostCollapsesSkillNamespace('antigravity')).toBe(true);

    expect(findConsumerProfile('claude-code')?.collapsesSkillNamespace).toBe(false);
    expect(claudeCode.collapsesSkillNamespace).toBe(false);
    expect(hostCollapsesSkillNamespace('claude-code')).toBe(false);

    expect(findConsumerProfile('codex')?.collapsesSkillNamespace).toBe(false);
    expect(codex.collapsesSkillNamespace).toBe(false);
    expect(hostCollapsesSkillNamespace('codex')).toBe(false);
  });
});

describe('namespaceStagedSkills filesystem staging', () => {
  test('renames directories, falls back to directory name when frontmatter name is absent, and fails cleanly on collision', () => {
    const tmp = makeTempDir('plugnz-ns-stage-');
    try {
      const stage = createOmakasePluginFixture(tmp, {
        extraSkills: {
          'dir-only': '---\ndescription: Skill without explicit name\n---\n\nDir body.\n',
        },
      });
      namespaceStagedSkills(stage, 'omakase');

      expect(existsSync(join(stage, 'skills', 'codemode'))).toBe(false);
      expect(existsSync(join(stage, 'skills', 'omakase-codemode', 'SKILL.md'))).toBe(true);
      expect(readFileSync(join(stage, 'skills', 'omakase-codemode', 'references', 'guide.md'), 'utf8'))
        .toBe('# Guide\nExact sibling content.\n');
      expect(statSync(join(stage, 'skills', 'omakase-codemode', 'scripts', 'run.sh')).mode & 0o111).toBeGreaterThan(0);
      expect(existsSync(join(stage, 'skills', 'omakase-already', 'SKILL.md'))).toBe(true);
      expect(existsSync(join(stage, 'skills', 'omakase-omakase-already'))).toBe(false);
      expect(existsSync(join(stage, 'skills', 'omakase', 'SKILL.md'))).toBe(true);
      expect(existsSync(join(stage, 'skills', 'omakase-dir-only', 'SKILL.md'))).toBe(true);
      expect(extractSkillFrontmatterName(readFileSync(join(stage, 'skills', 'omakase-dir-only', 'SKILL.md'), 'utf8')))
        .toBe('omakase-dir-only');

      // Collision detection before any disk mutation
      const collisionDir = createOmakasePluginFixture(join(tmp, 'collision'), {
        extraSkills: {
          'omakase-codemode': '---\nname: omakase-codemode\ndescription: Collides with projected codemode\n---\n\nCollision.\n',
        },
      });
      expect(() => namespaceStagedSkills(collisionDir, 'omakase')).toThrow(/Skill namespace collision in plugin 'omakase'/);
      // Original directory was not mutated before failure
      expect(existsSync(join(collisionDir, 'skills', 'codemode', 'SKILL.md'))).toBe(true);
      expect(extractSkillFrontmatterName(readFileSync(join(collisionDir, 'skills', 'codemode', 'SKILL.md'), 'utf8')))
        .toBe('codemode');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('host writer programmatic namespaceSkills behavior', () => {
  test('antigravityWriter: never/omitted keeps bare; auto/true prefixes idempotently; always prefixes; collision fails cleanly', async () => {
    await withHostEnvAsync('cursor', async (home) => {
      mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
      const pluginDir = createOmakasePluginFixture(join(home, 'src'));
      const resolved = resolveSource(pluginDir);
      const plugin = resolved.plugins[0]!;
      const installedRoot = join(home, '.gemini', 'config', 'plugins', 'omakase');

      // Default (omitted) -> bare
      await antigravityWriter.add(plugin, resolved);
      expect(existsSync(join(installedRoot, 'skills', 'codemode', 'SKILL.md'))).toBe(true);
      expect(existsSync(join(installedRoot, 'skills', 'omakase-codemode'))).toBe(false);
      expect(extractSkillFrontmatterName(readFileSync(join(installedRoot, 'skills', 'codemode', 'SKILL.md'), 'utf8')))
        .toBe('codemode');

      // Explicit 'never' -> still bare and unchanged
      expect(await antigravityWriter.add(plugin, resolved, { namespaceSkills: 'never' })).toBe('unchanged');
      expect(existsSync(join(installedRoot, 'skills', 'codemode', 'SKILL.md'))).toBe(true);

      // 'auto' (and boolean true) -> prefixes collapsed skills and preserves metadata/body/siblings
      expect(await antigravityWriter.add(plugin, resolved, { namespaceSkills: 'auto' })).toBeUndefined();
      expect(existsSync(join(installedRoot, 'skills', 'codemode'))).toBe(false);
      expect(existsSync(join(installedRoot, 'skills', 'omakase-codemode', 'SKILL.md'))).toBe(true);
      const stagedSkill = readFileSync(join(installedRoot, 'skills', 'omakase-codemode', 'SKILL.md'), 'utf8');
      expect(stagedSkill).toContain('name: omakase-codemode\n');
      expect(stagedSkill).toContain('disable-model-invocation: true\n');
      expect(stagedSkill).toContain('description: >\n  Run Omakase strict TypeScript cells\n  for repository research.\n');
      expect(stagedSkill).toContain('  name: nested-metadata-name\n');
      expect(readFileSync(join(installedRoot, 'skills', 'omakase-codemode', 'references', 'guide.md'), 'utf8'))
        .toBe('# Guide\nExact sibling content.\n');
      expect(statSync(join(installedRoot, 'skills', 'omakase-codemode', 'scripts', 'run.sh')).mode & 0o111).toBeGreaterThan(0);
      // Idempotent on already-prefixed and plugin-named skills
      expect(existsSync(join(installedRoot, 'skills', 'omakase-already', 'SKILL.md'))).toBe(true);
      expect(existsSync(join(installedRoot, 'skills', 'omakase-omakase-already'))).toBe(false);
      expect(existsSync(join(installedRoot, 'skills', 'omakase', 'SKILL.md'))).toBe(true);

      // Re-running with boolean true is unchanged
      expect(await antigravityWriter.add(plugin, resolved, { namespaceSkills: true })).toBe('unchanged');
      // 'always' produces identical result -> unchanged
      expect(await antigravityWriter.add(plugin, resolved, { namespaceSkills: 'always' })).toBe('unchanged');

      // Collision within the same plugin fails cleanly without corrupting installed target
      const collisionPluginDir = createOmakasePluginFixture(join(home, 'collision-src'), {
        extraSkills: {
          'omakase-codemode': '---\nname: omakase-codemode\ndescription: Colliding skill\n---\n\nBoom.\n',
        },
      });
      const collisionResolved = resolveSource(collisionPluginDir);
      let collisionError: unknown;
      try {
        await antigravityWriter.add(collisionResolved.plugins[0]!, collisionResolved, { namespaceSkills: 'auto' });
      } catch (error) {
        collisionError = error;
      }
      expect(collisionError instanceof Error ? collisionError.message : String(collisionError))
        .toMatch(/Skill namespace collision in plugin 'omakase'/);
    });
  });

  test('claudeCodeWriter and codexWriter: auto leaves skills bare, always prefixes them', async () => {
    await withHostEnvAsync('claude-code', async (home) => {
      const pluginDir = createOmakasePluginFixture(join(home, 'src'));
      const resolved = resolveSource(pluginDir);
      const plugin = resolved.plugins[0]!;

      // auto on claude-code -> bare
      await claudeCodeWriter.add(plugin, resolved, { namespaceSkills: 'auto' });
      let installed = claudeCodeWriter.listInstalled().find((p) => p.name === 'omakase');
      expect(typeof installed?.path).toBe('string');
      expect(existsSync(join(installed!.path!, 'skills', 'codemode', 'SKILL.md'))).toBe(true);
      expect(existsSync(join(installed!.path!, 'skills', 'omakase-codemode'))).toBe(false);
      expect(extractSkillFrontmatterName(readFileSync(join(installed!.path!, 'skills', 'codemode', 'SKILL.md'), 'utf8')))
        .toBe('codemode');

      // always on claude-code -> prefixed
      await claudeCodeWriter.add(plugin, resolved, { namespaceSkills: 'always' });
      installed = claudeCodeWriter.listInstalled().find((p) => p.name === 'omakase');
      expect(existsSync(join(installed!.path!, 'skills', 'codemode'))).toBe(false);
      expect(existsSync(join(installed!.path!, 'skills', 'omakase-codemode', 'SKILL.md'))).toBe(true);
      expect(extractSkillFrontmatterName(readFileSync(join(installed!.path!, 'skills', 'omakase-codemode', 'SKILL.md'), 'utf8')))
        .toBe('omakase-codemode');
    });

    await withHostEnvAsync('codex', async (home) => {
      const pluginDir = createOmakasePluginFixture(join(home, 'src'));
      const resolved = resolveSource(pluginDir);
      const plugin = resolved.plugins[0]!;

      // auto on codex -> bare
      await codexWriter.add(plugin, resolved, { namespaceSkills: 'auto' });
      let installed = codexWriter.listInstalled().find((p) => p.name === 'omakase');
      expect(typeof installed?.path).toBe('string');
      expect(existsSync(join(installed!.path!, 'skills', 'codemode', 'SKILL.md'))).toBe(true);
      expect(existsSync(join(installed!.path!, 'skills', 'omakase-codemode'))).toBe(false);

      // always on codex -> prefixed
      await codexWriter.add(plugin, resolved, { namespaceSkills: 'always' });
      installed = codexWriter.listInstalled().find((p) => p.name === 'omakase');
      expect(existsSync(join(installed!.path!, 'skills', 'codemode'))).toBe(false);
      expect(existsSync(join(installed!.path!, 'skills', 'omakase-codemode', 'SKILL.md'))).toBe(true);
      expect(extractSkillFrontmatterName(readFileSync(join(installed!.path!, 'skills', 'omakase-codemode', 'SKILL.md'), 'utf8')))
        .toBe('omakase-codemode');
    });
  });
});

describe('CLI --namespace-skills parsing, add/update lifecycle, and persistence', () => {
  test('CLI add and update honor --namespace-skills flags and persist mode across updates on antigravity', async () => {
    await withHostEnvAsync('cursor', async (home) => {
      mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
      const pluginDir = createOmakasePluginFixture(join(home, 'src'), { disableModelInvocation: false });
      const installedRoot = join(home, '.gemini', 'config', 'plugins', 'omakase');

      // 1. Default add -> bare
      let res = await runCliCapture(['add', pluginDir, '--target', 'antigravity', '--json']);
      expect(res.code).toBe(0);
      expect(existsSync(join(installedRoot, 'skills', 'codemode', 'SKILL.md'))).toBe(true);
      expect(existsSync(join(installedRoot, 'skills', 'omakase-codemode'))).toBe(false);
      expect(readLifecycleState().state.activations[0]?.namespaceSkills).toBeUndefined();

      // 2. Re-add with --namespace-skills BEFORE positional source (boolean shorthand -> auto) -> transitions to namespaced & records mode
      res = await runCliCapture(['add', '--namespace-skills', pluginDir, '--target', 'antigravity', '--json']);
      expect(res.code).toBe(0);
      expect(existsSync(join(installedRoot, 'skills', 'codemode'))).toBe(false);
      expect(existsSync(join(installedRoot, 'skills', 'omakase-codemode', 'SKILL.md'))).toBe(true);
      expect(extractSkillFrontmatterName(readFileSync(join(installedRoot, 'skills', 'omakase-codemode', 'SKILL.md'), 'utf8')))
        .toBe('omakase-codemode');
      expect(readLifecycleState().state.activations[0]?.namespaceSkills).toBe('auto');

      // 2b. Re-running with the same --namespace-skills=auto is unchanged
      res = await runCliCapture(['add', pluginDir, '--target', 'antigravity', '--namespace-skills=auto', '--json']);
      expect(res.code).toBe(0);
      expect(JSON.parse(res.stdout).outcomes[0]?.action).toBe('unchanged');

      // 3. Modify source skill body and run plain `update` -> preserves recorded 'auto' namespacing!
      writeFileSync(
        join(pluginDir, 'skills', 'codemode', 'SKILL.md'),
        '---\nname: codemode\ndescription: Updated description\n---\n\nUpdated body.\n',
      );
      res = await runCliCapture(['update', '--target', 'antigravity', '--json']);
      expect(res.code).toBe(0);
      expect(existsSync(join(installedRoot, 'skills', 'codemode'))).toBe(false);
      const updatedText = readFileSync(join(installedRoot, 'skills', 'omakase-codemode', 'SKILL.md'), 'utf8');
      expect(updatedText).toContain('name: omakase-codemode\n');
      expect(updatedText).toContain('Updated body.\n');
      expect(readLifecycleState().state.activations[0]?.namespaceSkills).toBe('auto');

      // 4. Explicit `update --namespace-skills=never` -> switches back to bare and clears recorded mode
      res = await runCliCapture(['update', '--target', 'antigravity', '--namespace-skills=never', '--json']);
      expect(res.code).toBe(0);
      expect(existsSync(join(installedRoot, 'skills', 'codemode', 'SKILL.md'))).toBe(true);
      expect(existsSync(join(installedRoot, 'skills', 'omakase-codemode'))).toBe(false);
      expect(readLifecycleState().state.activations[0]?.namespaceSkills).toBeUndefined();

      // 5. Space-separated form `--namespace-skills always` works on update
      res = await runCliCapture(['update', '--target', 'antigravity', '--namespace-skills', 'always', '--json']);
      expect(res.code).toBe(0);
      expect(existsSync(join(installedRoot, 'skills', 'omakase-codemode', 'SKILL.md'))).toBe(true);
      expect(readLifecycleState().state.activations[0]?.namespaceSkills).toBe('always');
    });
  });

  test('CLI --namespace-skills=auto vs always on claude-code', async () => {
    await withHostEnvAsync('claude-code', async (home) => {
      const binDir = join(home, 'bin');
      mkdirSync(binDir, { recursive: true });
      const fakeClaude = join(binDir, 'claude');
      writeFileSync(fakeClaude, '#!/bin/sh\necho "2.1.296 (Claude Code)"\n');
      chmodSync(fakeClaude, 0o755);
      const savedBin = process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'];
      process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'] = fakeClaude;
      try {
        const pluginDir = createOmakasePluginFixture(join(home, 'src'));

        // auto on claude-code -> bare
        let res = await runCliCapture(['add', pluginDir, '--target', 'claude-code', '--namespace-skills=auto', '--json']);
        expect(res.code).toBe(0);
        let installed = claudeCodeWriter.listInstalled().find((p) => p.name === 'omakase');
        expect(existsSync(join(installed!.path!, 'skills', 'codemode', 'SKILL.md'))).toBe(true);
        expect(existsSync(join(installed!.path!, 'skills', 'omakase-codemode'))).toBe(false);

        // always on claude-code -> prefixed via managed staging
        res = await runCliCapture(['add', pluginDir, '--target', 'claude-code', '--namespace-skills=always', '--json']);
        expect(res.code).toBe(0);
        installed = claudeCodeWriter.listInstalled().find((p) => p.name === 'omakase');
        expect(existsSync(join(installed!.path!, 'skills', 'codemode'))).toBe(false);
        expect(existsSync(join(installed!.path!, 'skills', 'omakase-codemode', 'SKILL.md'))).toBe(true);
      } finally {
        if (savedBin === undefined) delete process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'];
        else process.env['OPEN_PLUGIN_CLAUDE_CODE_BIN'] = savedBin;
      }
    });
  });

  test('CLI rejects invalid --namespace-skills values, duplicates, and unsupported verbs', async () => {
    await withHostEnvAsync('cursor', async (home) => {
      mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
      const pluginDir = createOmakasePluginFixture(join(home, 'src'));

      const invalidEq = await runCliCapture(['add', pluginDir, '--target', 'antigravity', '--namespace-skills=bogus', '--json']);
      expect(invalidEq.code).toBe(2);
      expect(JSON.parse(invalidEq.stdout).summary.reason.diagnostic).toContain("invalid --namespace-skills mode 'bogus'");

      const emptyEq = await runCliCapture(['add', pluginDir, '--target', 'antigravity', '--namespace-skills=', '--json']);
      expect(emptyEq.code).toBe(2);
      expect(JSON.parse(emptyEq.stdout).summary.reason.diagnostic).toContain("invalid --namespace-skills mode ''");

      const invalidSpace = await runCliCapture(['add', pluginDir, '--target', 'antigravity', '--namespace-skills', 'bogus', '--json']);
      expect(invalidSpace.code).toBe(2);

      const duplicate = await runCliCapture(['add', pluginDir, '--target', 'antigravity', '--namespace-skills=auto', '--namespace-skills=always', '--json']);
      expect(duplicate.code).toBe(2);
      expect(JSON.parse(duplicate.stdout).summary.reason.diagnostic).toContain('--namespace-skills accepts one value');

      const updateInvalid = await runCliCapture(['update', '--target', 'antigravity', '--namespace-skills=invalid', '--json']);
      expect(updateInvalid.code).toBe(2);
      expect(JSON.parse(updateInvalid.stdout).summary.reason.diagnostic).toContain("invalid --namespace-skills mode 'invalid'");

      const removeDisallowed = await runCliCapture(['remove', 'omakase', '--target', 'antigravity', '--namespace-skills', '--json']);
      expect(removeDisallowed.code).toBe(2);
      expect(JSON.parse(removeDisallowed.stdout).summary.reason.diagnostic).toContain('--namespace-skills is only supported by add and update');
    });
  });

  test('programmatic runUpdate honors UpdateOptions.namespaceSkills and preserves recorded mode', async () => {
    await withHostEnvAsync('cursor', async (home) => {
      mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
      const pluginDir = createOmakasePluginFixture(join(home, 'src'));
      const resolved = resolveSource(pluginDir);
      const plugin = resolved.plugins[0]!;
      const installedRoot = join(home, '.gemini', 'config', 'plugins', 'omakase');

      await antigravityWriter.add(plugin, resolved);
      expect(existsSync(join(installedRoot, 'skills', 'codemode', 'SKILL.md'))).toBe(true);

      let savedRecords: InstallRecord[] = [{
        host: 'antigravity',
        id: 'omakase',
        source: resolved.sourceUri,
        sourceSha: resolved.sha,
        ownership: 'plgnz',
      }];

      const updated = await runUpdate('omakase', {
        writers: [antigravityWriter],
        state: savedRecords,
        writeState: (next) => { savedRecords = next; },
        namespaceSkills: true,
      });
      expect(updated.exitCode).toBe(0);
      expect(existsSync(join(installedRoot, 'skills', 'omakase-codemode', 'SKILL.md'))).toBe(true);
      expect(savedRecords[0]?.namespaceSkills).toBe('auto');

      // Subsequent runUpdate without namespaceSkills preserves recorded 'auto'
      const second = await runUpdate('omakase', {
        writers: [antigravityWriter],
        state: savedRecords,
        writeState: (next) => { savedRecords = next; },
      });
      expect(second.exitCode).toBe(0);
      expect(existsSync(join(installedRoot, 'skills', 'omakase-codemode', 'SKILL.md'))).toBe(true);
      expect(savedRecords[0]?.namespaceSkills).toBe('auto');
    });
  });
});
