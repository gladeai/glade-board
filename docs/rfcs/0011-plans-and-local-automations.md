---
stage: accepted
---

# RFC 0011: Plans and Local Automations

## Summary

Introduce a typed **Plan substrate** and supervisor-hosted **Local Automations** runtime across `@gladeai/glade-board-protocol`, `@gladeai/glade-board`, `glade-worker`, and Workbench. Instead of scattering recurring agent workflows across per-machine `launchd` plists, ad-hoc cron jobs, local lockfiles, and ambient host credentials, `glade-board` separates **standing authorization** (`PlanTemplate`) from **per-run execution** (`Execution Plan`) and **single-use follow-up escalations** (`Proposed Plan`). All Plan frames live in a dedicated `glade-plan` protocol namespace (`glade-plan.*@1` via [RFC 0004](0004-board-protocols.md)'s `defineProtocol`, keeping `glade@1` and `glade-desktop@1` immutable), and local confirmation flows strictly through [RFC 0008](0008-lease-bound-desktop-grants-and-human-handoff.md)'s mode-`0600` `control.sock` IPC boundary.

Four load-bearing architectural decisions organize the design:

- **Non-interactive unattended runs with single-use escalations:** Unattended automations never pause mid-turn for human approval (`interactiveApproval: 'deny'`). When a run encounters work beyond its standing template, it gathers evidence within baseline scopes, finishes cleanly, and emits a single-use `Proposed Plan` without widening its standing template.
- **Unified presentation and correlation, never unified authority:** Workbench generalizes its local approval inbox behind a pluggable `PlanSource` model and a tiered top-bar **Approvals & Plans tray**, sharing one visual grammar (Verified Principal Header, Two-Part Seal, and 4-part `Intent` / `Work` / `Access` / `Enforcement`) while leaving enforcement, drift preflight, and confirmation strictly with each underlying substrate.
- **Honest three-tier `Enforcement`:** Every template and proposal declares one variant of `host-narrowed | browser-origin | scb-sandbox`, labeling same-user harness narrowing plainly in Slice 1 and upgrading to `vercel-labs/guest-sandbox` microVMs plus **Sandbox Credential Binding (SCB v0.1)** in Slice 2.
- **Approval separated from execution:** Local human approval records intent only; fresh local and remote preflight checks run immediately before dispatch (failing closed with `effects_changed` on drift), feeding a discriminated `Proposed Plan` execution union (`delegation` in Slice 1, non-LLM `deterministic` actions in Slice 2).

Today, recurring local agent tasks force a broken choice between unmonitored LaunchAgents with ambient credentials and headless runs that stall invisibly waiting on interactive prompts:

```toml
# Before: per-machine cron / LaunchAgent, ambient host credentials, local JSON state,
# no overlap lock across peers, and silent drift whenever a prompt or repo file changes.
# 0 7 * * 1-5 claude -p "$(cat ~/scripts/audit-prompt.txt)" --dangerously-skip-permissions
```

After this RFC, automations live as declarative TOML definitions backed by digest-pinned `PlanTemplate` approvals, declared `[[inputs]]` with explicit missing-input policy, linear deterministic `[[pre_steps]]` and `[[post_steps]]` with per-step credential isolation, lease-fenced scheduling, and single-use `Proposed Plan` escalations:

```toml
# After: .glade/automations/nightly-dependency-audit.toml (digest-pinned, non-interactive)
schema = 1
slug = "nightly-dependency-audit"
project = "acme/web"

[schedule]
cron = "0 7 * * 1-5"
timezone = "America/Los_Angeles"
missed_window = "2h"

[policy]
interactive_approval = "deny"

[enforcement]
tier = "host-narrowed"        # Slice 1; upgrades to "scb-sandbox" in Slice 2
colleague = "work-claude"
workspace_mode = "worktree"

[access]
workspace = "worktree-write"
credentials = []              # Elevated pushes/PRs emit a single-use Proposed Plan
```

## Motivation

Developers already use coding agents to handle recurring operational and maintenance work: weekday morning briefings, scheduled dependency and lockfile audits, repository hygiene checks, or periodic billing and deployment verification. Yet running those workflows reliably across a workstation fleet today forces operators out of `glade-board` and back into brittle machine-local scripts: macOS `launchd` plists or cron entries, ad-hoc local JSON status files, PID lockfiles, and single-machine status popovers.

That homegrown layer fails on four fronts at once:

1. **No coherent authority boundary.** Unattended runs currently force an untenable binary. Either the script invokes a harness with blanket ambient host credentials and permissive flags (`--dangerously-skip-permissions`, `danger-full-access`, unscoped shell tokens), in which case editing a prompt file or pulling a repository commit silently widens what executes at 7:30 AM, or the script runs under conservative defaults and stalls invisibly mid-turn waiting for an interactive approval prompt when no human is at the keyboard.
2. **No cross-machine visibility or overlap fencing.** A `launchd` job running on a laptop leaves no durable run ledger on the Board, cannot coordinate with a second workstation running the same schedule, and degrades into stale lockfiles or catch-up storms when a laptop wakes from sleep.
3. **No structured path from routine observation to elevated action.** Most valuable scheduled jobs are 95% read-only observation and 5% occasional remediation. Today, there is no way for a read-only background run to prepare verified evidence (such as a tested patch in an isolated worktree) and hand a bounded, single-use escalation back to the operator's inbox without permanently widening the scheduled job's standing permissions.
4. **Fragmented approval surfaces and top-bar alert fatigue.** Operators increasingly juggle authority requests from multiple substrates: local `glade-board` browser grants ([RFC 0008](0008-lease-bound-desktop-grants-and-human-handoff.md)), local automations and follow-up proposals, and external hosted cloud automations. Meanwhile, Workbench's top bar already sits next to a permanently amber `FleetBar` warning count that mixes broken targets with ambient quota and optional launcher probes. Adding a calm Plans attention surface without consolidating approvals and quieting non-actionable fleet noise would bury real consent requests.

Meanwhile, `glade-board` has already built almost every piece of the underlying runtime needed to solve this cleanly. `packages/glade-board/src/supervisor.ts` runs a persistent login supervisor with health probing and `sweepPersistedClaims()`; `packages/glade-board/src/worker.ts` enforces fenced `HeldBoardTask` claim leases; [RFC 0004](0004-board-protocols.md) provides typed, versioned Board protocols (`defineProtocol`) with strict namespace isolation; [RFC 0009](0009-host-session-and-local-resource-lifecycle.md) manages warm-until-settled worktrees and portable checkpoints; [RFC 0010](0010-agent-mcp-session-tools.md) hardens multi-signal delegated-worker fencing; and [RFC 0008](0008-lease-bound-desktop-grants-and-human-handoff.md) already ships the local-only mode-`0600` confirmation socket (`control.sock`), fsynced `DesktopAuditWal`, `checkLocalDesktopConfirmation()`, and Workbench's `DesktopTray.svelte` / `DesktopHandoffPanel.svelte` with its Two-Part Seal and verified-versus-untrusted provenance separation.

What is missing is the **Plan substrate** itself: a first-class separation between standing authorization (`PlanTemplate`), per-run execution (`Execution Plan`), and single-use follow-up escalations (`Proposed Plan`), paired with a supervisor-hosted scheduler and a tiered Workbench Approvals & Plans tray.

### Relationship to Stage 0 idea `plan-board-delegated-approvals`

This RFC builds directly on and **supersedes the Plan provenance and approval-surface portion** of [ideas/plan-board-delegated-approvals.md](ideas/plan-board-delegated-approvals.md). Where that Stage 0 sketch linked an external Plan surface to Board threads via `{ planRef, planDigest }` and inventoried per-host enforcement flags, RFC 0011 promotes the Plan itself into a typed `glade-plan.*` Board protocol with explicit `PlanTemplate` / `Execution Plan` / `Proposed Plan` lifecycles, honest three-tier enforcement, and local-only `control.sock` confirmation. The other half of that Stage 0 idea (ephemeral mid-turn `attention-request` notifications for stalled *interactive* delegated turns) remains cleanly orthogonal and can project into the same tiered tray when promoted separately, while unattended automations under RFC 0011 strictly refuse mid-turn HITL pauses (`interactiveApproval: 'deny'`).

## Guide-Level Explanation

Four conceptual distinctions organize the architecture. Keeping them explicit avoids silent privilege creep, prevents false security claims, and allows local automations, RFC 0008 desktop grants, and external cloud automations to share one human mental model without blurring trust boundaries.

### Standing `PlanTemplate`, per-run `Execution Plan`, and single-use `Proposed Plan`

Inspired by [Vercel's public Plan contract](https://vercel.com/blog/how-vercel-agent-accesses-production-safely), RFC 0011 splits every automated workflow into three distinct artifacts rather than conflating a schedule, its permissions, and its outputs:

1. **Automation and standing `PlanTemplate` (`kind: 'template'`).** An **Automation** is a declarative local or repository TOML file defining triggers (cron, manual, or Slice 3 Board events), deterministic `pre_steps`, and an optional agent or deterministic workload. Local TOML files plus `supervisor.ts` are the authoritative Automation engine; `@vercel/board`'s `automations/*` channels serve strictly as the cross-machine visibility mirror and singleton overlap ledger. Compiling an automation produces an immutable **`PlanTemplate`**: the standing bundle of schedule, budget caps, work, requested `Access`, `Enforcement` tier, and canonical `definitionDigest` authorizing future runs. Templates **never mutate in place** and **never execute directly**. Editing an automation file produces a new `pending` template revision rather than silently rewriting an approved one.
2. **Per-run `Execution Plan` (`kind: 'execution'`).** Every triggered run spawns a 1:1 **`Execution Plan`** bound to one approved `PlanTemplate` digest and one overlap claim (a singleton Board lock task for coordinated schedules, or a local lockfile for offline single-machine schedules). It records deterministic `pre_steps` outcomes, bounded agent turn results, secret-free enforcement telemetry, and run status (`running` | `ok` | `degraded` | `failed` | `auth_required` | `skipped_overlap`). Ordinary quiet runs stay in the **Automations ledger** (queried via `glade-board plan` CLI and the Board inspector in Slice 1) and never trigger an approval badge.
3. **Single-use `Proposed Plan` (`kind: 'proposed'`).** Unattended runs execute strictly non-interactively (`interactiveApproval: 'deny'`). **An unattended automation must never pause mid-turn waiting for a human to click Approve.** When a run discovers useful work beyond its standing `PlanTemplate` (such as pushing a branch and opening a PR, applying an incident remediation, or writing to an external service outside baseline scope), it gathers evidence within its standing scopes, checkpoints its worktree, finishes cleanly, and emits a single-use **`Proposed Plan`** into the Approvals & Plans tray. The protocol schema also supports interactive delegated turns (`origin.kind === 'agent'`) emitting the same `Proposed Plan` shape on their delegation thread; Slice 1 ships automated runs (`origin.kind === 'automation'`) as the first producer.

Approving a `Proposed Plan` authorizes **at most one execution** (concurrent or repeated starts fail closed with a conflict error) and **never widens the standing `PlanTemplate`**. Tomorrow morning's scheduled run still executes with the original minimal standing scope.

#### Strict `definitionDigest` pinning in v1

Silent prompt, schedule, budget, or script drift is the primary supply-chain failure mode of recurring automations. If a repository commit modifies `.glade/automations/nightly-dependency-audit.toml` or its referenced prompt to tighten the cron cadence to every minute, raise spend limits, add a `pre_steps` command, or steer the prompt to exfiltrate local files, the next scheduled tick must not execute unreviewed changes under yesterday's approval.

In v1, **every `PlanTemplate` enforces strict `definitionDigest` pinning** covering every field in the normalized definition that can change execution behavior, scope, or cost (the canonical field list is specified in Reference Section 1). Any edit changes `definitionDigest`, moves the template to `pending`, and pauses scheduled ticks until a human explicitly re-approves the new digest over local `control.sock`. By contrast, toggling a schedule's `enabled` state lives in local approval metadata outside `definitionDigest`, so pausing and resuming an already-approved automation never invalidates its approval and never approves a `pending` template.

Local workstations intentionally keep human-only `control.sock` re-approval even for read-only templates in Slice 1. Under `host-narrowed`, a same-user harness still shares OS-user visibility into the host filesystem, so an unreviewed prompt edit on a read-only template is not risk-free until Slice 2's `scb-sandbox` hard containment arrives (see [Future Possibilities](#future-possibilities)).

### Unifying presentation and correlation, never authority

Three distinct UI terms stay strictly separate throughout this RFC and Workbench:

- **Unified Plan Inbox** is the underlying `PlanSource` aggregation model in Workbench that collects pending authority items across local and optional external substrates.
- **Approvals & Plans tray** is the top-bar floating surface evolved from `DesktopTray.svelte` and `DesktopHandoffPanel.svelte` that renders Unified Plan Inbox items in three non-interleaved urgency tiers (keeping Workbench's workstream radar band `Needs attention` in `SidebarRail.svelte` / `radar.ts` dedicated to delegation threads rather than mixing consent prompts into thread lists).
- **Automations ledger** is the run history and schedule status for approved automations, surfaced via `glade-board plan` CLI and the Board inspector in Slice 1 (with currently running automations shown in a zero-badge active strip inside the tray, matching how active browser sessions render today).

Inside the **Approvals & Plans tray**, authority items organize into three explicit urgency tiers:

1. **Tier 1 (`live-blocking`) — pinned at top, auto-opens tray:** Active RFC 0008 `browser-origin` sign-in handoffs (`Continue in Chrome`) and live browser permission requests where a running agent is stalled waiting on the operator right now.
2. **Tier 2 (`pending-plan`) — calm count badge, never auto-opens:** Single-use `Proposed Plan` escalations awaiting Approve/Deny, `auth_required` reconnect prompts, `PlanTemplate` re-approvals after an edit to an already-enabled automation, local `source: 'local'` templates awaiting initial approval, and read-through external cloud plans. Quiet or scheduled future runs never appear in Tier 2.
3. **Tier 3 (`standing-discovered`) — zero badge, collapsed footer:** Saved standing browser permissions alongside newly discovered dormant repository automations (`.glade/automations/*.toml` under *"Discovered in repos"*). Newly cloned repositories stay completely quiet until the operator opens the footer to inspect and opt in.

Across all three tiers, every authority card renders using the same three visual invariants:

1. **Verified Principal Header:** Visually separates broker-derived facts (automation slug, repository/project, machine, enforcement tier, exact target branch/HEAD or origin, template digest) from untrusted agent prose (rendered inside a visually fenced quote block labeled as an unverified agent note, matching `DesktopHandoffPanel.svelte`'s `req.untrustedAgentReason`).
2. **Two-Part Seal:** Preserves RFC 0008's compact Authority-versus-Credential visual grammar: an outer **Authority ring** indicating standing, single-use, pending, or active-grant state, and an inner **Credential dot** distinguishing secret-free, local-narrowed, browser-persona, SCB-bound, or external-opaque custody.
3. **Four-Part Plan Grammar (`Intent` / `Work` / `Access` / `Enforcement`):** Every card answers the same four human review questions in the same order: *why* the plan exists (`Intent`, fenced prose), *what exact actions or diff* it will run (`Work`, verified commands/diffstat/checkpoint), *what scopes and credentials* it touches (`Access`), and *how honestly and strongly* those bounds are enforced (`Enforcement`).

Crucially, **unifying presentation never unifies authority**:

> **Workbench unifies presentation and correlation; each execution substrate remains sole authority for enforcement, drift preflight, and confirmation.**

Local `glade-board` automations, `Proposed Plans`, and RFC 0008 desktop grants confirm exclusively through the local supervisor's mode-`0600` `control.sock`. External cloud substrates, exemplified in Slice 1 by an optional read-only CLI adapter for a hosted Plan-based automations service (`cloud-automations-cli`), plug into Workbench through the `PlanSource` interface as read-through projections. An external card renders in Tier 2 and links out to its own authoritative confirmation surface (the provider's web dashboard or CLI), with **zero cloud token custody in Workbench** and strict archive/privacy isolation (external cards never fabricate Board `SessionRef`s in `radar.ts` and never write frames to `@vercel/board`).

### Honest three-tier `Enforcement` (`host-narrowed` | `browser-origin` | `scb-sandbox`)

Extending RFC 0008's honesty invariant, RFC 0011 refuses to label a same-user CLI wrapper as a hard OS sandbox. Every `PlanTemplate` and `Proposed Plan` declares one variant of a discriminated three-tier `Enforcement` union, and CLI output, Board frames, and Workbench cards render the exact tier transparently:

| Tier | Slice | Mechanism | What It Genuinely Enforces | Honest Boundary |
| --- | --- | --- | --- | --- |
| `host-narrowed` | Slice 1 | Host-side harness execution with compiled harness-native allowlists (`claude --tools` / `--allowedTools`, `codex -a never exec --sandbox read-only\|workspace-write`, extended `glade-worker google run` settings), deterministic `pre_steps` with scrubbed ambient tokens, and optional short-lived per-schedule scoped API session tokens when available | Tool and workspace narrowing against ordinary agent mistakes, non-interactive execution (`interactiveApproval: 'deny'`), lease-fenced lifetime, budget/turn caps, and structured audit frames | Explicitly labeled **narrowed, not hard-sandboxed**: `access.network` / `allowedHosts` is declared review intent (not host-enforced L7 egress filtering except where a harness disables network for `network = "none"`), and a same-user shell-capable harness plus repo build files (`package.json`, `.npmrc`, git hooks) still run under the operator's OS account |
| `browser-origin` | Slice 1 | Composes directly with [RFC 0008](0008-lease-bound-desktop-grants-and-human-handoff.md)'s dedicated-profile `browser-origin` standing grants (private-pipe Chrome + CDP `Fetch` origin fence) | Origin-scoped background web observation using named browser personas without stealing focus, terminated deterministically on run exit or lease loss | Unattended runs remain non-interactive: encountering a login/Touch ID wall terminates cleanly as `auth_required` or emits a `Proposed Plan` rather than blocking on a mid-turn handoff unless triggered interactively |
| `scb-sandbox` | Slice 2 | Hard microVM and network-edge containment backed by `vercel-labs/guest-sandbox` + **Sandbox Credential Binding (SCB v0.1)** (`@scb/core`, `vercel-labs/sandbox-credential-binding`) | `git`, `gh`, `pnpm`/`npm`, untrusted-repo `pre_steps`, and arbitrary CLI scripts run inside an isolated guest VM holding **zero raw secrets** (opaque placeholders substituted at the host egress proxy with `scb.l7_rules`, `scb.companion`, permanent `SCB-09` tombstone revocation, and secret-free `ScbProxyRequestSummary` telemetry) | Hard containment boundary against both prompt injection and arbitrary shell execution inside the guest |

Modeling all three tiers explicitly lets operators adopt local automations immediately in Slice 1 on workflows that need local worktrees or authenticated browser personas, while upgrading security-sensitive or credential-bearing automations to hard `scb-sandbox` isolation in Slice 2 without changing the Plan protocol or Workbench UX.

### Separating Approval from Execution, and the `Proposed Plan` execution union

Clicking **Approve** on a `Proposed Plan` is never the same event as completing the underlying action. Conflating approval and execution hides dispatch errors, makes retries unsafe, and lets a stale approval execute against drifted repository state.

RFC 0011 keeps them strictly distinct:

1. **Approval (`glade-plan.decision@1`):** Recorded locally via `control.sock` + fsynced WAL and mirrored to the owner-only `plans/control` channel, binding `(proposalId, proposalDigest, decision, confirmationSurface, brokerNonce)`. Here **`proposalDigest`** pins the entire `GladePlanProposalV1` presented to the human (including untrusted `intent` and `execution.prompt`), while **`effectsDigest`** pins only the semantic execution payload (`work + access + enforcement + preflight + execution`). Approval records human intent; it never claims the action succeeded.
2. **Fresh local preflight immediately before dispatch:** After local approval lands and before starting any worker or command, the supervisor runs a fresh preflight against live local and remote state: verifying target branch and `HEAD` OID (including a fresh `git ls-remote origin <branch>` check when a remote branch is configured), `workspace` / `allowed_domains` policy ceilings in `targets.toml`, `effectsDigest` integrity, and credential readiness. If `origin/main` moved or the underlying repository/template drifted while the card waited in the tray, preflight **fails closed with `effects_changed`** and records a refused `glade-plan.execution@1` rather than executing blindly against moved state.
3. **Execution (`glade-plan.execution@1`) over a discriminated union (`delegation` | `deterministic`):**
   - **`delegation` (Slice 1):** Dispatches a single-use, lease-fenced `glade-board` worker turn with the newly approved `Access` and `Enforcement` envelope. If approved within RFC 0009's `24h` warm worktree window, execution reuses the pinned worktree directly; if approved later (within the `7d` proposal TTL), it cold-hydrates from the portable Git checkpoint bundle.
   - **`deterministic` (Slice 2):** Executes a declared non-LLM action step (for example, an exact `git push`, `gh pr create` / `gh pr merge`, or scoped HTTP call inside `scb-sandbox` or a verified local runner) with **zero second LLM turn**, honoring the principle that the same Plan approval and enforcement runtime works identically with or without an LLM in the loop.

### Walking through `nightly-dependency-audit`

To see how every piece fits together across quiet days, escalations, drift, and operational faults, trace a concrete automation: `nightly-dependency-audit` on `acme/web`, scheduled at `0 7 * * 1-5` (`America/Los_Angeles`) with `missed_window = "2h"`.

```toml
# .glade/automations/nightly-dependency-audit.toml (source = "repository")
schema = 1
slug = "nightly-dependency-audit"
project = "acme/web"
title = "Nightly dependency audit"
coordination = "board"        # "board" (fleet singleton lock) | "local" (single-machine lockfile)

[schedule]
cron = "0 7 * * 1-5"
timezone = "America/Los_Angeles"
missed_window = "2h"

[policy]
interactive_approval = "deny"
max_turns = 12
max_budget_usd = 1.50

[enforcement]
tier = "host-narrowed"        # Slice 1; upgrades cleanly to "scb-sandbox" in Slice 2
colleague = "work-claude"
workspace_mode = "worktree"   # pins warm RFC 0009 checkout for 24h when emitting a Proposed Plan

[access]
workspace = "worktree-write"
network = "read-only-egress"  # declared intent in Slice 1; proxy-enforced in Slice 2
allowed_hosts = ["github.com", "registry.npmjs.org"]
credentials = []

[[pre_steps]]
id = "fetch"
command = ["git", "fetch", "origin", "main"]

[[pre_steps]]
id = "audit"
command = ["pnpm", "audit", "--json"]
continue_on_nonzero = true
skip_agent_if_exit_zero = true

[agent]
prompt_file = ".glade/automations/nightly-dependency-audit.md"
can_propose_plans = true
```

```mermaid
sequenceDiagram
    participant S as Supervisor Scheduler (supervisor.ts)
    participant W as Worker / Pre-Steps (worktree)
    participant Board as Board (automations/* + plans/control)
    participant UI as Approvals & Plans Tray (Workbench / CLI)

    Note over S,Board: Approved PlanTemplate (worktree-write, zero credentials)
    S->>Board: Claim singleton overlap task + glade-plan.trigger@1
    S->>W: Run deterministic pre_steps (git fetch, pnpm audit --json)
    alt No actionable CVEs (ordinary quiet weekday)
        W-->>S: exit 0 (short-circuit; zero LLM tokens spent)
        S->>Board: glade-plan.run@1 (status: "ok")
        Note over UI: Stays quietly in Automations ledger (zero tray badge)
    else Critical CVE found
        S->>W: Launch bounded non-interactive turn (interactiveApproval: "deny")
        W->>W: Investigate CVE, test lockfile upgrade in RFC 0009 worktree
        W-->>S: proposal-candidate.json + worktree checkpoint
        S->>S: Verify diffstat/HEAD, compute effectsDigest + proposalDigest, mint brokerNonce
        S->>Board: glade-plan.run@1 (status: "ok") + glade-plan.proposal@1 (mirror)
        S-->>UI: Tier 2 tray card (Verified Header + Two-Part Seal + 4-part Plan + fenced prompt)

        Note over UI: Human reviews at 8:15 AM and clicks Approve locally
        UI->>S: Local IPC over control.sock { proposalId, proposalDigest, brokerNonce }
        S->>S: fsync local WAL + write-ahead glade-plan.decision@1 (plans/control)
        S->>S: Fresh local preflight (local HEAD + git ls-remote origin main, policy ceiling, effectsDigest)
        alt origin/main moved while waiting
            S->>Board: glade-plan.execution@1 (status: "refused", errorCode: "effects_changed")
            S-->>UI: Fail-closed drift notice (re-run or rebase required)
        else Preflight clean (single-use claim)
            S->>W: Dispatch single-use execution (delegation Slice 1 / deterministic Slice 2)
            W-->>S: PR opened against acme/web
            S->>Board: glade-plan.execution@1 (status: "succeeded", artifacts: [prUrl])
        end
    end
```

#### 1. Ordinary quiet run

At 7:00 AM Tuesday, `supervisor.ts`'s DST-aware cron loop fires `nightly-dependency-audit`, acquires the automation's singleton overlap claim on `automations/nightly-dependency-audit`, and runs its deterministic `pre_steps`: `git fetch origin main` followed by `pnpm audit --json` with ambient cloud, git, and package tokens scrubbed from the subprocess environment (under Slice 1 `host-narrowed`, `network = "read-only-egress"` and `allowed_hosts` are recorded as declared review intent and enforced at the proxy boundary in Slice 2 `scb-sandbox`). Because `pnpm audit` exits `0` and `skip_agent_if_exit_zero = true`, the supervisor skips the LLM turn entirely, disposes the temporary worktree immediately, records `glade-plan.step@1` and `glade-plan.run@1` (`status: 'ok'`), and releases the overlap claim. Zero tokens are spent, and the quiet success stays in the Automations ledger with zero tray badge noise.

#### 2. Escalation via a single-use `Proposed Plan`

At 7:00 AM Wednesday, `pnpm audit --json` flags a critical CVE in a transitive dependency. The standing `PlanTemplate` grants isolated local worktree edits (`workspace = "worktree-write"`) with zero credentials (`credentials = []`), so the bounded non-interactive agent turn investigates the advisory in an isolated [RFC 0009](0009-host-session-and-local-resource-lifecycle.md) worktree, verifies the minimal lockfile upgrade and test suite locally, and prepares a clean patch. Pushing a branch and opening a pull request requires `contents:write` and `pull_requests:write`, authority the standing template intentionally lacks.

Rather than pausing mid-turn for approval or silently failing, the run writes `proposal-candidate.json` in its run directory and finishes `ok`. `supervisor.ts` independently verifies the worktree diffstat, checkpoint bundle, and `origin/main` base OID (`9f4c12a`), computes `effectsDigest` and `proposalDigest`, stores the pending proposal locally (minting `brokerNonce`), pins the warm worktree for 24 hours, and mirrors `glade-plan.proposal@1` to the Board. When the developer opens Workbench at 8:15 AM, a single Tier 2 card sits in the Approvals & Plans tray with a Verified Principal Header (`nightly-dependency-audit · acme/web · mac:dev-laptop`), Two-Part Seal, fenced agent `Intent` and `execution.prompt`, verified diffstat and base commit `9f4c12a` in `Work`, elevated `contents:write` + `pull_requests:write` in `Access`, and `host-narrowed` (Slice 1) / `scb-sandbox` (Slice 2) in `Enforcement`. Clicking **Approve** validates over local `control.sock`, runs fresh preflight, executes the single-use `Proposed Plan` once to push the branch and open the PR, and leaves `nightly-dependency-audit`'s standing `PlanTemplate` strictly scoped to local worktree preparation with zero credentials.

#### 3. Tricky edge cases: definition edits and `HEAD` drift

Two real-world mutations test the safety boundary immediately:

- **Editing the automation definition in git:** Suppose a teammate merges a PR editing `.glade/automations/nightly-dependency-audit.toml` or its prompt file. On the next supervisor scan, the canonical `definitionDigest` no longer matches the locally approved digest: the template transitions to `pending`, future 7:00 AM ticks pause automatically, and because this template was previously approved and enabled, a single Tier 2 re-approval card appears in the Approvals & Plans tray showing the exact diff before any unreviewed change runs.
- **Target branch drift before approval:** Suppose `origin/main` advances from `9f4c12a` to `b81e04d` while the `Proposed Plan` waits in the tray (whether for an hour or over a weekend). The broker records the human's decision (`glade-plan.decision@1`), runs fresh local preflight (including `git ls-remote origin main`), detects that `expectedHeadOid !== actualHeadOid`, and **fails closed** with `glade-plan.execution@1` (`status: 'refused'`, `errorCode: 'effects_changed'`) rather than pushing or rebasing blindly against moved upstream state.

#### 4. Operational failure modes

Five mundane operational hazards are designed into the contract from day one rather than patched later:

- **Expired credentials (`auth_required`) and declared `[[inputs]]`:** Every automation declares its external data dependencies under `[[inputs]]` (`on_missing = "required" | "optional"`, optional `needs = ["<credential>"]`). Before starting the model turn, the broker probes required credentials and evaluates `[[pre_steps]]` input health deterministically, writing a broker-owned `input-coverage.json` manifest into the run directory rather than trusting model prose to self-report gaps. If any `required` input fails or its credential is expired, the run refuses to start the LLM turn and terminates cleanly as `status: 'auth_required'` (or `status: 'failed'` for non-auth failures) with an exact reconnect URL/command, collapsing to a single updating Tier 2 card per `(automationSlug, authScope)`. A human may still explicitly authorize a one-off degraded run by passing a run-scoped input waiver (`POST /v1/plans/run { slug, waive: ["<input>"] }`), which runs immediately as `degraded` without mutating the `PlanTemplate` or inventing a `Proposed Plan`.
- **Laptop sleep and dark-wake:** If the developer's laptop sleeps through 7:00 AM and wakes at 8:15 AM (within `missed_window = "2h"`), `supervisor.ts` observes macOS wake transitions and fires **once** with zero catch-up storm across missed days. If the laptop wakes at 10:30 AM (outside `missed_window`), the missed 7:00 AM tick is recorded as cleanly skipped.
- **Overlap locking across manual and scheduled triggers:** If the developer clicks **Run now** while the 7:00 AM run still holds the automation's singleton overlap claim, the overlapping trigger fails closed as `skipped_overlap` rather than spawning two concurrent worktrees against the same schedule. Crash recovery via `sweepAutomationClaims()` reconciles orphaned claims cleanly on restart.
- **Runaway background spend or tool loops:** Per-automation `max_turns`, `max_budget_usd`, machine-level `UsageGate` caps, and repeated-tool-call circuit breakers terminate runaway background runs as `degraded` or `failed` before they burn through daily token budgets overnight.
- **Recursive automation spawning:** Automated runs cannot create, modify, enable, or approve automations, `PlanTemplates`, or `Proposed Plans`, enforced structurally via `origin.kind === 'automation'`, [RFC 0010](0010-agent-mcp-session-tools.md)'s multi-signal worker fencing, and omitting Plan approval from `glade-board mcp`.

## Reference-Level Explanation

### 1. Declarative automation definitions and approval trust boundary

#### Source of truth: local and repository TOML files

Automations are declared as version-controlled or machine-local TOML files rather than opaque mutable database rows:

- **Machine-local personal automations (`source: 'local'`):** `~/.config/agent-delegation/automations/<slug>.toml` (or `%APPDATA%\agent-delegation\automations\<slug>.toml` on Windows, honoring `XDG_CONFIG_HOME` alongside `resolveTargetsTomlPath()` in `packages/glade-board/src/targets.ts`).
- **Repository automations (`source: 'repository'`):** `<repo>/.glade/automations/<slug>.toml` discovered inside workspaces registered under `[projects.*]` in `targets.toml`.

Repository automations are **dormant by default** when first discovered in a checkout: the supervisor indexes them with `approvalState: 'pending'` and never runs a newly cloned or pulled `.glade/automations/*.toml` until the operator explicitly approves its `PlanTemplate` digest locally via `control.sock`.

#### `source` and server-derived `capabilities` model

Every projected automation carries its `source` (`'local' | 'repository'`) alongside a supervisor-derived `capabilities` object so UIs (Workbench, projected inspector, CLI) never guess which controls are valid:

```ts
export type AutomationSource = 'local' | 'repository'

export interface AutomationCapabilities {
  readonly canRunNow: boolean
  readonly canToggleEnabled: boolean
  readonly canApproveLocally: boolean
  readonly canEditScheduleInUi: boolean // false in v1 (file-owned); keeps UI forward-compatible
  readonly editHintPath?: string | undefined
}
```

#### Canonical digest and standing approval persistence

Automation TOML files use standard `snake_case` keys (`missed_window`, `workspace_mode`, `max_budget_usd`, `pre_steps`, `post_steps`, `on_missing`, `coordination`), which the supervisor normalizes to `camelCase` protocol fields (`missedWindow`, `workspaceMode`, `maxBudgetUsd`, `preSteps`, `postSteps`, `onMissing`, `coordination`) before hashing and wire serialization. The optional top-level `coordination` field (`'local' | 'board'`) defaults to `'local'` for `source = 'local'` automations and `'board'` for `source = 'repository'` automations (a single-machine user may set `coordination = "local"` explicitly on a repo automation to run offline via a local lockfile).

The supervisor computes one canonical SHA-256 hex **`definitionDigest`** using JSON Canonicalization Scheme (JCS, `RFC 8785`) over the entire normalized automation definition: `schema`, `slug`, `project`, `coordination`, `schedule` (`cron`, `timezone`, `missedWindow`, trigger kind), `policy` (`interactiveApproval`, `maxTurns`, `maxBudgetUsd`, local `UsageGate` overrides), `inputs`, `preSteps`, `postSteps`, `access`, `enforcement`, and `agent` (`canProposePlans` plus the exact bytes of `prompt_file` / inline `prompt`). Any change to those fields—including demoting a `required` input to `optional` or adding a `post_steps` command—invalidates the standing approval and moves the template to `pending`.

#### Declared `[[inputs]]`, linear `[[post_steps]]`, and machine-local `[credentials.<name>]`

Dogfooding RFC 0011 on real daily briefing automations revealed two complementary structural gaps in a `pre_steps`-only pipeline:

1. **Silent Plan deviation when an input degrades:** When a pre-step collects multiple feeds (calendars, email, issue trackers) and one fails, letting the model turn proceed anyway silently changes the Plan's epistemic guarantees—forcing downstream UIs to guess whether a quiet section meant "nothing urgent" or "source unchecked."
2. **Affordance traps when deterministic post-synthesis writes force `Bash` onto the agent turn:** Giving a pure-synthesis model turn `Bash` + database credentials solely so it can run two deterministic import/sync commands at the end violates least privilege and invites benign-but-unintended shell calls even under narrow `--allowedTools` rules.

RFC 0011 resolves both cleanly inside the linear `pre_steps -> agent -> post_steps` pipeline without introducing a general workflow DAG or parked/stageable run state:

```toml
# Portable repository automation (.glade/automations/morning-prep.toml)
[[inputs]]
id = "personal-gmail"
label = "Personal Gmail"
on_missing = "required"          # "required" (fail closed before LLM) | "optional" (record degraded)
needs = ["personal-gmail-readonly"]

[[inputs]]
id = "personal-calendar"
label = "Personal Calendar"
on_missing = "required"
needs = ["personal-calendar-readonly"]

[[inputs]]
id = "notion-meetings"
label = "Notion Meetings"
on_missing = "optional"
needs = ["work-kit"]

[[pre_steps]]
id = "gather-inputs"
command = ["node", "app/scripts/morning-prep-inputs.ts", "--output", "scratch/morning-prep-inputs.json"]
credentials = ["work-kit", "personal-gmail-readonly", "personal-calendar-readonly", "daily-neon"]
coverage_file = "scratch/morning-prep-inputs.json"

[agent]
# Pure synthesis: zero Bash, zero network, zero credentials.
# Writes structured artifact to $GLADE_RUN_DIR/brief.json (or workspace scratch path).
allowed_tools = ["Read", "Write"]

[[post_steps]]
id = "import-brief"
command = ["node", "app/scripts/daily-store.ts", "brief", "import", "$GLADE_RUN_DIR/brief.json", "--inputs", "scratch/morning-prep-inputs.json"]
credentials = ["daily-neon"]
run_if = "agent_ok"              # "agent_ok" (default) | "always"
```

- **Portable capability declarations vs. machine-local backing grants (`[credentials.<capability>]` + `[grants.<grant>]`):** Repository TOML files name narrow **capabilities** (`personal-gmail-readonly`, `personal-calendar-readonly`, `daily-neon`) — the unit that Plan review reads and that Slice 2 SCB L7 rules narrow — and never embed local binaries, OAuth consent bundles, URLs, or secrets. Each workstation binds those capabilities under `[credentials.<capability>]` in `~/.config/agent-delegation/targets.toml`, optionally pointing multiple read-only capabilities at one shared **backing grant** under `[grants.<grant>]` (for example, one Vercel Connect OAuth grant whose provider lacks refresh-token downscoping). Backing grants carry `probe` + `reconnect_url` / `reconnect_command` so `auth_required` alerts and reconnect prompts dedupe to one Tier 2 card per `(automationSlug, grant)` instead of nagging twice, while write capabilities MUST bind to a separate backing grant / connector and never join a read-only grant. In Slice 2 (`scb-sandbox`), each `[credentials.<capability>]` entry attaches its own SCB L7 allowlist (`GET gmail.googleapis.com/...` vs. `GET www.googleapis.com/calendar/v3/...`) on top of the shared backing grant without changing any repository TOML file:

```toml
# Machine-local fulfillment (~/.config/agent-delegation/targets.toml)
[grants.daily-google-personal]
probe = ["node", "app/scripts/daily-store.ts", "gmail", "list", "--max", "1", "--json"]
reconnect_url = "https://daily.localhost/api/connect/google-personal"

[credentials.personal-gmail-readonly]
grant = "daily-google-personal"

[credentials.personal-calendar-readonly]
grant = "daily-google-personal"

[credentials.work-kit]
probe = ["kit", "call", "gmail", "gmail_users_getProfile", "{\"userId\":\"me\"}"]
reconnect_command = "kit login"
```

- **Broker-owned input coverage & fail-closed gate:** Before launching the agent turn, `supervisor.ts` evaluates every declared `[[inputs]]` entry from `[credentials.<capability>]` / `[grants.<grant>]` probes (running each backing grant's probe at most once per run) and any `pre_steps` `coverage_file`, writes an immutable broker-owned **`input-coverage.json`** into `runs/<runId>/`, and mirrors the structured summary on `glade-plan.run@1`. If any `required` input is unavailable and not explicitly waived for this run, `supervisor.ts` refuses to invoke the LLM turn, finishes `auth_required` (when credential-bound, keyed by the backing grant so multiple affected capabilities collapse into one Tier 2 reconnect card) or `failed`, and surfaces the exact `reconnect_url` / `reconnect_command` from the failing grant/credential. If only `optional` inputs are unavailable, the run proceeds and finishes `degraded` with `inputCoverage` recorded deterministically by the broker.
- **Linear `[[post_steps]]` with per-step credential isolation:** `[[post_steps]]` execute sequentially via `sanitizedAutomationEnv()` after the agent turn exits cleanly (`run_if = "agent_ok"` by default), receiving only their own declared `credentials` (plus `GLADE_RUN_DIR` and read access to the agent's output artifact). Pure-synthesis agent turns can therefore hold `credentials = []` and zero `Bash` tool access while deterministic import, persistence, or notification commands run under explicit broker-verified steps.
- **Run-scoped human input waiver (not a `Proposed Plan`):** When a `required` input is down and the operator intentionally wants a one-off partial run right now (*"Run once without Personal Gmail"*), the operator triggers an explicit local manual run carrying `waive: ["personal-gmail"]` over `control.sock` (`POST /v1/plans/run { slug, waive?: string[] }`). The supervisor records `waivedInputs` on `glade-plan.trigger@1`, bypasses only the named required-input gates for that single run, marks the resulting `Execution Plan` `degraded` with `waivedInputs` visible in `inputCoverage`, and leaves the standing `PlanTemplate` completely unchanged. Waivers are **not** modeled as `Proposed Plans` (a waiver narrows input requirements for one human-triggered run rather than escalating authority for an agent-discovered action), and unattended cron ticks never carry waivers.

Standing `PlanTemplate` approvals and local schedule toggles are persisted **strictly on the local machine** using the exact trust pattern shipped in [RFC 0008](0008-lease-bound-desktop-grants-and-human-handoff.md) (`addDesktopStandingGrantViaWorker` invoking `glade-worker config desktop-allow --json` in `crates/glade-worker/src/config.rs`). On verified local confirmation over `control.sock`, the broker calls an atomic `glade-worker config plan-approve --json` write persisting `{ templateId, slug, source, enabled, approvedDigest, approvedAt, approvedBySurface, approvalSeq }` in mode-`0600` **`<configDir>/plan-approvals.json`** (sibling to `targets.toml` under `~/.config/agent-delegation/` or `%APPDATA%\agent-delegation\`). Keeping `enabled` in `plan-approvals.json` outside `definitionDigest` guarantees that pausing and resuming an already-approved automation never invalidates its digest approval and never approves a `pending` template.

The Board channels `automations/registry` and `plans/control` are **strictly write-only visibility and audit mirrors**, never read as local execution authority. Only local `control.sock` confirmations and the machine-local mode-`0600` `plan-approvals.json` store authorize execution on a workstation.

### 2. Typed `glade-plan.*` protocol and channel isolation

Plan and automation wire frames live in a dedicated [RFC 0004](0004-board-protocols.md) protocol (`name: 'glade-plan'`, `version: 1`) exported from `@gladeai/glade-board-protocol/plan`.

#### Backward compatibility with `glade@1` and `glade-desktop@1`

Because `reduceProtocolThread()` (`packages/protocol/src/protocol.ts`) filters blocks strictly by `${protocol.name}.`, placing all Plan frames under `glade-plan.*@1` keeps both `glade@1` (`packages/protocol/src/collaboration.ts`) and `glade-desktop@1` (`packages/protocol/src/desktop.ts`) **100% immutable**. Older coordinators and workers ignore `glade-plan.*` frames cleanly (never emitting `unknown_frame` or marking `round.malformed = true`), and `glade.assignment@1`'s existing `origin.kind` enum (`'human' | 'agent'`) stays untouched.

#### Channel isolation

| Channel | Visibility / Writer Authority | Purpose |
| --- | --- | --- |
| `automations/registry` | Owner-only (`isOwnerRecord()` + `requirePerson: true`); written by local supervisors | Write-only cross-machine visibility mirror of local/repository automation definitions, current `PlanTemplate` digests, approval/enabled status, and next scheduled tick per machine (never read as local execution authority) |
| `automations/<slug>` | Owner + claimed automation worker profile (`board.as(profile)`) | Per-automation run ledger (`trigger`, `step`, `run`, `proposal`, `execution` frames) and singleton overlap lock task |
| `plans/control` | Owner-only (`isOwnerRecord()` + `requirePerson: true`); single-writer local broker (mirroring `desktop/control`) | Write-only audit log for local `PlanTemplate` approvals/revocations and single-use `Proposed Plan` decisions (never read as local execution authority) |

#### Frame table

All seven frames carry `noSync: true` and transition-safe deterministic idempotency keys:

| Schema | Channel | Posted By | `noSync` | Idempotency Key | Authoritative Meaning |
| --- | --- | --- | --- | --- | --- |
| `glade-plan.template@1` | `automations/registry` | Local supervisor (owner credential) | `true` | `template:<machineId>:<slug>:<definitionDigest>:<state>:<seq>` | Immutable `PlanTemplate` state transition (`pending` \| `approved` \| `superseded` \| `revoked`), `definitionDigest`, `enabled`, schedule summary, `Access`, `Enforcement`, and `capabilities`. Monotonic `<seq>` ensures `pending -> approved -> revoked -> approved` transitions on the same digest never collide. |
| `glade-plan.trigger@1` | `automations/<slug>` | Local supervisor | `true` | `trigger:<slug>:<triggerKey>` | Trigger record (`cron` \| `manual` \| `board`), where canonical `triggerKey` is `cron:<isoScheduledInstant>` (deduplicating wake and multi-machine ticks) or `manual:<runId>`, plus `missedWindowDisposition` and `origin.kind === 'automation'`. |
| `glade-plan.step@1` | `automations/<slug>` | Claimed supervisor / worker | `true` | `step:<runId>:<stepId>` | Outcome of a deterministic `pre_steps` command or bounded agent turn (exit code, duration, redacted summary, artifact refs). |
| `glade-plan.run@1` | `automations/<slug>` | Local supervisor | `true` | `run:<runId>:<phase>` | 1:1 `Execution Plan` lifecycle (`phase: 'started' | 'completed'`), status (`running` \| `ok` \| `degraded` \| `failed` \| `auth_required` \| `skipped_overlap`), `authScope`, `reconnectCommand`, usage totals, and secret-free SCB telemetry summary. |
| `glade-plan.proposal@1` | `automations/<slug>` (or delegation thread only when `origin.kind === 'agent'`) | Local supervisor mirror (broker-verified) | `true` | `proposal:<runId>:<proposalId>` | Single-use `Proposed Plan` mirror with 4-part grammar (`intent`, `work`, `access`, `enforcement`), `effectsDigest`, preflight expectations, and discriminated `execution` spec. |
| `glade-plan.decision@1` | `plans/control` | Local broker (owner credential, from verified `control.sock` IPC) | `true` | `<targetId>:decision:<brokerNonce>` | Single-use, digest-bound human decision (`approved` \| `denied` \| `revoked`) for either a `PlanTemplate` (`definitionDigest`) or a `Proposed Plan` (`proposalDigest`), recording `confirmationSurface`. |
| `glade-plan.execution@1` | `automations/<slug>` (and sibling on delegation thread for `delegation`; delegation thread only when `origin.kind === 'agent'`) | Local supervisor | `true` | `exec:<proposalId>:1:<phase>` | At-most-once execution record (`phase: 'dispatched' | 'terminal'`, keeping `:1` as the single-use attempt guard), status (`dispatched` \| `succeeded` \| `failed` \| `refused`), typed `errorCode`, and resulting delegation `threadId` or deterministic output refs. |

#### Core TypeScript payload contracts

```ts
import type { GladeCheckpointRef } from './collaboration.js'

export const GLADE_PLAN_PROTOCOL_NAME = 'glade-plan' as const
export const PLANS_CONTROL_CHANNEL = 'plans/control' as const
export const AUTOMATIONS_REGISTRY_CHANNEL = 'automations/registry' as const

export type AutomationCoordination = 'local' | 'board'

export type PlanRunStatus =
  | 'running'
  | 'ok'
  | 'degraded'
  | 'failed'
  | 'auth_required'
  | 'skipped_overlap'

export type PlanEnforcementSpec =
  | {
      readonly tier: 'host-narrowed'
      readonly colleague: string
      readonly workspaceMode: 'none' | 'required' | 'worktree'
      readonly allowedTools?: readonly string[] | undefined
      readonly codexSandbox?: 'read-only' | 'workspace-write' | undefined
      /** Honest static notice: same-user harness narrowing, not a hard OS sandbox or host L7 firewall. */
      readonly narrowingNotice: string
    }
  | {
      readonly tier: 'browser-origin'
      readonly persona: string
      readonly allowedOrigins: readonly string[]
      readonly interactiveHandoff: 'deny' | 'allow-interactive-only'
    }
  | {
      readonly tier: 'scb-sandbox'
      readonly runtime: 'guest-sandbox'
      readonly imageRef: string
      readonly scbGrantProfiles: readonly string[]
      readonly requiredCapabilities: readonly (
        | 'scb.core'
        | 'scb.l7_rules'
        | 'scb.companion'
        | 'scb.query'
        | 'scb.basic_username'
      )[]
    }

export interface PlanAccessSpec {
  readonly workspace: 'none' | 'read-only' | 'worktree-write' | 'repo-write'
  /** Under Slice 1 `host-narrowed`, declared review intent (enforced at egress proxy in Slice 2 `scb-sandbox`). */
  readonly network: 'none' | 'read-only-egress' | 'scoped-egress'
  readonly allowedHosts?: readonly string[] | undefined
  readonly credentials: readonly string[]
  readonly scopes?: readonly string[] | undefined
}

export interface PlanPreflightExpectation {
  readonly repo?: string | undefined
  readonly branch?: string | undefined
  /**
   * Expected commit OID verified against both local `HEAD` and, when a remote
   * branch is configured, a fresh `git ls-remote origin <branch>` check.
   */
  readonly expectedHeadOid?: string | undefined
  readonly inputCheckpointSha256?: string | undefined
  readonly requiredTemplateDigest?: string | undefined
}

export type ProposedPlanExecution =
  | {
      readonly kind: 'delegation'
      /** Target colleague and workspaceMode are inherited from `enforcement` when `tier === 'host-narrowed'`, or declared explicitly for non-host-narrowed tiers (supervisor rejects mismatches). */
      readonly colleague?: string | undefined
      readonly workspaceMode?: 'worktree' | 'required' | 'none' | undefined
      readonly warmResourceId?: string | undefined
      readonly inputCheckpoint?: GladeCheckpointRef | undefined
      /** Untrusted agent-authored instructions; UI MUST render visibly fenced before Approve. */
      readonly prompt: string
    }
  | {
      readonly kind: 'deterministic' // Slice 2: zero second LLM turn
      readonly runner: 'scb-sandbox' | 'local-verified'
      readonly action: string
      readonly args: readonly string[]
      readonly cwdRef?: string | undefined
    }

export interface GladePlanTemplateV1 {
  readonly templateId: string
  readonly machineId: string
  readonly slug: string
  readonly title: string
  readonly project: string
  readonly source: AutomationSource
  readonly coordination: AutomationCoordination
  readonly enabled: boolean
  readonly state: 'pending' | 'approved' | 'superseded' | 'revoked'
  readonly stateSeq: number
  /** SHA-256 hex (JCS RFC 8785) over normalized definition (excluding local `enabled` toggle). */
  readonly definitionDigest: string
  readonly scheduleSummary: string
  readonly nextScheduledAt?: string | undefined
  readonly access: PlanAccessSpec
  readonly enforcement: PlanEnforcementSpec
  readonly capabilities: AutomationCapabilities
  readonly updatedAt: string
}

export interface PlanInputCoverageEntry {
  readonly id: string
  readonly onMissing: 'required' | 'optional'
  readonly status: 'ok' | 'missing' | 'auth_required' | 'waived'
  readonly credential?: string | undefined
  readonly error?: string | undefined
  readonly reconnectUrl?: string | undefined
  readonly reconnectCommand?: string | undefined
}

export interface GladePlanTriggerV1 {
  readonly runId: string
  readonly templateId: string
  readonly slug: string
  readonly machineId: string
  readonly triggerKind: 'cron' | 'manual' | 'board'
  readonly triggerKey: string
  readonly scheduledAt?: string | undefined
  readonly missedWindowDisposition?: 'on-time' | 'coalesced-wake' | 'skipped-outside-window' | undefined
  /** Human-authorized, run-scoped required-input waivers (manual local triggers only; never set on cron). */
  readonly waivedInputs?: readonly string[] | undefined
  readonly origin: { readonly kind: 'automation'; readonly surface?: 'cli-local' | 'workbench-local' | 'scheduler' | undefined }
  readonly triggeredAt: string
}

export interface GladePlanStepV1 {
  readonly runId: string
  readonly stepId: string
  readonly kind: 'pre-step' | 'agent-turn' | 'post-step'
  readonly exitCode?: number | undefined
  readonly durationMs: number
  readonly skippedAgent?: boolean | undefined
  readonly summary: string
  readonly artifacts?: readonly string[] | undefined
  readonly completedAt: string
}

export interface GladePlanRunV1 {
  readonly runId: string
  readonly templateId: string
  readonly definitionDigest: string
  readonly slug: string
  readonly machineId: string
  readonly phase: 'started' | 'completed'
  readonly status: PlanRunStatus
  readonly authScope?: string | undefined
  readonly reconnectUrl?: string | undefined
  readonly reconnectCommand?: string | undefined
  /** Broker-computed input coverage snapshot (never LLM-authored). */
  readonly inputCoverage?: readonly PlanInputCoverageEntry[] | undefined
  readonly usage?: {
    readonly turns?: number | undefined
    readonly costUsd?: number | undefined
    readonly inputTokens?: number | undefined
    readonly outputTokens?: number | undefined
  } | undefined
  readonly scbSummary?: {
    readonly totalRequests: number
    readonly matchedGrantIds: readonly string[]
    readonly hosts: readonly string[]
    readonly rejectedCount: number
  } | undefined
  readonly recordedAt: string
}

export interface GladePlanProposalV1 {
  readonly proposalId: string
  readonly machineId: string
  readonly project: string
  readonly origin: {
    readonly kind: 'automation' | 'agent'
    readonly automationSlug?: string | undefined
    readonly templateId?: string | undefined
    readonly runId?: string | undefined
    readonly threadId?: string | undefined
  }
  /** Untrusted agent prose; UI MUST render inside a visually fenced block. */
  readonly intent: {
    readonly title: string
    readonly summary: string
  }
  /** Broker-verified facts computed independently by supervisor.ts. */
  readonly work: {
    readonly summary: string
    readonly diffstat?: string | undefined
    readonly files?: readonly string[] | undefined
    readonly checkpoint?: GladeCheckpointRef | undefined
  }
  readonly access: PlanAccessSpec
  readonly enforcement: PlanEnforcementSpec
  readonly preflight: PlanPreflightExpectation
  /** SHA-256 hex (JCS RFC 8785) over semantic work + access + enforcement + preflight + execution (re-checked at preflight). */
  readonly effectsDigest: string
  readonly execution: ProposedPlanExecution
  readonly createdAt: string
  readonly expiresAt: string
}

export interface GladePlanDecisionV1 {
  readonly targetKind: 'template' | 'proposal'
  readonly targetId: string
  /** `definitionDigest` for templates; `proposalDigest` (SHA-256 JCS of full `GladePlanProposalV1`) for proposals. */
  readonly targetDigest: string
  readonly decision: 'approved' | 'denied' | 'revoked'
  readonly confirmationSurface: 'workbench-local' | 'inspector-local' | 'cli-local'
  readonly decidedAt: string
  readonly notes?: string | undefined
}

export type PlanExecutionRefusalCode =
  | 'effects_changed'
  | 'policy_denied'
  | 'proposal_expired'
  | 'already_executed'

export interface GladePlanExecutionV1 {
  readonly proposalId: string
  readonly decisionMessageId: string
  readonly effectsDigest: string
  readonly phase: 'dispatched' | 'terminal'
  readonly status: 'dispatched' | 'succeeded' | 'failed' | 'refused'
  readonly errorCode?: PlanExecutionRefusalCode | undefined
  readonly delegationThreadId?: string | undefined
  readonly artifacts?: readonly string[] | undefined
  readonly recordedAt: string
}
```

#### Agent-to-broker `Proposed Plan` submission, single-use guard, and anti-recursion

1. **Broker-verified submission boundary:** A finished automation run never mints its own `Proposed Plan` directly onto the local confirmation inbox or via raw Board messages. Instead, the run writes a structured candidate file (`proposal-candidate.json`) inside its isolated run directory (`runs/<runId>/`) containing its untrusted `intent`, requested `access`, and candidate `execution` payload. At turn completion, `supervisor.ts` parses and validates that candidate against local policy ceilings, **independently computes** broker-verified `work` (`diffstat`, `files`, `checkpoint`), `preflight` (`expectedHeadOid` from local + remote refs), `effectsDigest`, and `proposalDigest` (SHA-256 JCS of the full finalized `GladePlanProposalV1`), stores the pending proposal in local broker state (minting an in-memory `brokerNonce`), and mirrors `glade-plan.proposal@1` to Board. The local broker **never** mints a `brokerNonce` or populates the local approval inbox from raw `glade-plan.proposal@1` frames read off `@vercel/board`.
2. **At-most-once `Proposed Plan` execution:** The local broker maintains a durable mode-`0600` execution-claim ledger keyed by `proposalId` (paired with `exec:<proposalId>:1:<phase>` on Board). A second or concurrent approval/start for the same `proposalId` fails closed with HTTP `409 proposal_already_executed` (or `409 proposal_in_flight`) and records `errorCode: 'already_executed'`, never dispatching twice.
3. **Multi-signal anti-recursion enforcement:** Scheduled runs set `GLADE_AUTOMATION_RUN=1` in the worker environment and extend `isDelegatedWorkerEnv()` inside `detectDelegatedWorkerFence()` (`packages/glade-board/src/mcp.ts`), which already combines three independent signals: **`env`** (`GLADE_DELEGATED_WORKER=1`, `GLADE_DESKTOP_SHIM_SOCKET`, `GLADE_DESKTOP_BROKER_SOCKET`), **`cwd`** (`worktrees/` and `runs/` paths), and **`ancestor`** (process-tree walk for `glade-worker` / `glade-board`). Combined with `origin.kind === 'automation'` on `glade-plan.*` frames and omitting Plan/Template approval from `glade-board mcp`, automated runs cannot mutate or approve automations even under harnesses that strip individual environment variables.
4. **Human-approved `delegation` provenance:** When a human locally approves a `Proposed Plan` with `execution.kind === 'delegation'`, the supervisor dispatches a standard `glade.assignment@1` stamped with `origin: { kind: 'human', label: 'plan:<proposalId>' }` (preserving `glade.assignment@1`'s existing schema untouched) plus sibling `glade-plan.execution@1` frames (`phase: 'dispatched'` and `phase: 'terminal'`) on the same thread linking back to `proposalId` and `decisionMessageId`.

### 3. Local confirmation IPC plane, routes, and WAL durability

Rather than creating a second local daemon or socket, RFC 0011 extends [RFC 0008](0008-lease-bound-desktop-grants-and-human-handoff.md)'s mode-`0600` local confirmation IPC plane (`packages/glade-board/src/desktop-ipc.ts`, `<rootDir>/desktop/control.sock` on Unix and `\\.\pipe\glade-board-desktop-<hash>` on Windows) and fsynced write-ahead audit log pattern (`packages/glade-board/src/desktop-wal.ts`):

1. **Explicit `control.sock` HTTP routes:** Alongside `desktop-ipc.ts`'s existing `GET /v1/health`, `GET /v1/inbox` (extended in Slice 1 to include read-only `standingGrants` from `targets.toml` `[desktop.standing_grants]` so Tier 3 can display standing browser permissions), `POST /v1/decisions`, and `POST /v1/grants/:id/{revoke,focus}` routes, the broker adds three Plan endpoints over the same mode-`0600` socket:
   - `GET /v1/plans/inbox` — returns locally pending `PlanTemplate` approvals (classified deterministically into Tier 2 vs. Tier 3), locally verified `Proposed Plans` (with in-memory `brokerNonce` and live `hydrationHint`), active automation runs, and deduplicated `auth_required` items.
   - `POST /v1/plans/decisions` — validates `{ targetKind, targetId, targetDigest, decision, confirmationSurface, brokerNonce }` (`definitionDigest` for templates; `proposalDigest` for proposals), fsyncs the local WAL, persists `plan-approvals.json` or runs fresh preflight + dispatch, and enqueues `glade-plan.decision@1`.
   - `POST /v1/plans/run` — triggers an explicit local manual run (`Run now`) for an already-approved automation slug (never bypassing `pending` template approval), optionally accepting `{ slug, waive?: string[] }` to waive named `required` `[[inputs]]` for that single human-initiated run only (`glade-plan.trigger@1.waivedInputs`, resulting run recorded as `degraded`).
   - `POST /v1/plans/toggle` — pauses or resumes (`enabled: boolean`) an already-approved automation in `plan-approvals.json` without modifying `definitionDigest` or approving a `pending` template.
2. **Shared local-only confirmation surfaces:** `workbench-local` (gated by `checkLocalDesktopConfirmation()` in Workbench's `app/src/lib/server/desktop.ts` plus strict origin enforcement in `app/src/hooks.server.ts`, described in Section 6), loopback-only `inspector-local`, and `cli-local` (`glade-board plan list | inspect | approve | deny | revoke | pause | resume | run`) all talk exclusively to `control.sock`.
3. **Local WAL + write-ahead `plans/control` outbox:** Before persisting a template approval (`glade-worker config plan-approve`) or starting a `Proposed Plan` preflight/execution, the broker fsyncs the decision into its mode-`0600` audit WAL (`<rootDir>/plans/audit-wal.jsonl`) and writes `glade-plan.decision@1` to `plans/control` using `<targetId>:decision:<brokerNonce>`. Transient Board network blips flush reliably via the outbox without blocking local offline operation or losing audit records.

### 4. Supervisor scheduler, overlap locking, and failure-mode controls

Scheduling lives inside `runSupervisedWorkers()` (`packages/glade-board/src/supervisor.ts`) rather than relying on `@vercel/board` timers or per-automation OS cron entries.

#### DST-aware IANA cron loop and offline coordination

Each enabled, locally approved automation evaluates its 5-field cron expression against its declared IANA timezone (`Intl.DateTimeFormat` / IANA TZ rules) using monotonic plus wall-clock drift checks so spring-forward gaps never double-fire and fall-back repeated hours fire exactly once at the first occurrence. Offline execution follows the automation's declared `coordination` mode (`'local'` default for `source: 'local'`, `'board'` default for `source: 'repository'` unless overridden):

- **`coordination: 'local'`:** Acquires an exclusive machine-local lockfile (`<rootDir>/plans/locks/<slug>.lock`) so single-machine automations continue firing reliably offline, flushing `glade-plan.*` ledger frames once Board connectivity returns.
- **`coordination: 'board'`:** Requires acquiring the singleton overlap task on `@vercel/board` and **fails closed** when Board is unreachable rather than risking two disconnected peers running the same fleet schedule simultaneously.

#### macOS dark-wake awareness and `missed_window`

On macOS, the supervisor listens for system sleep/wake notifications (`IOPMrootDomain` power-state transitions) and wall-clock jumps. On wake, each automation checks its `missed_window` setting (default `"skip"`; optional duration such as `"2h"`). If one or more ticks elapsed while asleep and the most recent scheduled tick falls inside `missed_window`, the supervisor fires **at most one** coalesced run (zero catch-up storm). If outside `missed_window`, it records a clean skipped trigger without waking the harness.

#### Singleton overlap lock task and dedicated `sweepAutomationClaims()`

For `coordination: 'board'` schedules, each automation slug owns one **singleton lock task** on `automations/<slug>` claimed as a fenced `HeldBoardTask` for the duration of a run and released on exit, persisted in a dedicated automation claim store (`<rootDir>/plans/claims/`). If a scheduled or manual trigger arrives while that singleton task is already claimed (locally or on a peer machine), the supervisor records `glade-plan.run@1` (`status: 'skipped_overlap'`) immediately and does not launch a second run. On supervisor startup after a crash, a dedicated **`sweepAutomationClaims()`** reducer over `glade-plan.*@1` frames (separate from `worker.ts`'s `glade@1` `sweepPersistedClaims()`) reconciles orphaned lock claims without replaying uncertain runs (`replay: 'never'`).

#### Deterministic `pre_steps` and `post_steps` with `sanitizedAutomationEnv()` and per-step credentials

`pre_steps` run sequentially via `subprocess.ts` inside the materialized workspace/worktree prior to starting any model session, and `post_steps` run sequentially after the model session exits cleanly (`run_if = "agent_ok"` by default; optional `"always"`). When a `pre_steps` check exits `0` with `skip_agent_if_exit_zero = true`, the run completes `ok` with zero LLM invocation (and skips `agent_ok` `post_steps`). When any declared `required` `[[inputs]]` entry fails or reports `auth_required` and is not in `trigger.waivedInputs`, the supervisor aborts before starting the agent turn so the model never synthesizes against missing required data.

In `packages/glade-board/src/subprocess.ts`, the existing `sanitizedEnv()` helper strips LLM provider prefixes (`AGY_LLM_GATEWAY_`, `ANTHROPIC_`, `OPENAI_`, `GEMINI_`), five specific Google auth keys (`GOOGLE_API_KEY`, `GOOGLE_GEMINI_BASE_URL`, `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_CLOUD_PROJECT`, `GOOGLE_GENAI_USE_VERTEXAI`), and `CLAUDE_CODE_USE_{BEDROCK,VERTEX,FOUNDRY}`, and sets `GLADE_ORIGIN_KIND = 'agent'`. Slice 1 introduces a dedicated **`sanitizedAutomationEnv()`** for `pre_steps` and `post_steps` that inherits those strips, also scrubs ambient cloud, git, and package-registry tokens (`GH_TOKEN`, `GITHUB_TOKEN`, `AWS_*`, `NPM_TOKEN`, `VERCEL_TOKEN`, etc.) unless explicitly configured by that step's approved `credentials` handles (`[credentials.<name>]` in `targets.toml` in Slice 1, SCB Authoring Grants in Slice 2), and sets `GLADE_AUTOMATION_RUN = '1'`, `GLADE_RUN_DIR`, and `GLADE_ORIGIN_KIND = 'automation'` without mutating interactive delegation environments. Because each step declares its own minimal `credentials` list, pure-synthesis agent turns can run with `credentials = []` and zero `Bash` tool access while `pre_steps` gather inputs and `post_steps` perform deterministic imports. In Slice 1 `host-narrowed`, repository-controlled build files (`package.json` scripts, `.npmrc`, git hooks) still execute under the local OS user identity; untrusted-repo `pre_steps` and `post_steps` move inside `scb-sandbox` microVMs in Slice 2.

#### Budget, turn, `UsageGate`, and loop circuit breakers

Machine-level default `UsageGate` caps (daily/weekly spend and token ceilings per automation and globally across all unattended runs) live under `[plans]` in `targets.toml`; per-automation `[policy]` (`max_turns`, `max_budget_usd`) may only tighten, never raise, those machine defaults. A repeated-tool-call loop breaker monitors live tool events. Tripping any breaker aborts the child process group cleanly (reusing [RFC 0009](0009-host-session-and-local-resource-lifecycle.md)'s process-group termination), records `degraded` or `failed`, and surfaces in the tray.

#### RFC 0009 warm worktree retention (`24h`) versus `Proposed Plan` expiry (`7d`)

Worktree retention depends cleanly on whether the run emitted a `Proposed Plan`:

- **Ordinary runs without a `Proposed Plan`:** Because `automations/<slug>` threads are not delegation threads tracked by `reapResources()`'s `listBoardThreads` sweep, the supervisor disposes temporary automation worktrees immediately on run completion rather than leaving them idle on disk for 24 hours.
- **Runs emitting a `Proposed Plan`:** The supervisor generalizes `markResourceTransferPending()` (`packages/glade-board/src/resources.ts`, which currently requires `successorAssignmentId: string`) to accept a `pendingProposalId` owner, transitioning the worktree into `transfer_pending` (`DEFAULT_TRANSFER_PENDING_TTL_MS = 24h`) while always uploading a portable Git checkpoint bundle anchored to the verified base commit OID. The `Proposed Plan` itself defaults to a **`7d` expiry TTL** (`expiresAt`). If approved within `24h`, execution reuses the warm worktree immediately; if approved after the warm worktree has been reaped (for example, approving a Friday-night proposal on Monday morning), Workbench renders a broker-computed `hydrationHint` noting checkpoint rehydration and `supervisor.ts` cold-hydrates the bundle into a fresh worktree—still gated by fresh local and remote preflight (`effects_changed` fail-closed on drift).

#### `auth_required` deduplication and backoff

Repeated `auth_required` failures for the same `(automationSlug, authScope)` collapse into a single updating Tier 2 tray item (carrying `authScope`, `failureCount`, and `lastSeenAt`) rather than spawning duplicate cards on consecutive ticks. While an `auth_required` condition remains unresolved, scheduled re-notifications apply bounded backoff (suppressing repeated attention pings while keeping the single reconnect prompt visible) until the operator either re-authenticates and runs manually or dismisses/pauses the automation.

### 5. Three-tier `Enforcement` lowering and SCB v0.1 integration

#### Slice 1: `host-narrowed` per-harness lowering

`host-narrowed` compiles the `PlanTemplate`'s `Access` and `Enforcement` fields onto grounded flags in `crates/glade-worker/src/`. Under Slice 1 `host-narrowed`, `access.network` and `allowedHosts` are **declared review intent for human transparency and Slice 2 portability, not host-enforced L7 egress filtering** (except where a harness such as `codex --sandbox` disables network access outright for `network = "none"`), stated plainly in `narrowingNotice`. Slice 1 fails closed whenever a harness cannot honor the restrictions it *does* claim to enforce: `workspace = "read-only"` on VS Code AHP `autoApprove`, missing non-interactive approval suppression (`interactiveApproval: 'deny'`), an unsupported `google.rs` tool-envelope setting, or missing `sanitizedAutomationEnv()` token scrubbing on `pre_steps`.

| Harness (`glade-worker`) | Grounded Flags Compiled for `host-narrowed` | Non-Interactive Enforcement & Caveats |
| --- | --- | --- |
| Claude Code (`claude.rs`, `desktop_mcp.rs`) | `glade-worker claude run` wrapper flag `--background-tasks disabled` (exports `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`), forwarding underlying `claude` CLI flags `--tools`, `--allowedTools`, `--max-turns`, and `--max-budget-usd` | Tool-level allowlist; no OS mount sandbox by itself (labeled honestly as narrowed) |
| Codex (`codex.rs`) | Top-level `-a never` (`--ask-for-approval never`) + `exec --sandbox read-only \| workspace-write` | Never passes `danger-full-access` for read-only or narrowed templates; fails closed on tool rejection |
| Antigravity (`google.rs`, `desktop_mcp.rs`) | `agy --sandbox --settings <mode-0600-file>` | Today `crates/glade-worker/src/google.rs` writes `toolPermission: "request-review"` into `--settings` and asserts `perm != Some("request-review")` in `read_turn()`; Slice 1 updates both settings generation and `read_turn()`'s `init`-event assertion to compile non-interactive tool envelopes and fail closed on unsupported envelopes |
| VS Code AHP (`copilotcli`) | `autoApprove` (`default` \| `assisted` \| `autoApprove`) | Because AHP lacks per-path read-only ACLs inside `autoApprove`, strictly read-only `host-narrowed` templates refuse `autoApprove` on AHP and require `claude`, `codex`, `agy`, or Slice 2 `scb-sandbox` |

Where a target supports short-lived per-schedule scoped API session tokens (once upstream APIs stabilize in Slice 3), `host-narrowed` injects the schedule-scoped token rather than an ambient personal key while retaining the honest `host-narrowed` tier label whenever the harness runs directly on the host OS.

#### Slice 1: `browser-origin` composition with RFC 0008

Automations declaring `tier: 'browser-origin'` bind to an explicit standing grant and named browser persona in `targets.toml` under [RFC 0008](0008-lease-bound-desktop-grants-and-human-handoff.md)'s private-pipe Chrome + CDP `Fetch` origin fence. Unlike interactive delegations, unattended scheduled runs set `interactiveHandoff: 'deny'`: if the site redirects to an expired SSO login or passkey wall, the broker immediately terminates the run as `status: 'auth_required'` (recording the exact persona, `authScope`, and reconnect CLI command) or emits a `Proposed Plan` rather than hanging for 5 minutes waiting on a Touch ID handoff while nobody is at the keyboard. Manually triggered runs (`glade-board plan run <slug> --interactive`) may opt into `interactiveHandoff: 'allow-interactive-only'` to reuse RFC 0008's live handoff flow when the operator is present.

#### Slice 2: `scb-sandbox` (`guest-sandbox` + SCB v0.1)

In Slice 2, `tier: 'scb-sandbox'` upgrades enforcement from labeled host narrowing to hard microVM and network-edge containment by pairing `vercel-labs/guest-sandbox` with **Sandbox Credential Binding (SCB v0.1)** (`vercel-labs/sandbox-credential-binding`, `@scb/core`):

1. **Zero raw secrets in the guest:** The supervisor's `ScbSessionBinder` (`@scb/core`) calls `prepare(grants)` to validate required capabilities (`scb.core`, `scb.l7_rules`, `scb.companion`, `scb.query`, `scb.basic_username`) and renders strictly secret-free guest environment variables and credential files (`guestEnv`, `guestFiles`) containing opaque placeholders. Tools such as `git`, `gh`, `pnpm`/`npm`, untrusted-repo `pre_steps`, and custom CLI scripts run unmodified inside the microVM without ever seeing real bearer tokens or API keys.
2. **Conditional companion headers (`scb.companion`):** Multi-header APIs (such as `x-vercel-ai-gateway-team`, `OpenAI-Organization`, or `Stripe-Account`) bind via `ScbCredentialDeclaration.companion: true` so the host egress proxy attaches companion headers strictly on requests where a matching placeholder credential in the same grant authenticated.
3. **Permanent revocation via `SCB-09` tombstones:** On turn completion, lease loss, task cancellation, or human revocation, the binder revokes the active grant set and retains permanent `ScbSessionTombstone` entries so any replayed or lingering placeholder returns `scb_grant_revoked` (`403`) rather than silently falling through.
4. **Secret-free telemetry in the Plan ledger:** The host proxy emits `ScbProxyRequestSummary` records (`{ action, stage, status, method, host, port, matchedGrantIds, errorCode, durationMs }`, never raw credentials, substituted headers, paths, or query values; promoted into `@scb/core` in Slice 2 for native `guest-sandbox` reuse), which the supervisor aggregates into `glade-plan.run@1` and `glade-plan.execution@1` so Workbench can show exactly which hosts and grants an automation touched.

### 6. Pluggable `PlanSource` interface, Workbench security boundary, and tiered tray

Workbench generalizes `DesktopTray.svelte`, `DesktopHandoffPanel.svelte`, and `app/src/lib/server/desktop.ts` behind a pluggable **`PlanSource`** interface so local `glade-board` Plans, shipped RFC 0008 desktop grants, and optional read-only external adapters project into one **Unified Plan Inbox** rendered by the top-bar **Approvals & Plans tray**:

```ts
export type PlanAuthorityKind = 'local-control-sock' | 'external-link-out'
export type PlanAttentionTier = 'live-blocking' | 'pending-plan' | 'standing-discovered'

export interface PlanSealState {
  readonly authority: 'standing' | 'single-use' | 'pending' | 'active-grant'
  readonly credential: 'none' | 'local-narrowed' | 'browser-persona' | 'scb-bound' | 'external-opaque'
}

export interface PlanLocalDecisionBinding {
  readonly targetKind: 'template' | 'proposal' | 'desktop-request'
  readonly targetId: string
  /** Full canonical digest rendered to the operator (echoed back on decide() to prevent TOCTOU drift). */
  readonly targetDigest: string
  readonly brokerNonce: string
}

export interface PlanInboxItem {
  readonly id: string
  readonly sourceId: string
  readonly tier: PlanAttentionTier
  readonly kind:
    | 'template-approval'
    | 'proposed-plan'
    | 'desktop-request'
    | 'standing-grant'
    | 'auth-required'
    | 'external-plan'
  readonly authorityKind: PlanAuthorityKind
  readonly seal: PlanSealState
  /** Present only for `authorityKind === 'local-control-sock'` actionable items. */
  readonly localBinding?: PlanLocalDecisionBinding | undefined
  /** Distinguishes initial repo discovery (Tier 3) from digest drift on an enabled template (Tier 2). */
  readonly approvalReason?: 'initial-discovery' | 'local-initial' | 'digest-changed' | undefined
  readonly previousApprovedDigest?: string | undefined
  /** Broker-computed live worktree vs. checkpoint hydration state (excluded from proposalDigest). */
  readonly hydrationHint?: {
    readonly mode: 'warm-worktree' | 'cold-checkpoint' | 'fresh'
    readonly warmExpiresAt?: string | undefined
  } | undefined
  /** Broker-computed deduplication state for `kind === 'auth-required'`. */
  readonly authStatus?: {
    readonly authScope: string
    readonly failureCount: number
    readonly lastSeenAt: string
  } | undefined
  /** Broker/source-verified facts (never model-authored). */
  readonly principal: {
    readonly title: string
    readonly project?: string | undefined
    readonly machine?: string | undefined
    readonly actorLabel: string
    readonly digestShort?: string | undefined
  }
  /** 4-part Plan grammar rendered identically across substrates. */
  readonly grammar: {
    readonly intent: { readonly text: string; readonly untrusted: boolean }
    readonly work: {
      readonly summary: string
      readonly details?: readonly string[] | undefined
      /** Required for `delegation` proposals: full untrusted `execution.prompt`, rendered visibly fenced. */
      readonly untrustedExecutionPrompt?: string | undefined
    }
    readonly access: { readonly badges: readonly string[]; readonly detail?: string | undefined }
    readonly enforcement: { readonly tierLabel: string; readonly notice?: string | undefined }
  }
  /** Must pass fail-closed validation (`https:` scheme + explicit adapter-owned host allowlist). */
  readonly externalConfirmUrl?: string | undefined
  readonly reconnectCommand?: string | undefined
  readonly createdAt: string
  readonly expiresAt?: string | undefined
}

export interface PlanSource {
  readonly id: string
  readonly label: string
  readonly authorityKind: PlanAuthorityKind
  /** Fetches current inbox items; read-only sources never mutate Board or hold cloud tokens. */
  listPending(signal?: AbortSignal): Promise<readonly PlanInboxItem[]>
  /** Present only for authoritative local sources (`control.sock`); echoes rendered digest + brokerNonce. */
  decide?(input: {
    readonly itemId: string
    readonly binding: PlanLocalDecisionBinding
    readonly decision: 'approved' | 'denied' | 'revoked' | 'resumed'
    readonly remember?: { readonly scope: 'origin'; readonly profile: string } | undefined
    readonly notes?: string | undefined
  }): Promise<{ readonly ok: boolean; readonly error?: string | undefined }>
  /** Optional local manual trigger (`POST /v1/plans/run`) for approved automations. */
  runNow?(slug: string): Promise<{ readonly ok: boolean; readonly error?: string | undefined }>
}
```

#### Deterministic Tier 2 vs. Tier 3 classification for `template-approval`

When `supervisor.ts` builds `/v1/plans/inbox`, every `pending` `PlanTemplate` is assigned its tier deterministically so newly cloned repositories never create inbox spam while edits to active automations always alert the operator:

- **Tier 3 (`standing-discovered`, zero badge):** `source === 'repository'` with **no prior approval record** in `plan-approvals.json` (`approvalReason: 'initial-discovery'`), plus any template explicitly disabled (`enabled: false`) or `revoked` prior to editing.
- **Tier 2 (`pending-plan`, calm count badge):** Previously approved, currently enabled templates whose `definitionDigest` changed (`approvalReason: 'digest-changed'`, carrying `previousApprovedDigest` for diff inspection), plus `source === 'local'` templates awaiting initial local approval (`approvalReason: 'local-initial'`).

#### Workbench HTTP, tiered-tray, and `FleetBar` invariants

1. **Strict `/api/plans/*` hook boundary (`app/src/hooks.server.ts`):** All mutating Plan routes (`/api/plans/*`) MUST be added directly alongside `/api/desktop/*` and `/api/open/*` in Workbench's single write security hook (`app/src/hooks.server.ts`), enforcing `isReadOnly()` (`403`), `isTrustedLocalOpenOrigin()` (requiring a present, non-null allowlisted `Origin` header, never `Sec-Fetch-Site` alone), `application/json` content-type validation (`415`), and `checkLocalDesktopConfirmation()` loopback checks on the route handlers.
2. **Tiered tray ordering without interleaving (`DesktopTray.svelte`):** The top-bar tray groups items strictly by `tier` (`live-blocking` → `pending-plan` → `standing-discovered`). Only `live-blocking` items (active RFC 0008 browser handoffs and permission requests) may auto-open the floating tray; `pending-plan` items update a calm numeric badge without stealing focus; active browser sessions and active automation runs appear in a zero-badge status strip; and `standing-discovered` items (saved standing browser permissions from extended `GET /v1/inbox` and dormant `.glade/automations/*.toml` templates under *"Discovered in repos"*) never increment the top-bar badge and stay collapsed until opened. Inline `DesktopHandoffPanel` rendering on `/` remains optional/deferred for Slice 1 so Workbench's thread radar (`Needs attention` in `SidebarRail.svelte` / `radar.ts`) stays focused on delegations.
3. **`FleetBar.svelte` warning-badge hygiene:** To prevent top-bar alert fatigue next to the new Tier 2 Plans count badge, Slice 1 aligns `OpenProbeDiagnostic` with `SessionProviderDiagnostic` by adding `badgeCounted: boolean` (`config_invalid`, `storage_unreadable`, `storage_malformed`, `sqlite_error`, and `schema_drift` counted; `executable_missing`, `state_missing`, and `legacy_unprobed_fallback` informational), removes `highUsageTargets` (`>= 80%` quota) from the header's `{issueCount} warnings` count while keeping quota bars visible inside the expanded popover, and adds an optional per-target/diagnostic mute stored in browser `localStorage` keyed by `(key, reason)` so a new failure reason automatically unmutes.
4. **Visible fenced `execution.prompt` for `delegation` proposals:** For any `Proposed Plan` with `execution.kind === 'delegation'`, Workbench MUST surface `grammar.work.untrustedExecutionPrompt` inside a visibly fenced untrusted-agent block prior to approval so a compromised automation run can never hide malicious instructions behind a benign `intent.summary`.
5. **Fail-closed `externalConfirmUrl` validation:** Before rendering any external confirmation link, Workbench validates that `externalConfirmUrl` uses the `https:` scheme and matches an explicit, adapter-owned host allowlist (rejecting `javascript:`, `data:`, `http:`, or arbitrary untrusted hosts).

#### Slice 1 `PlanSource` adapters

1. **`glade-plan-local` (`authorityKind: 'local-control-sock'`):** Combines `control.sock` (`/v1/plans/inbox`, `/v1/plans/decisions`, `/v1/plans/run`) with Board SSE updates from `automations/*` and `plans/control` for run-ledger visibility.
2. **`glade-desktop-local` (`authorityKind: 'local-control-sock'`):** Wraps the existing RFC 0008 `DesktopHandoffPanel` inbox (`getDesktopIpcClient()`, extended with read-only `standingGrants`) under the unified `PlanInboxItem` shape so existing `browser-origin` handoffs, origin expansions, and standing permissions stay seamless.
3. **`cloud-automations-cli` (optional, opt-in, `authorityKind: 'external-link-out'`):** Exemplifies an optional read-only CLI adapter for a hosted Plan-based automations service, invoking the provider's CLI in read-only JSON mode using the developer's existing CLI session on disk (holding **zero cloud tokens inside Workbench**) and projecting pending remote Plans into Tier 2 with an allowlist-verified **"Review & approve externally ↗"** link out to the provider's own authoritative confirmation surface. Strict isolation rules apply: external `PlanSource` rows **never** construct Board `SessionRef`s in `radar.ts`, **never** write frames to `@vercel/board`, and keep local archive/dismissal state isolated from Board threads.

### 7. Phased Slice Roadmap

| Slice | Scope & Deliverables |
| --- | --- |
| **Slice 1a: Protocol & Config** | `@gladeai/glade-board-protocol/plan` (`glade-plan.*@1` frames with transition-safe idempotency keys + pure reducers); declarative `~/.config/agent-delegation/automations/*.toml` and `.glade/automations/*.toml` loader (`coordination = "local" \| "board"`); atomic `glade-worker config plan-approve` (`<configDir>/plan-approvals.json`, storing `enabled` outside `definitionDigest`). |
| **Slice 1b: Supervisor & Worker** | `supervisor.ts` DST-aware IANA cron + macOS wake/`missed_window` + `sanitizedAutomationEnv()` `pre_steps` + singleton overlap lock task & `sweepAutomationClaims()` + machine-level `[plans]` `UsageGate` + `(automationSlug, authScope)` `auth_required` collapse/backoff; `host-narrowed` (including updated `google.rs` `--settings` & `read_turn()`) and `browser-origin` enforcement; broker-verified `proposal-candidate.json` submission (`markResourceTransferPending()` with `pendingProposalId`, immediate cleanup for non-proposal worktrees, `24h` warm / `7d` proposal TTL with cold checkpoint hydration) + `delegation` execution with fresh local/remote preflight (`effects_changed`). |
| **Slice 1c: Local IPC & CLI** | Extended `control.sock` (`/v1/plans/inbox`, `/v1/plans/decisions`, `/v1/plans/run`, plus `standingGrants` on `/v1/inbox`) with mode-`0600` WAL + `plans/control` outbox; `glade-board plan` CLI (`list`, `inspect`, `approve`, `deny`, `revoke`, `run`). |
| **Slice 1d: Workbench** | Unified `PlanSource` model with TOCTOU `localBinding`, tiered Approvals & Plans tray (`DesktopTray.svelte` / `DesktopHandoffPanel.svelte`), `/api/plans/*` in `hooks.server.ts`, `FleetBar.svelte` warning-badge hygiene (`OpenProbeDiagnostic.badgeCounted`, quota exclusion, `(key, reason)` mute), and optional read-only `cloud-automations-cli` adapter. |
| **Slice 2** | `scb-sandbox` enforcement backed by `vercel-labs/guest-sandbox` + `@scb/core` (`ScbSessionBinder`, `scb.l7_rules`, `scb.companion`, `SCB-09` tombstones, untrusted-repo `pre_steps` isolation, and promoted secret-free `ScbProxyRequestSummary` telemetry in `@scb/core`); `Proposed Plan` `deterministic` non-LLM execution steps (zero second LLM turn). |
| **Slice 3** | Event and Board-watcher triggers (`type: 'board'` triggers); cross-machine fleet automation routing composing with [ideas/capability-targeting-and-top-level-sessions.md](ideas/capability-targeting-and-top-level-sessions.md); optional short-lived per-schedule scoped API session tokens once upstream stabilizes. |

## Drawbacks

Requiring local confirmation over `control.sock` means a developer cannot approve a `Proposed Plan` or an edited `PlanTemplate` from a phone while away from their workstation. Pending items wait safely in the tray until the operator returns (or expire cleanly at `7d`) rather than weakening the human-presence boundary established in [RFC 0008](0008-lease-bound-desktop-grants-and-human-handoff.md).

Strict `definitionDigest` pinning in v1 introduces re-approval churn on rapidly changing shared repositories: any git commit editing a repository automation pauses scheduled ticks until the local operator re-approves the new digest over `control.sock`. Teams iterating frequently on repository automations will see explicit Tier 2 re-approval cards after pulls until Slice 2's hard `scb-sandbox` containment makes relaxing prompt-only edits on strictly read-only templates safe to consider.

Until Slice 2's `scb-sandbox` lands, `host-narrowed` automations running shell-capable harnesses and repo-controlled build scripts under the operator's OS account remain labeled narrowing rather than hard OS containment. They protect against accidental scope drift, prompt-drift execution, ambient token leaks, and mid-turn stalls, but cannot contain a deliberately malicious local shell process escaping harness tool flags or enforce host-level L7 egress allowlists.

Hosting cron evaluation, wake-window coalescing, `pre_steps` execution, approval-digest tracking, `sweepAutomationClaims()`, and `Proposed Plan` preflight adds a non-trivial scheduling subsystem to `supervisor.ts` that must remain crash-safe alongside worker claiming and [RFC 0009](0009-host-session-and-local-resource-lifecycle.md) resource reaping. Finally, linking out to an external confirmation surface for read-only `PlanSource` adapters adds one extra click compared to an inline Approve button—a deliberate trade-off so Workbench never takes custody of third-party cloud tokens or pretends to be the authoritative policy engine for an external substrate.

## Rationale and Alternatives

### Alternative 1: Use `@vercel/board` Scheduled Messages plus thin `targets.toml` allowlists (no Plan protocol)

The lightest-weight alternative is avoiding a new `glade-plan.*` protocol altogether: schedule recurring delegations using `@vercel/board`'s existing Scheduled Messages API to post `glade.assignment@1` frames on a timer, and gate allowed operations through static allowlist entries in `targets.toml`.

That design is genuinely simpler on day one: zero scheduler code in `supervisor.ts`, zero new Board protocol frames, and immediate reuse of the existing delegation claim loop.

Four concrete gaps make it untenable for real local automations. First, `@vercel/board` Scheduled Messages do not support 5-field cron schedules, IANA DST transitions, deterministic `pre_steps` (which avoid spending LLM tokens on quiet days), `missed_window` laptop-wake semantics, or manual **"Run now"** triggers—and in-process local Board timers drop on restart. Second, static allowlists in `targets.toml` lack canonical `definitionDigest` pinning, so editing a repo prompt silently changes what executes under standing credentials. Third, without a first-class `Proposed Plan`, unattended runs are trapped back in the broken binary of either pre-granting excessive standing write scopes or stalling mid-turn waiting on human approval. Fourth, omitting the Plan grammar fragments Workbench into incompatible approval models across desktop grants, local automations, and external cloud plans.

### Alternative 2: Board-resident automation definitions editable directly from Workbench UI

A compelling UX alternative is storing automation definitions and prompts directly on `@vercel/board` and exposing a full editor inside Workbench so operators can tweak schedules, prompts, and scopes from any browser on any device without touching TOML files.

We reject Board-resident editable definitions for v1 because they collapse the exact trust boundary that [RFC 0008](0008-lease-bound-desktop-grants-and-human-handoff.md) and [RFC 0010](0010-agent-mcp-session-tools.md) work hard to preserve. Any remote client or top-level coordinator holding the owner's Board credential (`profile === null`, including `glade-board mcp`) can write to Board channels; if Board messages were the editable source of truth for what executes locally on a developer's laptop, a prompt-injected coordinator could silently rewrite an automation's prompt or `pre_steps`. Keeping definitions in local or git-tracked TOML files gives operators code review via PRs, clean git history, offline availability, and strict local `control.sock` digest approval—while the `source` + `capabilities` model leaves room to support controlled local UI edits (`canEditScheduleInUi`) cleanly in a future revision without changing the wire protocol.

### Alternative 3: Require hard VM containment (`scb-sandbox`) for every automation on day one

A stricter security posture would refuse to model `host-narrowed` at all and require every local automation to execute inside a `guest-sandbox` microVM with SCB v0.1 credential binding from day one.

While `scb-sandbox` is unequivocally the stronger containment boundary—and the target destination in Slice 2 for credential-bearing and write-capable automations—blocking Slice 1 on universal microVM execution would fail developers' actual local workflows. Many high-value daily automations rely immediately on local repository checkouts, host-native harnesses, local toolchains, or RFC 0008 `browser-origin` personas tied to macOS Keychain and Touch ID. Refusing to support those honestly inside `glade-board` simply pushes developers back to unmonitored `launchd` scripts with zero digest pinning, zero overlap locks, and zero `Proposed Plan` gating. Labeling `host-narrowed` transparently in Slice 1 captures immediate safety wins—digest pinning, non-interactive `Proposed Plans`, deterministic `pre_steps`, and unified visibility—while giving operators a clean, zero-protocol-change upgrade path to `scb-sandbox` in Slice 2.

### Alternative 4: Add a `stageable` / paused-mid-run lifecycle state for partial inputs

Instead of failing closed on missing `required` `[[inputs]]` with an explicit human run-scoped `waive` trigger, an automation could declare `stageable = true` so a run pauses after `pre_steps` and waits for the operator to either reconnect the missing credential or resume with partial data.

We reject `stageable` because it reintroduces workflow-DAG and parked-session lifecycle complexity that conflicts directly with RFC 0011's core invariant (*unattended runs finish cleanly and never pause mid-execution*). Failing closed before the LLM turn with broker-owned `input-coverage.json` plus a single-click reconnect link and an optional human run-scoped waiver (`POST /v1/plans/run { slug, waive }`) solves the exact same operator need with zero parked state, zero stale-worktree reconciliation, and a single linear `pre_steps -> agent -> post_steps` execution model.

## Prior Art

- **[Vercel's Plan contract (`how-vercel-agent-accesses-production-safely`)](https://vercel.com/blog/how-vercel-agent-accesses-production-safely):** Directly inspired the three-way separation between standing `PlanTemplate`, 1:1 `Execution Plan`, and single-use `Proposed Plan`, the invariant that unattended runs finish cleanly and propose follow-up Plans instead of pausing mid-turn, and the 4-part `Intent` / `Work` / `Access` / `Enforcement` review grammar.
- **Sandbox Credential Binding (`vercel-labs/sandbox-credential-binding`, SCB v0.1) and `vercel-labs/guest-sandbox`:** Provide the `@scb/core` `ScbSessionBinder`, `scb.l7_rules`, `scb.companion` conditional companion headers, `SCB-09` permanent placeholder tombstones (`ScbSessionTombstone`), and secret-free `ScbProxyRequestSummary` telemetry that back Slice 2's `scb-sandbox` tier.
- **`tomdale/bb-plugin-workstreams`:** Informed the practical workstream and recurring-automation UX patterns for keeping quiet runs out of the human's attention band while surfacing actionable proposals cleanly.
- **`glade-board` foundation RFCs:** Builds directly on [RFC 0003](0003-board-mediation-and-delegation.md) (`HeldBoardTask` leases and `replay: 'never'`), [RFC 0004](0004-board-protocols.md) (`defineProtocol` namespace isolation), [RFC 0005](0005-worktree-checkpoints.md) and [RFC 0009](0009-host-session-and-local-resource-lifecycle.md) (warm-until-settled worktrees and portable checkpoints), [RFC 0007](0007-read-to-settle-and-delegation-provenance.md) (provenance discipline), [RFC 0008](0008-lease-bound-desktop-grants-and-human-handoff.md) (`control.sock`, `DesktopAuditWal`, `DesktopHandoffPanel`, Two-Part Seal, and narrowing honesty), and [RFC 0010](0010-agent-mcp-session-tools.md) (multi-signal delegated-worker fencing).
- **[ideas/plan-board-delegated-approvals.md](ideas/plan-board-delegated-approvals.md):** Stage 0 predecessor whose Plan provenance and approval-surface portion this RFC supersedes while leaving interactive mid-turn `attention-request` notifications orthogonal.

## Unresolved Questions

Slice 1 design decisions are settled for implementation (`stage: accepted`). Three bounded questions remain open for Slice 2, Slice 3, and post-Slice-1 dogfooding:

### Slice 2 `deterministic` action grammar

When Slice 2 introduces non-LLM `ProposedPlanExecution` (`kind: 'deterministic'`), should actions be restricted strictly to a typed, vetted action catalog (such as `git.push`, `github.create_pr`, `http.request`) with structured diff rendering, or also permit audited explicit argv commands when running inside hard `scb-sandbox` containment?

### Post-Slice-1 agent-to-broker proposal submission ergonomics

Slice 1 uses a run-directory `proposal-candidate.json` file parsed and independently verified by `supervisor.ts` at turn exit, which works uniformly across Claude Code, Codex, Antigravity, and Copilot with zero extra MCP wiring. Real Slice 1 dogfooding should test whether a narrow, attempt-scoped broker-local MCP tool (`plan_propose`) meaningfully improves schema validation feedback for models while preserving the exact same supervisor-side verification of `work`, `preflight`, `effectsDigest`, and `proposalDigest`.

### Slice 3 event-trigger (`type: 'board'`) rate-limiting and cycle prevention

Before enabling Board-event triggers in Slice 3, we need explicit fan-out caps and causal-chain cycle guards (`causalDepth` and trigger allowlists) so two peer machines watching overlapping channels can never trigger an infinite automation ping-pong loop.

### Open alignment questions for cross-team Plan & SCB review

Three targeted naming and boundary questions are intentionally flagged for alignment with Vercel's broader Plan and SCB authors before freezing RFC 0011 into `available`:

1. **Canonical name for run-scoped human input waivers:** Is `waive` on `POST /v1/plans/run` / `glade-plan.trigger@1.waivedInputs` the right shared vocabulary, or should it align with another term in the upstream Plan contract (for example, `overrideMissingInputs` or `allowDegradedInputs`)?
2. **Pinning `pre_steps` / `post_steps` script bytes by default vs. opt-in:** In Slice 1, `definitionDigest` pins the normalized TOML commands and `prompt_file` bytes, while referenced repo scripts (`app/scripts/*.ts`) evolve with git commits. Should hashing referenced local script bytes into `definitionDigest` be opt-in per step (`pin_files = [...]`) or default-on once Slice 2 `scb-sandbox` lands?
3. **Per-capability SCB Authoring Grant alignment (`[credentials.<capability>]` → `[grants.<grant>]`):** Slice 1 separates declared capabilities (`[credentials.<capability>]`) from shared backing OAuth grants (`[grants.<grant>]`) so reconnect UX dedupes cleanly without conflating Plan intent with provider consent bundles. How tightly should Slice 2's per-capability L7 rules mirror the exact Authoring Grant shape shared across Plans, Vercel Connect/Kit, and SCB v0.1 so upgrading a `[credentials.<capability>]` binding is strictly additive?

## Future Possibilities

Once Slice 1 and Slice 2 prove the Plan substrate in daily single-operator and multi-machine use, five natural extensions build directly on the same `glade-plan.*` protocol:

- **Relaxing prompt-only re-approval strictly under `scb-sandbox`:** Once Slice 2's hard `scb-sandbox` containment isolates the guest filesystem and network completely, strictly read-only, zero-credential `scb-sandbox` templates could safely opt into an access-pinned mode where non-widening prompt refinements do not force human re-approval—something intentionally withheld under Slice 1's same-user `host-narrowed` tier.
- **Capability-based fleet automation routing:** Composing Slice 3 with [ideas/capability-targeting-and-top-level-sessions.md](ideas/capability-targeting-and-top-level-sessions.md) lets an automation target capabilities (such as `scb-sandbox` or `desktop-broker` on a work-domain machine) rather than pinning a single machine hostname, while singleton overlap lock tasks guarantee exactly one peer executes each scheduled tick.
- **Per-schedule scoped credential sessions:** Optional integration with short-lived per-schedule scoped API session tokens narrows even `host-narrowed` runs to per-automation API principals without waiting for full VM migration.
- **Interactive mid-turn `attention-request` projection:** When the orthogonal mid-turn attention portion of [ideas/plan-board-delegated-approvals.md](ideas/plan-board-delegated-approvals.md) advances, stalled live interactive delegations can project directly into the same Unified Plan Inbox as a `PlanSource` item without altering unattended automations' `interactiveApproval: 'deny'` invariant.
- **Team-scoped approval policies for shared repositories:** Future multi-human Boards can layer optional multi-signer or code-owner approval requirements onto repository `PlanTemplate` digests while preserving each workstation's local `control.sock` final consent gate before executing on personal hardware.
