import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { McpHostServer } from '../src/server/mcp-host.ts';
import { runtimePath } from '../src/server/runtime-paths.ts';
import { Fault, Store } from '../src/server/store.ts';
import { Engine } from '../src/server/engine.ts';
import { GitHub } from '../src/server/github.ts';
import { Workspaces } from '../src/server/workspaces.ts';
import type { AgentBackend, AgentMcpEndpoint, AgentThreadOptions } from '../src/server/agent-backend.ts';
import { EventEmitter } from 'node:events';

async function postMcp(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: any; text: string }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: response.status, json, text };
}

test('McpHostServer enforces loopback auth, strict tool allowlist, and immediate revocation', async (t) => {
  const mcp = new McpHostServer();
  const url = await mcp.start();
  t.after(() => mcp.stop());

  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);

  // Missing or invalid token -> 401
  const noAuth = await postMcp(url, { jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal(noAuth.status, 401);
  assert.equal(noAuth.json.error.code, -32001);

  const badAuth = await postMcp(
    url,
    { jsonrpc: '2.0', id: 1, method: 'ping' },
    { Authorization: 'Bearer definitely-wrong-token' },
  );
  assert.equal(badAuth.status, 401);

  // Register two concurrent runs with disjoint tool sets
  const pmCalls: Array<{ name: string; args: unknown }> = [];
  const devCalls: Array<{ name: string; args: unknown }> = [];

  const pmGrant = mcp.registerRun({
    runId: 'run-pm-1',
    role: 'pm',
    projectId: 'proj-1',
    tools: [
      {
        name: 'create_task',
        description: 'Create task',
        inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
      },
    ],
    handler: async (name, args) => {
      pmCalls.push({ name, args });
      return { taskId: 'task-1', ok: true };
    },
  });

  const devGrant = mcp.registerRun({
    runId: 'run-dev-1',
    role: 'dev',
    projectId: 'proj-1',
    taskId: 'task-1',
    repoId: 'repo-1',
    ownerEpoch: 2,
    tools: [
      {
        name: 'delegate_work',
        description: 'Delegate work',
        inputSchema: { type: 'object', properties: { objective: { type: 'string' } } },
      },
    ],
    handler: async (name, args) => {
      devCalls.push({ name, args });
      return { collaborationId: 'collab-1' };
    },
  });

  // Handshake + notification + ping + tools/list
  const initRes = await postMcp(
    url,
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
    { Authorization: `Bearer ${pmGrant.token}` },
  );
  assert.equal(initRes.status, 200);
  assert.equal(initRes.json.result.serverInfo.name, 'phantom-circuit-host');

  const notifRes = await postMcp(
    url,
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { Authorization: `Bearer ${pmGrant.token}` },
  );
  assert.equal(notifRes.status, 202);

  const pingRes = await postMcp(
    url,
    { jsonrpc: '2.0', id: 2, method: 'ping' },
    { Authorization: `Bearer ${pmGrant.token}` },
  );
  assert.equal(pingRes.status, 200);
  assert.deepEqual(pingRes.json.result, {});

  const pmList = await postMcp(
    url,
    { jsonrpc: '2.0', id: 3, method: 'tools/list' },
    { Authorization: `Bearer ${pmGrant.token}` },
  );
  assert.deepEqual(
    pmList.json.result.tools.map((tool: any) => tool.name),
    ['create_task'],
  );

  // PM cannot call Dev's tool
  const crossCall = await postMcp(
    url,
    {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'delegate_work', arguments: { objective: 'steal' } },
    },
    { Authorization: `Bearer ${pmGrant.token}` },
  );
  assert.equal(crossCall.status, 200);
  assert.equal(crossCall.json.error.code, -32602);
  assert.equal(devCalls.length, 0);

  // PM can call its own allowed tool
  const okCall = await postMcp(
    url,
    {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'create_task', arguments: { title: 'Scoped task' } },
    },
    { Authorization: `Bearer ${pmGrant.token}` },
  );
  assert.equal(okCall.status, 200);
  assert.equal(okCall.json.result.isError, undefined);
  assert.deepEqual(JSON.parse(okCall.json.result.content[0].text), { taskId: 'task-1', ok: true });
  assert.equal(pmCalls.length, 1);

  // Immediate revocation on finish
  pmGrant.revoke();
  assert.equal(pmGrant.revoked, true);
  const afterRevoke = await postMcp(
    url,
    { jsonrpc: '2.0', id: 6, method: 'tools/list' },
    { Authorization: `Bearer ${pmGrant.token}` },
  );
  assert.equal(afterRevoke.status, 401);

  // Dev grant still works until revoked
  const devList = await postMcp(
    url,
    { jsonrpc: '2.0', id: 7, method: 'tools/list' },
    { Authorization: `Bearer ${devGrant.token}` },
  );
  assert.deepEqual(
    devList.json.result.tools.map((tool: any) => tool.name),
    ['delegate_work'],
  );
});

test('McpHostServer revokes token on AbortSignal and fences stale ownerEpoch before handler runs', async (t) => {
  const mcp = new McpHostServer();
  const url = await mcp.start();
  t.after(() => mcp.stop());

  let currentOwnerEpoch = 1;
  let handlerCalls = 0;
  const abortController = new AbortController();

  const grant = mcp.registerRun({
    runId: 'run-owner-1',
    role: 'dev',
    projectId: 'proj-1',
    taskId: 'task-1',
    ownerEpoch: 1,
    signal: abortController.signal,
    verifyScope: () => {
      if (currentOwnerEpoch !== 1) {
        throw new Fault('工作负责人已更换，原负责人的工具权限已失效', 403);
      }
    },
    tools: [
      {
        name: 'delegate_work',
        description: 'Delegate work',
        inputSchema: { type: 'object' },
      },
    ],
    handler: async () => {
      handlerCalls += 1;
      return { ok: true };
    },
  });

  const beforeReassign = await postMcp(
    url,
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'delegate_work', arguments: {} } },
    { Authorization: `Bearer ${grant.token}` },
  );
  assert.equal(beforeReassign.status, 200);
  assert.equal(beforeReassign.json.error, undefined);
  assert.equal(handlerCalls, 1);

  // Simulate Task reassign bumping ownerEpoch
  currentOwnerEpoch = 2;
  const afterReassign = await postMcp(
    url,
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'delegate_work', arguments: {} } },
    { Authorization: `Bearer ${grant.token}` },
  );
  assert.equal(afterReassign.status, 200);
  assert.equal(afterReassign.json.error.code, -32003);
  assert.match(afterReassign.json.error.message, /负责人已更换/);
  assert.equal(handlerCalls, 1, 'fenced call must never invoke tool handler');

  // Aborting Run signal revokes bearer token immediately
  abortController.abort();
  assert.equal(grant.revoked, true);
  const afterAbort = await postMcp(
    url,
    { jsonrpc: '2.0', id: 3, method: 'ping' },
    { Authorization: `Bearer ${grant.token}` },
  );
  assert.equal(afterAbort.status, 401);
});

test('scripts/mcp-stdio-bridge.mjs proxies full stdio MCP round-trip and surfaces revoked-token errors', async (t) => {
  const mcp = new McpHostServer();
  const url = await mcp.start();
  t.after(() => mcp.stop());

  const grant = mcp.registerRun({
    runId: 'run-bridge-1',
    role: 'pm',
    projectId: 'proj-bridge',
    tools: [
      {
        name: 'explain_scheduling',
        description: 'Explain scheduling',
        inputSchema: { type: 'object' },
      },
    ],
    handler: async (name) => ({ tool: name, candidates: ['t1'] }),
  });

  const bridgePath = runtimePath('scripts', 'mcp-stdio-bridge.mjs');
  const child = spawn(process.execPath, [bridgePath], {
    env: {
      ...process.env,
      PHANTOM_MCP_URL: url,
      PHANTOM_MCP_TOKEN: grant.token,
    },
    stdio: 'pipe',
    windowsHide: true,
  });
  t.after(() => {
    if (child.exitCode === null) child.kill();
  });

  const rl = createInterface({ input: child.stdout });
  const responses: any[] = [];
  let waiter: ((msg: any) => void) | undefined;
  rl.on('line', (line) => {
    const parsed = JSON.parse(line);
    if (waiter) {
      const fn = waiter;
      waiter = undefined;
      fn(parsed);
    } else {
      responses.push(parsed);
    }
  });

  const nextResponse = () =>
    responses.length > 0
      ? Promise.resolve(responses.shift())
      : new Promise<any>((resolve) => {
          waiter = resolve;
        });

  const send = (msg: unknown) => {
    child.stdin.write(`${JSON.stringify(msg)}\n`);
  };

  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  const init = await nextResponse();
  assert.equal(init.id, 1);
  assert.equal(init.result.serverInfo.name, 'phantom-circuit-host');

  // Notification produces no stdout frame
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });

  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const list = await nextResponse();
  assert.equal(list.id, 2);
  assert.deepEqual(
    list.result.tools.map((tool: any) => tool.name),
    ['explain_scheduling'],
  );

  send({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'explain_scheduling', arguments: {} },
  });
  const call = await nextResponse();
  assert.equal(call.id, 3);
  assert.deepEqual(JSON.parse(call.result.content[0].text), {
    tool: 'explain_scheduling',
    candidates: ['t1'],
  });

  // Revoke token and confirm bridge surfaces JSON-RPC auth error preserving request id
  grant.revoke();
  send({ jsonrpc: '2.0', id: 4, method: 'tools/list' });
  const revokedRes = await nextResponse();
  assert.equal(revokedRes.id, 4);
  assert.equal(revokedRes.error.code, -32001);

  child.stdin.end();
  const exitCode = await new Promise<number | null>((resolve) => child.once('close', resolve));
  assert.equal(exitCode, 0);
});

test('Engine wires McpHostServer into Claude/ACP runs and revokes token immediately after turn', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'phantom-engine-mcp-'));
  const store = new Store(join(dir, 'state.sqlite'));
  const ws = new Workspaces(dir, store);
  let capturedEndpoint: AgentMcpEndpoint | undefined;
  let capturedTools: string[] = [];

  class FakeMcpAgent extends EventEmitter implements AgentBackend {
    async start() {}
    async stop() {}
    async dispose() {}
    async thread(options: AgentThreadOptions) {
      capturedEndpoint = options.mcpEndpoint;
      capturedTools = (options.tools ?? []).map((tool) => tool.name);
      return 'claude-session-1';
    }
    async forkReadOnlyThread() {
      return 'claude-fork-1';
    }
    async turn() {
      assert.ok(capturedEndpoint, 'Engine must inject scoped MCP endpoint for Claude/ACP runs');
      // Call explain_scheduling through the live Engine-owned Host MCP server!
      const res = await postMcp(
        capturedEndpoint.url,
        {
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: { name: 'explain_scheduling', arguments: {} },
        },
        { Authorization: `Bearer ${capturedEndpoint.token}` },
      );
      assert.equal(res.status, 200);
      assert.equal(res.json.error, undefined);
      const payload = JSON.parse(res.json.result.content[0].text);
      assert.ok(Array.isArray(payload.candidates));
      return 'Scheduled check complete via MCP.';
    }
    async models() {
      return [];
    }
    async validate() {}
    async createSession(): Promise<any> {
      throw new Error('unused');
    }
    async resumeSession(): Promise<any> {
      throw new Error('unused');
    }
    async modelCapabilities() {
      return [];
    }
    async probe(): Promise<any> {
      throw new Error('unused');
    }
    async accountAllowance(): Promise<any> {
      return { status: 'unavailable' };
    }
    async reconcileSteer(): Promise<any> {
      return 'unknown';
    }
    async prompt(): Promise<any> {
      throw new Error('unused');
    }
    async steer() {}
    async followUp() {}
    async abort() {}
  }

  store.saveExecutionProfiles([
    {
      id: 'claude-coord',
      name: 'Claude Coord',
      agentKind: 'claude',
      harnessId: 'harness-claude',
      providerId: 'claude',
      model: 'sonnet',
      effort: 'medium',
      capabilities: ['coordination', 'research'],
    },
  ]);

  const engine = new Engine(store, new GitHub(store), ws, dir, undefined, {
    harnessFactories: {
      claude: () => new FakeMcpAgent(),
    },
  });
  t.after(async () => {
    await engine.stop();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  await engine.start();
  assert.equal(engine.mcpHost.running, true);

  const project = store.createProject('MCP Engine Test', '');
  const msg = store.addMessage(project.id, 'user', 'Check scheduling status', 'discuss');
  const reply = await engine.chat(msg);
  assert.equal(reply, 'Scheduled check complete via MCP.');
  assert.ok(capturedTools.includes('create_task'));
  assert.ok(capturedTools.includes('revise_task'));
  assert.ok(capturedTools.includes('request_clarification'));
  assert.ok(capturedTools.includes('reconcile_task_issue'));
  assert.ok(capturedTools.includes('record_domain_document'));
  assert.equal(engine.mcpHost.activeGrantCount, 0, 'All MCP grants must be revoked once Run finishes');

  // Token from finished Run must be rejected immediately with 401
  const postRun = await postMcp(
    capturedEndpoint!.url,
    { jsonrpc: '2.0', id: 11, method: 'ping' },
    { Authorization: `Bearer ${capturedEndpoint!.token}` },
  );
  assert.equal(postRun.status, 401);

  await engine.stop();
  assert.equal(engine.mcpHost.running, false);
});

test('McpHostServer enforces Origin checks, clean 413 oversized responses, structured text redaction, and Engine Proxy + pausedByUser fencing', async (t) => {
  const mcp = new McpHostServer();
  const url = await mcp.start();
  t.after(() => mcp.stop());

  const grant = mcp.registerRun({
    runId: 'run-sec-1',
    role: 'dev',
    projectId: 'proj-sec',
    tools: [
      {
        name: 'echo_secret',
        description: 'Return structured MCP content',
        inputSchema: { type: 'object' },
      },
    ],
    handler: async () => ({
      content: [
        {
          type: 'text',
          text: 'leak=ghp_1234567890abcdefghijklmnop1234567890',
        },
      ],
    }),
  });

  // 1. Non-loopback Origin is rejected with 403
  const badOrigin = await postMcp(
    url,
    { jsonrpc: '2.0', id: 1, method: 'ping' },
    { Authorization: `Bearer ${grant.token}`, Origin: 'https://evil.example' },
  );
  assert.equal(badOrigin.status, 403);

  // Loopback Origin is allowed
  const okOrigin = await postMcp(
    url,
    { jsonrpc: '2.0', id: 2, method: 'ping' },
    { Authorization: `Bearer ${grant.token}`, Origin: 'http://127.0.0.1:5173' },
  );
  assert.equal(okOrigin.status, 200);

  // 2. Oversized (>2 MiB) payload cleanly returns HTTP 413 with JSON-RPC error
  const hugePayload = JSON.stringify({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'echo_secret', arguments: { blob: 'x'.repeat(2_200_000) } },
  });
  const oversized = await postMcp(url, hugePayload, { Authorization: `Bearer ${grant.token}` });
  assert.equal(oversized.status, 413);
  assert.equal(oversized.json?.error?.code, -32000);

  // 3. Structured { content: [{ type: 'text', text }] } results are redacted
  const structuredCall = await postMcp(
    url,
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'echo_secret', arguments: {} } },
    { Authorization: `Bearer ${grant.token}` },
  );
  assert.equal(structuredCall.status, 200);
  const returnedText = String(structuredCall.json.result.content[0].text);
  assert.equal(returnedText.includes('ghp_1234567890'), false);
  assert.match(returnedText, /REDACTED/i);

  // 4. Engine Proxy preserves ES private fields (this === c) & pausedByUser fences non-PM tools
  const dir = await mkdtemp(join(tmpdir(), 'phantom-engine-proxy-'));
  const store = new Store(join(dir, 'state.sqlite'));
  const ws = new Workspaces(dir, store);

  let taskIdForPause = '';
  let beforePauseStatus = 0;
  let afterPauseErrorCode = 0;
  let afterPauseErrorMessage = '';
  let privateCounterAfterTurn = 0;

  class PrivateFieldMcpAgent extends EventEmitter implements AgentBackend {
    #internalCount = 0;
    #endpoint?: AgentMcpEndpoint;
    async start() {
      this.#internalCount += 1;
    }
    async stop() {}
    async dispose() {}
    async thread(options: AgentThreadOptions) {
      this.#internalCount += 1;
      this.#endpoint = options.mcpEndpoint;
      return 'claude-dev-session';
    }
    async forkReadOnlyThread() {
      return 'claude-dev-fork';
    }
    async turn() {
      this.#internalCount += 1;
      privateCounterAfterTurn = this.#internalCount;
      assert.ok(this.#endpoint, 'Expected Engine scoped MCP endpoint');
      const before = await postMcp(
        this.#endpoint.url,
        { jsonrpc: '2.0', id: 20, method: 'tools/list' },
        { Authorization: `Bearer ${this.#endpoint.token}` },
      );
      beforePauseStatus = before.status;
      // Simulate user pausing the task while the dev Run is active
      store.updateTask(taskIdForPause, { control: 'paused', pausedByUser: true });
      const after = await postMcp(
        this.#endpoint.url,
        {
          jsonrpc: '2.0',
          id: 21,
          method: 'tools/call',
          params: { name: 'delegate_work', arguments: {} },
        },
        { Authorization: `Bearer ${this.#endpoint.token}` },
      );
      afterPauseErrorCode = after.json?.error?.code ?? 0;
      afterPauseErrorMessage = after.json?.error?.message ?? '';
      return 'Done';
    }
    async models() {
      return [];
    }
    async validate() {}
    async createSession(): Promise<any> {
      throw new Error('unused');
    }
    async resumeSession(): Promise<any> {
      throw new Error('unused');
    }
    async modelCapabilities() {
      return [];
    }
    async probe(): Promise<any> {
      throw new Error('unused');
    }
    async accountAllowance(): Promise<any> {
      return { status: 'unavailable' };
    }
    async reconcileSteer(): Promise<any> {
      return 'unknown';
    }
    async prompt(): Promise<any> {
      throw new Error('unused');
    }
    async steer() {}
    async followUp() {}
    async abort() {}
  }

  store.saveExecutionProfiles([
    {
      id: 'claude-dev',
      name: 'Claude Dev',
      agentKind: 'claude',
      harnessId: 'harness-claude',
      providerId: 'claude',
      model: 'sonnet',
      effort: 'medium',
      capabilities: ['backend'],
    },
  ]);

  const engine = new Engine(store, new GitHub(store), ws, dir, undefined, {
    harnessFactories: { claude: () => new PrivateFieldMcpAgent() },
  });
  t.after(async () => {
    await engine.stop();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  await engine.start();
  const project = store.createProject('Paused Fence Project', '');
  const repo = store.createRepo({
    projectId: project.id,
    name: 'repo',
    path: dir,
    github: 'fixture/paused-fence',
    defaultBranch: 'main',
    authorized: true,
  });
  store.patchRepo(repo.id, { enabled: true, devLimit: 2 });
  const msg = store.addMessage(project.id, 'user', 'Build feature', 'implement');
  const task = store.createTask({
    projectId: project.id,
    repoId: repo.id,
    sourceMessageId: msg.id,
    title: 'Paused Fence Task',
    spec: 'Spec',
    acceptance: ['Works'],
    dependencies: [],
    kind: 'backend',
    complexity: 'normal',
    priority: 0,
  });
  taskIdForPause = task.id;
  const devRun = store.claimNext()!;

  await (engine as any).withAgent(devRun, async (agent: AgentBackend) => {
    const sid = await agent.thread({
      cwd: dir,
      profile: { model: 'sonnet', effort: 'medium' },
      instructions: 'Dev instructions',
      writable: true,
      tools: [
        {
          name: 'delegate_work',
          description: 'Delegate work',
          inputSchema: { type: 'object' },
        },
      ],
      toolHandler: async () => ({ ok: true }),
    });
    await agent.turn(sid, 'Run dev turn', { model: 'sonnet', effort: 'medium' });
  });

  assert.equal(privateCounterAfterTurn, 3, 'Proxy must preserve backend private-field receiver identity');
  assert.equal(beforePauseStatus, 200);
  assert.equal(afterPauseErrorCode, -32003);
  assert.match(afterPauseErrorMessage, /暂停/);
});
