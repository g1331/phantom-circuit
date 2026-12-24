import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  GitPullRequest,
  PauseCircle,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import {
  CONTROL_PLANE_CHANNELS,
  CONTROL_PLANE_VERDICTS,
  type ControlPlaneAttentionItem,
  type ControlPlaneChannel,
  type ControlPlaneReconcileAction,
  type ControlPlaneReplyStatus,
  type ControlPlaneSnapshot,
  type ControlPlaneVerdict,
} from '../shared/control-plane.ts';
import { hostMessageTemplates, type HostMessageCode } from '../shared/host-messages.ts';
import { api } from './api.ts';
import { ErrorText } from './error-text.tsx';
import { useLocale } from './locale/provider.tsx';
import { routeHref } from './route.ts';
import { useWhen } from './work-list.tsx';

function verdictTone(verdict: ControlPlaneVerdict): 'success' | 'progress' | 'warning' | 'neutral' {
  switch (verdict) {
    case 'accepted':
      return 'success';
    case 'pending':
      return 'progress';
    case 'refused':
    case 'held':
    case 'unavailable':
      return 'warning';
    case 'no_action':
      return 'neutral';
  }
}

function replyTone(status: ControlPlaneReplyStatus): 'success' | 'progress' | 'warning' | 'neutral' {
  switch (status) {
    case 'sent':
      return 'success';
    case 'queued':
      return 'progress';
    case 'uncertain':
    case 'unavailable':
      return 'warning';
  }
}

function shortSha(value?: string): string {
  return value ? value.slice(0, 7) : '';
}

export function ControlPlanePanel({
  projectId,
  eventId,
  admissionPaused,
  reload,
}: {
  projectId: string;
  eventId?: number;
  admissionPaused?: boolean;
  reload: () => Promise<void>;
}) {
  const { t, host, number, locale } = useLocale();
  const when = useWhen();
  const [channel, setChannel] = useState<ControlPlaneChannel | 'all'>('all');
  const [verdict, setVerdict] = useState<ControlPlaneVerdict | 'all'>('all');
  const [snapshot, setSnapshot] = useState<ControlPlaneSnapshot>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | Error>('');
  const [reconcilingKey, setReconcilingKey] = useState<string>();
  const [actionStatusKey, setActionStatusKey] = useState<'controlPlane.attention.reconciled' | ''>('');

  const load = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      try {
        const params = new URLSearchParams();
        if (channel !== 'all') params.set('channel', channel);
        if (verdict !== 'all') params.set('verdict', verdict);
        const query = params.toString();
        const data = await api<ControlPlaneSnapshot>(
          `/projects/${encodeURIComponent(projectId)}/control-plane${query ? `?${query}` : ''}`,
          undefined,
          'GET',
          signal,
        );
        if (!signal?.aborted) {
          setSnapshot(data);
          setError('');
        }
      } catch (cause) {
        if (!signal?.aborted) {
          setError(cause instanceof Error ? cause : String(cause));
        }
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [projectId, channel, verdict],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, eventId, admissionPaused]);

  async function runReconcile(key: string, action: ControlPlaneReconcileAction) {
    if (reconcilingKey) return;
    setReconcilingKey(key);
    setError('');
    setActionStatusKey('');
    try {
      const endpoint = action.endpoint.startsWith('/api/')
        ? action.endpoint.slice('/api'.length)
        : action.endpoint;
      await api(endpoint, {}, action.method);
      await Promise.all([load(), reload()]);
      setActionStatusKey('controlPlane.attention.reconciled');
    } catch (cause) {
      setError(cause instanceof Error ? cause : String(cause));
    } finally {
      setReconcilingKey(undefined);
    }
  }

  function formatAttentionTitle(item: ControlPlaneAttentionItem): string {
    if (item.kind === 'uncertain_reply') {
      const match = /^(PR|Issue)\s+#(\d+)/.exec(item.title);
      if (match) {
        return t('controlPlane.attention.uncertainReplyTitle', {
          target: `${match[1]} #${match[2]}`,
        });
      }
    }
    if (item.kind === 'clarification' && item.title === '需要产品澄清') {
      return t('actions.clarifications');
    }
    return item.title;
  }

  function formatAttentionReason(item: ControlPlaneAttentionItem): string {
    if (
      item.kind === 'uncertain_reply' &&
      item.reason === '远端回复状态不明确，需要核对后再决定是否重试'
    ) {
      return t('controlPlane.attention.uncertainReplyReason');
    }
    if (item.kind === 'clarification' && item.reason === '等待用户澄清确认') {
      return t('team.request.clarification');
    }
    if (item.code === 'user_paused') return t('work.pausedByYou');
    if (item.code === 'task_paused' && item.reason === '任务已暂停') {
      return t('flow.taskPaused');
    }
    if (item.code === 'repo_unauthorized') {
      return host(item.reason, { code: 'maintenance_repo_unauthorized' });
    }
    if (
      item.code &&
      Object.hasOwn(hostMessageTemplates[locale], item.code as HostMessageCode)
    ) {
      return host(item.reason, { code: item.code });
    }
    return host(item.reason);
  }

  const summary = snapshot?.summary;

  return (
    <div className="control-plane-workspace" data-control-plane-project={projectId}>
      <header className="cp-header">
        <div className="cp-header-title">
          <div className="cp-heading-row">
            <ShieldCheck size={22} aria-hidden="true" />
            <h1>{t('controlPlane.title')}</h1>
            {summary?.admissionPaused && (
              <span className="record-result tone-warning cp-paused-badge" data-admission-paused="true">
                <PauseCircle size={13} aria-hidden="true" />
                {t('controlPlane.summary.admissionPaused')}
              </span>
            )}
          </div>
          <p className="muted">{t('controlPlane.subtitle')}</p>
        </div>
        <div className="cp-header-actions">
          <button
            type="button"
            className="secondary-button"
            disabled={loading}
            onClick={() => void load()}
          >
            <RefreshCw size={14} className={loading ? 'spinning' : undefined} aria-hidden="true" />
            {t('controlPlane.refresh')}
          </button>
          <a className="secondary-button" href={routeHref({ page: 'home', projectId })}>
            {t('flow.title')}
          </a>
        </div>
      </header>

      {error && (
        <div className="error-inline" role="alert">
          <ErrorText error={error} />
        </div>
      )}
      {actionStatusKey && (
        <p className="check-ok cp-action-status" role="status">
          {t(actionStatusKey)}
        </p>
      )}

      {summary && (
        <section
          className="cp-summary-bar"
          aria-label={t('controlPlane.summaryLabel')}
        >
          <div className={`cp-stat ${summary.attentionCount > 0 ? 'tone-warning' : ''}`}>
            <strong>{number(summary.attentionCount)}</strong>
            <span>{t('controlPlane.summary.attention')}</span>
          </div>
          <div className={`cp-stat ${summary.activeWorkCount > 0 ? 'tone-progress' : ''}`}>
            <strong>{number(summary.activeWorkCount)}</strong>
            <span>{t('controlPlane.summary.activeWork')}</span>
          </div>
          <div className={`cp-stat ${summary.uncertainReplyCount > 0 ? 'tone-warning' : ''}`}>
            <strong>{number(summary.uncertainReplyCount)}</strong>
            <span>{t('controlPlane.summary.uncertainReplies')}</span>
          </div>
          <div className="cp-stat">
            <strong>{number(summary.activeRuleCount)}</strong>
            <span>{t('controlPlane.summary.activeRules')}</span>
          </div>
          <div className={`cp-stat ${summary.deliveredCount > 0 ? 'tone-success' : ''}`}>
            <strong>{number(summary.deliveredCount)}</strong>
            <span>{t('controlPlane.summary.delivered')}</span>
          </div>
        </section>
      )}

      <section className="cp-filters" aria-label={t('controlPlane.filterChannel')}>
        <div className="cp-filter-group" role="group" aria-label={t('controlPlane.filterChannel')}>
          <button
            type="button"
            aria-pressed={channel === 'all'}
            onClick={() => setChannel('all')}
          >
            {t('controlPlane.channel.all')}
          </button>
          {CONTROL_PLANE_CHANNELS.map((item) => (
            <button
              key={item}
              type="button"
              aria-pressed={channel === item}
              onClick={() => setChannel(item)}
            >
              {t(`controlPlane.channel.${item}`)}
            </button>
          ))}
        </div>
        <div className="cp-filter-group" role="group" aria-label={t('controlPlane.filterVerdict')}>
          <button
            type="button"
            aria-pressed={verdict === 'all'}
            onClick={() => setVerdict('all')}
          >
            {t('controlPlane.verdict.all')}
          </button>
          {CONTROL_PLANE_VERDICTS.map((item) => (
            <button
              key={item}
              type="button"
              aria-pressed={verdict === item}
              onClick={() => setVerdict(item)}
            >
              {t(`controlPlane.verdict.${item}`)}
            </button>
          ))}
        </div>
      </section>

      {!snapshot && loading ? (
        <p role="status" className="muted">
          {t('connection.loading')}
        </p>
      ) : snapshot ? (
        <div className="cp-sections">
          <section
            className="cp-section"
            data-cp-section="attention"
            aria-label={t('controlPlane.attention.title')}
          >
            <header className="cp-section-head">
              <h2>
                <AlertTriangle size={16} aria-hidden="true" />
                {t('controlPlane.attention.title')}
              </h2>
              <span className="section-count">{number(snapshot.attention.length)}</span>
            </header>
            {snapshot.attention.length === 0 ? (
              <p className="muted">{t('controlPlane.attention.empty')}</p>
            ) : (
              <ul className="cp-card-list">
                {snapshot.attention.map((item) => {
                  const clarificationId = item.id.startsWith('clarification:')
                    ? item.id.slice('clarification:'.length)
                    : undefined;
                  const reconcileKey = `attention:${item.id}`;
                  return (
                    <li
                      key={item.id}
                      className={`cp-card severity-${item.severity}`}
                      data-attention-kind={item.kind}
                    >
                      <div className="cp-card-top">
                        <div className="cp-badges">
                          <span
                            className={`record-result tone-${item.severity === 'high' ? 'warning' : 'neutral'}`}
                          >
                            {t(`controlPlane.attention.kind.${item.kind}`)}
                          </span>
                          {item.channel && (
                            <span className="capability-tag">
                              {t(`controlPlane.channel.${item.channel}`)}
                            </span>
                          )}
                        </div>
                        <time dateTime={item.at} title={item.at}>
                          {when(item.at)}
                        </time>
                      </div>
                      <strong className="cp-card-title">{formatAttentionTitle(item)}</strong>
                      <p className="cp-card-reason">{formatAttentionReason(item)}</p>
                      <div className="cp-card-actions">
                        {item.reconcileAction && (
                          <button
                            type="button"
                            className="secondary-button"
                            disabled={Boolean(reconcilingKey)}
                            onClick={() => void runReconcile(reconcileKey, item.reconcileAction!)}
                          >
                            {reconcilingKey === reconcileKey
                              ? t('controlPlane.attention.reconciling')
                              : t('flow.reconcile')}
                          </button>
                        )}
                        {clarificationId && (
                          <a
                            className="secondary-button"
                            href={routeHref({
                              page: 'conversation',
                              projectId,
                              view: clarificationId,
                            })}
                          >
                            {t('brief.inConversation')}
                          </a>
                        )}
                        {item.taskId && (
                          <a
                            className="text-button"
                            href={routeHref({ page: 'task', projectId, taskId: item.taskId })}
                          >
                            {t('flow.details')}
                          </a>
                        )}
                        {item.url && (
                          <a href={item.url} target="_blank" rel="noreferrer">
                            {t('flow.sourceOpen')} <ArrowUpRight size={13} aria-hidden="true" />
                          </a>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section
            className="cp-section"
            data-cp-section="ingress"
            aria-label={t('controlPlane.ingress.title')}
          >
            <header className="cp-section-head">
              <h2>{t('controlPlane.ingress.title')}</h2>
              <span className="section-count">{number(snapshot.ingress.length)}</span>
            </header>
            {snapshot.ingress.length === 0 ? (
              <p className="muted">{t('controlPlane.ingress.empty')}</p>
            ) : (
              <ul className="cp-card-list">
                {snapshot.ingress.map((item) => (
                  <li
                    key={`${item.channel}:${item.id}`}
                    className="cp-card"
                    data-ingress-id={item.id}
                    data-channel={item.channel}
                    data-verdict={item.verdict}
                  >
                    <div className="cp-card-top">
                      <div className="cp-badges">
                        <span className="capability-tag">
                          {t(`controlPlane.channel.${item.channel}`)}
                        </span>
                        <span className={`record-result tone-${verdictTone(item.verdict)}`}>
                          {t(`controlPlane.verdict.${item.verdict}`)}
                        </span>
                        {item.replyStatus && (
                          <span className={`record-result tone-${replyTone(item.replyStatus)}`}>
                            {t(`controlPlane.replyStatus.${item.replyStatus}`)}
                          </span>
                        )}
                      </div>
                      <time dateTime={item.at} title={item.at}>
                        {when(item.at)}
                      </time>
                    </div>
                    <strong className="cp-card-title">{item.title}</strong>
                    <div className="cp-meta-row">
                      <span>
                        {t('controlPlane.ingress.policy')}: <code>{item.policyBasis}</code>
                      </span>
                      <span>
                        {t('controlPlane.ingress.actor')}: {item.actor}
                      </span>
                      {item.delegationMode && (
                        <span className="capability-tag">
                          {t(
                            item.delegationMode === 'host_collaborations'
                              ? 'controlPlane.delegation.host_collaborations_short'
                              : 'controlPlane.delegation.harness_native',
                          )}
                        </span>
                      )}
                    </div>
                    <div className="cp-card-actions">
                      {item.linkedTaskId && (
                        <a
                          className="text-button"
                          href={routeHref({ page: 'task', projectId, taskId: item.linkedTaskId })}
                        >
                          {t('flow.details')}
                          {item.linkedTaskStage ? ` · ${t(`stage.${item.linkedTaskStage}`)}` : ''}
                        </a>
                      )}
                      {item.url && (
                        <a href={item.url} target="_blank" rel="noreferrer">
                          {t('flow.sourceOpen')} <ArrowUpRight size={13} aria-hidden="true" />
                        </a>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section
            className="cp-section"
            data-cp-section="replies"
            aria-label={t('controlPlane.replies.title')}
          >
            <header className="cp-section-head">
              <h2>{t('controlPlane.replies.title')}</h2>
              <span className="section-count">{number(snapshot.replies.length)}</span>
            </header>
            {snapshot.replies.length === 0 ? (
              <p className="muted">{t('controlPlane.replies.empty')}</p>
            ) : (
              <ul className="cp-card-list">
                {snapshot.replies.map((reply) => {
                  const targetLabel = `${reply.targetKind === 'pr' ? 'PR' : 'Issue'} #${reply.targetNumber}`;
                  const reconcileKey = `reply:${reply.channel}:${reply.id}`;
                  return (
                    <li
                      key={`${reply.channel}:${reply.id}`}
                      className="cp-card"
                      data-reply-id={reply.id}
                      data-reply-status={reply.status}
                    >
                      <div className="cp-card-top">
                        <div className="cp-badges">
                          <span className="capability-tag">
                            {t(`controlPlane.channel.${reply.channel}`)}
                          </span>
                          <span className={`record-result tone-${replyTone(reply.status)}`}>
                            {t(`controlPlane.replyStatus.${reply.status}`)}
                          </span>
                          <strong>{targetLabel}</strong>
                        </div>
                        <time dateTime={reply.at} title={reply.at}>
                          {when(reply.at)}
                        </time>
                      </div>
                      {reply.reason && <p className="cp-card-reason">{host(reply.reason)}</p>}
                      <div className="cp-card-actions">
                        {reply.reconcileAction && (
                          <button
                            type="button"
                            className="secondary-button"
                            disabled={Boolean(reconcilingKey)}
                            onClick={() =>
                              void runReconcile(reconcileKey, reply.reconcileAction!)
                            }
                          >
                            {reconcilingKey === reconcileKey
                              ? t('controlPlane.attention.reconciling')
                              : t('flow.reconcile')}
                          </button>
                        )}
                        {reply.taskId && (
                          <a
                            className="text-button"
                            href={routeHref({ page: 'task', projectId, taskId: reply.taskId })}
                          >
                            {t('flow.details')}
                          </a>
                        )}
                        {reply.url && (
                          <a href={reply.url} target="_blank" rel="noreferrer">
                            {t('flow.sourceOpen')} <ArrowUpRight size={13} aria-hidden="true" />
                          </a>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section
            className="cp-section"
            data-cp-section="receipts"
            aria-label={t('controlPlane.receipts.title')}
          >
            <header className="cp-section-head">
              <h2>
                <CheckCircle2 size={16} aria-hidden="true" />
                {t('controlPlane.receipts.title')}
              </h2>
              <span className="section-count">{number(snapshot.receipts.length)}</span>
            </header>
            {snapshot.receipts.length === 0 ? (
              <p className="muted">{t('controlPlane.receipts.empty')}</p>
            ) : (
              <ul className="cp-card-list">
                {snapshot.receipts.map((receipt) => (
                  <li
                    key={receipt.taskId}
                    className="cp-card"
                    data-receipt-task-id={receipt.taskId}
                  >
                    <div className="cp-card-top">
                      <div className="cp-badges">
                        <span className="capability-tag">
                          {t(`controlPlane.channel.${receipt.channel}`)}
                        </span>
                        <span className="record-result tone-delivery">
                          {t(
                            receipt.completionSource === 'external'
                              ? 'controlPlane.receipts.externalDelivery'
                              : 'controlPlane.receipts.hostDelivery',
                          )}
                        </span>
                        <span className="capability-tag">
                          {receipt.delegation.mode === 'host_collaborations'
                            ? t('controlPlane.delegation.host_collaborations', {
                                completed: receipt.delegation.completedCollaborationCount,
                                total: receipt.delegation.hostCollaborationCount,
                              })
                            : t('controlPlane.delegation.harness_native')}
                        </span>
                        {receipt.replyStatus && (
                          <span className={`record-result tone-${replyTone(receipt.replyStatus)}`}>
                            {t(`controlPlane.replyStatus.${receipt.replyStatus}`)}
                          </span>
                        )}
                      </div>
                      <time dateTime={receipt.completedAt} title={receipt.completedAt}>
                        {when(receipt.completedAt)}
                      </time>
                    </div>
                    <a
                      className="cp-receipt-title"
                      href={routeHref({ page: 'task', projectId, taskId: receipt.taskId })}
                    >
                      {receipt.title}
                    </a>
                    <div className="cp-meta-row">
                      {(receipt.head || receipt.deliveryCommit) && (
                        <span>
                          {t('controlPlane.receipts.revision')}:{' '}
                          <code>
                            {shortSha(receipt.deliveryCommit ?? receipt.head)}
                            {receipt.base ? ` ← ${shortSha(receipt.base)}` : ''}
                          </code>
                        </span>
                      )}
                      <span>
                        {t('controlPlane.receipts.checks', {
                          passed: receipt.verificationSummary.passed,
                          total: receipt.verificationSummary.total,
                        })}
                      </span>
                      <span>
                        {t('controlPlane.receipts.reviews', {
                          approved: receipt.reviewSummary.approved,
                          total: receipt.reviewSummary.total,
                        })}
                        {receipt.reviewSummary.axes.length
                          ? ` (${receipt.reviewSummary.axes.join(', ')})`
                          : ''}
                      </span>
                    </div>
                    <div className="cp-card-actions">
                      {receipt.pr !== undefined &&
                        (receipt.prUrl ? (
                          <a href={receipt.prUrl} target="_blank" rel="noreferrer">
                            <GitPullRequest size={13} aria-hidden="true" />
                            PR #{receipt.pr} <ArrowUpRight size={13} aria-hidden="true" />
                          </a>
                        ) : (
                          <span>PR #{receipt.pr}</span>
                        ))}
                      {receipt.issue !== undefined &&
                        (receipt.issueUrl ? (
                          <a href={receipt.issueUrl} target="_blank" rel="noreferrer">
                            Issue #{receipt.issue} <ArrowUpRight size={13} aria-hidden="true" />
                          </a>
                        ) : (
                          <span>Issue #{receipt.issue}</span>
                        ))}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      ) : null}
    </div>
  );
}
