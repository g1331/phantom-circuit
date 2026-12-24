import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Browser } from 'playwright';
import { acquireBrowser, freePort } from './browser-fixture-server.ts';
import { clickInSidebar, closeDrawer, openPage } from './browser-pages.ts';
import { choosePreference, settingsPage } from './browser-preferences.ts';
import { Store } from '../src/server/store.ts';
import { Engine } from '../src/server/engine.ts';
import { GitHub } from '../src/server/github.ts';
import { Workspaces } from '../src/server/workspaces.ts';
import { Previews } from '../src/server/preview.ts';
import { createApp } from '../src/server/app.ts';
import { OmpBackend } from '../src/server/omp.ts';
import type { AgentBackend, AgentModelCapability, AgentProbeResult } from '../src/server/agent-backend.ts';
import type { HarnessInstance } from '../src/shared/harnesses.ts';
import type { SandboxProbeReport } from '../src/shared/sandbox.ts';
import { profileProtocol } from '../tests/profile-protocol.ts';

function makeFakeHarnessBackend(
  instance: HarnessInstance,
  models: AgentModelCapability[],
  version: string,
  authMethod: string,
): AgentBackend {
  const capabilities = {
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
  };
  return {
    kind: instance.driver,
    capabilities,
    async start() {},
    async stop() {},
    async dispose() {},
    async modelCapabilities() {
      return models;
    },
    async models() {
      return [];
    },
    async accountAllowance() {
      return {
        status: 'available',
        account: { type: authMethod },
      };
    },
    async probe(): Promise<AgentProbeResult> {
      return {
        backend: instance.driver,
        protocol: instance.driver === 'acp' ? 'acp-stdio' : 'claude-stream-json',
        protocolVersion: instance.driver === 'acp' ? 1 : undefined,
        version,
        models,
        capabilities,
        allowance: {
          status: 'available',
          account: { type: authMethod },
        },
      };
    },
    async createSession() {
      throw new Error('Fixture backend is read-only');
    },
    async resumeSession() {
      throw new Error('Fixture backend is read-only');
    },
    async forkSession() {
      throw new Error('Fixture backend is read-only');
    },
    async thread() {
      throw new Error('Fixture backend is read-only');
    },
    async prompt() {
      throw new Error('Fixture backend is read-only');
    },
    async turn() {
      throw new Error('Fixture backend is read-only');
    },
    async steer() {
      throw new Error('Fixture backend is read-only');
    },
    async abort() {},
    on() {
      return this;
    },
    off() {
      return this;
    },
  } as unknown as AgentBackend;
}

class BrowserOmp extends OmpBackend {
  override async start() {}
  override async stop() {}
  override async modelCapabilities(): Promise<AgentModelCapability[]> {
    return [
      {
        id: 'omp-default-model',
        model: 'omp-default-model',
        provider: 'fixture',
        reasoningEfforts: ['low', 'high'],
        supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
      },
    ];
  }
  override async accountAllowance() {
    return { status: 'unavailable' as const, error: 'Fixture allowance unavailable' };
  }
  override async probe(): Promise<AgentProbeResult> {
    return {
      backend: 'omp',
      version: '18.1.19-fixture',
      models: await this.modelCapabilities(),
      capabilities: this.capabilities,
    };
  }
}

function assertNoHan(text: string, contextLabel: string) {
  const match = /\p{Script=Han}+/u.exec(text);
  assert.equal(
    match,
    null,
    `English ${contextLabel} leaked Han characters: "${match?.[0]}" in:\n${text
      .split('\n')
      .filter((line) => /\p{Script=Han}/u.test(line))
      .join(' | ')}`,
  );
}

/**
 * Isolated browser verification for Wave 2 Pillar 4:
 * - BYOS Multi-Harness CRUD, Probe, and 409 delete-protection
 * - Cross-Harness Execution Profiles (claude & acp + PMModelControl)
 * - Repository Execution Sandbox Policy (`docker` + `requireForAuto`) & live probe badge
 * - Control-Plane Audit & Decisions Workbench view (all channels/verdicts, reconcile, receipts)
 * Verified at 1280x900 and 390x844 in both zh-CN and en (zero Han leaks, zero horizontal overflow).
 */
export async function checkControlPlaneUI(sharedBrowser?: Browser) {
  const store = new Store(':memory:');
  const tempRoot = await mkdtemp(join(tmpdir(), 'phantom-cp-browser-'));
  const ws = new Workspaces(join(tempRoot, 'workspaces'), store);
  const github = new GitHub(store);
  const engine = new Engine(store, github, ws, tempRoot);

  const project = store.createProject('Control Plane Studio', 'Unified multi-harness workbench');
  const repo = store.createRepo({
    projectId: project.id,
    name: 'core-service',
    path: '/synthetic/core-service',
    github: 'synthetic/core-service',
    defaultBranch: 'main',
    authorized: true,
  });

  // Populate multi-channel control-plane fixture data:
  // 1. Web task (completed, with M2 host collaboration -> host_collaborations receipt)
  const webMsg = store.addMessage(project.id, 'user', 'Add health metrics endpoint', 'implement');
  store.updateMessage(webMsg.id, { status: 'completed', draftStatus: 'completed' });
  const webTask = store.createTask({
    projectId: project.id,
    repoId: repo.id,
    sourceMessageId: webMsg.id,
    title: 'Add health metrics endpoint',
    spec: 'Expose read-only health metrics.',
    acceptance: ['Returns JSON health summary'],
    dependencies: [],
    kind: 'backend',
    complexity: 'normal',
    priority: 0,
  });
  const nowIso = new Date().toISOString();
  store.updateTask(webTask.id, {
    stage: 'done',
    pr: 41,
    prUrl: 'https://github.com/synthetic/core-service/pull/41',
    issue: 40,
    issueUrl: 'https://github.com/synthetic/core-service/issues/40',
    head: 'abc1234567890',
    base: 'def0987654321',
    deliveryRevision: { head: 'abc1234567890', commit: '9988776655443' },
    completion: {
      source: 'host',
      head: 'abc1234567890',
      base: 'def0987654321',
      completedAt: nowIso,
    },
    completionDeliveryPending: false,
    tests: [
      {
        command: 'npm test',
        exitCode: 0,
        output: 'ok',
        head: 'abc1234567890',
        at: nowIso,
      },
    ],
    reviews: [
      {
        axis: 'primary',
        head: 'abc1234567890',
        base: 'def0987654321',
        approved: true,
        summary: 'Looks solid.',
        findings: [],
      },
    ],
  });
  store.put('collaboration', 'cp-collab-1', {
    id: 'cp-collab-1',
    taskId: webTask.id,
    projectId: project.id,
    ownerRunId: 'run-web-owner',
    requestKey: 'research-1',
    objective: 'Inspect existing metrics format',
    profile: 'backend',
    capability: 'research',
    mode: 'read',
    status: 'completed',
    result: 'Confirmed JSON schema.',
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  // 2. M1 GitHub Issue command: one delivered task with UNCERTAIN reply (for one-click reconcile!) + one active task + one refused
  const m1InputAcceptedId = 'cp-input-m1-accepted';
  const intakeSourceId = `intake-${repo.id}`;
  store.put('intakeSource', intakeSourceId, {
    id: intakeSourceId,
    projectId: project.id,
    repoId: repo.id,
    kind: 'github.issues',
    enabled: true,
    command: '/phantom',
    allowedActors: [{ id: 7, login: 'alice', kind: 'user' }],
    since: nowIso,
    version: 1,
    health: { status: 'healthy', checkedAt: nowIso },
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  store.put('sourceInput', m1InputAcceptedId, {
    id: m1InputAcceptedId,
    sourceId: intakeSourceId,
    projectId: project.id,
    repoId: repo.id,
    kind: 'github.issue',
    nativeId: 'I_cp_51',
    number: 51,
    revision: 'rev-51',
    title: 'Fix config reload race',
    body: '/phantom Fix config reload race',
    url: 'https://github.com/synthetic/core-service/issues/51',
    actor: { id: 7, login: 'alice', kind: 'user' },
    author: { id: 7, login: 'alice', kind: 'user' },
    state: 'open',
    createdAt: nowIso,
    updatedAt: nowIso,
    observedAt: nowIso,
  });
  const m1Msg = store.addMessage(
    project.id,
    'system',
    '/phantom Fix config reload race',
    'implement',
  );
  store.put('message', m1Msg.id, {
    ...m1Msg,
    origin: {
      kind: 'github.issue',
      inputId: m1InputAcceptedId,
      assessmentId: m1InputAcceptedId,
      issue: 51,
      url: 'https://github.com/synthetic/core-service/issues/51',
      actor: { id: 7, login: 'alice', kind: 'user' },
    },
  });
  store.put('inputAssessment', m1InputAcceptedId, {
    id: m1InputAcceptedId,
    inputId: m1InputAcceptedId,
    sourceId: intakeSourceId,
    projectId: project.id,
    repoId: repo.id,
    policyVersion: 1,
    admission: { actorId: 7, command: '/phantom', inputId: m1InputAcceptedId, policyVersion: 1 },
    disposition: { status: 'assessing', messageId: m1Msg.id },
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  const m1Task = store.createTask({
    projectId: project.id,
    repoId: repo.id,
    sourceMessageId: m1Msg.id,
    title: 'Fix config reload race',
    spec: 'Serialize config reload updates.',
    acceptance: ['No race under concurrent reloads'],
    dependencies: [],
    kind: 'backend',
    complexity: 'normal',
    priority: 0,
  });
  store.updateTask(m1Task.id, {
    stage: 'done',
    pr: 53,
    prUrl: 'https://github.com/synthetic/core-service/pull/53',
    head: '5151515abcdef',
    base: '0000000fedcba',
    completion: {
      source: 'host',
      head: '5151515abcdef',
      base: '0000000fedcba',
      completedAt: nowIso,
    },
    completionDeliveryPending: false,
    issue: 51,
    issueUrl: 'https://github.com/synthetic/core-service/issues/51',
    issueOrigin: { kind: 'external', inputId: m1InputAcceptedId, assessmentId: m1InputAcceptedId },
  });
  store.put('inputAssessment', m1InputAcceptedId, {
    id: m1InputAcceptedId,
    inputId: m1InputAcceptedId,
    sourceId: intakeSourceId,
    projectId: project.id,
    repoId: repo.id,
    policyVersion: 1,
    admission: { actorId: 7, command: '/phantom', inputId: m1InputAcceptedId, policyVersion: 1 },
    disposition: { status: 'accepted', taskId: m1Task.id, messageId: m1Msg.id },
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  const activeMsg = store.addMessage(project.id, 'user', 'Add streaming audit export', 'implement');
  const activeTask = store.createTask({
    projectId: project.id,
    repoId: repo.id,
    sourceMessageId: activeMsg.id,
    title: 'Add streaming audit export',
    spec: 'Stream audit rows without buffering.',
    acceptance: ['Streams NDJSON cleanly'],
    dependencies: [],
    kind: 'backend',
    complexity: 'normal',
    priority: 0,
  });
  store.updateTask(activeTask.id, { stage: 'developing' });
  const m1ReplyId = 'cp-reply-m1-uncertain';
  store.put('sourceReply', m1ReplyId, {
    id: m1ReplyId,
    inputId: m1InputAcceptedId,
    projectId: project.id,
    repoId: repo.id,
    issue: 51,
    purpose: { kind: 'outcome', taskId: m1Task.id },
    body: 'Delivery result for #51.',
    state: {
      status: 'uncertain',
      reason: 'Network timeout while confirming GitHub comment',
    },
    createdAt: nowIso,
  });

  const m1InputRefusedId = 'cp-input-m1-refused';
  store.put('sourceInput', m1InputRefusedId, {
    id: m1InputRefusedId,
    sourceId: intakeSourceId,
    projectId: project.id,
    repoId: repo.id,
    kind: 'github.issue',
    nativeId: 'I_cp_52',
    number: 52,
    revision: 'rev-52',
    title: 'Unapproved sender request',
    body: '/phantom Unauthorized request',
    url: 'https://github.com/synthetic/core-service/issues/52',
    actor: { id: 99, login: 'outsider', kind: 'user' },
    author: { id: 99, login: 'outsider', kind: 'user' },
    state: 'open',
    createdAt: nowIso,
    updatedAt: nowIso,
    observedAt: nowIso,
  });
  store.put('inputAssessment', m1InputRefusedId, {
    id: m1InputRefusedId,
    inputId: m1InputRefusedId,
    sourceId: intakeSourceId,
    projectId: project.id,
    repoId: repo.id,
    policyVersion: 1,
    disposition: { status: 'refused', reason: 'Sender is not in allowed GitHub users list' },
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  // 3. M2 PR/Issue follow-up with sent reply
  store.put('followUp', 'cp-followup-1', {
    id: 'cp-followup-1',
    projectId: project.id,
    taskId: m1Task.id,
    source: 'github',
    kind: 'review',
    nativeId: 'rev-comment-99',
    revision: 'rev-comment-99',
    author: 'reviewer1',
    body: 'Confirmed edge case handled.',
    url: 'https://github.com/synthetic/core-service/pull/41#discussion_r99',
    replyIssue: 41,
    status: 'resolved',
    disposition: { action: 'ignore', reason: 'Already covered by tests', at: nowIso },
    reply: {
      status: 'sent',
      url: 'https://github.com/synthetic/core-service/pull/41#issuecomment-701',
    },
    receivedAt: nowIso,
    sourceTime: nowIso,
  });

  // 4. M3 Maintenance Issue (active auto rule + delivered harness_native Receipt + sent reply)
  const issueRule = engine.maintenance.save(repo.id, {
    expectedVersion: 0,
    name: 'Docs auto maintenance',
    mode: 'auto',
    kind: 'issue',
    selector: 'docs',
    minimumAgeMinutes: 0,
    scope: 'Documentation typo fixes only',
  });
  const m3IssueTaskMsg = store.addMessage(project.id, 'user', 'Fix README typo', 'implement');
  const m3IssueTask = store.createTask({
    projectId: project.id,
    repoId: repo.id,
    sourceMessageId: m3IssueTaskMsg.id,
    title: 'Fix README typo',
    spec: 'Update command flag in README.',
    acceptance: ['README updated'],
    dependencies: [],
    kind: 'backend',
    complexity: 'normal',
    priority: 0,
  });
  store.updateTask(m3IssueTask.id, {
    stage: 'done',
    pr: 55,
    prUrl: 'https://github.com/synthetic/core-service/pull/55',
    issue: 54,
    issueUrl: 'https://github.com/synthetic/core-service/issues/54',
    head: '7777777aaaaaa',
    base: '6666666bbbbbb',
    completion: {
      source: 'host',
      head: '7777777aaaaaa',
      base: '6666666bbbbbb',
      completedAt: nowIso,
    },
    completionDeliveryPending: false,
    maintenanceOrigin: {
      kind: 'issue',
      repoId: repo.id,
      projectId: project.id,
      ruleId: issueRule.ruleId,
      ruleName: issueRule.name,
      policyVersion: issueRule.version,
      authorizationVersionId: issueRule.id,
      observationId: 'cp-obs-issue-1',
      candidateId: 'cp-cand-issue-1',
      candidateKey: `${repo.id}:issue:54`,
      candidateRevision: 'rev-54',
      selector: 'docs',
      minimumAgeMinutes: 0,
      scope: issueRule.scope,
      sourceAgeMinutes: 30,
      url: 'https://github.com/synthetic/core-service/issues/54',
      issue: {
        number: 54,
        databaseId: 54,
        nodeId: 'I_cp_54',
        url: 'https://github.com/synthetic/core-service/issues/54',
        title: 'Fix README typo',
      },
      actor: { id: 7, login: 'alice', kind: 'user' },
    },
  });
  store.put('maintenanceCandidate', 'cp-cand-issue-1', {
    id: 'cp-cand-issue-1',
    repoId: repo.id,
    projectId: project.id,
    kind: 'issue',
    nativeId: '54',
    candidateKey: `${repo.id}:issue:54`,
    revision: 'rev-54',
    title: 'Fix README typo',
    body: 'Typo in README',
    url: 'https://github.com/synthetic/core-service/issues/54',
    sourceAt: nowIso,
    observedAt: nowIso,
    selectorValues: ['docs'],
    ageMinutes: 30,
    issue: 54,
    pullRequests: [],
    selfGenerated: false,
    actor: { id: 7, login: 'alice', kind: 'user' },
    evidence: {},
  });
  store.put('maintenanceObservation', 'cp-obs-issue-1', {
    id: 'cp-obs-issue-1',
    repoId: repo.id,
    projectId: project.id,
    ruleId: issueRule.ruleId,
    policyVersion: issueRule.version,
    authorizationVersionId: issueRule.id,
    mode: 'auto',
    candidateId: 'cp-cand-issue-1',
    candidateKey: `${repo.id}:issue:54`,
    judgments: [],
    sourceAgeMinutes: 30,
    proposedScope: issueRule.scope,
    recommendation: 'Fix typo',
    wouldAccept: true,
    execution: 'accepted',
    taskIds: [m3IssueTask.id],
    holdReasons: [],
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  store.put('maintenanceReply', 'cp-m3-reply-1', {
    id: 'cp-m3-reply-1',
    projectId: project.id,
    repoId: repo.id,
    observationId: 'cp-obs-issue-1',
    candidateId: 'cp-cand-issue-1',
    candidateKey: `${repo.id}:issue:54`,
    authorizationVersionId: issueRule.id,
    taskId: m3IssueTask.id,
    targetKind: 'issue',
    targetNumber: 54,
    purpose: { kind: 'outcome', taskId: m3IssueTask.id },
    body: 'Fixed in PR #55.',
    state: {
      status: 'sent',
      sentAt: nowIso,
      url: 'https://github.com/synthetic/core-service/issues/54#issuecomment-702',
    },
    createdAt: nowIso,
  });

  // 5. M3 Maintenance CI held observation + sandbox-blocked paused task + clarification + waiting_user incident
  const ciRule = engine.maintenance.save(repo.id, {
    expectedVersion: 0,
    name: 'CI repair rule',
    mode: 'auto',
    kind: 'ci',
    selector: 'CI Checks',
    minimumAgeMinutes: 0,
    scope: 'Fix flaky default-branch test',
  });
  store.put('maintenanceCandidate', 'cp-cand-ci-1', {
    id: 'cp-cand-ci-1',
    repoId: repo.id,
    projectId: project.id,
    kind: 'ci',
    nativeId: '901',
    candidateKey: `${repo.id}:ci:11:main:deadbeef1234`,
    revision: '901:1:failure',
    title: 'CI Checks',
    body: 'Workflow failed',
    url: 'https://github.com/synthetic/core-service/actions/runs/901',
    sourceAt: nowIso,
    observedAt: nowIso,
    selectorValues: ['CI Checks'],
    ageMinutes: 20,
    branch: 'main',
    head: 'deadbeef1234',
    defaultBranchHeadSha: 'deadbeef1234',
    workflowId: 11,
    conclusion: 'failure',
    pullRequests: [],
    selfGenerated: false,
    actor: { id: 7, login: 'alice', kind: 'user' },
    evidence: {},
  });
  store.put('maintenanceObservation', 'cp-obs-ci-1', {
    id: 'cp-obs-ci-1',
    repoId: repo.id,
    projectId: project.id,
    ruleId: ciRule.ruleId,
    policyVersion: ciRule.version,
    authorizationVersionId: ciRule.id,
    mode: 'auto',
    candidateId: 'cp-cand-ci-1',
    candidateKey: `${repo.id}:ci:11:main:deadbeef1234`,
    judgments: [],
    sourceAgeMinutes: 20,
    proposedScope: ciRule.scope,
    recommendation: 'Investigate CI Checks failure',
    wouldAccept: true,
    execution: 'held_stale',
    taskIds: [],
    holdReasons: ['sandbox_required_for_auto'],
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  const sandboxBlockedTask = store.createTask({
    projectId: project.id,
    repoId: repo.id,
    sourceMessageId: m3IssueTaskMsg.id,
    title: 'Repair nightly CI job',
    spec: 'Repair failing nightly job.',
    acceptance: ['Nightly job passes'],
    dependencies: [],
    kind: 'backend',
    complexity: 'normal',
    priority: 0,
  });
  store.updateTask(sandboxBlockedTask.id, {
    stage: 'ready',
    control: 'paused',
    pausedByUser: false,
    blocked: 'Docker sandbox required for auto maintenance',
    blockedDescriptor: { code: 'sandbox_required_for_auto' },
  });

  store.createClarification({
    projectId: project.id,
    sourceMessageId: webMsg.id,
    sourceIntent: 'implement',
    questions: [{ id: 'q1', question: 'Should metrics include latency histograms?' }],
  });

  const incident = store.createIncident({
    projectId: project.id,
    taskId: activeTask.id,
    phase: 'verify',
    message: 'External test fixture requires credentials approval',
    descriptor: { code: 'service_unavailable' },
  });
  store.put('incident', incident.id, { ...incident, status: 'waiting_user' });

  // Pause team admission to confirm the Admission paused badge in Control Plane.
  store.put('project', project.id, { ...store.project(project.id), admissionPaused: true });

  // Hook GitHub reconciliation boundary for one-click Reconcile reply test.
  github.reconcileSourceReply = async () => {};
  github.deliverSourceReply = async (reply, assertAllowed) => {
    assertAllowed();
    return {
      id: 7001,
      body: reply.body,
      html_url: `https://github.com/synthetic/core-service/issues/${reply.issue}#issuecomment-7001`,
      user: { id: 7, type: 'User', login: 'human' },
    };
  };

  const sandboxProbeReport: SandboxProbeReport = {
    checkedAt: nowIso,
    backends: [
      {
        mode: 'worktree',
        available: true,
        detail: 'Host Git worktree available',
      },
      {
        mode: 'docker',
        available: true,
        version: '27.3.1',
        detail: 'Docker Engine 27.3.1 available',
      },
    ],
  };

  const port = await freePort();
  const app = createApp(
    store,
    engine,
    new Previews(store, ws),
    port,
    profileProtocol,
    () => new BrowserOmp(),
    {
      probeSandboxes: async () => sandboxProbeReport,
      harnessFactories: {
        claude: (instance) =>
          makeFakeHarnessBackend(
            instance,
            [
              {
                id: 'sonnet',
                model: 'sonnet',
                provider: 'claude',
                reasoningEfforts: ['low', 'medium', 'high', 'max'],
                supportedReasoningEfforts: [
                  { reasoningEffort: 'low' },
                  { reasoningEffort: 'medium' },
                  { reasoningEffort: 'high' },
                  { reasoningEffort: 'max' },
                ],
              },
              {
                id: 'opus',
                model: 'opus',
                provider: 'claude',
                reasoningEfforts: ['medium', 'high', 'max'],
                supportedReasoningEfforts: [
                  { reasoningEffort: 'medium' },
                  { reasoningEffort: 'high' },
                  { reasoningEffort: 'max' },
                ],
              },
            ],
            '2.1.0-fixture',
            'claude.ai',
          ),
        acp: (instance) =>
          makeFakeHarnessBackend(
            instance,
            [
              {
                id: 'opencode/default',
                model: 'opencode/default',
                provider: 'acp',
                reasoningEfforts: ['medium', 'high'],
                supportedReasoningEfforts: [
                  { reasoningEffort: 'medium' },
                  { reasoningEffort: 'high' },
                ],
              },
            ],
            '1.4.2-fixture',
            'acp-native',
          ),
      },
    },
  );

  const origin = await app.listen({ host: '127.0.0.1', port });
  const { browser, release } = await acquireBrowser(sharedBrowser);
  const artifacts = resolve(
    process.env.PHANTOM_CONTROL_PLANE_SCREENSHOTS ??
      process.env.PHANTOM_BROWSER_ARTIFACTS ??
      'test-results',
  );
  await mkdir(artifacts, { recursive: true });
  let context: Awaited<ReturnType<Browser['newContext']>> | undefined;
  try {
    context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      locale: 'zh-CN',
      reducedMotion: 'reduce',
    });
    await context.addInitScript((id) => {
      localStorage.setItem('phantom.project', id);
      if (!localStorage.getItem('phantom.locale')) localStorage.setItem('phantom.locale', 'zh-CN');
    }, project.id);
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));

    await page.goto(origin);
    await page.getByRole('heading', { name: '工作台', exact: true }).waitFor();

    // =========================================================================
    // 1. BYOS Multi-Harness CRUD + Probe + 409 Delete Protection
    // =========================================================================
    await clickInSidebar(page, '运行设置');
    const dialog = page.getByRole('dialog');
    await settingsPage(dialog, 'team');
    const harnessesRegion = dialog.getByRole('region', { name: 'Agent Harness（BYOS）', exact: true });
    await harnessesRegion.waitFor();
    await harnessesRegion.getByText('Claude Code (Default)', { exact: true }).waitFor();

    // Add custom Claude Code instance with configDir for multi-account isolation
    // Also verify switching driver to ACP auto-fills 'acp' and switching back clears it!
    await harnessesRegion.getByRole('button', { name: '新增 Harness', exact: true }).click();
    const harnessForm = harnessesRegion.locator('.harness-form');
    await harnessForm.getByLabel('驱动类型', { exact: true }).selectOption('acp');
    assert.equal(await harnessForm.getByLabel('CLI 参数', { exact: true }).inputValue(), 'acp');
    await harnessForm.getByLabel('驱动类型', { exact: true }).selectOption('claude');
    assert.equal(await harnessForm.getByLabel('CLI 参数', { exact: true }).inputValue(), '');
    await harnessForm.getByLabel('Harness 名称', { exact: true }).fill('Claude Work');
    await harnessForm
      .getByLabel('配置目录（多账号隔离）', { exact: true })
      .fill('/profiles/claude-work');
    await harnessForm.getByRole('button', { name: '保存 Harness', exact: true }).click();
    await harnessesRegion.getByRole('status').filter({ hasText: 'Harness 已保存。' }).waitFor();

    // Add and delete an unreferenced custom harness cleanly
    await harnessesRegion.getByRole('button', { name: '新增 Harness', exact: true }).click();
    await harnessForm.getByLabel('Harness 名称', { exact: true }).fill('Temp Harness');
    await harnessForm.getByLabel('驱动类型', { exact: true }).selectOption('claude');
    await harnessForm.getByRole('button', { name: '保存 Harness', exact: true }).click();
    await harnessesRegion.getByRole('status').filter({ hasText: 'Harness 已保存。' }).waitFor();
    await harnessesRegion.getByRole('button', { name: '删除 Harness Temp Harness', exact: true }).click();
    await harnessesRegion.getByRole('status').filter({ hasText: 'Harness 已删除。' }).waitFor();
    assert.equal(store.listHarnesses().some((item) => item.name === 'Temp Harness'), false);

    // Add custom ACP instance (opencode acp)
    await harnessesRegion.getByRole('button', { name: '新增 Harness', exact: true }).click();
    await harnessForm.getByLabel('Harness 名称', { exact: true }).fill('OpenCode ACP');
    await harnessForm.getByLabel('驱动类型', { exact: true }).selectOption('acp');
    await harnessForm.getByLabel('CLI 可执行路径', { exact: true }).fill('opencode');
    await harnessForm.getByLabel('CLI 参数', { exact: true }).fill('acp');
    await harnessForm
      .getByLabel('配置目录（多账号隔离）', { exact: true })
      .fill('/profiles/opencode-acp');
    await harnessForm.getByRole('button', { name: '保存 Harness', exact: true }).click();
    await harnessesRegion.getByRole('status').filter({ hasText: 'Harness 已保存。' }).waitFor();

    const claudeWork = store.listHarnesses().find((item) => item.name === 'Claude Work');
    const openCodeAcp = store.listHarnesses().find((item) => item.name === 'OpenCode ACP');
    assert.ok(claudeWork && claudeWork.driver === 'claude' && claudeWork.configDir === '/profiles/claude-work');
    assert.ok(
      openCodeAcp &&
        openCodeAcp.driver === 'acp' &&
        openCodeAcp.binaryPath === 'opencode' &&
        openCodeAcp.args?.[0] === 'acp',
    );

    // Probe Claude Work & OpenCode ACP read-only
    await harnessesRegion.getByRole('button', { name: '探测 Claude Work', exact: true }).click();
    const claudeCard = harnessesRegion.locator(`[data-harness-id="${claudeWork.id}"]`);
    await claudeCard.getByText('探测成功', { exact: true }).waitFor();
    await claudeCard.getByText('版本 2.1.0-fixture', { exact: true }).waitFor();
    await claudeCard.getByText('2 个模型', { exact: true }).waitFor();

    await harnessesRegion.getByRole('button', { name: '探测 OpenCode ACP', exact: true }).click();
    const acpCard = harnessesRegion.locator(`[data-harness-id="${openCodeAcp.id}"]`);
    await acpCard.getByText('探测成功', { exact: true }).waitFor();
    await acpCard.getByText('版本 1.4.2-fixture', { exact: true }).waitFor();

    await page.screenshot({ path: resolve(artifacts, 'byos-harnesses-zh-1280.png') });

    // =========================================================================
    // 2. Cross-Harness Execution Profiles (Claude & ACP) + 409 Delete Protection
    // =========================================================================
    await settingsPage(dialog, 'models');
    await dialog.getByRole('button', { name: '新增执行配置', exact: true }).click();
    const profileForm = dialog.locator('.exec-profile-form');
    await profileForm.getByLabel('配置名称', { exact: true }).fill('Claude Lead');
    await profileForm.getByLabel('Harness 实例', { exact: true }).selectOption(claudeWork.id);
    assert.equal(await profileForm.getByLabel('Agent 后端', { exact: true }).inputValue(), 'claude');
    await profileForm
      .getByLabel('模型', { exact: true })
      .locator(`option[value='${JSON.stringify(['claude', 'sonnet'])}']`)
      .waitFor({ state: 'attached' });
    await profileForm
      .getByLabel('模型', { exact: true })
      .selectOption(JSON.stringify(['claude', 'sonnet']));
    await profileForm.getByLabel('推理档位', { exact: true }).selectOption('high');
    await profileForm.getByRole('button', { name: '保存执行配置', exact: true }).click();
    await dialog.getByRole('status').filter({ hasText: '执行配置已保存。' }).waitFor();

    // Add ACP execution profile with custom model ID
    await dialog.getByRole('button', { name: '新增执行配置', exact: true }).click();
    await profileForm.getByLabel('配置名称', { exact: true }).fill('OpenCode Reviewer');
    await profileForm.getByLabel('Harness 实例', { exact: true }).selectOption(openCodeAcp.id);
    assert.equal(await profileForm.getByLabel('Agent 后端', { exact: true }).inputValue(), 'acp');
    await profileForm.getByLabel('自定义模型 ID', { exact: true }).check();
    await profileForm.getByLabel('模型', { exact: true }).fill('anthropic/claude-sonnet-4');
    await profileForm.getByLabel('推理档位', { exact: true }).fill('high');
    await profileForm.getByRole('button', { name: '保存执行配置', exact: true }).click();
    await dialog.getByRole('status').filter({ hasText: '执行配置已保存。' }).waitFor();

    const claudeProfile = store
      .settings()
      .executionProfiles?.find((item) => item.name === 'Claude Lead');
    const acpProfile = store
      .settings()
      .executionProfiles?.find((item) => item.name === 'OpenCode Reviewer');
    assert.ok(claudeProfile && claudeProfile.harnessId === claudeWork.id && claudeProfile.agentKind === 'claude');
    assert.ok(
      acpProfile &&
        acpProfile.harnessId === openCodeAcp.id &&
        acpProfile.agentKind === 'acp' &&
        acpProfile.model === 'anthropic/claude-sonnet-4',
    );

    const claudeProfileCard = dialog.locator(`[data-profile-id="${claudeProfile.id}"]`);
    await claudeProfileCard.getByText('Claude Code', { exact: true }).waitFor();
    await claudeProfileCard.getByText('Claude Work', { exact: true }).waitFor();
    await page.screenshot({ path: resolve(artifacts, 'cross-harness-profiles-zh-1280.png') });

    // Verify 409 delete protection in zh-CN when trying to delete referenced Claude Work harness
    await settingsPage(dialog, 'team');
    await harnessesRegion.getByRole('button', { name: '删除 Harness Claude Work', exact: true }).click();
    await harnessesRegion.getByRole('alert').filter({ hasText: 'Harness 仍被引用' }).waitFor();
    assert.ok(store.listHarnesses().some((item) => item.id === claudeWork.id));

    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });

    // Verify English locale zero-Han across Runtime Settings (Harnesses + 409 + Profiles) at 1280 & 390
    await choosePreference(page, 'language', 'en');
    await clickInSidebar(page, 'Runtime settings');
    await settingsPage(dialog, 'team');
    const enHarnesses = dialog.getByRole('region', { name: 'Agent Harnesses (BYOS)', exact: true });
    await enHarnesses.waitFor();
    await enHarnesses.getByRole('button', { name: 'Delete harness Claude Work', exact: true }).click();
    await enHarnesses
      .getByRole('alert')
      .filter({ hasText: /Cannot delete this harness/ })
      .waitFor();
    assertNoHan(await dialog.innerText(), 'harnesses tab (1280px)');
    await page.screenshot({ path: resolve(artifacts, 'byos-harnesses-en-1280.png') });

    await settingsPage(dialog, 'models');
    assertNoHan(await dialog.innerText(), 'execution profiles tab (1280px)');

    // Check 390px mobile overflow on Harnesses & Profiles modal
    await page.setViewportSize({ width: 390, height: 844 });
    await settingsPage(dialog, 'team');
    await enHarnesses.scrollIntoViewIfNeeded();
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      true,
      'harnesses modal overflow at 390px',
    );
    assert.equal(
      await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth),
      true,
      'harnesses dialog internal overflow at 390px',
    );
    await page.screenshot({ path: resolve(artifacts, 'byos-harnesses-en-390.png') });
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await closeDrawer(page);
    await page.setViewportSize({ width: 1280, height: 900 });

    // Verify PMModelControl handles Claude Code coordination profile seamlessly
    await openPage(page, 'conversation');
    const pmTrigger = page.getByRole('button', {
      name: 'Switch Coordinator model and reasoning effort',
      exact: true,
    });
    await pmTrigger.click();
    const pmMenu = page.getByRole('menu', {
      name: 'Switch Coordinator model and reasoning effort',
      exact: true,
    });
    await pmMenu.getByRole('menuitem').filter({ hasText: 'Model' }).click();
    await pmMenu.getByRole('menuitemradio', { name: 'opus', exact: true }).click();
    await pmMenu.waitFor({ state: 'hidden' });
    const updatedCoord = store.resolveExecutionProfile(project.id, {
      responsibility: 'coordination',
      requestedCapability: 'coordination',
    });
    assert.equal(updatedCoord.ok, true);
    if (updatedCoord.ok) {
      assert.equal(updatedCoord.agentKind, 'claude');
      assert.equal(updatedCoord.harnessId, claudeWork.id);
      assert.equal(updatedCoord.profile.model, 'opus');
    }

    // =========================================================================
    // 3. Repository Execution Sandbox Policy (`docker` + `requireForAuto`)
    // =========================================================================
    await openPage(page, 'project');
    const sandboxRegion = page.getByRole('region', { name: 'Execution sandbox', exact: true });
    await sandboxRegion.waitFor();
    await sandboxRegion.getByText('Docker 27.3.1 available', { exact: true }).waitFor();

    const repoCard = sandboxRegion.locator(`[data-sandbox-repo-id="${repo.id}"]`);
    await repoCard.getByLabel(`${repo.name} · Sandbox mode`, { exact: true }).selectOption('docker');
    await repoCard
      .getByLabel(`${repo.name} · Require container sandbox for Auto maintenance`, { exact: true })
      .check();
    await repoCard.getByLabel(`${repo.name} · Docker image`, { exact: true }).fill('node:24-slim');
    await repoCard.getByLabel(`${repo.name} · Container network`, { exact: true }).selectOption('none');
    await repoCard.getByLabel(`${repo.name} · Memory limit`, { exact: true }).fill('2g');
    await repoCard.getByLabel(`${repo.name} · CPU limit`, { exact: true }).fill('2');
    await repoCard
      .getByLabel(
        `${repo.name} · Read-only root filesystem (writable /workspace and /tmp tmpfs)`,
        { exact: true },
      )
      .check();
    await repoCard.getByRole('button', { name: 'Save sandbox policy', exact: true }).click();
    await repoCard.getByRole('status').filter({ hasText: 'Sandbox policy saved.' }).waitFor();

    const savedPolicy = store.repo(repo.id).sandboxPolicy;
    assert.equal(savedPolicy?.mode, 'docker');
    assert.equal(savedPolicy?.requireForAuto, true);
    assert.equal(savedPolicy?.docker?.image, 'node:24-slim');
    assert.equal(savedPolicy?.docker?.network, 'none');
    assert.equal(savedPolicy?.docker?.memoryLimit, '2g');
    assert.equal(savedPolicy?.docker?.cpuLimit, '2');
    assert.equal(savedPolicy?.docker?.readOnlyRoot, true);

    await page.reload();
    await sandboxRegion.waitFor();
    await sandboxRegion.getByText('Auto requires Docker', { exact: true }).waitFor();
    assertNoHan(await sandboxRegion.innerText(), 'sandbox settings (en 1280px)');
    await sandboxRegion.scrollIntoViewIfNeeded();
    await page.screenshot({ path: resolve(artifacts, 'repo-sandbox-en-1280.png') });

    await page.setViewportSize({ width: 390, height: 844 });
    await sandboxRegion.scrollIntoViewIfNeeded();
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      true,
      'sandbox section overflow at 390px',
    );
    await page.screenshot({ path: resolve(artifacts, 'repo-sandbox-en-390.png') });
    await page.setViewportSize({ width: 1280, height: 900 });

    // =========================================================================
    // 4. Control-Plane Audit & Decisions Workbench View (en & zh-CN, 1280 & 390)
    // =========================================================================
    await page
      .locator('.pages-sidebar:visible, .pages-bar:visible')
      .getByRole('link', { name: 'Control plane', exact: true })
      .click();
    await page.getByRole('heading', { name: 'Control plane', exact: true }).waitFor();

    const cpRoot = page.locator('.control-plane-workspace');
    await cpRoot.locator('[data-admission-paused="true"]').waitFor();
    await cpRoot.locator('[data-cp-section="attention"] [data-attention-kind="clarification"]').waitFor();
    await cpRoot.locator('[data-cp-section="attention"] [data-attention-kind="uncertain_reply"]').waitFor();
    await cpRoot.locator('[data-cp-section="attention"] [data-attention-kind="incident"]').waitFor();
    await cpRoot.locator('[data-cp-section="attention"] [data-attention-kind="paused_work"]').waitFor();

    // Assert ZERO Han characters across the entire Control Plane view in English!
    assertNoHan(await cpRoot.innerText(), 'control plane view (en 1280px)');

    // Check channel & verdict filtering against live backend GET /api/projects/:id/control-plane
    const channelGroup = cpRoot.getByRole('group', { name: 'Filter by channel', exact: true });
    const verdictGroup = cpRoot.getByRole('group', { name: 'Filter by verdict', exact: true });
    await channelGroup.getByRole('button', { name: 'Maintenance CI', exact: true }).click();
    await cpRoot
      .locator('[data-cp-section="ingress"] [data-channel="maintenance_ci"]')
      .waitFor();
    assert.equal(
      await cpRoot.locator('[data-cp-section="ingress"] [data-ingress-id]').count(),
      1,
      'Maintenance CI channel filter isolates CI ingress',
    );
    await channelGroup.getByRole('button', { name: 'All channels', exact: true }).click();
    await verdictGroup.getByRole('button', { name: 'Refused', exact: true }).click();
    await cpRoot
      .locator('[data-cp-section="ingress"] [data-verdict="refused"]')
      .waitFor();
    assert.equal(
      await cpRoot.locator('[data-cp-section="ingress"] [data-ingress-id]').count(),
      1,
      'Refused verdict filter isolates refused Issue command',
    );
    await verdictGroup.getByRole('button', { name: 'All verdicts', exact: true }).click();

    // Verify Receipts show both Host collaborations & Harness native delegation modes
    const receiptsSection = cpRoot.locator('[data-cp-section="receipts"]');
    await receiptsSection.getByText('Host collaborations (1/1)', { exact: true }).waitFor();
    await receiptsSection.getByText('Harness native', { exact: true }).first().waitFor();
    await receiptsSection.getByText('Checks 1/1', { exact: true }).waitFor();
    await receiptsSection.getByText('Reviews 1/1 (primary)', { exact: true }).waitFor();

    // Capture full-window screenshots at 1280x900 (en) before reconcile (so Admission paused + uncertain reply + reconcile button are visible!)
    await page.screenshot({ path: resolve(artifacts, 'control-plane-en-1280.png') });

    // Resume team admission so outbound GitHub reply reconciliation is permitted, then click Reconcile reply!
    await page.getByRole('button', { name: 'Resume team', exact: true }).click();
    await cpRoot.locator('[data-admission-paused="true"]').waitFor({ state: 'detached' });

    const uncertainCard = cpRoot.locator(
      '[data-cp-section="attention"] [data-attention-kind="uncertain_reply"]',
    );
    await uncertainCard.getByRole('button', { name: 'Reconcile reply', exact: true }).click();
    await cpRoot.getByRole('status').filter({ hasText: 'Reply reconciliation completed.' }).waitFor();
    await uncertainCard.waitFor({ state: 'detached' });
    await cpRoot
      .locator(`[data-cp-section="replies"] [data-reply-id="${m1ReplyId}"][data-reply-status="sent"]`)
      .waitFor();

    // Verify 390px mobile layout in English
    await page.setViewportSize({ width: 390, height: 844 });
    assertNoHan(await cpRoot.innerText(), 'control plane view (en 390px)');
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      true,
      'control plane overflow at 390px (en)',
    );
    await page.screenshot({ path: resolve(artifacts, 'control-plane-en-390.png') });

    // Switch to zh-CN and verify both 1280px and 390px
    await choosePreference(page, 'language', 'zh-CN');
    await page.getByRole('heading', { name: '控制面审计与决策', exact: true }).waitFor();
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      true,
      'control plane overflow at 390px (zh-CN)',
    );
    await page.screenshot({ path: resolve(artifacts, 'control-plane-zh-390.png') });

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.screenshot({ path: resolve(artifacts, 'control-plane-zh-1280.png') });

    assert.deepEqual(errors, []);
    console.log(
      'Control-plane & BYOS browser checks passed: Harnesses CRUD/Probe/409, ' +
        'cross-harness Claude/ACP profiles & PMModelControl, Docker sandbox policy, ' +
        'and Control-Plane audit/filter/reconcile/receipts at 1280px & 390px in zh-CN & en.',
    );
  } finally {
    await context?.close();
    await release();
    await app.close();
    await engine.stop();
    store.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  await checkControlPlaneUI();
