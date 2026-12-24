import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import {
  effectiveSandboxPolicy,
  isForbiddenSandboxEnvKey,
  type DockerSandboxConfig,
  type SandboxBackendProbe,
  type SandboxMode,
  type SandboxPolicy,
  type SandboxProbeReport,
} from '../shared/sandbox.ts';
import { dockerSandboxConfigSchema, sandboxPolicySchema } from './schemas.ts';
import type { Repo } from '../shared/types.ts';
import { command, shellCommand } from './process.ts';
import { bounded, redact } from './redaction.ts';
import { Fault } from './store-core.ts';

export interface SandboxExecResult {
  stdout: string;
  stderr: string;
  code: number;
  truncated?: boolean;
}

export interface SandboxExecOptions {
  cwd?: string;
  input?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type SandboxExec = (
  binary: string,
  args: string[],
  options?: SandboxExecOptions,
) => Promise<SandboxExecResult>;

export interface SandboxMcpEndpoint {
  url: string;
  token: string;
}

export interface DockerRunOptions {
  config: DockerSandboxConfig;
  worktreePath: string;
  command: readonly string[];
  writable: boolean;
  platform?: NodeJS.Platform;
  mcpEndpoint?: SandboxMcpEndpoint;
  /** Explicit container-safe environment values. Pure builder never reads `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Optional Phantom Circuit dataDir to guard against accidental host state mounts. */
  dataDir?: string;
  /** Additional host paths (e.g. workspace root, repo root, mirror.git) that must never be mounted. */
  forbiddenHostPaths?: readonly string[];
}

export interface RunInSandboxOptions {
  worktreePath: string;
  command: string | readonly string[];
  writable?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  platform?: NodeJS.Platform;
  mcpEndpoint?: SandboxMcpEndpoint;
  env?: Readonly<Record<string, string | undefined>>;
  dataDir?: string;
  forbiddenHostPaths?: readonly string[];
  isAutoMaintenance?: boolean;
}

export interface SandboxRunResult extends SandboxExecResult {
  mode: SandboxMode;
}

export interface SandboxExecutionResolution {
  mode: SandboxMode;
  policy: SandboxPolicy;
  probe?: SandboxProbeReport;
}

/**
 * Container-safe non-secret environment variables that may be passed when explicitly supplied.
 * Host secrets and `process.env` are never forwarded wholesale.
 */
export const SAFE_CONTAINER_ENV_KEYS: ReadonlySet<string> = new Set([
  'CI',
  'LANG',
  'LC_ALL',
  'TZ',
  'TERM',
  'NO_COLOR',
  'FORCE_COLOR',
  'NODE_ENV',
  'PYTHONUNBUFFERED',
]);

export const SANDBOX_TMPFS_SPEC = '/tmp:rw,noexec,nosuid,size=256m';

const FORBIDDEN_PATH_SEGMENTS = new Set([
  '.ssh',
  '.config',
  '.gnupg',
  '.aws',
  '.kube',
  '.docker',
  '.codex',
  '.claude',
  'github cli',
]);

const FORBIDDEN_PHANTOM_SUBDIRS = new Set([
  'secrets',
  'agents',
  'messages',
  'projects',
  'backups',
]);

export function isSandboxHoldFault(error: unknown): error is Fault {
  return (
    error instanceof Fault &&
    (error.descriptor?.code === 'sandbox_unavailable' ||
      error.descriptor?.code === 'sandbox_required_for_auto')
  );
}

/**
 * Synchronous policy check used in Store scheduling and maintenance authority gates
 * where async container probes cannot run.
 */
export function checkAutoSandboxPolicy(
  repo: Pick<Repo, 'id' | 'sandboxPolicy'>,
  isAutoMaintenance: boolean,
):
  | { ok: true; policy: SandboxPolicy }
  | { ok: false; code: 'sandbox_required_for_auto'; reason: string } {
  const policy = effectiveSandboxPolicy(repo.sandboxPolicy);
  if (policy.requireForAuto && isAutoMaintenance && policy.mode !== 'docker') {
    return {
      ok: false,
      code: 'sandbox_required_for_auto',
      reason:
        '该仓库要求自动维护使用容器沙箱（docker），当前仍处于宿主机工作区模式，已拒绝降级执行',
    };
  }
  return { ok: true, policy };
}

async function defaultSandboxExec(
  binary: string,
  args: string[],
  options: SandboxExecOptions = {},
): Promise<SandboxExecResult> {
  return command(
    binary,
    args,
    options.cwd,
    options.input,
    options.timeoutMs ?? 120_000,
    false,
    options.signal,
  );
}

function firstSanitizedLine(text: string): string {
  const line = redact(text)
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find(Boolean);
  return line ? bounded(line, 240) : '';
}

function classifyDockerProbeError(stderr: string, stdout: string, code: number): string {
  const combined = `${stderr}\n${stdout}`.trim();
  if (
    code === 127 ||
    code === 9009 ||
    /\bENOENT\b|not found|is not recognized as|不是内部或外部命令|无法将.*识别为/i.test(combined)
  ) {
    return 'Docker CLI not found on PATH';
  }
  if (
    /cannot connect to the docker daemon|error during connect|pipe\/docker_engine|docker\.sock|daemon is not running|is the docker daemon running/i.test(
      combined,
    )
  ) {
    const detail = firstSanitizedLine(combined);
    return detail ? `Docker daemon unavailable: ${detail}` : 'Docker daemon unavailable';
  }
  const detail = firstSanitizedLine(combined);
  return detail
    ? `Docker unavailable (exit ${code}): ${detail}`
    : `Docker unavailable (exit ${code})`;
}

function isDockerRuntimeUnavailableOutput(stderr: string, stdout: string, code: number): boolean {
  if (code === 125) return true;
  if (code === 0) return false;
  const combined = `${stderr}\n${stdout}`.trim();
  if (
    (code === 127 || code === 9009) &&
    /docker.*\b(?:not found|ENOENT)\b|\bdocker\b.*(?:is not recognized|不是内部或外部命令|无法将.*识别为)/i.test(
      combined,
    )
  ) {
    return true;
  }
  return /cannot connect to the docker daemon|error during connect|pipe\/docker_engine|docker\.sock|daemon is not running|is the docker daemon running|docker:\s*error response from daemon/i.test(
    combined,
  );
}

/**
 * Read-only availability probe for supported execution sandbox backends.
 * Works cleanly on both Windows and Linux whether or not Docker is installed.
 */
export async function probeSandboxes(exec?: SandboxExec): Promise<SandboxProbeReport> {
  const runner = exec ?? defaultSandboxExec;
  const worktree: SandboxBackendProbe = {
    mode: 'worktree',
    available: true,
    detail:
      'Host Git worktree isolation available (non-container boundary; shares host OS/process environment)',
  };

  let docker: SandboxBackendProbe;
  try {
    const result = await runner('docker', ['version', '--format', '{{.Server.Version}}'], {
      timeoutMs: 10_000,
    });
    const version = result.stdout.trim().replace(/^['"]|['"]$/g, '');
    if (result.code === 0 && version && !/error|cannot connect/i.test(version)) {
      docker = {
        mode: 'docker',
        available: true,
        version: bounded(redact(version), 64),
        detail: `Docker Engine ${bounded(redact(version), 64)} available`,
      };
    } else if (result.code === 0 && !version) {
      docker = {
        mode: 'docker',
        available: false,
        detail: 'Docker CLI responded without a running Docker Engine server version',
      };
    } else {
      docker = {
        mode: 'docker',
        available: false,
        detail: classifyDockerProbeError(result.stderr, result.stdout, result.code),
      };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const errno = (error as NodeJS.ErrnoException).code;
    docker = {
      mode: 'docker',
      available: false,
      detail:
        errno === 'ENOENT' || /\bENOENT\b/i.test(message)
          ? 'Docker CLI not found on PATH'
          : `Docker probe failed: ${bounded(redact(message), 200)}`,
    };
  }

  return {
    backends: [worktree, docker],
    checkedAt: new Date().toISOString(),
  };
}

interface ParsedAbsolutePath {
  style: 'windows' | 'posix';
  drive?: string;
  segments: string[];
  cleaned: string;
}

function parseAbsoluteHostPath(rawPath: string): ParsedAbsolutePath {
  const trimmed = rawPath.trim();
  if (!trimmed) throw new Fault('沙箱工作区路径不能为空', 400);
  if (/[\x00-\x1f\x7f]/.test(trimmed))
    throw new Fault('沙箱工作区路径包含非法控制字符', 400);
  if (trimmed.startsWith('-'))
    throw new Fault('沙箱工作区路径格式非法', 400);
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//'))
    throw new Fault('沙箱工作区不支持网络共享路径', 400);

  const winMatch = /^([A-Za-z]):([\\/].*)$/.exec(trimmed);
  const style: 'windows' | 'posix' = winMatch ? 'windows' : trimmed.startsWith('/') ? 'posix' : ((): never => {
    throw new Fault('沙箱工作区路径必须是绝对路径，禁止使用相对路径或命名卷', 400);
  })();

  const drive = winMatch ? winMatch[1].toUpperCase() : undefined;
  const remainder = winMatch ? winMatch[2] : trimmed;
  // A colon outside the Windows drive prefix injects Docker `-v host:container:opts` options.
  if (remainder.includes(':'))
    throw new Fault('沙箱工作区路径包含非法挂载分隔符 ":"', 400);

  const rawSegments = remainder.split(/[\\/]+/);
  for (const segment of rawSegments) {
    if (segment === '.' || segment === '..')
      throw new Fault('沙箱工作区路径禁止包含相对跳转段', 400);
  }
  const segments = rawSegments.filter(Boolean);
  if (segments.length === 0)
    throw new Fault('禁止直接挂载宿主机根目录到沙箱容器', 400);

  const cleaned =
    style === 'windows'
      ? `${drive}:\\${segments.join('\\')}`
      : `/${segments.join('/')}`;
  return { style, drive, segments, cleaned };
}

function normalizedKey(parsed: ParsedAbsolutePath): string {
  const lowered = parsed.segments.map((segment) => segment.toLowerCase()).join('/');
  return parsed.style === 'windows' ? `${parsed.drive!.toLowerCase()}:/${lowered}` : `/${lowered}`;
}

function isSameOrAncestor(ancestor: ParsedAbsolutePath, target: ParsedAbsolutePath): boolean {
  if (ancestor.style !== target.style || ancestor.drive !== target.drive) return false;
  if (ancestor.segments.length > target.segments.length) return false;
  for (let i = 0; i < ancestor.segments.length; i++) {
    if (ancestor.segments[i].toLowerCase() !== target.segments[i].toLowerCase()) return false;
  }
  return true;
}

function isSensitiveSubtreePath(parsed: ParsedAbsolutePath): boolean {
  const lower = parsed.segments.map((segment) => segment.toLowerCase());
  if (lower.some((segment) => segment === 'mirror.git' || segment.endsWith('.git'))) return true;
  if (lower.some((segment) => FORBIDDEN_PATH_SEGMENTS.has(segment))) return true;
  for (let i = 0; i < lower.length; i++) {
    if (lower[i] === '.config' && lower[i + 1] === 'gh') return true;
    if (lower[i] === '.phantom' && FORBIDDEN_PHANTOM_SUBDIRS.has(lower[i + 1] ?? '')) return true;
    // Block Windows AppData roots and credential subtrees (e.g. AppData\Roaming\GitHub CLI),
    // while still permitting specific task subdirectories under AppData\Local\Temp\<subdir>.
    if (lower[i] === 'appdata') {
      const rest = lower.slice(i + 1);
      if (rest.length === 0) return true;
      if (rest[0] === 'roaming' || rest[0] === 'locallow') return true;
      if (rest[0] === 'local') {
        if (rest.length === 1) return true;
        if (rest[1] === 'temp' && rest.length === 2) return true;
        if (rest[1] !== 'temp') return true;
      }
    }
  }
  return false;
}

function validateSafeWorktreeMount(
  worktreePath: string,
  dataDir?: string,
  forbiddenHostPaths?: readonly string[],
): string {
  const parsed = parseAbsoluteHostPath(worktreePath);
  const lower = parsed.segments.map((segment) => segment.toLowerCase());

  if (isSensitiveSubtreePath(parsed)) {
    throw new Fault('安全拒绝：禁止将宿主机凭据目录、Git bare mirror 或受保护数据目录挂载到容器', 400);
  }

  for (let i = 0; i < lower.length; i++) {
    if (lower[i] === '.phantom') {
      const rest = lower.slice(i + 1);
      // Never mount `.phantom` itself, `.phantom/workspaces`, or `.phantom/workspaces/<repoId>`.
      if (rest.length === 0) {
        throw new Fault('安全拒绝：禁止挂载 Phantom Circuit 数据根目录到容器', 400);
      }
      if (rest[0] === 'workspaces' && rest.length < 3) {
        throw new Fault('安全拒绝：禁止挂载工作区父目录或仓库共享根目录到容器', 400);
      }
    }
  }

  // Never mount the user's home directory (or an ancestor of it), or Windows APPDATA subtree.
  try {
    const home = parseAbsoluteHostPath(homedir());
    if (isSameOrAncestor(parsed, home)) {
      throw new Fault('安全拒绝：禁止挂载宿主机用户主目录到容器', 400);
    }
  } catch (error) {
    if (error instanceof Fault) throw error;
  }
  if (process.env.APPDATA) {
    try {
      const appData = parseAbsoluteHostPath(process.env.APPDATA);
      if (isSameOrAncestor(parsed, appData) || isSameOrAncestor(appData, parsed)) {
        throw new Fault('安全拒绝：禁止挂载宿主机 AppData 凭据目录到容器', 400);
      }
    } catch (error) {
      if (error instanceof Fault) throw error;
    }
  }

  const forbiddenCandidates: { raw: string; blockDescendants: boolean }[] = [];
  if (dataDir) {
    const parsedDataDir = parseAbsoluteHostPath(dataDir);
    if (isSameOrAncestor(parsedDataDir, parsed)) {
      const rest = lower.slice(parsedDataDir.segments.length);
      if (rest.length === 0) {
        throw new Fault('安全拒绝：禁止挂载 Phantom Circuit 数据根目录到容器', 400);
      }
      if (FORBIDDEN_PHANTOM_SUBDIRS.has(rest[0] ?? '')) {
        throw new Fault('安全拒绝：禁止挂载 Phantom Circuit 受保护数据目录到容器', 400);
      }
      if (rest[0] === 'workspaces' && rest.length < 3) {
        throw new Fault('安全拒绝：禁止挂载工作区父目录或仓库共享根目录到容器', 400);
      }
    }
    forbiddenCandidates.push({ raw: parsedDataDir.cleaned, blockDescendants: false });
    const sep = parsedDataDir.style === 'windows' ? '\\' : '/';
    const base = parsedDataDir.cleaned.replace(/[\\/]+$/, '');
    forbiddenCandidates.push({ raw: `${base}${sep}workspaces`, blockDescendants: false });
    for (const sub of FORBIDDEN_PHANTOM_SUBDIRS) {
      forbiddenCandidates.push({ raw: `${base}${sep}${sub}`, blockDescendants: true });
    }
  }
  for (const item of forbiddenHostPaths ?? []) {
    if (!item?.trim()) continue;
    let parsedForbidden: ParsedAbsolutePath;
    try {
      parsedForbidden = parseAbsoluteHostPath(item);
    } catch {
      continue;
    }
    forbiddenCandidates.push({
      raw: parsedForbidden.cleaned,
      blockDescendants: isSensitiveSubtreePath(parsedForbidden),
    });
  }

  const targetKey = normalizedKey(parsed);
  for (const candidate of forbiddenCandidates) {
    let forbidden: ParsedAbsolutePath;
    try {
      forbidden = parseAbsoluteHostPath(candidate.raw);
    } catch {
      continue;
    }
    if (
      targetKey === normalizedKey(forbidden) ||
      isSameOrAncestor(parsed, forbidden) ||
      (candidate.blockDescendants && isSameOrAncestor(forbidden, parsed))
    ) {
      throw new Fault('安全拒绝：容器只能挂载分配给当前任务的独立 worktree 目录', 400);
    }
  }

  return parsed.cleaned;
}

export function rewriteMcpUrlForContainer(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Fault('无效的 Host MCP 端点 URL', 400);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Fault('Host MCP 端点仅支持 http/https 协议', 400);
  }
  const host = parsed.hostname.toLowerCase();
  if (host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1') {
    parsed.hostname = 'host.docker.internal';
  } else if (host !== 'host.docker.internal') {
    throw new Fault('Host MCP 端点必须指向本机回环地址', 400);
  }
  return parsed.toString();
}

/**
 * Pure, auditable Docker CLI argument builder for container-isolated task execution.
 *
 * Security invariants enforced here:
 * - Drops all Linux capabilities (`--cap-drop=ALL`) and prevents privilege escalation
 *   (`--security-opt=no-new-privileges`).
 * - Mounts ONLY the single assigned task worktree at `/workspace` (`:rw` or `:ro`).
 * - Never mounts host `~/.ssh`, `~/.config/gh`, bare mirrors, workspace roots, or `dataDir`.
 * - Never forwards host `process.env`; injects only explicit allowlisted container-safe env keys
 *   and (when supplied) the scoped ephemeral `PHANTOM_MCP_URL` + `PHANTOM_MCP_TOKEN`.
 */
export function buildDockerRunArgs(options: DockerRunOptions): string[] {
  const parsedConfig = dockerSandboxConfigSchema.safeParse(options.config);
  if (!parsedConfig.success) {
    const issue = parsedConfig.error.issues[0];
    throw new Fault(`容器沙箱配置无效：${issue?.message ?? 'invalid docker config'}`, 400);
  }
  const config = parsedConfig.data;
  if (!options.command.length || options.command.some((part) => part.includes('\0'))) {
    throw new Fault('沙箱执行命令不能为空且不能包含空字节', 400);
  }

  const safeWorktree = validateSafeWorktreeMount(
    options.worktreePath,
    options.dataDir,
    options.forbiddenHostPaths,
  );
  const mountMode = options.writable ? 'rw' : 'ro';
  const platform = options.platform ?? process.platform;

  const args: string[] = [
    'run',
    '--rm',
    '--init',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--network',
    config.network,
  ];

  if (config.memoryLimit) {
    args.push('--memory', config.memoryLimit);
  }
  if (config.cpuLimit) {
    args.push('--cpus', config.cpuLimit);
  }
  if (config.readOnlyRoot) {
    args.push('--read-only', '--tmpfs', SANDBOX_TMPFS_SPEC);
  }

  args.push('-v', `${safeWorktree}:/workspace:${mountMode}`, '--workdir', '/workspace');

  if (options.mcpEndpoint) {
    const mcpUrl = rewriteMcpUrlForContainer(options.mcpEndpoint.url);
    const token = options.mcpEndpoint.token.trim();
    if (!token || /[\x00-\x1f\x7f]/.test(token)) {
      throw new Fault('Host MCP 令牌格式无效', 400);
    }
    if (platform === 'linux') {
      args.push('--add-host=host.docker.internal:host-gateway');
    }
    args.push('-e', `PHANTOM_MCP_URL=${mcpUrl}`, '-e', `PHANTOM_MCP_TOKEN=${token}`);
  }

  const allowedEnvKeys = new Set<string>(SAFE_CONTAINER_ENV_KEYS);
  for (const key of config.extraEnvKeys ?? []) {
    if (isForbiddenSandboxEnvKey(key)) {
      throw new Fault(`禁止将敏感环境变量透传到容器：${key}`, 400);
    }
    allowedEnvKeys.add(key);
  }

  const providedEnv = options.env ?? {};
  for (const key of [...allowedEnvKeys].sort()) {
    if (isForbiddenSandboxEnvKey(key)) continue;
    const value = providedEnv[key];
    if (typeof value !== 'string') continue;
    if (value.includes('\0')) {
      throw new Fault(`环境变量 ${key} 包含非法空字节`, 400);
    }
    args.push('-e', `${key}=${value}`);
  }

  args.push(config.image, ...options.command);
  return args;
}

async function resolveProbe(
  probe?: SandboxProbeReport | (() => Promise<SandboxProbeReport>),
  exec?: SandboxExec,
): Promise<SandboxProbeReport> {
  if (!probe) return probeSandboxes(exec);
  return typeof probe === 'function' ? probe() : probe;
}

/**
 * Fail-closed sandbox admission gate.
 * - Rejects `requireForAuto` repositories running auto maintenance in `worktree` mode (`sandbox_required_for_auto`, HTTP 409).
 * - Rejects `mode: 'docker'` repositories when Docker is unavailable (`sandbox_unavailable`, HTTP 409).
 * - Preserves zero-overhead backward compatibility for default `worktree` repos with `requireForAuto: false`.
 */
export async function assertSandboxForExecution(
  repo: Pick<Repo, 'id' | 'sandboxPolicy'>,
  options: {
    isAutoMaintenance: boolean;
    probe?: SandboxProbeReport | (() => Promise<SandboxProbeReport>);
    exec?: SandboxExec;
  },
): Promise<SandboxExecutionResolution> {
  const autoCheck = checkAutoSandboxPolicy(repo, options.isAutoMaintenance);
  if (!autoCheck.ok) {
    throw new Fault(autoCheck.reason, 409, {
      code: autoCheck.code,
      params: { repoId: repo.id, mode: effectiveSandboxPolicy(repo.sandboxPolicy).mode },
      detail: autoCheck.reason,
    });
  }
  const policy = autoCheck.policy;
  if (policy.mode !== 'docker') {
    return { mode: 'worktree', policy };
  }

  const parsedPolicy = sandboxPolicySchema.safeParse(policy);
  if (!parsedPolicy.success || !parsedPolicy.data.docker) {
    const reason = '容器沙箱配置不完整，无法在 docker 模式下安全执行';
    throw new Fault(reason, 409, {
      code: 'sandbox_unavailable',
      params: { repoId: repo.id, mode: 'docker' },
      detail: reason,
    });
  }

  const report = await resolveProbe(options.probe, options.exec);
  const docker = report.backends.find((backend) => backend.mode === 'docker');
  if (!docker?.available) {
    const detail = docker?.detail ?? 'Docker 不可用';
    const message = `容器沙箱不可用，拒绝回退到宿主机执行：${detail}`;
    throw new Fault(message, 409, {
      code: 'sandbox_unavailable',
      params: { repoId: repo.id, mode: 'docker' },
      detail,
    });
  }

  return { mode: 'docker', policy: parsedPolicy.data, probe: report };
}

async function resolveCanonicalHostPath(
  targetPath: string,
  rejectTargetSymlink: boolean,
): Promise<string> {
  // Synthetic POSIX paths passed in unit tests on Windows cannot refer to Windows symlinks.
  if (process.platform === 'win32' && targetPath.startsWith('/')) return targetPath;
  try {
    const info = await lstat(targetPath);
    if (rejectTargetSymlink && info.isSymbolicLink()) {
      throw new Fault('安全拒绝：沙箱工作区路径不能是符号链接或目录联接点', 400);
    }
    return await realpath(targetPath);
  } catch (error) {
    if (error instanceof Fault) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
  }
  // If the leaf does not exist yet (e.g. child under a symlinked/junctioned parent), resolve the
  // nearest existing non-root ancestor so symlinked parents cannot bypass mount validation.
  let cursor = targetPath;
  const tail: string[] = [];
  for (;;) {
    const parent = dirname(cursor);
    if (parent === cursor) return targetPath;
    const part = relative(parent, cursor);
    if (part) tail.unshift(part);
    cursor = parent;
    if (dirname(cursor) === cursor) return targetPath;
    try {
      await lstat(cursor);
      const canonicalAncestor = await realpath(cursor);
      return tail.length ? join(canonicalAncestor, ...tail) : canonicalAncestor;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    }
  }
}

async function canonicalizeOptionalPath(targetPath: string): Promise<string[]> {
  if (process.platform === 'win32' && targetPath.startsWith('/')) return [targetPath];
  const results = [targetPath];
  try {
    const resolved = await realpath(targetPath);
    if (resolved !== targetPath) results.push(resolved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
  }
  return results;
}

/**
 * Dispatches command execution to either the host worktree shell or an isolated Docker container.
 * Always fails closed when `policy.mode === 'docker'` and Docker is unavailable, or when
 * `policy.requireForAuto` is violated in auto-maintenance execution.
 */
export async function runInSandbox(
  policy: SandboxPolicy | undefined,
  options: RunInSandboxOptions,
  exec?: SandboxExec,
  probe?: SandboxProbeReport | (() => Promise<SandboxProbeReport>),
): Promise<SandboxRunResult> {
  const resolution = await assertSandboxForExecution(
    { id: 'sandbox', sandboxPolicy: policy },
    {
      isAutoMaintenance: options.isAutoMaintenance ?? false,
      probe,
      exec,
    },
  );

  if (resolution.mode === 'worktree') {
    if (typeof options.command === 'string') {
      if (exec) {
        const result =
          (options.platform ?? process.platform) === 'win32'
            ? await exec(
                'pwsh.exe',
                [
                  '-NoLogo',
                  '-NoProfile',
                  '-NonInteractive',
                  '-Command',
                  `$ErrorActionPreference='Stop'; ${options.command}; if ($LASTEXITCODE) { exit $LASTEXITCODE }`,
                ],
                {
                  cwd: options.worktreePath,
                  timeoutMs: options.timeoutMs ?? 600_000,
                  signal: options.signal,
                },
              )
            : await exec('/bin/sh', ['-c', options.command], {
                cwd: options.worktreePath,
                timeoutMs: options.timeoutMs ?? 600_000,
                signal: options.signal,
              });
        return { ...result, mode: 'worktree' };
      }
      const result = await shellCommand(
        options.command,
        options.worktreePath,
        options.signal,
        options.timeoutMs ?? 600_000,
      );
      return { ...result, mode: 'worktree' };
    }

    if (!options.command.length) {
      throw new Fault('沙箱执行命令不能为空', 400);
    }
    const runner = exec ?? defaultSandboxExec;
    const result = await runner(options.command[0], [...options.command.slice(1)], {
      cwd: options.worktreePath,
      timeoutMs: options.timeoutMs ?? 600_000,
      signal: options.signal,
    });
    return { ...result, mode: 'worktree' };
  }

  const dockerConfig = resolution.policy.docker!;
  const containerCommand =
    typeof options.command === 'string'
      ? ['/bin/sh', '-c', options.command]
      : [...options.command];

  const envSource: Record<string, string | undefined> = {};
  if (options.env) {
    Object.assign(envSource, options.env);
  } else {
    for (const key of dockerConfig.extraEnvKeys ?? []) {
      if (!isForbiddenSandboxEnvKey(key) && typeof process.env[key] === 'string') {
        envSource[key] = process.env[key];
      }
    }
  }

  const canonicalWorktree = await resolveCanonicalHostPath(options.worktreePath, true);
  const canonicalDataDirList = options.dataDir
    ? await canonicalizeOptionalPath(options.dataDir)
    : [];
  const canonicalDataDir = canonicalDataDirList.at(-1);
  const canonicalForbidden = new Set<string>(canonicalDataDirList);
  for (const item of options.forbiddenHostPaths ?? []) {
    if (!item?.trim()) continue;
    for (const expanded of await canonicalizeOptionalPath(item)) {
      canonicalForbidden.add(expanded);
    }
  }

  const args = buildDockerRunArgs({
    config: dockerConfig,
    worktreePath: canonicalWorktree,
    command: containerCommand,
    writable: options.writable ?? true,
    platform: options.platform,
    mcpEndpoint: options.mcpEndpoint,
    env: envSource,
    dataDir: canonicalDataDir,
    forbiddenHostPaths: [...canonicalForbidden],
  });

  const runner = exec ?? defaultSandboxExec;
  try {
    const result = await runner('docker', args, {
      cwd: canonicalWorktree,
      timeoutMs: options.timeoutMs ?? 600_000,
      signal: options.signal,
    });
    if (isDockerRuntimeUnavailableOutput(result.stderr, result.stdout, result.code)) {
      const detail = classifyDockerProbeError(result.stderr, result.stdout, result.code);
      throw new Fault(`容器沙箱不可用，拒绝回退到宿主机执行：${detail}`, 409, {
        code: 'sandbox_unavailable',
        params: { mode: 'docker', exitCode: result.code },
        detail,
      });
    }
    return { ...result, mode: 'docker' };
  } catch (error) {
    if (options.signal?.aborted) throw error;
    if (error instanceof Fault) throw error;
    const message = error instanceof Error ? error.message : String(error);
    const errno = (error as NodeJS.ErrnoException).code;
    if (errno === 'ENOENT' || /\bENOENT\b|cannot connect to the docker daemon/i.test(message)) {
      const detail = bounded(redact(message), 240);
      throw new Fault(`容器沙箱不可用，拒绝回退到宿主机执行：${detail}`, 409, {
        code: 'sandbox_unavailable',
        params: { mode: 'docker' },
        detail,
      });
    }
    throw error;
  }
}
