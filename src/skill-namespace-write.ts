/**
 * Writer-only skill-namespacing filesystem stage transform.
 *
 * Kept separate from `src/skill-namespace.ts` so `doctor` and read-only host
 * modules never pull filesystem mutation into their import graph.
 */
import { existsSync, lstatSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import {
  assertSafeSkillDirectoryName,
  extractSkillFrontmatterName,
  projectCollapsedSkillName,
  rewriteSkillFrontmatterName,
} from './skill-namespace';

interface PlannedSkillProjection {
  readonly skillDir: string;
  readonly skillFile: string;
  readonly relFile: string;
  readonly destDir: string;
  readonly targetName: string;
  readonly originalRaw: string;
  readonly updatedRaw: string;
}

/**
 * Project every `skills/<dir>/SKILL.md` inside a staged plugin directory to its
 * plugin-prefixed name and directory (`skills/<plugin>-<skill>/SKILL.md`),
 * rewriting ONLY the YAML frontmatter `name:` field while preserving sibling
 * files, references, scripts, other frontmatter keys, and the markdown body.
 *
 * Fails cleanly before mutating disk if two skills inside the same plugin
 * collide after projection or collide with an existing non-skill directory.
 */
export function namespaceStagedSkills(stagingRoot: string, pluginName: string): void {
  const skillsRoot = join(stagingRoot, 'skills');
  if (!existsSync(skillsRoot)) return;
  const rootStat = lstatSync(skillsRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return;

  const skillDirs: string[] = [];
  const walk = (dir: string): void => {
    const entries = readdirSync(dir).sort();
    if (entries.includes('SKILL.md')) {
      const candidate = join(dir, 'SKILL.md');
      const stat = lstatSync(candidate);
      if (!stat.isSymbolicLink() && stat.isFile()) {
        skillDirs.push(dir);
        return;
      }
    }
    for (const entry of entries) {
      const child = join(dir, entry);
      const stat = lstatSync(child);
      if (!stat.isSymbolicLink() && stat.isDirectory()) {
        walk(child);
      }
    }
  };
  walk(skillsRoot);

  if (skillDirs.length === 0) return;

  const plans: PlannedSkillProjection[] = [];
  const byTargetName = new Map<string, string>();
  const byDestDir = new Map<string, string>();
  const sourceDirs = new Set(skillDirs);

  for (const skillDir of skillDirs) {
    const skillFile = join(skillDir, 'SKILL.md');
    const relFile = relative(stagingRoot, skillFile).replaceAll('\\', '/');
    const originalRaw = readFileSync(skillFile, 'utf8');
    const declaredName = extractSkillFrontmatterName(originalRaw, relFile);
    const rawName = declaredName ?? basename(skillDir);
    const targetName = projectCollapsedSkillName(pluginName, rawName);
    assertSafeSkillDirectoryName(targetName, relFile);

    const priorByName = byTargetName.get(targetName);
    if (priorByName !== undefined) {
      throw new Error(
        `Skill namespace collision in plugin '${pluginName}': '${priorByName}' and '${relFile}' both project to '${targetName}'`,
      );
    }
    byTargetName.set(targetName, relFile);

    const destDir = join(dirname(skillDir), targetName);
    const priorByDest = byDestDir.get(destDir);
    if (priorByDest !== undefined) {
      throw new Error(
        `Skill namespace collision in plugin '${pluginName}': '${priorByDest}' and '${relFile}' both map to '${relative(stagingRoot, destDir).replaceAll('\\', '/')}'`,
      );
    }
    byDestDir.set(destDir, relFile);

    if (destDir !== skillDir && existsSync(destDir) && !sourceDirs.has(destDir)) {
      throw new Error(
        `Skill namespace directory collision in plugin '${pluginName}': target directory '${relative(stagingRoot, destDir).replaceAll('\\', '/')}' already exists`,
      );
    }

    const updatedRaw = rewriteSkillFrontmatterName(originalRaw, targetName, relFile);
    plans.push({ skillDir, skillFile, relFile, destDir, targetName, originalRaw, updatedRaw });
  }

  // Phase 1: rewrite SKILL.md frontmatter `name:` where needed.
  for (const plan of plans) {
    if (plan.updatedRaw !== plan.originalRaw) {
      writeFileSync(plan.skillFile, plan.updatedRaw);
    }
  }

  // Phase 2: two-phase rename so chain renames or case-only renames never collide.
  const renames = plans.filter((plan) => plan.destDir !== plan.skillDir);
  if (renames.length === 0) return;

  const stagedRenames: Array<{ tempDir: string; destDir: string }> = [];
  for (let i = 0; i < renames.length; i++) {
    const plan = renames[i]!;
    const parent = dirname(plan.skillDir);
    let suffix = i;
    let tempDir = join(parent, `.plgnz-skill-ns-tmp-${suffix}`);
    while (existsSync(tempDir)) {
      suffix++;
      tempDir = join(parent, `.plgnz-skill-ns-tmp-${suffix}`);
    }
    renameSync(plan.skillDir, tempDir);
    stagedRenames.push({ tempDir, destDir: plan.destDir });
  }

  for (const { tempDir, destDir } of stagedRenames) {
    renameSync(tempDir, destDir);
  }
}
