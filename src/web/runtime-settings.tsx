import { useState } from 'react';
import {
  harnessDriverLabels,
  harnessDrivers,
  type HarnessInstance,
} from '../shared/harnesses.ts';
import type { AgentKind, Project } from '../shared/types.ts';
import { api } from './api.ts';
import { HarnessesEditor } from './harnesses-editor.tsx';
import { useLocale } from './locale/provider.tsx';

export type RuntimeConfig = Pick<Project, 'recoveryPolicy'>;
export const agentName = (agent: AgentKind) => harnessDriverLabels[agent] ?? agent;

/** Runtime recovery policy and backend capability probe. */
export function AgentFields({
  project,
  runtime,
  changeRuntime,
}: {
  project?: Project;
  runtime: RuntimeConfig;
  changeRuntime: (runtime: RuntimeConfig) => void;
}) {
  const { t } = useLocale();
  const [agent, setAgent] = useState<AgentKind>('omp');
  const [probe, setProbe] = useState<{ agent: AgentKind; ok: boolean; error?: string }>();
  const [checking, setChecking] = useState(false);
  return (
    <section className="runtime-settings settings-block" aria-label={t('runtime.title')}>
      <h3>{t('runtime.title')}</h3>
      <div className="runtime-primary">
        {project && (
          <label>
            {t('runtime.recovery')}
            <select
              value={runtime.recoveryPolicy ?? 'automatic'}
              aria-label={t('runtime.recovery')}
              onChange={(event) =>
                changeRuntime({
                  ...runtime,
                  recoveryPolicy: event.target.value as 'automatic' | 'manual',
                })
              }
            >
              <option value="automatic">{t('runtime.automatic')}</option>
              <option value="manual">{t('runtime.manual')}</option>
            </select>
          </label>
        )}
        <label>
          {t('runtime.probeAgent')}
          <select
            aria-label={t('runtime.probeAgent')}
            value={agent}
            onChange={(event) => setAgent(event.target.value as AgentKind)}
          >
            {harnessDrivers.map((driver) => (
              <option key={driver} value={driver}>
                {harnessDriverLabels[driver]}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="runtime-summary">
        <p role="status">{t('runtime.probeTarget', { agent: agentName(agent) })}</p>
        <button
          className="secondary-button"
          type="button"
          disabled={checking}
          onClick={() => {
            setChecking(true);
            setProbe(undefined);
            void api<{ available?: boolean; ok?: boolean; error?: string }>(
              `/agents/${agent}/probe`,
            )
              .then((result) =>
                setProbe({
                  agent,
                  ok: result.available ?? result.ok ?? false,
                  error: result.error,
                }),
              )
              .catch((error) => setProbe({ agent, ok: false, error: String(error) }))
              .finally(() => setChecking(false));
          }}
        >
          {checking ? t('settings.checking') : t('runtime.probe')}
        </button>
      </div>
      {probe?.agent === agent && (
        <p role={probe.ok ? 'status' : 'alert'} className={probe.ok ? 'check-ok' : 'check-failed'}>
          {t(probe.ok ? 'runtime.probeOk' : 'runtime.unavailable')} {probe.error}
        </p>
      )}
    </section>
  );
}

/** BYOS Multi-Harness management section rendered inside Runtime Settings. */
export function HarnessesSection({
  harnesses,
  busy = false,
  reload,
}: {
  harnesses: HarnessInstance[];
  busy?: boolean;
  reload: () => Promise<void>;
}) {
  return <HarnessesEditor harnesses={harnesses} busy={busy} reload={reload} />;
}
