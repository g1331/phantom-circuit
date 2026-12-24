import { createHash } from 'node:crypto';
import {
  maintenanceCandidateKey,
  maintenanceRuleInput,
  type MaintenanceAuthorization,
  type MaintenanceCandidate,
  type MaintenanceDetail,
  type MaintenanceHistory,
  type MaintenanceKind,
  type MaintenanceLinkedWork,
  type MaintenanceObservation,
  type MaintenancePage,
  type MaintenanceReply,
  type MaintenanceReplyPurpose,
  type MaintenanceRule,
} from '../shared/maintenance.ts';
import type { Message, Task } from '../shared/types.ts';
import type { SandboxProbeReport } from '../shared/sandbox.ts';
import { isExternalDelivery, taskDeliveryPR } from '../shared/task-history.ts';
import { Store, Fault, id, now, redact } from './store.ts';
import type { GitHub } from './github.ts';
import {
  assertSandboxForExecution,
  checkAutoSandboxPolicy,
  isSandboxHoldFault,
  probeSandboxes,
} from './sandbox.ts';
import { isHostMergedCommit, isHostOwnedIssue, observationCandidateKey } from './store-maintenance.ts';

/** Candidate kinds whose `auto` mode executes work on the shared M2/M3 lifecycle. */
export const AUTOMATIC_MAINTENANCE_KINDS: readonly MaintenanceKind[] = ['issue', 'ci'];

const identity = (text: string) => createHash('sha256').update(text).digest('hex');

function contentFingerprint(candidate: MaintenanceCandidate): string {
  if (candidate.kind === 'ci') {
    return identity(
      JSON.stringify({
        workflowId: candidate.workflowId,
        branch: candidate.branch,
        head: candidate.head,
        conclusion: candidate.conclusion,
        failedJobs: (candidate.failedJobs ?? [])
          .map((job) => `${job.name}:${job.conclusion}`)
          .sort(),
        selectors: [...candidate.selectorValues].sort(),
      }),
    );
  }
  return identity(
    JSON.stringify({
      title: candidate.title,
      body: candidate.body,
      selectors: [...candidate.selectorValues].sort(),
    }),
  );
}

export class Maintenance {
  private scans = new Map<string, Promise<void>>();
  private pumping?: Promise<void>;
  private nextScan = 0;
  constructor(
    private store: Store,
    private github: GitHub,
    private chat?: (message: Message) => Promise<string>,
    private onRuleUpdated?: (rule: MaintenanceRule) => void,
    private onStaleWork?: (stale: { messageIds: string[]; taskIds: string[] }) => void,
    private sandboxProbe?: () => Promise<SandboxProbeReport>,
  ) {}

  rules(repoId: string) {
    const latest = new Map<string, MaintenanceRule>();
    for (const rule of this.store.list('maintenanceRule')) {
      if (rule.repoId === repoId && (latest.get(rule.ruleId)?.version ?? 0) < rule.version)
        latest.set(rule.ruleId, rule);
    }
    return [...latest.values()];
  }

  save(repoId: string, value: unknown, ruleId?: string) {
    const input = maintenanceRuleInput.parse(value);
    const repo = this.store.repo(repoId);
    const saved = this.store.transaction(() => {
      const previous = ruleId
        ? this.rules(repoId).find((rule) => rule.ruleId === ruleId)
        : undefined;
      if (ruleId && !previous) throw new Fault('维护规则不存在', 404);
      if ((previous?.version ?? 0) !== input.expectedVersion)
        throw new Fault('维护规则已变化，请刷新后重试', 409);
      const { expectedVersion, ...settings } = input;
      const rule: MaintenanceRule = {
        ...settings,
        id: id(),
        ruleId: ruleId ?? id(),
        repoId,
        projectId: repo.projectId,
        version: expectedVersion + 1,
        createdAt: now(),
        author: 'user',
      };
      this.store.put('maintenanceRule', rule.id, rule);
      this.invalidateStaleWorkOnRuleUpdate(rule);
      return rule;
    });
    this.onRuleUpdated?.(saved);
    return saved;
  }

  private invalidateStaleWorkOnRuleUpdate(rule: MaintenanceRule) {
    const at = now();
    // Any queued/assessing observation from an older version of this rule cannot authorize new work.
    for (const observation of this.store.list('maintenanceObservation')) {
      if (
        observation.repoId !== rule.repoId ||
        observation.ruleId !== rule.ruleId ||
        observation.authorizationVersionId === rule.id
      )
        continue;
      if (
        observation.execution === 'queued' ||
        observation.execution === 'assessing' ||
        (observation.execution === 'awaiting_decision' && observation.taskIds.length === 0)
      ) {
        this.store.put('maintenanceObservation', observation.id, {
          ...observation,
          execution: 'held_stale',
          executionReason: '维护规则已更新，旧版本判断已失效',
          executionCode: 'maintenance_rule_version_stale',
          updatedAt: at,
        });
        if (observation.clarificationId) {
          const clarification = this.store.get('clarification', observation.clarificationId);
          if (clarification && clarification.status === 'open' && !clarification.taskId) {
            this.store.put('clarification', clarification.id, {
              ...clarification,
              status: 'cancelled',
              updatedAt: at,
            });
          }
        }
      }
    }
    // Revalidate in-flight Tasks bound to this rule. Preserve user pauses and terminal history.
    for (const task of this.store.list('task')) {
      if (
        task.repoId !== rule.repoId ||
        task.maintenanceOrigin?.ruleId !== rule.ruleId ||
        ['done', 'cancelled'].includes(task.stage)
      )
        continue;
      const check = this.store.revalidateMaintenanceAuthority(task.maintenanceOrigin, 'continue', {
        taskId: task.id,
      });
      if (!check.ok && !task.pausedByUser && task.control === 'active') {
        this.store.updateTaskControl(
          task.id,
          {
            control: 'paused',
            pausedByUser: false,
            blocked: check.reason,
            blockedDescriptor: { code: check.code, detail: check.reason },
          },
          'pause',
          { source: 'host', reason: 'maintenance_rule_changed' },
        );
      }
    }
  }

  private linkedWork(observation: MaintenanceObservation): MaintenanceLinkedWork | undefined {
    const primaryTask =
      this.store
        .list('task')
        .find((task) => task.maintenanceOrigin?.observationId === observation.id) ??
      observation.taskIds.map((taskId) => this.store.get('task', taskId)).find(Boolean);
    if (!primaryTask) return undefined;
    let authorizationStatus: MaintenanceLinkedWork['authorizationStatus'] = 'valid';
    let authorizationReason: string | undefined;
    let authorizationCode: string | undefined;
    if (['done', 'cancelled'].includes(primaryTask.stage)) {
      authorizationStatus = 'historical';
    } else if (primaryTask.maintenanceOrigin) {
      const check = this.store.revalidateMaintenanceAuthority(
        primaryTask.maintenanceOrigin,
        'continue',
        { taskId: primaryTask.id },
      );
      if (!check.ok) {
        authorizationStatus = 'held';
        authorizationReason = check.reason;
        authorizationCode = check.code;
      }
    }
    return {
      id: primaryTask.id,
      title: primaryTask.title,
      stage: primaryTask.stage,
      control: primaryTask.control,
      pausedByUser: primaryTask.pausedByUser,
      blocked: primaryTask.blocked,
      ...(primaryTask.blockedDescriptor ? { blockedDescriptor: primaryTask.blockedDescriptor } : {}),
      issue: primaryTask.issue,
      issueUrl: primaryTask.issueUrl,
      pr: primaryTask.pr,
      prUrl: primaryTask.prUrl,
      completion: primaryTask.completion,
      authorizationStatus,
      ...(authorizationReason ? { authorizationReason } : {}),
      ...(authorizationCode ? { authorizationCode } : {}),
    };
  }

  private repliesFor(observation: MaintenanceObservation): MaintenanceReply[] {
    return this.store
      .list('maintenanceReply')
      .filter((reply) => reply.observationId === observation.id);
  }

  page(repoId: string, before?: string): MaintenancePage {
    this.store.repo(repoId);
    const records = this.store
      .list('maintenanceObservation')
      .filter((item) => item.repoId === repoId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    const start = before ? records.findIndex((item) => item.id === before) + 1 : 0;
    if (before && start === 0) throw new Fault('观察分页位置不存在', 400);
    const slice = records.slice(start, start + 30);
    return {
      rules: this.rules(repoId),
      automaticExecutionAvailable: AUTOMATIC_MAINTENANCE_KINDS.length > 0,
      automaticExecutionKinds: [...AUTOMATIC_MAINTENANCE_KINDS],
      health: this.store.get('maintenanceHealth', repoId),
      observations: slice.map((item) => {
        const { body, evidence, ...candidate } = this.store.get(
          'maintenanceCandidate',
          item.candidateId,
        )!;
        const rule = this.store.get('maintenanceRule', item.authorizationVersionId);
        const linkedWork = this.linkedWork(item);
        const replies = this.repliesFor(item).map(({ body: _body, ...summary }) => summary);
        return {
          ...item,
          candidate,
          ...(rule ? { ruleName: rule.name } : {}),
          ...(linkedWork ? { linkedWork } : {}),
          ...(replies.length ? { replies } : {}),
        };
      }),
      next: records.length > start + 30 ? slice.at(-1)?.id : undefined,
    };
  }

  history(repoId: string, ruleId: string, before?: number): MaintenanceHistory {
    if (!this.rules(repoId).some((rule) => rule.ruleId === ruleId))
      throw new Fault('维护规则不存在', 404);
    const versions = this.store
      .list('maintenanceRule')
      .filter(
        (rule) =>
          rule.repoId === repoId &&
          rule.ruleId === ruleId &&
          (before === undefined || rule.version < before),
      )
      .sort((a, b) => b.version - a.version);
    return {
      versions: versions.slice(0, 30),
      next: versions.length > 30 ? versions[29].version : undefined,
    };
  }

  detail(repoId: string, observationId: string): MaintenanceDetail {
    const observation = this.store.get('maintenanceObservation', observationId);
    if (!observation || observation.repoId !== repoId) throw new Fault('维护观察记录不存在', 404);
    return {
      observation,
      candidate: this.store.get('maintenanceCandidate', observation.candidateId)!,
      rule: this.store.get('maintenanceRule', observation.authorizationVersionId)!,
      linkedWork: this.linkedWork(observation),
      replies: this.repliesFor(observation),
    };
  }

  refresh(repoId: string) {
    const active = this.scans.get(repoId);
    if (active) return active;
    const job = this.scan(repoId);
    this.scans.set(repoId, job);
    void job.finally(() => this.scans.delete(repoId)).catch(() => {});
    return job;
  }

  private async scan(repoId: string) {
    const repo = this.store.repo(repoId);
    const rules = this.rules(repoId).filter((rule) => rule.mode !== 'off');
    if (!rules.length) return;
    const kinds = new Set(rules.map((rule) => rule.kind));
    try {
      const candidates = await this.github.readMaintenanceCandidates(repo, kinds);
      const ciSnapshot = this.github.consumeMaintenanceCiSnapshot(repoId);
      const needsDockerProbe =
        repo.sandboxPolicy?.mode === 'docker' &&
        rules.some(
          (rule) => rule.mode === 'auto' && AUTOMATIC_MAINTENANCE_KINDS.includes(rule.kind),
        );
      const sandboxReport = needsDockerProbe
        ? await (this.sandboxProbe ?? probeSandboxes)()
        : undefined;
      const stale = this.store.transaction(() => {
        const previousHealth = this.store.get('maintenanceHealth', repoId);
        const inferredCi =
          !ciSnapshot && kinds.has('ci')
            ? candidates.find(
                (item) => item.kind === 'ci' && item.branch && item.defaultBranchHeadSha,
              )
            : undefined;
        this.store.put('maintenanceHealth', repoId, {
          ...(previousHealth?.defaultBranch ? { defaultBranch: previousHealth.defaultBranch } : {}),
          ...(previousHealth?.defaultBranchHeadSha
            ? { defaultBranchHeadSha: previousHealth.defaultBranchHeadSha }
            : {}),
          ...(previousHealth?.workflows ? { workflows: previousHealth.workflows } : {}),
          ...(ciSnapshot
            ? {
                defaultBranch: ciSnapshot.defaultBranch,
                defaultBranchHeadSha: ciSnapshot.defaultBranchHeadSha,
                workflows: ciSnapshot.workflows,
              }
            : inferredCi
              ? {
                  defaultBranch: inferredCi.branch,
                  defaultBranchHeadSha: inferredCi.defaultBranchHeadSha,
                }
              : {}),
          id: repoId,
          status: 'healthy',
          checkedAt: now(),
        });
        const invalidated = kinds.has('ci')
          ? this.revalidateActiveCiWork(repoId)
          : { messageIds: [], taskIds: [] };
        const current = this.rules(repoId);
        for (const rule of rules) {
          // Reads may race configuration changes. Only the exact retained version can commit.
          if (!current.some((item) => item.id === rule.id)) continue;
          for (const candidate of candidates) {
            if (candidate.kind === rule.kind) this.observe(rule, candidate, sandboxReport);
          }
        }
        return invalidated;
      });
      if (stale.messageIds.length || stale.taskIds.length) this.onStaleWork?.(stale);
    } catch (error) {
      const previousHealth = this.store.get('maintenanceHealth', repoId);
      this.store.put('maintenanceHealth', repoId, {
        ...(previousHealth?.defaultBranch ? { defaultBranch: previousHealth.defaultBranch } : {}),
        ...(previousHealth?.defaultBranchHeadSha
          ? { defaultBranchHeadSha: previousHealth.defaultBranchHeadSha }
          : {}),
        ...(previousHealth?.workflows ? { workflows: previousHealth.workflows } : {}),
        id: repoId,
        status: 'unavailable',
        checkedAt: now(),
        reason: redact(String(error)),
      });
      throw error;
    }
  }

  private revalidateActiveCiWork(repoId: string): { messageIds: string[]; taskIds: string[] } {
    const at = now();
    const messageIds: string[] = [];
    const taskIds: string[] = [];
    for (const observation of this.store.list('maintenanceObservation')) {
      if (
        observation.repoId !== repoId ||
        observation.taskIds.length > 0 ||
        !['queued', 'assessing', 'awaiting_decision'].includes(observation.execution)
      )
        continue;
      const candidate = this.store.get('maintenanceCandidate', observation.candidateId);
      const rule = this.store.get('maintenanceRule', observation.authorizationVersionId);
      if (!candidate || candidate.kind !== 'ci' || !rule) continue;
      let auth: MaintenanceAuthorization;
      try {
        auth =
          (observation.messageId
            ? this.store.get('message', observation.messageId)?.maintenanceOrigin
            : undefined) ?? this.authorizationFor(rule, candidate, observation);
      } catch {
        continue;
      }
      const check = this.store.revalidateMaintenanceAuthority(auth, 'assess', {
        sourceMessageId: observation.messageId,
      });
      if (
        !check.ok &&
        ['maintenance_ci_head_moved', 'maintenance_ci_superseded'].includes(check.code)
      ) {
        this.store.put('maintenanceObservation', observation.id, {
          ...observation,
          execution: 'held_stale',
          executionReason: check.reason,
          executionCode: check.code,
          updatedAt: at,
        });
        if (observation.clarificationId) {
          const clarification = this.store.get('clarification', observation.clarificationId);
          if (clarification && clarification.status === 'open' && !clarification.taskId) {
            this.store.put('clarification', clarification.id, {
              ...clarification,
              status: 'cancelled',
              updatedAt: at,
            });
          }
        }
        if (observation.messageId) messageIds.push(observation.messageId);
      }
    }
    for (const task of this.store.list('task')) {
      if (
        task.repoId !== repoId ||
        task.maintenanceOrigin?.kind !== 'ci' ||
        ['done', 'cancelled'].includes(task.stage)
      )
        continue;
      const check = this.store.revalidateMaintenanceAuthority(task.maintenanceOrigin, 'continue', {
        taskId: task.id,
      });
      if (!check.ok && check.code !== 'maintenance_admission_paused') {
        if (!task.pausedByUser && task.control === 'active') {
          this.store.updateTaskControl(
            task.id,
            {
              control: 'paused',
              pausedByUser: false,
              blocked: check.reason,
              blockedDescriptor: { code: check.code, detail: check.reason },
            },
            'pause',
            { source: 'host', reason: 'maintenance_ci_stale' },
          );
        }
        taskIds.push(task.id);
      }
    }
    return { messageIds, taskIds };
  }

  /** Targeted live freshness check for an active default-branch CI repair before host merge. */
  async refreshCiFreshness(task: Task) {
    if (
      task.maintenanceOrigin?.kind !== 'ci' ||
      !task.maintenanceOrigin.ci ||
      ['done', 'cancelled'].includes(task.stage) ||
      task.prState === 'merged' ||
      task.remoteMerge ||
      task.deliveryRevision
    )
      return;
    const repo = this.store.repo(task.repoId);
    const ci = task.maintenanceOrigin.ci;
    const freshness = await this.github.readMaintenanceCiFreshness(repo, {
      workflowId: ci.workflowId,
      branch: ci.branch,
    });
    this.store.transaction(() => {
      const existing = this.store.get('maintenanceHealth', repo.id);
      const workflows = { ...(existing?.workflows ?? {}) };
      const workflowKey = `${ci.workflowId}:${ci.branch}`;
      if (freshness.workflow) workflows[workflowKey] = freshness.workflow;
      else if (freshness.totalCount === 0) delete workflows[workflowKey];
      this.store.put('maintenanceHealth', repo.id, {
        id: repo.id,
        status: existing?.status ?? 'healthy',
        checkedAt: existing?.checkedAt ?? freshness.checkedAt,
        ...(existing?.reason ? { reason: existing.reason } : {}),
        defaultBranch: freshness.defaultBranch,
        defaultBranchHeadSha: freshness.defaultBranchHeadSha,
        workflows,
      });
    });
  }

  private observe(
    rule: MaintenanceRule,
    candidate: MaintenanceCandidate,
    sandboxReport?: SandboxProbeReport,
  ) {
    const candidateKey = maintenanceCandidateKey(candidate);
    const storedCandidate: MaintenanceCandidate = { ...candidate, candidateKey };
    const databaseId =
      candidate.databaseId ?? (candidate.kind === 'issue' ? Number(candidate.nativeId) : undefined);

    // Avoid duplicating redundant rows on repeated polls while this exact rule version already
    // owns an active or accepted observation for the same logical candidate.
    const sameRuleActive = this.store
      .list('maintenanceObservation')
      .find(
        (item) =>
          item.repoId === rule.repoId &&
          item.authorizationVersionId === rule.id &&
          ['queued', 'assessing', 'accepted', 'awaiting_decision'].includes(item.execution) &&
          observationCandidateKey(this.store, item) === candidateKey,
      );
    if (sameRuleActive) return;

    const tasks = this.store.list('task').filter((task) => {
      if (task.repoId !== rule.repoId) return false;
      if (task.maintenanceOrigin?.candidateKey === candidateKey) return true;
      if (
        candidate.issue !== undefined &&
        (task.issue === candidate.issue ||
          (databaseId !== undefined && task.issueDatabaseId === databaseId) ||
          (candidate.nodeId !== undefined && task.issueNodeId === candidate.nodeId))
      )
        return true;
      if (
        candidate.kind === 'ci' &&
        candidate.workflowId !== undefined &&
        candidate.branch !== undefined &&
        this.store.isActiveWorkflowCiTask(task, candidate.workflowId, candidate.branch)
      )
        return true;
      if (task.pr !== undefined && candidate.pullRequests.includes(task.pr)) return true;
      if (
        candidate.head !== undefined &&
        (task.head === candidate.head ||
          task.deliveryRevision?.commit === candidate.head ||
          task.deliveryRevision?.head === candidate.head ||
          task.remoteMerge?.mergeCommit === candidate.head)
      )
        return true;
      return false;
    });
    const hostSelfGenerated =
      candidate.selfGenerated ||
      candidate.actor?.kind === 'bot' ||
      (candidate.kind === 'issue' &&
        isHostOwnedIssue(this.store, rule.repoId, {
          number: candidate.issue,
          databaseId,
          nodeId: candidate.nodeId,
          url: candidate.url,
        })) ||
      (candidate.kind === 'ci' &&
        candidate.head !== undefined &&
        isHostMergedCommit(this.store, rule.repoId, candidate.head));
    const source = this.store.get('intakeSource', rule.repoId);
    const explicit =
      candidate.kind === 'issue' &&
      source &&
      candidate.body.startsWith(source.command) &&
      /^(?:\s|$)/.test(candidate.body.slice(source.command.length));
    const inputIds = new Set(
      this.store
        .list('sourceInput')
        .filter((input) => input.repoId === rule.repoId && input.number === candidate.issue)
        .map((input) => input.id),
    );
    const pendingRequest = this.store
      .list('inputAssessment')
      .some(
        (assessment) =>
          inputIds.has(assessment.inputId) &&
          (assessment.admission !== undefined || assessment.disposition.status === 'queued'),
      );
    const competingAssessment = this.store.list('maintenanceObservation').find((item) => {
      if (
        item.repoId !== rule.repoId ||
        !['queued', 'assessing', 'accepted', 'awaiting_decision'].includes(item.execution)
      )
        return false;
      if (observationCandidateKey(this.store, item) === candidateKey) return true;
      if (
        candidate.kind === 'ci' &&
        candidate.workflowId !== undefined &&
        candidate.branch !== undefined &&
        item.execution !== 'accepted'
      ) {
        const other = this.store.get('maintenanceCandidate', item.candidateId);
        if (
          other?.kind === 'ci' &&
          other.workflowId === candidate.workflowId &&
          other.branch === candidate.branch
        )
          return true;
      }
      return false;
    });
    const priorNoActionSameContent = this.store
      .list('maintenanceObservation')
      .some((item) => {
        if (
          item.repoId !== rule.repoId ||
          item.authorizationVersionId !== rule.id ||
          item.execution !== 'no_action'
        )
          return false;
        const priorCandidate = this.store.get('maintenanceCandidate', item.candidateId);
        return (
          priorCandidate !== undefined &&
          maintenanceCandidateKey(priorCandidate) === candidateKey &&
          contentFingerprint(priorCandidate) === contentFingerprint(candidate)
        );
      });
    const headMatchesTip =
      candidate.kind !== 'ci' ||
      !candidate.defaultBranchHeadSha ||
      candidate.head === candidate.defaultBranchHeadSha;
    const judgments: MaintenanceObservation['judgments'] = [
      {
        code: rule.kind === 'issue' ? 'selector_label' : 'selector_workflow',
        params: { selector: rule.selector },
        condition: `匹配${rule.kind === 'issue' ? '标签' : '工作流'}：${rule.selector}`,
        matched: candidate.selectorValues.includes(rule.selector),
      },
      {
        code: 'minimum_age',
        params: { minutes: rule.minimumAgeMinutes },
        condition: `来源已等待至少 ${rule.minimumAgeMinutes} 分钟`,
        matched: candidate.ageMinutes >= rule.minimumAgeMinutes,
      },
      {
        code: 'human_external',
        condition: '来源活动由外部人类发起且没有宿主标记',
        matched: !hostSelfGenerated,
      },
      {
        code: 'no_existing_work',
        condition: '没有已有工作关联',
        matched: tasks.length === 0 && !competingAssessment,
      },
      {
        code: 'no_bound_pr',
        condition: '没有关联 PR 的 CI',
        matched: candidate.pullRequests.length === 0,
      },
      {
        code: 'no_explicit_intake',
        condition: '显式请求继续由原接收入口处理',
        matched: !explicit && !pendingRequest,
      },
      ...(rule.kind === 'ci'
        ? [
            {
              code: 'ci_head_fresh',
              condition: '失败提交仍是默认分支最新提交',
              matched: headMatchesTip,
            },
          ]
        : []),
    ];
    const holdReasons: string[] = [];
    if (this.store.project(rule.projectId).admissionPaused) holdReasons.push('用户已暂停团队接收');
    for (const task of tasks)
      if (task.control === 'paused')
        holdReasons.push(
          `${task.pausedByUser ? '用户已暂停关联工作' : '关联工作已暂停'}：${task.title}`,
        );
    const repo = this.store.repo(rule.repoId);
    if (!repo.authorized) holdReasons.push('仓库尚未授权');
    let sandboxHold: { code: 'sandbox_required_for_auto' | 'sandbox_unavailable'; reason: string } | undefined;
    if (rule.mode === 'auto' && AUTOMATIC_MAINTENANCE_KINDS.includes(rule.kind)) {
      const autoSandbox = checkAutoSandboxPolicy(repo, true);
      if (!autoSandbox.ok) {
        holdReasons.push(autoSandbox.reason);
        sandboxHold = { code: autoSandbox.code, reason: autoSandbox.reason };
      } else if (autoSandbox.policy.mode === 'docker' && sandboxReport) {
        const docker = sandboxReport.backends.find((backend) => backend.mode === 'docker');
        if (!docker?.available) {
          const reason = `容器沙箱不可用，拒绝回退到宿主机执行：${docker?.detail ?? 'Docker 不可用'}`;
          holdReasons.push(reason);
          sandboxHold = { code: 'sandbox_unavailable', reason };
        }
      }
    }
    if (competingAssessment) holdReasons.push('该候选已有进行中的自动维护');
    if (!headMatchesTip) holdReasons.push('默认分支已推进到新提交');
    if (rule.mode === 'auto' && rule.kind === 'issue' && AUTOMATIC_MAINTENANCE_KINDS.includes('issue')) {
      if (!candidate.nodeId) holdReasons.push('候选 Issue 缺少远端节点身份');
      if (!candidate.actor || candidate.actor.kind !== 'user')
        holdReasons.push('候选 Issue 发起者不是已核实的人类用户');
    }
    if (rule.mode === 'auto' && rule.kind === 'ci' && AUTOMATIC_MAINTENANCE_KINDS.includes('ci')) {
      if (
        candidate.workflowId === undefined ||
        !candidate.branch ||
        !candidate.head ||
        !Number.isInteger(Number(candidate.nativeId))
      )
        holdReasons.push('候选 CI 缺少必要工作流或提交身份');
    }
    const wouldAccept = judgments.every((item) => item.matched) && holdReasons.length === 0;
    const observationId = createHash('sha256')
      .update(
        JSON.stringify({
          candidate: candidate.id,
          rule: rule.id,
          judgments,
          holdReasons,
          tasks: tasks.map((task) => task.id),
        }),
      )
      .digest('hex');
    if (this.store.get('maintenanceObservation', observationId)) return;
    if (priorNoActionSameContent) return;
    if (!this.store.get('maintenanceCandidate', storedCandidate.id))
      this.store.put('maintenanceCandidate', storedCandidate.id, storedCandidate);
    const shouldQueueAuto =
      rule.mode === 'auto' &&
      AUTOMATIC_MAINTENANCE_KINDS.includes(rule.kind) &&
      wouldAccept;
    const observation: MaintenanceObservation = {
      id: observationId,
      candidateId: storedCandidate.id,
      candidateKey,
      repoId: rule.repoId,
      projectId: rule.projectId,
      ruleId: rule.ruleId,
      policyVersion: rule.version,
      authorizationVersionId: rule.id,
      mode: rule.mode,
      createdAt: now(),
      judgments,
      sourceAgeMinutes: candidate.ageMinutes,
      proposedScope: rule.scope,
      wouldAccept,
      recommendation: wouldAccept
        ? candidate.kind === 'issue'
          ? `建议评估 Issue #${candidate.issue}「${candidate.title}」；处理范围：${rule.scope}`
          : `建议调查默认分支工作流「${candidate.title}」在 ${candidate.head} 的失败；` +
            `处理范围：${rule.scope}`
        : '保留来源记录；先处理未满足的条件或沿已有工作继续。',
      execution: shouldQueueAuto ? 'queued' : 'observation_only',
      ...(sandboxHold
        ? { executionCode: sandboxHold.code, executionReason: sandboxHold.reason }
        : {}),
      holdReasons,
      taskIds: tasks.map((task) => task.id),
    };
    this.store.put('maintenanceObservation', observation.id, observation);
  }

  private authorizationFor(
    rule: MaintenanceRule,
    candidate: MaintenanceCandidate,
    observation: MaintenanceObservation,
  ): MaintenanceAuthorization {
    const candidateKey = maintenanceCandidateKey(candidate);
    const actor = candidate.actor ?? {
      id: 0,
      login: 'unknown',
      kind: 'unknown' as const,
    };
    if (rule.kind === 'issue') {
      const databaseId = candidate.databaseId ?? Number(candidate.nativeId);
      if (candidate.issue === undefined || !candidate.nodeId || !Number.isInteger(databaseId))
        throw new Fault('维护候选 Issue 身份不完整', 409);
      return {
        kind: 'issue',
        repoId: rule.repoId,
        projectId: rule.projectId,
        ruleId: rule.ruleId,
        ruleName: rule.name,
        authorizationVersionId: rule.id,
        policyVersion: rule.version,
        candidateId: candidate.id,
        observationId: observation.id,
        candidateKey,
        candidateRevision: candidate.revision,
        selector: rule.selector,
        minimumAgeMinutes: rule.minimumAgeMinutes,
        scope: rule.scope,
        sourceAgeMinutes: observation.sourceAgeMinutes,
        url: candidate.url,
        actor,
        issue: {
          number: candidate.issue,
          databaseId,
          nodeId: candidate.nodeId,
          url: candidate.url,
          title: candidate.title,
        },
      };
    }
    const runId = Number(candidate.nativeId);
    if (
      candidate.workflowId === undefined ||
      !candidate.branch ||
      !candidate.head ||
      !Number.isInteger(runId)
    )
      throw new Fault('维护候选 CI 身份不完整', 409);
    return {
      kind: 'ci',
      repoId: rule.repoId,
      projectId: rule.projectId,
      ruleId: rule.ruleId,
      ruleName: rule.name,
      authorizationVersionId: rule.id,
      policyVersion: rule.version,
      candidateId: candidate.id,
      observationId: observation.id,
      candidateKey,
      candidateRevision: candidate.revision,
      selector: rule.selector,
      minimumAgeMinutes: rule.minimumAgeMinutes,
      scope: rule.scope,
      sourceAgeMinutes: observation.sourceAgeMinutes,
      url: candidate.url,
      actor,
      ci: {
        workflowId: candidate.workflowId,
        workflowName: candidate.title,
        runId,
        runAttempt: candidate.runAttempt ?? 1,
        branch: candidate.branch,
        headSha: candidate.head,
        conclusion: candidate.conclusion ?? 'failure',
        url: candidate.url,
        ...(candidate.failedJobs?.length ? { failedJobs: candidate.failedJobs } : {}),
      },
    };
  }

  dispatchMessage(observationId: string): Message | undefined {
    return this.store.transaction(() => {
      const observation = this.store.get('maintenanceObservation', observationId);
      if (!observation) return;
      if (
        ['observation_only', 'accepted', 'no_action', 'held_stale', 'awaiting_decision'].includes(
          observation.execution,
        )
      )
        return;
      const candidate = this.store.get('maintenanceCandidate', observation.candidateId);
      const rule = this.store.get('maintenanceRule', observation.authorizationVersionId);
      if (!candidate || !rule) return;
      if (!AUTOMATIC_MAINTENANCE_KINDS.includes(rule.kind)) return;
      let auth: MaintenanceAuthorization;
      try {
        auth = this.authorizationFor(rule, candidate, observation);
      } catch (error) {
        this.store.put('maintenanceObservation', observation.id, {
          ...observation,
          execution: 'unavailable',
          executionReason: redact(String(error)),
          updatedAt: now(),
        });
        return;
      }
      const check = this.store.revalidateMaintenanceAuthority(auth, 'assess', {
        sourceMessageId: observation.messageId,
      });
      if (!check.ok) {
        if (check.code === 'maintenance_admission_paused') return;
        if (check.code === 'sandbox_required_for_auto' || check.code === 'sandbox_unavailable') {
          this.store.put('maintenanceObservation', observation.id, {
            ...observation,
            execution: 'unavailable',
            executionReason: check.reason,
            executionCode: check.code,
            updatedAt: now(),
          });
          return;
        }
        if (
          check.staleRule ||
          [
            'maintenance_competing_work',
            'maintenance_competing_assessment',
            'maintenance_explicit_intake_owns',
            'maintenance_self_generated',
            'maintenance_ci_head_moved',
            'maintenance_ci_superseded',
          ].includes(check.code)
        ) {
          this.store.put('maintenanceObservation', observation.id, {
            ...observation,
            execution: 'held_stale',
            executionReason: check.reason,
            executionCode: check.code,
            updatedAt: now(),
          });
        }
        return;
      }
      if (observation.messageId) {
        const { message } = this.store.sourceAuthority(
          observation.messageId,
          observation.projectId,
          observation.repoId,
        );
        const task = this.store.list('task').find((item) => item.sourceMessageId === message.id);
        if (task && observation.execution === 'assessing') {
          this.store.put('maintenanceObservation', observation.id, {
            ...observation,
            execution: 'accepted',
            executionReason: undefined,
            taskIds: [...new Set([...observation.taskIds, task.id])],
            updatedAt: now(),
          });
        }
        return message;
      }
      if (observation.execution !== 'queued') return;
      const message: Message = {
        id: id(),
        projectId: observation.projectId,
        role: 'system',
        content: candidate.body,
        intent: 'implement',
        createdAt: now(),
        status: 'queued',
        draftStatus: 'queued',
        deliveryMode: 'queue',
        maintenanceOrigin: auth,
      };
      this.store.put('message', message.id, message);
      this.store.put('maintenanceObservation', observation.id, {
        ...observation,
        execution: 'assessing',
        executionReason: undefined,
        messageId: message.id,
        updatedAt: now(),
      });
      return message;
    });
  }

  noAction(messageId: string, reason: string) {
    const projectId = this.store.get('message', messageId)?.projectId ?? '';
    const { maintenance } = this.store.sourceAuthority(messageId, projectId);
    if (!maintenance) throw new Fault('此决定仅适用于外部维护来源', 403);
    if (this.store.project(maintenance.auth.projectId).admissionPaused)
      throw new Fault('团队已暂停接收工作', 409);
    if (this.store.list('task').some((task) => task.sourceMessageId === messageId))
      throw new Fault('已派生工作，不能改为无需行动', 409);
    const current = this.store.get('maintenanceObservation', maintenance.observation.id)!;
    if (current.execution === 'no_action') {
      if (current.executionReason !== reason) throw new Fault('此候选已记录无需行动判断', 409);
      return { recorded: true };
    }
    this.store.assertMaintenanceAuthority(maintenance.auth, 'assess', {
      sourceMessageId: messageId,
    });
    // Proactive no_action stays local and inspectable without posting unsolicited GitHub noise.
    this.store.transaction(() => {
      this.store.put('maintenanceObservation', current.id, {
        ...current,
        execution: 'no_action',
        executionReason: redact(reason),
        updatedAt: now(),
      });
    });
    return { recorded: true };
  }

  hasFinalNoAction(messageId: string | undefined): boolean {
    const message = messageId ? this.store.get('message', messageId) : undefined;
    const observation = message?.maintenanceOrigin
      ? this.store.get('maintenanceObservation', message.maintenanceOrigin.observationId)
      : undefined;
    return observation?.execution === 'no_action' && observation.messageId === messageId;
  }

  settle(message: Message, failure?: unknown) {
    if (!message.maintenanceOrigin || this.hasFinalNoAction(message.id)) return;
    const observation = this.store.get(
      'maintenanceObservation',
      message.maintenanceOrigin.observationId,
    );
    if (!observation || observation.execution === 'accepted') return;
    const clarification = this.store
      .list('clarification')
      .find((item) => item.sourceMessageId === message.id && item.status === 'open');
    if (clarification) {
      const reason = clarification.questions.map((question) => question.question).join('\n');
      this.store.transaction(() => {
        this.store.put('maintenanceObservation', observation.id, {
          ...observation,
          execution: 'awaiting_decision',
          clarificationId: clarification.id,
          executionReason: reason,
          updatedAt: now(),
        });
      });
      return;
    }
    const task = this.store.list('task').find((item) => item.sourceMessageId === message.id);
    if (!failure && task) {
      this.store.transaction(() => {
        this.store.put('maintenanceObservation', observation.id, {
          ...observation,
          execution: 'accepted',
          executionReason: undefined,
          taskIds: [...new Set([...observation.taskIds, task.id])],
          updatedAt: now(),
        });
      });
      return;
    }
    if (failure || observation.execution === 'assessing') {
      const check = this.store.revalidateMaintenanceAuthority(message.maintenanceOrigin, 'assess', {
        sourceMessageId: message.id,
      });
      const isStale =
        (!check.ok &&
          (check.staleRule ||
            check.code.startsWith('maintenance_rule_') ||
            check.code.startsWith('maintenance_ci_'))) ||
        (failure instanceof Fault &&
          (!!failure.descriptor?.code?.startsWith('maintenance_rule_') ||
            !!failure.descriptor?.code?.startsWith('maintenance_ci_')));
      const executionCode = !check.ok
        ? check.code
        : failure instanceof Fault
          ? failure.descriptor?.code
          : undefined;
      this.store.transaction(() => {
        this.store.put('maintenanceObservation', observation.id, {
          ...observation,
          execution: isStale ? 'held_stale' : 'unavailable',
          executionReason: isStale
            ? (!check.ok ? check.reason : redact(String(failure)))
            : failure
              ? redact(String(failure))
              : 'PM 回合未记录任务、澄清或明确无需行动决定',
          ...(executionCode ? { executionCode } : {}),
          updatedAt: now(),
        });
      });
    }
  }

  cancelClarification(clarification: { id: string; sourceMessageId: string; taskId?: string }) {
    if (clarification.taskId) return;
    const at = now();
    for (const observation of this.store.list('maintenanceObservation')) {
      if (
        observation.execution === 'awaiting_decision' &&
        observation.taskIds.length === 0 &&
        (observation.clarificationId === clarification.id ||
          observation.messageId === clarification.sourceMessageId)
      ) {
        this.store.put('maintenanceObservation', observation.id, {
          ...observation,
          execution: 'no_action',
          executionReason: '用户已取消范围确认',
          updatedAt: at,
        });
      }
    }
  }

  queueReply(
    observationId: string,
    target: { kind: 'issue' | 'pr'; number: number },
    purpose: MaintenanceReplyPurpose,
    text: string,
  ): MaintenanceReply {
    const observation = this.store.get('maintenanceObservation', observationId);
    if (!observation) throw new Fault('维护观察记录不存在', 404);
    const candidate = this.store.get('maintenanceCandidate', observation.candidateId);
    if (!candidate) throw new Fault('维护候选记录不存在', 404);
    const candidateKey = maintenanceCandidateKey(candidate);
    const semantic =
      purpose.kind === 'outcome'
        ? `outcome:${purpose.taskId}`
        : purpose.kind === 'question'
          ? `question:${purpose.clarificationId}`
          : `no_action:${observationId}`;
    const replyId = identity(`${observation.repoId}:${candidateKey}:${semantic}`);
    const existing = this.store.get('maintenanceReply', replyId);
    if (existing) return existing;
    const reply: MaintenanceReply = {
      id: replyId,
      observationId,
      candidateId: candidate.id,
      candidateKey,
      authorizationVersionId: observation.authorizationVersionId,
      projectId: observation.projectId,
      repoId: observation.repoId,
      ...(purpose.kind === 'outcome' ? { taskId: purpose.taskId } : {}),
      targetKind: target.kind,
      targetNumber: target.number,
      purpose,
      body: `${redact(text)}\n\n<!-- phantom-maintenance-reply:${replyId} -->`,
      state: { status: 'queued' },
      createdAt: now(),
    };
    this.store.transaction(() => this.store.put('maintenanceReply', replyId, reply));
    return reply;
  }

  outcome(task: Task, text: string) {
    if (!task.maintenanceOrigin || task.stage !== 'done' || !task.completion) return;
    const auth = task.maintenanceOrigin;
    if (auth.kind === 'issue' && auth.issue) {
      this.queueReply(
        auth.observationId,
        { kind: 'issue', number: auth.issue.number },
        { kind: 'outcome', taskId: task.id },
        text,
      );
      return;
    }
    // Default-branch CI (#109): reply on tracking Issue or delivery PR (including PR #116 no-Issue mode).
    const prNumber = taskDeliveryPR(task);
    const number = task.issue ?? prNumber;
    if (auth.kind === 'ci' && number !== undefined) {
      this.queueReply(
        auth.observationId,
        { kind: task.issue ? 'issue' : 'pr', number },
        { kind: 'outcome', taskId: task.id },
        text,
      );
    }
  }

  private assertReply(reply: MaintenanceReply) {
    const observation = this.store.get('maintenanceObservation', reply.observationId);
    if (!observation || !observation.messageId) throw new Fault('维护回复来源不可用', 409);
    const { maintenance } = this.store.sourceAuthority(
      observation.messageId,
      reply.projectId,
      reply.repoId,
    );
    if (!maintenance || maintenance.observation.id !== reply.observationId)
      throw new Fault('维护回复授权绑定不一致', 409);
    this.store.assertMaintenanceAuthority(maintenance.auth, 'external_write', {
      taskId: reply.taskId,
    });
    if (reply.purpose.kind === 'outcome') {
      const task = this.store.task(reply.purpose.taskId);
      if (
        task.stage !== 'done' ||
        !task.completion ||
        task.maintenanceOrigin?.observationId !== observation.id ||
        observation.execution !== 'accepted' ||
        (task.control === 'paused' && !isExternalDelivery(task))
      )
        throw new Fault('维护任务尚未完整交付，不能发送完成回复', 409);
      const expectedTargetKind: 'issue' | 'pr' =
        maintenance.auth.kind === 'issue' ? 'issue' : task.issue ? 'issue' : 'pr';
      const expectedTarget =
        maintenance.auth.kind === 'issue'
          ? maintenance.auth.issue?.number
          : (task.issue ?? taskDeliveryPR(task));
      if (
        expectedTargetKind !== reply.targetKind ||
        expectedTarget !== reply.targetNumber ||
        task.repoId !== reply.repoId
      )
        throw new Fault('维护回复目标绑定不一致', 409);
    }
  }

  async sendReply(replyId: string) {
    const reply = this.store.get('maintenanceReply', replyId);
    if (!reply || reply.state.status === 'sent' || reply.state.status === 'unavailable') return;
    try {
      this.assertReply(reply);
      const result = await this.github.deliverMaintenanceReply(reply, () =>
        this.assertReply(reply),
      );
      this.store.transaction(() =>
        this.store.put('maintenanceReply', reply.id, {
          ...reply,
          state: { status: 'sent', url: result.html_url, sentAt: now() },
        }),
      );
    } catch (error) {
      const operation = this.store.get('operation', `maintenance-reply:${reply.id}`);
      const heldBeforeWrite =
        (!operation || !['pending', 'uncertain'].includes(operation.status)) &&
        (this.store.project(reply.projectId).admissionPaused ||
          !this.store.repo(reply.repoId).authorized ||
          (error instanceof Fault &&
            (!!error.descriptor?.code?.startsWith('maintenance_') || isSandboxHoldFault(error))) ||
          (reply.purpose.kind === 'outcome' &&
            this.store.task(reply.purpose.taskId).control === 'paused' &&
            !isExternalDelivery(this.store.task(reply.purpose.taskId))));
      if (heldBeforeWrite) return;
      this.store.transaction(() =>
        this.store.put('maintenanceReply', reply.id, {
          ...reply,
          state: {
            status:
              operation && ['pending', 'uncertain'].includes(operation.status)
                ? 'uncertain'
                : 'unavailable',
            reason: redact(String(error)),
          },
        }),
      );
    }
  }

  async reconcileReply(repoId: string, observationId: string) {
    const detail = this.detail(repoId, observationId);
    for (const reply of detail.replies.filter((item) => item.state.status === 'uncertain')) {
      try {
        this.assertReply(reply);
        await this.github.reconcileMaintenanceReply(reply);
        await this.sendReply(reply.id);
      } catch (error) {
        this.store.transaction(() =>
          this.store.put('maintenanceReply', reply.id, {
            ...reply,
            state: { status: 'uncertain', reason: redact(String(error)) },
          }),
        );
      }
    }
    return this.detail(repoId, observationId);
  }

  async retry(repoId: string, observationId: string) {
    const detail = this.detail(repoId, observationId);
    const retryable = detail.replies.filter((reply) => {
      if (reply.state.status !== 'unavailable') return false;
      const op = this.store.get('operation', `maintenance-reply:${reply.id}`);
      return !op || op.status === 'failed';
    });
    if (retryable.length) {
      this.store.transaction(() => {
        for (const reply of retryable) {
          this.assertReply(reply);
          this.store.put('maintenanceReply', reply.id, { ...reply, state: { status: 'queued' } });
        }
      });
      for (const reply of retryable) await this.sendReply(reply.id);
      return this.detail(repoId, observationId);
    }
    if (detail.observation.execution !== 'unavailable')
      throw new Fault('仅可重试判断不可用的维护观察', 409);
    const auth = this.authorizationFor(detail.rule, detail.candidate, detail.observation);
    this.store.assertMaintenanceAuthority(auth, 'assess', {
      sourceMessageId: detail.observation.messageId,
    });
    await assertSandboxForExecution(this.store.repo(repoId), {
      isAutoMaintenance: true,
      probe: this.sandboxProbe,
    });
    this.store.transaction(() => {
      if (detail.observation.messageId) {
        this.store.sourceAuthority(
          detail.observation.messageId,
          detail.observation.projectId,
          detail.observation.repoId,
        );
        this.store.put('maintenanceObservation', detail.observation.id, {
          ...detail.observation,
          execution: 'assessing',
          executionReason: undefined,
          updatedAt: now(),
        });
        this.store.updateMessage(detail.observation.messageId, {
          status: 'queued',
          draftStatus: 'queued',
        });
      } else {
        this.store.put('maintenanceObservation', detail.observation.id, {
          ...detail.observation,
          execution: 'queued',
          executionReason: undefined,
          updatedAt: now(),
        });
      }
    });
    await this.pump(false);
    return this.detail(repoId, observationId);
  }

  pump(scan = true): Promise<void> {
    if (this.pumping) return this.pumping;
    const job = this.runPump(scan);
    this.pumping = job;
    void job
      .finally(() => {
        if (this.pumping === job) this.pumping = undefined;
      })
      .catch(() => {});
    return job;
  }

  private async runPump(scan: boolean) {
    if (scan && Date.now() >= this.nextScan) {
      this.nextScan = Date.now() + 60_000;
      const repoIds = new Set(this.store.list('maintenanceRule').map((rule) => rule.repoId));
      await Promise.all([...repoIds].map((repoId) => this.refresh(repoId).catch(() => {})));
    }
    if (this.chat) {
      for (const observation of this.store.list('maintenanceObservation')) {
        if (this.store.project(observation.projectId).admissionPaused) continue;
        if (observation.execution !== 'queued' && observation.execution !== 'assessing') continue;
        const repo = this.store.repo(observation.repoId);
        try {
          await assertSandboxForExecution(repo, {
            isAutoMaintenance: true,
            probe: this.sandboxProbe,
          });
        } catch (error) {
          if (isSandboxHoldFault(error)) {
            this.store.transaction(() => {
              const latest = this.store.get('maintenanceObservation', observation.id);
              if (!latest || !['queued', 'assessing'].includes(latest.execution)) return;
              this.store.put('maintenanceObservation', latest.id, {
                ...latest,
                execution: 'unavailable',
                executionCode: error.descriptor?.code,
                executionReason: error.message,
                updatedAt: now(),
              });
            });
            continue;
          }
          throw error;
        }
        const message = this.dispatchMessage(observation.id);
        if (!message) continue;
        const recovery = this.store
          .list('recovery')
          .some((item) => item.sourceMessageId === message.id && item.status === 'pending');
        if (recovery || message.status === 'running') continue;
        if (message.status === 'completed' || message.status === 'failed') {
          this.settle(message, message.status === 'failed' ? '判断回合失败，需显式重试' : undefined);
          continue;
        }
        try {
          await this.chat(message);
          const latest = this.store.get('message', message.id);
          if (
            latest &&
            ['completed', 'failed'].includes(latest.status ?? '') &&
            !this.store.project(message.projectId).admissionPaused
          )
            this.settle(latest);
        } catch (error) {
          const latest = this.store.get('message', message.id);
          if (latest && ['completed', 'failed'].includes(latest.status ?? ''))
            this.settle(latest, error);
        }
      }
    }
    for (const reply of this.store.list('maintenanceReply')) {
      if (this.store.project(reply.projectId).admissionPaused) continue;
      if (reply.state.status === 'queued' || reply.state.status === 'uncertain')
        await this.sendReply(reply.id);
    }
  }
}
