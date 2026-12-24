import { spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { HarnessInstance } from '../shared/harnesses.ts';
import { AcpBackend } from './acp.ts';
import { ClaudeCodeBackend } from './claude.ts';
import { Codex } from './codex.ts';
import { OmpBackend } from './omp.ts';
import { bounded, redact } from './redaction.ts';
import { probeSandboxes } from './sandbox.ts';
import type { SandboxProbeReport } from '../shared/sandbox.ts';

export type DoctorCheckStatus = 'pass' | 'warn' | 'fail';

export interface DoctorCheck {
  id: string;
  label: string;
  status: DoctorCheckStatus;
  detail: string;
  hint?: string;
}

export interface DoctorReport {
  ok: boolean;
  status: 'ok' | 'warn' | 'fail';
  checkedAt: string;
  platform: NodeJS.Platform;
  dataDir: string;
  checks: DoctorCheck[];
}

export interface DoctorExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface DoctorProbeSummary {
  models: number;
  allowance?: string;
  version?: string;
  protocol?: string;
  protocolVersion?: number;
}

export interface DoctorDependencies {
  nodeVersion?: string;
  platform?: NodeJS.Platform;
  exec?: (cmd: string, args: string[], timeoutMs?: number) => Promise<DoctorExecResult>;
  pathExists?: (target: string) => Promise<boolean>;
  readFile?: (target: string) => Promise<string>;
  probeOmp?: () => Promise<DoctorProbeSummary>;
  probeCodex?: () => Promise<DoctorProbeSummary>;
  probeSandbox?: () => Promise<SandboxProbeReport>;
  probeClaude?: (instance?: HarnessInstance) => Promise<DoctorProbeSummary>;
  probeAcp?: (instance: {
    binaryPath: string;
    args?: string[];
    configDir?: string;
    env?: Record<string, string>;
  }) => Promise<DoctorProbeSummary>;
}

export interface DoctorOptions {
  dataDir?: string;
  projectRoot?: string;
  probeAgents?: boolean;
  harnesses?: HarnessInstance[];
  deps?: DoctorDependencies;
}

const configSchema = z.object({ port: z.number().int().min(1024).max(65535) });

async function runSpawn(
  binary: string,
  args: string[],
  timeoutMs: number,
): Promise<DoctorExecResult & { errnoCode?: string }> {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    const child = spawn(binary, args, {
      windowsHide: true,
      stdio: 'pipe',
      shell: false,
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      resolve({ code: 124, stdout, stderr: `Timed out running ${binary}` });
    }, timeoutMs);
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.once('error', (error: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code: error.code === 'ENOENT' ? 127 : 1,
        stdout,
        stderr: error.message,
        errnoCode: error.code,
      });
    });
    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

async function defaultExec(
  cmd: string,
  args: string[],
  timeoutMs = 15000,
): Promise<DoctorExecResult> {
  const first = await runSpawn(cmd, args, timeoutMs);
  if (
    process.platform === 'win32' &&
    (first.errnoCode === 'ENOENT' || first.errnoCode === 'EINVAL')
  ) {
    // npm-installed shims (for example codex.cmd) need cmd.exe on Windows without DEP0190 shell:true.
    const fallback = await runSpawn('cmd.exe', ['/d', '/s', '/c', cmd, ...args], timeoutMs);
    return { code: fallback.code, stdout: fallback.stdout, stderr: fallback.stderr };
  }
  return { code: first.code, stdout: first.stdout, stderr: first.stderr };
}

async function defaultPathExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function defaultProbeOmp(): Promise<DoctorProbeSummary> {
  const dir = await mkdtemp(join(tmpdir(), 'phantom-doctor-omp-'));
  const cwd = join(dir, 'workspace');
  const dataDir = join(dir, 'data');
  await mkdir(cwd, { recursive: true });
  const backend = new OmpBackend({ dataDir });
  try {
    const result = await backend.probe({ cwd, dataDir, allowedTools: [] });
    return { models: result.models.length, allowance: result.allowance?.status };
  } finally {
    await backend.dispose().catch(() => {});
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function defaultProbeCodex(): Promise<DoctorProbeSummary> {
  const backend = new Codex();
  try {
    const result = await backend.probe();
    return { models: result.models.length, allowance: result.allowance?.status };
  } finally {
    await backend.dispose().catch(() => {});
  }
}

async function defaultProbeClaude(instance?: HarnessInstance): Promise<DoctorProbeSummary> {
  const backend = new ClaudeCodeBackend({
    binaryPath: instance?.binaryPath,
    args: instance?.args,
    configDir: instance?.configDir,
    env: instance?.env,
  });
  try {
    const result = await backend.probe();
    return {
      models: result.models.length,
      allowance: result.allowance?.status,
      version: result.version,
      protocol: result.protocol,
    };
  } finally {
    await backend.dispose().catch(() => {});
  }
}

async function defaultProbeAcp(instance: {
  binaryPath: string;
  args?: string[];
  configDir?: string;
  env?: Record<string, string>;
}): Promise<DoctorProbeSummary> {
  const backend = new AcpBackend({
    binaryPath: instance.binaryPath,
    args: instance.args,
    configDir: instance.configDir,
    env: instance.env,
  });
  try {
    const result = await backend.probe();
    return {
      models: result.models.length,
      allowance: result.allowance?.status,
      version: result.version,
      protocol: result.protocol,
      protocolVersion: result.protocolVersion,
    };
  } finally {
    await backend.dispose().catch(() => {});
  }
}

function firstLine(text: string): string {
  const clean = redact(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  return clean ? bounded(clean, 240) : '';
}

function sanitizeOutput(text: string): string {
  return bounded(redact(text.trim()), 240);
}

/**
 * Runs read-only environment diagnostics against Node, git, GitHub CLI, agent runtimes,
 * built UI assets, and the configured data directory without modifying runtime state.
 */
export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const deps = options.deps ?? {};
  const nodeVersion = deps.nodeVersion ?? process.version;
  const platform = deps.platform ?? process.platform;
  const exec = deps.exec ?? defaultExec;
  const pathExists = deps.pathExists ?? defaultPathExists;
  const readText = deps.readFile ?? ((target: string) => readFile(target, 'utf8'));
  const probeOmp = deps.probeOmp ?? defaultProbeOmp;
  const probeCodex = deps.probeCodex ?? defaultProbeCodex;
  const probeSandbox =
    deps.probeSandbox ??
    (deps.exec
      ? () =>
          probeSandboxes(async (cmd, args, opts) => {
            const result = await exec(cmd, args, opts?.timeoutMs);
            return { ...result, truncated: false };
          })
      : () => probeSandboxes());
  const probeClaude = deps.probeClaude ?? defaultProbeClaude;
  const probeAcp = deps.probeAcp ?? defaultProbeAcp;
  const dataDir = options.dataDir ?? join(homedir(), '.phantom');
  const projectRoot = options.projectRoot ?? process.cwd();
  const checks: DoctorCheck[] = [];

  const major = Number(nodeVersion.replace(/^v/i, '').split('.')[0] ?? 0);
  checks.push(
    Number.isFinite(major) && major >= 24
      ? { id: 'node', label: 'Node.js runtime', status: 'pass', detail: nodeVersion }
      : {
          id: 'node',
          label: 'Node.js runtime',
          status: 'fail',
          detail: `${nodeVersion} (< 24.0.0)`,
          hint: 'Install Node.js >= 24.0.0',
        },
  );

  const gitVersion = await exec('git', ['--version']);
  checks.push(
    gitVersion.code === 0
      ? {
          id: 'git',
          label: 'Git CLI',
          status: 'pass',
          detail: firstLine(gitVersion.stdout) || 'git available',
        }
      : {
          id: 'git',
          label: 'Git CLI',
          status: 'fail',
          detail: sanitizeOutput(gitVersion.stderr || gitVersion.stdout || 'git not found'),
          hint: 'Install Git and ensure git is on PATH',
        },
  );

  const ghVersion = await exec('gh', ['--version']);
  if (ghVersion.code !== 0) {
    checks.push({
      id: 'gh',
      label: 'GitHub CLI & auth',
      status: 'fail',
      detail: sanitizeOutput(ghVersion.stderr || ghVersion.stdout || 'gh not found'),
      hint: 'Install GitHub CLI (gh) and run gh auth login',
    });
  } else {
    const auth = await exec('gh', ['auth', 'status']);
    const ver = firstLine(ghVersion.stdout) || 'gh installed';
    if (auth.code === 0) {
      checks.push({
        id: 'gh',
        label: 'GitHub CLI & auth',
        status: 'pass',
        detail: `${ver}; authenticated`,
      });
    } else {
      const reason = sanitizeOutput(auth.stderr || auth.stdout || 'not authenticated');
      checks.push({
        id: 'gh',
        label: 'GitHub CLI & auth',
        status: 'warn',
        detail: `${ver}; auth check failed (${reason})`,
        hint: 'Run gh auth login to enable GitHub sync',
      });
    }
  }

  const [ompVer, codexVer, claudeVer, opencodeVer] = await Promise.all([
    exec('omp', ['--version']),
    exec('codex', ['--version']),
    exec('claude', ['--version']),
    exec('opencode', ['--version']),
  ]);
  const ompOk = ompVer.code === 0;
  const codexOk = codexVer.code === 0;
  const claudeOk = claudeVer.code === 0;
  const opencodeOk = opencodeVer.code === 0;

  let ompDetail = ompOk
    ? firstLine(ompVer.stdout) || 'omp available'
    : sanitizeOutput(ompVer.stderr || ompVer.stdout || 'omp not found');
  let ompProbeFailed = false;
  if (ompOk && options.probeAgents) {
    try {
      const probe = await probeOmp();
      ompDetail += `; probe OK (${probe.models} models, allowance=${probe.allowance ?? 'unknown'})`;
    } catch (error) {
      ompProbeFailed = true;
      ompDetail += `; probe failed (${sanitizeOutput(error instanceof Error ? error.message : String(error))})`;
    }
  }

  let codexDetail = codexOk
    ? firstLine(codexVer.stdout) || 'codex available'
    : sanitizeOutput(codexVer.stderr || codexVer.stdout || 'codex not found');
  let codexProbeFailed = false;
  if (codexOk && options.probeAgents) {
    try {
      const probe = await probeCodex();
      codexDetail += `; probe OK (${probe.models} models, allowance=${probe.allowance ?? 'unknown'})`;
    } catch (error) {
      codexProbeFailed = true;
      codexDetail += `; probe failed (${sanitizeOutput(error instanceof Error ? error.message : String(error))})`;
    }
  }

  let claudeDetail = claudeOk
    ? firstLine(claudeVer.stdout) || 'claude available'
    : sanitizeOutput(claudeVer.stderr || claudeVer.stdout || 'claude not found');
  let claudeProbeFailed = false;
  if (claudeOk && options.probeAgents) {
    try {
      const probe = await probeClaude();
      claudeDetail += `; probe OK (${probe.models} models, auth=${probe.allowance ?? 'unknown'})`;
    } catch (error) {
      claudeProbeFailed = true;
      claudeDetail += `; probe failed (${sanitizeOutput(error instanceof Error ? error.message : String(error))})`;
    }
  }

  const configuredHarnesses = (options.harnesses ?? []).filter(
    (h) => h.enabled && (!h.builtIn || h.driver === 'acp'),
  );
  const customChecks: DoctorCheck[] = [];
  let anyCustomOk = false;
  const hasExplicitOpencodeAcp = configuredHarnesses.some(
    (h) => h.driver === 'acp' && (h.binaryPath ?? '').toLowerCase().includes('opencode'),
  );

  for (const harness of configuredHarnesses) {
    const bin =
      harness.binaryPath?.trim() ||
      (harness.driver === 'acp' ? 'opencode' : harness.driver);
    const ver = await exec(bin, ['--version']);
    const installed = ver.code === 0;
    if (installed) anyCustomOk = true;
    let detail = installed
      ? firstLine(ver.stdout) || `${bin} available`
      : sanitizeOutput(ver.stderr || ver.stdout || `${bin} not found`);
    let probeFailed = false;
    let acpProbePassed = false;
    if (options.probeAgents && (installed || harness.driver === 'acp')) {
      try {
        if (harness.driver === 'acp') {
          const probe = await probeAcp({
            binaryPath: bin,
            args: harness.args ?? ['acp'],
            configDir: harness.configDir,
            env: harness.env,
          });
          anyCustomOk = true;
          acpProbePassed = true;
          detail = `${probe.version || detail}; ACP v${probe.protocolVersion ?? 1} handshake OK`;
        } else if (harness.driver === 'claude') {
          const probe = await probeClaude(harness);
          detail += `; probe OK (${probe.models} models, auth=${probe.allowance ?? 'unknown'})`;
        }
      } catch (error) {
        probeFailed = true;
        detail += `; probe failed (${sanitizeOutput(error instanceof Error ? error.message : String(error))})`;
      }
    }
    customChecks.push({
      id: `harness-${harness.id}`,
      label: `Harness: ${harness.name} (${harness.driver})`,
      status: (installed || acpProbePassed) && !probeFailed ? 'pass' : 'warn',
      detail,
    });
  }

  const anyAgentInstalled = ompOk || codexOk || claudeOk || opencodeOk || anyCustomOk;
  checks.push({
    id: 'agent-omp',
    label: 'Agent runtime: omp',
    status: ompOk ? (ompProbeFailed ? 'warn' : 'pass') : anyAgentInstalled ? 'warn' : 'fail',
    detail: ompDetail,
    ...(!ompOk ? { hint: 'Install omp CLI or rely on another installed harness' } : {}),
  });
  checks.push({
    id: 'agent-codex',
    label: 'Agent runtime: codex',
    status: codexOk ? (codexProbeFailed ? 'warn' : 'pass') : anyAgentInstalled ? 'warn' : 'fail',
    detail: codexDetail,
    ...(!codexOk ? { hint: 'Install Codex CLI or rely on another installed harness' } : {}),
  });
  if (claudeOk) {
    checks.push({
      id: 'agent-claude',
      label: 'Agent runtime: claude',
      status: claudeProbeFailed ? 'warn' : 'pass',
      detail: claudeDetail,
    });
  }
  if (opencodeOk && !hasExplicitOpencodeAcp) {
    let opencodeDetail = firstLine(opencodeVer.stdout) || 'opencode available';
    let opencodeProbeFailed = false;
    if (options.probeAgents) {
      try {
        const probe = await probeAcp({ binaryPath: 'opencode', args: ['acp'] });
        opencodeDetail += `; ACP v${probe.protocolVersion ?? 1} handshake OK (${probe.version ?? 'opencode'})`;
      } catch (error) {
        opencodeProbeFailed = true;
        opencodeDetail += `; ACP probe failed (${sanitizeOutput(error instanceof Error ? error.message : String(error))})`;
      }
    }
    checks.push({
      id: 'agent-acp-opencode',
      label: 'Agent runtime: opencode (ACP)',
      status: opencodeProbeFailed ? 'warn' : 'pass',
      detail: opencodeDetail,
    });
  }
  checks.push(...customChecks);

  const sandboxReport = await probeSandbox();
  const dockerBackend = sandboxReport.backends.find((backend) => backend.mode === 'docker');
  checks.push(
    dockerBackend?.available
      ? {
          id: 'sandbox',
          label: 'Execution sandbox',
          status: 'pass',
          detail: `worktree available (non-container); docker ${dockerBackend.version ?? 'available'}`,
        }
      : {
          id: 'sandbox',
          label: 'Execution sandbox',
          status: 'warn',
          detail: `worktree available (non-container); docker unavailable (${sanitizeOutput(dockerBackend?.detail ?? 'not detected')})`,
          hint: 'Install and start Docker to enable container-isolated execution and fail-closed auto-mode sandboxing',
        },
  );

  const distIndex = join(projectRoot, 'dist', 'index.html');
  const distBuilt = await pathExists(distIndex);
  checks.push(
    distBuilt
      ? { id: 'build', label: 'Web UI build', status: 'pass', detail: 'dist/index.html present' }
      : {
          id: 'build',
          label: 'Web UI build',
          status: 'warn',
          detail: 'dist/index.html missing',
          hint: 'Run npm run build before npm start',
        },
  );

  const dirExists = await pathExists(dataDir);
  if (!dirExists) {
    checks.push({
      id: 'data-dir',
      label: 'Data directory',
      status: 'warn',
      detail: `${dataDir} (Not initialized yet; will be created on first start)`,
    });
  } else {
    const dbExists = await pathExists(join(dataDir, 'phantom.sqlite'));
    const configPath = join(dataDir, 'config.json');
    const configExists = await pathExists(configPath);
    if (configExists) {
      try {
        const parsed = configSchema.parse(JSON.parse(await readText(configPath)));
        checks.push({
          id: 'data-dir',
          label: 'Data directory',
          status: 'pass',
          detail: `${dataDir} (port=${parsed.port}, db=${dbExists ? 'present' : 'absent'})`,
        });
      } catch (error) {
        checks.push({
          id: 'data-dir',
          label: 'Data directory',
          status: 'fail',
          detail: `Invalid config.json in ${dataDir}: ${sanitizeOutput(error instanceof Error ? error.message : String(error))}`,
          hint: 'Fix config.json ({ "port": 4317 }) or remove it to regenerate defaults',
        });
      }
    } else {
      checks.push({
        id: 'data-dir',
        label: 'Data directory',
        status: 'pass',
        detail: `${dataDir} (db=${dbExists ? 'present' : 'absent'}, config.json=default)`,
      });
    }
  }

  const status: DoctorReport['status'] = checks.some((c) => c.status === 'fail')
    ? 'fail'
    : checks.some((c) => c.status === 'warn')
      ? 'warn'
      : 'ok';

  return {
    ok: status !== 'fail',
    status,
    checkedAt: new Date().toISOString(),
    platform,
    dataDir,
    checks,
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines = [
    `Phantom Circuit Doctor (${report.status.toUpperCase()}) [${report.platform}]`,
    `Data directory: ${report.dataDir}`,
    '',
  ];
  for (const check of report.checks) {
    const tag = `[${check.status.toUpperCase()}]`.padEnd(6);
    lines.push(`${tag} ${check.label}: ${check.detail}`);
    if (check.hint) lines.push(`       hint: ${check.hint}`);
  }
  return lines.join('\n');
}
