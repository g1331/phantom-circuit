# Multi-harness BYOS runtime, scoped host MCP, control-plane convergence, and execution sandboxes

Status: Implemented across the host runtime, Store, HTTP API, shared contract tests, and
Workbench/Runtime Settings UI. Live read-only capability probes cover OMP, Codex, Claude Code,
ACP, and Docker sandbox availability; an end-to-end live GitHub PR delivery run using Claude Code
remains optional and pending an explicit user-authorized live run.

## Context

ADR 0019 established Phantom Circuit's event-driven workbench across M1 (explicit Issue intake),
M2 (persistent owners, dynamic collaborations, and execution profiles), and M3 (versioned
proactive maintenance rules for Issues and default-branch CI). As those channels converged, four
architectural limits needed a single coherent design:

1. **Multi-harness BYOS execution**: Users hold existing subscriptions across multiple agent CLIs
   and accounts (Codex, OMP, Claude Code, and ACP-compatible agents such as OpenCode). Hard-coding
   one singleton backend per CLI prevents multi-account isolation and forces every backend to invent
   bespoke host-tool plumbing.
2. **Scoped host tool transport**: Every backend must invoke the same host-governed actions (task
   creation, clarification, revision, delegation, incident settlement, review submission) under
   per-Run role, repository, pause, and owner-epoch fencing—without copying harness credentials or
   exposing ambient MCP servers.
3. **Control-plane authority & audit convergence**: Web requests, M1 Issue commands, M2 follow-ups,
   and M3 Issue/CI auto-maintenance share pause, repository authorization, maintenance authority,
   recovery, and uncertain-reply reconciliation semantics. Scattered checks risk drift or silent
   resumption of user-paused work.
4. **Repository execution isolation**: Git worktrees isolate branches and files, not host
   processes, credentials, or networks. Repositories running proactive `auto` maintenance need an
   opt-in, fail-closed container execution boundary.

## Decisions

### 1. Driver Kind vs. Harness Instance (T3 Code-inspired BYOS)

Separate the protocol driver from user-configured runtime instances (`src/shared/harnesses.ts`,
`src/server/store-harnesses.ts`, `src/server/harness-registry.ts`):

- **`HarnessDriver`**: Fixed protocol drivers (`omp`, `codex`, `claude`, `acp`).
- **`HarnessInstance`**: Durable user-managed instances (`id`, `name`, `driver`, `enabled`,
  `builtIn`, `binaryPath`, `args`, `configDir`, `env`, `authMode`, `lastProbe`). Built-in default
  instances (`harness-omp`, `harness-codex`, `harness-claude`) seed once per Store without
  overwriting edits or resurrecting deleted instances.
- **Zero-credential-copy multi-account isolation**: Each instance can specify an explicit
  `configDir` mapped at launch to the driver's native profile directory (`CODEX_HOME`,
  `CLAUDE_CONFIG_DIR`, `OMP_CODING_AGENT_DIR` / `PI_CODING_AGENT_DIR`, `ACP_CONFIG_DIR`). Users
  authenticate directly with the external CLI (`authMode: 'native_subscription'`) or a local Codex
  Provider (`custom_provider`). `harnessCreateSchema` / `harnessPatchSchema` (`src/server/schemas.ts`)
  reject unsafe binary paths and forbid credential, proxy, or loader-hijack variables in
  `HarnessInstance.env`.
- **Native `ClaudeCodeBackend` (`src/server/claude.ts`)**: Runs the local `claude` CLI in
  headless stream-json mode (`-p --output-format stream-json --verbose`), binds real persisted
  sessions via `--session-id` / `--resume` / `--fork-session`, enforces read-only vs. writable
  built-in tool sets (`--allowedTools` / `--disallowedTools`), and attaches Phantom Circuit's
  scoped host MCP server with `--strict-mcp-config`.
- **Vendor-agnostic `AcpBackend` (`src/server/acp.ts`)**: Speaks Agent Client Protocol JSON-RPC
  2.0 over stdio (`initialize`, `session/new`, `session/load`, `session/prompt`, `session/cancel`)
  for agents such as `opencode acp`. Host `fs/*` callbacks enforce canonical workspace path and
  symlink/junction confinement, and `session/request_permission` enforces the Run's read-only vs.
  writable contract.
- **Cross-harness execution profiles & 409 delete protection**: `ExecutionProfile` optionally pins
  `harnessId` alongside `agentKind`. Editing a harness's launch settings invalidates only cached
  coordination threads targeting that harness, preserving active/historical Runs and pinned Task
  owners. `assertHarnessUnused` rejects `DELETE /api/harnesses/:id` with HTTP 409 whenever a
  harness is referenced by any global/project execution profile, active Run, unfinished Task owner,
  or unfinished Collaboration.
- **Shared conformance suite**: `tests/harness-contract.test.ts` verifies all four drivers
  (`Codex`, `OmpBackend`, `ClaudeCodeBackend`, `AcpBackend`) against the same `AgentBackend`
  contract (`start`, `probe`, session/turn execution, `stop`/`dispose`, and `configDir` isolation).

### 2. Shared loopback Scoped Host MCP Server & Thin-Host Delegation Boundary

Expose host commands to MCP-capable harnesses through one loopback-only server owned by `Engine`
(`src/server/mcp-host.ts`, `scripts/mcp-stdio-bridge.mjs`):

- **Loopback Streamable HTTP (`McpHostServer`)**: Listens strictly on `127.0.0.1:0` (skipping
  WHATWG Fetch restricted ports) with Host and Origin validation (`127.0.0.1`, `localhost`,
  `[::1]`, `host.docker.internal`) and protocol version `2025-03-26`.
- **Per-Run scoped grants**: Each Run receives an ephemeral 256-bit bearer token verified with
  `timingSafeEqual`, bound to `{ runId, role, projectId, taskId, repoId, ownerEpoch }` and an
  exact tool allow-list. Immediately before every `tools/call`, `verifyScope()` re-validates that
  the Run has not been revoked, paused, or fenced by Task reassignment. Tokens are revoked
  immediately on Run finish or abort, and tool outputs are redacted before returning.
- **Zero-dependency stdio bridge (`scripts/mcp-stdio-bridge.mjs`)**: Connects stdio-only MCP/ACP
  clients to the loopback HTTP endpoint using ephemeral `PHANTOM_MCP_URL` and `PHANTOM_MCP_TOKEN`
  environment variables, validating that the URL targets a local loopback host only.
- **Thin-host vs. harness-native subagent boundary**: Phantom Circuit stays a thin, auditable
  control plane owning task authority, git staging/commits, fixed-revision validation, independent
  review, merge authorization, and outbound platform replies. Harnesses may execute work either
  through host-tracked M2 collaborations (`delegate_work`) or natively inside the harness;
  `summarizeTaskDelegation` records `host_collaborations` vs. `harness_native` on control-plane
  receipts without mutating existing M2 `Collaboration` records.

### 3. Control-Plane Convergence

Consolidate authorization, pause/hold transitions, recovery gating, and project-wide auditing into
`src/server/control-plane.ts` and `src/shared/control-plane.ts`:

- **Single work/message authority evaluator**: `evaluateWorkAuthority` and
  `evaluateMessageAuthority` enforce deterministic precedence across Web, M1, M2, and M3 work:
  1. Individual `Task.pausedByUser === true` (unless explicitly ignored by a direct user action)
  2. Project existence and team `Project.admissionPaused` (for external/maintenance work)
  3. Repository existence and `Repo.authorized`
  4. `Task.maintenanceOrigin` rule version, scope, and freshness revalidation at phase
     (`assess`, `create`, `continue`, `external_write`)
- **Unified hold handling (`applyAuthorityHold`)**: Converts authority, pause, sandbox, and abort
  outcomes into durable host holds without generating spurious Incidents and without overwriting
  `pausedByUser: true`.
- **Recovery gate (`canHostAutoRecoverTask`)**: Guarantees `startup_recovery`, `team_resume`, and
  other non-user host continuations never lift `pausedByUser: true` and always recheck
  `evaluateWorkAuthority(..., 'continue')`.
- **Privacy-safe unified read model (`GET /api/projects/:id/control-plane`)**: Projects one bounded
  `ControlPlaneSnapshot` containing summary counts (`attentionCount`, `activeWorkCount`,
  `uncertainReplyCount`, `activeRuleCount`, `deliveredCount`, `admissionPaused`), actionable
  `attention` items (open clarifications, uncertain replies with one-click `reconcileAction`,
  actionable Incidents, paused/sandbox-blocked work), filterable `ingress` across all five channels
  (`web`, `github_issue_command`, `github_follow_up`, `maintenance_issue`, `maintenance_ci`) and
  six verdicts (`accepted`, `no_action`, `refused`, `held`, `pending`, `unavailable`), unified
  outbound `replies` (M1 + M2 + M3), and fixed-revision delivery `receipts`. Raw external bodies
  are excluded from the control-plane snapshot and continue to load on demand via existing detail
  endpoints.

### 4. Pluggable Execution Sandbox (`worktree` vs. `docker`)

Add per-repository execution sandbox policies (`src/shared/sandbox.ts`, `src/server/sandbox.ts`,
`GET /api/sandbox/probe`, `PUT /api/repos/:id/sandbox`):

- **Policy model**: Each `Repo` stores an optional `sandboxPolicy` (`mode: 'worktree' | 'docker'`,
  `requireForAuto?: boolean`, `docker?: { image, network: 'none' | 'bridge', memoryLimit?,
  cpuLimit?, readOnlyRoot?, extraEnvKeys? }`). Default remains `worktree` with
  `requireForAuto: false`, preserving zero overhead for existing repositories.
- **Read-only probe**: `probeSandboxes` (`GET /api/sandbox/probe`) checks host worktree support
  and `docker version --format '{{.Server.Version}}'` on both Windows and Linux, reporting Docker
  availability and errors truthfully without blocking configuration saves.
- **Hardened container arguments (`buildDockerRunArgs`)**: Launches containers with `--rm --init
  --cap-drop=ALL --security-opt=no-new-privileges --network <none|bridge>`, optional `--memory`,
  `--cpus`, and `--read-only --tmpfs /tmp:rw,noexec,nosuid,size=256m`, mounting only the single
  canonicalized task worktree at `/workspace:<rw|ro>`. Mount validation rejects symlinks/junctions
  and blocks host home directories, AppData, `~/.ssh`, `~/.config/gh`, `.phantom` roots/subtrees,
  and bare `.git` mirrors. Host `process.env` is never forwarded wholesale; `FORBIDDEN_SANDBOX_ENV_KEYS`
  blocks credentials, tokens, daemon sockets, and loader-injection hooks. When host MCP is attached,
  loopback URLs rewrite to `host.docker.internal` (with `--add-host=host.docker.internal:host-gateway`
  on Linux).
- **Fail-closed admission**: `checkAutoSandboxPolicy` and `assertSandboxForExecution` enforce two
  explicit hold codes (`sandbox_required_for_auto`, `sandbox_unavailable`, HTTP 409). When
  `requireForAuto` is enabled on a repository still in `worktree` mode, or when `mode === 'docker'`
  and Docker is unavailable, execution fails closed into an inspectable hold rather than silently
  falling back to unisolated host execution.

## Consequences

- Users can connect multiple local CLI accounts (Claude Code, Codex, OMP) and ACP agents under
  **Runtime settings -> Team and runs -> Agent Harnesses (BYOS)**, probe them read-only, and bind
  any enabled harness instance in **Execution profiles** without copying credentials.
- Repository owners can configure **Execution sandbox** policies under **Settings -> Repositories
  and delivery**, inspect live Docker availability, and require container isolation for proactive
  auto maintenance fail-closed.
- The **Control plane** view in the Workbench gives one auditable surface for attention/decisions,
  cross-channel ingress verdicts, unified outbound reply reconciliation, and fixed-revision
  delivery receipts while keeping Chat compact and secondary.
- Existing `omp` and `codex` workflows, legacy profile bindings, M1/M2/M3 routes, and host merge
  gates remain intact without introducing a second work scheduler.
