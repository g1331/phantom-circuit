import { useCallback, useEffect, useState } from 'react';
import { Container, RefreshCw } from 'lucide-react';
import {
  effectiveSandboxPolicy,
  type DockerNetworkMode,
  type SandboxMode,
  type SandboxPolicy,
  type SandboxProbeReport,
} from '../shared/sandbox.ts';
import type { Repo } from '../shared/types.ts';
import { api } from './api.ts';
import { ErrorText } from './error-text.tsx';
import { useLocale } from './locale/provider.tsx';

export function RepoSandboxSettings({
  repos,
  busy = false,
  reload,
}: {
  repos: Repo[];
  busy?: boolean;
  reload: () => Promise<void>;
}) {
  const { t } = useLocale();
  const [probe, setProbe] = useState<SandboxProbeReport>();
  const [probing, setProbing] = useState(false);

  const runProbe = useCallback(async () => {
    setProbing(true);
    try {
      const report = await api<SandboxProbeReport>('/sandbox/probe');
      if (Array.isArray(report?.backends)) {
        setProbe(report);
      } else {
        setProbe({
          checkedAt: new Date().toISOString(),
          backends: [
            { mode: 'worktree', available: true, detail: 'Host Git worktree available' },
            { mode: 'docker', available: false, detail: t('sandbox.probeUnavailable') },
          ],
        });
      }
    } catch {
      setProbe({
        checkedAt: new Date().toISOString(),
        backends: [
          { mode: 'worktree', available: true, detail: 'Host Git worktree available' },
          { mode: 'docker', available: false, detail: t('sandbox.probeUnavailable') },
        ],
      });
    } finally {
      setProbing(false);
    }
  }, [t]);

  useEffect(() => {
    if (!repos.length) return;
    void runProbe();
  }, [repos.length, runProbe]);

  const dockerBackend = Array.isArray(probe?.backends)
    ? probe.backends.find((item) => item.mode === 'docker')
    : undefined;

  return (
    <section className="panel-section repo-sandbox-section" aria-label={t('sandbox.title')}>
      <header className="section-head sandbox-head">
        <div>
          <h2>{t('sandbox.title')}</h2>
          <p className="settings-hint">{t('sandbox.hint')}</p>
        </div>
        <div className="sandbox-probe-bar">
          {probing && !dockerBackend ? (
            <span className="record-result tone-neutral" role="status">
              {t('sandbox.probeChecking')}
            </span>
          ) : dockerBackend ? (
            <span
              className={`record-result tone-${dockerBackend.available ? 'success' : 'warning'}`}
              data-sandbox-docker-available={String(dockerBackend.available)}
              role="status"
            >
              {dockerBackend.available
                ? t('sandbox.probeAvailable', { version: dockerBackend.version ?? '' }).trim()
                : t('sandbox.probeUnavailable')}
            </span>
          ) : null}
          {repos.length > 0 && (
            <button
              type="button"
              className="secondary-button"
              disabled={probing}
              onClick={() => void runProbe()}
            >
              <RefreshCw size={14} className={probing ? 'spinning' : undefined} aria-hidden="true" />
              {t('sandbox.probeRefresh')}
            </button>
          )}
        </div>
      </header>
      {dockerBackend && !dockerBackend.available && dockerBackend.detail && (
        <p className="settings-hint sandbox-probe-detail">{dockerBackend.detail}</p>
      )}
      {repos.length === 0 ? (
        <p className="muted">{t('sandbox.noRepos')}</p>
      ) : (
        <div className="sandbox-repo-list">
          {repos.map((repo) => (
            <RepoSandboxCard key={repo.id} repo={repo} busy={busy} reload={reload} />
          ))}
        </div>
      )}
    </section>
  );
}

function RepoSandboxCard({
  repo,
  busy,
  reload,
}: {
  repo: Repo;
  busy: boolean;
  reload: () => Promise<void>;
}) {
  const { t } = useLocale();
  const initial = effectiveSandboxPolicy(repo.sandboxPolicy);
  const policyKey = JSON.stringify(initial);
  const [mode, setMode] = useState<SandboxMode>(initial.mode);
  const [requireForAuto, setRequireForAuto] = useState<boolean>(Boolean(initial.requireForAuto));
  const [image, setImage] = useState(initial.docker?.image ?? 'node:24-slim');
  const [network, setNetwork] = useState<DockerNetworkMode>(initial.docker?.network ?? 'none');
  const [memoryLimit, setMemoryLimit] = useState(initial.docker?.memoryLimit ?? '');
  const [cpuLimit, setCpuLimit] = useState(initial.docker?.cpuLimit ?? '');
  const [readOnlyRoot, setReadOnlyRoot] = useState(Boolean(initial.docker?.readOnlyRoot));
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [error, setError] = useState<string | Error>('');

  useEffect(() => {
    const synced = effectiveSandboxPolicy(repo.sandboxPolicy);
    setMode(synced.mode);
    setRequireForAuto(Boolean(synced.requireForAuto));
    setImage(synced.docker?.image ?? 'node:24-slim');
    setNetwork(synced.docker?.network ?? 'none');
    setMemoryLimit(synced.docker?.memoryLimit ?? '');
    setCpuLimit(synced.docker?.cpuLimit ?? '');
    setReadOnlyRoot(Boolean(synced.docker?.readOnlyRoot));
  }, [policyKey]);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (saving || busy) return;
    setSaving(true);
    setError('');
    setSavedNotice(false);
    try {
      const payload: SandboxPolicy =
        mode === 'docker'
          ? {
              mode: 'docker',
              requireForAuto,
              docker: {
                image: image.trim(),
                network,
                ...(memoryLimit.trim() ? { memoryLimit: memoryLimit.trim() } : {}),
                ...(cpuLimit.trim() ? { cpuLimit: cpuLimit.trim() } : {}),
                ...(readOnlyRoot ? { readOnlyRoot: true } : {}),
                ...(initial.docker?.extraEnvKeys?.length
                  ? { extraEnvKeys: initial.docker.extraEnvKeys }
                  : {}),
              },
            }
          : {
              mode: 'worktree',
              requireForAuto,
            };
      await api(`/repos/${encodeURIComponent(repo.id)}/sandbox`, payload, 'PUT');
      await reload();
      setSavedNotice(true);
    } catch (err) {
      setError(err instanceof Error ? err : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      className="sandbox-repo-card"
      data-sandbox-repo-id={repo.id}
      onSubmit={(event) => void save(event)}
    >
      <div className="sandbox-repo-head">
        <div className="exec-profile-title">
          <Container size={15} aria-hidden="true" />
          <strong>{repo.name}</strong>
          <span className="exec-backend-badge">
            {t(initial.mode === 'docker' ? 'sandbox.mode.docker' : 'sandbox.mode.worktree')}
          </span>
          {initial.requireForAuto && (
            <span className="record-result tone-warning">{t('sandbox.badgeAutoRequired')}</span>
          )}
        </div>
        <span className="muted">{repo.github}</span>
      </div>

      <div className="sandbox-form-grid">
        <label>
          {t('sandbox.mode')}
          <select
            aria-label={`${repo.name} · ${t('sandbox.mode')}`}
            value={mode}
            disabled={busy || saving}
            onChange={(event) => {
              setMode(event.target.value as SandboxMode);
              setSavedNotice(false);
            }}
          >
            <option value="worktree">{t('sandbox.mode.worktree')}</option>
            <option value="docker">{t('sandbox.mode.docker')}</option>
          </select>
        </label>
      </div>

      <label className="checkbox-label">
        <input
          type="checkbox"
          aria-label={`${repo.name} · ${t('sandbox.requireForAuto')}`}
          checked={requireForAuto}
          disabled={busy || saving}
          onChange={(event) => {
            setRequireForAuto(event.target.checked);
            setSavedNotice(false);
          }}
        />
        <span>{t('sandbox.requireForAuto')}</span>
      </label>
      <p className="settings-hint">{t('sandbox.requireForAutoHint')}</p>
      {requireForAuto && mode !== 'docker' && (
        <p className="settings-hint warning">{t('sandbox.requireForAutoWarning')}</p>
      )}

      {mode === 'docker' && (
        <div className="sandbox-docker-fields">
          <div className="exec-form-grid">
            <label>
              {t('sandbox.dockerImage')}
              <input
                aria-label={`${repo.name} · ${t('sandbox.dockerImage')}`}
                required
                maxLength={256}
                placeholder={t('sandbox.dockerImagePlaceholder')}
                value={image}
                disabled={busy || saving}
                onChange={(event) => {
                  setImage(event.target.value);
                  setSavedNotice(false);
                }}
              />
            </label>
            <label>
              {t('sandbox.dockerNetwork')}
              <select
                aria-label={`${repo.name} · ${t('sandbox.dockerNetwork')}`}
                value={network}
                disabled={busy || saving}
                onChange={(event) => {
                  setNetwork(event.target.value as DockerNetworkMode);
                  setSavedNotice(false);
                }}
              >
                <option value="none">{t('sandbox.network.none')}</option>
                <option value="bridge">{t('sandbox.network.bridge')}</option>
              </select>
            </label>
          </div>

          <div className="exec-form-grid">
            <label>
              {t('sandbox.memoryLimit')}
              <input
                aria-label={`${repo.name} · ${t('sandbox.memoryLimit')}`}
                maxLength={32}
                placeholder={t('sandbox.memoryLimitPlaceholder')}
                value={memoryLimit}
                disabled={busy || saving}
                onChange={(event) => {
                  setMemoryLimit(event.target.value);
                  setSavedNotice(false);
                }}
              />
            </label>
            <label>
              {t('sandbox.cpuLimit')}
              <input
                aria-label={`${repo.name} · ${t('sandbox.cpuLimit')}`}
                maxLength={16}
                placeholder={t('sandbox.cpuLimitPlaceholder')}
                value={cpuLimit}
                disabled={busy || saving}
                onChange={(event) => {
                  setCpuLimit(event.target.value);
                  setSavedNotice(false);
                }}
              />
            </label>
          </div>

          <label className="checkbox-label">
            <input
              type="checkbox"
              aria-label={`${repo.name} · ${t('sandbox.readOnlyRoot')}`}
              checked={readOnlyRoot}
              disabled={busy || saving}
              onChange={(event) => {
                setReadOnlyRoot(event.target.checked);
                setSavedNotice(false);
              }}
            />
            <span>{t('sandbox.readOnlyRoot')}</span>
          </label>
        </div>
      )}

      {error && (
        <p role="alert" className="check-failed">
          <ErrorText error={error} />
        </p>
      )}
      {savedNotice && (
        <p role="status" className="check-ok">
          {t('sandbox.saved')}
        </p>
      )}

      <div className="sandbox-actions">
        <button type="submit" className="primary-button" disabled={busy || saving}>
          {saving ? t('ui.saving') : t('sandbox.save')}
        </button>
      </div>
    </form>
  );
}
