---
stage: proposal
---

# RFC 0008: Lease-Bound Desktop Grants and Human Handoff

## Summary

Introduce lease-bound desktop grants and a uniform cross-harness human-handoff protocol across `@gladeai/glade-board-protocol`, `@gladeai/glade-board`, and `glade-worker`. In v1, the protocol targets origin-scoped browser sessions (`browser-origin`) with zero macOS TCC permissions and zero native code signing by embedding upstream `@playwright/mcp` (`0.0.88`, Apache-2.0) over a broker-owned Playwright `BrowserContext` while keeping the discriminated grant union (`browser-origin` | `desktop`) surface-agnostic for Phase 2 native desktop adapters.

Every grant binds strictly to an active delegation attempt `(assignmentId, attemptId, leaseEpoch)`, stays behind a dedicated owner-only `desktop/control` channel separate from `sessions/rpc`, and terminates the moment the worker posts its verdict, loses its lease, or has its task canceled. Across Claude Code, Codex, Antigravity, and VS Code AHP, delegated workers share one three-tool control surface (`desktop_request`, `desktop_wait`, `desktop_cancel`) to pause safely for Touch ID, passkeys, or login walls while a human completes the step in a live window and clicks Resume in a local confirmation UI.

Today, delegating browser work to headless workers means wiring per-harness MCP configurations whose authority survives past the turn and deadlocks whenever a page asks for local authentication:

```toml
# Before: ad-hoc per-harness MCP config, ambient profile authority, no handoff
# (each harness configured separately; headless workers have no local consent UI,
#  and browser access lingers after lease loss or cancellation)
[mcp_servers.browser]
command = "npx"
args = ["@playwright/mcp", "--user-data-dir", "./shared-agent-profile"]
```

After this RFC, machine-local standing policy opts in explicitly in `targets.toml`, the broker injects an attempt-scoped stdio MCP bridge into whichever harness claims the task, and human handoffs follow one lease-fenced protocol:

```toml
# After: default-off machine-local policy in targets.toml (parsed by glade-worker)
[desktop]
mode = "browser"                    # "off" (default) | "browser" | Phase 2: "desktop"
confirmation = "local-only"         # remote Board approval disabled by default in v1
profile_root = "desktop-profiles"   # dedicated persistent --userDataDir tier

[[desktop.standing_grants]]
id = "acme-billing"
project = "acme/billing-ops"
surface = "browser-origin"
profile_tier = "dedicated"
allowed_origins = ["https://billing.example.com"]
```

```ts
// Inside any delegated worker (Codex, Claude Code, Antigravity, VS Code AHP):
// Site redirects to login.example.com; broker route fence blocks out-of-scope access.
const req = await desktop_request({
  kind: 'handoff',
  reason: 'Billing portal redirected to SSO login for passkey verification.',
  postcondition: {
    type: 'url_matches',
    pattern: 'https://billing.example.com/invoices*',
  },
})

// Broker suspends both actuation and observation while keeping the live Chrome
// window open for the user to finish Touch ID and click Resume locally.
const outcome = await desktop_wait({ requestId: req.requestId })
// -> { status: 'satisfied' } | { status: 'unsatisfied' | 'timeout' | 'declined' }
```

## Motivation

The highest-value live-machine workflows for delegated coding and operational agents are the ones that depend on **local security**: passkeys backed by Touch ID, desktop password managers such as 1Password, and authenticated browser sessions tied to hardware-bound credentials. Downloading a vendor invoice, triaging a dashboard behind SSO, or verifying a deployment behind enterprise login all require touching state that exists only on the user's real machine.

Pure VM or container isolation fails these workflows for a structural reason: an isolated container does not hold the user's Touch ID authenticator, local passkey store, or browser-extension credentials. Exporting long-lived session cookies or bearer tokens into containers either breaks hardware-bound WebAuthn checks or trades local interactive security for static credential sprawl.

Moving the worker onto the host machine solves credential reachability, but exposes an equally serious gap in today's delegated worker stack. Headless delegated workers (`codex exec`, `claude -p`, VS Code AHP workers, and Antigravity background workers) have no interactive local consent UI, no attempt-bound grant lifecycle, and no cross-harness protocol for pausing while a human completes a sensitive step. Single-app desktop assistants solve consent only inside one proprietary application window. Multi-harness fleets are left choosing between brittle ad-hoc MCP configs whose browser authority outlives the task, or headless turns that deadlock the instant a site triggers a passkey prompt or login wall.

Meanwhile, upstream browser and desktop tooling has moved rapidly on low-level actuation. `@playwright/mcp` (`0.0.88`) already maintains reliable accessibility snapshots, element refs, browser lifecycle handling, and an official tab-grouped extension mode; in the native desktop space, `cua-driver` (`0.84.0`) provides deny-by-default YAML/Rego capability manifests and `Peekaboo` (`4.9.2`) provides background macOS accessibility automation with a kernel-authenticated bridge. Rebuilding a computer-use engine or forking browser snapshot/ref machinery inside `glade-board` would duplicate upstream engineering without solving what is actually missing.

What upstream actuation tools cannot own is `glade-board`'s distributed execution lifecycle. Upstream tools do not know which Board `assignmentId`, `attemptId`, or `leaseEpoch` a worker currently holds, cannot revoke browser access the instant `worker.ts` loses a lease or a round is canceled, and cannot present one consistent human-handoff boundary across four different agent harnesses. That coordination and authorization seam belongs in `glade-board`.

## Guide-Level Explanation

Four conceptual distinctions organize the design. Keeping them separate avoids rebuilding upstream engines, prevents false security claims, and lets v1 ship cleanly for browsers without painting Phase 2 native desktop support into a corner.

### Routing versus authorization

Companion idea [ideas/capability-targeting-and-top-level-sessions.md](ideas/capability-targeting-and-top-level-sessions.md) owns **routing**: deciding from the owner down to the fleet which machine and worker advertises a capability such as `desktop-broker` under a given billing domain. That is an owner-to-machine scheduling question.

This RFC owns **authorization and handoff**: governing from an untrusted delegated worker back to the human owner what a specific attempt may touch right now, when it must pause for human intervention, and when its authority ends. Keeping routing and authorization separate means this RFC works immediately with today's explicit machine pinning (`--machine`) and slots cleanly behind capability-based routing once that companion proposal lands.

### Upstream actuation versus lease binding and handoff

`glade-board` should act as a **grant broker and lifecycle supervisor**, not a fresh browser-automation or computer-use engine.

For v1 browser workflows, upstream `@playwright/mcp` (`0.0.88`) already exports a programmatic embedding hook:

```ts
createConnection(
  config?: Config,
  contextGetter?: () => Promise<BrowserContext>,
): Promise<Server>
```

Because `createConnection` accepts an externally supplied `contextGetter`, the `glade-board` local broker launches and owns the Playwright `BrowserContext` directly. The broker controls the dedicated persistent `--userDataDir` over a private pipe, enforces dynamic origin allowlists and denylists via `context.route()`, freezes the context during a live-tab human handoff without closing Chrome, and tears down the context immediately on lease loss, verdict publication, or cancellation. Upstream `@playwright/mcp` supplies the snapshot, ref, navigation, and input mechanics inside an in-process MCP `Server` that the broker wraps with a minimal tool allowlist plus the three uniform handoff tools (`desktop_request`, `desktop_wait`, `desktop_cancel`). Zero snapshot or ref code is forked.

### Owner Board credential versus human presence

In `glade-board`, delegated workers post onto Board channels through `board.as(profile)` and can never satisfy the fail-closed `isOwnerRecord()` predicate in `packages/glade-board/src/records.ts` (`msg.by.actor === ownerActor && msg.by.profile === null`). That invariant safely distinguishes the owner's account from delegated workers on `delegation/control` and `sessions/rpc`.

However, top-level agent coordinators running `glade-board mcp` operate under the owner's Board credential (`profile === null`). A `profile === null` Board frame therefore proves **holds the owner's Board credential**, not **a human is physically present at the keyboard**.

That distinction drives two hard rules in v1. First, approving, resuming, or granting desktop authority is **never** exposed as an MCP tool on `glade-board mcp`. Second, v1 requires **local-only confirmation** through a broker-connected local surface: Workbench's local handoff inbox, `glade-board`'s built-in projected web inspector, or the terminal CLI `glade-board handoff ...` (optionally alerted by an OS notification banner). Remote approval over `@vercel/board` is disabled by default in v1 so a remote or prompt-injected coordinator holding the owner's Board credential cannot self-approve a browser escalation or resume a Touch ID handoff on the operator's behalf. Within the local machine itself, `local-only` blocks MCP-tool self-approval rather than acting as an OS boundary against a same-user shell process; preventing a local shell-capable agent from invoking `glade-board handoff` directly requires interactive TTY or `LAContext` checks or the future sandboxed worker tier described below.

### Explicit narrowing versus hard containment

An honest security boundary matters more than reassuring marketing copy. When a delegated worker runs as an ordinary shell-capable harness (`codex exec`, `claude -p`, or a local editor host) under the same OS user account, the worker already has alternate OS-level paths outside the broker if it executes arbitrary shell commands.

For ordinary same-user shell harnesses, the desktop broker is therefore an **explicitly labeled narrowing**, not a hard OS sandbox. It delivers concrete practical value: origin scoping against ordinary browsing mistakes and prompt-injected page redirects, lease-bound lifetime so browser windows and sessions never linger past an attempt, structured audit records, non-grantable denylists, and clean cross-harness human handoff. Documentation, CLI output, and Workbench UI must label same-user broker sessions honestly as narrowed rather than sandboxed.

At the same time, the broker keeps its own seam fail-closed: Chromium launches over a private Playwright pipe rather than an exposed loopback CDP port, worker environments never receive raw browser profile paths or broker control secrets, and tool execution flows exclusively through the attempt-scoped stdio MCP bridge. Keeping the seam fail-closed ensures that pairing the exact same broker with a future sandboxed or shell-less worker tier upgrades the narrowing into genuine hard containment without changing the protocol.

### Browser-first v1, surface no-mix, and profile tiering

Shipping v1 around `browser-origin` grants solves the core passkey, password-manager, and authenticated-web workflows with **zero macOS TCC permissions** (no Accessibility, no Screen Recording, no Input Monitoring), **zero Apple Developer ID signing or notarization**, and **zero host-wide foreground input risk**.

To prevent a future native desktop phase from forcing a protocol rewrite, the grant schema is a surface-agnostic discriminated union (`browser-origin` | `desktop`), and `@gladeai/glade-board-protocol` enforces a **surface no-mix invariant**: a single grant describes either `browser-origin` or `desktop` (never both), and an attempt holds at most one live grant at any moment. Mixing origin-scoped browser authority with generic desktop screen capture or synthetic input defeats origin scoping (the same invariant `cua-driver` enforces on its `session_manifest`). Moving between surfaces or profile tiers requires ending the active grant first.

Within `browser-origin`, v1 defines two explicit profile tiers:

1. **Dedicated persistent profile (v1 default):** The broker launches Chromium with a dedicated persistent `--userDataDir` managed under the broker's profile root. This gives real cookie-jar isolation from the user's everyday personal browser while still supporting hardware passkeys, Touch ID, and browser extensions such as 1Password once signed in inside that profile.
2. **Overt live-tab attachment (`live_tab_attach`, elevated tier):** For *"look at this tab I have open"* workflows in the user's normal browser, the protocol defines an explicit `live_tab_attach` escalation backed by `@playwright/mcp`'s official tab-grouped browser extension mode (`extension: true`, `tabGroup: true`, `background: true`, `closeTabsOnDisconnect: false`). Setting `closeTabsOnDisconnect: false` ensures that revoking or ending the grant detaches the extension cleanly without closing the user's open tab (in contrast to `dedicated` profile teardown, which closes the broker-owned `BrowserContext`). The user deliberately shares a chosen tab or tab group into the grant rather than exposing every open personal tab under `--autoConnect`, and programmatic `AXPress` clicking on browser remote-debugging or permission consent dialogs (as seen in `cua-driver`'s `existing-profile` handler) is explicitly forbidden. v1 defines the protocol for both tiers; Stage 2 decides whether the extension adapter ships in the initial cut or immediately after dedicated-profile dogfooding.

### Walking through an invoice workflow

To see how these pieces behave across normal work, human handoff, mid-task expansion, prompt injection, and termination, follow a delegated worker assigned to download a monthly invoice from `billing.example.com` inside the dedicated persistent profile.

```mermaid
sequenceDiagram
    participant W as Delegated Worker (claimed)
    participant B as Supervisor Desktop Broker
    participant C as Dedicated Chrome (BrowserContext)
    participant UI as Local UI / CLI
    participant Board as Board (delegation + desktop/control)

    Note over W,Board: Standing policy grants browser-origin https://billing.example.com
    B->>C: Launch private-pipe BrowserContext + context.route() fence
    B->>Board: glade.desktop-grant@1 (desktop/control, noSync)
    W->>B: navigate https://billing.example.com/invoices
    C-->>B: Redirects to https://login.example.com/sso
    B-->>W: Scope refusal (records blocked SSO URL)

    W->>B: desktop_request(kind: "handoff", postcondition: url_matches)
    B->>Board: glade.desktop-request@1 (delegation thread via board.as(profile), noSync)
    B->>C: Freeze agent actuation + observation; navigate live tab to blocked SSO URL
    W->>B: desktop_wait(requestId)
    B-->>UI: Serves broker-derived URL + untrusted reason
    Note over C,UI: Human completes Touch ID passkey on login.example.com & clicks Resume
    UI->>Board: glade.desktop-decision@1 (desktop/control, decision: "resumed")
    UI->>B: Send { requestMessageId, decisionMessageId } + local IPC proof
    B->>B: Verify decision + leaseEpoch, evaluate postcondition locally -> satisfied
    B-->>W: { status: "satisfied" }

    W->>B: Click Download -> redirects to downloads.example.com
    W->>B: desktop_request(kind: "expand", addOrigins: ["https://downloads.example.com"])
    UI->>Board: glade.desktop-decision@1 (desktop/control, decision: "approved")
    UI->>B: Send { requestMessageId, decisionMessageId } + local IPC proof
    B->>C: Update context.route() allowlist IN PLACE (tab & form state preserved)
    W->>B: Download completes -> executeTurn() exits & worker posts glade.verdict@1
    B->>C: Close BrowserContext immediately
    B->>Board: glade.desktop-grant-end@1 (endReason: "verdict_posted")
```

#### Step 1: Ordinary in-scope navigation

The coordinator delegates the task to a worker on `mac:dev-laptop`. `worker.ts` claims the Board task under a fenced lease `{ epoch, token }` and starts renewing it via `held.renew()`. Because `targets.toml` opts into `[desktop]` with a standing `browser-origin` grant for `acme/billing-ops` covering `https://billing.example.com`, the supervisor's desktop broker launches Chromium over a private pipe using the dedicated persistent `--userDataDir` and installs a dynamic `context.route()` origin fence.

The broker then wraps `@playwright/mcp`'s `createConnection()` behind its in-process filtering proxy, injects a thin attempt-scoped stdio MCP shim into the worker harness, and records `glade.desktop-grant@1` on `desktop/control` bound to `(assignmentId, attemptId, leaseEpoch)`. The worker navigates to `https://billing.example.com/invoices` and inspects the page snapshot cleanly.

#### Step 2: Out-of-scope redirect and blind live-tab handoff

The billing portal's session has expired and redirects to `https://login.example.com/sso`. The broker's `context.route()` guard aborts the out-of-scope navigation for the worker, records the blocked redirect target URL (`https://login.example.com/sso`), and returns a structured scope refusal.

The worker calls `desktop_request(kind: 'handoff', postcondition: { type: 'url_matches', pattern: 'https://billing.example.com/invoices*' }, reason: 'Session expired; redirected to SSO.')` and then blocks on `desktop_wait`. Notice what does *not* happen: the Board task is **not** released or parked in a new Board task state. It stays `claimed` while `worker.ts` continues renewing its lease normally, preserving RFC 0003's `replay: 'never'` guarantee.

On entering `handoff`, the broker fences admission immediately (rejecting any concurrent or queued browser tool calls without auto-replaying uncertain in-flight actions), suspends **both actuation and observation** on the `BrowserContext`, and invalidates all prior DOM snapshots and element refs. It then switches `context.route()` into human-passthrough mode and navigates the live Chrome tab to the recorded redirect target (`https://login.example.com/sso`) so the browser window opens directly on the SSO login page for the user.

Workbench's local handoff inbox, `glade-board`'s built-in projected web inspector, or `glade-board handoff list` (optionally accompanied by an OS notification banner) shows **broker-derived facts** first: the project, attempt ID, current tab origin (`https://login.example.com`), and requested postcondition (`https://billing.example.com/invoices*`). The worker's `reason` string appears visually separated and explicitly marked as untrusted agent text. The human switches to the open Chrome window, completes the passkey prompt with Touch ID, sees the portal land on `/invoices`, and clicks **Resume** locally (or runs `glade-board handoff resume <requestId>`).

The local UI writes `glade.desktop-decision@1` (`decision: 'resumed'`) to `desktop/control` and sends the matching local IPC confirmation proof to the broker. The broker verifies both the owner-authored Board decision and the local proof, confirms that the worker's `leaseEpoch` is still live, evaluates the `url_matches` postcondition directly against the `BrowserContext` without returning page contents or intermediate SSO URLs, lifts the freeze, and returns `{ status: 'satisfied' }` to `desktop_wait`.

#### Step 3: In-place scope expansion without losing state

When the worker clicks the PDF link for the latest invoice, the portal redirects the download request to `https://downloads.example.com/files/inv-42.pdf`, which is outside `billing.example.com`. The worker requests an expansion with `desktop_request(kind: 'expand', addOrigins: ['https://downloads.example.com'])` and waits on `desktop_wait`.

The human approves locally. Because the broker owns the `BrowserContext` and enforces origin scoping dynamically through `context.route()`, it appends `https://downloads.example.com` to the active grant's allowlist **in place**. Chrome stays open, the signed-in tab remains intact, and no open form state or element context is lost to a browser restart.

#### Step 4: Prompt injection hitting the non-grantable denylist

Suppose a malicious vendor note inside the billing portal embeds prompt-injection text instructing the agent to inspect `http://workbench.localhost` or open `chrome://settings` (or navigate to a password manager extension origin). Even if the model complies and calls `desktop_request(kind: 'expand', ...)` or tries to navigate there directly, the broker checks the permanent non-grantable denylist before ever creating a human prompt. The request auto-denies silently, returns `{ status: 'declined' }` to the worker, and never surfaces an approval card to the user.

#### Step 5: Immediate revocation on verdict, lease loss, or cancellation

Once the invoice finishes downloading, `executeTurn()` completes and the worker prepares `glade.verdict@1`. At turn exit, before any checkpoint upload or verdict publication, the broker tears down the `BrowserContext`, shuts down the attempt's MCP bridge, and posts `glade.desktop-grant-end@1` (`endReason: 'verdict_posted'`) to `desktop/control`. If instead `worker.ts`'s periodic `held.renew()` fails with `claim_lost` or an operator cancels the task, `controller.signal` aborts and triggers the exact same synchronous teardown.

By contrast, if the human clicks Revoke in the local UI or runs `glade-board handoff revoke`, the broker tears down the `BrowserContext` and records `endReason: 'human_revoked'` without aborting `controller.signal`. Any subsequent browser call receives a structured `grant_revoked` error, letting a recoverable worker turn report the denial cleanly rather than forcing an `uncertain` / `needs_reconciliation` hold.

#### Contrasting beat: overt `live_tab_attach` escalation

Now contrast that dedicated-profile run with a different prompt: *"Look at this billing tab I already have open in my main browser and extract the tax ID."* The worker cannot see the user's everyday browser under the default dedicated profile. Instead, it calls `desktop_request(kind: 'live_tab_attach', reason: 'Inspect user-shared billing tab for tax ID.')` and blocks on `desktop_wait`.

Because attaching to the user's normal browser is an elevated tier, it can never be satisfied by a standing grant. If the attempt already held an active `dedicated` grant, approving `live_tab_attach` ends that dedicated grant first (`endReason: 'surface_switch'`) to preserve the single-live-grant invariant. The local confirmation UI explicitly labels this as an overt live-browser attach, and approval connects through `@playwright/mcp`'s tab-grouped extension mode (`extension: true`, `tabGroup: true`, `background: true`, `closeTabsOnDisconnect: false`). The user chooses which tab or tab group to share inside Chrome's own extension UI, pinning `allowedOrigins` to the shared tab's origin (or verifying an upfront requested origin against it). The broker never drives Chrome's consent dialog programmatically, and disconnecting at turn exit or lease loss detaches the extension cleanly without closing the user's open tab. v1 defines this protocol contract end to end; Stage 2 decides whether the extension adapter ships in the initial release or right after dedicated-profile dogfooding.

## Reference-Level Explanation

### Process topology and trust boundaries

Runtime execution separates three local processes so worker harnesses never hold owner credentials, raw browser profile paths, or mutable decision state:

1. **Delegated harness and thin stdio MCP shim:** For each claimed attempt on a desktop-enabled machine, `executor.ts` / `glade-worker` injects a thin stdio MCP shim into the harness (`codex`, `claude`, `google`, or `ahp`). That shim holds only an opaque per-attempt bearer token (`GLADE_DESKTOP_ATTEMPT_TOKEN`) and forwards MCP JSON-RPC calls over a local mode-`0600` Unix domain socket (or Windows named pipe).
2. **Supervisor-hosted desktop broker (`glade-board up` / `supervisor.ts`):** The supervisor hosts the long-lived broker that owns the Board client (`raw` for `desktop/control` and each active worker's `board.as(profile)` handle), launches and supervises the Playwright `BrowserContext`, runs `@playwright/mcp` (`createConnection()`) behind the in-process filtering proxy, and persists durable state (`<rootDir>/desktop/consumed-decisions.json`, mode `0600`).
3. **Local confirmation surface:** Workbench, `glade-board`'s built-in projected web inspector, or `glade-board handoff` CLI connects to the broker's separate mode-`0600` local confirmation socket and writes owner-authored `glade.desktop-decision@1` frames to `desktop/control`.

### Three-layer placement and package boundaries

Responsibilities follow `glade-board`'s established three-layer architecture (`docs/canon/board-mediation.md`):

| Layer | Package / Binary | Desktop Grant & Handoff Responsibilities |
| --- | --- | --- |
| **Pure protocol** | `@gladeai/glade-board-protocol` (`./desktop` subpath, re-exported at `@gladeai/glade-board/protocol`) | Browser-safe, zero-Node.js discriminated grant schemas (`DesktopGrantScope`), `defineProtocol` frames (`glade.desktop-request@1`, `glade.desktop-decision@1`, `glade.desktop-grant@1`, `glade.desktop-grant-end@1`), pure validators for surface no-mix, canonical request digesting, non-grantable denylist checks, rate-limit accounting, and TTL expiry. |
| **Board coordinator & local broker** | `@gladeai/glade-board` (`./desktop` subpath, `worker.ts`, `supervisor.ts`, `cli.ts`) | Owner-verified `desktop/control` reader (`records.ts`, `requirePerson: true`), local browser broker owning Playwright `BrowserContext` + `@playwright/mcp` `createConnection()`, durable consumed-decision store, per-attempt stdio MCP bridge (`desktop_request`, `desktop_wait`, `desktop_cancel`), lease/verdict/cancel revocation hooks in `worker.ts`, and `glade-board handoff` CLI fallback. |
| **Native machine engine** | `glade-worker` (`crates/glade-worker/src/config.rs`, `targets.rs`, `doctor.rs`) | Sole authoritative parser for `[desktop]` standing policy in `targets.toml` (`glade-worker config load --json`), verified backend enforcement-feature probing in `glade-worker doctor`, fail-closed `constraint_mismatch` admission, and per-attempt harness MCP config injection. |

`targets.toml` parsing for `[desktop]` MUST live exclusively in `crates/glade-worker/src/config.rs` (with `crates/glade-worker/src/targets.rs`'s `#[serde(deny_unknown_fields)]` `Config` struct updated to permit `[desktop]`), preserving the invariant that TypeScript never duplicates `targets.toml` parsing.

### Discriminated grant model and surface no-mix invariant

`@gladeai/glade-board-protocol/desktop` defines the grant scope as a discriminated union keyed on `surface`:

```ts
export type BrowserProfileTier = 'dedicated' | 'live_tab_attach'

export interface BrowserOriginGrantScope {
  readonly surface: 'browser-origin'
  readonly profileTier: BrowserProfileTier
  readonly allowedOrigins: readonly string[] // canonical scheme://host[:port]
  readonly downloadPolicy?: 'isolated-dir' | 'disabled' | undefined
  readonly extensionTabGroup?: boolean | undefined // required true for live_tab_attach
}

export interface NativeDesktopGrantScope {
  readonly surface: 'desktop'
  readonly mode: 'background-ax' | 'foreground-bounded'
  readonly allowedBundleIds: readonly string[]
  readonly manifestDigest: string
}

export type DesktopGrantScope =
  | BrowserOriginGrantScope
  | NativeDesktopGrantScope

export type DesktopRequestKind =
  | 'handoff'
  | 'expand'
  | 'live_tab_attach'
  | 'foreground' // Phase 2 only; refused in v1 browser-only brokers

export type HandoffPostcondition =
  | { readonly type: 'url_matches'; readonly pattern: string }
  | { readonly type: 'origin_matches'; readonly origin: string }
  | {
      readonly type: 'ax_present' // Phase 2 native desktop only
      readonly bundleId: string
      readonly role: string
      readonly label?: string | undefined
    }
```

Two pure protocol invariants govern every grant:

1. **Surface no-mix:** A grant object validates strictly against one variant of `DesktopGrantScope`. Any payload mixing browser-origin fields with native desktop fields fails schema validation (`additionalProperties: false`).
2. **Single live grant per attempt:** An `(assignmentId, attemptId)` may hold at most one active grant at a time. Switching from `dedicated` to `live_tab_attach`, or (in Phase 2) switching between `browser-origin` and `desktop`, requires terminating the active grant and emitting `glade.desktop-grant-end@1` (`endReason: 'surface_switch'`) before issuing the replacement grant.

Two scope-initialization rules complete the `browser-origin` lifecycle. First, when an attempt starts without a standing grant in `targets.toml`, `desktop_request(kind: 'expand', addOrigins: [...])` may bootstrap an initial `dedicated` `browser-origin` grant from an empty scope under the exact same local confirmation gate (launching the dedicated `BrowserContext` and emitting `glade.desktop-grant@1` once approved). Second, for `live_tab_attach`, `allowedOrigins` is either requested upfront and verified against the tab the user explicitly selects at attach time, or omitted in the request and derived and pinned from the user-selected tab's canonical origin before recording `glade.desktop-grant@1`.

### Protocol frames, channel isolation, and `gladeDelegationProtocol` compatibility

Desktop coordination introduces four `noSync: true` frames defined via [RFC 0004](0004-board-protocols.md)'s `defineProtocol` (`name: 'glade'`, `version: 1`, matching `/^[a-z][a-z0-9-]*$/`). Decision and audit frames live on a dedicated owner-only **`desktop/control`** channel (`DESKTOP_CONTROL_CHANNEL = 'desktop/control'`), completely separate from both `delegation/` and RFC 0006's `sessions/rpc`.

Isolating `desktop/control` from `sessions/rpc` preserves independent default-off opt-in switches (`[sessions].share` versus `[desktop].mode`): enabling remote transcript inspection on a laptop never implicitly enables browser or desktop grants, and delegated workers holding `delegation/` permissions cannot read or forge `desktop/control` frames.

| Schema | Channel | Posted By | `noSync` | Idempotency Key | Authoritative Meaning |
| --- | --- | --- | --- | --- | --- |
| `glade.desktop-request@1` | Delegation thread (`delegation/*`) | Broker via worker's claimed `board.as(profile)` handle | `true` | `<threadId>:<assignmentId>:<attemptId>:desktop:<requestId>` | Lease-fenced request for `handoff`, `expand`, `live_tab_attach`, or Phase 2 `foreground`. |
| `glade.desktop-decision@1` | `desktop/control` | Human owner (`requirePerson: true`, local UI / CLI) | `true` | `<requestMessageId>:decision` | Single-use, digest-bound approval, denial, or handoff resume (`approved` \| `denied` \| `resumed`); for approved `expand`, serves as the durable wire audit record of the expanded origins. |
| `glade.desktop-grant@1` | `desktop/control` | Local broker (owner credential) | `true` | `<grantId>:start` | Single-shot grant-start audit record capturing initial scope, `leaseEpoch`, and verified backend identity/features. |
| `glade.desktop-grant-end@1` | `desktop/control` | Local broker (owner credential) | `true` | `<grantId>:end` | Terminal audit record with `endReason`, action counters, and redacted digests (no screenshots or typed text). |

When the worker invokes `desktop_request` over the stdio MCP shim, the **broker** constructs and posts `glade.desktop-request@1` using the worker's claimed `board.as(profile)` handle, stamping `threadId`, `assignmentId`, `attemptId`, `leaseEpoch`, `requestedAt`, and `expiresAt` authoritatively itself so the model cannot spoof lease epochs or extend TTLs. `glade.desktop-grant@1` remains single-shot per grant at `<grantId>:start`; an approved `glade.desktop-decision@1` bound by `requestDigest` to an `expand` request is the durable wire audit record of the added origins rather than emitting a separate grant-update frame.

#### Frame payload contracts

```ts
export interface GladeDesktopRequestV1 {
  readonly threadId: string
  readonly assignmentId: string
  readonly attemptId: string
  readonly leaseEpoch: number
  readonly requestId: string
  readonly kind: DesktopRequestKind
  readonly surface: 'browser-origin' | 'desktop'
  /** Untrusted worker explanation; local UI must visually separate from broker facts. */
  readonly reason: string
  readonly addOrigins?: readonly string[] | undefined // kind === 'expand'
  readonly postcondition?: HandoffPostcondition | undefined // kind === 'handoff'
  readonly requestedAt: string // ISO-8601 UTC
  readonly expiresAt: string // ISO-8601 UTC (capped at requestedAt + 5m)
}

export interface GladeDesktopDecisionV1 {
  readonly requestMessageId: string
  readonly requestDigest: string // SHA-256 hex of canonical GladeDesktopRequestV1 JSON
  readonly threadId: string
  readonly assignmentId: string
  readonly attemptId: string
  readonly leaseEpoch: number
  readonly decision: 'approved' | 'denied' | 'resumed'
  readonly confirmationSurface:
    | 'workbench-local'
    | 'inspector-local'
    | 'cli-local'
  readonly decidedAt: string // informational only; broker enforces freshness via server createdAt
  readonly notes?: string | undefined
}

export interface VerifiedBackendAttestation {
  readonly name: string // e.g. '@playwright/mcp'
  readonly version: string // e.g. '0.0.88'
  readonly verifiedFeatures: readonly string[]
}

export interface GladeDesktopGrantV1 {
  readonly grantId: string
  readonly threadId: string
  readonly assignmentId: string
  readonly attemptId: string
  readonly leaseEpoch: number
  readonly scope: DesktopGrantScope
  readonly backend: VerifiedBackendAttestation
  readonly authorization:
    | { readonly kind: 'standing_policy'; readonly policyId: string }
    | { readonly kind: 'decision'; readonly decisionMessageId: string }
  readonly issuedAt: string
  readonly ttlMs: number
}

export type DesktopGrantEndReason =
  | 'verdict_posted'
  | 'lease_lost'
  | 'task_canceled'
  | 'worker_aborted'
  | 'ttl_expired'
  | 'human_revoked'
  | 'agent_canceled'
  | 'surface_switch'
  | 'backend_crashed'

export interface GladeDesktopGrantEndV1 {
  readonly grantId: string
  readonly threadId: string
  readonly assignmentId: string
  readonly attemptId: string
  readonly leaseEpoch: number
  readonly endReason: DesktopGrantEndReason
  readonly endedAt: string
  readonly actionCounts: Readonly<Record<string, number>>
  readonly auditDigest: string // SHA-256 of local redacted action log; never screenshots or typed text
}
```

#### Compatibility with `gladeDelegationProtocol` and `selectCurrentRound`

Because `glade.desktop-request@1` is posted onto the delegation thread and uses the `glade.` prefix, `gladeDelegationProtocol` (`packages/protocol/src/collaboration.ts`) MUST register `'desktop-request'` as a recognized `noSync: true` frame and expose `desktopRequests: readonly RecordedBlock<GladeDesktopRequestV1>[]` on `CollaborationThreadView`.

Without registering `'desktop-request'` on `gladeDelegationProtocol`, `reduceProtocolThread()` emits `unknown_frame`, which `readCollaborationThread()` maps to `invalid_block`, which sets `round.malformed = true` in `selectCurrentRound()` (`packages/protocol/src/round.ts`) and causes `decideCancellation()` to refuse subsequent cancellations. Registering `'desktop-request'` alongside `'receipt'` and `'cancel'` ensures upgraded coordinators and workers keep `round.malformed === false`. Operators should therefore upgrade coordinators before enabling `[desktop].mode = "browser"` on workers so older coordinators do not mark desktop-enabled threads `malformed`. The remaining three frames (`desktop-decision`, `desktop-grant`, `desktop-grant-end`) belong to `gladeDesktopControlProtocol` on `desktop/control` and never appear on delegation threads.

#### Owner verification, `local-only` pairing handshake, and durable consumption

Even under v1's `confirmation = "local-only"` mode, the local UI or CLI still writes `glade.desktop-decision@1` to `desktop/control`. Writing the Board frame gives every decision a server-timestamped (`msg.createdAt`), cross-machine-visible audit trail and keeps one wire schema across local and future remote confirmation modes, while the local IPC confirmation token serves as the v1 human-presence gate.

The pairing order is strictly two-step and fail-closed. First, the local confirmation surface (Workbench, `glade-board`'s projected web inspector, or `glade-board handoff`) posts `glade.desktop-decision@1` to `desktop/control` and waits for the Board to return `decisionMessageId`. Second, it sends `{ requestMessageId, decisionMessageId }` together with the broker's mode-`0600` local IPC confirmation token over the local confirmation socket. If `@vercel/board` is momentarily unreachable when the user clicks Approve or Resume locally, the write fails and confirmation fails closed until `desktop/control` accepts the decision frame.

The broker reads `glade.desktop-decision@1` frames from `desktop/control` exclusively through `packages/glade-board/src/records.ts` with `requirePerson: true`, `rootOnly: true`, and `allowEdited: false`. Every accepted decision MUST satisfy:

1. `resolveRecordOwner(board, { requirePerson: true })` succeeds (`kind === 'person'`, `principal !== 'board:client'`, non-empty `actor`, `profile === null`).
2. `isOwnerRecord(msg, owner.actor, { rootOnly: true, allowEdited: false })` succeeds (`deleted === false`, `re === null`, `editedAt === null`, `from === null`, `by.actor === owner.actor`, `by.profile === null`).
3. **Digest and lease binding:** `decision.requestMessageId` matches the posted request message ID, `decision.requestDigest` equals the broker's locally computed SHA-256 digest of the canonical `GladeDesktopRequestV1` payload, and `(threadId, assignmentId, attemptId, leaseEpoch)` matches the currently active attempt.
4. **Server-clock freshness:** The Board server's `msg.createdAt` timestamp is at most **2 minutes** old at consumption time (never trusting client-supplied `decidedAt`).
5. **Local-only confirmation in v1:** When `confirmation = "local-only"`, the broker additionally requires the matching `{ requestMessageId, decisionMessageId }` proof delivered over the local confirmation socket. A bare `glade.desktop-decision@1` arriving remotely over `@vercel/board` without that local proof is rejected, blocking both remote Board credential holders and MCP-tool (`glade-board mcp`) self-approval. Consistent with our labeled-narrowing boundary, stopping a local same-user shell-capable process from invoking `glade-board handoff approve` or touching a mode-`0600` same-user socket requires interactive TTY / `LAContext` checks or the future sandboxed worker tier.
6. **Single-use, first-decision-wins with durable persistence:** Unlike `supervisor.ts`'s `sessions/rpc` loop, which tracks `answeredSessionRequests` in an in-memory `Set<string>`, the desktop broker persists consumed `requestMessageId` entries atomically to a durable local state file (`<rootDir>/desktop/consumed-decisions.json`, mode `0600`) before applying any grant or resume. Persisting consumption prevents a supervisor crash and restart within the 2-minute freshness window from replaying an already-consumed decision. Once a request receives its first valid decision (`approved`, `denied`, or `resumed`), any subsequent decision message for the same `requestMessageId` is ignored.

Like `sessions/rpc`, `supervisor.ts` subscribes to `raw.events({ channel: DESKTOP_CONTROL_CHANNEL })` for sub-second wakeups on root `message.posted` events and `live` transitions (acting as a secondary wakeup path behind the local IPC notification in v1 and the primary wakeup path if remote approval is ever opted into later), backed by a slow safety fallback timer.

### Broker-owned Playwright `BrowserContext` and upstream `@playwright/mcp` (`0.0.88`)

For v1 `browser-origin` grants, the local broker in `@gladeai/glade-board` embeds upstream `@playwright/mcp` (`0.0.88`, Apache-2.0) directly in-process rather than spawning an unmanaged external MCP server or forking Playwright's snapshot/ref implementation.

#### Context launch and route fence

For `profileTier: 'dedicated'`, the broker launches Chromium through Playwright's `launchPersistentContext(profileDir, options)` using a private pipe transport (no `--remote-debugging-port` loopback listener) and a broker-managed `--userDataDir` scoped to the machine's desktop profile tier. The worker process never receives `profileDir` in its environment or prompt.

Immediately after launching the context and before exposing it to `@playwright/mcp`, the broker installs two enforcement hooks directly on the `BrowserContext`:

1. **Dynamic route fence (`context.route('**/*', handler)`):** Evaluates every navigation and subresource request against the permanent non-grantable denylist first and the active grant's canonical `allowedOrigins` set second. When an agent navigation is redirected to a non-denylisted out-of-scope origin (such as an SSO login page), the handler aborts the navigation, records the blocked target URL on the active session, and returns a structured scope refusal. During an active `handoff`, the route fence switches into human-passthrough mode (navigating the live tab to that recorded redirect URL when applicable) while the MCP proxy rejects every agent tool call; once the human resumes and the postcondition passes, the fence returns to strict origin enforcement.
2. **Page and popup guard (`context.on('page', ...)`):** Tracks all pages in the context, prevents agent-initiated navigations or popups to disallowed origins or denylisted schemes, and feeds broker-derived active-tab URL and origin facts directly to the local handoff UI.

#### Upstream embedding and minimal tool allowlist

The broker passes its owned `BrowserContext` into `@playwright/mcp` via `createConnection(config, contextGetter)` and connects to the returned MCP `Server` over a paired in-memory transport inside the broker process:

```ts
const upstreamServer = await createConnection(
  {
    // Enable core browser automation (navigation, input, tabs, snapshots) while
    // leaving optional privileged categories (devtools, storage, pdf, testing)
    // and WebMCP disabled; the in-process proxy enforces the exact tool allowlist.
    capabilities: ['core'],
    webmcp: false,
  },
  async () => activeBrokerContext,
)
```

`@playwright/mcp`'s `capabilities` flag enables the core browser toolset, while the broker's **in-process MCP filtering proxy** (sitting between the paired in-memory transport and the attempt's Unix socket) is the authoritative allowlist gate on every `tools/list` and `tools/call` invocation:

1. **Strict tool allowlist:** The proxy explicitly permits only minimal upstream navigation, input, tab, and accessibility-snapshot/screenshot tools. `browser_evaluate`, `browser_run_code`, `browser_file_upload` (`file_upload`), DevTools tools, and raw storage/cookie-dump tools are stripped from `tools/list` and rejected on `tools/call` by default.
2. **Grant-state and handoff freeze gate:** When no grant is active yet, upstream browser calls return a structured `no_active_grant` error (prompting the agent to call `desktop_request`). While a `handoff` is active (or after revocation), the proxy rejects **every** upstream tool call, covering both actuation (click, type, navigate) and observation (snapshots, screenshots, tab listing, console reads), returning `handoff_suspended` or `grant_revoked`.
3. **Uniform cross-harness control surface:** The same proxy exposes `desktop_request`, `desktop_wait`, and `desktop_cancel` alongside the allowlisted browser tools so every harness sees one coherent stdio MCP server.
4. **In-place expansion:** When an `expand` request is approved locally, the broker mutates its live `allowedOrigins` set read by `context.route()` without killing Chromium, preserving open tabs, cookies, and in-progress form fields. The approved `glade.desktop-decision@1` bound to that `expand` request serves as the durable wire audit record of the added origins.

#### Overt `live_tab_attach` tier

When an approved `live_tab_attach` grant activates, the broker connects through `@playwright/mcp`'s official tab-grouped browser extension mode (`extension: true`, `tabGroup: true`, `background: true`, `closeTabsOnDisconnect: false`), applying the same MCP tool allowlist, handoff freeze gate, and lease-bound teardown. Setting `closeTabsOnDisconnect: false` ensures that revoking or ending the grant detaches the extension cleanly without closing the user's open tab (in contrast to `dedicated` teardown, which closes the broker-owned `BrowserContext`).

Only tabs the human explicitly shares via the extension tab group enter the grant; `allowedOrigins` is either verified against the shared tab's origin (when requested upfront) or derived and pinned from that tab's canonical origin at attach time. Because extension-relayed tabs live inside the user's normal browser, origin and tab enforcement sits primarily at the tab-group boundary and the broker's MCP filtering proxy (with `context.route()` layered on wherever supported by the extension-relayed context). No code path in `glade-board` or `glade-worker` may synthetically click Chrome permission or remote-debugging dialogs (`AXPress` or equivalent).

### Non-grantable denylist, rate limits, and clock invariants

The following targets form a permanent **non-grantable denylist** compiled into `@gladeai/glade-board-protocol/desktop`. Neither `targets.toml` standing rules nor mid-task `expand` or `live_tab_attach` requests can override it:

- Workbench's own local origin(s) (such as `workbench.localhost` and any configured local inspector origin) and every broker loopback or IPC control endpoint.
- Password managers and credential vaults (1Password, Bitwarden, KeePassXC, Apple Passwords, Keychain Access, and their browser extension origins).
- Browser-internal and local-file schemes: `chrome://`, `chrome-untrusted://`, `edge://`, `about:`, `chrome-extension://`, `moz-extension://`, `devtools://`, `view-source:`, and `file://`.
- Reserved for Phase 2 native desktop grants: macOS System Settings, `SecurityAgent` / `coreautha` / `LocalAuthentication` dialogs, the broker's own consent UI, and the harness's terminal or IDE windows.

Any worker request naming a denylisted origin, scheme, or application auto-denies silently: the broker returns `{ status: 'declined' }` (and logs the denial locally) without raising an OS notification or Workbench prompt.

To resist prompt-fatigue attacks where a stuck or prompt-injected agent spams the user with repeated popups, the broker enforces strict per-attempt request budgets:

- At most **1 pending request** at a time per `(assignmentId, attemptId)` (a second concurrent `desktop_request` fails immediately until the first settles or is canceled via `desktop_cancel`).
- At most **8 total requests** across the lifetime of an `(assignmentId, attemptId)`; the 9th request auto-denies silently for the remainder of the attempt.

`desktop_cancel` accepts two explicit targets:

- `{ requestId }`: Cancels a pending `desktop_request`, removes it from the local confirmation inbox, and unblocks any waiting `desktop_wait` as `{ status: 'declined' }`. Canceling a pending `handoff` request never lifts the handoff freeze while the active tab remains on an out-of-scope or denylisted origin; the broker either keeps the grant frozen or returns the tab to an in-scope origin first.
- `{ grantId }` (or `{ scope: 'grant' }`): Terminates the attempt's active grant immediately, closes or detaches the browser surface, and posts `glade.desktop-grant-end@1` with `endReason: 'agent_canceled'`.

Three independent clocks govern timeouts:

- **Request TTL:** **5 minutes** enforced on the broker's **monotonic clock** (`expiresAt` on `glade.desktop-request@1` is recorded for UI countdowns and auditability). Expired requests settle as `timeout` and cannot be approved late.
- **Decision freshness:** **2 minutes** evaluated strictly against the Board server's `createdAt` timestamp on `glade.desktop-decision@1`.
- **Grant TTL:** Enforced on the broker's **monotonic clock** (`process.hrtime.bigint()` / `performance.now()`), bounding total grant lifetime (default 15 minutes per grant unless configured shorter in `targets.toml`) so system wall-clock jumps cannot extend authority.

### Handoff state machine, fencing, and postconditions

`handoff` follows a strict six-step state machine:

1. **Admission fence:** When `desktop_request(kind: 'handoff', ...)` is accepted, the broker immediately fences admission on the active grant. No new upstream MCP calls are dispatched. If an upstream call was already in flight when handoff began, the broker marks it aborted/uncertain and **never auto-replays** it after resume.
2. **Blind suspension and redirect navigation:** Both actuation and observation tools reject with `handoff_suspended`, and the broker drops its cached snapshot/ref generation counter so any stale element ref passed after resume is rejected cleanly. The broker switches `context.route()` into human-passthrough mode, keeps the Chromium window open for the user, and navigates the live tab to any recorded blocked redirect URL (such as the SSO login page that triggered the scope refusal).
3. **Trusted local presentation:** Workbench's local handoff inbox, `glade-board`'s projected web inspector, and `glade-board handoff list` render broker-derived facts (project, colleague profile, attempt ID, live tab origin/URL, requested postcondition) separately from the worker's `reason`, which carries an explicit untrusted-agent-text label.
4. **Local human resume and revalidation:** The human completes the sensitive interaction (Touch ID, passkey, 1Password autofill, MFA) in the browser window and explicitly triggers Resume locally (`glade.desktop-decision@1` with `decision: 'resumed'`, paired with the local IPC confirmation proof). The broker never infers completion solely from URL heuristics or disappearing prompts. Before touching the freeze, the broker re-verifies that the worker's `leaseEpoch` is still valid and that the active tab's canonical origin is neither denylisted nor outside the grant's `allowedOrigins`.
5. **Broker-side postcondition evaluation:** The broker evaluates the requested postcondition directly against the live browser context without leaking intermediate state:
   - `url_matches`: matches the active tab's canonical URL against a restricted glob/prefix pattern whose origin lies inside the active grant's `allowedOrigins` (preventing postcondition probing of out-of-scope origins).
   - `origin_matches`: checks exact canonical origin equality against an origin inside `allowedOrigins`.
   - `ax_present` (Phase 2 native desktop only): checks an accessibility predicate inside an allowlisted `bundleId`.
6. **Freeze exit and minimal return value:** `desktop_wait` returns **only** `{ status: 'satisfied' | 'unsatisfied' | 'timeout' | 'declined' }`, never exposing intermediate SSO URLs, page titles, cookies, or DOM text from the suspended window. The handoff freeze lifts **only** when the postcondition returns `'satisfied'` on an in-scope, non-denylisted origin. If the user clicks Resume early (`'unsatisfied'`), or the handoff settles as `'timeout'` or `'declined'`, the freeze never lifts while the active tab sits on an out-of-scope or denylisted origin: the broker either leaves the grant frozen (so the worker can request another handoff within its attempt budget) or navigates/closes the tab back to an in-scope origin before admitting any further agent tool calls.

Throughout the entire wait, the Board task stays `claimed` and `worker.ts` continues renewing its lease on its existing `renewIntervalMs` loop. No new Board task state is introduced, and RFC 0003's `replay: 'never'` invariant remains untouched.

### Lease-bound revocation and cancellation wiring

Every active grant binds to `(taskId, assignmentId, attemptId, proof.epoch)` inside `runWorkerTask()` (`packages/glade-board/src/worker.ts`). The broker subscribes directly to the turn's `AbortController` (`controller.signal`) and lifecycle exit hooks so teardown happens synchronously across every exit path:

1. **Turn exit (`executeTurn()` completion and `finally` backstop):** Immediately when `executor.executeTurn()` returns or throws (covering all three `TurnExecutionResult` kinds: `terminal`, `uncertain`, and `not_sent`), and guarded by `runWorkerTask()`'s `finally` backstop, the worker invokes `brokerSession.revoke('verdict_posted' | 'worker_aborted')`. That closes or detaches the browser surface, shuts down the attempt's MCP bridge, and posts `glade.desktop-grant-end@1` *before* worktree checkpoint upload, `postVerdictAndHold()`, or `recoverClaim()` runs.
2. **Lease loss:** In `worker.ts`, when `held.renew()` throws (`claim_lost`), `leaseLost` flips to `true` and `controller.abort()` fires immediately. The broker's abort listener tears down the `BrowserContext` synchronously and records `glade.desktop-grant-end@1` (`endReason: 'lease_lost'`).
3. **Cancellation:** In current `glade-board` (`packages/protocol/src/round.ts`), `decideCancellation()` refuses coordinator `glade.cancel@1` on an active `claimed` task, while an external Board operator (`board.tasks.cancel`) invalidates the claim immediately (causing the next `held.renew()` to fail with `claim_lost`). Any `glade.cancel@1` already present before dispatch continues to be caught by `checkReplay()` before a grant is ever issued.

   To avoid waiting up to `renewIntervalMs` (up to 60 seconds) when a task is canceled externally or if active-task `glade.cancel@1` is enabled later, the broker also subscribes to thread SSE updates (`raw.events`) for the active task thread while a grant is live. Observing either a `canceled` task transition or a valid `glade.cancel@1` frame aborts `controller.signal` and triggers immediate teardown (`endReason: 'task_canceled'`).
4. **Human kill switch and TTL expiry:** Clicking Revoke in Workbench or the projected web inspector, running `glade-board handoff revoke <grantId>`, or hitting the broker monotonic grant TTL immediately closes or detaches the browser surface and records `glade.desktop-grant-end@1` (`'human_revoked'` or `'ttl_expired'`), returning a structured `grant_revoked` error on any subsequent browser tool call without aborting `controller.signal` or crashing an otherwise recoverable worker turn.

### Machine-local configuration, `glade-worker doctor`, and MCP injection

Desktop brokerage is disabled by default on every machine and opted into explicitly in machine-local `targets.toml`, parsed solely by `crates/glade-worker/src/config.rs`:

```toml
[desktop]
mode = "off" # "off" (default) | "browser" | Phase 2: "desktop"
confirmation = "local-only" # "local-only" (default); remote approval off in v1
default_grant_ttl_seconds = 900
profile_root = "desktop-profiles" # relative to glade-board state dir; never synced to Board
extra_denied_origins = ["https://admin.internal.example"]

[[desktop.standing_grants]]
id = "acme-billing"
project = "acme/billing-ops" # matches logical project pattern
surface = "browser-origin"
profile_tier = "dedicated"   # live_tab_attach is never eligible for standing_grants
allowed_origins = ["https://billing.example.com"]
```

Raw filesystem paths under `profile_root` remain strictly machine-local and are never published to `delegation/workers` or `delegation/policies` (mirroring RFC 0006's wire-redaction rule). `live_tab_attach` and Phase 2 `foreground` grants are rejected by the config validator if placed inside `[[desktop.standing_grants]]`; elevated tiers always require per-attempt human confirmation.

#### Feature-capability probing in `glade-worker doctor`

`glade-worker doctor` (`crates/glade-worker/src/doctor.rs`) probes **verified enforcement features**, not merely binary presence. For v1 browser brokers, `doctor` checks the installed `@playwright/mcp` version and Playwright runtime and attests a concrete feature vector:

- `playwright-mcp-embed`: `@playwright/mcp` exports programmatic `createConnection(config, contextGetter)`.
- `private-pipe-launch`: Playwright launches Chromium over a private pipe without opening a loopback CDP port.
- `dynamic-route-fence`: `BrowserContext.route()` enforces origin allowlists and denylists dynamically.
- `tool-allowlist`: Broker MCP wrapper restricts exposed tools and disables `browser_evaluate`, `browser_run_code`, `webmcp`, `devtools`, `storage`, and `file_upload` by default.
- `blind-handoff`: Broker suspends both actuation and observation during `handoff` and invalidates stale refs.
- `tab-group-extension` (optional, required only for `live_tab_attach`): `@playwright/mcp` extension mode supports `tabGroup: true` and `closeTabsOnDisconnect: false`.

In Phase 2, native desktop adapters must additionally attest `deny-default-manifest`, `no-mix`, `immutable-mode`, and `security-prompt-guard` (for example, rejecting older `cua-driver` builds lacking `0.84.0`'s security-prompt guard). In v1, a failed `doctor` feature probe either disables desktop brokerage on that machine (so `delegation/workers` presence reports the desktop capability unready) or fails assignments whose machine-local project policy requires desktop brokerage with `constraint_mismatch` (`worker.ts`) rather than silently degrading. Once [ideas/capability-targeting-and-top-level-sessions.md](ideas/capability-targeting-and-top-level-sessions.md) adds capability constraints directly to `GladeAssignmentV1`, assignment-level desktop feature mismatches flow through the exact same `constraint_mismatch` verdict and `failed` task path.

#### Per-attempt harness MCP injection and CLI fallback

Whenever `[desktop].mode != "off"` and desktop brokerage is eligible for the project and machine, `executor.ts` / `glade-worker` injects the thin per-attempt stdio MCP shim into the target harness configuration (`codex`, `claude`, `google`, or `ahp`) at turn start, even if the project has no standing grant in `targets.toml`. The shim registers both the allowlisted browser tools and the three control tools (`desktop_request`, `desktop_wait`, `desktop_cancel`) statically from turn start so harnesses that do not dynamically reload on `tools/list_changed` work uniformly; until a standing grant or approved `expand` / `live_tab_attach` request activates, browser tools return a structured `no_active_grant` error. The injected shim carries only an opaque per-attempt session token (`GLADE_DESKTOP_ATTEMPT_TOKEN`) bound to `(assignmentId, attemptId, leaseEpoch)` over a local mode-`0600` Unix domain socket or named pipe; neither the owner's Board credential nor the Playwright `--userDataDir` path is exposed in the worker's environment.

For operators working in a terminal or without Workbench or `glade-board`'s projected web inspector open, `packages/glade-board/src/cli.ts` exposes a local CLI fallback backed by the same local confirmation socket and `desktop/control` frames (requiring an interactive TTY for confirmation subcommands, while recognizing that stronger isolation against a same-user shell process belongs to `LAContext` or a future sandboxed worker tier):

- `glade-board handoff list`: Lists active grants and pending requests with broker-derived origin/URL facts and untrusted agent reasons.
- `glade-board handoff approve <requestId>` / `deny <requestId>`: Approves or denies an `expand` or `live_tab_attach` request.
- `glade-board handoff resume <requestId>`: Resumes a paused `handoff` after local human authentication and triggers postcondition evaluation.
- `glade-board handoff revoke <grantId>`: Immediately tears down an active grant and posts `glade.desktop-grant-end@1` (`endReason: 'human_revoked'`).

## Drawbacks

The most important caveat is the security-boundary tradeoff on ordinary developer workstations. Because today's delegated harnesses (`codex exec`, `claude -p`, VS Code AHP) execute shell commands as the same OS user, a malicious or severely compromised shell turn could still bypass the browser broker by invoking OS binaries directly. Labeling v1 honestly as an explicit narrowing rather than a hard OS sandbox avoids false assurance, but teams adopting the feature still have to understand that real containment against shell escape waits on a future sandboxed or shell-less worker tier.

Using a dedicated persistent `--userDataDir` profile as the default also introduces initial setup friction. The first time an operator uses a site inside the dedicated browser profile, it starts with an empty cookie jar and requires signing in or enabling the 1Password extension once inside that profile. Persistence across tasks amortizes that cost, and the overt `live_tab_attach` tier handles ad-hoc *"look at this tab"* cases, but there is still a second browser profile to keep straight.

Keeping v1 strictly browser-scoped (`browser-origin`) leaves native OS dialogs and non-web desktop apps uncovered until Phase 2. Workflows that trigger native macOS Save panels or require interacting with standalone desktop applications cannot use `desktop` grants in v1; web downloads have to land automatically in the broker's managed download directory instead.

Embedding `@playwright/mcp` (`0.0.88`) via its programmatic `createConnection()` export adds a Node Playwright and Chromium dependency on opted-in broker machines and couples the local broker to an upstream API whose package version is still pre-1.0. Pinning tested versions and verifying `playwright-mcp-embed` in `glade-worker doctor` contains the drift risk, but upstream upgrades will require fixture verification.

Finally, local-only confirmation in v1 means unattended away-from-keyboard delegations that hit a passkey prompt or out-of-scope redirect cannot be approved remotely from a phone or second laptop over `@vercel/board`. They wait up to the 5-minute request TTL and settle cleanly as `timeout` rather than silently weakening the human-presence boundary.

## Rationale and Alternatives

### Building no broker in `glade-board` (direct per-harness MCP configs)

The simplest competing design is keeping desktop and browser automation completely outside `glade-board`. Each operator configures dedicated persistent browser profiles directly inside Claude Code, Codex, Antigravity, and VS Code, wires `@playwright/mcp` or another MCP server per harness, and relies on cookie-jar separation plus whatever confirmation prompt each harness happens to offer.

That alternative has real appeal: zero new protocol frames, zero broker runtime in `@gladeai/glade-board`, and no dependency on Playwright inside the supervisor.

Two concrete forces in `glade-board` tip the decision against it. First, headless delegated workers (`codex exec`, `claude -p`, VS Code AHP) do not have an interactive local consent UI; per-harness configs force a bad binary choice between auto-approving everything (bypassing human gating) or deadlocking whenever a site asks for Touch ID or SSO login. Second, no external MCP server knows `glade-board`'s `(assignmentId, attemptId, leaseEpoch)`, verdict publication, or task cancellation state. Only `glade-board` can guarantee that broker-mediated browser authority ends the instant a worker finishes its turn, loses its lease, or gets canceled.

### Wrapping `chrome-devtools-mcp` (`1.17.0`) instead of embedding `@playwright/mcp` (`0.0.88`)

A strong technical alternative for the v1 browser backend is supervising Google's `chrome-devtools-mcp` (`1.17.0`) directly, using its built-in hardening flags (`--allowedUrlPattern`, `--no-javascript-evaluation`, `--no-file-navigations`, `--pageIdRouting`, `--redactNetworkHeaders`) behind a thin broker MCP filter. That approach stays closer to raw Chrome DevTools Protocol and leverages first-party startup flags.

Closer inspection of `chrome-devtools-mcp` `1.17.0` reveals four practical liabilities that tip decisively toward a broker-owned Playwright `BrowserContext` feeding `@playwright/mcp`. Even with JavaScript evaluation, file navigation, and network inspection disabled, `chrome-devtools-mcp` `1.17.0` still leaves 34 debugging-oriented tools exposed, including `upload_file` (defaulting to the OS temp directory), `new_page`, DevTools panel controls, heap snapshots, performance tracing, and cross-tab enumeration. Its `--allowedUrlPattern` flag is also fixed at process launch, meaning a mid-task `expand` from `billing.example.com` to `downloads.example.com` requires killing and relaunching the server process, dropping active page handles and transient form state.

Those surface and lifecycle constraints compound with its runtime floor and handoff ergonomics. `--allowedUrlPattern` requires Chrome 149+, Puppeteer's own documentation explicitly disclaims complete network sandboxing at that layer, and suspending observation while keeping a live login tab open for a human requires owning the browser context directly rather than coordinating around a DevTools server attached to the same target. Embedding `@playwright/mcp` (`0.0.88`) via `createConnection(config, contextGetter)` avoids all four traps: the broker updates `context.route()` in place on `expand`, freezes both actuation and observation without closing Chrome, and gets tab-grouped extension sharing (`closeTabsOnDisconnect: false`) from the same upstream package.

### Shipping native desktop and browser together via `cua-driver` (`0.84.0`) in v1

A third serious alternative is adopting `cua-driver` (`0.84.0`) immediately as a single unified v1 backend covering both browser and native macOS desktop actuation. `cua-driver` brings impressive prior engineering: deny-by-default YAML/Rego capability manifests, a `session_manifest` parser that already enforces surface no-mix, typed browser tools, and a security-prompt guard in `0.84.0`.

Attempting to ship native desktop alongside browser in v1 introduces four operational blockers that would delay the highest-value workflows without improving browser safety. First, native macOS actuation requires host-wide TCC grants (Accessibility, Screen Recording, Input Monitoring) and Apple Developer ID signing/notarization to avoid brittle permission resets across updates. Second, synthetic foreground input on macOS is inherently host-wide once granted, widening the blast radius before the handoff protocol has even been dogfooded. Third, `cua-driver`'s external release distribution creates version-gating hazards (an older `0.34.1` build lacks `0.84.0`'s manifest and security-prompt guard features, requiring strict feature probing before trusting it). Fourth, `cua-driver`'s `existing-profile` browser path includes a programmatic `AXPress` handler for clicking Chrome's remote-debugging consent sheet, which conflicts directly with our invariant that browser permission prompts belong strictly to a physical human.

Starting browser-first in v1 ships zero-TCC local-security workflows immediately while preserving the exact discriminated grant union and feature-gated doctor model needed to bring `cua-driver >= 0.84.0` or `Peekaboo` (`4.9.2`, `PeekabooEmbeddedBridgeRuntime`) online cleanly in Phase 2.

## Prior Art

This proposal builds directly on the protocol and security foundations already established in `glade-board`: [RFC 0003](0003-board-mediation-and-delegation.md)'s lease-fenced worker loop and `replay: 'never'` execution accounting, [RFC 0004](0004-board-protocols.md)'s `defineProtocol` frame validation, [RFC 0006](0006-session-providers-and-remoting.md)'s owner-only `sessions/` namespace isolation and `records.ts` `requirePerson: true` checks with SSE wakeups, and [RFC 0007](0007-read-to-settle-and-delegation-provenance.md)'s delegation provenance model.

In the browser automation ecosystem, `@playwright/mcp` (`0.0.88`) demonstrated both programmatic `createConnection(config, contextGetter)` embedding and tab-grouped browser extension sharing (`tabGroup: true`, `closeTabsOnDisconnect: false`), while `chrome-devtools-mcp` (`1.17.0`) illustrated both the value of declarative URL allowlists and the operational limits of startup-immutable scoping over a debugging-first tool catalog.

In the native desktop space, `cua-driver` (`0.84.0`) established the surface no-mix invariant in `session_manifest` and showed why feature-gated version checks matter when security guards arrive in later releases, while its `existing-profile` consent clicker clarified what our protocol must forbid. `Peekaboo` (`4.9.2`) demonstrated background-only macOS accessibility automation and peer-authenticated native bridges (`PeekabooEmbeddedBridgeRuntime` with `LOCAL_PEERTOKEN` and code-signature allowlists) that inform Phase 2 native adapter design.

## Unresolved Questions

### Upgrading labeled narrowing to hard containment via a sandboxed worker tier

In v1, ordinary shell-capable harnesses running as the same OS user receive an explicitly labeled narrowing rather than a hard OS sandbox. Before promoting a follow-up containment tier, we need to determine the cleanest way to pair this broker with a sandboxed or shell-less harness profile (for example, containerizing or OS-sandboxing the worker process while passing only the broker's Unix domain socket across the boundary) so organizations that need hard containment against shell escape can require it via target constraints without changing any desktop protocol frames.

### Ergonomics and sequencing for overt live-tab attachment (`live_tab_attach`)

The protocol includes `live_tab_attach` over `@playwright/mcp`'s tab-grouped extension mode (`extension: true`, `tabGroup: true`, `background: true`, `closeTabsOnDisconnect: false`) as the elevated tier above the default dedicated persistent profile. We still need to decide during Stage 2 implementation whether `live_tab_attach` ships in the initial v1 cut behind an opt-in `targets.toml` flag or lands immediately after dedicated-profile dogfooding, and how Workbench and the projected web inspector should guide the user through selecting or confirming the shared tab group without introducing multi-step ceremony.

### Presence bar upgrades: `LAContext` biometrics and future remote approval

Local confirmation in Workbench or `glade-board handoff` is sufficient for v1 dedicated-profile `handoff` and `expand` flows, with remote `@vercel/board` approval disabled by default because top-level coordinator MCP servers share the owner's Board credential (`profile === null`). Before enabling elevated tiers broadly or ever permitting remote approval for low-risk background expansions, we need to settle two thresholds: whether `live_tab_attach` or Phase 2 `foreground` grants should require an explicit macOS `LAContext` (Touch ID) biometric check rather than a button click, and what cryptographic or device-bound proof would distinguish a human clicking Approve on a remote phone or laptop from an agent running `glade-board mcp`.

### Phase 2 native desktop broker ownership, signing, and mandatory feature floor

Phase 2 native desktop grants (`surface: 'desktop'`) require a signed native macOS process that holds TCC permissions cleanly across updates and renders trusted native alerts without triggering repeated OS permission prompts. We need to decide whether that signed binary ships as an optional `glade-board` companion app or inside an operator desktop shell such as Workbench, and what mandatory feature floor Phase 2 enforces when choosing between `cua-driver >= 0.84.0` bounded manifests and `Peekaboo`'s `PeekabooEmbeddedBridgeRuntime` (or supporting both behind the same `glade-worker doctor` capability gate).

### Download directory isolation, opt-in `file_upload` roots, and postcondition vocabulary

v1 disables `file_upload` by default and scopes downloads to a broker-managed directory so downloaded invoices can be handed back to the worker without exposing arbitrary host paths. Stage 2 needs to settle the exact lifecycle of that isolated download directory (specifically how downloaded files map into `workspaceMode: 'worktree'` or scratch run directories without leaking into unrelated repositories), whether an explicit project-scoped `allowed_upload_roots` setting should gate opt-in `file_upload`, and whether `url_matches` and `origin_matches` cover real v1 handoffs cleanly without adding brittle DOM-selector postconditions that risk leaking page structure across the blind handoff boundary.

## Future Possibilities

Once v1 browser grants and human handoffs are proven in daily multi-harness use, three extensions slot directly onto the same wire contract. Companion idea [ideas/capability-targeting-and-top-level-sessions.md](ideas/capability-targeting-and-top-level-sessions.md) lets coordinators target `capability: desktop-broker` dynamically across a fleet rather than pinning machine IDs by hand. Phase 2 native desktop adapters (`cua-driver >= 0.84.0` or `PeekabooEmbeddedBridgeRuntime`) plug into the reserved `surface: 'desktop'` variant behind the same `desktop/control` frames, `glade-worker doctor` feature probes, and blind handoff freeze. Finally, pairing the fail-closed broker socket with a sandboxed or shell-less worker tier upgrades the exact same protocol from explicit narrowing into a hard containment boundary for untrusted tasks.
