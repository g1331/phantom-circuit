import { useState } from 'react';
import { Pencil, Plus, Radio, Trash2 } from 'lucide-react';
import {
  harnessDriverLabels,
  harnessDrivers,
  type HarnessAuthMode,
  type HarnessDriver,
  type HarnessInstance,
} from '../shared/harnesses.ts';
import { api, HostRequestError } from './api.ts';
import { ErrorText } from './error-text.tsx';
import { useLocale } from './locale/provider.tsx';
import { useWhen } from './work-list.tsx';

interface LiveProbeResult {
  ok: boolean;
  checkedAt: string;
  version?: string;
  protocol?: string;
  protocolVersion?: number;
  agentName?: string;
  authenticated?: boolean;
  authMethod?: string;
  modelCount?: number;
  models?: { id: string }[];
  capabilities?: Record<string, boolean>;
  error?: string;
}

interface HarnessDraft {
  id?: string;
  builtIn?: boolean;
  name: string;
  driver: HarnessDriver;
  enabled: boolean;
  authMode: HarnessAuthMode;
  configDir: string;
  binaryPath: string;
  argsText: string;
}

function parseArgsText(raw: string): string[] {
  const result: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        result.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current) result.push(current);
  return result;
}

function formatArgsText(args?: string[]): string {
  if (!args?.length) return '';
  return args.map((item) => (/\s/.test(item) ? `"${item}"` : item)).join(' ');
}

export function HarnessesEditor({
  harnesses,
  busy = false,
  reload,
}: {
  harnesses: HarnessInstance[];
  busy?: boolean;
  reload: () => Promise<void>;
}) {
  const { t, locale } = useLocale();
  const when = useWhen();
  const [draft, setDraft] = useState<HarnessDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [probingId, setProbingId] = useState<string>();
  const [liveProbes, setLiveProbes] = useState<Record<string, LiveProbeResult>>({});
  const [statusKey, setStatusKey] = useState<'harnesses.saved' | 'harnesses.deleted' | ''>('');
  const [error, setError] = useState<string | Error | 'harnesses.deleteInUse' | 'harnesses.conflictError' | 'harnesses.acpBinaryRequired'>('');

  function openNew() {
    setError('');
    setStatusKey('');
    setDraft({
      name: '',
      driver: 'claude',
      enabled: true,
      authMode: 'native_subscription',
      configDir: '',
      binaryPath: '',
      argsText: '',
    });
  }

  function openEdit(item: HarnessInstance) {
    setError('');
    setStatusKey('');
    setDraft({
      id: item.id,
      builtIn: item.builtIn,
      name: item.name,
      driver: item.driver,
      enabled: item.enabled,
      authMode: item.authMode,
      configDir: item.configDir ?? '',
      binaryPath: item.binaryPath ?? '',
      argsText: formatArgsText(item.args),
    });
  }

  async function saveDraft(event: React.FormEvent) {
    event.preventDefault();
    if (!draft || saving || busy) return;
    const name = draft.name.trim();
    const binaryPath = draft.binaryPath.trim();
    const configDir = draft.configDir.trim();
    const args = parseArgsText(draft.argsText.trim());
    if (draft.driver === 'acp' && !binaryPath) {
      setError('harnesses.acpBinaryRequired');
      return;
    }
    setSaving(true);
    setError('');
    setStatusKey('');
    try {
      if (draft.id) {
        await api(
          `/harnesses/${encodeURIComponent(draft.id)}`,
          {
            name,
            enabled: draft.enabled,
            authMode: draft.authMode,
            binaryPath: binaryPath || null,
            args: args.length ? args : null,
            configDir: configDir || null,
          },
          'PATCH',
        );
      } else {
        await api(
          '/harnesses',
          {
            name,
            driver: draft.driver,
            enabled: draft.enabled,
            authMode: draft.authMode,
            ...(binaryPath ? { binaryPath } : {}),
            ...(args.length ? { args } : {}),
            ...(configDir ? { configDir } : {}),
          },
          'POST',
        );
      }
      await reload();
      setDraft(null);
      setStatusKey('harnesses.saved');
    } catch (err) {
      if (err instanceof HostRequestError && err.descriptor.code === 'conflict') {
        setError(locale === 'zh-CN' ? err.message : 'harnesses.conflictError');
      } else {
        setError(err instanceof Error ? err : String(err));
      }
    } finally {
      setSaving(false);
    }
  }

  async function deleteInstance(item: HarnessInstance) {
    if (saving || busy) return;
    setSaving(true);
    setError('');
    setStatusKey('');
    try {
      await api(`/harnesses/${encodeURIComponent(item.id)}`, {}, 'DELETE');
      if (draft?.id === item.id) setDraft(null);
      await reload();
      setStatusKey('harnesses.deleted');
    } catch (err) {
      if (err instanceof HostRequestError && err.descriptor.code === 'conflict') {
        setError(locale === 'zh-CN' ? err.message : 'harnesses.deleteInUse');
      } else {
        setError(err instanceof Error ? err : String(err));
      }
    } finally {
      setSaving(false);
    }
  }

  async function probeInstance(item: HarnessInstance) {
    if (probingId) return;
    setProbingId(item.id);
    setError('');
    try {
      const response = await api<{
        ok?: boolean;
        available?: boolean;
        harness?: HarnessInstance;
        version?: string;
        protocol?: string;
        protocolVersion?: number;
        models?: { id: string }[];
        capabilities?: Record<string, boolean>;
        allowance?: { status?: string; account?: { type?: string } };
        error?: string;
      }>(`/harnesses/${encodeURIComponent(item.id)}/probe`, {});
      const ok = Boolean(response.ok ?? response.available);
      const summary = response.harness?.lastProbe;
      setLiveProbes((prev) => ({
        ...prev,
        [item.id]: {
          ok,
          checkedAt: summary?.checkedAt ?? new Date().toISOString(),
          version: response.version ?? summary?.version,
          protocol: response.protocol ?? summary?.protocol,
          protocolVersion: response.protocolVersion ?? summary?.protocolVersion,
          agentName: summary?.agentName,
          authenticated:
            response.allowance !== undefined
              ? response.allowance.status !== 'authentication_error'
              : summary?.authenticated,
          authMethod: response.allowance?.account?.type ?? summary?.authMethod,
          modelCount: response.models?.length ?? summary?.modelCount,
          models: response.models,
          capabilities: response.capabilities,
          error: response.error ?? summary?.error,
        },
      }));
      await reload();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setLiveProbes((prev) => ({
        ...prev,
        [item.id]: {
          ok: false,
          checkedAt: new Date().toISOString(),
          error: message,
        },
      }));
    } finally {
      setProbingId(undefined);
    }
  }

  return (
    <section
      className="settings-block harnesses-manager"
      aria-label={t('harnesses.title')}
    >
      <div className="exec-profiles-header">
        <div>
          <h3>{t('harnesses.title')}</h3>
          <p className="settings-hint">{t('harnesses.hint')}</p>
        </div>
        {!draft && (
          <button
            type="button"
            className="secondary-button"
            disabled={busy || saving}
            onClick={openNew}
          >
            <Plus size={15} aria-hidden="true" />
            {t('harnesses.add')}
          </button>
        )}
      </div>

      {error && (
        <p role="alert" className="check-failed">
          {error === 'harnesses.deleteInUse' ||
          error === 'harnesses.conflictError' ||
          error === 'harnesses.acpBinaryRequired' ? (
            t(error)
          ) : (
            <ErrorText error={error} />
          )}
        </p>
      )}
      {statusKey && (
        <p role="status" className="check-ok">
          {t(statusKey)}
        </p>
      )}

      {draft && (
        <form className="exec-profile-form harness-form" onSubmit={(event) => void saveDraft(event)}>
          <fieldset className="assignment" disabled={busy || saving}>
            <legend>{t(draft.id ? 'harnesses.edit' : 'harnesses.add')}</legend>
            <div className="exec-form-grid">
              <label>
                {t('harnesses.name')}
                <input
                  aria-label={t('harnesses.name')}
                  required
                  maxLength={100}
                  placeholder={t('harnesses.namePlaceholder')}
                  value={draft.name}
                  onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                />
              </label>
              <label>
                {t('harnesses.driver')}
                <select
                  aria-label={t('harnesses.driver')}
                  disabled={Boolean(draft.id)}
                  value={draft.driver}
                  onChange={(event) => {
                    const nextDriver = event.target.value as HarnessDriver;
                    const nextArgsText =
                      nextDriver === 'acp' && !draft.argsText.trim()
                        ? 'acp'
                        : draft.driver === 'acp' &&
                            nextDriver !== 'acp' &&
                            draft.argsText.trim() === 'acp'
                          ? ''
                          : draft.argsText;
                    setDraft({
                      ...draft,
                      driver: nextDriver,
                      argsText: nextArgsText,
                    });
                  }}
                >
                  {harnessDrivers.map((driver) => (
                    <option key={driver} value={driver}>
                      {harnessDriverLabels[driver]}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="exec-form-grid">
              <label>
                {t('harnesses.authMode')}
                <select
                  aria-label={t('harnesses.authMode')}
                  value={draft.authMode}
                  onChange={(event) =>
                    setDraft({ ...draft, authMode: event.target.value as HarnessAuthMode })
                  }
                >
                  <option value="native_subscription">
                    {t('harnesses.authMode.native_subscription')}
                  </option>
                  <option value="custom_provider">
                    {t('harnesses.authMode.custom_provider')}
                  </option>
                </select>
              </label>
              <label>
                {t('harnesses.configDir')}
                <input
                  aria-label={t('harnesses.configDir')}
                  maxLength={1024}
                  placeholder={t('harnesses.configDirPlaceholder')}
                  value={draft.configDir}
                  onChange={(event) => setDraft({ ...draft, configDir: event.target.value })}
                />
              </label>
            </div>
            <p className="settings-hint">{t('harnesses.configDirHint')}</p>

            <div className="exec-form-grid">
              <label>
                {t('harnesses.binaryPath')}
                <input
                  aria-label={t('harnesses.binaryPath')}
                  required={draft.driver === 'acp'}
                  maxLength={1024}
                  placeholder={t('harnesses.binaryPathPlaceholder')}
                  value={draft.binaryPath}
                  onChange={(event) => setDraft({ ...draft, binaryPath: event.target.value })}
                />
              </label>
              <label>
                {t('harnesses.args')}
                <input
                  aria-label={t('harnesses.args')}
                  maxLength={1024}
                  placeholder={t('harnesses.argsPlaceholder')}
                  value={draft.argsText}
                  onChange={(event) => setDraft({ ...draft, argsText: event.target.value })}
                />
              </label>
            </div>

            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={draft.enabled}
                onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })}
              />
              <span>{t('harnesses.enabledLabel')}</span>
            </label>

            <div className="exec-form-actions">
              <span />
              <div className="exec-form-submit">
                <button
                  type="button"
                  className="text-button"
                  disabled={saving}
                  onClick={() => {
                    setDraft(null);
                    setError('');
                  }}
                >
                  {t('harnesses.cancel')}
                </button>
                <button type="submit" className="primary-button" disabled={saving}>
                  {saving ? t('ui.saving') : t('harnesses.save')}
                </button>
              </div>
            </div>
          </fieldset>
        </form>
      )}

      {harnesses.length === 0 ? (
        <p className="muted exec-profiles-empty">{t('harnesses.empty')}</p>
      ) : (
        <ul className="exec-profile-list harness-list" aria-label={t('harnesses.list')}>
          {harnesses.map((item) => {
            const live = liveProbes[item.id];
            const probe = live ?? item.lastProbe;
            const isProbing = probingId === item.id;
            const commandText = [item.binaryPath, ...(item.args ?? [])].filter(Boolean).join(' ');
            const enabledCaps = live?.capabilities
              ? Object.entries(live.capabilities)
                  .filter(([, supported]) => supported)
                  .map(([cap]) => cap)
              : [];
            return (
              <li key={item.id} className="exec-profile-card harness-card" data-harness-id={item.id}>
                <div className="exec-profile-head">
                  <div className="exec-profile-title">
                    <strong>{item.name}</strong>
                    <span className="exec-backend-badge">
                      {harnessDriverLabels[item.driver] ?? item.driver}
                    </span>
                    {item.builtIn && (
                      <span className="capability-tag">{t('harnesses.builtIn')}</span>
                    )}
                    <span
                      className={`record-result tone-${item.enabled ? 'success' : 'neutral'}`}
                    >
                      {t(item.enabled ? 'harnesses.enabled' : 'harnesses.disabled')}
                    </span>
                  </div>
                  <div className="exec-profile-actions">
                    <button
                      type="button"
                      className="text-button"
                      disabled={busy || saving || Boolean(probingId)}
                      aria-label={`${t('harnesses.probe')} ${item.name}`}
                      onClick={() => void probeInstance(item)}
                    >
                      <Radio size={13} aria-hidden="true" />
                      {isProbing ? t('harnesses.probing') : t('harnesses.probe')}
                    </button>
                    <button
                      type="button"
                      className="text-button"
                      disabled={busy || saving}
                      aria-label={`${t('harnesses.edit')} ${item.name}`}
                      onClick={() => openEdit(item)}
                    >
                      <Pencil size={13} aria-hidden="true" />
                      {t('execProfiles.edit')}
                    </button>
                    {!item.builtIn && (
                      <button
                        type="button"
                        className="text-button danger-text"
                        disabled={busy || saving}
                        aria-label={`${t('harnesses.delete')} ${item.name}`}
                        onClick={() => void deleteInstance(item)}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                        {t('execProfiles.delete')}
                      </button>
                    )}
                  </div>
                </div>

                <div className="harness-meta">
                  <span>{t(`harnesses.authMode.${item.authMode}`)}</span>
                  {item.configDir && (
                    <span>
                      {t('harnesses.configDir')}: <code>{item.configDir}</code>
                    </span>
                  )}
                  {commandText && (
                    <span>
                      {t('harnesses.command')}: <code>{commandText}</code>
                    </span>
                  )}
                </div>

                <div className="harness-probe-summary">
                  {probe ? (
                    <>
                      <span className={probe.ok ? 'check-ok' : 'check-failed'}>
                        {t(probe.ok ? 'harnesses.probeOk' : 'harnesses.probeFailed')}
                      </span>
                      {probe.version && (
                        <span className="capability-tag">
                          {t('harnesses.probeVersion', { version: probe.version })}
                        </span>
                      )}
                      {probe.agentName && (
                        <span className="capability-tag">{probe.agentName}</span>
                      )}
                      {probe.authenticated !== undefined && (
                        <span
                          className={`record-result tone-${probe.authenticated ? 'success' : 'warning'}`}
                        >
                          {t(
                            probe.authenticated
                              ? 'harnesses.probeAuthOk'
                              : 'harnesses.probeAuthMissing',
                          )}
                          {probe.authMethod ? ` · ${probe.authMethod}` : ''}
                        </span>
                      )}
                      {probe.modelCount !== undefined && (
                        <span className="capability-tag">
                          {t('harnesses.probeModels', { count: probe.modelCount })}
                        </span>
                      )}
                      {probe.checkedAt && (
                        <time className="muted" dateTime={probe.checkedAt}>
                          {when(probe.checkedAt)}
                        </time>
                      )}
                      {probe.error && (
                        <p role="alert" className="check-failed harness-probe-error">
                          {probe.error}
                        </p>
                      )}
                      {enabledCaps.length > 0 && (
                        <div className="harness-probe-caps">
                          <span className="muted">{t('harnesses.probeCapabilities')}:</span>
                          {enabledCaps.map((cap) => (
                            <span key={cap} className="capability-tag">
                              {cap}
                            </span>
                          ))}
                        </div>
                      )}
                    </>
                  ) : (
                    <span className="muted">{t('harnesses.probeNever')}</span>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
