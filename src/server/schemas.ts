import { executionCapabilities } from '../shared/execution-profiles.ts';
import { harnessDrivers } from '../shared/harnesses.ts';
import { priorityLevels } from '../shared/priority.ts';
import {
  dockerNetworkModes,
  ENV_KEY_PATTERN,
  isForbiddenSandboxEnvKey,
  isValidCpuLimit,
  isValidDockerImage,
  isValidMemoryLimit,
  sandboxModes,
} from '../shared/sandbox.ts';
import { z } from 'zod';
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
export const agentKindSchema = z.enum(harnessDrivers);
const noControlChars = (label: string) =>
  z
    .string()
    .trim()
    .refine((value) => !/[\r\n\0]/.test(value), `${label}包含无效控制字符`);
const safeBinaryPathSchema = noControlChars('binaryPath')
  .min(1)
  .max(1024)
  .refine((value) => !value.startsWith('-'), 'binaryPath 不能以 - 开头')
  .refine((value) => !/[&|<>^%!;`$"']/.test(value), 'binaryPath 包含不安全字符');

const FORBIDDEN_HARNESS_ENV_KEYS = new Set([
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'OPENAI_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'PHANTOM_MCP_TOKEN',
  'PHANTOM_MCP_URL',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'GOOGLE_API_KEY',
  'GEMINI_API_KEY',
  'OPENROUTER_API_KEY',
  'AZURE_OPENAI_API_KEY',
  'NPM_TOKEN',
  'NODE_AUTH_TOKEN',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'NODE_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'PATH',
  'PATHEXT',
  'COMSPEC',
  'SHELL',
  'BASH_ENV',
  'ENV',
  'ZDOTDIR',
  'IFS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'SSL_CERT_FILE',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'OMP_CODING_AGENT_DIR',
  'PI_CODING_AGENT_DIR',
  'ACP_CONFIG_DIR',
]);
const FORBIDDEN_HARNESS_ENV_PATTERN =
  /(?:_API_KEY|_SECRET|_TOKEN|_PASSWORD|_PASSWD|_CREDENTIAL|_PRIVATE_KEY|_AUTH)$/i;

export function isForbiddenHarnessEnvKey(key: string): boolean {
  const upper = key.trim().toUpperCase();
  return FORBIDDEN_HARNESS_ENV_KEYS.has(upper) || FORBIDDEN_HARNESS_ENV_PATTERN.test(upper);
}

const harnessEnvSchema = z.record(
  z
    .string()
    .trim()
    .regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, '环境变量名称无效')
    .refine(
      (key) => !isForbiddenHarnessEnvKey(key),
      '禁止在 Harness env 中设置密钥、凭据、加载器劫持或账号目录覆盖变量（请使用 configDir）',
    ),
  z
    .string()
    .max(4096)
    .refine((value) => !/[\r\n\0]/.test(value), '环境变量值包含无效字符'),
);
export const harnessCreateSchema = z
  .object({
    id: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/, 'Harness ID 格式无效')
      .optional(),
    name: z.string().trim().min(1).max(100),
    driver: agentKindSchema,
    enabled: z.boolean().optional(),
    binaryPath: safeBinaryPathSchema.optional(),
    args: z.array(noControlChars('args').max(1024)).max(64).optional(),
    configDir: noControlChars('configDir').min(1).max(1024).optional(),
    env: harnessEnvSchema.optional(),
    authMode: z.enum(['native_subscription', 'custom_provider']).optional(),
  })
  .strict();
export const harnessPatchSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    enabled: z.boolean().optional(),
    binaryPath: safeBinaryPathSchema.nullable().optional(),
    args: z.array(noControlChars('args').max(1024)).max(64).nullable().optional(),
    configDir: noControlChars('configDir').min(1).max(1024).nullable().optional(),
    env: harnessEnvSchema.nullable().optional(),
    authMode: z.enum(['native_subscription', 'custom_provider']).optional(),
  })
  .strict();
export const priorityUpdateInput = z
  .object({
    taskId: z.string().min(1),
    level: z
      .enum(priorityLevels)
      .describe(
        'low=-5, normal=0, high=5, urgent=10; higher numbers claim first within a project; no preemption',
      ),
    reason: z.string().trim().min(1).max(1000),
    expectedVersion: z.number().int().min(0),
    requestId: z.string().min(1).max(200),
  })
  .strict();
export const limit = z.number().int().min(1).max(32);
export const commandSchema = z
  .object({
    install: z.string().max(2000),
    build: z.string().max(2000),
    test: z.string().max(2000),
    start: z.string().max(2000),
    port: z.number().int().min(1024).max(65535),
  })
  .strict();
export const creationPriorityInput = z
  .object({
    priority: z
      .union([z.enum(priorityLevels), z.number().int().min(-10).max(10)])
      .describe(
        'Use low=-5, normal=0, high=5, urgent=10 and priorityReason. Legacy integer -10..10 accepted; higher numbers first within project, never preempt. Priority cannot replace dependencies.',
      ),
    priorityReason: z
      .string()
      .trim()
      .min(1)
      .max(1000)
      .optional()
      .describe('Required for named priorities; urgent must explain concrete emergency impact'),
  })
  .refine((value) => typeof value.priority === 'number' || !!value.priorityReason, {
    message: 'Named priority requires priorityReason',
  });
export const taskInput = creationPriorityInput
  .safeExtend({
    repoId: z.string(),
    title: z.string().min(1).max(200),
    spec: z.string().min(1).max(30000),
    acceptance: z.array(z.string().min(1)).min(1).max(50),
    dependencies: z.array(z.string()).max(100),
    kind: z.enum(['backend', 'frontend', 'fullstack']),
    complexity: z.enum(['normal', 'complex']),
    registrationDecision: z
      .object({
        mode: z.enum(['issue', 'none']),
        basis: z.enum(['source', 'team']),
        quote: z.string().trim().min(1).max(4000),
        section: z.enum(['repository', 'engineering', 'delivery']).optional(),
      })
      .strict()
      .optional()
      .describe(
        'Decide registration from explicit user instructions or adopted repository agreements. ' +
          'Use none when they explicitly prohibit creating Issues; quote the exact instruction. ' +
          'For team basis supply its section. Otherwise omit to retain Issue registration. ' +
          'An empty Issue list is not a policy. Existing source Issues remain bound independently.',
      ),
    documentIds: z
      .array(z.string())
      .default([])
      .describe(
        'Accepted documents this Task must write into the repository verbatim at their paths; the host checks them before validation. Never attach a document only for reference.',
      ),
    changeType: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .optional()
      .describe(
        'Engineering naming; give changeType, scope and summaryEn together or omit all three. One of feat, fix, refactor, docs, test, chore.',
      ),
    scope: z.string().max(10000).optional().describe('Lowercase ASCII kebab-case, at most 40.'),
    summaryEn: z
      .string()
      .max(10000)
      .optional()
      .describe('English commit subject, at most 160 characters.'),
    cleanup: z
      .object({
        requested: z.boolean().optional(),
        status: z.enum(['pending', 'completed', 'skipped', 'failed']).optional(),
        summary: z.string().max(5000).optional(),
        paths: z.array(z.string().max(2000)).max(100).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export const profileSchema = z
  .object({
    providerId: z.string().min(1).max(100),
    model: z.string().trim().min(1).max(256),
    effort: z.string().trim().min(1).max(100),
    customModel: z.boolean().optional(),
    price: z
      .object({
        currency: z.string().trim().min(1).max(16),
        inputPerMillion: z.union([z.string(), z.number()]).optional(),
        outputPerMillion: z.union([z.string(), z.number()]).optional(),
        cachedInputPerMillion: z.union([z.string(), z.number()]).optional(),
        cacheWritePerMillion: z.union([z.string(), z.number()]).optional(),
        reasoningOutputPerMillion: z.union([z.string(), z.number()]).optional(),
        inputPerToken: z.union([z.string(), z.number()]).optional(),
        outputPerToken: z.union([z.string(), z.number()]).optional(),
        cachedInputPerToken: z.union([z.string(), z.number()]).optional(),
        cacheWritePerToken: z.union([z.string(), z.number()]).optional(),
        reasoningOutputPerToken: z.union([z.string(), z.number()]).optional(),
        version: z.string().max(256).optional(),
        source: z.string().max(1000).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export const profileSetSchema = z
  .object({
    backend: profileSchema,
    frontend: profileSchema,
    fullstack: profileSchema,
    complex: profileSchema,
    pm: profileSchema,
    review: profileSchema,
  })
  .strict();
export const executionCapabilitySchema = z.enum(executionCapabilities);
export const executionProfileSchema = z
  .object({
    id: z.string().trim().min(1).max(100),
    name: z.string().trim().min(1).max(100),
    agentKind: agentKindSchema,
    harnessId: z.string().trim().min(1).max(100).optional(),
    providerId: z.string().trim().min(1).max(100),
    model: z.string().trim().min(1).max(256),
    effort: z.string().trim().min(1).max(100),
    customModel: z.boolean().optional(),
    capabilities: z.array(executionCapabilitySchema).min(1).max(executionCapabilities.length),
    price: profileSchema.shape.price,
  })
  .strict();
export const executionProfileInputSchema = executionProfileSchema
  .extend({ id: z.string().trim().min(1).max(100).optional() })
  .strict();
export const settingsSchema = z
  .object({
    globalDevLimit: limit,
    reviewLimit: limit,
    executionProfiles: z.array(executionProfileSchema).max(64).optional(),
    profiles: profileSetSchema.optional(),
    defaultAgent: agentKindSchema.optional(),
    ompProfiles: profileSetSchema.optional(),
    ompProfileInitialization: z
      .object({
        source: z.literal('omp.modelRoles'),
        roleDefaults: z
          .object({
            backend: z.enum(['default', 'slow', 'advisor']),
            frontend: z.enum(['default', 'slow', 'advisor']),
            fullstack: z.enum(['default', 'slow', 'advisor']),
            complex: z.enum(['default', 'slow', 'advisor']),
            pm: z.enum(['default', 'slow', 'advisor']),
            review: z.enum(['default', 'slow', 'advisor']),
          })
          .strict(),
      })
      .strict()
      .optional(),
    secondaryReviewProfile: profileSchema.optional(),
    secondaryReviewProfiles: z
      .object({
        omp: profileSchema.optional(),
        codex: profileSchema.optional(),
        claude: profileSchema.optional(),
        acp: profileSchema.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export const clarificationQuestionSchema = z
  .object({
    id: z.string().trim().min(1).max(100).optional(),
    question: z.string().trim().min(1).max(2000).optional(),
    prompt: z.string().trim().min(1).max(2000).optional(),
    recommendation: z.string().trim().max(2000).optional(),
    options: z
      .array(
        z
          .object({
            value: z.string().trim().min(1).max(500),
            label: z.string().trim().max(500).optional(),
            description: z.string().trim().max(2000).optional(),
          })
          .strict(),
      )
      .max(20)
      .optional(),
  })
  .strict()
  .refine((value) => !!(value.question ?? value.prompt), 'Clarification question is required');
export const reviewQuestionsSchema = z
  .array(clarificationQuestionSchema)
  .max(3)
  .refine((questions) => {
    const ids = questions.map((question, index) => question.id ?? `q${index + 1}`);
    return new Set(ids).size === ids.length;
  }, 'Clarification question ids must be unique');
export function validReviewQuestions(value: {
  verdict?: string;
  approved: boolean;
  questions?: unknown[];
}) {
  return value.verdict === 'needs_user'
    ? !value.approved && !!value.questions?.length
    : !value.questions?.length;
}
export const reviewPayloadSchema = z
  .object({
    approved: z.boolean(),
    summary: z.string().trim().min(1),
    findings: z.array(z.string()),
    verdict: z.enum(['pass', 'rework', 'escalate', 'needs_user']),
    questions: reviewQuestionsSchema.optional(),
  })
  .strict();
export const reviewSchema = z
  .object({
    approved: z.boolean(),
    summary: z.string().min(1),
    findings: z.array(z.string()),
    verdict: reviewPayloadSchema.shape.verdict.optional(),
    questions: reviewQuestionsSchema.optional(),
    model: z
      .object({
        agentKind: agentKindSchema,
        harnessId: z.string().optional(),
        providerId: z.string().optional(),
        model: z.string().min(1),
        effort: z.string().optional(),
        agentVersion: z.string().optional(),
      })
      .strict()
      .optional(),
    modelIdentity: z
      .object({
        agentKind: agentKindSchema,
        harnessId: z.string().optional(),
        providerId: z.string().optional(),
        model: z.string().min(1),
        effort: z.string().optional(),
        agentVersion: z.string().optional(),
      })
      .strict()
      .optional(),
    head: z.string().optional(),
    base: z.string().optional(),
    tests: z.array(z.any()).optional(),
    agentKind: agentKindSchema.optional(),
    agentVersion: z.string().optional(),
  })
  .strict()
  .refine(validReviewQuestions, 'Invalid review questions or needs_user approval');
export const mergeSchema = z.object({ approved: z.boolean(), reason: z.string().min(1) }).strict();
export const clarificationInput = z
  .object({
    projectId: z.string().min(1),
    sourceMessageId: z.string().min(1),
    taskId: z.string().min(1).optional(),
    sourceIntent: z.string().trim().min(1).max(100).optional(),
    questions: reviewQuestionsSchema.refine((questions) => questions.length > 0),
    review: z
      .object({
        runId: z.string().min(1),
        axis: z.enum(['primary', 'secondary', 'standards', 'spec']),
        head: z.string().min(1),
        base: z.string().min(1),
        pullRequest: z
          .object({
            number: z.number().int().positive(),
            repository: z.string().min(1),
            headBranch: z.string().min(1),
            baseBranch: z.string().min(1),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export const clarificationAnswerInput = z
  .record(z.string().min(1), z.union([z.string(), z.array(z.string())]))
  .refine((value) => Object.keys(value).length > 0, 'Clarification answer is required');
export const resolveIncidentInput = z
  .object({
    incidentId: z.string().min(1),
    action: z.enum(['resolved', 'paused', 'waiting_user']),
    guidance: z.string().trim().max(16000).optional(),
  })
  .strict();
const ownerAnswerResult = z
  .object({
    kind: z.literal('answer'),
    answer: z.string().trim().min(1).max(8000),
    summary: z.string().trim().min(1).max(1000),
  })
  .strict();
export const ownerResultSchema = z
  .object({
    result: z.discriminatedUnion('kind', [
      ownerAnswerResult,
      z
        .object({ kind: z.literal('needs_alignment'), request: z.string().trim().min(1).max(4000) })
        .strict(),
    ]),
  })
  .strict();
export const ownerAnswerSchema = z.object({ result: ownerAnswerResult }).strict();
/** The on-call engineer's one disposition for an Incident; `question` is required for `ask_user`. */
export const oncallSettleInput = z
  .object({
    action: z.enum(['retry', 'fixed', 'resync', 'ask_user']),
    diagnosis: z.string().trim().min(1).max(4000),
    question: z.string().trim().min(1).max(2000).optional(),
  })
  .strict();
export const messageDescriptorSchema = z
  .object({
    code: z.string().min(1),
    params: z
      .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
      .optional(),
    detail: z.string().optional(),
  })
  .strict();
export const incidentInput = z
  .object({
    projectId: z.string().min(1),
    taskId: z.string().min(1).optional(),
    runId: z.string().min(1).optional(),
    phase: z.string().trim().min(1).max(200),
    message: z.string().max(16000),
    descriptor: messageDescriptorSchema.optional(),
    evidence: z.string().max(32000).optional(),
  })
  .strict();
export const jsonSchema = (schema: z.ZodType) =>
  z.toJSONSchema(schema, { target: 'draft-7' }) as Record<string, unknown>;
