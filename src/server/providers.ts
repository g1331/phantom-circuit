import { mkdir, chmod, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Store, Fault, now, redact } from './store.ts';
import { command, systemTool } from './process.ts';
import {
  executionProfileToRuntimeProfile,
  isOmpSeedExecutionProfiles,
  isUnconfiguredProfile,
  type ExecutionProfile,
  type ExecutionProfileInput,
  type ProjectExecutionProfileMode,
} from '../shared/execution-profiles.ts';
import {
  officialProvider,
  type AccountAllowance,
  type AgentKind,
  type PriceCard,
  type Provider,
  type ModelDiscovery,
  type Profile,
} from '../shared/types.ts';
import { Codex } from './codex.ts';
import type { HarnessRegistry } from './harness-registry.ts';
import {
  executionProfileInputSchema,
  executionProfileSchema,
  profileSchema,
  profileSetSchema,
  settingsSchema,
} from './schemas.ts';
import type { Settings } from '../shared/types.ts';
import type {
  AgentAllowance,
  AgentBackend,
  AgentModelCapability,
  AgentProbeResult,
} from './agent-backend.ts';

const fields = {
  name: z.string().trim().min(1).max(100),
  baseUrl: z.string().max(2048),
  apiKey: z
    .string()
    .max(16384)
    .refine((s) => !/[\r\n\0]/.test(s), '密钥包含无效字符'),
};
const createSchema = z.object(fields).strict();
const editSchema = createSchema.partial();

const decimal = z.union([z.string(), z.number()]).refine((value) => {
  const text = typeof value === 'number' ? String(value) : value.trim();
  return text.length <= 256 && /^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(text);
}, '价格必须是非负十进制数');
const priceCardSchema = z
  .object({
    currency: z
      .string()
      .trim()
      .regex(/^[A-Z]{3}$/, '货币必须是三位大写代码'),
    inputPerMillion: decimal.optional(),
    outputPerMillion: decimal.optional(),
    cachedInputPerMillion: decimal.optional(),
    cacheWritePerMillion: decimal.optional(),
    reasoningOutputPerMillion: decimal.optional(),
    inputPerToken: decimal.optional(),
    outputPerToken: decimal.optional(),
    cachedInputPerToken: decimal.optional(),
    cacheWritePerToken: decimal.optional(),
    reasoningOutputPerToken: decimal.optional(),
    version: z.string().max(256).optional(),
    source: z.string().max(1000).optional(),
  })
  .strict();
const pricesSchema = z
  .object({
    prices: z.record(z.string().trim().min(1).max(256), priceCardSchema),
  })
  .strict();

export type ProviderPrices = Record<string, PriceCard>;

export interface AgentRuntimeFactories {
  codex: () => AgentBackend;
  omp: () => AgentBackend;
  claude?: () => AgentBackend;
  acp?: () => AgentBackend;
}

export interface PublicAgentModel {
  id: string;
  provider?: string;
  displayName?: string;
  reasoning?: boolean;
  reasoningEfforts: string[];
  contextWindow?: number | null;
}

export interface AgentProbeResponse {
  backend: string;
  protocol?: string;
  protocolVersion?: number;
  version?: string;
  models: PublicAgentModel[];
  capabilities: AgentProbeResult['capabilities'];
  allowance?: AgentAllowance;
}

type NormalizedAllowance = AccountAllowance & {
  status: AccountAllowance['state'] | 'unknown';
  stale?: boolean;
  error?: string;
};

function baseUrl(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Fault('请输入有效的 http/https base URL');
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Fault('base URL 只允许 http/https，不能包含凭据、查询参数或片段');
  url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/responses$/, '');
  return url.toString().replace(/\/+$/, '');
}

// This module is the only persistent credential reader/writer. Metadata never contains keys.
export class Providers {
  private readonly directory: string;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly discoveries = new Map<string, { at: number; value: ModelDiscovery }>();
  private readonly verified = new Map<string, number>();
  private readonly revisions = new Map<string, number>();
  private readonly freshnessMs = 5 * 60_000;
  constructor(
    private store: Store,
    private createCodex: () => Codex = () => new Codex(),
  ) {
    this.directory =
      store.file === ':memory:'
        ? resolve('.phantom', 'ephemeral-secrets', randomUUID())
        : join(dirname(store.file), 'secrets');
  }
  list(): Provider[] {
    return [{ ...officialProvider }, ...this.store.list('provider')];
  }
  get(id: string): Provider {
    const provider = this.list().find((p) => p.id === id);
    if (!provider) throw new Fault('Provider 不存在', 404);
    return provider;
  }
  private custom(id: string) {
    const provider = this.get(id);
    if (provider.kind !== 'custom')
      throw new Fault('Codex 官方登录不可修改或删除，也不提供凭据显示');
    return provider;
  }
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work);
    this.queue = result.catch(() => {});
    return result;
  }
  private async secureDirectory() {
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      if (process.platform === 'win32') {
        const identity = await command(systemTool('whoami.exe'), ['/user', '/fo', 'csv', '/nh']);
        const sid = identity.stdout.match(/S-1-\d+(?:-\d+)+/)?.[0];
        if (!sid) throw new Error('No host identity');
        await command(systemTool('icacls.exe'), [
          this.directory,
          '/inheritance:r',
          '/grant:r',
          `*${sid}:(OI)(CI)F`,
        ]);
        // Verify the effective DACL, including unexpected explicit grants on an existing directory.
        const literal = this.directory.replaceAll("'", "''");
        const verified = await command('pwsh.exe', [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$a = Get-Acl -LiteralPath '${literal}'; if (-not $a.AreAccessRulesProtected) { exit 1 }; $rules = $a.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]); foreach ($r in $rules) { if ($r.AccessControlType -eq 'Allow' -and $r.IdentityReference.Value -ne '${sid}') { exit 1 } }; if (-not ($rules | Where-Object { $_.IdentityReference.Value -eq '${sid}' -and $_.AccessControlType -eq 'Allow' })) { exit 1 }`,
        ]);
        if (verified.code !== 0) throw new Error('Invalid secret ACL');
      } else await chmod(this.directory, 0o700);
    } catch {
      throw new Fault('无法限制秘密存储的宿主账户访问权限', 503);
    }
  }
  private async write(id: string, key: string) {
    await this.secureDirectory();
    const temp = join(this.directory, randomUUID() + '.tmp');
    try {
      await writeFile(temp, key, { mode: 0o600, flag: 'wx' });
      await rename(temp, join(this.directory, id));
    } catch {
      await unlink(temp).catch(() => {});
      throw new Fault('无法保存 Provider 密钥', 503);
    }
  }
  async reveal(id: string): Promise<string> {
    this.custom(id);
    try {
      return await readFile(join(this.directory, id), 'utf8');
    } catch {
      throw new Fault('Provider 密钥不可用，请重新保存', 409);
    }
  }
  async connection(id: string) {
    const provider = this.get(id);
    return provider.kind === 'codex'
      ? undefined
      : {
          id: provider.id,
          baseUrl: provider.baseUrl!,
          apiKey: await this.reveal(id),
        };
  }
  modelPrice(id: string, model: string): PriceCard | undefined {
    const provider = this.get(id) as Provider & { prices?: ProviderPrices };
    return structuredClone(provider.prices?.[model] ?? provider.price);
  }
  saveAssignments(input: unknown, projectId?: string) {
    return this.serial(async () => {
      if (projectId === undefined) {
        const settings = settingsSchema.parse(input);
        const previousSettings = this.store.settings();
        const executionProfilesChanged =
          settings.executionProfiles !== undefined &&
          JSON.stringify(settings.executionProfiles) !==
            JSON.stringify(previousSettings.executionProfiles);
        const legacyChanged =
          settings.profiles !== undefined &&
          JSON.stringify(settings.profiles) !== JSON.stringify(previousSettings.profiles);
        const warnings: string[] = [];
        if (!legacyChanged && (executionProfilesChanged || settings.executionProfiles !== undefined)) {
          warnings.push(
            ...this.validateExecutionProfileList(
              settings.executionProfiles ?? [],
              previousSettings.executionProfiles ?? [],
            ),
          );
        } else if (settings.profiles) {
          warnings.push(
            ...this.validateAssignments(settings.profiles, previousSettings.profiles),
          );
        }
        const saved = this.store.saveSettings(settings as Settings);
        return { ...saved, warnings };
      }
      const profiles: Settings['profiles'] = profileSetSchema.parse(input);
      this.store.project(projectId);
      const previous = this.store.project(projectId).profiles;
      const warnings = this.validateAssignments(profiles, previous);
      const saved = this.store.saveProjectProfiles(projectId, profiles);
      return { ...saved, warnings };
    });
  }
  saveProjectRuntime(projectId: string, patch: Parameters<Store['saveProjectRuntimeConfig']>[1]) {
    return this.serial(async () => {
      const project = this.store.project(projectId);
      const warnings: string[] = [];
      if (patch.executionProfiles !== undefined) {
        const previousList =
          project.executionProfileMode === 'override'
            ? (project.executionProfiles ?? [])
            : (this.store.settings().executionProfiles ?? []);
        warnings.push(...this.validateExecutionProfileList(patch.executionProfiles, previousList));
      } else if (patch.profiles) {
        warnings.push(...this.validateAssignments(patch.profiles, project.profiles));
      }
      const saved = this.store.saveProjectRuntimeConfig(projectId, patch);
      return warnings.length ? { ...saved, warnings } : saved;
    });
  }
  saveExecutionProfiles(input: unknown) {
    return this.serial(async () => {
      const profiles = z.array(executionProfileSchema).max(64).parse(input) as ExecutionProfile[];
      const previous = this.store.settings().executionProfiles ?? [];
      const warnings = this.validateExecutionProfileList(profiles, previous);
      const saved = this.store.saveExecutionProfiles(profiles);
      return { executionProfiles: saved.executionProfiles ?? [], warnings };
    });
  }
  upsertExecutionProfile(input: unknown, targetId?: string) {
    return this.serial(async () => {
      const parsed = executionProfileInputSchema.parse(input) as ExecutionProfileInput;
      const previous = this.store.settings().executionProfiles ?? [];
      const candidate: ExecutionProfile = {
        ...parsed,
        id: targetId ?? parsed.id ?? 'pending',
      };
      const warnings = this.validateExecutionProfileList([candidate], previous);
      const profile = this.store.upsertExecutionProfile(parsed, targetId);
      return {
        profile,
        executionProfiles: this.store.settings().executionProfiles ?? [],
        warnings,
      };
    });
  }
  deleteExecutionProfile(profileId: string) {
    return this.serial(async () => this.store.deleteExecutionProfile(profileId));
  }
  saveProjectExecutionProfiles(
    projectId: string,
    mode: ProjectExecutionProfileMode,
    profiles?: unknown,
  ) {
    return this.serial(async () => {
      const project = this.store.project(projectId);
      const parsedProfiles =
        profiles !== undefined
          ? (z.array(executionProfileSchema).max(64).parse(profiles) as ExecutionProfile[])
          : undefined;
      const previous =
        project.executionProfileMode === 'override'
          ? (project.executionProfiles ?? [])
          : (this.store.settings().executionProfiles ?? []);
      const warnings =
        mode === 'override' && parsedProfiles
          ? this.validateExecutionProfileList(parsedProfiles, previous)
          : [];
      const saved = this.store.saveProjectExecutionProfiles(projectId, mode, parsedProfiles);
      return {
        project: saved,
        mode: saved.executionProfileMode ?? 'inherit',
        executionProfiles: saved.executionProfiles ?? [],
        warnings,
      };
    });
  }
  upsertProjectExecutionProfile(projectId: string, input: unknown, targetId?: string) {
    return this.serial(async () => {
      const project = this.store.project(projectId);
      const parsed = executionProfileInputSchema.parse(input) as ExecutionProfileInput;
      const previous =
        project.executionProfileMode === 'override'
          ? (project.executionProfiles ?? [])
          : (this.store.settings().executionProfiles ?? []);
      const candidate: ExecutionProfile = {
        ...parsed,
        id: targetId ?? parsed.id ?? 'pending',
      };
      const warnings = this.validateExecutionProfileList([candidate], previous);
      const profile = this.store.upsertProjectExecutionProfile(projectId, parsed, targetId);
      const updated = this.store.project(projectId);
      return {
        profile,
        mode: updated.executionProfileMode ?? 'override',
        executionProfiles: updated.executionProfiles ?? [],
        warnings,
      };
    });
  }
  deleteProjectExecutionProfile(projectId: string, profileId: string) {
    return this.serial(async () => this.store.deleteProjectExecutionProfile(projectId, profileId));
  }
  private validateExecutionProfileList(
    profiles: readonly ExecutionProfile[],
    previous: readonly ExecutionProfile[],
  ) {
    if (isOmpSeedExecutionProfiles(profiles)) return [];
    const warnings: string[] = [];
    const prevById = new Map(previous.map((item) => [item.id, item]));
    for (const item of profiles) {
      if (item.agentKind !== 'codex') continue;
      const runtime = executionProfileToRuntimeProfile(item);
      const provider = this.get(runtime.providerId);
      if (provider.kind === 'codex' && runtime.customModel)
        throw new Fault(`${item.name}: 官方 Provider 必须从模型列表选择`, 409);
      const old = prevById.get(item.id);
      if (
        old?.agentKind === 'codex' &&
        this.profileKey(runtime) === this.profileKey(executionProfileToRuntimeProfile(old))
      )
        continue;
      const cached = this.discoveries.get(provider.id);
      const discovery =
        cached && Date.now() - cached.at < this.freshnessMs ? cached.value : undefined;
      const model = discovery?.ok
        ? discovery.models.find((m) => m.id === runtime.model)
        : undefined;
      if (provider.kind === 'custom' && !model && !runtime.customModel)
        throw new Fault(
          `${item.name}: ${discovery?.ok ? '模型不在发现列表中' : (discovery?.error ?? '请刷新模型列表')}；请明确选择“自定义模型 ID”`,
          409,
        );
      if (provider.kind === 'codex' && discovery?.ok && !model)
        throw new Fault(`${item.name}: 模型不可用：${runtime.model}`, 409);
      if (model?.reasoningEfforts && !model.reasoningEfforts.includes(runtime.effort))
        throw new Fault(`${item.name}: 模型不支持推理档位 ${runtime.effort}`, 409);
      const checkedAt = this.verified.get(this.profileKey(runtime)) ?? 0;
      if (Date.now() - checkedAt >= this.freshnessMs)
        warnings.push(
          `${item.name}: ${provider.name} / ${runtime.model} 未完成运行时验证；${discovery && !discovery.ok ? discovery.error + '；' : ''}此配置将在首次 Run 验证上游兼容性`,
        );
    }
    return warnings;
  }
  async checkExecutionProfile(input: unknown, agents: AgentRuntime) {
    const parsed = executionProfileInputSchema.parse(input) as ExecutionProfileInput;
    if (isUnconfiguredProfile(parsed)) {
      throw new Fault('请先配置实际可用的服务商、模型与推理档位后再检查配置', 400);
    }
    if (parsed.agentKind === 'codex') {
      const checked = await this.checkProfile(
        executionProfileToRuntimeProfile({ ...parsed, id: parsed.id ?? 'check' }),
      );
      return { ok: true, profile: parsed, checked: checked.profile };
    }
    if (parsed.agentKind === 'claude' || parsed.agentKind === 'acp') {
      const probe = await agents.probe(parsed.agentKind, parsed.providerId, parsed.harnessId);
      if (probe.allowance?.status === 'authentication_error') {
        throw new Fault(probe.allowance.error ?? `${parsed.agentKind} 尚未完成本机认证`, 409);
      }
      return { ok: true, profile: parsed, probe };
    }
    const models = await agents.models('omp', parsed.providerId, parsed.harnessId);
    const matched = models.find(
      (model) =>
        model.id === parsed.model && (!model.provider || model.provider === parsed.providerId),
    );
    if (!matched && !parsed.customModel) {
      throw new Fault(
        `OMP 模型列表中未找到 ${parsed.providerId}/${parsed.model}；请从列表选择或启用自定义模型`,
        409,
      );
    }
    if (
      matched?.reasoningEfforts?.length &&
      !matched.reasoningEfforts.includes(parsed.effort)
    ) {
      throw new Fault(`模型 ${parsed.model} 不支持推理档位 ${parsed.effort}`, 409);
    }
    return { ok: true, profile: parsed };
  }
  private validateAssignments(profiles: Settings['profiles'], previous: Settings['profiles']) {
    const warnings: string[] = [];
    for (const [role, profile] of Object.entries(profiles)) {
      const provider = this.get(profile.providerId);
      if (provider.kind === 'codex' && profile.customModel)
        throw new Fault(`${role}: 官方 Provider 必须从模型列表选择`, 409);
      if (this.profileKey(profile) === this.profileKey(previous[role as keyof typeof previous]))
        continue;
      const cached = this.discoveries.get(provider.id);
      const discovery =
        cached && Date.now() - cached.at < this.freshnessMs ? cached.value : undefined;
      const model = discovery?.ok
        ? discovery.models.find((m) => m.id === profile.model)
        : undefined;
      if (provider.kind === 'custom') {
        if (!model && !profile.customModel)
          throw new Fault(
            `${role}: ${discovery?.ok ? '模型不在发现列表中' : (discovery?.error ?? '请刷新模型列表')}；请明确选择“自定义模型 ID”`,
            409,
          );
      }
      if (provider.kind === 'codex' && discovery?.ok && !model)
        throw new Fault(`${role}: 模型不可用：${profile.model}`, 409);
      if (model?.reasoningEfforts && !model.reasoningEfforts.includes(profile.effort))
        throw new Fault(`${role}: 模型不支持推理档位 ${profile.effort}`, 409);
      const checkedAt = this.verified.get(this.profileKey(profile)) ?? 0;
      if (Date.now() - checkedAt >= this.freshnessMs)
        warnings.push(
          `${role}: ${provider.name} / ${profile.model} 未完成运行时验证；${discovery && !discovery.ok ? discovery.error + '；' : ''}此配置将在首次 Run 验证上游兼容性`,
        );
    }
    return warnings;
  }
  private profileKey(profile: Profile) {
    return JSON.stringify([
      profile.providerId,
      this.revisions.get(profile.providerId) ?? 0,
      profile.model,
      profile.effort,
      !!profile.customModel,
    ]);
  }
  /** Explicit preflight never writes assignments or executes a model turn. */
  async checkProfile(input: unknown, timeoutMs = 15_000) {
    const profile = profileSchema.parse(input);
    const provider = this.get(profile.providerId);
    if (provider.kind === 'codex' && profile.customModel)
      throw new Fault('官方 Provider 必须从模型列表选择', 409);
    const key = this.profileKey(profile);
    const codex = this.createCodex();
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      const work = (async () => {
        const cwd = resolve(dirname(this.directory), 'profile-validation');
        await mkdir(cwd, { recursive: true });
        const connection = await this.connection(provider.id);
        controller.signal.throwIfAborted();
        await codex.start(connection, controller.signal);
        controller.signal.throwIfAborted();
        await codex.thread({
          cwd,
          profile,
          writable: false,
          ephemeral: true,
          instructions: 'Validate effective configuration only. Do not execute a turn.',
        });
      })();
      await Promise.race([
        work,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(
              new Fault(
                '配置检查超时（15 秒），配置未被修改；请检查本机 Codex 与 Provider 连接',
                504,
              ),
            );
          }, timeoutMs);
        }),
      ]);
      if (this.profileKey(profile) !== key) throw new Fault('Provider 已修改，请重新检查配置', 409);
      this.verified.set(key, Date.now());
      return { ok: true, profile };
    } catch (error) {
      if (error instanceof Fault) throw error;
      throw new Fault('无法检查配置，请检查 Provider 与本机 Codex；保存设置不受影响', 409);
    } finally {
      if (timer) clearTimeout(timer);
      controller.abort();
      await codex.stop();
    }
  }
  async models(id: string): Promise<ModelDiscovery> {
    const revision = this.revisions.get(id) ?? 0;
    const value = await this.discoverModels(id);
    if ((this.revisions.get(id) ?? 0) === revision)
      this.discoveries.set(id, { at: Date.now(), value });
    return value;
  }
  private async discoverModels(id: string): Promise<ModelDiscovery> {
    const provider = this.get(id);
    if (provider.kind === 'codex') {
      const codex = this.createCodex();
      try {
        await codex.start();
        return {
          ok: true,
          models: (await codex.models()).map((m) => ({
            id: m.model,
            reasoningEfforts: m.supportedReasoningEfforts.map((e) => e.reasoningEffort),
          })),
        };
      } catch {
        return {
          ok: false,
          code: 'connection',
          error: '无法获取 Codex 官方模型，请检查本机 Codex 登录与连接',
        };
      } finally {
        await codex.stop();
      }
    }
    const key = await this.reveal(id);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    const failure = (code: string, error: string): ModelDiscovery => ({ ok: false, code, error });
    try {
      const response = await fetch(provider.baseUrl + '/models', {
        headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
        redirect: 'manual',
        signal: controller.signal,
      });
      if ([401, 403].includes(response.status))
        return failure('authentication', '认证失败，请检查 API key 与上游权限');
      if ([404, 405, 501].includes(response.status))
        return failure('unsupported', '上游不支持模型列表，请手工填写模型 ID');
      if (response.status >= 300 && response.status < 400)
        return failure('redirect', '模型发现不接受重定向，请检查 base URL');
      if (!response.ok) return failure('connection', '上游连接失败，请稍后重试');
      const reader = response.body?.getReader();
      if (!reader) return failure('invalid_response', '上游模型列表响应无效');
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > 1024 * 1024) return failure('too_large', '模型列表响应超过 1 MiB 限制');
        chunks.push(chunk.value);
      }
      let data: unknown;
      try {
        data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return failure('invalid_response', '上游模型列表不是有效 JSON');
      }
      const result = z
        .object({
          data: z.array(
            z.object({
              id: z.string().trim().min(1).max(256),
              reasoningEfforts: z
                .array(z.string().trim().min(1).max(100))
                .min(1)
                .max(32)
                .optional(),
            }),
          ),
        })
        .safeParse(data);
      if (
        !result.success ||
        result.data.data.some(
          (m) => m.id.includes(key) || m.reasoningEfforts?.some((e) => e.includes(key)),
        )
      )
        return failure('invalid_response', '上游模型列表格式无效');
      return {
        ok: true,
        models: [...new Map(result.data.data.map((m) => [m.id, m])).values()],
      };
    } catch {
      return controller.signal.aborted
        ? failure('timeout', '模型发现超过 10 秒，请重试或手工填写模型 ID')
        : failure('connection', '无法连接上游，请检查 base URL 与网络');
    } finally {
      clearTimeout(timeout);
      controller.abort();
    }
  }
  save(input: unknown, id?: string): Promise<Provider> {
    return this.serial(async () => {
      const old = id === undefined ? undefined : this.custom(id);
      // Do not surface schema diagnostics containing user-supplied credential values.
      const parsed = (old ? editSchema : createSchema).safeParse(input);
      if (!parsed.success)
        throw new Fault('Provider 字段无效：请填写名称、base URL 和有效 API key');
      const data = parsed.data;
      const name = data.name ?? old!.name;
      if (this.list().some((p) => p.id !== id && p.name.toLowerCase() === name.toLowerCase()))
        throw new Fault('Provider 名称已存在', 409);
      const url = data.baseUrl === undefined ? old!.baseUrl! : baseUrl(data.baseUrl);
      if (!old && !data.apiKey) throw new Fault('请填写 API key');
      const provider: Provider = {
        id: id ?? randomUUID(),
        kind: 'custom',
        name,
        baseUrl: url,
        hasKey: true,
        ...((old as (Provider & { prices?: ProviderPrices }) | undefined)?.prices
          ? {
              prices: structuredClone(
                (old as Provider & { prices?: ProviderPrices }).prices,
              ) as ProviderPrices,
            }
          : {}),
      };
      if (data.apiKey) await this.write(provider.id, data.apiKey);
      this.store.put('provider', provider.id, provider);
      this.discoveries.delete(provider.id);
      this.revisions.set(provider.id, (this.revisions.get(provider.id) ?? 0) + 1);
      this.store.changes.emit('change');
      return provider;
    });
  }
  savePrices(id: string, input: unknown): Promise<Provider> {
    return this.serial(async () => {
      const provider = this.custom(id);
      const parsed = pricesSchema.safeParse(input);
      if (!parsed.success) throw new Fault('Provider 模型价格无效');
      const next = {
        ...provider,
        prices: structuredClone(parsed.data.prices) as ProviderPrices,
      };
      this.store.put('provider', id, next);
      this.store.changes.emit('change');
      return next;
    });
  }
  remove(id: string) {
    return this.serial(async () => {
      this.custom(id);
      this.store.assertProviderUnused(id);
      try {
        await unlink(join(this.directory, id));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
          throw new Fault('无法删除 Provider 密钥', 503);
      }
      this.store.deleteProvider(id);
      this.discoveries.delete(id);
      this.revisions.set(id, (this.revisions.get(id) ?? 0) + 1);
      return { ok: true };
    });
  }
}

function publicModel(model: AgentModelCapability): PublicAgentModel {
  const id = model.id || model.model;
  return {
    id,
    ...(model.provider ? { provider: model.provider } : {}),
    ...(model.displayName ? { displayName: model.displayName } : {}),
    ...(model.reasoning !== undefined ? { reasoning: model.reasoning } : {}),
    reasoningEfforts: [...new Set(model.reasoningEfforts)],
    ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
  };
}

function safeAgentAllowance(value: AgentAllowance): AgentAllowance {
  return {
    status: value.status,
    ...(value.account
      ? {
          account: {
            type: value.account.type,
            ...(value.account.planType ? { planType: value.account.planType } : {}),
          },
        }
      : {}),
    ...(value.rateLimits ? { rateLimits: structuredClone(value.rateLimits) } : {}),
    ...(value.usage ? { usage: structuredClone(value.usage) } : {}),
    ...(value.error ? { error: redact(value.error) } : {}),
    ...(value.code ? { code: value.code } : {}),
  };
}

function normalizedAllowance(
  agentKind: AgentKind,
  providerId: string,
  value: AgentAllowance,
  harnessId?: string,
): NormalizedAllowance {
  const safe = safeAgentAllowance(value);
  const exhausted = safe.status === 'available' && safe.rateLimits?.ordinaryUsageAllowed === false;
  const state: AccountAllowance['state'] =
    safe.status !== 'available' ? 'unavailable' : exhausted ? 'exhausted' : 'available';
  const resetAt = safe.rateLimits?.primary?.resetsAt ?? safe.rateLimits?.secondary?.resetsAt;
  return {
    providerId,
    agentKind,
    ...(harnessId ? { harnessId } : {}),
    state,
    status: state,
    capturedAt: now(),
    ...(resetAt ? { resetAt } : {}),
    ...(safe.status !== 'available' && safe.error ? { error: safe.error } : {}),
  };
}

/** HTTP-facing adapter coordinator. It owns lifecycle, redaction and allowance throttling. */
export class AgentRuntime {
  private readonly allowanceRuns = new Map<string, Promise<unknown>>();
  private readonly allowanceAt = new Map<string, number>();
  private readonly allowanceCache = new Map<string, NormalizedAllowance>();
  private readonly throttleMs: number;

  private readonly harnessRegistry?: HarnessRegistry;

  constructor(
    private readonly store: Store,
    private readonly providers: Providers,
    private readonly factories: AgentRuntimeFactories,
    options: { allowanceThrottleMs?: number; harnesses?: HarnessRegistry } = {},
  ) {
    this.throttleMs = options.allowanceThrottleMs ?? 10_000;
    this.harnessRegistry = options.harnesses;
  }

  private make(agent: AgentKind, harnessId?: string): AgentBackend {
    if (this.harnessRegistry) {
      return this.harnessRegistry.createForAgent(agent, harnessId).backend;
    }
    if (agent === 'codex') return this.factories.codex();
    if (agent === 'omp') return this.factories.omp();
    if (agent === 'claude' && this.factories.claude) return this.factories.claude();
    if (agent === 'acp' && this.factories.acp) return this.factories.acp();
    throw new Fault(`未配置 ${agent} 后端工厂`, 503);
  }

  private async withBackend<T>(
    agent: AgentKind,
    providerId: string | undefined,
    work: (backend: AgentBackend) => Promise<T>,
    harnessId?: string,
  ): Promise<T> {
    const backend = this.make(agent, harnessId);
    try {
      const connection =
        agent === 'codex' ? await this.providers.connection(providerId ?? 'codex') : undefined;
      await backend.start(connection);
      return await work(backend);
    } finally {
      await backend.stop().catch(() => {});
    }
  }

  async models(agent: AgentKind, providerId?: string, harnessId?: string) {
    const models = await this.withBackend(
      agent,
      providerId,
      (backend) => backend.modelCapabilities(),
      harnessId,
    );
    return models.map(publicModel);
  }

  async probe(
    agent: AgentKind,
    providerId?: string,
    harnessId?: string,
  ): Promise<AgentProbeResponse> {
    const result = await this.withBackend(agent, providerId, (backend) => backend.probe(), harnessId);
    return {
      backend: result.backend,
      ...(result.protocol ? { protocol: result.protocol } : {}),
      ...(result.protocolVersion !== undefined ? { protocolVersion: result.protocolVersion } : {}),
      ...(result.version ? { version: result.version } : {}),
      models: result.models.map(publicModel),
      capabilities: result.capabilities,
      ...(result.allowance ? { allowance: safeAgentAllowance(result.allowance) } : {}),
    };
  }

  async probeHarness(harnessId: string): Promise<{
    harness: ReturnType<Store['getHarness']>;
    probe: AgentProbeResponse;
  }> {
    if (!this.harnessRegistry) throw new Fault('Harness registry 未初始化', 503);
    const { instance, result } = await this.harnessRegistry.probe(harnessId);
    return {
      harness: instance,
      probe: {
        backend: result.backend,
        ...(result.protocol ? { protocol: result.protocol } : {}),
        ...(result.protocolVersion !== undefined ? { protocolVersion: result.protocolVersion } : {}),
        ...(result.version ? { version: result.version } : {}),
        models: result.models.map(publicModel),
        capabilities: result.capabilities,
        ...(result.allowance ? { allowance: safeAgentAllowance(result.allowance) } : {}),
      },
    };
  }

  async modelsForHarness(harnessId: string, providerId?: string): Promise<PublicAgentModel[]> {
    if (!this.harnessRegistry) throw new Fault('Harness registry 未初始化', 503);
    const instance = this.store.getHarness(harnessId);
    const connection =
      instance.driver === 'codex'
        ? await this.providers.connection(providerId ?? 'codex')
        : undefined;
    const models = await this.harnessRegistry.models(harnessId, connection);
    return models.map(publicModel);
  }

  async allowance(
    agent: AgentKind,
    providerId = agent === 'codex' ? 'codex' : agent,
    force = false,
    harnessId?: string,
  ): Promise<NormalizedAllowance> {
    const key = `${agent}:${harnessId ?? ''}:${providerId}`;
    const previous =
      this.store.accountAllowance(agent, providerId, harnessId) ?? this.allowanceCache.get(key);
    const last = this.allowanceAt.get(key) ?? 0;
    if (!force && previous && Date.now() - last < this.throttleMs)
      return { ...structuredClone(previous), status: previous.state, stale: true };
    const running = this.allowanceRuns.get(key);
    if (running && !force) return (await running) as NormalizedAllowance;
    const refresh = (async () => {
      try {
        const value = await this.withBackend(
          agent,
          agent === 'codex' ? providerId : undefined,
          (backend) => backend.accountAllowance(),
          harnessId,
        );
        const normalized = normalizedAllowance(agent, providerId, value, harnessId);
        this.store.saveAccountAllowance(normalized);
        this.allowanceCache.set(key, normalized);
        this.allowanceAt.set(key, Date.now());
        return normalized;
      } catch (error) {
        this.allowanceAt.set(key, Date.now());
        const message = redact(error instanceof Error ? error.message : String(error));
        const stale = previous
          ? { ...structuredClone(previous), status: previous.state, stale: true, error: message }
          : {
              agentKind: agent,
              providerId,
              ...(harnessId ? { harnessId } : {}),
              state: 'unknown' as const,
              status: 'unknown' as const,
              capturedAt: now(),
              stale: true,
              error: message,
            };
        this.allowanceCache.set(key, stale);
        return stale;
      }
    })();
    this.allowanceRuns.set(key, refresh);
    try {
      return (await refresh) as NormalizedAllowance;
    } finally {
      if (this.allowanceRuns.get(key) === refresh) this.allowanceRuns.delete(key);
    }
  }
}
