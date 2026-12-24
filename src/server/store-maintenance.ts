import {
  maintenanceCandidateKey,
  type MaintenanceAuthorization,
  type MaintenanceCandidate,
  type MaintenanceObservation,
  type MaintenanceRule,
} from '../shared/maintenance.ts';
import { hasImportedIssue } from '../shared/task-history.ts';
import type { Task } from '../shared/types.ts';
import { checkAutoSandboxPolicy } from './sandbox.ts';
import { Fault, type StoreContext } from './store-core.ts';

export type MaintenanceAuthorityPhase = 'assess' | 'create' | 'continue' | 'external_write';

export type MaintenanceAuthorityCheck =
  | { ok: true; rule: MaintenanceRule }
  | { ok: false; code: string; reason: string; staleRule?: boolean };

/** Optional kind-specific freshness seam reserved for default-branch CI (#109). */
export type MaintenanceFreshnessValidator = (
  ctx: StoreContext,
  auth: MaintenanceAuthorization,
  phase: MaintenanceAuthorityPhase,
  options?: { taskId?: string; sourceMessageId?: string },
) => MaintenanceAuthorityCheck | undefined;

export function latestMaintenanceRule(
  ctx: StoreContext,
  repoId: string,
  ruleId: string,
): MaintenanceRule | undefined {
  let latest: MaintenanceRule | undefined;
  for (const rule of ctx.list('maintenanceRule')) {
    if (rule.repoId === repoId && rule.ruleId === ruleId && (latest?.version ?? 0) < rule.version)
      latest = rule;
  }
  return latest;
}

export function isHostOwnedIssue(
  ctx: Pick<StoreContext, 'list'>,
  repoId: string,
  identity: { number?: number; databaseId?: number; nodeId?: string; url?: string },
): boolean {
  const ownedByTask = ctx.list('task').some(
    (task) =>
      task.repoId === repoId &&
      !hasImportedIssue(task) &&
      ((identity.number !== undefined && task.issue === identity.number) ||
        (identity.databaseId !== undefined && task.issueDatabaseId === identity.databaseId) ||
        (identity.nodeId !== undefined && task.issueNodeId === identity.nodeId)),
  );
  if (ownedByTask) return true;
  return ctx.list('operation').some((operation) => {
    if (
      operation.kind !== 'create-issue' ||
      !operation.result ||
      typeof operation.result !== 'object'
    )
      return false;
    const result = operation.result as Record<string, unknown>;
    return (
      (identity.nodeId !== undefined && result.node_id === identity.nodeId) ||
      (identity.url !== undefined && result.html_url === identity.url)
    );
  });
}

const FAILING_CI_CONCLUSIONS = new Set([
  'failure',
  'timed_out',
  'action_required',
  'startup_failure',
]);
const PASSING_CI_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);

export function isHostMergedCommit(
  ctx: Pick<StoreContext, 'list'>,
  repoId: string,
  headSha: string,
  excludeTaskId?: string,
): boolean {
  const tasks = ctx.list('task');
  const fromTask = tasks.some(
    (task) =>
      task.repoId === repoId &&
      task.id !== excludeTaskId &&
      (task.head === headSha ||
        task.deliveryRevision?.commit === headSha ||
        task.deliveryRevision?.head === headSha ||
        task.remoteMerge?.mergeCommit === headSha),
  );
  if (fromTask) return true;
  return ctx.list('operation').some((operation) => {
    if (
      operation.kind !== 'merge-pr' ||
      !operation.result ||
      typeof operation.result !== 'object'
    )
      return false;
    const mergeTaskId = operation.id.startsWith('merge:') ? operation.id.split(':')[1] : undefined;
    if (excludeTaskId && mergeTaskId === excludeTaskId) return false;
    const mergeTask = mergeTaskId ? tasks.find((task) => task.id === mergeTaskId) : undefined;
    if (mergeTask && mergeTask.repoId !== repoId) return false;
    const result = operation.result as Record<string, unknown>;
    return result.merge_commit_sha === headSha;
  });
}

export function hasActiveExplicitIntake(
  ctx: StoreContext,
  repoId: string,
  issueNumber: number,
): boolean {
  const inputIds = new Set(
    ctx
      .list('sourceInput')
      .filter((input) => input.repoId === repoId && input.number === issueNumber)
      .map((input) => input.id),
  );
  if (!inputIds.size) return false;
  return ctx
    .list('inputAssessment')
    .some(
      (assessment) =>
        inputIds.has(assessment.inputId) &&
        (assessment.admission !== undefined || assessment.disposition.status === 'queued'),
    );
}

export function observationCandidateKey(
  ctx: Pick<StoreContext, 'get'>,
  observation: MaintenanceObservation,
): string {
  if (observation.candidateKey) return observation.candidateKey;
  const candidate = ctx.get('maintenanceCandidate', observation.candidateId);
  return candidate ? maintenanceCandidateKey(candidate) : observation.candidateId;
}

export function validateMaintenanceSourceBinding(
  ctx: StoreContext,
  auth: MaintenanceAuthorization,
  projectId: string,
  repoId?: string,
): {
  candidate: MaintenanceCandidate;
  observation: MaintenanceObservation;
  rule: MaintenanceRule;
} {
  const repo = ctx.get('repo', auth.repoId);
  const candidate = ctx.get('maintenanceCandidate', auth.candidateId);
  const observation = ctx.get('maintenanceObservation', auth.observationId);
  const rule = ctx.get('maintenanceRule', auth.authorizationVersionId);
  if (
    !repo ||
    repo.projectId !== projectId ||
    auth.projectId !== projectId ||
    (repoId !== undefined && auth.repoId !== repoId) ||
    !candidate ||
    !observation ||
    !rule ||
    candidate.repoId !== auth.repoId ||
    candidate.projectId !== projectId ||
    candidate.kind !== auth.kind ||
    candidate.revision !== auth.candidateRevision ||
    maintenanceCandidateKey(candidate) !== auth.candidateKey ||
    observation.repoId !== auth.repoId ||
    observation.projectId !== projectId ||
    observation.candidateId !== candidate.id ||
    observation.ruleId !== auth.ruleId ||
    observation.authorizationVersionId !== auth.authorizationVersionId ||
    observation.policyVersion !== auth.policyVersion ||
    rule.repoId !== auth.repoId ||
    rule.projectId !== projectId ||
    rule.ruleId !== auth.ruleId ||
    rule.version !== auth.policyVersion ||
    rule.mode !== 'auto' ||
    rule.kind !== auth.kind ||
    rule.selector !== auth.selector ||
    rule.scope !== auth.scope ||
    rule.minimumAgeMinutes !== auth.minimumAgeMinutes
  )
    throw new Fault('维护规则授权证据不完整或绑定不一致', 403);
  if (auth.kind === 'issue') {
    const issue = auth.issue;
    const databaseId = candidate.databaseId ?? Number(candidate.nativeId);
    if (
      !issue ||
      auth.actor.kind !== 'user' ||
      candidate.issue !== issue.number ||
      candidate.url !== issue.url ||
      candidate.nodeId !== issue.nodeId ||
      databaseId !== issue.databaseId ||
      candidate.selfGenerated
    )
      throw new Fault('维护候选 Issue 身份或发起者证据不一致', 403);
  }
  if (auth.kind === 'ci') {
    const ci = auth.ci;
    const runId = Number(candidate.nativeId);
    if (
      !ci ||
      !Number.isInteger(ci.workflowId) ||
      !Number.isInteger(ci.runId) ||
      ci.runId !== runId ||
      candidate.workflowId !== ci.workflowId ||
      candidate.title !== ci.workflowName ||
      candidate.branch !== ci.branch ||
      candidate.head !== ci.headSha ||
      (candidate.runAttempt ?? 1) !== ci.runAttempt ||
      (candidate.conclusion ?? 'failure') !== ci.conclusion ||
      candidate.url !== ci.url ||
      candidate.pullRequests.length > 0 ||
      candidate.selfGenerated
    )
      throw new Fault('维护候选 CI 身份或来源证据不一致', 403);
  }
  return { candidate, observation, rule };
}

/**
 * Whether an unfinished CI maintenance Task still actively owns `(repoId, workflowId, branch)`
 * for cross-commit deduplication. Exact-commit dedup (`candidateKey === candidateKey`) stays
 * unconditional; cross-commit dedup ignores Tasks already host-held by invalid/stale maintenance
 * authority while keeping user pauses (`pausedByUser: true`) and active repairs intact.
 */
export function isActiveWorkflowCiTask(
  ctx: StoreContext,
  task: Task,
  workflowId: number,
  branch: string,
): boolean {
  if (
    ['done', 'cancelled'].includes(task.stage) ||
    task.maintenanceOrigin?.kind !== 'ci' ||
    task.maintenanceOrigin.ci?.workflowId !== workflowId ||
    task.maintenanceOrigin.ci?.branch !== branch
  )
    return false;
  if (task.control === 'paused' && !task.pausedByUser) {
    const code = task.blockedDescriptor?.code;
    if (code?.startsWith('maintenance_') && code !== 'maintenance_admission_paused') return false;
    const check = revalidateMaintenanceAuthority(ctx, task.maintenanceOrigin, 'continue', {
      taskId: task.id,
    });
    if (!check.ok && check.code !== 'maintenance_admission_paused') return false;
  }
  return true;
}

/** Default kind-specific freshness check: no-op for Issue; default-branch CI verifies HEAD & latest run. */
export function validateKindFreshness(
  ctx: StoreContext,
  auth: MaintenanceAuthorization,
  phase: MaintenanceAuthorityPhase,
  options: { taskId?: string; sourceMessageId?: string } = {},
): MaintenanceAuthorityCheck | undefined {
  if (auth.kind !== 'ci' || !auth.ci) return undefined;
  const ci = auth.ci;
  if (options.taskId) {
    const task = ctx.get('task', options.taskId);
    if (
      task &&
      (task.stage === 'done' ||
        task.prState === 'merged' ||
        !!task.remoteMerge ||
        !!task.deliveryRevision ||
        (task.head !== undefined &&
          ctx.get('operation', `merge:${task.id}:${task.head}`)?.status === 'done'))
    ) {
      // Once the repair PR has merged, post-merge tracking-issue closure & result replies are
      // still governed by rule/pause checks above, not pre-merge default-branch freshness.
      return undefined;
    }
  }
  const candidate = ctx.get('maintenanceCandidate', auth.candidateId);
  if (candidate?.defaultBranchHeadSha && candidate.defaultBranchHeadSha !== ci.headSha)
    return {
      ok: false,
      code: 'maintenance_ci_head_moved',
      reason: '默认分支已推进到新提交，停止过时的自动修复',
    };
  const health = ctx.get('maintenanceHealth', auth.repoId);
  const workflowState = health?.workflows?.[`${ci.workflowId}:${ci.branch}`];
  if (workflowState && workflowState.branch === ci.branch) {
    if (
      workflowState.latestStatus === 'completed' &&
      PASSING_CI_CONCLUSIONS.has(workflowState.latestConclusion ?? '')
    )
      return {
        ok: false,
        code: 'maintenance_ci_superseded',
        reason: '默认分支工作流已恢复通过，停止过时的自动修复',
      };
    const newerRun =
      workflowState.latestHeadSha !== ci.headSha ||
      (workflowState.latestRunId !== undefined && workflowState.latestRunId > ci.runId) ||
      (workflowState.latestRunId === ci.runId &&
        (workflowState.latestRunAttempt ?? 1) > ci.runAttempt);
    if (
      (phase === 'assess' || phase === 'create' || phase === 'external_write') &&
      newerRun &&
      (workflowState.latestStatus !== 'completed' ||
        !FAILING_CI_CONCLUSIONS.has(workflowState.latestConclusion ?? ''))
    )
      return {
        ok: false,
        code: 'maintenance_ci_superseded',
        reason:
          phase === 'external_write'
            ? '默认分支工作流已有更新运行，暂停合并以核对最新 CI 状态'
            : '默认分支工作流已有更新运行，暂停旧 CI 评估',
      };
  }
  const tipSha = health?.defaultBranch === ci.branch ? health.defaultBranchHeadSha : undefined;
  if (tipSha && tipSha !== ci.headSha) {
    if (phase === 'assess' || phase === 'create')
      return {
        ok: false,
        code: 'maintenance_ci_head_moved',
        reason: '默认分支已推进到新提交，旧 CI 失败已过时',
      };
    const stillFailingAtTip =
      workflowState !== undefined &&
      workflowState.branch === ci.branch &&
      workflowState.latestHeadSha === tipSha &&
      workflowState.latestStatus === 'completed' &&
      FAILING_CI_CONCLUSIONS.has(workflowState.latestConclusion ?? '');
    if (!stillFailingAtTip)
      return {
        ok: false,
        code: 'maintenance_ci_head_moved',
        reason: '默认分支已推进到新提交，停止过时的自动修复',
      };
  }
  return undefined;
}

export function revalidateMaintenanceAuthority(
  ctx: StoreContext,
  auth: MaintenanceAuthorization,
  phase: MaintenanceAuthorityPhase,
  options: {
    taskId?: string;
    sourceMessageId?: string;
    validateKindFreshness?: MaintenanceFreshnessValidator;
  } = {},
): MaintenanceAuthorityCheck {
  const project = ctx.get('project', auth.projectId);
  if (!project) return { ok: false, code: 'maintenance_project_missing', reason: '项目不存在' };
  if (project.admissionPaused)
    return {
      ok: false,
      code: 'maintenance_admission_paused',
      reason: '团队已暂停接收工作',
    };
  const repo = ctx.get('repo', auth.repoId);
  if (!repo || repo.projectId !== auth.projectId)
    return { ok: false, code: 'maintenance_repo_missing', reason: '仓库不存在' };
  if (!repo.authorized)
    return {
      ok: false,
      code: 'maintenance_repo_unauthorized',
      reason: '仓库尚未授权外部写入',
    };
  const sandboxCheck = checkAutoSandboxPolicy(repo, true);
  if (!sandboxCheck.ok)
    return {
      ok: false,
      code: sandboxCheck.code,
      reason: sandboxCheck.reason,
    };
  let candidate: MaintenanceCandidate;
  let observation: MaintenanceObservation;
  try {
    ({ candidate, observation } = validateMaintenanceSourceBinding(ctx, auth, auth.projectId));
  } catch (error) {
    return {
      ok: false,
      code: 'maintenance_binding_invalid',
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  if (auth.kind === 'issue' && auth.issue && isHostOwnedIssue(ctx, auth.repoId, auth.issue))
    return {
      ok: false,
      code: 'maintenance_self_generated',
      reason: '宿主已创建的 Issue 不允许自动维护',
    };
  if (auth.kind === 'ci' && auth.ci && isHostMergedCommit(ctx, auth.repoId, auth.ci.headSha, options.taskId))
    return {
      ok: false,
      code: 'maintenance_self_generated',
      reason: '宿主合并提交触发的 CI 不允许自动循环修复',
    };
  const latest = latestMaintenanceRule(ctx, auth.repoId, auth.ruleId);
  if (!latest)
    return {
      ok: false,
      code: 'maintenance_rule_missing',
      reason: '维护规则不存在',
      staleRule: true,
    };
  if (latest.mode !== 'auto')
    return {
      ok: false,
      code: 'maintenance_rule_downgraded',
      reason: '维护规则已不再处于自动模式，停止沿旧授权继续',
      staleRule: true,
    };
  if (latest.kind !== auth.kind)
    return {
      ok: false,
      code: 'maintenance_rule_changed',
      reason: '维护规则候选类型已变化，停止沿旧授权继续',
      staleRule: true,
    };
  if (phase === 'assess' || phase === 'create') {
    if (latest.id !== auth.authorizationVersionId)
      return {
        ok: false,
        code: 'maintenance_rule_version_stale',
        reason: '维护规则已更新，旧版本判断不可授权新工作',
        staleRule: true,
      };
    if (!observation.wouldAccept)
      return {
        ok: false,
        code: 'maintenance_observation_ineligible',
        reason: '该候选未满足维护规则接纳条件',
      };
    const competingTask = ctx.list('task').find((task) => {
      if (task.repoId !== auth.repoId) return false;
      if (options.taskId && task.id === options.taskId) return false;
      if (options.sourceMessageId && task.sourceMessageId === options.sourceMessageId) return false;
      if (task.maintenanceOrigin?.candidateKey === auth.candidateKey) return true;
      if (auth.kind === 'issue' && auth.issue) {
        if (
          task.issue === auth.issue.number ||
          task.issueNodeId === auth.issue.nodeId ||
          task.issueDatabaseId === auth.issue.databaseId
        )
          return true;
      }
      if (
        auth.kind === 'ci' &&
        auth.ci &&
        isActiveWorkflowCiTask(ctx, task, auth.ci.workflowId, auth.ci.branch)
      )
        return true;
      return false;
    });
    if (competingTask)
      return {
        ok: false,
        code: 'maintenance_competing_work',
        reason: `该候选已存在关联工作（${competingTask.title}），不重复创建`,
      };
    if (auth.kind === 'issue' && auth.issue && hasActiveExplicitIntake(ctx, auth.repoId, auth.issue.number))
      return {
        ok: false,
        code: 'maintenance_explicit_intake_owns',
        reason: '该 Issue 已由显式接收入口接管',
      };
    const competingObservation = ctx.list('maintenanceObservation').find((item) => {
      if (
        item.id === auth.observationId ||
        item.repoId !== auth.repoId ||
        !['queued', 'assessing', 'accepted', 'awaiting_decision'].includes(item.execution)
      )
        return false;
      if (observationCandidateKey(ctx, item) === auth.candidateKey) return true;
      if (auth.kind === 'ci' && auth.ci) {
        const other = ctx.get('maintenanceCandidate', item.candidateId);
        if (
          other?.kind === 'ci' &&
          other.workflowId === auth.ci.workflowId &&
          other.branch === auth.ci.branch &&
          item.execution !== 'accepted'
        )
          return true;
      }
      return false;
    });
    if (competingObservation)
      return {
        ok: false,
        code: 'maintenance_competing_assessment',
        reason: '该候选已有进行中的维护评估',
      };
  } else {
    if (latest.selector !== auth.selector)
      return {
        ok: false,
        code: 'maintenance_rule_selector_changed',
        reason: '维护规则匹配条件已变化，停止沿旧授权继续',
        staleRule: true,
      };
    if (latest.minimumAgeMinutes > auth.sourceAgeMinutes)
      return {
        ok: false,
        code: 'maintenance_rule_age_narrowed',
        reason: '维护规则等待时长条件已收紧，停止沿旧授权继续',
        staleRule: true,
      };
    if (latest.scope !== auth.scope)
      return {
        ok: false,
        code: 'maintenance_rule_scope_changed',
        reason: '维护规则允许范围已变化，停止沿旧授权继续',
        staleRule: true,
      };
    if (!candidate.selectorValues.includes(latest.selector))
      return {
        ok: false,
        code: 'maintenance_rule_selector_changed',
        reason: '候选不再匹配当前维护规则条件，停止沿旧授权继续',
        staleRule: true,
      };
  }
  const freshness = (options.validateKindFreshness ?? validateKindFreshness)(
    ctx,
    auth,
    phase,
    options,
  );
  if (freshness) return freshness;
  return { ok: true, rule: latest };
}

export function assertMaintenanceAuthority(
  ctx: StoreContext,
  auth: MaintenanceAuthorization,
  phase: MaintenanceAuthorityPhase,
  options: {
    taskId?: string;
    sourceMessageId?: string;
    validateKindFreshness?: MaintenanceFreshnessValidator;
  } = {},
): MaintenanceRule {
  const result = revalidateMaintenanceAuthority(ctx, auth, phase, options);
  if (!result.ok)
    throw new Fault(result.reason, 409, {
      code: result.code,
      detail: result.reason,
    });
  return result.rule;
}
