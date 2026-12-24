import { useEffect, useLayoutEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, ChevronLeft, ChevronRight, LoaderCircle } from 'lucide-react';
import type {
  AgentKind,
  HarnessInstance,
  ModelDiscovery,
  Profile,
  Project,
  Settings,
} from '../shared/types.ts';
import {
  effectiveExecutionProfiles,
  isOmpSeedExecutionProfiles,
  selectExecutionProfile,
  type ExecutionProfile,
} from '../shared/execution-profiles.ts';
import { defaultHarnessIdForDriver } from '../shared/harnesses.ts';
import { api } from './api.ts';
import { ErrorText } from './error-text.tsx';
import { useLocale } from './locale/provider.tsx';
import { unset } from './ui.tsx';

type Model = { id: string; provider?: string; reasoningEfforts?: string[] };

export function PMModelControl({
  project,
  settings,
  agent,
  harnessId,
  harnesses,
  profile,
  onSave,
}: {
  project: Project;
  settings: Settings;
  agent: AgentKind;
  harnessId?: string;
  harnesses?: HarnessInstance[];
  profile?: Profile;
  onSave: () => Promise<void>;
}) {
  const { t } = useLocale();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [pane, setPane] = useState<'root' | 'model' | 'effort'>('root');
  const [query, setQuery] = useState('');
  useLayoutEffect(() => {
    const element = menu.current;
    if (!element) return;
    if (open) element.showPopover();
    else if (element.matches(':popover-open')) element.hidePopover();
  }, [open]);
  useEffect(() => {
    const element = menu.current;
    if (!element) return;
    const toggled = () => {
      if (!element.matches(':popover-open')) {
        setOpen(false);
        setPane('root');
        setQuery('');
      }
    };
    element.addEventListener('toggle', toggled);
    return () => element.removeEventListener('toggle', toggled);
  }, []);
  const [models, setModels] = useState<Model[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<Error>();
  const [revision, setRevision] = useState(0);
  const providerId =
    profile?.providerId ?? (agent === 'codex' ? 'codex' : agent === 'omp' ? '' : agent);
  const catalog = useRef<{ key: string; revision: number; at: number }>(undefined);
  useEffect(() => {
    if (!open) return;
    const effectiveHarnessId = harnessId ?? defaultHarnessIdForDriver(agent);
    const harnessRecord = effectiveHarnessId
      ? harnesses?.find((item) => item.id === effectiveHarnessId)
      : undefined;
    const hasCustomOverrides = Boolean(
      harnessRecord &&
        (harnessRecord.configDir?.trim() ||
          harnessRecord.binaryPath?.trim() ||
          harnessRecord.args?.length),
    );
    const isCustomHarness = Boolean(
      effectiveHarnessId &&
        (agent === 'claude' ||
          agent === 'acp' ||
          effectiveHarnessId !== defaultHarnessIdForDriver(agent) ||
          hasCustomOverrides),
    );
    const useHarnessModels =
      isCustomHarness && (agent !== 'codex' || providerId === 'codex');
    const overrideSig = harnessRecord
      ? `${harnessRecord.binaryPath ?? ''}|${(harnessRecord.args ?? []).join(' ')}|${harnessRecord.configDir ?? ''}`
      : '';
    const key = useHarnessModels
      ? `harness:${effectiveHarnessId}:${providerId}:${overrideSig}`
      : agent === 'codex'
        ? `codex:${providerId}`
        : agent;
    if (
      catalog.current?.key === key &&
      catalog.current.revision === revision &&
      Date.now() - catalog.current.at < 5 * 60_000
    )
      return;
    let current = true;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    setLoading(true);
    setError(undefined);
    const load = async () => {
      if (useHarnessModels && effectiveHarnessId) {
        const result = await api<{
          models?: Model[];
          available?: boolean;
          ok?: boolean;
          error?: string;
        }>(
          `/harnesses/${encodeURIComponent(effectiveHarnessId)}/models`,
          agent === 'codex' ? { providerId } : {},
          'POST',
          controller.signal,
        );
        if (!(result.available ?? result.ok))
          throw new Error(result.error ?? t('runtime.unavailable'));
        return result.models ?? [];
      }
      if (agent !== 'codex') {
        const result = await api<{ models: Model[]; available: boolean; error?: string }>(
          `/agents/${agent}/models`,
          undefined,
          'GET',
          controller.signal,
        );
        if (!result.available) throw new Error(result.error ?? t('runtime.unavailable'));
        return result.models;
      }
      const result = await api<ModelDiscovery>(
        `/providers/${encodeURIComponent(providerId)}/models`,
        {},
        'POST',
        controller.signal,
      );
      if (!result.ok) throw new Error(result.error);
      return result.models;
    };
    void load()
      .then((result) => {
        if (current) {
          catalog.current = { key, revision, at: Date.now() };
          setModels(result);
        }
      })
      .catch((error) => {
        if (current) setError(error instanceof Error ? error : new Error(String(error)));
      })
      .finally(() => {
        clearTimeout(timer);
        if (current) setLoading(false);
      });
    return () => {
      current = false;
      clearTimeout(timer);
      controller.abort();
    };
  }, [open, agent, harnessId, harnesses, providerId, revision, t]);

  const modelProvider = (model: Model) =>
    agent === 'omp'
      ? (model.provider ?? '')
      : agent === 'codex'
        ? providerId
        : (model.provider ?? (providerId || agent));
  const key = (model: Model) => JSON.stringify([modelProvider(model), model.id]);
  const value = JSON.stringify([providerId, profile?.model ?? '']);
  const selected = models.find((model) => key(model) === value);
  const efforts = selected?.reasoningEfforts;
  const modelLabel = unset(profile?.model) ? t('runtime.unconfigured') : profile?.model;
  const effort = unset(profile?.effort) ? '' : profile?.effort;
  async function save(next: Profile) {
    if (saving) return;
    setSaving(true);
    setError(undefined);
    try {
      // Update only this project's coordination execution profile; active Runs and other
      // capabilities keep their existing configurations untouched.
      const effective = effectiveExecutionProfiles(project, settings);
      const currentList = isOmpSeedExecutionProfiles(effective.profiles)
        ? []
        : effective.profiles.map((item) => structuredClone(item));
      const matched = selectExecutionProfile(currentList, effective.scope, {
        responsibility: 'coordination',
        requestedCapability: 'coordination',
      });
      const nextList: ExecutionProfile[] = [];
      if (matched.ok) {
        const target = matched.profileRecord;
        const otherCapabilities = target.capabilities.filter((cap) => cap !== 'coordination');
        if (otherCapabilities.length === 0) {
          for (const item of currentList) {
            nextList.push(
              item.id === target.id
                ? {
                    ...item,
                    agentKind: agent,
                    ...(harnessId ?? item.harnessId
                      ? { harnessId: harnessId ?? item.harnessId }
                      : {}),
                    providerId: next.providerId,
                    model: next.model,
                    effort: next.effort,
                    customModel: next.customModel,
                  }
                : item,
            );
          }
        } else {
          nextList.push({
            id: `coord-${project.id.slice(0, 8)}-${Date.now().toString(36)}`,
            name: next.model,
            agentKind: agent,
            ...(harnessId ?? target.harnessId
              ? { harnessId: harnessId ?? target.harnessId }
              : {}),
            providerId: next.providerId,
            model: next.model,
            effort: next.effort,
            ...(next.customModel ? { customModel: true } : {}),
            capabilities: ['coordination'],
          });
          for (const item of currentList) {
            nextList.push(
              item.id === target.id ? { ...item, capabilities: otherCapabilities } : item,
            );
          }
        }
      } else {
        nextList.push(
          {
            id: `coord-${project.id.slice(0, 8)}-${Date.now().toString(36)}`,
            name: next.model,
            agentKind: agent,
            ...(harnessId ? { harnessId } : {}),
            providerId: next.providerId,
            model: next.model,
            effort: next.effort,
            ...(next.customModel ? { customModel: true } : {}),
            capabilities: ['coordination'],
          },
          ...currentList,
        );
      }
      await api(
        `/projects/${project.id}/runtime`,
        {
          executionProfileMode: 'override',
          executionProfiles: nextList,
        },
        'PATCH',
      );
      await onSave();
      setOpen(false);
      trigger.current?.focus();
    } catch (error) {
      setError(error instanceof Error ? error : new Error(String(error)));
    } finally {
      setSaving(false);
    }
  }
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const button = trigger.current;
      const element = menu.current;
      if (!button || !element) return;
      const rect = button.getBoundingClientRect();
      element.style.left = `${Math.max(12, Math.min(rect.right - element.offsetWidth, window.innerWidth - element.offsetWidth - 12))}px`;
      element.style.top = `${Math.max(12, rect.top - element.offsetHeight - 8)}px`;
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, pane, models, loading, error, query]);
  useEffect(() => {
    if (!open) return;
    const element = menu.current;
    const focus = element?.querySelector<HTMLElement>(
      'input, [aria-checked="true"], button:not(:disabled)',
    );
    focus?.focus();
  }, [open, pane]);
  useEffect(() => {
    if (open && error && !saving) {
      (menu.current?.querySelector<HTMLElement>('[aria-checked="true"]') ?? menu.current)?.focus();
    }
  }, [open, error, saving]);
  function navigate(event: KeyboardEvent<HTMLElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      if (pane !== 'root') setPane('root');
      else {
        setOpen(false);
        trigger.current?.focus();
      }
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const rows = Array.from(
      menu.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [],
    );
    if (!rows.length) return;
    event.preventDefault();
    const index = rows.indexOf(document.activeElement as HTMLButtonElement);
    rows[(index + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length]?.focus();
  }
  const groups = [...new Set(models.map(modelProvider))];
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="pm-model-trigger"
        aria-label={t('chat.modelMenu')}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={id}
        title={[modelLabel, effort].filter(Boolean).join(' · ')}
        aria-disabled={saving}
        onKeyDown={(event) => {
          if (open) navigate(event);
        }}
        onClick={() => {
          if (saving) return;
          setError(undefined);
          setPane('root');
          setOpen((value) => !value);
        }}
      >
        <span>{modelLabel}</span>
        {effort && <small>{effort}</small>}
        {saving ? <LoaderCircle size={13} className="model-spinner" /> : <ChevronDown size={13} />}
      </button>
      {createPortal(
        <div
          id={id}
          ref={menu}
          popover="auto"
          className="pm-model-menu"
          role="menu"
          tabIndex={-1}
          aria-label={t('chat.modelMenu')}
          onKeyDown={navigate}
        >
          {pane === 'root' ? (
            <>
              <button
                type="button"
                role="menuitem"
                disabled={saving}
                onClick={() => setPane('model')}
              >
                <span>{t('ui.model')}</span>
                <small>{modelLabel}</small>
                <ChevronRight size={14} />
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={saving || !efforts?.length}
                onClick={() => setPane('effort')}
              >
                <span>{t('ui.reasoningEffort')}</span>
                <small>{effort}</small>
                <ChevronRight size={14} />
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="model-menu-back"
                onClick={() => {
                  setPane('root');
                  setQuery('');
                }}
              >
                <ChevronLeft size={14} />
                {t(pane === 'model' ? 'chat.pmModel' : 'chat.pmEffort')}
              </button>
              {pane === 'model' ? (
                <>
                  {models.length > 4 && (
                    <input
                      aria-label={t('chat.searchModels')}
                      placeholder={t('chat.searchModels')}
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                    />
                  )}
                  <div className="model-menu-list">
                    {groups.map((group) => (
                      <div role="group" aria-label={group} key={group}>
                        {groups.length > 1 && <div className="model-menu-provider">{group}</div>}
                        {models
                          .filter(
                            (model) =>
                              modelProvider(model) === group &&
                              model.id.toLowerCase().includes(query.toLowerCase()),
                          )
                          .map((model) => (
                            <button
                              type="button"
                              role="menuitemradio"
                              key={key(model)}
                              aria-checked={key(model) === value}
                              disabled={saving}
                              onClick={() => {
                                if (!profile) return;
                                void save({
                                  ...profile,
                                  customModel: false,
                                  model: model.id,
                                  providerId: modelProvider(model) || agent,
                                  effort: model.reasoningEfforts?.includes(profile.effort)
                                    ? profile.effort
                                    : (model.reasoningEfforts?.[0] ?? profile.effort),
                                });
                              }}
                            >
                              <span>{model.id}</span>
                              {key(model) === value && <Check size={14} />}
                            </button>
                          ))}
                      </div>
                    ))}
                  </div>
                </>
              ) : (
                efforts?.map((effort) => (
                  <button
                    type="button"
                    role="menuitemradio"
                    key={effort}
                    aria-checked={effort === profile?.effort}
                    disabled={saving}
                    onClick={() => {
                      if (profile) void save({ ...profile, effort });
                    }}
                  >
                    <span>{effort}</span>
                    {effort === profile?.effort && <Check size={14} />}
                  </button>
                ))
              )}
            </>
          )}
          {loading && <small role="status">{t('ui.fetchingModels')}</small>}
          {error && (
            <div role="alert">
              <ErrorText error={error} />
            </div>
          )}
          <button
            type="button"
            className="model-menu-refresh"
            disabled={loading || saving}
            onClick={() => setRevision((value) => value + 1)}
          >
            {t('ui.refreshModelList')}
          </button>
        </div>,
        document.body,
      )}
    </>
  );
}
