import { isUnconfiguredProfile } from '../shared/execution-profiles.ts';
import {
  defaultBuiltInHarnesses,
  defaultHarnessIdForDriver,
  type HarnessDriver,
  type HarnessInstance,
  type HarnessInstanceInput,
  type HarnessInstancePatch,
  type HarnessProbeSummary,
} from '../shared/harnesses.ts';
import type { AgentKind } from '../shared/types.ts';
import { harnessCreateSchema, harnessPatchSchema } from './schemas.ts';
import { Fault, id, now, type StoreContext } from './store-core.ts';

/**
 * Seed default built-in HarnessInstances exactly once per Store (`harnesses-seeded-v1`).
 * Never overwrites user edits or resurrects deleted built-in instances across restarts.
 */
export function seedBuiltInHarnesses(ctx: StoreContext): void {
  if (ctx.db.prepare("SELECT value FROM meta WHERE key='harnesses-seeded-v1'").get()) return;
  const at = now();
  for (const instance of defaultBuiltInHarnesses(at)) {
    if (!ctx.get('harness', instance.id)) ctx.put('harness', instance.id, instance);
  }
  ctx.db.prepare("INSERT INTO meta VALUES ('harnesses-seeded-v1','1')").run();
}

export function listHarnesses(ctx: StoreContext): HarnessInstance[] {
  return ctx.list('harness').map((item) => structuredClone(item));
}

export function getHarness(ctx: StoreContext, harnessId: string): HarnessInstance {
  const found = ctx.get('harness', harnessId);
  if (!found) throw new Fault(`Harness 不存在：${harnessId}`, 404);
  return structuredClone(found);
}

export function createHarness(ctx: StoreContext, raw: unknown): HarnessInstance {
  const input = harnessCreateSchema.parse(raw) as HarnessInstanceInput;
  if (input.driver === 'acp' && !input.binaryPath?.trim()) {
    throw new Fault('ACP Harness 必须指定 binaryPath（例如 opencode）', 400);
  }
  const existing = ctx.list('harness');
  const targetId = input.id ?? `harness-${input.driver}-${id().slice(0, 8)}`;
  if (existing.some((item) => item.id === targetId)) {
    throw new Fault(`Harness ID 已存在：${targetId}`, 409);
  }
  if (existing.some((item) => item.name.toLowerCase() === input.name.toLowerCase())) {
    throw new Fault(`Harness 名称已存在：${input.name}`, 409);
  }
  const at = now();
  const instance: HarnessInstance = {
    id: targetId,
    name: input.name,
    driver: input.driver,
    enabled: input.enabled ?? true,
    ...(input.binaryPath ? { binaryPath: input.binaryPath } : {}),
    ...(input.args?.length ? { args: [...input.args] } : {}),
    ...(input.configDir ? { configDir: input.configDir } : {}),
    ...(input.env && Object.keys(input.env).length ? { env: { ...input.env } } : {}),
    authMode: input.authMode ?? 'native_subscription',
    createdAt: at,
    updatedAt: at,
  };
  return ctx.transaction(() => {
    ctx.put('harness', instance.id, instance);
    ctx.event('harness', `已新增 Harness「${instance.name}」（${instance.driver}）`);
    return structuredClone(instance);
  });
}

export function updateHarness(ctx: StoreContext, harnessId: string, raw: unknown): HarnessInstance {
  const patch = harnessPatchSchema.parse(raw) as HarnessInstancePatch;
  const current = getHarness(ctx, harnessId);
  const existing = ctx.list('harness');
  if (
    patch.name !== undefined &&
    existing.some(
      (item) => item.id !== harnessId && item.name.toLowerCase() === patch.name!.toLowerCase(),
    )
  ) {
    throw new Fault(`Harness 名称已存在：${patch.name}`, 409);
  }
  const nextBinaryPath =
    patch.binaryPath === null
      ? undefined
      : patch.binaryPath !== undefined
        ? patch.binaryPath
        : current.binaryPath;
  if (current.driver === 'acp' && !nextBinaryPath?.trim()) {
    throw new Fault('ACP Harness 必须保留有效的 binaryPath', 400);
  }
  const nextArgs =
    patch.args === null
      ? undefined
      : patch.args !== undefined
        ? patch.args.length
          ? [...patch.args]
          : undefined
        : current.args;
  const nextConfigDir =
    patch.configDir === null
      ? undefined
      : patch.configDir !== undefined
        ? patch.configDir
        : current.configDir;
  const nextEnv =
    patch.env === null
      ? undefined
      : patch.env !== undefined
        ? Object.keys(patch.env).length
          ? { ...patch.env }
          : undefined
        : current.env;
  const runtimeChanged =
    nextBinaryPath !== current.binaryPath ||
    JSON.stringify(nextArgs ?? []) !== JSON.stringify(current.args ?? []) ||
    nextConfigDir !== current.configDir ||
    JSON.stringify(nextEnv ?? {}) !== JSON.stringify(current.env ?? {});

  const next: HarnessInstance = {
    ...current,
    name: patch.name ?? current.name,
    enabled: patch.enabled ?? current.enabled,
    authMode: patch.authMode ?? current.authMode,
    updatedAt: now(),
  };
  if (nextBinaryPath !== undefined) next.binaryPath = nextBinaryPath;
  else delete next.binaryPath;
  if (nextArgs !== undefined) next.args = nextArgs;
  else delete next.args;
  if (nextConfigDir !== undefined) next.configDir = nextConfigDir;
  else delete next.configDir;
  if (nextEnv !== undefined) next.env = nextEnv;
  else delete next.env;

  return ctx.transaction(() => {
    ctx.put('harness', harnessId, next);
    if (runtimeChanged) {
      for (const project of ctx.list('project')) {
        const effectivePmHarness =
          project.pmThreadHarnessId ??
          (project.pmThreadAgentKind
            ? defaultHarnessIdForDriver(project.pmThreadAgentKind)
            : undefined);
        if (effectivePmHarness !== harnessId) continue;
        project.profileVersion = (project.profileVersion ?? 0) + 1;
        delete project.pmThreadId;
        delete project.pmThreadProviderId;
        delete project.pmThreadAgentKind;
        delete project.pmThreadHarnessId;
        delete project.pmThreadProfileVersion;
        delete project.pmThreadProfile;
        ctx.put('project', project.id, project);
      }
    }
    ctx.event('harness', `已更新 Harness「${next.name}」`);
    return structuredClone(next);
  });
}

export function recordHarnessProbe(
  ctx: StoreContext,
  harnessId: string,
  probe: HarnessProbeSummary,
): HarnessInstance {
  const current = getHarness(ctx, harnessId);
  const next: HarnessInstance = {
    ...current,
    lastProbe: structuredClone(probe),
    updatedAt: now(),
  };
  ctx.put('harness', harnessId, next);
  ctx.emitChange();
  return structuredClone(next);
}

function profileReferencesHarness(
  profile: { agentKind: AgentKind; harnessId?: string; model?: string; providerId?: string },
  harnessId: string,
): boolean {
  if (profile.harnessId) return profile.harnessId === harnessId;
  if (isUnconfiguredProfile(profile as { model: string; providerId: string })) return false;
  return defaultHarnessIdForDriver(profile.agentKind) === harnessId;
}

function runReferencesHarness(
  run: { agentKind: AgentKind; harnessId?: string },
  harnessId: string,
): boolean {
  if (run.harnessId) return run.harnessId === harnessId;
  return defaultHarnessIdForDriver(run.agentKind) === harnessId;
}

export function assertHarnessUnused(ctx: StoreContext, harnessId: string): void {
  const references: string[] = [];
  for (const profile of ctx.settings().executionProfiles ?? []) {
    if (profileReferencesHarness(profile, harnessId)) {
      references.push(`全局执行配置 / ${profile.name}`);
    }
  }
  for (const project of ctx.list('project')) {
    if (project.executionProfileMode !== 'override') continue;
    for (const profile of project.executionProfiles ?? []) {
      if (profileReferencesHarness(profile, harnessId)) {
        references.push(`Project ${project.name} (${project.id}) / ${profile.name}`);
      }
    }
  }
  for (const run of ctx.activeRuns()) {
    if (runReferencesHarness(run, harnessId)) {
      references.push(`进行中的 Run ${run.id} / ${run.role}`);
    }
  }
  for (const task of ctx.list('task')) {
    if (task.stage === 'done' || task.stage === 'cancelled') continue;
    const ownerRun = task.ownerRunId ? ctx.get('run', task.ownerRunId) : undefined;
    if (ownerRun && runReferencesHarness(ownerRun, harnessId)) {
      references.push(`未完成工作 ${task.title} (${task.id}) / 负责人绑定`);
      continue;
    }
    if (task.ownerProfile?.harnessId === harnessId) {
      references.push(`未完成工作 ${task.title} (${task.id}) / 负责人执行配置`);
      continue;
    }
    if (!ownerRun && task.devThreadId) {
      const boundHarness =
        task.devThreadHarnessId ??
        (task.devThreadAgentKind ? defaultHarnessIdForDriver(task.devThreadAgentKind) : undefined);
      if (boundHarness === harnessId) {
        references.push(`未完成工作 ${task.title} (${task.id}) / 负责人会话`);
      }
    }
  }
  for (const collab of ctx.list('collaboration')) {
    if (collab.status === 'completed' || collab.status === 'cancelled') continue;
    const task = ctx.get('task', collab.taskId);
    if (!task || task.stage === 'done' || task.stage === 'cancelled') continue;
    const run = collab.runId ? ctx.get('run', collab.runId) : undefined;
    const pinnedMatch = collab.executionProfile?.harnessId === harnessId;
    if ((run && runReferencesHarness(run, harnessId)) || pinnedMatch) {
      references.push(`未完成协作 ${collab.id} / ${task.title}`);
    }
  }
  if (references.length) {
    throw new Fault(`Harness 仍被引用：${references.join('；')}`, 409);
  }
}

export function deleteHarness(ctx: StoreContext, harnessId: string) {
  const existing = getHarness(ctx, harnessId);
  assertHarnessUnused(ctx, harnessId);
  return ctx.transaction(() => {
    ctx.db.prepare('DELETE FROM documents WHERE kind=? AND id=?').run('harness', harnessId);
    ctx.event('harness', `已删除 Harness「${existing.name}」`);
    return { ok: true, deleted: harnessId };
  });
}

/**
 * Resolve the concrete HarnessInstance for a driver + optional harnessId.
 * Preserves legacy profiles with omitted harnessId by mapping to built-in default instances.
 */
export function resolveHarnessInstance(
  ctx: StoreContext,
  driver: HarnessDriver,
  harnessId?: string,
  options: { requireEnabled?: boolean } = {},
): HarnessInstance {
  const requireEnabled = options.requireEnabled ?? true;
  if (harnessId) {
    const found = ctx.get('harness', harnessId);
    if (!found) throw new Fault(`Harness 不存在：${harnessId}`, 409);
    if (found.driver !== driver) {
      throw new Fault(
        `Harness「${found.name}」驱动类型（${found.driver}）与执行配置（${driver}）不匹配`,
        409,
      );
    }
    if (requireEnabled && !found.enabled) {
      throw new Fault(`Harness「${found.name}」已禁用`, 409);
    }
    return structuredClone(found);
  }
  const defaultId = defaultHarnessIdForDriver(driver);
  if (defaultId) {
    const builtIn = ctx.get('harness', defaultId);
    if (builtIn) {
      if (requireEnabled && !builtIn.enabled) {
        throw new Fault(`默认 Harness「${builtIn.name}」已禁用`, 409);
      }
      return structuredClone(builtIn);
    }
  }
  const candidates = ctx
    .list('harness')
    .filter((item) => item.driver === driver && (!requireEnabled || item.enabled));
  if (candidates.length === 1) return structuredClone(candidates[0]);
  if (candidates.length > 1) {
    throw new Fault(
      `存在多个启用的 ${driver} Harness 实例，请在执行配置中显式指定 harnessId`,
      409,
    );
  }
  throw new Fault(`未找到可用的 ${driver} Harness 实例，请先在 Harness 配置中添加或启用`, 409);
}
