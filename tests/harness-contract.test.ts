import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from 'node:child_process';
import { AcpBackend } from '../src/server/acp.ts';
import { createApp } from '../src/server/app.ts';
import { ClaudeCodeBackend } from '../src/server/claude.ts';
import { Codex } from '../src/server/codex.ts';
import { runDoctor } from '../src/server/doctor.ts';
import { Engine } from '../src/server/engine.ts';
import { GitHub } from '../src/server/github.ts';
import { HarnessRegistry } from '../src/server/harness-registry.ts';
import { OmpBackend, OMP_RPC_MAX_FRAME_BYTES, OMP_RPC_MAX_REASSEMBLED_BYTES } from '../src/server/omp.ts';
import { Previews } from '../src/server/preview.ts';
import { Store } from '../src/server/store.ts';
import { Workspaces } from '../src/server/workspaces.ts';
import { Collaborations } from '../src/server/collaboration.ts';
import type { AgentBackend } from '../src/server/agent-backend.ts';

function fakeProcess(onStart: (stdin: PassThrough, stdout: PassThrough, exit: (code: number) => void) => void) {
  const child = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let exitCode: number | null = null;
  const exit = (code: number) => {
    if (exitCode !== null) return;
    exitCode = code;
    stdout.end();
    stderr.end();
    queueMicrotask(() => child.emit('close', code));
  };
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
      exit(0);
      return true;
    },
  });
  onStart(stdin, stdout, exit);
  return child;
}

/**
 * Shared T3 Code-style conformance suite: every driver (Codex, OMP, Claude Code, ACP)
 * must honor start, probe, thread/turn execution, stop/dispose, and per-instance configDir isolation!
 */
test('shared harness contract: Codex, OmpBackend, ClaudeCodeBackend, and AcpBackend honor AgentBackend & configDir isolation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'phantom-harness-contract-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const envByDriver: Record<string, NodeJS.ProcessEnv | undefined> = {};

  // 1. Codex with CODEX_HOME isolation
  const codexConfig = join(dir, 'codex-acct-1');
  const codex = new Codex({
    configDir: codexConfig,
    env: { CUSTOM_CODEX_TAG: 'acct-1' },
    launch: (_bin, _args, opts: SpawnOptionsWithoutStdio) => {
      envByDriver.codex = opts.env;
      return fakeProcess((stdin, stdout) => {
        const rl = createInterface({ input: stdin });
        rl.on('line', (line) => {
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n');
          } else if (msg.method === 'model/list') {
            stdout.write(
              JSON.stringify({
                id: msg.id,
                result: {
                  data: [{ id: 'gpt-5', model: 'gpt-5', displayName: 'GPT-5', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }] }],
                },
              }) + '\n',
            );
          } else if (msg.method === 'account/read') {
            stdout.write(JSON.stringify({ id: msg.id, result: { account: { type: 'chatgpt' } } }) + '\n');
          } else if (msg.method === 'account/rateLimits/read' || msg.method === 'account/usage/read') {
            stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n');
          } else if (msg.method === 'thread/start') {
            stdout.write(
              JSON.stringify({
                id: msg.id,
                result: {
                  thread: { id: 'codex-t-1' },
                  model: 'gpt-5',
                  modelProvider: 'openai',
                  reasoningEffort: 'medium',
                },
              }) + '\n',
            );
          } else if (msg.method === 'turn/start') {
            stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: 'turn-1' } } }) + '\n');
            stdout.write(
              JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: 'codex-t-1', turnId: 'turn-1', delta: 'codex-ok' } }) + '\n',
            );
            stdout.write(
              JSON.stringify({ method: 'turn/completed', params: { threadId: 'codex-t-1', turn: { id: 'turn-1', status: 'completed' } } }) + '\n',
            );
          }
        });
      });
    },
  });

  // 2. OMP with OMP_CODING_AGENT_DIR & PI_CODING_AGENT_DIR isolation
  const ompConfig = join(dir, 'omp-acct-1');
  const omp = new OmpBackend({
    dataDir: join(dir, 'omp-data'),
    configDir: ompConfig,
    spawn: (_bin, _args, opts) => {
      envByDriver.omp = opts.env;
      return fakeProcess((stdin, stdout) => {
        queueMicrotask(() => {
          stdout.write(
            JSON.stringify({
              type: 'ready',
              protocolVersion: 2,
              supportedProtocolVersions: [2],
              maxFrameBytes: OMP_RPC_MAX_FRAME_BYTES,
              maxReassembledFrameBytes: OMP_RPC_MAX_REASSEMBLED_BYTES,
            }) + '\n',
          );
        });
        const rl = createInterface({ input: stdin });
        rl.on('line', (line) => {
          const msg = JSON.parse(line);
          if (msg.type === 'negotiate_protocol') {
            stdout.write(JSON.stringify({ id: msg.id, type: 'response', command: msg.type, success: true, data: {} }) + '\n');
          } else if (msg.type === 'get_state') {
            stdout.write(
              JSON.stringify({
                id: msg.id,
                type: 'response',
                command: msg.type,
                success: true,
                data: { sessionId: 'omp-s-1', model: { id: 'm1', provider: 'p1' }, thinkingLevel: 'medium' },
              }) + '\n',
            );
          } else if (msg.type === 'get_available_models') {
            stdout.write(
              JSON.stringify({
                id: msg.id,
                type: 'response',
                command: msg.type,
                success: true,
                data: { models: [{ id: 'm1', provider: 'p1', reasoningEfforts: ['medium'] }] },
              }) + '\n',
            );
          } else if (msg.type === 'set_model' || msg.type === 'set_thinking_level' || msg.type === 'new_session') {
            stdout.write(JSON.stringify({ id: msg.id, type: 'response', command: msg.type, success: true, data: {} }) + '\n');
          } else if (msg.type === 'prompt') {
            stdout.write(JSON.stringify({ id: msg.id, type: 'response', command: msg.type, success: true, data: {} }) + '\n');
            stdout.write(
              JSON.stringify({
                type: 'message_update',
                assistantMessageEvent: { delta: 'omp-ok' },
                message: { id: 'msg-1' },
              }) + '\n',
            );
            stdout.write(JSON.stringify({ type: 'agent_end', isTerminal: true, messages: [] }) + '\n');
          }
        });
      });
    },
  });

  // 3. ClaudeCodeBackend with CLAUDE_CONFIG_DIR isolation
  const claudeConfig = join(dir, 'claude-acct-1');
  const claude = new ClaudeCodeBackend({
    dataDir: join(dir, 'claude-data'),
    configDir: claudeConfig,
    exec: async (_bin, args, opts) => {
      envByDriver.claudeProbe = opts?.env;
      if (args[0] === '--version') return { code: 0, stdout: '2.1.319 (Claude Code)\n', stderr: '' };
      return { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }), stderr: '' };
    },
    spawn: (_bin, _args, opts) => {
      envByDriver.claude = opts.env;
      return fakeProcess((stdin, stdout, exit) => {
        stdin.resume();
        stdin.on('end', () => {
          stdout.write(
            JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'claude-ok', session_id: 'claude-s-1' }) + '\n',
          );
          exit(0);
        });
      });
    },
  });

  // 4. AcpBackend with ACP_CONFIG_DIR / XDG_CONFIG_HOME isolation
  const acpConfig = join(dir, 'acp-acct-1');
  const acp = new AcpBackend({
    binaryPath: 'generic-acp',
    args: ['acp'],
    configDir: acpConfig,
    spawn: (_bin, _args, opts) => {
      envByDriver.acp = opts.env;
      return fakeProcess((stdin, stdout) => {
        const rl = createInterface({ input: stdin });
        rl.on('line', (line) => {
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            stdout.write(
              JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: { protocolVersion: 1, agentInfo: { name: 'AcpTest', version: '1.0' }, agentCapabilities: {} },
              }) + '\n',
            );
          } else if (msg.method === 'session/new') {
            stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-s-1' } }) + '\n');
          } else if (msg.method === 'session/set_model') {
            stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n');
          } else if (msg.method === 'session/prompt') {
            stdout.write(
              JSON.stringify({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: 'acp-s-1',
                  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'acp-ok' } },
                },
              }) + '\n',
            );
            stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\n');
          }
        });
      });
    },
  });

  const drivers: Array<{
    name: string;
    backend: AgentBackend;
    profile: { model: string; effort: string; provider?: string };
    expectedReply: string;
  }> = [
    { name: 'codex', backend: codex, profile: { model: 'gpt-5', effort: 'medium' }, expectedReply: 'codex-ok' },
    { name: 'omp', backend: omp, profile: { model: 'm1', effort: 'medium', provider: 'p1' }, expectedReply: 'omp-ok' },
    { name: 'claude', backend: claude, profile: { model: 'sonnet', effort: 'medium' }, expectedReply: 'claude-ok' },
    { name: 'acp', backend: acp, profile: { model: 'default', effort: 'medium' }, expectedReply: 'acp-ok' },
  ];

  for (const entry of drivers) {
    const probe = await entry.backend.probe(
      entry.name === 'omp' ? { cwd: dir, dataDir: join(dir, 'omp-data') } : undefined,
    );
    assert.equal(probe.backend, entry.name);
    await entry.backend.start(
      entry.name === 'omp'
        ? { cwd: dir, dataDir: join(dir, 'omp-data'), profile: entry.profile }
        : undefined,
    );
    const sid = await entry.backend.thread({
      cwd: dir,
      profile: entry.profile,
      instructions: 'Conformance check',
      writable: false,
    });
    assert.ok(sid.length > 0);
    const reply = await entry.backend.turn(sid, 'Ping', entry.profile);
    assert.equal(reply, entry.expectedReply);
    await entry.backend.dispose();
  }

  assert.equal(envByDriver.codex?.CODEX_HOME, resolve(codexConfig));
  assert.equal(envByDriver.codex?.CUSTOM_CODEX_TAG, 'acct-1');
  assert.equal(envByDriver.omp?.OMP_CODING_AGENT_DIR, resolve(ompConfig));
  assert.equal(envByDriver.omp?.PI_CODING_AGENT_DIR, resolve(ompConfig));
  assert.equal(envByDriver.claude?.CLAUDE_CONFIG_DIR, resolve(claudeConfig));
  assert.equal(envByDriver.claudeProbe?.CLAUDE_CONFIG_DIR, resolve(claudeConfig));
  assert.equal(envByDriver.acp?.ACP_CONFIG_DIR, resolve(acpConfig));
  assert.equal(envByDriver.acp?.XDG_CONFIG_HOME, resolve(acpConfig));
});

test('HarnessInstance CRUD, idempotent seeding, multi-account isolation, delete protection (409), and cross-harness ExecutionProfile selection', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'phantom-harness-crud-'));
  const dbPath = join(dir, 'state.sqlite');
  let store = new Store(dbPath);
  store.saveExecutionProfiles([]);

  // 1. Auto-seeded built-in harnesses present on fresh Store and in snapshot()
  const seededIds = store.listHarnesses().map((h) => h.id).sort();
  assert.deepEqual(seededIds, ['harness-claude', 'harness-codex', 'harness-omp']);
  assert.equal(store.snapshot().harnesses?.length, 3);

  // Edit built-in harness & delete built-in harness-omp -> reopen preserves edits & deletion!
  store.updateHarness('harness-claude', {
    name: 'Claude Primary',
    configDir: join(dir, 'claude-primary'),
  });
  store.deleteHarness('harness-omp');
  store.close();

  store = new Store(dbPath);
  const afterReopen = store.listHarnesses();
  assert.equal(afterReopen.some((h) => h.id === 'harness-omp'), false, 'Deleted built-in must not be resurrected');
  assert.equal(store.getHarness('harness-claude').name, 'Claude Primary');
  assert.equal(store.getHarness('harness-claude').configDir, join(dir, 'claude-primary'));

  // Re-add harness-omp and wire HTTP API with fake probe factories
  const ws = new Workspaces(dir, store);
  const engine = new Engine(store, new GitHub(store), ws, dir);
  const probedIds: string[] = [];

  class StubHarnessBackend extends EventEmitter implements AgentBackend {
    constructor(
      private readonly driver: string,
      private readonly instanceId: string,
    ) {
      super();
    }
    async start() {}
    async stop() {}
    async dispose() {}
    async thread() {
      return `t-${this.instanceId}`;
    }
    async forkReadOnlyThread() {
      return `f-${this.instanceId}`;
    }
    async turn() {
      return 'ok';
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
      return [
        {
          id: `${this.driver}-m1`,
          model: `${this.driver}-m1`,
          provider: this.driver,
          reasoningEfforts: ['medium'],
          supportedReasoningEfforts: [{ reasoningEffort: 'medium' }],
        },
      ];
    }
    async probe() {
      probedIds.push(this.instanceId);
      return {
        backend: this.driver,
        protocol: this.driver === 'acp' ? 'acp' : `${this.driver}-proto`,
        protocolVersion: 1,
        version: `${this.driver} 1.0`,
        models: await this.modelCapabilities(),
        capabilities: {
          sessions: true,
          streaming: true,
          steering: false,
          followUp: false,
          abort: true,
          images: false,
          hostTools: true,
          usage: true,
          accountAllowance: false,
          modelListing: true,
          nestedAgents: false,
          extensions: false,
          rules: false,
          skills: false,
        },
      };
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

  const app = createApp(store, engine, new Previews(store, ws), 4317, undefined, undefined, {
    harnessFactories: {
      claude: (instance) => new StubHarnessBackend('claude', instance.id),
      acp: (instance) => new StubHarnessBackend('acp', instance.id),
      codex: (instance) => new StubHarnessBackend('codex', instance.id),
      omp: (instance) => new StubHarnessBackend('omp', instance.id),
    },
  });
  t.after(async () => {
    await app.close();
    await engine.stop();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const session = await app.inject({ url: '/api/session', headers: { host: '127.0.0.1:4317' } });
  const headers = {
    host: '127.0.0.1:4317',
    cookie: String(session.headers['set-cookie']).split(';')[0],
    'x-phantom-csrf': session.json().csrf,
  };
  const api = (method: any, url: string, payload?: any) =>
    app.inject({
      method,
      url: `/api${url}`,
      headers,
      ...(payload === undefined ? {} : { payload }),
    });

  // 2. Create second Claude Max account + an ACP opencode instance via HTTP API
  const claudeB = await api('POST', '/harnesses', {
    id: 'harness-claude-work',
    name: 'Claude Max Work',
    driver: 'claude',
    configDir: join(dir, 'claude-work'),
    authMode: 'native_subscription',
  });
  assert.equal(claudeB.statusCode, 200, claudeB.body);

  const acpOpencode = await api('POST', '/harnesses', {
    id: 'harness-acp-opencode',
    name: 'OpenCode ACP',
    driver: 'acp',
    binaryPath: 'opencode',
    args: ['acp'],
    configDir: join(dir, 'opencode-config'),
  });
  assert.equal(acpOpencode.statusCode, 200, acpOpencode.body);

  // ACP without binaryPath is rejected (400)
  const badAcp = await api('POST', '/harnesses', {
    name: 'Broken ACP',
    driver: 'acp',
  });
  assert.equal(badAcp.statusCode, 400);

  // Probe & models HTTP endpoints work and persist lastProbe
  const probeRes = await api('POST', '/harnesses/harness-acp-opencode/probe', {});
  assert.equal(probeRes.statusCode, 200, probeRes.body);
  assert.equal(probeRes.json().ok, true);
  assert.equal(probeRes.json().harness.lastProbe.ok, true);
  assert.deepEqual(probedIds, ['harness-acp-opencode']);

  const modelsRes = await api('POST', '/harnesses/harness-claude-work/models', {});
  assert.equal(modelsRes.statusCode, 200, modelsRes.body);
  assert.equal(modelsRes.json().models[0].id, 'claude-m1');

  // PATCH updates harness cleanly
  const patchRes = await api('PATCH', '/harnesses/harness-claude-work', {
    name: 'Claude Max Account #2',
  });
  assert.equal(patchRes.statusCode, 200);
  assert.equal(patchRes.json().name, 'Claude Max Account #2');

  // 3. Cross-harness ExecutionProfiles & multi-account session non-bleed
  const project = store.createProject('Multi-Harness Project', '');
  const repo = store.createRepo({
    projectId: project.id,
    name: 'repo',
    path: dir,
    github: 'fixture/multi-harness',
    defaultBranch: 'main',
    authorized: true,
  });
  store.patchRepo(repo.id, { enabled: true, devLimit: 4 });

  store.saveExecutionProfiles([
    {
      id: 'prof-coord-claude-a',
      name: 'Coord Claude A',
      agentKind: 'claude',
      harnessId: 'harness-claude',
      providerId: 'claude',
      model: 'sonnet',
      effort: 'medium',
      capabilities: ['coordination'],
    },
    {
      id: 'prof-dev-claude-b',
      name: 'Dev Claude B',
      agentKind: 'claude',
      harnessId: 'harness-claude-work',
      providerId: 'claude',
      model: 'opus',
      effort: 'high',
      capabilities: ['backend', 'fullstack'],
    },
    {
      id: 'prof-review-acp',
      name: 'Review OpenCode ACP',
      agentKind: 'acp',
      harnessId: 'harness-acp-opencode',
      providerId: 'acp',
      model: 'acp-m1',
      effort: 'medium',
      capabilities: ['review'],
    },
    // Legacy Codex profile omitting harnessId maps seamlessly to harness-codex!
    {
      id: 'prof-legacy-codex',
      name: 'Legacy Codex Research',
      agentKind: 'codex',
      providerId: 'codex',
      model: 'gpt-5',
      effort: 'medium',
      capabilities: ['research'],
    },
  ]);

  // Verify PM thread bound to harness-claude does NOT bleed when switched to harness-claude-work
  const pmRunA = store.run('pm', project.id, 'pm');
  assert.equal(pmRunA.agentKind, 'claude');
  assert.equal(pmRunA.harnessId, 'harness-claude');
  store.bindRunThread(pmRunA, 'claude-acct-a-thread');
  store.finishRun(pmRunA.id, 'completed');
  assert.equal(store.project(project.id).pmThreadHarnessId, 'harness-claude');

  // Switch coordination profile to harness-claude-work -> cached PM thread invalidated (zero bleed!)
  store.upsertExecutionProfile(
    {
      name: 'Coord Claude B',
      agentKind: 'claude',
      harnessId: 'harness-claude-work',
      providerId: 'claude',
      model: 'sonnet',
      effort: 'medium',
      capabilities: ['coordination'],
    },
    'prof-coord-claude-a',
  );
  assert.equal(store.project(project.id).pmThreadId, undefined);
  const pmRunB = store.run('pm', project.id, 'pm');
  assert.equal(pmRunB.harnessId, 'harness-claude-work');
  assert.equal(pmRunB.resumeThreadId, undefined);
  store.finishRun(pmRunB.id, 'completed');

  // Verify HarnessRegistry resolves legacy omitted harnessId -> harness-codex
  const registry = new HarnessRegistry({ store, dataDir: dir });
  assert.equal(registry.resolve('codex', undefined).id, 'harness-codex');
  assert.equal(registry.resolve('claude', 'harness-claude-work').configDir, join(dir, 'claude-work'));

  // 4. Delete protection (409) across all 5 reference classes!
  // 4a. Referenced by global ExecutionProfile (explicit & implicit default)
  assert.equal((await api('DELETE', '/harnesses/harness-claude-work')).statusCode, 409);
  assert.equal((await api('DELETE', '/harnesses/harness-acp-opencode')).statusCode, 409);
  assert.equal((await api('DELETE', '/harnesses/harness-codex')).statusCode, 409);

  // 4b. Referenced by active Run & unfinished Task owner & non-terminal Collaboration
  const msg = store.addMessage(project.id, 'user', 'Implement multi-harness', 'implement');
  const task = store.createTask({
    projectId: project.id,
    repoId: repo.id,
    sourceMessageId: msg.id,
    title: 'Multi-harness task',
    spec: 'Spec',
    acceptance: ['Works'],
    dependencies: [],
    kind: 'backend',
    complexity: 'normal',
    priority: 0,
  });
  const ownerRun = store.claimNext()!;
  assert.equal(ownerRun.harnessId, 'harness-claude-work');
  const wt = join(dir, 'wt-1');
  await mkdir(wt, { recursive: true });
  store.updateTask(task.id, { worktree: wt });
  store.bindRunThread(ownerRun, 'claude-work-thread-1');
  assert.equal(store.task(task.id).devThreadHarnessId, 'harness-claude-work');

  // Create a non-terminal Collaboration pinned to harness-codex
  const collabs = new Collaborations(store, join(dir, 'collabs'));
  const collab = await collabs.create(ownerRun, {
    requestKey: 'research-codex-1',
    objective: 'Research with legacy codex',
    mode: 'read',
  });
  const collabRun = store.run('dev', project.id, 'fullstack', store.task(task.id), {
    purpose: 'collaboration',
    responsibility: 'collaborator',
    requestedCapability: 'research',
    collaborationId: collab.id,
  });
  store.put('collaboration', collab.id, { ...collab, status: 'running', runId: collabRun.id });
  store.finishRun(collabRun.id, 'failed');

  // Remove ALL global execution profiles -> harness-claude-work STILL blocked (active ownerRun + bound Task),
  // harness-codex STILL blocked (non-terminal Collaboration), while harness-acp-opencode is now FREE!
  store.saveExecutionProfiles([]);
  assert.equal((await api('DELETE', '/harnesses/harness-acp-opencode')).statusCode, 200);
  assert.equal((await api('DELETE', '/harnesses/harness-claude-work')).statusCode, 409);
  assert.equal((await api('DELETE', '/harnesses/harness-codex')).statusCode, 409);

  // Finish active ownerRun -> STILL blocked because unfinished Task owns harness-claude-work!
  store.finishRun(ownerRun.id, 'completed');
  assert.equal((await api('DELETE', '/harnesses/harness-claude-work')).statusCode, 409);

  // Complete Collaboration & complete Task -> BOTH harnesses now deletable!
  store.put('collaboration', collab.id, { ...store.get('collaboration', collab.id)!, status: 'completed' });
  store.updateTask(task.id, { stage: 'done' });
  assert.equal((await api('DELETE', '/harnesses/harness-claude-work')).statusCode, 200);
  assert.equal((await api('DELETE', '/harnesses/harness-codex')).statusCode, 200);
});

test('runDoctor reports detected claude, opencode ACP, and configured custom harnesses with --probe', async () => {
  const report = await runDoctor({
    dataDir: join('/tmp', 'phantom-doctor-harnesses'),
    projectRoot: join('/tmp', 'project'),
    probeAgents: true,
    harnesses: [
      {
        id: 'harness-acp-custom',
        name: 'Custom ACP Agent',
        driver: 'acp',
        enabled: true,
        binaryPath: 'my-acp-cli',
        args: ['serve'],
        authMode: 'native_subscription',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ],
    deps: {
      nodeVersion: 'v24.19.0',
      platform: 'linux',
      exec: async (cmd, args) => {
        if (cmd === 'git') return { code: 0, stdout: 'git version 2.45.0\n', stderr: '' };
        if (cmd === 'gh' && args[0] === '--version') return { code: 0, stdout: 'gh version 2.80.0\n', stderr: '' };
        if (cmd === 'gh' && args[0] === 'auth') return { code: 0, stdout: 'Logged in\n', stderr: '' };
        if (cmd === 'omp') return { code: 0, stdout: 'omp/19.8.9\n', stderr: '' };
        if (cmd === 'codex') return { code: 0, stdout: 'codex-cli 0.180.0\n', stderr: '' };
        if (cmd === 'claude') return { code: 0, stdout: '2.1.319 (Claude Code)\n', stderr: '' };
        if (cmd === 'opencode') return { code: 0, stdout: 'opencode v2.6.7\n', stderr: '' };
        if (cmd === 'my-acp-cli') return { code: 0, stdout: 'my-acp 0.5.0\n', stderr: '' };
        return { code: 127, stdout: '', stderr: 'not found' };
      },
      pathExists: async () => true,
      readFile: async () => JSON.stringify({ port: 4317 }),
      probeOmp: async () => ({ models: 3, allowance: 'unavailable' }),
      probeCodex: async () => ({ models: 4, allowance: 'available' }),
      probeClaude: async () => ({ models: 3, allowance: 'unavailable', version: '2.1.319 (Claude Code)' }),
      probeAcp: async (inst) => ({
        models: 2,
        protocol: 'acp',
        protocolVersion: 1,
        version: `${inst.binaryPath} 1.0`,
      }),
    },
  });

  assert.equal(report.ok, true);
  assert.equal(report.status, 'ok');
  assert.equal(report.checks.find((c) => c.id === 'agent-claude')?.status, 'pass');
  assert.match(report.checks.find((c) => c.id === 'agent-claude')?.detail ?? '', /probe OK/);
  assert.equal(report.checks.find((c) => c.id === 'agent-acp-opencode')?.status, 'pass');
  assert.match(report.checks.find((c) => c.id === 'agent-acp-opencode')?.detail ?? '', /ACP v1 handshake OK/);
  assert.equal(report.checks.find((c) => c.id === 'harness-harness-acp-custom')?.status, 'pass');
  assert.match(
    report.checks.find((c) => c.id === 'harness-harness-acp-custom')?.detail ?? '',
    /ACP v1 handshake OK/,
  );
});
