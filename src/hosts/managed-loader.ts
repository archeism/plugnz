import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createCapabilityEvidenceProfile, type CapabilityEvidenceProfile, type CapabilityStatus } from '../capability-evidence';
import { selectLifecycleRoute } from '../lifecycle-runtime';
import type { LifecycleHostDefinition, LifecycleRouteRequest } from '../lifecycle-host';
import { PACKAGE_SEMANTICS, type PackageSemantic } from '../semantic-inventory';

export interface LoaderFixture {
  home: string;
  write(path: string, text: string): void;
  run(args: string[], input?: string): string;
}

/** One isolated loader check per observed release per command. Never load user packages here. */
export function managedLoaderProfiles(
  definition: LifecycleHostDefinition,
  binary: () => string | null | undefined,
  probe: (fixture: LoaderFixture) => PackageSemantic[],
  agents: 'native-markdown' | 'projected',
) {
  const { id, evidenceProfiles } = definition;
  const checked = new Map<string, readonly CapabilityEvidenceProfile[]>();
  return (request: LifecycleRouteRequest): readonly CapabilityEvidenceProfile[] => {
    const observation = request.version;
    if (observation.kind !== 'detected') return evidenceProfiles;
    const version = observation.version;
    if (evidenceProfiles.some(p => p.detectedVersion === version && p.route === 'managed' && p.packageFormat === undefined)) return evidenceProfiles;
    // Dedicated hook profiles can also authorize retirement without a source inventory.
    // Never shadow an exact decision (including a specific feature refusal).
    if (evidenceProfiles.some(p => p.detectedVersion === version)) {
      const exact = selectLifecycleRoute(id, evidenceProfiles, request);
      if (exact.kind === 'selected' || exact.gaps.some(gap => gap.capabilityId !== 'profile')) return evidenceProfiles;
    }
    const previous = checked.get(version);
    if (previous) return previous;

    const executable = binary();
    const features = executable ? isolatedProbe(resolve(executable), probe) : [];
    const loaded = features.includes('ordinary-skills');
    const supported = new Set<PackageSemantic>([
      ...features, 'resources', 'auto-update-control', 'readback', 'rollback', 'activation-reload', 'retirement', 'retention-safety',
    ]);
    const profile = createCapabilityEvidenceProfile({
      host: id, detectedVersion: version, route: 'managed', sourceTypes: ['git', 'local'],
      operations: ['install', 'update', 'retire'], operationStatus: loaded ? 'supported' : 'unverified',
      semantics: Object.fromEntries(PACKAGE_SEMANTICS.map(key =>
        [key, loaded && supported.has(key) ? 'supported' : 'unverified'])) as Record<PackageSemantic, CapabilityStatus>,
      ...(agents === 'projected' && features.includes('agents') ? { agentPolicy: 'portable-native' as const } : {}),
      evidence: ['docs/managed-loader.md'],
    });
    const profiles = [...evidenceProfiles, profile];
    if (agents === 'native-markdown' && features.includes('agents')) {
      profiles.push(createCapabilityEvidenceProfile({
        ...profile, packageFormat: 'portable-agents', agentPolicy: 'portable-native',
      }));
    }
    checked.set(version, profiles);
    console.error(`plugnz: warning: unlisted ${id} ${version}: ${loaded
      ? 'loader check passed, using managed installation with readback checks'
      : 'isolated plugin loader check failed; managed writes refused'}`);
    return profiles;
  };
}

function isolatedProbe(binary: string, probe: (fixture: LoaderFixture) => PackageSemantic[]): PackageSemantic[] {
  const home = mkdtempSync(join(tmpdir(), 'plugnz-loader-'));
  try {
    const env = {
      HOME: home, PATH: process.env['PATH'], TMPDIR: home, LC_ALL: 'C', NO_COLOR: '1',
      CODEX_HOME: join(home, '.codex'), CLAUDE_CONFIG_DIR: join(home, '.claude'),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
    };
    const write = (path: string, text: string) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    };
    const run = (args: string[], input?: string) => {
      const result = spawnSync(binary, args, {
        cwd: home, env, input, encoding: 'utf8', timeout: 10_000, maxBuffer: 4 * 1024 * 1024,
      });
      return result.status === 0 ? result.stdout : '';
    };
    return probe({ home, write, run });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
