import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { emitHooksToDirectory } from '../src/hook-build';
import type { HookInput } from '../src/hooks';
import { hookAdapter } from '../src/hosts/omp-hooks';

type Context = { cwd: string; sessionManager: { getSessionId(): string } };
type Message = Record<string, unknown>;
type Handler = (event: Record<string, unknown>, ctx: Context) => Promise<{ messages: Message[] } | undefined>;

for (const version of [1, 2] as const) {
  test('OMP v' + version + ' delivers one request-local hint per prepared user prompt', async () => {
    const root = mkdtempSync(join(tmpdir(), 'plugnz-omp-prompt-'));
    try {
      const command = [process.execPath, '${PLUGIN_ROOT}/handler.mjs', '${PLUGIN_ROOT}/inputs.jsonl'];
      writeFileSync(join(root, 'handler.mjs'), `import { readFileSync, appendFileSync } from 'node:fs';
const input = JSON.parse(readFileSync(0, 'utf8'));
appendFileSync(process.argv[2], JSON.stringify(input) + '\\n');
console.log(JSON.stringify(input.prompt === 'deny' ? { deny: 'blocked' } : input.prompt === 'silent' ? {} : { context: 'hint ' + input.sessionId }));
`);
      emitHooksToDirectory(hookAdapter, { version, hooks: {
        'prompt.submit': [version === 1 ? { command } : { command, requires: { context: true } }],
      } }, root);
      const callbacks = new Map<string, Handler>();
      const extension = await import(pathToFileURL(join(root, 'extension.mjs')).href);
      extension.default({ on: (event: string, handler: Handler) => callbacks.set(event, handler) });
      const prepare = callbacks.get('before_agent_start')!;
      const request = callbacks.get('context')!;
      const a = { cwd: root, sessionManager: { getSessionId: () => 'a' } };
      const b = { cwd: root, sessionManager: { getSessionId: () => 'b' } };
      const prompt = '  Retrieve\n处理 ⚡  ';
      const user = Object.freeze({ role: 'user', attribution: 'user', content: [{ type: 'text', text: prompt }] });
      const companion = Object.freeze({ role: 'custom', display: false, content: 'startup' });
      const messages = Object.freeze([user, companion]);
      // OMP can re-run preparation on policy changes, then sends a single request.
      await prepare({ prompt }, a);
      await prepare({ prompt }, a);
      await prepare({ prompt: 'silent' }, b);
      const result = await request({ messages }, a);
      expect(result!.messages.slice(0, 2)).toEqual([user, companion]);
      const { timestamp, ...hint } = result!.messages[2]!;
      expect(typeof timestamp).toBe('number');
      expect(hint).toEqual({
        role: 'custom', customType: 'plugnz:prompt.submit', content: 'hint a', display: false, attribution: 'agent',
      });
      expect(await request({ messages }, a)).toBeUndefined();
      expect(await request({ messages: [...messages, { role: 'toolResult' }] }, a)).toBeUndefined();
      expect(await request({ messages: [{ role: 'user', content: 'silent' }] }, b)).toBeUndefined();
      // Repeating the same text on a later submission must still run the hook.
      await prepare({ prompt }, a);
      expect((await request({ messages }, a))!.messages[2]!.content).toBe('hint a');
      // OMP joins queued user text. Companions and @file contents stay out of the hook.
      const batch = 'first\n\n' + prompt;
      await prepare({ prompt: batch }, a);
      const queued = [
        { role: 'user', content: 'first' }, companion, user, { role: 'fileMention', files: [] },
        { role: 'custom', display: true, content: 'another extension status' },
      ];
      expect((await request({ messages: queued }, a))!.messages.at(-1)!.content).toBe('hint a');
      // OMP includes visible, user-attributed custom messages in a queued submission.
      await prepare({ prompt: batch }, a);
      const mixed = [queued[0], { ...companion, attribution: 'user' }, { ...user, role: 'custom', display: true }];
      expect((await request({ messages: mixed }, a))!.messages.at(-1)!.content).toBe('hint a');
      // A parked agent resuming work has no fresh user input.
      await prepare({ prompt }, a);
      await prepare({ prompt, reason: 'revive' }, a);
      expect(await request({ messages }, a)).toBeUndefined();
      // A stale preparation cannot expose hidden text as the user's submission.
      await prepare({ prompt: 'aborted' }, a);
      expect(await request({ messages }, a)).toBeUndefined();
      for (const other of [
        { role: 'developer', synthetic: true }, { role: 'user', attribution: 'agent' }, { role: 'assistant' },
      ]) {
        await prepare({ prompt }, a);
        expect(await request({ messages: [user, { ...other, content: prompt }] }, a)).toBeUndefined();
      }
      // A manager can switch sessions between preparation and delivery.
      await prepare({ prompt }, a);
      a.sessionManager.getSessionId = () => 'new';
      expect(await request({ messages }, a)).toBeUndefined();
      const inputs = readFileSync(join(root, 'inputs.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as HookInput);
      expect(inputs).toEqual([[prompt, 'a'], ['silent', 'b'], [prompt, 'a'], [batch, 'a'], [batch, 'a']].map(([prompt, sessionId]) => ({
        version: 1, event: 'prompt.submit', harness: 'omp', cwd: root, prompt, sessionId,
      })));
      if (version === 1) {
        await prepare({ prompt: 'deny' }, b);
        let diagnostic = '';
        try { await request({ messages: [{ role: 'user', content: 'deny' }] }, b); }
        catch (error) { diagnostic = String(error); }
        expect(diagnostic).toContain('does not support deny');
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
