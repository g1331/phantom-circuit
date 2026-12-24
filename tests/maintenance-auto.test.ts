import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { devFixture } from './dev-fixture.ts';
import { seedGitRepo } from './git-fixture.ts';
import { Codex } from '../src/server/codex.ts';
import { Engine } from '../src/server/engine.ts';
import { GitHub, type GhResult } from '../src/server/github.ts';
import { Store } from '../src/server/store.ts';
import { Workspaces } from '../src/server/workspaces.ts';
import type { Task } from '../src/shared/types.ts';

const OLD = '2026-01-01T00:00:00Z';

function remoteIssuePayload(overrides: Partial<Record<string, unknown>> = {}) {
  const number = Number(overrides.number ?? 42);
  const repoSlug = String(overrides.repoSlug ?? 'fixture/source');
  return {
    id: number * 100,
    node_id: `I_auto_${number}`,
    number,
    title: `Update export to value 2 (#${number})`,
    body: 'Please update index.cjs to export 2 within the permitted maintenance scope.',
    html_url: `https://github.com/${repoSlug}/issues/${number}`,
    created_at: OLD,
    updated_at: OLD,
    state: 'open',
    user: { id: 77, login: 'external-human', type: 'User' },
    assignees: [],
    labels: [{ name: 'ready-for-agent' }],
    ...overrides,
  };
}

test(
  'auto Issue rule completes M2 owner lifecycle, preserves original Issue, and confirms one reply',
  { timeout: 60_000 },
  async () => {
    const base = await devFixture('phantom-m3-auto-lifecycle-');
    base.store.control(base.task.id, 'cancel');
    base.store.patchRepo(base.repo.id, {
      commands: {
        install: '',
        build: '',
        test: "node -e \"require('node:assert/strict').equal(require('./index.cjs'),2)\"",
        start: '',
        port: 3000,
      },
    });
    const sourceIssue = remoteIssuePayload({ number: 42 });
    const originalBody = sourceIssue.body;
    let issueState: 'open' | 'closed' = 'open';
    let merged = false;
    let issueCreates = 0;
    let replyWrites = 0;
    const comments: {
      id: number;
      body: string;
      html_url: string;
      user: { id: number; login: string; type: string };
    }[] = [];
    const pmPrompts: string[] = [];
    const devPrompts: string[] = [];

    class LifecycleGitHub extends GitHub {
      override async gh(args: string[], input?: string): Promise<GhResult> {
        const endpoint = args[1];
        const method = args[args.indexOf('--method') + 1] ?? 'GET';
        const body: Record<string, unknown> = input ? JSON.parse(input) : {};
        if (endpoint === 'user')
          return {
            stdout: JSON.stringify({ id: 7, login: 'host-bot-user', type: 'User' }),
            stderr: '',
            code: 0,
          };
        if (endpoint.includes('/issues?')) {
          const list =
            issueState === 'open'
              ? [
                  sourceIssue,
                  remoteIssuePayload({
                    number: 43,
                    title: 'Unmatched label issue',
                    labels: [{ name: 'unrelated' }],
                  }),
                  remoteIssuePayload({
                    number: 44,
                    title: 'Self-generated issue',
                    body: '<!-- phantom-task:self --> Do not loop',
                  }),
                ]
              : [];
          return { stdout: JSON.stringify(list), stderr: '', code: 0 };
        }
        if (endpoint.endsWith('/issues/42') && method === 'GET') {
          return {
            stdout: JSON.stringify({
              id: sourceIssue.id,
              node_id: sourceIssue.node_id,
              number: 42,
              html_url: sourceIssue.html_url,
              body: originalBody,
              state: issueState,
              state_reason: issueState === 'closed' ? 'completed' : null,
            }),
            stderr: '',
            code: 0,
          };
        }
        if (endpoint.endsWith('/issues/42') && method === 'PATCH') {
          // Original Issue body must NEVER be overwritten.
          assert.deepEqual(body, { state: 'closed', state_reason: 'completed' });
          issueState = 'closed';
          return {
            stdout: JSON.stringify({
              id: sourceIssue.id,
              node_id: sourceIssue.node_id,
              number: 42,
              html_url: sourceIssue.html_url,
              body: originalBody,
              state: 'closed',
              state_reason: 'completed',
            }),
            stderr: '',
            code: 0,
          };
        }
        if (endpoint.includes('/issues/42/comments') && method === 'GET') {
          return { stdout: JSON.stringify(comments), stderr: '', code: 0 };
        }
        if (endpoint.endsWith('/issues/42/comments') && method === 'POST') {
          replyWrites++;
          const comment = {
            id: replyWrites,
            body: String(body.body),
            html_url: `${sourceIssue.html_url}#issuecomment-${replyWrites}`,
            user: { id: 7, login: 'host-bot-user', type: 'User' },
          };
          comments.push(comment);
          return { stdout: JSON.stringify(comment), stderr: '', code: 0 };
        }
        throw new Error(`Unexpected gh call: ${method} ${endpoint}`);
      }
      override async publishIssue(task: Task) {
        if (task.maintenanceOrigin?.kind === 'issue') return super.publishIssue(task);
        issueCreates++;
        throw new Error('Auto-maintained Issue must not create a duplicate Issue');
      }
      override async pull(task: Task) {
        return {
          number: 88,
          html_url: 'https://github.com/fixture/source/pull/88',
          state: merged ? 'closed' : 'open',
          merged,
          mergeable: true,
          mergeable_state: 'clean',
          head: { sha: task.head!, ref: task.branch, repo: { full_name: 'fixture/source' } },
          base: { sha: task.base!, ref: 'main', repo: { full_name: 'fixture/source' } },
          body: 'Closes #42',
        };
      }
      override async publishPR(task: Task) {
        base.store.assertTaskExecutable(task.id);
        base.store.updateTask(task.id, {
          pr: 88,
          prUrl: 'https://github.com/fixture/source/pull/88',
        });
        return this.pull(task);
      }
      override async feedback() {
        return [];
      }
      override async reviewComment() {}
      override async checks() {
        return { ready: true };
      }
      override async merge(task: Task) {
        if (task.maintenanceOrigin)
          base.store.assertMaintenanceAuthority(task.maintenanceOrigin, 'external_write', {
            taskId: task.id,
          });
        return this.operation(
          `merge:${task.id}:${task.head}`,
          'merge-pr',
          async () => (merged ? this.pull(task) : undefined),
          async () => {
            merged = true;
            return this.pull(task);
          },
        );
      }
      override async syncStatus() {}
    }

    class Model extends Codex {
      options?: Parameters<Codex['thread']>[0];
      override async start() {}
      override async stop() {}
      override async thread(options: Parameters<Codex['thread']>[0]) {
        this.options = options;
        return `m3-${options.writable ? 'dev' : 'pm-review'}`;
      }
      override async turn(_thread: string, prompt: string) {
        const options = this.options!;
        if (options.writable) {
          devPrompts.push(prompt);
          await writeFile(join(options.cwd, 'index.cjs'), 'module.exports = 2;\n');
          return 'Updated index.cjs to export 2.';
        }
        if (options.tools?.some((tool) => tool.name === 'submit_review')) {
          await options.toolHandler!('submit_review', {
            approved: true,
            verdict: 'pass',
            summary: 'Verified fix stays strictly within maintenance rule scope.',
            findings: [],
          });
          return 'Review passed.';
        }
        if (prompt.includes('Proactive maintenance candidate')) {
          pmPrompts.push(prompt);
          await options.toolHandler!('create_task', {
            repoId: base.repo.id,
            title: 'Auto maintain index export',
            spec: 'Update index.cjs export from 1 to 2 within maintenance rule scope.',
            acceptance: ['index.cjs exports 2'],
            dependencies: [],
            kind: 'backend',
            complexity: 'normal',
            priority: 0,
          });
          return 'Created maintenance Task within permitted scope.';
        }
        return 'Done.';
      }
    }

    const github = new LifecycleGitHub(base.store);
    const engine = new Engine(
      base.store,
      github,
      new Workspaces(join(base.root, 'ws'), base.store),
      base.root,
      () => new Model(),
    );

    try {
      const rule = engine.maintenance.save(base.repo.id, {
        expectedVersion: 0,
        name: 'Auto export maintenance',
        mode: 'auto',
        kind: 'issue',
        selector: 'ready-for-agent',
        minimumAgeMinutes: 0,
        scope: 'Only update index.cjs export value',
      });
      // Concurrent refreshes must coalesce and create at most one effective observation/Task.
      await Promise.all([
        engine.maintenance.refresh(base.repo.id),
        engine.maintenance.refresh(base.repo.id),
      ]);
      await engine.maintenance.pump(false);

      const pageBefore = engine.maintenance.page(base.repo.id);
      assert.equal(pageBefore.observations.length, 3);
      const acceptedObs = pageBefore.observations.find((item) => item.candidate.issue === 42)!;
      assert.equal(acceptedObs.execution, 'accepted');
      assert.equal(acceptedObs.authorizationVersionId, rule.id);
      assert.equal(acceptedObs.proposedScope, rule.scope);
      // Unmatched & self-generated issues remain observation_only with zero work.
      for (const other of pageBefore.observations.filter((item) => item.candidate.issue !== 42)) {
        assert.equal(other.wouldAccept, false);
        assert.equal(other.execution, 'observation_only');
        assert.equal(other.taskIds.length, 0);
      }

      const task = base.store.list('task').find((item) => item.maintenanceOrigin)!;
      assert.equal(task.issue, 42);
      assert.equal(task.issueNodeId, sourceIssue.node_id);
      assert.equal(task.issueDatabaseId, sourceIssue.id);
      assert.equal(task.issueBody, originalBody);
      assert.equal(task.issueRegistration?.basis, 'imported');
      assert.equal(task.maintenanceOrigin?.authorizationVersionId, rule.id);
      assert.equal(task.maintenanceOrigin?.scope, rule.scope);
      assert.equal(task.maintenanceOrigin?.actor.login, 'external-human');
      // External sender identity is preserved and never disguised as a local Web user.
      const sourceMessage = base.store.get('message', task.sourceMessageId)!;
      assert.equal(sourceMessage.role, 'system');
      assert.equal(sourceMessage.maintenanceOrigin?.actor.login, 'external-human');
      assert.match(pmPrompts[0], /NOT a local Web user/);
      assert.match(pmPrompts[0], /Only update index\.cjs export value/);

      await engine.start();
      for (let i = 0; i < 1500; i++) {
        await engine.tick();
        await engine.maintenance.pump(false);
        const detail = engine.maintenance.detail(base.repo.id, acceptedObs.id);
        if (
          base.store.task(task.id).stage === 'done' &&
          detail.replies.some((reply) => reply.state.status === 'sent')
        )
          break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }

      const finalTask = base.store.task(task.id);
      assert.equal(finalTask.stage, 'done', JSON.stringify({ blocked: finalTask.blocked }));
      assert.equal(finalTask.completion?.source, 'host');
      assert(finalTask.tests.length > 0 && finalTask.tests.every((t) => t.exitCode === 0));
      assert(finalTask.reviews.some((r) => r.verdict === 'pass' && r.head === finalTask.head));
      assert.equal(issueCreates, 0);
      assert.equal(issueState, 'closed');
      assert.equal(replyWrites, 1);
      assert.match(comments[0].body, /<!-- phantom-maintenance-reply:/);
      assert(devPrompts[0].includes(rule.id));

      const detail = engine.maintenance.detail(base.repo.id, acceptedObs.id);
      assert.equal(detail.linkedWork?.id, task.id);
      assert.equal(detail.linkedWork?.stage, 'done');
      assert.equal(detail.linkedWork?.authorizationStatus, 'historical');
      assert.equal(detail.replies.length, 1);
      assert.equal(detail.replies[0].state.status, 'sent');

      // Re-scanning & re-pumping after delivery (even if issue were reopened) never creates a loop.
      issueState = 'open';
      await engine.maintenance.refresh(base.repo.id);
      await engine.maintenance.pump(false);
      await engine.sync();
      assert.equal(base.store.list('task').filter((item) => item.maintenanceOrigin).length, 1);
      assert.equal(replyWrites, 1);
    } finally {
      await engine.stop();
      base.store.close();
      await rm(base.root, { recursive: true, force: true });
    }
  },
);

test('overlapping auto rules produce at most one work; out-of-scope no_action and comment bumps produce zero loops', async () => {
  const base = await devFixture('phantom-m3-dedup-noaction-');
  base.store.control(base.task.id, 'cancel');
  let outOfScope = remoteIssuePayload({ number: 51, title: 'Out of scope refactor' });
  let inScope = remoteIssuePayload({ number: 52, title: 'Docs typo fix' });
  const writes: string[] = [];
  let pmCalls = 0;

  class ReadOnlyGitHub extends GitHub {
    override async gh(args: string[]): Promise<GhResult> {
      const method = args[args.indexOf('--method') + 1] ?? 'GET';
      if (method !== 'GET') writes.push(`${method} ${args[1]}`);
      return { stdout: JSON.stringify([outOfScope, inScope]), stderr: '', code: 0 };
    }
  }
  class ScopedAssessmentModel extends Codex {
    options?: Parameters<Codex['thread']>[0];
    override async start() {}
    override async stop() {}
    override async thread(options: Parameters<Codex['thread']>[0]) {
      this.options = options;
      return 'pm-scoped';
    }
    override async turn(_t: string, prompt: string) {
      pmCalls++;
      if (prompt.includes('"number":52')) {
        await this.options!.toolHandler!('create_task', {
          repoId: base.repo.id,
          title: 'Fix docs typo (#52)',
          spec: 'Fix docs typo in README.',
          acceptance: ['README updated'],
          dependencies: [],
          kind: 'backend',
          complexity: 'normal',
          priority: 0,
        });
        return 'Created task.';
      }
      await this.options!.toolHandler!('record_no_action', {
        reason: 'Outside permitted docs-only maintenance scope.',
      });
      return 'Recorded no action.';
    }
  }
  const engine = new Engine(
    base.store,
    new ReadOnlyGitHub(base.store),
    new Workspaces(join(base.root, 'ws'), base.store),
    base.root,
    () => new ScopedAssessmentModel(),
  );
  try {
    engine.maintenance.save(base.repo.id, {
      expectedVersion: 0,
      name: 'Rule A',
      mode: 'auto',
      kind: 'issue',
      selector: 'ready-for-agent',
      minimumAgeMinutes: 0,
      scope: 'Docs only',
    });
    engine.maintenance.save(base.repo.id, {
      expectedVersion: 0,
      name: 'Rule B',
      mode: 'auto',
      kind: 'issue',
      selector: 'ready-for-agent',
      minimumAgeMinutes: 0,
      scope: 'Changelog only',
    });
    await engine.maintenance.refresh(base.repo.id);
    const initial = engine.maintenance.page(base.repo.id).observations;
    // For each candidate, at most one matching auto rule queues assessment while the second holds.
    assert.equal(initial.filter((o) => o.candidate.issue === 51 && o.execution === 'queued').length, 1);
    assert.equal(initial.filter((o) => o.candidate.issue === 52 && o.execution === 'queued').length, 1);
    assert.equal(initial.filter((o) => o.execution === 'observation_only').length, 2);

    await engine.maintenance.pump(false);
    assert.equal(pmCalls, 2);
    // In-scope Issue #52 created exactly one Task; out-of-scope #51 recorded local no_action with zero GitHub writes.
    assert.equal(base.store.list('task').filter((t) => t.maintenanceOrigin).length, 1);
    assert.equal(base.store.list('task').filter((t) => t.issue === 52).length, 1);
    assert.equal(writes.length, 0, 'proactive no_action must not post unsolicited GitHub comments');

    // Simulating comment bumps (updated_at changes, title/body/labels unchanged):
    // - #52 already has an accepted Task so Rule B must NEVER assess or duplicate it.
    // - #51 was declined by Rule A, so Rule B (different scope) gets at most one assessment; once Rule B also
    //   declines, further comment bumps must trigger zero additional PM runs.
    outOfScope = { ...outOfScope, updated_at: '2026-01-02T00:00:00Z' };
    inScope = { ...inScope, updated_at: '2026-01-02T00:00:00Z' };
    await engine.maintenance.refresh(base.repo.id);
    await engine.maintenance.pump(false);
    assert.equal(pmCalls, 3);
    assert.equal(base.store.list('task').filter((t) => t.maintenanceOrigin).length, 1);
    assert.equal(writes.length, 0);

    // Another comment bump after all matching rules settled: zero new PM runs, zero tasks, zero writes.
    outOfScope = { ...outOfScope, updated_at: '2026-01-03T00:00:00Z' };
    inScope = { ...inScope, updated_at: '2026-01-03T00:00:00Z' };
    await engine.maintenance.refresh(base.repo.id);
    await engine.maintenance.pump(false);
    assert.equal(pmCalls, 3);
    assert.equal(base.store.list('task').filter((t) => t.maintenanceOrigin).length, 1);
    assert.equal(writes.length, 0);
  } finally {
    await engine.stop();
    base.store.close();
    await rm(base.root, { recursive: true, force: true });
  }
});

test('rule race during assessment rejects stale create_task; post-create downgrade/narrowing halts continuation and pending reply', async () => {
  const base = await devFixture('phantom-m3-revalidation-');
  base.store.control(base.task.id, 'cancel');
  const sourceIssue = remoteIssuePayload({ number: 60 });
  const writes: string[] = [];

  class FakeGH extends GitHub {
    override async gh(args: string[]): Promise<GhResult> {
      const method = args[args.indexOf('--method') + 1] ?? 'GET';
      const endpoint = args[1];
      if (method !== 'GET') writes.push(`${method} ${endpoint}`);
      if (endpoint.includes('/issues?'))
        return { stdout: JSON.stringify([sourceIssue]), stderr: '', code: 0 };
      if (endpoint === 'user')
        return { stdout: JSON.stringify({ id: 7, login: 'host', type: 'User' }), stderr: '', code: 0 };
      if (endpoint.includes('/comments')) return { stdout: '[]', stderr: '', code: 0 };
      return {
        stdout: JSON.stringify({
          id: sourceIssue.id,
          node_id: sourceIssue.node_id,
          number: 60,
          html_url: sourceIssue.html_url,
          body: sourceIssue.body,
          state: 'open',
        }),
        stderr: '',
        code: 0,
      };
    }
  }

  let downgradeDuringTurn = false;
  let ruleRef!: { ruleId: string };
  let engineRef!: Engine;

  class RaceModel extends Codex {
    options?: Parameters<Codex['thread']>[0];
    override async start() {}
    override async stop() {}
    override async thread(options: Parameters<Codex['thread']>[0]) {
      this.options = options;
      return 'pm-race';
    }
    override async turn() {
      if (downgradeDuringTurn) {
        // User downgrades rule to observe while assessment is in flight!
        engineRef.maintenance.save(
          base.repo.id,
          {
            expectedVersion: 1,
            name: 'Race rule',
            mode: 'observe',
            kind: 'issue',
            selector: 'ready-for-agent',
            minimumAgeMinutes: 0,
            scope: 'Docs only',
          },
          ruleRef.ruleId,
        );
      }
      await this.options!.toolHandler!('create_task', {
        repoId: base.repo.id,
        title: 'Task from auto rule',
        spec: 'Scoped fix',
        acceptance: ['Fixed'],
        dependencies: [],
        kind: 'backend',
        complexity: 'normal',
        priority: 0,
      });
      return 'Created task.';
    }
  }

  const engine = new Engine(
    base.store,
    new FakeGH(base.store),
    new Workspaces(join(base.root, 'ws'), base.store),
    base.root,
    () => new RaceModel(),
  );
  engineRef = engine;

  try {
    // Part 1: Rule downgraded while PM assessment is in flight -> stale create_task rejected!
    downgradeDuringTurn = true;
    ruleRef = engine.maintenance.save(base.repo.id, {
      expectedVersion: 0,
      name: 'Race rule',
      mode: 'auto',
      kind: 'issue',
      selector: 'ready-for-agent',
      minimumAgeMinutes: 0,
      scope: 'Docs only',
    });
    await engine.maintenance.refresh(base.repo.id);
    await engine.maintenance.pump(false);
    assert.equal(base.store.list('task').filter((t) => t.maintenanceOrigin).length, 0);
    assert.equal(engine.maintenance.page(base.repo.id).observations[0].execution, 'held_stale');

    // Part 2: Re-enable auto as v3 -> Task created -> narrow scope in v4 -> continuation & reply held!
    downgradeDuringTurn = false;
    engine.maintenance.save(
      base.repo.id,
      {
        expectedVersion: 2,
        name: 'Race rule',
        mode: 'auto',
        kind: 'issue',
        selector: 'ready-for-agent',
        minimumAgeMinutes: 0,
        scope: 'Docs only',
      },
      ruleRef.ruleId,
    );
    await engine.maintenance.refresh(base.repo.id);
    await engine.maintenance.pump(false);
    const task = base.store.list('task').find((t) => t.maintenanceOrigin)!;
    assert(task);
    assert.equal(task.maintenanceOrigin?.policyVersion, 3);

    // Narrow scope (v3 -> v4) after Task creation.
    engine.maintenance.save(
      base.repo.id,
      {
        expectedVersion: 3,
        name: 'Race rule',
        mode: 'auto',
        kind: 'issue',
        selector: 'ready-for-agent',
        minimumAgeMinutes: 0,
        scope: 'Only README typos',
      },
      ruleRef.ruleId,
    );
    const pausedTask = base.store.task(task.id);
    assert.equal(pausedTask.control, 'paused');
    assert.equal(pausedTask.pausedByUser, false);
    assert.equal(base.store.claimNext(), undefined);
    assert.throws(() => base.store.assertTaskExecutable(task.id), /允许范围已变化/);
    await assert.rejects(() => engine.github.publishPR(pausedTask), /允许范围已变化/);
    assert.equal(writes.length, 0);

    // Simulate a pending outcome reply while authorization is invalid: must NOT send!
    base.store.updateTask(task.id, {
      stage: 'done',
      control: 'active',
      completion: { source: 'host', head: 'abc', base: 'def', completedAt: OLD },
    });
    engine.maintenance.outcome(base.store.task(task.id), 'Delivered');
    const reply = base.store.list('maintenanceReply')[0];
    assert.equal(reply.state.status, 'queued');
    await engine.maintenance.sendReply(reply.id);
    assert.equal(base.store.get('maintenanceReply', reply.id)?.state.status, 'queued');
    assert.equal(writes.length, 0, 'pending reply must be held when rule scope changed');
  } finally {
    await engine.stop();
    base.store.close();
    await rm(base.root, { recursive: true, force: true });
  }
});

test('restart recovery revalidates downgraded rule and never silently lifts user pause or team pause', async () => {
  const root = await mkdtemp(join(tmpdir(), 'phantom-m3-restart-'));
  const file = join(root, 'state.sqlite');
  const sourceIssue1 = remoteIssuePayload({ number: 70 });
  const sourceIssue2 = remoteIssuePayload({ number: 71 });
  let modelCalls = 0;

  try {
    const { source } = await seedGitRepo(root, { 'index.cjs': 'module.exports = 1;\n' });
    const store1 = new Store(file);
    let project!: ReturnType<Store['createProject']>;
    let repo!: ReturnType<Store['createRepo']>;
    let ruleId = '';
    let userPausedTaskId = '';
    let interruptedTaskId = '';

    class StaticGH extends GitHub {
      override async gh(args: string[]): Promise<GhResult> {
        if (args[1].includes('/issues?'))
          return { stdout: JSON.stringify([sourceIssue1, sourceIssue2]), stderr: '', code: 0 };
        return { stdout: '[]', stderr: '', code: 0 };
      }
    }
    class CreateTaskModel extends Codex {
      options?: Parameters<Codex['thread']>[0];
      override async start() {}
      override async stop() {}
      override async thread(options: Parameters<Codex['thread']>[0]) {
        this.options = options;
        return 'pm';
      }
      override async turn(_t: string, prompt: string) {
        const number = prompt.includes('"number":70') ? 70 : 71;
        await this.options!.toolHandler!('create_task', {
          repoId: repo.id,
          title: `Task #${number}`,
          spec: 'Fix',
          acceptance: ['Fixed'],
          dependencies: [],
          kind: 'backend',
          complexity: 'normal',
          priority: 0,
        });
        return 'ok';
      }
    }

    const engine1 = new Engine(
      store1,
      new StaticGH(store1),
      new Workspaces(join(root, 'ws'), store1),
      root,
      () => new CreateTaskModel(),
    );
    try {
      project = store1.createProject('Restart', '');
      store1.saveProjectAgentSelection(project.id, { mode: 'override', agent: 'codex' });
      repo = store1.createRepo({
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
        name: 'Restart rule',
        mode: 'auto',
        kind: 'issue',
        selector: 'ready-for-agent',
        minimumAgeMinutes: 0,
        scope: 'Scoped maintenance',
      });
      ruleId = rule.ruleId;
      await engine1.maintenance.refresh(repo.id);
      await engine1.maintenance.pump(false);

      const tasks = store1.list('task').filter((t) => t.maintenanceOrigin);
      assert.equal(tasks.length, 2);
      const userPausedTask = tasks.find((t) => t.issue === 70)!;
      const interruptedTask = tasks.find((t) => t.issue === 71)!;
      userPausedTaskId = userPausedTask.id;
      interruptedTaskId = interruptedTask.id;

      // User pauses Task #70; Task #71 has an interrupted Dev run, and then rule is downgraded to observe.
      store1.control(userPausedTask.id, 'pause', { source: 'user', reason: 'task_pause' });
      store1.updateTask(interruptedTask.id, { stage: 'developing' });
      const oldDevRun = store1.run(
        'dev',
        project.id,
        interruptedTask.profile,
        store1.task(interruptedTask.id),
      );
      store1.finishRun(oldDevRun.id, 'interrupted');
      engine1.maintenance.save(
        repo.id,
        {
          expectedVersion: 1,
          name: 'Restart rule',
          mode: 'observe',
          kind: 'issue',
          selector: 'ready-for-agent',
          minimumAgeMinutes: 0,
          scope: 'Scoped maintenance',
        },
        ruleId,
      );
    } finally {
      await engine1.stop();
      store1.close();
    }

    // Restart with fresh Store + Engine.
    const store2 = new Store(file);
    const engine2 = new Engine(
      store2,
      new StaticGH(store2),
      new Workspaces(join(root, 'ws'), store2),
      root,
      () => {
        modelCalls++;
        throw new Error('Must not launch model runs for user-paused or downgraded Tasks');
      },
    );
    try {
      await engine2.start();
      assert.equal(store2.task(userPausedTaskId).control, 'paused');
      assert.equal(store2.task(userPausedTaskId).pausedByUser, true);
      assert.equal(store2.task(interruptedTaskId).control, 'paused');
      assert.equal(store2.task(interruptedTaskId).pausedByUser, false);
      assert.equal(store2.claimNext(), undefined);
      assert.equal(modelCalls, 0);
      assert.equal(
        store2.list('recovery').filter((r) => r.successorRunId).length,
        0,
        'downgraded rule must not create a successor Run on restart',
      );
      // Even if user restores rule to auto, user pause on #70 MUST stay paused!
      engine2.maintenance.save(
        repo.id,
        {
          expectedVersion: 2,
          name: 'Restart rule',
          mode: 'auto',
          kind: 'issue',
          selector: 'ready-for-agent',
          minimumAgeMinutes: 0,
          scope: 'Scoped maintenance',
        },
        ruleId,
      );
      assert.equal(store2.task(userPausedTaskId).control, 'paused');
      assert.equal(store2.task(userPausedTaskId).pausedByUser, true);

      // Team admission pause must also survive restart and hold new auto maintenance.
      await engine2.team(project.id, 'pause');
      assert.equal(store2.project(project.id).admissionPaused, true);
    } finally {
      await engine2.stop();
      store2.close();
    }

    // Second restart while team admission is paused.
    const store3 = new Store(file);
    const sourceIssue3 = remoteIssuePayload({ number: 72 });
    class ThirdGH extends GitHub {
      override async gh(args: string[]): Promise<GhResult> {
        if (args[1].includes('/issues?'))
          return {
            stdout: JSON.stringify([sourceIssue1, sourceIssue2, sourceIssue3]),
            stderr: '',
            code: 0,
          };
        return { stdout: '[]', stderr: '', code: 0 };
      }
    }
    const engine3 = new Engine(
      store3,
      new ThirdGH(store3),
      new Workspaces(join(root, 'ws'), store3),
      root,
      () => {
        modelCalls++;
        throw new Error('Must not launch model runs while team admission is paused');
      },
    );
    try {
      await engine3.start();
      assert.equal(store3.project(project.id).admissionPaused, true);
      assert.equal(store3.task(userPausedTaskId).pausedByUser, true);
      await engine3.maintenance.refresh(repo.id);
      await engine3.maintenance.pump(false);
      // Issue #72 must be held (observation_only with admissionPaused hold reason), never queued or executed.
      const obs72 = engine3.maintenance
        .page(repo.id)
        .observations.find((o) => o.candidate.issue === 72);
      assert.ok(obs72);
      assert.equal(obs72.execution, 'observation_only');
      assert.ok(obs72.holdReasons.includes('用户已暂停团队接收'));
      assert.equal(modelCalls, 0);

      // Resuming team admission must STILL preserve individual user pause on #70.
      await engine3.team(project.id, 'resume');
      assert.equal(store3.project(project.id).admissionPaused, false);
      assert.equal(store3.task(userPausedTaskId).control, 'paused');
      assert.equal(store3.task(userPausedTaskId).pausedByUser, true);
    } finally {
      await engine3.stop();
      store3.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('uncertain maintenance reply uses Operation ledger to prevent duplicate posts and reconciles cleanly', async () => {
  const base = await devFixture('phantom-m3-reply-reconcile-');
  base.store.control(base.task.id, 'cancel');
  const sourceIssue = remoteIssuePayload({ number: 80 });
  let loseNext = true;
  let absentOnRemote = true;
  let postAttempts = 0;
  const comments: {
    id: number;
    body: string;
    html_url: string;
    user: { id: number; login: string; type: string };
  }[] = [];

  class FlakyGH extends GitHub {
    override async gh(args: string[], input?: string): Promise<GhResult> {
      const endpoint = args[1];
      const method = args[args.indexOf('--method') + 1] ?? 'GET';
      const body: Record<string, unknown> = input ? JSON.parse(input) : {};
      if (endpoint === 'user')
        return { stdout: JSON.stringify({ id: 7, login: 'host', type: 'User' }), stderr: '', code: 0 };
      if (endpoint.includes('/issues?'))
        return { stdout: JSON.stringify([sourceIssue]), stderr: '', code: 0 };
      if (endpoint.includes('/issues/80/comments') && method === 'GET')
        return { stdout: JSON.stringify(comments), stderr: '', code: 0 };
      if (endpoint.endsWith('/issues/80/comments') && method === 'POST') {
        postAttempts++;
        const comment = {
          id: postAttempts,
          body: String(body.body),
          html_url: `${sourceIssue.html_url}#issuecomment-${postAttempts}`,
          user: { id: 7, login: 'host', type: 'User' },
        };
        if (!absentOnRemote) comments.push(comment);
        if (loseNext) throw new Error('Network reset after POST');
        return { stdout: JSON.stringify(comment), stderr: '', code: 0 };
      }
      return { stdout: '{}', stderr: '', code: 0 };
    }
  }
  class Model extends Codex {
    options?: Parameters<Codex['thread']>[0];
    override async start() {}
    override async stop() {}
    override async thread(options: Parameters<Codex['thread']>[0]) {
      this.options = options;
      return 'pm';
    }
    override async turn() {
      await this.options!.toolHandler!('create_task', {
        repoId: base.repo.id,
        title: 'Task #80',
        spec: 'Fix',
        acceptance: ['Fixed'],
        dependencies: [],
        kind: 'backend',
        complexity: 'normal',
        priority: 0,
      });
      return 'ok';
    }
  }
  const engine = new Engine(
    base.store,
    new FlakyGH(base.store),
    new Workspaces(join(base.root, 'ws'), base.store),
    base.root,
    () => new Model(),
  );
  try {
    engine.maintenance.save(base.repo.id, {
      expectedVersion: 0,
      name: 'Reply test',
      mode: 'auto',
      kind: 'issue',
      selector: 'ready-for-agent',
      minimumAgeMinutes: 0,
      scope: 'Scoped',
    });
    await engine.maintenance.refresh(base.repo.id);
    await engine.maintenance.pump(false);
    const obs = engine.maintenance.page(base.repo.id).observations[0];
    const task = base.store.list('task').find((t) => t.maintenanceOrigin)!;
    base.store.updateTask(task.id, {
      stage: 'done',
      completion: { source: 'host', head: 'h1', base: 'b1', completedAt: OLD },
    });
    engine.maintenance.outcome(base.store.task(task.id), 'Delivered fix for #80.');

    // First send loses HTTP response while remote did not persist comment -> uncertain!
    await engine.maintenance.pump(false);
    assert.equal(postAttempts, 1);
    assert.equal(engine.maintenance.detail(base.repo.id, obs.id).replies[0].state.status, 'uncertain');
    assert.equal(
      base.store.get('operation', `maintenance-reply:${engine.maintenance.detail(base.repo.id, obs.id).replies[0].id}`)?.status,
      'uncertain',
    );

    // Subsequent pump MUST NOT blindly double-POST!
    loseNext = false;
    absentOnRemote = false;
    await engine.maintenance.pump(false);
    assert.equal(postAttempts, 1, 'pump must never blindly resend an uncertain write');
    assert.equal(engine.maintenance.detail(base.repo.id, obs.id).replies[0].state.status, 'uncertain');

    // Explicit reconciliation verifies absence on remote and authorizes exactly one retry!
    const reconciled = await engine.maintenance.reconcileReply(base.repo.id, obs.id);
    assert.equal(postAttempts, 2);
    assert.equal(reconciled.replies[0].state.status, 'sent');
    assert.equal(comments.length, 1);
  } finally {
    await engine.stop();
    base.store.close();
    await rm(base.root, { recursive: true, force: true });
  }
});
