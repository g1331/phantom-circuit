import {
  spawn,
  type ChildProcessWithoutNullStreams,
  type SpawnOptionsWithoutStdio,
} from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { stripVTControlCharacters } from 'node:util';
import {
  AgentTurnError,
  type AgentAllowance,
  type AgentBackend,
  type AgentCapabilities,
  type AgentLegacyModel,
  type AgentMcpEndpoint,
  type AgentModelCapability,
  type AgentProbeResult,
  type AgentProfile,
  type AgentPromptOptions,
  type AgentReadOnlyForkOptions,
  type AgentSession,
  type AgentSessionOptions,
  type AgentSteerReconciliation,
  type AgentThreadOptions,
  type AgentToolHandler,
  type AgentToolSpec,
  type AgentTurnResult,
  type AgentUsage,
} from './agent-backend.ts';
import { execCli, resolveCliCommand } from './cli-spawn.ts';
import { McpHostServer, type McpRunGrant } from './mcp-host.ts';
import { terminate } from './process.ts';
import { redact } from './redaction.ts';
import { Fault } from './store-core.ts';

const DEFAULT_TURN_TIMEOUT_MS = 45 * 60_000;
const DEFAULT_MCP_SERVER_NAME = 'phantom_host';
const CLAUDE_VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const READ_ONLY_DISALLOWED_TOOLS = 'Bash,Edit,Write,NotebookEdit';
const READ_ONLY_BUILTIN_TOOLS = 'Read,Grep,Glob';
const WRITABLE_BUILTIN_TOOLS = [
  'Bash',
  'Read',
  'Edit',
  'Write',
  'NotebookEdit',
  'Glob',
  'Grep',
];

const CLAUDE_CAPABILITIES: AgentCapabilities = {
  sessions: true,
  streaming: true,
  steering: false,
  followUp: false,
  abort: true,
  images: false,
  hostTools: true,
  usage: true,
  accountAllowance: false,
  modelListing: true,
  nestedAgents: false,
  extensions: false,
  rules: false,
  skills: false,
};

const CLAUDE_DEFAULT_MODELS: AgentModelCapability[] = [
  {
    id: 'sonnet',
    model: 'sonnet',
    provider: 'claude',
    displayName: 'Claude Sonnet (CLI alias)',
    reasoning: true,
    reasoningEfforts: ['low', 'medium', 'high', 'max'],
    supportedReasoningEfforts: [
      { reasoningEffort: 'low' },
      { reasoningEffort: 'medium' },
      { reasoningEffort: 'high' },
      { reasoningEffort: 'max' },
    ],
  },
  {
    id: 'opus',
    model: 'opus',
    provider: 'claude',
    displayName: 'Claude Opus (CLI alias)',
    reasoning: true,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    supportedReasoningEfforts: [
      { reasoningEffort: 'low' },
      { reasoningEffort: 'medium' },
      { reasoningEffort: 'high' },
      { reasoningEffort: 'xhigh' },
      { reasoningEffort: 'max' },
    ],
  },
  {
    id: 'haiku',
    model: 'haiku',
    provider: 'claude',
    displayName: 'Claude Haiku (CLI alias)',
    reasoning: false,
    reasoningEfforts: ['low', 'medium'],
    supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }],
  },
];

export interface ClaudeCodeBackendOptions {
  binaryPath?: string;
  args?: string[];
  configDir?: string;
  env?: Record<string, string>;
  dataDir?: string;
  turnTimeoutMs?: number;
  spawn?: (
    binary: string,
    args: string[],
    options: SpawnOptionsWithoutStdio,
  ) => ChildProcessWithoutNullStreams;
  exec?: (
    binary: string,
    args: string[],
    options?: {
      cwd?: string;
      env?: NodeJS.ProcessEnv;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ) => Promise<{ code: number; stdout: string; stderr: string }>;
}

interface ClaudeSessionState {
  id: string;
  claudeSessionId?: string;
  persisted: boolean;
  forkSourceId?: string;
  cwd: string;
  profile: AgentProfile;
  instructions: string;
  writable: boolean;
  ephemeral?: boolean;
  allowedTools?: string[];
  tools: AgentToolSpec[];
  toolHandler?: AgentToolHandler;
  mcpEndpoint?: AgentMcpEndpoint;
  ownedGrant?: McpRunGrant;
}

interface ClaudeAuthStatus {
  loggedIn: boolean;
  authMethod?: string;
  apiProvider?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function numberOrUndefined(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  return undefined;
}

function normalizeClaudeModel(model: string): string {
  const trimmed = model.trim();
  const slash = trimmed.indexOf('/');
  if (slash > 0 && ['anthropic', 'claude'].includes(trimmed.slice(0, slash).toLowerCase())) {
    return trimmed.slice(slash + 1);
  }
  return trimmed;
}

function isMissingSessionError(text: string): boolean {
  return /no conversation found|session.*not found|could not find.*session|conversation.*not found|invalid session|unknown session|does not exist/i.test(
    text,
  );
}

function normalizeClaudeUsage(frame: Record<string, unknown>, turnId: string): AgentUsage | undefined {
  const usage = isRecord(frame.usage) ? frame.usage : undefined;
  const rawInput = numberOrUndefined(usage?.input_tokens);
  const outputTokens = numberOrUndefined(usage?.output_tokens);
  const cachedInputTokens = numberOrUndefined(usage?.cache_read_input_tokens);
  const cacheWriteTokens = numberOrUndefined(usage?.cache_creation_input_tokens);
  const inputTokens =
    rawInput !== undefined || cachedInputTokens !== undefined || cacheWriteTokens !== undefined
      ? (rawInput ?? 0) + (cachedInputTokens ?? 0) + (cacheWriteTokens ?? 0)
      : undefined;
  const totalTokens =
    inputTokens !== undefined || outputTokens !== undefined
      ? (inputTokens ?? 0) + (outputTokens ?? 0)
      : undefined;
  const estimatedUsd = numberOrUndefined(frame.total_cost_usd);
  let contextWindow: number | undefined;
  if (isRecord(frame.modelUsage)) {
    for (const entry of Object.values(frame.modelUsage)) {
      if (isRecord(entry)) {
        const cw = numberOrUndefined(entry.contextWindow);
        if (cw !== undefined) contextWindow = Math.max(contextWindow ?? 0, cw);
      }
    }
  }
  const normalized: AgentUsage = {
    turnId,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(estimatedUsd !== undefined ? { estimatedUsd } : {}),
  };
  return Object.keys(normalized).length > 1 ? normalized : undefined;
}

function normalizedToolItem(id: string, name: string, input: unknown) {
  if (name === 'Bash' || name === 'PowerShell') {
    const command =
      isRecord(input) && typeof input.command === 'string'
        ? input.command
        : JSON.stringify(input ?? {});
    return { id, type: 'commandExecution', command };
  }
  if (name === 'Edit' || name === 'Write' || name === 'NotebookEdit') {
    const filePath =
      isRecord(input) && typeof input.file_path === 'string'
        ? input.file_path
        : isRecord(input) && typeof input.path === 'string'
          ? input.path
          : '';
    return {
      id,
      type: 'fileChange',
      changes: filePath ? [{ path: filePath }] : [],
    };
  }
  return {
    id,
    type: 'dynamicToolCall',
    tool: name,
    arguments: input,
  };
}

/**
 * Native Claude Code CLI backend (`claude -p --output-format stream-json`).
 * Preserves native subscription authentication (zero credential copying),
 * enforces `--strict-mcp-config`, supports `CLAUDE_CONFIG_DIR` multi-account
 * isolation, real saved `--resume` sessions, and independent read-only
 * `--fork-session` owner conversations.
 */
export class ClaudeCodeBackend extends EventEmitter implements AgentBackend {
  readonly capabilities = CLAUDE_CAPABILITIES;
  private readonly options: ClaudeCodeBackendOptions;
  private readonly sessions = new Map<string, ClaudeSessionState>();
  private readonly activeChildren = new Map<string, ChildProcessWithoutNullStreams>();
  private internalMcpHost?: McpHostServer;
  private version?: string;
  private started = false;

  constructor(options: ClaudeCodeBackendOptions = {}) {
    super();
    this.options = options;
  }

  private childEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (this.options.env) {
      Object.assign(env, this.options.env);
    }
    if (this.options.configDir) {
      env.CLAUDE_CONFIG_DIR = resolve(this.options.configDir);
    }
    return env;
  }

  private binary(): string {
    return this.options.binaryPath?.trim() || 'claude';
  }

  private async runExec(
    args: string[],
    options: { cwd?: string; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    const env = this.childEnv();
    const binary = this.binary();
    if (this.options.exec) {
      return this.options.exec(binary, args, { ...options, env });
    }
    return execCli(binary, args, {
      ...options,
      env,
      spawn: this.options.spawn,
    });
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    if (!this.options.spawn && !this.options.exec) {
      const res = await this.runExec(['--version'], { timeoutMs: 15_000 });
      if (res.code === 0) {
        this.version = res.stdout.trim().split(/\r?\n/)[0]?.slice(0, 200);
        if (this.version) {
          this.emit('notification', 'agent/ready', { agentVersion: this.version });
        }
      }
    }
  }

  async stop(): Promise<void> {
    const children = [...this.activeChildren.values()];
    this.activeChildren.clear();
    await Promise.allSettled(children.map((child) => terminate(child)));
    for (const session of this.sessions.values()) {
      session.ownedGrant?.revoke();
      session.ownedGrant = undefined;
    }
    this.sessions.clear();
    if (this.internalMcpHost) {
      await this.internalMcpHost.stop().catch(() => {});
      this.internalMcpHost = undefined;
    }
    this.started = false;
  }

  async dispose(): Promise<void> {
    await this.stop();
  }

  async models(): Promise<AgentLegacyModel[]> {
    return CLAUDE_DEFAULT_MODELS.map((m) => ({
      id: m.id,
      model: m.model,
      displayName: m.displayName ?? m.id,
      supportedReasoningEfforts: m.supportedReasoningEfforts,
      provider: m.provider,
      reasoning: m.reasoning,
    }));
  }

  async modelCapabilities(): Promise<AgentModelCapability[]> {
    return CLAUDE_DEFAULT_MODELS.map((m) => structuredClone(m));
  }

  async validate(profile: AgentProfile): Promise<void> {
    if (!profile.model?.trim()) {
      throw new Fault('Claude Code 模型配置不能为空', 400);
    }
    if (
      profile.effort?.trim() &&
      profile.effort !== 'default' &&
      !CLAUDE_VALID_EFFORTS.has(profile.effort.trim())
    ) {
      throw new Fault(`Claude Code 不支持推理档位：${profile.effort}`, 409);
    }
  }

  private async ensureMcpEndpoint(state: ClaudeSessionState): Promise<AgentMcpEndpoint | undefined> {
    if (state.mcpEndpoint) return state.mcpEndpoint;
    if (!state.tools.length || !state.toolHandler) return undefined;
    if (!this.internalMcpHost) {
      this.internalMcpHost = new McpHostServer();
      await this.internalMcpHost.start();
    }
    state.ownedGrant?.revoke();
    const grant = this.internalMcpHost.registerRun({
      runId: state.id,
      role: state.writable ? 'dev' : 'pm',
      projectId: 'standalone',
      tools: state.tools,
      handler: state.toolHandler,
    });
    state.ownedGrant = grant;
    state.mcpEndpoint = {
      url: grant.url,
      token: grant.token,
      serverName: DEFAULT_MCP_SERVER_NAME,
    };
    return state.mcpEndpoint;
  }

  async thread(options: AgentThreadOptions): Promise<string> {
    await this.validate(options.profile);
    const resuming = Boolean(options.threadId?.trim());
    const id = resuming ? options.threadId!.trim() : randomUUID();
    const state: ClaudeSessionState = {
      id,
      claudeSessionId: id,
      persisted: resuming,
      cwd: options.cwd,
      profile: { ...options.profile },
      instructions: options.instructions,
      writable: options.writable,
      ephemeral: options.ephemeral,
      allowedTools: options.allowedTools,
      tools: options.tools ? [...options.tools] : [],
      toolHandler: options.toolHandler,
      mcpEndpoint: options.mcpEndpoint,
    };
    this.sessions.set(id, state);
    return id;
  }

  async forkReadOnlyThread(options: AgentReadOnlyForkOptions): Promise<string> {
    if (!options.sourceThreadId?.trim()) {
      throw new Fault('负责人问答缺少原工作会话 ID', 409, {
        code: 'session_history_unavailable',
      });
    }
    await this.validate(options.profile);
    const handleId = randomUUID();
    const state: ClaudeSessionState = {
      id: handleId,
      claudeSessionId: undefined,
      persisted: false,
      forkSourceId: options.sourceThreadId.trim(),
      cwd: options.cwd,
      profile: { ...options.profile },
      instructions: options.instructions,
      writable: false,
      ephemeral: false,
      allowedTools: ['read', 'grep', 'glob'],
      tools: [],
      toolHandler: async () => {
        throw new Fault('负责人问答没有宿主工具权限', 403);
      },
    };
    this.sessions.set(handleId, state);
    return handleId;
  }

  async createSession(options: AgentSessionOptions): Promise<AgentSession> {
    if (!options.profile) throw new Fault('Claude Code 会话需要模型配置', 400);
    const id = await this.thread({
      cwd: options.cwd ?? process.cwd(),
      profile: options.profile,
      instructions: options.instructions ?? '',
      writable: options.writable ?? false,
      ephemeral: options.ephemeral,
      allowedTools: options.allowedTools,
      tools: options.tools,
      toolHandler: options.toolHandler,
      mcpEndpoint: options.mcpEndpoint,
      onUserInput: options.onUserInput,
    });
    return this.sessionHandle(id, options);
  }

  async resumeSession(options: AgentSessionOptions): Promise<AgentSession> {
    if (!options.profile) throw new Fault('Claude Code 会话需要模型配置', 400);
    const sessionId = options.sessionId ?? options.sessionPath;
    if (!sessionId?.trim()) throw new Fault('恢复 Claude Code 会话需要 sessionId', 400);
    const id = await this.thread({
      cwd: options.cwd ?? process.cwd(),
      profile: options.profile,
      instructions: options.instructions ?? '',
      threadId: sessionId.trim(),
      writable: options.writable ?? false,
      allowedTools: options.allowedTools,
      tools: options.tools,
      toolHandler: options.toolHandler,
      mcpEndpoint: options.mcpEndpoint,
      onUserInput: options.onUserInput,
    });
    return this.sessionHandle(id, options);
  }

  async turn(
    sessionId: string,
    prompt: string,
    profile: AgentProfile,
    signal?: AbortSignal,
    outputSchema?: unknown,
    onTurn?: (id: string) => void,
    imagePaths?: string[],
  ): Promise<string> {
    const result = await this.prompt(sessionId, prompt, {
      profile,
      signal,
      outputSchema,
      onTurn,
      imagePaths,
    });
    if (result.status !== 'completed') {
      throw new AgentTurnError(
        result.status === 'interrupted' ? '执行已暂停' : 'Claude Code 回合失败',
        result.status,
      );
    }
    return result.text;
  }

  async prompt(
    sessionId: string,
    message: string,
    options: AgentPromptOptions = {},
  ): Promise<AgentTurnResult> {
    const state = this.sessions.get(sessionId);
    if (!state) {
      throw new Fault(`Claude Code 会话不存在：${sessionId}`, 409, {
        code: 'session_history_unavailable',
      });
    }
    if (options.signal?.aborted) {
      throw new AgentTurnError('执行已暂停', 'interrupted', 'aborted');
    }
    if (this.activeChildren.has(sessionId)) {
      throw new AgentTurnError('Claude Code 会话已有运行中的回合', 'failed', 'busy');
    }

    const effectiveProfile = options.profile ?? state.profile;
    await this.validate(effectiveProfile);
    const mcpEndpoint = state.tools.length > 0 ? await this.ensureMcpEndpoint(state) : undefined;
    const serverName = mcpEndpoint?.serverName ?? DEFAULT_MCP_SERVER_NAME;
    const mcpConfigDir = this.options.dataDir
      ? join(resolve(this.options.dataDir), 'agents', 'claude', 'mcp')
      : join(tmpdir(), 'phantom-claude-mcp');
    await mkdir(mcpConfigDir, { recursive: true });
    const mcpConfigPath = join(mcpConfigDir, `mcp-${randomUUID()}.json`);
    const mcpConfigPayload = mcpEndpoint
      ? {
          mcpServers: {
            [serverName]: {
              type: 'http',
              url: mcpEndpoint.url,
              headers: {
                Authorization: `Bearer ${mcpEndpoint.token}`,
              },
            },
          },
        }
      : { mcpServers: {} };
    await writeFile(mcpConfigPath, JSON.stringify(mcpConfigPayload), {
      mode: 0o600,
      flag: 'wx',
    });

    const cliArgs: string[] = [
      ...(this.options.args ?? []),
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--strict-mcp-config',
      '--mcp-config',
      mcpConfigPath,
    ];

    const modelId = normalizeClaudeModel(effectiveProfile.model);
    if (modelId && modelId !== 'default') {
      cliArgs.push('--model', modelId);
    }
    if (effectiveProfile.effort && CLAUDE_VALID_EFFORTS.has(effectiveProfile.effort)) {
      cliArgs.push('--effort', effectiveProfile.effort);
    }
    if (state.instructions) {
      cliArgs.push('--append-system-prompt', state.instructions);
    }

    const mcpAllowedTools = mcpEndpoint
      ? state.tools.map((tool) => `mcp__${serverName}__${tool.name}`)
      : [];

    if (!state.writable) {
      cliArgs.push('--permission-mode', 'plan');
      cliArgs.push('--disallowedTools', READ_ONLY_DISALLOWED_TOOLS);
      const noBuiltIns =
        Array.isArray(state.allowedTools) && state.allowedTools.length === 0;
      cliArgs.push('--tools', noBuiltIns ? '' : READ_ONLY_BUILTIN_TOOLS);
      if (mcpAllowedTools.length > 0) {
        const allowed = noBuiltIns
          ? mcpAllowedTools
          : ['Read', 'Grep', 'Glob', ...mcpAllowedTools];
        cliArgs.push('--allowedTools', allowed.join(','));
      }
    } else {
      cliArgs.push('--permission-mode', 'acceptEdits');
      cliArgs.push(
        '--allowedTools',
        [...WRITABLE_BUILTIN_TOOLS, ...mcpAllowedTools].join(','),
      );
    }

    const isForking = Boolean(state.forkSourceId);
    const isResuming = !isForking && state.persisted && Boolean(state.claudeSessionId);
    if (isForking) {
      cliArgs.push('--resume', state.forkSourceId!, '--fork-session');
    } else if (isResuming) {
      cliArgs.push('--resume', state.claudeSessionId!);
    } else if (state.ephemeral) {
      cliArgs.push('--no-session-persistence');
    } else if (state.claudeSessionId) {
      cliArgs.push('--session-id', state.claudeSessionId);
    }

    if (options.outputSchema) {
      cliArgs.push('--json-schema', JSON.stringify(options.outputSchema));
    }

    const turnId = randomUUID();
    options.onTurn?.(turnId);

    try {
      if (options.signal?.aborted) {
        throw new AgentTurnError('执行已暂停', 'interrupted', 'aborted');
      }
      const resolved = this.options.spawn
        ? { binary: this.binary(), args: cliArgs }
        : await resolveCliCommand(this.binary(), cliArgs);
      if (options.signal?.aborted) {
        throw new AgentTurnError('执行已暂停', 'interrupted', 'aborted');
      }
      const launch = this.options.spawn ?? spawn;
      const env = this.childEnv();
      const child = launch(resolved.binary, resolved.args, {
        cwd: state.cwd,
        env,
        windowsHide: true,
        stdio: 'pipe',
        shell: false,
      });
      this.activeChildren.set(sessionId, child);

      const result = await this.collectStreamTurn(
        child,
        state,
        turnId,
        message,
        isResuming,
        isForking,
        options,
      );

      return result;
    } finally {
      this.activeChildren.delete(sessionId);
      await unlink(mcpConfigPath).catch(() => {});
    }
  }

  private collectStreamTurn(
    child: ChildProcessWithoutNullStreams,
    state: ClaudeSessionState,
    turnId: string,
    message: string,
    isResuming: boolean,
    isForking: boolean,
    options: AgentPromptOptions,
  ): Promise<AgentTurnResult> {
    return new Promise((resolveTurn, rejectTurn) => {
      let settled = false;
      let aborted = false;
      let timedOut = false;
      let observedSessionId: string | undefined;
      let streamedText = '';
      let assistantText = '';
      let resultText: string | undefined;
      let resultIsError = false;
      let resultErrorText = '';
      let lastUsage: AgentUsage | undefined;
      let rawResult: unknown;
      let stderrText = '';
      const startedTools = new Map<string, ReturnType<typeof normalizedToolItem>>();

      const timeoutMs =
        options.timeoutMs ?? this.options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;

      const cleanup = () => {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        reader.close();
        errReader.close();
      };

      const finishReject = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        this.emit('notification', 'turn/completed', {
          threadId: state.id,
          turn: {
            id: turnId,
            status: aborted ? 'interrupted' : 'failed',
            error: { message: error.message },
          },
          ...(lastUsage ? { usage: lastUsage } : {}),
        });
        rejectTurn(error);
      };

      const finishResolve = (turnResult: AgentTurnResult) => {
        if (settled) return;
        settled = true;
        cleanup();
        this.emit('notification', 'turn/completed', {
          threadId: state.id,
          turn: { id: turnId, status: turnResult.status },
          ...(turnResult.usage ? { usage: turnResult.usage } : {}),
        });
        resolveTurn(turnResult);
      };

      const onAbort = () => {
        aborted = true;
        void terminate(child).catch(() => {});
        finishReject(new AgentTurnError('执行已暂停', 'interrupted', 'aborted'));
      };

      const timer = setTimeout(() => {
        timedOut = true;
        void terminate(child).catch(() => {});
        finishReject(new AgentTurnError('Agent 超过单次运行时限', 'failed', 'timeout'));
      }, timeoutMs);
      timer.unref();

      options.signal?.addEventListener('abort', onAbort, { once: true });
      if (options.signal?.aborted) {
        onAbort();
        return;
      }

      const reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
      reader.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let frame: unknown;
        try {
          frame = JSON.parse(trimmed);
        } catch {
          this.emit('diagnostic', redact(stripVTControlCharacters(trimmed)).slice(-3000));
          return;
        }
        if (!isRecord(frame)) return;
        if (typeof frame.session_id === 'string' && frame.session_id.trim()) {
          observedSessionId = frame.session_id.trim();
        }
        const type = frame.type;
        if (type === 'system' && frame.subtype === 'init') {
          this.emit('notification', 'turn/started', {
            threadId: state.id,
            turn: { id: turnId },
            sessionId: observedSessionId,
          });
          return;
        }
        if (type === 'stream_event' && isRecord(frame.event)) {
          const ev = frame.event;
          if (
            ev.type === 'content_block_delta' &&
            isRecord(ev.delta) &&
            ev.delta.type === 'text_delta' &&
            typeof ev.delta.text === 'string'
          ) {
            streamedText += ev.delta.text;
            this.emit('notification', 'item/agentMessage/delta', {
              threadId: state.id,
              turnId,
              itemId: 'assistant',
              delta: ev.delta.text,
            });
          } else if (
            ev.type === 'content_block_start' &&
            isRecord(ev.content_block) &&
            ev.content_block.type === 'tool_use' &&
            typeof ev.content_block.name === 'string'
          ) {
            const toolId =
              typeof ev.content_block.id === 'string' ? ev.content_block.id : randomUUID();
            const item = normalizedToolItem(toolId, ev.content_block.name, ev.content_block.input);
            startedTools.set(toolId, item);
            this.emit('notification', 'item/started', {
              threadId: state.id,
              turnId,
              item,
            });
          }
          return;
        }
        if (type === 'assistant' && isRecord(frame.message)) {
          const content = Array.isArray(frame.message.content) ? frame.message.content : [];
          let chunkText = '';
          for (const block of content) {
            if (!isRecord(block)) continue;
            if (block.type === 'text' && typeof block.text === 'string') {
              chunkText += block.text;
            } else if (block.type === 'tool_use' && typeof block.name === 'string') {
              const toolId = typeof block.id === 'string' ? block.id : randomUUID();
              if (!startedTools.has(toolId)) {
                const item = normalizedToolItem(toolId, block.name, block.input);
                startedTools.set(toolId, item);
                this.emit('notification', 'item/started', {
                  threadId: state.id,
                  turnId,
                  item,
                });
              }
            }
          }
          if (chunkText) {
            assistantText = chunkText;
            if (!streamedText) {
              this.emit('notification', 'item/agentMessage/delta', {
                threadId: state.id,
                turnId,
                itemId: typeof frame.message.id === 'string' ? frame.message.id : 'assistant',
                delta: chunkText,
              });
            }
          }
          return;
        }
        if (type === 'user' && isRecord(frame.message)) {
          const content = Array.isArray(frame.message.content) ? frame.message.content : [];
          for (const block of content) {
            if (!isRecord(block) || block.type !== 'tool_result') continue;
            const toolId = typeof block.tool_use_id === 'string' ? block.tool_use_id : '';
            const item = startedTools.get(toolId);
            if (!item) continue;
            startedTools.delete(toolId);
            const isError = block.is_error === true;
            this.emit('notification', 'item/completed', {
              threadId: state.id,
              turnId,
              item: {
                ...item,
                status: isError ? 'failed' : 'completed',
                ...(item.type === 'commandExecution' ? { exitCode: isError ? 1 : 0 } : {}),
              },
            });
          }
          return;
        }
        if (type === 'result') {
          rawResult = frame;
          const usage = normalizeClaudeUsage(frame, turnId);
          if (usage) {
            lastUsage = usage;
            this.emit('notification', 'thread/tokenUsage/updated', {
              threadId: state.id,
              turnId,
              usage,
            });
          }
          if (frame.is_error === true || (typeof frame.subtype === 'string' && frame.subtype.startsWith('error'))) {
            resultIsError = true;
            const errors = Array.isArray(frame.errors)
              ? frame.errors.map((e) => String(e)).join('; ')
              : '';
            resultErrorText =
              (typeof frame.result === 'string' && frame.result) ||
              errors ||
              `Claude Code turn failed (${String(frame.subtype ?? 'error')})`;
          } else if (frame.structured_output !== undefined) {
            resultText =
              typeof frame.structured_output === 'string'
                ? frame.structured_output
                : JSON.stringify(frame.structured_output);
          } else if (typeof frame.result === 'string') {
            resultText = frame.result;
          }
        }
      });

      const errReader = createInterface({ input: child.stderr, crlfDelay: Infinity });
      errReader.on('line', (line) => {
        const clean = redact(stripVTControlCharacters(line)).slice(-3000);
        if (clean.trim()) {
          stderrText = `${stderrText}${clean}\n`.slice(-6000);
          this.emit('diagnostic', clean);
        }
      });

      child.once('error', (error) => {
        finishReject(
          new AgentTurnError(
            `无法启动 Claude Code CLI：${redact(error.message)}`,
            'failed',
            'spawn_error',
          ),
        );
      });

      child.once('close', (code) => {
        if (settled) return;
        if (aborted) {
          finishReject(new AgentTurnError('执行已暂停', 'interrupted', 'aborted'));
          return;
        }
        if (timedOut) {
          finishReject(new AgentTurnError('Agent 超过单次运行时限', 'failed', 'timeout'));
          return;
        }

        const combinedError = [resultErrorText, stderrText.trim()].filter(Boolean).join('\n');

        if ((isResuming || isForking) && (code !== 0 || resultIsError)) {
          if (isMissingSessionError(combinedError)) {
            finishReject(
              new Fault(
                `Claude Code 会话历史不可用，拒绝回退为空白会话：${redact(combinedError)}`,
                409,
                { code: 'session_history_unavailable' },
              ),
            );
            return;
          }
          finishReject(
            new Fault(
              `Claude Code 恢复会话失败 (${code ?? 'unknown'})：${redact(combinedError || '未知错误')}`,
              409,
              { code: 'session_history_unavailable' },
            ),
          );
          return;
        }

        if (code !== 0 || resultIsError) {
          finishReject(
            new AgentTurnError(
              redact(combinedError || `Claude Code 进程退出 (${code ?? 'unknown'})`),
              'failed',
            ),
          );
          return;
        }

        if (isResuming && observedSessionId && observedSessionId !== state.claudeSessionId) {
          finishReject(
            new Fault(
              `Claude Code 返回了不同的会话 ID（请求 ${state.claudeSessionId}，实际 ${observedSessionId}），拒绝静默回退为空白会话`,
              409,
              { code: 'session_history_unavailable' },
            ),
          );
          return;
        }

        if (isForking) {
          if (!observedSessionId || observedSessionId === state.forkSourceId) {
            finishReject(new Fault('负责人问答未创建独立会话', 409));
            return;
          }
          state.claudeSessionId = observedSessionId;
          state.persisted = true;
          state.forkSourceId = undefined;
        } else if (!state.ephemeral) {
          if (observedSessionId) state.claudeSessionId = observedSessionId;
          state.persisted = true;
        }

        const finalText = resultText ?? (assistantText || streamedText);
        this.emit('notification', 'item/completed', {
          threadId: state.id,
          turnId,
          item: { id: 'assistant', type: 'agentMessage', text: finalText },
        });
        finishResolve({
          sessionId: state.claudeSessionId ?? state.id,
          turnId,
          text: finalText,
          status: 'completed',
          usage: lastUsage,
          raw: rawResult,
        });
      });

      child.stdin.on('error', () => {});
      child.stdin.end(message);
    });
  }

  async steer(): Promise<void> {
    throw new Fault('Claude Code CLI 不支持回合内 steer', 409);
  }

  async followUp(): Promise<void> {
    throw new Fault('Claude Code CLI 不支持回合内 followUp', 409);
  }

  async reconcileSteer(): Promise<AgentSteerReconciliation> {
    return 'unknown';
  }

  async abort(sessionId: string): Promise<void> {
    const child = this.activeChildren.get(sessionId);
    if (!child) return;
    await terminate(child).catch(() => {});
  }

  private async readAuthStatus(): Promise<ClaudeAuthStatus> {
    const res = await this.runExec(['auth', 'status', '--json'], { timeoutMs: 15_000 });
    if (res.code !== 0 && !res.stdout.trim()) {
      return { loggedIn: false };
    }
    try {
      const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
      return {
        loggedIn: parsed.loggedIn === true,
        authMethod: typeof parsed.authMethod === 'string' ? parsed.authMethod : undefined,
        apiProvider: typeof parsed.apiProvider === 'string' ? parsed.apiProvider : undefined,
      };
    } catch {
      return { loggedIn: res.code === 0 };
    }
  }

  async accountAllowance(): Promise<AgentAllowance> {
    const auth = await this.readAuthStatus();
    if (!auth.loggedIn) {
      return {
        status: 'authentication_error',
        code: 'authentication_error',
        error: 'Claude Code 未登录，请在本机执行 claude auth login',
      };
    }
    return {
      status: 'unavailable',
      code: 'unsupported',
      account: {
        type: auth.authMethod || 'claude_subscription',
        ...(auth.apiProvider ? { planType: auth.apiProvider } : {}),
      },
      error: 'Claude Code CLI 未提供额度查询接口',
    };
  }

  async probe(): Promise<AgentProbeResult> {
    const verRes = await this.runExec(['--version'], { timeoutMs: 15_000 });
    if (verRes.code !== 0) {
      throw new Fault(
        `Claude Code CLI 不可用：${redact(verRes.stderr || verRes.stdout || 'claude not found')}`,
        503,
      );
    }
    const version = verRes.stdout.trim().split(/\r?\n/)[0]?.slice(0, 200);
    this.version = version;
    const allowance = await this.accountAllowance();
    return {
      backend: 'claude',
      protocol: 'claude-stream-json',
      version,
      models: await this.modelCapabilities(),
      capabilities: CLAUDE_CAPABILITIES,
      allowance,
    };
  }

  private sessionHandle(id: string, options: AgentSessionOptions): AgentSession {
    return {
      id,
      sessionId: id,
      prompt: (message, promptOptions = {}) =>
        this.prompt(id, message, {
          ...promptOptions,
          profile: promptOptions.profile ?? options.profile,
        }),
      steer: () => this.steer(),
      followUp: () => this.followUp(),
      reconcileSteer: () => this.reconcileSteer(),
      abort: () => this.abort(id),
      dispose: () => this.dispose(),
      on: (event, listener) => this.on(event, listener),
      off: (event, listener) => this.off(event, listener),
    };
  }
}
