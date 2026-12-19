/**
 * Pure skill-namespacing policy and SKILL.md frontmatter projection helpers.
 *
 * Writer-free by construction so readers and `doctor` may import types/helpers
 * without pulling filesystem mutation into doctor's import graph.
 */
import { yamlParse, yamlStringify } from './yaml';

export const SKILL_NAMESPACE_MODES = ['auto', 'always', 'never'] as const;

export type SkillNamespaceMode = (typeof SKILL_NAMESPACE_MODES)[number];

/** Programmatic option accepted by AddOptions and UpdateOptions. */
export type SkillNamespaceOption = SkillNamespaceMode | boolean;

/** Normalize a programmatic option (`true` -> `'auto'`, `false`/omitted -> `'never'`). */
export function normalizeSkillNamespaceMode(option?: SkillNamespaceOption): SkillNamespaceMode {
  if (option === undefined || option === false) return 'never';
  if (option === true) return 'auto';
  return option;
}

/** Parse a CLI/config string value into a valid SkillNamespaceMode, or undefined if invalid. */
export function parseSkillNamespaceMode(value: string): SkillNamespaceMode | undefined {
  if (value === 'auto' || value === 'always' || value === 'never') return value;
  return undefined;
}

/** Whether skill namespacing should run for a host given the requested option. */
export function shouldNamespaceSkills(
  option: SkillNamespaceOption | undefined,
  hostCollapsesSkillNamespace: boolean,
): boolean {
  const mode = normalizeSkillNamespaceMode(option);
  return mode === 'always' || (mode === 'auto' && hostCollapsesSkillNamespace);
}

/**
 * Project a bare skill name into a plugin-prefixed name for hosts that collapse
 * plugin namespaces into a flat skill list.
 *
 * Idempotent: if `skillName === pluginName` or already starts with `${pluginName}-`,
 * returns `skillName` unchanged.
 */
export function projectCollapsedSkillName(pluginName: string, skillName: string): string {
  if (skillName === pluginName || skillName.startsWith(`${pluginName}-`)) {
    return skillName;
  }
  return `${pluginName}-${skillName}`;
}

/** Validate that a projected skill name is safe as a single directory segment. */
export function assertSafeSkillDirectoryName(name: string, label?: string): void {
  if (
    name.length === 0
    || name === '.'
    || name === '..'
    || name.includes('/')
    || name.includes('\\')
    || /[\u0000-\u001f\u007f]/u.test(name)
  ) {
    throw new Error(`unsafe projected skill name '${name}'${label ? ` (${label})` : ''}`);
  }
}

interface ParsedFrontmatter {
  readonly bom: string;
  readonly openEol: string;
  readonly front: string;
  readonly closeEol: string;
  readonly rest: string;
  readonly empty: boolean;
}

function splitFrontmatter(raw: string): ParsedFrontmatter | null {
  const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : '';
  const content = bom.length > 0 ? raw.slice(1) : raw;
  const emptyMatch = /^---(\r?\n)---(?=\r?\n|$)/u.exec(content);
  if (emptyMatch !== null) {
    return {
      bom,
      openEol: emptyMatch[1]!,
      front: '',
      closeEol: '',
      rest: content.slice(emptyMatch[0].length),
      empty: true,
    };
  }
  const match = /^---(\r?\n)([\s\S]*?)(\r?\n)---(?=\r?\n|$)/u.exec(content);
  if (match === null) return null;
  return {
    bom,
    openEol: match[1]!,
    front: match[2]!,
    closeEol: match[3]!,
    rest: content.slice(match[0].length),
    empty: false,
  };
}

function parseFrontmatterRecord(front: string, skillPath?: string): Record<string, unknown> {
  if (front.trim().length === 0) return {};
  let parsed: unknown;
  try {
    parsed = yamlParse(front);
  } catch (error) {
    const suffix = skillPath ? `: ${skillPath}` : '';
    throw new Error(`invalid skill YAML frontmatter${suffix} (${error instanceof Error ? error.message : String(error)})`);
  }
  if (parsed === null || parsed === undefined) return {};
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    const suffix = skillPath ? `: ${skillPath}` : '';
    throw new Error(`skill YAML frontmatter must be a mapping${suffix}`);
  }
  return parsed as Record<string, unknown>;
}

/** Extract the declared top-level `name:` scalar from SKILL.md frontmatter, if present. */
export function extractSkillFrontmatterName(raw: string, skillPath?: string): string | undefined {
  const split = splitFrontmatter(raw);
  if (split === null || split.empty) return undefined;
  const record = parseFrontmatterRecord(split.front, skillPath);
  const name = record['name'];
  if (typeof name === 'string' && name.trim().length > 0) return name.trim();
  return undefined;
}

/**
 * Rewrite ONLY the top-level YAML frontmatter `name:` field in a SKILL.md file
 * while preserving every other frontmatter key, multiline YAML, comments,
 * formatting, line endings, and the entire markdown body verbatim.
 */
export function rewriteSkillFrontmatterName(raw: string, targetName: string, skillPath?: string): string {
  assertSafeSkillDirectoryName(targetName, skillPath);
  const formatted = yamlStringify(targetName);
  const split = splitFrontmatter(raw);
  if (split === null) {
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : '';
    const body = bom.length > 0 ? raw.slice(1) : raw;
    return `${bom}---${eol}name: ${formatted}${eol}---${eol}${body}`;
  }
  if (split.empty) {
    return `${split.bom}---${split.openEol}name: ${formatted}${split.openEol}---${split.rest}`;
  }

  const record = parseFrontmatterRecord(split.front, skillPath);
  const existing = record['name'];
  if (typeof existing === 'string' && existing.trim() === targetName) {
    return raw;
  }

  // Split frontmatter into lines while retaining each line's exact trailing EOL.
  const entries: Array<{ text: string; eol: string }> = [];
  const lineRe = /([^\r\n]*)(\r?\n|$)/gu;
  let offset = 0;
  while (offset < split.front.length) {
    lineRe.lastIndex = offset;
    const match = lineRe.exec(split.front);
    if (match === null || match[0].length === 0) break;
    entries.push({ text: match[1]!, eol: match[2]! });
    offset += match[0].length;
  }

  const nameIndex = entries.findIndex((entry) => /^name[ \t]*:/u.test(entry.text));
  if (nameIndex === -1) {
    const updatedFront = `name: ${formatted}${split.openEol}${split.front}`;
    return `${split.bom}---${split.openEol}${updatedFront}${split.closeEol}---${split.rest}`;
  }

  const first = entries[nameIndex]!;
  const afterColon = first.text.slice(first.text.indexOf(':') + 1).trim();
  let endIndex = nameIndex;

  // Handle multiline scalar values under `name:` (empty value, block scalar, or
  // multiline continuation lines) without consuming trailing blank separators.
  const isBlockOrEmpty = afterColon.length === 0
    || /^[|>][+-]?\d*(?:[ \t]+#.*)?$/u.test(afterColon)
    || /^[|>]\d*[+-]?(?:[ \t]+#.*)?$/u.test(afterColon);
  const isIndentedContinuation = (index: number): boolean => {
    const line = entries[index]?.text ?? '';
    return line.length === 0 || /^[ \t]/u.test(line);
  };
  if (isBlockOrEmpty || (endIndex + 1 < entries.length && /^[ \t]/u.test(entries[endIndex + 1]!.text))) {
    while (endIndex + 1 < entries.length && isIndentedContinuation(endIndex + 1)) {
      endIndex++;
    }
    // Preserve trailing blank lines that separate `name:` from the next top-level key.
    while (endIndex > nameIndex && entries[endIndex]!.text.trim().length === 0) {
      endIndex--;
    }
  }

  const replacedEol = entries[endIndex]!.eol;
  const updatedEntries = [
    ...entries.slice(0, nameIndex),
    { text: `name: ${formatted}`, eol: replacedEol },
    ...entries.slice(endIndex + 1),
  ];
  const updatedFront = updatedEntries.map((entry) => `${entry.text}${entry.eol}`).join('');
  return `${split.bom}---${split.openEol}${updatedFront}${split.closeEol}---${split.rest}`;
}
