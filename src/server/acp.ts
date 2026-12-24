import {
  spawn,
  type ChildProcessWithoutNullStreams,
  type SpawnOptionsWithoutStdio,
} from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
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
import { resolveCliCommand } from './cli-spawn.ts';
import { McpHostServer, type McpRunGrant } from './mcp-host.ts';
import { terminate } from './process.ts';
import { redact } from './redaction.ts';
import { runtimePath } from './runtime-paths.ts';
import { Fault } from './store-core.ts';

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_TURN_TIMEOUT_MS = 45 * 60_000;
const ACP_PROTOCOL_VERSION = 1;
const DEFAULT_MCP_SERVER_NAME = 'phantom_host';

export interface AcpBackendOptions {
  binaryPath: string;
  args?: string[];
  configDir?: string;
  env?: Record<string, string>;
  dataDir?: string;
  requestTimeoutMs?: number;
  turnTimeoutMs?: number;
  spawn?: (
    binary: string,
    args: string[],
    options: SpawnOptionsWithoutStdio,
  ) => ChildProcessWithoutNullStreams;
}

interface JsonRpcWire {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

interface PendingRpc {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface AcpAgentCapabilities {
  loadSession?: boolean;
  mcpCapabilities?: {
    http?: boolean;
    sse?: boolean;
  };
  promptCapabilities?: {
    image?: boolean;
    audio?: boolean;
    embeddedContext?: boolean;
  };
  sessionCapabilities?: {
    fork?: unknown;
    resume?: unknown;
    list?: unknown;
    close?: unknown;
  };
}

interface AcpSessionState {
  id: string;
  cwd: string;
  writable: boolean;
  instructions: string;
  instructionsSent: boolean;
  profile?: AgentProfile;
  allowedToolNames: Set<string>;
  mcpServerName: string;
  ownedGrant?: McpRunGrant;
}

interface ActiveAcpTurn {
  sessionId: string;
  turnId: string;
  output: string;
  usage?: AgentUsage;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function numberOrUndefined(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  return undefined;
}

function assertWithinRoot(root: string, candidate: string, originalPath: string): void {
  const normalizedRoot = process.platform === 'win32' ? root.toLowerCase() : root;
  const normalizedCandidate = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
  const rel = relative(normalizedRoot, normalizedCandidate);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Fault(`路径超出分配的工作目录范围：${originalPath}`, 403);
  }
}

/**
 * Canonical workspace confinement resistant to both `..` traversal and symlink/junction escapes.
 */
async function resolvePathWithinWorkspace(
  cwd: string,
  targetPath: string,
  mode: 'read' | 'write',
): Promise<string> {
  const root = await realpath(resolve(cwd));
  const lexical = isAbsolute(targetPath) ? resolve(targetPath) : resolve(root, targetPath);
  assertWithinRoot(root, lexical, targetPath);

  if (mode === 'read') {
    const canonical = await realpath(lexical);
    assertWithinRoot(root, canonical, targetPath);
    return canonical;
  }

  // Write path: reject symlink target itself AND ensure every existing ancestor up to root
  // contains no symlink escaping root, returning a canonical write destination inside root.
  let existing = lexical;
  const missing: string[] = [];
  for (;;) {
    try {
      const info = await lstat(existing);
      if (info.isSymbolicLink()) {
        throw new Fault(`拒绝通过符号链接写入工作目录：${targetPath}`, 403);
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = dirname(existing);
      if (parent === existing) break;
      missing.unshift(relative(parent, existing));
      existing = parent;
    }
  }

  // Walk existing ancestors up to root and reject any symlink component within the workspace.
  let current = existing;
  while (
    (process.platform === 'win32' ? current.toLowerCase() : current) !==
    (process.platform === 'win32' ? root.toLowerCase() : root)
  ) {
    const info = await lstat(current);
    if (info.isSymbolicLink()) {
      throw new Fault(`拒绝通过符号链接目录写入工作目录：${targetPath}`, 403);
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  const canonicalExisting = await realpath(existing);
  assertWithinRoot(root, canonicalExisting, targetPath);
  const finalPath = missing.reduce((acc, part) => join(acc, part), canonicalExisting);
  assertWithinRoot(root, finalPath, targetPath);
  return finalPath;
}

function normalizeAcpUsage(raw: unknown, turnId: string): AgentUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const inputTokens = numberOrUndefined(raw.inputTokens ?? raw.input_tokens);
  const outputTokens = numberOrUndefined(raw.outputTokens ?? raw.output_tokens);
  const cachedInputTokens = numberOrUndefined(
    raw.cachedReadTokens ?? raw.cachedInputTokens ?? raw.cache_read_input_tokens,
  );
  const cacheWriteTokens = numberOrUndefined(
    raw.cachedWriteTokens ?? raw.cacheWriteTokens ?? raw.cache_creation_input_tokens,
  );
  const totalTokens = numberOrUndefined(raw.totalTokens ?? raw.total_tokens);
  const contextWindow = numberOrUndefined(raw.size ?? raw.contextWindow);
  const estimatedUsd = numberOrUndefined(
    isRecord(raw.cost) ? raw.cost.amount : raw.estimatedUsd,
  );
  const usage: AgentUsage = {
    turnId,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(estimatedUsd !== undefined ? { estimatedUsd } : {}),
  };
  return Object.keys(usage).length > 1 ? usage : undefined;
}

function parseAcpModels(raw: unknown): AgentModelCapability[] {
  if (!isRecord(raw)) return [];
  const list = Array.isArray(raw.availableModels)
    ? raw.availableModels
    : Array.isArray(raw.models)
      ? raw.models
      : [];
  return list
    .filter(isRecord)
    .map((entry) => {
      const id =
        typeof entry.modelId === 'string'
          ? entry.modelId
          : typeof entry.id === 'string'
            ? entry.id
            : '';
      const displayName = typeof entry.name === 'string' ? entry.name : id;
      return {
        id,
        model: id,
        displayName,
        reasoning: false,
        reasoningEfforts: [],
        supportedReasoningEfforts: [],
        raw: entry,
      } satisfies AgentModelCapability;
    })
    .filter((entry) => entry.id.length > 0);
}

/**
 * Generic spec-compliant Agent Client Protocol (ACP) backend over JSON-RPC 2.0 stdio.
 * Strictly vendor-agnostic: adapts solely through negotiated `initialize` capabilities
 * and standard ACP methods (`session/new`, `session/load`, `session/fork`, `session/prompt`,
 * `session/cancel`, `fs/read_text_file`, `fs/write_text_file`, `session/request_permission`).
 */
export class AcpBackend extends EventEmitter implements AgentBackend {
  private readonly options: AcpBackendOptions;
  private child?: ChildProcessWithoutNullStreams;
  private reader?: ReturnType<typeof createInterface>;
  private errReader?: ReturnType<typeof createInterface>;
  private seq = 0;
  private pending = new Map<number, PendingRpc>();
  private sessions = new Map<string, AcpSessionState>();
  private activeTurns = new Map<string, ActiveAcpTurn>();
  private internalMcpHost?: McpHostServer;
  private stopping = false;
  private fatal?: Error;
  private negotiatedProtocolVersion?: number;
  private agentInfo?: { name?: string; version?: string };
  private agentCapabilities: AcpAgentCapabilities = {};
  private cachedModels: AgentModelCapability[] = [];

  constructor(options: AcpBackendOptions) {
    super();
    this.options = options;
  }

  get capabilities(): AgentCapabilities {
    return {
      sessions: true,
      streaming: true,
      steering: false,
      followUp: false,
      abort: true,
      images: this.agentCapabilities.promptCapabilities?.image === true,
      hostTools: true,
      usage: true,
      accountAllowance: false,
      modelListing: true,
      nestedAgents: false,
      extensions: false,
      rules: false,
      skills: false,
    };
  }

  get initializedAgentInfo(): { name?: string; version?: string } | undefined {
    return this.agentInfo ? { ...this.agentInfo } : undefined;
  }

  private childEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (this.options.env) {
      Object.assign(env, this.options.env);
    }
    // Always apply configDir after user env so per-instance isolation stays authoritative.
    if (this.options.configDir) {
      const resolvedDir = resolve(this.options.configDir);
      env.ACP_CONFIG_DIR = resolvedDir;
      env.XDG_CONFIG_HOME = resolvedDir;
    }
    return env;
  }

  async start(): Promise<void> {
    if (this.child) return;
    this.stopping = false;
    this.fatal = undefined;
    const args = this.options.args ?? [];
    const resolved = this.options.spawn
      ? { binary: this.options.binaryPath, args }
      : await resolveCliCommand(this.options.binaryPath, args);
    const launch = this.options.spawn ?? spawn;
    const child = launch(resolved.binary, resolved.args, {
      env: this.childEnv(),
      windowsHide: true,
      stdio: 'pipe',
      shell: false,
    });
    this.child = child;
    this.reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.reader.on('line', (line) => this.handleLine(line));
    this.errReader = createInterface({ input: child.stderr, crlfDelay: Infinity });
    this.errReader.on('line', (line) => {
      const clean = redact(stripVTControlCharacters(line)).slice(-3000);
      if (clean.trim()) this.emit('diagnostic', clean);
    });
    child.on('error', (error) => {
      if (this.child === child && !this.stopping) this.fail(error);
    });
    child.on('close', (code) => {
      if (this.child === child && !this.stopping && !this.fatal) {
        this.fail(new Error(`ACP 进程退出 (${code ?? 'unknown'})`));
      }
    });
    child.stdin.on('error', (error) => {
      if (this.child === child && !this.stopping) this.fail(error);
    });

    try {
      const initResult = await this.request('initialize', {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: {
          fs: {
            readTextFile: true,
            writeTextFile: true,
          },
          terminal: false,
        },
        clientInfo: {
          name: 'phantom-circuit',
          version: '0.1.0',
        },
      });
      if (isRecord(initResult)) {
        if (typeof initResult.protocolVersion === 'number') {
          this.negotiatedProtocolVersion = initResult.protocolVersion;
        }
        if (isRecord(initResult.agentInfo)) {
          this.agentInfo = {
            name: typeof initResult.agentInfo.name === 'string' ? initResult.agentInfo.name : undefined,
            version:
              typeof initResult.agentInfo.version === 'string'
                ? initResult.agentInfo.version
                : undefined,
          };
        }
        if (isRecord(initResult.agentCapabilities)) {
          this.agentCapabilities = initResult.agentCapabilities as AcpAgentCapabilities;
        }
      }
      const versionLabel = [this.agentInfo?.name, this.agentInfo?.version]
        .filter(Boolean)
        .join(' ');
      if (versionLabel) {
        this.emit('notification', 'agent/ready', { agentVersion: versionLabel });
      }
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const stopError = new Error('ACP 客户端已停止');
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(stopError);
    }
    this.pending.clear();
    this.activeTurns.clear();
    for (const session of this.sessions.values()) {
      session.ownedGrant?.revoke();
      session.ownedGrant = undefined;
    }
    this.sessions.clear();
    this.reader?.close();
    this.reader = undefined;
    this.errReader?.close();
    this.errReader = undefined;
    const child = this.child;
    this.child = undefined;
    if (child) {
      await terminate(child).catch(() => {});
    }
    if (this.internalMcpHost) {
      await this.internalMcpHost.stop().catch(() => {});
      this.internalMcpHost = undefined;
    }
    this.fatal = undefined;
    this.stopping = false;
  }

  async dispose(): Promise<void> {
    await this.stop();
  }

  private fail(error: Error): void {
    if (this.stopping || this.fatal) return;
    this.fatal = error;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    this.emit('failure', error);
  }

  private write(frame: JsonRpcWire): void {
    if (!this.child || this.fatal) throw this.fatal ?? new Error('ACP 进程未启动');
    this.child.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  private sendNotification(method: string, params: unknown): void {
    this.write({ jsonrpc: '2.0', method, params });
  }

  request(
    method: string,
    params: unknown = {},
    timeoutMs = this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<unknown> {
    return new Promise((resolveReq, rejectReq) => {
      const id = ++this.seq;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectReq(new Error(`ACP 请求超时：${method}`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { method, resolve: resolveReq, reject: rejectReq, timer });
      try {
        this.write({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectReq(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this.emit('diagnostic', redact(stripVTControlCharacters(trimmed)).slice(-3000));
      return;
    }
    if (!isRecord(parsed)) return;
    const frame = parsed as JsonRpcWire;
    const validId = typeof frame.id === 'number' || typeof frame.id === 'string' ? frame.id : undefined;

    // Server -> Client RPC request (has both method and id)
    if (typeof frame.method === 'string' && validId !== undefined) {
      void this.handleClientRequest(validId, frame.method, frame.params);
      return;
    }
    // Response to Client -> Server RPC request
    if (validId !== undefined) {
      const pending = this.pending.get(Number(validId));
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(Number(validId));
      if (isRecord(frame.error)) {
        const message =
          typeof frame.error.message === 'string'
            ? frame.error.message
            : `ACP RPC 错误 (${String(frame.error.code ?? -32000)})`;
        const err = new Fault(message, 502) as Fault & { rpcCode?: number };
        if (typeof frame.error.code === 'number') err.rpcCode = frame.error.code;
        pending.reject(err);
      } else {
        pending.resolve(frame.result);
      }
      return;
    }
    // Server -> Client notification
    if (typeof frame.method === 'string') {
      this.handleNotification(frame.method, frame.params);
    }
  }

  private handleNotification(method: string, params: unknown): void {
    if (method !== 'session/update' || !isRecord(params)) return;
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    const update = isRecord(params.update) ? params.update : undefined;
    if (!sessionId || !update) return;
    const active = this.activeTurns.get(sessionId);
    const kind = update.sessionUpdate;
    if (kind === 'agent_message_chunk' && isRecord(update.content)) {
      if (update.content.type === 'text' && typeof update.content.text === 'string') {
        if (active) active.output += update.content.text;
        this.emit('notification', 'item/agentMessage/delta', {
          threadId: sessionId,
          turnId: active?.turnId,
          itemId: 'assistant',
          delta: update.content.text,
        });
      }
      return;
    }
    if (kind === 'tool_call') {
      const id = typeof update.toolCallId === 'string' ? update.toolCallId : randomUUID();
      const title = typeof update.title === 'string' ? update.title : 'tool';
      const toolKind = typeof update.kind === 'string' ? update.kind : 'other';
      const item =
        toolKind === 'execute'
          ? { id, type: 'commandExecution', command: title }
          : toolKind === 'edit' || toolKind === 'delete' || toolKind === 'move'
            ? { id, type: 'fileChange', changes: [{ path: title }] }
            : { id, type: 'dynamicToolCall', tool: title, arguments: update.rawInput };
      this.emit('notification', 'item/started', {
        threadId: sessionId,
        turnId: active?.turnId,
        item,
      });
      return;
    }
    if (kind === 'tool_call_update') {
      const status = typeof update.status === 'string' ? update.status : undefined;
      if (status === 'completed' || status === 'failed') {
        const id = typeof update.toolCallId === 'string' ? update.toolCallId : randomUUID();
        const title = typeof update.title === 'string' ? update.title : 'tool';
        const toolKind = typeof update.kind === 'string' ? update.kind : 'other';
        const item =
          toolKind === 'execute'
            ? {
                id,
                type: 'commandExecution',
                command: title,
                exitCode: status === 'failed' ? 1 : 0,
              }
            : toolKind === 'edit' || toolKind === 'delete' || toolKind === 'move'
              ? { id, type: 'fileChange', changes: [{ path: title }] }
              : {
                  id,
                  type: 'dynamicToolCall',
                  tool: title,
                  status,
                  result: update.rawOutput,
                };
        this.emit('notification', 'item/completed', {
          threadId: sessionId,
          turnId: active?.turnId,
          item,
        });
      }
      return;
    }
    if (kind === 'usage_update' && active) {
      const usage = normalizeAcpUsage(update, active.turnId);
      if (usage) {
        active.usage = usage;
        this.emit('notification', 'thread/tokenUsage/updated', {
          threadId: sessionId,
          turnId: active.turnId,
          usage,
        });
      }
    }
  }

  private async handleClientRequest(
    id: number | string,
    method: string,
    params: unknown,
  ): Promise<void> {
    try {
      if (method === 'fs/read_text_file') {
        if (!isRecord(params) || typeof params.sessionId !== 'string' || typeof params.path !== 'string') {
          throw new Fault('Invalid fs/read_text_file params', 400);
        }
        const session = this.sessions.get(params.sessionId);
        if (!session) throw new Fault(`未知 ACP 会话：${params.sessionId}`, 404);
        const filePath = await resolvePathWithinWorkspace(session.cwd, params.path, 'read');
        let content = await readFile(filePath, 'utf8');
        const line = numberOrUndefined(params.line);
        const limit = numberOrUndefined(params.limit);
        if (line !== undefined || limit !== undefined) {
          const lines = content.split(/\r?\n/);
          const startIdx = Math.max(0, (line ?? 1) - 1);
          const slice = limit !== undefined ? lines.slice(startIdx, startIdx + limit) : lines.slice(startIdx);
          content = slice.join('\n');
        }
        this.write({ jsonrpc: '2.0', id, result: { content } });
        return;
      }

      if (method === 'fs/write_text_file') {
        if (
          !isRecord(params) ||
          typeof params.sessionId !== 'string' ||
          typeof params.path !== 'string' ||
          typeof params.content !== 'string'
        ) {
          throw new Fault('Invalid fs/write_text_file params', 400);
        }
        const session = this.sessions.get(params.sessionId);
        if (!session) throw new Fault(`未知 ACP 会话：${params.sessionId}`, 404);
        if (!session.writable) {
          this.write({
            jsonrpc: '2.0',
            id,
            error: {
              code: -32003,
              message: 'Write refused: ACP session is read-only',
            },
          });
          return;
        }
        const filePath = await resolvePathWithinWorkspace(session.cwd, params.path, 'write');
        await mkdir(dirname(filePath), { recursive: true });
        await writeFile(filePath, params.content, 'utf8');
        this.write({ jsonrpc: '2.0', id, result: {} });
        return;
      }

      if (method === 'session/request_permission') {
        if (!isRecord(params) || typeof params.sessionId !== 'string') {
          throw new Fault('Invalid session/request_permission params', 400);
        }
        const session = this.sessions.get(params.sessionId);
        const options = Array.isArray(params.options) ? params.options.filter(isRecord) : [];
        const toolCall = isRecord(params.toolCall) ? params.toolCall : undefined;
        const toolKind = typeof toolCall?.kind === 'string' ? toolCall.kind : 'other';
        const toolTitle = typeof toolCall?.title === 'string' ? toolCall.title.trim() : '';
        const mutatingOrExecKind = ['edit', 'delete', 'move', 'execute'].includes(toolKind);
        const isRegisteredHostTool =
          session !== undefined &&
          !mutatingOrExecKind &&
          [...session.allowedToolNames].some(
            (name) =>
              toolTitle === name ||
              toolTitle === `${session.mcpServerName}__${name}` ||
              toolTitle === `mcp__${session.mcpServerName}__${name}`,
          );
        let locationsWithinWorkspace = true;
        if (session && !session.writable && Array.isArray(toolCall?.locations)) {
          for (const loc of toolCall.locations) {
            if (isRecord(loc) && typeof loc.path === 'string' && loc.path.trim()) {
              try {
                await resolvePathWithinWorkspace(session.cwd, loc.path, 'read');
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                  // Lexical check for non-existent read target still must stay inside workspace.
                  const root = await realpath(resolve(session.cwd));
                  const lexical = isAbsolute(loc.path)
                    ? resolve(loc.path)
                    : resolve(root, loc.path);
                  try {
                    assertWithinRoot(root, lexical, loc.path);
                  } catch {
                    locationsWithinWorkspace = false;
                    break;
                  }
                } else {
                  locationsWithinWorkspace = false;
                  break;
                }
              }
            }
          }
        }
        const permitted =
          session !== undefined &&
          (session.writable ||
            isRegisteredHostTool ||
            ((toolKind === 'read' || toolKind === 'search') && locationsWithinWorkspace));

        if (permitted) {
          const allowOpt =
            options.find((o) => o.kind === 'allow_once') ??
            options.find((o) => o.kind === 'allow_always');
          if (allowOpt && typeof allowOpt.optionId === 'string') {
            this.write({
              jsonrpc: '2.0',
              id,
              result: { outcome: { outcome: 'selected', optionId: allowOpt.optionId } },
            });
            return;
          }
        }
        this.emit('approval', params);
        const rejectOpt =
          options.find((o) => o.kind === 'reject_once') ??
          options.find((o) => o.kind === 'reject_always');
        this.write({
          jsonrpc: '2.0',
          id,
          result:
            rejectOpt && typeof rejectOpt.optionId === 'string'
              ? { outcome: { outcome: 'selected', optionId: rejectOpt.optionId } }
              : { outcome: { outcome: 'cancelled' } },
        });
        return;
      }

      this.write({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Unsupported client method: ${method}` },
      });
    } catch (error) {
      const status = error instanceof Fault ? error.status : 500;
      const rpcCode = status === 403 ? -32003 : status === 404 ? -32004 : -32000;
      this.write({
        jsonrpc: '2.0',
        id,
        error: {
          code: rpcCode,
          message: redact(error instanceof Error ? error.message : String(error)),
        },
      });
    }
  }

  private async buildMcpServers(
    options: {
      tools?: AgentToolSpec[];
      toolHandler?: AgentToolHandler;
      mcpEndpoint?: AgentMcpEndpoint;
      writable?: boolean;
    },
    runId: string,
  ): Promise<{ mcpServers: unknown[]; ownedGrant?: McpRunGrant }> {
    let endpoint = options.mcpEndpoint;
    let ownedGrant: McpRunGrant | undefined;
    if (!endpoint && options.tools?.length && options.toolHandler) {
      if (!this.internalMcpHost) {
        this.internalMcpHost = new McpHostServer();
        await this.internalMcpHost.start();
      }
      ownedGrant = this.internalMcpHost.registerRun({
        runId,
        role: options.writable ? 'dev' : 'pm',
        projectId: 'standalone',
        tools: options.tools,
        handler: options.toolHandler,
      });
      endpoint = {
        url: ownedGrant.url,
        token: ownedGrant.token,
        serverName: DEFAULT_MCP_SERVER_NAME,
      };
    }
    if (!endpoint) return { mcpServers: [] };

    const serverName = endpoint.serverName ?? DEFAULT_MCP_SERVER_NAME;
    // Strictly capability-negotiated: use HTTP MCP when agent advertises `mcpCapabilities.http`,
    // otherwise transparently bridge via our zero-dependency stdio MCP proxy!
    if (this.agentCapabilities.mcpCapabilities?.http === true) {
      return {
        mcpServers: [
          {
            type: 'http',
            name: serverName,
            url: endpoint.url,
            headers: [{ name: 'Authorization', value: `Bearer ${endpoint.token}` }],
          },
        ],
        ownedGrant,
      };
    }
    const bridgePath = runtimePath('scripts', 'mcp-stdio-bridge.mjs');
    return {
      mcpServers: [
        {
          name: serverName,
          command: process.execPath,
          args: [bridgePath],
          env: [
            { name: 'PHANTOM_MCP_URL', value: endpoint.url },
            { name: 'PHANTOM_MCP_TOKEN', value: endpoint.token },
          ],
        },
      ],
      ownedGrant,
    };
  }

  private async maybeSetModel(sessionId: string, profile?: AgentProfile): Promise<void> {
    if (!profile?.model?.trim() || profile.model === 'default') return;
    try {
      await this.request('session/set_model', {
        sessionId,
        modelId: profile.model.trim(),
      });
    } catch (error) {
      const rpcCode = (error as { rpcCode?: number }).rpcCode;
      // Gracefully tolerate agents that do not implement optional session/set_model (-32601).
      if (rpcCode === -32601 || /method not found|unsupported/i.test(String(error))) {
        return;
      }
      throw error;
    }
  }

  async thread(options: AgentThreadOptions): Promise<string> {
    await this.ensureStarted();
    const { mcpServers, ownedGrant } = await this.buildMcpServers(options, options.threadId ?? randomUUID());
    const allowedToolNames = new Set((options.tools ?? []).map((t) => t.name));

    const mcpServerName = options.mcpEndpoint?.serverName ?? DEFAULT_MCP_SERVER_NAME;
    if (options.threadId?.trim()) {
      const requestedId = options.threadId.trim();
      const canLoad = this.agentCapabilities.loadSession === true;
      const canResume = Boolean(this.agentCapabilities.sessionCapabilities?.resume);
      if (!canLoad && !canResume) {
        ownedGrant?.revoke();
        throw new Fault(
          '当前 ACP 后端未声明 session/load 恢复能力，拒绝回退为空白会话',
          409,
          { code: 'session_history_unavailable' },
        );
      }
      try {
        const method = canLoad ? 'session/load' : 'session/resume';
        const res = await this.request(method, {
          sessionId: requestedId,
          cwd: options.cwd,
          mcpServers,
        });
        if (isRecord(res) && res.models) {
          const parsed = parseAcpModels(res.models);
          if (parsed.length) this.cachedModels = parsed;
        }
      } catch (error) {
        ownedGrant?.revoke();
        throw new Fault(
          `ACP 历史会话不可用，拒绝回退为空白会话：${redact(error instanceof Error ? error.message : String(error))}`,
          409,
          { code: 'session_history_unavailable' },
        );
      }
      this.sessions.set(requestedId, {
        id: requestedId,
        cwd: options.cwd,
        writable: options.writable,
        instructions: options.instructions,
        instructionsSent: true,
        profile: options.profile,
        allowedToolNames,
        mcpServerName,
        ownedGrant,
      });
      await this.maybeSetModel(requestedId, options.profile);
      return requestedId;
    }

    let created: unknown;
    try {
      created = await this.request('session/new', {
        cwd: options.cwd,
        mcpServers,
      });
    } catch (error) {
      ownedGrant?.revoke();
      throw error;
    }
    if (!isRecord(created) || typeof created.sessionId !== 'string' || !created.sessionId.trim()) {
      ownedGrant?.revoke();
      throw new Fault('ACP session/new 未返回有效的 sessionId', 502);
    }
    if (created.models) {
      const parsed = parseAcpModels(created.models);
      if (parsed.length) this.cachedModels = parsed;
    }
    const sessionId = created.sessionId.trim();
    this.sessions.set(sessionId, {
      id: sessionId,
      cwd: options.cwd,
      writable: options.writable,
      instructions: options.instructions,
      instructionsSent: false,
      profile: options.profile,
      allowedToolNames,
      mcpServerName,
      ownedGrant,
    });
    await this.maybeSetModel(sessionId, options.profile);
    return sessionId;
  }

  async forkReadOnlyThread(options: AgentReadOnlyForkOptions): Promise<string> {
    await this.ensureStarted();
    if (!options.sourceThreadId?.trim()) {
      throw new Fault('负责人问答缺少原工作会话 ID', 409, {
        code: 'session_history_unavailable',
      });
    }
    if (!this.agentCapabilities.sessionCapabilities?.fork) {
      throw new Fault('当前 ACP 后端不支持独立只读会话分支（session/fork）', 409, {
        code: 'session_fork_unsupported',
      });
    }
    let forked: unknown;
    try {
      forked = await this.request('session/fork', {
        sessionId: options.sourceThreadId.trim(),
        cwd: options.cwd,
        mcpServers: [],
      });
    } catch (error) {
      throw new Fault(
        `ACP 分支原会话失败：${redact(error instanceof Error ? error.message : String(error))}`,
        409,
        { code: 'session_history_unavailable' },
      );
    }
    if (!isRecord(forked) || typeof forked.sessionId !== 'string' || !forked.sessionId.trim()) {
      throw new Fault('ACP session/fork 未返回有效的 sessionId', 502);
    }
    const forkedId = forked.sessionId.trim();
    if (forkedId === options.sourceThreadId.trim()) {
      throw new Fault('负责人问答未创建独立会话', 409);
    }
    this.sessions.set(forkedId, {
      id: forkedId,
      cwd: options.cwd,
      writable: false,
      instructions: options.instructions,
      instructionsSent: false,
      profile: options.profile,
      allowedToolNames: new Set(),
      mcpServerName: DEFAULT_MCP_SERVER_NAME,
    });
    await this.maybeSetModel(forkedId, options.profile);
    return forkedId;
  }

  async createSession(options: AgentSessionOptions): Promise<AgentSession> {
    const id = await this.thread({
      cwd: options.cwd ?? process.cwd(),
      profile: options.profile ?? { model: 'default', effort: 'medium' },
      instructions: options.instructions ?? '',
      writable: options.writable ?? false,
      ephemeral: options.ephemeral,
      tools: options.tools,
      toolHandler: options.toolHandler,
      mcpEndpoint: options.mcpEndpoint,
      onUserInput: options.onUserInput,
    });
    return this.sessionHandle(id, options);
  }

  async resumeSession(options: AgentSessionOptions): Promise<AgentSession> {
    const sessionId = options.sessionId ?? options.sessionPath;
    if (!sessionId?.trim()) throw new Fault('恢复 ACP 会话需要 sessionId', 400);
    const id = await this.thread({
      cwd: options.cwd ?? process.cwd(),
      profile: options.profile ?? { model: 'default', effort: 'medium' },
      instructions: options.instructions ?? '',
      threadId: sessionId.trim(),
      writable: options.writable ?? false,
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
        result.status === 'interrupted' ? '执行已暂停' : 'ACP 回合失败',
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
    await this.ensureStarted();
    const session = this.sessions.get(sessionId);
    if (!session) throw new Fault(`ACP 会话不存在：${sessionId}`, 409);
    if (this.activeTurns.has(sessionId)) {
      throw new AgentTurnError('ACP 会话已有运行中的回合', 'failed', 'busy');
    }
    if (options.signal?.aborted) {
      throw new AgentTurnError('执行已暂停', 'interrupted', 'aborted');
    }

    const turnId = randomUUID();
    const active: ActiveAcpTurn = { sessionId, turnId, output: '' };
    this.activeTurns.set(sessionId, active);
    options.onTurn?.(turnId);
    this.emit('notification', 'turn/started', {
      threadId: sessionId,
      turn: { id: turnId },
    });

    const parts: string[] = [];
    if (!session.instructionsSent && session.instructions.trim()) {
      parts.push(`System instructions:\n${session.instructions.trim()}`);
      session.instructionsSent = true;
    }
    parts.push(message);
    if (options.outputSchema) {
      parts.push(
        `Respond with valid JSON conforming to this JSON Schema:\n${JSON.stringify(options.outputSchema)}`,
      );
    }

    const contentBlocks: unknown[] = [{ type: 'text', text: parts.join('\n\n') }];
    if (options.images?.length && this.agentCapabilities.promptCapabilities?.image === true) {
      for (const image of options.images) {
        contentBlocks.push({
          type: 'image',
          data: image.data,
          mimeType: image.mimeType,
        });
      }
    }

    let cancelledBySignal = false;
    const onAbort = () => {
      cancelledBySignal = true;
      void this.abort(sessionId).catch(() => {});
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) {
      onAbort();
      this.activeTurns.delete(sessionId);
      throw new AgentTurnError('执行已暂停', 'interrupted', 'aborted');
    }

    try {
      const response = await this.request(
        'session/prompt',
        {
          sessionId,
          prompt: contentBlocks,
        },
        options.timeoutMs ?? this.options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS,
      );
      const stopReason =
        isRecord(response) && typeof response.stopReason === 'string'
          ? response.stopReason
          : 'end_turn';
      const usageFromResp = isRecord(response)
        ? normalizeAcpUsage(response.usage, turnId)
        : undefined;
      const usage = usageFromResp ?? active.usage;
      if (usage) {
        this.emit('notification', 'thread/tokenUsage/updated', {
          threadId: sessionId,
          turnId,
          usage,
        });
      }
      if (cancelledBySignal || stopReason === 'cancelled') {
        const err = new AgentTurnError('执行已暂停', 'interrupted', 'aborted');
        this.emit('notification', 'turn/completed', {
          threadId: sessionId,
          turn: { id: turnId, status: 'interrupted', error: { message: err.message } },
        });
        throw err;
      }
      this.emit('notification', 'item/completed', {
        threadId: sessionId,
        turnId,
        item: { id: 'assistant', type: 'agentMessage', text: active.output },
      });
      this.emit('notification', 'turn/completed', {
        threadId: sessionId,
        turn: { id: turnId, status: 'completed' },
        ...(usage ? { usage } : {}),
      });
      return {
        sessionId,
        turnId,
        text: active.output,
        status: 'completed',
        usage,
        raw: response,
      };
    } catch (error) {
      if (error instanceof AgentTurnError) throw error;
      if (cancelledBySignal) {
        throw new AgentTurnError('执行已暂停', 'interrupted', 'aborted');
      }
      throw error;
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
      this.activeTurns.delete(sessionId);
    }
  }

  async steer(): Promise<void> {
    throw new Fault('ACP 后端不支持回合内 steer', 409);
  }

  async followUp(): Promise<void> {
    throw new Fault('ACP 后端不支持回合内 followUp', 409);
  }

  async reconcileSteer(): Promise<AgentSteerReconciliation> {
    return 'unknown';
  }

  async abort(sessionId: string): Promise<void> {
    if (!this.child || this.fatal) return;
    this.sendNotification('session/cancel', { sessionId });
  }

  async models(): Promise<AgentLegacyModel[]> {
    const caps = await this.modelCapabilities();
    return caps.map((m) => ({
      id: m.id,
      model: m.model,
      displayName: m.displayName ?? m.id,
      supportedReasoningEfforts: m.supportedReasoningEfforts,
      provider: m.provider,
      reasoning: m.reasoning,
      raw: m.raw,
    }));
  }

  async modelCapabilities(): Promise<AgentModelCapability[]> {
    if (this.cachedModels.length) return this.cachedModels.map((m) => structuredClone(m));
    const wasStarted = this.child !== undefined;
    const isolatedCwd = await mkdtemp(join(tmpdir(), 'phantom-acp-models-'));
    if (!wasStarted) await this.start();
    try {
      const created = await this.request('session/new', {
        cwd: isolatedCwd,
        mcpServers: [],
      });
      if (isRecord(created) && created.models) {
        this.cachedModels = parseAcpModels(created.models);
      }
      return this.cachedModels.map((m) => structuredClone(m));
    } catch {
      return [];
    } finally {
      if (!wasStarted) await this.stop();
      await rm(isolatedCwd, { recursive: true, force: true }).catch(() => {});
    }
  }

  async validate(profile: AgentProfile): Promise<void> {
    if (!profile.model?.trim()) {
      throw new Fault('ACP 模型配置不能为空', 400);
    }
  }

  async accountAllowance(): Promise<AgentAllowance> {
    return {
      status: 'unavailable',
      code: 'unsupported',
      error: 'ACP 协议未提供账户额度查询接口',
    };
  }

  async probe(): Promise<AgentProbeResult> {
    const wasStarted = this.child !== undefined;
    if (!wasStarted) await this.start();
    try {
      const version = [this.agentInfo?.name, this.agentInfo?.version]
        .filter(Boolean)
        .join(' ') || undefined;
      return {
        backend: 'acp',
        protocol: 'acp',
        protocolVersion: this.negotiatedProtocolVersion ?? ACP_PROTOCOL_VERSION,
        version,
        models: this.cachedModels.map((m) => structuredClone(m)),
        capabilities: this.capabilities,
        allowance: await this.accountAllowance(),
      };
    } finally {
      if (!wasStarted) await this.stop();
    }
  }

  private async ensureStarted(): Promise<void> {
    if (!this.child) await this.start();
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
