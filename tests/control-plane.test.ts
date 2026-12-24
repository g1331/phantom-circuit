import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import {
  applyAuthorityHold,
  buildControlPlaneSnapshot,
  canHostAutoRecoverTask,
  evaluateWorkAuthority,
  summarizeTaskDelegation,
} from '../src/server/control-plane.ts';
import { Engine } from '../src/server/engine.ts';
import { handleReviewFailure } from '../src/server/engine-review.ts';
import { FollowUps } from '../src/server/follow-ups.ts';
import { GitHub, type GhResult } from '../src/server/github.ts';
import { GitHubFollowUps } from '../src/server/github-follow-ups.ts';
import { Previews } from '../src/server/preview.ts';
import { Fault, Store, now } from '../src/server/store.ts';
import { Workspaces } from '../src/server/workspaces.ts';
import type { ControlPlaneSnapshot } from '../src/shared/control-plane.ts';
import type { MaintenanceCandidate } from '../src/shared/maintenance.ts';
import type { Task } from '../src/shared/types.ts';
import { configuration, intakeFixture } from './intake-fixture.ts';
import { seedGitRepo } from './git-fixture.ts';

const OLD = '2026-01-01T00:00:00.000Z';

function seedMaintenanceIssueTask(
  store: Store,
  engine: Engine,
  repoId: string,
  projectId: string,
  opts: {
    issueNumber: number;
    title?: string;
    body?: string;
    ruleName?: string;
    selector?: string;
    scope?: string;
  },
) {
  const selector = opts.selector ?? 'ready-for-agent';
  const rule =
    engine.maintenance.rules(repoId).find((r) => r.kind === 'issue' && r.selector === selector) ??
    engine.maintenance.save(repoId, {
      expectedVersion: 0,
      name: opts.ruleName ?? 'Issue Auto Rule',
      mode: 'auto',
      kind: 'issue',
      selector,
      minimumAgeMinutes: 0,
      scope: opts.scope ?? 'Scoped docs fix',
    });
  const candidate: MaintenanceCandidate = {
    id: `${repoId}:issue:${opts.issueNumber}:rev1`,
    candidateKey: `${repoId}:issue:${opts.issueNumber}`,
    repoId,
    projectId,
    kind: 'issue',
    nativeId: String(opts.issueNumber),
    revision: 'rev1',
    title: opts.title ?? `Issue #${opts.issueNumber}`,
    body: opts.body ?? `Body for #${opts.issueNumber}`,
    url: `https://github.com/${store.repo(repoId).github}/issues/${opts.issueNumber}`,
    sourceAt: OLD,
    observedAt: OLD,
    selectorValues: [selector],
    ageMinutes: 120,
    issue: opts.issueNumber,
    nodeId: `I_node_${opts.issueNumber}`,
    databaseId: opts.issueNumber,
    actor: { id: 7, login: 'alice', kind: 'user' },
    pullRequests: [],
    selfGenerated: false,
    evidence: { number: opts.issueNumber, raw: opts.body ?? '' },
  };
  const prevRead = engine.github.readMaintenanceCandidates.bind(engine.github);
  engine.github.readMaintenanceCandidates = async () => [candidate];
  return engine.maintenance.refresh(repoId).then(() => {
    engine.github.readMaintenanceCandidates = prevRead;
    const obs = engine.maintenance
      .page(repoId)
      .observations.find((o) => o.candidate.issue === opts.issueNumber)!;
    const message = engine.maintenance.dispatchMessage(obs.id)!;
    const task = store.createTask({
      projectId,
      repoId,
      sourceMessageId: message.id,
      title: `Fix ${opts.title ?? `Issue #${opts.issueNumber}`}`,
      spec: 'Scoped repair',
      acceptance: ['Fixed'],
      dependencies: [],
      kind: 'backend',
      complexity: 'normal',
      priority: 0,
    });
    return { rule, candidate, obs, message, task };
  });
}

function seedMaintenanceCiTask(
  store: Store,
  engine: Engine,
  repoId: string,
  projectId: string,
  opts: {
    runId: number;
    workflowId?: number;
    workflowName?: string;
    headSha: string;
    body?: string;
    ruleName?: string;
  },
) {
  const workflowId = opts.workflowId ?? 42;
  const workflowName = opts.workflowName ?? 'CI Checks';
  const rule =
    engine.maintenance.rules(repoId).find((r) => r.kind === 'ci' && r.selector === workflowName) ??
    engine.maintenance.save(repoId, {
      expectedVersion: 0,
      name: opts.ruleName ?? 'CI Auto Rule',
      mode: 'auto',
      kind: 'ci',
      selector: workflowName,
      minimumAgeMinutes: 0,
      scope: 'Fix default-branch CI',
    });
  const candidate: MaintenanceCandidate = {
    id: `${repoId}:ci:${opts.runId}:rev1`,
    candidateKey: `${repoId}:ci:${workflowId}:main:${opts.headSha}`,
    repoId,
    projectId,
    kind: 'ci',
    nativeId: String(opts.runId),
    revision: 'rev1',
    title: workflowName,
    body: opts.body ?? `CI failure log for ${opts.runId}`,
    url: `https://github.com/${store.repo(repoId).github}/actions/runs/${opts.runId}`,
    sourceAt: OLD,
    observedAt: OLD,
    selectorValues: [workflowName],
    ageMinutes: 45,
    branch: 'main',
    head: opts.headSha,
    defaultBranchHeadSha: opts.headSha,
    workflowId,
    runAttempt: 1,
    conclusion: 'failure',
    failedJobs: [{ id: 9001, name: 'unit', conclusion: 'failure' }],
    pullRequests: [],
    selfGenerated: false,
    actor: { id: 8, login: 'bob', kind: 'user' },
    evidence: { run: { id: opts.runId, workflow_id: workflowId }, secret: opts.body ?? '' },
  };
  const prevRead = engine.github.readMaintenanceCandidates.bind(engine.github);
  engine.github.readMaintenanceCandidates = async () => [candidate];
  return engine.maintenance.refresh(repoId).then(() => {
    engine.github.readMaintenanceCandidates = prevRead;
    const obs = engine.maintenance
      .page(repoId)
      .observations.find((o) => o.candidate.kind === 'ci' && o.candidate.nativeId === String(opts.runId))!;
    const message = engine.maintenance.dispatchMessage(obs.id)!;
    const task = store.createTask({
      projectId,
      repoId,
      sourceMessageId: message.id,
      title: `Repair ${workflowName} (${opts.headSha.slice(0, 7)})`,
      spec: 'Repair failing check',
      acceptance: ['CI passes'],
      dependencies: [],
      kind: 'backend',
      complexity: 'normal',
      priority: 0,
    });
    return { rule, candidate, obs, message, task };
  });
}

test('evaluateWorkAuthority enforces user pause, admission pause, repo authorization, and maintenance revalidation across M1/M2/M3/Web', async () => {
  const f = intakeFixture();
  try {
    // 1. Web Task
    const webMsg = f.store.addMessage(f.project.id, 'user', 'Build search endpoint', 'implement');
    const webTask = f.store.createTask({
      projectId: f.project.id,
      repoId: f.repo.id,
      sourceMessageId: webMsg.id,
      title: 'Web Search Task',
      spec: 'Implement search',
      acceptance: ['Search works'],
      dependencies: [],
      kind: 'backend',
      complexity: 'normal',
      priority: 0,
    });

    // 2. M1 GitHub Issue Command Task
    await f.intake.configure(f.repo.id, configuration);
    await f.intake.refresh(f.repo.id);
    const inputId = f.intake.workflow(f.project.id).inputs[0].input.id;
    const m1Msg = f.intake.dispatchMessage(inputId)!;
    const m1Task = f.store.createTask({
      projectId: f.project.id,
      repoId: f.repo.id,
      sourceMessageId: m1Msg.id,
      title: 'M1 Issue Task',
      spec: 'Fix issue',
      acceptance: ['Works'],
      dependencies: [],
      kind: 'backend',
      complexity: 'normal',
      priority: 0,
    });

    // 3. M3 Issue & CI Maintenance Tasks
    const m3Issue = await seedMaintenanceIssueTask(f.store, f.engine, f.repo.id, f.project.id, {
      issueNumber: 301,
    });
    const m3Ci = await seedMaintenanceCiTask(f.store, f.engine, f.repo.id, f.project.id, {
      runId: 8001,
      headSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    });

    // All authorized & active -> ok: true
    assert.deepEqual(evaluateWorkAuthority(f.store, webTask, 'continue'), { ok: true });
    assert.deepEqual(evaluateWorkAuthority(f.store, m1Task, 'continue'), { ok: true });
    assert.deepEqual(evaluateWorkAuthority(f.store, m3Issue.task, 'continue'), { ok: true });
    assert.deepEqual(evaluateWorkAuthority(f.store, m3Ci.task, 'external_write'), { ok: true });

    // Team admissionPaused gates M1 and M3, NOT Web Tasks!
    f.store.put('project', f.project.id, { ...f.store.project(f.project.id), admissionPaused: true });
    assert.deepEqual(evaluateWorkAuthority(f.store, webTask, 'continue'), { ok: true });
    const m1Adm = evaluateWorkAuthority(f.store, m1Task, 'continue');
    assert.equal(m1Adm.ok, false);
    if (!m1Adm.ok) {
      assert.equal(m1Adm.kind, 'admission_pause');
      assert.equal(m1Adm.code, 'maintenance_admission_paused');
    }
    const m3Adm = evaluateWorkAuthority(f.store, m3Issue.task, 'external_write');
    assert.equal(m3Adm.ok, false);
    if (!m3Adm.ok) {
      assert.equal(m3Adm.kind, 'admission_pause');
      assert.equal(m3Adm.code, 'maintenance_admission_paused');
    }
    f.store.put('project', f.project.id, { ...f.store.project(f.project.id), admissionPaused: false });

    // Individual pausedByUser takes highest precedence even over repo unauthorized / rule downgrade!
    f.store.control(m3Issue.task.id, 'pause', { source: 'user', reason: 'task_pause' });
    f.store.patchRepo(f.repo.id, { authorized: false });
    const userPausedVerdict = evaluateWorkAuthority(f.store, m3Issue.task, 'continue');
    assert.equal(userPausedVerdict.ok, false);
    if (!userPausedVerdict.ok) {
      assert.equal(userPausedVerdict.kind, 'user_pause');
      assert.equal(userPausedVerdict.code, 'user_paused');
    }
    // With ignoreUserPause: true, repo_unauthorized surfaces cleanly.
    const repoUnauthM3 = evaluateWorkAuthority(f.store, m3Issue.task, 'external_write', {
      ignoreUserPause: true,
    });
    assert.equal(repoUnauthM3.ok, false);
    if (!repoUnauthM3.ok) {
      assert.equal(repoUnauthM3.kind, 'repo_unauthorized');
      assert.equal(repoUnauthM3.code, 'maintenance_repo_unauthorized');
    }
    const repoUnauthWeb = evaluateWorkAuthority(f.store, webTask, 'continue');
    assert.equal(repoUnauthWeb.ok, false);
    if (!repoUnauthWeb.ok) {
      assert.equal(repoUnauthWeb.kind, 'repo_unauthorized');
      assert.equal(repoUnauthWeb.code, 'repo_unauthorized');
    }
    f.store.patchRepo(f.repo.id, { authorized: true });

    // Maintenance rule downgrade -> kind: 'maintenance_authority', code: 'maintenance_rule_downgraded'
    f.engine.maintenance.save(
      f.repo.id,
      {
        expectedVersion: 1,
        name: m3Issue.rule.name,
        mode: 'observe',
        kind: 'issue',
        selector: m3Issue.rule.selector,
        minimumAgeMinutes: 0,
        scope: m3Issue.rule.scope,
      },
      m3Issue.rule.ruleId,
    );
    const downgraded = evaluateWorkAuthority(f.store, m3Issue.task, 'continue', {
      ignoreUserPause: true,
    });
    assert.equal(downgraded.ok, false);
    if (!downgraded.ok) {
      assert.equal(downgraded.kind, 'maintenance_authority');
      assert.equal(downgraded.code, 'maintenance_rule_downgraded');
      assert.equal(downgraded.staleRule, true);
    }

    // CI default-branch HEAD drift / superseded workflow -> maintenance_ci_superseded
    f.store.put('maintenanceHealth', f.repo.id, {
      id: f.repo.id,
      status: 'healthy',
      checkedAt: now(),
      defaultBranch: 'main',
      defaultBranchHeadSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      workflows: {
        '42:main': {
          workflowId: 42,
          workflowName: 'CI Checks',
          branch: 'main',
          latestRunId: 8002,
          latestRunAttempt: 1,
          latestHeadSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          latestStatus: 'completed',
          latestConclusion: 'success',
          checkedAt: now(),
        },
      },
    });
    const ciSuperseded = evaluateWorkAuthority(f.store, m3Ci.task, 'external_write');
    assert.equal(ciSuperseded.ok, false);
    if (!ciSuperseded.ok) {
      assert.equal(ciSuperseded.kind, 'maintenance_authority');
      assert.equal(ciSuperseded.code, 'maintenance_ci_superseded');
    }

    // M2 GitHubFollowUps.reply honors unified evaluateWorkAuthority (admission pause & repo auth)
    const m2FollowUp = new FollowUps(f.store).receive(m1Task.id, {
      source: 'github',
      kind: 'comment',
      nativeId: 'fu-auth-check',
      revision: '1',
      author: 'human',
      replyIssue: m1Task.issue,
      body: 'Need clarification',
    });
    f.store.put('followUp', m2FollowUp.id, {
      ...m2FollowUp,
      status: 'resolved',
      disposition: { action: 'ignore', reason: 'Handled', at: OLD },
      reply: { status: 'pending' },
    });
    f.store.put('project', f.project.id, { ...f.store.project(f.project.id), admissionPaused: true });
    await new GitHubFollowUps(f.store, f.github).reply(m2FollowUp.id, false);
    assert.equal(f.writes.length, 0);
    assert.equal(f.store.get('followUp', m2FollowUp.id)?.reply?.status, 'pending');
    await assert.rejects(
      () => new GitHubFollowUps(f.store, f.github).reply(m2FollowUp.id, true),
      /团队已暂停接收工作/,
    );
    f.store.put('project', f.project.id, { ...f.store.project(f.project.id), admissionPaused: false });
    f.store.patchRepo(f.repo.id, { authorized: false });
    await new GitHubFollowUps(f.store, f.github).reply(m2FollowUp.id, false);
    assert.equal(f.writes.length, 0);
    assert.equal(f.store.get('followUp', m2FollowUp.id)?.reply?.status, 'pending');
    await assert.rejects(
      () => new GitHubFollowUps(f.store, f.github).reply(m2FollowUp.id, true),
      /仓库尚未授权/,
    );
  } finally {
    await f.close();
  }
});

test('applyAuthorityHold protects user pauses, avoids stranding on admission pause, preserves Fault.descriptor, and prevents spurious Incidents', async () => {
  const f = intakeFixture();
  try {
    const m3 = await seedMaintenanceIssueTask(f.store, f.engine, f.repo.id, f.project.id, {
      issueNumber: 401,
    });
    const task = m3.task;

    // 1. maintenance_admission_paused on an active Task MUST NOT pause/strand the Task or create an Incident.
    f.store.put('project', f.project.id, { ...f.store.project(f.project.id), admissionPaused: true });
    const admFault = new Fault('团队已暂停接收工作', 409, {
      code: 'maintenance_admission_paused',
      detail: '团队已暂停接收工作',
    });
    const admOutcome = applyAuthorityHold(f.store, { stopping: false }, task, {
      error: admFault,
      phase: 'external_write',
    });
    assert.equal(admOutcome.handled, true);
    if (admOutcome.handled) assert.equal(admOutcome.disposition, 'admission_pause');
    assert.equal(f.store.task(task.id).control, 'active');
    assert.equal(f.store.task(task.id).blocked, undefined);
    assert.equal(f.store.list('incident').length, 0);
    f.store.put('project', f.project.id, { ...f.store.project(f.project.id), admissionPaused: false });

    // 2. Structured Fault.descriptor preserved verbatim when placing host hold on active non-user-paused Task.
    const ciFault = new Fault('默认分支工作流已恢复通过', 409, {
      code: 'maintenance_ci_superseded',
      params: { workflowId: 42 },
      detail: '默认分支工作流已恢复通过',
    });
    const heldOutcome = applyAuthorityHold(f.store, { stopping: false }, task, {
      error: ciFault,
      phase: 'external_write',
      reason: 'maintenance_authority_invalid',
    });
    assert.equal(heldOutcome.handled, true);
    if (heldOutcome.handled) assert.equal(heldOutcome.disposition, 'authority_held');
    const heldTask = f.store.task(task.id);
    assert.equal(heldTask.control, 'paused');
    assert.equal(heldTask.pausedByUser, false);
    assert.deepEqual(heldTask.blockedDescriptor, {
      code: 'maintenance_ci_superseded',
      params: { workflowId: 42 },
      detail: '默认分支工作流已恢复通过',
    });

    // 3. Subsequent error on an already-held maintenance Task returns already_held without overwriting descriptor.
    const secondOutcome = applyAuthorityHold(f.store, { stopping: false }, heldTask, {
      error: new Fault('维护规则已变更', 409, {
        code: 'maintenance_rule_downgraded',
        detail: '维护规则已变更',
      }),
      phase: 'continue',
    });
    assert.equal(secondOutcome.handled, true);
    if (secondOutcome.handled) assert.equal(secondOutcome.disposition, 'already_held');
    assert.equal(f.store.task(task.id).blockedDescriptor?.code, 'maintenance_ci_superseded');

    // 4. User-paused Task (`pausedByUser: true`) is NEVER overwritten even by non-abort errors or handleReviewFailure!
    f.store.control(task.id, 'resume', { source: 'user', reason: 'http_task_control' });
    f.store.control(task.id, 'pause', { source: 'user', reason: 'task_pause' });
    assert.equal(f.store.task(task.id).pausedByUser, true);

    const userOutcome = applyAuthorityHold(
      f.store,
      { stopping: false },
      f.store.task(task.id),
      new Error('Unexpected non-abort failure racing with user pause'),
    );
    assert.equal(userOutcome.handled, true);
    if (userOutcome.handled) assert.equal(userOutcome.disposition, 'user_pause');
    assert.equal(f.store.task(task.id).pausedByUser, true);
    assert.equal(f.store.task(task.id).control, 'paused');

    // Verify handleReviewFailure also preserves pausedByUser: true and creates zero Incidents.
    const reviewRun = f.store.run('review', f.project.id, 'review', f.store.task(task.id), {
      reviewAxis: 'primary',
    });
    f.store.finishRun(reviewRun.id, 'failed', 'Review aborted');
    let incidentCalled = false;
    let blockCalled = false;
    await handleReviewFailure(
      {
        store: f.store,
        stopping: false,
        pauseReason: (e: unknown) => String(e),
        block: () => {
          blockCalled = true;
        },
        incidentForRun: async () => {
          incidentCalled = true;
        },
      } as any,
      reviewRun,
      f.store.task(task.id),
      'primary',
      new Error('Review failed after user pause'),
    );
    assert.equal(blockCalled, false);
    assert.equal(incidentCalled, false);
    assert.equal(f.store.task(task.id).pausedByUser, true);

    // 5. Ordinary engineering failure on active authorized Task returns handled: false (Incidents allowed).
    f.store.control(task.id, 'resume', { source: 'user', reason: 'http_task_control' });
    const normalFailure = applyAuthorityHold(
      f.store,
      { stopping: false },
      f.store.task(task.id),
      new Error('Compile failed'),
    );
    assert.deepEqual(normalFailure, { handled: false });

    // 6. Explicit abort & shutdown return handled: true cleanly without blocking.
    const aborted = applyAuthorityHold(f.store, { stopping: false }, f.store.task(task.id), {
      error: new Fault('执行已暂停', 409),
      aborted: true,
    });
    assert.equal(aborted.handled, true);
    if (aborted.handled) assert.equal(aborted.disposition, 'aborted');
    assert.equal(f.store.task(task.id).control, 'active');

    const stopping = applyAuthorityHold(f.store, { stopping: true }, f.store.task(task.id), {
      error: new Error('Shutdown'),
    });
    assert.equal(stopping.handled, true);
    if (stopping.handled) assert.equal(stopping.disposition, 'stopping');

    // 7. Non-maintenance repo_unauthorized hold records repo_unauthorized audit reason (not maintenance_authority_invalid).
    const webMsg = f.store.addMessage(f.project.id, 'user', 'Ship report', 'implement');
    const webTask = f.store.createTask({
      projectId: f.project.id,
      repoId: f.repo.id,
      sourceMessageId: webMsg.id,
      title: 'Web Auth Audit Task',
      spec: 'Ship report',
      acceptance: ['Done'],
      dependencies: [],
      kind: 'backend',
      complexity: 'normal',
      priority: 0,
    });
    f.store.patchRepo(f.repo.id, { authorized: false });
    const unauthVerdict = evaluateWorkAuthority(f.store, webTask, 'external_write');
    assert.equal(unauthVerdict.ok, false);
    if (!unauthVerdict.ok) {
      const hold = applyAuthorityHold(f.store, { stopping: false }, webTask, {
        verdict: unauthVerdict,
        reason: 'maintenance_authority_invalid',
      });
      assert.equal(hold.handled, true);
      if (hold.handled) assert.equal(hold.disposition, 'authority_held');
      const lastControl = f.store.taskEvents(webTask.id).findLast((ev) => ev.control);
      assert.equal(lastControl?.control?.reason, 'repo_unauthorized');
    }
  } finally {
    await f.close();
  }
});

test('canHostAutoRecoverTask and startup/team_resume recovery never lift pausedByUser across M1 and M3', async () => {
  const root = await mkdtemp(join(tmpdir(), 'phantom-cp-recover-'));
  const file = join(root, 'state.sqlite');
  try {
    const { source } = await seedGitRepo(root, { 'index.cjs': 'module.exports = 1;\n' });
    const store1 = new Store(file);
    let projectId = '';
    let userPausedTaskId = '';
    let downgradedTaskId = '';
    const issue501 = {
      id: 501,
      node_id: 'I_cp_501',
      number: 501,
      title: 'CP Issue 501',
      body: 'Fix 501',
      state: 'open',
      html_url: 'https://github.com/fixture/source/issues/501',
      created_at: OLD,
      updated_at: OLD,
      user: { id: 7, login: 'alice', type: 'User' },
      labels: [{ name: 'ready-for-agent' }],
      assignees: [],
    };
    const issue502 = {
      id: 502,
      node_id: 'I_cp_502',
      number: 502,
      title: 'CP Issue 502',
      body: 'Fix 502',
      state: 'open',
      html_url: 'https://github.com/fixture/source/issues/502',
      created_at: OLD,
      updated_at: OLD,
      user: { id: 7, login: 'alice', type: 'User' },
      labels: [{ name: 'ready-for-agent' }],
      assignees: [],
    };
    const engine1 = new Engine(
      store1,
      new (class extends GitHub {
        override async gh(args: string[]): Promise<GhResult> {
          if (args[1].includes('/issues?'))
            return { stdout: JSON.stringify([issue501, issue502]), stderr: '', code: 0 };
          return { stdout: '[]', stderr: '', code: 0 };
        }
      })(store1),
      new Workspaces(join(root, 'ws'), store1),
      root,
    );
    try {
      const project = store1.createProject('ControlPlaneRecovery', '');
      projectId = project.id;
      store1.saveProjectAgentSelection(project.id, { mode: 'override', agent: 'codex' });
      const repo = store1.createRepo({
        projectId: project.id,
        name: 'repo',
        path: source,
        github: 'fixture/source',
        defaultBranch: 'main',
        authorized: true,
      });
      store1.patchRepo(repo.id, { enabled: true });
      const rule = engine1.maintenance.save(repo.id, {
        expectedVersion: 0,
        name: 'CP Recovery Rule',
        mode: 'auto',
        kind: 'issue',
        selector: 'ready-for-agent',
        minimumAgeMinutes: 0,
        scope: 'Scoped',
      });
      await engine1.maintenance.refresh(repo.id);
      const observations = engine1.maintenance.page(repo.id).observations;
      const obs501 = observations.find((o) => o.candidate.issue === 501)!;
      const obs502 = observations.find((o) => o.candidate.issue === 502)!;

      const msg501 = engine1.maintenance.dispatchMessage(obs501.id)!;
      const task501 = store1.createTask({
        projectId: project.id,
        repoId: repo.id,
        sourceMessageId: msg501.id,
        title: 'User Paused M3 Task',
        spec: 'Fix 501',
        acceptance: ['Done'],
        dependencies: [],
        kind: 'backend',
        complexity: 'normal',
        priority: 0,
      });
      userPausedTaskId = task501.id;

      const msg502 = engine1.maintenance.dispatchMessage(obs502.id)!;
      const task502 = store1.createTask({
        projectId: project.id,
        repoId: repo.id,
        sourceMessageId: msg502.id,
        title: 'Downgraded M3 Task',
        spec: 'Fix 502',
        acceptance: ['Done'],
        dependencies: [],
        kind: 'backend',
        complexity: 'normal',
        priority: 0,
      });
      downgradedTaskId = task502.id;

      // Unit-check canHostAutoRecoverTask directly before restart:
      assert.equal(
        canHostAutoRecoverTask(store1, task501, { source: 'host', reason: 'startup_recovery' }),
        true,
      );
      store1.control(task501.id, 'pause', { source: 'user', reason: 'task_pause' });
      assert.equal(
        canHostAutoRecoverTask(store1, store1.task(task501.id), {
          source: 'host',
          reason: 'startup_recovery',
        }),
        false,
      );
      assert.equal(
        canHostAutoRecoverTask(store1, store1.task(task501.id), {
          source: 'host',
          reason: 'team_resume',
        }),
        false,
      );
      assert.equal(
        canHostAutoRecoverTask(store1, store1.task(task501.id), {
          source: 'user',
          reason: 'team_resume',
        }),
        false,
        'team_resume must never lift an individual user pause even with source: user',
      );
      assert.equal(
        canHostAutoRecoverTask(store1, store1.task(task501.id), {
          source: 'user',
          reason: 'http_recovery',
        }),
        true,
        'explicit single-item user recovery is permitted while authority is valid',
      );

      // Interrupt both tasks before shutdown, then downgrade rule and pause admission.
      store1.updateTask(task501.id, { stage: 'developing' });
      const run501 = store1.run('dev', project.id, task501.profile, store1.task(task501.id));
      store1.finishRun(run501.id, 'interrupted');

      store1.updateTask(task502.id, { stage: 'developing' });
      const run502 = store1.run('dev', project.id, task502.profile, store1.task(task502.id));
      store1.finishRun(run502.id, 'interrupted');

      // Pause admission for task501 & downgrade rule for both:
      engine1.maintenance.save(
        repo.id,
        {
          expectedVersion: 1,
          name: 'CP Recovery Rule',
          mode: 'observe',
          kind: 'issue',
          selector: 'ready-for-agent',
          minimumAgeMinutes: 0,
          scope: 'Scoped',
        },
        rule.ruleId,
      );
      // Explicit single-item user recovery is STILL blocked once rule is downgraded!
      assert.equal(
        canHostAutoRecoverTask(store1, store1.task(task501.id), {
          source: 'user',
          reason: 'http_recovery',
        }),
        false,
      );
      // Also test M1 issueOrigin task under admissionPaused and user pause with canHostAutoRecoverTask.
      const m1Msg = store1.addMessage(project.id, 'user', 'placeholder', 'implement');
      store1.updateMessage(m1Msg.id, { status: 'completed', draftStatus: 'completed' });
      store1.put('intakeSource', repo.id, {
        id: repo.id,
        projectId: project.id,
        repoId: repo.id,
        kind: 'github.issues',
        enabled: true,
        command: '/phantom',
        allowedActors: [{ id: 7, login: 'alice', kind: 'user' }],
        since: OLD,
        version: 1,
        health: { status: 'healthy', checkedAt: OLD },
        createdAt: OLD,
        updatedAt: OLD,
      });
      const m1Task: Task = {
        ...store1.task(userPausedTaskId),
        id: 'synthetic-m1-task',
        sourceMessageId: m1Msg.id,
        maintenanceOrigin: undefined,
        issueOrigin: { kind: 'external', inputId: 'in-1', assessmentId: 'as-1' },
        control: 'active',
        pausedByUser: false,
      };
      store1.put('task', m1Task.id, m1Task);
      assert.equal(
        canHostAutoRecoverTask(store1, m1Task, { source: 'host', reason: 'startup_recovery' }),
        true,
      );
      store1.put('project', project.id, { ...store1.project(project.id), admissionPaused: true });
      assert.equal(
        canHostAutoRecoverTask(store1, m1Task, { source: 'host', reason: 'startup_recovery' }),
        false,
        'M1 external task must not auto-recover while team admissionPaused is true',
      );
      store1.put('project', project.id, { ...store1.project(project.id), admissionPaused: false });
      store1.control(m1Task.id, 'pause', { source: 'user', reason: 'task_pause' });
      assert.equal(
        canHostAutoRecoverTask(store1, store1.task(m1Task.id), {
          source: 'host',
          reason: 'team_resume',
        }),
        false,
        'M1 external task must never lift individual user pause on team_resume',
      );
      store1.control(m1Task.id, 'cancel', { source: 'user', reason: 'cleanup' });

      store1.put('project', project.id, { ...store1.project(project.id), admissionPaused: true });
    } finally {
      await engine1.stop();
      store1.close();
    }

    // Reopen Store + Engine: startup_recovery and team('resume') MUST preserve user pause and downgraded hold!
    const store2 = new Store(file);
    let modelCalls = 0;
    const engine2 = new Engine(
      store2,
      new GitHub(store2),
      new Workspaces(join(root, 'ws'), store2),
      root,
      () => {
        modelCalls++;
        throw new Error('Model must not launch for user-paused or downgraded Tasks');
      },
    );
    try {
      await engine2.start();
      await engine2.team(projectId, 'resume');
      await new Promise((r) => setTimeout(r, 50));

      assert.equal(modelCalls, 0);
      assert.equal(store2.project(projectId).admissionPaused, false);

      const tUser = store2.task(userPausedTaskId);
      assert.equal(tUser.control, 'paused');
      assert.equal(tUser.pausedByUser, true);

      const tDowngraded = store2.task(downgradedTaskId);
      assert.equal(tDowngraded.control, 'paused');
      assert.equal(tDowngraded.pausedByUser, false);
      assert.equal(tDowngraded.blockedDescriptor?.code, 'maintenance_rule_downgraded');
      assert.equal(store2.list('incident').length, 0);
    } finally {
      await engine2.stop();
      store2.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('GET /api/projects/:id/control-plane aggregates M1/M2/M3/Web channels with filtering, reconcile metadata, delegation hints, and zero raw external body leakage', async () => {
  const f = intakeFixture();
  const app = createApp(
    f.store,
    f.engine,
    new Previews(f.store, new Workspaces('/unused', f.store)),
  );

  // Unique secret sentinels embedded in raw external bodies/evidence that MUST NEVER appear in control-plane JSON.
  const secrets = {
    m1Body: 'M1_EXTERNAL_BODY_SECRET_9911',
    m1Reply: 'M1_EXTERNAL_REPLY_SECRET_9912',
    m2FollowUp: 'M2_FOLLOWUP_BODY_SECRET_9913',
    m3IssueBody: 'M3_ISSUE_BODY_SECRET_9914',
    m3IssueEvidence: 'M3_ISSUE_EVIDENCE_SECRET_9915',
    m3IssueReply: 'M3_ISSUE_REPLY_SECRET_9916',
    m3CiBody: 'M3_CI_BODY_SECRET_9917',
    m3CiEvidence: 'M3_CI_EVIDENCE_SECRET_9918',
    m3CiReply: 'M3_CI_REPLY_SECRET_9919',
  };

  try {
    const session = await app.inject({ url: '/api/session', headers: { host: '127.0.0.1:4317' } });
    const headers = {
      host: '127.0.0.1:4317',
      cookie: String(session.headers['set-cookie']).split(';')[0],
    };

    // --- 1. M1 SourceInput + InputAssessment + SourceReply (accepted + sent, AND uncertain reply, AND refused) ---
    await f.intake.configure(f.repo.id, configuration);
    f.edit({ databaseId: 7, login: 'human', __typename: 'User' }, `/phantom ${secrets.m1Body}`);
    await f.intake.refresh(f.repo.id);
    const m1Input = f.intake.workflow(f.project.id).inputs[0].input;
    const m1Msg = f.intake.dispatchMessage(m1Input.id)!;
    const m1Task = f.store.createTask({
      projectId: f.project.id,
      repoId: f.repo.id,
      sourceMessageId: m1Msg.id,
      title: 'M1 Delivered Task',
      spec: 'Ship feature',
      acceptance: ['Done'],
      dependencies: [],
      kind: 'backend',
      complexity: 'normal',
      priority: 0,
    });
    const m1Done: Task = f.store.updateTask(m1Task.id, {
      stage: 'done',
      pr: 11,
      prUrl: `https://github.com/${f.repo.github}/pull/11`,
      head: '1111111111111111111111111111111111111111',
      base: '0000000000000000000000000000000000000000',
      deliveryRevision: {
        head: '1111111111111111111111111111111111111111',
        commit: '1111111111111111111111111111111111111111',
      },
      tests: [
        {
          command: 'npm test',
          exitCode: 0,
          output: 'ok',
          head: '1111111111111111111111111111111111111111',
          at: '2026-02-01T10:00:00.000Z',
        },
      ],
      reviews: [
        {
          axis: 'primary',
          head: '1111111111111111111111111111111111111111',
          base: '0000000000000000000000000000000000000000',
          approved: true,
          verdict: 'pass',
          summary: 'Looks good',
          findings: [],
        },
      ],
      completion: {
        source: 'host',
        head: '1111111111111111111111111111111111111111',
        base: '0000000000000000000000000000000000000000',
        completedAt: '2026-02-01T10:05:00.000Z',
      },
    });
    const m1Reply = f.intake.queueReply(
      m1Input.id,
      { kind: 'outcome', taskId: m1Done.id },
      secrets.m1Reply,
    );
    f.store.put('sourceReply', m1Reply.id, {
      ...m1Reply,
      state: { status: 'uncertain', reason: 'M1 reply ack lost' },
    });

    // Also add a refused M1 input (wrong actor / no command) with secret body to verify `verdict=refused` & zero leak!
    const refusedInputId = 'refused-m1-input';
    f.store.put('sourceInput', refusedInputId, {
      id: refusedInputId,
      sourceId: f.repo.id,
      projectId: f.project.id,
      repoId: f.repo.id,
      kind: 'github.issue',
      nativeId: 'I_refused_99',
      revision: 'rev-refused',
      number: 99,
      title: 'Refused external issue',
      body: `REFUSED_M1_SECRET_${secrets.m1Body}`,
      url: `https://github.com/${f.repo.github}/issues/99`,
      author: { id: 99, login: 'stranger', kind: 'user' },
      actor: { id: 99, login: 'stranger', kind: 'user' },
      state: 'open',
      createdAt: '2026-02-01T09:00:00.000Z',
      updatedAt: '2026-02-01T09:00:00.000Z',
      observedAt: '2026-02-01T09:01:00.000Z',
    });
    f.store.put('inputAssessment', refusedInputId, {
      id: refusedInputId,
      inputId: refusedInputId,
      sourceId: f.repo.id,
      projectId: f.project.id,
      repoId: f.repo.id,
      policyVersion: 1,
      disposition: { status: 'refused', reason: '正文编辑者不在允许用户中' },
      createdAt: '2026-02-01T09:01:00.000Z',
      updatedAt: '2026-02-01T09:01:00.000Z',
    });

    // --- 2. M2 GitHub FollowUp (accepted with uncertain outbound reply) ---
    const followUp = new FollowUps(f.store).receive(m1Done.id, {
      source: 'github',
      kind: 'comment',
      nativeId: 'https://github.com/test/repo/pull/11#issuecomment-22',
      revision: '2026-02-01T10:10:00.000Z:',
      author: 'reviewer',
      url: 'https://github.com/test/repo/pull/11#issuecomment-22',
      replyIssue: 11,
      sourceTime: '2026-02-01T10:10:00.000Z',
      body: secrets.m2FollowUp,
    });
    f.store.put('followUp', followUp.id, {
      ...followUp,
      status: 'accepted',
      disposition: {
        action: 'rework',
        reason: 'Follow-up requires adjustment',
        at: '2026-02-01T10:11:00.000Z',
      },
      reply: {
        status: 'uncertain',
        error: 'M2 follow-up reply network timeout',
      },
    });

    // --- 3. M3 Issue Maintenance (accepted + delivered + uncertain MaintenanceReply) ---
    const m3Issue = await seedMaintenanceIssueTask(f.store, f.engine, f.repo.id, f.project.id, {
      issueNumber: 601,
      title: 'Docs typo in README',
      body: secrets.m3IssueBody,
      ruleName: 'Docs Maintenance',
    });
    // Also inject secret into stored candidate evidence to prove evidence is never leaked.
    const storedIssueCandidate = f.store.get('maintenanceCandidate', m3Issue.candidate.id)!;
    // (Immutable in store.put, already contains body in evidence; verify it stays stripped!)
    assert.ok(JSON.stringify(storedIssueCandidate.evidence).includes(secrets.m3IssueBody));

    f.store.updateTask(m3Issue.task.id, {
      stage: 'done',
      pr: 61,
      prUrl: `https://github.com/${f.repo.github}/pull/61`,
      head: '2222222222222222222222222222222222222222',
      base: '0000000000000000000000000000000000000000',
      completion: {
        source: 'host',
        head: '2222222222222222222222222222222222222222',
        base: '0000000000000000000000000000000000000000',
        completedAt: '2026-02-01T10:15:00.000Z',
      },
    });
    const m3IssueReply = f.engine.maintenance.queueReply(
      m3Issue.obs.id,
      { kind: 'issue', number: 601 },
      { kind: 'outcome', taskId: m3Issue.task.id },
      secrets.m3IssueReply,
    );
    f.store.put('maintenanceReply', m3IssueReply.id, {
      ...m3IssueReply,
      state: { status: 'uncertain', reason: 'M3 issue reply unconfirmed' },
    });

    // --- 4. M3 CI Maintenance (accepted active task + sent reply on another + off rule) ---
    const m3Ci = await seedMaintenanceCiTask(f.store, f.engine, f.repo.id, f.project.id, {
      runId: 9001,
      headSha: '3333333333333333333333333333333333333333',
      body: secrets.m3CiBody,
      ruleName: 'CI Repair',
    });
    // Add an inactive (`off`) rule to ensure activeRuleCount excludes `off` rules!
    f.engine.maintenance.save(f.repo.id, {
      expectedVersion: 0,
      name: 'Disabled Rule',
      mode: 'off',
      kind: 'issue',
      selector: 'wontfix',
      minimumAgeMinutes: 0,
      scope: 'None',
    });
    const m3CiReply = f.engine.maintenance.queueReply(
      m3Ci.obs.id,
      { kind: 'pr', number: 77 },
      { kind: 'outcome', taskId: m3Ci.task.id },
      secrets.m3CiReply,
    );
    f.store.put('maintenanceReply', m3CiReply.id, {
      ...m3CiReply,
      state: {
        status: 'sent',
        url: `https://github.com/${f.repo.github}/pull/77#issuecomment-77`,
        sentAt: '2026-02-01T10:20:00.000Z',
      },
    });

    // --- 5. Web Tasks: one delivered WITH host-tracked M2 Collaboration, one user-paused, one with open Clarification & Incident ---
    const webCollabMsg = f.store.addMessage(
      f.project.id,
      'user',
      'Implement payment webhooks',
      'implement',
    );
    const webCollabTask = f.store.createTask({
      projectId: f.project.id,
      repoId: f.repo.id,
      sourceMessageId: webCollabMsg.id,
      title: 'Web Collaborated Task',
      spec: 'Add webhook handler',
      acceptance: ['Webhooks verified'],
      dependencies: [],
      kind: 'fullstack',
      complexity: 'complex',
      priority: 0,
    });
    f.store.put('collaboration', 'collab-1', {
      id: 'collab-1',
      taskId: webCollabTask.id,
      projectId: f.project.id,
      ownerRunId: 'owner-run-1',
      requestKey: 'req-1',
      objective: 'Audit webhook signature validation',
      profile: 'backend',
      capability: 'research',
      mode: 'read',
      status: 'completed',
      result: 'Verified HMAC',
      createdAt: '2026-02-01T10:22:00.000Z',
      updatedAt: '2026-02-01T10:23:00.000Z',
    });
    f.store.updateTask(webCollabTask.id, {
      stage: 'done',
      pr: 88,
      prUrl: `https://github.com/${f.repo.github}/pull/88`,
      head: '4444444444444444444444444444444444444444',
      base: '0000000000000000000000000000000000000000',
      completion: {
        source: 'host',
        head: '4444444444444444444444444444444444444444',
        base: '0000000000000000000000000000000000000000',
        completedAt: '2026-02-01T10:25:00.000Z',
      },
    });

    // User-paused active Web task (medium-severity paused_work attention)
    const webPausedMsg = f.store.addMessage(f.project.id, 'user', 'Refactor cache', 'implement');
    const webPausedTask = f.store.createTask({
      projectId: f.project.id,
      repoId: f.repo.id,
      sourceMessageId: webPausedMsg.id,
      title: 'Web User Paused Task',
      spec: 'Refactor cache layer',
      acceptance: ['Cleaner cache'],
      dependencies: [],
      kind: 'backend',
      complexity: 'normal',
      priority: 0,
    });
    f.store.control(webPausedTask.id, 'pause', { source: 'user', reason: 'task_pause' });

    // Open Clarification + waiting_user Incident + resolved Incident (must be excluded from attention)
    const webClarifyMsg = f.store.addMessage(f.project.id, 'user', 'Add billing', 'implement');
    f.store.createClarification({
      projectId: f.project.id,
      sourceMessageId: webClarifyMsg.id,
      sourceIntent: 'implement',
      questions: [{ id: 'q1', question: 'Support annual billing as well as monthly?' }],
    });
    const waitingIncident = f.store.createIncident({
      projectId: f.project.id,
      taskId: m3Ci.task.id,
      phase: 'profile',
      message: 'Missing execution profile for backend capability',
      descriptor: { code: 'execution_profile_missing', detail: 'Missing backend profile' },
    });
    f.store.updateIncident(waitingIncident.id, { status: 'waiting_user' });
    const resolvedIncident = f.store.createIncident({
      projectId: f.project.id,
      phase: 'dev',
      message: 'Already fixed',
    });
    f.store.updateIncident(resolvedIncident.id, { status: 'resolved' });

    // --- Verify HTTP GET /api/projects/:id/control-plane ---
    const res = await app.inject({
      url: `/api/projects/${f.project.id}/control-plane`,
      headers,
    });
    assert.equal(res.statusCode, 200);

    // Zero raw external body leakage across the ENTIRE serialized JSON payload!
    for (const [label, secret] of Object.entries(secrets)) {
      assert.equal(
        res.body.includes(secret),
        false,
        `GET /api/projects/:id/control-plane must never leak raw external text (${label})`,
      );
    }

    const snap = res.json<ControlPlaneSnapshot>();
    assert.equal(snap.projectId, f.project.id);
    assert.equal(snap.filters.limit, 30);

    // Summary counts:
    // - activeRuleCount: 2 active rules (Docs Maintenance + CI Repair), excluding Disabled Rule (`off`)
    assert.equal(snap.summary.activeRuleCount, 2);
    // - deliveredCount: 3 done tasks (M1 Delivered, M3 Issue, Web Collaborated)
    assert.equal(snap.summary.deliveredCount, 3);
    // - activeWorkCount: 2 active tasks (m3Ci.task + webPausedTask)
    assert.equal(snap.summary.activeWorkCount, 2);
    // - uncertainReplyCount: 3 uncertain replies (M1 SourceReply, M2 FollowUp, M3 MaintenanceReply)
    assert.equal(snap.summary.uncertainReplyCount, 3);
    // - attentionCount: 1 open clarification + 3 uncertain replies + 1 waiting_user incident + 1 user-paused task = 6
    assert.equal(snap.summary.attentionCount, 6);
    assert.equal(snap.summary.admissionPaused, false);

    // All 5 channels represented in unified ingress timeline
    const channels = new Set(snap.ingress.map((item) => item.channel));
    assert.deepEqual(
      [...channels].sort(),
      ['github_follow_up', 'github_issue_command', 'maintenance_ci', 'maintenance_issue', 'web'],
    );

    // Replies expose exact unified reconcileAction endpoints for uncertain replies and omit it for sent replies
    const m1ReplyItem = snap.replies.find((r) => r.channel === 'github_issue_command')!;
    assert.equal(m1ReplyItem.status, 'uncertain');
    assert.deepEqual(m1ReplyItem.reconcileAction, {
      method: 'POST',
      endpoint: `/api/inputs/${m1Input.id}/reconcile-reply`,
      id: m1Input.id,
    });

    const m2ReplyItem = snap.replies.find((r) => r.channel === 'github_follow_up')!;
    assert.equal(m2ReplyItem.status, 'uncertain');
    assert.deepEqual(m2ReplyItem.reconcileAction, {
      method: 'POST',
      endpoint: `/api/follow-ups/${followUp.id}/reply`,
      id: followUp.id,
    });

    const m3IssueReplyItem = snap.replies.find((r) => r.channel === 'maintenance_issue')!;
    assert.equal(m3IssueReplyItem.status, 'uncertain');
    assert.deepEqual(m3IssueReplyItem.reconcileAction, {
      method: 'POST',
      endpoint: `/api/repos/${f.repo.id}/maintenance/observations/${m3Issue.obs.id}/reconcile-reply`,
      id: m3Issue.obs.id,
    });

    const m3CiReplyItem = snap.replies.find((r) => r.channel === 'maintenance_ci')!;
    assert.equal(m3CiReplyItem.status, 'sent');
    assert.equal(m3CiReplyItem.reconcileAction, undefined);
    assert.equal(m3CiReplyItem.targetKind, 'pr');
    assert.equal(m3CiReplyItem.targetNumber, 77);

    // Attention sorting: high-severity (clarification -> uncertain_reply -> incident) strictly precedes medium-severity (user-paused work)!
    assert.equal(snap.attention[0].kind, 'clarification');
    assert.equal(snap.attention[0].severity, 'high');
    const firstUncertainIdx = snap.attention.findIndex((a) => a.kind === 'uncertain_reply');
    const incidentIdx = snap.attention.findIndex((a) => a.kind === 'incident');
    const pausedIdx = snap.attention.findIndex((a) => a.kind === 'paused_work');
    assert.ok(firstUncertainIdx > 0 && incidentIdx > firstUncertainIdx && pausedIdx > incidentIdx);
    assert.equal(snap.attention[pausedIdx].severity, 'medium');
    assert.equal(snap.attention[pausedIdx].code, 'user_paused');
    assert.ok(
      snap.attention
        .filter((a) => a.kind === 'uncertain_reply')
        .every((a) => a.reconcileAction?.method === 'POST' && a.reconcileAction.endpoint.startsWith('/api/')),
    );
    assert.equal(
      snap.attention.some((a) => a.id === `incident:${resolvedIncident.id}`),
      false,
      'resolved incidents must not appear in attention',
    );

    // Receipts include fixed revision, verification/review summaries, links, reply status, and delegation hints!
    const webCollabReceipt = snap.receipts.find((r) => r.taskId === webCollabTask.id)!;
    assert.deepEqual(webCollabReceipt.delegation, {
      mode: 'host_collaborations',
      hostCollaborationCount: 1,
      completedCollaborationCount: 1,
    });
    assert.deepEqual(summarizeTaskDelegation(f.store, webCollabTask.id), webCollabReceipt.delegation);
    // Existing M2 Collaboration record remains intact and unmodified.
    assert.equal(f.store.get('collaboration', 'collab-1')?.result, 'Verified HMAC');

    const m1Receipt = snap.receipts.find((r) => r.taskId === m1Done.id)!;
    assert.equal(m1Receipt.channel, 'github_issue_command');
    assert.equal(m1Receipt.head, '1111111111111111111111111111111111111111');
    assert.equal(m1Receipt.pr, 11);
    assert.deepEqual(m1Receipt.verificationSummary, { passed: 1, total: 1 });
    assert.deepEqual(m1Receipt.reviewSummary, { approved: 1, total: 1, axes: ['primary'] });
    assert.equal(m1Receipt.replyStatus, 'uncertain');
    assert.deepEqual(m1Receipt.delegation, {
      mode: 'harness_native',
      hostCollaborationCount: 0,
      completedCollaborationCount: 0,
    });

    // Filtering by channel, verdict, and limit
    const ciOnly = (
      await app.inject({
        url: `/api/projects/${f.project.id}/control-plane?channel=maintenance_ci`,
        headers,
      })
    ).json<ControlPlaneSnapshot>();
    assert.equal(ciOnly.filters.channel, 'maintenance_ci');
    assert.ok(ciOnly.ingress.length >= 1);
    assert.ok(ciOnly.ingress.every((i) => i.channel === 'maintenance_ci'));
    assert.ok(ciOnly.replies.every((r) => r.channel === 'maintenance_ci'));
    // Project-wide summary stays truthful even when view is filtered.
    assert.equal(ciOnly.summary.deliveredCount, 3);

    const heldWeb = (
      await app.inject({
        url: `/api/projects/${f.project.id}/control-plane?channel=web&verdict=held`,
        headers,
      })
    ).json<ControlPlaneSnapshot>();
    assert.equal(heldWeb.ingress.length, 1);
    assert.equal(heldWeb.ingress[0].id, webClarifyMsg.id);
    assert.equal(heldWeb.ingress[0].verdict, 'held');

    const refusedOnly = (
      await app.inject({
        url: `/api/projects/${f.project.id}/control-plane?verdict=refused`,
        headers,
      })
    ).json<ControlPlaneSnapshot>();
    assert.equal(refusedOnly.ingress.length, 1);
    assert.equal(refusedOnly.ingress[0].id, refusedInputId);
    assert.equal(refusedOnly.ingress[0].channel, 'github_issue_command');
    assert.equal(refusedOnly.ingress[0].verdict, 'refused');

    const limited = (
      await app.inject({
        url: `/api/projects/${f.project.id}/control-plane?limit=1`,
        headers,
      })
    ).json<ControlPlaneSnapshot>();
    assert.equal(limited.ingress.length, 1);
    assert.equal(limited.replies.length, 1);
    assert.equal(limited.receipts.length, 1);
    assert.equal(limited.attention.length, 1);
    assert.equal(limited.summary.attentionCount, 6);

    // Query schema bounds & 404 safety
    assert.equal(
      (
        await app.inject({
          url: `/api/projects/${f.project.id}/control-plane?limit=51`,
          headers,
        })
      ).statusCode,
      400,
    );
    assert.equal(
      (
        await app.inject({
          url: `/api/projects/${f.project.id}/control-plane?channel=unknown_channel`,
          headers,
        })
      ).statusCode,
      400,
    );
    assert.equal(
      (
        await app.inject({
          url: '/api/projects/does-not-exist/control-plane',
          headers,
        })
      ).statusCode,
      404,
    );

    // Existing /api/projects/:id/workflow and /api/repos/:id/maintenance endpoints remain 100% compatible!
    const wf = await app.inject({ url: `/api/projects/${f.project.id}/workflow`, headers });
    assert.equal(wf.statusCode, 200);
    assert.equal(wf.json().inputs.length, 2);

    const maint = await app.inject({ url: `/api/repos/${f.repo.id}/maintenance`, headers });
    assert.equal(maint.statusCode, 200);
    assert.equal(maint.json().rules.length, 3);

    // Direct call check matches HTTP snapshot
    const direct = buildControlPlaneSnapshot(f.store, f.project.id, { limit: 30 });
    assert.deepEqual(direct.summary, snap.summary);

    // External-completion receipt prUrl stays consistent with completion.primary.pr even when task.pr differs
    const extMsg = f.store.addMessage(f.project.id, 'user', 'External PR task', 'implement');
    const extTask = f.store.createTask({
      projectId: f.project.id,
      repoId: f.repo.id,
      sourceMessageId: extMsg.id,
      title: 'Externally Delivered Task',
      spec: 'Ship externally',
      acceptance: ['Merged'],
      dependencies: [],
      kind: 'backend',
      complexity: 'normal',
      priority: 0,
    });
    f.store.updateTask(extTask.id, {
      stage: 'done',
      pr: 12,
      prUrl: `https://github.com/${f.repo.github}/pull/12`,
      completion: {
        source: 'external',
        primary: {
          repoId: f.repo.id,
          repository: f.repo.github,
          pr: 99,
          head: '9999999999999999999999999999999999999999',
          base: '0000000000000000000000000000000000000000',
          baseRef: 'main',
          mergeCommit: '8888888888888888888888888888888888888888',
          mergedAt: '2026-02-01T10:30:00.000Z',
          checkedAt: '2026-02-01T10:31:00.000Z',
        },
        closing: {
          repoId: f.repo.id,
          repository: f.repo.github,
          pr: 99,
          head: '9999999999999999999999999999999999999999',
          base: '0000000000000000000000000000000000000000',
          baseRef: 'main',
          mergeCommit: '8888888888888888888888888888888888888888',
          mergedAt: '2026-02-01T10:30:00.000Z',
          checkedAt: '2026-02-01T10:31:00.000Z',
        },
        checkedAt: '2026-02-01T10:31:00.000Z',
        localCheckpoint: { stage: 'developing', control: 'active' },
      },
    });
    const extSnap = buildControlPlaneSnapshot(f.store, f.project.id);
    const extReceipt = extSnap.receipts.find((r) => r.taskId === extTask.id)!;
    assert.equal(extReceipt.completionSource, 'external');
    assert.equal(extReceipt.pr, 99);
    assert.equal(extReceipt.prUrl, `https://github.com/${f.repo.github}/pull/99`);

    // Cross-project isolation: a second project's records never leak into the first project and vice versa!
    const otherProject = f.store.createProject('Isolated Project B', '');
    const otherRepo = f.store.createRepo({
      projectId: otherProject.id,
      name: 'other-repo',
      path: '/other-isolated',
      github: 'test/other-isolated',
      defaultBranch: 'main',
      authorized: true,
    });
    f.engine.maintenance.save(otherRepo.id, {
      expectedVersion: 0,
      name: 'Other Project Rule',
      mode: 'observe',
      kind: 'issue',
      selector: 'other-label',
      minimumAgeMinutes: 0,
      scope: 'Other scope',
    });
    const otherMsg = f.store.addMessage(otherProject.id, 'user', 'Other project feature', 'implement');
    const otherTask = f.store.createTask({
      projectId: otherProject.id,
      repoId: otherRepo.id,
      sourceMessageId: otherMsg.id,
      title: 'Other Project Task B',
      spec: 'Isolated work',
      acceptance: ['Done'],
      dependencies: [],
      kind: 'backend',
      complexity: 'normal',
      priority: 0,
    });
    f.store.control(otherTask.id, 'pause', { source: 'user', reason: 'task_pause' });

    const snapA = (
      await app.inject({ url: `/api/projects/${f.project.id}/control-plane`, headers })
    ).json<ControlPlaneSnapshot>();
    const snapB = (
      await app.inject({ url: `/api/projects/${otherProject.id}/control-plane`, headers })
    ).json<ControlPlaneSnapshot>();

    assert.equal(snapA.summary.activeRuleCount, 2, 'Project B rules must not affect Project A summary');
    assert.equal(
      snapA.ingress.some((i) => i.linkedTaskId === otherTask.id || i.repoId === otherRepo.id),
      false,
      'Project B ingress must not leak into Project A',
    );
    assert.equal(
      snapA.attention.some((a) => a.taskId === otherTask.id),
      false,
      'Project B attention must not leak into Project A',
    );

    assert.equal(snapB.projectId, otherProject.id);
    assert.equal(snapB.summary.activeRuleCount, 1);
    assert.equal(snapB.summary.activeWorkCount, 1);
    assert.equal(snapB.summary.deliveredCount, 0);
    assert.equal(snapB.summary.uncertainReplyCount, 0);
    assert.equal(snapB.summary.attentionCount, 1);
    assert.equal(snapB.ingress.length, 1);
    assert.equal(snapB.ingress[0].linkedTaskId, otherTask.id);
    assert.equal(snapB.replies.length, 0);
    assert.equal(snapB.receipts.length, 0);
    assert.equal(snapB.attention[0].taskId, otherTask.id);
  } finally {
    await app.close();
    await f.close();
  }
});
