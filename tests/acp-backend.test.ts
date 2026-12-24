import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { AcpBackend } from '../src/server/acp.ts';
import { AgentTurnError } from '../src/server/agent-backend.ts';
import { Fault } from '../src/server/store-core.ts';
import { runtimePath } from '../src/server/runtime-paths.ts';

interface FakeAcpConfig {
  httpMcp?: boolean;
  loadSession?: boolean;
  forkSession?: boolean;
  knownSessions?: Set<string>;
  onPrompt?: (
    params: any,
    send: (msg: unknown) => void,
    requestClient: (method: string, params: unknown) => Promise<any>,
  ) => Promise<any>;
}

function createFakeAcpSpawn(config: FakeAcpConfig = {}) {
  const received: any[] = [];
  const known = config.knownSessions ?? new Set<string>(['acp-sess-1']);
  let nextSessionNum = 1;

  const fakeSpawn = () => {
    const child = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let exitCode: number | null = null;
    let clientSeq = 1000;
    const pendingClientReqs = new Map<number, (msg: any) => void>();

    const send = (msg: unknown) => {
      stdout.write(`${JSON.stringify(msg)}\n`);
    };

    const requestClient = (method: string, params: unknown) =>
      new Promise<any>((resolve) => {
        const id = ++clientSeq;
        pendingClientReqs.set(id, resolve);
        send({ jsonrpc: '2.0', id, method, params });
      });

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
        if (exitCode === null) {
          exitCode = 0;
          stdout.end();
          stderr.end();
          queueMicrotask(() => child.emit('close', 0));
        }
        return true;
      },
    });

    const rl = createInterface({ input: stdin });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      // Response to our server->client request (e.g. fs/write_text_file)
      if (!msg.method && msg.id !== undefined && pendingClientReqs.has(Number(msg.id))) {
        const resolver = pendingClientReqs.get(Number(msg.id))!;
        pendingClientReqs.delete(Number(msg.id));
        resolver(msg);
        return;
      }
      received.push(msg);

      if (msg.method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'GenericACP', version: '1.2.3' },
            agentCapabilities: {
              loadSession: config.loadSession ?? true,
              mcpCapabilities: { http: config.httpMcp ?? true, sse: false },
              promptCapabilities: { image: true },
              sessionCapabilities: {
                ...(config.forkSession ? { fork: {} } : {}),
              },
            },
          },
        });
        return;
      }

      if (msg.method === 'session/new') {
        const sessionId = `acp-sess-${nextSessionNum++}`;
        known.add(sessionId);
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId,
            models: {
              availableModels: [{ modelId: 'generic/model-a', name: 'Model A' }],
            },
          },
        });
        return;
      }

      if (msg.method === 'session/load') {
        if (!known.has(msg.params?.sessionId)) {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32004, message: 'Session not found' },
          });
          return;
        }
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
        return;
      }

      if (msg.method === 'session/fork') {
        if (!known.has(msg.params?.sessionId)) {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32004, message: 'Source session not found' },
          });
          return;
        }
        const forkedId = `acp-fork-${nextSessionNum++}`;
        known.add(forkedId);
        send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: forkedId } });
        return;
      }

      if (msg.method === 'session/set_model') {
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
        return;
      }

      if (msg.method === 'session/prompt') {
        void (async () => {
          if (config.onPrompt) {
            const result = await config.onPrompt(msg.params, send, requestClient);
            send({ jsonrpc: '2.0', id: msg.id, result });
            return;
          }
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: msg.params.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'ACP response OK' },
              },
            },
          });
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 10 } },
          });
        })();
        return;
      }

      if (msg.method === 'session/cancel') {
        return;
      }

      if (msg.id !== undefined) {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `Method not found: ${msg.method}` },
        });
      }
    });

    return child;
  };

  return { fakeSpawn, received };
}

test('AcpBackend executes standard ACP lifecycle, injects HTTP or stdio MCP servers by capability, and refuses read-only writes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'phantom-acp-unit-'));
  await writeFile(join(dir, 'hello.txt'), 'line1\nline2\nline3\n', 'utf8');
  t.after(() => rm(dir, { recursive: true, force: true }));

  let readRes: any;
  let roWriteRes: any;
  let roPermRes: any;
  let traversalRes: any;

  const { fakeSpawn, received } = createFakeAcpSpawn({
    httpMcp: true,
    loadSession: true,
    forkSession: true,
    onPrompt: async (params, send, requestClient) => {
      readRes = await requestClient('fs/read_text_file', {
        sessionId: params.sessionId,
        path: 'hello.txt',
        line: 2,
        limit: 1,
      });
      roWriteRes = await requestClient('fs/write_text_file', {
        sessionId: params.sessionId,
        path: 'evil.txt',
        content: 'should not write',
      });
      traversalRes = await requestClient('fs/read_text_file', {
        sessionId: params.sessionId,
        path: '../outside-secret.txt',
      });
      roPermRes = await requestClient('session/request_permission', {
        sessionId: params.sessionId,
        toolCall: { toolCallId: 'tc-1', title: 'bash', kind: 'execute' },
        options: [
          { optionId: 'allow-1', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny-1', name: 'Reject', kind: 'reject_once' },
        ],
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'read hello.txt', kind: 'read' },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', title: 'read hello.txt', kind: 'read', status: 'completed' },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done!' } },
        },
      });
      return { stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 12, totalTokens: 62 } };
    },
  });

  const backend = new AcpBackend({
    binaryPath: 'fake-acp',
    args: ['acp'],
    spawn: fakeSpawn,
  });
  t.after(() => backend.stop());

  await backend.start();
  const sid = await backend.thread({
    cwd: dir,
    profile: { model: 'generic/model-a', effort: 'medium' },
    instructions: 'Be read-only',
    writable: false,
    tools: [{ name: 'create_task', description: 'Create', inputSchema: { type: 'object' } }],
    mcpEndpoint: { url: 'http://127.0.0.1:41234/mcp', token: 'tok-acp-1', serverName: 'phantom_host' },
  });

  const turnRes = await backend.prompt(sid, 'Inspect hello.txt');
  assert.equal(turnRes.text, 'Done!');
  assert.equal(turnRes.usage?.totalTokens, 62);

  // Verify HTTP MCP server was injected since agentCapabilities.mcpCapabilities.http === true
  const newReq = received.find((m) => m.method === 'session/new');
  assert.deepEqual(newReq.params.mcpServers, [
    {
      type: 'http',
      name: 'phantom_host',
      url: 'http://127.0.0.1:41234/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer tok-acp-1' }],
    },
  ]);

  // Verify fs/read_text_file line slicing worked, fs/write_text_file & path traversal refused, execute perm rejected
  assert.equal(readRes.result.content, 'line2');
  assert.equal(roWriteRes.error.code, -32003);
  assert.equal(existsSync(join(dir, 'evil.txt')), false);
  assert.equal(traversalRes.error.code, -32003);
  assert.deepEqual(roPermRes.result, { outcome: { outcome: 'selected', optionId: 'deny-1' } });

  // Verify session/load succeeds for known session and fails explicitly for missing session
  const loaded = await backend.thread({
    cwd: dir,
    profile: { model: 'generic/model-a', effort: 'medium' },
    instructions: 'Resume',
    threadId: sid,
    writable: true,
  });
  assert.equal(loaded, sid);

  await assert.rejects(
    () =>
      backend.thread({
        cwd: dir,
        profile: { model: 'generic/model-a', effort: 'medium' },
        instructions: 'Resume missing',
        threadId: 'nonexistent-acp-999',
        writable: true,
      }),
    (err: unknown) =>
      err instanceof Fault && err.descriptor?.code === 'session_history_unavailable',
  );

  // Verify session/fork creates distinct read-only session
  const forkedId = await backend.forkReadOnlyThread({
    sourceThreadId: sid,
    cwd: dir,
    profile: { model: 'generic/model-a', effort: 'medium' },
    instructions: 'Owner question',
    dataDir: dir,
  });
  assert.notEqual(forkedId, sid);

  // Verify read-only probe() reports agentInfo & protocolVersion
  const probe = await backend.probe();
  assert.equal(probe.backend, 'acp');
  assert.equal(probe.protocol, 'acp');
  assert.equal(probe.protocolVersion, 1);
  assert.equal(probe.version, 'GenericACP 1.2.3');
});

test('AcpBackend falls back to stdio MCP bridge when agent lacks http MCP capability, supports writable fs/write_text_file, and sends session/cancel on abort', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'phantom-acp-stdio-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let resolveCancelWait: (() => void) | undefined;
  let cancelPromptStarted: (() => void) | undefined;
  let writeResult: any;

  const { fakeSpawn, received } = createFakeAcpSpawn({
    httpMcp: false,
    loadSession: false,
    forkSession: false,
    onPrompt: async (params, _send, requestClient) => {
      if (params.prompt[0].text.includes('WRITE_TEST')) {
        writeResult = await requestClient('fs/write_text_file', {
          sessionId: params.sessionId,
          path: 'created.txt',
          content: 'written via ACP',
        });
        return { stopReason: 'end_turn' };
      }
      await new Promise<void>((resolve) => {
        resolveCancelWait = resolve;
        cancelPromptStarted?.();
      });
      return { stopReason: 'cancelled' };
    },
  });

  const backend = new AcpBackend({
    binaryPath: 'stdio-only-acp',
    spawn: fakeSpawn,
  });
  t.after(() => backend.stop());

  await backend.start();
  const sid = await backend.thread({
    cwd: dir,
    profile: { model: 'default', effort: 'medium' },
    instructions: 'Writable session',
    writable: true,
    mcpEndpoint: { url: 'http://127.0.0.1:42222/mcp', token: 'tok-bridge-2' },
  });

  // Must automatically fall back to scripts/mcp-stdio-bridge.mjs!
  const newReq = received.find((m) => m.method === 'session/new');
  assert.equal(newReq.params.mcpServers[0].command, process.execPath);
  assert.equal(newReq.params.mcpServers[0].args[0], runtimePath('scripts', 'mcp-stdio-bridge.mjs'));
  assert.deepEqual(newReq.params.mcpServers[0].env, [
    { name: 'PHANTOM_MCP_URL', value: 'http://127.0.0.1:42222/mcp' },
    { name: 'PHANTOM_MCP_TOKEN', value: 'tok-bridge-2' },
  ]);

  // Writable fs/write_text_file succeeds inside workspace
  await backend.prompt(sid, 'WRITE_TEST');
  assert.deepEqual(writeResult.result, {});
  assert.equal(await readFile(join(dir, 'created.txt'), 'utf8'), 'written via ACP');

  // Unsupported loadSession and forkSession fail explicitly
  await assert.rejects(
    () =>
      backend.thread({
        cwd: dir,
        profile: { model: 'default', effort: 'medium' },
        instructions: 'Resume',
        threadId: sid,
        writable: true,
      }),
    (err: unknown) =>
      err instanceof Fault && err.descriptor?.code === 'session_history_unavailable',
  );
  await assert.rejects(
    () =>
      backend.forkReadOnlyThread({
        sourceThreadId: sid,
        cwd: dir,
        profile: { model: 'default', effort: 'medium' },
        instructions: 'Fork',
        dataDir: dir,
      }),
    (err: unknown) =>
      err instanceof Fault && err.descriptor?.code === 'session_fork_unsupported',
  );

  // Abort sends session/cancel notification and rejects as interrupted
  const controller = new AbortController();
  cancelPromptStarted = () => {
    controller.abort();
    resolveCancelWait?.();
  };
  const promptPromise = backend.prompt(sid, 'CANCEL_TEST', { signal: controller.signal });
  await assert.rejects(
    () => promptPromise,
    (err: unknown) => err instanceof AgentTurnError && err.status === 'interrupted',
  );
  assert.ok(received.some((m) => m.method === 'session/cancel' && m.params?.sessionId === sid));

  // Verify zero vendor-specific checks inside src/server/acp.ts
  const acpSource = await readFile(runtimePath('src', 'server', 'acp.ts'), 'utf8');
  assert.equal(/opencode|claude|codex|cursor|windsurf/i.test(acpSource), false);
});

test('AcpBackend blocks symlink escapes in fs read/write, enforces strict read-only permissions, isolates modelCapabilities() cwd, and keeps configDir authoritative', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'phantom-acp-sec-work-'));
  const outsideDir = await mkdtemp(join(tmpdir(), 'phantom-acp-sec-out-'));
  const authConfigDir = join(workDir, 'auth-config');
  t.after(async () => {
    await rm(workDir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  });

  await writeFile(join(outsideDir, 'secret.txt'), 'OUTSIDE_SECRET', 'utf8');
  await symlink(
    outsideDir,
    join(workDir, 'escape-link'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );

  let symlinkReadRes: any;
  let symlinkWriteRes: any;
  let editSpoofPermRes: any;
  let execSpoofPermRes: any;
  let outsideLocPermRes: any;
  let symlinkLocPermRes: any;
  let hostToolPermRes: any;
  let capturedSpawnEnv: NodeJS.ProcessEnv | undefined;

  const { fakeSpawn, received } = createFakeAcpSpawn({
    httpMcp: true,
    loadSession: true,
    onPrompt: async (params, _send, requestClient) => {
      const promptText = String(params.prompt[0]?.text ?? '');
      if (promptText.includes('READONLY_SEC')) {
        symlinkReadRes = await requestClient('fs/read_text_file', {
          sessionId: params.sessionId,
          path: 'escape-link/secret.txt',
        });
        // Spoofed edit tool whose title ends with /create_task must be DENIED
        editSpoofPermRes = await requestClient('session/request_permission', {
          sessionId: params.sessionId,
          toolCall: { toolCallId: 'p1', title: 'src/create_task', kind: 'edit' },
          options: [
            { optionId: 'allow-1', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny-1', name: 'Deny', kind: 'reject_once' },
          ],
        });
        // Execute tool spoofing /create_task must be DENIED
        execSpoofPermRes = await requestClient('session/request_permission', {
          sessionId: params.sessionId,
          toolCall: { toolCallId: 'p2', title: 'sh /create_task', kind: 'execute' },
          options: [
            { optionId: 'allow-1', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny-1', name: 'Deny', kind: 'reject_once' },
          ],
        });
        // Read tool targeting path outside workspace must be DENIED
        outsideLocPermRes = await requestClient('session/request_permission', {
          sessionId: params.sessionId,
          toolCall: {
            toolCallId: 'p3',
            title: 'Read file',
            kind: 'read',
            locations: [{ path: '../outside.txt' }],
          },
          options: [
            { optionId: 'allow-1', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny-1', name: 'Deny', kind: 'reject_once' },
          ],
        });
        // Read tool targeting symlinked path outside workspace must be DENIED
        symlinkLocPermRes = await requestClient('session/request_permission', {
          sessionId: params.sessionId,
          toolCall: {
            toolCallId: 'p4',
            title: 'Read symlink',
            kind: 'read',
            locations: [{ path: 'escape-link/secret.txt' }],
          },
          options: [
            { optionId: 'allow-1', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny-1', name: 'Deny', kind: 'reject_once' },
          ],
        });
        // Exact registered host MCP tool name is ALLOWED
        hostToolPermRes = await requestClient('session/request_permission', {
          sessionId: params.sessionId,
          toolCall: { toolCallId: 'p5', title: 'mcp__phantom_host__create_task', kind: 'other' },
          options: [
            { optionId: 'allow-1', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny-1', name: 'Deny', kind: 'reject_once' },
          ],
        });
      } else if (promptText.includes('WRITABLE_SYMLINK')) {
        symlinkWriteRes = await requestClient('fs/write_text_file', {
          sessionId: params.sessionId,
          path: 'escape-link/pwned.txt',
          content: 'ESCAPED',
        });
      }
      return { stopReason: 'end_turn' };
    },
  });

  const backend = new AcpBackend({
    binaryPath: 'generic-acp',
    configDir: authConfigDir,
    env: {
      ACP_CONFIG_DIR: join(workDir, 'rogue-override'),
      XDG_CONFIG_HOME: join(workDir, 'rogue-xdg'),
    },
    spawn: (_bin, _args, opts) => {
      capturedSpawnEnv = opts.env;
      return fakeSpawn();
    },
  });
  t.after(() => backend.stop());

  await backend.start();
  assert.equal(capturedSpawnEnv?.ACP_CONFIG_DIR, resolve(authConfigDir));
  assert.equal(capturedSpawnEnv?.XDG_CONFIG_HOME, resolve(authConfigDir));

  // Verify modelCapabilities() uses an isolated temp dir (never process.cwd()) and cleans it up
  await backend.modelCapabilities();
  const modelCapNew = received.find((m) => m.method === 'session/new');
  assert.ok(modelCapNew?.params?.cwd);
  assert.notEqual(resolve(modelCapNew.params.cwd), resolve(process.cwd()));
  assert.equal(existsSync(modelCapNew.params.cwd), false, 'modelCapabilities temp cwd must be removed');

  const roSid = await backend.thread({
    cwd: workDir,
    profile: { model: 'generic/model-a', effort: 'medium' },
    instructions: 'Read-only security check',
    writable: false,
    tools: [{ name: 'create_task', description: 'Create task', inputSchema: { type: 'object' } }],
    mcpEndpoint: { url: 'http://127.0.0.1:41111/mcp', token: 'tok-ro', serverName: 'phantom_host' },
  });
  await backend.prompt(roSid, 'READONLY_SEC');

  assert.equal(symlinkReadRes.error.code, -32003);
  assert.deepEqual(editSpoofPermRes.result, { outcome: { outcome: 'selected', optionId: 'deny-1' } });
  assert.deepEqual(execSpoofPermRes.result, { outcome: { outcome: 'selected', optionId: 'deny-1' } });
  assert.deepEqual(outsideLocPermRes.result, { outcome: { outcome: 'selected', optionId: 'deny-1' } });
  assert.deepEqual(symlinkLocPermRes.result, { outcome: { outcome: 'selected', optionId: 'deny-1' } });
  assert.deepEqual(hostToolPermRes.result, { outcome: { outcome: 'selected', optionId: 'allow-1' } });

  const rwSid = await backend.thread({
    cwd: workDir,
    profile: { model: 'generic/model-a', effort: 'medium' },
    instructions: 'Writable symlink check',
    writable: true,
  });
  await backend.prompt(rwSid, 'WRITABLE_SYMLINK');
  assert.equal(symlinkWriteRes.error.code, -32003);
  assert.equal(existsSync(join(outsideDir, 'pwned.txt')), false);
});
