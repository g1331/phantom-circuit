import { z } from 'zod';
import type { Stage } from './types.ts';

export const CONTROL_PLANE_CHANNELS = [
  'web',
  'github_issue_command',
  'github_follow_up',
  'maintenance_issue',
  'maintenance_ci',
] as const;

export type ControlPlaneChannel = (typeof CONTROL_PLANE_CHANNELS)[number];

export const CONTROL_PLANE_VERDICTS = [
  'accepted',
  'no_action',
  'refused',
  'held',
  'pending',
  'unavailable',
] as const;

export type ControlPlaneVerdict = (typeof CONTROL_PLANE_VERDICTS)[number];

export type ControlPlaneReplyStatus = 'queued' | 'sent' | 'uncertain' | 'unavailable';

export type ControlPlaneAttentionKind =
  | 'clarification'
  | 'incident'
  | 'uncertain_reply'
  | 'paused_work';

export type TaskDelegationMode = 'host_collaborations' | 'harness_native';

export interface TaskDelegationHint {
  mode: TaskDelegationMode;
  hostCollaborationCount: number;
  completedCollaborationCount: number;
}

export interface ControlPlaneReconcileAction {
  method: 'POST';
  endpoint: string;
  id: string;
}

export interface ControlPlaneAttentionItem {
  id: string;
  kind: ControlPlaneAttentionKind;
  severity: 'high' | 'medium';
  channel?: ControlPlaneChannel;
  repoId?: string;
  taskId?: string;
  title: string;
  reason: string;
  code?: string;
  url?: string;
  reconcileAction?: ControlPlaneReconcileAction;
  at: string;
}

export interface ControlPlaneIngressItem {
  id: string;
  channel: ControlPlaneChannel;
  repoId?: string;
  title: string;
  url?: string;
  actor: string;
  verdict: ControlPlaneVerdict;
  policyBasis: string;
  linkedTaskId?: string;
  linkedTaskStage?: Stage;
  replyStatus?: ControlPlaneReplyStatus;
  delegationMode?: TaskDelegationMode;
  at: string;
}

export interface ControlPlaneReplyItem {
  id: string;
  channel: ControlPlaneChannel;
  repoId?: string;
  targetKind: 'issue' | 'pr';
  targetNumber: number;
  status: ControlPlaneReplyStatus;
  url?: string;
  reason?: string;
  reconcileAction?: ControlPlaneReconcileAction;
  taskId?: string;
  at: string;
}

export interface ControlPlaneReceiptItem {
  taskId: string;
  repoId: string;
  channel: ControlPlaneChannel;
  title: string;
  completionSource: 'host' | 'external';
  head?: string;
  base?: string;
  deliveryCommit?: string;
  pr?: number;
  prUrl?: string;
  issue?: number;
  issueUrl?: string;
  verificationSummary: {
    passed: number;
    total: number;
  };
  reviewSummary: {
    approved: number;
    total: number;
    axes: string[];
  };
  replyStatus?: ControlPlaneReplyStatus;
  delegation: TaskDelegationHint;
  completedAt: string;
}

export interface ControlPlaneSummary {
  attentionCount: number;
  activeWorkCount: number;
  uncertainReplyCount: number;
  activeRuleCount: number;
  deliveredCount: number;
  admissionPaused: boolean;
}

export interface ControlPlaneSnapshot {
  projectId: string;
  generatedAt: string;
  filters: {
    channel?: ControlPlaneChannel;
    verdict?: ControlPlaneVerdict;
    limit: number;
  };
  summary: ControlPlaneSummary;
  attention: ControlPlaneAttentionItem[];
  ingress: ControlPlaneIngressItem[];
  replies: ControlPlaneReplyItem[];
  receipts: ControlPlaneReceiptItem[];
}

export const controlPlaneChannelSchema = z.enum(CONTROL_PLANE_CHANNELS);
export const controlPlaneVerdictSchema = z.enum(CONTROL_PLANE_VERDICTS);

export const controlPlaneQuerySchema = z
  .object({
    channel: controlPlaneChannelSchema.optional(),
    verdict: controlPlaneVerdictSchema.optional(),
    limit: z.coerce.number().int().min(1).max(50).default(30),
  })
  .strict();

export type ControlPlaneQuery = Partial<z.infer<typeof controlPlaneQuerySchema>>;
