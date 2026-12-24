# Phantom Circuit

A self-hosted AI engineering team for Windows and Linux. Discuss requirements with a project PM, open a repository's work switch, and let independent Dev and Review sessions work toward a verified PR merge. GitHub remains the engineering record; the Web app handles conversation, execution and experience feedback.

## Run locally

For an independently installed Linux background service, follow [Run Phantom Circuit as a Linux service](docs/linux-service.md). The development checkout and installed runtime have separate lifetimes.

Requirements: Node.js 24+, Git, GitHub CLI (`gh auth login`), and at least one authenticated local agent harness: Oh My Pi (`omp`), Codex CLI, Claude Code CLI (`claude`), or an ACP-compatible agent (for example `opencode acp`). Optional container isolation uses Docker Engine. Windows also requires PowerShell 7+ (`pwsh.exe` on PATH). The adapters have been exercised with OMP 18.1.19, Codex app-server, Claude Code CLI, and ACP stdio agents; run the capability probes for your installed versions. Target repositories must already have a local checkout whose `origin` matches GitHub. Configured install/build/test commands use PowerShell 7 on Windows and a POSIX shell on Linux (or `/bin/sh` inside Docker containers when container sandboxing is enabled).

```powershell
npm ci
npm run build
npm start
```

Open **http://127.0.0.1:4317**. Create a project, connect a repository and explicitly grant its engineering permissions. Repositories start with new task claims disabled. Ask the PM to inspect project scripts and configure install/build/test/start commands before opening work. `聊一聊` never authorizes tasks; `交给 PM 做` and `体验反馈` do. No sample data is inserted into the real workspace.

### Delivering work without creating Issues

In the existing project **Team instructions**, adopt an explicit agreement in the relevant
repository block, for example: `For owner/repository, do not create Issues; deliver requested
work through pull requests.` You can also explicitly request no Issue registration in your Web
implementation request. The coordinator records the choice and its quoted basis for each new
Task. Repositories without an explicit agreement keep the existing Issue registration behavior.

Submit requirements from the Web as usual. The workbench retains the request, owner, progress,
verification, independent review, PR and delivery result. The PR includes the requirements and
acceptance criteria. Restarting or revising work preserves its registration choice and user
pauses. Later agreement changes leave existing work and linked Issues intact; uncertain earlier
Issue writes still require the existing reconciliation process. External completion of no-Issue
work requires its linked merged PR and verified remote revision.

Issue receiving is configured separately: opting out of new registration still permits explicitly
enabled requests from existing Issues, retaining the original discussion and result replies.
This repository continues using its current Issue registration convention.

### GitHub Issue receiving

Open a project and choose **Workbench** in the project navigation. Open **Receiving settings** from the header settings button or the repository's source row, then select the repository. Issue receiving starts disabled. Repository engineering authorization is granted separately when connecting the repository; it does not enable receiving or select who may request work.

Set **Request command** (default `/phantom`), **Allowed GitHub users** (comma-separated human usernames) and **Receive updates since**. Enable **Receive explicit Issue requests** and choose **Save receiving settings**. The sender check uses the verified body author or latest editor. In an open Issue in that repository, start the body with the configured command followed by whitespace and an explicit request for one independently deliverable change, for example:

```text
/phantom Add a GitHub Issue receiving section to README.md.
```

**Receive updates since** is an inclusive cutoff for the Issue body's creation time, or its latest edit time when edited. Later comments or other Issue activity alone do not bring an older body into scope. Once an Issue has been recorded, later edits are retained as context and grant no new work or revision authority. Accepted work stays linked to the original Issue and preserves its authored body. **Pause team** persists across host restarts and holds new request admission and execution until **Resume team**; resuming preserves individually paused Tasks.

The Workbench source row shows whether receiving is off, awaiting its first read, receiving Issues or unavailable, with the last check time and any read error. Use **Refresh source** to check again. Under **Inputs**, open an input to inspect **Assessment**, **Original request** and **Receiving and authorization record**, including recorded refusals, no-action judgments and unavailable assessments. Follow the GitHub Issue link to its original conversation, and **View work** to the Task receipt with validation, independent review and merge evidence.

Engineering completion and result-reply delivery are recorded separately. In input details, check **Source reply**: **Reply sent** confirms delivery and **Open original** links to the posted reply; **Reply queued**, **Reply needs reconciliation** and **Reply unavailable** retain their respective pending or unresolved outcomes. Use **Reconcile reply** for an uncertain send. **Conversation** (**Chat** on narrow screens), also reached through **New request**, remains a secondary request and discussion channel.

### Proactive maintenance rules (Issues and default-branch CI)

Under **Workbench → Sources**, each authorized repository can define named, versioned **Maintenance rules** with `off`, `observe` (default), or `auto` mode, an exact Issue label or workflow name, a minimum inactivity window, and a written **Permitted scope**.

- **Off** performs no inferred candidate reads or automatic admission.
- **Observe** records candidate evidence, condition-by-condition judgments, and the rule's proposed scope without creating Tasks, Runs, or GitHub writes.
- **Auto (Issues)** evaluates matching open, unassigned, human-authored Issues against the rule's written permitted scope through the existing coordinator and M2 owner lifecycle. Out-of-scope Issues record a local no-action judgment with zero unsolicited GitHub comments. In-scope Issues create at most one Task bound to the original Issue (preserving its authored body without creating a duplicate Issue), run validation, independent review, and fixed-revision host merge, and post one confirmed result reply back to the original Issue.
- **Auto (default-branch CI)** monitors the newest GitHub Actions run per workflow on GitHub's default branch, excluding fork/PR events, stale failures whose commit is behind the default-branch tip, bound-PR CI (which continues routing to M2 owner follow-ups), and runs triggered by the host's own merged commits. Eligible failures include bounded failed-job details and create at most one active repair Task per workflow/branch. By default the host publishes a tracking Issue containing the CI run URL, checked commit SHA, rule version, and permitted repair scope; repositories with an adopted PR #116 no-Issue agreement keep requirements and CI provenance in the PR body. Before host merge, the host re-verifies that the default-branch workflow has not already turned green or moved to an unrelated fix, and on delivery posts one confirmed, reconcilable result reply on the tracking Issue or delivery PR. Out-of-scope `no_action` judgments stay local with zero GitHub writes.
- **Rule changes, pauses & uncertain replies**: Editing a rule appends an immutable version and invalidates in-flight assessments; downgrading to `observe`/`off` or narrowing selector/age/scope halts continuation and pending external writes without erasing history or lifting a team pause or individual user Task pause. Uncertain reply writes use the Operation ledger and expose **Reconcile reply** before retrying. Explicit admitted Issue requests and Web requests remain available in every mode.

### Multi-harness BYOS management & cross-harness profiles

Open **Runtime settings → Team and runs** to manage **Agent Harnesses (BYOS)** across `Claude Code`, `Codex`, `OMP`, and `ACP` (such as `opencode acp`). Built-in default instances reuse your existing local CLI sign-in without copying credentials into Phantom Circuit. Add custom instances with a separate **Config directory** (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `OMP_CODING_AGENT_DIR`, or `ACP_CONFIG_DIR`) to isolate multiple accounts, or specify a custom **CLI binary path** and **CLI arguments** for ACP agents.

Use **Probe** (`POST /api/harnesses/:id/probe`) for a read-only check of CLI version, authentication status, capabilities, and discovered models. Under **Execution profiles**, each profile can bind any enabled **Harness instance**, fetch models directly from that harness (or from a custom Codex Provider), or enter a custom model ID for Claude Code and ACP. Deleting a harness that is still referenced by an execution profile, active Run, or unfinished work is blocked with HTTP 409.

### Repository execution sandbox policy

Open **Settings → Repositories and delivery** to configure each repository's **Execution sandbox** (`PUT /api/repos/:id/sandbox`):

- **Worktree (local)**: Default host Git worktree execution with zero container overhead.
- **Docker container (isolated)**: Runs commands inside a hardened container (`--cap-drop=ALL`, `--security-opt=no-new-privileges`, single task worktree mounted at `/workspace`) with configurable image, network (`none` or `bridge`), optional memory/CPU limits, and optional read-only root filesystem.
- **Require container sandbox for Auto maintenance**: Fail-closed gate that refuses to run proactive `auto` maintenance on host worktrees and never falls back silently when Docker is unavailable. Live Docker availability from `GET /api/sandbox/probe` is shown truthfully alongside the policy without blocking edits.

### Control plane audit and decisions view

Choose **Control plane** in the project navigation (`#/p/:projectId/control-plane`) to inspect the unified project snapshot (`GET /api/projects/:id/control-plane`) while keeping Chat compact and secondary:

- **Summary bar**: Attention count, active work, uncertain replies, active maintenance rules, delivered count, and team **Admission paused** state.
- **Attention and decisions**: Open clarifications, uncertain outbound replies with one-click **Reconcile reply**, actionable Incidents, and paused or sandbox-blocked work.
- **Ingress and policy timeline**: Filterable by channel (`Web`, `Issue command`, `PR/Issue follow-up`, `Maintenance Issue`, `Maintenance CI`) and verdict (`Accepted`, `No action`, `Refused`, `Held`, `Pending`, `Unavailable`) with policy basis, linked work, and reply status.
- **Unified outbound replies & recent receipts**: All M1/M2/M3 replies in one list plus delivered receipts showing fixed revisions, verification/review summaries, PR/Issue links, and delegation mode (`Host collaborations` vs. `Harness native`).

### Develop and debug

After `npm ci`, start the backend and the frontend dev server together:

```powershell
npm run dev
```

The backend defaults to **http://127.0.0.1:4317**, prints readable timestamped logs and restarts when backend source files change. In development, web requests to the backend temporarily redirect to **http://127.0.0.1:5173**; API requests stay on the backend. Ctrl+C stops both. `npm run dev:server` and `npm run dev:web` start either side alone; the watched backend expects Vite for the UI. `npm start` serves the last `npm run build` output on the backend port without Vite.

Open **http://127.0.0.1:5173** for frontend hot updates. Vite proxies API requests to the backend port in the selected data directory's `config.json` (4317 by default). Development stops if its backend port or frontend port 5173 is occupied. Browser developer tools (F12) show frontend console messages and network requests. `npm run build` is needed to update the frontend served directly by the backend; Vite development uses source files.

For backend breakpoints, use `npm run debug` in place of `npm run dev`. It also starts the frontend dev server, watches source files, enables debug-level logs and exposes the Node inspector on **127.0.0.1:9229**. Open `chrome://inspect` or `edge://inspect`, add `localhost:9229` under Configure if necessary, then inspect the Node target. The Sources panel provides TypeScript source maps and breakpoints. Reattach after a backend restart. Use Ctrl+C to stop development servers. Restarting interrupts active Runs; the usual recovery rules apply.

`npm start` prints structured JSON logs at `info` level. Development commands use `pino-pretty` for readable output. Logs include startup/shutdown, request IDs, route patterns, HTTP status and duration, Run start/end and operational errors; debug logging also includes request starts and Run phase updates. Request bodies, headers, query values, model replies and task specifications are omitted. Errors use the existing credential redaction rules. Detailed model/tool output remains in the conversation and activity UI.

Override the log level with `npm run dev -- --log-level=debug` or set `$env:PHANTOM_LOG_LEVEL = 'debug'` before `npm start`. Accepted levels are `trace`, `debug`, `info`, `warn`, `error`, `fatal` and `silent`; command-line options take precedence over the environment. `npm start -- --help` lists startup options without opening the database.

To develop against separate, initially empty data, use `npm run dev -- --data-dir=.phantom/dev` (or the same option with `debug`/`start`). This selects a separate database and managed workspaces without adopting existing checkout-local data. The normal default remains `%USERPROFILE%\.phantom`. Development and debug modes run the real Engine, so permissions granted in the selected data directory still govern repository actions.

During discussion, the PM can persist glossary/ADR drafts locally using the target repository's document conventions. Accepted documents accompany the corresponding implementation as immutable snapshots; `revise_task` can explicitly replace accepted snapshots before delivery. A requirement normally produces one Task, including its documentation. Discussion alone never authorizes implementation. PM contexts refresh from managed default-branch views.

## Controls

Paste PNG, JPEG or WebP images directly into the PM message box, or use **Add images**. The compact model button beside Send opens model and reasoning-effort choices for the Project PM; changes apply to future Runs and leave an active Run unchanged.

Saving role settings performs local schema, Provider-reference and recent model-capability checks without launching an Agent or contacting an upstream. Unchanged assignments are preserved. Model lists refreshed in the editor are shared for five minutes; editing a Provider connection invalidates its cached capabilities. New custom models require discovery or explicit custom-model selection. Changed assignments that have not passed a recent connection check are saved with a first-Run verification notice.

Use **Check Codex role configurations** in the Codex model section for an explicit read-only connection and effective-configuration check. Identical Provider/model/effort combinations are checked once; the UI shows the current role, limits each check to 15 seconds and stops waiting after 30 seconds overall. Checking does not save settings, execute a model turn or block other settings writes. Actual Runs still verify their resolved Provider, model and reasoning effort before execution.

If a Codex process exits, its Run error retains the exit code and up to 6,000 characters of trailing, redacted stderr, including configuration errors reported before initialization. ANSI styling is removed. Existing historical Run errors are not rewritten.

Codex MCP discovery uses the same feature and memory isolation settings as app-server startup, then disables every remaining configured MCP server. Plugin-provided servers removed by isolation are not reintroduced as incomplete configuration entries. This uses the existing Codex login without changing global settings or copying credentials.

- Closing a work switch stops new claims; existing tasks finish development, review, revision and merge. Pause interrupts a task separately; cancel retains its branch, worktree and PR.
- Global/project/repository Dev limits apply together. Defaults: 4 / 4 / 2. Independent Review has a separate global two-session limit; PM activity is separate.
- New Projects inherit the software's default Agent (OMP). A Project can select OMP or Codex, and each role can inherit its global model or pin a local assignment. OMP models are initialized once from its `default`, `slow` and `advisor` roles. Existing Projects retain explicit Codex assignments. Runs fix their resolved configuration; changing settings does not rewrite history or silently substitute models.
- Normal Tasks receive one combined primary review. Complex work, rework or primary escalation requires a second, different model. Current tests, required reviews and remote revision/check evidence govern automatic merge; no additional PM merge-approval turn is needed.
- Each task uses a managed branch and worktree. The original checkout is not used for development. Dev leaves implementation files for host-owned staging, commit and formal validation. A durable finalization checkpoint lets interrupted host work resume without another Dev session. Known Git/process/environment failures pause without consuming product rework attempts; actual test/review failures still require corrections. Reviews bind both base and head revisions. The host verifies configured tests and GitHub checks before requesting squash merge; branch protection is not bypassed.
- PM owns technical decisions. Product ambiguity and unavailable external authority remain user decisions.

### Team instructions and learning

The Project page keeps the team's repository conventions, engineering practices and delivery requirements together. Edits and restores append immutable versions; each Run retains the version it used. Team text cannot change host permissions, tools, onboarding authorization or pinned-revision review. History, complete before/after comparisons, instruction suggestions and **Relearn repository conventions** stay on that page.

On onboarding or relearn, one read-only PM turn inspects tracked instruction/contribution files, templates, CI and package verification scripts (including names such as `test:browser`), recent commits and up to ten recent closed PRs. It stores a team-sourced repository block and reports what it learned. No discovered command is executed or enabled automatically. Post-merge retrospectives use one bounded call; suggestions are record-only unless the user adopts one or explicitly enables future automatic adoption.

### Compare recorded delivery outcomes

`npm run report -- --data-dir <directory> --explain` reads an existing database without starting the host or making model/GitHub calls. The original overall intervention-free rate remains a conservative lower bound. The additional **观测无干预合并率（按现有持久归因）** compares versions: confirmed merged Tasks with no intervention found by the existing durable attribution, divided by all confirmed merged Tasks for that version. It measures recorded behavior, not proof that nobody intervened: unlinked sources, missing times, unsupported provenance and sources outside existing attribution can hide interventions. Each group shows detected interventions, explicitly linked attribution gaps and a remaining-coverage warning. Missing Run versions/times stay unrecorded; mixed-version Tasks are listed separately.

Rates need at least five merges; smaller groups show counts because one Task would otherwise move the result by at least twenty percentage points. Adopted practices are labeled **未见效** only when a later governed Task's retrospective identifies the same category using real attributed interruption references. Failed, still-running or `no_rule` classifications and missing coverage remain explicit, not evidence of success. Restores inherit the target version's practices and can reinstate an earlier practice; editing its changed section stops assuming that practice still applies.

## State and recovery

`%USERPROFILE%\.phantom` is the Windows data root (`~/.phantom` on other hosts). It contains `config.json`, `phantom.sqlite`, managed `workspaces/`, image `messages/`, protected credentials, `agents/omp/sessions/` and backups. On first startup the host checks checkout-local data, creates a consistent SQLite backup and adopts authoritative referenced files. Existing dirty or paused worktrees retain explicitly recorded legacy paths; newly created worktrees use the home root. Preserve the old directory and `migration.json` rollback information until you have verified your migrated projects.

On startup, unfinished Runs become interrupted and durable recovery items are reconciled before new claims. Each Project selects automatic continuation (default) or manual continuation; user-paused work remains paused. A host watchdog stops a Run that emits no events for 20 minutes or repeats the same command result five times without file edits; that stop is an ordinary failure with an Incident. Incidents preserve redacted failure evidence and trigger one PM assessment, while product Clarifications retain their source intent and answers. Queue sends a later PM turn; Steer addresses the current one. Unknown external outcomes require evidence before retry: OMP currently cannot prove a lost steering acknowledgement through RPC history, so those requests remain uncertain. Do not delete the database as a recovery shortcut.

The UI supports Chinese and English, system/light/dark appearance, a collapsible project sidebar, a grouped Work list, role configuration, recovery actions and resource statistics. Completed PM work processes fold while questions and final answers remain visible. Use the right-side turn rail to preview and jump within the loaded conversation window; narrow windows provide a conversation outline instead. PNG/JPEG/WebP attachments have no application-imposed count or file-byte cap; image decoding retains a 25-million-pixel limit, and model backends can reject unsupported inputs. Reported Run tokens, account allowance and estimated cost are separate; absent fields remain unknown, and official account access is not billed using public API prices. Completed worktrees are removed only after verified handoff and safety checks; cleanup failures remain visible maintenance outcomes.

Settled historical Tasks with `stage=done`, explicit `completionDeliveryPending=false`, no user pause, and the exact old completion-evidence-gap diagnostic are explained as history rather than current blockers. The shared interpretation accepts only that known diagnostic (with or without its original `Error: ` prefix), without a descriptor or with the old generic `task_blocked` / `incident_paused` descriptor, regardless of the stored review-policy version. Specific and unknown diagnostic codes stay actionable: newly detected completion-evidence failures carry `completion_evidence_invalid`, even when their text matches the old reason. Board/list cards and scheduling explanations omit the historical blocker, automatic pause and pending-feedback waiting condition; details show “历史完成记录，旧验收证据不完整” / “Historical completion record; original acceptance evidence is incomplete”, the original reason and existing delivery references. Raw API records, tests, reviews, feedback, events and Incidents remain unchanged and available. These Tasks leave completion compensation, feedback polling and worktree cleanup; refresh, ticks and restart do not rewrite them or announce delivery again. Pending handoffs, user-paused work, other failures and current completion/merge evidence requirements retain their existing behavior. This classification does not resolve an existing Incident or create acceptance evidence.

Runtime/project model settings (including Provider management) and Task details load their production modules only when opened. PM input, conversation Markdown and navigation keep their initial static imports; React's shared runtime remains a static vendor chunk with Vite's normal modulepreload. The two deferred panels provide localized loading status and visible errors with retry; closing and reopening also recovers from a failed module request. Background snapshot updates preserve the mounted panel, form drafts and focus. No dependencies, compression settings or chunk warning thresholds change.

Incidents explicitly linked to those historical Tasks are also interpreted individually. Only the exact same legacy completion-gap reason in the known `sync`/`finalize` phases, without a descriptor or with the corresponding generic `incident_finalize` / PM `incident_paused` descriptor, becomes a non-blocking historical record. These records leave the current Incident action area and Task/Run warning badges without changing their stored status. Task details expose their original records, including evidence, timestamps and Run/assessment references, under “历史 Incident（保留原始记录与状态）” / “Historical incidents (original records and status)”. Different causes, specific or unknown diagnostics, unknown phases and Incidents without an explicit matching Task/Project association remain actionable, including other Incidents on the same Task. The resolution API and complete raw API history are unchanged.

## Local experience environments

Set the repository's startup command, port and validation commands in its configuration (or ask the PM). `{port}` is replaced in the startup command; `PORT` is also passed to that child process. The preview uses a separate worktree at the merged default branch. Builds/installations run locally; processes have output logs and bounded HTTP readiness checks. A busy port or unsuccessful start is shown explicitly. There is no automatic production deployment.

## Agent instructions

Role prompts define task scope, host tools, permissions and delivery contracts. Engineering methods follow the target repository's conventions and explicitly adopted team instructions. The host owns scheduling, fixed-revision verification and external effects.

## Verification

```powershell
npm test
npm run check
npm run build
npm run test:browser
npm run doctor
npm run probe
```

For a small change, run the relevant files through the same test runner, for example
`npx tsx --test tests/locale.test.ts`, or select cases with
`npx tsx --test --test-name-pattern="model normalization" tests/agent-backend.test.ts`.
The complete commands above remain the delivery checks required by the host.

`check` and the type-checking step in `build` share TypeScript's incremental state in
`.cache/typecheck.tsbuildinfo` (ignored by Git). Both commands still check the project and
return errors; TypeScript reuses unchanged inputs and checks affected files after edits.
The first check in a clean checkout is cold. Remove that cache file when measuring a cold
check; retain it when measuring the normal `check` followed by `build` sequence. Compare
the same sequence and cache state across repeated runs, including startup and cleanup time.

Browser checks serve the built `dist/` bundle (run `npm run build` after frontend edits) using a fresh headless Edge profile on Windows and isolated in-memory fixture servers on free local ports (set `PHANTOM_BROWSER_PORT` to pin the main fixture port). Independent browser suites run concurrently in separate contexts. Screenshots go to ignored `test-results/`; fixture projects never enter the real database. On other platforms install Playwright Chromium first.

The maintenance browser checks additionally serve the real `dist/` build (defaulting to fixture port 4333 when run standalone; set `PHANTOM_MAINTENANCE_PORT` to override). They verify cold/first/repeated module requests, delayed and failed chunk loads, both settings entry points, keyboard close/reopen, refreshed drafts/focus and historical Task presentation. `test-results/maintenance-network.json` records initial and accessed script URLs; `maintenance-*` screenshots cover desktop/390px, Chinese/English and light/dark states. Run `npx tsx scripts/maintenance-browser-check.ts` after a production build for this targeted check. The complete browser command also retains the existing PM typing/response checks.

`npm run doctor` runs read-only environment checks (`-- --probe` includes agent backend handshakes in a temporary directory, `-- --json` prints machine-readable JSON, and `GET /api/doctor` exposes the same report).

`npm run probe` checks OMP by default; use `-- --agent codex` for Codex. Adding `--turn` makes metered model calls to verify a response and session recovery across process restart in a temporary directory, without repository writes.

`npx tsx scripts/pm-smoke.ts` makes one metered PM call with the real role prompt and registered host tools, using a temporary project without repositories or GitHub writes.

Tests use real temporary Git repositories, commits, worktrees and test commands, with model/GitHub boundaries simulated for lifecycle scenarios. Passing them does not prove a real GitHub merge under your account's branch protection. Actual remote lifecycle acceptance requires a repository explicitly connected and authorized by its owner.

## MVP boundaries

Single user, loopback-only local service, trusted repositories, Windows and Linux execution. Default Git worktrees do not provide container-level isolation against hostile repository code; enable per-repository **Docker container** sandboxing (and **Require container sandbox for Auto maintenance**) when container-level command isolation is required. OMP, Codex, Claude Code, and ACP harnesses are supported; cloud workers, multi-user access and automatic production deployment are outside this implementation. Arbitrary project stacks need valid commands; unsupported model/permission states are surfaced explicitly.
