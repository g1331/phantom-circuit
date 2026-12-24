import type {
  ControlPlaneAttentionItem,
  ControlPlaneChannel,
  ControlPlaneIngressItem,
  ControlPlaneQuery,
  ControlPlaneReceiptItem,
  ControlPlaneReplyItem,
  ControlPlaneReplyStatus,
  ControlPlaneSnapshot,
  ControlPlaneVerdict,
  TaskDelegationHint,
} from '../shared/control-plane.ts';
import type { FollowUp } from '../shared/collaboration.ts';
import type { InputAssessment, SourceInput, SourceReply } from '../shared/intake.ts';
import type {
  MaintenanceObservation,
  MaintenanceReply,
  MaintenanceRule,
} from '../shared/maintenance.ts';
import {
  externalDevelopmentHeld,
  incidentAttention,
  latestPerCommand,
  taskAttention,
  taskCompletionAt,
  taskDeliveryHead,
  taskDeliveryPR,
  taskDeliveryRevision,
} from '../shared/task-history.ts';
import type {
  Message,
  MessageDescriptor,
  Run,
  Task,
  TaskControlContext,
} from '../shared/types.ts';
import { Fault, now, redact, type Store } from './store.ts';
import type {
  MaintenanceAuthorityPhase,
  MaintenanceFreshnessValidator,
} from './store-maintenance.ts';

export type {
  ControlPlaneAttentionItem,
  ControlPlaneChannel,
  ControlPlaneIngressItem,
  ControlPlaneQuery,
  ControlPlaneReceiptItem,
  ControlPlaneReplyItem,
  ControlPlaneReplyStatus,
  ControlPlaneSnapshot,
  ControlPlaneVerdict,
  TaskDelegationHint,
} from '../shared/control-plane.ts';

export type WorkAuthorityFailureKind =
  | 'user_pause'
  | 'admission_pause'
  | 'repo_unauthorized'
  | 'maintenance_authority';

export type WorkAuthorityVerdict =
  | { ok: true }
  | {
      ok: false;
      code: string;
      reason: string;
      kind: WorkAuthorityFailureKind;
      staleRule?: boolean;
    };

export interface EvaluateWorkAuthorityOptions {
  /** Skip checking `task.pausedByUser` (for explicit user actions or post-delivery reply checks). */
  ignoreUserPause?: boolean;
  /** Skip checking `repo.authorized` when evaluating non-write local state. */
  ignoreRepoAuthorization?: boolean;
  /** Optional source message id override for maintenance authority checks. */
  sourceMessageId?: string;
  /** Optional freshness validator override for maintenance checks. */
  validateKindFreshness?: MaintenanceFreshnessValidator;
}

export interface EvaluateMessageAuthorityOptions {
  projectId?: string;
  repoId?: string;
  taskId?: string;
  validateKindFreshness?: MaintenanceFreshnessValidator;
}

export interface AuthorityHoldOps {
  readonly stopping?: boolean;
  pauseReason?: (error: unknown) => string;
  block?: (
    taskId: string,
    reason: string,
    context?: TaskControlContext,
    descriptor?: MessageDescriptor,
  ) => void;
}

export interface AuthorityHoldFailure {
  /** Error thrown by the phase (if any). */
  error?: unknown;
  /** Pre-evaluated authority failure verdict (if any). */
  verdict?: Extract<WorkAuthorityVerdict, { ok: false }>;
  /** Execution phase associated with this failure (default: 'continue'). */
  phase?: MaintenanceAuthorityPhase;
  /** True when the failure came from an explicit abort/pause signal (excluding WatchdogTrip). */
  aborted?: boolean;
  /** Associated Run, checked for `paused` / `interrupted` status and audit provenance. */
  run?: Run;
  /** Audit reason attached to host-initiated pause controls. */
  reason?: string;
  /**
   * When true (startup recovery), replaces a generic `run_interrupted` pause with the concrete
   * maintenance/authority hold descriptor while still preserving `pausedByUser: true` untouched.
   */
  replaceInterruptedHold?: boolean;
}

export type AuthorityHoldDisposition =
  | 'stopping'
  | 'terminal'
  | 'external_hold'
  | 'user_pause'
  | 'aborted'
  | 'admission_pause'
  | 'authority_held'
  | 'already_held';

export type AuthorityHoldOutcome =
  | {
      handled: true;
      disposition: AuthorityHoldDisposition;
      code?: string;
      reason?: string;
    }
  | {
      handled: false;
    };

const AUTHORITY_EXACT_CODES = new Set([
  'user_paused',
  'admission_paused',
  'repo_unauthorized',
  'repo_missing',
  'project_not_found',
  'sandbox_required_for_auto',
  'sandbox_unavailable',
]);

export function isAuthorityCode(code: string | undefined): boolean {
  return !!code && (code.startsWith('maintenance_') || AUTHORITY_EXACT_CODES.has(code));
}

export function isAuthorityFault(error: unknown): error is Fault {
  if (!(error instanceof Fault)) return false;
  return error.status === 403 || isAuthorityCode(error.descriptor?.code);
}

function isAdmissionPauseCode(code: string | undefined): boolean {
  return code === 'maintenance_admission_paused' || code === 'admission_paused';
}

function isExplicitUserRecovery(context?: TaskControlContext): boolean {
  return (
    context?.source === 'user' &&
    context.reason !== 'startup_recovery' &&
    context.reason !== 'team_resume'
  );
}

/**
 * Single audited control-plane authority evaluation for a Task across M1, M2, M3, and Web work.
 *
 * Precedence:
 * 1. Individual `pausedByUser` (unless explicitly ignored by a user-driven path)
 * 2. Project existence & team `admissionPaused` (for external / maintenance work)
 * 3. Repository existence & `repo.authorized`
 * 4. `maintenanceOrigin` rule/scope/freshness revalidation at the requested phase
 */
export function evaluateWorkAuthority(
  store: Store,
  task: Task,
  phase: MaintenanceAuthorityPhase,
  options: EvaluateWorkAuthorityOptions = {},
): WorkAuthorityVerdict {
  const current = store.get('task', task.id) ?? task;
  if (!options.ignoreUserPause && current.pausedByUser === true) {
    return {
      ok: false,
      kind: 'user_pause',
      code: 'user_paused',
      reason: '用户已暂停该任务',
    };
  }
  const project = store.get('project', current.projectId);
  if (!project) {
    return {
      ok: false,
      kind: 'maintenance_authority',
      code: current.maintenanceOrigin ? 'maintenance_project_missing' : 'project_not_found',
      reason: '项目不存在',
    };
  }
  if ((current.issueOrigin || current.maintenanceOrigin) && project.admissionPaused) {
    return {
      ok: false,
      kind: 'admission_pause',
      code: 'maintenance_admission_paused',
      reason: '团队已暂停接收工作',
    };
  }
  if (!options.ignoreRepoAuthorization) {
    const repo = store.get('repo', current.repoId);
    if (!repo || repo.projectId !== current.projectId) {
      return {
        ok: false,
        kind: 'repo_unauthorized',
        code: current.maintenanceOrigin ? 'maintenance_repo_missing' : 'repo_missing',
        reason: '仓库不存在',
      };
    }
    if (!repo.authorized) {
      return {
        ok: false,
        kind: 'repo_unauthorized',
        code: current.maintenanceOrigin ? 'maintenance_repo_unauthorized' : 'repo_unauthorized',
        reason: '仓库尚未授权外部写入',
      };
    }
  }
  if (current.maintenanceOrigin) {
    const check = store.revalidateMaintenanceAuthority(current.maintenanceOrigin, phase, {
      taskId: current.id,
      sourceMessageId: options.sourceMessageId ?? current.sourceMessageId,
      ...(options.validateKindFreshness
        ? { validateKindFreshness: options.validateKindFreshness }
        : {}),
    });
    if (!check.ok) {
      return {
        ok: false,
        kind: isAdmissionPauseCode(check.code)
          ? 'admission_pause'
          : check.code === 'maintenance_repo_unauthorized' ||
              check.code === 'maintenance_repo_missing'
            ? 'repo_unauthorized'
            : 'maintenance_authority',
        code: check.code,
        reason: check.reason,
        ...(check.staleRule ? { staleRule: true } : {}),
      };
    }
  }
  return { ok: true };
}

/**
 * Control-plane authority evaluation for an external/maintenance source Message prior to or during
 * coordinator (`pmTurn`) assessment. Preserves strict `sourceAuthority` verification.
 */
export function evaluateMessageAuthority(
  store: Store,
  message: Message,
  phase: MaintenanceAuthorityPhase,
  options: EvaluateMessageAuthorityOptions = {},
): WorkAuthorityVerdict {
  const projectId = options.projectId ?? message.projectId;
  if (message.origin) {
    store.sourceAuthority(message.id, projectId, options.repoId);
    if (store.project(projectId).admissionPaused) {
      return {
        ok: false,
        kind: 'admission_pause',
        code: 'maintenance_admission_paused',
        reason: '团队已暂停接收工作',
      };
    }
    return { ok: true };
  }
  if (message.maintenanceOrigin) {
    store.sourceAuthority(message.id, projectId, options.repoId);
    const check = store.revalidateMaintenanceAuthority(message.maintenanceOrigin, phase, {
      taskId: options.taskId,
      sourceMessageId: message.id,
      ...(options.validateKindFreshness
        ? { validateKindFreshness: options.validateKindFreshness }
        : {}),
    });
    if (!check.ok) {
      return {
        ok: false,
        kind: isAdmissionPauseCode(check.code)
          ? 'admission_pause'
          : check.code === 'maintenance_repo_unauthorized' ||
              check.code === 'maintenance_repo_missing'
            ? 'repo_unauthorized'
            : 'maintenance_authority',
        code: check.code,
        reason: check.reason,
        ...(check.staleRule ? { staleRule: true } : {}),
      };
    }
  }
  return { ok: true };
}

export function assertWorkAuthority(
  store: Store,
  task: Task,
  phase: MaintenanceAuthorityPhase,
  options: EvaluateWorkAuthorityOptions = {},
): void {
  const verdict = evaluateWorkAuthority(store, task, phase, options);
  if (!verdict.ok) {
    throw new Fault(verdict.reason, verdict.kind === 'repo_unauthorized' ? 403 : 409, {
      code: verdict.code,
      detail: verdict.reason,
    });
  }
}

export function assertMessageAuthority(
  store: Store,
  message: Message,
  phase: MaintenanceAuthorityPhase,
  options: EvaluateMessageAuthorityOptions = {},
): void {
  const verdict = evaluateMessageAuthority(store, message, phase, options);
  if (!verdict.ok) {
    throw new Fault(verdict.reason, verdict.kind === 'repo_unauthorized' ? 403 : 409, {
      code: verdict.code,
      detail: verdict.reason,
    });
  }
}

function normalizeHoldFailure(
  failure: AuthorityHoldFailure | Extract<WorkAuthorityVerdict, { ok: false }> | unknown,
): AuthorityHoldFailure {
  if (
    typeof failure === 'object' &&
    failure !== null &&
    !(failure instanceof Error) &&
    'ok' in failure &&
    (failure as { ok?: unknown }).ok === false &&
    'code' in failure &&
    'kind' in failure
  ) {
    return { verdict: failure as Extract<WorkAuthorityVerdict, { ok: false }> };
  }
  if (
    typeof failure === 'object' &&
    failure !== null &&
    !(failure instanceof Error) &&
    ('error' in failure ||
      'verdict' in failure ||
      'aborted' in failure ||
      'run' in failure ||
      'phase' in failure ||
      'reason' in failure ||
      'replaceInterruptedHold' in failure)
  ) {
    return failure as AuthorityHoldFailure;
  }
  return { error: failure };
}

/**
 * Single canonical handler for authority, pause, and abort errors across Dev, Review, Delivery,
 * Oncall, and Follow-up evaluation:
 * - Never creates spurious Incidents on user pause, admission pause, shutdown/abort, or
 *   already-held maintenance Tasks.
 * - Preserves `pausedByUser: true` unconditionally (never overwrites a user pause).
 * - Preserves structured `Fault.descriptor` (`maintenance_*`, etc.) when placing a host hold on
 *   an active non-user-paused Task.
 */
export function applyAuthorityHold(
  store: Store,
  hostOrOps: AuthorityHoldOps,
  task: Task,
  failure: AuthorityHoldFailure | Extract<WorkAuthorityVerdict, { ok: false }> | unknown,
): AuthorityHoldOutcome {
  const opts = normalizeHoldFailure(failure);
  const current = store.get('task', task.id) ?? task;
  const phase = opts.phase ?? 'continue';
  const latestRun = opts.run ? (store.get('run', opts.run.id) ?? opts.run) : undefined;
  const error = opts.error;

  if (hostOrOps.stopping) return { handled: true, disposition: 'stopping' };
  if (['done', 'cancelled'].includes(current.stage))
    return { handled: true, disposition: 'terminal' };
  if (externalDevelopmentHeld(current)) return { handled: true, disposition: 'external_hold' };
  if (current.pausedByUser === true) {
    return {
      handled: true,
      disposition: 'user_pause',
      code: 'user_paused',
      reason: '用户已暂停该任务',
    };
  }

  let authorityCode: string | undefined;
  let authorityReason: string | undefined;
  let authorityDescriptor: MessageDescriptor | undefined;
  let authorityKind: WorkAuthorityFailureKind | undefined;

  if (opts.verdict && !opts.verdict.ok) {
    authorityCode = opts.verdict.code;
    authorityReason = opts.verdict.reason;
    authorityKind = opts.verdict.kind;
    authorityDescriptor = { code: opts.verdict.code, detail: opts.verdict.reason };
  } else if (error instanceof Fault && isAuthorityCode(error.descriptor?.code)) {
    authorityCode = error.descriptor!.code;
    authorityReason = error.message;
    authorityKind = isAdmissionPauseCode(authorityCode)
      ? 'admission_pause'
      : authorityCode === 'user_paused'
        ? 'user_pause'
        : authorityCode === 'repo_unauthorized' ||
            authorityCode === 'repo_missing' ||
            authorityCode === 'maintenance_repo_unauthorized' ||
            authorityCode === 'maintenance_repo_missing'
          ? 'repo_unauthorized'
          : 'maintenance_authority';
    authorityDescriptor = structuredClone(error.descriptor!);
  } else if (current.maintenanceOrigin || current.issueOrigin) {
    const live = evaluateWorkAuthority(store, current, phase);
    if (!live.ok) {
      authorityCode = live.code;
      authorityReason = live.reason;
      authorityKind = live.kind;
      authorityDescriptor = { code: live.code, detail: live.reason };
    }
  }

  if (authorityCode && authorityKind) {
    if (authorityKind === 'user_pause') {
      return {
        handled: true,
        disposition: 'user_pause',
        code: authorityCode,
        reason: authorityReason,
      };
    }
    if (authorityKind === 'admission_pause' || isAdmissionPauseCode(authorityCode)) {
      // Never pause or strand the Task on team admission pause; it resumes when admission resumes.
      return {
        handled: true,
        disposition: 'admission_pause',
        code: authorityCode,
        reason: authorityReason,
      };
    }
    const detail =
      authorityReason ??
      (error !== undefined
        ? (hostOrOps.pauseReason?.(error) ?? redact(String(error)))
        : '维护授权已失效');
    const descriptor: MessageDescriptor = authorityDescriptor
      ? structuredClone(authorityDescriptor)
      : { code: authorityCode, detail };
    const isSandboxCode =
      authorityCode === 'sandbox_required_for_auto' || authorityCode === 'sandbox_unavailable';
    const shouldReplaceHold =
      current.control === 'active' ||
      (opts.replaceInterruptedHold === true &&
        current.blockedDescriptor?.code === 'run_interrupted') ||
      (isSandboxCode && current.blockedDescriptor?.code !== authorityCode);
    if (shouldReplaceHold) {
      const auditReason =
        (authorityKind === 'repo_unauthorized' || isSandboxCode) &&
        !authorityCode.startsWith('maintenance_')
          ? authorityCode
          : (opts.reason ??
            (authorityCode.startsWith('maintenance_')
              ? 'maintenance_authority_invalid'
              : authorityCode));
      const context: TaskControlContext = {
        source: 'host',
        reason: auditReason,
        ...(opts.run ? { runId: opts.run.id } : {}),
      };
      if (hostOrOps.block) {
        hostOrOps.block(current.id, detail, context, descriptor);
      } else {
        store.updateTaskControl(
          current.id,
          {
            control: 'paused',
            pausedByUser: false,
            blocked: redact(detail),
            blockedDescriptor: descriptor,
          },
          'pause',
          context,
        );
      }
      return {
        handled: true,
        disposition: 'authority_held',
        code: authorityCode,
        reason: detail,
      };
    }
    return {
      handled: true,
      disposition: 'already_held',
      code: authorityCode,
      reason: detail,
    };
  }

  if (opts.aborted || latestRun?.status === 'paused' || latestRun?.status === 'interrupted') {
    return { handled: true, disposition: 'aborted' };
  }

  return { handled: false };
}

/**
 * Single gate enforcing that `startup_recovery`, `team_resume`, and any non-user host recovery
 * NEVER lift `pausedByUser: true` and always respect `evaluateWorkAuthority(..., 'continue')`.
 */
export function canHostAutoRecoverTask(
  store: Store,
  task: Task,
  context?: TaskControlContext,
): boolean {
  const current = store.get('task', task.id) ?? task;
  if (['done', 'cancelled'].includes(current.stage)) return false;
  if (externalDevelopmentHeld(current)) return false;
  const allowUserPauseLift = isExplicitUserRecovery(context);
  if (current.pausedByUser === true && !allowUserPauseLift) return false;
  const verdict = evaluateWorkAuthority(store, current, 'continue', {
    ignoreUserPause: allowUserPauseLift,
  });
  return verdict.ok;
}

/**
 * Summarize whether a Task used host-tracked M2 collaborations vs harness-native execution,
 * without mutating or breaking any existing `Collaboration` records.
 */
export function summarizeTaskDelegation(store: Store, taskId: string): TaskDelegationHint {
  const collaborations = store.list('collaboration').filter((item) => item.taskId === taskId);
  if (!collaborations.length) {
    return {
      mode: 'harness_native',
      hostCollaborationCount: 0,
      completedCollaborationCount: 0,
    };
  }
  return {
    mode: 'host_collaborations',
    hostCollaborationCount: collaborations.length,
    completedCollaborationCount: collaborations.filter((item) => item.status === 'completed')
      .length,
  };
}

function channelForTask(task: Task): ControlPlaneChannel {
  if (task.issueOrigin) return 'github_issue_command';
  if (task.maintenanceOrigin?.kind === 'issue') return 'maintenance_issue';
  if (task.maintenanceOrigin?.kind === 'ci') return 'maintenance_ci';
  return 'web';
}

function aggregateReplyStatus(
  statuses: readonly ControlPlaneReplyStatus[],
): ControlPlaneReplyStatus | undefined {
  if (!statuses.length) return undefined;
  if (statuses.includes('uncertain')) return 'uncertain';
  if (statuses.includes('unavailable')) return 'unavailable';
  if (statuses.includes('queued')) return 'queued';
  return 'sent';
}

function mapSourceDispositionVerdict(
  disposition: InputAssessment['disposition'],
): ControlPlaneVerdict {
  switch (disposition.status) {
    case 'accepted':
      return 'accepted';
    case 'no_action':
    case 'context_only':
      return 'no_action';
    case 'refused':
      return 'refused';
    case 'awaiting_decision':
      return 'held';
    case 'queued':
    case 'assessing':
      return 'pending';
    case 'unavailable':
      return 'unavailable';
  }
}

function mapFollowUpVerdict(followUp: FollowUp): ControlPlaneVerdict {
  if (followUp.status === 'queued' || followUp.status === 'processing') return 'pending';
  if (followUp.status === 'handed_back' || followUp.disposition?.action === 'clarify')
    return 'held';
  if (followUp.status === 'accepted' || followUp.disposition?.action === 'rework')
    return 'accepted';
  return 'no_action';
}

function mapMaintenanceVerdict(observation: MaintenanceObservation): ControlPlaneVerdict {
  switch (observation.execution) {
    case 'accepted':
      return 'accepted';
    case 'no_action':
      return 'no_action';
    case 'held_stale':
    case 'awaiting_decision':
      return 'held';
    case 'queued':
    case 'assessing':
      return 'pending';
    case 'unavailable':
      return 'unavailable';
    case 'observation_only':
      if (observation.holdReasons.length > 0) return 'held';
      return observation.wouldAccept ? 'no_action' : 'refused';
  }
}

function mapFollowUpReplyStatus(
  status: NonNullable<FollowUp['reply']>['status'],
): ControlPlaneReplyStatus {
  return status === 'pending' ? 'queued' : status;
}

function safeLinePreview(text: string, max = 120): string {
  const line = redact(text).replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function followUpTitle(followUp: FollowUp, task: Task | undefined): string {
  const prefix = task ? task.title : followUp.replyIssue ? `#${followUp.replyIssue}` : 'Work';
  if (followUp.kind === 'check') {
    const conclusion = followUp.checkConclusion ?? 'completed';
    return `${prefix} · CI check (${conclusion})`;
  }
  if (followUp.kind === 'review') {
    return followUp.replyIssue
      ? `${prefix} · PR #${followUp.replyIssue} review`
      : `${prefix} · PR review`;
  }
  if (followUp.source === 'web') return `${prefix} · Web follow-up`;
  return followUp.replyIssue
    ? `${prefix} · #${followUp.replyIssue} comment`
    : `${prefix} · GitHub comment`;
}

function compareTimeDesc(aAt: string, aId: string, bAt: string, bId: string): number {
  const aMs = Date.parse(aAt);
  const bMs = Date.parse(bAt);
  if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) return bMs - aMs;
  return bAt.localeCompare(aAt) || bId.localeCompare(aId);
}

const ATTENTION_KIND_RANK: Record<ControlPlaneAttentionItem['kind'], number> = {
  clarification: 0,
  uncertain_reply: 1,
  incident: 2,
  paused_work: 3,
};

function isHighAttentionBlockCode(code: string | undefined): boolean {
  if (!code) return false;
  return (
    code.startsWith('maintenance_') ||
    code === 'repo_unauthorized' ||
    code === 'repo_missing' ||
    code === 'sandbox_required_for_auto' ||
    code === 'sandbox_unavailable' ||
    code === 'execution_profile_missing' ||
    code === 'secondary_review_model_diversity' ||
    code === 'model_unavailable'
  );
}

/**
 * Privacy-safe unified read model projecting all ingress channels, outbound replies, actionable
 * attention items, and recent delivery receipts for one Project.
 *
 * Raw external bodies (`SourceInput.body`, `SourceReply.body`, `FollowUp.body`,
 * `MaintenanceCandidate.body`, `MaintenanceCandidate.evidence`, `MaintenanceReply.body`,
 * `Task.issueBody`, and external `Message.content`) are never included.
 */
export function buildControlPlaneSnapshot(
  store: Store,
  projectId: string,
  query: ControlPlaneQuery = {},
): ControlPlaneSnapshot {
  const project = store.project(projectId);
  const limit = Math.max(1, Math.min(50, query.limit ?? 30));
  const channelFilter = query.channel;
  const verdictFilter = query.verdict;

  const repos = store.list('repo').filter((repo) => repo.projectId === projectId);
  const repoById = new Map(repos.map((repo) => [repo.id, repo]));
  const tasks = store.list('task').filter((task) => task.projectId === projectId);
  const taskById = new Map(tasks.map((task) => [task.id, task]));
  const messages = store.list('message').filter((message) => message.projectId === projectId);
  const messageById = new Map(messages.map((message) => [message.id, message]));
  const clarifications = store
    .list('clarification')
    .filter((item) => item.projectId === projectId);
  const incidents = store.list('incident').filter((item) => item.projectId === projectId);

  const intakeSources = store
    .list('intakeSource')
    .filter((source) => source.projectId === projectId);
  const intakeSourceByRepo = new Map(intakeSources.map((source) => [source.repoId, source]));
  const sourceInputs = store.list('sourceInput').filter((input) => input.projectId === projectId);
  const sourceInputById = new Map(sourceInputs.map((input) => [input.id, input]));
  const assessments = store
    .list('inputAssessment')
    .filter((assessment) => assessment.projectId === projectId);
  const assessmentByInputId = new Map(assessments.map((item) => [item.inputId, item]));
  const sourceReplies = store.list('sourceReply').filter((reply) => reply.projectId === projectId);

  const followUps = store.list('followUp').filter((item) => item.projectId === projectId);

  const maintenanceRules = store
    .list('maintenanceRule')
    .filter((rule) => rule.projectId === projectId);
  const ruleByVersionId = new Map(maintenanceRules.map((rule) => [rule.id, rule]));
  const latestRulesByKey = new Map<string, MaintenanceRule>();
  for (const rule of maintenanceRules) {
    const key = `${rule.repoId}:${rule.ruleId}`;
    if ((latestRulesByKey.get(key)?.version ?? 0) < rule.version) latestRulesByKey.set(key, rule);
  }
  const activeRuleCount = [...latestRulesByKey.values()].filter(
    (rule) => rule.mode !== 'off',
  ).length;

  const maintenanceCandidates = store
    .list('maintenanceCandidate')
    .filter((candidate) => candidate.projectId === projectId);
  const candidateById = new Map(maintenanceCandidates.map((item) => [item.id, item]));
  const maintenanceObservations = store
    .list('maintenanceObservation')
    .filter((obs) => obs.projectId === projectId);
  const observationById = new Map(maintenanceObservations.map((obs) => [obs.id, obs]));
  const maintenanceReplies = store
    .list('maintenanceReply')
    .filter((reply) => reply.projectId === projectId);

  const delegationByTaskId = new Map<string, TaskDelegationHint>();
  const delegationFor = (taskId: string): TaskDelegationHint => {
    let hint = delegationByTaskId.get(taskId);
    if (!hint) {
      hint = summarizeTaskDelegation(store, taskId);
      delegationByTaskId.set(taskId, hint);
    }
    return hint;
  };

  // 1. Unified outbound replies across M1 SourceReply, M2 FollowUp, and M3 MaintenanceReply.
  const allReplies: ControlPlaneReplyItem[] = [];
  const sourceRepliesByInput = new Map<string, ControlPlaneReplyStatus[]>();
  const repliesByTask = new Map<string, ControlPlaneReplyStatus[]>();
  const maintenanceRepliesByObservation = new Map<string, ControlPlaneReplyStatus[]>();

  const recordTaskReplyStatus = (taskId: string | undefined, status: ControlPlaneReplyStatus) => {
    if (!taskId) return;
    const list = repliesByTask.get(taskId) ?? [];
    list.push(status);
    repliesByTask.set(taskId, list);
  };

  for (const reply of sourceReplies) {
    const assessment = assessmentByInputId.get(reply.inputId);
    const linkedTaskId =
      reply.purpose.kind === 'outcome'
        ? reply.purpose.taskId
        : assessment && 'taskId' in assessment.disposition
          ? assessment.disposition.taskId
          : undefined;
    const status = reply.state.status;
    const list = sourceRepliesByInput.get(reply.inputId) ?? [];
    list.push(status);
    sourceRepliesByInput.set(reply.inputId, list);
    recordTaskReplyStatus(linkedTaskId, status);
    allReplies.push({
      id: reply.id,
      channel: 'github_issue_command',
      repoId: reply.repoId,
      targetKind: 'issue',
      targetNumber: reply.issue,
      status,
      ...(reply.state.status === 'sent' ? { url: reply.state.url } : {}),
      ...('reason' in reply.state ? { reason: redact(reply.state.reason).slice(0, 300) } : {}),
      ...(status === 'uncertain'
        ? {
            reconcileAction: {
              method: 'POST' as const,
              endpoint: `/api/inputs/${reply.inputId}/reconcile-reply`,
              id: reply.inputId,
            },
          }
        : {}),
      ...(linkedTaskId ? { taskId: linkedTaskId } : {}),
      at: reply.state.status === 'sent' ? reply.state.sentAt : reply.createdAt,
    });
  }

  for (const followUp of followUps) {
    if (!followUp.reply) continue;
    const task = taskById.get(followUp.taskId);
    const channel: ControlPlaneChannel =
      followUp.source === 'github' ? 'github_follow_up' : 'web';
    const status = mapFollowUpReplyStatus(followUp.reply.status);
    const deliveryPr = task ? taskDeliveryPR(task) : undefined;
    const targetNumber = followUp.replyIssue ?? deliveryPr ?? task?.issue ?? 0;
    const targetKind: 'issue' | 'pr' =
      (task?.pr !== undefined && followUp.replyIssue === task.pr) ||
      (deliveryPr !== undefined && targetNumber === deliveryPr)
        ? 'pr'
        : 'issue';
    recordTaskReplyStatus(followUp.taskId, status);
    allReplies.push({
      id: followUp.id,
      channel,
      ...(task ? { repoId: task.repoId } : {}),
      targetKind,
      targetNumber,
      status,
      ...(followUp.reply.url ? { url: followUp.reply.url } : {}),
      ...(followUp.reply.error ? { reason: redact(followUp.reply.error).slice(0, 300) } : {}),
      ...(status === 'uncertain'
        ? {
            reconcileAction: {
              method: 'POST' as const,
              endpoint: `/api/follow-ups/${followUp.id}/reply`,
              id: followUp.id,
            },
          }
        : {}),
      taskId: followUp.taskId,
      at: followUp.disposition?.at ?? followUp.receivedAt,
    });
  }

  for (const reply of maintenanceReplies) {
    const candidate = candidateById.get(reply.candidateId);
    const observation = observationById.get(reply.observationId);
    const rule = ruleByVersionId.get(reply.authorizationVersionId);
    const linkedTaskId =
      reply.taskId ?? (reply.purpose.kind === 'outcome' ? reply.purpose.taskId : undefined);
    const linkedTask = linkedTaskId ? taskById.get(linkedTaskId) : undefined;
    const kind = candidate?.kind ?? rule?.kind ?? linkedTask?.maintenanceOrigin?.kind ?? 'issue';
    const channel: ControlPlaneChannel = kind === 'ci' ? 'maintenance_ci' : 'maintenance_issue';
    const status = reply.state.status;
    const list = maintenanceRepliesByObservation.get(reply.observationId) ?? [];
    list.push(status);
    maintenanceRepliesByObservation.set(reply.observationId, list);
    recordTaskReplyStatus(linkedTaskId ?? observation?.taskIds[0], status);
    allReplies.push({
      id: reply.id,
      channel,
      repoId: reply.repoId,
      targetKind: reply.targetKind,
      targetNumber: reply.targetNumber,
      status,
      ...(reply.state.status === 'sent' ? { url: reply.state.url } : {}),
      ...('reason' in reply.state ? { reason: redact(reply.state.reason).slice(0, 300) } : {}),
      ...(status === 'uncertain'
        ? {
            reconcileAction: {
              method: 'POST' as const,
              endpoint: `/api/repos/${reply.repoId}/maintenance/observations/${reply.observationId}/reconcile-reply`,
              id: reply.observationId,
            },
          }
        : {}),
      ...(linkedTaskId ? { taskId: linkedTaskId } : {}),
      at: reply.state.status === 'sent' ? reply.state.sentAt : reply.createdAt,
    });
  }

  allReplies.sort((a, b) => compareTimeDesc(a.at, a.id, b.at, b.id));

  // 2. Unified ingress timeline across M1, M2, M3 (Issue & CI), and Web implementation requests.
  const allIngress: ControlPlaneIngressItem[] = [];

  for (const input of sourceInputs) {
    const assessment = assessmentByInputId.get(input.id);
    if (!assessment) continue;
    const taskId =
      'taskId' in assessment.disposition
        ? assessment.disposition.taskId
        : tasks.find((task) => task.issueOrigin?.inputId === input.id)?.id;
    const linkedTask = taskId ? taskById.get(taskId) : undefined;
    const source = intakeSourceByRepo.get(input.repoId);
    const command = assessment.admission?.command ?? source?.command;
    const policyBasis = command
      ? `${command} v${assessment.admission?.policyVersion ?? assessment.policyVersion}`
      : `intake v${assessment.policyVersion}`;
    const replyStatus = aggregateReplyStatus(sourceRepliesByInput.get(input.id) ?? []);
    allIngress.push({
      id: input.id,
      channel: 'github_issue_command',
      repoId: input.repoId,
      title: input.title,
      url: input.url,
      actor: input.actor.login,
      verdict: mapSourceDispositionVerdict(assessment.disposition),
      policyBasis,
      ...(linkedTask
        ? {
            linkedTaskId: linkedTask.id,
            linkedTaskStage: linkedTask.stage,
            delegationMode: delegationFor(linkedTask.id).mode,
          }
        : taskId
          ? { linkedTaskId: taskId }
          : {}),
      ...(replyStatus ? { replyStatus } : {}),
      at: input.observedAt || assessment.updatedAt || assessment.createdAt,
    });
  }

  for (const followUp of followUps) {
    const task = taskById.get(followUp.taskId);
    const channel: ControlPlaneChannel =
      followUp.source === 'github' ? 'github_follow_up' : 'web';
    const replyStatus = followUp.reply
      ? mapFollowUpReplyStatus(followUp.reply.status)
      : undefined;
    allIngress.push({
      id: followUp.id,
      channel,
      ...(task ? { repoId: task.repoId } : {}),
      title: followUpTitle(followUp, task),
      ...(followUp.url ? { url: followUp.url } : {}),
      actor: followUp.author,
      verdict: mapFollowUpVerdict(followUp),
      policyBasis: `follow-up:${followUp.kind}`,
      linkedTaskId: followUp.taskId,
      ...(task
        ? {
            linkedTaskStage: task.stage,
            delegationMode: delegationFor(task.id).mode,
          }
        : {}),
      ...(replyStatus ? { replyStatus } : {}),
      at: followUp.sourceTime ?? followUp.receivedAt,
    });
  }

  for (const observation of maintenanceObservations) {
    const candidate = candidateById.get(observation.candidateId);
    if (!candidate) continue;
    const rule = ruleByVersionId.get(observation.authorizationVersionId);
    const linkedTask =
      tasks.find((task) => task.maintenanceOrigin?.observationId === observation.id) ??
      observation.taskIds.map((id) => taskById.get(id)).find(Boolean);
    const channel: ControlPlaneChannel =
      candidate.kind === 'ci' ? 'maintenance_ci' : 'maintenance_issue';
    const replyStatus = aggregateReplyStatus(
      maintenanceRepliesByObservation.get(observation.id) ?? [],
    );
    const actor =
      candidate.actor?.login ?? (candidate.kind === 'ci' ? (candidate.branch ?? 'github-actions') : 'unknown');
    allIngress.push({
      id: observation.id,
      channel,
      repoId: observation.repoId,
      title: candidate.title,
      url: candidate.url,
      actor,
      verdict: mapMaintenanceVerdict(observation),
      policyBasis: `${rule?.name ?? observation.ruleId} v${observation.policyVersion} (${observation.mode})`,
      ...(linkedTask
        ? {
            linkedTaskId: linkedTask.id,
            linkedTaskStage: linkedTask.stage,
            delegationMode: delegationFor(linkedTask.id).mode,
          }
        : {}),
      ...(replyStatus ? { replyStatus } : {}),
      at: observation.updatedAt ?? observation.createdAt,
    });
  }

  const seenWebTaskIds = new Set<string>();
  for (const message of messages) {
    if (
      message.role !== 'user' ||
      message.origin ||
      message.maintenanceOrigin ||
      !['implement', 'feedback'].includes(message.intent ?? '')
    )
      continue;
    const linkedTasks = tasks.filter(
      (task) =>
        task.sourceMessageId === message.id && !task.issueOrigin && !task.maintenanceOrigin,
    );
    const primaryTask = linkedTasks[0];
    for (const task of linkedTasks) seenWebTaskIds.add(task.id);
    const openClarification = clarifications.find(
      (item) => item.sourceMessageId === message.id && item.status === 'open',
    );
    const cancelledClarification = clarifications.find(
      (item) => item.sourceMessageId === message.id && item.status === 'cancelled',
    );
    const verdict: ControlPlaneVerdict = primaryTask
      ? 'accepted'
      : openClarification
        ? 'held'
        : cancelledClarification
          ? 'refused'
          : message.status === 'failed'
            ? 'unavailable'
            : message.status === 'completed'
              ? 'no_action'
              : 'pending';
    allIngress.push({
      id: message.id,
      channel: 'web',
      ...(primaryTask ? { repoId: primaryTask.repoId } : {}),
      title: primaryTask ? primaryTask.title : safeLinePreview(message.content),
      ...(primaryTask?.prUrl ?? primaryTask?.issueUrl
        ? { url: primaryTask.prUrl ?? primaryTask.issueUrl }
        : {}),
      actor: 'user',
      verdict,
      policyBasis: `web:${message.intent}`,
      ...(primaryTask
        ? {
            linkedTaskId: primaryTask.id,
            linkedTaskStage: primaryTask.stage,
            delegationMode: delegationFor(primaryTask.id).mode,
          }
        : {}),
      at: message.createdAt,
    });
  }

  // Compatibility fallback: include any standalone Web Task whose sourceMessageId has no user message.
  for (const task of tasks) {
    if (task.issueOrigin || task.maintenanceOrigin || seenWebTaskIds.has(task.id)) continue;
    allIngress.push({
      id: `task:${task.id}`,
      channel: 'web',
      repoId: task.repoId,
      title: task.title,
      ...(task.prUrl ?? task.issueUrl ? { url: task.prUrl ?? task.issueUrl } : {}),
      actor: 'user',
      verdict: 'accepted',
      policyBasis: 'web:implement',
      linkedTaskId: task.id,
      linkedTaskStage: task.stage,
      delegationMode: delegationFor(task.id).mode,
      at: task.createdAt,
    });
  }

  allIngress.sort((a, b) => compareTimeDesc(a.at, a.id, b.at, b.id));

  // 3. Actionable attention items: open clarifications, waiting_user/open incidents, uncertain
  //    replies, and paused/blocked unfinished work.
  const allAttention: ControlPlaneAttentionItem[] = [];
  const tasksCoveredByAttention = new Set<string>();

  for (const clarification of clarifications) {
    if (clarification.status !== 'open') continue;
    const task = clarification.taskId ? taskById.get(clarification.taskId) : undefined;
    const sourceMessage = messageById.get(clarification.sourceMessageId);
    const channel: ControlPlaneChannel = task
      ? channelForTask(task)
      : sourceMessage?.origin
        ? 'github_issue_command'
        : sourceMessage?.maintenanceOrigin?.kind === 'ci'
          ? 'maintenance_ci'
          : sourceMessage?.maintenanceOrigin?.kind === 'issue'
            ? 'maintenance_issue'
            : 'web';
    const repoId =
      task?.repoId ??
      (sourceMessage?.origin ? sourceInputById.get(sourceMessage.origin.inputId)?.repoId : undefined) ??
      sourceMessage?.maintenanceOrigin?.repoId;
    const url =
      task?.prUrl ??
      task?.issueUrl ??
      sourceMessage?.origin?.url ??
      sourceMessage?.maintenanceOrigin?.url;
    if (task) tasksCoveredByAttention.add(task.id);
    const summary = clarification.questions
      .map((question) => question.question)
      .filter(Boolean)
      .join(' / ');
    allAttention.push({
      id: `clarification:${clarification.id}`,
      kind: 'clarification',
      severity: 'high',
      channel,
      ...(repoId ? { repoId } : {}),
      ...(clarification.taskId ? { taskId: clarification.taskId } : {}),
      title: task ? task.title : safeLinePreview(summary || '需要产品澄清', 120),
      reason: safeLinePreview(summary || '等待用户澄清确认', 300),
      code: clarification.review ? 'review_needs_user' : 'clarification_open',
      ...(url ? { url } : {}),
      at: clarification.updatedAt || clarification.createdAt,
    });
  }

  for (const reply of allReplies) {
    if (reply.status !== 'uncertain') continue;
    const targetLabel = reply.targetKind === 'pr' ? 'PR' : 'Issue';
    allAttention.push({
      id: `uncertain_reply:${reply.channel}:${reply.id}`,
      kind: 'uncertain_reply',
      severity: 'high',
      channel: reply.channel,
      ...(reply.repoId ? { repoId: reply.repoId } : {}),
      ...(reply.taskId ? { taskId: reply.taskId } : {}),
      title: `${targetLabel} #${reply.targetNumber} 回复结果待核对`,
      reason: reply.reason ?? '远端回复状态不明确，需要核对后再决定是否重试',
      code: 'reply_uncertain',
      ...(reply.reconcileAction ? { reconcileAction: reply.reconcileAction } : {}),
      at: reply.at,
    });
  }

  for (const incident of incidents) {
    const task = incident.taskId ? taskById.get(incident.taskId) : undefined;
    if (
      !incidentAttention(incident, task).actionable ||
      !['open', 'waiting_user'].includes(incident.status)
    )
      continue;
    if (task) tasksCoveredByAttention.add(task.id);
    allAttention.push({
      id: `incident:${incident.id}`,
      kind: 'incident',
      severity: 'high',
      ...(task ? { channel: channelForTask(task), repoId: task.repoId } : {}),
      ...(incident.taskId ? { taskId: incident.taskId } : {}),
      title: task ? task.title : `Incident · ${incident.phase}`,
      reason: safeLinePreview(incident.message, 300),
      ...(incident.descriptor?.code ? { code: incident.descriptor.code } : {}),
      ...(task?.prUrl ?? task?.issueUrl ? { url: task.prUrl ?? task.issueUrl } : {}),
      at: incident.updatedAt || incident.createdAt,
    });
  }

  for (const task of tasks) {
    if (['done', 'cancelled'].includes(task.stage)) continue;
    if (tasksCoveredByAttention.has(task.id)) continue;
    const attention = taskAttention(task);
    const authority = evaluateWorkAuthority(store, task, 'continue');
    const needsAuthorityAttention =
      !authority.ok && authority.kind !== 'admission_pause' && authority.kind !== 'user_pause';
    if (!attention.paused && !attention.blocked && !needsAuthorityAttention) continue;
    const code =
      task.pausedByUser === true
        ? 'user_paused'
        : needsAuthorityAttention && !authority.ok
          ? authority.code
          : (task.blockedDescriptor?.code ?? 'task_paused');
    const reason =
      task.pausedByUser === true
        ? safeLinePreview(attention.blocked ?? '用户已暂停该任务', 300)
        : needsAuthorityAttention && !authority.ok
          ? authority.reason
          : safeLinePreview(attention.blocked ?? '任务已暂停', 300);
    allAttention.push({
      id: `paused_work:${task.id}`,
      kind: 'paused_work',
      severity: isHighAttentionBlockCode(code) ? 'high' : 'medium',
      channel: channelForTask(task),
      repoId: task.repoId,
      taskId: task.id,
      title: task.title,
      reason,
      code,
      ...(task.prUrl ?? task.issueUrl ? { url: task.prUrl ?? task.issueUrl } : {}),
      at: task.updatedAt || task.createdAt,
    });
  }

  allAttention.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'high' ? -1 : 1;
    if (ATTENTION_KIND_RANK[a.kind] !== ATTENTION_KIND_RANK[b.kind])
      return ATTENTION_KIND_RANK[a.kind] - ATTENTION_KIND_RANK[b.kind];
    return compareTimeDesc(a.at, a.id, b.at, b.id);
  });

  // 4. Recent delivered/merged Receipts with fixed revision, verification/review summary,
  //    PR/Issue links, reply status, and host vs harness-native delegation hint.
  const allReceipts: ControlPlaneReceiptItem[] = [];
  for (const task of tasks) {
    if (task.stage !== 'done') continue;
    const repo = repoById.get(task.repoId);
    const pr = taskDeliveryPR(task);
    const deliveryRepo =
      task.completion?.source === 'external' ? task.completion.primary.repository : repo?.github;
    const prUrl =
      pr !== undefined && task.pr === pr && task.prUrl
        ? task.prUrl
        : pr !== undefined && deliveryRepo
          ? `https://github.com/${deliveryRepo}/pull/${pr}`
          : undefined;
    const head = taskDeliveryHead(task);
    const base =
      task.completion?.source === 'external' ? task.completion.primary.base : task.base;
    const deliveryCommit = taskDeliveryRevision(task)?.commit;
    const checks = latestPerCommand(task.tests, task.head);
    const reviews = task.reviews.filter(
      (review) =>
        !review.supersededByRunId &&
        (!task.head || review.head === task.head) &&
        (!task.base || review.base === task.base),
    );
    const replyStatus = aggregateReplyStatus(repliesByTask.get(task.id) ?? []);
    allReceipts.push({
      taskId: task.id,
      repoId: task.repoId,
      channel: channelForTask(task),
      title: task.title,
      completionSource: task.completion?.source === 'external' ? 'external' : 'host',
      ...(head ? { head } : {}),
      ...(base ? { base } : {}),
      ...(deliveryCommit ? { deliveryCommit } : {}),
      ...(pr !== undefined ? { pr } : {}),
      ...(prUrl ? { prUrl } : {}),
      ...(task.issue !== undefined ? { issue: task.issue } : {}),
      ...(task.issueUrl ? { issueUrl: task.issueUrl } : {}),
      verificationSummary: {
        passed: checks.filter((item) => item.exitCode === 0).length,
        total: checks.length,
      },
      reviewSummary: {
        approved: reviews.filter((item) => item.approved).length,
        total: reviews.length,
        axes: reviews.map((item) => item.axis),
      },
      ...(replyStatus ? { replyStatus } : {}),
      delegation: delegationFor(task.id),
      completedAt: taskCompletionAt(task) ?? task.endedAt ?? task.updatedAt,
    });
  }

  allReceipts.sort((a, b) => compareTimeDesc(a.completedAt, a.taskId, b.completedAt, b.taskId));

  // Summary counts reflect the complete project operational posture before limit slicing.
  const summary = {
    attentionCount: allAttention.length,
    activeWorkCount: tasks.filter((task) => !['done', 'cancelled'].includes(task.stage)).length,
    uncertainReplyCount: allReplies.filter((reply) => reply.status === 'uncertain').length,
    activeRuleCount,
    deliveredCount: allReceipts.length,
    admissionPaused: Boolean(project.admissionPaused),
  };

  const filteredAttention = (
    channelFilter
      ? allAttention.filter((item) => item.channel === channelFilter)
      : allAttention
  ).slice(0, limit);
  const filteredIngress = allIngress
    .filter(
      (item) =>
        (!channelFilter || item.channel === channelFilter) &&
        (!verdictFilter || item.verdict === verdictFilter),
    )
    .slice(0, limit);
  const filteredReplies = (
    channelFilter ? allReplies.filter((item) => item.channel === channelFilter) : allReplies
  ).slice(0, limit);
  const filteredReceipts = (
    channelFilter ? allReceipts.filter((item) => item.channel === channelFilter) : allReceipts
  ).slice(0, limit);

  return {
    projectId,
    generatedAt: now(),
    filters: {
      ...(channelFilter ? { channel: channelFilter } : {}),
      ...(verdictFilter ? { verdict: verdictFilter } : {}),
      limit,
    },
    summary,
    attention: filteredAttention,
    ingress: filteredIngress,
    replies: filteredReplies,
    receipts: filteredReceipts,
  };
}
