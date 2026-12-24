import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import multipart from '@fastify/multipart';
import { safeLoggerOptions, bindRuntimeLogging, requestRoute } from './logging.ts';
import { readFile } from 'node:fs/promises';
import { MessageImages, imageLimits } from './images.ts';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { z } from 'zod';
import { Store, Fault, redact } from './store.ts';
import { Engine } from './engine.ts';
import { FollowUps } from './follow-ups.ts';
import { Previews } from './preview.ts';
import { Codex } from './codex.ts';
import { runDoctor } from './doctor.ts';
import { probeSandboxes } from './sandbox.ts';
import { HarnessRegistry, type HarnessDriverFactories } from './harness-registry.ts';
import { OmpBackend } from './omp.ts';
import {
  AgentRuntime,
  Providers,
  type AgentProbeResponse,
  type AgentRuntimeFactories,
} from './providers.ts';
import { harnessDrivers } from '../shared/harnesses.ts';
import { bootstrapAgentSettings } from './agent-settings.ts';
import {
  attachedHostDescriptor,
  renderHostMessage,
  requestHostLocale,
} from '../shared/host-messages.ts';
import type {
  AgentKind,
  ClarificationAnswer,
  ProfileMode,
  ProfileName,
  SandboxProbeReport,
  TaskControlContext,
} from '../shared/types.ts';
import type { AgentBackend } from './agent-backend.ts';
import {
  effectiveExecutionProfiles,
} from '../shared/execution-profiles.ts';
import {
  commandSchema,
  executionProfileSchema,
  limit,
  profileSchema,
  profileSetSchema,
  sandboxPolicySchema,
} from './schemas.ts';
import { runtimePath } from './runtime-paths.ts';
import { taskTiming } from '../shared/run-timing.ts';
import { controlPlaneQuerySchema } from '../shared/control-plane.ts';
import { buildControlPlaneSnapshot } from './control-plane.ts';

type RuntimeEngineContract = Engine & {
  answerClarification(
    projectId: string,
    clarificationId: string,
    answers: ClarificationAnswer[],
    context?: TaskControlContext,
  ): Promise<unknown>;
  cancelClarification(
    projectId: string,
    clarificationId: string,
    context?: TaskControlContext,
  ): Promise<unknown>;
  resumeRecovery(
    projectId: string,
    recoveryId?: string,
    context?: TaskControlContext,
  ): Promise<unknown>;
  cancelRecovery(projectId: string, recoveryId: string): Promise<unknown>;
  resolveIncident(
    projectId: string,
    incidentId: string,
    action: 'resolved' | 'paused' | 'waiting_user',
    guidance?: string,
    context?: TaskControlContext,
  ): Promise<unknown>;
};

const profileNames: ProfileName[] = ['backend', 'frontend', 'fullstack', 'complex', 'pm', 'review'];
const profileModesSchema = z
  .object(
    Object.fromEntries(
      profileNames.map((name) => [name, z.enum(['inherit', 'pinned'])]),
    ) as unknown as Record<ProfileName, z.ZodType<ProfileMode>>,
  )
  .strict();
const agentSelectionSchema = z.union([
  z.object({ mode: z.literal('inherit') }).strict(),
  z.object({ mode: z.literal('override'), agent: z.enum(harnessDrivers) }).strict(),
]);
const runtimeSchema = z
  .object({
    executionProfileMode: z.enum(['inherit', 'override']).optional(),
    executionProfiles: z.array(executionProfileSchema).max(64).optional(),
    agentSelection: agentSelectionSchema.optional(),
    profileModes: profileModesSchema.optional(),
    profiles: profileSetSchema.optional(),
    ompProfiles: profileSetSchema.optional(),
    secondaryReviewProfile: profileSchema.nullable().optional(),
    secondaryReviewProfiles: z
      .object({
        omp: profileSchema.nullable().optional(),
        codex: profileSchema.nullable().optional(),
        claude: profileSchema.nullable().optional(),
        acp: profileSchema.nullable().optional(),
      })
      .strict()
      .optional(),
    recoveryPolicy: z.enum(['automatic', 'manual']).optional(),
  })
  .strict();

function asRuntimeEngine(engine: Engine): RuntimeEngineContract {
  return engine as RuntimeEngineContract;
}

function nullableSecondary(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  const input = value as Record<string, unknown>;
  const next = { ...input };
  if (input.secondaryReviewProfile === null) next.secondaryReviewProfile = undefined;
  if (typeof next.secondaryReviewProfiles === 'object' && next.secondaryReviewProfiles !== null) {
    const profiles = next.secondaryReviewProfiles as Record<string, unknown>;
    next.secondaryReviewProfiles = Object.fromEntries(
      Object.entries(profiles).filter(([, profile]) => profile !== null),
    );
  }
  return next;
}

function routeLocale(req: {
  query?: unknown;
  headers: Record<string, string | string[] | undefined>;
}) {
  const query =
    typeof req.query === 'object' && req.query !== null
      ? (req.query as { locale?: unknown })
      : undefined;
  return requestHostLocale(query?.locale, req.headers['accept-language']);
}

function modelCountCoverage(usage: Record<string, unknown>) {
  const fields = [
    'inputTokens',
    'outputTokens',
    'cachedInputTokens',
    'cacheWriteTokens',
    'reasoningOutputTokens',
  ];
  return fields.filter((field) => usage[field] !== undefined);
}

export function createApp(
  store: Store,
  engine: Engine,
  previews: Previews,
  port = 4317,
  createCodex?: () => Codex,
  createOmp?: () => AgentBackend,
  options: {
    logger?: import('fastify').FastifyServerOptions['logger'];
    devFrontend?: boolean;
    probeSandboxes?: () => Promise<SandboxProbeReport>;
    harnessFactories?: HarnessDriverFactories;
  } = {},
) {
  const codexFactory = createCodex ?? (() => new Codex());
  const ompFactory = createOmp ?? (() => new OmpBackend({ dataDir: engine.dataDir }));
  const harnesses = new HarnessRegistry({
    store,
    dataDir: engine.dataDir,
    factories: {
      ...(createCodex ? { codex: () => createCodex() } : {}),
      ...(createOmp ? { omp: () => createOmp() } : {}),
      ...(options.harnessFactories ?? {}),
    },
  });
  const providers = new Providers(store, codexFactory);
  const agents = new AgentRuntime(
    store,
    providers,
    {
      codex: codexFactory,
      omp: ompFactory,
    } satisfies AgentRuntimeFactories,
    { harnesses },
  );
  // The hook is process-scoped and only replaces the untouched software seed. It never reads or
  // persists OMP credentials; API handlers below await it where settings need to be deterministic.
  const agentSettingsReady = bootstrapAgentSettings(store).catch(() => undefined);
  const app = Fastify({
    logger: safeLoggerOptions(options.logger ?? false),
    logController: new Fastify.LogController({ disableRequestLogging: true }),
    bodyLimit: 256 * 1024,
    forceCloseConnections: true,
  });
  const unbindLogs = options.logger ? bindRuntimeLogging(store, app.log) : () => {};
  app.addHook('onClose', async () => unbindLogs());
  app.addHook('onRequest', async (request) => {
    request.log.debug({ method: request.method, route: requestRoute(request) }, 'request started');
  });
  app.addHook('onResponse', async (request, reply) => {
    request.log.info(
      {
        method: request.method,
        route: requestRoute(request),
        statusCode: reply.statusCode,
        elapsedMs: reply.elapsedTime,
      },
      'request completed',
    );
  });
  const images = new MessageImages(store, engine.dataDir);
  void app.register(multipart, { limits: imageLimits });
  const token = randomBytes(32).toString('hex');
  const csrf = randomBytes(32).toString('hex');
  const allowed = new Set([
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    '127.0.0.1:5173',
    'localhost:5173',
  ]);
  app.setErrorHandler((error, req, reply) => {
    const code = (error as { code?: string }).code ?? '';
    const uploadStorageFailure =
      req.isMultipart() &&
      ['EACCES', 'EPERM', 'ENOSPC', 'EIO', 'EBUSY', 'ENOTDIR', 'EEXIST'].includes(code);
    const uploadLimit = [
      'FST_REQ_FILE_TOO_LARGE',
      'FST_FILES_LIMIT',
      'FST_FIELDS_LIMIT',
      'FST_PARTS_LIMIT',
    ].includes(code);
    const providerRequest = req.url.startsWith('/api/providers');
    const frameworkStatus =
      typeof error === 'object' &&
      error !== null &&
      'statusCode' in error &&
      typeof error.statusCode === 'number' &&
      error.statusCode >= 400 &&
      error.statusCode < 500
        ? error.statusCode
        : 500;
    const status = uploadLimit
      ? 413
      : error instanceof Fault
        ? error.status
        : error instanceof z.ZodError
          ? 400
          : frameworkStatus;
    if (status >= 500) req.log.error({ err: error, statusCode: status }, 'request failed');
    else req.log.warn({ errorCode: code || 'bad_request', statusCode: status }, 'request rejected');
    const legacy = uploadStorageFailure
      ? '图片保存失败，请检查本地磁盘空间和权限后重试'
      : uploadLimit
        ? '上传请求被服务端拒绝'
        : providerRequest && !(error instanceof Fault)
          ? 'Provider 请求无效，请检查输入或稍后重试'
          : redact(error instanceof Error ? error.message : String(error));
    const descriptor = uploadStorageFailure
      ? { code: 'upload_storage_failed', params: {}, legacy }
      : uploadLimit
        ? { code: 'upload_limit_exceeded', params: {}, legacy }
        : attachedHostDescriptor(error, status, legacy);
    const params = Object.fromEntries(
      Object.entries(descriptor.params ?? {}).map(([key, value]) => [
        key,
        typeof value === 'string' ? redact(value) : value,
      ]),
    );
    const safeDescriptor = {
      ...descriptor,
      params,
      ...(descriptor.detail ? { detail: redact(descriptor.detail) } : {}),
    };
    const locale = routeLocale(req);
    const message = renderHostMessage(safeDescriptor, locale);
    reply.code(status).send({
      code: safeDescriptor.code,
      params: safeDescriptor.params,
      error: legacy,
      message,
      detail: safeDescriptor.detail ?? legacy,
    });
  });
  app.addHook('onRequest', async (req, reply) => {
    if (!allowed.has(req.headers.host ?? '')) throw new Fault('不允许的 Host', 403);
    if (req.headers.origin) {
      let host: string;
      try {
        host = new URL(req.headers.origin).host;
      } catch {
        throw new Fault('无效 Origin', 403);
      }
      if (!allowed.has(host)) throw new Fault('不允许的跨站请求', 403);
    }
    reply
      .header('X-Content-Type-Options', 'nosniff')
      .header('Referrer-Policy', 'no-referrer')
      .header('X-Frame-Options', 'DENY');
    if (!req.url.startsWith('/api/')) return;
    reply.header('Cache-Control', 'no-store');
    if (req.url === '/api/session' && req.method === 'GET') return;
    const cookie = (req.headers.cookie ?? '')
      .split(';')
      .map((x) => x.trim())
      .find((x) => x.startsWith('phantom_session='))
      ?.slice('phantom_session='.length);
    if (
      !cookie ||
      cookie.length !== token.length ||
      !timingSafeEqual(Buffer.from(cookie), Buffer.from(token))
    )
      throw new Fault('本地会话已失效，请刷新页面', 401);
    if (!['GET', 'HEAD'].includes(req.method) && req.headers['x-phantom-csrf'] !== csrf)
      throw new Fault('缺少本地操作校验', 403);
  });
  app.get('/api/session', async (_req, reply) => {
    reply.header('Set-Cookie', `phantom_session=${token}; HttpOnly; SameSite=Strict; Path=/`);
    return { csrf };
  });
  app.get('/api/projects/:id/scheduling', async (req) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    return store.explainScheduling(id);
  });
  app.post('/api/projects/:id/task-priority', async (req) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    return store.setTaskPriority(id, req.body, { actor: 'user' });
  });
  app.get('/api/projects/:id/workflow', async (req) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const query = z
      .object({
        before: z.string().min(1).optional(),
        limit: z.coerce.number().int().min(1).max(50).default(30),
      })
      .strict()
      .parse(req.query);
    return engine.intake.workflow(id, query.before, query.limit);
  });
  app.get('/api/projects/:id/control-plane', async (req) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const query = controlPlaneQuerySchema.parse(req.query);
    return buildControlPlaneSnapshot(store, id, query);
  });
  app.get('/api/projects/:id/workflow/inputs', async (req) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const { ids } = z
      .object({
        ids: z
          .string()
          .transform((value) => value.split(','))
          .pipe(z.array(z.string().min(1)).min(1).max(50)),
      })
      .strict()
      .parse(req.query);
    return engine.intake.summaries(id, ids);
  });
  app.get('/api/inputs/:id', async (req) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    return engine.intake.detail(id);
  });
  app.get('/api/repos/:id/maintenance', async (req) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const { before } = z.object({ before: z.string().optional() }).strict().parse(req.query);
    return engine.maintenance.page(id, before);
  });
  app.post('/api/repos/:id/maintenance/rules', async (req) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    return engine.maintenance.save(id, req.body);
  });
  app.get('/api/repos/:id/maintenance/rules/:ruleId/history', async (req) => {
    const { id, ruleId } = z.object({ id: z.string(), ruleId: z.string() }).parse(req.params);
    const { before } = z
      .object({ before: z.coerce.number().int().positive().optional() })
      .strict()
      .parse(req.query);
    return engine.maintenance.history(id, ruleId, before);
  });
  app.put('/api/repos/:id/maintenance/rules/:ruleId', async (req) => {
    const { id, ruleId } = z.object({ id: z.string(), ruleId: z.string() }).parse(req.params);
    return engine.maintenance.save(id, req.body, ruleId);
  });
  app.post('/api/repos/:id/maintenance/refresh', async (req) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    await engine.maintenance.refresh(id);
    return engine.maintenance.page(id);
  });
  app.get('/api/repos/:id/maintenance/observations/:observationId', async (req) => {
    const { id, observationId } = z
      .object({
        id: z.string(),
        observationId: z.string(),
      })
      .parse(req.params);
    return engine.maintenance.detail(id, observationId);
  });
  app.post('/api/repos/:id/maintenance/observations/:observationId/retry', async (req) => {
    const { id, observationId } = z
      .object({
        id: z.string(),
        observationId: z.string(),
      })
      .parse(req.params);
    return engine.maintenance.retry(id, observationId);
  });
  app.post('/api/repos/:id/maintenance/observations/:observationId/reconcile-reply', async (req) => {
    const { id, observationId } = z
      .object({
        id: z.string(),
        observationId: z.string(),
      })
      .parse(req.params);
    return engine.maintenance.reconcileReply(id, observationId);
  });
  app.put('/api/repos/:id/intake', async (req) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    return engine.intake.configure(id, req.body);
  });
  app.post('/api/repos/:id/intake/refresh', async (req) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const source = await engine.intake.refresh(id);
    return source;
  });
  app.post('/api/inputs/:id/retry', async (req) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    return engine.intake.retry(id);
  });
  app.post('/api/inputs/:id/reconcile-reply', async (req) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    return engine.intake.reconcileReply(id);
  });
  app.get('/api/state', async (req) => {
    await agentSettingsReady;
    const { messages } = z.object({ messages: z.literal('none').optional() }).parse(req.query);
    return store.snapshot(messages ? { conversation: 'bounded' } : undefined);
  });
  app.get('/api/doctor', async (req) => {
    const { probe } = z
      .object({ probe: z.enum(['0', '1', 'true', 'false']).optional() })
      .strict()
      .parse(req.query);
    return runDoctor({
      dataDir: engine.dataDir,
      probeAgents: probe === '1' || probe === 'true',
      harnesses: store.listHarnesses(),
    });
  });
  app.get('/api/sandbox/probe', async () => (options.probeSandboxes ?? probeSandboxes)());
  const harnessIdParam = (params: unknown) =>
    z.object({ id: z.string().trim().min(1).max(100) }).parse(params).id;
  app.get('/api/harnesses', async () => ({ harnesses: store.listHarnesses() }));
  app.get('/api/harnesses/:id', async (req) => store.getHarness(harnessIdParam(req.params)));
  app.post('/api/harnesses', async (req) => store.createHarness(req.body));
  app.patch('/api/harnesses/:id', async (req) =>
    store.updateHarness(harnessIdParam(req.params), req.body),
  );
  app.delete('/api/harnesses/:id', async (req) => store.deleteHarness(harnessIdParam(req.params)));
  app.post('/api/harnesses/:id/probe', async (req) => {
    const id = harnessIdParam(req.params);
    try {
      const { harness, probe } = await agents.probeHarness(id);
      return { ok: true, available: true, harness, ...probe };
    } catch (error) {
      if (error instanceof Fault && error.status < 500) throw error;
      return {
        ok: false,
        available: false,
        harness: store.get('harness', id),
        error: redact(error instanceof Error ? error.message : String(error)),
      };
    }
  });
  app.post('/api/harnesses/:id/models', async (req) => {
    const id = harnessIdParam(req.params);
    const body =
      req.body === undefined || req.body === null
        ? {}
        : z
            .object({ providerId: z.string().trim().min(1).max(100).optional() })
            .strict()
            .parse(req.body);
    try {
      const models = await agents.modelsForHarness(id, body.providerId);
      return { ok: true, available: true, models };
    } catch (error) {
      if (error instanceof Fault && error.status < 500) throw error;
      return {
        ok: false,
        available: false,
        models: [],
        error: redact(error instanceof Error ? error.message : String(error)),
      };
    }
  });
  app.get('/api/projects/:id/messages', async (req) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const query = z
      .object({
        before: z.string().min(1).optional(),
        after: z.string().min(1).optional(),
        ids: z
          .string()
          .transform((value) => value.split(','))
          .pipe(z.array(z.string().min(1)).min(1).max(50))
          .optional(),
      })
      .strict()
      .refine((value) => [value.before, value.after, value.ids].filter(Boolean).length <= 1)
      .parse(req.query);
    return store.conversationPage(
      id,
      query.ids
        ? { ids: query.ids }
        : query.after
          ? { after: query.after }
          : { before: query.before },
    );
  });
  const providerId = (params: unknown) => z.object({ id: z.string() }).parse(params).id;
  app.get('/api/providers', async () => providers.list());
  app.get('/api/providers/:id', async (req) => providers.get(providerId(req.params)));
  app.post('/api/providers', async (req) => providers.save(req.body));
  app.patch('/api/providers/:id', async (req) => providers.save(req.body, providerId(req.params)));
  app.delete('/api/providers/:id', async (req) => providers.remove(providerId(req.params)));
  app.post('/api/providers/:id/models', async (req) => providers.models(providerId(req.params)));
  app.post('/api/providers/:id/check-profile', async (req) => {
    const profile = profileSchema.parse(req.body);
    if (profile.providerId !== providerId(req.params))
      throw new Fault('Provider 与配置不匹配', 409);
    return providers.checkProfile(profile);
  });
  app.patch('/api/providers/:id/prices', async (req) =>
    providers.savePrices(providerId(req.params), req.body),
  );
  app.post('/api/providers/:id/reveal-key', async (req) => {
    if (
      !z
        .object({})
        .strict()
        .safeParse(req.body ?? {}).success
    )
      throw new Fault('显示密钥请求不接受额外字段');
    if (req.headers['sec-fetch-site'] === 'cross-site') throw new Fault('不允许的跨站请求', 403);
    return { apiKey: await providers.reveal(providerId(req.params)) };
  });
  app.get('/api/events', async (req, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const send = (type: string, data: unknown) => {
      if (!reply.raw.destroyed)
        reply.raw.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    send('ready', {});
    const event = (data: unknown) => send('change', data);
    const change = () => send('change', {});
    const delta = (data: unknown) => send('delta', data);
    store.changes.on('event', event);
    store.changes.on('change', change);
    store.changes.on('delta', delta);
    const heartbeat = setInterval(() => {
      if (!reply.raw.destroyed) reply.raw.write(': heartbeat\n\n');
    }, 15000);
    reply.raw.on('close', () => {
      clearInterval(heartbeat);
      store.changes.off('event', event);
      store.changes.off('change', change);
      store.changes.off('delta', delta);
    });
  });
  const agentParam = (params: unknown): AgentKind =>
    z.object({ agent: z.enum(harnessDrivers) }).parse(params).agent;
  const agentQuery = (query: unknown) =>
    z
      .object({
        providerId: z.string().trim().min(1).max(100).optional(),
        harnessId: z.string().trim().min(1).max(100).optional(),
        force: z.enum(['1', 'true']).optional(),
        locale: z.string().trim().min(1).max(20).optional(),
      })
      .strict()
      .parse(query ?? {});
  const unavailable = (error: unknown) => ({
    available: false,
    ok: false,
    error: redact(error instanceof Error ? error.message : String(error)),
  });
  app.get('/api/agents/:agent/models', async (req) => {
    const agent = agentParam(req.params);
    const { providerId, harnessId } = agentQuery(req.query);
    try {
      return {
        models: await agents.models(agent, providerId, harnessId),
        available: true,
        ok: true,
      };
    } catch (error) {
      if (error instanceof Fault && error.status < 500) throw error;
      return { models: [], ...unavailable(error) };
    }
  });
  app.get('/api/agents/:agent/probe', async (req) => {
    const agent = agentParam(req.params);
    const { providerId, harnessId } = agentQuery(req.query);
    try {
      const result: AgentProbeResponse = await agents.probe(agent, providerId, harnessId);
      return { available: true, ok: true, ...result };
    } catch (error) {
      if (error instanceof Fault && error.status < 500) throw error;
      return unavailable(error);
    }
  });
  const allowance = async (req: { params: unknown; query: unknown; body?: unknown }) => {
    const agent = agentParam(req.params);
    const query = agentQuery(req.query);
    const body =
      req.body === undefined
        ? {}
        : z.object({ force: z.boolean().optional() }).strict().parse(req.body);
    return agents.allowance(
      agent,
      query.providerId ?? (agent === 'codex' ? 'codex' : agent),
      query.force === '1' || query.force === 'true' || body.force === true,
      query.harnessId,
    );
  };
  app.get('/api/agents/:agent/allowance', allowance);
  app.post('/api/agents/:agent/allowance', allowance);
  app.post('/api/agents/:agent/allowance/refresh', allowance);
  app.post('/api/projects', async (req) => {
    await agentSettingsReady;
    const b = z
      .object({
        name: z.string().trim().min(1).max(100),
        description: z.string().max(3000).default(''),
      })
      .strict()
      .parse(req.body);
    return store.createProject(b.name, b.description);
  });
  const teamSections = z
    .object({ repository: z.string(), engineering: z.string(), delivery: z.string() })
    .strict();
  app.get('/api/projects/:id/team-instructions', async (req) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    return store.teamInstructionsHistory(id);
  });
  app.post('/api/projects/:id/team-instructions', async (req) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const body = z
      .object({ sections: teamSections, baseVersion: z.number().int().nonnegative() })
      .strict()
      .parse(req.body);
    return store.saveTeamInstructions(id, body.sections, {
      source: 'user',
      baseVersion: body.baseVersion,
    });
  });
  app.post('/api/projects/:id/team-instructions/learn', async (req) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    store.project(id);
    const repos = store.list('repo').filter((r) => r.projectId === id);
    if (!repos.length) throw new Fault('项目还没有接入仓库', 400);
    const summaries: string[] = [];
    for (const repo of repos) summaries.push((await engine.learnConventions(repo.id)).summary);
    return { summaries };
  });
  app.post('/api/projects/:id/team-instructions/restore', async (req) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const body = z
      .object({ version: z.number().int().positive(), baseVersion: z.number().int().nonnegative() })
      .strict()
      .parse(req.body);
    return store.restoreTeamInstructions(id, body.version, body.baseVersion);
  });
  app.post('/api/projects/:id/team-instructions/auto-adopt', async (req) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const { enabled } = z.object({ enabled: z.boolean() }).strict().parse(req.body);
    return store.setAutoAdoptInstructions(id, enabled);
  });
  app.post('/api/projects/:id/team-instructions/suggestions/:suggestionId', async (req) => {
    const { id, suggestionId } = z
      .object({ id: z.string(), suggestionId: z.string() })
      .parse(req.params);
    const { action } = z
      .object({ action: z.enum(['adopt', 'ignore']) })
      .strict()
      .parse(req.body);
    return store.decideSuggestion(id, suggestionId, action);
  });
  app.get('/api/execution-profiles', async () => {
    await agentSettingsReady;
    return { executionProfiles: store.settings().executionProfiles ?? [] };
  });
  app.put('/api/execution-profiles', async (req) => {
    await agentSettingsReady;
    const body = z
      .object({ executionProfiles: z.array(executionProfileSchema).max(64) })
      .strict()
      .parse(req.body);
    return providers.saveExecutionProfiles(body.executionProfiles);
  });
  app.post('/api/execution-profiles', async (req) => {
    await agentSettingsReady;
    return providers.upsertExecutionProfile(req.body);
  });
  app.post('/api/execution-profiles/check', async (req) => {
    await agentSettingsReady;
    return providers.checkExecutionProfile(req.body, agents);
  });
  app.patch('/api/execution-profiles/:id', async (req) => {
    await agentSettingsReady;
    const { id } = z.object({ id: z.string().min(1) }).parse(req.params);
    return providers.upsertExecutionProfile(req.body, id);
  });
  app.delete('/api/execution-profiles/:id', async (req) => {
    await agentSettingsReady;
    const { id } = z.object({ id: z.string().min(1) }).parse(req.params);
    return providers.deleteExecutionProfile(id);
  });
  app.get('/api/projects/:id/execution-profiles', async (req) => {
    await agentSettingsReady;
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const project = store.project(id);
    const effective = effectiveExecutionProfiles(project, store.settings());
    return {
      mode: project.executionProfileMode ?? 'inherit',
      executionProfiles: project.executionProfiles ?? [],
      effective: effective.profiles,
      scope: effective.scope,
    };
  });
  app.put('/api/projects/:id/execution-profiles', async (req) => {
    await agentSettingsReady;
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const body = z
      .object({
        mode: z.enum(['inherit', 'override']),
        executionProfiles: z.array(executionProfileSchema).max(64).optional(),
      })
      .strict()
      .parse(req.body);
    return providers.saveProjectExecutionProfiles(id, body.mode, body.executionProfiles);
  });
  app.post('/api/projects/:id/execution-profiles', async (req) => {
    await agentSettingsReady;
    const { id } = z.object({ id: z.string() }).parse(req.params);
    return providers.upsertProjectExecutionProfile(id, req.body);
  });
  app.patch('/api/projects/:id/execution-profiles/:profileId', async (req) => {
    await agentSettingsReady;
    const { id, profileId } = z
      .object({ id: z.string(), profileId: z.string().min(1) })
      .parse(req.params);
    return providers.upsertProjectExecutionProfile(id, req.body, profileId);
  });
  app.delete('/api/projects/:id/execution-profiles/:profileId', async (req) => {
    await agentSettingsReady;
    const { id, profileId } = z
      .object({ id: z.string(), profileId: z.string().min(1) })
      .parse(req.params);
    return providers.deleteProjectExecutionProfile(id, profileId);
  });
  app.patch('/api/projects/:id/profiles', async (req) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    return providers.saveAssignments(req.body, id);
  });
  app.patch('/api/projects/:id/runtime', async (req) => {
    await agentSettingsReady;
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const parsed = runtimeSchema.parse(req.body);
    if (!Object.keys(parsed).length) return store.project(id);
    const { secondaryReviewProfiles, ...runtime } = parsed;
    return providers.saveProjectRuntime(id, {
      ...runtime,
      ...(secondaryReviewProfiles
        ? {
            secondaryReviewProfiles: Object.fromEntries(
              Object.entries(secondaryReviewProfiles).filter(([, profile]) => profile !== null),
            ),
          }
        : {}),
    });
  });
  app.patch('/api/projects/:id', async (req) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const p = store.project(id);
    const b = z
      .object({
        devLimit: limit.optional(),
        primaryRepoId: z.string().optional(),
        name: z.string().min(1).max(100).optional(),
      })
      .strict()
      .parse(req.body);
    if (b.primaryRepoId && store.repo(b.primaryRepoId).projectId !== id)
      throw new Fault('主仓库必须属于该项目');
    Object.assign(p, b);
    store.put('project', p.id, p);
    store.event('project', '项目配置已更新', { projectId: id });
    return p;
  });
  app.post('/api/repos', async (req) => {
    const b = z
      .object({
        projectId: z.string(),
        path: z.string().min(1),
        github: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
        authorized: z.boolean(),
        sandboxPolicy: sandboxPolicySchema.optional(),
      })
      .strict()
      .parse(req.body);
    store.project(b.projectId);
    const [remote, path] = await Promise.all([
      engine.github.inspect(b.github),
      engine.workspaces.inspect(b.path, b.github),
    ]);
    const repo = store.createRepo({
      ...b,
      path,
      name: remote.name,
      defaultBranch: remote.defaultBranch,
    });
    // Reading conventions fetches the trunk; onboarding does not wait for it.
    void engine
      .learnConventions(repo.id)
      .catch((e) =>
        store.addMessage(
          repo.projectId,
          'system',
          `读取仓库约定失败：${String(e)}。可在项目页重新读取。`,
        ),
      );
    return repo;
  });
  app.patch('/api/repos/:id', async (req) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const b = z
      .object({
        enabled: z.boolean().optional(),
        authorized: z.boolean().optional(),
        devLimit: limit.optional(),
        commands: commandSchema.optional(),
        requiredChecks: z.array(z.string()).optional(),
        followUpsEnabled: z.boolean().optional(),
        sandboxPolicy: sandboxPolicySchema.optional(),
      })
      .strict()
      .parse(req.body);
    if (b.authorized === false && store.activeRuns().some((r) => r.repoId === id))
      throw new Fault('先暂停在途任务，再撤销授权');
    return store.patchRepo(id, { ...b, ...(b.authorized === false ? { enabled: false } : {}) });
  });
  app.put('/api/repos/:id/sandbox', async (req) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const policy = sandboxPolicySchema.parse(req.body);
    return store.saveRepoSandboxPolicy(id, policy);
  });
  app.post('/api/projects/:id/messages', async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const m = req.isMultipart()
      ? await images.create(id, req.parts())
      : (() => {
          const b = z
            .object({
              content: z.string().trim().min(1).max(30000),
              intent: z.enum(['discuss', 'implement', 'feedback']),
              deliveryMode: z.enum(['queue', 'steer']).optional(),
            })
            .strict()
            .parse(req.body);
          return store.addMessage(id, 'user', b.content, b.intent, undefined, {
            deliveryMode: b.deliveryMode,
          });
        })();
    void engine
      .chat(m)
      .catch((e) =>
        store.addMessage(id, 'system', `PM 暂未完成本次响应：${String(e)}。你可以重试该消息。`),
      );
    reply.code(202);
    return m;
  });
  const answerSchema = z
    .object({
      answers: z
        .array(
          z
            .object({
              questionId: z.string().trim().min(1).max(100),
              value: z.union([z.string().max(10000), z.array(z.string().max(10000)).max(20)]),
            })
            .strict(),
        )
        .max(20),
    })
    .strict();
  const projectEntity = (
    kind: 'clarification' | 'recovery' | 'incident',
    projectId: string,
    id: string,
  ) => {
    const value = store.get(kind, id);
    if (!value) throw new Fault(`${kind} 不存在`, 404);
    if (value.projectId !== projectId) throw new Fault('跨项目操作被拒绝', 403);
    return value;
  };
  app.post('/api/projects/:projectId/clarifications/:id/answer', async (req) => {
    const { projectId, id } = z.object({ projectId: z.string(), id: z.string() }).parse(req.params);
    projectEntity('clarification', projectId, id);
    const { answers } = answerSchema.parse(req.body);
    return asRuntimeEngine(engine).answerClarification(projectId, id, answers, {
      source: 'user',
      reason: 'clarification_answered',
    });
  });
  app.post('/api/projects/:projectId/clarifications/:id/cancel', async (req) => {
    const { projectId, id } = z.object({ projectId: z.string(), id: z.string() }).parse(req.params);
    projectEntity('clarification', projectId, id);
    if (req.body !== undefined && req.body !== null) z.object({}).strict().parse(req.body);
    return asRuntimeEngine(engine).cancelClarification(projectId, id, {
      source: 'user',
      reason: 'clarification_cancelled',
    });
  });
  app.post('/api/projects/:projectId/recovery/resume', async (req) => {
    const { projectId } = z.object({ projectId: z.string() }).parse(req.params);
    const body = z
      .object({ id: z.string().optional() })
      .strict()
      .parse(req.body ?? {});
    if (body.id) projectEntity('recovery', projectId, body.id);
    return asRuntimeEngine(engine).resumeRecovery(projectId, body.id, {
      source: 'user',
      reason: 'http_recovery',
    });
  });
  app.post('/api/projects/:projectId/recovery/:id/cancel', async (req) => {
    const { projectId, id } = z.object({ projectId: z.string(), id: z.string() }).parse(req.params);
    projectEntity('recovery', projectId, id);
    if (req.body !== undefined && req.body !== null) z.object({}).strict().parse(req.body);
    return asRuntimeEngine(engine).cancelRecovery(projectId, id);
  });
  app.post('/api/projects/:projectId/incidents/:id/resolve', async (req) => {
    const { projectId, id } = z.object({ projectId: z.string(), id: z.string() }).parse(req.params);
    projectEntity('incident', projectId, id);
    const body = z
      .object({
        action: z.enum(['resolved', 'paused', 'waiting_user']),
        guidance: z.string().trim().max(16000).optional(),
      })
      .strict()
      .parse(req.body);
    return asRuntimeEngine(engine).resolveIncident(projectId, id, body.action, body.guidance, {
      source: 'user',
      reason: 'http_incident',
    });
  });
  app.get('/api/tasks/:id/usage', async (req) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const task = store.task(id);
    const runs = store.list('run').filter((run) => run.taskId === id);
    const usage = store.taskUsage(id);
    const costs = store.taskCosts(id);
    const cost = costs.length === 1 ? costs[0] : undefined;
    const runCosts = Object.fromEntries(runs.map((run) => [run.id, store.runCost(run.id)]));
    const usageFields = modelCountCoverage(usage as Record<string, unknown>);
    const pricedFields = new Set(costs.flatMap((estimate) => estimate.coverage ?? []));
    const missing = usageFields.filter((field) => !pricedFields.has(field));
    const timing = taskTiming(runs, Date.now(), task);
    const available = usageFields.length - missing.length;
    return {
      usage,
      ...(cost ? { cost } : {}),
      costs,
      runCosts,
      runs,
      events: store.taskEvents(id),
      coverage: { available, total: usageFields.length, missing },
      ...timing,
    };
  });
  app.get(
    '/api/projects/:projectId/messages/:messageId/images/:attachmentId',
    async (req, reply) => {
      const { projectId, messageId, attachmentId } = z
        .object({ projectId: z.string(), messageId: z.string(), attachmentId: z.string() })
        .parse(req.params);
      const { attachment, path } = images.locate(projectId, messageId, attachmentId);
      let data: Buffer;
      try {
        data = await readFile(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Fault('图片不存在', 404);
        throw error;
      }
      return reply
        .header('Cache-Control', 'private, no-store')
        .type(attachment.mediaType)
        .send(data);
    },
  );
  app.post('/api/messages/:id/retry', async (req) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const m = store.get('message', id);
    if (!m || m.role !== 'user') throw new Fault('消息不存在', 404);
    void engine
      .chat(m)
      .catch((e) => store.addMessage(m.projectId, 'system', `PM 重试失败：${String(e)}`));
    return { queued: true };
  });
  app.post('/api/projects/:id/team/:action', async (req) => {
    const { id, action } = z
      .object({ id: z.string(), action: z.enum(['pause', 'resume']) })
      .parse(req.params);
    store.project(id);
    return { changed: await engine.team(id, action) };
  });
  app.get('/api/tasks/:id/collaboration', async (req) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    store.task(id);
    const { offset } = z
      .object({ offset: z.coerce.number().int().nonnegative().default(0) })
      .parse(req.query);
    const assignments = store
      .list('collaboration')
      .filter((item) => item.taskId === id)
      .reverse();
    const followUps = store
      .list('followUp')
      .filter((item) => item.taskId === id)
      .reverse()
      .sort(
        (a, b) =>
          Number(['resolved', 'cancelled'].includes(a.status)) -
          Number(['resolved', 'cancelled'].includes(b.status)),
      );
    return {
      assignments: assignments.slice(offset, offset + 30).map((item) => ({
        ...item,
        objective: item.objective.slice(0, 500),
        result: undefined,
      })),
      followUps: followUps.slice(offset, offset + 30).map((item) => ({
        ...item,
        body: item.body.slice(0, 500),
        disposition: item.disposition && {
          ...item.disposition,
          reason: item.disposition.reason.slice(0, 500),
        },
      })),
      hasMore: Math.max(assignments.length, followUps.length) > offset + 30,
    };
  });
  app.get('/api/tasks/:id/collaboration/:kind/:key', async (req) => {
    const { id, kind, key } = z
      .object({
        id: z.string(),
        kind: z.enum(['collaboration', 'followUp']),
        key: z.string(),
      })
      .parse(req.params);
    const item = store.get(kind, key);
    if (!item || item.taskId !== id) throw new Fault('记录不存在', 404);
    return item;
  });
  app.post('/api/tasks/:id/follow-ups', async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const input = z
      .object({
        content: z.string().trim().min(1).max(8000),
        requestId: z.string().uuid(),
      })
      .strict()
      .parse(req.body);
    const task = store.task(id);
    if (['done', 'cancelled'].includes(task.stage))
      throw new Fault('这项工作已经结束，请提交关联的新需求', 409);
    reply.code(202);
    return new FollowUps(store).receive(id, {
      source: 'web',
      kind: 'comment',
      nativeId: input.requestId,
      revision: input.requestId,
      author: 'user',
      body: input.content,
    });
  });
  app.post('/api/follow-ups/:id/reply', async (req) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    return engine.retryFollowUpReply(id);
  });
  // The user talks directly with the member who owns a Task; the engine answers queued lines.
  app.post('/api/tasks/:id/owner-messages', async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const { content } = z
      .object({ content: z.string().trim().min(1).max(8000) })
      .strict()
      .parse(req.body);
    reply.code(202);
    return store.addOwnerMessage(id, content);
  });
  app.post('/api/tasks/:id/:action', async (req) => {
    const { id, action } = z
      .object({ id: z.string(), action: z.enum(['pause', 'resume', 'cancel', 'reassign']) })
      .parse(req.params);
    const context = { source: 'user' as const, reason: 'http_task_control' };
    if (action === 'resume') await engine.resume(id, undefined, context);
    else if (action === 'reassign') await engine.reassign(id, context);
    else engine.control(id, action, context);
    return store.task(id);
  });
  app.patch('/api/settings', async (req) => {
    await agentSettingsReady;
    return providers.saveAssignments(nullableSecondary(req.body));
  });
  app.get('/api/health', async () => {
    const results = await Promise.allSettled([
      engine.github.identity(),
      (async () => {
        const c = codexFactory();
        try {
          await c.start();
          return await c.models();
        } finally {
          await c.stop();
        }
      })(),
    ]);
    return {
      github:
        results[0].status === 'fulfilled'
          ? { ok: true, ...results[0].value }
          : { ok: false, error: redact(String(results[0].reason)) },
      codex:
        results[1].status === 'fulfilled'
          ? { ok: true, models: results[1].value }
          : { ok: false, error: redact(String(results[1].reason)) },
    };
  });
  app.post('/api/sync', async () => {
    await engine.sync();
    return { ok: true };
  });
  app.post('/api/repos/:id/preview/:action', async (req) => {
    const { id, action } = z
      .object({ id: z.string(), action: z.enum(['start', 'stop']) })
      .parse(req.params);
    store.repo(id);
    if (action === 'stop') {
      await previews.stop(id);
      return { ok: true };
    }
    void previews
      .start(id)
      .catch((e) => store.event('preview', String(e), { projectId: store.repo(id).projectId }));
    return { starting: true };
  });
  if (options.devFrontend) {
    app.get('/*', async (req, reply) => {
      const path = req.url.split('?')[0];
      if (path === '/api' || path.startsWith('/api/'))
        return reply.code(404).send({ error: '接口不存在' });
      return reply
        .header('Cache-Control', 'no-store')
        .redirect(`http://127.0.0.1:5173${req.url}`, 307);
    });
  } else if (existsSync(runtimePath('dist', 'index.html'))) {
    void app.register(fastifyStatic, { root: runtimePath('dist'), prefix: '/' });
    app.setNotFoundHandler((req, reply) =>
      req.url.startsWith('/api/')
        ? reply.code(404).send({ error: '接口不存在' })
        : reply.sendFile('index.html'),
    );
  } else
    app.get('/', async (_req, reply) =>
      reply
        .type('text/plain')
        .send(
          'Run npm run build, then restart. For development: npm run dev, then open http://127.0.0.1:5173.',
        ),
    );
  return app;
}
