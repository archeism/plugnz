/**
 * Real Pi 1.9.0 end-to-end verification in an isolated temp PI_CODING_AGENT_DIR /
 * OPEN_PLUGIN_PI_ROOT. Exercises:
 *  - `plugnz install --target pi` of a full multi-harness package (skills + MCP +
 *    v2 portable hooks + sibling hooks/codex.json + ignored agents + packaged
 *    node_modules/.bin stdio MCP server)
 *  - `pi list` package discovery
 *  - `pi mcp list --json` shell boundary (reads mcp.json; does not load extensions)
 *  - Real `pi --mode rpc` session:
 *      * skill discovery (`ordinary` in system prompt, `disable-model-invocation: true`
 *        hidden from system prompt yet exposed via `/skill:<name>`)
 *      * real stdio MCP server connection via `pi.registerMcpServer()` (`/mcp` connected)
 *      * `session.start` context delivery
 *      * `prompt.submit` deny (`handled` + UI notify, 0 LLM requests) & context delivery
 *        (delivered in same model request with no extra empty turn)
 *      * `tool.before` deny (`block: true`, tool never executes, no pre-context emitted)
 *        & context delivery
 *      * `tool.after` context appended to tool result
 *      * `turn.stop` continuation (`agent_before_settle` triggers one continuation then settles)
 */
import { expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isExecutableFile, which } from '../src/exec';
import { hookIdentityKey } from '../src/native-hook-store';
import { isolatedHostEnv, repoRoot, writeFiles } from './util';

function findRealPi190(): string | null {
  const candidates = [
    process.env['OPEN_PLUGIN_PI_BIN'],
    which('pi'),
    join(process.env['HOME'] || '', '.local', 'share', 't3-pi', '1.9.0', 'node_modules', '.bin', 'pi'),
  ].filter((value): value is string => typeof value === 'string' && value.length > 0 && isExecutableFile(value));
  for (const bin of candidates) {
    const res = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 10_000 });
    if (res.status === 0 && res.stdout.trim() === '1.9.0') return bin;
  }
  return null;
}

const realPi = findRealPi190();

function sseTextResponse(id: string, text: string): string {
  return [
    `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'mock-model', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'mock-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
    'data: [DONE]\n\n',
  ].join('');
}

function sseToolCallsResponse(id: string, calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>): string {
  const chunks = calls.map((call, index) =>
    `data: ${JSON.stringify({
      id,
      object: 'chat.completion.chunk',
      created: 1,
      model: 'mock-model',
      choices: [{
        index: 0,
        delta: {
          ...(index === 0 ? { role: 'assistant' } : {}),
          tool_calls: [{ index, id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) } }],
        },
        finish_reason: null,
      }],
    })}\n\n`,
  );
  chunks.push(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'mock-model', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
  chunks.push('data: [DONE]\n\n');
  return chunks.join('');
}

interface RecordedRequest {
  messages: Array<{ role: string; content: unknown; tool_call_id?: string }>;
}

test.skipIf(realPi === null)('real Pi 1.9.0 loads plugnz package skills, stdio MCP server, and all 5 portable hooks end-to-end', async () => {
  const root = mkdtempSync(join(tmpdir(), 'plugnz-real-pi19-'));
  const home = join(root, 'home');
  const piDir = join(home, '.pi', 'agent');
  const workDir = join(root, 'work');
  const sourceDir = join(root, 'full-plugin');
  mkdirSync(piDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });

  writeFileSync(join(workDir, 'hello.txt'), 'HELLO_FROM_FILE\n');
  writeFileSync(join(workDir, 'secret.env'), 'TOP_SECRET_SHOULD_NOT_BE_READ\n');

  const hookLog = join(root, 'hook-log.jsonl');
  const mcpServerScript = `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion ?? '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'probe-mcp', version: '1.0.0' },
      },
    }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: {
        tools: [{
          name: 'ping_probe',
          description: 'Ping probe tool',
          inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
        }],
      },
    }) + '\\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: {
        content: [{ type: 'text', text: 'MCP_PONG:' + String(msg.params?.arguments?.value ?? '') }],
        structuredContent: { pong: String(msg.params?.arguments?.value ?? '') },
      },
    }) + '\\n');
  } else if (msg.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
  }
});
`;

  const hookHandlerScript = `import { appendFileSync, readFileSync } from 'node:fs';
const input = JSON.parse(readFileSync(0, 'utf8'));
appendFileSync(${JSON.stringify(hookLog)}, JSON.stringify(input) + '\\n');
if (input.event === 'session.start') {
  process.stdout.write(JSON.stringify({ context: 'SESSION_START_CONTEXT' }));
} else if (input.event === 'prompt.submit') {
  if (input.prompt.includes('BLOCK_THIS_PROMPT')) {
    process.stdout.write(JSON.stringify({ deny: 'prompt blocked by real hook' }));
  } else {
    process.stdout.write(JSON.stringify({ context: 'PROMPT_SUBMIT_CONTEXT:' + input.prompt }));
  }
} else if (input.event === 'tool.before') {
  if (input.tool?.name === 'read' && String(input.tool?.input?.path ?? '').includes('secret.env')) {
    process.stdout.write(JSON.stringify({ deny: 'blocked by tool.before policy' }));
  } else {
    process.stdout.write(JSON.stringify({ context: 'TOOL_BEFORE_CONTEXT:' + input.tool?.input?.path }));
  }
} else if (input.event === 'tool.after') {
  process.stdout.write(JSON.stringify({ context: 'TOOL_AFTER_CONTEXT:' + input.tool?.name }));
} else if (input.event === 'turn.stop') {
  if (!input.stop?.active) {
    process.stdout.write(JSON.stringify({ context: 'TURN_STOP_CONTINUE', continue: true }));
  } else {
    process.stdout.write(JSON.stringify({}));
  }
}
`;

  writeFiles(sourceDir, {
    'plugin.json': JSON.stringify({ name: 'real-probe', version: '1.0.0', description: 'Real Pi 1.9.0 proof bundle' }),
    'package.json': JSON.stringify({ name: 'real-probe', version: '1.0.0', type: 'module' }),
    '.codex-plugin/plugin.json': JSON.stringify({ name: 'real-probe', version: '1.0.0', skills: './skills/', hooks: './hooks/codex.json', mcpServers: './.mcp.json' }),
    'hooks/codex.json': JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'true' }] }] } }),
    'hooks/handler.mjs': hookHandlerScript,
    'node_modules/.bin/probe-mcp-server': mcpServerScript,
    '.mcp.json': JSON.stringify({
      mcpServers: {
        probe_mcp: {
          command: 'probe-mcp-server',
          args: [],
          toolExposure: { ping_probe: 'direct' },
        },
      },
    }),
    'plugnz.hooks.json': JSON.stringify({
      version: 2,
      hooks: {
        'session.start': [{ command: [process.execPath, '${PLUGIN_ROOT}/hooks/handler.mjs'], requires: { context: true } }],
        'prompt.submit': [{ command: [process.execPath, '${PLUGIN_ROOT}/hooks/handler.mjs'], requires: { context: true, deny: true } }],
        'tool.before': [{ command: [process.execPath, '${PLUGIN_ROOT}/hooks/handler.mjs'], tools: ['read', 'mcp__probe_mcp__ping_probe'], requires: { context: true, deny: true } }],
        'tool.after': [{ command: [process.execPath, '${PLUGIN_ROOT}/hooks/handler.mjs'], tools: ['read', 'mcp__probe_mcp__ping_probe'], requires: { context: true } }],
        'turn.stop': [{ command: [process.execPath, '${PLUGIN_ROOT}/hooks/handler.mjs'], requires: { context: true, continue: true } }],
      },
    }),
    'skills/ordinary/SKILL.md': '---\nname: ordinary\ndescription: Ordinary probe skill\n---\nOrdinary body.\n',
    'skills/manual/SKILL.md': '---\nname: manual\ndescription: Manual only probe skill\ndisable-model-invocation: true\n---\nManual body.\n',
    'agents/reviewer.md': '---\nname: reviewer\ndescription: Ignored agent\n---\nIgnored.\n',
  });
  chmodSync(join(sourceDir, 'node_modules/.bin/probe-mcp-server'), 0o755);

  const plugnzEnv: Record<string, string | undefined> = {
    ...process.env,
    ...isolatedHostEnv(home),
    PATH: process.env['PATH'],
    HOME: home,
    OPEN_PLUGIN_PI_ROOT: piDir,
    OPEN_PLUGIN_PI_BIN: realPi!,
  };

  // 1. Install via real plugnz CLI targeting real Pi 1.9.0.
  const installRes = spawnSync(process.execPath, [join(repoRoot, 'bin', 'plugnz.mjs'), 'install', sourceDir, '--target', 'pi', '--json'], {
    cwd: root,
    env: plugnzEnv,
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (installRes.status !== 0) throw new Error(`install failed (${installRes.status}):\nSTDOUT: ${installRes.stdout}\nSTDERR: ${installRes.stderr}`);
  expect(installRes.status).toBe(0);
  expect(installRes.stderr).toContain('WARNING (pi)');
  const pkgDir = join(piDir, '.plgnz', 'packages', hookIdentityKey('real-probe@local'));
  expect(existsSync(pkgDir)).toBe(true);

  // 2. Verify real `pi list` recognizes the installed package.
  const piEnv: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    PI_CODING_AGENT_DIR: piDir,
    PI_OFFLINE: '1',
  };
  const piList = spawnSync(realPi!, ['list'], { cwd: workDir, env: piEnv, encoding: 'utf8', timeout: 15_000 });
  expect(piList.status).toBe(0);
  expect(piList.stdout).toContain(pkgDir);

  // 3. Verify `pi mcp list --json` exits cleanly (shell CLI reads mcp.json only, never extensions).
  const piMcpList = spawnSync(realPi!, ['mcp', 'list', '--json'], { cwd: workDir, env: piEnv, encoding: 'utf8', timeout: 15_000 });
  expect(piMcpList.status).toBe(0);

  // 4. Start local mock OpenAI-completions HTTP server to drive real Pi 1.9.0 RPC session end-to-end.
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: string[] = [];
    req.on('data', (chunk) => chunks.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk)));
    req.on('end', () => {
      const body = JSON.parse(chunks.join('')) as RecordedRequest;
      requests.push(body);
      const turn = requests.length;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      if (turn === 1) {
        res.end(sseToolCallsResponse('cmpl-1', [
          { id: 'call_blocked', name: 'read', arguments: { path: 'secret.env' } },
          { id: 'call_ok', name: 'read', arguments: { path: 'hello.txt' } },
          { id: 'call_mcp', name: 'mcp__probe_mcp__ping_probe', arguments: { value: 'hello-mcp' } },
        ]));
      } else if (turn === 2) {
        res.end(sseTextResponse('cmpl-2', 'Initial answer.'));
      } else {
        res.end(sseTextResponse('cmpl-3', 'Final checked answer.'));
      }
    });
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address() as { port: number };
  writeFileSync(join(piDir, 'models.json'), JSON.stringify({
    providers: {
      'mock-local': {
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        api: 'openai-completions',
        apiKey: 'mock-key',
        models: [{ id: 'mock-model', name: 'Mock Model', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }],
      },
    },
  }, null, 2));

  try {
    const rpcEvents = await new Promise<Array<Record<string, unknown>>>((resolveRpc, rejectRpc) => {
      const child = spawn(realPi!, ['--mode', 'rpc', '--no-session', '--provider', 'mock-local', '--model', 'mock-model'], {
        cwd: workDir,
        env: piEnv,
        shell: false,
        detached: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const lines: Array<Record<string, unknown>> = [];
      let stdoutBuf = '';
      let stderrText = '';
      let sentStep = 0;

      const send = (payload: Record<string, unknown>): void => {
        child.stdin.end === undefined ? undefined : undefined;
        (child.stdin as unknown as { write(chunk: string): void }).write(JSON.stringify(payload) + '\n');
      };

      const finishTimer = setTimeout(() => {
        child.kill('SIGKILL');
        rejectRpc(new Error(`Pi RPC timed out at step ${sentStep}.\nSTDERR: ${stderrText}\nEVENTS: ${JSON.stringify(lines, null, 2)}`));
      }, 25_000);

      child.stderr.on('data', (chunk) => { stderrText += new TextDecoder().decode(chunk); });
      child.stdout.on('data', (chunk) => {
        stdoutBuf += new TextDecoder().decode(chunk);
        let nl: number;
        while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (!line) continue;
          let parsed: Record<string, unknown>;
          try { parsed = JSON.parse(line) as Record<string, unknown>; }
          catch { continue; }
          lines.push(parsed);

          if (parsed['type'] === 'response' && parsed['id'] === 'cmd-1') {
            sentStep = 2;
            send({ id: 'cmd-2', type: 'prompt', message: '/mcp' });
          } else if (parsed['type'] === 'response' && parsed['id'] === 'cmd-2') {
            sentStep = 3;
            send({ id: 'cmd-3', type: 'prompt', message: 'BLOCK_THIS_PROMPT' });
          } else if (parsed['type'] === 'response' && parsed['id'] === 'cmd-3') {
            sentStep = 4;
            send({ id: 'cmd-4', type: 'prompt', message: 'RUN_FULL_FLOW' });
          } else if (parsed['type'] === 'agent_end' && sentStep === 4 && requests.length >= 3) {
            // Give agent_settled a tick to flush, then exit cleanly.
            setTimeout(() => {
              clearTimeout(finishTimer);
              child.stdin.end('');
            }, 300);
          }
        }
      });
      child.once('error', (error) => { clearTimeout(finishTimer); rejectRpc(error); });
      child.once('close', () => { clearTimeout(finishTimer); resolveRpc(lines); });

      sentStep = 1;
      send({ id: 'cmd-1', type: 'get_commands' });
    });

    // A. Skills discovered from our installed Pi package.
    const commandsResp = rpcEvents.find(e => e['type'] === 'response' && e['id'] === 'cmd-1') as { data?: { commands?: Array<{ name: string; sourceInfo?: { origin?: string; source?: string } }> } } | undefined;
    const skillCommands = (commandsResp?.data?.commands ?? []).filter(c => c.name.startsWith('skill:'));
    expect(skillCommands.map(c => c.name).sort()).toEqual(['skill:real-probe-manual', 'skill:real-probe-ordinary']);
    expect(skillCommands.every(c => c.sourceInfo?.origin === 'package' && c.sourceInfo?.source === pkgDir)).toBe(true);

    // B. Real stdio MCP server connected via pi.registerMcpServer() and reported by /mcp.
    const mcpNotify = rpcEvents.find(e => e['type'] === 'extension_ui_request' && e['method'] === 'notify' && String(e['message'] ?? '').includes('probe_mcp'));
    expect(String(mcpNotify?.['message'] ?? '')).toContain('probe_mcp: connected, 1 tools');

    // C. prompt.submit deny blocked the prompt with UI notify and made 0 LLM calls.
    const denyNotify = rpcEvents.find(e => e['type'] === 'extension_ui_request' && e['method'] === 'notify' && e['notifyType'] === 'error');
    expect(denyNotify?.['message']).toBe('prompt blocked by real hook');
    const denyResp = rpcEvents.find(e => e['type'] === 'response' && e['id'] === 'cmd-3') as { data?: { disposition?: string } } | undefined;
    expect(denyResp?.data?.disposition).toBe('handled');

    // D. Exact LLM request count = 3 (1 initial + 1 tool result + 1 turn.stop continuation; 0 for denied prompt; no extra empty turn).
    expect(requests).toHaveLength(3);

    // Request 1: system prompt has ordinary skill, excludes manual skill; messages contain session.start + prompt.submit context.
    const req1Text = JSON.stringify(requests[0]!.messages);
    expect(req1Text).toContain('real-probe-ordinary');
    expect(req1Text.includes('real-probe-manual')).toBe(false);
    expect(req1Text).toContain('SESSION_START_CONTEXT');
    expect(req1Text).toContain('PROMPT_SUBMIT_CONTEXT:RUN_FULL_FLOW');

    // Request 2: blocked read shows deny reason and never leaks secret.env; allowed read + real MCP tool call succeeded with tool.after + tool.before context.
    const req2Text = JSON.stringify(requests[1]!.messages);
    expect(req2Text).toContain('blocked by tool.before policy');
    expect(req2Text.includes('TOP_SECRET_SHOULD_NOT_BE_READ')).toBe(false);
    expect(req2Text.includes('TOOL_BEFORE_CONTEXT:secret.env')).toBe(false);
    expect(req2Text).toContain('HELLO_FROM_FILE');
    expect(req2Text).toContain('TOOL_BEFORE_CONTEXT:hello.txt');
    expect(req2Text).toContain('TOOL_AFTER_CONTEXT:read');
    expect(req2Text).toContain('MCP_PONG:hello-mcp');
    expect(req2Text).toContain('TOOL_AFTER_CONTEXT:mcp__probe_mcp__ping_probe');

    // Request 3: turn.stop continuation injected TURN_STOP_CONTINUE and then settled on stop.active=true.
    const req3Text = JSON.stringify(requests[2]!.messages);
    expect(req3Text).toContain('TURN_STOP_CONTINUE');

    // Verify exact hook event sequence recorded by real handler subprocesses.
    const hookEvents = readFileSync(hookLog, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { event: string; tool?: { name?: string; output?: { structuredContent?: unknown } }; stop?: { active: boolean } });
    expect(hookEvents.map(e => e.event)).toEqual([
      'session.start',
      'prompt.submit',
      'prompt.submit',
      'tool.before',
      'tool.before',
      'tool.before',
      'tool.after',
      'tool.after',
      'turn.stop',
      'turn.stop',
    ]);
    expect(hookEvents.filter(e => e.event === 'turn.stop').map(e => e.stop?.active)).toEqual([false, true]);
    const mcpAfter = hookEvents.find(e => e.event === 'tool.after' && e.tool?.name === 'mcp__probe_mcp__ping_probe');
    expect(mcpAfter?.tool?.output?.structuredContent).toEqual({
      content: [{ type: 'text', text: 'MCP_PONG:hello-mcp' }],
      structuredContent: { pong: 'hello-mcp' },
    });
    const mcpEnd = rpcEvents.find(e => e['type'] === 'tool_execution_end' && e['toolName'] === 'mcp__probe_mcp__ping_probe') as {
      result?: { content?: Array<{ type: string; text?: string }>; structuredContent?: unknown };
    } | undefined;
    expect(mcpEnd?.result?.structuredContent).toEqual({
      content: [{ type: 'text', text: 'MCP_PONG:hello-mcp' }],
      structuredContent: { pong: 'hello-mcp' },
    });
    expect(mcpEnd?.result?.content?.some(block => block.text === 'TOOL_AFTER_CONTEXT:mcp__probe_mcp__ping_probe')).toBe(true);
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    rmSync(root, { recursive: true, force: true });
  }
}, 40_000);
