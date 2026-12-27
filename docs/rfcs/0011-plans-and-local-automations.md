---
stage: proposal
---

# RFC 0011: Plans and Local Automations

## Summary

Introduce a typed **Plan substrate** and supervisor-hosted **Local Automations** runtime across `@gladeai/glade-board-protocol`, `@gladeai/glade-board`, `glade-worker`, and Workbench. Instead of scattering recurring agent workflows across brittle per-machine `launchd` plists, ad-hoc cron jobs, local lockfiles, and blanket ambient credentials, `glade-board` separates **standing authorization** (`PlanTemplate`) from **per-run execution** (`Execution Plan`) and **single-use follow-up escalations** (`Proposed Plan`), governed over a new `glade-plan` protocol namespace (`glade-plan.*@1` via [RFC 0004](0004-board-protocols.md)'s `defineProtocol`, keeping `glade@1` and `glade-desktop@1` immutable) and confirmed strictly through [RFC 0008](0008-lease-bound-desktop-grants-and-human-handoff.md)'s local-only `control.sock` IPC boundary.

Four load-bearing architectural decisions organize the design. First, unattended automations **never pause mid-turn for human-in-the-loop approval** (`interactiveApproval: 'deny'`): when an automation encounters work beyond its standing template, it gathers evidence within baseline scopes, finishes cleanly, and emits a single-use `Proposed Plan` into the human's inbox without widening its standing template. Second, Workbench generalizes its shipped RFC 0008 `DesktopHandoffPanel` into one **Unified Plan Inbox** backed by a pluggable `PlanSource` interface—unifying presentation and correlation (Verified Principal Header, Two-Part Seal, and 4-part `Intent` / `Work` / `Access` / `Enforcement` grammar) while keeping authority strictly with each underlying substrate. Third, execution enforcement uses an honest three-tier union (`host-narrowed` | `browser-origin` | `scb-sandbox`) that labels same-user harness narrowing plainly in Slice 1 and composes with `vercel-labs/guest-sandbox` microVMs and **Sandbox Credential Binding (SCB v0.1)** (`@scb/core`) in Slice 2. Fourth, **Approval** (`glade-plan.decision@1`) is always separate from **Execution** (`glade-plan.execution@1`), with fresh local preflight checks (`effects_changed` fail-closed on drift) and a discriminated `Proposed Plan` execution union (`delegation` in Slice 1, non-LLM `deterministic` actions in Slice 2).

Today, recurring local agent tasks force a broken choice between unmonitored LaunchAgents with ambient credentials and headless runs that stall invisibly waiting on interactive prompts:

```toml
# Before: per-machine cron / LaunchAgent, ambient host credentials, local JSON state,
# no overlap lock across peers, and silent drift whenever a prompt or repo file changes.
# 0 7 * * 1-5 claude -p "$(cat ~/scripts/audit-prompt.txt)" --dangerously-skip-permissions
```

After this RFC, automations live as declarative local or repository TOML definitions backed by digest-pinned `PlanTemplate` approvals, deterministic `pre_steps`, lease-fenced `supervisor.ts` scheduling, and single-use `Proposed Plan` escalations:

```toml
# After: .glade/automations/nightly-dependency-audit.toml (source = "repository")
schema = 1
slug = "nightly-dependency-audit"
project = "acme/web"
title = "Nightly dependency audit"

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
workspace_mode = "worktree"   # retains warm RFC 0009 checkout for Proposed Plan handoff

[access]
workspace = "worktree-write"
network = "read-only-egress"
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

```ts
// When the 7:00 AM run finds a critical CVE requiring a PR and remote push (beyond its
// worktree-only, zero-credential template), it prepares the verified patch in its isolated
// worktree, finishes cleanly (`ok`), and emits a single-use Proposed Plan into the inbox:
//
//   Intent:      [fenced agent prose] "Upgrade foo@2.1.4 -> 2.1.5 to remediate CVE-2026-XXXX"
//   Work:        verified diffstat + RFC 0009 worktree checkpoint + target origin/main @ 9f4c12a
//   Access:      contents:write, pull_requests:write on acme/web (single-use; template unchanged)
//   Enforcement: host-narrowed (Slice 1) | scb-sandbox (Slice 2), fresh HEAD/digest preflight on approve
//
// Local confirmation over mode-0600 control.sock (never via glade-board mcp):
//   $ glade-board plan approve prop-01J... --surface cli-local
```

## Motivation

Developers already use coding agents to handle recurring operational and maintenance work: weekday morning briefings, scheduled dependency and lockfile audits, repository hygiene checks, or periodic billing and deployment verification. Yet running those workflows reliably across a workstation fleet today forces operators out of `glade-board` and back into brittle machine-local scripts—macOS `launchd` plists or cron entries, ad-hoc local JSON status files, PID lockfiles, and `localMac`-only UI popovers.

That homegrown layer fails on four fronts at once:

1. **No coherent authority boundary.** Unattended runs currently force an untenable binary. Either the script invokes a harness with blanket ambient host credentials and YOLO flags (`--dangerously-skip-permissions`, `danger-full-access`, unscoped shell tokens)—in which case editing a prompt file or pulling a repository commit silently widens what executes at 7:30 AM—or the script runs under conservative defaults and stalls invisibly mid-turn waiting for an interactive approval prompt when no human is at the keyboard.
2. **No cross-machine visibility or overlap fencing.** A `launchd` job running on a laptop leaves no durable run ledger on the Board, cannot coordinate with a second workstation running the same schedule, and degrades into stale lockfiles or catch-up storms when a laptop wakes from sleep.
3. **No structured path from routine observation to elevated action.** Most valuable scheduled jobs are 95% read-only observation and 5% occasional remediation. Today, there is no way for a read-only background run to prepare verified evidence (such as a tested patch in an isolated worktree) and hand a bounded, single-use escalation back to the human's main inbox without permanently widening the scheduled job's standing permissions.
4. **Fragmented approval surfaces.** Operators increasingly juggle authority requests from multiple substrates: local `glade-board` browser grants ([RFC 0008](0008-lease-bound-desktop-grants-and-human-handoff.md)), local automations and delegated follow-ups, and external hosted cloud automations. Without a shared Plan presentation grammar and pluggable read-through model, every substrate invents its own disconnected modal, CLI, and security vocabulary.

Meanwhile, `glade-board` has already built almost every piece of the underlying runtime needed to solve this cleanly. `packages/glade-board/src/supervisor.ts` runs a persistent login supervisor with health probing and `sweepPersistedClaims()`; `packages/glade-board/src/worker.ts` enforces fenced `HeldBoardTask` claim leases; [RFC 0004](0004-board-protocols.md) provides typed, versioned Board protocols (`defineProtocol`) with strict namespace isolation; [RFC 0009](0009-host-session-and-local-resource-lifecycle.md) manages warm-until-settled worktrees and portable checkpoints; [RFC 0010](0010-agent-mcp-session-tools.md) hardens multi-signal delegated-worker fencing; and [RFC 0008](0008-lease-bound-desktop-grants-and-human-handoff.md) already ships the local-only mode-`0600` confirmation socket (`control.sock`), fsynced `DesktopAuditWal`, `checkLocalDesktopConfirmation()`, and Workbench's `DesktopHandoffPanel.svelte` with its Two-Part Seal and verified-versus-untrusted provenance separation.

What is missing is the **Plan substrate** itself: a first-class separation between standing authorization (`PlanTemplate`), per-run execution (`Execution Plan`), and single-use follow-up escalations (`Proposed Plan`), paired with a supervisor-hosted scheduler and a unified Workbench inbox.

### Relationship to Stage 0 idea `plan-board-delegated-approvals`

This RFC builds directly on and **supersedes the Plan provenance and approval-surface portion** of [ideas/plan-board-delegated-approvals.md](ideas/plan-board-delegated-approvals.md). Where that Stage 0 sketch linked an external Plan surface to Board threads via `{ planRef, planDigest }` and inventoried per-host enforcement flags, RFC 0011 promotes the Plan itself into a typed `glade-plan.*` Board protocol with explicit `PlanTemplate` / `Execution Plan` / `Proposed Plan` lifecycles, honest three-tier enforcement, and local-only `control.sock` confirmation. The other half of that Stage 0 idea—ephemeral mid-turn `attention-request` notifications for stalled *interactive* delegated turns—remains cleanly orthogonal and can project into the exact same Unified Plan Inbox when promoted separately, while unattended automations under RFC 0011 strictly refuse mid-turn HITL pauses (`interactiveApproval: 'deny'`).

## Guide-Level Explanation

Four conceptual distinctions organize the architecture. Keeping them explicit avoids silent privilege creep, prevents false security claims, and allows local automations, RFC 0008 desktop grants, and external cloud automations to share one human mental model without blurring trust boundaries.

### Standing `PlanTemplate`, per-run `Execution Plan`, and single-use `Proposed Plan`

Inspired by [Vercel's public Plan contract](https://vercel.com/blog/how-vercel-agent-accesses-production-safely), RFC 0011 splits every automated workflow into three distinct artifacts rather than conflating a schedule, its permissions, and its outputs:

1. **Automation and standing `PlanTemplate` (`kind: 'template'`).** An **Automation** is a declarative local or repository TOML file defining triggers (cron, manual, or Slice 3 Board events), deterministic `pre_steps`, and an optional agent or deterministic workload. Local TOML files plus `supervisor.ts` are the authoritative Automation engine; `@vercel/board`'s `automations/*` channels serve strictly as the cross-machine visibility mirror and singleton overlap ledger. Compiling an automation produces an immutable **`PlanTemplate`**: the standing bundle of schedule, budget caps, work, requested `Access`, `Enforcement` tier, and canonical `definitionDigest` authorizing future runs. Templates **never mutate in place** and **never execute directly**. Editing an automation file produces a new `pending` template revision rather than silently rewriting an approved one.
2. **Per-run `Execution Plan` (`kind: 'execution'`).** Every triggered run spawns a 1:1 **`Execution Plan`** bound to one approved `PlanTemplate` digest and one overlap claim (a singleton Board lock task for multi-machine schedules, or a local lockfile for offline single-machine schedules). It records deterministic `pre_steps` outcomes, bounded agent turn results, secret-free enforcement telemetry, and run status (`running` | `ok` | `degraded` | `failed` | `auth_required` | `skipped_overlap`). Ordinary quiet runs stay in the Automations ledger and never clutter the operator's `Needs attention` inbox.
3. **Single-use `Proposed Plan` (`kind: 'proposed'`).** Unattended runs execute strictly non-interactively (`interactiveApproval: 'deny'`). **An unattended automation must never pause mid-turn waiting for a human to click Approve.** When a run discovers useful work beyond its standing `PlanTemplate`—such as pushing a branch and opening a PR, applying an incident remediation, or writing to an external service outside baseline scope—it gathers as much evidence as it can within its standing scopes, checkpoints its worktree, finishes cleanly, and emits a single-use **`Proposed Plan`** into the unified Plan inbox. Interactive delegated turns (`origin.kind === 'agent'`) can also emit the exact same `Proposed Plan` artifact when proposing an elevated follow-up action for human review.

Approving a `Proposed Plan` authorizes **at most one execution** (concurrent or repeated starts fail closed with a conflict error) and **never widens the standing `PlanTemplate`**. Tomorrow morning's scheduled run still executes with the original minimal standing scope.

#### Strict `definitionDigest` pinning in v1

Silent prompt, schedule, budget, or script drift is the primary supply-chain failure mode of recurring automations: if a repository commit modifies `.glade/automations/nightly-dependency-audit.toml` or its referenced prompt—changing the cron cadence to every minute, raising `max_budget_usd`, adding a `pre_steps` command, or steering the prompt to exfiltrate local files—the next scheduled tick must not execute unreviewed changes under yesterday's approval.

In v1, **every `PlanTemplate` enforces strict `definitionDigest` pinning** covering the entire normalized definition: `schedule` (`cron`, `timezone`, `missed_window`), `[policy]` turn and budget caps, `pre_steps`, `access`, `enforcement`, and the exact bytes of `prompt_file` / inline `prompt`. Any edit changes `definitionDigest`, moves the template to `pending`, and pauses scheduled ticks until a human explicitly re-approves the new digest over local `control.sock`. Enabling or disabling a schedule is strictly a scheduling toggle and **never** approves a `pending` template.

Local workstations intentionally keep human-only `control.sock` re-approval even for read-only templates in Slice 1: under `host-narrowed`, a same-user harness still shares OS-user visibility into the host filesystem, so an unreviewed prompt edit on a read-only template is not risk-free until Slice 2's `scb-sandbox` hard containment arrives (see [Future Possibilities](#future-possibilities)).

### Unifying presentation and correlation, never authority

Operators should not have to check three separate panels to see what wants their approval right now. Workbench generalizes its shipped RFC 0008 `DesktopHandoffPanel.svelte` into one **Unified Plan Inbox** where every pending authority item—a `PlanTemplate` approval, a single-use `Proposed Plan`, a live RFC 0008 `browser-origin` expand/handoff request, or an external read-through automation card—renders using the same three visual invariants:

1. **Verified Principal Header:** Visually separates broker-derived facts (automation slug, repository/project, machine, enforcement tier, exact target branch/HEAD or origin, template digest) from untrusted agent prose (rendered inside a visually fenced quote block labeled as an unverified agent note, exactly as `DesktopHandoffPanel.svelte` already does for `req.untrustedAgentReason`).
2. **Two-Part Seal:** Preserves RFC 0008's compact Authority-versus-Credential visual grammar—an outer **Authority ring** indicating standing vs. single-use vs. pending approval state, and an inner **Credential dot** distinguishing secret-free / local-only / browser-persona / SCB-bound credential custody.
3. **Four-Part Plan Grammar (`Intent` / `Work` / `Access` / `Enforcement`):** Every card answers the same four human review questions in the same order: *why* the plan exists (`Intent`, fenced prose), *what exact actions or diff* it will run (`Work`, verified commands/diffstat/checkpoint), *what scopes and credentials* it touches (`Access`), and *how honestly and strongly* those bounds are enforced (`Enforcement`).

Crucially, **unifying presentation never unifies authority**:

> **Workbench unifies presentation and correlation; each execution substrate remains sole authority for enforcement, drift preflight, and confirmation.**

Local `glade-board` automations, `Proposed Plans`, and RFC 0008 desktop grants confirm exclusively through the local supervisor's mode-`0600` `control.sock`. External cloud substrates—exemplified in Slice 1 by an optional read-only CLI adapter for a hosted Plan-based automations service, such as `cloud-automations-cli`—plug into Workbench through a clean TypeScript **`PlanSource`** interface as read-through projections. An external `PlanSource` card renders side-by-side in the unified inbox and links out to its own authoritative confirmation surface (for example, the provider's web dashboard or CLI), with **zero cloud token custody in Workbench** and strict archive/privacy isolation (external cards never fabricate Board `SessionRef`s in `radar.ts` and never write frames to `@vercel/board`).

### Honest three-tier `Enforcement` (`host-narrowed` | `browser-origin` | `scb-sandbox`)

Extending RFC 0008's honesty invariant, RFC 0011 refuses to label a same-user CLI wrapper as a hard OS sandbox. Every `PlanTemplate` and `Proposed Plan` declares one variant of a discriminated three-tier `Enforcement` union, and CLI output, Board frames, and Workbench cards render the exact tier transparently:

| Tier | Slice | Mechanism | What It Genuinely Enforces | Honest Boundary |
| --- | --- | --- | --- | --- |
| `host-narrowed` | Slice 1 | Host-side harness execution with compiled harness-native allowlists (`claude --tools` / `--allowedTools`, `codex -a never exec --sandbox read-only\|workspace-write`, extended `glade-worker google run` settings), deterministic `pre_steps` with scrubbed ambient tokens, and optional short-lived per-schedule scoped API session tokens when available | Tool and workspace narrowing against ordinary agent mistakes, non-interactive execution (`interactiveApproval: 'deny'`), lease-fenced lifetime, budget/turn caps, and structured audit frames | Explicitly labeled **narrowed, not hard-sandboxed**: a same-user shell-capable harness and repo-controlled build files (`package.json`, `.npmrc`, git hooks) still execute under the operator's OS account |
| `browser-origin` | Slice 1 | Composes directly with [RFC 0008](0008-lease-bound-desktop-grants-and-human-handoff.md)'s dedicated-profile `browser-origin` standing grants (private-pipe Chrome + CDP `Fetch` origin fence) | Origin-scoped background web observation using named browser personas without stealing focus, terminated deterministically on run exit or lease loss | Unattended runs remain non-interactive: encountering a login/Touch ID wall terminates cleanly as `auth_required` or emits a `Proposed Plan` rather than blocking on a mid-turn handoff unless triggered interactively |
| `scb-sandbox` | Slice 2 | Hard microVM and network-edge containment backed by `vercel-labs/guest-sandbox` + **Sandbox Credential Binding (SCB v0.1)** (`@scb/core`, `vercel-labs/sandbox-credential-binding`) | `git`, `gh`, `pnpm`/`npm`, untrusted-repo `pre_steps`, and arbitrary CLI scripts run inside an isolated guest VM holding **zero raw secrets**—only opaque placeholders substituted at the host egress proxy with L7 rules (`scb.l7_rules`), conditional companion headers (`scb.companion`), permanent `SCB-09` tombstone revocation, and secret-free `ScbProxyRequestSummary` telemetry | Hard containment boundary against both prompt injection and arbitrary shell execution inside the guest |

Modeling all three tiers explicitly lets operators adopt local automations immediately in Slice 1 on workflows that need local worktrees or authenticated browser personas, while upgrading security-sensitive or credential-bearing automations to hard `scb-sandbox` isolation in Slice 2 without changing the Plan protocol or Workbench UX.

### Separating Approval from Execution, and the `Proposed Plan` execution union

Clicking **Approve** on a `Proposed Plan` is never the same event as completing the underlying action. Conflating approval and execution hides dispatch errors, makes retries unsafe, and lets a stale approval execute against drifted repository state.

RFC 0011 keeps them strictly distinct:

1. **Approval (`glade-plan.decision@1`):** Recorded locally via `control.sock` + fsynced WAL and mirrored to the owner-only `plans/control` channel, binding `(proposalId, proposalDigest, decision, confirmationSurface, brokerNonce)`. Here **`proposalDigest`** pins the entire `GladePlanProposalV1` presented to the human (including untrusted `intent` and `execution.prompt`), while **`effectsDigest`** pins only the semantic execution payload (`work + access + enforcement + preflight + execution`). Approval records human intent; it never claims the action succeeded.
2. **Fresh local preflight immediately before dispatch:** After local approval lands—and before starting any worker or command—the supervisor runs a fresh preflight against live local and remote state: verifying target branch and `HEAD` OID (including a fresh `git ls-remote origin <branch>` check when a remote branch is configured), `workspace` / `allowed_domains` policy ceilings in `targets.toml`, `effectsDigest` integrity, and credential readiness. If `origin/main` moved or the underlying repository/template drifted while the card waited in the inbox, preflight **fails closed with `effects_changed`** and records a refused `glade-plan.execution@1` rather than executing blindly against moved state.
3. **Execution (`glade-plan.execution@1`) over a discriminated union (`delegation` | `deterministic`):**
   - **`delegation` (Slice 1):** Dispatches a single-use, lease-fenced `glade-board` worker turn with the newly approved `Access` and `Enforcement` envelope. When the preceding automation run produced a warm [RFC 0009](0009-host-session-and-local-resource-lifecycle.md) worktree still pinned in `transfer_pending` (default `24h` TTL) or within post-consumption grace (`60m`), execution reuses it cleanly; if reaped, it cold-starts from the portable Git checkpoint.
   - **`deterministic` (Slice 2):** Executes a declared non-LLM action step (for example, an exact `git push`, `gh pr create` / `gh pr merge`, or scoped HTTP call inside `scb-sandbox` or a verified local runner) with **zero second LLM turn**—honoring the principle that the same Plan approval and enforcement runtime works identically with or without an LLM in the loop.

### Walking through `nightly-dependency-audit`

To see how every piece fits together across quiet days, escalations, drift, and operational faults, trace a concrete automation—`nightly-dependency-audit` on `acme/web`, scheduled at `0 7 * * 1-5` (`America/Los_Angeles`) with `missed_window = "2h"`.

```mermaid
sequenceDiagram
    participant S as Supervisor Scheduler (supervisor.ts)
    participant W as Worker / Pre-Steps (worktree)
    participant Board as Board (automations/* + plans/control)
    participant UI as Unified Plan Inbox (Workbench / CLI)

    Note over S,Board: Approved PlanTemplate (worktree-write, read-only-egress, zero credentials)
    S->>Board: Claim singleton overlap task + glade-plan.trigger@1
    S->>W: Run deterministic pre_steps (git fetch, pnpm audit --json)
    alt No actionable CVEs (ordinary quiet weekday)
        W-->>S: exit 0 (short-circuit; zero LLM tokens spent)
        S->>Board: glade-plan.run@1 (status: "ok")
        Note over UI: Stays quietly in Automations ledger (not Needs attention)
    else Critical CVE found
        S->>W: Launch bounded non-interactive turn (interactiveApproval: "deny")
        W->>W: Investigate CVE, test lockfile upgrade in RFC 0009 worktree
        W-->>S: Candidate proposal file + worktree checkpoint
        S->>S: Verify diffstat/HEAD, compute effectsDigest + proposalDigest, mint brokerNonce
        S->>Board: glade-plan.run@1 (status: "ok") + glade-plan.proposal@1 (mirror)
        S-->>UI: Unified Inbox card (Verified Header + Two-Part Seal + 4-part Plan + fenced prompt)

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

At 7:00 AM Tuesday, `supervisor.ts`'s DST-aware cron loop fires `nightly-dependency-audit`, acquires the automation's singleton overlap claim on `automations/nightly-dependency-audit`, and runs its deterministic `pre_steps`: `git fetch origin main` followed by `pnpm audit --json` (permitted by `network = "read-only-egress"` to `github.com` and `registry.npmjs.org`, with ambient cloud/git/package tokens scrubbed from the subprocess environment). Because `pnpm audit` exits `0` and `skip_agent_if_exit_zero = true`, the supervisor skips the LLM turn entirely, records `glade-plan.step@1` and `glade-plan.run@1` (`status: 'ok'`), and releases the overlap claim. Zero tokens are spent, and the quiet success stays in the Automations ledger without touching `Needs attention`.

#### 2. Escalation via a single-use `Proposed Plan`

At 7:00 AM Wednesday, `pnpm audit --json` flags a critical CVE in a transitive dependency. The standing `PlanTemplate` grants isolated local worktree edits (`workspace = "worktree-write"`) and read-only registry/fetch access (`network = "read-only-egress"`, `credentials = []`), so the bounded non-interactive agent turn investigates the advisory in an isolated [RFC 0009](0009-host-session-and-local-resource-lifecycle.md) worktree, verifies the minimal lockfile upgrade and test suite locally, and prepares a clean patch. Pushing a branch and opening a pull request requires `contents:write` and `pull_requests:write`—authority the standing template intentionally lacks.

Rather than pausing mid-turn for approval or silently failing, the run writes a structured candidate proposal file in its run directory and finishes `ok`. `supervisor.ts` independently verifies the worktree diffstat, checkpoint bundle, and `origin/main` base OID (`9f4c12a`), computes `effectsDigest` and `proposalDigest`, stores the pending proposal locally (minting `brokerNonce`), pins the warm worktree, and mirrors `glade-plan.proposal@1` to the Board. When the developer opens Workbench at 8:15 AM, a single card sits in `Needs attention` with a Verified Principal Header (`nightly-dependency-audit · acme/web · mac:dev-laptop`), Two-Part Seal, fenced agent `Intent` and `execution.prompt`, verified diffstat and base commit `9f4c12a` in `Work`, elevated `contents:write` + `pull_requests:write` in `Access`, and `host-narrowed` (Slice 1) / `scb-sandbox` (Slice 2) in `Enforcement`. Clicking **Approve** validates over local `control.sock`, runs fresh preflight, executes the single-use `Proposed Plan` once to push the branch and open the PR, and leaves `nightly-dependency-audit`'s standing `PlanTemplate` strictly scoped to local worktree preparation with zero credentials.

#### 3. Tricky edge cases: definition edits and `HEAD` drift

Two real-world mutations test the safety boundary immediately:

- **Editing the automation definition in git:** Suppose a teammate merges a PR editing `.glade/automations/nightly-dependency-audit.toml` (or its prompt file) to add a credential binding, tweak the cron schedule, raise `max_budget_usd`, or add a `pre_steps` command. On the next supervisor scan, the file's canonical `definitionDigest` no longer matches the locally approved digest: the template transitions to `pending`, future 7:00 AM ticks pause automatically, and a single re-approval card appears in Workbench showing the exact diff before any unreviewed change runs on the developer's machine.
- **Target branch drift before approval:** Suppose `origin/main` advances from `9f4c12a` to `b81e04d` between 7:04 AM (when the `Proposed Plan` was emitted) and 8:15 AM (when the human clicks Approve). The broker records the human's decision (`glade-plan.decision@1`), runs fresh local preflight (including `git ls-remote origin main`), detects that `expectedHeadOid !== actualHeadOid`, and **fails closed** with `glade-plan.execution@1` (`status: 'refused'`, `errorCode: 'effects_changed'`) rather than pushing or rebasing blindly against moved upstream state.

#### 4. Operational failure modes

Five mundane operational hazards are designed into the contract from day one rather than patched later:

- **Expired credentials (`auth_required`):** If a Slice 1 `browser-origin` persona or Slice 2 SCB credential binding has an expired OAuth token or session, the run terminates cleanly as first-class `status: 'auth_required'` with an exact reconnect command (never disguised as a generic crash or stalled prompt) and surfaces once in `Needs attention`.
- **Laptop sleep and dark-wake:** If the developer's laptop sleeps through 7:00 AM and wakes at 8:15 AM (within `missed_window = "2h"`), `supervisor.ts` observes macOS dark-wake / wake transitions and fires **once** with zero catch-up storm across missed days. If the laptop wakes at 10:30 AM (outside `missed_window`), the missed 7:00 AM tick is recorded as cleanly skipped.
- **Overlap locking across manual and scheduled triggers:** If the developer clicks **Run now** while the 7:00 AM run still holds the automation's singleton overlap claim, the overlapping trigger fails closed as `skipped_overlap` rather than spawning two concurrent worktrees against the same schedule. Crash recovery via `sweepAutomationClaims()` reconciles orphaned claims cleanly on restart.
- **Runaway background spend or tool loops:** Per-automation `max_turns`, `max_budget_usd`, machine-level `UsageGate` caps, and repeated-tool-call circuit breakers terminate runaway background runs as `degraded` or `failed` before they burn through daily token budgets overnight.
- **Recursive automation spawning:** Automated runs cannot create, modify, enable, or approve automations, `PlanTemplates`, or `Proposed Plans`—enforced structurally via `origin.kind === 'automation'`, [RFC 0010](0010-agent-mcp-session-tools.md)'s multi-signal worker fencing, and omitting Plan approval from `glade-board mcp`.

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

Automation TOML files use standard `snake_case` keys (`missed_window`, `workspace_mode`, `max_budget_usd`, `pre_steps`), which the supervisor normalizes to `camelCase` protocol fields (`missedWindow`, `workspaceMode`, `maxBudgetUsd`, `preSteps`) before hashing and wire serialization.

The supervisor computes one canonical SHA-256 hex **`definitionDigest`** using JSON Canonicalization Scheme (JCS, `RFC 8785`) over the entire normalized automation definition: `schema`, `slug`, `project`, `schedule` (`cron`, `timezone`, `missedWindow`, trigger kind), `policy` (`interactiveApproval`, `maxTurns`, `maxBudgetUsd`, local `UsageGate` overrides), `preSteps`, `access`, `enforcement`, and the exact bytes of `prompt_file` / inline `prompt`. In v1, every `PlanTemplate` enforces strict `definitionDigest` pinning—any change to cadence, spend limits, commands, scopes, or prompt text invalidates the standing approval and moves the template to `pending`.

Standing `PlanTemplate` approvals are persisted **strictly on the local machine** using the exact trust pattern shipped in [RFC 0008](0008-lease-bound-desktop-grants-and-human-handoff.md) (`addDesktopStandingGrantViaWorker` invoking `glade-worker config desktop-allow --json` in `crates/glade-worker/src/config.rs`): on verified local confirmation over `control.sock`, the broker calls an atomic `glade-worker config plan-approve --json` write persisting `{ templateId, slug, source, approvedDigest, approvedAt, approvedBySurface }` in mode-`0600` **`<configDir>/plan-approvals.json`** (sibling to `targets.toml` under `~/.config/agent-delegation/` or `%APPDATA%\agent-delegation\`, keeping human-edited `targets.toml` free of churning SHA-256 digests).

The Board channels `automations/registry` and `plans/control` are **strictly write-only visibility and audit mirrors**—never read as local execution authority. Only local `control.sock` confirmations and the machine-local mode-`0600` `plan-approvals.json` store authorize execution on a workstation.

### 2. Typed `glade-plan.*` protocol and channel isolation

Plan and automation wire frames live in a dedicated [RFC 0004](0004-board-protocols.md) protocol (`name: 'glade-plan'`, `version: 1`) exported from `@gladeai/glade-board-protocol/plan`.

#### Backward compatibility with `glade@1` and `glade-desktop@1`

Because `reduceProtocolThread()` (`packages/protocol/src/protocol.ts`) filters blocks strictly by `${protocol.name}.`, placing all Plan frames under `glade-plan.*@1` keeps both `glade@1` (`packages/protocol/src/collaboration.ts`) and `glade-desktop@1` (`packages/protocol/src/desktop.ts`) **100% immutable**. Older coordinators and workers ignore `glade-plan.*` frames cleanly—never emitting `unknown_frame` or marking `round.malformed = true`—and `glade.assignment@1`'s existing `origin.kind` enum (`'human' | 'agent'`) stays untouched.

#### Channel isolation

| Channel | Visibility / Writer Authority | Purpose |
| --- | --- | --- |
| `automations/registry` | Owner-only (`isOwnerRecord()` + `requirePerson: true`); written by local supervisors | Write-only cross-machine visibility mirror of local/repository automation definitions, current `PlanTemplate` digests, approval status, and next scheduled tick per machine (never read as local execution authority) |
| `automations/<slug>` | Owner + claimed automation worker profile (`board.as(profile)`) | Per-automation run ledger (`trigger`, `step`, `run`, `proposal`, `execution` frames) and singleton overlap lock task |
| `plans/control` | Owner-only (`isOwnerRecord()` + `requirePerson: true`); single-writer local broker (mirroring `desktop/control`) | Write-only audit log for local `PlanTemplate` approvals/revocations and single-use `Proposed Plan` decisions (never read as local execution authority) |

#### Frame table

All seven frames carry `noSync: true` and deterministic idempotency keys:

| Schema | Channel | Posted By | `noSync` | Idempotency Key | Authoritative Meaning |
| --- | --- | --- | --- | --- | --- |
| `glade-plan.template@1` | `automations/registry` | Local supervisor (owner credential) | `true` | `template:<machineId>:<slug>:<definitionDigest>` | Immutable `PlanTemplate` snapshot (`pending` \| `approved` \| `superseded` \| `revoked`), `definitionDigest`, `Access`, `Enforcement`, and `capabilities`. |
| `glade-plan.trigger@1` | `automations/<slug>` | Local supervisor | `true` | `trigger:<slug>:<triggerKey>` | Trigger record (`cron` \| `manual` \| `board`), scheduled instant, missed-window disposition, and `origin.kind === 'automation'`. |
| `glade-plan.step@1` | `automations/<slug>` | Claimed supervisor / worker | `true` | `step:<runId>:<stepId>` | Outcome of a deterministic `pre_steps` command or bounded agent turn (exit code, duration, redacted summary, artifact refs). |
| `glade-plan.run@1` | `automations/<slug>` | Local supervisor | `true` | `run:<runId>:<phase>` | 1:1 `Execution Plan` status (`running` \| `ok` \| `degraded` \| `failed` \| `auth_required` \| `skipped_overlap`), usage totals, optional `reconnectCommand`, and secret-free SCB telemetry summary. |
| `glade-plan.proposal@1` | `automations/<slug>` (and linked delegation thread if applicable) | Local supervisor mirror (broker-verified) | `true` | `proposal:<runId>:<proposalId>` | Single-use `Proposed Plan` mirror with 4-part grammar (`intent`, `work`, `access`, `enforcement`), `effectsDigest`, preflight expectations, and discriminated `execution` spec. |
| `glade-plan.decision@1` | `plans/control` | Local broker (owner credential, from verified `control.sock` IPC) | `true` | `<targetId>:decision:<brokerNonce>` | Single-use, digest-bound human decision (`approved` \| `denied` \| `revoked`) for either a `PlanTemplate` (`definitionDigest`) or a `Proposed Plan` (`proposalDigest`), recording `confirmationSurface`. |
| `glade-plan.execution@1` | `automations/<slug>` (and sibling on delegation thread for `delegation`) | Local supervisor | `true` | `exec:<proposalId>:1` | At-most-once execution record (`dispatched` \| `succeeded` \| `failed` \| `refused`), typed `errorCode` (`effects_changed` \| `policy_denied` \| `proposal_expired` \| `already_executed`), and resulting delegation `threadId` or deterministic output refs. |

#### Core TypeScript payload contracts

```ts
export const GLADE_PLAN_PROTOCOL_NAME = 'glade-plan' as const
export const PLANS_CONTROL_CHANNEL = 'plans/control' as const
export const AUTOMATIONS_REGISTRY_CHANNEL = 'automations/registry' as const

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
      /** Honest static notice: same-user harness narrowing, not a hard OS sandbox. */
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
      readonly colleague: string
      readonly project: string
      readonly workspaceMode: 'worktree' | 'required' | 'none'
      readonly warmResourceId?: string | undefined
      readonly inputCheckpointAttachmentId?: string | undefined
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
  readonly project: string
  readonly source: AutomationSource
  readonly state: 'pending' | 'approved' | 'superseded' | 'revoked'
  /** SHA-256 hex (JCS RFC 8785) covering schedule, policy caps, pre_steps, access, enforcement, and prompt bytes. */
  readonly definitionDigest: string
  readonly access: PlanAccessSpec
  readonly enforcement: PlanEnforcementSpec
  readonly capabilities: AutomationCapabilities
  readonly updatedAt: string
}

export interface GladePlanProposalV1 {
  readonly proposalId: string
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
    readonly checkpointRef?: string | undefined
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
  readonly status: 'dispatched' | 'succeeded' | 'failed' | 'refused'
  readonly errorCode?: PlanExecutionRefusalCode | undefined
  readonly delegationThreadId?: string | undefined
  readonly artifacts?: readonly string[] | undefined
  readonly recordedAt: string
}
```

#### Agent-to-broker `Proposed Plan` submission, single-use guard, and anti-recursion

1. **Broker-verified submission boundary:** A finished automation run never mints its own `Proposed Plan` directly onto the local confirmation inbox or via raw Board messages. Instead, the run writes a structured candidate file (`proposal-candidate.json`) inside its isolated run directory (`runs/<runId>/`) containing its untrusted `intent`, requested `access`, and candidate `execution` payload. At turn completion, `supervisor.ts` parses and validates that candidate against local policy ceilings, **independently computes** broker-verified `work` (`diffstat`, `files`, `checkpointRef`), `preflight` (`expectedHeadOid` from local + remote refs), `effectsDigest`, and `proposalDigest` (SHA-256 JCS of the full finalized `GladePlanProposalV1`), stores the pending proposal in local broker state (minting an in-memory `brokerNonce`), and mirrors `glade-plan.proposal@1` to Board. The local broker **never** mints a `brokerNonce` or populates the local approval inbox from raw `glade-plan.proposal@1` frames read off `@vercel/board`.
2. **At-most-once `Proposed Plan` execution:** The local broker maintains a durable mode-`0600` execution-claim ledger keyed by `proposalId` (backed by the fixed idempotency key `exec:<proposalId>:1` on Board). A second or concurrent approval/start for the same `proposalId` fails closed with HTTP `409 proposal_already_executed` (or `409 proposal_in_flight`) and records `errorCode: 'already_executed'`, never dispatching twice.
3. **Multi-signal anti-recursion enforcement:** Scheduled runs set `GLADE_AUTOMATION_RUN=1` in the worker environment and extend `isDelegatedWorkerEnv()` inside `detectDelegatedWorkerFence()` (`packages/glade-board/src/mcp.ts`)—which already combines three independent signals: **`env`** (`GLADE_DELEGATED_WORKER=1`, `GLADE_DESKTOP_SHIM_SOCKET`, `GLADE_DESKTOP_BROKER_SOCKET`), **`cwd`** (`worktrees/` and `runs/` paths), and **`ancestor`** (process-tree walk for `glade-worker` / `glade-board`). Combined with `origin.kind === 'automation'` on `glade-plan.*` frames and omitting Plan/Template approval from `glade-board mcp`, automated runs cannot mutate or approve automations even under harnesses that strip individual environment variables.
4. **Human-approved `delegation` provenance:** When a human locally approves a `Proposed Plan` with `execution.kind === 'delegation'`, the supervisor dispatches a standard `glade.assignment@1` stamped with `origin: { kind: 'human', label: 'plan:<proposalId>' }` (preserving `glade.assignment@1`'s existing schema untouched) plus a sibling `glade-plan.execution@1` frame on the same thread linking back to `proposalId` and `decisionMessageId`.

### 3. Local confirmation IPC plane, routes, and WAL durability

Rather than creating a second local daemon or socket, RFC 0011 extends [RFC 0008](0008-lease-bound-desktop-grants-and-human-handoff.md)'s mode-`0600` local confirmation IPC plane (`packages/glade-board/src/desktop-ipc.ts`, `<rootDir>/desktop/control.sock` on Unix and `\\.\pipe\glade-board-desktop-<hash>` on Windows) and fsynced write-ahead audit log pattern (`packages/glade-board/src/desktop-wal.ts`):

1. **Explicit `control.sock` HTTP routes:** Alongside `desktop-ipc.ts`'s existing `GET /v1/health`, `GET /v1/inbox`, `POST /v1/decisions`, and `POST /v1/grants/:id/{revoke,focus}` routes, the broker adds three Plan endpoints over the same mode-`0600` socket:
   - `GET /v1/plans/inbox` — returns locally pending `PlanTemplate` approvals, locally verified `Proposed Plans` (with in-memory `brokerNonce`), and `auth_required` items.
   - `POST /v1/plans/decisions` — validates `{ targetKind, targetId, targetDigest, decision, confirmationSurface, brokerNonce }` (`definitionDigest` for templates; `proposalDigest` for proposals), fsyncs the local WAL, persists `plan-approvals.json` or runs fresh preflight + dispatch, and enqueues `glade-plan.decision@1`.
   - `POST /v1/plans/run` — triggers an explicit local manual run (`Run now`) for an already-approved automation slug (never bypassing `pending` template approval).
2. **Shared local-only confirmation surfaces:** `workbench-local` (gated by `checkLocalDesktopConfirmation()` in Workbench's `app/src/lib/server/desktop.ts` plus strict origin enforcement in `app/src/hooks.server.ts`, described in Section 6), loopback-only `inspector-local`, and `cli-local` (`glade-board plan list | inspect | approve | deny | revoke | run`) all talk exclusively to `control.sock`.
3. **Local WAL + write-ahead `plans/control` outbox:** Before persisting a template approval (`glade-worker config plan-approve`) or starting a `Proposed Plan` preflight/execution, the broker fsyncs the decision into its mode-`0600` audit WAL (`<rootDir>/plans/audit-wal.jsonl`) and writes `glade-plan.decision@1` to `plans/control` using `<targetId>:decision:<brokerNonce>`. Transient Board network blips flush reliably via the outbox without blocking local offline operation or losing audit records.

### 4. Supervisor scheduler, overlap locking, and failure-mode controls

Scheduling lives inside `runSupervisedWorkers()` (`packages/glade-board/src/supervisor.ts`) rather than relying on `@vercel/board` timers or per-automation OS cron entries:

1. **DST-aware IANA cron loop and explicit offline semantics:** Each enabled, locally approved automation evaluates its 5-field cron expression against its declared IANA timezone (`Intl.DateTimeFormat` / IANA TZ rules) using monotonic plus wall-clock drift checks so spring-forward gaps never double-fire and fall-back repeated hours fire exactly once at the first occurrence. Offline execution follows the automation's topology cleanly:
   - **`source: 'local'` single-machine automations:** Acquire an exclusive machine-local lockfile (`<rootDir>/plans/locks/<slug>.lock`) so they continue firing reliably while the laptop is offline, flushing `glade-plan.*` ledger frames once Board connectivity returns.
   - **Multi-machine / fleet automations:** Require acquiring the singleton overlap task on `@vercel/board` and **fail closed** when Board is unreachable rather than risking two disconnected peers running the same fleet schedule simultaneously.
2. **macOS dark-wake awareness and `missed_window`:** On macOS, the supervisor listens for system sleep/wake notifications (`IOPMrootDomain` power-state transitions) and wall-clock jumps. On wake, each automation checks its `missed_window` setting (default `"skip"`; optional duration such as `"2h"`): if one or more ticks elapsed while asleep and the most recent scheduled tick falls inside `missed_window`, the supervisor fires **at most one** coalesced run (zero catch-up storm). If outside `missed_window`, it records a clean skipped trigger without waking the harness.
3. **Singleton overlap lock task and dedicated `sweepAutomationClaims()`:** For Board-coordinated schedules, each automation slug owns one **singleton lock task** on `automations/<slug>` claimed as a fenced `HeldBoardTask` for the duration of a run and released on exit, persisted in a dedicated automation claim store (`<rootDir>/plans/claims/`). If a scheduled or manual trigger arrives while that singleton task is already claimed (locally or on a peer machine), the supervisor records `glade-plan.run@1` (`status: 'skipped_overlap'`) immediately and does not launch a second run. On supervisor startup after a crash, a dedicated **`sweepAutomationClaims()`** reducer over `glade-plan.*@1` frames—explicitly separate from `worker.ts`'s `glade@1` `sweepPersistedClaims()`—reconciles orphaned lock claims without replaying uncertain runs (`replay: 'never'`).
4. **Deterministic `pre_steps` with extended environment sanitization:** `pre_steps` run sequentially via `subprocess.ts` inside the materialized workspace/worktree prior to starting any model session. When `skip_agent_if_exit_zero = true` and a check exits `0`, the run completes `ok` with zero LLM invocation. Because `sanitizedEnv()` in `packages/glade-board/src/subprocess.ts` currently strips only LLM API keys (`ANTHROPIC_*`, `OPENAI_*`, `GEMINI_*`, `AGY_LLM_GATEWAY_*`, `GOOGLE_*`, `AGY_ADC_AUTH`), Slice 1 extends `pre_steps` environment sanitization to also scrub ambient cloud, git, and package-registry tokens (`GH_TOKEN`, `GITHUB_TOKEN`, `AWS_*`, `NPM_TOKEN`, `VERCEL_TOKEN`, etc.) unless explicitly configured by an approved credential binding. In Slice 1 `host-narrowed`, repository-controlled build files (`package.json` scripts, `.npmrc`, git hooks) still execute under the local OS user identity—another reason Slice 1 requires explicit local `control.sock` template approval—and untrusted-repo `pre_steps` move inside `scb-sandbox` microVMs in Slice 2.
5. **Budget, turn, `UsageGate`, and loop circuit breakers:** Machine-level default `UsageGate` caps (daily/weekly spend and token ceilings per automation and globally across all unattended runs) live under `[plans]` in `targets.toml`; per-automation `[policy]` (`max_turns`, `max_budget_usd`) may only tighten—never raise—those machine defaults. A repeated-tool-call loop breaker monitors live tool events; tripping any breaker aborts the child process group cleanly (reusing [RFC 0009](0009-host-session-and-local-resource-lifecycle.md)'s process-group termination), records `degraded` or `failed`, and surfaces in `Needs attention`.
6. **RFC 0009 warm worktree integration:** When an automation runs with `workspace_mode = "worktree"` and emits a `Proposed Plan`, the supervisor transitions its [RFC 0009](0009-host-session-and-local-resource-lifecycle.md) `resources/` manifest entry into `transfer_pending` (`DEFAULT_TRANSFER_PENDING_TTL_MS = 24h` in `packages/glade-board/src/resources.ts`, distinct from `DEFAULT_CONSUMPTION_GRACE_MS = 60m` for already-consumed `retained` resources) while always uploading a portable Git checkpoint bundle so approvals arriving after `24h` still cold-hydrate seamlessly.

### 5. Three-tier `Enforcement` lowering and SCB v0.1 integration

#### Slice 1: `host-narrowed` per-harness lowering

`host-narrowed` compiles the `PlanTemplate`'s `Access` and `Enforcement` fields onto grounded flags in `crates/glade-worker/src/` and fails closed if a target harness cannot enforce a requested restriction:

| Harness (`glade-worker`) | Grounded Flags Compiled for `host-narrowed` | Non-Interactive Enforcement & Caveats |
| --- | --- | --- |
| Claude Code (`claude.rs`, `desktop_mcp.rs`) | `glade-worker claude run` wrapper flag `--background-tasks disabled` (exports `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`), forwarding underlying `claude` CLI flags `--tools`, `--allowedTools`, `--max-turns`, and `--max-budget-usd` | Tool-level allowlist; no OS mount sandbox by itself (labeled honestly as narrowed) |
| Codex (`codex.rs`) | Top-level `-a never` (`--ask-for-approval never`) + `exec --sandbox read-only \| workspace-write` | Never passes `danger-full-access` for read-only or narrowed templates; fails closed on tool rejection |
| Antigravity (`google.rs`, `desktop_mcp.rs`) | `agy --sandbox --settings <mode-0600-file>` | Today `crates/glade-worker/src/google.rs` writes only `toolPermission: "request-review"` into `--settings`; Slice 1 extends `glade-worker google run` to compile non-interactive tool-envelope settings (and fails closed whenever an unsupported envelope is requested) |
| VS Code AHP (`copilotcli`) | `autoApprove` (`default` \| `assisted` \| `autoApprove`) | Because AHP lacks per-path read-only ACLs inside `autoApprove`, strictly read-only `host-narrowed` templates refuse `autoApprove` on AHP and require `claude`, `codex`, `agy`, or Slice 2 `scb-sandbox` |

Where a target supports short-lived per-schedule scoped API session tokens (once upstream APIs stabilize in Slice 3), `host-narrowed` injects the schedule-scoped token rather than an ambient personal key—still retaining the honest `host-narrowed` tier label whenever the harness runs directly on the host OS.

#### Slice 1: `browser-origin` composition with RFC 0008

Automations declaring `tier: 'browser-origin'` bind to an explicit standing grant and named browser persona in `targets.toml` under [RFC 0008](0008-lease-bound-desktop-grants-and-human-handoff.md)'s private-pipe Chrome + CDP `Fetch` origin fence. Unlike interactive delegations, unattended scheduled runs set `interactiveHandoff: 'deny'`: if the site redirects to an expired SSO login or passkey wall, the broker immediately terminates the run as `status: 'auth_required'` (recording the exact persona and reconnect CLI command) or emits a `Proposed Plan` rather than hanging for 5 minutes waiting on a Touch ID handoff while nobody is at the keyboard. Manually triggered runs (`glade-board plan run <slug> --interactive`) may opt into `interactiveHandoff: 'allow-interactive-only'` to reuse RFC 0008's live handoff flow when the operator is present.

#### Slice 2: `scb-sandbox` (`guest-sandbox` + SCB v0.1)

In Slice 2, `tier: 'scb-sandbox'` upgrades enforcement from labeled host narrowing to hard microVM and network-edge containment by pairing `vercel-labs/guest-sandbox` with **Sandbox Credential Binding (SCB v0.1)** (`vercel-labs/sandbox-credential-binding`, `@scb/core`):

1. **Zero raw secrets in the guest:** The supervisor's `ScbSessionBinder` (`@scb/core`) calls `prepare(grants)` to validate required capabilities (`scb.core`, `scb.l7_rules`, `scb.companion`, `scb.query`, `scb.basic_username`) and renders strictly secret-free guest environment variables and credential files (`guestEnv`, `guestFiles`) containing opaque placeholders. Tools such as `git`, `gh`, `pnpm`/`npm`, untrusted-repo `pre_steps`, and custom CLI scripts run unmodified inside the microVM without ever seeing real bearer tokens or API keys.
2. **Conditional companion headers (`scb.companion`):** Multi-header APIs (such as `x-vercel-ai-gateway-team`, `OpenAI-Organization`, or `Stripe-Account`) bind via `ScbCredentialDeclaration.companion: true` so the host egress proxy attaches companion headers strictly on requests where a matching placeholder credential in the same grant authenticated.
3. **Permanent revocation via `SCB-09` tombstones:** On turn completion, lease loss, task cancellation, or human revocation, the binder revokes the active grant set and retains permanent `ScbSessionTombstone` entries so any replayed or lingering placeholder returns `scb_grant_revoked` (`403`) rather than silently falling through.
4. **Secret-free telemetry in the Plan ledger:** The host proxy emits `ScbProxyRequestSummary` records (`{ action, stage, status, method, host, port, matchedGrantIds, errorCode, durationMs }`—never raw credentials, substituted headers, paths, or query values; currently defined in `@scb/vercel-sandbox-adapter` at `packages/vercel-sandbox-adapter/src/proxy/types.ts` and promoted into `@scb/core` in Slice 2 for native `guest-sandbox` reuse), which the supervisor aggregates into `glade-plan.run@1` and `glade-plan.execution@1` so Workbench can show exactly which hosts and grants an automation touched.

### 6. Pluggable `PlanSource` interface, Workbench security boundary, and Unified Plan Inbox

Workbench generalizes `DesktopHandoffPanel.svelte` and `app/src/lib/server/desktop.ts` behind a pluggable **`PlanSource`** interface so local `glade-board` Plans, shipped RFC 0008 desktop grants, and optional read-only external adapters project into one Unified Plan Inbox:

```ts
export type PlanAuthorityKind = 'local-control-sock' | 'external-link-out'

export interface PlanSealState {
  readonly authority: 'standing' | 'single-use' | 'pending' | 'active-grant'
  readonly credential: 'none' | 'local-narrowed' | 'browser-persona' | 'scb-bound' | 'external-opaque'
}

export interface PlanInboxItem {
  readonly id: string
  readonly sourceId: string
  readonly kind: 'template-approval' | 'proposed-plan' | 'desktop-request' | 'auth-required' | 'external-plan'
  readonly authorityKind: PlanAuthorityKind
  readonly seal: PlanSealState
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
  /** Present only for authoritative local sources (`control.sock`); omitted on read-only external adapters. */
  decide?(input: {
    readonly itemId: string
    readonly decision: 'approved' | 'denied' | 'resumed'
    readonly notes?: string | undefined
  }): Promise<{ readonly ok: boolean; readonly error?: string | undefined }>
}
```

#### Workbench HTTP and rendering invariants

1. **Strict `/api/plans/*` hook boundary (`app/src/hooks.server.ts`):** All mutating Plan routes (`/api/plans/*`) MUST be added directly alongside `/api/desktop/*` and `/api/open/*` in Workbench's single write security hook (`app/src/hooks.server.ts`), enforcing `isReadOnly()` (`403`), `isTrustedLocalOpenOrigin()` (requiring a present, non-null allowlisted `Origin` header—never `Sec-Fetch-Site` alone), `application/json` content-type validation (`415`), and `checkLocalDesktopConfirmation()` loopback checks on the route handlers.
2. **Visible fenced `execution.prompt` for `delegation` proposals:** For any `Proposed Plan` with `execution.kind === 'delegation'`, Workbench MUST surface `grammar.work.untrustedExecutionPrompt` inside a visibly fenced untrusted-agent block prior to approval so a compromised automation run can never hide malicious instructions behind a benign `intent.summary`.
3. **Fail-closed `externalConfirmUrl` validation:** Before rendering any external confirmation link, Workbench validates that `externalConfirmUrl` uses the `https:` scheme and matches an explicit, adapter-owned host allowlist (rejecting `javascript:`, `data:`, `http:`, or arbitrary untrusted hosts).

#### Slice 1 `PlanSource` adapters

1. **`glade-plan-local` (`authorityKind: 'local-control-sock'`):** Combines `control.sock` (`/v1/plans/inbox`, `/v1/plans/decisions`, `/v1/plans/run`) with Board SSE updates from `automations/*` and `plans/control` for run-ledger visibility.
2. **`glade-desktop-local` (`authorityKind: 'local-control-sock'`):** Wraps the existing RFC 0008 `DesktopHandoffPanel` inbox (`getDesktopIpcClient()`) verbatim under the unified `PlanInboxItem` shape so existing `browser-origin` handoffs and origin expansions stay seamless.
3. **`cloud-automations-cli` (optional, opt-in, `authorityKind: 'external-link-out'`):** Exemplifies an optional read-only CLI adapter for a hosted Plan-based automations service, invoking the provider's CLI in read-only JSON mode using the developer's existing CLI session on disk—holding **zero cloud tokens inside Workbench**—and projecting pending remote Plans into the unified inbox with an allowlist-verified **"Review & approve externally ↗"** link out to the provider's own authoritative confirmation surface. Strict isolation rules apply: external `PlanSource` rows **never** construct Board `SessionRef`s in `radar.ts`, **never** write frames to `@vercel/board`, and keep local archive/dismissal state isolated from Board threads.

### 7. Phased Slice Roadmap

| Slice | Scope & Deliverables |
| --- | --- |
| **Slice 1** | `@gladeai/glade-board-protocol/plan` (`glade-plan.*@1` frames + pure reducers); declarative `~/.config/agent-delegation/automations/*.toml` and `.glade/automations/*.toml` loader + atomic `glade-worker config plan-approve` (`<configDir>/plan-approvals.json`); `supervisor.ts` DST-aware IANA cron + macOS wake/`missed_window` + sanitized `pre_steps` + singleton overlap lock task & `sweepAutomationClaims()` + machine-level `[plans]` `UsageGate`; `host-narrowed` (including extended `glade-worker google run` narrowing) and `browser-origin` enforcement; broker-verified `Proposed Plan` submission + `delegation` execution with fresh local/remote preflight (`effects_changed`); extended `control.sock` (`/v1/plans/*`) + `glade-board plan` CLI; Workbench Unified Plan Inbox (`/api/plans/*` in `hooks.server.ts`, `PlanSource` + RFC 0008 integration + optional read-only `cloud-automations-cli` adapter). |
| **Slice 2** | `scb-sandbox` enforcement backed by `vercel-labs/guest-sandbox` + `@scb/core` (`ScbSessionBinder`, `scb.l7_rules`, `scb.companion`, `SCB-09` tombstones, untrusted-repo `pre_steps` isolation, and promoted secret-free `ScbProxyRequestSummary` telemetry in `@scb/core`); `Proposed Plan` `deterministic` non-LLM execution steps (zero second LLM turn). |
| **Slice 3** | Event and Board-watcher triggers (`type: 'board'` triggers); cross-machine fleet automation routing composing with [ideas/capability-targeting-and-top-level-sessions.md](ideas/capability-targeting-and-top-level-sessions.md); optional short-lived per-schedule scoped API session tokens once upstream stabilizes. |

## Drawbacks

- **Local-only confirmation friction away from the workstation:** Requiring local confirmation over `control.sock` means a developer cannot approve a `Proposed Plan` or a newly edited `PlanTemplate` from a phone while away from their machine. Pending items wait safely in the inbox until the operator returns (or expire cleanly) rather than weakening the human-presence boundary established in [RFC 0008](0008-lease-bound-desktop-grants-and-human-handoff.md).
- **Strict digest invalidation churn on shared repositories:** Because v1 pins the entire `definitionDigest` (including `schedule`, `[policy]` caps, `pre_steps`, and prompt bytes) on every template, any git commit editing a repository automation pauses scheduled runs until the local operator re-approves the new digest over `control.sock`. Teams iterating rapidly on repository automations will see explicit re-approval prompts after pulls until Slice 2's hard `scb-sandbox` containment makes relaxing prompt-only edits on strictly read-only templates safe to consider.
- **Honest Slice 1 host-narrowing limitation:** Until Slice 2's `scb-sandbox` lands, `host-narrowed` automations running shell-capable harnesses and repo-controlled build scripts under the operator's OS account remain labeled narrowing rather than hard OS containment—protecting against accidental scope drift, prompt-drift execution, ambient token leaks, and mid-turn stalls, but not against a deliberately malicious local shell process escaping harness tool flags.
- **Additional stateful responsibilities in `supervisor.ts`:** Hosting cron evaluation, wake-window coalescing, `pre_steps` execution, approval-digest tracking, `sweepAutomationClaims()`, and `Proposed Plan` preflight adds a non-trivial scheduling subsystem to `supervisor.ts` that must remain crash-safe alongside worker claiming and [RFC 0009](0009-host-session-and-local-resource-lifecycle.md) resource reaping.
- **Read-only external `PlanSource` asymmetry:** Linking out to an external confirmation surface adds one extra click compared to an inline Approve button. We accept that click deliberately so Workbench never takes custody of third-party cloud tokens or pretends to be the authoritative policy engine for an external substrate.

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

## Prior Art

- **[Vercel's Plan contract (`how-vercel-agent-accesses-production-safely`)](https://vercel.com/blog/how-vercel-agent-accesses-production-safely):** Directly inspired the three-way separation between standing `PlanTemplate`, 1:1 `Execution Plan`, and single-use `Proposed Plan`, the invariant that unattended runs finish cleanly and propose follow-up Plans instead of pausing mid-turn, and the 4-part `Intent` / `Work` / `Access` / `Enforcement` review grammar.
- **Sandbox Credential Binding (`vercel-labs/sandbox-credential-binding`, SCB v0.1) and `vercel-labs/guest-sandbox`:** Provide the `@scb/core` `ScbSessionBinder`, `scb.l7_rules`, `scb.companion` conditional companion headers, `SCB-09` permanent placeholder tombstones (`ScbSessionTombstone`), and secret-free `ScbProxyRequestSummary` telemetry that back Slice 2's `scb-sandbox` tier.
- **`tomdale/bb-plugin-workstreams`:** Informed the practical workstream and recurring-automation UX patterns for keeping quiet runs out of the human's attention band while surfacing actionable proposals cleanly.
- **`glade-board` foundation RFCs:** Builds directly on [RFC 0003](0003-board-mediation-and-delegation.md) (`HeldBoardTask` leases and `replay: 'never'`), [RFC 0004](0004-board-protocols.md) (`defineProtocol` namespace isolation), [RFC 0005](0005-worktree-checkpoints.md) and [RFC 0009](0009-host-session-and-local-resource-lifecycle.md) (warm-until-settled worktrees and portable checkpoints), [RFC 0007](0007-read-to-settle-and-delegation-provenance.md) (provenance discipline), [RFC 0008](0008-lease-bound-desktop-grants-and-human-handoff.md) (`control.sock`, `DesktopAuditWal`, `DesktopHandoffPanel`, Two-Part Seal, and narrowing honesty), and [RFC 0010](0010-agent-mcp-session-tools.md) (multi-signal delegated-worker fencing).
- **[ideas/plan-board-delegated-approvals.md](ideas/plan-board-delegated-approvals.md):** Stage 0 predecessor whose Plan provenance and approval-surface portion this RFC supersedes while leaving interactive mid-turn `attention-request` notifications orthogonal.

## Unresolved Questions

Six concrete questions remain intentionally open for Stage 1→2 design steering before moving to `accepted`:

1. **Untrusted repository automation onboarding UX:** Newly discovered `.glade/automations/*.toml` files stay dormant (`pending`) by default. Should Workbench surface every newly discovered repo automation automatically in a low-noise *"Discovered in repos"* footer (keeping `Needs attention` clean until the user opts in), or require an explicit CLI/UI enrollment step (`glade-board plan enable <slug>`) before any card appears?
2. **`Proposed Plan` expiry TTL versus RFC 0009 `transfer_pending` retention:** In `packages/glade-board/src/resources.ts`, `DEFAULT_TRANSFER_PENDING_TTL_MS` is `24h` (whereas `DEFAULT_CONSUMPTION_GRACE_MS` is `60m` for already-consumed `retained` resources). Pinning an open proposal's worktree in `transfer_pending` therefore aligns cleanly with a `24h` default `Proposed Plan` expiry TTL; Stage 2 should confirm whether `24h` is the right default and whether long-lived proposals (for example, over a weekend) should reap the warm worktree at `24h` while keeping the `Proposed Plan` actionable via cold checkpoint hydration.
3. **Agent→broker proposal submission ergonomics:** Slice 1 defaults to a run-directory `proposal-candidate.json` file parsed by `supervisor.ts` at turn exit (zero extra IPC surface during the run). Stage 2 should evaluate whether a narrow, attempt-scoped broker-local MCP tool (`plan_propose`) offers better schema validation feedback to the model while preserving the exact same supervisor-side verification of `work`, `preflight`, `effectsDigest`, and `proposalDigest`.
4. **Slice 2 `deterministic` action grammar:** Should `ProposedPlanExecution` (`kind: 'deterministic'`) in Slice 2 restrict actions to a typed, vetted action catalog (such as `git.push`, `github.create_pr`, `http.request`) with structured diff rendering, or also permit audited explicit argv commands when running inside `scb-sandbox`?
5. **`auth_required` deduplication and backoff across consecutive ticks:** When an OAuth token or browser persona session expires on Monday morning and stays expired on Tuesday, the supervisor should avoid spamming duplicate `Needs attention` cards while still keeping the single actionable reconnect prompt visible until resolved. Stage 2 needs to specify the exact collapse/backoff rule per `(automationSlug, authScope)`.
6. **Slice 3 event-trigger (`type: 'board'`) rate-limiting and cycle prevention:** Before enabling Board-event triggers in Slice 3, we need explicit fan-out caps and causal-chain cycle guards (`causalDepth` / trigger allowlists) so two peer machines watching overlapping channels can never trigger an infinite automation ping-pong loop.

## Future Possibilities

Once Slice 1 and Slice 2 prove the Plan substrate in daily single-operator and multi-machine use, five natural extensions build directly on the same `glade-plan.*` protocol:

- **Relaxing prompt-only re-approval strictly under `scb-sandbox`:** Once Slice 2's hard `scb-sandbox` containment isolates the guest filesystem and network completely, strictly read-only, zero-credential `scb-sandbox` templates could safely opt into an access-pinned mode where non-widening prompt refinements do not force human re-approval—something intentionally withheld under Slice 1's same-user `host-narrowed` tier.
- **Capability-based fleet automation routing:** Composing Slice 3 with [ideas/capability-targeting-and-top-level-sessions.md](ideas/capability-targeting-and-top-level-sessions.md) lets an automation target capabilities (such as `scb-sandbox` or `desktop-broker` on a work-domain machine) rather than pinning a single machine hostname, while singleton overlap lock tasks guarantee exactly one peer executes each scheduled tick.
- **Per-schedule scoped credential sessions:** Optional integration with short-lived per-schedule scoped API session tokens narrows even `host-narrowed` runs to per-automation API principals without waiting for full VM migration.
- **Interactive mid-turn `attention-request` projection:** When the orthogonal mid-turn attention portion of [ideas/plan-board-delegated-approvals.md](ideas/plan-board-delegated-approvals.md) advances, stalled live interactive delegations can project directly into the same Unified Plan Inbox as a `PlanSource` item without altering unattended automations' `interactiveApproval: 'deny'` invariant.
- **Team-scoped approval policies for shared repositories:** Future multi-human Boards can layer optional multi-signer or code-owner approval requirements onto repository `PlanTemplate` digests while preserving each workstation's local `control.sock` final consent gate before executing on personal hardware.
