# An event-driven development team with a visual workbench

Status: M1, M2 (including manageable execution profiles and dynamic hiring), full M3
(versioned maintenance rules, observation, automatic Issue maintenance, and default-branch CI
auto-repair), and M4 (scoped Host MCP server, native `ClaudeCodeBackend`, vendor-agnostic
`AcpBackend`, BYOS multi-harness management, control-plane convergence, and pluggable Docker
sandbox—see ADR 0020) are implemented and verified through host checks, contract tests, and
browser suites. Live read-only capability probes cover OMP, Codex, Claude Code, ACP, and Docker
sandbox availability; an end-to-end live GitHub PR delivery run via Claude Code remains optional
and pending a user-authorized live run. Existing installations require an explicit update; source
integration does not change a running service.

The user wants Phantom Circuit to adopt the organizing principles of
[dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype/tree/8c32a9dc5d72c033816c6a8110b37f40cf94fba4),
with a visual primary interface showing incoming platform feedback, the team's judgments,
observable agent work, and results returned to their sources. Chat remains available as a
secondary requirements and discussion channel. This supersedes ADR 0013's remaining delivery
order and ADR 0014's conversation-first home when the corresponding milestones land.

## Reference and retained choices

The reference is the published prototype at revision
`8c32a9dc5d72c033816c6a8110b37f40cf94fba4`. Its README identifies it as a research prototype,
different from the article and internal system. Its code and documentation inform this direction;
they do not establish production readiness.

The adopted principles are:

- Minimize human attention and deliver usable results in the originating conversation.
- Separate a received event, its assessment, authorization to act, and its execution.
- Give existing work's follow-ups to its owner; additional context grants no new authority.
- Make proactive work depend on explicit written rules, with observation before automation.
- Persist input ownership, decisions, effects, and their outcomes across interruption.
- Show truthful states, including no-work judgments, unavailable assessment, and uncertain replies.

The primary references are the prototype's
[philosophy](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/docs/000-philosophy.md),
[domain](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/docs/001-domain.md),
[authorization](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/docs/002-authorization.md),
[execution](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/docs/003-execution.md),
and [panel](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/docs/005-panel.md)
documents.

Phantom Circuit retains these deliberate differences:

- Intake coordination handles new requests, clarification, and cross-work routing. Each work has
  one persistent owner who decides technical methods and judges in-scope follow-ups. Temporary
  contributors are commissioned for bounded results rather than assigned permanent team seats.
- The host retains commits, validation, publication, and fixed-revision merge authorization under
  ADRs 0003 and 0009. Agent instructions and platform approvals do not replace those checks.
- Engineering failures first enter bounded internal diagnosis and recovery. Exhausted recovery
  stays visibly blocked or failed; a necessary product, access, or spending decision asks the user.
- The workbench keeps compact live work visible because the user explicitly wants it. Attention
  requiring a decision appears first. Routine activity produces no unsolicited progress messages.
- Completed receipts remain historical. Later implementation requires explicitly authorized linked
  new work, preserving ADR 0018 rather than reopening obsolete execution.
- Existing Task and team pauses keep their interruption behavior. A durable admission hold also
  prevents new work from starting while the team is paused. The work switch remains a claim gate.
- Harness credentials and target-repository working methods remain with their existing owners.
  This direction introduces no bundled engineering skills or default skill injection.

## Evolve the existing execution lifecycle

Issue registration is optional under explicit adopted repository agreements (ADR 0016).
Web work retains its source, local Task, owner and registration evidence through delivery
without publishing an Issue. Workbench source, progress, PR and receipt views use those retained
records. Existing Issue reception and original-discussion replies remain governed by their own
admission and reply policies, even where new registration Issues are disabled. The common
Task creation boundary retains authorization and deduplication for each supported entry point;
this change introduces no proactive intake or separate scheduler.

Extend Task, Run, native owner-session bindings, recovery, and the Operation ledger. Do not create
another work scheduler or migrate live Tasks into a parallel Ticket lifecycle. A separate kernel
would duplicate ownership of execution and recovery before delivering the requested experience.

The new boundary must retain these distinct facts:

- Immutable platform inputs: native identity and revision, source conversation, actor and bot
  facts, original evidence, source and observation times, URL, and reply destination.
- Input dispositions: admission or refusal, assessment outcome and reason, policy version,
  linked work, and delivery or hand-back to an owner. Inputs can exist without Tasks.
- Work authorization: the admitted request, authorizing actor, recorded scope, and policy basis.
  Repository onboarding and source-sender admission remain separate checks.
- Outbound intentions and receipts: frozen destination, purpose, payload, stable delivery identity,
  and queued, sent, uncertain, or unavailable outcome. Reuse Operation reconciliation.

The original external sender must remain distinguishable from a local user authorizing work.
Source text must not be disguised as a local user implementation Message. All creation, revision,
clarification, and recovery paths consult the same effective authorization contract.

Source reads retain pagination and cursor evidence. Failed or incomplete reads do not advance
past missing inputs or appear as an empty healthy inbox. Assessment serializes per source
conversation and commits only against the policy version it read. Compact, bounded read models
serve the workbench; large source bodies and histories load on demand.

## Milestones

Each milestone is a complete product increment with its required persistence, interface,
recovery, and verification. Infrastructure work belongs inside the increment that needs it.

### M1: One explicit GitHub request through to delivered result

Make the visual workbench primary and deliver a narrow real input-to-result loop. Start with
one configured authorized repository, explicitly permitted senders, and directly addressed Issue
requests for one independently deliverable Task. New source intake starts disabled until its
receiving scope, sender policy, and agent addressing identity are configured. Proactive work
remains off. Existing Web discussion and implementation continue to work.

This milestone includes durable intake, explicit-request admission, recorded scope, existing
execution, original-Issue result replies, duplicate and uncertain-write protection, and the
admission hold. Those mechanisms are prerequisites for exposing an active external source.

Bind the original Issue without publishing a duplicate or replacing its authored body. Keep
accepted evidence separate from later edits. A request needing several deliverables reaches
product scoping before execution; the first completed child cannot close the whole request.
Imported-Issue closure and settlement must be explicit, tested branches of the existing lifecycle.

The workbench shows received inputs, recorded decisions, current observable work, verification,
review, outcome, and reply state. It also represents refused, no-action, and unavailable inputs.
Existing Tasks remain readable from their actual records. M1 retained coordination assessment
for bound-PR feedback; M2 now sends that feedback directly to the recorded owner.
Broad incoming-PR intake and default-branch CI monitoring are later capabilities. Existing checks
remain visible as delivery evidence without pretending they were ingested source events.

#### Workbench layout

The desktop home is an automatically arranged relationship canvas. Source nodes link to their
recorded inputs and Tasks. A Task remains one work node across implementation, validation,
review, and repair. A coordination node appears only for an actual live coordination Run. New events update content
without sorting existing nodes by their latest activity. Zoom and reset change the view only.
On phones, decisions and work appear in a vertical layout with bottom navigation.

Selecting work opens an addressable side panel with recorded events, source and owner facts,
fixed-revision evidence, and the existing specification, process, and owner conversation.
Delivery and original-platform replies keep separate states. Chat stays in a compact, expandable
composer and a dedicated conversation page with its existing bounded reading contract.

Records combine paged retained inputs, judgments and replies with the project's event snapshot.
Commands and activity traces appear under the execution filter; they do not flood the default
view. Selecting an input or reply reads its retained full text on demand. A failed refresh
keeps previously loaded text visible and reports the read error separately from delivery state.
A record links to its original input or task process for the detailed evidence.
Sources combines receiving health with repository, sender, command, and cutoff controls.
Settings groups model execution, team instructions, repositories, documents, and run history.
Connected sources include Web requests, authorized GitHub Issues, and M2's repository-enabled
feedback from bound Issues, PRs, reviews, and CI. Sources also contains M3 maintenance rules,
version history, candidate observations, linked work, authorization basis, and GitHub result-reply
status; automatic execution is enabled for both `auto` Issue rules and `auto` default-branch CI
rules.

Acceptance:

1. A real explicitly admitted Issue in an authorized test repository reaches fixed-revision
   delivery and a confirmed original-Issue result reply without web copy/paste, duplicate Issue
   creation, or replacement of the source body.
2. Refused and no-action inputs stay inspectable without a Task; duplicate input, restart, and a
   lost reply response converge to one effective work/reply or an explicit unresolved hold, while
   team pause blocks new admissions across restart and preserves individual Task pauses.
3. Actual 390 px and 1280 px views show what needs the user, current work and source health, and
   one input's complete recorded history, with source links, reply state, and secondary chat.

M1 delivery evidence: real [Issue #93](https://github.com/g1331/phantom-circuit/issues/93)
produced one Task and [PR #95](https://github.com/g1331/phantom-circuit/pull/95), merged into
this repository's `feat/superagent-workbench` branch by an isolated acceptance instance.
Build, unit/integration,
type, and complete browser checks passed at `1bf7aa9d61a7a108854e75299dab761d7e34b49a`;
independent review approved that head and its fixed base. The original body remained unchanged,
and exactly one [result reply](https://github.com/g1331/phantom-circuit/issues/93#issuecomment-6798927187)
was confirmed. Repeated intake and recovery retained the same Task and original Issue.
The user's running service, data, and model choices were preserved.

The receiving cutoff follows body creation or latest edit time. Comments and other Issue activity
alone do not renew an older body request. A committed no-action judgment freezes its answer:
repetition is idempotent, and conflicting judgments, Task creation, or later clarification are
rejected. A subsequent model-run failure or interruption preserves that judgment and Run history;
automatic and manual recovery do not reassess it. Unresolved steering retains its reconciliation
hold. Correcting a final judgment requires a new explicitly authorized request.

### M2: Persistent owners, dynamic collaboration, and feedback

Each Task keeps one owner with its real native session, workspace, and recorded backend/profile.
Configuration changes apply to new ownership; explicit reassignment fences the previous owner.
The owner chooses a capability profile and a concrete objective when commissioning a contributor.
Each assignment records its requester, permission mode, private workspace, Run, result, and
integration outcome. The owner remains responsible for delivery and explicitly integrates code.
Read-only assistance, implementation contributions, and host-triggered independent checks are
bounded executions, without fixed PM/Dev/Review staffing. Existing stored role and profile keys
remain readable and retain their adapter permission meaning.

Contributions use Task-scoped records and existing Run capacity rather than a second workforce
scheduler. A delegated call returns its result to the owner; concurrent calls can execute within
available capacity. Interruption retains the workspace and native session for an explicit retry.
Cancellation stops the contributor, and old-owner results cannot change reassigned work.
Separate worktrees prevent accidental shared editing; they are not security sandboxes.

Extend the same workflow to originating Issue discussion, bound PR comments, inline reviews,
review decisions including bodyless approvals, and bound-PR CI changes. Keep owner/input binding
independent of an individual Run and fence it on reassignment. Deliver at a safe next work turn;
new mid-turn steering is not required for every backend.

An owner judges in-scope follow-ups, takes no action when appropriate, or hands them back with a
reason. Intake coordination handles new scope and cross-work routing after that hand-back. Explicit object links
can establish ownership; similarity and context-only following do not. Acknowledgment or delivery
alone does not prove the owner read or dispositioned an input. Ambiguous native delivery holds
for reconciliation. An unavailable owner history cannot silently become an empty new session.

The independent read-only owner conversation keeps its existing permission contract. Authorized
work follow-ups use the actual work-session path, not a writable version of that question fork.
Existing validation diagnosis, review, recovery, and merge gates continue to perform the work.

Repository feedback reception is opt-in and can be disabled locally while retaining received
records. Human repository owners, members, collaborators, and explicitly admitted sender IDs may
supply bound feedback; bot comments and host reply markers do not start feedback loops. CI inputs
are tied to the checked revision. Old-version CI stays historical after the work advances.
Original-platform result replies use the Operation ledger and verified native comment identity;
an uncertain response requires remote reconciliation before another write.

Acceptance:

1. A bound in-scope follow-up is judged in the actual owner's work session without routine PM
   re-triage; unrelated/context-only input acquires no authority, and wider scope returns for an
   explicit decision without changing the read-only owner question contract.
2. A newly ingested PR CI failure and actionable review lead to repair, fresh validation/review,
   fixed-version merge, and original-thread disposition without human engineering intervention.
3. Restart and reassignment preserve input order and fence late callbacks; pauses and necessary
   answer holds survive automatic feedback, and changed PR heads cannot reuse old merge evidence.
4. A real owner delegates a bounded contribution, receives and integrates its result, and delivers
   without a permanent collaborator seat or transferring its ownership to the contributor.

M2 delivery evidence:

- Real [Issue #102](https://github.com/g1331/phantom-circuit/issues/102) produced
  [PR #103](https://github.com/g1331/phantom-circuit/pull/103). The owner commissioned a
  read-only implementation inspection, used its findings, and resumed its original native
  session for a new PR review request. Fresh checks and independent review passed before merge.
  The [result reply](https://github.com/g1331/phantom-circuit/pull/103#issuecomment-6823790570)
  was confirmed on the original PR.
- Real [Issue #104](https://github.com/g1331/phantom-circuit/issues/104) produced
  [PR #106](https://github.com/g1331/phantom-circuit/pull/106). A required GitHub Actions check
  failed at `9f39136`. The ingested failure resumed the original owner's native session;
  the owner repaired the scoped document. Required checks and fresh independent review passed
  at `32ee1fa`, and the host merged that revision without human repair or override.
- Both loops ran in isolated instances and merged only into `acceptance/m2-owner-continuity`.
  The user's running service, original data, and selected models were preserved.
- The release passed 672 unit/integration tests with nine skipped tests, typechecking,
  build, browser checks at 1280 and 390 pixels, and independent implementation re-review.
  Focused regressions cover read-only OMP process permissions and retryable collaborator
  interruption. Browser filtering also verifies distinct input and judgment record identities.

#### Manageable execution profiles and dynamic hiring completion (Issue #115)

Global and per-project execution configuration now uses a manageable list of **Execution Profiles**
instead of fixed PM / Dev / Review role slots:

- **Canonical storage & CRUD**: `Settings.executionProfiles` holds the global list; each `Project`
  sets `executionProfileMode: 'inherit' | 'override'` (default `'inherit'` for new projects) and
  maintains `Project.executionProfiles` when overriding. Each profile specifies `id`, `name`,
  `agentKind` (`omp` | `codex`), `providerId`, `model`, `effort`, optional `customModel`, and
  applicable `capabilities` (`coordination`, `backend`, `frontend`, `fullstack`, `complex`,
  `research`, `review`). Existing Codex Provider connections/secrets and OMP native authentication
  remain untouched. Provider deletion checks canonical execution profiles and active Runs.
- **Dynamic selection & recording**: Intake coordination, new work owners, temporary collaborators
  (`delegate_work` accepting optional `capability`, `profileId`, or mode-derived defaults), and
  independent primary/secondary reviews select dynamically from the effective profile list by
  responsibility and capability. Each execution records an immutable `ExecutionSelection` snapshot
  (`profileId`, `profileName`, `responsibility`, `requestedCapability`, `matchedCapability`,
  `scope`, `rationale`) on `Run.executionProfile`, `Task.ownerProfile`, `Collaboration.executionProfile`,
  and `ReviewResult.executionProfile`. New configuration and scheduling do not depend on fixed role
  config keys.
- **Existing-work binding continuity & reassignment fencing**: Editing or deleting execution profiles
  applies only to future bindings (and invalidates cached coordination threads only when the
  effective coordination profile changes). Existing work with an `ownerRunId` continues its pinned
  native session, backend, Provider, model, effort, and historical profile snapshot. Explicit
  `reassign` increments `Task.ownerEpoch`, clears owner binding, and cancels the outgoing owner's
  in-flight/queued collaborations so superseded owners cannot bind threads, delegate, settle
  feedback, or publish answers.
- **Independent review & missing-profile handling**: Primary and secondary reviews preserve
  independent context, fixed `head`/`base`, validation, pause, concurrency limits, and host merge
  gates. Secondary review excludes actual models already used by same-revision Dev and Primary
  review Runs (treating provider aliases, effort variations, and `config-required` placeholders as
  ineligible for model diversity). When no eligible profile satisfies coordination, owner claim,
  delegation, primary review, or secondary review model diversity, the host surfaces structured
  `execution_profile_missing` or `secondary_review_model_diversity` blockers and `waiting_user`
  Incidents without wasting PM turns or retry budget; fixing settings and resuming continues cleanly.
- **Idempotent migration**: On startup, stores lacking `Settings.executionProfiles` or
  `Project.executionProfileMode` (including pre-ADR-0008 legacy Codex projects) migrate once in a
  transaction, deduplicating identical `(agentKind, providerId, model, effort)` entries while
  preserving exact user backend, Provider, model, reasoning effort, secondary-review diversity, and
  inherit/override semantics. Legacy role keys remain only for compatible migration and historical
  reading; user edits, deletions (including empty `[]`), and repeated restarts never re-apply legacy
  mappings. OMP `modelRoles` bootstrap runs once only while the untouched `omp-seed-default` seed is
  still present.
- **Usage**: Manage global profiles under **Runtime settings -> Execution profiles** (or
  `/api/execution-profiles`), toggle project inheritance/override under **Settings -> Project
  execution profiles** (or `/api/projects/:id/execution-profiles`), and switch the active project's
  coordination model from the conversation composer control without modifying global profiles or
  unrelated capabilities.
- **Live isolated acceptance evidence**: Ran in an isolated temporary Store/workspace instance
  against `g1331/phantom-circuit` targeting `acceptance/m2-execution-profiles` (preserving the
  user's running service, `C:\Users\admin\.phantom`, and `master`):
  - **Migration & continuity**: Pre-`#115` legacy global/project configs (including mixed
    `inherit`/`override` `profileModes` and `secondaryReviewProfiles`) migrated into five
    deduplicated execution profiles identically across repeated restarts; deleting all global and
    project profiles left an existing bound owner (`thread-legacy-owner-1`, `gpt-6-luna / high`)
    resuming its original session unchanged, while missing review profiles surfaced an actionable
    refusal and resumed once restored.
  - **Dynamic selection & live delivery**: With four manageable Codex execution profiles and zero
    fixed role slots (`Codex Core` `gpt-6.2-sol`, `Research Scout` `gpt-6-luna`, `Primary Reviewer`
    `gpt-6.2-astra`, `Secondary Reviewer` `gpt-6.1-terra`), one scoped `complex` Task ran through
    dynamic coordination (`Codex Core`), work ownership (`Codex Core`), a bounded read-only
    collaborator (`Research Scout` `gpt-6-luna`, capability `research`), result integration into
    `docs/m2-profiles-acceptance.md`, local validation, real GitHub Actions
    (`m2-profiles-real-acceptance`), Primary Review (`Primary Reviewer` `gpt-6.2-astra`), and
    distinct-model Secondary Review (`Secondary Reviewer` `gpt-6.1-terra`, excluding
    `gpt-6.2-sol` and `gpt-6.2-astra`) on fixed revision `b406f372565c74833ee9d3efe17aa185bc5c482a`,
    then host squash-merged [PR #124](https://github.com/g1331/phantom-circuit/pull/124) into
    `acceptance/m2-execution-profiles` (`fd88e8f0fed01b9cb702b5a81f950d6a8a3ff99b`).

### M3: Written-rule proactive maintenance

#### Accepted observation increment

Repository Sources now provides multiple named maintenance rules, each with immutable numbered
versions, user provenance and concurrent-save checks. Each rule fixes its repository, mode,
candidate kind, exact Issue label or workflow name, minimum inactivity in minutes, and permitted
scope. New rules default to observe. Off performs no inferred collection or admission. Auto can
be saved as the user's intended mode, but is explicitly displayed as observation only with
execution pending. All active modes currently retain observations only: they create no Task,
Run, Message, source reply or outbound Operation. Explicit admitted Issue requests and Web
implementation requests continue through their existing authorization paths in every mode.

The read-only GitHub adapter collects open, unassigned Issues and the newest GitHub Actions run
for each workflow on GitHub's actual default branch. A newer successful or pending run supersedes
an old failure. A completed failure, timeout, action-required or startup-failure result is a CI
candidate. The source samples elapsed time from the Issue or run's last update; waiting for an
age condition consumes no model turn. Receiving has complete bounded pagination, schema checks
and explicit unavailable health on incomplete or failed reads. Retained observations remain
readable after a failed refresh. Collection shares the Engine's existing synchronization cycle
with a one-minute read interval and per-repository overlapping-read coalescing.

Candidates retain native identity, evidence revision, URL, original body, actor evidence and
source/observation times in the existing Store. Each observation binds an immutable rule-version
identity, condition-by-condition judgments, sampled age, proposed scope, recommendation,
would-accept result, related Tasks and hold reasons. Exact label/workflow matching selects a
candidate; the proposed scope remains the user's written limit, with implementation assessment
and enforcement reserved for the automatic increment. Bots and host-marked Issues are excluded
from eligibility. An existing Task's Issue, PR or retained head/delivery revision, an open PR
associated with the checked commit, and an explicit intake request all prevent competing
maintenance. Bound-PR CI keeps M2's existing owner-feedback route. A historical closed PR alone
does not exclude an unrelated later default-branch failure.

The commit of an observation checks the current rule version after remote reads. A rule change
discards an unfinished old-version judgment; earlier committed judgments remain historical and
are labeled as such in the workbench. A stable candidate/version/judgment identity deduplicates
repeated reads while allowing a newly satisfied age condition or changed hold to be recorded.
Team admission holds and related Task pauses are sampled and retained, never modified by the
observer. Rule versions, input evidence, judgments and pause provenance survive restart. The
rule-version reference is provenance for the observation; automatic execution must still
revalidate authority at continuation and use the existing Task/Operation delivery gates.

The Sources page has compact rule rows and observation rows with expandable details. Rule
history and full source evidence load on demand; history and observation pages contain at most
30 entries. Details retain source links, all judgments and scope, and links to existing work.
There is no second work scheduler or automatic reply path.

Host verification after merging `master` executed the full fixed-revision check, build, unit/API
suite and browser suite (1280 px and 390 px, including rule creation/editing, history and
observation details). Live read-only GitHub observation acceptance also ran in an isolated
temporary Store/workspace instance against `g1331/phantom-circuit` with two observe rules
(`ready-for-agent` Issues and default-branch workflow `M2 isolated acceptance`), inspecting
`GET /api/repos/:id/maintenance` and `GET /api/repos/:id/maintenance/observations/:observationId`:

- All four open `ready-for-agent` Issues (`#107`, `#108`, `#109`, `#115`) were collected with
  full URLs, bodies, condition judgments and `selfGenerated: true` provenance from their
  host-marked bodies, keeping `wouldAccept: false` with zero Tasks, Runs, Messages or
  outbound GitHub Operations.
- Default-branch polling queried `repos/g1331/phantom-circuit/actions/workflows/415968191/runs?branch=master&per_page=1`
  with healthy status; because `master` had zero failing workflow runs at observation time,
  no real failing-CI candidate was present on `master` (failing-CI candidate rendering and
  filtering remain covered by local and browser fixtures until M3 automatic CI repair acceptance).
- Repeated refresh deduplicated unchanged judgments; Store/app restart preserved `admissionPaused`
  and existing v1 observations; updating the Issue rule to v2 appended immutable history `[2, 1]`
  and recorded v2 observations with `"用户已暂停团队接收"` holds alongside historical v1 rows.

#### Automatic Issue maintenance increment (Issue #108)

Issue rules saved in `auto` mode now execute through the existing `Store`, `Engine`, `Task`,
`Run`, and `Operation` lifecycle without introducing a second work scheduler:

- **Deterministic pre-filtering before model assessment**: `Maintenance.observe()` evaluates label
  matching, minimum inactivity duration, verified human actor identity, remote node identity,
  self-generated host-owned exclusions, competing Tasks/PRs/assessments, and explicit intake
  ownership locally before queuing a coordinator assessment. Unmatched, bot, host-owned, and
  explicit-intake Issues remain local observations with zero work and zero outbound writes.
- **Scoped coordinator assessment & M2 lifecycle reuse**: Eligible `auto` Issue candidates enter
  the existing coordinator (`pmQueue`) with their immutable `MaintenanceAuthorization` (`ruleId`,
  `ruleName`, `policyVersion`, `authorizationVersionId`, `candidateKey`, `selector`, `scope`,
  human actor, and original Issue identity). Out-of-scope Issues record a local `no_action`
  disposition with zero unsolicited GitHub comments and suppress comment-only `updated_at` loops
  for unchanged content under the same rule version. In-scope Issues create at most one Task
  bound directly to the original Issue (`hasImportedIssue`), preserving its original body and
  sender identity without creating a duplicate Issue, and run through M2 persistent ownership,
  dynamic collaboration, validation, independent review, fixed-revision host merge, and
  original-Issue closure (`{ state: 'closed', state_reason: 'completed' }`).
- **Continuation-time authorization revalidation & pause safety**: `revalidateMaintenanceAuthority`
  rechecks effective authorization at assessment (`assess`), Task creation (`create`),
  execution/restart continuation (`continue`), and pending external writes (`external_write`:
  publication, merge, completion closure, and original-Issue reply). Rule edits invalidate
  in-flight assessments (`held_stale`) and abort obsolete runs immediately; rule downgrades to
  `observe`/`off` or selector/age/scope narrowing halt active continuation and pending external
  writes while preserving historical Tasks/evidence and never silently lifting a team admission
  pause or individual user Task pause (`pausedByUser`).
- **Original-Issue reply ledger & reconciliation**: Final delivery queues one `MaintenanceReply`
  with a durable reply marker (`<!-- phantom-maintenance-reply:<id> -->`) delivered through the
  existing Operation ledger (`maintenance-reply:<id>`). Uncertain remote responses remain held
  without blind retries until remote comment reconciliation confirms absence or adopts an already
  posted reply.
- **Workbench traceability & shared `#109` seams**: At 1280 px and 390 px, Sources and linked Task
  views expose the rule version, `authorizationVersionId`, permitted scope, linked Task & delivery
  status, and original-Issue reply status (with explicit retry/reconcile actions). Issue `auto`
  rules display active status while default-branch CI `auto` rules truthfully remain
  observation-only (`AUTOMATIC_MAINTENANCE_KINDS = ['issue']`). `MaintenanceAuthorization`,
  `revalidateMaintenanceAuthority` (`validateKindFreshness`), `MaintenanceReply`, and
  `hasImportedIssue` preserve PR #116 no-Issue support so default-branch CI auto-repair (`#109`)
  plugs into the same boundaries without refactoring.

Live isolated Issue acceptance evidence: ran in an isolated temporary Store/workspace instance
against `g1331/phantom-circuit` targeting `acceptance/m3-issue-auto` (preserving the user's
running service, `C:\Users\admin\.phantom`, and `master`):

- An `observe` rule (`ready-for-agent`) collected open Issues with zero Tasks, Runs, or outbound
  GitHub Operations.
- An `auto` rule (`m3-auto-acceptance`, v1 `8e9543d0-e199-4277-84e5-9640f40c656e`) admitted real
  human-authored [Issue #121](https://github.com/g1331/phantom-circuit/issues/121) using real
  Codex models (`pm`: `gpt-6.2-sol`, `dev`: `gpt-6.2-sol`, independent `review`: `gpt-6.2-astra`),
  creating one Task bound directly to `#121` with its original authored body preserved and zero
  duplicate Issue creation.
- Implementation produced [PR #122](https://github.com/g1331/phantom-circuit/pull/122) at fixed
  revision `ab866a426f0d88c032ce502166692843082d9c50`, passed local validation, real GitHub
  Actions (`m3-issue-real-acceptance`), and independent fixed-revision review, and host
  squash-merged into `acceptance/m3-issue-auto` (`7a517a97240d3ce6ff2c4199ff7b3a1d4e2f0140`),
  closing `#121` as `completed` with exactly one confirmed original-Issue
  [result reply](https://github.com/g1331/phantom-circuit/issues/121#issuecomment-8021416685).
- Repeat refresh, Store/Engine restart, and downgrading the rule from `auto` v1 to `observe` v2
  (history `[2, 1]`) retained historical observation-to-Task/reply traceability with zero
  duplicate Tasks or replies.

#### Automatic default-branch CI repair increment (Issue #109)

Default-branch CI rules saved in `auto` mode (`AUTOMATIC_MAINTENANCE_KINDS = ['issue', 'ci']`)
now execute through the same `Store`, `Engine`, `Task`, `Run`, and `Operation` lifecycle without
introducing a second work scheduler:

- **Default-branch CI provenance & freshness polling**: `readMaintenanceCandidates` queries
  GitHub's default branch, its current tip SHA (`repos/:owner/:repo/branches/:defaultBranch`),
  and a bounded single page per workflow (`workflows/:id/runs?branch=:defaultBranch&per_page=20`),
  excluding `pull_request` / `pull_request_target` events and foreign `head_repository` fork runs
  so fork PRs targeting the default branch name cannot spoof or blind genuine default-branch CI.
  Newer passing or pending runs supersede old failures and update the retained workflow health
  snapshot. For failing latest runs only, the adapter fetches bounded failed jobs
  (`runs/:id/jobs?per_page=100`, up to 20) into candidate evidence without spending model turns
  while waiting for `minimumAgeMinutes`. Failures whose `head_sha !== defaultBranchHeadSha` fail
  the freshness judgment (`默认分支已推进到新提交`) and stay local observations.
- **Bound-PR routing, deduplication & self-repair suppression**: Bound-PR CI stays exclusively on
  M2 `GitHubFollowUps` (excluded by `pullRequests.length > 0` plus event/repository guards).
  Logical dedup (`${repoId}:ci:${workflowId}:${branch}:${headSha}`) and an active-workflow guard
  link repeated polls, re-runs, and subsequent failing commits on the same `(repoId, 'ci', workflowId, branch)`
  to the active unfinished repair Task instead of spawning competing Tasks. Self-triggered runs
  from host merges are suppressed via `isHostMergedCommit` (`task.head`,
  `task.deliveryRevision?.commit`, `task.remoteMerge?.mergeCommit`, and `merge-pr` Operation
  `merge_commit_sha`) even when merged under the user's `gh` token.
- **Freshness revalidation across continuation & pre-merge `finalize`**:
  `validateKindFreshness(auth, phase)` runs inside `revalidateMaintenanceAuthority` across
  `assess`, `create`, `continue`, and `external_write`. During `scan()`, newly observed passing
  runs or default-branch HEAD drift invalidate in-flight assessments (`held_stale`) and cleanly
  pause unmerged CI repair Tasks (`pausedByUser: false`, preserving `pausedByUser: true` and
  historical records without spurious Incidents). Immediately before host merge in `finalize()`,
  `refreshCiFreshness` performs a live check of the default-branch HEAD SHA and newest workflow
  run so an already-resolved failure never merges an obsolete repair.
- **PR #116 Issue registration & confirmed result replies**: CI repair Tasks keep
  `hasImportedIssue(task) === false` and preserve PR #116 `registrationDecision` validation.
  Default `{ mode: 'issue', basis: 'default' }` publishes a tracking Issue containing the CI run
  URL, checked commit SHA, rule version (`authorizationVersionId`), permitted repair scope, and
  failed jobs; adopted team no-Issue agreements (`{ mode: 'none', basis: 'team', quote, section }`)
  keep requirements and CI provenance inside the PR body (`issueFree(task) === true`). Final
  delivery queues one reconcilable `MaintenanceReply` targeting `task.issue ? 'issue' : 'pr'`
  via the Operation ledger (`maintenance-reply:<id>`). Out-of-scope `no_action` judgments stay
  local with zero unsolicited GitHub writes and suppress re-run loops on the same broken commit.
- **Workbench traceability (1280 px & 390 px, `zh-CN` & `en`)**: Sources and linked Task views
  display both Issue and CI `auto` modes active, CI workflow/branch/short-SHA/conclusion/failed-job
  details, rule version & scope provenance, tracking Issue or PR-only delivery status, and target-
  labeled result replies (`Original Issue #N` vs `Tracking Issue #N` / `Delivery PR #N`) with
  localized English rendering.

Live isolated CI acceptance evidence (`acceptance/m3-ci-repair`): ran in an isolated temporary
Store/workspace instance against `g1331/phantom-circuit` targeting `acceptance/m3-ci-repair`
(using manageable Codex execution profiles from Issue #115 with zero fixed role slots, while
preserving the user's running service, `C:\Users\admin\.phantom`, and `master`):

- Initial `push` workflow run
  [#51526031095](https://github.com/g1331/phantom-circuit/actions/runs/51526031095) (`M3 isolated
  CI acceptance`) failed at `51f061ab59fb4cbe21b7b17a777fae59dd385548` on job
  [`m3-ci-real-acceptance`](https://github.com/g1331/phantom-circuit/actions/runs/51526031095/job/159240873569).
- An `observe` rule (v1 `1d5b8e1a-f6ba-44d7-b314-998fc79554dc`) recorded the failing candidate
  with `wouldAccept: true` and captured the failed job details with zero Tasks, Runs, or outbound
  GitHub Operations.
- Upgrading the rule to `auto` (v2 `90916d53-d92e-4758-b349-d2b6ca722623`, history `[2, 1]`)
  admitted one CI repair Task via real Codex models (`Codex Core` `gpt-6.2-sol` for coordination
  and ownership, `Primary Reviewer` `gpt-6.2-astra` for independent review), published tracking
  [Issue #126](https://github.com/g1331/phantom-circuit/issues/126), opened repair
  [PR #127](https://github.com/g1331/phantom-circuit/pull/127) at fixed revision
  `cf54fd7c05ffe5da2d2bc12c09755dcaadf3c505`, passed local validation, real GitHub Actions
  `pull_request` checks, independent fixed-revision review, and live pre-merge freshness
  revalidation, and host squash-merged into `acceptance/m3-ci-repair`
  (`271ba339ec633bc4e904ed54b2e1c28ed30c3f9d`).
- Tracking Issue #126 closed as `completed` with exactly one confirmed Operation-ledger
  [result reply](https://github.com/g1331/phantom-circuit/issues/126#issuecomment-8023534255);
  the post-merge `push` workflow run
  [#51526929164](https://github.com/g1331/phantom-circuit/actions/runs/51526929164) at
  `271ba339ec633bc4e904ed54b2e1c28ed30c3f9d` succeeded (`conclusion: "success"`). Repeat refresh
  and Store/Engine restart produced zero duplicate Tasks, replies, or self-trigger loops.

The M3 direction and acceptance criteria below remain authoritative across all M3 increments:

Add versioned off, observe, and auto modes for inferred candidates. Observe is the default for
new proactive configuration. Explicit admitted requests remain available in every mode. First
rules cover selected unaddressed Issues and default-branch CI failures. Bound-PR CI normally
continues its existing work rather than starting a competing maintenance Task.

Admission policy versions are separate from ADR 0016 team instructions. Each proactive assessment
records its evidence and judgments of the enabled rules. Self-generated events must not create a
maintenance loop. Conditions depending on elapsed time belong in sources, not waiting model turns.
Policy changes invalidate in-flight stale assessments. Interrupted execution revalidates its
recorded authority before continuation; changes never erase prior effects or lift user holds.

Acceptance:

1. Observe records a real candidate's evidence, rule judgments, proposed scope, and would-accept
   decision without execution or outward messages; off admits no inferred work, while explicit
   admitted requests continue in every mode.
2. Auto completes eligible Issue and default-branch repair scenarios through the established
   workflow and delivery gates; unmatched events and self-generated activity start no unauthorized
   or competing work.
3. Policy changes racing assessment, duplicate events, restart, and pause preserve one effective
   repair with its authorization history and prevent stale acceptance or silent release of holds.

### M4: Claude Code through shared host MCP tools

Expose the established host commands through scoped MCP and add Claude Code using its native CLI
authentication and real saved sessions. Earlier milestones use backend-neutral commands where
needed without waiting for MCP or forcing existing adapters through a new transport.

Tool capabilities bind the current role, Run, Task, repository, and authority. Settings changes
apply to future bindings. Existing work keeps its recorded backend/profile until an explicit
handoff fences the old owner. Missing history and unsupported capabilities fail explicitly.

#### Implemented M4 foundation (see ADR 0020)

- **Scoped Host MCP (`McpHostServer` + `scripts/mcp-stdio-bridge.mjs`)**: Loopback-only
  (`127.0.0.1:0`) Streamable HTTP MCP server with Host/Origin validation, per-Run ephemeral
  256-bit bearer tokens, role/Run tool allow-lists, pre-call `verifyScope()` fencing on
  reassignment/pause/revocation, immediate revocation on Run completion/abort, and a
  zero-dependency stdio bridge for stdio-only clients.
- **Native `ClaudeCodeBackend` & vendor-agnostic `AcpBackend`**: `ClaudeCodeBackend` runs the
  local `claude` CLI (`-p --output-format stream-json --verbose`) with native subscription login
  (`CLAUDE_CONFIG_DIR` isolation, zero credential copying), saved session resume/fork
  (`--session-id` / `--resume` / `--fork-session`), `--strict-mcp-config`, and read-only vs.
  writable tool confinement. `AcpBackend` speaks ACP JSON-RPC 2.0 over stdio (for example
  `opencode acp`) with canonical workspace path/symlink confinement and explicit permission checks.
- **BYOS Harnesses, cross-harness execution profiles & control-plane workbench**: Users manage
  multiple `HarnessInstance`s across `claude`, `codex`, `omp`, and `acp` with per-instance
  `configDir` and read-only probes (`POST /api/harnesses/:id/probe`), bind any enabled harness
  instance in execution profiles (`POST /api/harnesses/:id/models`), configure per-repository
  `worktree` / `docker` sandbox policies (`GET /api/sandbox/probe`, `PUT /api/repos/:id/sandbox`),
  and audit all channels in the unified **Control plane** view (`GET /api/projects/:id/control-plane`).
- **Verification status**: Shared driver contract tests (`tests/harness-contract.test.ts`),
  scoped MCP server tests (`tests/mcp-host.test.ts`), Claude/ACP backend unit suites
  (`tests/claude-backend.test.ts`, `tests/acp-backend.test.ts`), control-plane and sandbox suites
  (`tests/control-plane.test.ts`, `tests/sandbox.test.ts`), live read-only capability probes
  (`npm run doctor -- --probe` / `/api/harnesses/:id/probe`), and bilingual 1280 px / 390 px
  Playwright browser checks are passing. Live full GitHub PR delivery via Claude Code (acceptance
  item 1 below) remains optional and pending an explicit user-authorized live run against a
  connected test repository.

Acceptance:

1. Claude Code completes the same real authorized GitHub request through fixed-revision delivery
   and an original-thread reply without copying harness credentials into Phantom Circuit.
2. Restart continues its actual saved session and reconciles pending input/effects; missing history
   stays unavailable, and settings changes cannot silently transfer already-owned work.
3. MCP and existing adapters enforce equivalent repository, scope, pause, and fixed-head checks,
   including fencing after reassignment and the separate read-only owner conversation contract.

## Workbench and communication

A work trajectory follows actual source-to-outcome causality. It can branch, wait, receive later
feedback, or end without work. Empty fixed PM/Dev/Review columns and timer-generated activity
would misrepresent that causality. Use observed actions and last activity time; reserve motion for
actual changes. Preserve adjustment, verification, and team-investigation meanings already defined
by the existing interface.

An input may be awaiting assessment, refused by admission, judged no action, delivered as context,
or unavailable for judgment. These are separate from Task execution states. Source health is also
separate: a failed read is neither no action nor proof that no new input exists. Engineering
completion and result-message delivery remain separately visible.

Keep existing work details, receipts, task addresses, conversation drafts, history paging, and
browser navigation. On desktop the primary area is the visual workbench with details on demand;
on mobile use an ordered trajectory with reachable actions. Chat and requirements submission stay
available without occupying the primary work area.

A direct user question receives a direct answer. Unsolicited messages require a usable result, a
concrete necessary decision/resource, or a definitive inability to complete. Routine progress,
waiting checks, recovery attempts, and unfinished PRs remain internal and inspectable.

## Migration and release evidence

Preserve Task IDs, original user Messages, backend/profile and owner Run bindings, worktrees,
pause provenance, recovery links, Operation attempts, fixed-version tests/reviews, and external
completion evidence. Historical source admission and replies that were never recorded remain
not recorded. Backfill must not send messages, re-evaluate work, resume execution, or call models.

Existing feedback collection remains the sole writer until an explicit cutover makes the new
path authoritative. Legacy dedup Operations do not reconstruct absent native inputs or decisions.
Each source is enabled through explicit configuration, not inferred from repository write access.

Implementation tests use the existing Store/HTTP/GitHub/backend/Engine/browser seams and real
temporary Git repositories. Product acceptance additionally requires the authorized real-platform
loop and actual screenshots named above. Credentials, repository creation, deployment, and paid
model execution require their existing authorization; missing authorization is a concrete release
blocker, not permission to fabricate successful integration evidence.

Electron, additional messaging platforms, and remote multi-team access follow these milestones.
Each delivered increment updates this record's implementation status and affected older ADRs.
