import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react';
import {
  effectiveExecutionProfiles,
  executionCapabilities,
  isOmpSeedExecutionProfiles,
  isUnconfiguredProfile,
  type ExecutionCapability,
  type ExecutionProfile,
  type ProjectExecutionProfileMode,
} from '../shared/execution-profiles.ts';
import {
  defaultHarnessIdForDriver,
  harnessDriverLabels,
  harnessDrivers,
  type HarnessInstance,
} from '../shared/harnesses.ts';
import type { AgentKind, ModelDiscovery, Project, Provider, Settings } from '../shared/types.ts';
import { api } from './api.ts';
import { ErrorText } from './error-text.tsx';
import { useLocale } from './locale/provider.tsx';

type AgentModel = { id: string; provider?: string; reasoningEfforts?: string[] };

interface ProfileDraft {
  id?: string;
  name: string;
  agentKind: AgentKind;
  harnessId?: string;
  providerId: string;
  model: string;
  effort: string;
  customModel: boolean;
  capabilities: ExecutionCapability[];
}

const DEFAULT_NEW_CAPABILITIES: ExecutionCapability[] = [
  'coordination',
  'backend',
  'frontend',
  'fullstack',
  'research',
  'review',
];

function providerDisplayName(
  agentKind: AgentKind,
  providerId: string,
  providers: Provider[],
  officialLabel: string,
) {
  if (agentKind !== 'codex') return providerId;
  const found = providers.find((item) => item.id === providerId);
  if (!found) return providerId;
  return found.kind === 'codex' ? officialLabel : found.name;
}

function defaultProviderIdFor(agentKind: AgentKind, providers: Provider[]): string {
  if (agentKind === 'codex') return providers[0]?.id ?? 'codex';
  if (agentKind === 'claude') return 'claude';
  if (agentKind === 'acp') return 'acp';
  return '';
}

function isBuiltInDefaultHarness(agentKind: AgentKind, harnessId?: string): boolean {
  if (!harnessId) return true;
  return harnessId === defaultHarnessIdForDriver(agentKind);
}

function hasCustomHarnessOverrides(instance?: HarnessInstance): boolean {
  return Boolean(
    instance &&
      (instance.configDir?.trim() || instance.binaryPath?.trim() || instance.args?.length),
  );
}

export function ExecutionProfilesEditor({
  project,
  settings,
  providers,
  harnesses = [],
  busy = false,
  reload,
}: {
  project?: Project;
  settings: Settings;
  providers: Provider[];
  harnesses?: HarnessInstance[];
  busy?: boolean;
  reload: () => Promise<void>;
}) {
  const { t } = useLocale();
  const mode: ProjectExecutionProfileMode = project
    ? (project.executionProfileMode ?? 'inherit')
    : 'override';
  const isInherited = Boolean(project && mode === 'inherit');
  const effective = effectiveExecutionProfiles(project, settings);
  const isSeed = isOmpSeedExecutionProfiles(effective.profiles);
  const visibleProfiles = isSeed ? [] : effective.profiles;
  const enabledHarnesses = harnesses.filter((item) => item.enabled);

  const pickHarnessForDriver = useCallback(
    (driver: AgentKind): HarnessInstance | undefined => {
      const builtInId = defaultHarnessIdForDriver(driver);
      return (
        enabledHarnesses.find((item) => item.id === builtInId) ??
        enabledHarnesses.find((item) => item.driver === driver)
      );
    },
    [enabledHarnesses],
  );

  const [draft, setDraft] = useState<ProfileDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [checking, setChecking] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState<string | Error>('');
  const [agentDiscovery, setAgentDiscovery] = useState<{
    key: string;
    models: AgentModel[];
    available: boolean;
    error?: string;
  }>();
  const [agentLoading, setAgentLoading] = useState(false);
  const [agentRevision, setAgentRevision] = useState(0);
  const [codexDiscovery, setCodexDiscovery] = useState<ModelDiscovery>();
  const [codexLoading, setCodexLoading] = useState(false);
  const [codexRevision, setCodexRevision] = useState(0);
  const codexCache = useRef(new Map<string, Promise<ModelDiscovery>>());

  const discoverCodex = useCallback(
    (providerId: string, harnessId: string | undefined, refresh = false) => {
      if (!providerId) return Promise.resolve<ModelDiscovery>({ ok: true, models: [] });
      const provider = providers.find((item) => item.id === providerId);
      const effectiveHarnessId = harnessId ?? defaultHarnessIdForDriver('codex');
      const harnessRecord = effectiveHarnessId
        ? harnesses.find((item) => item.id === effectiveHarnessId)
        : undefined;
      const useHarness =
        Boolean(effectiveHarnessId) &&
        provider?.kind !== 'custom' &&
        (!isBuiltInDefaultHarness('codex', effectiveHarnessId) ||
          hasCustomHarnessOverrides(harnessRecord));
      const overrideSig = harnessRecord
        ? `${harnessRecord.binaryPath ?? ''}|${(harnessRecord.args ?? []).join(' ')}|${harnessRecord.configDir ?? ''}`
        : '';
      const cacheKey = useHarness
        ? `harness:${effectiveHarnessId}:${providerId}:${overrideSig}`
        : `provider:${providerId}`;
      if (refresh || !codexCache.current.has(cacheKey)) {
        const request = useHarness
          ? api<{ ok: boolean; available?: boolean; models?: AgentModel[]; error?: string }>(
              `/harnesses/${encodeURIComponent(effectiveHarnessId!)}/models`,
              { providerId },
            )
              .then<ModelDiscovery>((result) =>
                result.ok
                  ? {
                      ok: true,
                      models: (result.models ?? []).map((item) => ({
                        id: item.id,
                        reasoningEfforts: item.reasoningEfforts,
                      })),
                    }
                  : {
                      ok: false,
                      code: 'unavailable',
                      error: result.error ?? t('runtime.unavailable'),
                    },
              )
              .catch<ModelDiscovery>((err) => ({
                ok: false,
                code: 'connection',
                error: String(err),
              }))
          : api<ModelDiscovery>(`/providers/${encodeURIComponent(providerId)}/models`, {}).catch<ModelDiscovery>(
              (err) => ({ ok: false, code: 'connection', error: String(err) }),
            );
        codexCache.current.set(cacheKey, request);
      }
      return codexCache.current.get(cacheKey)!;
    },
    [harnesses, providers, t],
  );

  useEffect(() => {
    if (!draft || draft.agentKind === 'codex') return;
    let active = true;
    const effectiveHarnessId = draft.harnessId ?? defaultHarnessIdForDriver(draft.agentKind);
    const harnessRecord = effectiveHarnessId
      ? harnesses.find((item) => item.id === effectiveHarnessId)
      : undefined;
    const useHarness = Boolean(
      effectiveHarnessId &&
        (draft.agentKind === 'claude' ||
          draft.agentKind === 'acp' ||
          !isBuiltInDefaultHarness('omp', effectiveHarnessId) ||
          hasCustomHarnessOverrides(harnessRecord)),
    );
    const key = `${draft.agentKind}:${draft.harnessId ?? ''}`;
    setAgentLoading(true);
    const request = useHarness
      ? api<{ models?: AgentModel[]; available?: boolean; ok?: boolean; error?: string }>(
          `/harnesses/${encodeURIComponent(effectiveHarnessId!)}/models`,
          {},
        )
      : api<{ models?: AgentModel[]; available?: boolean; ok?: boolean; error?: string }>(
          `/agents/${draft.agentKind}/models`,
        );
    void request
      .then((result) => {
        if (active) {
          setAgentDiscovery({
            key,
            models: result.models ?? [],
            available: Boolean(result.available ?? result.ok),
            error: result.error,
          });
        }
      })
      .catch((err) => {
        if (active) {
          setAgentDiscovery({
            key,
            models: [],
            available: false,
            error: String(err),
          });
        }
      })
      .finally(() => {
        if (active) setAgentLoading(false);
      });
    return () => {
      active = false;
    };
  }, [draft?.agentKind, draft?.harnessId, harnesses, agentRevision]);

  useEffect(() => {
    if (!draft || draft.agentKind !== 'codex') return;
    let active = true;
    setCodexDiscovery(undefined);
    setCodexLoading(true);
    void discoverCodex(draft.providerId, draft.harnessId).then((result) => {
      if (active) {
        setCodexDiscovery(result);
        setCodexLoading(false);
      }
    });
    return () => {
      active = false;
    };
  }, [draft?.agentKind, draft?.providerId, draft?.harnessId, codexRevision, discoverCodex]);

  function openNew(defaultAgent?: AgentKind) {
    const agentKind =
      defaultAgent ?? visibleProfiles[0]?.agentKind ?? settings.defaultAgent ?? 'omp';
    const pickedHarness = pickHarnessForDriver(agentKind);
    setError('');
    setStatus('');
    setDraft({
      name: '',
      agentKind,
      harnessId: pickedHarness?.id,
      providerId: defaultProviderIdFor(agentKind, providers),
      model: '',
      effort: 'medium',
      customModel: false,
      capabilities: [...DEFAULT_NEW_CAPABILITIES],
    });
  }

  function openEdit(profile: ExecutionProfile) {
    setError('');
    setStatus('');
    const resolvedHarnessId =
      profile.harnessId ??
      defaultHarnessIdForDriver(profile.agentKind) ??
      pickHarnessForDriver(profile.agentKind)?.id;
    setDraft({
      id: profile.id,
      name: profile.name,
      agentKind: profile.agentKind,
      harnessId: resolvedHarnessId,
      providerId: isUnconfiguredProfile(profile)
        ? defaultProviderIdFor(profile.agentKind, providers)
        : profile.providerId,
      model: isUnconfiguredProfile(profile) ? '' : profile.model,
      effort: isUnconfiguredProfile(profile) ? 'medium' : profile.effort,
      customModel: Boolean(profile.customModel),
      capabilities: [...profile.capabilities],
    });
  }

  async function switchScope(nextMode: ProjectExecutionProfileMode) {
    if (!project || saving) return;
    setSaving(true);
    setError('');
    setStatus('');
    try {
      await api(
        `/projects/${project.id}/execution-profiles`,
        nextMode === 'inherit'
          ? { mode: 'inherit' }
          : { mode: 'override', executionProfiles: isSeed ? [] : effective.profiles },
        'PUT',
      );
      setDraft(null);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function overrideAndAdd() {
    if (!project || saving) return;
    setSaving(true);
    setError('');
    setStatus('');
    try {
      await api(
        `/projects/${project.id}/execution-profiles`,
        { mode: 'override', executionProfiles: isSeed ? [] : effective.profiles },
        'PUT',
      );
      await reload();
      openNew();
    } catch (err) {
      setError(err instanceof Error ? err : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function removeProfile(profileId: string) {
    if (saving || busy) return;
    setSaving(true);
    setError('');
    setStatus('');
    try {
      const path = project
        ? `/projects/${project.id}/execution-profiles/${encodeURIComponent(profileId)}`
        : `/execution-profiles/${encodeURIComponent(profileId)}`;
      await api(path, {}, 'DELETE');
      if (draft?.id === profileId) setDraft(null);
      await reload();
      setStatus(t('execProfiles.deleted'));
    } catch (err) {
      setError(err instanceof Error ? err : String(err));
    } finally {
      setSaving(false);
    }
  }

  function buildPayload(value: ProfileDraft) {
    const providerId =
      value.providerId.trim() || defaultProviderIdFor(value.agentKind, providers) || value.agentKind;
    return {
      name: value.name.trim(),
      agentKind: value.agentKind,
      ...(value.harnessId ? { harnessId: value.harnessId } : {}),
      providerId,
      model: value.model.trim(),
      effort: value.effort.trim(),
      ...(value.customModel ? { customModel: true } : {}),
      capabilities: value.capabilities,
    };
  }

  async function checkDraft() {
    if (!draft || checking) return;
    if (!draft.capabilities.length) {
      setError(t('execProfiles.capabilitiesRequired'));
      return;
    }
    setChecking(true);
    setError('');
    setStatus(t('execProfiles.checking'));
    try {
      await api('/execution-profiles/check', buildPayload(draft), 'POST');
      setStatus(t('execProfiles.checked'));
    } catch (err) {
      setStatus('');
      setError(err instanceof Error ? err : String(err));
    } finally {
      setChecking(false);
    }
  }

  async function saveDraft(event: React.FormEvent) {
    event.preventDefault();
    if (!draft || saving || busy) return;
    if (!draft.capabilities.length) {
      setError(t('execProfiles.capabilitiesRequired'));
      return;
    }
    setSaving(true);
    setError('');
    setStatus('');
    try {
      const payload = buildPayload(draft);
      const base = project
        ? `/projects/${project.id}/execution-profiles`
        : '/execution-profiles';
      const result = await api<{ warnings?: string[] }>(
        draft.id ? `${base}/${encodeURIComponent(draft.id)}` : base,
        payload,
        draft.id ? 'PATCH' : 'POST',
      );
      await reload();
      setDraft(null);
      const warnings = result.warnings ?? [];
      setStatus(
        warnings.length
          ? `${t('execProfiles.saved')} ${warnings.join('; ')}`
          : t('execProfiles.saved'),
      );
    } catch (err) {
      setError(err instanceof Error ? err : String(err));
    } finally {
      setSaving(false);
    }
  }

  function toggleCapability(capability: ExecutionCapability) {
    if (!draft) return;
    const has = draft.capabilities.includes(capability);
    const next = has
      ? draft.capabilities.filter((item) => item !== capability)
      : [...draft.capabilities, capability];
    setDraft({ ...draft, capabilities: next });
  }

  const codexProvider =
    draft?.agentKind === 'codex'
      ? providers.find((item) => item.id === draft.providerId)
      : undefined;
  const codexModels = codexDiscovery?.ok ? codexDiscovery.models : [];
  const codexModel = codexModels.find((item) => item.id === draft?.model);
  const codexCustomProvider = codexProvider?.kind === 'custom';
  const codexEfforts = codexModel?.reasoningEfforts ?? (codexCustomProvider ? undefined : []);

  const currentAgentKey = draft ? `${draft.agentKind}:${draft.harnessId ?? ''}` : '';
  const activeAgentDiscovery =
    agentDiscovery?.key === currentAgentKey ? agentDiscovery : undefined;
  const agentModels = activeAgentDiscovery?.available ? activeAgentDiscovery.models : [];
  const resolvedAgentProvider = (item: AgentModel) => item.provider || (draft?.agentKind ?? '');
  const agentSelected = agentModels.find(
    (item) =>
      item.id === draft?.model &&
      (draft.agentKind === 'omp'
        ? (item.provider ?? '') === draft.providerId
        : !item.provider || item.provider === draft.providerId || !draft.providerId),
  );
  const agentEfforts = agentSelected?.reasoningEfforts;

  const selectedHarnessRecord = draft?.harnessId
    ? harnesses.find((item) => item.id === draft.harnessId)
    : undefined;

  return (
    <div className="exec-profiles-manager">
      <section className="settings-block">
        <div className="exec-profiles-header">
          <div>
            <h3>{t('execProfiles.title')}</h3>
            <p className="settings-hint">{t('execProfiles.hint')}</p>
          </div>
          {!draft && (
            <button
              type="button"
              className="primary-button"
              disabled={busy || saving}
              onClick={() => (isInherited ? void overrideAndAdd() : openNew())}
            >
              <Plus size={15} aria-hidden="true" />
              {t(isInherited ? 'execProfiles.overrideAndAdd' : 'execProfiles.add')}
            </button>
          )}
        </div>

        {project && (
          <div className="exec-scope-bar">
            <div className="agent-switch" role="group" aria-label={t('execProfiles.scopeLabel')}>
              <button
                type="button"
                data-profile-scope="inherit"
                aria-pressed={mode === 'inherit'}
                disabled={busy || saving}
                onClick={() => void switchScope('inherit')}
              >
                {t('execProfiles.scopeInherit')}
              </button>
              <button
                type="button"
                data-profile-scope="override"
                aria-pressed={mode === 'override'}
                disabled={busy || saving}
                onClick={() => void switchScope('override')}
              >
                {t('execProfiles.scopeOverride')}
              </button>
            </div>
            <p className="settings-hint">
              {t(isInherited ? 'execProfiles.scopeInheritHint' : 'execProfiles.scopeOverrideHint')}
            </p>
          </div>
        )}

        {error && (
          <p role="alert" className="check-failed">
            <ErrorText error={error} />
          </p>
        )}
        {status && (
          <p role="status" className="check-ok">
            {status}
          </p>
        )}

        {draft && (
          <form className="exec-profile-form" onSubmit={(event) => void saveDraft(event)}>
            <fieldset className="assignment" disabled={busy || saving || checking}>
              <legend>{t(draft.id ? 'execProfiles.edit' : 'execProfiles.add')}</legend>
              <div className="exec-form-grid">
                <label>
                  {t('execProfiles.name')}
                  <input
                    aria-label={t('execProfiles.name')}
                    required
                    maxLength={100}
                    placeholder={t('execProfiles.namePlaceholder')}
                    value={draft.name}
                    onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                  />
                </label>
                <label>
                  {t('execProfiles.agent')}
                  <select
                    aria-label={t('execProfiles.agent')}
                    value={draft.agentKind}
                    onChange={(event) => {
                      const nextAgent = event.target.value as AgentKind;
                      const matchedHarness = pickHarnessForDriver(nextAgent);
                      setDraft({
                        ...draft,
                        agentKind: nextAgent,
                        harnessId: matchedHarness?.id,
                        providerId: defaultProviderIdFor(nextAgent, providers),
                        model: '',
                        effort: 'medium',
                        customModel: false,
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

              {harnesses.length > 0 && (
                <div className="exec-harness-field">
                  <label>
                    {t('execProfiles.harness')}
                    <select
                      aria-label={t('execProfiles.harness')}
                      value={draft.harnessId ?? ''}
                      onChange={(event) => {
                        const nextId = event.target.value;
                        if (!nextId) {
                          setDraft({ ...draft, harnessId: undefined });
                          return;
                        }
                        const picked = harnesses.find((item) => item.id === nextId);
                        if (!picked) return;
                        const driverChanged = picked.driver !== draft.agentKind;
                        setDraft({
                          ...draft,
                          harnessId: picked.id,
                          agentKind: picked.driver,
                          providerId: driverChanged
                            ? defaultProviderIdFor(picked.driver, providers)
                            : draft.providerId || defaultProviderIdFor(picked.driver, providers),
                          model: driverChanged ? '' : draft.model,
                          effort: driverChanged ? 'medium' : draft.effort,
                          customModel: driverChanged ? false : draft.customModel,
                        });
                      }}
                    >
                      <option value="">{t('execProfiles.harnessDefault')}</option>
                      {draft.harnessId && !selectedHarnessRecord && (
                        <option value={draft.harnessId}>
                          {t('execProfiles.harnessUnavailable')} {draft.harnessId}
                        </option>
                      )}
                      {selectedHarnessRecord && !selectedHarnessRecord.enabled && (
                        <option value={selectedHarnessRecord.id}>
                          {selectedHarnessRecord.name} ({harnessDriverLabels[selectedHarnessRecord.driver]} ·{' '}
                          {t('execProfiles.harnessDisabled')})
                        </option>
                      )}
                      {enabledHarnesses.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.name} ({harnessDriverLabels[item.driver]})
                          {item.configDir ? ` · ${item.configDir}` : ''}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              )}

              {draft.agentKind === 'codex' ? (
                <>
                  <div className="assignment-fields">
                    <label>
                      {t('execProfiles.provider')}
                      <select
                        aria-label={t('execProfiles.provider')}
                        required
                        value={draft.providerId}
                        onChange={(event) =>
                          setDraft({
                            ...draft,
                            providerId: event.target.value,
                            model: '',
                            effort: '',
                            customModel: false,
                          })
                        }
                      >
                        {!codexProvider && draft.providerId && (
                          <option value={draft.providerId}>
                            {t('ui.providerUnavailable')} {draft.providerId}
                          </option>
                        )}
                        {providers.map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.kind === 'codex' ? t('ui.officialCodexLogin') : item.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      {t('execProfiles.model')}
                      {draft.customModel && codexCustomProvider ? (
                        <input
                          aria-label={t('execProfiles.model')}
                          required
                          maxLength={256}
                          value={draft.model}
                          onChange={(event) => setDraft({ ...draft, model: event.target.value })}
                        />
                      ) : (
                        <select
                          aria-label={t('execProfiles.model')}
                          required
                          disabled={codexLoading}
                          value={draft.model}
                          onChange={(event) => {
                            const picked = codexModels.find(
                              (item) => item.id === event.target.value,
                            );
                            setDraft({
                              ...draft,
                              model: event.target.value,
                              effort: picked?.reasoningEfforts?.includes(draft.effort)
                                ? draft.effort
                                : (picked?.reasoningEfforts?.[0] ?? draft.effort),
                            });
                          }}
                        >
                          <option value="">
                            {codexLoading ? t('ui.fetchingModels') : t('ui.selectAModel')}
                          </option>
                          {draft.model && !codexModel && (
                            <option value={draft.model}>
                              {draft.model} (
                              {codexLoading ? t('ui.fetchingList') : t('ui.notInCurrentList')})
                            </option>
                          )}
                          {codexModels.map((item) => (
                            <option key={item.id} value={item.id}>
                              {item.id}
                            </option>
                          ))}
                        </select>
                      )}
                    </label>
                    <label>
                      {t('execProfiles.effort')}
                      {codexEfforts && codexEfforts.length > 0 ? (
                        <select
                          aria-label={t('execProfiles.effort')}
                          required
                          disabled={codexLoading}
                          value={draft.effort}
                          onChange={(event) => setDraft({ ...draft, effort: event.target.value })}
                        >
                          {!codexEfforts.includes(draft.effort) && (
                            <option value={draft.effort}>
                              {draft.effort || t('ui.selectEffort')} {t('ui.unverified')}
                            </option>
                          )}
                          {codexEfforts.map((item) => (
                            <option key={item} value={item}>
                              {item}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          aria-label={t('execProfiles.effort')}
                          required
                          value={draft.effort}
                          placeholder={t('ui.forExampleLowMediumHigh')}
                          onChange={(event) => setDraft({ ...draft, effort: event.target.value })}
                        />
                      )}
                    </label>
                  </div>
                  <div className="assignment-actions">
                    <button
                      type="button"
                      className="text-button"
                      disabled={codexLoading || !codexProvider}
                      onClick={() => {
                        void discoverCodex(draft.providerId, draft.harnessId, true);
                        setCodexRevision((value) => value + 1);
                      }}
                    >
                      <RefreshCw size={13} aria-hidden="true" />
                      {t('ui.refreshModelList')}
                    </button>
                    {codexCustomProvider && (
                      <label className="assignment-custom">
                        <input
                          type="checkbox"
                          checked={draft.customModel}
                          onChange={(event) =>
                            setDraft({ ...draft, customModel: event.target.checked })
                          }
                        />
                        {t('ui.customModelId')}
                      </label>
                    )}
                  </div>
                  {codexDiscovery && !codexDiscovery.ok && (
                    <p role="status">
                      {codexDiscovery.error}
                      {codexCustomProvider
                        ? t('ui.youCanExplicitlyChooseACustomModel')
                        : t('ui.officialModelsMustBeSelectedFromA')}
                    </p>
                  )}
                </>
              ) : (
                <>
                  {activeAgentDiscovery && !activeAgentDiscovery.available && (
                    <p role="alert" className="check-failed">
                      {t('runtime.unavailable')} {activeAgentDiscovery.error}
                    </p>
                  )}
                  {!agentLoading &&
                    activeAgentDiscovery?.available &&
                    agentModels.length === 0 && (
                      <p role="status" className="settings-hint">
                        {t('execProfiles.noModelsDiscovered')}
                      </p>
                    )}
                  <div className="assignment-fields">
                    {!draft.customModel && agentModels.length > 0 ? (
                      <label className="exec-omp-model-field">
                        {t('execProfiles.model')}
                        <select
                          aria-label={t('execProfiles.model')}
                          required
                          disabled={agentLoading}
                          value={
                            draft.model
                              ? JSON.stringify([
                                  draft.agentKind === 'omp'
                                    ? draft.providerId
                                    : (agentSelected?.provider ?? draft.providerId) || draft.agentKind,
                                  draft.model,
                                ])
                              : ''
                          }
                          onChange={(event) => {
                            if (!event.target.value) {
                              setDraft({
                                ...draft,
                                providerId: defaultProviderIdFor(draft.agentKind, providers),
                                model: '',
                              });
                              return;
                            }
                            const [providerId, model] = JSON.parse(event.target.value) as string[];
                            const picked = agentModels.find(
                              (item) =>
                                item.id === model &&
                                (draft.agentKind === 'omp'
                                  ? (item.provider ?? '') === providerId
                                  : resolvedAgentProvider(item) === providerId),
                            );
                            setDraft({
                              ...draft,
                              providerId: providerId || draft.agentKind,
                              model,
                              effort: picked?.reasoningEfforts?.includes(draft.effort)
                                ? draft.effort
                                : (picked?.reasoningEfforts?.[0] ?? draft.effort),
                            });
                          }}
                        >
                          <option value="">
                            {agentLoading ? t('ui.fetchingModels') : t('ui.selectAModel')}
                          </option>
                          {draft.model && !agentSelected && (
                            <option
                              value={JSON.stringify([
                                draft.providerId || draft.agentKind,
                                draft.model,
                              ])}
                            >
                              {draft.providerId || draft.agentKind} / {draft.model}
                            </option>
                          )}
                          {agentModels.map((item) => {
                            const prov =
                              draft.agentKind === 'omp'
                                ? (item.provider ?? '')
                                : resolvedAgentProvider(item);
                            return (
                              <option
                                key={`${prov}/${item.id}`}
                                value={JSON.stringify([prov, item.id])}
                              >
                                {prov ? `${prov} / ${item.id}` : item.id}
                              </option>
                            );
                          })}
                        </select>
                      </label>
                    ) : (
                      <>
                        <label>
                          {t('execProfiles.provider')}
                          <input
                            aria-label={t('execProfiles.provider')}
                            required
                            maxLength={100}
                            placeholder={t('execProfiles.providerIdPlaceholder')}
                            value={draft.providerId}
                            onChange={(event) =>
                              setDraft({ ...draft, providerId: event.target.value })
                            }
                          />
                        </label>
                        <label>
                          {t('execProfiles.model')}
                          <input
                            aria-label={t('execProfiles.model')}
                            required
                            maxLength={256}
                            placeholder={t('execProfiles.modelPlaceholder')}
                            value={draft.model}
                            onChange={(event) => setDraft({ ...draft, model: event.target.value })}
                          />
                        </label>
                      </>
                    )}
                    <label>
                      {t('execProfiles.effort')}
                      {agentEfforts && agentEfforts.length > 0 ? (
                        <select
                          aria-label={t('execProfiles.effort')}
                          required
                          value={draft.effort}
                          onChange={(event) => setDraft({ ...draft, effort: event.target.value })}
                        >
                          {!agentEfforts.includes(draft.effort) && (
                            <option value={draft.effort}>{draft.effort}</option>
                          )}
                          {agentEfforts.map((item) => (
                            <option key={item} value={item}>
                              {item}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          aria-label={t('execProfiles.effort')}
                          required
                          value={draft.effort}
                          placeholder={t('ui.forExampleLowMediumHigh')}
                          onChange={(event) => setDraft({ ...draft, effort: event.target.value })}
                        />
                      )}
                    </label>
                  </div>
                  <div className="assignment-actions">
                    <button
                      type="button"
                      className="text-button"
                      disabled={agentLoading}
                      onClick={() => setAgentRevision((value) => value + 1)}
                    >
                      <RefreshCw size={13} aria-hidden="true" />
                      {t('runtime.refreshModels')}
                    </button>
                    <label className="assignment-custom">
                      <input
                        type="checkbox"
                        checked={draft.customModel}
                        onChange={(event) =>
                          setDraft({ ...draft, customModel: event.target.checked })
                        }
                      />
                      {t('ui.customModelId')}
                    </label>
                  </div>
                </>
              )}

              <div
                className="capability-picker"
                role="group"
                aria-label={t('execProfiles.capabilities')}
              >
                <span className="capability-picker-label">{t('execProfiles.capabilities')}</span>
                <div className="capability-chips">
                  {executionCapabilities.map((capability) => {
                    const checked = draft.capabilities.includes(capability);
                    return (
                      <label
                        key={capability}
                        className={`capability-chip ${checked ? 'is-selected' : ''}`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleCapability(capability)}
                        />
                        {checked && <Check size={12} aria-hidden="true" />}
                        <span>{t(`capability.${capability}`)}</span>
                      </label>
                    );
                  })}
                </div>
              </div>

              <div className="exec-form-actions">
                <button
                  type="button"
                  className="secondary-button"
                  disabled={checking || saving}
                  onClick={() => void checkDraft()}
                >
                  {checking ? t('settings.checking') : t('execProfiles.check')}
                </button>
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
                    {t('execProfiles.cancel')}
                  </button>
                  <button type="submit" className="primary-button" disabled={saving || checking}>
                    {saving ? t('ui.saving') : t('execProfiles.save')}
                  </button>
                </div>
              </div>
            </fieldset>
          </form>
        )}

        {isSeed && <p className="inline-warning">{t('execProfiles.seedBanner')}</p>}

        {visibleProfiles.length === 0 ? (
          <p className="muted exec-profiles-empty">{t('execProfiles.empty')}</p>
        ) : (
          <ul className="exec-profile-list" aria-label={t('execProfiles.list')}>
            {visibleProfiles.map((item) => {
              const resolvedHarnessId = item.harnessId ?? defaultHarnessIdForDriver(item.agentKind);
              const harnessInstance = resolvedHarnessId
                ? harnesses.find((entry) => entry.id === resolvedHarnessId)
                : undefined;
              const harnessBadge = harnessInstance?.name ?? item.harnessId;
              return (
                <li key={item.id} className="exec-profile-card" data-profile-id={item.id}>
                  <div className="exec-profile-head">
                    <div className="exec-profile-title">
                      <strong>{item.name}</strong>
                      <span className="exec-backend-badge">
                        {harnessDriverLabels[item.agentKind] ?? item.agentKind}
                      </span>
                      {harnessBadge && (
                        <span
                          className="capability-tag exec-harness-badge"
                          title={harnessInstance?.configDir}
                        >
                          {harnessBadge}
                        </span>
                      )}
                    </div>
                    {!isInherited && (
                      <div className="exec-profile-actions">
                        <button
                          type="button"
                          className="text-button"
                          disabled={busy || saving}
                          aria-label={`${t('execProfiles.edit')} ${item.name}`}
                          onClick={() => openEdit(item)}
                        >
                          <Pencil size={13} aria-hidden="true" />
                          {t('execProfiles.edit')}
                        </button>
                        <button
                          type="button"
                          className="text-button danger-text"
                          disabled={busy || saving}
                          aria-label={`${t('execProfiles.delete')} ${item.name}`}
                          onClick={() => void removeProfile(item.id)}
                        >
                          <Trash2 size={13} aria-hidden="true" />
                          {t('execProfiles.delete')}
                        </button>
                      </div>
                    )}
                  </div>
                  <p className="exec-profile-meta">
                    {providerDisplayName(
                      item.agentKind,
                      item.providerId,
                      providers,
                      t('ui.officialCodexLogin'),
                    )}{' '}
                    / <code>{item.model}</code> · {item.effort}
                  </p>
                  <div className="exec-profile-capabilities">
                    {item.capabilities.map((capability) => (
                      <span key={capability} className="capability-tag">
                        {t(`capability.${capability}`)}
                      </span>
                    ))}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        <p className="settings-hint">{t('runtime.future')}</p>
      </section>
    </div>
  );
}
