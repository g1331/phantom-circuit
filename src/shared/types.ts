import type { ExternalMessageOrigin } from './intake.ts';
import type { HarnessDriver, HarnessInstance } from './harnesses.ts';
import type { MaintenanceAuthorization } from './maintenance.ts';
import type { PriorityChange } from './priority.ts';
import type {
  DockerNetworkMode,
  DockerSandboxConfig,
  SandboxBackendProbe,
  SandboxMode,
  SandboxPolicy,
  SandboxProbeReport,
} from './sandbox.ts';
import type {
  ExecutionCapability,
  ExecutionProfile,
  ExecutionProfileInput,
  ExecutionProfileScope,
  ExecutionResponsibility,
  ExecutionSelection,
  ProjectExecutionProfileMode,
} from './execution-profiles.ts';

export type {
  DockerNetworkMode,
  DockerSandboxConfig,
  SandboxBackendProbe,
  SandboxMode,
  SandboxPolicy,
  SandboxProbeReport,
  ExecutionCapability,
  ExecutionProfile,
  ExecutionProfileInput,
  ExecutionProfileScope,
  ExecutionResponsibility,
  ExecutionSelection,
  ProjectExecutionProfileMode,
  HarnessDriver,
  HarnessInstance,
};

export type Stage =
  'clarifying' | 'ready' | 'developing' | 'reviewing' | 'merging' | 'done' | 'cancelled';
export type RunStatus =
  'queued' | 'running' | 'waiting' | 'paused' | 'interrupted' | 'failed' | 'completed';
/** `oncall` only names historical Runs: a validation failure now goes back to the Task's Dev. */
export type Role = 'pm' | 'dev' | 'review' | 'oncall';
export type AgentKind = HarnessDriver;
export type ProfileName = 'backend' | 'frontend' | 'fullstack' | 'complex' | 'pm' | 'review';
export type ProfileMode = 'inherit' | 'pinned';
export type RecoveryPolicy = 'automatic' | 'manual';
/** A stable host-owned semantic message. Human text remains for display/diagnostics. */
export interface MessageDescriptor {
  code: string;
  params?: Record<string, string | number | boolean | null>;
  detail?: string;
}
export type OmpRoleDefault = 'default' | 'slow' | 'advisor';
export interface OmpProfileInitialization {
  source: 'omp.modelRoles';
  roleDefaults: Record<ProfileName, OmpRoleDefault>;
}
export type AgentSelection = { mode: 'inherit' } | { mode: 'override'; agent: AgentKind };
export interface Profile {
  providerId: string;
  model: string;
  effort: string;
  customModel?: boolean;
  /** Optional provider-side price card captured with a Run when supplied. */
  price?: PriceCard;
}
export interface Provider {
  id: string;
  kind: 'codex' | 'custom';
  name: string;
  baseUrl?: string;
  hasKey: boolean;
  price?: PriceCard;
}
export const officialProvider: Provider = {
  id: 'codex',
  kind: 'codex',
  name: 'Codex 官方登录',
  hasKey: false,
};
export interface ProviderModel {
  id: string;
  reasoningEfforts?: string[];
}
export type ModelDiscovery =
  { ok: true; models: ProviderModel[] } | { ok: false; code: string; error: string };
export interface Settings {
  globalDevLimit: number;
  reviewLimit: number;
  /** Canonical manageable execution profiles; legacy role maps remain for migration only. */
  executionProfiles?: ExecutionProfile[];
  profiles: Record<ProfileName, Profile>;
  /** Backend used by new Projects unless a Project explicitly overrides it. */
  defaultAgent?: AgentKind;
  /** Profiles for the external OMP backend. Provider IDs are OMP IDs, not local Provider IDs. */
  ompProfiles?: Record<ProfileName, Profile>;
  ompProfileInitialization?: OmpProfileInitialization;
  secondaryReviewProfile?: Profile;
  /** Optional secondary reviewer per effective backend. */
  secondaryReviewProfiles?: Partial<Record<AgentKind, Profile>>;
}
export interface Project {
  admissionPaused?: boolean;
  autoAdoptInstructions?: boolean;
  /** Canonical project execution-profile scope: inherit global profiles or override with own list. */
  executionProfileMode?: ProjectExecutionProfileMode;
  executionProfiles?: ExecutionProfile[];
  profiles: Settings['profiles'];
  ompProfiles?: Settings['ompProfiles'];
  agentSelection?: AgentSelection;
  profileModes?: Record<ProfileName, ProfileMode>;
  secondaryReviewProfile?: Profile;
  secondaryReviewProfiles?: Partial<Record<AgentKind, Profile>>;
  recoveryPolicy?: RecoveryPolicy;
  profileVersion?: number;
  id: string;
  name: string;
  description: string;
  devLimit: number;
  primaryRepoId?: string;
  githubProjectId?: string;
  githubProjectUrl?: string;
  pmThreadId?: string;
  pmThreadProviderId?: string;
  pmThreadAgentKind?: AgentKind;
  pmThreadHarnessId?: string;
  pmThreadProfileVersion?: number;
  pmThreadProfile?: Profile;
  createdAt: string;
}
export interface Commands {
  install: string;
  build: string;
  test: string;
  start: string;
  port: number;
}
export interface Repo {
  id: string;
  projectId: string;
  name: string;
  path: string;
  github: string;
  defaultBranch: string;
  enabled: boolean;
  authorized: boolean;
  devLimit: number;
  commands: Commands;
  requiredChecks: string[];
  followUpsEnabled?: boolean;
  sandboxPolicy?: SandboxPolicy;
  milestone?: number;
  blocked?: string;
  preview?: {
    status: 'starting' | 'running' | 'stopped' | 'failed';
    url?: string;
    pid?: number;
    error?: string;
    revision?: string;
    /** Completed task heads verified as ancestors of this preview checkout. */
    taskHeads?: string[];
    deliveryCommits?: string[];
  };
}
export interface ImageAttachment {
  id: string;
  name: string;
  mediaType: string;
  size: number;
  width: number;
  height: number;
}
export interface Message {
  origin?: ExternalMessageOrigin;
  maintenanceOrigin?: MaintenanceAuthorization;
  timelineOrder?: number;
  id: string;
  projectId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  attachments?: ImageAttachment[];
  intent?: 'discuss' | 'implement' | 'feedback';
  createdAt: string;
  status?: 'queued' | 'running' | 'completed' | 'failed';
  deliveryMode?: 'queue' | 'steer';
  runId?: string;
  sourceMessageId?: string;
  /** Stable client draft identity; retries keep this value while message IDs may change. */
  draftId?: string;
  draftStatus?: 'draft' | 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  descriptor?: MessageDescriptor;
}
/** One line of the user's direct conversation with the member who owns a Task (ADR 0013). */
export interface OwnerMessage {
  id: string;
  projectId: string;
  taskId: string;
  role: 'user' | 'owner';
  content: string;
  createdAt: string;
  /** User lines only: the owner answers them one at a time, oldest first. */
  status?: 'queued' | 'answering' | 'answered' | 'failed';
  runId?: string;
  context?: 'work_history';
  failureReason?: 'history_unavailable' | 'owner_changed' | 'answer_interrupted';
}
export interface RemoteMergeObservation {
  repoId: string;
  repository: string;
  pr: number;
  head: string;
  base: string;
  baseRef: string;
  mergeCommit: string;
  mergedAt: string;
  checkedAt: string;
}
export type TaskCompletion =
  | { source: 'host'; head: string; base: string; completedAt: string }
  | {
      source: 'external';
      primary: RemoteMergeObservation;
      closing: RemoteMergeObservation;
      issue?: number;
      closedAt?: string;
      checkedAt: string;
      relationship?: {
        primaryReferencesIssue: true;
        closingReferencesIssue: true;
        closureEventAt: string;
      };
      localCheckpoint: Pick<
        Task,
        'head' | 'base' | 'stage' | 'control' | 'pausedByUser' | 'ownerRunId'
      >;
    };
export interface Task {
  /** Frozen registration decision; absent legacy records retain Issue registration. */
  issueRegistration?: {
    mode: 'issue' | 'none';
    basis: 'default' | 'source' | 'team' | 'imported';
    quote?: string;
    sourceMessageId: string;
    teamInstructionsVersion?: number;
    section?: 'repository' | 'engineering' | 'delivery';
  };
  issueOrigin?: { kind: 'external'; inputId: string; assessmentId: string };
  maintenanceOrigin?: MaintenanceAuthorization;
  retrospectiveChecked?: boolean;
  id: string;
  projectId: string;
  repoId: string;
  title: string;
  spec: string;
  acceptance: string[];
  dependencies: string[];
  sourceMessageId: string;
  kind: 'backend' | 'frontend' | 'fullstack';
  complexity: 'normal' | 'complex';
  profile: ProfileName;
  routingReason: string;
  priority: number;
  priorityVersion?: number;
  legacyPriorityOrder?: number;
  priorityReason?: string;
  priorityHistory?: PriorityChange[];
  stage: Stage;
  control: 'active' | 'paused';
  blocked?: string;
  blockedDescriptor?: MessageDescriptor;
  branch?: string;
  worktree?: string;
  devThreadId?: string;
  /** Real work Run, independent of the scheduler's configurable resume binding. */
  ownerRunId?: string;
  /** Monotonic fencing epoch incremented on explicit reassign so superseded owners cannot act. */
  ownerEpoch?: number;
  /** Immutable execution-profile selection snapshot bound to this Task's current owner. */
  ownerProfile?: ExecutionSelection;
  devThreadProviderId?: string;
  devThreadAgentKind?: AgentKind;
  devThreadHarnessId?: string;
  devThreadProfileVersion?: number;
  devThreadProfile?: Profile;
  devPhase?: 'implement' | 'finalize';
  /** The Dev's commit message and PR body, written to the repository conventions of its Run. */
  deliveryText?: { commitMessage: string; pullRequestBody: string };
  issue?: number;
  issueUrl?: string;
  issueState?: 'open' | 'completed' | 'not_planned' | 'closed';
  issueNodeId?: string;
  issueDatabaseId?: number;
  projectItemId?: string;
  issueBody?: string;
  completionDeliveryPending?: boolean;
  /** Set once a done Task's Issue, Project status and delivery are confirmed; ends polling. */
  completionSyncedAt?: string;
  pr?: number;
  prUrl?: string;
  prState?: 'open' | 'closed' | 'draft' | 'merged';
  /** Read-only GitHub evidence; independent of local validation and host completion. */
  remoteMerge?: RemoteMergeObservation;
  completion?: TaskCompletion;
  externalCompletionPendingReason?: string;
  /** A failed read never removes the last successful merge observation. */
  prReadFailure?: { status: 'unknown'; checkedAt: string; reason: string };
  /** Remote-confirmed merge commit bound to the reviewed delivery head. */
  deliveryRevision?: { head: string; commit: string };
  head?: string;
  base?: string;
  integratedBase?: string;
  targetBase?: string;
  mergeSourceBranch?: string;
  pendingMerge?: {
    id: string;
    origin: 'legacy' | 'host';
    runId?: string;
    previousRunIds?: string[];
    outsideDigest?: string;
    indexDigest?: string;
    oldHead: string;
    sourceHead: string;
    sourceRef: string;
    targetBase: string;
    integratedBase: string;
    phase: 'merging' | 'conflicted' | 'editing' | 'edited' | 'committing';
    conflictPaths: string[];
  };
  mergeHistory?: (NonNullable<Task['pendingMerge']> & { head: string })[];
  revisionHistory?: { head?: string; base?: string; tests: Evidence[]; reviews: ReviewResult[] }[];
  mergeApproval?: { head: string; base: string };
  reviews: ReviewResult[];
  tests: Evidence[];
  retries: number;
  feedback: string[];
  pendingFeedback?: string[];
  documentChanges?: { path: string; content: string; version: number }[];
  reviewPolicyVersion?: number;
  secondaryReviewRequired?: boolean;
  reviewClarificationId?: string;
  changeType?: string;
  scope?: string;
  summaryEn?: string;
  cleanup?: CleanupMetadata;
  /** Explicit compatibility flag for clients that only need the user-pause distinction. */
  pausedByUser?: boolean;
  usage?: UsageAggregate;
  cost?: CostEstimate;
  createdAt: string;
  updatedAt: string;
  /** Freezes the first transition into a terminal stage (done or cancelled). */
  endedAt?: string;
  /** Increments whenever spec or acceptance changes so PR requirement syncs distinguish revision instances. */
  requirementsVersion?: number;
}
export interface ReviewResult {
  axis: 'primary' | 'secondary' | 'standards' | 'spec';
  head: string;
  base: string;
  approved: boolean;
  summary: string;
  findings: string[];
  verdict?: ReviewVerdict;
  runId?: string;
  questions?: ClarificationQuestion[];
  supersededByRunId?: string;
  model?: ModelIdentity;
  modelIdentity?: ModelIdentity;
  agentKind?: AgentKind;
  agentVersion?: string;
  /** Immutable execution-profile selection recorded for this review pass. */
  executionProfile?: ExecutionSelection;
  /** Tests are attached by the host, never supplied as model authority. */
  tests?: Evidence[];
}
export interface Evidence {
  command: string;
  exitCode: number;
  output: string;
  head: string;
  at: string;
  /** Host-measured wall-clock of the whole command; older evidence lacks it. */
  durationMs?: number;
}
/** Project working text. Host permissions and tools always remain authoritative. */
export interface TeamInstructionSections {
  repository: string;
  engineering: string;
  delivery: string;
}
export interface TeamInstructionsVersion {
  projectId: string;
  version: number;
  sections: TeamInstructionSections;
  source: 'user' | 'team';
  taskId?: string;
  createdAt: string;
  restoredFromVersion?: number;
  /** Reserved provenance for an adopted suggestion and its originating interruptions. */
  suggestionId?: string;
  interruptionIds?: string[];
  interruptionCategories?: string[];
}

export type InterruptionCategory =
  | 'port_conflict'
  | 'missing_evidence'
  | 'unstable_check'
  | 'base_resync'
  | 'engineering'
  | 'product'
  | 'authorization'
  | 'spending'
  | 'no_rule';
export interface InstructionSuggestion {
  id: string;
  projectId: string;
  taskId: string;
  baseVersion: number;
  category: InterruptionCategory;
  interruptionIds: string[];
  reason: string;
  sections?: TeamInstructionSections;
  status: 'pending' | 'adopted' | 'ignored' | 'reverted' | 'no_change' | 'failed' | 'running';
  createdAt: string;
  adoptedVersion?: number;
}

export interface Run {
  purpose?: 'retrospective' | 'conventions' | 'followup' | 'collaboration';
  collaborationId?: string;
  workspacePath?: string;
  /** 0 means empty instructions; absent means a legacy Run with no recorded version. */
  teamInstructionsVersion?: number;
  id: string;
  projectId: string;
  repoId?: string;
  taskId?: string;
  role: Role;
  status: RunStatus;
  profile: ProfileName;
  profileConfig?: Profile;
  /** Immutable execution-profile selection & rationale recorded when this Run started. */
  executionProfile?: ExecutionSelection;
  /** Owner fencing epoch active when this owner Run was created. */
  ownerEpoch?: number;
  agentKind: AgentKind;
  harnessId?: string;
  agentVersion?: string;
  provider?: Pick<Provider, 'id' | 'name' | 'kind' | 'baseUrl'>;
  model?: ModelIdentity;
  modelIdentity?: ModelIdentity;
  profileVersion?: number;
  resumeThreadId?: string;
  threadId?: string;
  turnId?: string;
  sourceMessageId?: string;
  /** The accepted source intent currently authorizing this Run's PM tools. */
  sourceIntent?: Message['intent'];
  /** Stable protocol id used to reconcile an accepted steering message. */
  clientUserMessageId?: string;
  /** Revision the host pinned this Run to; review identity never crosses it. */
  revision?: { head?: string; base?: string };
  /** Review axis for recovery; absent on PM/Dev Runs. */
  reviewAxis?: ReviewResult['axis'];
  /** Incident assessment context; never infer a user prompt from sourceMessageId. */
  incidentId?: string;
  incidentPhase?: string;
  incidentEvidence?: string;
  /** The user's direct question this read-only owner turn answers (ADR 0013). */
  ownerMessageId?: string;
  reviewPolicyVersion?: number;
  secondaryReview?: boolean;
  usage?: RunUsage;
  durationMs?: number;
  priceSnapshot?: PriceSnapshot;
  /** Legacy-friendly alias; new writers use priceSnapshot. */
  price?: PriceSnapshot;
  recoveryItemId?: string;
  error?: string;
  errorDescriptor?: MessageDescriptor;
  /** Backend diagnostic lines retained as bounded, redacted evidence. */
  diagnostics?: string[];
  /** Singular compatibility alias for callers that only display one diagnostic. */
  diagnostic?: string;
  /** Session is the backend-neutral persisted conversation id. */
  sessionId?: string;
  startedAt: string;
  endedAt?: string;
}

export type ReviewVerdict = 'pass' | 'rework' | 'escalate' | 'needs_user';
export interface ModelIdentity {
  agentKind: AgentKind;
  harnessId?: string;
  providerId?: string;
  model: string;
  effort?: string;
  agentVersion?: string;
}
export interface RunUsage {
  /** Model context-window capacity reported for this Run; never task-summed. */
  contextWindow?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  reasoningOutputTokens?: number;
  totalTokens?: number;
  estimatedUsd?: number;
  /** Source semantics for the last update; persisted for auditability. */
  mode?: 'cumulative' | 'per-run';
  final?: boolean;
}
export interface UsageAggregate extends Omit<RunUsage, 'mode' | 'final'> {
  runs?: number;
  complete?: boolean;
}
export interface PriceCard {
  currency: string;
  inputPerMillion?: string | number;
  outputPerMillion?: string | number;
  cachedInputPerMillion?: string | number;
  cacheWritePerMillion?: string | number;
  reasoningOutputPerMillion?: string | number;
  inputPerToken?: string | number;
  outputPerToken?: string | number;
  cachedInputPerToken?: string | number;
  cacheWritePerToken?: string | number;
  reasoningOutputPerToken?: string | number;
  version?: string;
  source?: string;
}
export interface PriceSnapshot extends PriceCard {
  partial?: boolean;
  capturedAt?: string;
}
export interface CostEstimate {
  amount: string;
  currency: string;
  partial: boolean;
  coverage?: string[];
  source?: string;
}
export interface AccountAllowance {
  providerId: string;
  agentKind: AgentKind;
  harnessId?: string;
  state: 'unknown' | 'available' | 'exhausted' | 'unavailable';
  remaining?: string;
  resetAt?: string;
  capturedAt: string;
  currency?: string;
}
export interface CleanupMetadata {
  requested?: boolean;
  status?: 'pending' | 'completed' | 'skipped' | 'failed';
  summary?: string;
  paths?: string[];
}

export interface Incident {
  id: string;
  projectId: string;
  taskId?: string;
  runId?: string;
  phase: string;
  status: 'open' | 'assessing' | 'resolved' | 'waiting_user';
  message: string;
  descriptor?: MessageDescriptor;
  evidence?: string;
  assessmentRunId?: string;
  assessmentAt?: string;
  /** Historical failure remains unchanged; external delivery supersedes its current action. */
  supersededByExternalCompletionAt?: string;
  createdAt: string;
  updatedAt: string;
}
export interface ClarificationOption {
  value: string;
  label?: string;
  description?: string;
}
export interface ClarificationQuestion {
  id: string;
  question: string;
  recommendation?: string;
  options?: ClarificationOption[];
}
export interface ClarificationAnswer {
  questionId: string;
  value: string | string[];
}
export interface Clarification {
  id: string;
  projectId: string;
  sourceMessageId: string;
  taskId?: string;
  sourceIntent: string;
  review?: {
    runId: string;
    axis: ReviewResult['axis'];
    head: string;
    base: string;
    pullRequest?: { number: number; repository: string; headBranch: string; baseBranch: string };
  };
  successorRunId?: string;
  questions: ClarificationQuestion[];
  status: 'open' | 'answered' | 'cancelled';
  answers?: ClarificationAnswer[];
  answeredAt?: string;
  createdAt: string;
  updatedAt: string;
}
export interface RecoveryItem {
  id: string;
  projectId: string;
  oldRunId: string;
  /** Alias retained for callers that refer to the interrupted Run as runId. */
  runId: string;
  taskId?: string;
  role?: Role;
  threadId?: string;
  revision?: { head?: string; base?: string };
  draftId?: string;
  messageId?: string;
  sourceMessageId?: string;
  /** New Run created to continue this item; one item can never create two successors. */
  successorRunId?: string;
  /** Review axis or incident context needed to continue without replaying user scope. */
  reviewAxis?: ReviewResult['axis'];
  incidentId?: string;
  recoveryPrompt?: string;
  stage?: Stage;
  status: 'pending' | 'recoverable' | 'resumed' | 'cancelled';
  policy: RecoveryPolicy;
  /** Why an interrupted task was kept paused; this is not inferred during bulk recovery. */
  pauseProvenance?: 'user' | 'runtime' | 'terminal';
  /** Explicit compatibility flag for clients that only need the user-pause distinction. */
  pausedByUser?: boolean;
  reason?: string;
  reasonDescriptor?: MessageDescriptor;
  supersededByExternalCompletionAt?: string;
  createdAt: string;
  updatedAt: string;
}
/** Trusted host calling context; absent on legacy or unattributed calls. Never agent/HTTP input. */
export interface TaskControlContext {
  source: 'user' | 'host' | 'pm';
  reason: string;
  incidentId?: string;
  recoveryItemId?: string;
  runId?: string;
}
export interface Event {
  id: number;
  at: string;
  type: string;
  projectId?: string;
  taskId?: string;
  runId?: string;
  message: string;
  descriptor?: MessageDescriptor;
  control?: Omit<TaskControlContext, 'runId'> & { action: 'pause' | 'resume' | 'cancel' };
}
/** One operation attempt, as it stood at a moment that mattered. */
export interface OperationAttempt {
  status: Operation['status'];
  error?: string;
  /**
   * The attempt counter at that moment. Status and error can leave and return to the same value -
   * an authorized retry that fails again with the same error restores `{uncertain, error}`
   * exactly - so they cannot identify an attempt on their own. This counter increments for every
   * external write attempt, which is what makes a returned-to state distinguishable.
   */
  attempt: number;
}
export interface Reconciliation {
  /** Stable id of this authorization, so a repeated coordination can be seen to re-affirm it. */
  id: string;
  /**
   * Only an absent remote object authorizes a retry; a present object is adopted instead. This
   * records what the listings read at `at` showed, not an absolute proof that no related PR
   * exists - a PR whose marker was removed and whose head branch was also renamed is visible to
   * neither listing. See `evidence` for the scope that was actually read.
   */
  verdict: 'absent';
  actor: 'user' | 'pm';
  /** The operation attempt the remote verification was performed against. */
  observedOperation: OperationAttempt;
  /** PR repository/branch/head/base, or Issue repository and canonical creation content. */
  taskRevision: string;
  evidence: string;
  at: string;
}
export interface Operation {
  id: string;
  kind: string;
  status: 'pending' | 'done' | 'uncertain' | 'failed';
  runId?: string;
  sessionId?: string;
  turnId?: string;
  clientUserMessageId?: string;
  result?: unknown;
  error?: string;
  /**
   * Monotonic count of external write attempts made for this operation. It changes even when a
   * repeated failure restores an identical status and error, so it is the identity an
   * authorization binds to.
   */
  attempt?: number;
  /** Content binding saved before a create-issue attempt; legacy operations have no binding. */
  taskRevision?: string;
  /**
   * Durable, single-use authorization recorded only after an explicit host coordination step
   * re-read the remote state and proved this operation created no remote object. Automatic
   * lookups never write it, so an unresolved outcome is still never blindly repeated. It is
   * bound to the operation attempt and task revision it was verified against, and is consumed
   * before the controlled retry, so it can never be replayed for a revision nobody checked.
   */
  reconciliation?: Reconciliation;
}
export type ConversationEntry = { cursor: string } & (
  { kind: 'message'; value: Message } | { kind: 'activity'; value: PMActivity }
);
export interface ConversationPage {
  entries: ConversationEntry[];
  hasBefore: boolean;
  hasAfter: boolean;
}
export type ConversationQuery =
  | { before?: string; after?: never; ids?: never }
  | { after: string; before?: never; ids?: never }
  | { ids: string[]; before?: never; after?: never };

export interface Snapshot {
  teamInstructions?: TeamInstructionsVersion[];
  suggestions?: InstructionSuggestion[];
  activities: PMActivity[];
  harnesses?: HarnessInstance[];
  providers: Provider[];
  projects: Project[];
  repos: Repo[];
  tasks: Task[];
  runs: Run[];
  messages: Message[];
  events: Event[];
  settings: Settings;
  documents: DesignDocument[];
  incidents?: Incident[];
  clarifications?: Clarification[];
  recoveryItems?: RecoveryItem[];
  accountAllowances?: AccountAllowance[];
  ownerMessages?: OwnerMessage[];
}
export interface PMActivity {
  timelineOrder?: number;
  id: string;
  projectId: string;
  runId: string;
  taskId?: string;
  messageId?: string;
  eventId?: number;
  kind:
    'trigger' | 'plan' | 'summary' | 'tool' | 'command' | 'files' | 'search' | 'phase' | 'error';
  status: RunStatus;
  title: string;
  startedAt: string;
  updatedAt: string;
  endedAt?: string;
  details: {
    source?: string;
    command?: string;
    cwd?: string;
    paths?: string;
    input?: string;
    output?: string;
    error?: string;
    summary?: string;
  };
}
export interface DesignDocument {
  id: string;
  projectId: string;
  repoId: string;
  path: string;
  content: string;
  accepted: boolean;
  version: number;
  updatedAt: string;
}
export const stageLabels: Record<Stage, string> = {
  clarifying: '待澄清',
  ready: '待认领',
  developing: '开发中',
  reviewing: '评审中',
  merging: '待合并',
  done: '工程完成',
  cancelled: '已取消',
};
export type SchedulingReasonCode =
  | 'paused'
  | 'blocked'
  | 'feedback'
  | 'stage'
  | 'unauthorized'
  | 'repositoryBlocked'
  | 'workSwitch'
  | 'activeRun'
  | 'dependency'
  | 'missingProfile'
  | 'globalCapacity'
  | 'projectCapacity'
  | 'repositoryCapacity';
export interface SchedulingExplanation {
  projectId: string;
  at: string;
  projectOrder: string[];
  candidates: string[];
  tasks: {
    taskId: string;
    title: string;
    priority: number;
    stage: Stage;
    reasons: { code: SchedulingReasonCode; detail?: string }[];
  }[];
}
