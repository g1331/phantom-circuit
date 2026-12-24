import { z } from 'zod';
import type { SourceActor } from './intake.ts';
import type { MessageDescriptor, Task } from './types.ts';

export const maintenanceRuleInput = z
  .object({
    expectedVersion: z.number().int().nonnegative(),
    name: z.string().trim().min(1),
    mode: z.enum(['off', 'observe', 'auto']).default('observe'),
    kind: z.enum(['issue', 'ci']),
    selector: z.string().trim().min(1),
    minimumAgeMinutes: z.number().int().nonnegative(),
    scope: z.string().trim().min(1),
  })
  .strict();

export type MaintenanceKind = z.infer<typeof maintenanceRuleInput>['kind'];

export interface MaintenanceRule extends Omit<
  z.infer<typeof maintenanceRuleInput>,
  'expectedVersion'
> {
  id: string;
  ruleId: string;
  repoId: string;
  projectId: string;
  version: number;
  createdAt: string;
  author: 'user';
}

export interface MaintenanceFailedJob {
  id: number;
  name: string;
  conclusion: string;
  url?: string;
}

export interface MaintenanceWorkflowSnapshot {
  workflowId: number;
  workflowName?: string;
  branch: string;
  latestRunId?: number;
  latestRunAttempt?: number;
  latestHeadSha?: string;
  latestStatus?: string;
  latestConclusion?: string | null;
  latestEvent?: string;
  updatedAt?: string;
  checkedAt: string;
}

export interface MaintenanceCandidate {
  id: string;
  /** Logical candidate identity independent of body/attempt revision. */
  candidateKey?: string;
  repoId: string;
  projectId: string;
  kind: MaintenanceKind;
  nativeId: string;
  revision: string;
  title: string;
  body: string;
  url: string;
  sourceAt: string;
  observedAt: string;
  selectorValues: string[];
  ageMinutes: number;
  issue?: number;
  nodeId?: string;
  databaseId?: number;
  actor?: SourceActor;
  head?: string;
  branch?: string;
  defaultBranchHeadSha?: string;
  workflowId?: number;
  runAttempt?: number;
  conclusion?: string;
  failedJobs?: MaintenanceFailedJob[];
  pullRequests: number[];
  selfGenerated: boolean;
  evidence: unknown;
}

/** Shared maintenance work authorization contract for Issue (#108) and CI (#109) rules. */
export interface MaintenanceAuthorization {
  kind: MaintenanceKind;
  repoId: string;
  projectId: string;
  ruleId: string;
  ruleName: string;
  /** Immutable MaintenanceRule.id that admitted this work. */
  authorizationVersionId: string;
  policyVersion: number;
  candidateId: string;
  observationId: string;
  candidateKey: string;
  candidateRevision: string;
  selector: string;
  minimumAgeMinutes: number;
  scope: string;
  sourceAgeMinutes: number;
  url: string;
  actor: SourceActor;
  issue?: {
    number: number;
    databaseId: number;
    nodeId: string;
    url: string;
    title: string;
  };
  ci?: {
    workflowId: number;
    workflowName: string;
    runId: number;
    runAttempt: number;
    branch: string;
    headSha: string;
    conclusion: string;
    url: string;
    failedJobs?: MaintenanceFailedJob[];
  };
}

export type MaintenanceExecutionState =
  | 'observation_only'
  | 'queued'
  | 'assessing'
  | 'accepted'
  | 'no_action'
  | 'awaiting_decision'
  | 'held_stale'
  | 'unavailable';

export interface MaintenanceObservation {
  id: string;
  candidateId: string;
  candidateKey?: string;
  repoId: string;
  projectId: string;
  ruleId: string;
  policyVersion: number;
  authorizationVersionId: string;
  mode: MaintenanceRule['mode'];
  createdAt: string;
  updatedAt?: string;
  judgments: {
    condition: string;
    matched: boolean;
    code?: string;
    params?: Record<string, string | number>;
  }[];
  sourceAgeMinutes: number;
  proposedScope: string;
  recommendation: string;
  wouldAccept: boolean;
  execution: MaintenanceExecutionState;
  executionReason?: string;
  executionCode?: string;
  messageId?: string;
  clarificationId?: string;
  holdReasons: string[];
  taskIds: string[];
}

export type MaintenanceReplyPurpose =
  | { kind: 'outcome'; taskId: string }
  | { kind: 'question'; clarificationId: string }
  | { kind: 'no_action' };

export interface MaintenanceReply {
  id: string;
  observationId: string;
  candidateId: string;
  candidateKey: string;
  authorizationVersionId: string;
  projectId: string;
  repoId: string;
  taskId?: string;
  targetKind: 'issue' | 'pr';
  targetNumber: number;
  purpose: MaintenanceReplyPurpose;
  body: string;
  state:
    | { status: 'queued' }
    | { status: 'sent'; url: string; sentAt: string }
    | { status: 'uncertain'; reason: string }
    | { status: 'unavailable'; reason: string };
  createdAt: string;
}

export interface MaintenanceLinkedWork {
  id: string;
  title: string;
  stage: Task['stage'];
  control: Task['control'];
  pausedByUser?: boolean;
  blocked?: string;
  blockedDescriptor?: MessageDescriptor;
  issue?: number;
  issueUrl?: string;
  pr?: number;
  prUrl?: string;
  completion?: Task['completion'];
  authorizationStatus: 'valid' | 'held' | 'historical';
  authorizationReason?: string;
  authorizationCode?: string;
}

export interface MaintenanceHealth {
  id: string;
  checkedAt: string;
  status: 'healthy' | 'unavailable';
  reason?: string;
  defaultBranch?: string;
  defaultBranchHeadSha?: string;
  workflows?: Record<string, MaintenanceWorkflowSnapshot>;
}

export interface MaintenancePage {
  rules: MaintenanceRule[];
  health?: MaintenanceHealth;
  observations: (MaintenanceObservation & {
    candidate: Omit<MaintenanceCandidate, 'body' | 'evidence'>;
    ruleName?: string;
    linkedWork?: MaintenanceLinkedWork;
    replies?: Omit<MaintenanceReply, 'body'>[];
  })[];
  next?: string;
  automaticExecutionAvailable: boolean;
  automaticExecutionKinds: MaintenanceKind[];
}

export interface MaintenanceHistory {
  versions: MaintenanceRule[];
  next?: number;
}

export interface MaintenanceDetail {
  observation: MaintenanceObservation;
  candidate: MaintenanceCandidate;
  rule: MaintenanceRule;
  linkedWork?: MaintenanceLinkedWork;
  replies: MaintenanceReply[];
}

/** Deterministic logical candidate key, backward-compatible with stored pre-auto candidates. */
export function maintenanceCandidateKey(
  candidate: Pick<
    MaintenanceCandidate,
    'repoId' | 'kind' | 'nativeId' | 'branch' | 'head' | 'workflowId' | 'candidateKey' | 'evidence'
  >,
): string {
  if (candidate.candidateKey) return candidate.candidateKey;
  if (candidate.kind === 'issue') return `${candidate.repoId}:issue:${candidate.nativeId}`;
  const workflowId =
    candidate.workflowId ??
    (typeof candidate.evidence === 'object' &&
    candidate.evidence !== null &&
    'run' in candidate.evidence &&
    typeof (candidate.evidence as { run?: { workflow_id?: unknown } }).run?.workflow_id === 'number'
      ? (candidate.evidence as { run: { workflow_id: number } }).run.workflow_id
      : undefined);
  if (workflowId !== undefined && candidate.branch && candidate.head)
    return `${candidate.repoId}:ci:${workflowId}:${candidate.branch}:${candidate.head}`;
  return `${candidate.repoId}:ci:${candidate.nativeId}`;
}
