import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Role } from '../shared/types.ts';
import type { AgentToolHandler, AgentToolSpec } from './agent-backend.ts';
import { redact } from './redaction.ts';

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MCP_PROTOCOL_VERSION = '2025-03-26';
/** WHATWG Fetch Standard restricted ports refused by undici/fetch (`Error: bad port`). */
const FETCH_BAD_PORTS = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6697, 10080,
]);

export interface McpRunScope {
  runId: string;
  role: Role;
  projectId: string;
  taskId?: string;
  repoId?: string;
  ownerEpoch?: number;
  tools: AgentToolSpec[];
  handler: AgentToolHandler;
  /** Verified immediately before every `tools/call`; throw to fence revoked/reassigned runs. */
  verifyScope?: () => void;
  signal?: AbortSignal;
  onToolStart?: (callId: string, toolName: string, args: unknown) => void;
  onToolEnd?: (
    callId: string,
    toolName: string,
    args: unknown,
    outcome: { ok: true; result: unknown } | { ok: false; error: string },
  ) => void;
}

export interface McpRunGrant {
  readonly runId: string;
  readonly token: string;
  readonly url: string;
  readonly revoked: boolean;
  revoke(): void;
}

interface StoredGrant {
  scope: McpRunScope;
  tokenDigest: string;
  tokenBytes: Buffer;
  allowedTools: Map<string, AgentToolSpec>;
  controllers: Set<AbortController>;
  revoked: boolean;
  onSignalAbort?: () => void;
}

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function isAllowedHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader?.trim()) return false;
  const host = hostHeader.trim().toLowerCase();
  return (
    /^127\.0\.0\.1(?::\d+)?$/.test(host) ||
    /^localhost(?::\d+)?$/.test(host) ||
    /^\[::1\](?::\d+)?$/.test(host) ||
    /^host\.docker\.internal(?::\d+)?$/.test(host)
  );
}

function isAllowedOriginHeader(originHeader: string | undefined): boolean {
  if (originHeader === undefined) return true;
  if (!originHeader.trim()) return false;
  let parsed: URL;
  try {
    parsed = new URL(originHeader);
  } catch {
    return false;
  }
  const hostname = parsed.hostname.toLowerCase();
  return (
    (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
    (hostname === '127.0.0.1' ||
      hostname === 'localhost' ||
      hostname === '[::1]' ||
      hostname === '::1' ||
      hostname === 'host.docker.internal')
  );
}

function formatToolResult(value: unknown): { content: Array<Record<string, unknown>> } {
  if (
    isRecord(value) &&
    Array.isArray(value.content) &&
    value.content.every(
      (item) => isRecord(item) && typeof item.type === 'string',
    )
  ) {
    return {
      content: value.content.map((item) => {
        const block = item as Record<string, unknown>;
        return {
          ...block,
          ...(typeof block.text === 'string' ? { text: redact(block.text) } : {}),
        };
      }),
    };
  }
  const text =
    typeof value === 'string'
      ? value
      : (JSON.stringify(value) ?? String(value));
  return {
    content: [{ type: 'text', text: redact(text) }],
  };
}

/**
 * Loopback-only (`127.0.0.1:0`) Streamable HTTP MCP server owned by Engine.
 * Every Run receives an ephemeral 256-bit bearer token bound strictly to its
 * role, project, task, repository, ownerEpoch, and tool allow-list, revoked
 * immediately on Run finish or abort.
 */
export class McpHostServer {
  private server?: Server;
  private listenPort?: number;
  private starting?: Promise<string>;
  private grantsByDigest = new Map<string, StoredGrant>();
  private digestsByRun = new Map<string, Set<string>>();
  private callCounter = 0;

  get running(): boolean {
    return this.server !== undefined && this.listenPort !== undefined;
  }

  get port(): number | undefined {
    return this.listenPort;
  }

  get url(): string {
    if (!this.listenPort) throw new Error('Host MCP server is not started');
    return `http://127.0.0.1:${this.listenPort}/mcp`;
  }

  get activeGrantCount(): number {
    return this.grantsByDigest.size;
  }

  async start(): Promise<string> {
    if (this.listenPort) return this.url;
    if (this.starting) return this.starting;
    this.starting = this.bindSafeLoopbackPort().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async bindSafeLoopbackPort(): Promise<string> {
    const heldServers: Server[] = [];
    try {
      for (let attempt = 0; attempt < 16; attempt++) {
        const bound = await new Promise<{ server: Server; port: number }>((resolveBind, rejectBind) => {
          const server = createServer((req, res) => {
            void this.handleHttp(req, res).catch((error) => {
              if (!res.headersSent) {
                this.sendJson(res, 500, {
                  jsonrpc: '2.0',
                  id: null,
                  error: {
                    code: -32603,
                    message: redact(error instanceof Error ? error.message : String(error)),
                  },
                });
              } else {
                res.end();
              }
            });
          });
          server.once('error', rejectBind);
          server.listen(0, '127.0.0.1', () => {
            const address = server.address() as AddressInfo | null;
            if (!address || typeof address.port !== 'number') {
              server.close();
              rejectBind(new Error('Host MCP server failed to bind loopback port'));
              return;
            }
            resolveBind({ server, port: address.port });
          });
        });
        if (bound.port >= 1024 && !FETCH_BAD_PORTS.has(bound.port)) {
          this.server = bound.server;
          this.listenPort = bound.port;
          return this.url;
        }
        // Hold bad port briefly so the OS allocates a different ephemeral port on retry.
        heldServers.push(bound.server);
      }
      throw new Error('Host MCP server could not allocate a Fetch-safe loopback port');
    } finally {
      for (const s of heldServers) {
        s.close();
      }
    }
  }

  async stop(): Promise<void> {
    if (this.starting) {
      await this.starting.catch(() => {});
    }
    for (const grant of [...this.grantsByDigest.values()]) {
      this.revokeStored(grant);
    }
    this.grantsByDigest.clear();
    this.digestsByRun.clear();
    const server = this.server;
    this.server = undefined;
    this.listenPort = undefined;
    if (!server) return;
    server.closeAllConnections?.();
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
    });
  }

  registerRun(scope: McpRunScope): McpRunGrant {
    if (!this.listenPort) {
      throw new Error('Host MCP server must be started before registering a Run');
    }
    const token = randomBytes(32).toString('hex');
    const tokenDigest = sha256Hex(token);
    const tokenBytes = Buffer.from(token, 'utf8');
    const allowedTools = new Map<string, AgentToolSpec>();
    for (const tool of scope.tools) {
      allowedTools.set(tool.name, tool);
    }
    const stored: StoredGrant = {
      scope,
      tokenDigest,
      tokenBytes,
      allowedTools,
      controllers: new Set(),
      revoked: false,
    };
    if (scope.signal) {
      const onAbort = () => this.revokeStored(stored);
      stored.onSignalAbort = onAbort;
      if (scope.signal.aborted) {
        this.revokeStored(stored);
      } else {
        scope.signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    if (!stored.revoked) {
      this.grantsByDigest.set(tokenDigest, stored);
      let runDigests = this.digestsByRun.get(scope.runId);
      if (!runDigests) {
        runDigests = new Set();
        this.digestsByRun.set(scope.runId, runDigests);
      }
      runDigests.add(tokenDigest);
    }
    const url = this.url;
    return {
      runId: scope.runId,
      token,
      url,
      get revoked() {
        return stored.revoked;
      },
      revoke: () => this.revokeStored(stored),
    };
  }

  revokeRun(runId: string): void {
    const digests = this.digestsByRun.get(runId);
    if (!digests) return;
    for (const digest of [...digests]) {
      const grant = this.grantsByDigest.get(digest);
      if (grant) this.revokeStored(grant);
    }
    this.digestsByRun.delete(runId);
  }

  private revokeStored(grant: StoredGrant): void {
    if (grant.revoked) return;
    grant.revoked = true;
    this.grantsByDigest.delete(grant.tokenDigest);
    const runSet = this.digestsByRun.get(grant.scope.runId);
    if (runSet) {
      runSet.delete(grant.tokenDigest);
      if (runSet.size === 0) this.digestsByRun.delete(grant.scope.runId);
    }
    if (grant.onSignalAbort && grant.scope.signal) {
      grant.scope.signal.removeEventListener('abort', grant.onSignalAbort);
      grant.onSignalAbort = undefined;
    }
    const abortError = new Error('MCP run token revoked');
    for (const controller of grant.controllers) {
      controller.abort(abortError);
    }
    grant.controllers.clear();
  }

  private authenticate(req: IncomingMessage): StoredGrant | undefined {
    const auth = req.headers.authorization;
    if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) return undefined;
    const supplied = auth.slice('Bearer '.length).trim();
    if (!supplied) return undefined;
    const digest = sha256Hex(supplied);
    const grant = this.grantsByDigest.get(digest);
    if (!grant || grant.revoked) return undefined;
    const suppliedBytes = Buffer.from(supplied, 'utf8');
    if (
      suppliedBytes.length !== grant.tokenBytes.length ||
      !timingSafeEqual(suppliedBytes, grant.tokenBytes)
    ) {
      return undefined;
    }
    return grant;
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isAllowedHostHeader(req.headers.host)) {
      this.sendJson(res, 403, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'Forbidden Host header' },
      });
      return;
    }
    const originHeader = Array.isArray(req.headers.origin)
      ? req.headers.origin[0]
      : req.headers.origin;
    if (!isAllowedOriginHeader(originHeader)) {
      this.sendJson(res, 403, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'Forbidden Origin header' },
      });
      return;
    }
    const path = (req.url ?? '/').split('?')[0];
    if (path !== '/mcp') {
      this.sendJson(res, 404, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32004, message: 'Not found' },
      });
      return;
    }
    const grant = this.authenticate(req);
    if (!grant) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="phantom-circuit-mcp"');
      this.sendJson(res, 401, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'Unauthorized or revoked MCP run token' },
      });
      return;
    }
    if (req.method === 'DELETE') {
      res.writeHead(204, { 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, {
        Allow: 'POST, DELETE',
        'Cache-Control': 'no-store',
      });
      res.end();
      return;
    }
    let bodyText: string;
    try {
      const declaredLength = Number(req.headers['content-length']);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
        const err = new Error('Payload too large') as Error & { code?: string };
        err.code = 'PAYLOAD_TOO_LARGE';
        throw err;
      }
      bodyText = await this.readBody(req);
    } catch (error) {
      const tooLarge = (error as { code?: string }).code === 'PAYLOAD_TOO_LARGE';
      if (tooLarge) {
        // Drain unread bytes briefly before closing so Windows/Winsock clients receive 413 cleanly
        // instead of TCP RST (ECONNRESET) while still flushing an oversized request body.
        await new Promise<void>((resolve) => {
          if (req.complete || req.readableEnded) {
            resolve();
            return;
          }
          let drained = 0;
          const drainCap = 8 * 1024 * 1024;
          const finish = () => {
            clearTimeout(timer);
            req.off('data', onDrain);
            req.off('end', finish);
            req.off('error', finish);
            req.off('close', finish);
            resolve();
          };
          const timer = setTimeout(finish, 500);
          const onDrain = (chunk: Buffer) => {
            drained += chunk.byteLength;
            if (drained > drainCap) {
              req.destroy();
              finish();
            }
          };
          req.on('data', onDrain);
          req.once('end', finish);
          req.once('error', finish);
          req.once('close', finish);
          req.resume();
        });
        res.setHeader('Connection', 'close');
      }
      if (!res.destroyed && !res.writableEnded) {
        this.sendJson(res, tooLarge ? 413 : 400, {
          jsonrpc: '2.0',
          id: null,
          error: {
            code: tooLarge ? -32000 : -32700,
            message: tooLarge
              ? 'Request payload exceeds 2 MiB limit'
              : 'Failed to read request body',
          },
        });
      }
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      this.sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON' },
      });
      return;
    }

    res.setHeader('MCP-Protocol-Version', MCP_PROTOCOL_VERSION);
    res.setHeader('Mcp-Session-Id', grant.scope.runId);

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        this.sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request: empty batch' },
        });
        return;
      }
      const responses: JsonRpcResponse[] = [];
      for (const item of parsed) {
        const reply = await this.dispatchMessage(grant, item);
        if (reply) responses.push(reply);
      }
      if (responses.length === 0) {
        res.writeHead(202, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      this.sendJson(res, 200, responses);
      return;
    }

    const reply = await this.dispatchMessage(grant, parsed);
    if (!reply) {
      res.writeHead(202, { 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    this.sendJson(res, 200, reply);
  }

  private async dispatchMessage(
    grant: StoredGrant,
    raw: unknown,
  ): Promise<JsonRpcResponse | undefined> {
    if (!isRecord(raw)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      };
    }
    const msg = raw as JsonRpcRequest;
    const hasId = 'id' in msg && msg.id !== undefined;
    const id: string | number | null =
      typeof msg.id === 'string' || typeof msg.id === 'number' || msg.id === null
        ? msg.id
        : null;
    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
      };
    }

    const method = msg.method;
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return hasId ? { jsonrpc: '2.0', id, result: {} } : undefined;
    }
    if (!hasId) {
      // Unknown notification: silently accept per JSON-RPC 2.0.
      return undefined;
    }
    if (grant.revoked) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32001, message: 'MCP run token has been revoked' },
      };
    }
    if (method === 'initialize') {
      const params = isRecord(msg.params) ? msg.params : {};
      const protocolVersion =
        typeof params.protocolVersion === 'string' && params.protocolVersion.trim()
          ? params.protocolVersion.trim()
          : MCP_PROTOCOL_VERSION;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: 'phantom-circuit-host',
            version: '0.1.0',
          },
        },
      };
    }
    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }
    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: [...grant.allowedTools.values()].map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          })),
        },
      };
    }
    if (method === 'tools/call') {
      return this.handleToolCall(grant, id, msg.params);
    }
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  private async handleToolCall(
    grant: StoredGrant,
    id: string | number | null,
    params: unknown,
  ): Promise<JsonRpcResponse> {
    if (!isRecord(params) || typeof params.name !== 'string' || !params.name.trim()) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: 'Invalid params: tool name is required' },
      };
    }
    const toolName = params.name;
    const toolArgs = params.arguments ?? {};

    if (!grant.allowedTools.has(toolName)) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32602,
          message: `Tool "${toolName}" is not permitted for role "${grant.scope.role}" on run ${grant.scope.runId}`,
        },
      };
    }

    if (grant.revoked) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32001, message: 'MCP run token has been revoked' },
      };
    }

    try {
      grant.scope.verifyScope?.();
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32003,
          message: redact(error instanceof Error ? error.message : String(error)),
        },
      };
    }

    const callId = `mcp-${grant.scope.runId}-${++this.callCounter}`;
    const controller = new AbortController();
    grant.controllers.add(controller);
    grant.scope.onToolStart?.(callId, toolName, toolArgs);
    try {
      const value = await grant.scope.handler(toolName, toolArgs, controller.signal);
      if (grant.revoked) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32001, message: 'MCP run token was revoked during execution' },
        };
      }
      grant.scope.onToolEnd?.(callId, toolName, toolArgs, { ok: true, result: value });
      return {
        jsonrpc: '2.0',
        id,
        result: formatToolResult(value),
      };
    } catch (error) {
      const message = redact(error instanceof Error ? error.message : String(error));
      grant.scope.onToolEnd?.(callId, toolName, toolArgs, { ok: false, error: message });
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: message }],
          isError: true,
        },
      };
    } finally {
      grant.controllers.delete(controller);
    }
  }

  private readBody(req: IncomingMessage): Promise<string> {
    return new Promise((resolveBody, rejectBody) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let rejected = false;
      const onData = (chunk: Buffer) => {
        if (rejected) return;
        total += chunk.byteLength;
        if (total > MAX_BODY_BYTES) {
          rejected = true;
          req.off('data', onData);
          req.pause();
          const err = new Error('Payload too large') as Error & { code?: string };
          err.code = 'PAYLOAD_TOO_LARGE';
          rejectBody(err);
          return;
        }
        chunks.push(chunk);
      };
      req.on('data', onData);
      req.once('end', () => {
        if (rejected) return;
        resolveBody(Buffer.concat(chunks).toString('utf8'));
      });
      req.once('error', (error) => {
        if (rejected) return;
        rejectBody(error);
      });
    });
  }

  private sendJson(
    res: ServerResponse,
    status: number,
    payload: unknown,
    onFinished?: () => void,
  ): void {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(body, 'utf8'),
    });
    if (onFinished) res.end(body, onFinished);
    else res.end(body);
  }
}
