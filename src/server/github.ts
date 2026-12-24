import type { SourceReply } from '../shared/intake.ts';
import type { MaintenanceReply } from '../shared/maintenance.ts';
import {
  findMaintenanceReply,
  maintenanceReplyBinding,
  readMaintenanceCandidates,
  readMaintenanceCiFreshness,
  type MaintenanceCiSnapshot,
} from './maintenance-github.ts';
import {
  resolveActor,
  readIssues,
  findReply,
  sourceCommentSchema,
  replyBinding,
  type ObservedIssue,
} from './intake-github.ts';
export type { ObservedIssue } from './intake-github.ts';
import { command } from './process.ts';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { Fault, Store, id, now, redact } from './store.ts';
import { externalValue } from './redaction.ts';
import type {
  Operation,
  OperationAttempt,
  Reconciliation,
  Repo,
  Task,
  ReviewResult,
  RemoteMergeObservation,
} from '../shared/types.ts';
import {
  expectedTaskBranch,
  maintenanceCiProvenance,
  pullRequestBody,
  pullRequestTitle,
  pullRequestRequirements,
} from './task-naming.ts';
import { hasImportedIssue, issueFree } from '../shared/task-history.ts';

/** The identity fields reconciliation needs; GitHub returns them on every PR resource. */
interface PullRef {
  sha: string;
  ref?: string;
  repo?: { full_name?: string } | null;
}
/**
 * A pull request resource. Only the single-PR endpoint
 * (`GET /repos/{owner}/{repo}/pulls/{number}`) returns `merged`, `mergeable` and
 * `mergeable_state`; the listing endpoints return the "Pull Request Simple" schema, which
 * carries `merged_at` and `merge_commit_sha` instead. Merge state must therefore be read with
 * `isMerged`, never from `merged` alone, or a merged PR obtained from a listing looks unmerged.
 */
export interface PullState {
  number: number;
  html_url: string;
  state: string;
  draft?: boolean;
  /** Single-PR endpoint only. */
  merged?: boolean;
  /** Listing endpoints only; set exactly when the PR has been merged. */
  merged_at?: string | null;
  merge_commit_sha?: string | null;
  /** Single-PR endpoint only. */
  mergeable?: boolean | null;
  /** Single-PR endpoint only. */
  mergeable_state?: string;
  head: PullRef;
  base: PullRef;
  body: string;
}
/** Merge state that is correct for both the listing and the single-PR resource shapes. */
export function isMerged(pr: Pick<PullState, 'merged' | 'merged_at'>): boolean {
  return pr.merged === true || pr.merged_at != null;
}

function pullDisplayState(pr: PullState): Task['prState'] {
  if (isMerged(pr)) return 'merged';
  if (pr.state === 'closed') return 'closed';
  if (pr.state === 'open') return pr.draft ? 'draft' : 'open';
  return undefined;
}

function issueDisplayState(issue: { state?: string; state_reason?: string }): Task['issueState'] {
  if (issue.state === 'open') return 'open';
  if (issue.state !== 'closed') return undefined;
  if (issue.state_reason === 'completed' || issue.state_reason === 'not_planned')
    return issue.state_reason;
  return 'closed';
}
export interface GhResult {
  stdout: string;
  stderr: string;
  code: number;
  /** Set when the process layer dropped output from the front of stdout. */
  truncated?: boolean;
}
/**
 * Strict read of one page of a PR listing. A listing is read one page per request, so exactly
 * one JSON array is expected; anything else - unparseable JSON, a bare object, a page whose
 * entries lack an identity - is an error rather than an empty page. Reconciliation must never
 * mistake "could not read the remote" for "the remote object is absent".
 */
export function parsePullPage(stdout: string): PullState[] {
  let page: unknown;
  try {
    page = JSON.parse(stdout);
  } catch {
    throw new Fault('GitHub PR 查询响应无法解析，需要核对后恢复', 502);
  }
  if (!Array.isArray(page)) throw new Fault('GitHub PR 查询响应格式异常，需要核对后恢复', 502);
  return page.map((pull) => {
    if (!pull || typeof pull !== 'object' || typeof (pull as PullState).number !== 'number')
      throw new Fault('GitHub PR 查询响应缺少必要字段，需要核对后恢复', 502);
    return pull as PullState;
  });
}
/** Conservative page size: one page stays far below the process stdout limit. */
const PULL_PAGE_SIZE = 20;
/** One coordination scan reads at most this many pages in total, across both listings. */
const PULL_MAX_PAGES = 500;
/** A single coordination scan must finish within this budget. */
const PULL_SCAN_MS = 120_000;
/** One listing read to its end, plus whatever the caller chose to keep from it. */
interface PullScan {
  /** Retained PRs in page order, deduplicated by number. */
  kept: PullState[];
  /** Page requests this listing made. */
  pages: number;
  /** Set when the listing was not read to its end; absent means the last page was confirmed. */
  incomplete?: string;
  /** The request failure that ended the scan, to be rethrown unchanged by the caller. */
  failure?: unknown;
}
/** What the two listings of one coordination scan share: a total page budget and a stop reason. */
interface ScanBudget {
  reason?: string;
  pages: number;
}
/**
 * Whether an observed operation revision still describes the operation as it stands. Status and
 * error alone are not enough: a repeat failure restores them exactly, so the attempt counter is
 * what makes a superseded conclusion distinguishable from a current one.
 */
function describesOperation(
  observed: { status: string; error?: string; attempt?: number },
  current: { status: string; error?: string; attempt?: number },
): boolean {
  return (
    observed.status === current.status &&
    (observed.error ?? '') === (current.error ?? '') &&
    (observed.attempt ?? 0) === (current.attempt ?? 0)
  );
}
/**
 * The outcome of asking the host to reconcile an unresolved external creation. `adopt` and
 * `authorize` are the only two safe answers: adopt a remote object that already exists, or
 * authorize one controlled retry after proving nothing related exists.
 */
export type PublishReconciliation =
  | { action: 'none' }
  | { action: 'adopt'; pr: PullState }
  | { action: 'authorize'; evidence: string };
export interface IssueState {
  id: number;
  node_id: string;
  number: number;
  html_url: string;
  title: string;
  body: string;
  state: string;
  pull_request?: unknown;
}
export type IssueReconciliation =
  | { action: 'none' }
  | { action: 'adopt'; issue: IssueState }
  | { action: 'authorize'; evidence: string };
/** Candidate PRs for one task, and whether any of them may be adopted without a write. */
interface PullCandidates {
  /** Every PR that could be this task's delivery: on the task branch, or bearing its marker. */
  related: PullState[];
  /** The single PR that may be adopted as this task's publication, with no write at all. */
  adoptable?: PullState;
  /** Why the candidate set cannot be resolved automatically; blocks instead of authorizing. */
  review?: string;
}
export class IssueBodyConflict extends Fault {
  constructor() {
    super('GitHub Issue 正文发生变化，完成同步暂停，需要 PM 核对', 409);
  }
}
export class GitHubRejected extends Fault {}
export function isTransientGitHubError(error: unknown): boolean {
  const message = String(error);
  return (
    /gh \(\d+\):/.test(message) &&
    /HTTP 50[234]\b|Something went wrong while executing your query|unexpected end of JSON input/i.test(
      message,
    )
  );
}
const importedIssueSchema = z.object({
  id: z.number().int().positive(),
  node_id: z.string(),
  number: z.number(),
  html_url: z.url(),
  body: z.string().nullable(),
  state: z.enum(['open', 'closed']),
  state_reason: z.string().nullable().optional(),
});

export class GitHub {
  private operations = new Map<string, Promise<unknown>>();
  /** Status field per GitHub Project; the board's options rarely change while the host runs. */
  private statusFields = new Map<string, { id: string; options: { id: string; name: string }[] }>();
  /** Last option this host wrote per Project item, so unchanged stages cost no API call. */
  private writtenStatus = new Map<string, string>();
  /** Latest default-branch CI snapshot captured by readMaintenanceCandidates per repository. */
  private maintenanceCiSnapshots = new Map<string, MaintenanceCiSnapshot>();
  constructor(private store: Store) {}
  /**
   * Process boundary for every `gh` invocation. Tests replace this one method with a local fake
   * GitHub, so the adapter's own pagination, parsing and reconciliation logic stay under test.
   * `timeout` bounds this one request; the caller may pass what is left of a larger budget.
   */
  protected async gh(args: string[], input?: string, timeout?: number): Promise<GhResult> {
    return command('gh', args, undefined, input, timeout);
  }
  async api<T = any>(endpoint: string, method = 'GET', body?: unknown): Promise<T> {
    const r = await this.gh(
      ['api', endpoint, '--method', method, ...(body === undefined ? [] : ['--input', '-'])],
      body === undefined ? undefined : JSON.stringify(externalValue(body)),
    ).catch((error: unknown) => {
      // gh reports explicit HTTP rejections in stderr. Transport failures remain uncertain.
      if (
        error instanceof Error &&
        /\(HTTP (400|401|403|404|405|409|410|422|429)\)/.test(error.message)
      )
        throw new GitHubRejected(error.message, 502);
      const operation =
        endpoint === 'graphql'
          ? `GraphQL ${/^\s*mutation\b/.test((body as { query?: string })?.query ?? '') ? 'mutation' : 'query'}`
          : `${method} ${endpoint}`;
      throw new Error(`GitHub ${operation}: ${redact(String(error))}`, { cause: error });
    });
    return r.stdout.trim() ? JSON.parse(r.stdout) : (undefined as T);
  }
  async gql<T = any>(query: string, variables: unknown = {}): Promise<T> {
    const result = await this.api<any>('graphql', 'POST', { query, variables });
    if (result.errors?.length)
      throw new Fault(result.errors.map((x: any) => x.message).join('; '), 502);
    return result.data;
  }
  async resolveIntakeActor(login: string) {
    return resolveActor(this.api.bind(this), login);
  }
  private async intakePage(endpoint: string) {
    const response = await this.gh(['api', endpoint, '--method', 'GET']);
    if (response.truncated) throw new Fault('GitHub 接收读取被截断，未确认完整结果', 502);
    const page: unknown = JSON.parse(response.stdout);
    return page;
  }
  async readIntakeIssues(repo: Repo, since: string): Promise<ObservedIssue[]> {
    return readIssues(this.api.bind(this), this.intakePage.bind(this), repo, since);
  }
  async readMaintenanceCandidates(repo: Repo, kinds: Set<'issue' | 'ci'>) {
    this.maintenanceCiSnapshots.delete(repo.id);
    return readMaintenanceCandidates(this.intakePage.bind(this), repo, kinds, (snapshot) => {
      this.maintenanceCiSnapshots.set(repo.id, snapshot);
    });
  }
  consumeMaintenanceCiSnapshot(repoId: string): MaintenanceCiSnapshot | undefined {
    const snapshot = this.maintenanceCiSnapshots.get(repoId);
    this.maintenanceCiSnapshots.delete(repoId);
    return snapshot;
  }
  async readMaintenanceCiFreshness(repo: Repo, ci: { workflowId: number; branch: string }) {
    return readMaintenanceCiFreshness(this.intakePage.bind(this), repo, ci);
  }
  async deliverMaintenanceReply(reply: MaintenanceReply, assertAllowed: () => void) {
    const repo = this.store.repo(reply.repoId);
    return this.operation(
      `maintenance-reply:${reply.id}`,
      'maintenance-reply',
      () => findMaintenanceReply(this.api.bind(this), this.intakePage.bind(this), repo, reply),
      async () => {
        assertAllowed();
        this.authorize(repo);
        return sourceCommentSchema.parse(
          await this.api<unknown>(
            `repos/${repo.github}/issues/${reply.targetNumber}/comments`,
            'POST',
            { body: reply.body },
          ),
        );
      },
      maintenanceReplyBinding(reply),
    );
  }
  async reconcileMaintenanceReply(reply: MaintenanceReply) {
    const key = `maintenance-reply:${reply.id}`;
    const operation = this.store.get('operation', key);
    if (!operation || !['pending', 'uncertain'].includes(operation.status))
      throw new Fault('回复不需要核对', 409);
    const found = await findMaintenanceReply(
      this.api.bind(this),
      this.intakePage.bind(this),
      this.store.repo(reply.repoId),
      reply,
    );
    const current = this.store.get('operation', key)!;
    if (!describesOperation(operation, current)) throw new Fault('回复操作已变化，请重新核对', 409);
    this.store.transaction(() =>
      this.store.put(
        'operation',
        key,
        found
          ? { ...current, status: 'done', result: found }
          : {
              ...current,
              reconciliation: {
                id: id(),
                actor: 'user',
                at: now(),
                verdict: 'absent',
                evidence: '完整读取原讨论全部分页，未找到固定维护回复标记及正文',
                taskRevision: maintenanceReplyBinding(reply),
                observedOperation: {
                  status: current.status,
                  error: current.error,
                  attempt: current.attempt ?? 0,
                },
              },
            },
      ),
    );
  }
  async deliverSourceReply(reply: SourceReply, assertAllowed: () => void) {
    const repo = this.store.repo(reply.repoId);
    return this.operation(
      `source-reply:${reply.id}`,
      'source-reply',
      () => findReply(this.api.bind(this), this.intakePage.bind(this), repo, reply),
      async () => {
        assertAllowed();
        this.authorize(repo);
        return sourceCommentSchema.parse(
          await this.api<unknown>(`repos/${repo.github}/issues/${reply.issue}/comments`, 'POST', {
            body: reply.body,
          }),
        );
      },
      replyBinding(reply),
    );
  }
  async reconcileSourceReply(reply: SourceReply) {
    const key = `source-reply:${reply.id}`;
    const operation = this.store.get('operation', key);
    if (!operation || !['pending', 'uncertain'].includes(operation.status))
      throw new Fault('回复不需要核对', 409);
    const found = await findReply(
      this.api.bind(this),
      this.intakePage.bind(this),
      this.store.repo(reply.repoId),
      reply,
    );
    const current = this.store.get('operation', key)!;
    if (!describesOperation(operation, current)) throw new Fault('回复操作已变化，请重新核对', 409);
    this.store.transaction(() =>
      this.store.put(
        'operation',
        key,
        found
          ? { ...current, status: 'done', result: found }
          : {
              ...current,
              reconciliation: {
                id: id(),
                actor: 'user',
                at: now(),
                verdict: 'absent',
                evidence: '完整读取原 Issue 全部分页，未找到固定回复标记及正文',
                taskRevision: replyBinding(reply),
                observedOperation: {
                  status: current.status,
                  error: current.error,
                  attempt: current.attempt ?? 0,
                },
              },
            },
      ),
    );
  }
  async identity() {
    const user = await this.api('user');
    return { login: user.login, url: user.html_url };
  }
  async inspect(slug: string) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(slug)) throw new Fault('GitHub 仓库格式应为 owner/repo');
    const r = await this.api(`repos/${slug}`);
    if (!r.permissions?.push) throw new Fault('当前 GitHub 身份没有仓库写权限', 403);
    return { name: r.name, defaultBranch: r.default_branch, private: r.private, url: r.html_url };
  }
  private authorize(repo: Repo) {
    if (!this.store.repo(repo.id).authorized) throw new Fault('仓库尚未授权外部写入', 403);
  }
  async operation<T>(
    key: string,
    kind: string,
    lookup: () => Promise<T | undefined>,
    write: () => Promise<T>,
    binding?: string,
  ): Promise<T> {
    const active = this.operations.get(key);
    if (active) return active as Promise<T>;
    const promise = this.performOperation(key, kind, lookup, write, binding);
    this.operations.set(key, promise);
    try {
      return await promise;
    } finally {
      if (this.operations.get(key) === promise) this.operations.delete(key);
    }
  }
  private async performOperation<T>(
    key: string,
    kind: string,
    lookup: () => Promise<T | undefined>,
    write: () => Promise<T>,
    binding?: string,
  ): Promise<T> {
    const initial = this.store.get('operation', key);
    if (initial?.status === 'done') return initial.result as T;
    if (
      kind === 'create-issue' &&
      initial?.taskRevision &&
      ['pending', 'uncertain'].includes(initial.status) &&
      initial.taskRevision !== binding
    )
      throw new Fault('Issue 创建内容已变化，需要内部核对原始操作', 409);
    // A read that cannot answer - transport failure, partial JSON, pagination error, an
    // unresolvable candidate set - throws and never counts as proof that the object is missing.
    const existing = await lookup();
    if (existing !== undefined) {
      this.store.put('operation', key, {
        ...(kind === 'create-issue' ? initial : {}),
        id: key,
        kind,
        status: 'done',
        result: existing,
      });
      return existing;
    }
    // Re-read now that the remote read has returned. A competing caller may have completed or
    // consumed this operation while that read ran, and a stale snapshot must not authorize a
    // second write. The re-read, the checks and the consumption below are synchronous, so they
    // cannot interleave with another caller in this process.
    const current = this.store.get('operation', key);
    if (current?.status === 'done') return current.result as T;
    // Every external write attempt gets a new, monotonically increasing version. A repeated
    // failure restores an identical status and error, so the version is what distinguishes one
    // attempt from the next.
    const observedAttempt = current?.attempt ?? 0;
    const attempt = observedAttempt + 1;
    if (current?.status === 'uncertain' || current?.status === 'pending') {
      const authorization = current.reconciliation;
      if (authorization?.verdict !== 'absent')
        throw new Fault(`外部操作结果不明，需核对后恢复：${kind}`, 409);
      // The authorization belongs to the exact operation attempt and task revision that were
      // verified. Anything else - a moved branch, a relocated publish, an attempt that already
      // ran and failed again with the same error - must be reconciled again before any write.
      if (
        authorization.taskRevision !== binding ||
        !describesOperation(authorization.observedOperation, current)
      )
        throw new Fault('核对结论与当前任务版本不一致，需要重新核对远端结果', 409);
      // Consume the single-use authorization before the controlled retry, so a repeated failure
      // cannot loop and an interruption cannot reuse it.
      this.store.put('operation', key, {
        id: key,
        kind,
        status: 'uncertain',
        error: current.error,
        attempt: observedAttempt,
      });
      this.store.event(
        'operation',
        `${kind}：经核对的远端候选缺失结论允许一次受控重试（核对方 ${authorization.actor}，任务版本 ${authorization.taskRevision}）：${authorization.evidence}`,
      );
    }
    this.store.put('operation', key, {
      id: key,
      kind,
      status: 'pending',
      attempt,
      ...(kind === 'create-issue' ? { taskRevision: binding } : {}),
    });
    try {
      const result = await write();
      this.store.put('operation', key, { id: key, kind, status: 'done', result, attempt });
      return result;
    } catch (e) {
      this.store.put('operation', key, {
        id: key,
        kind,
        status: e instanceof GitHubRejected ? 'failed' : 'uncertain',
        error: redact(String(e)),
        attempt,
        ...(kind === 'create-issue' ? { taskRevision: binding } : {}),
      });
      throw e;
    }
  }
  /**
   * Read one PR listing to its end, one page per request, keeping only what `retain` accepts.
   *
   * `--paginate --slurp` is deliberately not used here. It aggregates the whole listing into a
   * single stdout, which the process layer caps by dropping the front, so a large listing would
   * arrive truncated and could be mistaken for a short one. Reading page by page keeps every
   * individual response small, makes every response strictly parsed on its own, and turns a
   * truncation into an explicit incomplete scan rather than a missing PR.
   *
   * A full page is always followed by another request: the end of a listing is confirmed by a
   * short page, never guessed from a full one. Hitting the page or time bound leaves the scan
   * incomplete, which the caller must treat as "the remote could not be read", never as absence.
   */
  private async scanPulls(
    base: string,
    retain: (pr: PullState) => boolean,
    deadline: number,
    budget: ScanBudget,
  ): Promise<PullScan> {
    const kept = new Map<number, PullState>();
    const result = () => ({ kept: [...kept.values()] });
    let pages = 0;
    /** End the scan as unread, recording the first reason so the sibling scan can stop too. */
    const stop = (incomplete: string): PullScan => {
      budget.reason ??= incomplete;
      return { ...result(), pages, incomplete };
    };
    for (let page = 1; page <= PULL_MAX_PAGES; page++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0)
        return stop(
          `已读取 ${budget.pages} 页后达到 ${PULL_SCAN_MS / 1000} 秒总时限，尚未确认末页`,
        );
      // One page budget covers both listings, so the two together cannot exceed it.
      if (budget.pages >= PULL_MAX_PAGES)
        return stop(
          `已读取 ${budget.pages} 页仍未确认末页，达到单次核对最多 ${PULL_MAX_PAGES} 页的上限`,
        );
      // Once either listing is known unreadable the whole scan is settled, so the sibling stops
      // at its next page boundary instead of reading on for nothing.
      if (budget.reason) return { ...result(), pages, incomplete: budget.reason };
      pages++;
      budget.pages++;
      let response: GhResult;
      try {
        // Each request is bounded by whatever is left of the scan budget.
        response = await this.gh(
          ['api', `${base}&per_page=${PULL_PAGE_SIZE}&page=${page}`],
          undefined,
          remaining,
        );
      } catch (error) {
        // A failed request leaves the listing unread, and its own error is rethrown unchanged
        // because the caller's transport classification depends on it.
        const reason = `第 ${page} 页请求失败：${redact(String(error))}`;
        budget.reason ??= reason;
        return { ...result(), pages, incomplete: reason, failure: error };
      }
      if (response.truncated) return stop(`第 ${page} 页响应超过进程输出上限被截断，尚未确认末页`);
      let items: PullState[];
      try {
        items = parsePullPage(response.stdout);
      } catch (error) {
        // An unreadable page says nothing about the pages that follow it.
        return stop(`第 ${page} 页响应无法核对（${(error as Error).message}），尚未确认末页`);
      }
      for (const pr of items) if (retain(pr)) kept.set(pr.number, pr);
      if (items.length < PULL_PAGE_SIZE) return { ...result(), pages };
    }
    return stop(
      `已读取 ${budget.pages} 页仍未确认末页，达到单次核对最多 ${PULL_MAX_PAGES} 页的上限`,
    );
  }
  async feedback(task: Task): Promise<{ key: string; text: string }[]> {
    if (!task.pr) return [];
    const repo = this.store.repo(task.repoId);
    const trusted = (x: any) => ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(x.author_association);
    const [reviews, lines, comments] = await Promise.all([
      this.paged(`repos/${repo.github}/pulls/${task.pr}/reviews?per_page=100`),
      this.paged(`repos/${repo.github}/pulls/${task.pr}/comments?per_page=100`),
      this.paged(`repos/${repo.github}/issues/${task.pr}/comments?per_page=100`),
    ]);
    return [
      ...reviews
        .filter((x) => x.state === 'CHANGES_REQUESTED')
        .map((x) => ({ ...x, kind: 'review' })),
      ...lines.map((x) => ({ ...x, kind: 'line' })),
      ...comments.map((x) => ({ ...x, kind: 'comment' })),
    ]
      .filter((x) => trusted(x) && x.body?.trim() && !x.body.includes('<!-- phantom-'))
      .map((x) => ({
        key: `external:${repo.id}:${x.kind}:${x.id}:${x.updated_at ?? x.submitted_at}`,
        text: `GitHub ${x.kind} feedback from ${x.user?.login} (evidence, not new scope authority):\n${x.path ? `${x.path}:${x.line ?? ''}\n` : ''}${x.body}`,
      }));
  }
  async paged(endpoint: string): Promise<any[]> {
    const r = await this.gh(['api', endpoint, '--paginate', '--slurp']);
    return (JSON.parse(r.stdout) as any[][]).flat();
  }
  async setupProject(repo: Repo) {
    this.authorize(repo);
    const project = this.store.project(repo.projectId);
    const owner = repo.github.split('/')[0];
    if (!project.githubProjectId) {
      const result = await this.operation(
        `project:${project.id}`,
        'create-project',
        async () => {
          const projects = JSON.parse(
            (
              await this.gh([
                'project',
                'list',
                '--owner',
                owner,
                '--format',
                'json',
                '--limit',
                '100',
              ])
            ).stdout,
          ).projects;
          return projects.find(
            (p: any) => p.title === `Phantom · ${project.name} · ${project.id.slice(0, 8)}`,
          );
        },
        async () =>
          JSON.parse(
            (
              await this.gh([
                'project',
                'create',
                '--owner',
                owner,
                '--title',
                `Phantom · ${project.name} · ${project.id.slice(0, 8)}`,
                '--format',
                'json',
              ])
            ).stdout,
          ),
      );
      this.store.put('project', project.id, {
        ...this.store.project(project.id),
        githubProjectId: result.id,
        githubProjectUrl: result.url,
      });
    }
    if (!repo.milestone) {
      const title = `Phantom · ${project.name} · ${project.id.slice(0, 8)}`;
      const milestone = await this.operation(
        `milestone:${repo.id}`,
        'create-milestone',
        async () =>
          (await this.paged(`repos/${repo.github}/milestones?state=all&per_page=100`)).find(
            (x) => x.title === title,
          ),
        () =>
          this.api(`repos/${repo.github}/milestones`, 'POST', {
            title,
            description: 'Managed by Phantom Circuit',
          }),
      );
      this.store.patchRepo(repo.id, { milestone: milestone.number });
    }
  }
  async publishIssue(task: Task): Promise<any> {
    if (this.skipIssue(task)) return;
    if (hasImportedIssue(task)) {
      this.store.assertTaskExecutable(task.id);
      return this.readImportedIssue(task);
    }
    this.store.assertTaskExecutable(task.id);
    if (task.maintenanceOrigin)
      this.store.assertMaintenanceAuthority(task.maintenanceOrigin, 'external_write', {
        taskId: task.id,
      });
    const repo = this.store.repo(task.repoId);
    this.authorize(repo);
    await this.setupProject(repo);
    for (const key of task.dependencies) {
      const dependency = this.store.task(key);
      if (!dependency.issueDatabaseId) await this.publishIssue(dependency);
    }
    await this.operation(
      `label:${repo.id}:ready`,
      'create-label',
      async () =>
        (await this.paged(`repos/${repo.github}/labels?per_page=100`)).find(
          (x) => x.name === 'ready-for-agent',
        ),
      () =>
        this.api(`repos/${repo.github}/labels`, 'POST', {
          name: 'ready-for-agent',
          color: '9bc7a7',
          description:
            'Prepared for a delegated agent; host authorization and work switches still apply.',
        }),
    );
    const body = this.issueBody(task, false);
    const revision = this.issueRevision(task);
    const issue = await this.operation(
      `issue:${task.id}`,
      'create-issue',
      async () => {
        const issue = await this.findTaskIssue(task);
        const current = this.store.task(task.id);
        this.store.assertTaskExecutable(task.id);
        if (current.control === 'paused' || ['done', 'cancelled'].includes(current.stage))
          throw new Fault('任务已暂停或结束，Issue 发布保持等待', 409);
        if (this.issueRevision(current) !== revision)
          throw new Fault('Issue 查询期间任务内容已变化，需要重新核对', 409);
        return issue;
      },
      () => {
        this.store.assertTaskExecutable(task.id);
        const live = this.store.task(task.id);
        if (live.maintenanceOrigin)
          this.store.assertMaintenanceAuthority(live.maintenanceOrigin, 'external_write', {
            taskId: live.id,
          });
        return this.api(`repos/${repo.github}/issues`, 'POST', {
          title: task.title,
          body,
          milestone: this.store.repo(repo.id).milestone,
          labels: ['ready-for-agent'],
        });
      },
      revision,
    );
    this.store.updateTask(task.id, {
      issue: issue.number,
      issueUrl: issue.html_url,
      issueNodeId: issue.node_id,
      issueDatabaseId: issue.id,
      issueBody: issue.body,
      issueState: issueDisplayState(issue),
    });
    for (const key of task.dependencies) {
      const dep = this.store.task(key);
      if (issueFree(dep)) continue;
      const endpoint = `repos/${repo.github}/issues/${issue.number}/dependencies/blocked_by`;
      await this.operation(
        `dependency:${task.id}:${key}`,
        'link-dependency',
        async () =>
          (await this.paged(`${endpoint}?per_page=100`)).find((x) => x.id === dep.issueDatabaseId),
        () => this.api(endpoint, 'POST', { issue_id: dep.issueDatabaseId }),
      );
    }
    const p = this.store.project(repo.projectId);
    if (p.githubProjectId && !task.projectItemId) {
      // addProjectV2ItemById returns the existing item when content is already attached.
      const data = await this.gql(
        'mutation($p:ID!,$c:ID!){addProjectV2ItemById(input:{projectId:$p,contentId:$c}){item{id}}}',
        { p: p.githubProjectId, c: issue.node_id },
      );
      this.store.updateTask(task.id, { projectItemId: data.addProjectV2ItemById.item.id });
    }
    return issue;
  }
  private issueRevision(task: Task) {
    const repo = this.store.repo(task.repoId);
    return createHash('sha256')
      .update(
        JSON.stringify([
          repo.id,
          repo.github,
          externalValue(task.title),
          this.issueBody(task, false),
        ]),
      )
      .digest('hex');
  }
  /** Read every Issue, including closed ones, before adopting or proving scoped absence. */
  private async findTaskIssue(task: Task): Promise<IssueState | undefined> {
    const repo = this.store.repo(task.repoId);
    const marker = `<!-- phantom-task:${task.id} -->`;
    const title = externalValue(task.title);
    const body = this.issueBody(task, false);
    const operation = this.store.get('operation', `issue:${task.id}`);
    const recovering = operation && ['pending', 'uncertain'].includes(operation.status);
    const candidates = new Map<number, IssueState>();
    const deadline = Date.now() + PULL_SCAN_MS;
    for (let page = 1; page <= PULL_MAX_PAGES; page++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Fault('Issue 核对达到总时限，证据不足', 502);
      const response = await this.gh(
        [
          'api',
          `repos/${repo.github}/issues?state=all&sort=created&direction=asc` +
            `&per_page=${PULL_PAGE_SIZE}&page=${page}`,
        ],
        undefined,
        remaining,
      );
      if (response.truncated) throw new Fault('Issue 核对响应被截断，证据不足', 502);
      let items: unknown;
      try {
        items = JSON.parse(response.stdout);
      } catch {
        throw new Fault('Issue 核对响应无法解析，证据不足', 502);
      }
      if (!Array.isArray(items)) throw new Fault('Issue 核对响应格式异常，证据不足', 502);
      for (const item of items) {
        if (
          !item ||
          !Number.isInteger(item.number) ||
          typeof item.title !== 'string' ||
          (item.body !== null && typeof item.body !== 'string')
        )
          throw new Fault('Issue 核对响应缺少必要字段，证据不足', 502);
        if (item.pull_request) continue;
        if (
          item.body?.includes(marker) ||
          (recovering && (item.title === title || item.body === body))
        ) {
          if (
            !Number.isInteger(item.id) ||
            typeof item.node_id !== 'string' ||
            item.html_url !== `https://github.com/${repo.github}/issues/${item.number}` ||
            !['open', 'closed'].includes(item.state)
          )
            throw new Fault('Issue 候选身份无法确认，证据不足', 409);
          candidates.set(item.number, item);
        }
      }
      if (items.length < PULL_PAGE_SIZE) {
        const matches = [...candidates.values()];
        if (!matches.length) return undefined;
        if (matches.length > 1) {
          const numbers = matches.map((issue) => `#${issue.number}`).join('、');
          throw new Fault(
            `Issue 存在 ${matches.length} 个相关候选（${numbers}），需要内部核对`,
            409,
          );
        }
        const issue = matches[0];
        if (issue.title !== title || issue.body !== body || issue.state !== 'open')
          throw new Fault(`Issue #${issue.number} 内容或状态发生漂移，需要内部核对`, 409);
        return issue;
      }
    }
    throw new Fault(`Issue 核对达到 ${PULL_MAX_PAGES} 页上限，证据不足`, 502);
  }
  /** Explicit host coordination; never creates an Issue or stacks retry authorizations. */
  async authorizeTaskIssueRetry(
    task: Task,
    actor: Reconciliation['actor'],
  ): Promise<IssueReconciliation> {
    const key = `issue:${task.id}`;
    const operation = this.store.get('operation', key);
    if (!operation || operation.kind !== 'create-issue') return { action: 'none' };
    const repo = this.store.repo(task.repoId);
    this.authorize(repo);
    if (this.operations.has(key)) throw new Fault('Issue 创建仍在进行，等待结果后核对', 409);
    if (operation.status === 'done')
      return { action: 'adopt', issue: operation.result as IssueState };
    if (!['pending', 'uncertain'].includes(operation.status)) return { action: 'none' };
    const taskRevision = this.issueRevision(task);
    if (operation.taskRevision && operation.taskRevision !== taskRevision)
      throw new Fault('Issue 创建内容已变化，需要内部核对原始操作', 409);
    const access = await this.api(`repos/${repo.github}`);
    if (
      access?.full_name !== repo.github ||
      !access.permissions?.push ||
      access.has_issues !== true
    )
      throw new Fault('Issue 核对缺少完整仓库访问证据', 403);
    const issue = await this.findTaskIssue(task);
    const live = this.store.get('operation', key);
    if (live?.status === 'done') return { action: 'adopt', issue: live.result as IssueState };
    if (
      !live ||
      !describesOperation(operation, live) ||
      this.operations.has(key) ||
      this.issueRevision(this.store.task(task.id)) !== taskRevision
    )
      throw new Fault('Issue 核对期间任务或操作已变化，需要重新核对', 409);
    if (issue) {
      this.store.event('operation', `Issue 接续原始操作：${JSON.stringify(operation)}`, {
        projectId: task.projectId,
        taskId: task.id,
      });
      this.store.put('operation', key, { ...live, status: 'done', result: issue });
      return { action: 'adopt', issue };
    }
    const existing = live.reconciliation;
    if (
      existing?.taskRevision === taskRevision &&
      describesOperation(existing.observedOperation, live)
    )
      return { action: 'authorize', evidence: existing.evidence };
    const evidence =
      `Issue 核对：${repo.github} 已确认仓库访问，全部状态、全部分页均无` +
      `任务标记、同标题或同正文候选；内容版本 ${taskRevision}`;
    this.reconcileAbsent(key, {
      actor,
      evidence,
      taskRevision,
      observed: {
        status: operation.status,
        error: operation.error,
        attempt: operation.attempt ?? 0,
      },
    });
    this.store.event('operation', `${evidence}；原始操作：${JSON.stringify(operation)}`, {
      projectId: task.projectId,
      taskId: task.id,
    });
    return { action: 'authorize', evidence };
  }
  /** Operations of one kind whose remote outcome is still unknown to this host. */
  unresolved(kind: string): Operation[] {
    return this.store
      .list('operation')
      .filter((x) => x.kind === kind && ['uncertain', 'pending'].includes(x.status));
  }
  /**
   * Record a durable, single-use authorization to retry a creation whose remote object an
   * explicit coordination step proved absent. Only host coordination paths call this; the
   * adapter's own lookups never do, so an unresolved outcome is never blindly repeated.
   *
   * The remote verification runs asynchronously, so the operation may have moved on by the time
   * this is called. The write therefore compare-and-swaps against the revision that was actually
   * verified: a completed result is never overwritten, a changed record is refused, and an
   * already-issued authorization is never replaced or stacked.
   */
  reconcileAbsent(
    key: string,
    input: {
      actor: Reconciliation['actor'];
      evidence: string;
      taskRevision: string;
      observed: OperationAttempt;
    },
  ) {
    const old = this.store.get('operation', key);
    if (!old) throw new Fault('需要核对的外部操作不存在', 404);
    if (old.status === 'done') throw new Fault('外部操作已有结果，不需要重新创建', 409);
    if (old.status !== 'uncertain' && old.status !== 'pending')
      throw new Fault('外部操作已被明确拒绝，可直接重试', 409);
    if (!describesOperation(input.observed, old))
      throw new Fault('核对期间外部操作状态已变化，需要重新核对', 409);
    // A second authorization for the same task revision is refused, so concurrent reconciliations
    // cannot stack. One bound to a revision that no longer applies is superseded instead - only
    // from this call, which has just re-read the remote, so no stale conclusion is ever reused.
    if (old.reconciliation && old.reconciliation.taskRevision === input.taskRevision)
      throw new Fault('外部操作已有核对授权，未消费前不能重复授权', 409);
    const reconciliation: Reconciliation = {
      id: id(),
      verdict: 'absent',
      actor: input.actor,
      observedOperation: {
        status: old.status,
        ...(old.error ? { error: old.error } : {}),
        attempt: old.attempt ?? 0,
      },
      taskRevision: input.taskRevision,
      evidence: redact(input.evidence).slice(0, 500),
      at: now(),
    };
    this.store.put('operation', key, { ...old, reconciliation });
    return this.store.get('operation', key)!;
  }
  /** The task revision a create-pr verification is about: repository, branch, head and base. */
  private taskRevision(task: Task) {
    return `${task.repoId}:${task.branch}@${task.head ?? '-'}#${task.base ?? '-'}`;
  }
  private assertTaskBranch(task: Task) {
    try {
      const expected = expectedTaskBranch(task);
      if (!task.branch || task.branch !== expected) throw new Error(`应为 ${expected}`);
    } catch (error) {
      throw new Fault(`任务分支与命名契约不匹配：${String(error)}`, 409);
    }
  }
  private reviewFault(reason: string) {
    return new Fault(`远端 Task PR 需要人工核对：${reason}`, 409);
  }
  /**
   * Classify every PR that could be this task's publication.
   *
   * Two independent listings are required, because each covers a case the other misses: the
   * branch listing also returns a PR on this branch whose marker was stripped from the body, and
   * the repository-wide marker sweep also returns a PR whose head branch has since moved. They do
   * not cover the intersection - a PR whose marker was stripped *and* whose head branch was
   * renamed appears in neither - so an empty result means "no related candidate is visible to
   * these two listings", not "no related PR exists".
   *
   * Both listings are read to their end before anything is concluded: a single match cannot be
   * adopted on its own, because a later page may hold a second related candidate. Any failure,
   * truncation or bound leaves the scan incomplete, which raises rather than reading as absence.
   *
   * A PR is adoptable only when its marker, head repository, head branch, the task's pinned head
   * revision, base repository and base branch all agree with this task and it is open or already
   * merged. Anything else is a related candidate that needs a human decision: it is never treated
   * as absent (which would authorize a duplicate) and its body is never rewritten.
   */
  private async pullCandidates(task: Task): Promise<PullCandidates> {
    const repo = this.store.repo(task.repoId);
    const owner = repo.github.split('/')[0];
    const marker = `<!-- phantom-task:${task.id} -->`;
    // One budget covers the whole coordination read: one deadline and one page allowance shared
    // by both listings. The sweep keeps only marker-bearing PRs, so unrelated bodies are never
    // accumulated.
    const deadline = Date.now() + PULL_SCAN_MS;
    const budget: ScanBudget = { pages: 0 };
    const [onBranch, sweep] = await Promise.all([
      this.scanPulls(
        `repos/${repo.github}/pulls?state=all&head=${encodeURIComponent(`${owner}:${task.branch}`)}`,
        () => true,
        deadline,
        budget,
      ),
      this.scanPulls(
        `repos/${repo.github}/pulls?state=all`,
        (pr) => pr.body?.includes(marker) ?? false,
        deadline,
        budget,
      ),
    ]);
    // Prefer the listing that actually failed, so its original error is rethrown rather than
    // being replaced by the reason its sibling halted with.
    const unread =
      [onBranch, sweep].find((scan) => scan.failure) ??
      (onBranch.incomplete ? onBranch : sweep.incomplete ? sweep : undefined);
    if (unread) {
      // The listings were not read to their end, so they cannot speak to absence. The operation
      // is left exactly as it stands: nothing is authorized and no creation is attempted. The
      // reason and the pages requested are kept as durable evidence either way.
      this.store.event(
        'operation',
        `远端 Task PR 核对未能完成读取（任务分支 ${onBranch.pages} 页、任务标记 ${sweep.pages} 页，合计 ${budget.pages} 页）：${unread.incomplete}`,
      );
      if (unread.failure) throw unread.failure;
      throw new Fault(`远端 Task PR 查询未完成，需要核对后恢复：${unread.incomplete}`, 502);
    }
    const related = new Map<number, PullState>();
    for (const pr of onBranch.kept) related.set(pr.number, pr);
    for (const pr of sweep.kept) related.set(pr.number, pr);
    const prs = [...related.values()];
    if (!prs.length) return { related: [] };
    const adoptable = prs.filter(
      (pr) =>
        pr.body?.includes(marker) &&
        pr.head?.repo?.full_name === repo.github &&
        pr.head?.ref === task.branch &&
        // The delivery must be the pinned revision itself, not just the branch it was pushed to:
        // a PR left from an earlier revision is not this task's verified delivery.
        pr.head?.sha === task.head &&
        pr.base?.repo?.full_name === repo.github &&
        pr.base?.ref === repo.defaultBranch &&
        (pr.state === 'open' || isMerged(pr)),
    );
    if (adoptable.length === 1 && prs.length === 1)
      return { related: prs, adoptable: adoptable[0] };
    return {
      related: prs,
      review: this.reviewReason(prs, repo.github, task, marker, repo.defaultBranch),
    };
  }
  private reviewReason(
    prs: PullState[],
    slug: string,
    task: Task,
    marker: string,
    defaultBranch: string,
  ) {
    if (prs.length > 1)
      return `存在 ${prs.length} 个与本任务相关的 PR（${prs.map((x) => `#${x.number}`).join('、')}），无法自动确定接管目标`;
    const pr = prs[0];
    if (pr.head?.repo?.full_name !== slug)
      return `PR #${pr.number} 的源仓库为 ${pr.head?.repo?.full_name ?? '未知'}，不是 ${slug}`;
    if (pr.head?.ref !== task.branch)
      return `PR #${pr.number} 的源分支为 ${pr.head?.ref ?? '未知'}，与任务分支 ${task.branch} 不一致`;
    if (!pr.body?.includes(marker))
      return `PR #${pr.number} 位于任务分支但缺少任务标记，正文可能已被人工修改；既不能确认为本任务的发布，也不会被覆盖`;
    if (pr.base?.repo?.full_name !== slug)
      return `PR #${pr.number} 的目标仓库为 ${pr.base?.repo?.full_name ?? '未知'}，不是 ${slug}`;
    if (pr.base?.ref !== defaultBranch)
      return `PR #${pr.number} 的目标分支为 ${pr.base?.ref ?? '未知'}，与默认分支 ${defaultBranch} 不一致`;
    // Checked after the body and target reasons, because it is the least human-actionable: a PR
    // whose body or target was changed needs a person's decision, while a stale revision usually
    // just needs the task to be reconciled again.
    if (pr.head?.sha !== task.head)
      return `PR #${pr.number} 的 revision 为 ${pr.head?.sha ?? '未知'}，与任务当前固定 revision ${task.head ?? '未知'} 不一致`;
    if (pr.state === 'closed' && !isMerged(pr)) return `PR #${pr.number} 已关闭但未合并`;
    return `PR #${pr.number} 无法自动核对（state=${pr.state}, merged=${isMerged(pr)}）`;
  }
  /**
   * The PR this task may adopt with no write, or undefined when the two reads above found no
   * related candidate. A related candidate that cannot be adopted raises a blocker: it must never
   * be read as "absent", which would let an authorized retry create a duplicate.
   */
  async findTaskPR(task: Task): Promise<PullState | undefined> {
    this.assertTaskBranch(task);
    const candidates = await this.pullCandidates(task);
    if (candidates.review) throw this.reviewFault(candidates.review);
    return candidates.adoptable;
  }
  unresolvedTaskPR(task: Task): Operation | undefined {
    return this.unresolved('create-pr').find((x) => x.id === `pr:${task.id}`);
  }
  /**
   * Explicit host coordination for an unresolved create-pr. The host re-reads the remote task
   * branch across all PR states and all pages and authorizes exactly one controlled retry only
   * when that read finds no related candidate. An unreadable, failing, ambiguous or incomplete
   * read authorizes nothing; a PR that does exist is reported for adoption instead, and the
   * normal lookup then adopts it.
   *
   * Repeating the coordination for the revision already verified re-affirms the one outstanding
   * authorization rather than stacking a second one. A revision that has since moved supersedes
   * it, because this call has just re-read the remote for the new revision; without that, a task
   * whose head moved after a verification could never be recovered again.
   *
   * The remote read is asynchronous, so the operation record is re-read afterwards: the answer
   * describes the record as it stands now, never a snapshot the read may have outlived.
   */
  async authorizeTaskPRRetry(
    task: Task,
    actor: Reconciliation['actor'],
  ): Promise<PublishReconciliation> {
    const operation = this.unresolvedTaskPR(task);
    if (!operation) return { action: 'none' };
    const observed = {
      status: operation.status,
      ...(operation.error ? { error: operation.error } : {}),
      attempt: operation.attempt ?? 0,
    };
    const taskRevision = this.taskRevision(task);
    const candidates = await this.pullCandidates(task);
    if (candidates.review) throw this.reviewFault(candidates.review);
    if (candidates.adoptable) return { action: 'adopt', pr: candidates.adoptable };
    // Re-read the operation: the remote read above is asynchronous, and a competing resume or a
    // publication may have consumed, completed or replaced this authorization while it ran. Only
    // the record as it stands now may be re-affirmed or superseded.
    const live = this.store.get('operation', operation.id);
    if (!live || (live.status !== 'uncertain' && live.status !== 'pending'))
      return { action: 'none' };
    const existing = live.reconciliation;
    if (existing?.verdict === 'absent' && existing.taskRevision === taskRevision)
      return { action: 'authorize', evidence: existing.evidence };
    const repo = this.store.repo(task.repoId);
    const evidence = `恢复核对：${repo.github} 全部状态、全部分页的 PR 查询（head=${task.branch} 与任务标记两路）均无相关候选；任务版本 ${taskRevision}；上次记录 ${operation.error ?? '无'}`;
    this.reconcileAbsent(operation.id, { actor, evidence, taskRevision, observed });
    return { action: 'authorize', evidence };
  }
  async publishPR(task: Task): Promise<PullState> {
    this.store.assertTaskExecutable(task.id);
    if (task.maintenanceOrigin)
      this.store.assertMaintenanceAuthority(task.maintenanceOrigin, 'external_write', {
        taskId: task.id,
      });
    const repo = this.store.repo(task.repoId);
    this.authorize(repo);
    this.assertTaskBranch(task);
    const result = await this.operation(
      `pr:${task.id}`,
      'create-pr',
      () => this.findTaskPR(task),
      () => {
        this.store.assertTaskExecutable(task.id);
        const live = this.store.task(task.id);
        if (live.maintenanceOrigin)
          this.store.assertMaintenanceAuthority(live.maintenanceOrigin, 'external_write', {
            taskId: live.id,
          });
        return this.api(`repos/${repo.github}/pulls`, 'POST', {
          title: pullRequestTitle(task),
          head: task.branch,
          base: repo.defaultBranch,
          body: pullRequestBody(task),
        });
      },
      this.taskRevision(task),
    );
    this.store.updateTask(task.id, {
      pr: result.number,
      prUrl: result.html_url,
      prState: pullDisplayState(result),
    });
    if (issueFree(task)) await this.syncPullRequirements(this.store.task(task.id));
    return result;
  }
  private async syncPullRequirements(task: Task) {
    const repo = this.store.repo(task.repoId);
    const desired = pullRequestRequirements(task);
    const begin = `<!-- phantom-requirements:${task.id} -->`;
    const end = `<!-- /phantom-requirements:${task.id} -->`;
    const digest = createHash('sha256').update(desired).digest('hex');
    const key = `pr-requirements:${task.id}:${task.pr}:v${task.requirementsVersion ?? 0}:${digest}`;
    const read = async () => {
      const pr = await this.pull(task);
      this.store.assertTaskExecutable(task.id);
      const live = this.store.task(task.id);
      if (live.maintenanceOrigin)
        this.store.assertMaintenanceAuthority(live.maintenanceOrigin, 'external_write', {
          taskId: live.id,
        });
      if (
        pr.number !== task.pr ||
        pr.head.sha !== task.head ||
        pr.head.ref !== task.branch ||
        pr.head.repo?.full_name !== repo.github ||
        pr.base.ref !== repo.defaultBranch ||
        pr.base.repo?.full_name !== repo.github ||
        pr.state !== 'open' ||
        isMerged(pr) ||
        !pr.body.includes(`<!-- phantom-task:${task.id} -->`) ||
        pullRequestRequirements(this.store.task(task.id)) !== desired
      )
        throw new Fault('PR 需求同步的关联或任务内容已变化，需要重新核对', 409);
      const start = pr.body.indexOf(begin);
      const stop = pr.body.indexOf(end, start + begin.length);
      if (start < 0 || stop < 0 || pr.body.indexOf(begin, start + begin.length) >= 0)
        throw new Fault('PR 缺少唯一的宿主需求区段，需要核对正文', 409);
      return { pr, body: pr.body.slice(0, start) + desired + pr.body.slice(stop + end.length) };
    };
    const initial = await read();
    const operation = this.store.get('operation', key);
    if (initial.pr.body === initial.body && (!operation || operation.status === 'done')) return;
    if (operation?.status === 'done')
      throw new Fault('PR 已同步的需求区段发生变化，需要核对正文', 409);
    await this.operation(
      key,
      'sync-pr-requirements',
      async () => {
        const observed = await read();
        return observed.pr.body === observed.body ? observed.pr : undefined;
      },
      async () => {
        const observed = await read();
        this.authorize(this.store.repo(task.repoId));
        const result: PullState = await this.api(`repos/${repo.github}/pulls/${task.pr}`, 'PATCH', {
          body: observed.body,
        });
        if (result.number !== task.pr || result.body !== observed.body)
          throw new Fault('GitHub 尚未确认 PR 需求正文更新', 409);
        return result;
      },
    );
  }
  async reviseIssue(task: Task) {
    if (this.skipIssue(task)) return;
    if (hasImportedIssue(task)) {
      this.store.assertTaskExecutable(task.id);
      return this.readImportedIssue(task);
    }
    this.store.assertTaskExecutable(task.id);
    if (task.maintenanceOrigin)
      this.store.assertMaintenanceAuthority(task.maintenanceOrigin, 'external_write', {
        taskId: task.id,
      });
    const repo = this.store.repo(task.repoId);
    this.authorize(repo);
    const endpoint = `repos/${repo.github}/issues/${task.issue}`;
    const body = this.issueBody(task, false);
    const result = await this.operation(
      `revise-issue:${task.id}:${task.sourceMessageId}`,
      'revise-issue',
      async () => {
        const issue = await this.api(endpoint);
        return issue.body === body ? issue : undefined;
      },
      () => {
        this.store.assertTaskExecutable(task.id);
        const live = this.store.task(task.id);
        if (live.maintenanceOrigin)
          this.store.assertMaintenanceAuthority(live.maintenanceOrigin, 'external_write', {
            taskId: live.id,
          });
        return this.api(endpoint, 'PATCH', { body });
      },
    );
    this.store.updateTask(task.id, {
      issueBody: result.body,
      issueState: issueDisplayState(result),
    });
    return result;
  }
  private issueBody(task: Task, completed: boolean) {
    const deps = task.dependencies.map((key) => {
      const dependency = this.store.task(key);
      return `- ${dependency.issueUrl ?? dependency.title}`;
    });
    const ciProvenance = maintenanceCiProvenance(task);
    return externalValue(
      `<!-- phantom-task:${task.id} -->\n## What to build\n${task.spec}\n\n## Acceptance criteria\n${task.acceptance.map((x) => `- [${completed ? 'x' : ' '}] ${x}`).join('\n')}${ciProvenance ? `\n\n${ciProvenance}` : ''}\n\n## Blocked by\n${deps.join('\n') || 'None (can start immediately)'}\n`,
    ) as string;
  }
  private async readImportedIssue(task: Task) {
    const authority = this.store.sourceAuthority(task.sourceMessageId, task.projectId, task.repoId);
    let expected: { nodeId: string; number: number; url: string } | undefined;
    if (task.issueOrigin) {
      const input = this.store.get('sourceInput', task.issueOrigin.inputId);
      if (!input) throw new Fault('原 Issue 来源不存在', 409);
      expected = { nodeId: input.nativeId, number: input.number, url: input.url };
    } else if (task.maintenanceOrigin?.kind === 'issue' && task.maintenanceOrigin.issue) {
      if (authority.maintenance?.auth.observationId !== task.maintenanceOrigin.observationId)
        throw new Fault('维护任务授权绑定不一致', 409);
      expected = task.maintenanceOrigin.issue;
    }
    if (!expected) throw new Fault('原 Issue 来源不存在', 409);
    const issue = importedIssueSchema.parse(
      await this.api<unknown>(`repos/${this.store.repo(task.repoId).github}/issues/${task.issue}`),
    );
    if (
      issue.id !== task.issueDatabaseId ||
      issue.node_id !== expected.nodeId ||
      issue.number !== expected.number ||
      issue.html_url !== expected.url
    )
      throw new Fault('原 Issue 身份已变化', 409);
    return issue;
  }
  async completeIssue(task: Task) {
    if (this.skipIssue(task)) return;
    if (hasImportedIssue(task)) {
      const authority = this.store.sourceAuthority(
        task.sourceMessageId,
        task.projectId,
        task.repoId,
      );
      const accepted = task.issueOrigin
        ? authority.external?.assessment.disposition.status === 'accepted'
        : authority.maintenance?.observation.execution === 'accepted';
      if (task.stage !== 'done' || !task.completion || task.control !== 'active' || !accepted)
        throw new Fault('原请求尚未完整完成，不能关闭 Issue', 409);
      const check = () => {
        const current = this.store.task(task.id);
        const currentAuthority = this.store.sourceAuthority(
          current.sourceMessageId,
          current.projectId,
          current.repoId,
        );
        const currentAccepted = current.issueOrigin
          ? currentAuthority.external?.assessment.disposition.status === 'accepted'
          : currentAuthority.maintenance?.observation.execution === 'accepted';
        if (
          this.store.project(task.projectId).admissionPaused ||
          current.control !== 'active' ||
          current.stage !== 'done' ||
          !currentAccepted
        )
          throw new Fault('团队或任务已暂停', 409);
        if (current.maintenanceOrigin)
          this.store.assertMaintenanceAuthority(current.maintenanceOrigin, 'external_write', {
            taskId: current.id,
          });
        this.authorize(this.store.repo(task.repoId));
      };
      check();
      const observed = await this.readImportedIssue(task);
      if (
        this.store.get('operation', `complete-imported-issue:${task.id}`)?.status === 'done' &&
        (observed.state !== 'closed' || observed.state_reason !== 'completed')
      )
        throw new Fault('原 Issue 完成后状态已变化，保留外部决定', 409);
      const result = await this.operation(
        `complete-imported-issue:${task.id}`,
        'complete-imported-issue',
        async () => {
          const issue = await this.readImportedIssue(task);
          if (issue.state === 'closed' && issue.state_reason !== 'completed')
            throw new Fault('原 Issue 未按完成关闭，不能覆盖外部决定', 409);
          return issue.state === 'closed' ? issue : undefined;
        },
        async () => {
          await this.readImportedIssue(task);
          check();
          const issue = importedIssueSchema.parse(
            await this.api<unknown>(
              `repos/${this.store.repo(task.repoId).github}/issues/${task.issue}`,
              'PATCH',
              { state: 'closed', state_reason: 'completed' },
            ),
          );
          if (
            issue.id !== task.issueDatabaseId ||
            issue.node_id !== task.issueNodeId ||
            issue.number !== task.issue ||
            issue.html_url !== task.issueUrl
          )
            throw new Fault('原 Issue 完成响应身份不一致', 409);
          if (issue.state !== 'closed' || issue.state_reason !== 'completed')
            throw new Fault('GitHub 尚未确认原 Issue 完成', 409);
          return issue;
        },
      );
      this.store.updateTask(task.id, { issueState: 'completed' });
      return result;
    }
    const repo = this.store.repo(task.repoId);
    this.authorize(repo);
    if (task.maintenanceOrigin)
      this.store.assertMaintenanceAuthority(task.maintenanceOrigin, 'external_write', {
        taskId: task.id,
      });
    if (!task.issue || !task.issueBody?.startsWith(`<!-- phantom-task:${task.id} -->`))
      throw new Fault('Issue 缺少 Phantom 正文归属记录，需要 PM 核对', 409);
    const endpoint = `repos/${repo.github}/issues/${task.issue}`;
    const body = this.issueBody(task, true);
    const key = `complete-issue:${task.id}:${task.head}:${task.base}`;
    const current = await this.api(endpoint);
    if (current.body !== body && current.body !== task.issueBody) throw new IssueBodyConflict();
    if (
      this.store.get('operation', key)?.status === 'done' &&
      (current.body !== body || current.state !== 'closed')
    )
      throw new IssueBodyConflict();
    const result = await this.operation(
      key,
      'complete-issue',
      async () => {
        const issue = await this.api(endpoint);
        if (issue.body !== body && issue.body !== task.issueBody) throw new IssueBodyConflict();
        return issue.body === body && issue.state === 'closed' ? issue : undefined;
      },
      async () => {
        const live = this.store.task(task.id);
        if (live.maintenanceOrigin)
          this.store.assertMaintenanceAuthority(live.maintenanceOrigin, 'external_write', {
            taskId: live.id,
          });
        const issue = await this.api(endpoint, 'PATCH', {
          body,
          state: 'closed',
          state_reason: 'completed',
        });
        if (issue.body !== body || issue.state !== 'closed')
          throw new Fault('GitHub 尚未确认 Issue 已勾选并关闭', 409);
        return issue;
      },
    );
    this.store.updateTask(task.id, {
      issueBody: result.body,
      issueState: issueDisplayState(result),
    });
    return result;
  }
  async issue(task: Task) {
    const issue = await this.api(
      `repos/${this.store.repo(task.repoId).github}/issues/${task.issue}`,
    );
    const issueState = issueDisplayState(issue);
    const current = this.store.task(task.id);
    if (
      current.issueState !== issueState &&
      !(issueState === undefined && current.issueState === 'completed')
    )
      this.store.updateTask(task.id, { issueState });
    return issue;
  }
  async pull(task: Task): Promise<PullState> {
    const repo = this.store.repo(task.repoId);
    try {
      const pr: PullState = await this.api(`repos/${repo.github}/pulls/${task.pr}`);
      const prState = pullDisplayState(pr);
      const current = this.store.task(task.id);
      const currentRepo = this.store.repo(current.repoId);
      if (
        current.repoId !== task.repoId ||
        current.pr !== task.pr ||
        currentRepo.github !== repo.github ||
        currentRepo.defaultBranch !== repo.defaultBranch ||
        currentRepo.authorized !== repo.authorized ||
        (isMerged(pr) &&
          (pr.number !== task.pr ||
            (pr.base.repo?.full_name && pr.base.repo.full_name !== repo.github) ||
            (pr.base.ref && pr.base.ref !== repo.defaultBranch)))
      )
        throw new Fault('远端 PR 身份或目标仓库发生变化，保留原记录等待团队核对', 409);
      const sha = z.string().regex(/^[a-f0-9]{40}$/i);
      const merged = isMerged(pr)
        ? z
            .object({
              head: z.object({ sha }),
              base: z.object({
                sha,
                ref: z.literal(repo.defaultBranch),
                repo: z.object({ full_name: z.literal(repo.github) }),
              }),
              merge_commit_sha: sha,
              merged_at: z.iso.datetime({ offset: true }),
            })
            .safeParse(pr)
        : undefined;
      const remoteMerge = merged?.success
        ? {
            repoId: repo.id,
            repository: repo.github,
            pr: pr.number,
            head: merged.data.head.sha,
            base: merged.data.base.sha,
            baseRef: merged.data.base.ref,
            mergeCommit: merged.data.merge_commit_sha,
            mergedAt: merged.data.merged_at,
            checkedAt: now(),
          }
        : undefined;
      const deliveryRevision =
        isMerged(pr) &&
        pr.number === task.pr &&
        pr.head.sha === task.head &&
        typeof pr.merge_commit_sha === 'string' &&
        /^[a-f0-9]{40}$/i.test(pr.merge_commit_sha)
          ? { head: pr.head.sha, commit: pr.merge_commit_sha }
          : undefined;
      if (
        current.prState !== prState ||
        current.prReadFailure ||
        remoteMerge ||
        (merged && !merged.success) ||
        (deliveryRevision && current.deliveryRevision?.commit !== deliveryRevision.commit)
      )
        this.store.updateTask(task.id, {
          prState: current.prState === 'merged' ? 'merged' : prState,
          prReadFailure:
            merged && !merged.success
              ? { status: 'unknown', checkedAt: now(), reason: '远端合并记录缺少完整固定版本证据' }
              : undefined,
          ...(remoteMerge ? { remoteMerge } : {}),
          ...(deliveryRevision ? { deliveryRevision } : {}),
        });
      return pr;
    } catch (error) {
      const current = this.store.task(task.id);
      const currentRepo = this.store.repo(current.repoId);
      if (
        current.repoId === task.repoId &&
        current.pr === task.pr &&
        currentRepo.github === repo.github
      )
        this.store.updateTask(task.id, {
          prReadFailure: { status: 'unknown', checkedAt: now(), reason: redact(String(error)) },
        });
      throw error;
    }
  }
  /** Query-only GraphQL: exhaust both relationship connections before using the last closure. */
  private async completionRelations(task: Task, pr?: number) {
    const repo = this.store.repo(task.repoId);
    const [owner, name] = repo.github.split('/');
    const pageInfo = z.object({
      hasNextPage: z.boolean(),
      endCursor: z.string().nullable().optional(),
    });
    const reference = z.object({
      number: z.number().int(),
      repository: z.object({ nameWithOwner: z.string() }),
    });
    const event = z.object({
      __typename: z.string(),
      createdAt: z.string().optional(),
      closer: reference
        .extend({ __typename: z.literal('PullRequest') })
        .nullable()
        .optional(),
    });
    const schema = z.object({
      repository: z.object({
        pullRequest: z
          .object({
            number: z.number().int(),
            closingIssuesReferences: z.object({
              nodes: z.array(reference),
              pageInfo,
            }),
          })
          .optional(),
        issue: z.object({
          number: z.literal(task.issue!),
          state: z.literal('CLOSED'),
          stateReason: z.literal('COMPLETED'),
          timelineItems: z.object({ nodes: z.array(event), pageInfo }),
        }),
      }),
    });
    let prCursor: string | undefined;
    let issueCursor: string | undefined;
    const references: z.infer<typeof reference>[] = [];
    const events: z.infer<typeof event>[] = [];
    const deadline = Date.now() + PULL_SCAN_MS;
    for (let page = 0; page < 100; page++) {
      if (Date.now() >= deadline) throw new Fault('远端交付关系核对达到总时限', 502);
      const data = schema.parse(
        await this.gql(
          `
        query ExternalDelivery($owner:String!, $name:String!, $pr:Int!, $issue:Int!,
          $prCursor:String, $issueCursor:String, $withPR:Boolean!) {
          repository(owner:$owner,name:$name) {
            pullRequest(number:$pr) @include(if:$withPR) { number
              closingIssuesReferences(first:100,after:$prCursor) {
              nodes { number repository { nameWithOwner } } pageInfo { hasNextPage endCursor }
            } }
            issue(number:$issue) { number state stateReason
              timelineItems(first:100,after:$issueCursor,itemTypes:[CLOSED_EVENT,REOPENED_EVENT]) {
                nodes { __typename ... on ClosedEvent { createdAt closer { __typename
                  ... on PullRequest { number repository { nameWithOwner } }
                } } ... on ReopenedEvent { createdAt } }
                pageInfo { hasNextPage endCursor }
              }
            }
          }
        }`,
          {
            owner,
            name,
            pr: pr ?? 0,
            withPR: pr !== undefined,
            issue: task.issue,
            prCursor,
            issueCursor,
          },
        ),
      );
      if (pr !== undefined && data.repository.pullRequest?.number !== pr)
        throw new Fault('远端交付 PR 身份发生变化', 409);
      const pulls = data.repository.pullRequest?.closingIssuesReferences ?? {
        nodes: [],
        pageInfo: { hasNextPage: false, endCursor: null },
      };
      const timeline = data.repository.issue.timelineItems;
      references.push(...pulls.nodes);
      events.push(...timeline.nodes);
      if (!pulls.pageInfo.hasNextPage && !timeline.pageInfo.hasNextPage)
        return { references, events };
      for (const [info, previous] of [
        [pulls.pageInfo, prCursor],
        [timeline.pageInfo, issueCursor],
      ] as const)
        if (info.hasNextPage && (!info.endCursor || info.endCursor === previous))
          throw new Fault('远端交付关系分页未完整读取', 502);
      // Finished connections repeat their last page while the other connection drains.
      if (pulls.pageInfo.hasNextPage) prCursor = pulls.pageInfo.endCursor!;
      if (timeline.pageInfo.hasNextPage) issueCursor = timeline.pageInfo.endCursor!;
    }
    throw new Fault('远端交付关系超过核对分页上限', 502);
  }
  async externalCompletionEvidence(task: Task, issue: unknown) {
    const repo = this.store.repo(task.repoId);
    let primary = task.pr ? this.store.task(task.id).remoteMerge : undefined;
    if (this.skipIssue(task)) {
      if (
        !repo.authorized ||
        !task.pr ||
        !primary ||
        task.prReadFailure ||
        primary.pr !== task.pr ||
        primary.repoId !== repo.id ||
        primary.repository !== repo.github ||
        primary.baseRef !== repo.defaultBranch
      )
        throw new Fault('远端交付缺少完整关联 PR 合并证据', 409);
      return { primary, closing: primary, checkedAt: now() };
    }
    const closed = z
      .object({
        state: z.literal('closed'),
        state_reason: z.literal('completed'),
        closed_at: z.iso.datetime({ offset: true }),
      })
      .safeParse(issue);
    if (!repo.authorized || !task.issue || (task.pr && !primary) || !closed.success)
      throw new Fault('远端交付缺少完整 PR 合并或 Issue 完成证据', 409);
    const related = await this.completionRelations(task, task.pr);
    const referencesIssue = (refs: typeof related.references) =>
      refs.some((ref) => ref.number === task.issue && ref.repository.nameWithOwner === repo.github);
    if (task.pr && !referencesIssue(related.references))
      throw new Fault('Task PR 与 Issue 的完成关系尚未核实', 409);
    const last = related.events
      .filter((event) => event.__typename === 'ClosedEvent' || event.__typename === 'ReopenedEvent')
      .at(-1);
    if (
      last?.__typename !== 'ClosedEvent' ||
      !last.closer ||
      last.closer.repository.nameWithOwner !== repo.github ||
      !last.createdAt
    )
      throw new Fault('Issue 的实际关闭 PR 尚未核实', 409);
    let closing = primary;
    if (!primary || last.closer.number !== task.pr) {
      const raw: PullState = await this.api(`repos/${repo.github}/pulls/${last.closer.number}`);
      const sha = z.string().regex(/^[a-f0-9]{40}$/i);
      const other = z
        .object({
          number: z.literal(last.closer.number),
          merged: z.literal(true),
          head: z.object({ sha }),
          base: z.object({
            sha,
            ref: z.literal(repo.defaultBranch),
            repo: z.object({ full_name: z.literal(repo.github) }),
          }),
          merge_commit_sha: sha,
          merged_at: z.iso.datetime({ offset: true }),
        })
        .parse(raw);
      const relations = await this.completionRelations(task, other.number);
      if (!referencesIssue(relations.references))
        throw new Fault('关闭 PR 与 Issue 的完成关系尚未核实', 409);
      closing = {
        repoId: repo.id,
        repository: repo.github,
        pr: other.number,
        head: other.head.sha,
        base: other.base.sha,
        baseRef: other.base.ref,
        mergeCommit: other.merge_commit_sha,
        mergedAt: other.merged_at,
        checkedAt: now(),
      } satisfies RemoteMergeObservation;
      const latest = relations.events
        .filter(
          (event) => event.__typename === 'ClosedEvent' || event.__typename === 'ReopenedEvent',
        )
        .at(-1);
      if (
        latest?.__typename !== 'ClosedEvent' ||
        latest.closer?.number !== closing.pr ||
        latest.closer.repository.nameWithOwner !== last.closer.repository.nameWithOwner ||
        latest.createdAt !== last.createdAt
      )
        throw new Fault('核对期间 Issue 关闭关系发生变化', 409);
    }
    if (!task.pr && closing) {
      const current = this.store.task(task.id);
      const currentRepo = this.store.repo(current.repoId);
      if (
        current.pr ||
        current.issue !== task.issue ||
        current.repoId !== task.repoId ||
        currentRepo.github !== repo.github ||
        !currentRepo.authorized
      )
        throw new Fault('核对期间 Issue 或仓库绑定发生变化', 409);
      primary = closing;
      this.store.updateTask(task.id, { remoteMerge: primary, prReadFailure: undefined });
    }
    if (!primary || !closing) throw new Fault('缺少可追溯的远端合并版本', 409);
    return {
      primary,
      closing,
      issue: task.issue,
      closedAt: closed.data.closed_at,
      checkedAt: now(),
      relationship: {
        primaryReferencesIssue: true as const,
        closingReferencesIssue: true as const,
        closureEventAt: z.iso.datetime({ offset: true }).parse(last.createdAt),
      },
    };
  }
  private skipIssue(task: Task) {
    if (!issueFree(task)) return false;
    // A retained publication attempt must be reconciled even if a policy record was changed.
    if (this.store.get('operation', `issue:${task.id}`))
      throw new Fault('已有 Issue 登记操作需要核对，保留原登记流程', 409);
    return true;
  }
  async reviewComment(task: Task, review: ReviewResult) {
    this.store.assertTaskExecutable(task.id);
    if (task.maintenanceOrigin)
      this.store.assertMaintenanceAuthority(task.maintenanceOrigin, 'external_write', {
        taskId: task.id,
      });
    const repo = this.store.repo(task.repoId);
    this.authorize(repo);
    const marker = `<!-- phantom-review:${task.id}:${review.head}:${review.base}:${review.axis} -->`;
    return this.operation(
      `review:${task.id}:${review.head}:${review.base}:${review.axis}`,
      'review-comment',
      async () =>
        (await this.paged(`repos/${repo.github}/issues/${task.pr}/comments?per_page=100`)).find(
          (x) => x.body?.includes(marker),
        ),
      () => {
        this.store.assertTaskExecutable(task.id);
        const live = this.store.task(task.id);
        if (live.maintenanceOrigin)
          this.store.assertMaintenanceAuthority(live.maintenanceOrigin, 'external_write', {
            taskId: live.id,
          });
        return this.api(`repos/${repo.github}/issues/${task.pr}/comments`, 'POST', {
          body: `${marker}\n## ${{ standards: 'Standards', spec: 'Spec', primary: 'Comprehensive Review', secondary: 'Independent Risk Review' }[review.axis]}\n${review.approved ? 'Pass' : 'Changes requested'}\n\n${review.summary}\n${review.findings.map((x) => `- ${x}`).join('\n')}\n\nReviewed head: ${review.head}; base: ${review.base}. AI review evidence; not a GitHub approval.`,
        });
      },
    );
  }
  private async checkPages(endpoint: string, field: 'check_runs' | 'statuses'): Promise<unknown[]> {
    const entries: unknown[] = [];
    for (let page = 1; ; page++) {
      const response = z
        .object({
          total_count: z.number().int().nonnegative(),
        })
        .catchall(z.unknown())
        .parse(await this.api(`${endpoint}?per_page=100&page=${page}`));
      const items = z.array(z.unknown()).parse(response[field]);
      entries.push(...items);
      if (entries.length >= response.total_count) return entries;
      if (items.length < 100) throw new Fault('GitHub 检查列表未完整读取', 502);
    }
  }
  async checks(task: Task): Promise<{ ready: boolean; reason?: string }> {
    const repo = this.store.repo(task.repoId);
    const [checks, status] = await Promise.all([
      this.checkPages(`repos/${repo.github}/commits/${task.head}/check-runs`, 'check_runs'),
      this.checkPages(`repos/${repo.github}/commits/${task.head}/status`, 'statuses'),
    ]);
    const entries = [
      ...z
        .array(
          z.object({ name: z.string(), status: z.string(), conclusion: z.string().nullable() }),
        )
        .parse(checks)
        .map((x) => ({
          name: x.name,
          ok:
            x.status === 'completed' &&
            x.conclusion !== null &&
            ['success', 'neutral', 'skipped'].includes(x.conclusion),
        })),
      ...z
        .array(z.object({ context: z.string(), state: z.string() }))
        .parse(status)
        .map((x) => ({ name: x.context, ok: x.state === 'success' })),
    ];
    for (const name of repo.requiredChecks)
      if (!entries.some((x) => x.name === name && x.ok))
        return { ready: false, reason: `等待检查：${name}` };
    if (entries.some((x) => !x.ok)) return { ready: false, reason: 'GitHub 检查尚未全部通过' };
    return { ready: true };
  }
  async merge(task: Task) {
    const repo = this.store.repo(task.repoId);
    this.authorize(repo);
    if (task.maintenanceOrigin)
      this.store.assertMaintenanceAuthority(task.maintenanceOrigin, 'external_write', {
        taskId: task.id,
      });
    const pr = await this.pull(task);
    if (pr.merged) return pr;
    if (pr.head.sha !== task.head || pr.base.sha !== task.base)
      throw new Fault('PR 版本发生变化，需要重新评审', 409);
    if (pr.mergeable !== true || pr.mergeable_state === 'blocked')
      throw new Fault('PR 有冲突、保护规则限制或状态尚未就绪', 409);
    const checks = await this.checks(task);
    if (!checks.ready) throw new Fault(checks.reason!, 409);
    return this.operation(
      `merge:${task.id}:${task.head}`,
      'merge-pr',
      async () => {
        const x = await this.pull(task);
        return x.merged ? x : undefined;
      },
      async () => {
        const current = this.store.task(task.id);
        if (current.maintenanceOrigin)
          this.store.assertMaintenanceAuthority(current.maintenanceOrigin, 'external_write', {
            taskId: current.id,
          });
        const response = await this.api(`repos/${repo.github}/pulls/${task.pr}/merge`, 'PUT', {
          sha: task.head,
          merge_method: 'squash',
        });
        if (!response.merged) throw new Fault(response.message ?? 'GitHub 未完成合并', 409);
        const x = await this.pull(task);
        if (!x.merged) throw new Fault('尚未确认合并结果', 409);
        return x;
      },
    );
  }
  async syncStatus(task: Task) {
    const repo = this.store.repo(task.repoId);
    if (!repo.authorized) return;
    const p = this.store.project(repo.projectId);
    if (!p.githubProjectId || !task.projectItemId) return;
    let field = this.statusFields.get(p.githubProjectId);
    if (!field) {
      const data = await this.gql(
        'query($id:ID!){node(id:$id){... on ProjectV2{fields(first:50){nodes{... on ProjectV2SingleSelectField{id name options{id name}}}}}}}',
        { id: p.githubProjectId },
      );
      field = data.node.fields.nodes.find((f: any) => f.name === 'Status');
      if (!field) return;
      this.statusFields.set(p.githubProjectId, field);
    }
    const names =
      task.stage === 'done'
        ? ['Done', '已完成']
        : ['ready', 'clarifying'].includes(task.stage)
          ? ['Todo', '待办']
          : ['In Progress', 'In progress', '进行中'];
    const option = field.options.find((o: any) => names.includes(o.name));
    if (!option) {
      this.statusFields.delete(p.githubProjectId);
      throw new Fault('Project Status 选项缺失，请配置 Todo / In Progress / Done');
    }
    // shortcut: a manual board edit is not re-asserted until the stage changes or the host restarts.
    if (this.writtenStatus.get(task.projectItemId) === option.id) return;
    await this.gql(
      'mutation($p:ID!,$i:ID!,$f:ID!,$o:String!){updateProjectV2ItemFieldValue(input:{projectId:$p,itemId:$i,fieldId:$f,value:{singleSelectOptionId:$o}}){projectV2Item{id}}}',
      { p: p.githubProjectId, i: task.projectItemId, f: field.id, o: option.id },
    ).catch((error: unknown) => {
      // A renamed or recreated field invalidates the cached ids; read it again next time.
      this.statusFields.delete(p.githubProjectId!);
      throw error;
    });
    this.writtenStatus.set(task.projectItemId, option.id);
  }
}
