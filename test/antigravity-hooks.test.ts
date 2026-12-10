import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { admitPackageSemanticsFromProfiles } from '../src/capability-evidence';
import { buildHooks } from '../src/hook-build';
import { hookAdapter as antigravityHookAdapter } from '../src/hosts/antigravity-hooks';
import { portableHookProfile } from '../src/portable-hook-policy';
import { inventoryPackageSemantics } from '../src/semantic-inventory';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'plugnz-agy-hooks-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function runWrapper(pluginDir: string, stdinPayload: unknown): { status: number | null; stdout: unknown; stderr: string } {
  const result = spawnSync('node', ['./hooks/plugnz-antigravity.mjs'], {
    cwd: pluginDir,
    input: JSON.stringify(stdinPayload),
    encoding: 'utf8',
  });
  return {
    status: result.status,
    stdout: result.stdout.trim() ? JSON.parse(result.stdout) : null,
    stderr: result.stderr,
  };
}

describe('Antigravity hooks compiler & runtime wrapper', () => {
  test('emits plugin-root hooks.json, hooks/plugnz-antigravity.mjs, and executes protojson contracts end-to-end', () => {
    const source = join(root, 'source');
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, 'plugin.json'), JSON.stringify({ name: 'agy-hook-demo', version: '1.0.0' }));
    writeFileSync(join(source, 'handler.mjs'), `
import { appendFileSync, readFileSync } from 'node:fs';
const input = JSON.parse(readFileSync(0, 'utf8'));
if (process.env.LOG_FILE) appendFileSync(process.env.LOG_FILE, input.event + '\\n');
if (input.event === 'session.start') {
  console.log(JSON.stringify({ context: 'welcome:' + input.sessionId }));
} else if (input.event === 'prompt.submit') {
  if (input.prompt.includes('forbidden')) console.log(JSON.stringify({ deny: 'blocked prompt' }));
  else console.log(JSON.stringify({ context: 'prompt-note:' + input.prompt }));
} else if (input.event === 'tool.before') {
  if (input.tool?.input?.CommandLine === 'rm -rf /') console.log(JSON.stringify({ deny: 'unsafe tool call' }));
  else console.log('{}');
} else if (input.event === 'tool.after') {
  console.log('{}');
} else if (input.event === 'turn.stop') {
  if (!input.stop?.active) console.log(JSON.stringify({ continue: true, context: 'run tests first' }));
  else console.log('{}');
}
`);
    writeFileSync(join(source, 'plugnz.hooks.json'), JSON.stringify({
      version: 2,
      hooks: {
        'session.start': [{ command: [process.execPath, '${PLUGIN_ROOT}/handler.mjs'], requires: { context: true } }],
        'prompt.submit': [{ command: [process.execPath, '${PLUGIN_ROOT}/handler.mjs'], requires: { context: true, deny: true } }],
        'tool.before': [{ command: [process.execPath, '${PLUGIN_ROOT}/handler.mjs'], tools: ['run_command', 'write_to_file'], requires: { deny: true } }],
        'tool.after': [{ command: [process.execPath, '${PLUGIN_ROOT}/handler.mjs'] }],
        'turn.stop': [{ command: [process.execPath, '${PLUGIN_ROOT}/handler.mjs'], requires: { context: true, continue: true } }],
      },
    }));

    const out = join(root, 'built');
    buildHooks(source, ['antigravity'], out);
    const pluginDir = join(out, 'antigravity');

    expect(existsSync(join(pluginDir, 'hooks.json'))).toBe(true);
    expect(existsSync(join(pluginDir, 'hooks', 'hooks.json'))).toBe(false);
    expect(existsSync(join(pluginDir, 'hooks', 'plugnz-antigravity.mjs'))).toBe(true);
    expect(existsSync(join(pluginDir, 'hook-runtime.mjs'))).toBe(true);

    const hooksJson = JSON.parse(readFileSync(join(pluginDir, 'hooks.json'), 'utf8')) as {
      plugnz: Record<string, unknown>;
    };
    expect(Object.keys(hooksJson)).toEqual(['plugnz']);
    const spec = hooksJson.plugnz;
    expect(spec['SessionStart']).toEqual([{ type: 'command', command: 'node ./hooks/plugnz-antigravity.mjs', timeout: 11 }]);
    expect(spec['PreInvocation']).toEqual([{ type: 'command', command: 'node ./hooks/plugnz-antigravity.mjs', timeout: 11 }]);
    expect(spec['Stop']).toEqual([{ type: 'command', command: 'node ./hooks/plugnz-antigravity.mjs', timeout: 11 }]);
    expect(spec['PreToolUse']).toEqual([
      {
        matcher: 'run_command|write_to_file',
        hooks: [{ type: 'command', command: 'node ./hooks/plugnz-antigravity.mjs', timeout: 11 }],
      },
    ]);
    expect(spec['PostToolUse']).toEqual([
      {
        matcher: '*',
        hooks: [{ type: 'command', command: 'node ./hooks/plugnz-antigravity.mjs', timeout: 11 }],
      },
    ]);

    const logFile = join(root, 'events.log');
    process.env['LOG_FILE'] = logFile;
    try {
      const s = runWrapper(pluginDir, { hookEventName: 'SessionStart', conversationId: 'conv-1', cwd: root });
      expect(s).toEqual({
        status: 0,
        stderr: '',
        stdout: { injectSteps: [{ systemMessage: { systemMessage: 'welcome:conv-1' } }] },
      });

      const p0 = runWrapper(pluginDir, {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-1',
        invocationNum: 0,
        lastUserInput: 'check build',
        cwd: root,
      });
      expect(p0).toEqual({
        status: 0,
        stderr: '',
        stdout: { injectSteps: [{ systemMessage: { systemMessage: 'prompt-note:check build' } }] },
      });

      // invocationNum > 0 must debounce without executing handler again
      const p1 = runWrapper(pluginDir, {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-1',
        invocationNum: 1,
        lastUserInput: 'check build',
        cwd: root,
      });
      expect(p1).toEqual({ status: 0, stderr: '', stdout: {} });

      const pDeny = runWrapper(pluginDir, {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-1',
        invocationNum: 0,
        lastUserInput: 'forbidden action',
        cwd: root,
      });
      expect(pDeny).toEqual({
        status: 0,
        stderr: '',
        stdout: {
          injectSteps: [{ errorMessage: { userMessage: 'blocked prompt' } }],
          terminationBehavior: 'terminate',
        },
      });

      const tAllow = runWrapper(pluginDir, {
        hookEventName: 'PreToolUse',
        toolCall: { id: 't1', name: 'run_command', args: { CommandLine: 'bun test' } },
        cwd: root,
      });
      expect(tAllow).toEqual({ status: 0, stderr: '', stdout: { decision: 'allow' } });

      const tDeny = runWrapper(pluginDir, {
        hookEventName: 'PreToolUse',
        toolCall: { id: 't2', name: 'run_command', args: { CommandLine: 'rm -rf /' } },
        cwd: root,
      });
      expect(tDeny).toEqual({ status: 0, stderr: '', stdout: { decision: 'deny', reason: 'unsafe tool call' } });

      const tAfter = runWrapper(pluginDir, {
        hookEventName: 'PostToolUse',
        toolCall: { id: 't1', name: 'run_command', args: { CommandLine: 'bun test' } },
        error: 'exit status 1',
        cwd: root,
      });
      expect(tAfter).toEqual({ status: 0, stderr: '', stdout: {} });

      const stopFirst = runWrapper(pluginDir, {
        hookEventName: 'Stop',
        continuationActive: false,
        cwd: root,
      });
      expect(stopFirst).toEqual({
        status: 0,
        stderr: '',
        stdout: { decision: 'continue', reason: 'run tests first' },
      });

      const stopSecond = runWrapper(pluginDir, {
        hookEventName: 'Stop',
        continuationActive: true,
        cwd: root,
      });
      expect(stopSecond).toEqual({ status: 0, stderr: '', stdout: { decision: 'allow' } });

      const events = readFileSync(logFile, 'utf8').trim().split('\n');
      expect(events).toEqual([
        'session.start',
        'prompt.submit',
        'prompt.submit',
        'tool.before',
        'tool.before',
        'tool.after',
        'turn.stop',
        'turn.stop',
      ]);
    } finally {
      delete process.env['LOG_FILE'];
    }
  });

  test('refuses unsupported portable hook effects (tool.before/tool.after context) cleanly', () => {
    const profile = portableHookProfile(antigravityHookAdapter, 'managed', ['install', 'update']);
    for (const [event, requires] of [
      ['tool.before', { context: true }],
      ['tool.after', { context: true }],
    ] as const) {
      const dir = join(root, event);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ name: 'bad-effect', version: '1.0.0' }));
      writeFileSync(join(dir, 'plugnz.hooks.json'), JSON.stringify({
        version: 2,
        hooks: { [event]: [{ command: ['true'], requires }] },
      }));
      const inventory = inventoryPackageSemantics({ name: 'bad-effect', dir });
      const admission = admitPackageSemanticsFromProfiles({
        host: 'antigravity',
        detectedVersion: antigravityHookAdapter.baselineVersion,
        sourceType: 'local',
        route: 'managed',
        operation: 'install',
        inventory,
      }, [profile]);
      expect(admission.status).toBe('refused');
      expect(admission.gaps[0]!.code).toBe('capability.unsupported');
    }
  });
});
