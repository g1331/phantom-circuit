export const harnessDrivers = ['claude', 'codex', 'omp', 'acp'] as const;

export type HarnessDriver = (typeof harnessDrivers)[number];

export type HarnessAuthMode = 'native_subscription' | 'custom_provider';

export interface HarnessProbeSummary {
  ok: boolean;
  checkedAt: string;
  version?: string;
  protocol?: string;
  protocolVersion?: number;
  agentName?: string;
  authenticated?: boolean;
  authMethod?: string;
  modelCount?: number;
  error?: string;
}

export interface HarnessInstance {
  id: string;
  name: string;
  driver: HarnessDriver;
  enabled: boolean;
  builtIn?: boolean;
  binaryPath?: string;
  args?: string[];
  configDir?: string;
  env?: Record<string, string>;
  authMode: HarnessAuthMode;
  lastProbe?: HarnessProbeSummary;
  createdAt: string;
  updatedAt: string;
}

export interface HarnessInstanceInput {
  id?: string;
  name: string;
  driver: HarnessDriver;
  enabled?: boolean;
  binaryPath?: string;
  args?: string[];
  configDir?: string;
  env?: Record<string, string>;
  authMode?: HarnessAuthMode;
}

export interface HarnessInstancePatch {
  name?: string;
  enabled?: boolean;
  binaryPath?: string | null;
  args?: string[] | null;
  configDir?: string | null;
  env?: Record<string, string> | null;
  authMode?: HarnessAuthMode;
}

export const BUILTIN_HARNESS_IDS = {
  omp: 'harness-omp',
  codex: 'harness-codex',
  claude: 'harness-claude',
} as const;

export const harnessDriverLabels: Record<HarnessDriver, string> = {
  omp: 'OMP',
  codex: 'Codex',
  claude: 'Claude Code',
  acp: 'ACP',
};

export function defaultHarnessIdForDriver(driver: HarnessDriver): string | undefined {
  if (driver === 'omp') return BUILTIN_HARNESS_IDS.omp;
  if (driver === 'codex') return BUILTIN_HARNESS_IDS.codex;
  if (driver === 'claude') return BUILTIN_HARNESS_IDS.claude;
  return undefined;
}

export function defaultBuiltInHarnesses(at: string): HarnessInstance[] {
  return [
    {
      id: BUILTIN_HARNESS_IDS.omp,
      name: 'OMP (Default)',
      driver: 'omp',
      enabled: true,
      builtIn: true,
      authMode: 'native_subscription',
      createdAt: at,
      updatedAt: at,
    },
    {
      id: BUILTIN_HARNESS_IDS.codex,
      name: 'Codex (Default)',
      driver: 'codex',
      enabled: true,
      builtIn: true,
      authMode: 'native_subscription',
      createdAt: at,
      updatedAt: at,
    },
    {
      id: BUILTIN_HARNESS_IDS.claude,
      name: 'Claude Code (Default)',
      driver: 'claude',
      enabled: true,
      builtIn: true,
      authMode: 'native_subscription',
      createdAt: at,
      updatedAt: at,
    },
  ];
}
