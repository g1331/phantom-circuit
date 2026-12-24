import { Github, GitPullRequest, MessageSquare } from 'lucide-react';
import type { Snapshot, Task } from '../shared/types.ts';
import { taskDeliveryPR } from '../shared/task-history.ts';
import { useLocale } from './locale/provider.tsx';
import { useWhen } from './work-list.tsx';
import { useInputSummaries } from './use-input-summaries.ts';
import { routeHref } from './route.ts';
import { workNodes } from './workbench-model.ts';
import { deliveryPRUrl } from './engineering-reference.tsx';
import { eventText } from './event-text.ts';
import { formatExecutionRationale } from './execution-selection.ts';

export function WorkSummary({ task, state }: { task: Task; state: Snapshot }) {
  const copy = useLocale();
  const { t, host } = copy;
  const when = useWhen();
  const summaries = useInputSummaries(
    task.projectId,
    task.issueOrigin ? [task.issueOrigin.inputId] : [],
    state.events[0]?.id,
  );
  const entry = summaries.entries.find((item) => item.input.id === task.issueOrigin?.inputId);
  const owner = state.runs.find((run) => run.id === task.ownerRunId);
  const ownerSelection = task.ownerProfile ?? owner?.executionProfile;
  const ownerRationale = formatExecutionRationale(ownerSelection, t);
  const ownerModel = owner?.modelIdentity?.model ?? owner?.model?.model ?? owner?.profileConfig?.model;
  const ownerEffort = owner?.modelIdentity?.effort ?? owner?.profileConfig?.effort;
  const ownerProfileLine = [
    ownerSelection?.profileName,
    [owner?.agentKind, ownerModel, ownerEffort].filter(Boolean).join(' · '),
  ]
    .filter(Boolean)
    .join(' — ');
  const events = state.events
    .filter(
      (event) => event.taskId === task.id && !['command', 'activity', 'sync'].includes(event.type),
    )
    .slice(0, 6)
    .reverse();
  const evidence = workNodes(task, state, copy, entry).filter((node) =>
    ['tests', 'review', 'outcome', 'reply'].includes(node.key),
  );
  const prUrl = deliveryPRUrl(task);
  const maintenance = task.maintenanceOrigin;
  const maintenanceLabel = maintenance
    ? maintenance.kind === 'issue'
      ? `GitHub Issue #${maintenance.issue?.number ?? task.issue}`
      : `GitHub CI · ${maintenance.ci?.workflowName ?? maintenance.selector}${
          maintenance.ci
            ? ` (${maintenance.ci.branch}@${maintenance.ci.headSha.slice(0, 7)} · ${maintenance.ci.conclusion})`
            : ''
        }`
    : undefined;
  const hasFacts =
    task.issueOrigin ||
    maintenance ||
    owner ||
    task.ownerRunId ||
    task.worktree ||
    prUrl ||
    evidence.length > 0 ||
    summaries.error;
  return (
    <div className={`task-focus-summary ${hasFacts ? '' : 'compact'}`}>
      <section className="task-focus-timeline">
        <h2>{t('flow.work')}</h2>
        <ol>
          <li>
            <time dateTime={entry?.input.observedAt ?? task.createdAt}>
              {when(entry?.input.observedAt ?? task.createdAt)}
            </time>
            <div>
              <strong>{t(entry ? 'flow.received' : 'flow.created')}</strong>
              {entry ? (
                <a
                  href={routeHref({
                    page: 'input',
                    projectId: task.projectId,
                    inputId: entry.input.id,
                  })}
                >
                  GitHub Issue #{entry.input.number}
                </a>
              ) : maintenance ? (
                <a href={maintenance.url} target="_blank" rel="noreferrer">
                  {maintenanceLabel}
                </a>
              ) : (
                <span>{task.issueOrigin ? 'GitHub' : t('flow.sourceWeb')}</span>
              )}
            </div>
          </li>
          {events.map((event) => (
            <li key={event.id}>
              <time dateTime={event.at}>{when(event.at)}</time>
              <div>{eventText(event, copy).split('\n')[0]}</div>
            </li>
          ))}
        </ol>
      </section>
      {hasFacts && (
        <aside className="task-focus-facts">
          <dl>
            <div>
              <dt>{t('flow.source')}</dt>
              <dd>
                {task.issueOrigin ? (
                  <a
                    href={routeHref({
                      page: 'input',
                      projectId: task.projectId,
                      inputId: task.issueOrigin.inputId,
                    })}
                  >
                    <Github size={15} />
                    GitHub Issue #{entry?.input.number ?? task.issue}
                  </a>
                ) : maintenance ? (
                  <a href={maintenance.url} target="_blank" rel="noreferrer">
                    <Github size={15} />
                    {maintenanceLabel}
                  </a>
                ) : (
                  <span>
                    <MessageSquare size={15} />
                    {t('flow.sourceWeb')}
                  </span>
                )}
              </dd>
            </div>
            {maintenance && (
              <div>
                <dt>{t('maintenance.authorization')}</dt>
                <dd>
                  <a href={routeHref({ page: 'sources', projectId: task.projectId })}>
                    {maintenance.ruleName} · v{maintenance.policyVersion}
                  </a>
                  {' · '}
                  <code>{maintenance.authorizationVersionId}</code>
                  {' · '}
                  {maintenance.scope}
                </dd>
              </div>
            )}
            {maintenance?.kind === 'ci' &&
              maintenance.ci?.failedJobs &&
              maintenance.ci.failedJobs.length > 0 && (
                <div>
                  <dt>{t('maintenance.ciFailedJobs')}</dt>
                  <dd>
                    {maintenance.ci.failedJobs.map((job, index) => (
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
            {maintenance?.kind === 'ci' && (task.issue || task.issueRegistration?.mode === 'none') && (
              <div>
                <dt>{t('maintenance.trackingIssue')}</dt>
                <dd>
                  {task.issue ? (
                    task.issueUrl ? (
                      <a href={task.issueUrl} target="_blank" rel="noreferrer">
                        Issue #{task.issue}
                      </a>
                    ) : (
                      <span>Issue #{task.issue}</span>
                    )
                  ) : (
                    <span>{t('maintenance.noIssueMode')}</span>
                  )}
                </dd>
              </div>
            )}
            {(owner || task.ownerRunId) && (
              <div>
                <dt>{t('execProfiles.responsibility')}</dt>
                <dd>{t('responsibility.owner')}</dd>
              </div>
            )}
            {(ownerSelection || ownerModel) && (
              <div>
                <dt>{t('flow.executionProfile')}</dt>
                <dd title={ownerRationale || undefined}>
                  <span>{ownerProfileLine}</span>
                  {ownerRationale && <small className="fact-rationale">{ownerRationale}</small>}
                </dd>
              </div>
            )}
            {task.worktree && (
              <div>
                <dt>{t('flow.directory')}</dt>
                <dd className="task-worktree-path" title={task.worktree}>
                  {task.worktree}
                </dd>
              </div>
            )}
            {prUrl && (
              <div>
                <dt>{t('flow.outcome')}</dt>
                <dd>
                  <a href={prUrl} target="_blank" rel="noreferrer">
                    <GitPullRequest size={15} />
                    PR #{taskDeliveryPR(task)}
                  </a>
                </dd>
              </div>
            )}
          </dl>
          {evidence.length > 0 && (
            <div className="task-focus-evidence">
              {evidence.map((node) => (
                <div key={node.key} data-step={node.key} className={`tone-${node.tone}`}>
                  <span>{t(node.label)}</span>
                  {node.href ? (
                    <a href={node.href}>{node.detail}</a>
                  ) : (
                    <strong>{node.detail}</strong>
                  )}
                </div>
              ))}
            </div>
          )}
          {summaries.error && (
            <div className="error-inline" role="alert">
              {host(summaries.error.message)}
            </div>
          )}
        </aside>
      )}
    </div>
  );
}
