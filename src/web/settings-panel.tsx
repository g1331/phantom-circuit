import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { Cpu, KeyRound, Radio, Users } from 'lucide-react';
import type { HarnessInstance, Project, Settings, Snapshot } from '../shared/types.ts';
import { api } from './api.ts';
import { ErrorText } from './error-text.tsx';
import { ExecutionProfilesEditor } from './execution-profiles-editor.tsx';
import { AgentFields, HarnessesSection, type RuntimeConfig } from './runtime-settings.tsx';
import { ProviderSettings } from './providers.tsx';
import { useLocale } from './locale/provider.tsx';

type Section = 'team' | 'models' | 'providers';
const icons = { team: Users, models: Cpu, providers: KeyRound };

export default function SettingsPanel({
  showProviders,
  initialSection = 'models',
  harnesses = [],
  reload,
  ...props
}: {
  showProviders: boolean;
  initialSection?: Section;
  harnesses?: HarnessInstance[];
  providers: Snapshot['providers'];
  projectOnly: boolean;
  project?: Project;
  globalSettings: Settings;
  initial: Settings;
  submit: (
    limits: Pick<Settings, 'globalDevLimit' | 'reviewLimit'>,
    runtime: RuntimeConfig,
  ) => Promise<{ warnings: string[] }>;
  reload: () => Promise<void>;
  busy: boolean;
}) {
  const { t } = useLocale();
  const sections: Section[] = showProviders ? ['models', 'team', 'providers'] : ['models', 'team'];
  const [section, setSection] = useState<Section>(
    sections.includes(initialSection) ? initialSection : 'models',
  );
  const tabs = useRef<HTMLDivElement>(null);
  // Arrow keys move between pages, as in any tab list.
  const keys = (event: KeyboardEvent) => {
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const next = sections[(sections.indexOf(section) + step + sections.length) % sections.length];
    setSection(next);
    tabs.current?.querySelector<HTMLElement>(`#settings-tab-${next}`)?.focus();
  };
  return (
    <div className="settings-layout">
      <div
        ref={tabs}
        className="settings-nav"
        role="tablist"
        aria-label={t('settings.sections')}
        onKeyDown={keys}
      >
        {sections.map((name) => {
          const Icon = icons[name];
          return (
            <button
              key={name}
              type="button"
              role="tab"
              id={`settings-tab-${name}`}
              aria-controls={`settings-${name}`}
              aria-selected={section === name}
              tabIndex={section === name ? 0 : -1}
              onClick={() => setSection(name)}
            >
              <Icon size={16} aria-hidden="true" />
              {t(`settings.section.${name}`)}
            </button>
          );
        })}
      </div>
      <div className="settings-pages">
        <div
          className="settings-page"
          role="tabpanel"
          id="settings-models"
          aria-labelledby="settings-tab-models"
          data-section="models"
          hidden={section !== 'models'}
        >
          <ExecutionProfilesEditor
            project={props.projectOnly ? props.project : undefined}
            settings={props.globalSettings}
            providers={props.providers}
            harnesses={harnesses}
            busy={props.busy}
            reload={reload}
          />
        </div>
        <TeamSettingsForm
          {...props}
          harnesses={harnesses}
          reload={reload}
          hidden={section !== 'team'}
        />
        {showProviders && (
          <div
            className="settings-page"
            role="tabpanel"
            id="settings-providers"
            aria-labelledby="settings-tab-providers"
            hidden={section !== 'providers'}
          >
            <ProviderSettings />
          </div>
        )}
      </div>
    </div>
  );
}

function TeamSettingsForm({
  initial,
  submit,
  busy,
  projectOnly,
  project,
  harnesses,
  reload,
  hidden,
}: {
  projectOnly: boolean;
  project?: Project;
  initial: Settings;
  harnesses: HarnessInstance[];
  reload: () => Promise<void>;
  submit: (
    limits: Pick<Settings, 'globalDevLimit' | 'reviewLimit'>,
    runtime: RuntimeConfig,
  ) => Promise<{ warnings: string[] }>;
  busy: boolean;
  hidden: boolean;
}) {
  const formId = useId();
  const [globalDevLimit, setGlobalDevLimit] = useState(initial.globalDevLimit);
  const [reviewLimit, setReviewLimit] = useState(initial.reviewLimit);
  const [runtime, setRuntime] = useState<RuntimeConfig>({
    recoveryPolicy: project?.recoveryPolicy,
  });
  const { t } = useLocale();
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | Error>('');
  const [saved, setSaved] = useState<string[]>();
  useEffect(() => {
    setSaved(undefined);
    setSaveError('');
  }, [globalDevLimit, reviewLimit, runtime]);
  const [health, setHealth] = useState<any>();
  const [checking, setChecking] = useState(false);

  return (
    <div
      className="form settings-form"
      role="tabpanel"
      id="settings-team"
      aria-labelledby="settings-tab-team"
      data-section="team"
      hidden={hidden}
    >
      <div className="settings-page">
        <form
          id={formId}
          className="settings-team-fields"
          onSubmit={(e) => {
            e.preventDefault();
            setSaving(true);
            setSaveError('');
            setSaved(undefined);
            void submit({ globalDevLimit, reviewLimit }, runtime)
              .then((result) => setSaved(result.warnings))
              .catch((error) => setSaveError(error instanceof Error ? error : String(error)))
              .finally(() => setSaving(false));
          }}
        >
          {!projectOnly && (
            <section className="settings-block">
              <h3>{t('settings.capacity')}</h3>
              <p className="settings-hint">{t('settings.capacityHint')}</p>
              <div className="form-columns">
                <label>
                  {t('settings.devLimit')}
                  <input
                    type="number"
                    min={1}
                    max={32}
                    required
                    value={globalDevLimit}
                    onChange={(e) => setGlobalDevLimit(Number(e.target.value))}
                  />
                </label>
                <label>
                  {t('settings.reviewLimit')}
                  <input
                    type="number"
                    min={1}
                    max={32}
                    required
                    value={reviewLimit}
                    onChange={(e) => setReviewLimit(Number(e.target.value))}
                  />
                </label>
              </div>
            </section>
          )}
          <AgentFields project={project} runtime={runtime} changeRuntime={setRuntime} />
        </form>
        {!projectOnly && <HarnessesSection harnesses={harnesses} busy={busy} reload={reload} />}
        <section className="settings-block health-section">
          <h3>{t('settings.connection')}</h3>
          <div className="runtime-summary">
            <p>{t('settings.connectionHint')}</p>
            <button
              className="secondary-button"
              type="button"
              disabled={checking}
              onClick={() => {
                setChecking(true);
                void api('/health')
                  .then(setHealth)
                  .catch((e) => setHealth({ error: String(e) }))
                  .finally(() => setChecking(false));
              }}
            >
              <Radio size={15} />
              {checking ? t('settings.checking') : t('settings.check')}
            </button>
          </div>
          {health && (
            <div className="health-result">
              {health.error ? (
                <p className="check-failed">{health.error}</p>
              ) : (
                <>
                  <p className={health.codex.ok ? 'check-ok' : 'check-failed'}>
                    {health.codex.ok ? t('settings.connected') : health.codex.error}
                  </p>
                  <p className={health.github.ok ? 'check-ok' : 'check-failed'}>
                    {health.github.ok ? `GitHub · ${health.github.login}` : health.github.error}
                  </p>
                  {health.codex.models && (
                    <details>
                      <summary>{t('settings.available')}</summary>
                      {health.codex.models.map((m: any) => (
                        <p key={m.id}>
                          {m.model} ·{' '}
                          {m.supportedReasoningEfforts
                            .map((e: any) => e.reasoningEffort)
                            .join(' / ')}
                        </p>
                      ))}
                    </details>
                  )}
                </>
              )}
            </div>
          )}
        </section>
      </div>
      <footer className="settings-footer">
        <div className="settings-footer-status">
          {saveError && (
            <p role="alert">
              <ErrorText error={saveError} />
            </p>
          )}
          {saved && (
            <p role="status">
              {t('ui.saved')} {saved.join('; ')}
            </p>
          )}
          {!saveError && !saved && <p className="settings-hint">{t('runtime.future')}</p>}
        </div>
        <button type="submit" form={formId} className="primary-button" disabled={busy || saving}>
          {saving ? t('ui.saving') : t('ui.saveSettings')}
        </button>
      </footer>
    </div>
  );
}
