import { TeamInstructionText } from './team-instructions.tsx';
import { useEffect, useState, type ReactNode } from 'react';
import type {
  CostEstimate,
  Event,
  PriceSnapshot,
  Run,
  Snapshot,
  Task,
  UsageAggregate,
} from '../shared/types.ts';
import { api } from './api.ts';
import { ErrorText } from './error-text.tsx';
import { Fold } from './fold.tsx';
import { MarkdownContent } from './markdown-content.tsx';
import { useLocale } from './locale/provider.tsx';
import { TaskRuntimeBadges } from './project-actions.tsx';
import { isRunning } from './sidebar.tsx';
import { unset } from './ui.tsx';
import { useWhen } from './work-list.tsx';
import { eventText } from './event-text.ts';
import { formatExecutionRationale } from './execution-selection.ts';
import { runTiming, taskTiming } from '../shared/run-timing.ts';

const tokenFields = {
  inputTokens: 'usage.input',
  cachedInputTokens: 'usage.cached',
  cacheWriteTokens: 'usage.cacheWrite',
  outputTokens: 'usage.output',
  reasoningOutputTokens: 'usage.reasoning',
  totalTokens: 'usage.total',
} as const;
const priceFields = {
  inputPerMillion: 'prices.input',
  outputPerMillion: 'prices.output',
  cachedInputPerMillion: 'prices.cached',
  cacheWritePerMillion: 'prices.cacheWrite',
  reasoningOutputPerMillion: 'prices.reasoning',
  inputPerToken: 'prices.inputToken',
  outputPerToken: 'prices.outputToken',
  cachedInputPerToken: 'prices.cachedToken',
  cacheWritePerToken: 'prices.cacheWriteToken',
  reasoningOutputPerToken: 'prices.reasoningToken',
} as const;
const eventKeys = {
  run: 'event.run',
  command: 'event.command',
  'dev-result': 'event.dev-result',
  'pm-trigger': 'event.pm-trigger',
  task: 'event.task',
  incident: 'event.incident',
  oncall: 'event.oncall',
  blocked: 'event.blocked',
  recovery: 'event.recovery',
} as const;
/** A long history opens on its newest entries. */
const page = 40;

function useShown() {
  const { t } = useLocale();
  return (value?: string) =>
    value === undefined ? t('usage.unknown') : unset(value) ? t('runtime.unconfigured') : value;
}

/** Facts as a label/value grid: the one shape every run, price and usage record shares. */
function Facts({ items }: { items: [string, ReactNode][] }) {
  return (
    <dl className="facts">
      {items.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function costText(costs: CostEstimate[], t: ReturnType<typeof useLocale>['t']) {
  return costs.length
    ? costs.map((c) => `${c.currency} ${c.amount}`).join(' · ')
    : t('usage.unknown');
}

function PriceFacts({ price }: { price: PriceSnapshot }) {
  const { t, date } = useLocale();
  return (
    <Facts
      items={[
        [t('prices.currency'), price.currency],
        ...Object.entries(priceFields)
          .filter(([key]) => price[key as keyof typeof priceFields] !== undefined)
          .map(
            ([key, label]) =>
              [t(label), String(price[key as keyof typeof priceFields])] as [string, string],
          ),
        [t('usage.priceVersion'), price.version ?? t('usage.unknown')],
        [t('usage.priceSource'), price.source ?? t('usage.unknown')],
        [
          t('usage.captured'),
          price.capturedAt
            ? date(price.capturedAt, { dateStyle: 'short', timeStyle: 'medium' })
            : t('usage.unknown'),
        ],
      ]}
    />
  );
}

/** Everything recorded about one run, read when diagnosing it. */
function RunFacts({ run, cost }: { run: Run; cost?: CostEstimate }) {
  const { t, date, duration, number } = useLocale();
  const shown = useShown();
  const identity = run.modelIdentity ?? run.model;
  const price = run.priceSnapshot ?? run.price;
  const timing = runTiming(run, Date.now());
  const count = (value?: number) => (value === undefined ? t('usage.unknown') : number(value));
  const selection = run.executionProfile;
  const responsibilityKey = selection
    ? (`responsibility.${selection.responsibility}` as const)
    : run.purpose === 'collaboration'
      ? ('responsibility.collaborator' as const)
      : run.role === 'pm'
        ? ('responsibility.coordination' as const)
        : run.role === 'review'
          ? ('responsibility.review' as const)
          : ('responsibility.owner' as const);
  return (
    <>
      <Facts
        items={[
          [t('execProfiles.responsibility'), t(responsibilityKey)],
          ...(selection
            ? [
                [t('execProfiles.profile'), selection.profileName] as [string, string],
                ...(selection.matchedCapability
                  ? [
                      [
                        t('execProfiles.matchedCapability'),
                        t(`capability.${selection.matchedCapability}`),
                      ] as [string, string],
                    ]
                  : []),
                [t('execProfiles.rationale'), formatExecutionRationale(selection, t)] as [
                  string,
                  string,
                ],
              ]
            : []),
          [t('runtime.agent'), run.agentKind ?? identity?.agentKind ?? t('usage.unknown')],
          [t('ui.model'), shown(identity?.model ?? run.profileConfig?.model)],
          [t('runtime.provider'), shown(identity?.providerId ?? run.provider?.id)],
          [t('ui.reasoningEffort'), shown(identity?.effort ?? run.profileConfig?.effort)],
          [t('usage.version'), run.agentVersion ?? identity?.agentVersion ?? t('usage.unknown')],
          [t('usage.profileVersion'), run.profileVersion ?? t('usage.unknown')],
          [t('usage.contextWindow'), count(run.usage?.contextWindow)],
          [
            t('process.started'),
            Number.isFinite(timing.started)
              ? date(run.startedAt, { dateStyle: 'short', timeStyle: 'medium' })
              : t('usage.noTiming'),
          ],
          [
            t('process.ended'),
            run.endedAt
              ? Number.isFinite(timing.ended)
                ? date(run.endedAt, { dateStyle: 'short', timeStyle: 'medium' })
                : t('usage.noTiming')
              : timing.active
                ? t('delivery.running')
                : t('usage.noTiming'),
          ],
          [
            t('usage.duration'),
            timing.durationMs === null ? t('usage.noTiming') : duration(timing.durationMs / 1000),
          ],
          ...Object.entries(tokenFields).map(
            ([field, label]) =>
              [t(label), count(run.usage?.[field as keyof typeof tokenFields])] as [string, string],
          ),
          ...(run.usage?.estimatedUsd !== undefined
            ? [
                [
                  t('usage.actual'),
                  `USD ${number(run.usage.estimatedUsd, { maximumSignificantDigits: 15 })}`,
                ] as [string, string],
              ]
            : []),
          [
            t('usage.estimated'),
            cost
              ? `${cost.currency} ${cost.amount}${cost.partial ? ` (${t('usage.partial')})` : ''}`
              : t('usage.unknown'),
          ],
        ]}
      />
      <Fold className="fold-quiet" title={t('usage.priceSnapshot')}>
        {price ? <PriceFacts price={price} /> : <p className="muted">{t('usage.unknown')}</p>}
      </Fold>
    </>
  );
}

/** One model run as one line: when, who, which model, how it ended, how long and how much. */
export function RunRow({ state, run, cost }: { state: Snapshot; run: Run; cost?: CostEstimate }) {
  const { t, host, duration, number } = useLocale();
  const when = useWhen();
  const model = run.modelIdentity?.model ?? run.model?.model ?? run.profileConfig?.model;
  const effort = run.modelIdentity?.effort ?? run.profileConfig?.effort;
  // The official Codex login is the common case; another provider is worth naming on the line.
  const provider =
    run.agentKind === 'omp'
      ? (run.modelIdentity?.providerId ?? run.profileConfig?.providerId)
      : run.provider?.kind === 'custom'
        ? run.provider.name
        : undefined;
  const timing = runTiming(run, Date.now());
  const elapsed = run.endedAt ? timing.durationMs : null;
  const tokens = run.usage?.totalTokens;
  return (
    <li className="run-row">
      <Fold
        className={`run-record status-${run.status}`}
        title={
          <>
            <time dateTime={Number.isFinite(timing.started) ? run.startedAt : undefined}>
              {Number.isFinite(timing.started) ? when(run.startedAt) : t('usage.noTiming')}
            </time>
            <strong>
              {t(
                run.executionProfile
                  ? `responsibility.${run.executionProfile.responsibility}`
                  : run.purpose === 'collaboration'
                    ? 'responsibility.collaborator'
                    : run.role === 'pm'
                      ? 'responsibility.coordination'
                      : run.role === 'review'
                        ? 'responsibility.review'
                        : `team.role.${run.role}`,
              )}
            </strong>
            <span className="run-model">
              {model && unset(model)
                ? t('runtime.unconfigured')
                : [
                    run.executionProfile?.profileName,
                    provider,
                    model ?? t('ui.modelNotRecorded'),
                    effort,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
            </span>
            {/* A finished run is the normal case; only the others carry a mark. */}
            <span className={`run-outcome ${run.status}`}>
              {run.status !== 'completed' && (
                <>
                  {isRunning(run.status) && <span className="status-dot live" />}
                  {t(`ui.${run.status}`)}
                </>
              )}
            </span>
            <span className="run-num">{elapsed === null ? '' : duration(elapsed / 1000)}</span>
            <span className="run-num">
              {tokens === undefined
                ? ''
                : number(tokens, { notation: 'compact', maximumFractionDigits: 1 })}
            </span>
            {run.error && <em className="run-error">{host(run.error, run.errorDescriptor)}</em>}
            <span className="run-badges">
              <TaskRuntimeBadges state={state} taskId={run.taskId} runId={run.id} />
            </span>
          </>
        }
      >
        {/* The line shows the error's start; the whole text is here. */}
        {run.error && <pre className="log-block">{host(run.error, run.errorDescriptor)}</pre>}
        <RunFacts run={run} cost={cost} />
        <Fold
          title={t('teamInstructions.run')}
          meta={
            run.teamInstructionsVersion === undefined
              ? undefined
              : `v${run.teamInstructionsVersion}`
          }
        >
          {run.teamInstructionsVersion === undefined ? (
            <p>{t('teamInstructions.legacy')}</p>
          ) : run.teamInstructionsVersion === 0 ? (
            <p>{t('teamInstructions.zero')}</p>
          ) : (
            (() => {
              const version = state.teamInstructions?.find(
                (v) => v.projectId === run.projectId && v.version === run.teamInstructionsVersion,
              );
              return version ? (
                <TeamInstructionText sections={version.sections} />
              ) : (
                <p>{t('usage.unknown')}</p>
              );
            })()
          )}
        </Fold>
      </Fold>
    </li>
  );
}

/** Newest first; older entries wait behind one button so a long history stays one screen. */
function Paged<T>({ items, render }: { items: T[]; render: (item: T) => ReactNode }) {
  const { t } = useLocale();
  const [count, setCount] = useState(page);
  return (
    <>
      <ol className="record-list">{items.slice(0, count).map(render)}</ol>
      {items.length > count && (
        <button className="record-more" onClick={() => setCount((c) => c + page * 2)}>
          {t('process.earlier', { count: items.length - count })}
        </button>
      )}
    </>
  );
}

export function RunRows({
  state,
  runs,
  costs,
}: {
  state: Snapshot;
  runs: Run[];
  costs?: Record<string, CostEstimate | undefined>;
}) {
  const { t } = useLocale();
  if (!runs.length) return <p className="muted">{t('process.noRuns')}</p>;
  return (
    <Paged
      items={runs}
      render={(run) => <RunRow key={run.id} state={state} run={run} cost={costs?.[run.id]} />}
    />
  );
}

function firstLine(text: string) {
  const line = text.trim().split('\n')[0];
  return line.length > 160 ? `${line.slice(0, 160)}…` : line;
}

/** What the host recorded while the work went on; commands hide behind their own switch. */
export function EventLog({ events }: { events: Event[] }) {
  const copy = useLocale();
  const { t } = copy;
  const when = useWhen();
  const [commands, setCommands] = useState(false);
  const commandCount = events.filter((e) => e.type === 'command').length;
  const shown = commands ? events : events.filter((e) => e.type !== 'command');
  const label = (type: string) =>
    type in eventKeys ? t(eventKeys[type as keyof typeof eventKeys]) : type;
  return (
    <section className="process-section" aria-label={t('process.events')}>
      <header className="section-head">
        <h2>{t('process.events')}</h2>
        {commandCount > 0 && (
          <label className="toggle-chip">
            <input
              type="checkbox"
              checked={commands}
              onChange={(e) => setCommands(e.target.checked)}
            />
            {t('process.commands', { count: commandCount })}
          </label>
        )}
      </header>
      {!shown.length ? (
        <p className="muted">{t('process.noEvents')}</p>
      ) : (
        <Paged
          items={shown}
          render={(e) => {
            const message = eventText(e, copy);
            const head = (
              <>
                <time dateTime={e.at}>{when(e.at)}</time>
                <span className={`event-type type-${e.type}`}>{label(e.type)}</span>
                <span className="event-line">{firstLine(message)}</span>
              </>
            );
            const long = message.length > 160 || message.trim().includes('\n');
            return (
              <li key={e.id}>
                {long ? (
                  <Fold className="event-record" title={head}>
                    {e.type === 'dev-result' ? (
                      <MarkdownContent content={message} label={label(e.type)} copyable={false} />
                    ) : (
                      <pre className="log-block">{message}</pre>
                    )}
                  </Fold>
                ) : (
                  <div className="event-record plain">
                    <span className="fold-title">{head}</span>
                  </div>
                )}
              </li>
            );
          }}
        />
      )}
    </section>
  );
}

type TaskUsageResult = {
  events: Event[];
  usage?: UsageAggregate;
  cost?: CostEstimate;
  costs?: CostEstimate[];
  runCosts?: Record<string, CostEstimate | undefined>;
  runs?: Run[];
  coverage?: { available: number; total: number };
};

function TimingStats({ runs, task }: { runs: Run[]; task: Task }) {
  const { t, duration } = useLocale();
  const [, tick] = useState(0);
  const timing = taskTiming(runs, Date.now(), task);
  useEffect(() => {
    if (!timing.active) return;
    const timer = window.setInterval(() => tick((value) => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, [timing.active]);
  const value = (ms: number | null, partial: boolean) =>
    ms === null
      ? t('usage.noTiming')
      : `${duration(ms / 1000)}${partial ? ` (${t('usage.knownTiming')})` : ''}`;
  return (
    <>
      <div className="duration-stat" title={t('usage.cumulativeHint')}>
        <dt>{t('usage.cumulative')}</dt>
        <dd>{value(timing.durationMs, timing.durationPartial)}</dd>
      </div>
      <div className="duration-stat">
        <dt>{t('usage.elapsed')}</dt>
        <dd>{value(timing.elapsedMs, timing.elapsedPartial)}</dd>
      </div>
    </>
  );
}

/** The task's process: what it cost, every model run, then the host's event record. */
export function TaskProcess({
  taskId,
  revision,
  state,
}: {
  taskId: string;
  revision: string;
  state: Snapshot;
}) {
  const { t, number } = useLocale();
  const [result, setResult] = useState<TaskUsageResult>();
  const [error, setError] = useState<string | Error>('');
  const latestEvent = state.events.find((event) => event.taskId === taskId)?.id;
  const task = state.tasks.find((task) => task.id === taskId)!;
  const currentRuns = state.runs.filter((run) => run.taskId === taskId);
  const runRevision = currentRuns
    .map((run) => [run.id, run.status, run.startedAt, run.endedAt, run.durationMs].join(':'))
    .join('|');
  useEffect(() => {
    let current = true;
    setError('');
    void api<TaskUsageResult>(`/tasks/${taskId}/usage`)
      .then((result) => {
        if (current) setResult(result);
      })
      .catch((error) => {
        if (current) setError(error instanceof Error ? error : String(error));
      });
    return () => {
      current = false;
    };
  }, [taskId, revision, latestEvent, runRevision]);
  const usage = result?.usage;
  const costs = result?.costs ?? (result?.cost ? [result.cost] : []);
  const count = (value?: number) => (value === undefined ? t('usage.unknown') : number(value));
  const runs = [...new Map([...(result?.runs ?? []), ...currentRuns].map((run) => [run.id, run]))]
    .map(([, run]) => run)
    .filter((run) => run.taskId === taskId)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return (
    <div className="task-process">
      <section className="usage-panel" aria-label={t('usage.title')}>
        <h2 className="visually-hidden">{t('usage.title')}</h2>
        {error && (
          <p role="alert">
            <ErrorText error={error} />
          </p>
        )}
        <dl className="stat-strip">
          <TimingStats runs={runs} task={task} />
          <div>
            <dt>{t('usage.total')}</dt>
            <dd>{count(usage?.totalTokens)}</dd>
          </div>
          <div>
            <dt>{t('usage.estimated')}</dt>
            <dd>{costText(costs, t)}</dd>
          </div>
        </dl>
        <p className="stat-note">
          {t('process.tokenDetail', {
            input: count(usage?.inputTokens),
            cached: count(usage?.cachedInputTokens),
            output: count(usage?.outputTokens),
            reasoning: count(usage?.reasoningOutputTokens),
          })}
          {usage?.estimatedUsd !== undefined && (
            <>
              {' · '}
              {t('usage.actual')} USD {number(usage.estimatedUsd, { maximumSignificantDigits: 15 })}
            </>
          )}
          {result?.coverage && <> · {t('usage.coverageCount', result.coverage)}</>}
          {costs.some((c) => c.partial) && <> · {t('usage.partial')}</>}
        </p>
      </section>
      <section className="process-section" aria-label={t('process.runs')}>
        <header className="section-head">
          <h2>{t('process.runs')}</h2>
          <span className="section-count">{number(runs.length)}</span>
        </header>
        {result && <RunRows state={state} runs={runs} costs={result.runCosts} />}
      </section>
      {result && <EventLog events={result.events} />}
    </div>
  );
}
