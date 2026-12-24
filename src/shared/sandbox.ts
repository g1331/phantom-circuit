import { z } from 'zod';

export const sandboxModes = ['worktree', 'docker'] as const;
export type SandboxMode = (typeof sandboxModes)[number];

export const dockerNetworkModes = ['none', 'bridge'] as const;
export type DockerNetworkMode = (typeof dockerNetworkModes)[number];

export interface DockerSandboxConfig {
  image: string;
  network: DockerNetworkMode;
  memoryLimit?: string;
  cpuLimit?: string;
  readOnlyRoot?: boolean;
  extraEnvKeys?: string[];
}

export interface SandboxPolicy {
  mode: SandboxMode;
  requireForAuto?: boolean;
  docker?: DockerSandboxConfig;
}

export interface SandboxBackendProbe {
  mode: SandboxMode;
  available: boolean;
  version?: string;
  detail: string;
}

export interface SandboxProbeReport {
  backends: SandboxBackendProbe[];
  checkedAt: string;
}

export const DEFAULT_SANDBOX_POLICY: Readonly<SandboxPolicy> = Object.freeze({
  mode: 'worktree',
  requireForAuto: false,
});

/**
 * Host credential, token, socket, and execution-hijack environment variables that must
 * never be forwarded into a container via `extraEnvKeys`.
 */
export const FORBIDDEN_SANDBOX_ENV_KEYS: ReadonlySet<string> = new Set([
  // GitHub & VCS tokens
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_PAT',
  'GITLAB_TOKEN',
  // LLM / agent API keys & OAuth tokens
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'AZURE_OPENAI_API_KEY',
  // Cloud & registry secrets
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'NPM_TOKEN',
  'NODE_AUTH_TOKEN',
  'PYPI_TOKEN',
  'CARGO_REGISTRY_TOKEN',
  'DOCKER_PASSWORD',
  'DOCKER_AUTH_CONFIG',
  // Host daemon sockets, agent homes, and credential paths
  'DOCKER_HOST',
  'DOCKER_TLS_VERIFY',
  'DOCKER_CERT_PATH',
  'SSH_AUTH_SOCK',
  'SSH_AGENT_PID',
  'GPG_AGENT_INFO',
  'KUBECONFIG',
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'OMP_CODING_AGENT_DIR',
  'PI_CODING_AGENT_DIR',
  'GH_CONFIG_DIR',
  'ACP_CONFIG_DIR',
  'XDG_CONFIG_HOME',
  'NETRC',
  // Host OS/shell identity and git/ssh helper execution hooks
  'PATH',
  'HOME',
  'USERPROFILE',
  'SHELL',
  'COMSPEC',
  'GIT_SSH_COMMAND',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'GIT_EXEC_PATH',
  // Host MCP channel is injected exclusively by the host runtime
  'PHANTOM_MCP_TOKEN',
  'PHANTOM_MCP_URL',
  'PHANTOM_SECRET',
  'PHANTOM_API_KEY',
  // Dynamic loader / shell / runtime injection hooks
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'NODE_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'ELECTRON_RUN_AS_NODE',
  'BASH_ENV',
  'ENV',
  'PROMPT_COMMAND',
  'PYTHONPATH',
  'PYTHONSTARTUP',
  'RUBYOPT',
  'RUBYLIB',
  'PERL5OPT',
  'PERL5LIB',
  'JAVA_TOOL_OPTIONS',
]);

const FORBIDDEN_SECRET_SEGMENTS = new Set([
  'TOKEN',
  'SECRET',
  'SECRETS',
  'PASSWORD',
  'PASSWD',
  'PASSPHRASE',
  'CREDENTIAL',
  'CREDENTIALS',
  'COOKIE',
  'BEARER',
  'AUTHORIZATION',
  'PRIVATE',
  'APIKEY',
]);

const KEY_SECRET_QUALIFIERS = new Set([
  'API',
  'ACCESS',
  'SECRET',
  'PRIVATE',
  'AUTH',
  'SIGNING',
  'ENCRYPTION',
  'MASTER',
  'SESSION',
  'OAUTH',
  'SSH',
  'GPG',
  'TLS',
  'SSL',
  'OPENAI',
  'ANTHROPIC',
  'GEMINI',
  'GOOGLE',
  'AWS',
  'AZURE',
  'GITHUB',
  'GH',
  'PHANTOM',
]);

const FORBIDDEN_SECRET_SUFFIXES = [
  'TOKEN',
  'SECRET',
  'PASSWORD',
  'PASSWD',
  'APIKEY',
  'PRIVATEKEY',
  'ACCESSKEY',
  'CREDENTIAL',
  'CREDENTIALS',
];

export function isForbiddenSandboxEnvKey(key: string): boolean {
  const normalized = key.trim().toUpperCase();
  if (!normalized) return true;
  if (FORBIDDEN_SANDBOX_ENV_KEYS.has(normalized)) return true;
  const segments = normalized.split('_').filter(Boolean);
  if (segments.some((segment) => FORBIDDEN_SECRET_SEGMENTS.has(segment))) return true;
  if (
    segments.includes('KEY') &&
    segments.some((segment) => KEY_SECRET_QUALIFIERS.has(segment))
  )
    return true;
  if (FORBIDDEN_SECRET_SUFFIXES.some((suffix) => normalized.endsWith(suffix))) return true;
  return false;
}

const DOCKER_IMAGE_PATTERN =
  /^(?:(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)*(?::[0-9]+)?\/))?[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*(?::[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/;

const MEMORY_LIMIT_PATTERN = /^[1-9]\d*(?:\.\d+)?[bkmgBKMG]$/;
const CPU_LIMIT_PATTERN = /^(?:\d+(?:\.\d+)?|\.\d+)$/;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function isValidDockerImage(image: string): boolean {
  const trimmed = image.trim();
  if (
    !trimmed ||
    trimmed.length > 256 ||
    trimmed.startsWith('-') ||
    trimmed.includes('..') ||
    /[\s'"`$;|&<>\\]/.test(trimmed)
  )
    return false;
  return DOCKER_IMAGE_PATTERN.test(trimmed);
}

export function isValidMemoryLimit(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 32 && MEMORY_LIMIT_PATTERN.test(trimmed);
}

export function isValidCpuLimit(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 16 || !CPU_LIMIT_PATTERN.test(trimmed)) return false;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 256;
}

export const sandboxModeSchema = z.enum(sandboxModes);

export const dockerSandboxConfigSchema = z
  .object({
    image: z
      .string()
      .trim()
      .min(1, 'Docker image is required')
      .max(256)
      .refine(isValidDockerImage, 'Invalid Docker image name'),
    network: z.enum(dockerNetworkModes),
    memoryLimit: z
      .string()
      .trim()
      .min(1)
      .max(32)
      .refine(isValidMemoryLimit, 'Invalid memoryLimit format (expected e.g. 512m, 2g)')
      .optional(),
    cpuLimit: z
      .string()
      .trim()
      .min(1)
      .max(16)
      .refine(isValidCpuLimit, 'Invalid cpuLimit format (expected positive decimal e.g. 0.5, 2)')
      .optional(),
    readOnlyRoot: z.boolean().optional(),
    extraEnvKeys: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .max(128)
          .regex(ENV_KEY_PATTERN, 'Invalid environment variable name')
          .superRefine((key, ctx) => {
            if (isForbiddenSandboxEnvKey(key)) {
              ctx.addIssue({
                code: 'custom',
                message: `Forbidden secret or unsafe environment key: ${key}`,
              });
            }
          }),
      )
      .max(32)
      .transform((keys) => [...new Set(keys)])
      .optional(),
  })
  .strict();

export const sandboxPolicySchema = z
  .object({
    mode: sandboxModeSchema,
    requireForAuto: z.boolean().optional(),
    docker: dockerSandboxConfigSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.mode === 'docker' && !value.docker) {
      ctx.addIssue({
        code: 'custom',
        path: ['docker'],
        message: 'Docker sandbox configuration is required when mode is "docker"',
      });
    }
  });

export function effectiveSandboxPolicy(policy?: SandboxPolicy): SandboxPolicy {
  if (!policy) return { mode: 'worktree', requireForAuto: false };
  return {
    mode: policy.mode,
    requireForAuto: policy.requireForAuto ?? false,
    ...(policy.docker
      ? {
          docker: {
            ...policy.docker,
            ...(policy.docker.extraEnvKeys
              ? { extraEnvKeys: [...policy.docker.extraEnvKeys] }
              : {}),
          },
        }
      : {}),
  };
}
