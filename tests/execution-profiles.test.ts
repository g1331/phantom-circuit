import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Store, Fault } from '../src/server/store.ts';
import { Engine } from '../src/server/engine.ts';
import { GitHub } from '../src/server/github.ts';
import { Workspaces } from '../src/server/workspaces.ts';
import { Previews } from '../src/server/preview.ts';
import { createApp } from '../src/server/app.ts';
import { Codex } from '../src/server/codex.ts';
import { OmpBackend } from '../src/server/omp.ts';
import { Collaborations } from '../src/server/collaboration.ts';
import { executeCollaboration } from '../src/server/engine-dev.ts';
import { bootstrapAgentSettings, clearAgentSettingsCache } from '../src/server/agent-settings.ts';
import { migrateLegacyProjectExecutionProfiles } from '../src/shared/execution-profiles.ts';
import { profileProtocol } from './profile-protocol.ts';

async function httpFixture(t: any) {
  await mkdir(resolve('.phantom/test'), { recursive: true });
  const dir = await mkdtemp(resolve('.phantom/test/exec-profiles-'));
  const store = new Store(join(dir, 'state.sqlite'));
  // Isolate test from host ~/.omp/agent/config.yml bootstrap.
  store.saveExecutionProfiles([]);
  const ws = new Workspaces(dir, store);
  class FakeOmp extends OmpBackend {
    override async start() {}
    override async stop() {}
    override async modelCapabilities() {
      return [
        {
          id: 'omp-fast',
          model: 'omp-fast',
          provider: 'native-omp',
          reasoningEfforts: ['low', 'high'],
          supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
        },
        {
          id: 'omp-review',
          model: 'omp-review',
          provider: 'native-omp',
          reasoningEfforts: ['medium', 'high'],
          supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'high' }],
        },
      ];
    }
  }
  const app = createApp(
    store,
    new Engine(store, new GitHub(store), ws, dir),
    new Previews(store, ws),
    4317,
    profileProtocol,
    () => new FakeOmp(),
  );
  t.after(async () => {
    await app.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const session = await app.inject({ url: '/api/session', headers: { host: '127.0.0.1:4317' } });
  const headers = {
    host: '127.0.0.1:4317',
    cookie: String(session.headers['set-cookie']).split(';')[0],
    'x-phantom-csrf': session.json().csrf,
  };
  const request = (method: any, url: string, payload?: any) =>
    app.inject({
      method,
      url: '/api' + url,
      headers,
      ...(payload === undefined ? {} : { payload }),
    });
  return { store, dir, request };
}

test('idempotent migration preserves backend, Provider, model, effort, inherit/override, and survives restarts and empty edits', async (t) => {
  clearAgentSettingsCache();
  const root = await mkdtemp(join(tmpdir(), 'phantom-exec-migrate-'));
  const file = join(root, 'state.sqlite');
  const ompConfig = join(root, 'omp-config.yml');
  await writeFile(
    ompConfig,
    'modelRoles:\n  default: native-omp/omp-default:low\n  slow: native-omp/omp-slow:high\n',
  );
  t.after(async () => {
    clearAgentSettingsCache();
    await rm(root, { recursive: true, force: true });
  });

  // Create legacy database rows (global Codex + secondary review, inherited project, pinned project, pre-ADR-0008 project).
  let store = new Store(file);
  const inheritedProject = store.createProject('Inherited Legacy', '');
  const pinnedProject = store.createProject('Pinned Legacy', '');
  const preAdrProject = store.createProject('Pre-ADR0008 Legacy', '');
  store.put('provider', 'custom-p', {
    id: 'custom-p',
    kind: 'custom',
    name: 'Custom P',
    baseUrl: 'https://example.invalid/v1',
    hasKey: true,
  });
  store.close();

  const db = new DatabaseSync(file);
  const legacyGlobal = {
    globalDevLimit: 4,
    reviewLimit: 2,
    defaultAgent: 'codex',
    profiles: {
      pm: { providerId: 'codex', model: 'model-coord', effort: 'medium' },
      backend: { providerId: 'custom-p', model: 'model-back', effort: 'high' },
      frontend: { providerId: 'codex', model: 'model-front', effort: 'low' },
      fullstack: { providerId: 'codex', model: 'model-front', effort: 'low' },
      complex: { providerId: 'codex', model: 'model-coord', effort: 'medium' },
      review: { providerId: 'codex', model: 'model-review-1', effort: 'medium' },
    },
    secondaryReviewProfiles: {
      codex: { providerId: 'custom-p', model: 'model-review-2', effort: 'high' },
      omp: { providerId: 'config-required', model: 'config-required', effort: 'config-required' },
    },
  };
  db.prepare('UPDATE documents SET body=? WHERE kind=? AND id=?').run(
    JSON.stringify(legacyGlobal),
    'settings',
    'global',
  );
  const cleanInherited = {
    ...inheritedProject,
    agentSelection: { mode: 'inherit' },
    profileModes: {
      pm: 'inherit',
      backend: 'inherit',
      frontend: 'inherit',
      fullstack: 'inherit',
      complex: 'inherit',
      review: 'inherit',
    },
    secondaryReviewProfile: undefined,
    secondaryReviewProfiles: undefined,
  } as any;
  delete cleanInherited.executionProfileMode;
  delete cleanInherited.executionProfiles;
  db.prepare('UPDATE documents SET body=? WHERE kind=? AND id=?').run(
    JSON.stringify(cleanInherited),
    'project',
    inheritedProject.id,
  );

  const cleanPinned = {
    ...pinnedProject,
    agentSelection: { mode: 'override', agent: 'omp' },
    profileModes: {
      pm: 'pinned',
      backend: 'pinned',
      frontend: 'pinned',
      fullstack: 'pinned',
      complex: 'pinned',
      review: 'pinned',
    },
    ompProfiles: {
      pm: { providerId: 'omp-p', model: 'omp-coord', effort: 'medium' },
      backend: { providerId: 'omp-p', model: 'omp-dev', effort: 'high' },
      frontend: { providerId: 'omp-p', model: 'omp-dev', effort: 'high' },
      fullstack: { providerId: 'omp-p', model: 'omp-dev', effort: 'high' },
      complex: { providerId: 'omp-p', model: 'omp-coord', effort: 'medium' },
      review: { providerId: 'omp-p', model: 'omp-primary', effort: 'medium' },
    },
    secondaryReviewProfiles: {
      omp: { providerId: 'omp-p', model: 'omp-secondary', effort: 'high' },
    },
  } as any;
  delete cleanPinned.executionProfileMode;
  delete cleanPinned.executionProfiles;
  db.prepare('UPDATE documents SET body=? WHERE kind=? AND id=?').run(
    JSON.stringify(cleanPinned),
    'project',
    pinnedProject.id,
  );

  const cleanPreAdr = { ...preAdrProject } as any;
  delete cleanPreAdr.profiles;
  delete cleanPreAdr.agentSelection;
  delete cleanPreAdr.profileModes;
  delete cleanPreAdr.executionProfileMode;
  delete cleanPreAdr.executionProfiles;
  db.prepare('UPDATE documents SET body=? WHERE kind=? AND id=?').run(
    JSON.stringify(cleanPreAdr),
    'project',
    preAdrProject.id,
  );
  db.prepare("DELETE FROM meta WHERE key='execution-profiles-v1'").run();
  db.close();

  // First open migrates cleanly.
  store = new Store(file);
  const migratedGlobal = structuredClone(store.settings().executionProfiles!);
  assert.ok(migratedGlobal.length >= 4);
  assert.ok(
    migratedGlobal.every((p) => p.model !== 'config-required'),
    'migration never leaks unconfigured placeholders into active profiles',
  );
  // Check exact migrated resolutions for inherited project (Codex).
  const checkRes = (projectId: string, req: Parameters<Store['resolveExecutionProfile']>[1]) => {
    const res = store.resolveExecutionProfile(projectId, req);
    assert.equal(res.ok, true, JSON.stringify(res));
    return res;
  };
  assert.equal(
    checkRes(inheritedProject.id, {
      responsibility: 'coordination',
      requestedCapability: 'coordination',
    }).profile.model,
    'model-coord',
  );
  assert.equal(
    checkRes(inheritedProject.id, { responsibility: 'owner', requestedCapability: 'backend' })
      .profile.providerId,
    'custom-p',
  );
  assert.equal(
    checkRes(inheritedProject.id, { responsibility: 'owner', requestedCapability: 'frontend' })
      .profile.model,
    'model-front',
  );
  assert.equal(
    checkRes(inheritedProject.id, { responsibility: 'review', requestedCapability: 'review' })
      .profile.model,
    'model-review-1',
  );
  assert.equal(
    checkRes(inheritedProject.id, {
      responsibility: 'review',
      requestedCapability: 'review',
      secondaryReview: true,
      excludeModels: ['model-back', 'model-review-1'],
    }).profile.model,
    'model-review-2',
  );
  assert.equal(store.project(inheritedProject.id).executionProfileMode, 'inherit');
  assert.equal(store.project(pinnedProject.id).executionProfileMode, 'override');
  assert.equal(
    checkRes(pinnedProject.id, {
      responsibility: 'coordination',
      requestedCapability: 'coordination',
    }).agentKind,
    'omp',
  );
  assert.equal(
    checkRes(pinnedProject.id, {
      responsibility: 'review',
      requestedCapability: 'review',
      secondaryReview: true,
      excludeModels: ['omp-dev', 'omp-primary'],
    }).profile.model,
    'omp-secondary',
  );
  assert.equal(store.project(preAdrProject.id).executionProfileMode, 'override');

  // Reopen & bootstrap must be completely idempotent (never overwrite migrated config).
  const beforeRestart = {
    global: structuredClone(store.settings().executionProfiles),
    pinned: structuredClone(store.project(pinnedProject.id).executionProfiles),
  };
  store.close();
  store = new Store(file);
  const bootstrapResult = await bootstrapAgentSettings(store, { configPath: ompConfig });
  assert.equal(bootstrapResult.updated, false);
  assert.deepEqual(store.settings().executionProfiles, beforeRestart.global);
  assert.deepEqual(store.project(pinnedProject.id).executionProfiles, beforeRestart.pinned);

  // User deletes all global profiles -> restart preserves [] and allows deleting freed custom provider.
  for (const profile of [...(store.settings().executionProfiles ?? [])]) {
    store.deleteExecutionProfile(profile.id);
  }
  assert.deepEqual(store.settings().executionProfiles, []);
  // Also switch preAdrProject to inherit so custom-p is completely unreferenced by canonical profiles.
  store.saveProjectExecutionProfiles(preAdrProject.id, 'inherit');
  store.deleteProvider('custom-p');
  store.close();

  store = new Store(file);
  assert.deepEqual(store.settings().executionProfiles, []);
  store.close();
});

test('CRUD API supports global profiles, project inherit/override isolation, check endpoint, and provider protection', async (t) => {
  const { store, request } = await httpFixture(t);
  const projectA = store.createProject('Project A', '');
  const projectB = store.createProject('Project B', '');

  // Create a single general-purpose profile without filling 6 fixed role slots.
  const created = await request('POST', '/execution-profiles', {
    name: 'All-in-One OMP',
    agentKind: 'omp',
    providerId: 'native-omp',
    model: 'omp-fast',
    effort: 'high',
    capabilities: ['coordination', 'backend', 'frontend', 'fullstack', 'research', 'review'],
  });
  assert.equal(created.statusCode, 200, created.body);
  const firstId = created.json().profile.id;
  assert.equal((await request('GET', '/execution-profiles')).json().executionProfiles.length, 1);

  // Check endpoint validates without mutating saved config.
  const checkOk = await request('POST', '/execution-profiles/check', {
    name: 'Check OMP',
    agentKind: 'omp',
    providerId: 'native-omp',
    model: 'omp-review',
    effort: 'medium',
    capabilities: ['review'],
  });
  assert.equal(checkOk.statusCode, 200, checkOk.body);
  const checkBadEffort = await request('POST', '/execution-profiles/check', {
    name: 'Bad OMP',
    agentKind: 'omp',
    providerId: 'native-omp',
    model: 'omp-review',
    effort: 'invalid-effort',
    capabilities: ['review'],
  });
  assert.equal(checkBadEffort.statusCode, 409);

  // Edit global profile in place -> inherited Project A sees the update immediately.
  const edited = await request('PATCH', `/execution-profiles/${firstId}`, {
    name: 'Renamed OMP',
    agentKind: 'omp',
    providerId: 'native-omp',
    model: 'omp-fast',
    effort: 'low',
    capabilities: ['coordination', 'backend', 'fullstack', 'research', 'review'],
  });
  assert.equal(edited.statusCode, 200, edited.body);
  const projAEffective = await request('GET', `/projects/${projectA.id}/execution-profiles`);
  assert.equal(projAEffective.json().mode, 'inherit');
  assert.equal(projAEffective.json().effective[0].name, 'Renamed OMP');
  assert.equal(projAEffective.json().effective[0].effort, 'low');

  // Override Project B with a Codex profile -> isolated from global changes & protects provider.
  const provider = (
    await request('POST', '/providers', {
      name: 'Scoped Codex',
      baseUrl: 'https://example.invalid/v1',
      apiKey: 'scoped-secret-key',
    })
  ).json();
  const addedB = await request('POST', `/projects/${projectB.id}/execution-profiles`, {
    name: 'Project B Codex',
    agentKind: 'codex',
    providerId: provider.id,
    model: 'custom-b',
    effort: 'medium',
    customModel: true,
    capabilities: ['coordination', 'backend'],
  });
  assert.equal(addedB.statusCode, 200, addedB.body);
  assert.equal(addedB.json().mode, 'override');
  assert.equal(
    (await request('DELETE', `/providers/${provider.id}`)).statusCode,
    409,
    'provider referenced by project override cannot be deleted',
  );

  // Switch Project B back to inherit -> frees provider for deletion.
  const revertedB = await request('PUT', `/projects/${projectB.id}/execution-profiles`, {
    mode: 'inherit',
  });
  assert.equal(revertedB.statusCode, 200, revertedB.body);
  assert.equal(revertedB.json().mode, 'inherit');
  assert.equal((await request('DELETE', `/providers/${provider.id}`)).statusCode, 200);

  // Delete global profile cleanly.
  const deleted = await request('DELETE', `/execution-profiles/${firstId}`);
  assert.equal(deleted.statusCode, 200, deleted.body);
  assert.deepEqual(deleted.json().executionProfiles, []);
});

test('dynamic selection records immutable executionProfile snapshots and rationales across coordination, owner, collaborator, and review', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.saveExecutionProfiles([
    {
      id: 'prof-coord',
      name: 'Coordinator Prime',
      agentKind: 'omp',
      providerId: 'p',
      model: 'm-coord',
      effort: 'medium',
      capabilities: ['coordination'],
    },
    {
      id: 'prof-back',
      name: 'Backend Specialist',
      agentKind: 'omp',
      providerId: 'p',
      model: 'm-back',
      effort: 'high',
      capabilities: ['backend'],
    },
    {
      id: 'prof-research',
      name: 'Research Scout',
      agentKind: 'omp',
      providerId: 'p',
      model: 'm-research',
      effort: 'low',
      capabilities: ['research'],
    },
    {
      id: 'prof-review-1',
      name: 'Primary Reviewer',
      agentKind: 'omp',
      providerId: 'p',
      model: 'm-rev-1',
      effort: 'medium',
      capabilities: ['review'],
    },
    {
      id: 'prof-review-2',
      name: 'Secondary Reviewer',
      agentKind: 'omp',
      providerId: 'p',
      model: 'm-rev-2',
      effort: 'high',
      capabilities: ['review'],
    },
  ]);
  const project = store.createProject('Dynamic Selection', '');
  const repo = store.createRepo({
    projectId: project.id,
    name: 'repo',
    path: '/dyn',
    github: 'fixture/dyn',
    defaultBranch: 'main',
    authorized: true,
  });
  store.patchRepo(repo.id, { enabled: true, devLimit: 4 });
  const msg = store.addMessage(project.id, 'user', 'Build API', 'implement');

  // 1. Coordination
  const pmRun = store.run('pm', project.id, 'pm');
  assert.equal(pmRun.executionProfile?.profileId, 'prof-coord');
  assert.equal(pmRun.executionProfile?.profileName, 'Coordinator Prime');
  assert.equal(pmRun.executionProfile?.responsibility, 'coordination');
  assert.match(pmRun.executionProfile?.rationale ?? '', /Coordinator Prime/);

  // 2. Work Owner (backend)
  const task = store.createTask({
    projectId: project.id,
    repoId: repo.id,
    sourceMessageId: msg.id,
    title: 'API endpoint',
    spec: 'Add endpoint',
    acceptance: ['Works'],
    dependencies: [],
    kind: 'backend',
    complexity: 'normal',
    priority: 0,
  });
  const ownerRun = store.claimNext()!;
  assert.equal(ownerRun.executionProfile?.profileId, 'prof-back');
  assert.equal(ownerRun.executionProfile?.profileName, 'Backend Specialist');
  assert.equal(ownerRun.executionProfile?.responsibility, 'owner');
  assert.equal(ownerRun.executionProfile?.matchedCapability, 'backend');
  store.updateTask(task.id, { worktree: '/tmp/dyn-wt' });
  store.bindRunThread(ownerRun, 'owner-thread-1');
  assert.equal(store.task(task.id).ownerProfile?.profileName, 'Backend Specialist');

  // 3. Temporary Collaborator: omitted capability on mode='read' selects research profile
  const collaborations = new Collaborations(store, '/tmp/collab');
  const readCollab = await collaborations.create(ownerRun, {
    requestKey: 'research-1',
    objective: 'Inspect existing auth middleware',
    mode: 'read',
  });
  assert.equal(readCollab.capability, 'research');
  assert.equal(readCollab.executionProfile?.profileId, 'prof-research');
  assert.equal(readCollab.executionProfile?.profileName, 'Research Scout');
  assert.equal(readCollab.executionProfile?.responsibility, 'collaborator');

  // Explicit preferredProfileId selects requested profile directly
  const explicitCollab = await collaborations.create(ownerRun, {
    requestKey: 'explicit-1',
    objective: 'Draft helper',
    mode: 'write',
    profileId: 'prof-back',
  });
  assert.equal(explicitCollab.executionProfile?.profileId, 'prof-back');
  assert.match(explicitCollab.executionProfile?.rationale ?? '', /Backend Specialist/);

  // 4. Independent Review (Primary + Secondary with model diversity)
  store.pinRunRevision(ownerRun.id, { head: 'sha-1', base: 'sha-0' });
  store.updateTask(task.id, { head: 'sha-1', base: 'sha-0', stage: 'reviewing' });
  const primary = store.run('review', project.id, 'review', store.task(task.id), {
    reviewAxis: 'primary',
    revision: { head: 'sha-1', base: 'sha-0' },
  });
  assert.equal(primary.executionProfile?.profileId, 'prof-review-1');
  assert.equal(primary.executionProfile?.responsibility, 'review');

  const secondary = store.run('review', project.id, 'review', store.task(task.id), {
    reviewAxis: 'secondary',
    secondaryReview: true,
    excludeModels: ['m-back', 'm-rev-1'],
    revision: { head: 'sha-1', base: 'sha-0' },
  });
  assert.equal(secondary.executionProfile?.profileId, 'prof-review-2');
  assert.equal(secondary.profileConfig?.model, 'm-rev-2');
  assert.match(secondary.executionProfile?.rationale ?? '', /Secondary Reviewer/);
});

test('missing eligible profiles and review model-diversity gaps block cleanly with actionable errors and recover after config fix', async (t) => {
  await mkdir(resolve('.phantom/test'), { recursive: true });
  const dir = await mkdtemp(resolve('.phantom/test/missing-prof-'));
  const store = new Store(join(dir, 'state.sqlite'));
  // Isolate test from host ~/.omp/agent/config.yml bootstrap.
  store.saveExecutionProfiles([]);
  const ws = new Workspaces(dir, store);
  const engine = new Engine(store, new GitHub(store), ws, dir, () => {
    throw new Error('Should not launch agent when profile is missing');
  });
  t.after(async () => {
    await engine.stop();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  // Start with ONLY a coordination profile (missing owner/review profiles).
  store.saveExecutionProfiles([
    {
      id: 'only-coord',
      name: 'Coord Only',
      agentKind: 'omp',
      providerId: 'p',
      model: 'm-coord',
      effort: 'low',
      capabilities: ['coordination'],
    },
  ]);
  const project = store.createProject('Missing Profile Recovery', '');
  const repo = store.createRepo({
    projectId: project.id,
    name: 'repo',
    path: dir,
    github: 'fixture/missing',
    defaultBranch: 'main',
    authorized: true,
  });
  store.patchRepo(repo.id, { enabled: true, devLimit: 4 });
  const msg = store.addMessage(project.id, 'user', 'Build frontend', 'implement');
  const task = store.createTask({
    projectId: project.id,
    repoId: repo.id,
    sourceMessageId: msg.id,
    title: 'UI view',
    spec: 'Build view',
    acceptance: ['Renders'],
    dependencies: [],
    kind: 'frontend',
    complexity: 'normal',
    priority: 0,
  });

  // Scheduling explains missingProfile cleanly.
  const explanation = store.explainScheduling(project.id);
  assert.deepEqual(
    explanation.tasks[0].reasons.map((r) => r.code),
    ['missingProfile'],
  );

  // Engine tick blocks task with waiting_user Incident and structured code (no PM turn, no retries).
  await engine.start();
  await engine.tick();
  const blocked = store.task(task.id);
  assert.equal(blocked.control, 'paused');
  assert.equal(blocked.pausedByUser, false);
  assert.equal(blocked.blockedDescriptor?.code, 'execution_profile_missing');
  assert.equal(blocked.retries, 0);
  const profileIncidents = store.list('incident').filter((i) => i.taskId === task.id);
  assert.equal(profileIncidents.length, 1);
  assert.equal(profileIncidents[0].status, 'waiting_user');
  assert.equal(profileIncidents[0].descriptor?.code, 'execution_profile_missing');
  assert.equal(store.list('run').filter((r) => r.role === 'pm' && r.incidentId).length, 0);

  // Add eligible frontend profile & resume -> resolves waiting incident and task becomes claimable!
  store.upsertExecutionProfile({
    id: 'front-ok',
    name: 'Frontend Builder',
    agentKind: 'omp',
    providerId: 'p',
    model: 'm-front',
    effort: 'medium',
    capabilities: ['frontend'],
  });
  await engine.resume(task.id, undefined, { source: 'user', reason: 'fixed_profile' });
  assert.equal(store.task(task.id).control, 'active');
  assert.equal(store.task(task.id).blocked, undefined);
  assert.equal(store.get('incident', profileIncidents[0].id)?.status, 'resolved');
  assert.deepEqual(store.explainScheduling(project.id).candidates, [task.id]);

  // Now verify independent review missing-profile AND secondary model-diversity enforcement.
  const devRun = store.claimNext()!;
  store.bindRunThread(devRun, 'dev-thread');
  store.pinRunRevision(devRun.id, { head: 'h1', base: 'b1' });
  store.finishRun(devRun.id, 'completed');
  store.updateTask(task.id, {
    stage: 'reviewing',
    head: 'h1',
    base: 'b1',
    tests: [{ command: 'npm test', exitCode: 0, output: 'ok', head: 'h1', at: new Date().toISOString() }],
  });

  // No review profile yet -> tick blocks with execution_profile_missing.
  await engine.tick();
  assert.equal(store.task(task.id).control, 'paused');
  assert.equal(store.task(task.id).blockedDescriptor?.code, 'execution_profile_missing');

  // Add primary review profile + a SAME-model different-effort/provider-alias second review profile.
  store.upsertExecutionProfile({
    id: 'rev-1',
    name: 'Reviewer A',
    agentKind: 'omp',
    providerId: 'alias-1',
    model: 'm-rev-same',
    effort: 'low',
    capabilities: ['review'],
  });
  store.upsertExecutionProfile({
    id: 'rev-1-alias',
    name: 'Reviewer Alias Same Model',
    agentKind: 'omp',
    providerId: 'alias-2',
    model: 'm-rev-same',
    effort: 'high',
    capabilities: ['review'],
  });
  // Simulate primary review already passed with escalate -> requires secondary review.
  const primaryRun = store.run('review', project.id, 'review', store.task(task.id), {
    reviewAxis: 'primary',
    revision: { head: 'h1', base: 'b1' },
  });
  store.finishRun(primaryRun.id, 'completed');
  store.updateTask(task.id, {
    secondaryReviewRequired: true,
    reviews: [
      {
        axis: 'primary',
        head: 'h1',
        base: 'b1',
        approved: true,
        verdict: 'escalate',
        summary: 'Needs second look',
        findings: [],
        runId: primaryRun.id,
        model: primaryRun.modelIdentity,
        modelIdentity: primaryRun.modelIdentity,
        executionProfile: primaryRun.executionProfile,
      },
    ],
  });
  await engine.resume(task.id, undefined, { source: 'user', reason: 'retry_review' });

  // Secondary review must REJECT the same-model alias with secondary_review_model_diversity!
  await engine.tick();
  assert.equal(store.task(task.id).control, 'paused');
  assert.equal(store.task(task.id).blockedDescriptor?.code, 'secondary_review_model_diversity');
  assert.equal(
    store.list('incident').some((i) => i.descriptor?.code === 'secondary_review_model_diversity' && i.status === 'waiting_user'),
    true,
  );

  // Add a truly distinct review model -> selection now succeeds!
  store.upsertExecutionProfile({
    id: 'rev-2-distinct',
    name: 'Reviewer B Distinct',
    agentKind: 'omp',
    providerId: 'alias-2',
    model: 'm-rev-distinct',
    effort: 'high',
    capabilities: ['review'],
  });
  const diverse = store.resolveExecutionProfile(project.id, {
    responsibility: 'review',
    requestedCapability: 'review',
    secondaryReview: true,
    excludeModels: ['m-front', 'm-rev-same'],
  });
  assert.equal(diverse.ok, true);
  if (diverse.ok) {
    assert.equal(diverse.profileRecord.id, 'rev-2-distinct');
    assert.equal(diverse.profile.model, 'm-rev-distinct');
  }
});

test('existing work keeps native session and binding after profile edit/delete, and reassign fences the old owner', async (t) => {
  await mkdir(resolve('.phantom/test'), { recursive: true });
  const root = await mkdtemp(resolve('.phantom/test/continuity-'));
  const store = new Store(join(root, 'state.sqlite'));
  const ws = new Workspaces(root, store);
  const engine = new Engine(store, new GitHub(store), ws, root);
  t.after(async () => {
    await engine.stop();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const project = store.createProject('Continuity', '');
  const repo = store.createRepo({
    projectId: project.id,
    name: 'repo',
    path: root,
    github: 'fixture/continuity',
    defaultBranch: 'main',
    authorized: true,
  });
  store.patchRepo(repo.id, { enabled: true, devLimit: 4 });
  const msg = store.addMessage(project.id, 'user', 'Initial work', 'implement');
  const task = store.createTask({
    projectId: project.id,
    repoId: repo.id,
    sourceMessageId: msg.id,
    title: 'Initial work',
    spec: 'Spec 1',
    acceptance: ['Done'],
    dependencies: [],
    kind: 'backend',
    complexity: 'normal',
    priority: 0,
  });
  store.saveExecutionProfiles([
    {
      id: 'initial-owner',
      name: 'Initial Owner Profile',
      agentKind: 'codex',
      providerId: 'codex',
      model: 'model-v1',
      effort: 'low',
      capabilities: ['coordination', 'backend', 'fullstack', 'research', 'review'],
    },
  ]);
  store.saveProjectExecutionProfiles(project.id, 'inherit');

  // Claim and bind owner on initial-owner profile.
  const firstRun = store.claimNext()!;
  assert.equal(firstRun.profileConfig?.model, 'model-v1');
  assert.equal(firstRun.executionProfile?.profileName, 'Initial Owner Profile');
  const worktreeDir = join(root, 'wt');
  await mkdir(worktreeDir, { recursive: true });
  store.updateTask(task.id, { worktree: worktreeDir });
  store.bindRunThread(firstRun, 'real-native-session-v1');
  store.finishRun(firstRun.id, 'completed');

  // Edit AND THEN DELETE the profile that created the owner!
  store.upsertExecutionProfile(
    {
      name: 'Edited Profile',
      agentKind: 'codex',
      providerId: 'codex',
      model: 'model-v2',
      effort: 'high',
      capabilities: ['coordination', 'backend', 'fullstack', 'research', 'review'],
    },
    'initial-owner',
  );
  store.deleteExecutionProfile('initial-owner');
  assert.deepEqual(store.settings().executionProfiles, []);

  // Existing work STILL keeps its ownerRunId, native session, backend, provider, model, effort, and historical snapshot!
  const continued = store.run('dev', project.id, task.profile, store.task(task.id));
  assert.equal(continued.resumeThreadId, 'real-native-session-v1');
  assert.equal(continued.agentKind, 'codex');
  assert.equal(continued.profileConfig?.providerId, 'codex');
  assert.equal(continued.profileConfig?.model, 'model-v1');
  assert.equal(continued.profileConfig?.effort, 'low');
  assert.equal(continued.executionProfile?.profileName, 'Initial Owner Profile');
  store.finishRun(continued.id, 'completed');

  // Meanwhile, a NEW Task cannot claim while profiles are deleted.
  const msg2 = store.addMessage(project.id, 'user', 'Second work', 'implement');
  const task2 = store.createTask({
    projectId: project.id,
    repoId: repo.id,
    sourceMessageId: msg2.id,
    title: 'Second work',
    spec: 'Spec 2',
    acceptance: ['Done'],
    dependencies: [],
    kind: 'backend',
    complexity: 'normal',
    priority: 0,
  });
  assert.equal(
    store.explainScheduling(project.id).tasks.find((item) => item.taskId === task2.id)?.reasons[0]?.code,
    'missingProfile',
  );

  // Add a fresh v3 profile and explicitly reassign task 1 -> old owner is fenced!
  store.upsertExecutionProfile({
    id: 'new-owner-v3',
    name: 'New Owner V3',
    agentKind: 'codex',
    providerId: 'codex',
    model: 'model-v3',
    effort: 'medium',
    capabilities: ['coordination', 'backend', 'fullstack', 'research', 'review'],
  });
  const collaborations = new Collaborations(store, join(root, 'collab'));
  const oldCollab = await collaborations.create(firstRun, {
    requestKey: 'before-reassign',
    objective: 'Old owner helper',
    mode: 'read',
  });
  assert.equal(oldCollab.status, 'queued');

  await engine.reassign(task.id, { source: 'user', reason: 'handoff' });
  const reassigned = store.task(task.id);
  assert.equal(reassigned.ownerRunId, undefined);
  assert.equal(reassigned.devThreadId, undefined);
  assert.equal(reassigned.ownerProfile, undefined);
  assert.equal(reassigned.ownerEpoch, 1);
  assert.equal(store.get('collaboration', oldCollab.id)?.status, 'cancelled');

  // Late bindRunThread or collaboration call from the old owner (ownerEpoch 0) is fenced!
  store.bindRunThread(firstRun, 'zombie-thread');
  assert.equal(store.task(task.id).ownerRunId, undefined);
  assert.equal(store.task(task.id).devThreadId, undefined);
  await assert.rejects(
    collaborations.create(firstRun, {
      requestKey: 'after-reassign',
      objective: 'Should be rejected',
      mode: 'read',
    }),
    (err: unknown) => err instanceof Fault && err.status === 409,
  );

  // New owner claims using the new v3 profile!
  const freshOwner = store.run('dev', project.id, task.profile, store.task(task.id));
  assert.equal(freshOwner.ownerEpoch, 1);
  assert.equal(freshOwner.profileConfig?.model, 'model-v3');
  assert.equal(freshOwner.executionProfile?.profileName, 'New Owner V3');
  assert.equal(freshOwner.resumeThreadId, undefined);
  // Historical run snapshot from firstRun remains readable!
  assert.equal(store.get('run', firstRun.id)?.executionProfile?.profileName, 'Initial Owner Profile');
  assert.equal(store.get('run', firstRun.id)?.profileConfig?.model, 'model-v1');
});

test('interrupted temporary collaborator resumes its pinned session and profile even after the original execution profile is deleted', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'phantom-collab-resume-'));
  const store = new Store(join(root, 'state.sqlite'));
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  store.saveExecutionProfiles([
    {
      id: 'owner-prof',
      name: 'Owner Primary',
      agentKind: 'codex',
      providerId: 'codex',
      model: 'gpt-owner',
      effort: 'medium',
      capabilities: ['coordination', 'backend'],
    },
    {
      id: 'collab-prof',
      name: 'Pinned Research Helper',
      agentKind: 'omp',
      providerId: 'native-omp',
      model: 'omp-helper-v1',
      effort: 'low',
      capabilities: ['research'],
    },
  ]);
  const project = store.createProject('Collab Resume', '');
  const repo = store.createRepo({
    projectId: project.id,
    name: 'repo',
    path: join(root, 'repo'),
    github: 'fixture/collab-resume',
    defaultBranch: 'main',
    authorized: true,
  });
  store.patchRepo(repo.id, { enabled: true, devLimit: 4 });
  const msg = store.addMessage(project.id, 'user', 'Build feature', 'implement');
  const task = store.createTask({
    projectId: project.id,
    repoId: repo.id,
    sourceMessageId: msg.id,
    title: 'Feature with collaborator',
    spec: 'Spec',
    acceptance: ['Done'],
    dependencies: [],
    kind: 'backend',
    complexity: 'normal',
    priority: 0,
  });
  const ownerRun = store.claimNext()!;
  store.updateTask(task.id, { worktree: join(root, 'wt') });
  store.bindRunThread(ownerRun, 'owner-thread-1');

  const collaborations = new Collaborations(store, join(root, 'collab'));
  const assignment = await collaborations.create(ownerRun, {
    requestKey: 'research-resume-1',
    objective: 'Inspect migration invariants',
    mode: 'read',
    profileId: 'collab-prof',
  });
  const initialCollabRun = store.run('dev', project.id, assignment.profile, store.task(task.id), {
    purpose: 'collaboration',
    responsibility: 'collaborator',
    requestedCapability: 'research',
    preferredProfileId: 'collab-prof',
    collaborationId: assignment.id,
    workspacePath: join(root, 'collab-wt'),
  });
  store.put('run', initialCollabRun.id, {
    ...initialCollabRun,
    threadId: 'pinned-collab-session-v1',
    status: 'interrupted',
  });
  collaborations.update(assignment.id, {
    runId: initialCollabRun.id,
    worktree: join(root, 'collab-wt'),
    base: 'base-sha',
    status: 'failed',
  });

  // Delete ALL execution profiles so dynamic re-resolution would fail with 409 execution_profile_missing.
  store.saveExecutionProfiles([]);
  assert.deepEqual(store.settings().executionProfiles, []);

  // Retry via executeCollaboration: must reuse pinned native session/backend/model/executionProfile!
  let resumedRun: any;
  let passedThreadId: string | undefined;
  let passedModel: string | undefined;
  const host: any = {
    store,
    workspaces: { root: join(root, 'collab') },
    active: new Map(),
    track: <T>(p: Promise<T>) => p,
    withAgent: async (run: any, fn: any) => {
      resumedRun = run;
      const fakeAgent = {
        thread: async (opts: any) => {
          passedThreadId = opts.threadId;
          passedModel = opts.profile.model;
          return opts.threadId;
        },
        turn: async () => 'Collaborator resumed cleanly',
      };
      return await fn(fakeAgent, new AbortController().signal);
    },
    saveThread: (run: any, threadId: string) => store.bindRunThread(run, threadId),
    onTurn: () => () => {},
  };

  const completed = await executeCollaboration(
    host,
    ownerRun,
    store.get('collaboration', assignment.id)!,
    new AbortController().signal,
  );
  assert.equal(completed.status, 'completed');
  assert.equal(completed.result, 'Collaborator resumed cleanly');
  assert.equal(resumedRun.resumeThreadId, 'pinned-collab-session-v1');
  assert.equal(passedThreadId, 'pinned-collab-session-v1');
  assert.equal(resumedRun.agentKind, 'omp');
  assert.equal(resumedRun.profileConfig?.providerId, 'native-omp');
  assert.equal(passedModel, 'omp-helper-v1');
  assert.equal(resumedRun.executionProfile?.profileName, 'Pinned Research Helper');
});

test('provider deletion is blocked while an unfinished idle task owner references that custom Codex provider', async (t) => {
  const { store, request } = await httpFixture(t);
  const createdProvider = await request('POST', '/providers', {
    name: 'Idle Owner Provider',
    baseUrl: 'https://idle-owner.example.test/v1',
    apiKey: 'secret-idle-owner',
  });
  assert.equal(createdProvider.statusCode, 200);
  const providerId = createdProvider.json().id as string;

  const project = store.createProject('Provider Continuity', '');
  const repo = store.createRepo({
    projectId: project.id,
    name: 'repo',
    path: '/provider-continuity',
    github: 'fixture/provider-continuity',
    defaultBranch: 'main',
    authorized: true,
  });
  store.patchRepo(repo.id, { enabled: true });
  store.saveExecutionProfiles([
    {
      id: 'custom-owner',
      name: 'Custom Owner',
      agentKind: 'codex',
      providerId,
      model: 'custom-model',
      effort: 'low',
      customModel: true,
      capabilities: ['backend'],
    },
  ]);
  const msg = store.addMessage(project.id, 'user', 'Build work', 'implement');
  const task = store.createTask({
    projectId: project.id,
    repoId: repo.id,
    sourceMessageId: msg.id,
    title: 'Idle task using custom provider',
    spec: 'Spec',
    acceptance: ['Works'],
    dependencies: [],
    kind: 'backend',
    complexity: 'normal',
    priority: 0,
  });
  const ownerRun = store.claimNext()!;
  store.updateTask(task.id, { worktree: '/tmp/provider-wt', stage: 'reviewing' });
  store.bindRunThread(ownerRun, 'custom-provider-thread');
  store.finishRun(ownerRun.id, 'completed');
  assert.equal(store.activeRuns().length, 0);

  // Switch future execution profiles away from the custom provider so only the unfinished idle task references it.
  store.saveExecutionProfiles([
    {
      id: 'official-codex',
      name: 'Official Codex',
      agentKind: 'codex',
      providerId: 'codex',
      model: 'gpt-6-astra',
      effort: 'medium',
      capabilities: ['coordination', 'backend', 'review'],
    },
  ]);

  const blockedDelete = await request('DELETE', `/providers/${providerId}`);
  assert.equal(blockedDelete.statusCode, 409);
  assert.match(blockedDelete.json().error, /未完成工作/);

  // Once the task completes, the provider can be deleted cleanly.
  store.updateTask(task.id, { stage: 'done' });
  const allowedDelete = await request('DELETE', `/providers/${providerId}`);
  assert.equal(allowedDelete.statusCode, 200);
});

test('legacy OMP project migration ignores Codex-only secondaryReviewProfile and unconfigured profiles fail check and runtime', async (t) => {
  const { store, request } = await httpFixture(t);
  const project = store.createProject('Legacy OMP', '');
  const settings: any = {
    ...store.settings(),
    defaultAgent: 'omp',
    ompProfiles: {
      pm: { providerId: 'native-omp', model: 'omp-main', effort: 'medium' },
      backend: { providerId: 'native-omp', model: 'omp-main', effort: 'medium' },
      frontend: { providerId: 'native-omp', model: 'omp-main', effort: 'medium' },
      fullstack: { providerId: 'native-omp', model: 'omp-main', effort: 'medium' },
      complex: { providerId: 'native-omp', model: 'omp-main', effort: 'medium' },
      review: { providerId: 'native-omp', model: 'omp-main', effort: 'medium' },
    },
    secondaryReviewProfile: { providerId: 'codex', model: 'gpt-5.4-codex', effort: 'high' },
  };
  const legacyOmpProject: any = {
    ...project,
    agentSelection: { mode: 'inherit' },
    profileModes: {
      pm: 'inherit',
      backend: 'inherit',
      frontend: 'inherit',
      fullstack: 'inherit',
      complex: 'inherit',
      review: 'inherit',
    },
    secondaryReviewProfile: { providerId: 'codex', model: 'gpt-5.4-legacy-codex', effort: 'high' },
  };
  const migrated = migrateLegacyProjectExecutionProfiles(legacyOmpProject, settings);
  assert.equal(migrated.executionProfileMode, 'inherit');
  assert.equal(migrated.executionProfiles, undefined);

  // Explicit OMP override project still ignores legacy Codex-only secondaryReviewProfile.
  const migratedOverride = migrateLegacyProjectExecutionProfiles(
    { ...legacyOmpProject, agentSelection: { mode: 'override', agent: 'omp' } },
    settings,
  );
  assert.equal(migratedOverride.executionProfileMode, 'override');
  assert.equal(
    migratedOverride.executionProfiles?.some((p) => p.model === 'gpt-5.4-legacy-codex'),
    false,
    'legacy Codex secondaryReviewProfile must never be stamped with agentKind omp',
  );

  // POST /api/execution-profiles/check rejects unconfigured config-required placeholders even with customModel: true.
  const checkUnconfigured = await request('POST', '/execution-profiles/check', {
    name: 'Bad Placeholder',
    agentKind: 'omp',
    providerId: 'config-required',
    model: 'config-required',
    effort: 'config-required',
    customModel: true,
    capabilities: ['coordination'],
  });
  assert.equal(checkUnconfigured.statusCode, 400);

  // Fresh unconfigured store running through Engine.withAgent fails with structured execution_profile_missing.
  const freshDir = await mkdtemp(join(tmpdir(), 'phantom-fresh-seed-'));
  const freshStore = new Store(join(freshDir, 'state.sqlite'));
  const freshWs = new Workspaces(freshDir, freshStore);
  const freshEngine = new Engine(freshStore, new GitHub(freshStore), freshWs, freshDir);
  t.after(async () => {
    await freshEngine.stop();
    freshStore.close();
    await rm(freshDir, { recursive: true, force: true });
  });
  const freshProj = freshStore.createProject('Unconfigured', '');
  const seedRun = freshStore.run('pm', freshProj.id, 'pm');
  await assert.rejects(
    (freshEngine as any).withAgent(seedRun, async () => 'should not run'),
    (err: unknown) =>
      err instanceof Fault &&
      err.status === 409 &&
      err.descriptor?.code === 'execution_profile_missing',
  );
});
