import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { devFixture, hang, until } from './dev-fixture.ts';
import { seedGitRepo } from './git-fixture.ts';
import { Codex } from '../src/server/codex.ts';
import { Engine } from '../src/server/engine.ts';
import { GitHub, type GhResult } from '../src/server/github.ts';
import { GitHubFollowUps } from '../src/server/github-follow-ups.ts';
import { Store } from '../src/server/store.ts';
import { Workspaces } from '../src/server/workspaces.ts';
import { hasImportedIssue, issueFree } from '../src/shared/task-history.ts';
import type { Task } from '../src/shared/types.ts';

const OLD = '2026-01-01T00:00:00Z';
const BROKEN_SHA = '1111111111111111111111111111111111111111';
const MERGE_COMMIT_SHA = '2222222222222222222222222222222222222222';
const NEWER_SHA = '3333333333333333333333333333333333333333';

function ciRunPayload(overrides: Partial<Record<string, unknown>> = {}) {
  const id = Number(overrides.id ?? 501);
  const workflowId = Number(overrides.workflow_id ?? 19);
  const repoSlug = String(overrides.repoSlug ?? 'fixture/source');
  return {
    id,
    run_attempt: 1,
    workflow_id: workflowId,
    name: 'Checks',
    html_url: `https://github.com/${repoSlug}/actions/runs/${id}`,
    head_sha: BROKEN_SHA,
    head_branch: 'main',
    event: 'push',
    head_repository: { full_name: repoSlug },
    status: 'completed',
    conclusion: 'failure',
    created_at: OLD,
    updated_at: OLD,
    actor: { id: 77, login: 'external-human', type: 'User' },
    pull_requests: [] as { number: number }[],
    ...overrides,
  };
}

function failedJobsPayload(runId = 501, repoSlug = 'fixture/source') {
  return {
    jobs: [
      {
        id: runId * 10 + 1,
        name: 'unit-tests',
        status: 'completed',
        conclusion: 'failure',
        html_url: `https://github.com/${repoSlug}/actions/runs/${runId}/job/${runId * 10 + 1}`,
      },
      {
        id: runId * 10 + 2,
        name: 'typecheck',
        status: 'completed',
        conclusion: 'success',
        html_url: `https://github.com/${repoSlug}/actions/runs/${runId}/job/${runId * 10 + 2}`,
      },
    ],
  };
}

test(
  'default-branch CI auto-repair completes tracking-Issue lifecycle, confirms reply, and suppresses post-merge self-loop',
  { timeout: 60_000 },
  async () => {
    const base = await devFixture('phantom-m3-ci-tracking-');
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
    let defaultBranchHead = BROKEN_SHA;
    let latestRun = ciRunPayload({ id: 501, updated_at: new Date().toISOString() });
    let merged = false;
    let trackingIssue: {
      id: number;
      node_id: string;
      number: number;
      html_url: string;
      title: string;
      body: string;
      state: 'open' | 'closed';
      state_reason?: string | null;
    } | undefined;
    let replyWrites = 0;
    const comments: {
      id: number;
      body: string;
      html_url: string;
      user: { id: number; login: string; type: string };
    }[] = [];
    const pmPrompts: string[] = [];
    const devPrompts: string[] = [];

    class CiLifecycleGitHub extends GitHub {
      override async gh(args: string[], input?: string): Promise<GhResult> {
        const endpoint = args[1];
        const method = args[args.indexOf('--method') + 1] ?? 'GET';
        const body: Record<string, unknown> = input ? JSON.parse(input) : {};
        if (endpoint === 'user')
          return {
            stdout: JSON.stringify({ id: 7, login: 'host-user', type: 'User' }),
            stderr: '',
            code: 0,
          };
        if (endpoint === 'repos/fixture/source')
          return { stdout: JSON.stringify({ default_branch: 'main' }), stderr: '', code: 0 };
        if (endpoint === 'repos/fixture/source/branches/main')
          return {
            stdout: JSON.stringify({ commit: { sha: defaultBranchHead } }),
            stderr: '',
            code: 0,
          };
        if (endpoint.startsWith('repos/fixture/source/actions/workflows?'))
          return { stdout: JSON.stringify({ workflows: [{ id: 19 }] }), stderr: '', code: 0 };
        if (endpoint.includes('/actions/workflows/19/runs?'))
          return {
            stdout: JSON.stringify({ total_count: 1, workflow_runs: [latestRun] }),
            stderr: '',
            code: 0,
          };
        if (endpoint.includes('/actions/runs/') && endpoint.includes('/jobs?'))
          return { stdout: JSON.stringify(failedJobsPayload(latestRun.id)), stderr: '', code: 0 };
        if (endpoint.includes('/commits/') && endpoint.includes('/pulls?'))
          return { stdout: '[]', stderr: '', code: 0 };
        if (endpoint.includes('/labels?'))
          return { stdout: JSON.stringify([[{ name: 'ready-for-agent' }]]), stderr: '', code: 0 };
        if (endpoint.includes('/milestones?'))
          return { stdout: JSON.stringify([[{ number: 1, title: 'x' }]]), stderr: '', code: 0 };
        if (endpoint.startsWith('repos/fixture/source/issues?'))
          return {
            stdout: JSON.stringify(trackingIssue ? [trackingIssue] : []),
            stderr: '',
            code: 0,
          };
        if (endpoint === 'repos/fixture/source/issues' && method === 'POST') {
          trackingIssue = {
            id: 7001,
            node_id: 'I_track_7001',
            number: 71,
            html_url: 'https://github.com/fixture/source/issues/71',
            title: String(body.title),
            body: String(body.body),
            state: 'open',
            state_reason: null,
          };
          return { stdout: JSON.stringify(trackingIssue), stderr: '', code: 0 };
        }
        if (endpoint === 'repos/fixture/source/issues/71' && method === 'GET')
          return { stdout: JSON.stringify(trackingIssue), stderr: '', code: 0 };
        if (endpoint === 'repos/fixture/source/issues/71' && method === 'PATCH') {
          trackingIssue = {
            ...trackingIssue!,
            body: String(body.body ?? trackingIssue!.body),
            state: 'closed',
            state_reason: String(body.state_reason ?? 'completed'),
          };
          return { stdout: JSON.stringify(trackingIssue), stderr: '', code: 0 };
        }
        if (endpoint.includes('/issues/71/comments') && method === 'GET')
          return { stdout: JSON.stringify(comments), stderr: '', code: 0 };
        if (endpoint === 'repos/fixture/source/issues/71/comments' && method === 'POST') {
          replyWrites++;
          const comment = {
            id: replyWrites,
            body: String(body.body),
            html_url: `https://github.com/fixture/source/issues/71#issuecomment-${replyWrites}`,
            user: { id: 7, login: 'host-user', type: 'User' },
          };
          comments.push(comment);
          return { stdout: JSON.stringify(comment), stderr: '', code: 0 };
        }
        throw new Error(`Unexpected gh call: ${method} ${endpoint}`);
      }
      override async setupProject() {}
      override async pull(task: Task) {
        return {
          number: 91,
          html_url: 'https://github.com/fixture/source/pull/91',
          state: merged ? 'closed' : 'open',
          merged,
          merge_commit_sha: merged ? MERGE_COMMIT_SHA : null,
          merged_at: merged ? OLD : null,
          mergeable: true,
          mergeable_state: 'clean',
          head: { sha: task.head!, ref: task.branch, repo: { full_name: 'fixture/source' } },
          base: { sha: task.base!, ref: 'main', repo: { full_name: 'fixture/source' } },
          body: 'Closes #71',
        };
      }
      override async publishPR(task: Task) {
        base.store.assertTaskExecutable(task.id);
        base.store.updateTask(task.id, {
          pr: 91,
          prUrl: 'https://github.com/fixture/source/pull/91',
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
            base.store.updateTask(task.id, {
              prState: 'merged',
              deliveryRevision: { head: task.head!, commit: MERGE_COMMIT_SHA },
            });
            return this.pull(task);
          },
        );
      }
      override async syncStatus() {}
    }

    let modelTurns = 0;
    class Model extends Codex {
      options?: Parameters<Codex['thread']>[0];
      override async start() {}
      override async stop() {}
      override async thread(options: Parameters<Codex['thread']>[0]) {
        this.options = options;
        return `ci-${options.writable ? 'dev' : 'pm-review'}`;
      }
      override async turn(_thread: string, prompt: string) {
        modelTurns++;
        const options = this.options!;
        if (options.writable) {
          devPrompts.push(prompt);
          await writeFile(join(options.cwd, 'index.cjs'), 'module.exports = 2;\n');
          return 'Fixed index.cjs so Checks passes.';
        }
        if (options.tools?.some((tool) => tool.name === 'submit_review')) {
          await options.toolHandler!('submit_review', {
            approved: true,
            verdict: 'pass',
            summary: 'Fix is minimal and scoped to the default-branch CI failure.',
            findings: [],
          });
          return 'Review passed.';
        }
        if (prompt.includes('Proactive maintenance candidate')) {
          pmPrompts.push(prompt);
          await options.toolHandler!('create_task', {
            repoId: base.repo.id,
            title: 'Fix default-branch Checks failure',
            spec: 'Update index.cjs to export 2 so default-branch Checks passes.',
            acceptance: ['index.cjs exports 2'],
            dependencies: [],
            kind: 'backend',
            complexity: 'normal',
            priority: 0,
          });
          return 'Created CI repair task.';
        }
        return 'Done.';
      }
    }

    const github = new CiLifecycleGitHub(base.store);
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
        name: 'Default-branch Checks repair',
        mode: 'auto',
        kind: 'ci',
        selector: 'Checks',
        minimumAgeMinutes: 30,
        scope: 'Repair failing unit tests in index.cjs only',
      });

      // Waiting for minimumAgeMinutes must consume ZERO model turns!
      await engine.maintenance.refresh(base.repo.id);
      await engine.maintenance.pump(false);
      assert.equal(modelTurns, 0, 'waiting for minimumAgeMinutes must spend zero model turns');
      assert.equal(engine.maintenance.page(base.repo.id).observations[0].wouldAccept, false);
      assert.equal(
        engine.maintenance.page(base.repo.id).observations[0].execution,
        'observation_only',
      );

      // Once minimumAgeMinutes is satisfied, concurrent refreshes coalesce into one repair Task.
      latestRun = ciRunPayload({ id: 501, updated_at: OLD });
      await Promise.all([
        engine.maintenance.refresh(base.repo.id),
        engine.maintenance.refresh(base.repo.id),
      ]);
      await engine.maintenance.pump(false);

      const page = engine.maintenance.page(base.repo.id);
      assert.deepEqual(page.automaticExecutionKinds, ['issue', 'ci']);
      const acceptedObs = page.observations.find((item) => item.execution === 'accepted')!;
      assert.ok(acceptedObs);
      assert.equal(acceptedObs.candidate.workflowId, 19);
      assert.equal(acceptedObs.candidate.head, BROKEN_SHA);
      assert.equal(acceptedObs.candidate.defaultBranchHeadSha, BROKEN_SHA);
      assert.equal(acceptedObs.candidate.failedJobs?.[0]?.name, 'unit-tests');

      const task = base.store.list('task').find((item) => item.maintenanceOrigin?.kind === 'ci')!;
      assert.ok(task);
      assert.equal(hasImportedIssue(task), false);
      assert.equal(issueFree(task), false);
      assert.equal(task.issueRegistration?.mode, 'issue');
      assert.equal(task.issueRegistration?.basis, 'default');
      assert.equal(task.maintenanceOrigin?.ci?.workflowId, 19);
      assert.equal(task.maintenanceOrigin?.ci?.runId, 501);
      assert.equal(task.maintenanceOrigin?.ci?.headSha, BROKEN_SHA);
      assert.equal(task.maintenanceOrigin?.ci?.failedJobs?.[0]?.name, 'unit-tests');
      assert.match(pmPrompts[0], /Repair failing unit tests in index\.cjs only/);

      await engine.start();
      for (let i = 0; i < 1500; i++) {
        await engine.tick();
        await engine.sync();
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
      assert.equal(finalTask.issue, 71);
      assert.ok(trackingIssue);
      assert.equal(trackingIssue.state, 'closed');
      assert.equal(trackingIssue.state_reason, 'completed');
      // Tracking Issue MUST include CI run URL, checked commit SHA, rule version, and repair scope!
      assert.match(trackingIssue.body, /https:\/\/github\.com\/fixture\/source\/actions\/runs\/501/);
      assert.match(trackingIssue.body, new RegExp(BROKEN_SHA));
      assert.match(trackingIssue.body, new RegExp(rule.id));
      assert.match(trackingIssue.body, /Repair failing unit tests in index\.cjs only/);
      assert.match(trackingIssue.body, /unit-tests \(failure\)/);
      assert.match(devPrompts[0], new RegExp(BROKEN_SHA));
      assert.equal(replyWrites, 1);
      assert.match(comments[0].body, /<!-- phantom-maintenance-reply:/);

      const detail = engine.maintenance.detail(base.repo.id, acceptedObs.id);
      assert.equal(detail.replies.length, 1);
      assert.equal(detail.replies[0].targetKind, 'issue');
      assert.equal(detail.replies[0].targetNumber, 71);
      assert.equal(detail.replies[0].state.status, 'sent');

      // Post-merge self-triggered CI failure on our OWN merge commit MUST be suppressed!
      defaultBranchHead = MERGE_COMMIT_SHA;
      latestRun = ciRunPayload({
        id: 502,
        head_sha: MERGE_COMMIT_SHA,
        actor: { id: 7, login: 'host-user', type: 'User' },
      });
      await engine.maintenance.refresh(base.repo.id);
      await engine.maintenance.pump(false);
      assert.equal(
        base.store.list('task').filter((item) => item.maintenanceOrigin?.kind === 'ci').length,
        1,
        'self-merged commit CI failure must never trigger a repair loop',
      );
      const selfObs = engine.maintenance
        .page(base.repo.id)
        .observations.find((item) => item.candidate.head === MERGE_COMMIT_SHA);
      assert.ok(selfObs);
      assert.equal(selfObs.wouldAccept, false);
      assert.equal(selfObs.execution, 'observation_only');
      assert.equal(replyWrites, 1);
    } finally {
      await engine.stop();
      base.store.close();
      await rm(base.root, { recursive: true, force: true });
    }
  },
);

test(
  'CI auto-repair supports PR #116 no-Issue mode with PR provenance, confirmed PR reply reconciliation, and local no_action',
  { timeout: 60_000 },
  async () => {
    const base = await devFixture('phantom-m3-ci-noissue-');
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
    const noIssueQuote =
      'For fixture/source, do not create Issues; deliver requested work through pull requests.';
    const currentTeam = base.store.currentTeamInstructions(base.project.id);
    base.store.saveTeamInstructions(
      base.project.id,
      {
        ...currentTeam.sections,
        repository: `${currentTeam.sections.repository}\n${noIssueQuote}`.trim(),
      },
      { source: 'user', baseVersion: currentTeam.version },
    );

    let latestRun = ciRunPayload({ id: 601, workflow_id: 21, name: 'Checks' });
    let outOfScopeRun = ciRunPayload({
      id: 602,
      workflow_id: 22,
      name: 'Release',
      head_sha: BROKEN_SHA,
    });
    let issueCreates = 0;
    let createdPrBody = '';
    let merged = false;
    let loseFirstReply = true;
    let replyPosts = 0;
    const prComments: {
      id: number;
      body: string;
      html_url: string;
      user: { id: number; login: string; type: string };
    }[] = [];

    class NoIssueCiGitHub extends GitHub {
      override async gh(args: string[], input?: string): Promise<GhResult> {
        const endpoint = args[1];
        const method = args[args.indexOf('--method') + 1] ?? 'GET';
        const body: Record<string, unknown> = input ? JSON.parse(input) : {};
        if (endpoint === 'user')
          return { stdout: JSON.stringify({ id: 7, login: 'host', type: 'User' }), stderr: '', code: 0 };
        if (endpoint === 'repos/fixture/source')
          return { stdout: JSON.stringify({ default_branch: 'main' }), stderr: '', code: 0 };
        if (endpoint === 'repos/fixture/source/branches/main')
          return { stdout: JSON.stringify({ commit: { sha: BROKEN_SHA } }), stderr: '', code: 0 };
        if (endpoint.startsWith('repos/fixture/source/actions/workflows?'))
          return {
            stdout: JSON.stringify({ workflows: [{ id: 21 }, { id: 22 }] }),
            stderr: '',
            code: 0,
          };
        if (endpoint.includes('/actions/workflows/21/runs?'))
          return {
            stdout: JSON.stringify({ total_count: 1, workflow_runs: [latestRun] }),
            stderr: '',
            code: 0,
          };
        if (endpoint.includes('/actions/workflows/22/runs?'))
          return {
            stdout: JSON.stringify({ total_count: 1, workflow_runs: [outOfScopeRun] }),
            stderr: '',
            code: 0,
          };
        if (endpoint.includes('/actions/runs/') && endpoint.includes('/jobs?')) {
          const runId = Number(endpoint.match(/runs\/(\d+)\//)![1]);
          return { stdout: JSON.stringify(failedJobsPayload(runId)), stderr: '', code: 0 };
        }
        if (endpoint.includes('/commits/') && endpoint.includes('/pulls?'))
          return { stdout: '[]', stderr: '', code: 0 };
        if (endpoint === 'repos/fixture/source/issues' && method === 'POST') {
          issueCreates++;
          throw new Error('Must not create a GitHub Issue in PR #116 no-Issue mode');
        }
        if (endpoint.startsWith('repos/fixture/source/pulls?'))
          return { stdout: '[]', stderr: '', code: 0 };
        if (endpoint === 'repos/fixture/source/pulls' && method === 'POST') {
          createdPrBody = String(body.body);
          return {
            stdout: JSON.stringify({
              number: 95,
              html_url: 'https://github.com/fixture/source/pull/95',
              state: 'open',
              merged: false,
              head: { sha: 'head', ref: String(body.head), repo: { full_name: 'fixture/source' } },
              base: { sha: 'base', ref: 'main', repo: { full_name: 'fixture/source' } },
              body: createdPrBody,
            }),
            stderr: '',
            code: 0,
          };
        }
        if (endpoint === 'repos/fixture/source/pulls/95' && method === 'GET') {
          const task = base.store.list('task').find((t) => t.pr === 95)!;
          return {
            stdout: JSON.stringify({
              number: 95,
              html_url: 'https://github.com/fixture/source/pull/95',
              state: merged ? 'closed' : 'open',
              merged,
              merge_commit_sha: merged ? MERGE_COMMIT_SHA : null,
              merged_at: merged ? OLD : null,
              mergeable: true,
              mergeable_state: 'clean',
              head: { sha: task.head!, ref: task.branch, repo: { full_name: 'fixture/source' } },
              base: { sha: task.base!, ref: 'main', repo: { full_name: 'fixture/source' } },
              body: createdPrBody,
            }),
            stderr: '',
            code: 0,
          };
        }
        if (endpoint.includes('/issues/95/comments') && method === 'GET')
          return { stdout: JSON.stringify(prComments), stderr: '', code: 0 };
        if (endpoint === 'repos/fixture/source/issues/95/comments' && method === 'POST') {
          replyPosts++;
          const comment = {
            id: 950 + replyPosts,
            body: String(body.body),
            html_url: `https://github.com/fixture/source/pull/95#issuecomment-${950 + replyPosts}`,
            user: { id: 7, login: 'host', type: 'User' },
          };
          if (loseFirstReply) {
            loseFirstReply = false;
            throw new Error('Network dropped before remote saved reply');
          }
          prComments.push(comment);
          return { stdout: JSON.stringify(comment), stderr: '', code: 0 };
        }
        throw new Error(`Unexpected gh call: ${method} ${endpoint}`);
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
            base.store.updateTask(task.id, {
              prState: 'merged',
              deliveryRevision: { head: task.head!, commit: MERGE_COMMIT_SHA },
            });
            return this.pull(task);
          },
        );
      }
      override async syncStatus() {}
    }

    let pmTurns = 0;
    class NoIssueModel extends Codex {
      options?: Parameters<Codex['thread']>[0];
      override async start() {}
      override async stop() {}
      override async thread(options: Parameters<Codex['thread']>[0]) {
        this.options = options;
        return `noissue-${options.writable ? 'dev' : 'pm-review'}`;
      }
      override async turn(_t: string, prompt: string) {
        const options = this.options!;
        if (options.writable) {
          await writeFile(join(options.cwd, 'index.cjs'), 'module.exports = 2;\n');
          return 'Fixed index.cjs.';
        }
        if (options.tools?.some((tool) => tool.name === 'submit_review')) {
          await options.toolHandler!('submit_review', {
            approved: true,
            verdict: 'pass',
            summary: 'Approved.',
            findings: [],
          });
          return 'Passed.';
        }
        pmTurns++;
        if (prompt.includes('"workflowName":"Release"')) {
          await options.toolHandler!('record_no_action', {
            reason: 'Release publishing failure is outside permitted test-repair scope.',
          });
          return 'Recorded no action.';
        }
        // Attempting basis:'source' on a CI candidate MUST fail (CI body is not local user authority).
        await assert.rejects(
          () =>
            options.toolHandler!('create_task', {
              repoId: base.repo.id,
              title: 'Invalid source basis',
              spec: 'Fix',
              acceptance: ['Fixed'],
              dependencies: [],
              kind: 'backend',
              complexity: 'normal',
              priority: 0,
              registrationDecision: {
                mode: 'none',
                basis: 'source',
                quote: 'Workflow: Checks',
              },
            }),
          /原文/,
        );
        await options.toolHandler!('create_task', {
          repoId: base.repo.id,
          title: 'Repair Checks without Issue',
          spec: 'Update index.cjs export to 2.',
          acceptance: ['index.cjs exports 2'],
          dependencies: [],
          kind: 'backend',
          complexity: 'normal',
          priority: 0,
          registrationDecision: {
            mode: 'none',
            basis: 'team',
            quote: noIssueQuote,
            section: 'repository',
          },
        });
        return 'Created no-Issue CI repair task.';
      }
    }

    const engine = new Engine(
      base.store,
      new NoIssueCiGitHub(base.store),
      new Workspaces(join(base.root, 'ws'), base.store),
      base.root,
      () => new NoIssueModel(),
    );

    try {
      const checksRule = engine.maintenance.save(base.repo.id, {
        expectedVersion: 0,
        name: 'No-issue Checks rule',
        mode: 'auto',
        kind: 'ci',
        selector: 'Checks',
        minimumAgeMinutes: 0,
        scope: 'Fix failing unit tests',
      });
      const releaseRule = engine.maintenance.save(base.repo.id, {
        expectedVersion: 0,
        name: 'Release rule',
        mode: 'auto',
        kind: 'ci',
        selector: 'Release',
        minimumAgeMinutes: 0,
        scope: 'Only fix unit test assertions',
      });

      await engine.maintenance.refresh(base.repo.id);
      await engine.maintenance.pump(false);

      const page = engine.maintenance.page(base.repo.id);
      const releaseObs = page.observations.find(
        (o) => o.candidate.title === 'Release' && o.ruleId === releaseRule.ruleId,
      )!;
      assert.equal(releaseObs.execution, 'no_action');
      assert.equal(engine.maintenance.detail(base.repo.id, releaseObs.id).replies.length, 0);

      // Re-run (run_attempt: 2) of the same no_action broken commit must NOT loop PM turns!
      const turnsAfterFirst = pmTurns;
      outOfScopeRun = ciRunPayload({
        id: 602,
        run_attempt: 2,
        workflow_id: 22,
        name: 'Release',
        head_sha: BROKEN_SHA,
      });
      await engine.maintenance.refresh(base.repo.id);
      await engine.maintenance.pump(false);
      assert.equal(pmTurns, turnsAfterFirst, 're-run of no_action broken commit must not loop');

      const checksObs = page.observations.find(
        (o) => o.candidate.title === 'Checks' && o.ruleId === checksRule.ruleId,
      )!;
      const task = base.store.list('task').find((t) => t.maintenanceOrigin?.kind === 'ci')!;
      assert.equal(issueFree(task), true);
      assert.equal(hasImportedIssue(task), false);
      assert.equal(task.issue, undefined);

      await engine.start();
      for (let i = 0; i < 1500; i++) {
        await engine.tick();
        await engine.maintenance.pump(false);
        const detail = engine.maintenance.detail(base.repo.id, checksObs.id);
        if (
          base.store.task(task.id).stage === 'done' &&
          detail.replies.some((r) => r.state.status === 'uncertain')
        )
          break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }

      assert.equal(issueCreates, 0);
      assert.equal(base.store.task(task.id).stage, 'done');
      assert.equal(base.store.task(task.id).pr, 95);
      // PR body MUST include requirements AND full CI maintenance provenance!
      assert.match(createdPrBody, /## Requirements/);
      assert.match(createdPrBody, /## CI maintenance provenance/);
      assert.match(createdPrBody, /https:\/\/github\.com\/fixture\/source\/actions\/runs\/601/);
      assert.match(createdPrBody, new RegExp(BROKEN_SHA));
      assert.match(createdPrBody, new RegExp(checksRule.id));
      assert.match(createdPrBody, /Fix failing unit tests/);

      // Uncertain PR reply must NOT blindly double-POST on subsequent pump, and must confirm on reconcileReply!
      assert.equal(replyPosts, 1);
      await engine.maintenance.pump(false);
      assert.equal(replyPosts, 1, 'pump must never blindly resend an uncertain PR reply');
      const reconciled = await engine.maintenance.reconcileReply(base.repo.id, checksObs.id);
      assert.equal(replyPosts, 2);
      assert.equal(reconciled.replies.length, 1);
      assert.equal(reconciled.replies[0].targetKind, 'pr');
      assert.equal(reconciled.replies[0].targetNumber, 95);
      assert.equal(reconciled.replies[0].state.status, 'sent');
      assert.equal(prComments.length, 1);
    } finally {
      await engine.stop();
      base.store.close();
      await rm(base.root, { recursive: true, force: true });
    }
  },
);

test(
  'stale HEAD, fork-PR spoofing, bound-PR M2 routing, self-merge suppression, active-workflow dedup, and pre-merge freshness work cleanly',
  { timeout: 60_000 },
  async () => {
    const base = await devFixture('phantom-m3-ci-guards-');
    base.store.control(base.task.id, 'cancel');
    base.store.patchRepo(base.repo.id, { followUpsEnabled: true });

    let defaultBranchHead = NEWER_SHA;
    let workflows = [{ id: 31 }, { id: 32 }, { id: 33 }, { id: 34 }, { id: 35 }];
    const runMap = new Map<number, ReturnType<typeof ciRunPayload>>([
      // 31: stale HEAD (BROKEN_SHA !== NEWER_SHA)
      [31, ciRunPayload({ id: 701, workflow_id: 31, name: 'StaleHead', head_sha: BROKEN_SHA })],
      // 32: pull_request event spoofing default branch name
      [32, ciRunPayload({ id: 702, workflow_id: 32, name: 'PrEvent', head_sha: NEWER_SHA, event: 'pull_request' })],
      // 33: pull_request_target event
      [33, ciRunPayload({ id: 703, workflow_id: 33, name: 'PrTargetEvent', head_sha: NEWER_SHA, event: 'pull_request_target' })],
      // 34: foreign fork head_repository with head_branch === 'main'
      [
        34,
        ciRunPayload({
          id: 704,
          workflow_id: 34,
          name: 'ForkSpoof',
          head_sha: NEWER_SHA,
          head_repository: { full_name: 'attacker/source' },
        }),
      ],
      // 35: bound PR CI failure (must stay on M2 GitHubFollowUps, zero competing M3 work)
      [
        35,
        ciRunPayload({
          id: 705,
          workflow_id: 35,
          name: 'BoundPrChecks',
          head_sha: NEWER_SHA,
          pull_requests: [{ number: 55 }],
        }),
      ],
    ]);

    const userMsg = base.store.addMessage(base.project.id, 'user', 'Existing PR work', 'implement');
    const boundPrTask = base.store.createTask({
      projectId: base.project.id,
      repoId: base.repo.id,
      sourceMessageId: userMsg.id,
      title: 'Bound PR Task',
      spec: 'Work on PR #55',
      acceptance: ['Pass'],
      dependencies: [],
      kind: 'backend',
      complexity: 'normal',
      priority: 0,
    });
    base.store.updateTask(boundPrTask.id, {
      stage: 'reviewing',
      pr: 55,
      head: NEWER_SHA,
      base: BROKEN_SHA,
    });

    // Seed an operation-only merge-pr record for self-merge suppression verification.
    const opMergedSha = '4444444444444444444444444444444444444444';
    base.store.put('operation', 'merge:orphan-task:prev-head', {
      id: 'merge:orphan-task:prev-head',
      kind: 'merge-pr',
      status: 'done',
      result: { merge_commit_sha: opMergedSha },
    });

    let mergeCalls = 0;
    let freshWorkflowGreen = false;

    class GuardGitHub extends GitHub {
      override async gh(args: string[]): Promise<GhResult> {
        const endpoint = args[1];
        if (endpoint === 'repos/fixture/source')
          return { stdout: JSON.stringify({ default_branch: 'main' }), stderr: '', code: 0 };
        if (endpoint === 'repos/fixture/source/branches/main')
          return { stdout: JSON.stringify({ commit: { sha: defaultBranchHead } }), stderr: '', code: 0 };
        if (endpoint.startsWith('repos/fixture/source/actions/workflows?'))
          return { stdout: JSON.stringify({ workflows }), stderr: '', code: 0 };
        if (endpoint.includes('/actions/workflows/')) {
          const wfId = Number(endpoint.match(/workflows\/(\d+)\//)![1]);
          const item =
            wfId === 36 && freshWorkflowGreen
              ? ciRunPayload({
                  id: 899,
                  workflow_id: 36,
                  name: 'ActiveChecks',
                  head_sha: defaultBranchHead,
                  conclusion: 'success',
                })
              : runMap.get(wfId);
          return {
            stdout: JSON.stringify({ total_count: item ? 1 : 0, workflow_runs: item ? [item] : [] }),
            stderr: '',
            code: 0,
          };
        }
        if (endpoint.includes('/jobs?'))
          return { stdout: JSON.stringify(failedJobsPayload(701)), stderr: '', code: 0 };
        if (endpoint.includes('/commits/') && endpoint.includes('/pulls?'))
          return { stdout: '[]', stderr: '', code: 0 };
        if (endpoint.includes('/check-runs'))
          return {
            stdout: JSON.stringify({
              total_count: 1,
              check_runs: [
                {
                  id: 9901,
                  name: 'BoundPrChecks',
                  status: 'completed',
                  conclusion: 'failure',
                  html_url: 'https://github.com/fixture/source/runs/9901',
                  completed_at: OLD,
                  output: { title: 'Failed', summary: 'Assertion failed' },
                },
              ],
            }),
            stderr: '',
            code: 0,
          };
        if (endpoint.includes('/statuses?')) return { stdout: JSON.stringify([[]]), stderr: '', code: 0 };
        if (endpoint.includes('/comments') || endpoint.includes('/reviews'))
          return { stdout: JSON.stringify([[]]), stderr: '', code: 0 };
        return { stdout: '{}', stderr: '', code: 0 };
      }
      override async pull(task: Task) {
        return {
          number: task.pr ?? 99,
          html_url: `https://github.com/fixture/source/pull/${task.pr ?? 99}`,
          state: 'open',
          merged: false,
          mergeable: true,
          mergeable_state: 'clean',
          head: { sha: task.head!, ref: task.branch, repo: { full_name: 'fixture/source' } },
          base: { sha: task.base!, ref: 'main', repo: { full_name: 'fixture/source' } },
          body: '',
        };
      }
      override async checks() {
        return { ready: true };
      }
      override async merge(): Promise<never> {
        mergeCalls++;
        throw new Error('Must NOT merge when default-branch workflow already turned green');
      }
      override async feedback() {
        return [];
      }
    }

    let pmTurns = 0;
    class GuardModel extends Codex {
      options?: Parameters<Codex['thread']>[0];
      override async start() {}
      override async stop() {}
      override async thread(options: Parameters<Codex['thread']>[0]) {
        this.options = options;
        return 'pm-guard';
      }
      override async turn() {
        pmTurns++;
        await this.options!.toolHandler!('create_task', {
          repoId: base.repo.id,
          title: 'Active CI repair',
          spec: 'Repair ActiveChecks',
          acceptance: ['ActiveChecks passes'],
          dependencies: [],
          kind: 'backend',
          complexity: 'normal',
          priority: 0,
        });
        return 'Created.';
      }
    }

    const gh = new GuardGitHub(base.store);
    const engine = new Engine(
      base.store,
      gh,
      new Workspaces(join(base.root, 'ws'), base.store),
      base.root,
      () => new GuardModel(),
    );

    try {
      for (const name of ['StaleHead', 'PrEvent', 'PrTargetEvent', 'ForkSpoof', 'BoundPrChecks']) {
        engine.maintenance.save(base.repo.id, {
          expectedVersion: 0,
          name: `Rule ${name}`,
          mode: 'auto',
          kind: 'ci',
          selector: name,
          minimumAgeMinutes: 0,
          scope: 'Scoped CI repair',
        });
      }

      await engine.maintenance.refresh(base.repo.id);
      await engine.maintenance.pump(false);

      const observations = engine.maintenance.page(base.repo.id).observations;
      // Fork PR & pull_request / pull_request_target events must produce ZERO observations!
      assert.equal(observations.filter((o) => o.candidate.title === 'PrEvent').length, 0);
      assert.equal(observations.filter((o) => o.candidate.title === 'PrTargetEvent').length, 0);
      assert.equal(observations.filter((o) => o.candidate.title === 'ForkSpoof').length, 0);

      // Stale HEAD must fail freshness judgment (`默认分支已推进到新提交`) with zero model turns!
      const staleObs = observations.find((o) => o.candidate.title === 'StaleHead')!;
      assert.ok(staleObs);
      assert.equal(staleObs.wouldAccept, false);
      assert.equal(staleObs.execution, 'observation_only');
      assert.ok(staleObs.holdReasons.includes('默认分支已推进到新提交'));

      // Bound PR CI must stay excluded from M3 AND route to M2 GitHubFollowUps!
      const boundObs = observations.find((o) => o.candidate.title === 'BoundPrChecks')!;
      assert.ok(boundObs);
      assert.equal(boundObs.wouldAccept, false);
      assert.equal(boundObs.execution, 'observation_only');
      assert.ok(boundObs.taskIds.includes(boundPrTask.id));
      await new GitHubFollowUps(base.store, gh).collect(base.store.task(boundPrTask.id));
      assert.equal(
        base.store
          .list('followUp')
          .filter((f) => f.taskId === boundPrTask.id && f.kind === 'check').length,
        1,
        'bound-PR CI must continue routing exclusively to M2 GitHubFollowUps',
      );
      assert.equal(pmTurns, 0);

      // Operation-based merge_commit_sha suppression (actor.type === 'User').
      defaultBranchHead = opMergedSha;
      workflows = [{ id: 36 }];
      runMap.set(
        36,
        ciRunPayload({ id: 800, workflow_id: 36, name: 'ActiveChecks', head_sha: opMergedSha }),
      );
      engine.maintenance.save(base.repo.id, {
        expectedVersion: 0,
        name: 'Rule ActiveChecks',
        mode: 'auto',
        kind: 'ci',
        selector: 'ActiveChecks',
        minimumAgeMinutes: 0,
        scope: 'Repair ActiveChecks',
      });
      await engine.maintenance.refresh(base.repo.id);
      await engine.maintenance.pump(false);
      assert.equal(pmTurns, 0, 'merge-pr operation merge_commit_sha must suppress self CI loop');

      // Now a real human failing commit arrives -> creates ONE CI repair Task.
      const failSha1 = '5555555555555555555555555555555555555555';
      const failSha2 = '6666666666666666666666666666666666666666';
      defaultBranchHead = failSha1;
      runMap.set(
        36,
        ciRunPayload({ id: 801, workflow_id: 36, name: 'ActiveChecks', head_sha: failSha1 }),
      );
      await engine.maintenance.refresh(base.repo.id);
      await engine.maintenance.pump(false);
      assert.equal(pmTurns, 1);
      const ciTask = base.store.list('task').find((t) => t.maintenanceOrigin?.kind === 'ci')!;
      assert.ok(ciTask);

      // Repeated poll, run_attempt: 2 re-run, AND a second failing commit on the same workflow
      // must link to the active CI repair Task instead of spawning competing Tasks!
      runMap.set(
        36,
        ciRunPayload({
          id: 801,
          run_attempt: 2,
          workflow_id: 36,
          name: 'ActiveChecks',
          head_sha: failSha1,
        }),
      );
      await engine.maintenance.refresh(base.repo.id);
      defaultBranchHead = failSha2;
      runMap.set(
        36,
        ciRunPayload({ id: 802, workflow_id: 36, name: 'ActiveChecks', head_sha: failSha2 }),
      );
      await engine.maintenance.refresh(base.repo.id);
      await engine.maintenance.pump(false);
      assert.equal(pmTurns, 1);
      assert.equal(
        base.store.list('task').filter((t) => t.maintenanceOrigin?.kind === 'ci').length,
        1,
      );
      const secondCommitObs = engine.maintenance
        .page(base.repo.id)
        .observations.find((o) => o.candidate.head === failSha2)!;
      assert.ok(secondCommitObs);
      assert.equal(secondCommitObs.wouldAccept, false);
      assert.ok(secondCommitObs.taskIds.includes(ciTask.id));

      // Pre-merge live freshness check: advance Task to stage:'merging' with passing tests & review,
      // then turn GitHub's default-branch workflow green BEFORE finalize() merges!
      const fixHead = '7777777777777777777777777777777777777777';
      base.store.updateTask(ciTask.id, {
        stage: 'merging',
        pr: 99,
        prUrl: 'https://github.com/fixture/source/pull/99',
        head: fixHead,
        base: failSha1,
        tests: [{ command: 'npm test', exitCode: 0, output: 'ok', at: OLD, head: fixHead }],
        reviews: [
          {
            axis: 'primary',
            approved: true,
            verdict: 'pass',
            summary: 'ok',
            findings: [],
            head: fixHead,
            base: failSha1,
          },
        ],
      });
      freshWorkflowGreen = true;
      await engine.start();
      await engine.tick();
      await until(
        () => base.store.task(ciTask.id).control === 'paused',
        'pre-merge freshness check cleanly pauses superseded CI repair',
      );
      const heldTask = base.store.task(ciTask.id);
      assert.equal(mergeCalls, 0, 'finalize must not merge once default-branch workflow is green');
      assert.equal(heldTask.control, 'paused');
      assert.equal(heldTask.pausedByUser, false);
      assert.equal(heldTask.blockedDescriptor?.code, 'maintenance_ci_superseded');
      assert.equal(heldTask.pr, 99, 'historical PR/evidence must be preserved');
      assert.equal(
        base.store.list('incident').filter((i) => i.taskId === ciTask.id).length,
        0,
        'freshness hold must not create a spurious Incident',
      );
    } finally {
      await engine.stop();
      base.store.close();
      await rm(base.root, { recursive: true, force: true });
    }
  },
);

test(
  'CI rule race, downgrade/narrowing, pause/restart recovery, and observe/off/explicit modes preserve safety invariants',
  { timeout: 60_000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'phantom-m3-ci-reval-'));
    const file = join(root, 'state.sqlite');
    let workflowGreen = false;
    let modelCalls = 0;

    try {
      const { source } = await seedGitRepo(root, { 'index.cjs': 'module.exports = 1;\n' });
      const store1 = new Store(file);
      let projectId = '';
      let repoId = '';
      let ruleId = '';
      let userPausedTaskId = '';
      let downgradedTaskId = '';
      let raceRuleId = '';
      let engine1Ref!: Engine;
      let downgradeDuringTurn = false;

      class RevalGH extends GitHub {
        override async gh(args: string[]): Promise<GhResult> {
          const endpoint = args[1];
          const method = args[args.indexOf('--method') + 1] ?? 'GET';
          if (method !== 'GET') throw new Error(`Unexpected write: ${method} ${endpoint}`);
          if (endpoint === 'repos/fixture/source')
            return { stdout: JSON.stringify({ default_branch: 'main' }), stderr: '', code: 0 };
          if (endpoint === 'repos/fixture/source/branches/main')
            return { stdout: JSON.stringify({ commit: { sha: BROKEN_SHA } }), stderr: '', code: 0 };
          if (endpoint.startsWith('repos/fixture/source/actions/workflows?'))
            return {
              stdout: JSON.stringify({ workflows: [{ id: 41 }, { id: 42 }, { id: 43 }] }),
              stderr: '',
              code: 0,
            };
          if (endpoint.includes('/actions/workflows/41/runs?'))
            return {
              stdout: JSON.stringify({
                total_count: 1,
                workflow_runs: [
                  ciRunPayload({
                    id: 901,
                    workflow_id: 41,
                    name: 'RaceWf',
                    head_sha: BROKEN_SHA,
                  }),
                ],
              }),
              stderr: '',
              code: 0,
            };
          if (endpoint.includes('/actions/workflows/42/runs?'))
            return {
              stdout: JSON.stringify({
                total_count: 1,
                workflow_runs: [
                  ciRunPayload({
                    id: 902,
                    workflow_id: 42,
                    name: 'UserPausedWf',
                    head_sha: BROKEN_SHA,
                    conclusion: workflowGreen ? 'success' : 'failure',
                  }),
                ],
              }),
              stderr: '',
              code: 0,
            };
          if (endpoint.includes('/actions/workflows/43/runs?'))
            return {
              stdout: JSON.stringify({
                total_count: 1,
                workflow_runs: [
                  ciRunPayload({
                    id: 903,
                    workflow_id: 43,
                    name: 'DowngradeWf',
                    head_sha: BROKEN_SHA,
                  }),
                ],
              }),
              stderr: '',
              code: 0,
            };
          if (endpoint.includes('/jobs?'))
            return { stdout: JSON.stringify(failedJobsPayload(901)), stderr: '', code: 0 };
          if (endpoint.includes('/pulls?')) return { stdout: '[]', stderr: '', code: 0 };
          return { stdout: '[]', stderr: '', code: 0 };
        }
      }

      class RevalModel extends Codex {
        options?: Parameters<Codex['thread']>[0];
        override async start() {}
        override async stop() {}
        override async thread(options: Parameters<Codex['thread']>[0]) {
          this.options = options;
          return 'pm-ci-reval';
        }
        override async turn(_t: string, prompt: string) {
          if (downgradeDuringTurn && prompt.includes('"workflowName":"RaceWf"')) {
            engine1Ref.maintenance.save(
              repoId,
              {
                expectedVersion: 1,
                name: 'Race CI rule',
                mode: 'observe',
                kind: 'ci',
                selector: 'RaceWf',
                minimumAgeMinutes: 0,
                scope: 'Scoped',
              },
              raceRuleId,
            );
          }
          const title = prompt.includes('"workflowName":"UserPausedWf"')
            ? 'CI Task UserPaused'
            : prompt.includes('"workflowName":"DowngradeWf"')
              ? 'CI Task Downgrade'
              : 'CI Task Race';
          await this.options!.toolHandler!('create_task', {
            repoId,
            title,
            spec: 'Fix CI',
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
        new RevalGH(store1),
        new Workspaces(join(root, 'ws'), store1),
        root,
        () => new RevalModel(),
      );
      engine1Ref = engine1;
      try {
        const project = store1.createProject('CiReval', '');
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
        repoId = repo.id;
        store1.patchRepo(repo.id, { enabled: true });

        // 1. Assessment race: downgrading CI rule mid-assessment rejects create_task -> held_stale.
        downgradeDuringTurn = true;
        const raceRule = engine1.maintenance.save(repo.id, {
          expectedVersion: 0,
          name: 'Race CI rule',
          mode: 'auto',
          kind: 'ci',
          selector: 'RaceWf',
          minimumAgeMinutes: 0,
          scope: 'Scoped',
        });
        raceRuleId = raceRule.ruleId;
        await engine1.maintenance.refresh(repo.id);
        await engine1.maintenance.pump(false);
        assert.equal(store1.list('task').length, 0);
        assert.equal(
          engine1.maintenance.page(repo.id).observations.find((o) => o.candidate.title === 'RaceWf')
            ?.execution,
          'held_stale',
        );

        // 2. Create two CI tasks: one user-paused (then workflow turns green), one downgraded to off with interrupted run.
        downgradeDuringTurn = false;
        const userPausedRule = engine1.maintenance.save(repo.id, {
          expectedVersion: 0,
          name: 'UserPaused CI rule',
          mode: 'auto',
          kind: 'ci',
          selector: 'UserPausedWf',
          minimumAgeMinutes: 0,
          scope: 'Scoped',
        });
        const downgradeRule = engine1.maintenance.save(repo.id, {
          expectedVersion: 0,
          name: 'Downgrade CI rule',
          mode: 'auto',
          kind: 'ci',
          selector: 'DowngradeWf',
          minimumAgeMinutes: 0,
          scope: 'Scoped',
        });
        ruleId = downgradeRule.ruleId;
        await engine1.maintenance.refresh(repo.id);
        await engine1.maintenance.pump(false);

        const userPausedTask = store1
          .list('task')
          .find((t) => t.title === 'CI Task UserPaused')!;
        const downgradedTask = store1
          .list('task')
          .find((t) => t.title === 'CI Task Downgrade')!;
        userPausedTaskId = userPausedTask.id;
        downgradedTaskId = downgradedTask.id;

        store1.control(userPausedTask.id, 'pause', { source: 'user', reason: 'task_pause' });
        // Even if the workflow turns green on default branch, pausedByUser:true MUST stay intact!
        workflowGreen = true;
        await engine1.maintenance.refresh(repo.id);
        assert.equal(store1.task(userPausedTask.id).control, 'paused');
        assert.equal(store1.task(userPausedTask.id).pausedByUser, true);
        // Also verify scope narrowing holds continuation while preserving user pause.
        engine1.maintenance.save(
          repo.id,
          {
            expectedVersion: 1,
            name: 'UserPaused CI rule',
            mode: 'auto',
            kind: 'ci',
            selector: 'UserPausedWf',
            minimumAgeMinutes: 0,
            scope: 'Narrower scope',
          },
          userPausedRule.ruleId,
        );
        assert.equal(store1.task(userPausedTask.id).pausedByUser, true);

        // Downgraded task has an interrupted Dev run, then rule is downgraded to off.
        store1.updateTask(downgradedTask.id, { stage: 'developing' });
        const devRun = store1.run('dev', project.id, downgradedTask.profile, store1.task(downgradedTask.id));
        store1.finishRun(devRun.id, 'interrupted');
        engine1.maintenance.save(
          repo.id,
          {
            expectedVersion: 1,
            name: 'Downgrade CI rule',
            mode: 'off',
            kind: 'ci',
            selector: 'DowngradeWf',
            minimumAgeMinutes: 0,
            scope: 'Scoped',
          },
          ruleId,
        );

        // Explicit Web implement request still works even when maintenance rules are off/observe/auto!
        const explicitMsg = store1.addMessage(project.id, 'user', 'Explicit Web fix', 'implement');
        const explicitTask = store1.createTask({
          projectId: project.id,
          repoId: repo.id,
          sourceMessageId: explicitMsg.id,
          title: 'Explicit Web Task',
          spec: 'Explicit user task',
          acceptance: ['Done'],
          dependencies: [],
          kind: 'backend',
          complexity: 'normal',
          priority: 0,
        });
        assert.ok(explicitTask);
        // Cancel explicit task before restart so only CI tasks are under restart recovery check.
        store1.control(explicitTask.id, 'cancel');
      } finally {
        await engine1.stop();
        store1.close();
      }

      // Restart with fresh Store + Engine.
      const store2 = new Store(file);
      const engine2 = new Engine(
        store2,
        new RevalGH(store2),
        new Workspaces(join(root, 'ws'), store2),
        root,
        () => {
          modelCalls++;
          throw new Error('Must not launch model runs for paused or downgraded CI tasks');
        },
      );
      try {
        await engine2.start();
        assert.equal(store2.task(userPausedTaskId).control, 'paused');
        assert.equal(store2.task(userPausedTaskId).pausedByUser, true);
        assert.equal(store2.task(downgradedTaskId).control, 'paused');
        assert.equal(store2.task(downgradedTaskId).pausedByUser, false);
        assert.equal(store2.claimNext(), undefined);
        assert.equal(modelCalls, 0);
        assert.equal(
          store2.list('recovery').filter((r) => r.successorRunId).length,
          0,
          'downgraded CI rule must not spawn a successor Run on restart',
        );

        // Team pause & resume must preserve individual user pause on CI Task.
        await engine2.team(projectId, 'pause');
        assert.equal(store2.project(projectId).admissionPaused, true);
        await engine2.team(projectId, 'resume');
        assert.equal(store2.project(projectId).admissionPaused, false);
        assert.equal(store2.task(userPausedTaskId).control, 'paused');
        assert.equal(store2.task(userPausedTaskId).pausedByUser, true);
      } finally {
        await engine2.stop();
        store2.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  'host-held obsolete or downgraded CI tasks never deadlock subsequent failing commits while preserving user pauses',
  { timeout: 60_000 },
  async () => {
    const base = await devFixture('phantom-m3-ci-no-deadlock-');
    base.store.control(base.task.id, 'cancel');
    const shaA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const shaB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const shaC = 'cccccccccccccccccccccccccccccccccccccccc';
    const shaD = 'dddddddddddddddddddddddddddddddddddddddd';
    const shaE = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
    let defaultBranchHead = shaA;
    let workflowRuns: ReturnType<typeof ciRunPayload>[] = [
      ciRunPayload({ id: 1001, workflow_id: 51, name: 'Checks', head_sha: shaA }),
    ];

    class SequenceGH extends GitHub {
      override async gh(args: string[]): Promise<GhResult> {
        const endpoint = args[1];
        if (endpoint === 'repos/fixture/source')
          return { stdout: JSON.stringify({ default_branch: 'main' }), stderr: '', code: 0 };
        if (endpoint === 'repos/fixture/source/branches/main')
          return { stdout: JSON.stringify({ commit: { sha: defaultBranchHead } }), stderr: '', code: 0 };
        if (endpoint.startsWith('repos/fixture/source/actions/workflows?'))
          return { stdout: JSON.stringify({ workflows: [{ id: 51 }] }), stderr: '', code: 0 };
        if (endpoint.includes('/actions/workflows/51/runs?')) {
          assert.match(endpoint, /per_page=20/);
          return {
            stdout: JSON.stringify({ total_count: workflowRuns.length, workflow_runs: workflowRuns }),
            stderr: '',
            code: 0,
          };
        }
        if (endpoint.includes('/jobs?'))
          return { stdout: JSON.stringify(failedJobsPayload(1001)), stderr: '', code: 0 };
        if (endpoint.includes('/pulls?')) return { stdout: '[]', stderr: '', code: 0 };
        return { stdout: '{}', stderr: '', code: 0 };
      }
    }

    let createdCount = 0;
    class CreatePerCommitModel extends Codex {
      options?: Parameters<Codex['thread']>[0];
      override async start() {}
      override async stop() {}
      override async thread(options: Parameters<Codex['thread']>[0]) {
        this.options = options;
        return 'pm-seq';
      }
      override async turn(_t: string, prompt: string) {
        const shaMatch = prompt.match(/"headSha":"([a-f0-9]+)"/);
        const short = shaMatch?.[1]?.slice(0, 7) ?? String(++createdCount);
        await this.options!.toolHandler!('create_task', {
          repoId: base.repo.id,
          title: `CI repair ${short}`,
          spec: `Fix failure at ${short}`,
          acceptance: ['Checks pass'],
          dependencies: [],
          kind: 'backend',
          complexity: 'normal',
          priority: 0,
        });
        return 'Created.';
      }
    }

    const engine = new Engine(
      base.store,
      new SequenceGH(base.store),
      new Workspaces(join(base.root, 'ws'), base.store),
      base.root,
      () => new CreatePerCommitModel(),
    );

    try {
      const rule = engine.maintenance.save(base.repo.id, {
        expectedVersion: 0,
        name: 'No-deadlock CI rule',
        mode: 'auto',
        kind: 'ci',
        selector: 'Checks',
        minimumAgeMinutes: 0,
        scope: 'Fix failing Checks',
      });

      // 1. Commit A breaks Checks -> ciTask1 created.
      await engine.maintenance.refresh(base.repo.id);
      await engine.maintenance.pump(false);
      const taskA = base.store.list('task').find((t) => t.maintenanceOrigin?.ci?.headSha === shaA)!;
      assert.ok(taskA);

      // 2. Commit B fixes Checks (green) -> host pauses taskA with maintenance_ci_superseded.
      defaultBranchHead = shaB;
      workflowRuns = [
        ciRunPayload({
          id: 1002,
          workflow_id: 51,
          name: 'Checks',
          head_sha: shaB,
          conclusion: 'success',
        }),
      ];
      await engine.maintenance.refresh(base.repo.id);
      assert.equal(base.store.task(taskA.id).control, 'paused');
      assert.equal(base.store.task(taskA.id).pausedByUser, false);
      assert.equal(base.store.task(taskA.id).blockedDescriptor?.code, 'maintenance_ci_superseded');

      // 3. Commit C breaks Checks again -> MUST NOT deadlock on superseded taskA!
      defaultBranchHead = shaC;
      workflowRuns = [ciRunPayload({ id: 1003, workflow_id: 51, name: 'Checks', head_sha: shaC })];
      await engine.maintenance.refresh(base.repo.id);
      await engine.maintenance.pump(false);
      const taskC = base.store.list('task').find((t) => t.maintenanceOrigin?.ci?.headSha === shaC)!;
      assert.ok(taskC, 'new failing commit after superseded task must create a new CI repair');

      // Exact-commit dedup for commit A remains unconditional even while taskA is host-paused.
      defaultBranchHead = shaA;
      workflowRuns = [ciRunPayload({ id: 1004, workflow_id: 51, name: 'Checks', head_sha: shaA })];
      await engine.maintenance.refresh(base.repo.id);
      await engine.maintenance.pump(false);
      assert.equal(
        base.store.list('task').filter((t) => t.maintenanceOrigin?.ci?.headSha === shaA).length,
        1,
        'exact-commit dedup must stay unconditional',
      );

      // 4. Rule downgraded auto -> off (host-pausing taskC), then re-enabled auto -> commit D MUST NOT deadlock!
      engine.maintenance.save(
        base.repo.id,
        {
          expectedVersion: 1,
          name: 'No-deadlock CI rule',
          mode: 'off',
          kind: 'ci',
          selector: 'Checks',
          minimumAgeMinutes: 0,
          scope: 'Fix failing Checks',
        },
        rule.ruleId,
      );
      assert.equal(base.store.task(taskC.id).control, 'paused');
      assert.equal(base.store.task(taskC.id).blockedDescriptor?.code, 'maintenance_rule_downgraded');

      engine.maintenance.save(
        base.repo.id,
        {
          expectedVersion: 2,
          name: 'No-deadlock CI rule',
          mode: 'auto',
          kind: 'ci',
          selector: 'Checks',
          minimumAgeMinutes: 0,
          scope: 'Fix failing Checks',
        },
        rule.ruleId,
      );
      defaultBranchHead = shaD;
      workflowRuns = [ciRunPayload({ id: 1005, workflow_id: 51, name: 'Checks', head_sha: shaD })];
      await engine.maintenance.refresh(base.repo.id);
      await engine.maintenance.pump(false);
      const taskD = base.store.list('task').find((t) => t.maintenanceOrigin?.ci?.headSha === shaD)!;
      assert.ok(taskD, 're-enabled rule must not stay deadlocked on old downgraded task');

      // 5. User explicitly pauses taskD (pausedByUser: true) -> commit E MUST respect user pause guard!
      base.store.control(taskD.id, 'pause', { source: 'user', reason: 'task_pause' });
      defaultBranchHead = shaE;
      workflowRuns = [ciRunPayload({ id: 1006, workflow_id: 51, name: 'Checks', head_sha: shaE })];
      await engine.maintenance.refresh(base.repo.id);
      await engine.maintenance.pump(false);
      assert.equal(
        base.store.list('task').find((t) => t.maintenanceOrigin?.ci?.headSha === shaE),
        undefined,
        'user-paused CI repair must keep guarding the workflow',
      );
      const obsE = engine.maintenance
        .page(base.repo.id)
        .observations.find((o) => o.candidate.head === shaE)!;
      assert.equal(obsE.wouldAccept, false);
      assert.ok(obsE.taskIds.includes(taskD.id));
    } finally {
      await engine.stop();
      base.store.close();
      await rm(base.root, { recursive: true, force: true });
    }
  },
);

test(
  'fork PR runs cannot blind default-branch discovery or freshness; pre-merge holds in_progress/cancelled re-runs; dev preserves maintenance descriptors',
  { timeout: 60_000 },
  async () => {
    const base = await devFixture('phantom-m3-ci-fork-freshness-');
    base.store.control(base.task.id, 'cancel');
    const forkPrRun = ciRunPayload({
      id: 2099,
      workflow_id: 61,
      name: 'Checks',
      head_sha: NEWER_SHA,
      head_branch: 'main',
      event: 'pull_request',
      head_repository: { full_name: 'external-fork/source' },
    });
    const genuineFailRun = ciRunPayload({
      id: 2001,
      workflow_id: 61,
      name: 'Checks',
      head_sha: BROKEN_SHA,
      head_branch: 'main',
      event: 'push',
    });
    let workflowRuns: ReturnType<typeof ciRunPayload>[] = [forkPrRun, genuineFailRun];

    class ForkPageGH extends GitHub {
      override async gh(args: string[]): Promise<GhResult> {
        const endpoint = args[1];
        if (endpoint === 'repos/fixture/source')
          return { stdout: JSON.stringify({ default_branch: 'main' }), stderr: '', code: 0 };
        if (endpoint === 'repos/fixture/source/branches/main')
          return { stdout: JSON.stringify({ commit: { sha: BROKEN_SHA } }), stderr: '', code: 0 };
        if (endpoint.startsWith('repos/fixture/source/actions/workflows?'))
          return { stdout: JSON.stringify({ workflows: [{ id: 61 }] }), stderr: '', code: 0 };
        if (endpoint.includes('/actions/workflows/61/runs?'))
          return {
            stdout: JSON.stringify({ total_count: workflowRuns.length, workflow_runs: workflowRuns }),
            stderr: '',
            code: 0,
          };
        if (endpoint.includes('/jobs?'))
          return { stdout: JSON.stringify(failedJobsPayload(2001)), stderr: '', code: 0 };
        if (endpoint.includes('/pulls?')) return { stdout: '[]', stderr: '', code: 0 };
        return { stdout: '{}', stderr: '', code: 0 };
      }
      override async publishIssue() {}
      override async publishPR(task: Task): Promise<never> {
        // Trigger real maintenance authority Fault during develop() to verify descriptor & admissionPaused handling.
        base.store.assertMaintenanceAuthority(task.maintenanceOrigin!, 'external_write', {
          taskId: task.id,
        });
        throw new Error('unexpected');
      }
    }

    const engine = new Engine(
      base.store,
      new ForkPageGH(base.store),
      new Workspaces(join(base.root, 'ws'), base.store),
      base.root,
    );

    try {
      const rule = engine.maintenance.save(base.repo.id, {
        expectedVersion: 0,
        name: 'Fork-safe CI rule',
        mode: 'auto',
        kind: 'ci',
        selector: 'Checks',
        minimumAgeMinutes: 0,
        scope: 'Fix Checks',
      });

      // 1. [forkPrRun, genuineFailRun]: fork PR at index 0 must NOT blind genuineFailRun underneath!
      await engine.maintenance.refresh(base.repo.id);
      const obs = engine.maintenance.page(base.repo.id).observations[0];
      assert.ok(obs, 'genuine default-branch failure underneath fork PR must be discovered');
      assert.equal(obs.candidate.nativeId, '2001');
      assert.equal(obs.execution, 'queued');

      const msg = engine.maintenance.dispatchMessage(obs.id)!;
      base.store.updateMessage(msg.id, { status: 'completed', draftStatus: 'completed' });
      const task = base.store.createTask({
        projectId: base.project.id,
        repoId: base.repo.id,
        sourceMessageId: msg.id,
        title: 'Fork-safe CI repair',
        spec: 'Fix',
        acceptance: ['Fixed'],
        dependencies: [],
        kind: 'backend',
        complexity: 'normal',
        priority: 0,
      });

      // 2. [forkPrRun, genuineGreenRun] during refreshCiFreshness MUST find the genuine green run!
      workflowRuns = [
        forkPrRun,
        ciRunPayload({
          id: 2002,
          workflow_id: 61,
          name: 'Checks',
          head_sha: BROKEN_SHA,
          conclusion: 'success',
        }),
      ];
      await engine.maintenance.refreshCiFreshness(base.store.task(task.id));
      const greenCheck = base.store.revalidateMaintenanceAuthority(
        base.store.task(task.id).maintenanceOrigin!,
        'external_write',
        { taskId: task.id },
      );
      assert.equal(greenCheck.ok, false);
      assert.equal(greenCheck.code, 'maintenance_ci_superseded');

      // 3. [forkPrRun] alone (no genuine run on page) during refreshCiFreshness MUST fail closed!
      workflowRuns = [forkPrRun];
      await assert.rejects(
        () => engine.maintenance.refreshCiFreshness(base.store.task(task.id)),
        /未找到真实默认分支记录/,
      );

      // 4. total_count === 0 clears stale workflow snapshot from maintenanceHealth.
      workflowRuns = [];
      await engine.maintenance.refreshCiFreshness(base.store.task(task.id));
      assert.equal(base.store.get('maintenanceHealth', base.repo.id)?.workflows?.['61:main'], undefined);

      // 5. Minor #5: pre-merge external_write MUST hold on newer in_progress or cancelled re-runs
      // on the same headSha, while still allowing a newer failed re-run!
      for (const rerun of [
        { status: 'in_progress', conclusion: null, expectedOk: false },
        { status: 'completed', conclusion: 'cancelled', expectedOk: false },
        { status: 'completed', conclusion: 'failure', expectedOk: true },
      ] as const) {
        workflowRuns = [
          ciRunPayload({
            id: 2001,
            run_attempt: 2,
            workflow_id: 61,
            name: 'Checks',
            head_sha: BROKEN_SHA,
            status: rerun.status,
            conclusion: rerun.conclusion,
          }),
        ];
        await engine.maintenance.refreshCiFreshness(base.store.task(task.id));
        const res = base.store.revalidateMaintenanceAuthority(
          base.store.task(task.id).maintenanceOrigin!,
          'external_write',
          { taskId: task.id },
        );
        assert.equal(res.ok, rerun.expectedOk, `re-run ${rerun.status}/${rerun.conclusion}`);
        if (!res.ok) assert.equal(res.code, 'maintenance_ci_superseded');
      }

      // 6. Major #3: exercise real develop() path when publishPR hits maintenance_admission_paused
      //    vs maintenance_rule_downgraded (structured descriptor preserved, zero Incidents, no stranding).
      base.store.patchRepo(base.repo.id, {
        commands: {
          install: '',
          build: '',
          test: "node -e \"require('node:assert/strict').equal(require('./index.cjs'),2)\"",
          start: '',
          port: 3000,
        },
      });
      let prBehavior: 'admission_paused' | 'rule_downgraded' = 'admission_paused';
      let devFinished = false;
      class DevHoldGH extends ForkPageGH {
        override async publishPR(liveTask: Task): Promise<never> {
          if (prBehavior === 'admission_paused') {
            base.store.put('project', base.project.id, {
              ...base.store.project(base.project.id),
              admissionPaused: true,
            });
          } else {
            engine2.maintenance.save(
              base.repo.id,
              {
                expectedVersion: 1,
                name: 'Fork-safe CI rule',
                mode: 'observe',
                kind: 'ci',
                selector: 'Checks',
                minimumAgeMinutes: 0,
                scope: 'Fix Checks',
              },
              rule.ruleId,
            );
          }
          devFinished = true;
          base.store.assertMaintenanceAuthority(liveTask.maintenanceOrigin!, 'external_write', {
            taskId: liveTask.id,
          });
          throw new Error('expected maintenance authority fault');
        }
      }
      class EditOnlyModel extends Codex {
        options?: Parameters<Codex['thread']>[0];
        override async start() {}
        override async stop() {}
        override async thread(options: Parameters<Codex['thread']>[0]) {
          this.options = options;
          return 'dev-hold';
        }
        override async turn() {
          await writeFile(join(this.options!.cwd, 'index.cjs'), 'module.exports = 2;\n');
          return 'Edited index.cjs.';
        }
      }
      const engine2 = new Engine(
        base.store,
        new DevHoldGH(base.store),
        new Workspaces(join(base.root, 'ws'), base.store),
        base.root,
        () => new EditOnlyModel(),
      );
      try {
        // Restore failing run at BROKEN_SHA so claimNext claims `task`.
        workflowRuns = [genuineFailRun];
        await engine2.maintenance.refreshCiFreshness(base.store.task(task.id));
        await engine2.start();
        await engine2.tick();
        await until(
          () => devFinished && !base.store.activeRuns().some((r) => r.taskId === task.id),
          'develop() hit maintenance_admission_paused cleanly',
        );
        // Must NOT strand the Task with a host pause or task_blocked descriptor on admissionPaused!
        assert.equal(base.store.task(task.id).control, 'active');
        assert.equal(base.store.task(task.id).blocked, undefined);
        assert.equal(
          base.store.list('incident').filter((i) => i.taskId === task.id).length,
          0,
          'admission pause in develop() must not create an Incident',
        );

        // Now resume admission, re-run develop(), and downgrade rule during publishPR!
        base.store.put('project', base.project.id, {
          ...base.store.project(base.project.id),
          admissionPaused: false,
        });
        devFinished = false;
        prBehavior = 'rule_downgraded';
        await engine2.tick();
        await until(
          () => devFinished && !base.store.activeRuns().some((r) => r.taskId === task.id),
          'develop() hit maintenance_rule_downgraded cleanly',
        );
        const downgraded = base.store.task(task.id);
        assert.equal(downgraded.control, 'paused');
        assert.equal(downgraded.pausedByUser, false);
        assert.equal(
          downgraded.blockedDescriptor?.code,
          'maintenance_rule_downgraded',
          'develop() must preserve structured maintenance_* descriptor instead of task_blocked',
        );
        assert.equal(
          base.store.list('incident').filter((i) => i.taskId === task.id).length,
          0,
          'rule downgrade in develop() must not create an Incident',
        );
      } finally {
        await engine2.stop();
      }
    } finally {
      await engine.stop();
      base.store.close();
      await rm(base.root, { recursive: true, force: true });
    }
  },
);
