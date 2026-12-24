import {
  defaultSeedExecutionProfiles,
  effectiveExecutionProfiles,
  executionProfileToRuntimeProfile,
  isOmpSeedExecutionProfiles,
  isUnconfiguredProfile,
  legacyProfileToCapability,
  migrateLegacyGlobalExecutionProfiles,
  migrateLegacyProjectExecutionProfiles,
  normalizeCapabilities,
  OMP_SEED_PROFILE_ID,
  selectExecutionProfile,
  UNCONFIGURED_MODEL,
  type ExecutionProfile,
  type ExecutionProfileInput,
  type ExecutionSelection,
  type ExecutionSelectionRequest,
  type ExecutionSelectionResult,
  type ProjectExecutionProfileMode,
} from '../shared/execution-profiles.ts';
import type {
  AgentKind,
  AgentSelection,
  OmpProfileInitialization,
  OmpRoleDefault,
  Profile,
  ProfileMode,
  ProfileName,
  Project,
  Settings,
} from '../shared/types.ts';
import {
  defaultHarnessIdForDriver,
  harnessDrivers,
} from '../shared/harnesses.ts';
import {
  executionProfileInputSchema,
  executionProfileSchema,
  profileSetSchema,
  settingsSchema,
} from './schemas.ts';
import { Fault, id, type RunOptions, type StoreContext } from './store-core.ts';
import { resolveHarnessInstance } from './store-harnesses.ts';

export const profileNames = ['backend', 'frontend', 'fullstack', 'complex', 'pm', 'review'] as const;
export type ProfileMap = Record<(typeof profileNames)[number], Profile>;

export const codexProfiles: ProfileMap = {
  backend: { providerId: 'codex', model: 'gpt-5.6-luna', effort: 'max' },
  frontend: { providerId: 'codex', model: 'gpt-6-astra', effort: 'low' },
  fullstack: { providerId: 'codex', model: 'gpt-6-astra', effort: 'low' },
  complex: { providerId: 'codex', model: 'gpt-6-astra', effort: 'medium' },
  pm: { providerId: 'codex', model: 'gpt-6-astra', effort: 'medium' },
  review: { providerId: 'codex', model: 'gpt-6-astra', effort: 'medium' },
};

// Role names are a one-time snapshot of OMP's modelRoles config. The actual model IDs are loaded
// by agent-settings.ts from OMP at startup; Store must not invent or persist a user model seed.
export const ompProfileInitialization: OmpProfileInitialization = {
  source: 'omp.modelRoles',
  roleDefaults: {
    backend: 'default',
    frontend: 'default',
    fullstack: 'default',
    complex: 'slow',
    pm: 'slow',
    review: 'slow',
  },
};

const ompConfigRequired: Profile = {
  providerId: UNCONFIGURED_MODEL,
  model: UNCONFIGURED_MODEL,
  effort: UNCONFIGURED_MODEL,
};
const ompRoleProfiles: Record<OmpRoleDefault, Profile> = {
  default: ompConfigRequired,
  slow: ompConfigRequired,
  advisor: ompConfigRequired,
};
const ompSecondaryReviewProfile: Profile = structuredClone(ompConfigRequired);

/** Shape an OMP role mapping; model IDs are replaced by agent-settings bootstrap. */
export function initializeOmpProfiles(
  roleDefaults: Partial<Record<ProfileName, OmpRoleDefault>> = {},
): ProfileMap {
  return Object.fromEntries(
    profileNames.map((role) => {
      const roleDefault = roleDefaults[role] ?? ompProfileInitialization.roleDefaults[role];
      return [role, structuredClone(ompRoleProfiles[roleDefault])];
    }),
  ) as ProfileMap;
}

export const defaults: Settings = {
  globalDevLimit: 4,
  reviewLimit: 2,
  executionProfiles: defaultSeedExecutionProfiles('omp'),
  defaultAgent: 'omp',
  profiles: structuredClone(codexProfiles),
  ompProfiles: initializeOmpProfiles(),
  ompProfileInitialization: structuredClone(ompProfileInitialization),
  secondaryReviewProfiles: { omp: structuredClone(ompSecondaryReviewProfile) },
};

export function pinnedModes(): Record<ProfileName, ProfileMode> {
  return Object.fromEntries(profileNames.map((name) => [name, 'pinned'])) as Record<
    ProfileName,
    ProfileMode
  >;
}

export function inheritedModes(): Record<ProfileName, ProfileMode> {
  return Object.fromEntries(profileNames.map((name) => [name, 'inherit'])) as Record<
    ProfileName,
    ProfileMode
  >;
}

export function normalizeProfileMap(
  value: Partial<ProfileMap> | undefined,
  fallback: ProfileMap,
): ProfileMap {
  return Object.fromEntries(
    profileNames.map((name) => [name, structuredClone({ ...fallback[name], ...value?.[name] })]),
  ) as ProfileMap;
}

export function normalizeExecutionProfile(profile: ExecutionProfile): ExecutionProfile {
  const harnessId = profile.harnessId?.trim() || undefined;
  return {
    id: profile.id.trim(),
    name: profile.name.trim(),
    agentKind: profile.agentKind,
    ...(harnessId ? { harnessId } : {}),
    providerId: profile.providerId.trim(),
    model: profile.model.trim(),
    effort: profile.effort.trim(),
    ...(profile.customModel ? { customModel: true } : {}),
    capabilities: normalizeCapabilities(profile.capabilities),
    ...(profile.price ? { price: structuredClone(profile.price) } : {}),
  };
}

export function normalizeSettings(value: Settings): Settings {
  const normalized: Settings = {
    ...value,
    profiles: normalizeProfileMap(value.profiles, codexProfiles),
    ompProfiles: normalizeProfileMap(value.ompProfiles, initializeOmpProfiles()),
    ompProfileInitialization: value.ompProfileInitialization
      ? structuredClone(value.ompProfileInitialization)
      : structuredClone(ompProfileInitialization),
    defaultAgent: value.defaultAgent ?? 'omp',
    secondaryReviewProfiles: {
      ...(value.secondaryReviewProfiles ? structuredClone(value.secondaryReviewProfiles) : {}),
      ...(value.secondaryReviewProfile && !value.secondaryReviewProfiles?.codex
        ? { codex: structuredClone(value.secondaryReviewProfile) }
        : {}),
      ...(value.secondaryReviewProfiles?.omp
        ? {}
        : { omp: structuredClone(ompSecondaryReviewProfile) }),
    },
  };
  normalized.executionProfiles = Array.isArray(value.executionProfiles)
    ? value.executionProfiles.map((profile) => normalizeExecutionProfile(structuredClone(profile)))
    : migrateLegacyGlobalExecutionProfiles(normalized);
  return normalized;
}

export function validateProfiles(
  ctx: StoreContext,
  profiles: Settings['profiles'],
  agent: AgentKind = 'codex',
) {
  profileSetSchema.parse(profiles);
  if (agent === 'omp') return;
  for (const [role, profile] of Object.entries(profiles))
    validateCodexProvider(ctx, profile, role);
}

export function validateCodexProvider(ctx: StoreContext, profile: Profile, label: string) {
  if (profile.providerId !== 'codex' && !ctx.get('provider', profile.providerId))
    throw new Fault(`${label}: Provider 不存在：${profile.providerId}`, 409);
}

export function validateExecutionProfile(
  ctx: StoreContext,
  profile: ExecutionProfile,
  options: { allowSeed?: boolean } = {},
): ExecutionProfile {
  const parsed = executionProfileSchema.parse(profile) as ExecutionProfile;
  const normalized = normalizeExecutionProfile(parsed);
  const isSeed =
    normalized.id === OMP_SEED_PROFILE_ID &&
    normalized.agentKind === 'omp' &&
    isUnconfiguredProfile(normalized);
  if (isUnconfiguredProfile(normalized) && !(options.allowSeed && isSeed))
    throw new Fault(`执行配置「${normalized.name}」必须填写有效的 Provider 和模型`, 400);
  if (normalized.agentKind === 'codex')
    validateCodexProvider(ctx, executionProfileToRuntimeProfile(normalized), normalized.name);
  if (normalized.harnessId) {
    resolveHarnessInstance(ctx, normalized.agentKind, normalized.harnessId, {
      requireEnabled: false,
    });
  } else if (normalized.agentKind === 'acp') {
    const resolved = resolveHarnessInstance(ctx, 'acp', undefined, { requireEnabled: false });
    normalized.harnessId = resolved.id;
  }
  return normalized;
}

export function validateExecutionProfiles(
  ctx: StoreContext,
  profiles: readonly ExecutionProfile[],
  options: { allowSeed?: boolean } = {},
): ExecutionProfile[] {
  const seen = new Set<string>();
  return profiles.map((profile) => {
    const normalized = validateExecutionProfile(ctx, profile, options);
    if (seen.has(normalized.id)) throw new Fault(`执行配置 ID 重复：${normalized.id}`, 409);
    seen.add(normalized.id);
    return normalized;
  });
}

export function effectiveAgent(
  ctx: StoreContext,
  project: Project,
  settings = ctx.settings(),
): AgentKind {
  const { profiles } = effectiveExecutionProfiles(project, settings);
  const coordination = selectExecutionProfile(profiles, 'global', {
    responsibility: 'coordination',
    requestedCapability: 'coordination',
  });
  if (coordination.ok) return coordination.agentKind;
  if (profiles.length > 0) return profiles[0].agentKind;
  return project.agentSelection?.mode === 'override'
    ? project.agentSelection.agent
    : (settings.defaultAgent ?? 'codex');
}

export function secondaryReviewProfile(
  project: Project,
  agent: AgentKind,
  settings: Settings,
) {
  return (
    project.secondaryReviewProfiles?.[agent] ??
    settings.secondaryReviewProfiles?.[agent] ??
    project.secondaryReviewProfile ??
    settings.secondaryReviewProfile
  );
}

export function validateEffectiveSecondaryReview(
  ctx: StoreContext,
  project: Project,
  settings = ctx.settings(),
) {
  const selection = project.agentSelection ?? { mode: 'override', agent: 'codex' as const };
  const agent =
    selection.mode === 'override' ? selection.agent : (settings.defaultAgent ?? 'codex');
  const profile = secondaryReviewProfile(project, agent, settings);
  if (agent === 'codex' && profile) validateCodexProvider(ctx, profile, 'secondaryReview');
}

function coordinationSignature(
  profiles: readonly ExecutionProfile[],
  scope: 'global' | 'project',
): string | undefined {
  const result = selectExecutionProfile(profiles, scope, {
    responsibility: 'coordination',
    requestedCapability: 'coordination',
  });
  if (!result.ok) return undefined;
  return JSON.stringify([
    result.agentKind,
    result.harnessId ?? defaultHarnessIdForDriver(result.agentKind) ?? '',
    result.profile.providerId,
    result.profile.model,
    result.profile.effort,
  ]);
}

function invalidateProjectCoordinationThread(ctx: StoreContext, project: Project) {
  project.profileVersion = (project.profileVersion ?? 0) + 1;
  delete project.pmThreadId;
  delete project.pmThreadProviderId;
  delete project.pmThreadAgentKind;
  delete project.pmThreadHarnessId;
  delete project.pmThreadProfileVersion;
  delete project.pmThreadProfile;
  ctx.put('project', project.id, project);
}

function syncProjectLegacyMirror(ctx: StoreContext, project: Project, settings = ctx.settings()) {
  const migrated = migrateLegacyProjectExecutionProfiles(project, settings);
  project.executionProfileMode = migrated.executionProfileMode;
  if (migrated.executionProfileMode === 'override') {
    project.executionProfiles = migrated.executionProfiles;
  } else {
    delete project.executionProfiles;
  }
}

export function invalidateInheritedThreads(
  ctx: StoreContext,
  previous: Settings,
  next: Settings,
) {
  for (const project of ctx.list('project')) {
    const selection = project.agentSelection ?? { mode: 'override', agent: 'codex' as const };
    const beforeAgent =
      selection.mode === 'override' ? selection.agent : (previous.defaultAgent ?? 'codex');
    const afterAgent =
      selection.mode === 'override' ? selection.agent : (next.defaultAgent ?? 'codex');
    const modes = project.profileModes ?? pinnedModes();
    const changedRoles = profileNames.filter((role) => {
      if (modes[role] !== 'inherit') return false;
      const before =
        beforeAgent === 'omp' ? previous.ompProfiles?.[role] : previous.profiles[role];
      const after = afterAgent === 'omp' ? next.ompProfiles?.[role] : next.profiles[role];
      return beforeAgent !== afterAgent || JSON.stringify(before) !== JSON.stringify(after);
    });
    if (!changedRoles.length) continue;
    project.profileVersion = (project.profileVersion ?? 0) + 1;
    if (changedRoles.includes('pm')) {
      delete project.pmThreadId;
      delete project.pmThreadProviderId;
      delete project.pmThreadAgentKind;
      delete project.pmThreadProfileVersion;
      delete project.pmThreadProfile;
    }
    if (changedRoles.some((role) => ['backend', 'frontend', 'fullstack', 'complex'].includes(role))) {
      for (const task of ctx.list('task')) {
        if (task.projectId !== project.id) continue;
        const mode = modes[task.profile];
        if (mode !== 'inherit') continue;
        delete task.devThreadId;
        delete task.devThreadProviderId;
        delete task.devThreadAgentKind;
        delete task.devThreadProfileVersion;
        delete task.devThreadProfile;
        ctx.put('task', task.id, task);
      }
    }
    ctx.put('project', project.id, project);
  }
}

export function saveExecutionProfiles(
  ctx: StoreContext,
  profiles: readonly ExecutionProfile[],
): Settings {
  const allowSeed = isOmpSeedExecutionProfiles(profiles);
  const validated = validateExecutionProfiles(ctx, profiles, { allowSeed });
  return ctx.transaction(() => {
    const previous = ctx.settings();
    const beforeCoord = coordinationSignature(previous.executionProfiles ?? [], 'global');
    const afterCoord = coordinationSignature(validated, 'global');
    const next: Settings = { ...previous, executionProfiles: validated };
    ctx.put('settings', 'global', next);
    if (beforeCoord !== afterCoord) {
      for (const project of ctx.list('project')) {
        if (project.executionProfileMode === 'override') continue;
        invalidateProjectCoordinationThread(ctx, project);
      }
    }
    ctx.event('settings', '全局执行配置已更新');
    return next;
  });
}

export function upsertExecutionProfile(
  ctx: StoreContext,
  input: ExecutionProfileInput,
  targetId?: string,
): ExecutionProfile {
  const parsed = executionProfileInputSchema.parse(input);
  const current = ctx.settings().executionProfiles ?? [];
  if (targetId) {
    const index = current.findIndex((item) => item.id === targetId);
    if (index === -1) throw new Fault('执行配置不存在', 404);
    const validated = validateExecutionProfile(ctx, { ...parsed, id: targetId }, { allowSeed: false });
    const next = current.map((item, idx) => (idx === index ? validated : item));
    saveExecutionProfiles(ctx, next);
    return validated;
  }
  const profileId = parsed.id ?? id();
  const validated = validateExecutionProfile(ctx, { ...parsed, id: profileId }, { allowSeed: false });
  const base = isOmpSeedExecutionProfiles(current) ? [] : current;
  if (base.some((item) => item.id === profileId))
    throw new Fault(`执行配置 ID 已存在：${profileId}`, 409);
  saveExecutionProfiles(ctx, [...base, validated]);
  return validated;
}

export function deleteExecutionProfile(ctx: StoreContext, profileId: string) {
  const current = ctx.settings().executionProfiles ?? [];
  if (!current.some((item) => item.id === profileId)) throw new Fault('执行配置不存在', 404);
  const next = current.filter((item) => item.id !== profileId);
  saveExecutionProfiles(ctx, next);
  return { deleted: profileId, executionProfiles: next };
}

export function saveProjectExecutionProfiles(
  ctx: StoreContext,
  projectId: string,
  mode: ProjectExecutionProfileMode,
  profiles?: readonly ExecutionProfile[],
): Project {
  const currentProject = ctx.project(projectId);
  const settings = ctx.settings();
  const beforeEffective = effectiveExecutionProfiles(currentProject, settings);
  const beforeCoord = coordinationSignature(beforeEffective.profiles, beforeEffective.scope);
  if (mode === 'inherit') {
    return ctx.transaction(() => {
      const project: Project = { ...ctx.project(projectId), executionProfileMode: 'inherit' };
      delete project.executionProfiles;
      const afterCoord = coordinationSignature(settings.executionProfiles ?? [], 'global');
      if (beforeCoord !== afterCoord) invalidateProjectCoordinationThread(ctx, project);
      else ctx.put('project', projectId, project);
      ctx.event('project', '项目执行配置已切换为继承全局', { projectId });
      return ctx.project(projectId);
    });
  }
  const sourceProfiles =
    profiles !== undefined ? profiles : structuredClone(beforeEffective.profiles);
  const allowSeed = isOmpSeedExecutionProfiles(sourceProfiles);
  const validated = validateExecutionProfiles(ctx, sourceProfiles, { allowSeed });
  return ctx.transaction(() => {
    const project: Project = {
      ...ctx.project(projectId),
      executionProfileMode: 'override',
      executionProfiles: validated,
    };
    const afterCoord = coordinationSignature(validated, 'project');
    if (beforeCoord !== afterCoord) invalidateProjectCoordinationThread(ctx, project);
    else ctx.put('project', projectId, project);
    ctx.event('project', '项目执行配置已更新', { projectId });
    return ctx.project(projectId);
  });
}

export function upsertProjectExecutionProfile(
  ctx: StoreContext,
  projectId: string,
  input: ExecutionProfileInput,
  targetId?: string,
): ExecutionProfile {
  const parsed = executionProfileInputSchema.parse(input);
  const project = ctx.project(projectId);
  const settings = ctx.settings();
  const rawCurrent =
    project.executionProfileMode === 'override'
      ? (project.executionProfiles ?? [])
      : structuredClone(settings.executionProfiles ?? []);
  if (targetId) {
    const index = rawCurrent.findIndex((item) => item.id === targetId);
    if (index === -1) throw new Fault('项目执行配置不存在', 404);
    const validated = validateExecutionProfile(ctx, { ...parsed, id: targetId }, { allowSeed: false });
    const next = rawCurrent.map((item, idx) => (idx === index ? validated : item));
    saveProjectExecutionProfiles(ctx, projectId, 'override', next);
    return validated;
  }
  const profileId = parsed.id ?? id();
  const validated = validateExecutionProfile(ctx, { ...parsed, id: profileId }, { allowSeed: false });
  const base = isOmpSeedExecutionProfiles(rawCurrent) ? [] : rawCurrent;
  if (base.some((item) => item.id === profileId))
    throw new Fault(`执行配置 ID 已存在：${profileId}`, 409);
  saveProjectExecutionProfiles(ctx, projectId, 'override', [...base, validated]);
  return validated;
}

export function deleteProjectExecutionProfile(
  ctx: StoreContext,
  projectId: string,
  profileId: string,
) {
  const project = ctx.project(projectId);
  if (project.executionProfileMode !== 'override')
    throw new Fault('当前项目继承全局执行配置，请先切换为项目覆盖或到全局设置中删除', 409);
  const current = project.executionProfiles ?? [];
  if (!current.some((item) => item.id === profileId)) throw new Fault('项目执行配置不存在', 404);
  const next = current.filter((item) => item.id !== profileId);
  saveProjectExecutionProfiles(ctx, projectId, 'override', next);
  return { deleted: profileId, executionProfiles: next };
}

export function saveSettings(ctx: StoreContext, incoming: Settings) {
  const previous = ctx.settings();
  const parsed = settingsSchema.parse(incoming) as Partial<Settings> & {
    globalDevLimit: number;
    reviewLimit: number;
  };
  const passedExecutionProfiles = parsed.executionProfiles !== undefined;
  const executionProfilesChanged =
    passedExecutionProfiles &&
    JSON.stringify(parsed.executionProfiles) !== JSON.stringify(previous.executionProfiles);
  const legacyChanged =
    (parsed.profiles !== undefined &&
      JSON.stringify(parsed.profiles) !== JSON.stringify(previous.profiles)) ||
    (parsed.ompProfiles !== undefined &&
      JSON.stringify(parsed.ompProfiles) !== JSON.stringify(previous.ompProfiles)) ||
    (parsed.defaultAgent !== undefined && parsed.defaultAgent !== previous.defaultAgent) ||
    (parsed.secondaryReviewProfile !== undefined &&
      JSON.stringify(parsed.secondaryReviewProfile) !==
        JSON.stringify(previous.secondaryReviewProfile)) ||
    (parsed.secondaryReviewProfiles !== undefined &&
      JSON.stringify(parsed.secondaryReviewProfiles) !==
        JSON.stringify(previous.secondaryReviewProfiles));

  const mergedInput: Settings = {
    ...previous,
    ...parsed,
    profiles: parsed.profiles ?? previous.profiles,
    ompProfiles: parsed.ompProfiles ?? previous.ompProfiles,
    executionProfiles: parsed.executionProfiles ?? previous.executionProfiles,
  };
  const settings = normalizeSettings(mergedInput);

  if (!legacyChanged && (executionProfilesChanged || passedExecutionProfiles)) {
    const allowSeed = isOmpSeedExecutionProfiles(settings.executionProfiles);
    settings.executionProfiles = validateExecutionProfiles(
      ctx,
      settings.executionProfiles ?? [],
      { allowSeed },
    );
    const beforeCoord = coordinationSignature(previous.executionProfiles ?? [], 'global');
    const afterCoord = coordinationSignature(settings.executionProfiles, 'global');
    ctx.transaction(() => {
      ctx.put('settings', 'global', settings);
      if (beforeCoord !== afterCoord) {
        for (const project of ctx.list('project')) {
          if (project.executionProfileMode === 'override') continue;
          invalidateProjectCoordinationThread(ctx, project);
        }
      }
    });
    ctx.event('settings', '运行配置已更新');
    return settings;
  }

  if (legacyChanged) {
    validateProfiles(ctx, settings.profiles, 'codex');
    if (settings.secondaryReviewProfiles?.codex)
      validateCodexProvider(ctx, settings.secondaryReviewProfiles.codex, 'secondaryReview.codex');
    // OMP profile provider IDs are resolved by OMP and are deliberately not required to exist in
    // the local Provider table. Validate the shape, but never ask Providers for credentials here.
    profileSetSchema.parse(settings.ompProfiles);
    for (const project of ctx.list('project'))
      validateEffectiveSecondaryReview(ctx, project, settings);
    settings.executionProfiles = migrateLegacyGlobalExecutionProfiles(settings);
    ctx.transaction(() => {
      ctx.put('settings', 'global', settings);
      invalidateInheritedThreads(ctx, previous, settings);
      for (const project of ctx.list('project')) {
        const previousLegacy = migrateLegacyProjectExecutionProfiles(project, previous);
        const mirroredLegacy =
          project.executionProfileMode === previousLegacy.executionProfileMode &&
          JSON.stringify(project.executionProfiles ?? []) ===
            JSON.stringify(previousLegacy.executionProfiles ?? []);
        if (mirroredLegacy) {
          syncProjectLegacyMirror(ctx, project, settings);
          ctx.put('project', project.id, project);
        }
      }
    });
    ctx.event('settings', '运行配置已更新');
    return settings;
  }

  ctx.transaction(() => {
    ctx.put('settings', 'global', settings);
  });
  ctx.event('settings', '运行配置已更新');
  return settings;
}

export function assertProviderUnused(ctx: StoreContext, providerId: string) {
  const references: string[] = [];
  for (const profile of ctx.settings().executionProfiles ?? []) {
    if (profile.agentKind === 'codex' && profile.providerId === providerId)
      references.push(`全局执行配置 / ${profile.name}`);
  }
  for (const project of ctx.list('project')) {
    if (project.executionProfileMode !== 'override') continue;
    for (const profile of project.executionProfiles ?? []) {
      if (profile.agentKind === 'codex' && profile.providerId === providerId)
        references.push(`Project ${project.name} (${project.id}) / ${profile.name}`);
    }
  }
  for (const run of ctx.activeRuns())
    if (run.agentKind === 'codex' && run.profileConfig?.providerId === providerId)
      references.push(`进行中的 Run ${run.id} / ${run.role}`);
  for (const task of ctx.list('task')) {
    if (task.stage === 'done' || task.stage === 'cancelled') continue;
    const ownerRun = task.ownerRunId ? ctx.get('run', task.ownerRunId) : undefined;
    if (
      ownerRun?.agentKind === 'codex' &&
      (ownerRun.profileConfig?.providerId ?? ownerRun.provider?.id) === providerId
    ) {
      references.push(`未完成工作 ${task.title} (${task.id}) / 负责人绑定`);
      continue;
    }
    if (
      !ownerRun &&
      task.devThreadId &&
      task.devThreadAgentKind === 'codex' &&
      (task.devThreadProviderId ?? task.devThreadProfile?.providerId) === providerId
    ) {
      references.push(`未完成工作 ${task.title} (${task.id}) / 负责人会话`);
    }
  }
  for (const collab of ctx.list('collaboration')) {
    if (collab.status === 'completed' || collab.status === 'cancelled') continue;
    const task = ctx.get('task', collab.taskId);
    if (!task || task.stage === 'done' || task.stage === 'cancelled') continue;
    const run = collab.runId ? ctx.get('run', collab.runId) : undefined;
    if (
      run?.threadId &&
      run.agentKind === 'codex' &&
      (run.profileConfig?.providerId ?? run.provider?.id) === providerId
    ) {
      references.push(`未完成协作 ${collab.id} / ${task.title}`);
    }
  }
  if (references.length) throw new Fault(`Provider 仍被引用：${references.join('；')}`, 409);
}

export function saveProjectProfiles(
  ctx: StoreContext,
  projectId: string,
  profiles: Settings['profiles'],
) {
  validateProfiles(ctx, profiles, 'codex');
  return ctx.transaction(() => {
    const project = ctx.project(projectId);
    const changed = profileNames.filter(
      (role) => JSON.stringify(profiles[role]) !== JSON.stringify(project.profiles[role]),
    );
    if (changed.length) project.profileVersion = (project.profileVersion ?? 0) + 1;
    if (changed.includes('pm')) {
      delete project.pmThreadId;
      delete project.pmThreadProviderId;
      delete project.pmThreadAgentKind;
      delete project.pmThreadProfileVersion;
      delete project.pmThreadProfile;
    }
    for (const task of ctx.list('task')) {
      if (task.projectId === projectId && changed.includes(task.profile)) {
        delete task.devThreadId;
        delete task.devThreadProviderId;
        delete task.devThreadAgentKind;
        delete task.devThreadProfileVersion;
        delete task.devThreadProfile;
        ctx.put('task', task.id, task);
      }
    }
    project.profiles = structuredClone(profiles);
    project.profileModes = {
      ...(project.profileModes ?? pinnedModes()),
      ...Object.fromEntries(changed.map((role) => [role, 'pinned'])),
    } as Record<ProfileName, ProfileMode>;
    syncProjectLegacyMirror(ctx, project);
    ctx.put('project', projectId, project);
    ctx.event('project', '项目模型分配已更新', { projectId });
    return project;
  });
}

export function saveProjectOmpProfiles(
  ctx: StoreContext,
  projectId: string,
  profiles: NonNullable<Settings['ompProfiles']>,
) {
  profileSetSchema.parse(profiles);
  return ctx.transaction(() => {
    const project = ctx.project(projectId);
    const changed = profileNames.filter(
      (role) => JSON.stringify(profiles[role]) !== JSON.stringify(project.ompProfiles?.[role]),
    );
    if (changed.length) project.profileVersion = (project.profileVersion ?? 0) + 1;
    if (changed.includes('pm')) {
      delete project.pmThreadId;
      delete project.pmThreadProviderId;
      delete project.pmThreadAgentKind;
      delete project.pmThreadProfileVersion;
      delete project.pmThreadProfile;
    }
    for (const task of ctx.list('task')) {
      if (task.projectId === projectId && changed.includes(task.profile)) {
        delete task.devThreadId;
        delete task.devThreadProviderId;
        delete task.devThreadAgentKind;
        delete task.devThreadProfileVersion;
        delete task.devThreadProfile;
        ctx.put('task', task.id, task);
      }
    }
    project.ompProfiles = structuredClone(profiles);
    project.profileModes = {
      ...(project.profileModes ?? pinnedModes()),
      ...Object.fromEntries(changed.map((role) => [role, 'pinned'])),
    } as Record<ProfileName, ProfileMode>;
    syncProjectLegacyMirror(ctx, project);
    ctx.put('project', projectId, project);
    ctx.event('project', '项目 OMP 模型分配已更新', { projectId });
    return project;
  });
}

export function applyProjectAgentSelection(
  ctx: StoreContext,
  projectId: string,
  selection: AgentSelection,
) {
  if (selection.mode === 'override' && !harnessDrivers.includes(selection.agent))
    throw new Fault('Agent 类型无效');
  return ctx.transaction(() => {
    const project = ctx.project(projectId);
    if (JSON.stringify(project.agentSelection) === JSON.stringify(selection)) return project;
    project.agentSelection = structuredClone(selection);
    project.profileVersion = (project.profileVersion ?? 0) + 1;
    delete project.pmThreadId;
    delete project.pmThreadProviderId;
    delete project.pmThreadAgentKind;
    delete project.pmThreadProfileVersion;
    delete project.pmThreadProfile;
    for (const task of ctx.list('task')) {
      if (task.projectId !== projectId) continue;
      delete task.devThreadId;
      delete task.devThreadProviderId;
      delete task.devThreadAgentKind;
      delete task.devThreadProfileVersion;
      delete task.devThreadProfile;
      ctx.put('task', task.id, task);
    }
    syncProjectLegacyMirror(ctx, project);
    ctx.put('project', projectId, project);
    ctx.event('project', '项目 Agent 分配已更新', { projectId });
    return project;
  });
}

export function saveProjectProfileModes(
  ctx: StoreContext,
  projectId: string,
  modes: Record<ProfileName, ProfileMode>,
) {
  for (const role of profileNames)
    if (!['inherit', 'pinned'].includes(modes[role])) throw new Fault('Profile 模式无效');
  return ctx.transaction(() => {
    const project = ctx.project(projectId);
    const old = project.profileModes ?? pinnedModes();
    const changed = profileNames.filter((role) => old[role] !== modes[role]);
    if (changed.length) project.profileVersion = (project.profileVersion ?? 0) + 1;
    if (changed.includes('pm')) {
      delete project.pmThreadId;
      delete project.pmThreadProviderId;
      delete project.pmThreadAgentKind;
      delete project.pmThreadProfileVersion;
      delete project.pmThreadProfile;
    }
    if (changed.some((role) => ['backend', 'frontend', 'fullstack', 'complex'].includes(role)))
      for (const task of ctx.list('task')) {
        if (task.projectId !== projectId || !changed.includes(task.profile)) continue;
        delete task.devThreadId;
        delete task.devThreadProviderId;
        delete task.devThreadAgentKind;
        delete task.devThreadProfileVersion;
        delete task.devThreadProfile;
        ctx.put('task', task.id, task);
      }
    project.profileModes = structuredClone(modes);
    syncProjectLegacyMirror(ctx, project);
    ctx.put('project', projectId, project);
    return project;
  });
}

export type ProjectRuntimePatch = Partial<
  Pick<
    Project,
    | 'executionProfileMode'
    | 'executionProfiles'
    | 'agentSelection'
    | 'profileModes'
    | 'profiles'
    | 'ompProfiles'
    | 'secondaryReviewProfiles'
    | 'recoveryPolicy'
  >
> & { secondaryReviewProfile?: Profile | null };

export function saveProjectRuntimeConfig(
  ctx: StoreContext,
  projectId: string,
  patch: ProjectRuntimePatch,
) {
  const hasExecutionProfilePatch =
    patch.executionProfileMode !== undefined || patch.executionProfiles !== undefined;
  if (hasExecutionProfilePatch) {
    return ctx.transaction(() => {
      const mode = patch.executionProfileMode ?? 'override';
      const updated = saveProjectExecutionProfiles(ctx, projectId, mode, patch.executionProfiles);
      if (patch.recoveryPolicy !== undefined) {
        updated.recoveryPolicy = patch.recoveryPolicy;
        ctx.put('project', projectId, updated);
      }
      return ctx.project(projectId);
    });
  }

  const hasLegacyPatch =
    patch.profiles !== undefined ||
    patch.ompProfiles !== undefined ||
    patch.agentSelection !== undefined ||
    patch.profileModes !== undefined ||
    patch.secondaryReviewProfile !== undefined ||
    patch.secondaryReviewProfiles !== undefined;

  if (!hasLegacyPatch) {
    return ctx.transaction(() => {
      const current = ctx.project(projectId);
      if (patch.recoveryPolicy !== undefined) current.recoveryPolicy = patch.recoveryPolicy;
      ctx.put('project', projectId, current);
      return current;
    });
  }

  const previous = ctx.project(projectId);
  const project = {
    ...previous,
    ...patch,
    secondaryReviewProfile:
      patch.secondaryReviewProfile === null
        ? undefined
        : (patch.secondaryReviewProfile ?? previous.secondaryReviewProfile),
  };
  validateEffectiveSecondaryReview(ctx, project);
  if (patch.secondaryReviewProfiles?.codex)
    validateCodexProvider(ctx, patch.secondaryReviewProfiles.codex, 'secondaryReview.codex');
  return ctx.transaction(() => {
    if (patch.profiles) saveProjectProfiles(ctx, projectId, patch.profiles);
    if (patch.ompProfiles) saveProjectOmpProfiles(ctx, projectId, patch.ompProfiles);
    if (patch.agentSelection) applyProjectAgentSelection(ctx, projectId, patch.agentSelection);
    if (patch.profileModes) saveProjectProfileModes(ctx, projectId, patch.profileModes);
    const current = ctx.project(projectId);
    if (patch.secondaryReviewProfile === null) delete current.secondaryReviewProfile;
    else if (patch.secondaryReviewProfile !== undefined)
      current.secondaryReviewProfile = structuredClone(patch.secondaryReviewProfile);
    if (patch.secondaryReviewProfiles !== undefined)
      current.secondaryReviewProfiles = structuredClone(patch.secondaryReviewProfiles);
    if (patch.recoveryPolicy !== undefined) current.recoveryPolicy = patch.recoveryPolicy;
    syncProjectLegacyMirror(ctx, current);
    ctx.put('project', projectId, current);
    return current;
  });
}

export function resolveExecutionProfile(
  ctx: StoreContext,
  projectId: string,
  request: ExecutionSelectionRequest,
): ExecutionSelectionResult {
  const project = ctx.project(projectId);
  const settings = ctx.settings();
  const { scope, profiles } = effectiveExecutionProfiles(project, settings);
  return selectExecutionProfile(profiles, scope, request);
}

export function resolveExecutionProfileOrThrow(
  ctx: StoreContext,
  projectId: string,
  request: ExecutionSelectionRequest,
): {
  agentKind: AgentKind;
  harnessId?: string;
  profile: Profile;
  executionProfile: ExecutionSelection;
  profileRecord: ExecutionProfile;
} {
  const result = resolveExecutionProfile(ctx, projectId, request);
  if (!result.ok) {
    throw new Fault(result.reason, 409, {
      code: result.code,
      params: result.params,
      detail: result.reason,
    });
  }
  const harnessId = result.harnessId ?? defaultHarnessIdForDriver(result.agentKind);
  return {
    agentKind: result.agentKind,
    ...(harnessId ? { harnessId } : {}),
    profile: result.profile,
    executionProfile: {
      ...result.selection,
      ...(harnessId ? { harnessId } : {}),
    },
    profileRecord: result.profileRecord,
  };
}

export function resolveRunProfile(
  ctx: StoreContext,
  projectId: string,
  profile: ProfileName,
  options: Pick<
    RunOptions,
    | 'responsibility'
    | 'requestedCapability'
    | 'fallbackCapabilities'
    | 'preferredProfileId'
    | 'excludeModels'
    | 'requireConfigured'
    | 'secondaryReview'
    | 'secondaryProfile'
    | 'secondaryReviewProfile'
  > = {},
): {
  agentKind: AgentKind;
  harnessId?: string;
  profile: Profile;
  executionProfile: ExecutionSelection;
} {
  const explicitSecondary = options.secondaryProfile ?? options.secondaryReviewProfile;
  if (options.secondaryReview && explicitSecondary) {
    const project = ctx.project(projectId);
    const settings = ctx.settings();
    const agentKind = effectiveAgent(ctx, project, settings);
    const harnessId = defaultHarnessIdForDriver(agentKind);
    return {
      agentKind,
      ...(harnessId ? { harnessId } : {}),
      profile: structuredClone(explicitSecondary),
      executionProfile: {
        profileName: explicitSecondary.model,
        ...(harnessId ? { harnessId } : {}),
        responsibility: 'review',
        requestedCapability: 'review',
        matchedCapability: 'review',
        scope: project.executionProfileMode === 'override' ? 'project' : 'global',
        rationale: `按显式二次评审配置选中「${explicitSecondary.model}」`,
        code: 'explicit_secondary_review',
        capabilities: ['review'],
      },
    };
  }
  const responsibility =
    options.responsibility ??
    (profile === 'pm' ? 'coordination' : profile === 'review' ? 'review' : 'owner');
  const requestedCapability = options.requestedCapability ?? legacyProfileToCapability(profile);
  const resolved = resolveExecutionProfileOrThrow(ctx, projectId, {
    responsibility,
    requestedCapability,
    fallbackCapabilities: options.fallbackCapabilities,
    preferredProfileId: options.preferredProfileId,
    secondaryReview: options.secondaryReview,
    excludeModels: options.excludeModels,
    requireConfigured: options.requireConfigured,
  });
  return {
    agentKind: resolved.agentKind,
    ...(resolved.harnessId ? { harnessId: resolved.harnessId } : {}),
    profile: resolved.profile,
    executionProfile: resolved.executionProfile,
  };
}

export function resolveEffectiveProfile(
  ctx: StoreContext,
  projectId: string,
  profile: ProfileName,
  options: Pick<
    RunOptions,
    | 'responsibility'
    | 'requestedCapability'
    | 'fallbackCapabilities'
    | 'preferredProfileId'
    | 'excludeModels'
    | 'requireConfigured'
    | 'secondaryReview'
    | 'secondaryProfile'
    | 'secondaryReviewProfile'
  > = {},
): { agentKind: AgentKind; profile: Profile } {
  const resolved = resolveRunProfile(ctx, projectId, profile, options);
  return { agentKind: resolved.agentKind, profile: resolved.profile };
}
