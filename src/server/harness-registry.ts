import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HarnessDriver, HarnessInstance, HarnessProbeSummary } from '../shared/harnesses.ts';
import type { AgentKind, Run } from '../shared/types.ts';
import { AcpBackend } from './acp.ts';
import type { AgentBackend, AgentModelCapability, AgentProbeResult } from './agent-backend.ts';
import { ClaudeCodeBackend } from './claude.ts';
import { Codex } from './codex.ts';
import { OmpBackend } from './omp.ts';
import { redact } from './redaction.ts';
import { Fault, now, type Store } from './store.ts';

export interface HarnessDriverFactories {
  codex?: (instance: HarnessInstance) => AgentBackend;
  omp?: (instance: HarnessInstance) => AgentBackend;
  claude?: (instance: HarnessInstance) => AgentBackend;
  acp?: (instance: HarnessInstance) => AgentBackend;
}

export interface HarnessRegistryOptions {
  store: Store;
  dataDir: string;
  factories?: HarnessDriverFactories;
}

/**
 * Resolves configured `HarnessInstance` records into concrete `AgentBackend` drivers
 * (`omp`, `codex`, `claude`, `acp`) with per-instance BYOS isolation (`configDir`,
 * `binaryPath`, `args`, `env`).
 */
export class HarnessRegistry {
  private readonly store: Store;
  private readonly dataDir: string;
  private readonly factories: HarnessDriverFactories;

  constructor(options: HarnessRegistryOptions) {
    this.store = options.store;
    this.dataDir = options.dataDir;
    this.factories = options.factories ?? {};
  }

  resolve(driver: HarnessDriver, harnessId?: string, requireEnabled = true): HarnessInstance {
    return this.store.resolveHarnessInstance(driver, harnessId, { requireEnabled });
  }

  createBackend(instance: HarnessInstance, dataDir = this.dataDir): AgentBackend {
    const custom = this.factories[instance.driver];
    if (custom) return custom(instance);
    if (instance.driver === 'codex') {
      return new Codex({
        binaryPath: instance.binaryPath,
        args: instance.args,
        configDir: instance.configDir,
        env: instance.env,
      });
    }
    if (instance.driver === 'omp') {
      return new OmpBackend({
        dataDir,
        binaryPath: instance.binaryPath,
        args: instance.args,
        configDir: instance.configDir,
        env: instance.env,
      });
    }
    if (instance.driver === 'claude') {
      return new ClaudeCodeBackend({
        dataDir,
        binaryPath: instance.binaryPath,
        args: instance.args,
        configDir: instance.configDir,
        env: instance.env,
      });
    }
    if (instance.driver === 'acp') {
      return new AcpBackend({
        dataDir,
        binaryPath: instance.binaryPath?.trim() || 'opencode',
        args: instance.args ?? ['acp'],
        configDir: instance.configDir,
        env: instance.env,
      });
    }
    throw new Fault(`未知 Harness 驱动类型：${String(instance.driver)}`, 400);
  }

  createForRun(run: Pick<Run, 'agentKind' | 'harnessId'>): {
    backend: AgentBackend;
    instance: HarnessInstance;
  } {
    const instance = this.resolve(run.agentKind, run.harnessId, true);
    return {
      backend: this.createBackend(instance),
      instance,
    };
  }

  createForAgent(agent: AgentKind, harnessId?: string): {
    backend: AgentBackend;
    instance: HarnessInstance;
  } {
    const instance = this.resolve(agent, harnessId, false);
    return {
      backend: this.createBackend(instance),
      instance,
    };
  }

  async probe(harnessId: string): Promise<{
    instance: HarnessInstance;
    result: AgentProbeResult;
  }> {
    const instance = this.store.getHarness(harnessId);
    const tempDir =
      instance.driver === 'omp'
        ? await mkdtemp(join(tmpdir(), 'phantom-harness-probe-'))
        : undefined;
    const probeDataDir = tempDir ? join(tempDir, 'data') : this.dataDir;
    const probeCwd = tempDir ? join(tempDir, 'workspace') : undefined;
    if (probeCwd) await mkdir(probeCwd, { recursive: true });
    const backend = this.createBackend(instance, probeDataDir);
    try {
      const result = await backend.probe(
        probeCwd ? { cwd: probeCwd, dataDir: probeDataDir, allowedTools: [] } : undefined,
      );
      const summary: HarnessProbeSummary = {
        ok: true,
        checkedAt: now(),
        ...(result.version ? { version: result.version } : {}),
        ...(result.protocol ? { protocol: result.protocol } : {}),
        ...(result.protocolVersion !== undefined ? { protocolVersion: result.protocolVersion } : {}),
        ...(backend instanceof AcpBackend && backend.initializedAgentInfo?.name
          ? { agentName: backend.initializedAgentInfo.name }
          : {}),
        ...(result.allowance
          ? {
              authenticated: result.allowance.status !== 'authentication_error',
              ...(result.allowance.account?.type
                ? { authMethod: result.allowance.account.type }
                : {}),
            }
          : {}),
        modelCount: result.models.length,
      };
      const updated = this.store.recordHarnessProbe(harnessId, summary);
      return { instance: updated, result };
    } catch (error) {
      const summary: HarnessProbeSummary = {
        ok: false,
        checkedAt: now(),
        error: redact(error instanceof Error ? error.message : String(error)).slice(0, 500),
      };
      this.store.recordHarnessProbe(harnessId, summary);
      throw error;
    } finally {
      await backend.dispose().catch(() => {});
      if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async models(harnessId: string, connection?: unknown): Promise<AgentModelCapability[]> {
    const instance = this.store.getHarness(harnessId);
    const tempDir =
      instance.driver === 'omp'
        ? await mkdtemp(join(tmpdir(), 'phantom-harness-models-'))
        : undefined;
    const modelDataDir = tempDir ? join(tempDir, 'data') : this.dataDir;
    const modelCwd = tempDir ? join(tempDir, 'workspace') : undefined;
    if (modelCwd) await mkdir(modelCwd, { recursive: true });
    const backend = this.createBackend(instance, modelDataDir);
    try {
      if (instance.driver === 'omp') {
        await backend.start({ cwd: modelCwd, dataDir: modelDataDir, allowedTools: [] });
      } else if (instance.driver === 'codex') {
        await backend.start(connection);
      } else {
        await backend.start();
      }
      return await backend.modelCapabilities();
    } finally {
      await backend.dispose().catch(() => {});
      if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
