import { useState } from 'react';
import type {
  MaintenanceDetail,
  MaintenanceExecutionState,
  MaintenanceKind,
  MaintenanceObservation,
  MaintenancePage,
} from '../shared/maintenance.ts';
import { api } from './api.ts';
import type { createLocale } from './locale/core.ts';
import { useLocale } from './locale/provider.tsx';
import { useWhen } from './work-list.tsx';
import { routeHref } from './route.ts';
import { maintenanceModeKey } from './maintenance-rule-form.tsx';

function executionTone(execution: MaintenanceExecutionState, wouldAccept: boolean) {
  if (execution === 'observation_only') return wouldAccept ? 'success' : 'neutral';
  if (execution === 'accepted') return 'success';
  if (execution === 'queued' || execution === 'assessing') return 'progress';
  if (execution === 'no_action') return 'neutral';
  return 'warning';
}

function replyTone(status: 'queued' | 'sent' | 'uncertain' | 'unavailable') {
  if (status === 'sent') return 'success';
  if (status === 'queued') return 'neutral';
  return 'warning';
}

type Copy = ReturnType<typeof createLocale>;

function localizeJudgment(
  judgment: MaintenanceObservation['judgments'][number],
  t: Copy['t'],
): string {
  switch (judgment.code) {
    case 'selector_label':
      return t('maintenance.judgment.selector_label', {
        selector: String(judgment.params?.selector ?? ''),
      });
    case 'selector_workflow':
      return t('maintenance.judgment.selector_workflow', {
        selector: String(judgment.params?.selector ?? ''),
      });
    case 'minimum_age':
      return t('maintenance.judgment.minimum_age', {
        minutes: Number(judgment.params?.minutes ?? 0),
      });
    case 'human_external':
      return t('maintenance.judgment.human_external');
    case 'no_existing_work':
      return t('maintenance.judgment.no_existing_work');
    case 'no_bound_pr':
      return t('maintenance.judgment.no_bound_pr');
    case 'no_explicit_intake':
      return t('maintenance.judgment.no_explicit_intake');
    case 'ci_head_fresh':
      return t('maintenance.judgment.ci_head_fresh');
    default:
      break;
  }
  const labelMatch = judgment.condition.match(/^匹配标签：(.+)$/);
  if (labelMatch) return t('maintenance.judgment.selector_label', { selector: labelMatch[1] });
  const workflowMatch = judgment.condition.match(/^匹配工作流：(.+)$/);
  if (workflowMatch)
    return t('maintenance.judgment.selector_workflow', { selector: workflowMatch[1] });
  const ageMatch = judgment.condition.match(/^来源已等待至少 (\d+) 分钟$/);
  if (ageMatch) return t('maintenance.judgment.minimum_age', { minutes: Number(ageMatch[1]) });
  if (judgment.condition === '来源活动由外部人类发起且没有宿主标记')
    return t('maintenance.judgment.human_external');
  if (judgment.condition === '没有已有工作关联')
    return t('maintenance.judgment.no_existing_work');
  if (judgment.condition === '没有关联 PR 的 CI') return t('maintenance.judgment.no_bound_pr');
  if (judgment.condition === '显式请求继续由原接收入口处理')
    return t('maintenance.judgment.no_explicit_intake');
  if (judgment.condition === '失败提交仍是默认分支最新提交')
    return t('maintenance.judgment.ci_head_fresh');
  return judgment.condition;
}

function localizeHold(reason: string, t: Copy['t']): string {
  if (reason === '用户已暂停团队接收') return t('maintenance.hold.admissionPaused');
  const userPaused = reason.match(/^用户已暂停关联工作：(.+)$/);
  if (userPaused) return t('maintenance.hold.userPausedWork', { title: userPaused[1] });
  const paused = reason.match(/^关联工作已暂停：(.+)$/);
  if (paused) return t('maintenance.hold.pausedWork', { title: paused[1] });
  if (reason === '仓库尚未授权') return t('maintenance.hold.unauthorized');
  if (reason === '该候选已有进行中的自动维护') return t('maintenance.hold.competing');
  if (reason === '默认分支已推进到新提交') return t('maintenance.hold.ciHeadMoved');
  if (reason === '候选 Issue 缺少远端节点身份') return t('maintenance.hold.missingIssueNode');
  if (reason === '候选 Issue 发起者不是已核实的人类用户')
    return t('maintenance.hold.nonHumanActor');
  if (reason === '候选 CI 缺少必要工作流或提交身份') return t('maintenance.hold.missingCiIdentity');
  return reason;
}

function localizeRecommendation(
  observation: MaintenanceObservation,
  candidate: MaintenancePage['observations'][number]['candidate'],
  t: Copy['t'],
): string {
  if (
    !observation.wouldAccept &&
    observation.recommendation === '保留来源记录；先处理未满足的条件或沿已有工作继续。'
  )
    return t('maintenance.recommendDecline');
  if (observation.wouldAccept) {
    if (candidate.kind === 'issue' && candidate.issue !== undefined)
      return t('maintenance.recommendIssue', {
        issue: candidate.issue,
        title: candidate.title,
        scope: observation.proposedScope,
      });
    if (candidate.kind === 'ci' && candidate.head)
      return t('maintenance.recommendCi', {
        title: candidate.title,
        head: candidate.head.slice(0, 7),
        scope: observation.proposedScope,
      });
  }
  return observation.recommendation;
}

function localizeExecutionReason(
  observation: MaintenanceObservation,
  t: Copy['t'],
  host: Copy['host'],
): string | undefined {
  const reason = observation.executionReason;
  if (!reason) return undefined;
  if (observation.executionCode) return host(reason, { code: observation.executionCode });
  if (reason === '维护规则已更新，旧版本判断已失效')
    return host(reason, { code: 'maintenance_rule_version_stale' });
  if (reason === 'PM 回合未记录任务、澄清或明确无需行动决定')
    return t('maintenance.reason.pmNoDecision');
  if (reason === '用户已取消范围确认') return t('maintenance.reason.userCancelledClarification');
  if (reason === '多个独立交付需要先确认范围')
    return t('maintenance.reason.multipleDeliverables');
  return host(reason);
}

export function MaintenanceObservationRow({
  record,
  currentVersion,
  automaticKinds = ['issue', 'ci'],
  onChanged,
}: {
  record: MaintenancePage['observations'][number];
  currentVersion?: number;
  automaticKinds?: readonly MaintenanceKind[];
  onChanged?: () => Promise<void>;
}) {
  const { t, host } = useLocale();
  const when = useWhen();
  const [detail, setDetail] = useState<MaintenanceDetail>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function load(force = false) {
    if ((!force && detail) || busy) return;
    setBusy(true);
    try {
      setDetail(
        await api<MaintenanceDetail>(
          `/repos/${record.repoId}/maintenance/observations/${record.id}`,
        ),
      );
      setError('');
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }
  async function act(action: 'retry' | 'reconcile-reply') {
    if (busy) return;
    setBusy(true);
    try {
      const updated = await api<MaintenanceDetail>(
        `/repos/${record.repoId}/maintenance/observations/${record.id}/${action}`,
        {},
        'POST',
      );
      setDetail(updated);
      setError('');
      await onChanged?.();
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }
  const observation = detail?.observation ?? record;
  const candidate = detail?.candidate ?? record.candidate;
  const linkedWork = detail?.linkedWork ?? record.linkedWork;
  const replies = detail?.replies ?? record.replies ?? [];
  const latestReply = replies.at(-1);
  const candidateTag =
    candidate.kind === 'issue'
      ? `Issue #${candidate.issue ?? candidate.nativeId}`
      : `CI · ${candidate.branch ?? ''} ${candidate.head?.slice(0, 7) ?? ''}`.trim();
  const statusLabel =
    observation.execution === 'observation_only'
      ? t(observation.wouldAccept ? 'maintenance.accept' : 'maintenance.decline')
      : t(`maintenance.execution.${observation.execution}`);
  const executionReason = localizeExecutionReason(observation, t, host);
  return (
    <details
      className="maintenance-observation"
      data-observation-id={record.id}
      onToggle={(event) => {
        if (event.currentTarget.open) void load();
      }}
    >
      <summary>
        <span className="record-result tone-neutral">{candidateTag}</span>
        <strong>{candidate.title}</strong>
        {candidate.kind === 'ci' && candidate.conclusion && (
          <span className="record-result tone-warning">{candidate.conclusion}</span>
        )}
        <span
          className={`record-result tone-${executionTone(observation.execution, observation.wouldAccept)}`}
        >
          {statusLabel}
        </span>
        {latestReply && (
          <span className={`record-result tone-${replyTone(latestReply.state.status)}`}>
            {t(`flow.reply.${latestReply.state.status}`)}
          </span>
        )}
        <time dateTime={observation.createdAt}>{when(observation.createdAt)}</time>
      </summary>
      <p className="maintenance-meta">
        {t(`maintenance.execution.${observation.execution}`)} · v{observation.policyVersion}
        {currentVersion !== observation.policyVersion && ` · ${t('maintenance.stale')}`}
      </p>
      {executionReason && <p className="maintenance-meta">{executionReason}</p>}
      <a href={candidate.url} target="_blank" rel="noreferrer">
        {candidate.url}
      </a>
      {error && (
        <p className="error-inline" role="alert">
          {host(error)}
          <button disabled={busy} onClick={() => void load(true)}>
            {t('flow.sync')}
          </button>
        </p>
      )}
      {candidate.kind === 'ci' && (
        <div className="maintenance-work-card">
          <h4>{t('maintenance.ciDetails')}</h4>
          <dl className="maintenance-dl">
            <div>
              <dt>{t('maintenance.ciWorkflow')}</dt>
              <dd>
                {candidate.title}
                {candidate.workflowId !== undefined && ` (#${candidate.workflowId})`}
              </dd>
            </div>
            <div>
              <dt>{t('maintenance.ciRun')}</dt>
              <dd>
                <a href={candidate.url} target="_blank" rel="noreferrer">
                  #{candidate.nativeId}
                </a>
                {candidate.runAttempt !== undefined &&
                  ` · ${t('maintenance.ciAttempt', { count: candidate.runAttempt })}`}
              </dd>
            </div>
            {candidate.branch && (
              <div>
                <dt>{t('maintenance.ciBranch')}</dt>
                <dd>
                  <code>{candidate.branch}</code>
                </dd>
              </div>
            )}
            {candidate.head && (
              <div>
                <dt>{t('maintenance.ciCommit')}</dt>
                <dd>
                  <code title={candidate.head}>{candidate.head.slice(0, 7)}</code>
                </dd>
              </div>
            )}
            {candidate.defaultBranchHeadSha &&
              candidate.defaultBranchHeadSha !== candidate.head && (
                <div>
                  <dt>{t('maintenance.ciTipCommit')}</dt>
                  <dd>
                    <code title={candidate.defaultBranchHeadSha}>
                      {candidate.defaultBranchHeadSha.slice(0, 7)}
                    </code>
                  </dd>
                </div>
              )}
            {candidate.conclusion && (
              <div>
                <dt>{t('maintenance.ciConclusion')}</dt>
                <dd>{candidate.conclusion}</dd>
              </div>
            )}
            {candidate.failedJobs && candidate.failedJobs.length > 0 && (
              <div>
                <dt>{t('maintenance.ciFailedJobs')}</dt>
                <dd>
                  {candidate.failedJobs.map((job, index) => (
                    <span key={job.id}>
                      {index > 0 && ' · '}
                      {job.url ? (
                        <a href={job.url} target="_blank" rel="noreferrer">
                          {job.name} ({job.conclusion})
                        </a>
                      ) : (
                        `${job.name} (${job.conclusion})`
                      )}
                    </span>
                  ))}
                </dd>
              </div>
            )}
          </dl>
        </div>
      )}
      <div className="maintenance-work-card">
        <h4>{t('maintenance.authorization')}</h4>
        <dl className="maintenance-dl">
          <div>
            <dt>{t('maintenance.sourceRule')}</dt>
            <dd>
              {detail?.rule.name ?? record.ruleName ?? observation.ruleId} · v
              {observation.policyVersion} ·{' '}
              {t(
                maintenanceModeKey(
                  detail?.rule.mode ?? observation.mode,
                  candidate.kind,
                  automaticKinds,
                ),
              )}
            </dd>
          </div>
          <div>
            <dt>{t('maintenance.authorizationId')}</dt>
            <dd>
              <code>{observation.authorizationVersionId}</code>
            </dd>
          </div>
          <div>
            <dt>{t('maintenance.proposed')}</dt>
            <dd>{observation.proposedScope}</dd>
          </div>
        </dl>
      </div>
      {linkedWork ? (
        <div className="maintenance-work-card">
          <h4>{t('maintenance.work')}</h4>
          <p className="maintenance-meta">
            <a
              href={routeHref({
                page: 'task',
                projectId: observation.projectId,
                taskId: linkedWork.id,
              })}
            >
              {linkedWork.title}
            </a>
            <span className="record-result tone-neutral">{t(`stage.${linkedWork.stage}`)}</span>
            <span
              className={`record-result tone-${
                linkedWork.authorizationStatus === 'held'
                  ? 'warning'
                  : linkedWork.authorizationStatus === 'historical'
                    ? 'delivery'
                    : 'success'
              }`}
            >
              {t(`maintenance.authorization.${linkedWork.authorizationStatus}`)}
            </span>
          </p>
          {linkedWork.authorizationReason && (
            <p className="maintenance-meta">
              {host(
                linkedWork.authorizationReason,
                linkedWork.authorizationCode ? { code: linkedWork.authorizationCode } : undefined,
              )}
            </p>
          )}
          <p className="maintenance-meta">
            <span>{t('maintenance.delivery')}: </span>
            {candidate.kind === 'ci' && linkedWork.issue ? (
              linkedWork.issueUrl ? (
                <a href={linkedWork.issueUrl} target="_blank" rel="noreferrer">
                  {t('maintenance.replyTargetTrackingIssue', { number: linkedWork.issue })}
                </a>
              ) : (
                <span>
                  {t('maintenance.replyTargetTrackingIssue', { number: linkedWork.issue })}
                </span>
              )
            ) : candidate.kind === 'ci' && !linkedWork.issue && linkedWork.pr ? (
              <span>{t('maintenance.noIssueMode')}</span>
            ) : null}
            {candidate.kind === 'ci' && (linkedWork.issue || linkedWork.pr) && linkedWork.pr ? (
              <span> · </span>
            ) : null}
            {linkedWork.prUrl && linkedWork.pr ? (
              <a href={linkedWork.prUrl} target="_blank" rel="noreferrer">
                PR #{linkedWork.pr}
              </a>
            ) : linkedWork.pr ? (
              <span>PR #{linkedWork.pr}</span>
            ) : (
              <span>{t(`stage.${linkedWork.stage}`)}</span>
            )}
            {linkedWork.completion && (
              <span>
                {' · '}
                {t(linkedWork.completion.source === 'external' ? 'flow.external' : 'flow.complete')}
              </span>
            )}
            {linkedWork.control === 'paused' && (
              <span>
                {' · '}
                {linkedWork.pausedByUser
                  ? t('flow.taskPaused')
                  : linkedWork.blocked
                    ? host(linkedWork.blocked, linkedWork.blockedDescriptor)
                    : t('flow.taskPaused')}
              </span>
            )}
          </p>
        </div>
      ) : (
        observation.taskIds.length > 0 && (
          <div className="maintenance-work-card">
            <h4>{t('maintenance.work')}</h4>
            {observation.taskIds.map((taskId) => (
              <a
                key={taskId}
                href={routeHref({
                  page: 'task',
                  projectId: observation.projectId,
                  taskId,
                })}
              >
                {t('maintenance.work')} · {taskId.slice(0, 8)}
              </a>
            ))}
          </div>
        )
      )}
      {(replies.length > 0 || observation.execution === 'accepted') && (
        <div className="maintenance-work-card">
          <h4>
            {t(candidate.kind === 'issue' ? 'maintenance.replyIssue' : 'maintenance.replyCi')}
          </h4>
          {replies.length === 0 ? (
            <p className="muted">{t('maintenance.replyNone')}</p>
          ) : (
            replies.map((reply) => {
              const targetLabel =
                candidate.kind === 'issue'
                  ? t('maintenance.replyTargetOriginalIssue', { number: reply.targetNumber })
                  : reply.targetKind === 'issue'
                    ? t('maintenance.replyTargetTrackingIssue', { number: reply.targetNumber })
                    : t('maintenance.replyTargetPr', { number: reply.targetNumber });
              return (
                <div className="maintenance-reply-row" key={reply.id}>
                  <span className="record-result tone-neutral">{targetLabel}</span>
                  <span className={`record-result tone-${replyTone(reply.state.status)}`}>
                    {t(`flow.reply.${reply.state.status}`)}
                  </span>
                  {reply.state.status === 'sent' && (
                    <a href={reply.state.url} target="_blank" rel="noreferrer">
                      {t('flow.sourceOpen')}
                    </a>
                  )}
                  {'reason' in reply.state && <span>{host(reply.state.reason)}</span>}
                  {reply.state.status === 'uncertain' && (
                    <button
                      className="secondary-button"
                      disabled={busy}
                      onClick={() => void act('reconcile-reply')}
                    >
                      {t('maintenance.reconcileReply')}
                    </button>
                  )}
                  {reply.state.status === 'unavailable' && (
                    <button
                      className="secondary-button"
                      disabled={busy}
                      onClick={() => void act('retry')}
                    >
                      {t('maintenance.retryReply')}
                    </button>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}
      {observation.execution === 'unavailable' && (
        <button className="secondary-button" disabled={busy} onClick={() => void act('retry')}>
          {t('maintenance.retryAssessment')}
        </button>
      )}
      {detail && (
        <>
          <h4>{t('maintenance.reason')}</h4>
          <ul>
            {observation.judgments.map((judgment) => (
              <li key={judgment.condition}>
                <span className={`record-result tone-${judgment.matched ? 'success' : 'warning'}`}>
                  {t(judgment.matched ? 'maintenance.pass' : 'maintenance.fail')}
                </span>{' '}
                {localizeJudgment(judgment, t)}
              </li>
            ))}
          </ul>
          <h4>{t('maintenance.recommendation')}</h4>
          <p>{localizeRecommendation(observation, candidate, t)}</p>
          {observation.holdReasons.length > 0 && (
            <>
              <h4>{t('maintenance.holds')}</h4>
              <ul>
                {observation.holdReasons.map((reason) => (
                  <li key={reason}>{localizeHold(reason, t)}</li>
                ))}
              </ul>
            </>
          )}
          <h4>{t('maintenance.evidence')}</h4>
          <p className="maintenance-body">{detail.candidate.body}</p>
          <pre>{JSON.stringify(detail.candidate.evidence, null, 2)}</pre>
        </>
      )}
    </details>
  );
}
