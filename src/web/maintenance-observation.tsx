import { useState } from 'react';
import type {
  MaintenanceDetail,
  MaintenanceExecutionState,
  MaintenanceKind,
  MaintenancePage,
} from '../shared/maintenance.ts';
import { stageLabels } from '../shared/types.ts';
import { api } from './api.ts';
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

export function MaintenanceObservationRow({
  record,
  currentVersion,
  automaticKinds = ['issue'],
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
  const linkedWork = detail?.linkedWork ?? record.linkedWork;
  const replies = detail?.replies ?? record.replies ?? [];
  const latestReply = replies.at(-1);
  const candidateTag =
    record.candidate.kind === 'issue'
      ? `Issue #${record.candidate.issue ?? record.candidate.nativeId}`
      : `CI · ${record.candidate.branch ?? ''} ${record.candidate.head?.slice(0, 7) ?? ''}`.trim();
  const statusLabel =
    observation.execution === 'observation_only'
      ? t(observation.wouldAccept ? 'maintenance.accept' : 'maintenance.decline')
      : t(`maintenance.execution.${observation.execution}`);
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
        <strong>{record.candidate.title}</strong>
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
      {observation.executionReason && (
        <p className="maintenance-meta">{host(observation.executionReason)}</p>
      )}
      <a href={record.candidate.url} target="_blank" rel="noreferrer">
        {record.candidate.url}
      </a>
      {error && (
        <p className="error-inline" role="alert">
          {host(error)}
          <button disabled={busy} onClick={() => void load(true)}>
            {t('flow.sync')}
          </button>
        </p>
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
                  record.candidate.kind,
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
            <span className="record-result tone-neutral">{stageLabels[linkedWork.stage]}</span>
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
            <p className="maintenance-meta">{host(linkedWork.authorizationReason)}</p>
          )}
          <p className="maintenance-meta">
            <span>{t('maintenance.delivery')}: </span>
            {linkedWork.prUrl && linkedWork.pr ? (
              <a href={linkedWork.prUrl} target="_blank" rel="noreferrer">
                PR #{linkedWork.pr}
              </a>
            ) : (
              <span>{stageLabels[linkedWork.stage]}</span>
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
                  : host(linkedWork.blocked ?? t('flow.taskPaused'))}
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
          <h4>{t('maintenance.reply')}</h4>
          {replies.length === 0 ? (
            <p className="muted">{t('maintenance.replyNone')}</p>
          ) : (
            replies.map((reply) => (
              <div className="maintenance-reply-row" key={reply.id}>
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
                    {t('maintenance.retryAssessment')}
                  </button>
                )}
              </div>
            ))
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
                {judgment.condition}
              </li>
            ))}
          </ul>
          <h4>{t('maintenance.recommendation')}</h4>
          <p>{observation.recommendation}</p>
          {observation.holdReasons.length > 0 && (
            <>
              <h4>{t('maintenance.holds')}</h4>
              <ul>
                {observation.holdReasons.map((reason) => (
                  <li key={reason}>{reason}</li>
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
