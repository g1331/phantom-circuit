import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from 'node:child_process';
import { ClaudeCodeBackend } from '../src/server/claude.ts';
import { resolveCliCommand, resolveWindowsCmdShim } from '../src/server/cli-spawn.ts';
import { AgentTurnError } from '../src/server/agent-backend.ts';
import { Fault } from '../src/server/store-core.ts';

interface CapturedSpawn {
  binary: string;
  args: string[];
  options: SpawnOptionsWithoutStdio;
  mcpConfigContent?: any;
  mcpConfigPath?: string;
  stdinText: string;
}

function fakeChild(
  behavior: (stdinText: string, stdout: PassThrough, stderr: PassThrough, exit: (code: number) => void) => void,
) {
  const child = new EventEmitter() as unknown as ChildProcessWithoutNullStreams & {
    killedByTest?: boolean;
  };
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let stdinText = '';
  let exitCode: number | null = null;

  Object.assign(child, {
    stdin,
    stdout,
    stderr,
    pid: undefined,
    get exitCode() {
      return exitCode;
    },
    signalCode: null,
    kill() {
      child.killedByTest = true;
      exit(143);
      return true;
    },
  });

  const exit = (code: number) => {
    if (exitCode !== null) return;
    exitCode = code;
    stdout.end();
    stderr.end();
    queueMicrotask(() => child.emit('close', code));
  };

  stdin.on('data', (chunk) => {
    stdinText += String(chunk);
  });
  stdin.on('end', () => {
    behavior(stdinText, stdout, stderr, exit);
  });
  return { child, getStdin: () => stdinText, exit };
}

test('ClaudeCodeBackend parses stream-json deltas, tool activity, usage, structured output, and enforces --strict-mcp-config', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'phantom-claude-unit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const captures: CapturedSpawn[] = [];
  const backend = new ClaudeCodeBackend({
    dataDir: dir,
    configDir: join(dir, 'claude-account-a'),
    spawn: (binary, args, options) => {
      const mcpIdx = args.indexOf('--mcp-config');
      const mcpConfigPath = mcpIdx >= 0 ? args[mcpIdx + 1] : undefined;
      const mcpConfigContent =
        mcpConfigPath && existsSync(mcpConfigPath)
          ? JSON.parse(readFileSync(mcpConfigPath, 'utf8'))
          : undefined;
      const record: CapturedSpawn = {
        binary,
        args: [...args],
        options,
        mcpConfigPath,
        mcpConfigContent,
        stdinText: '',
      };
      captures.push(record);

      const { child } = fakeChild((stdinText, stdout, _stderr, exit) => {
        record.stdinText = stdinText;
        stdout.write(
          JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-real-sess-1' }) + '\n',
        );
        stdout.write(
          JSON.stringify({
            type: 'stream_event',
            event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello ' } },
          }) + '\n',
        );
        stdout.write(
          JSON.stringify({
            type: 'stream_event',
            event: {
              type: 'content_block_start',
              content_block: {
                type: 'tool_use',
                id: 'tu-1',
                name: 'Edit',
                input: { file_path: 'src/app.ts' },
              },
            },
          }) + '\n',
        );
        stdout.write(
          JSON.stringify({
            type: 'user',
            message: {
              content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'ok', is_error: false }],
            },
          }) + '\n',
        );
        stdout.write(
          JSON.stringify({
            type: 'stream_event',
            event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'world!' } },
          }) + '\n',
        );
        stdout.write(
          JSON.stringify({
            type: 'result',
            subtype: 'success',
            is_error: false,
            result: 'Hello world!',
            structured_output: { approved: true, summary: 'Looks good' },
            session_id: 'claude-real-sess-1',
            total_cost_usd: 0.0125,
            usage: {
              input_tokens: 120,
              cache_read_input_tokens: 300,
              cache_creation_input_tokens: 30,
              output_tokens: 45,
            },
          }) + '\n',
        );
        exit(0);
      });
      return child;
    },
  });

  const deltas: string[] = [];
  const notifications: Array<{ method: string; params: any }> = [];
  backend.on('notification', (method, params) => {
    notifications.push({ method, params });
    if (method === 'item/agentMessage/delta') deltas.push(params.delta);
  });

  const sessionId = await backend.thread({
    cwd: dir,
    profile: { model: 'claude/sonnet', effort: 'high' },
    instructions: 'Follow host contract.',
    writable: true,
    tools: [
      {
        name: 'delegate_work',
        description: 'Delegate',
        inputSchema: { type: 'object' },
      },
    ],
    mcpEndpoint: {
      url: 'http://127.0.0.1:49999/mcp',
      token: 'ephemeral-token-abc',
      serverName: 'phantom_host',
    },
  });

  const result = await backend.prompt(sessionId, 'Implement feature X', {
    profile: { model: 'claude/sonnet', effort: 'high' },
    outputSchema: { type: 'object', properties: { approved: { type: 'boolean' } } },
  });

  assert.equal(result.status, 'completed');
  assert.equal(result.sessionId, 'claude-real-sess-1');
  assert.deepEqual(JSON.parse(result.text), { approved: true, summary: 'Looks good' });
  assert.equal(deltas.join(''), 'Hello world!');
  assert.deepEqual(result.usage, {
    turnId: result.turnId,
    inputTokens: 450,
    outputTokens: 45,
    cachedInputTokens: 300,
    cacheWriteTokens: 30,
    totalTokens: 495,
    estimatedUsd: 0.0125,
  });

  // Verify normalized fileChange notification emitted for Edit tool
  assert.ok(
    notifications.some((n) => n.method === 'item/completed' && n.params.item?.type === 'fileChange'),
  );

  // Verify CLI flags, strict MCP config, CLAUDE_CONFIG_DIR isolation, and temp file cleanup
  assert.equal(captures.length, 1);
  const cap = captures[0];
  assert.ok(cap.args.includes('-p'));
  assert.ok(cap.args.includes('--strict-mcp-config'));
  assert.ok(cap.args.includes('--verbose'));
  assert.ok(cap.args.includes('--include-partial-messages'));
  assert.equal(cap.args[cap.args.indexOf('--model') + 1], 'sonnet');
  assert.equal(cap.args[cap.args.indexOf('--effort') + 1], 'high');
  assert.equal(cap.args[cap.args.indexOf('--permission-mode') + 1], 'acceptEdits');
  assert.ok(cap.args[cap.args.indexOf('--allowedTools') + 1].includes('mcp__phantom_host__delegate_work'));
  assert.ok(cap.args.includes('--json-schema'));
  assert.equal(cap.options.env?.CLAUDE_CONFIG_DIR, resolve(join(dir, 'claude-account-a')));
  assert.equal(cap.stdinText, 'Implement feature X');
  assert.deepEqual(cap.mcpConfigContent, {
    mcpServers: {
      phantom_host: {
        type: 'http',
        url: 'http://127.0.0.1:49999/mcp',
        headers: { Authorization: 'Bearer ephemeral-token-abc' },
      },
    },
  });
  assert.equal(existsSync(cap.mcpConfigPath!), false, 'Temp MCP config file must be deleted after turn');

  // Second turn on same session automatically uses --resume <claude-real-sess-1>
  await backend.prompt(sessionId, 'Continue work');
  assert.equal(captures.length, 2);
  assert.equal(captures[1].args[captures[1].args.indexOf('--resume') + 1], 'claude-real-sess-1');
});

test('ClaudeCodeBackend enforces read-only permissions, --fork-session owner isolation, and explicit missing-history failure', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'phantom-claude-ro-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const captures: CapturedSpawn[] = [];
  let mode: 'readonly' | 'fork-ok' | 'fork-same-id' | 'resume-missing' | 'resume-drift' = 'readonly';

  const backend = new ClaudeCodeBackend({
    dataDir: dir,
    spawn: (binary, args, options) => {
      const mcpIdx = args.indexOf('--mcp-config');
      const mcpConfigPath = mcpIdx >= 0 ? args[mcpIdx + 1] : undefined;
      const mcpConfigContent =
        mcpConfigPath && existsSync(mcpConfigPath)
          ? JSON.parse(readFileSync(mcpConfigPath, 'utf8'))
          : undefined;
      captures.push({ binary, args: [...args], options, mcpConfigPath, mcpConfigContent, stdinText: '' });

      const { child } = fakeChild((_stdin, stdout, stderr, exit) => {
        if (mode === 'readonly') {
          stdout.write(
            JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'RO ok', session_id: 'ro-1' }) + '\n',
          );
          exit(0);
        } else if (mode === 'fork-ok') {
          stdout.write(
            JSON.stringify({
              type: 'result',
              subtype: 'success',
              is_error: false,
              result: 'Fork answer',
              session_id: 'forked-sess-99',
            }) + '\n',
          );
          exit(0);
        } else if (mode === 'fork-same-id') {
          stdout.write(
            JSON.stringify({
              type: 'result',
              subtype: 'success',
              is_error: false,
              result: 'Bad fork',
              session_id: 'orig-work-sess-1',
            }) + '\n',
          );
          exit(0);
        } else if (mode === 'resume-missing') {
          stderr.write('Error: No conversation found with session ID: missing-sess-404\n');
          exit(1);
        } else if (mode === 'resume-drift') {
          stdout.write(
            JSON.stringify({
              type: 'result',
              subtype: 'success',
              is_error: false,
              result: 'Drifted',
              session_id: 'brand-new-blank-sess',
            }) + '\n',
          );
          exit(0);
        }
      });
      return child;
    },
  });

  // 1. Read-only run disallows Bash/Edit/Write/NotebookEdit and sets empty mcpServers
  mode = 'readonly';
  const roId = await backend.thread({
    cwd: dir,
    profile: { model: 'sonnet', effort: 'low' },
    instructions: 'Read only',
    writable: false,
    tools: [],
  });
  await backend.turn(roId, 'Inspect code', { model: 'sonnet', effort: 'low' });
  const roCap = captures.at(-1)!;
  assert.equal(roCap.args[roCap.args.indexOf('--permission-mode') + 1], 'plan');
  assert.equal(roCap.args[roCap.args.indexOf('--disallowedTools') + 1], 'Bash,Edit,Write,NotebookEdit');
  assert.equal(roCap.args[roCap.args.indexOf('--tools') + 1], 'Read,Grep,Glob');
  assert.deepEqual(roCap.mcpConfigContent, { mcpServers: {} });

  // 2. Owner read-only fork uses --resume <source> --fork-session and verifies distinct session_id
  mode = 'fork-ok';
  const forkHandle = await backend.forkReadOnlyThread({
    sourceThreadId: 'orig-work-sess-1',
    cwd: dir,
    profile: { model: 'sonnet', effort: 'low' },
    instructions: 'Answer user question read-only',
    dataDir: dir,
  });
  assert.notEqual(forkHandle, 'orig-work-sess-1');
  const forkReply = await backend.turn(forkHandle, 'Why did you choose X?', {
    model: 'sonnet',
    effort: 'low',
  });
  assert.equal(forkReply, 'Fork answer');
  const forkCap = captures.at(-1)!;
  assert.equal(forkCap.args[forkCap.args.indexOf('--resume') + 1], 'orig-work-sess-1');
  assert.ok(forkCap.args.includes('--fork-session'));
  assert.equal(forkCap.args[forkCap.args.indexOf('--permission-mode') + 1], 'plan');
  assert.deepEqual(forkCap.mcpConfigContent, { mcpServers: {} });

  // Second turn on fork resumes the NEW forked session (never mutates orig-work-sess-1)
  await backend.turn(forkHandle, 'Follow up', { model: 'sonnet', effort: 'low' });
  const forkFollowCap = captures.at(-1)!;
  assert.equal(forkFollowCap.args[forkFollowCap.args.indexOf('--resume') + 1], 'forked-sess-99');
  assert.equal(forkFollowCap.args.includes('--fork-session'), false);

  // 3. Fork returning same source session ID fails explicitly
  mode = 'fork-same-id';
  const badForkHandle = await backend.forkReadOnlyThread({
    sourceThreadId: 'orig-work-sess-1',
    cwd: dir,
    profile: { model: 'sonnet', effort: 'low' },
    instructions: 'Read only',
    dataDir: dir,
  });
  await assert.rejects(
    () => backend.turn(badForkHandle, 'Question', { model: 'sonnet', effort: 'low' }),
    (err: unknown) => err instanceof Fault && err.status === 409 && /独立会话/.test(err.message),
  );

  // 4. Missing session history fails explicitly (never falls back to blank session)
  mode = 'resume-missing';
  const missingId = await backend.thread({
    cwd: dir,
    profile: { model: 'sonnet', effort: 'low' },
    instructions: 'Resume',
    threadId: 'missing-sess-404',
    writable: true,
  });
  await assert.rejects(
    () => backend.turn(missingId, 'Continue', { model: 'sonnet', effort: 'low' }),
    (err: unknown) =>
      err instanceof Fault && err.descriptor?.code === 'session_history_unavailable',
  );

  // 5. Silent drift to a different session_id on plain --resume fails explicitly
  mode = 'resume-drift';
  const driftId = await backend.thread({
    cwd: dir,
    profile: { model: 'sonnet', effort: 'low' },
    instructions: 'Resume',
    threadId: 'expected-sess-1',
    writable: true,
  });
  await assert.rejects(
    () => backend.turn(driftId, 'Continue', { model: 'sonnet', effort: 'low' }),
    (err: unknown) =>
      err instanceof Fault && err.descriptor?.code === 'session_history_unavailable',
  );
});

test('ClaudeCodeBackend handles abort cleanly and performs read-only probe() without model turns', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'phantom-claude-probe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Abort test
  const controller = new AbortController();
  const abortBackend = new ClaudeCodeBackend({
    dataDir: dir,
    spawn: () => {
      const { child } = fakeChild(() => {
        // Trigger abort deterministically once child has received prompt and started running
        queueMicrotask(() => controller.abort());
      });
      return child;
    },
  });
  const sid = await abortBackend.thread({
    cwd: dir,
    profile: { model: 'sonnet', effort: 'low' },
    instructions: 'Work',
    writable: false,
  });
  const promise = abortBackend.prompt(sid, 'Long task', { signal: controller.signal });
  await assert.rejects(
    () => promise,
    (err: unknown) => err instanceof AgentTurnError && err.status === 'interrupted',
  );

  // Read-only probe() with CLAUDE_CONFIG_DIR isolation
  const execCalls: Array<{ args: string[]; configDir?: string }> = [];
  const probeBackend = new ClaudeCodeBackend({
    configDir: join(dir, 'acct-b'),
    exec: async (_bin, args, opts) => {
      execCalls.push({ args, configDir: opts?.env?.CLAUDE_CONFIG_DIR });
      if (args[0] === '--version') {
        return { code: 0, stdout: '2.1.319 (Claude Code)\n', stderr: '' };
      }
      if (args[0] === 'auth' && args[1] === 'status') {
        return {
          code: 0,
          stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' }),
          stderr: '',
        };
      }
      throw new Error(`Unexpected command in read-only probe: ${args.join(' ')}`);
    },
  });

  const probe = await probeBackend.probe();
  assert.equal(probe.backend, 'claude');
  assert.equal(probe.version, '2.1.319 (Claude Code)');
  assert.equal(probe.allowance?.account?.type, 'claude.ai');
  assert.equal(execCalls.length, 2);
  assert.equal(execCalls[0].configDir, resolve(join(dir, 'acct-b')));
  assert.equal(execCalls[1].configDir, resolve(join(dir, 'acct-b')));
  assert.ok(probe.models.some((m) => m.id === 'sonnet'));
});

test('cli-spawn resolves Windows .cmd shims directly without cmd.exe and rejects unsafe fallback; ClaudeCodeBackend keeps configDir authoritative over env', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'phantom-cli-shim-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. npm-style JS .cmd shim resolves directly to process.execPath + script.js
  const scriptPath = join(dir, 'cli-entry.js');
  await writeFile(scriptPath, 'console.log("ok");\n', 'utf8');
  const jsShimPath = join(dir, 'tool-js.cmd');
  await writeFile(
    jsShimPath,
    '@ECHO off\r\n"%_prog%"  "%dp0%\\cli-entry.js" %*\r\n',
    'utf8',
  );
  const resolvedJs = resolveWindowsCmdShim(jsShimPath, ['-p', 'line1\nline2 & echo hi']);
  assert.deepEqual(resolvedJs, {
    binary: process.execPath,
    args: [resolve(scriptPath), '-p', 'line1\nline2 & echo hi'],
  });

  // 2. Native .exe .cmd shim resolves directly to the .exe binary
  const exePath = join(dir, 'native-cli.exe');
  await writeFile(exePath, 'MZ', 'utf8');
  const exeShimPath = join(dir, 'tool-exe.cmd');
  await writeFile(exeShimPath, '@ECHO off\r\n"%dp0%\\native-cli.exe" %*\r\n', 'utf8');
  const resolvedExe = resolveWindowsCmdShim(exeShimPath, ['acp']);
  assert.deepEqual(resolvedExe, {
    binary: resolve(exePath),
    args: ['acp'],
  });

  // 3. Unresolvable .cmd shim on Windows rejects multiline / shell metachar args instead of cmd.exe injection
  if (process.platform === 'win32') {
    const opaqueShim = join(dir, 'opaque.cmd');
    await writeFile(opaqueShim, '@ECHO off\r\necho custom-wrapper\r\n', 'utf8');
    await assert.rejects(
      () => resolveCliCommand(opaqueShim, ['-p', 'hello\n& calc.exe']),
      (err: unknown) => err instanceof Fault && err.status === 409,
    );
    const safeResolved = await resolveCliCommand(opaqueShim, ['--version']);
    assert.equal(safeResolved.binary, 'cmd.exe');
  }

  // 4. ClaudeCodeBackend gives configDir strict precedence over env.CLAUDE_CONFIG_DIR
  const authoritativeDir = join(dir, 'authoritative-claude');
  let observedConfigDir: string | undefined;
  const backend = new ClaudeCodeBackend({
    configDir: authoritativeDir,
    env: { CLAUDE_CONFIG_DIR: join(dir, 'spoofed-claude') },
    exec: async (_bin, args, opts) => {
      observedConfigDir = opts?.env?.CLAUDE_CONFIG_DIR;
      if (args[0] === '--version') return { code: 0, stdout: '2.1.319 (Claude Code)\n', stderr: '' };
      return {
        code: 0,
        stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }),
        stderr: '',
      };
    },
  });
  await backend.probe();
  assert.equal(observedConfigDir, resolve(authoritativeDir));
});
