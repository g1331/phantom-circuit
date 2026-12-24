import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_SANDBOX_POLICY,
  effectiveSandboxPolicy,
  isForbiddenSandboxEnvKey,
  type SandboxPolicy,
  type SandboxProbeReport,
} from '../src/shared/sandbox.ts';
import { dockerSandboxConfigSchema, sandboxPolicySchema } from '../src/server/schemas.ts';
import {
  assertSandboxForExecution,
  buildDockerRunArgs,
  probeSandboxes,
  rewriteMcpUrlForContainer,
  runInSandbox,
  SANDBOX_TMPFS_SPEC,
  type SandboxExec,
} from '../src/server/sandbox.ts';
import { Fault, Store } from '../src/server/store.ts';
import { Workspaces } from '../src/server/workspaces.ts';
import { GitHub, type GhResult } from '../src/server/github.ts';
import { Engine } from '../src/server/engine.ts';
import { Previews } from '../src/server/preview.ts';
import { createApp } from '../src/server/app.ts';
import { runDoctor, type DoctorDependencies } from '../src/server/doctor.ts';
import { applyAuthorityHold, buildControlPlaneSnapshot } from '../src/server/control-plane.ts';
import { GitHubFollowUps } from '../src/server/github-follow-ups.ts';
import { FollowUps } from '../src/server/follow-ups.ts';
import { Codex } from '../src/server/codex.ts';
import { command } from '../src/server/process.ts';
import { seedGitRepo } from './git-fixture.ts';
import { until } from './dev-fixture.ts';

function dockerAvailableReport(version = '27.3.1'): SandboxProbeReport {
  return {
    backends: [
      {
        mode: 'worktree',
        available: true,
        detail: 'Host Git worktree isolation available (non-container boundary)',
      },
      {
        mode: 'docker',
        available: true,
        version,
        detail: `Docker Engine ${version} available`,
      },
    ],
    checkedAt: '2026-12-24T08:00:00.000Z',
  };
}

function dockerUnavailableReport(detail = 'Docker CLI not found on PATH'): SandboxProbeReport {
  return {
    backends: [
      {
        mode: 'worktree',
        available: true,
        detail: 'Host Git worktree isolation available (non-container boundary)',
      },
      {
        mode: 'docker',
        available: false,
        detail,
      },
    ],
    checkedAt: '2026-12-24T08:00:00.000Z',
  };
}

test('sandbox policy schema validates Docker config and rejects forbidden secret extraEnvKeys', () => {
  assert.deepEqual(effectiveSandboxPolicy(undefined), DEFAULT_SANDBOX_POLICY);

  const valid = sandboxPolicySchema.parse({
    mode: 'docker',
    requireForAuto: true,
    docker: {
      image: 'ghcr.io/phantom-org/runner:24-alpine',
      network: 'none',
      memoryLimit: '2g',
      cpuLimit: '1.5',
      readOnlyRoot: true,
      extraEnvKeys: ['NODE_ENV', 'CUSTOM_TEST_FLAG', 'NODE_ENV'],
    },
  });
  assert.equal(valid.mode, 'docker');
  assert.deepEqual(valid.docker?.extraEnvKeys, ['NODE_ENV', 'CUSTOM_TEST_FLAG']);

  // Docker mode without docker config must fail.
  assert.equal(sandboxPolicySchema.safeParse({ mode: 'docker' }).success, false);

  // Forbidden secret and execution-hijack env keys must be rejected.
  const forbiddenKeys = [
    'GH_TOKEN',
    'GITHUB_TOKEN',
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'AWS_SECRET_ACCESS_KEY',
    'NPM_TOKEN',
    'PHANTOM_MCP_TOKEN',
    'PHANTOM_MCP_URL',
    'MY_SERVICE_TOKEN',
    'DB_PASSWORD',
    'PRIVATE_KEY',
    'LD_PRELOAD',
    'NODE_OPTIONS',
    'SSH_AUTH_SOCK',
    'DOCKER_HOST',
    'CODEX_HOME',
    'CLAUDE_CONFIG_DIR',
    'PATH',
    'HOME',
    'USERPROFILE',
    'SHELL',
    'COMSPEC',
    'GIT_SSH_COMMAND',
    'GIT_ASKPASS',
    'SSH_ASKPASS',
    'GIT_EXEC_PATH',
    'GH_CONFIG_DIR',
    'ACP_CONFIG_DIR',
    'XDG_CONFIG_HOME',
    'NODE_EXTRA_CA_CERTS',
    'PYTHONSTARTUP',
    'PERL5LIB',
    'RUBYLIB',
    'ELECTRON_RUN_AS_NODE',
    'NETRC',
  ];
  for (const key of forbiddenKeys) {
    assert.equal(isForbiddenSandboxEnvKey(key), true, `expected ${key} to be forbidden`);
    const parsed = dockerSandboxConfigSchema.safeParse({
      image: 'node:24-alpine',
      network: 'none',
      extraEnvKeys: [key],
    });
    assert.equal(parsed.success, false, `expected schema to reject extraEnvKeys: [${key}]`);
  }

  // Safe non-secret keys remain allowed.
  for (const safeKey of ['CI', 'NODE_ENV', 'CUSTOM_FLAG', 'RUST_BACKTRACE', 'PLAYWRIGHT_HEADLESS']) {
    assert.equal(isForbiddenSandboxEnvKey(safeKey), false, `expected ${safeKey} to be allowed`);
  }

  // Invalid images, networks, memory limits, and CPU limits are rejected.
  for (const badImage of ['', '--privileged', 'node:24; rm -rf /', 'bad/img/..:tag', 'img with space']) {
    assert.equal(
      dockerSandboxConfigSchema.safeParse({ image: badImage, network: 'none' }).success,
      false,
      `expected image ${JSON.stringify(badImage)} to fail`,
    );
  }
  assert.equal(
    dockerSandboxConfigSchema.safeParse({ image: 'node:24-alpine', network: 'host' }).success,
    false,
  );
  for (const badMem of ['0m', '-1g', 'unlimited', '2g --privileged', '512']) {
    assert.equal(
      dockerSandboxConfigSchema.safeParse({
        image: 'node:24-alpine',
        network: 'none',
        memoryLimit: badMem,
      }).success,
      false,
      `expected memoryLimit ${badMem} to fail`,
    );
  }
  for (const badCpu of ['0', '-1', '500', '2 --cap-add=ALL', 'nan']) {
    assert.equal(
      dockerSandboxConfigSchema.safeParse({
        image: 'node:24-alpine',
        network: 'none',
        cpuLimit: badCpu,
      }).success,
      false,
      `expected cpuLimit ${badCpu} to fail`,
    );
  }
});

test('buildDockerRunArgs enforces container hardening, mount mode, MCP injection, and env allowlist', () => {
  const worktree = '/var/lib/phantom/.phantom/workspaces/repo-1/task-42';

  // Writable container with readOnlyRoot, limits, bridge network, and Linux MCP host-gateway
  const linuxArgs = buildDockerRunArgs({
    config: {
      image: 'node:24-alpine',
      network: 'bridge',
      memoryLimit: '1g',
      cpuLimit: '2',
      readOnlyRoot: true,
      extraEnvKeys: ['CUSTOM_MODE'],
    },
    worktreePath: worktree,
    command: ['/bin/sh', '-c', 'npm test'],
    writable: true,
    platform: 'linux',
    mcpEndpoint: { url: 'http://127.0.0.1:45123/mcp', token: 'ephemeral-token-abc' },
    env: {
      CI: 'true',
      NODE_ENV: 'test',
      CUSTOM_MODE: 'strict',
      UNLISTED_VAR: 'should-not-pass',
      GH_TOKEN: 'ghp_supersecret123456',
      GITHUB_TOKEN: 'ghp_anothersecret1234',
      OPENAI_API_KEY: 'sk-secret-openai-key',
      ANTHROPIC_API_KEY: 'sk-ant-secret-key',
    },
    dataDir: '/var/lib/phantom/.phantom',
    forbiddenHostPaths: [
      '/var/lib/phantom/.phantom/workspaces/repo-1',
      '/var/lib/phantom/.phantom/workspaces/repo-1/mirror.git',
    ],
  });

  assert.deepEqual(linuxArgs.slice(0, 7), [
    'run',
    '--rm',
    '--init',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--network',
    'bridge',
  ]);
  assert.ok(linuxArgs.includes('--memory'));
  assert.equal(linuxArgs[linuxArgs.indexOf('--memory') + 1], '1g');
  assert.ok(linuxArgs.includes('--cpus'));
  assert.equal(linuxArgs[linuxArgs.indexOf('--cpus') + 1], '2');
  assert.ok(linuxArgs.includes('--read-only'));
  assert.equal(linuxArgs[linuxArgs.indexOf('--tmpfs') + 1], SANDBOX_TMPFS_SPEC);

  // Exactly one volume mount pointing strictly to the task worktree as :rw
  const mountIndices = linuxArgs
    .map((arg, index) => (arg === '-v' || arg === '--volume' || arg === '--mount' ? index : -1))
    .filter((index) => index >= 0);
  assert.deepEqual(mountIndices, [linuxArgs.indexOf('-v')]);
  assert.equal(linuxArgs[mountIndices[0] + 1], `${worktree}:/workspace:rw`);
  assert.equal(linuxArgs[linuxArgs.indexOf('--workdir') + 1], '/workspace');

  // Linux adds host-gateway and rewrites 127.0.0.1 -> host.docker.internal
  assert.ok(linuxArgs.includes('--add-host=host.docker.internal:host-gateway'));
  assert.ok(linuxArgs.includes('PHANTOM_MCP_URL=http://host.docker.internal:45123/mcp'));
  assert.ok(linuxArgs.includes('PHANTOM_MCP_TOKEN=ephemeral-token-abc'));

  // Only allowlisted safe + extraEnvKeys are injected; secrets and unlisted vars never leak
  assert.ok(linuxArgs.includes('CI=true'));
  assert.ok(linuxArgs.includes('NODE_ENV=test'));
  assert.ok(linuxArgs.includes('CUSTOM_MODE=strict'));
  const serialized = linuxArgs.join(' ');
  assert.equal(serialized.includes('UNLISTED_VAR'), false);
  assert.equal(serialized.includes('GH_TOKEN'), false);
  assert.equal(serialized.includes('GITHUB_TOKEN'), false);
  assert.equal(serialized.includes('OPENAI_API_KEY'), false);
  assert.equal(serialized.includes('ANTHROPIC_API_KEY'), false);
  assert.equal(serialized.includes('ghp_supersecret'), false);
  assert.equal(serialized.includes('sk-secret'), false);

  // Read-only container on Windows with network=none and no readOnlyRoot
  const winWorktree = 'C:\\Users\\dev\\.phantom\\workspaces\\repo-1\\task-99';
  const winArgs = buildDockerRunArgs({
    config: { image: 'node:24-alpine', network: 'none' },
    worktreePath: winWorktree,
    command: ['npm', 'run', 'check'],
    writable: false,
    platform: 'win32',
    mcpEndpoint: { url: 'http://localhost:45123/mcp', token: 'ephemeral-win' },
  });
  assert.equal(winArgs[winArgs.indexOf('--network') + 1], 'none');
  assert.equal(winArgs[winArgs.indexOf('-v') + 1], `${winWorktree}:/workspace:ro`);
  assert.equal(winArgs.includes('--read-only'), false);
  assert.equal(winArgs.includes('--add-host=host.docker.internal:host-gateway'), false);
  assert.ok(winArgs.includes('PHANTOM_MCP_URL=http://host.docker.internal:45123/mcp'));
  assert.ok(winArgs.includes('PHANTOM_MCP_TOKEN=ephemeral-win'));

  // Non-loopback MCP endpoints are rejected
  assert.throws(() => rewriteMcpUrlForContainer('https://evil.example.com/mcp'), Fault);
  assert.throws(() => rewriteMcpUrlForContainer('file:///etc/passwd'), Fault);
});

test('buildDockerRunArgs blocks host credential, mirror, parent workspace, dataDir, and injection paths', () => {
  const baseConfig = { image: 'node:24-alpine', network: 'none' as const };
  const dataDir = '/srv/phantom-data';
  const forbiddenHostPaths = [
    `${dataDir}/workspaces`,
    `${dataDir}/workspaces/repo-1`,
    `${dataDir}/workspaces/repo-1/mirror.git`,
  ];

  const dangerousPaths = [
    '',
    '   ',
    '/',
    'C:\\',
    'relative/task-1',
    '--privileged',
    '/home/alice/.ssh',
    '/home/alice/.ssh/keys',
    '/home/alice/.config',
    '/home/alice/.config/gh',
    'C:\\Users\\alice\\.ssh',
    'C:\\Users\\alice\\.config',
    'C:\\Users\\alice\\.config\\gh',
    'C:\\Users\\alice\\AppData',
    'C:\\Users\\alice\\AppData\\Roaming',
    'C:\\Users\\alice\\AppData\\Roaming\\GitHub CLI',
    'C:\\Users\\alice\\AppData\\Local',
    'C:\\Users\\alice\\AppData\\Local\\Temp',
    'C:\\Users\\alice\\AppData\\Local\\GitHub CLI',
    '/home/alice/.phantom',
    '/home/alice/.phantom/secrets',
    '/home/alice/.phantom/workspaces',
    '/home/alice/.phantom/workspaces/repo-1',
    '/home/alice/.phantom/workspaces/repo-1/mirror.git',
    '/home/alice/.phantom/workspaces/repo-1/task-1/.git',
    '/home/alice/.phantom/workspaces/repo-1/task-1/../mirror.git',
    '/tmp/ws/task-1:/etc:rw',
    'C:\\ws\\task-1:/etc:rw',
    '\\\\server\\share\\task-1',
    homedir(),
    dataDir,
    `${dataDir}/secrets`,
    `${dataDir}/workspaces`,
    `${dataDir}/workspaces/repo-1`,
    `${dataDir}/workspaces/repo-1/mirror.git`,
  ];

  for (const badPath of dangerousPaths) {
    assert.throws(
      () =>
        buildDockerRunArgs({
          config: baseConfig,
          worktreePath: badPath,
          command: ['echo', 'ok'],
          writable: false,
          dataDir,
          forbiddenHostPaths,
        }),
      Fault,
      `expected dangerous mount path ${JSON.stringify(badPath)} to be rejected`,
    );
  }

  // Non-.phantom dataDir MUST enforce workspaces depth < 3 even without forbiddenHostPaths
  assert.throws(
    () =>
      buildDockerRunArgs({
        config: baseConfig,
        worktreePath: `${dataDir}/workspaces/repo-1`,
        command: ['echo', 'ok'],
        writable: false,
        dataDir,
      }),
    Fault,
  );
  const allowedUnderCustomDataDir = buildDockerRunArgs({
    config: baseConfig,
    worktreePath: `${dataDir}/workspaces/repo-1/task-1`,
    command: ['echo', 'ok'],
    writable: false,
    dataDir,
  });
  assert.ok(
    allowedUnderCustomDataDir.includes(`${dataDir}/workspaces/repo-1/task-1:/workspace:ro`),
  );
});

test('runInSandbox rejects symlink/junction mount escapes and fails closed on Docker exit 125 / daemon errors', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'phantom-sandbox-symlink-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const sensitiveSsh = join(root, '.ssh');
  const sensitiveMirror = join(root, 'workspaces', 'repo-1', 'mirror.git');
  const benignWorktree = join(root, 'workspaces', 'repo-1', 'task-1');
  await mkdir(sensitiveSsh, { recursive: true });
  await mkdir(sensitiveMirror, { recursive: true });
  await mkdir(benignWorktree, { recursive: true });

  const linkToSsh = join(root, 'workspaces', 'repo-1', 'task-link-ssh');
  const linkToBenign = join(root, 'workspaces', 'repo-1', 'task-link-benign');
  const linkParentToMirror = join(root, 'workspaces', 'repo-1', 'parent-link-mirror');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  await symlink(sensitiveSsh, linkToSsh, linkType);
  await symlink(benignWorktree, linkToBenign, linkType);
  await symlink(sensitiveMirror, linkParentToMirror, linkType);

  const dockerPolicy: SandboxPolicy = {
    mode: 'docker',
    requireForAuto: true,
    docker: { image: 'node:24-alpine', network: 'none' },
  };

  let dockerInvoked = false;
  const trackingExec: SandboxExec = async () => {
    dockerInvoked = true;
    return { code: 0, stdout: 'ok', stderr: '' };
  };

  // Direct symlink/junction targeting ~/.ssh or a benign dir must be rejected before docker runs.
  for (const escapePath of [linkToSsh, linkToBenign, join(linkParentToMirror, 'nested-child')]) {
    await assert.rejects(
      () =>
        runInSandbox(
          dockerPolicy,
          {
            worktreePath: escapePath,
            command: 'npm test',
            writable: true,
            dataDir: root,
          },
          trackingExec,
          dockerAvailableReport(),
        ),
      Fault,
      `expected symlink/junction path ${escapePath} to be rejected`,
    );
  }
  assert.equal(dockerInvoked, false);

  // Docker exit code 125 (daemon/image/mount error) must fail closed with 409 sandbox_unavailable.
  await assert.rejects(
    () =>
      runInSandbox(
        dockerPolicy,
        {
          worktreePath: benignWorktree,
          command: 'npm test',
          writable: true,
          dataDir: root,
        },
        async () => ({
          code: 125,
          stdout: '',
          stderr: 'docker: Error response from daemon: pull access denied for missing-image',
        }),
        dockerAvailableReport(),
      ),
    (error: unknown) =>
      error instanceof Fault &&
      error.status === 409 &&
      error.descriptor?.code === 'sandbox_unavailable',
  );

  // Daemon-unreachable stderr on non-zero exit must also fail closed with 409 sandbox_unavailable.
  await assert.rejects(
    () =>
      runInSandbox(
        dockerPolicy,
        {
          worktreePath: benignWorktree,
          command: 'npm test',
          writable: true,
          dataDir: root,
        },
        async () => ({
          code: 1,
          stdout: '',
          stderr: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock',
        }),
        dockerAvailableReport(),
      ),
    (error: unknown) =>
      error instanceof Fault &&
      error.status === 409 &&
      error.descriptor?.code === 'sandbox_unavailable',
  );

  // Ordinary failing test inside container (exit 1 without daemon error) remains normal test result.
  const testFail = await runInSandbox(
    dockerPolicy,
    {
      worktreePath: benignWorktree,
      command: 'npm test',
      writable: true,
      dataDir: root,
    },
    async () => ({
      code: 1,
      stdout: 'AssertionError: expected 2 to equal 3',
      stderr: '',
    }),
    dockerAvailableReport(),
  );
  assert.equal(testFail.code, 1);
  assert.equal(testFail.mode, 'docker');
});

test('probeSandboxes distinguishes available Docker, missing binary, and stopped daemon', async () => {
  const available = await probeSandboxes(async (binary, args) => {
    assert.equal(binary, 'docker');
    assert.deepEqual(args, ['version', '--format', '{{.Server.Version}}']);
    return { code: 0, stdout: '27.4.0\n', stderr: '' };
  });
  const wt = available.backends.find((b) => b.mode === 'worktree')!;
  const dockerOk = available.backends.find((b) => b.mode === 'docker')!;
  assert.equal(wt.available, true);
  assert.match(wt.detail, /non-container/i);
  assert.equal(dockerOk.available, true);
  assert.equal(dockerOk.version, '27.4.0');

  const missingBinary = await probeSandboxes(async () => {
    const err = new Error('spawn docker ENOENT') as NodeJS.ErrnoException;
    err.code = 'ENOENT';
    throw err;
  });
  const dockerMissing = missingBinary.backends.find((b) => b.mode === 'docker')!;
  assert.equal(dockerMissing.available, false);
  assert.match(dockerMissing.detail, /not found/i);

  const daemonStopped = await probeSandboxes(async () => ({
    code: 1,
    stdout: '',
    stderr:
      'Cannot connect to the Docker daemon at unix:///var/run/docker.sock (token=ghp_1234567890abcdef1234567890). Is the docker daemon running?',
  }));
  const dockerStopped = daemonStopped.backends.find((b) => b.mode === 'docker')!;
  assert.equal(dockerStopped.available, false);
  assert.match(dockerStopped.detail, /daemon unavailable/i);
  assert.equal(dockerStopped.detail.includes('ghp_1234567890abcdef1234567890'), false);
});

test('assertSandboxForExecution and runInSandbox fail closed without silent host fallback', async () => {
  const dockerPolicy: SandboxPolicy = {
    mode: 'docker',
    requireForAuto: true,
    docker: { image: 'node:24-alpine', network: 'none' },
  };
  const autoGuardWorktreePolicy: SandboxPolicy = {
    mode: 'worktree',
    requireForAuto: true,
  };

  // Default / unset policy runs in worktree mode without probing Docker.
  let probeCalls = 0;
  const defaultResolution = await assertSandboxForExecution(
    { id: 'repo-default' },
    {
      isAutoMaintenance: true,
      probe: async () => {
        probeCalls++;
        return dockerUnavailableReport();
      },
    },
  );
  assert.equal(defaultResolution.mode, 'worktree');
  assert.equal(probeCalls, 0);

  // requireForAuto + worktree allows non-auto execution, but rejects auto maintenance with 409.
  const manualAllowed = await assertSandboxForExecution(
    { id: 'repo-auto', sandboxPolicy: autoGuardWorktreePolicy },
    { isAutoMaintenance: false },
  );
  assert.equal(manualAllowed.mode, 'worktree');

  await assert.rejects(
    () =>
      assertSandboxForExecution(
        { id: 'repo-auto', sandboxPolicy: autoGuardWorktreePolicy },
        { isAutoMaintenance: true },
      ),
    (error: unknown) =>
      error instanceof Fault &&
      error.status === 409 &&
      error.descriptor?.code === 'sandbox_required_for_auto',
  );

  // mode: docker + unavailable Docker fails closed with 409 sandbox_unavailable; exec NEVER runs command.
  let hostFallbackExecuted = false;
  const neverRunExec: SandboxExec = async (binary, args) => {
    if (binary === 'docker' && args[0] === 'version') {
      return { code: 127, stdout: '', stderr: 'docker: command not found' };
    }
    hostFallbackExecuted = true;
    return { code: 0, stdout: 'SHOULD_NOT_RUN', stderr: '' };
  };
  await assert.rejects(
    () =>
      runInSandbox(
        dockerPolicy,
        {
          worktreePath: '/tmp/ws/repo-1/task-1',
          command: 'npm test',
          writable: true,
        },
        neverRunExec,
      ),
    (error: unknown) =>
      error instanceof Fault &&
      error.status === 409 &&
      error.descriptor?.code === 'sandbox_unavailable',
  );
  assert.equal(hostFallbackExecuted, false);

  // mode: docker + available Docker dispatches `docker run ...` with hardened flags.
  const invocations: { binary: string; args: string[] }[] = [];
  const dockerRunResult = await runInSandbox(
    dockerPolicy,
    {
      worktreePath: '/tmp/ws/repo-1/task-1',
      command: 'npm test',
      writable: true,
    },
    async (binary, args) => {
      invocations.push({ binary, args });
      return { code: 0, stdout: 'container tests passed\n', stderr: '' };
    },
    dockerAvailableReport(),
  );
  assert.equal(dockerRunResult.mode, 'docker');
  assert.equal(dockerRunResult.code, 0);
  assert.equal(dockerRunResult.stdout, 'container tests passed\n');
  assert.equal(invocations.length, 1);
  assert.equal(invocations[0].binary, 'docker');
  assert.ok(invocations[0].args.includes('--cap-drop=ALL'));
  assert.ok(invocations[0].args.includes('/tmp/ws/repo-1/task-1:/workspace:rw'));
  assert.deepEqual(invocations[0].args.slice(-4), ['node:24-alpine', '/bin/sh', '-c', 'npm test']);
});

test('Workspaces.verify runs inside Docker sandbox when configured and fails closed when unavailable', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'phantom-sandbox-verify-'));
  const { source } = await seedGitRepo(root, {
    'value.txt': 'v1\n',
  });
  const store = new Store(join(root, 'db.sqlite'));
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  const project = store.createProject('SandboxVerify', '');
  const repo = store.createRepo({
    projectId: project.id,
    name: 'source',
    path: source,
    github: 'fixture/source',
    defaultBranch: 'main',
    authorized: true,
  });
  store.patchRepo(repo.id, {
    enabled: true,
    commands: { install: '', build: 'npm run build', test: 'npm test', start: '', port: 3000 },
  });
  const message = store.addMessage(project.id, 'user', 'Implement change', 'implement');
  store.updateMessage(message.id, { status: 'completed', draftStatus: 'completed' });
  const task = store.createTask({
    projectId: project.id,
    repoId: repo.id,
    sourceMessageId: message.id,
    title: 'Sandbox validation check',
    spec: 'Verify command execution routes to Docker',
    acceptance: ['Validation runs in Docker'],
    dependencies: [],
    kind: 'backend',
    complexity: 'normal',
    priority: 0,
  });

  const dockerCalls: { binary: string; args: string[] }[] = [];
  let dockerOnline = true;
  let probeCount = 0;
  let dockerExitCode = 0;
  let dockerStderr = '';
  const ws = new Workspaces(join(root, 'workspaces'), store, {
    sandboxProbe: async () => {
      probeCount++;
      return dockerOnline
        ? dockerAvailableReport('27.3.1')
        : dockerUnavailableReport('daemon stopped');
    },
    sandboxExec: async (binary, args) => {
      dockerCalls.push({ binary, args });
      return { code: dockerExitCode, stdout: 'ok in docker\n', stderr: dockerStderr };
    },
  });

  const prepared = await ws.prepare(task);
  const base = await ws.git(prepared.worktree!, ['rev-parse', 'HEAD']);
  store.updateTask(task.id, { base });
  await writeFile(join(prepared.worktree!, 'value.txt'), 'v2\n');
  const mirror = join(ws.root, repo.id, 'mirror.git');
  await command('git', ['config', 'user.name', 'Phantom Test'], mirror);
  await command('git', ['config', 'user.email', 'test@example.invalid'], mirror);
  const { head } = await ws.finalize(store.task(task.id));
  store.updateTask(task.id, { head });

  // Configure Docker sandbox on repo
  store.saveRepoSandboxPolicy(repo.id, {
    mode: 'docker',
    requireForAuto: true,
    docker: {
      image: 'node:24-alpine',
      network: 'none',
      memoryLimit: '1g',
      cpuLimit: '1',
      readOnlyRoot: true,
    },
  });

  const evidence = await ws.verify(store.task(task.id));
  assert.equal(evidence.length, 2);
  assert.equal(probeCount, 1, 'verify() should probe Docker once, not redundantly per command');
  assert.equal(evidence[0].command, 'npm run build');
  assert.equal(evidence[0].exitCode, 0);
  assert.match(evidence[0].output, /ok in docker/);
  assert.equal(evidence[1].command, 'npm test');
  assert.equal(evidence[1].exitCode, 0);
  assert.equal(dockerCalls.length, 2);
  for (const call of dockerCalls) {
    assert.equal(call.binary, 'docker');
    assert.ok(call.args.includes('--cap-drop=ALL'));
    assert.ok(call.args.includes('--security-opt=no-new-privileges'));
    assert.ok(call.args.includes('--read-only'));
    assert.equal(call.args.join(' ').includes('mirror.git'), false);
    assert.ok(call.args.includes(`${prepared.worktree!}:/workspace:rw`));
  }

  // Docker exit code 125 during verify MUST fail closed as sandbox_unavailable, not failing test evidence!
  dockerExitCode = 125;
  dockerStderr = 'docker: Error response from daemon: image not found';
  await assert.rejects(
    () => ws.verify(store.task(task.id)),
    (error: unknown) =>
      error instanceof Fault &&
      error.status === 409 &&
      error.descriptor?.code === 'sandbox_unavailable',
  );
  dockerExitCode = 0;
  dockerStderr = '';

  // Now simulate Docker going offline: verify MUST fail closed with 409 sandbox_unavailable, never falling back!
  const callsBeforeOffline = dockerCalls.length;
  dockerOnline = false;
  await assert.rejects(
    () => ws.verify(store.task(task.id)),
    (error: unknown) =>
      error instanceof Fault &&
      error.status === 409 &&
      error.descriptor?.code === 'sandbox_unavailable',
  );
  assert.equal(dockerCalls.length, callsBeforeOffline);

  // An auto-maintenance Task on a worktree repo with requireForAuto=true MUST fail closed with sandbox_required_for_auto!
  store.saveRepoSandboxPolicy(repo.id, { mode: 'worktree', requireForAuto: true });
  store.updateTask(task.id, {
    maintenanceOrigin: {
      kind: 'issue',
      repoId: repo.id,
      projectId: project.id,
      ruleId: 'rule-1',
      ruleName: 'Auto Rule',
      authorizationVersionId: 'ver-1',
      policyVersion: 1,
      candidateId: 'cand-1',
      observationId: 'obs-1',
      candidateKey: `${repo.id}:issue:1`,
      candidateRevision: 'rev-1',
      selector: 'ready-for-agent',
      minimumAgeMinutes: 0,
      scope: 'docs',
      sourceAgeMinutes: 5,
      url: 'https://github.com/fixture/source/issues/1',
      actor: { id: 1, login: 'human', kind: 'user' },
    },
  });
  await assert.rejects(
    () => ws.verify(store.task(task.id)),
    (error: unknown) =>
      error instanceof Fault &&
      error.status === 409 &&
      error.descriptor?.code === 'sandbox_required_for_auto',
  );
});

test('M3 auto maintenance fails closed on sandbox_required_for_auto and sandbox_unavailable without fallback', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'phantom-sandbox-m3-'));
  const { source } = await seedGitRepo(root, { 'index.cjs': 'module.exports = 1;\n' });
  const store = new Store(join(root, 'db.sqlite'));
  const project = store.createProject('AutoSandbox', '');
  store.saveProjectAgentSelection(project.id, { mode: 'override', agent: 'codex' });
  const repo = store.createRepo({
    projectId: project.id,
    name: 'source',
    path: source,
    github: 'fixture/source',
    defaultBranch: 'main',
    authorized: true,
  });
  store.patchRepo(repo.id, { enabled: true });

  const issuePayload = {
    id: 5500,
    node_id: 'I_sandbox_55',
    number: 55,
    title: 'Fix typo in docs',
    body: 'Please fix the typo within scope.',
    html_url: 'https://github.com/fixture/source/issues/55',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    state: 'open',
    user: { id: 99, login: 'human-author', type: 'User' },
    assignees: [],
    labels: [{ name: 'ready-for-agent' }],
  };

  class StubGitHub extends GitHub {
    override async gh(args: string[]): Promise<GhResult> {
      if (args[1]?.includes('/issues?')) {
        return { stdout: JSON.stringify([issuePayload]), stderr: '', code: 0 };
      }
      return { stdout: '[]', stderr: '', code: 0 };
    }
    override async syncStatus() {}
    override async api<T = any>(): Promise<T> {
      return [] as T;
    }
  }

  let agentStarted = false;
  class TrackingCodex extends Codex {
    override async start() {
      agentStarted = true;
    }
    override async stop() {}
    override async thread() {
      agentStarted = true;
      return 'thread-1';
    }
    override async turn() {
      agentStarted = true;
      return 'done';
    }
  }

  let dockerOnline = false;
  const ws = new Workspaces(join(root, 'workspaces'), store);
  const engine = new Engine(store, new StubGitHub(store), ws, root, () => new TrackingCodex(), {
    sandboxProbe: async () =>
      dockerOnline ? dockerAvailableReport() : dockerUnavailableReport('Docker daemon stopped'),
  });
  t.after(async () => {
    await engine.stop();
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  // Case 1: requireForAuto=true while mode='worktree' -> fail closed with sandbox_required_for_auto
  store.saveRepoSandboxPolicy(repo.id, {
    mode: 'worktree',
    requireForAuto: true,
  });
  engine.maintenance.save(repo.id, {
    expectedVersion: 0,
    name: 'Auto Issue Rule',
    mode: 'auto',
    kind: 'issue',
    selector: 'ready-for-agent',
    minimumAgeMinutes: 0,
    scope: 'Fix small docs typos',
  });

  await engine.maintenance.refresh(repo.id);
  await engine.maintenance.pump(false);

  const page1 = engine.maintenance.page(repo.id);
  assert.equal(page1.observations.length, 1);
  assert.equal(page1.observations[0].wouldAccept, false);
  assert.equal(page1.observations[0].execution, 'observation_only');
  assert.equal(page1.observations[0].executionCode, 'sandbox_required_for_auto');
  assert.ok(page1.observations[0].holdReasons.some((r) => r.includes('容器沙箱')));
  assert.equal(store.list('task').length, 0);
  assert.equal(agentStarted, false);

  // Case 2: Switch to mode='docker' while Docker daemon is stopped -> fail closed with sandbox_unavailable
  store.saveRepoSandboxPolicy(repo.id, {
    mode: 'docker',
    requireForAuto: true,
    docker: { image: 'node:24-alpine', network: 'none' },
  });

  await engine.maintenance.refresh(repo.id);
  await engine.maintenance.pump(false);

  const page2 = engine.maintenance.page(repo.id);
  const dockerUnavailableObs = page2.observations.find(
    (item) => item.executionCode === 'sandbox_unavailable',
  );
  assert.ok(dockerUnavailableObs, 'expected observation with sandbox_unavailable hold');
  assert.equal(dockerUnavailableObs.wouldAccept, false);
  assert.equal(dockerUnavailableObs.execution, 'observation_only');
  assert.equal(store.list('task').length, 0);
  assert.equal(agentStarted, false);

  // Case 3: An existing Task in ready/developing on a docker repo when Docker goes offline
  // MUST pause with sandbox_unavailable on develop without calling any agent!
  const userMsg = store.addMessage(project.id, 'user', 'Run task', 'implement');
  store.updateMessage(userMsg.id, { status: 'completed', draftStatus: 'completed' });
  const dockerTask = store.createTask({
    projectId: project.id,
    repoId: repo.id,
    sourceMessageId: userMsg.id,
    title: 'Docker-only work',
    spec: 'Must fail closed when Docker is unavailable',
    acceptance: ['Never falls back to host'],
    dependencies: [],
    kind: 'backend',
    complexity: 'normal',
    priority: 0,
  });

  await engine.start();
  await engine.tick();
  await until(
    () =>
      store.task(dockerTask.id).control === 'paused' &&
      store.task(dockerTask.id).blockedDescriptor?.code === 'sandbox_unavailable',
    'docker task paused with sandbox_unavailable',
  );
  const heldTask = store.task(dockerTask.id);
  assert.equal(heldTask.control, 'paused');
  assert.equal(heldTask.blockedDescriptor?.code, 'sandbox_unavailable');
  assert.equal(agentStarted, false);

  // Attempting to resume while Docker is still offline MUST fail closed with 409 sandbox_unavailable
  await assert.rejects(
    () => engine.resume(dockerTask.id, undefined, { source: 'user', reason: 'retry' }),
    (error: unknown) =>
      error instanceof Fault &&
      error.status === 409 &&
      error.descriptor?.code === 'sandbox_unavailable',
  );
  assert.equal(store.task(dockerTask.id).control, 'paused');

  // Case 4: Pre-queued auto observation holds cleanly as 'unavailable' on pump() when Docker goes offline
  // Stop engine timer so Case 4 drives refresh() -> pump() deterministically without tick() racing.
  await engine.stop();
  dockerOnline = true;
  await engine.maintenance.refresh(repo.id);
  const queuedObs = store
    .list('maintenanceObservation')
    .find((obs) => obs.execution === 'queued');
  assert.ok(queuedObs, 'expected queued observation while Docker is online');

  // Now Docker stops BEFORE pump dispatches the queued observation
  dockerOnline = false;
  await engine.maintenance.pump(false);
  const heldObs = store.get('maintenanceObservation', queuedObs.id)!;
  assert.equal(heldObs.execution, 'unavailable');
  assert.equal(heldObs.executionCode, 'sandbox_unavailable');
  assert.equal(agentStarted, false);

  // Explicit retry while Docker is still offline also fails closed with 409 sandbox_unavailable
  await assert.rejects(
    () => engine.maintenance.retry(repo.id, heldObs.id),
    (error: unknown) =>
      error instanceof Fault &&
      error.status === 409 &&
      error.descriptor?.code === 'sandbox_unavailable',
  );
  assert.equal(agentStarted, false);

  // Case 5: Control-plane convergence — sandbox holds preserve authorityCode audit reason,
  // preserve pausedByUser: true, surface as high attention, and hold GitHubFollowUps.reply cleanly.
  const controlEvent = store.taskEvents(dockerTask.id).findLast((ev) => ev.control);
  assert.equal(controlEvent?.control?.reason, 'sandbox_unavailable');
  assert.equal(store.list('incident').length, 0, 'sandbox hold must not create spurious Incidents');

  const cpSnapshot = buildControlPlaneSnapshot(store, project.id);
  const sandboxAttention = cpSnapshot.attention.find((item) => item.taskId === dockerTask.id);
  assert.ok(sandboxAttention, 'sandbox-held Task must appear in control-plane attention');
  assert.equal(sandboxAttention.severity, 'high');
  assert.equal(sandboxAttention.code, 'sandbox_unavailable');

  // User pause is unconditionally preserved even if a sandbox hold error arrives
  store.control(dockerTask.id, 'pause', { source: 'user', reason: 'manual_user_pause' });
  const userPausedHold = applyAuthorityHold(store, {}, store.task(dockerTask.id), {
    error: new Fault('容器沙箱不可用', 409, { code: 'sandbox_unavailable' }),
    phase: 'continue',
    reason: 'maintenance_authority_invalid',
  });
  assert.equal(userPausedHold.handled, true);
  assert.equal(userPausedHold.disposition, 'user_pause');
  assert.equal(store.task(dockerTask.id).pausedByUser, true);

  // Non-user-paused Task held by oncall updates cleanly to sandbox_unavailable without spurious Incident
  const oncallTask = store.createTask({
    projectId: project.id,
    repoId: repo.id,
    sourceMessageId: userMsg.id,
    title: 'Oncall sandbox hold',
    spec: 'Verify rerun_validation sandbox hold',
    acceptance: ['Holds cleanly'],
    dependencies: [],
    kind: 'backend',
    complexity: 'normal',
    priority: 0,
  });
  store.updateTaskControl(
    oncallTask.id,
    { control: 'paused', pausedByUser: false, blocked: '正式验证未通过，开发正在排查' },
    'pause',
    { source: 'host', reason: 'oncall' },
  );
  const oncallHold = applyAuthorityHold(store, {}, store.task(oncallTask.id), {
    error: new Fault('容器沙箱不可用', 409, { code: 'sandbox_unavailable' }),
    phase: 'continue',
    reason: 'maintenance_authority_invalid',
  });
  assert.equal(oncallHold.handled, true);
  assert.equal(oncallHold.disposition, 'authority_held');
  assert.equal(store.task(oncallTask.id).blockedDescriptor?.code, 'sandbox_unavailable');
  assert.equal(store.task(oncallTask.id).pausedByUser, false);
  assert.equal(store.list('incident').length, 0);

  // GitHubFollowUps.reply(id, false) holds cleanly on sandbox_required_for_auto without throwing
  store.saveRepoSandboxPolicy(repo.id, { mode: 'worktree', requireForAuto: true });
  const rule = engine.maintenance.rules(repo.id)[0];
  const obs = store.list('maintenanceObservation')[0];
  const cand = store.get('maintenanceCandidate', obs.candidateId)!;
  store.updateTask(oncallTask.id, {
    stage: 'done',
    control: 'active',
    maintenanceOrigin: {
      kind: 'issue',
      repoId: repo.id,
      projectId: project.id,
      ruleId: rule.ruleId,
      ruleName: rule.name,
      authorizationVersionId: rule.id,
      policyVersion: rule.version,
      candidateId: cand.id,
      observationId: obs.id,
      candidateKey: obs.candidateKey ?? `${repo.id}:issue:55`,
      candidateRevision: cand.revision,
      selector: rule.selector,
      minimumAgeMinutes: rule.minimumAgeMinutes,
      scope: rule.scope,
      sourceAgeMinutes: obs.sourceAgeMinutes,
      url: cand.url,
      actor: cand.actor ?? { id: 99, login: 'human-author', kind: 'user' },
      issue: {
        number: 55,
        databaseId: cand.databaseId ?? 5500,
        nodeId: cand.nodeId ?? 'I_sandbox_55',
        url: cand.url,
        title: cand.title,
      },
    },
  });
  const followUp = new FollowUps(store).receive(oncallTask.id, {
    source: 'github',
    kind: 'comment',
    nativeId: 'comment-sandbox-hold-1',
    revision: 'rev-1',
    author: 'human-author',
    body: 'Thanks!',
    replyIssue: 55,
  });
  store.put('followUp', followUp.id, {
    ...followUp,
    status: 'resolved',
    disposition: { action: 'ignore', reason: 'Acknowledged', at: new Date().toISOString() },
    reply: { status: 'pending' },
  });
  await new GitHubFollowUps(store, new StubGitHub(store)).reply(followUp.id, false);
  assert.equal(store.get('followUp', followUp.id)?.reply?.status, 'pending');
});

test('HTTP /api/sandbox/probe, PUT /api/repos/:id/sandbox persistence, and runDoctor sandbox check', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'phantom-sandbox-http-'));
  const dbPath = join(dir, 'phantom.sqlite');
  const store = new Store(dbPath);
  const ws = new Workspaces(join(dir, 'workspaces'), store);
  const engine = new Engine(store, new GitHub(store), ws, dir);
  const app = createApp(store, engine, new Previews(store, ws), 4317, undefined, undefined, {
    probeSandboxes: async () => dockerAvailableReport('27.5.0'),
  });
  t.after(async () => {
    await app.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const project = store.createProject('SandboxHttp', '');
  const repo = store.createRepo({
    projectId: project.id,
    name: 'demo',
    path: join(dir, 'demo-repo'),
    github: 'fixture/demo',
    defaultBranch: 'main',
    authorized: true,
  });

  // Unauthenticated probe is rejected (401)
  const unauthed = await app.inject({
    url: '/api/sandbox/probe',
    headers: { host: '127.0.0.1:4317' },
  });
  assert.equal(unauthed.statusCode, 401);

  const session = await app.inject({
    url: '/api/session',
    headers: { host: '127.0.0.1:4317' },
  });
  const cookie = String(session.headers['set-cookie']).split(';')[0];
  const { csrf } = session.json<{ csrf: string }>();
  const getHeaders = { host: '127.0.0.1:4317', cookie };
  const writeHeaders = { ...getHeaders, 'x-phantom-csrf': csrf };

  // GET /api/sandbox/probe returns report
  const probeRes = await app.inject({ url: '/api/sandbox/probe', headers: getHeaders });
  assert.equal(probeRes.statusCode, 200);
  const report = probeRes.json<SandboxProbeReport>();
  assert.equal(report.backends.find((b) => b.mode === 'worktree')?.available, true);
  assert.equal(report.backends.find((b) => b.mode === 'docker')?.available, true);
  assert.equal(report.backends.find((b) => b.mode === 'docker')?.version, '27.5.0');

  // PUT /api/repos/:id/sandbox requires CSRF
  const noCsrf = await app.inject({
    method: 'PUT',
    url: `/api/repos/${repo.id}/sandbox`,
    headers: getHeaders,
    payload: { mode: 'worktree', requireForAuto: true },
  });
  assert.equal(noCsrf.statusCode, 403);

  // Rejects secret extraEnvKeys with 400
  const badSecret = await app.inject({
    method: 'PUT',
    url: `/api/repos/${repo.id}/sandbox`,
    headers: writeHeaders,
    payload: {
      mode: 'docker',
      requireForAuto: true,
      docker: {
        image: 'node:24-alpine',
        network: 'none',
        extraEnvKeys: ['OPENAI_API_KEY'],
      },
    },
  });
  assert.equal(badSecret.statusCode, 400);

  // PATCH /api/repos/:id also accepts valid sandboxPolicy and rejects invalid ones
  const patchBad = await app.inject({
    method: 'PATCH',
    url: `/api/repos/${repo.id}`,
    headers: writeHeaders,
    payload: {
      sandboxPolicy: {
        mode: 'docker',
        docker: { image: 'node:24-alpine', network: 'none', extraEnvKeys: ['GH_TOKEN'] },
      },
    },
  });
  assert.equal(patchBad.statusCode, 400);

  const patchOk = await app.inject({
    method: 'PATCH',
    url: `/api/repos/${repo.id}`,
    headers: writeHeaders,
    payload: {
      sandboxPolicy: { mode: 'worktree', requireForAuto: true },
    },
  });
  assert.equal(patchOk.statusCode, 200);
  assert.deepEqual(patchOk.json().sandboxPolicy, { mode: 'worktree', requireForAuto: true });

  // Saves valid Docker policy via PUT /api/repos/:id/sandbox and persists across Store close/reopen
  const policy: SandboxPolicy = {
    mode: 'docker',
    requireForAuto: true,
    docker: {
      image: 'node:24-alpine',
      network: 'bridge',
      memoryLimit: '2g',
      cpuLimit: '2',
      readOnlyRoot: true,
      extraEnvKeys: ['NODE_ENV'],
    },
  };
  const savedRes = await app.inject({
    method: 'PUT',
    url: `/api/repos/${repo.id}/sandbox`,
    headers: writeHeaders,
    payload: policy,
  });
  assert.equal(savedRes.statusCode, 200);
  assert.deepEqual(savedRes.json().sandboxPolicy, policy);

  // Reopen SQLite Store directly and verify persistence
  const reopened = new Store(dbPath);
  try {
    assert.deepEqual(reopened.repo(repo.id).sandboxPolicy, policy);
  } finally {
    reopened.close();
  }

  // Verify runDoctor sandbox check: pass when Docker available, warn (never fail) when unavailable
  const root = join('/workspace', 'repo');
  const dataDir = join('/home', 'user', '.phantom');
  const files: Record<string, string | true> = {
    [join(root, 'dist', 'index.html')]: '<!doctype html>',
    [dataDir]: true,
    [join(dataDir, 'phantom.sqlite')]: true,
    [join(dataDir, 'config.json')]: JSON.stringify({ port: 4317 }),
  };
  const baseDeps = (dockerAvailable: boolean): DoctorDependencies => ({
    nodeVersion: 'v24.19.0',
    platform: 'linux',
    exec: async (cmd, args) => {
      if (cmd === 'git' && args[0] === '--version')
        return { code: 0, stdout: 'git version 2.45.2\n', stderr: '' };
      if (cmd === 'gh' && args[0] === '--version')
        return { code: 0, stdout: 'gh version 2.83.1\n', stderr: '' };
      if (cmd === 'gh' && args[0] === 'auth')
        return { code: 0, stdout: 'Logged in to github.com\n', stderr: '' };
      if (cmd === 'omp' && args[0] === '--version')
        return { code: 0, stdout: 'omp/19.1.0\n', stderr: '' };
      if (cmd === 'codex' && args[0] === '--version')
        return { code: 0, stdout: 'codex-cli 0.172.0\n', stderr: '' };
      if (cmd === 'docker' && args[0] === 'version') {
        return dockerAvailable
          ? { code: 0, stdout: '27.3.1\n', stderr: '' }
          : { code: 127, stdout: '', stderr: 'docker: command not found' };
      }
      return { code: 1, stdout: '', stderr: `unexpected command: ${cmd}` };
    },
    pathExists: async (target) => target in files,
    readFile: async (target) => {
      const value = files[target];
      if (typeof value !== 'string') throw new Error(`ENOENT: ${target}`);
      return value;
    },
  });

  const doctorWithDocker = await runDoctor({
    dataDir,
    projectRoot: root,
    deps: baseDeps(true),
  });
  const passCheck = doctorWithDocker.checks.find((c) => c.id === 'sandbox')!;
  assert.equal(passCheck.status, 'pass');
  assert.match(passCheck.detail, /worktree available/i);
  assert.match(passCheck.detail, /docker 27\.3\.1/);
  assert.equal(doctorWithDocker.ok, true);
  assert.equal(doctorWithDocker.status, 'ok');

  const doctorWithoutDocker = await runDoctor({
    dataDir,
    projectRoot: root,
    deps: baseDeps(false),
  });
  const warnCheck = doctorWithoutDocker.checks.find((c) => c.id === 'sandbox')!;
  assert.equal(warnCheck.status, 'warn');
  assert.match(warnCheck.detail, /worktree available/i);
  assert.match(warnCheck.detail, /docker unavailable/i);
  assert.equal(doctorWithoutDocker.ok, true, 'missing Docker must never fail doctor');
  assert.equal(doctorWithoutDocker.status, 'warn');
});
