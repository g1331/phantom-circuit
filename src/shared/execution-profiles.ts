import type {
  AgentKind,
  PriceCard,
  Profile,
  ProfileName,
  Project,
  Run,
  Settings,
  Task,
} from './types.ts';

export const executionCapabilities = [
  'coordination',
  'backend',
  'frontend',
  'fullstack',
  'complex',
  'research',
  'review',
] as const;

export type ExecutionCapability = (typeof executionCapabilities)[number];

export type ExecutionResponsibility = 'coordination' | 'owner' | 'collaborator' | 'review';
export type ExecutionProfileScope = 'global' | 'project';
export type ProjectExecutionProfileMode = 'inherit' | 'override';

export const UNCONFIGURED_MODEL = 'config-required';
export const OMP_SEED_PROFILE_ID = 'omp-seed-default';

const LEGACY_PROFILE_ORDER: readonly ProfileName[] = [
  'pm',
  'backend',
  'frontend',
  'fullstack',
  'complex',
  'review',
];

const LEGACY_ROLE_CAPABILITIES: Record<ProfileName, readonly ExecutionCapability[]> = {
  pm: ['coordination', 'research'],
  backend: ['backend', 'research'],
  frontend: ['frontend', 'research'],
  fullstack: ['fullstack', 'research'],
  complex: ['complex', 'research'],
  review: ['review'],
};

export const executionCapabilityLabelsZh: Record<ExecutionCapability, string> = {
  coordination: '协调与受理',
  backend: '后端实现',
  frontend: '前端实现',
  fullstack: '全栈实现',
  complex: '复杂架构',
  research: '调研核查',
  review: '独立评审',
};

export const executionResponsibilityLabelsZh: Record<ExecutionResponsibility, string> = {
  coordination: '协调',
  owner: '工作负责',
  collaborator: '临时协作',
  review: '独立评审',
};

export interface ExecutionProfile {
  id: string;
  name: string;
  agentKind: AgentKind;
  harnessId?: string;
  providerId: string;
  model: string;
  effort: string;
  customModel?: boolean;
  capabilities: ExecutionCapability[];
  price?: PriceCard;
}

export interface ExecutionProfileInput {
  id?: string;
  name: string;
  agentKind: AgentKind;
  harnessId?: string;
  providerId: string;
  model: string;
  effort: string;
  customModel?: boolean;
  capabilities: ExecutionCapability[];
  price?: PriceCard;
}

/** Immutable snapshot of how a Run, Task owner, Collaboration, or Review selected its profile. */
export interface ExecutionSelection {
  profileId?: string;
  profileName: string;
  harnessId?: string;
  responsibility: ExecutionResponsibility;
  requestedCapability: ExecutionCapability;
  matchedCapability?: ExecutionCapability;
  scope: ExecutionProfileScope | 'owner';
  rationale: string;
  code?: string;
  capabilities?: ExecutionCapability[];
  excludedModels?: string[];
}

export interface ExecutionSelectionRequest {
  responsibility: ExecutionResponsibility;
  requestedCapability: ExecutionCapability;
  fallbackCapabilities?: ExecutionCapability[];
  preferredProfileId?: string;
  secondaryReview?: boolean;
  excludeModels?: string[];
  requireConfigured?: boolean;
}

export type ExecutionSelectionResult =
  | {
      ok: true;
      profileRecord: ExecutionProfile;
      agentKind: AgentKind;
      harnessId?: string;
      profile: Profile;
      selection: ExecutionSelection;
    }
  | {
      ok: false;
      code: 'execution_profile_missing' | 'secondary_review_model_diversity';
      reason: string;
      params: Record<string, string | number | boolean | null>;
    };

export function isUnconfiguredProfile(
  profile: Pick<Profile, 'model' | 'providerId'> | undefined,
): boolean {
  if (!profile) return true;
  const model = profile.model?.trim() ?? '';
  const providerId = profile.providerId?.trim() ?? '';
  return !model || model === UNCONFIGURED_MODEL || !providerId || providerId === UNCONFIGURED_MODEL;
}

export function normalizeCapabilities(
  capabilities: readonly ExecutionCapability[],
): ExecutionCapability[] {
  const seen = new Set(capabilities);
  return executionCapabilities.filter((capability) => seen.has(capability));
}

export function defaultSeedExecutionProfiles(agentKind: AgentKind = 'omp'): ExecutionProfile[] {
  if (agentKind === 'omp') {
    return [
      {
        id: OMP_SEED_PROFILE_ID,
        name: 'Default',
        agentKind: 'omp',
        providerId: UNCONFIGURED_MODEL,
        model: UNCONFIGURED_MODEL,
        effort: UNCONFIGURED_MODEL,
        capabilities: [...executionCapabilities],
      },
    ];
  }
  return [];
}

export function isOmpSeedExecutionProfiles(profiles: readonly ExecutionProfile[] | undefined): boolean {
  return (
    Array.isArray(profiles) &&
    profiles.length === 1 &&
    profiles[0].id === OMP_SEED_PROFILE_ID &&
    profiles[0].agentKind === 'omp' &&
    isUnconfiguredProfile(profiles[0])
  );
}

export function executionProfileToRuntimeProfile(profile: ExecutionProfile): Profile {
  return {
    providerId: profile.providerId,
    model: profile.model,
    effort: profile.effort,
    ...(profile.customModel ? { customModel: true } : {}),
    ...(profile.price ? { price: structuredClone(profile.price) } : {}),
  };
}

export function effectiveExecutionProfiles(
  project: Project | undefined,
  settings: Settings,
): { scope: ExecutionProfileScope; profiles: ExecutionProfile[] } {
  if (project?.executionProfileMode === 'override' && Array.isArray(project.executionProfiles)) {
    return { scope: 'project', profiles: project.executionProfiles };
  }
  return { scope: 'global', profiles: settings.executionProfiles ?? [] };
}

export function capabilityForTask(task: Pick<Task, 'kind' | 'complexity'>): ExecutionCapability {
  return task.complexity === 'complex' ? 'complex' : task.kind;
}

export function ownerCapabilitiesForTask(
  task: Pick<Task, 'kind' | 'complexity'>,
): ExecutionCapability[] {
  const order: ExecutionCapability[] = [];
  if (task.complexity === 'complex') order.push('complex');
  if (!order.includes(task.kind)) order.push(task.kind);
  if (!order.includes('fullstack')) order.push('fullstack');
  return order;
}

export function legacyProfileToCapability(profile: ProfileName): ExecutionCapability {
  if (profile === 'pm') return 'coordination';
  return profile;
}

export function capabilityToLegacyProfile(capability: ExecutionCapability): ProfileName {
  if (capability === 'coordination') return 'pm';
  if (capability === 'research') return 'fullstack';
  return capability;
}

export function capabilityToDelegationLegacyProfile(
  capability: ExecutionCapability,
): Exclude<ProfileName, 'pm' | 'review'> {
  if (
    capability === 'backend' ||
    capability === 'frontend' ||
    capability === 'fullstack' ||
    capability === 'complex'
  ) {
    return capability;
  }
  return 'fullstack';
}

export function inferDelegationCapabilities(
  mode: 'read' | 'write',
  task: Pick<Task, 'kind' | 'complexity'>,
  requested?: ExecutionCapability,
): { requestedCapability: ExecutionCapability; fallbackCapabilities: ExecutionCapability[] } {
  if (requested) {
    const fallbacks = defaultCapabilityFallbacks('collaborator', requested);
    return { requestedCapability: requested, fallbackCapabilities: fallbacks };
  }
  if (mode === 'read') {
    const fallbacks = normalizeOrder(['research', capabilityForTask(task), task.kind, 'fullstack']);
    return { requestedCapability: 'research', fallbackCapabilities: fallbacks };
  }
  const primary = capabilityForTask(task);
  const fallbacks = normalizeOrder([primary, task.kind, 'fullstack']);
  return { requestedCapability: primary, fallbackCapabilities: fallbacks };
}

function normalizeOrder(list: readonly ExecutionCapability[]): ExecutionCapability[] {
  const result: ExecutionCapability[] = [];
  for (const capability of list) {
    if (!result.includes(capability)) result.push(capability);
  }
  return result;
}

function defaultCapabilityFallbacks(
  responsibility: ExecutionResponsibility,
  requested: ExecutionCapability,
): ExecutionCapability[] {
  if (responsibility === 'coordination') return ['coordination'];
  if (responsibility === 'review') return ['review'];
  if (requested === 'backend' || requested === 'frontend' || requested === 'complex') {
    return [requested, 'fullstack'];
  }
  return [requested];
}

export function selectExecutionProfile(
  profiles: readonly ExecutionProfile[],
  scope: ExecutionProfileScope,
  request: ExecutionSelectionRequest,
): ExecutionSelectionResult {
  const excluded = new Set((request.excludeModels ?? []).map((model) => model.trim()).filter(Boolean));
  const requireConfigured = request.requireConfigured === true || excluded.size > 0;
  const configured = profiles.filter((profile) => !isUnconfiguredProfile(profile));
  const unconfigured = requireConfigured
    ? []
    : profiles.filter((profile) => isUnconfiguredProfile(profile));
  const candidates = [...configured, ...unconfigured];
  const respLabel = executionResponsibilityLabelsZh[request.responsibility];
  const reqLabel = executionCapabilityLabelsZh[request.requestedCapability];
  const scopeLabel = scope === 'project' ? '项目覆盖配置' : '全局执行配置';

  if (request.preferredProfileId) {
    const picked = candidates.find((profile) => profile.id === request.preferredProfileId);
    if (!picked) {
      return {
        ok: false,
        code: 'execution_profile_missing',
        reason: `指定的执行配置「${request.preferredProfileId}」不存在或尚未完成模型配置，请先在执行配置中检查后重试。`,
        params: {
          responsibility: request.responsibility,
          capability: request.requestedCapability,
          capabilityLabel: reqLabel,
          profileId: request.preferredProfileId,
          scope,
        },
      };
    }
    if (excluded.has(picked.model)) {
      const excludedModels = [...excluded].join(' / ');
      return {
        ok: false,
        code: 'secondary_review_model_diversity',
        reason: `指定执行配置「${picked.name}」的模型（${picked.model}）与本修订已用模型（${excludedModels}）相同，无法满足独立二次评审的异模型要求。`,
        params: { excludedModels, scope },
      };
    }
    const matched = picked.capabilities.includes(request.requestedCapability)
      ? request.requestedCapability
      : picked.capabilities[0];
    return {
      ok: true,
      profileRecord: structuredClone(picked),
      agentKind: picked.agentKind,
      ...(picked.harnessId ? { harnessId: picked.harnessId } : {}),
      profile: executionProfileToRuntimeProfile(picked),
      selection: {
        profileId: picked.id,
        profileName: picked.name,
        ...(picked.harnessId ? { harnessId: picked.harnessId } : {}),
        responsibility: request.responsibility,
        requestedCapability: request.requestedCapability,
        matchedCapability: matched,
        scope,
        rationale: `按${respLabel}指定配置选中「${picked.name}」（${scopeLabel}）`,
        code: 'preferred_profile',
        capabilities: [...picked.capabilities],
      },
    };
  }

  const searchOrder = normalizeOrder(
    request.fallbackCapabilities?.length
      ? [request.requestedCapability, ...request.fallbackCapabilities]
      : defaultCapabilityFallbacks(request.responsibility, request.requestedCapability),
  );

  let sawCapabilityMatch = false;
  for (const capability of searchOrder) {
    const matches = candidates.filter((profile) => profile.capabilities.includes(capability));
    if (!matches.length) continue;
    sawCapabilityMatch = true;

    if (excluded.size > 0) {
      const diverse = matches.filter((profile) => !excluded.has(profile.model));
      if (!diverse.length) continue;
      const picked = diverse[0];
      const capLabel = executionCapabilityLabelsZh[capability];
      const excludedModels = [...excluded].join(' / ');
      return {
        ok: true,
        profileRecord: structuredClone(picked),
        agentKind: picked.agentKind,
        ...(picked.harnessId ? { harnessId: picked.harnessId } : {}),
        profile: executionProfileToRuntimeProfile(picked),
        selection: {
          profileId: picked.id,
          profileName: picked.name,
          ...(picked.harnessId ? { harnessId: picked.harnessId } : {}),
          responsibility: request.responsibility,
          requestedCapability: request.requestedCapability,
          matchedCapability: capability,
          scope,
          rationale: `按二次评审异模型要求（排除 ${excludedModels}）匹配能力「${capLabel}」并选中「${picked.name}」`,
          code: 'secondary_review_diverse',
          capabilities: [...picked.capabilities],
          excludedModels: [...excluded],
        },
      };
    }

    const configuredMatches = matches.filter((profile) => !isUnconfiguredProfile(profile));
    const pool = configuredMatches.length ? configuredMatches : matches;
    const picked = request.secondaryReview ? pool[pool.length - 1] : pool[0];
    const capLabel = executionCapabilityLabelsZh[capability];
    const isExact = capability === request.requestedCapability;
    return {
      ok: true,
      profileRecord: structuredClone(picked),
      agentKind: picked.agentKind,
      ...(picked.harnessId ? { harnessId: picked.harnessId } : {}),
      profile: executionProfileToRuntimeProfile(picked),
      selection: {
        profileId: picked.id,
        profileName: picked.name,
        ...(picked.harnessId ? { harnessId: picked.harnessId } : {}),
        responsibility: request.responsibility,
        requestedCapability: request.requestedCapability,
        matchedCapability: capability,
        scope,
        rationale: isExact
          ? `按${respLabel}目标匹配能力「${capLabel}」并选中「${picked.name}」`
          : `按${respLabel}目标（请求「${reqLabel}」）回退匹配能力「${capLabel}」并选中「${picked.name}」`,
        code: isExact ? 'capability_match' : 'capability_fallback',
        capabilities: [...picked.capabilities],
      },
    };
  }

  if (excluded.size > 0 && sawCapabilityMatch) {
    const excludedModels = [...excluded].join(' / ');
    return {
      ok: false,
      code: 'secondary_review_model_diversity',
      reason: `当前${scopeLabel}中没有与本修订已用模型（${excludedModels}）不同的可用评审执行配置；请补充具备「独立评审」能力且使用其他模型的执行配置后再继续。`,
      params: { excludedModels, scope },
    };
  }

  return {
    ok: false,
    code: 'execution_profile_missing',
    reason: `当前${scopeLabel}中缺少满足${respLabel}目标（能力「${reqLabel}」）的可用执行配置；请先新增或更新对应执行配置后再继续。`,
    params: {
      responsibility: request.responsibility,
      capability: request.requestedCapability,
      capabilityLabel: reqLabel,
      scope,
    },
  };
}

function profileSignature(agentKind: AgentKind, profile: Profile): string {
  return JSON.stringify([
    agentKind,
    profile.providerId,
    profile.model,
    profile.effort,
    Boolean(profile.customModel),
    profile.price ?? null,
  ]);
}

function slugPart(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24) || 'default'
  );
}

function uniqueId(base: string, used: Set<string>): string {
  let candidate = base;
  let index = 2;
  while (used.has(candidate)) {
    candidate = `${base}-${index}`;
    index += 1;
  }
  used.add(candidate);
  return candidate;
}

export interface LegacyRoleEntry {
  role: ProfileName;
  agentKind: AgentKind;
  profile: Profile;
}

export function buildExecutionProfilesFromLegacy(
  entries: readonly LegacyRoleEntry[],
  secondary?: { agentKind: AgentKind; profile: Profile },
  idPrefix = 'exec',
): ExecutionProfile[] {
  const allUnconfiguredOmp =
    entries.length > 0 &&
    entries.every((entry) => entry.agentKind === 'omp' && isUnconfiguredProfile(entry.profile));
  const hasRealSecondary = !!secondary && !isUnconfiguredProfile(secondary.profile);

  if (allUnconfiguredOmp && !hasRealSecondary) {
    if (idPrefix === 'global') return defaultSeedExecutionProfiles('omp');
    return [
      {
        id: `${idPrefix}-omp-default`,
        name: 'Default',
        agentKind: 'omp',
        providerId: UNCONFIGURED_MODEL,
        model: UNCONFIGURED_MODEL,
        effort: UNCONFIGURED_MODEL,
        capabilities: [...executionCapabilities],
      },
    ];
  }

  const bySignature = new Map<string, ExecutionProfile>();
  const ordered: ExecutionProfile[] = [];
  const usedIds = new Set<string>();
  const entryMap = new Map(entries.map((entry) => [entry.role, entry]));

  for (const role of LEGACY_PROFILE_ORDER) {
    const entry = entryMap.get(role);
    if (!entry) continue;
    const signature = profileSignature(entry.agentKind, entry.profile);
    const existing = bySignature.get(signature);
    const addedCapabilities = LEGACY_ROLE_CAPABILITIES[role];
    if (existing) {
      existing.capabilities = normalizeCapabilities([...existing.capabilities, ...addedCapabilities]);
      continue;
    }
    const baseId = `${idPrefix}-${slugPart(entry.agentKind)}-${slugPart(entry.profile.model)}-${slugPart(entry.profile.effort)}`;
    const record: ExecutionProfile = {
      id: uniqueId(baseId, usedIds),
      name: isUnconfiguredProfile(entry.profile) ? 'Default' : entry.profile.model,
      agentKind: entry.agentKind,
      providerId: entry.profile.providerId,
      model: entry.profile.model,
      effort: entry.profile.effort,
      ...(entry.profile.customModel ? { customModel: true } : {}),
      capabilities: normalizeCapabilities(addedCapabilities),
      ...(entry.profile.price ? { price: structuredClone(entry.profile.price) } : {}),
    };
    bySignature.set(signature, record);
    ordered.push(record);
  }

  if (hasRealSecondary && secondary) {
    const primaryReviewIndex = ordered.findIndex((item) => item.capabilities.includes('review'));
    const secondarySignature = profileSignature(secondary.agentKind, secondary.profile);
    const existingIndex = ordered.findIndex(
      (item) =>
        profileSignature(item.agentKind, executionProfileToRuntimeProfile(item)) ===
        secondarySignature,
    );
    if (existingIndex === -1 || (primaryReviewIndex !== -1 && existingIndex < primaryReviewIndex)) {
      const baseId = `${idPrefix}-${slugPart(secondary.agentKind)}-${slugPart(secondary.profile.model)}-${slugPart(secondary.profile.effort)}-review`;
      ordered.push({
        id: uniqueId(baseId, usedIds),
        name: `${secondary.profile.model} (review)`,
        agentKind: secondary.agentKind,
        providerId: secondary.profile.providerId,
        model: secondary.profile.model,
        effort: secondary.profile.effort,
        ...(secondary.profile.customModel ? { customModel: true } : {}),
        capabilities: ['review'],
        ...(secondary.profile.price ? { price: structuredClone(secondary.profile.price) } : {}),
      });
    } else if (existingIndex > primaryReviewIndex) {
      ordered[existingIndex].capabilities = normalizeCapabilities([
        ...ordered[existingIndex].capabilities,
        'review',
      ]);
    }
  }

  // Disambiguate friendly display names when multiple profiles share the same model name.
  const modelCounts = new Map<string, number>();
  for (const item of ordered) {
    modelCounts.set(item.name, (modelCounts.get(item.name) ?? 0) + 1);
  }
  for (const item of ordered) {
    if ((modelCounts.get(item.name) ?? 0) > 1 && !isUnconfiguredProfile(item)) {
      item.name = `${item.name} (${item.effort})`;
    }
  }
  return ordered;
}

export function revisionExcludedModels(
  runs: readonly Run[],
  task: Pick<Task, 'id' | 'head' | 'base' | 'reviews'>,
  head = task.head,
  base = task.base,
): string[] {
  const revisionKey = `${head ?? ''}:${base ?? ''}`;
  const models = new Set<string>();
  for (const run of runs) {
    if (run.taskId !== task.id) continue;
    if (`${run.revision?.head ?? ''}:${run.revision?.base ?? ''}` !== revisionKey) continue;
    if (run.ownerMessageId || run.secondaryReview) continue;
    if (run.role !== 'dev' && run.role !== 'review') continue;
    const model = run.model?.model ?? run.modelIdentity?.model ?? run.profileConfig?.model;
    if (model && model !== UNCONFIGURED_MODEL) models.add(model);
  }
  for (const review of task.reviews ?? []) {
    if (review.supersededByRunId || review.axis === 'secondary') continue;
    if (review.head !== head || review.base !== base) continue;
    const model = review.model?.model ?? review.modelIdentity?.model;
    if (model && model !== UNCONFIGURED_MODEL) models.add(model);
  }
  return [...models];
}

export function migrateLegacyGlobalExecutionProfiles(settings: Settings): ExecutionProfile[] {
  const agent: AgentKind = settings.defaultAgent ?? 'omp';
  const map = agent === 'omp' ? settings.ompProfiles : settings.profiles;
  if (!map) return defaultSeedExecutionProfiles(agent);
  const entries: LegacyRoleEntry[] = [];
  for (const role of LEGACY_PROFILE_ORDER) {
    const profile = map[role];
    if (profile) entries.push({ role, agentKind: agent, profile });
  }
  const secondary =
    settings.secondaryReviewProfiles?.[agent] ??
    (agent === 'codex' ? settings.secondaryReviewProfile : undefined);
  return buildExecutionProfilesFromLegacy(
    entries,
    secondary ? { agentKind: agent, profile: secondary } : undefined,
    'global',
  );
}

export function migrateLegacyProjectExecutionProfiles(
  project: Project,
  settings: Settings,
): {
  executionProfileMode: ProjectExecutionProfileMode;
  executionProfiles?: ExecutionProfile[];
} {
  const selection = project.agentSelection ?? { mode: 'override', agent: 'codex' as const };
  const effectiveAgent: AgentKind =
    selection.mode === 'override' ? selection.agent : (settings.defaultAgent ?? 'codex');
  const modes = project.profileModes;
  const allRolesInherited =
    !!modes && LEGACY_PROFILE_ORDER.every((role) => modes[role] === 'inherit');
  const projectAgentSecondary = project.secondaryReviewProfiles?.[effectiveAgent];
  const globalAgentSecondary = settings.secondaryReviewProfiles?.[effectiveAgent];
  const effectiveSecondary =
    projectAgentSecondary ??
    globalAgentSecondary ??
    (effectiveAgent === 'codex'
      ? (project.secondaryReviewProfile ?? settings.secondaryReviewProfile)
      : undefined);
  const globalSecondary =
    globalAgentSecondary ??
    (effectiveAgent === 'codex' ? settings.secondaryReviewProfile : undefined);
  const hasCustomSecondary =
    !!effectiveSecondary &&
    !isUnconfiguredProfile(effectiveSecondary) &&
    JSON.stringify(effectiveSecondary) !== JSON.stringify(globalSecondary);

  if (selection.mode === 'inherit' && allRolesInherited && !hasCustomSecondary) {
    return { executionProfileMode: 'inherit' };
  }

  const entries: LegacyRoleEntry[] = [];
  for (const role of LEGACY_PROFILE_ORDER) {
    const mode = modes?.[role] ?? 'pinned';
    const sourceMap =
      mode === 'inherit'
        ? effectiveAgent === 'omp'
          ? settings.ompProfiles
          : settings.profiles
        : effectiveAgent === 'omp'
          ? project.ompProfiles
          : project.profiles;
    const fallbackMap =
      effectiveAgent === 'omp' ? settings.ompProfiles : settings.profiles;
    const profile = sourceMap?.[role] ?? fallbackMap?.[role];
    if (profile) entries.push({ role, agentKind: effectiveAgent, profile });
  }
  return {
    executionProfileMode: 'override',
    executionProfiles: buildExecutionProfilesFromLegacy(
      entries,
      effectiveSecondary ? { agentKind: effectiveAgent, profile: effectiveSecondary } : undefined,
      `proj-${slugPart(project.id)}`,
    ),
  };
}
