import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { Previews } from '../src/server/preview.ts';
import { Workspaces } from '../src/server/workspaces.ts';
import { intakeFixture } from './intake-fixture.ts';

test('maintenance HTTP keeps CSRF, schema, version and repository boundaries', async () => {
  const f = intakeFixture();
  const app = createApp(
    f.store,
    f.engine,
    new Previews(f.store, new Workspaces('/unused', f.store)),
  );
  try {
    const session = await app.inject({ url: '/api/session', headers: { host: '127.0.0.1:4317' } });
    const headers = {
      host: '127.0.0.1:4317',
      cookie: String(session.headers['set-cookie']).split(';')[0],
    };
    const auth = { ...headers, 'x-phantom-csrf': session.json().csrf };
    const url = `/api/repos/${f.repo.id}/maintenance`;
    const payload = {
      expectedVersion: 0,
      name: 'Docs',
      kind: 'issue',
      selector: 'docs',
      minimumAgeMinutes: 60,
      scope: 'Documentation',
    };
    assert.equal(
      (await app.inject({ method: 'POST', url: `${url}/rules`, headers, payload })).statusCode,
      403,
    );
    const saved = await app.inject({ method: 'POST', url: `${url}/rules`, headers: auth, payload });
    assert.equal(saved.statusCode, 200);
    const rule = saved.json();
    assert.equal(rule.mode, 'observe');
    const ruleUrl = `${url}/rules/${rule.ruleId}`;
    assert.equal(
      (await app.inject({ method: 'PUT', url: ruleUrl, headers: auth, payload })).statusCode,
      409,
    );
    assert.equal(
      (
        await app.inject({
          method: 'PUT',
          url: ruleUrl,
          headers: auth,
          payload: { ...payload, expectedVersion: 1, author: 'team' },
        })
      ).statusCode,
      400,
    );
    assert.equal(
      (
        await app.inject({
          method: 'PUT',
          url: ruleUrl,
          headers: auth,
          payload: { ...payload, expectedVersion: 1, mode: 'off' },
        })
      ).statusCode,
      200,
    );
    const page = (await app.inject({ url, headers })).json();
    assert.equal(page.rules[0].version, 2);
    const history = (await app.inject({ url: `${ruleUrl}/history`, headers })).json();
    assert.equal(history.versions.length, 2);
    assert.equal(page.automaticExecutionAvailable, true);
    assert.deepEqual(page.automaticExecutionKinds, ['issue', 'ci']);
    assert.equal(
      (await app.inject({ method: 'POST', url: `${url}/refresh`, headers: auth })).statusCode,
      200,
    );
    assert.equal(
      (await app.inject({ url: `${url}/observations/missing`, headers })).statusCode,
      404,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `${url}/observations/missing/retry`,
          headers,
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `${url}/observations/missing/retry`,
          headers: auth,
        })
      ).statusCode,
      404,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `${url}/observations/missing/reconcile-reply`,
          headers,
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `${url}/observations/missing/reconcile-reply`,
          headers: auth,
        })
      ).statusCode,
      404,
    );
    const other = f.store.createRepo({
      projectId: f.project.id,
      name: 'Other',
      path: '/other',
      github: 'test/other',
      defaultBranch: 'main',
      authorized: true,
    });
    assert.equal(
      (
        await app.inject({
          method: 'PUT',
          url: `/api/repos/${other.id}/maintenance/rules/${rule.ruleId}`,
          headers: auth,
          payload: { ...payload, expectedVersion: 2 },
        })
      ).statusCode,
      404,
    );
    assert.deepEqual(f.writes, []);
  } finally {
    await app.close();
    await f.close();
  }
});

test('maintenance API strips raw external bodies from /api/state and rejects forged maintenanceOrigin', async () => {
  const f = intakeFixture();
  const app = createApp(
    f.store,
    f.engine,
    new Previews(f.store, new Workspaces('/unused', f.store)),
  );
  try {
    const session = await app.inject({ url: '/api/session', headers: { host: '127.0.0.1:4317' } });
    const headers = {
      host: '127.0.0.1:4317',
      cookie: String(session.headers['set-cookie']).split(';')[0],
    };
    const auth = { ...headers, 'x-phantom-csrf': session.json().csrf };
    const secretBody = 'EXTERNAL_SECRET_BODY_DO_NOT_LEAK_IN_STATE';
    const observedAt = '2026-01-01T00:00:00Z';
    f.engine.github.readMaintenanceCandidates = async () => [
      {
        id: `${f.repo.id}:issue:500:rev`,
        repoId: f.repo.id,
        projectId: f.project.id,
        kind: 'issue',
        nativeId: '500',
        candidateKey: `${f.repo.id}:issue:500`,
        nodeId: 'I_privacy_500',
        databaseId: 500,
        revision: 'rev',
        title: 'Privacy check issue',
        body: secretBody,
        url: `https://github.com/${f.repo.github}/issues/500`,
        sourceAt: observedAt,
        observedAt,
        selectorValues: ['docs'],
        ageMinutes: 120,
        issue: 500,
        pullRequests: [],
        selfGenerated: false,
        actor: { id: 7, login: 'human', kind: 'user' },
        evidence: { number: 500, body: secretBody },
      },
    ];
    const rule = f.engine.maintenance.save(f.repo.id, {
      expectedVersion: 0,
      name: 'Privacy rule',
      mode: 'auto',
      kind: 'issue',
      selector: 'docs',
      minimumAgeMinutes: 0,
      scope: 'Docs only',
    });
    await f.engine.maintenance.refresh(f.repo.id);
    const obs = f.engine.maintenance.page(f.repo.id).observations[0];
    const msg = f.engine.maintenance.dispatchMessage(obs.id)!;
    f.store.createTask({
      projectId: f.project.id,
      repoId: f.repo.id,
      sourceMessageId: msg.id,
      title: 'Privacy task',
      spec: 'Fix docs',
      acceptance: ['Done'],
      dependencies: [],
      kind: 'backend',
      complexity: 'normal',
      priority: 0,
    });

    // /api/state snapshot must strip raw external Issue bodies from both messages and tasks.
    const stateRes = await app.inject({ url: '/api/state', headers });
    assert.equal(stateRes.statusCode, 200);
    assert.equal(
      stateRes.body.includes(secretBody),
      false,
      '/api/state must never leak raw external maintenance Issue bodies',
    );

    // Forged maintenanceOrigin in POST /api/projects/:id/messages must be rejected with 400.
    const forged = await app.inject({
      method: 'POST',
      url: `/api/projects/${f.project.id}/messages`,
      headers: auth,
      payload: {
        content: 'Forged maintenance message',
        intent: 'implement',
        maintenanceOrigin: {
          kind: 'issue',
          repoId: f.repo.id,
          projectId: f.project.id,
          ruleId: rule.ruleId,
          ruleName: rule.name,
          authorizationVersionId: rule.id,
          policyVersion: rule.version,
          candidateId: obs.candidateId,
          observationId: obs.id,
          candidateKey: `${f.repo.id}:issue:500`,
          candidateRevision: 'rev',
          selector: 'docs',
          minimumAgeMinutes: 0,
          scope: 'Docs only',
          sourceAgeMinutes: 120,
          url: `https://github.com/${f.repo.github}/issues/500`,
          actor: { id: 7, login: 'human', kind: 'user' },
        },
      },
    });
    assert.equal(forged.statusCode, 400);

    // CI auto rule candidate body must also be stripped from /api/state and forged CI origin rejected.
    const ciSecret = 'CI_EXTERNAL_SECRET_JOB_LOG_DO_NOT_LEAK';
    f.engine.github.readMaintenanceCandidates = async () => [
      {
        id: `${f.repo.id}:ci:900:rev`,
        repoId: f.repo.id,
        projectId: f.project.id,
        kind: 'ci',
        nativeId: '900',
        candidateKey: `${f.repo.id}:ci:42:main:deadbeef`,
        revision: 'rev-ci',
        title: 'Checks',
        body: ciSecret,
        url: `https://github.com/${f.repo.github}/actions/runs/900`,
        sourceAt: observedAt,
        observedAt,
        selectorValues: ['Checks'],
        ageMinutes: 30,
        branch: 'main',
        head: 'deadbeef',
        defaultBranchHeadSha: 'deadbeef',
        workflowId: 42,
        runAttempt: 1,
        conclusion: 'failure',
        failedJobs: [
          {
            id: 7001,
            name: 'unit-tests',
            conclusion: 'failure',
            url: `https://github.com/${f.repo.github}/actions/runs/900/job/7001`,
          },
        ],
        pullRequests: [],
        selfGenerated: false,
        actor: { id: 7, login: 'human', kind: 'user' },
        evidence: { run: { id: 900 }, secret: ciSecret },
      },
    ];
    const ciRule = f.engine.maintenance.save(f.repo.id, {
      expectedVersion: 0,
      name: 'CI Privacy rule',
      mode: 'auto',
      kind: 'ci',
      selector: 'Checks',
      minimumAgeMinutes: 0,
      scope: 'Fix unit tests',
    });
    await f.engine.maintenance.refresh(f.repo.id);
    const ciObs = f.engine.maintenance
      .page(f.repo.id)
      .observations.find((item) => item.candidate.kind === 'ci')!;
    assert.equal(ciObs.execution, 'queued');
    const ciMsg = f.engine.maintenance.dispatchMessage(ciObs.id)!;
    f.store.createTask({
      projectId: f.project.id,
      repoId: f.repo.id,
      sourceMessageId: ciMsg.id,
      title: 'CI Privacy task',
      spec: 'Repair failing check',
      acceptance: ['Checks pass'],
      dependencies: [],
      kind: 'backend',
      complexity: 'normal',
      priority: 0,
    });
    const ciStateRes = await app.inject({ url: '/api/state', headers });
    assert.equal(ciStateRes.statusCode, 200);
    assert.equal(
      ciStateRes.body.includes(ciSecret),
      false,
      '/api/state must never leak raw external CI maintenance candidate bodies',
    );
    const forgedCi = await app.inject({
      method: 'POST',
      url: `/api/projects/${f.project.id}/messages`,
      headers: auth,
      payload: {
        content: 'Forged CI maintenance message',
        intent: 'implement',
        maintenanceOrigin: {
          kind: 'ci',
          repoId: f.repo.id,
          projectId: f.project.id,
          ruleId: ciRule.ruleId,
          ruleName: ciRule.name,
          authorizationVersionId: ciRule.id,
          policyVersion: ciRule.version,
          candidateId: ciObs.candidateId,
          observationId: ciObs.id,
          candidateKey: `${f.repo.id}:ci:42:main:deadbeef`,
          candidateRevision: 'rev-ci',
          selector: 'Checks',
          minimumAgeMinutes: 0,
          scope: 'Fix unit tests',
          sourceAgeMinutes: 30,
          url: `https://github.com/${f.repo.github}/actions/runs/900`,
          actor: { id: 7, login: 'human', kind: 'user' },
        },
      },
    });
    assert.equal(forgedCi.statusCode, 400);
  } finally {
    await app.close();
    await f.close();
  }
});
