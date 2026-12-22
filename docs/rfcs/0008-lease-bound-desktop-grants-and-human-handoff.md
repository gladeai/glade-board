---
stage: proposal
---

# RFC 0008: Lease-Bound Desktop Grants and Human Handoff

## Summary

Introduce lease-bound desktop grants and a uniform cross-harness human-handoff protocol across `@gladeai/glade-board-protocol`, `@gladeai/glade-board`, and `glade-worker`. In v1, the protocol targets dedicated-profile, origin-scoped browser sessions (`browser-origin`) with zero macOS TCC permissions and zero native code signing by embedding upstream `@playwright/mcp` (`0.0.88`, Apache-2.0) over a broker-owned Playwright `BrowserContext` while keeping the discriminated grant union (`browser-origin` | `desktop`) surface-agnostic for Phase 2 native desktop adapters.

Every grant binds strictly to an active delegation attempt `(assignmentId, attemptId, leaseEpoch)`, stays behind a dedicated owner-only `desktop/control` channel separate from `sessions/rpc` using a separate `glade-desktop.*` protocol namespace, and terminates the moment the turn ends, the worker loses its lease, or the task is canceled. Across Claude Code, Codex, Antigravity, and VS Code AHP, delegated workers share one three-tool control surface (`desktop_request`, `desktop_wait`, `desktop_cancel`) to pause safely for Touch ID, passkeys, or login walls while a human completes the step in a live window and clicks Resume in a local confirmation UI.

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
profile_root = "desktop-profiles"   # named browser persona dirs (--userDataDir)

[[desktop.standing_grants]]
id = "acme-billing"
project = "acme/billing-ops"
profile = "billing"                 # optional named persona; falls back to per-project dir
surface = "browser-origin"
profile_tier = "dedicated"
allowed_origins = ["https://billing.example.com"]
handoff_origins = ["https://login.example.com"] # optional explicit SSO allowlist
```

```ts
// Inside any delegated worker (Codex, Claude Code, Antigravity, VS Code AHP):
// Site redirects to login.example.com; broker Fetch origin fence blocks out-of-scope access.
const req = await desktop_request({
  kind: 'handoff',
  reason: 'Billing portal redirected to SSO login for passkey verification.',
  postcondition: {
    type: 'url_matches',
    pattern: 'https://billing.example.com/invoices*',
  },
})

// Broker suspends both actuation and observation (disposing the upstream MCP
// backend while keeping the live Chrome window open) for the user to finish
// Touch ID and click Resume locally. Bounded long-poll slices avoid host MCP
// tool timeouts across multi-minute human waits:
let outcome = await desktop_wait({ requestId: req.requestId, waitMs: 25_000 })
while (outcome.status === 'pending') {
  outcome = await desktop_wait({ requestId: req.requestId, waitMs: 25_000 })
}
// -> { status: 'satisfied' | 'unsatisfied' | 'timeout' | 'declined' | 'revoked' | 'lease_lost' }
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

Because `createConnection` accepts an externally supplied `contextGetter`, the `glade-board` local broker launches and owns the Playwright `BrowserContext` directly. The broker controls the dedicated persistent `--userDataDir` (mapped to a named trust/vault browser persona or a per-project fallback) over a private pipe—driving branded Chrome behind the user's active window during routine turns so it does not steal focus—enforces a document-and-navigation origin fence at Chrome's CDP `Fetch` layer alongside pre-response main-frame verification, disposes the upstream MCP backend during a live-tab human handoff while keeping Chrome open, and explicitly tears down the context on turn exit, lease loss, or cancellation. Upstream `@playwright/mcp` supplies the snapshot, ref, navigation, and input mechanics inside an in-process MCP `Server` that the broker wraps with a minimal tool and argument allowlist plus the three uniform handoff tools (`desktop_request`, `desktop_wait`, `desktop_cancel`). Zero snapshot or ref code is forked.

### Owner Board credential versus human presence

In `glade-board`, delegated workers post onto Board channels through `board.as(profile)` and can never satisfy the fail-closed `isOwnerRecord()` predicate in `packages/glade-board/src/records.ts` (`msg.by.actor === ownerActor && msg.by.profile === null`). That invariant safely distinguishes the owner's account from delegated workers on `delegation/control` and `sessions/rpc`.

However, top-level agent coordinators running `glade-board mcp` operate under the owner's Board credential (`profile === null`). A `profile === null` Board frame therefore proves **holds the owner's Board credential**, not **a human is physically present at the keyboard**.

That distinction drives two hard rules in v1. First, approving, resuming, or granting desktop authority is **never** exposed as an MCP tool on `glade-board mcp`. Second, v1 requires **local-only confirmation** through a broker-connected local surface: Workbench's local handoff inbox, `glade-board`'s built-in projected web inspector, or the terminal CLI `glade-board handoff ...` (optionally alerted by an OS notification banner). Remote approval over `@vercel/board` is disabled by default in v1 so a remote or prompt-injected coordinator holding the owner's Board credential cannot self-approve a browser escalation or resume a Touch ID handoff on the operator's behalf. Within the local machine itself, `local-only` blocks MCP-tool self-approval rather than acting as an OS boundary against a same-user shell process; preventing a local shell-capable agent from invoking `glade-board handoff` directly requires interactive TTY or `LAContext` checks or the future sandboxed worker tier described below.

### Explicit narrowing versus hard containment

An honest security boundary matters more than reassuring marketing copy. When a delegated worker runs as an ordinary shell-capable harness (`codex exec`, `claude -p`, or a local editor host) under the same OS user account, the worker already has alternate OS-level paths outside the broker if it executes arbitrary shell commands.

For ordinary same-user shell harnesses, the desktop broker is therefore an **explicitly labeled narrowing**, not a hard OS sandbox. It delivers concrete practical value: origin scoping against ordinary browsing mistakes and prompt-injected page redirects, lease-bound lifetime so browser windows and sessions never linger past an attempt, structured audit records, non-grantable denylists, and clean cross-harness human handoff. Documentation, CLI output, and Workbench UI must label same-user broker sessions honestly as narrowed rather than sandboxed.

At the same time, the broker keeps its own seam fail-closed: Chromium launches over a private Playwright pipe rather than an exposed loopback CDP port, worker environments never receive raw browser profile paths or broker control secrets, and tool execution flows exclusively through the attempt-scoped stdio MCP bridge. Keeping the seam fail-closed ensures that pairing the exact same broker with a future sandboxed or shell-less worker tier upgrades the narrowing into genuine hard containment without changing the protocol.

### Browser-first v1, surface no-mix, and dedicated-profile isolation

Shipping v1 around `browser-origin` grants solves the core passkey, password-manager, and authenticated-web workflows with **zero macOS TCC permissions** (no Accessibility, no Screen Recording, no Input Monitoring), **zero Apple Developer ID signing or notarization**, and **zero host-wide foreground input risk**. Routine browser steps run in the background without stealing cursor or window focus; the browser only needs to come forward when the human actively engages a local-security handoff (passkey sheet, Touch ID, 1Password autofill).

To prevent a future native desktop phase from forcing a protocol rewrite, the grant schema is a surface-agnostic discriminated union (`browser-origin` | `desktop`), and `@gladeai/glade-board-protocol` enforces a **surface no-mix invariant**: a single grant describes either `browser-origin` or `desktop` (never both), and an attempt holds at most one live grant at any moment. Mixing origin-scoped browser authority with generic desktop screen capture or synthetic input defeats origin scoping (the same invariant `cua-driver` enforces on its `session_manifest`). Moving between surfaces requires ending the active grant first.

For v1, the **sole normative browser backend is a dedicated persistent profile (`profileTier: 'dedicated'`) organized around named browser personas**: the broker launches branded Chrome (`channel: 'chrome'`, stripping mock-keychain flags—and `--disable-extensions` when a persona uses a browser extension such as 1Password—for real macOS Keychain / Touch ID passkeys and password-manager integration) using a persistent `--userDataDir` under `profile_root`. Operators can name a small set of trust personas in `targets.toml` (such as `profile = "work-dev"`, `profile = "billing"`, `profile = "personal"`) that mirror their 1Password vault/collection boundaries and cookie jars—allowing sibling repos to share an everyday dev persona without repeating Chrome/1Password setup while keeping high-trust portals isolated—and any project without an explicit `profile` falls back automatically to its own isolated per-project directory.

Overt normal-browser attachment (*"look at this tab I have open"*, via `@playwright/mcp`'s tab-grouped browser extension mode) is intentionally **deferred out of v1**. Source verification of `@playwright/mcp` `0.0.88` showed that passing `contextGetter` bypasses its extension factory entirely, whereas native `extension: true` privately owns `connectOverCDP(extension://...)` without exposing a broker `BrowserContext` for origin fencing or blind handoff freeze. Programmatic `AXPress` clicking on browser remote-debugging or permission consent dialogs (as seen in `cua-driver`'s `existing-profile` handler) remains permanently forbidden; any future live-tab attach tier must clear an independent lifecycle and scope-enforcement gate first (see [Unresolved Questions](#unresolved-questions)).

### Walking through an invoice workflow

To see how these pieces behave across normal work, human handoff, mid-task expansion, prompt injection, and termination, follow a delegated worker assigned to download a monthly invoice from `billing.example.com` inside the dedicated persistent profile.

```mermaid
sequenceDiagram
    participant W as Delegated Worker (claimed)
    participant B as Supervisor Desktop Broker
    participant C as Dedicated Chrome (BrowserContext)
    participant UI as Local UI / CLI
    participant Board as Board (delegation + desktop/control)

    Note over W,Board: Standing policy grants browser-origin https://billing.example.com (persona: billing)
    B->>C: Launch private-pipe BrowserContext + CDP Fetch document/navigation fence
    B->>Board: glade-desktop.grant@1 (desktop/control, noSync)
    W->>B: navigate https://billing.example.com/invoices
    C-->>B: Server 302 -> https://login.example.com/sso (stopped pre-hop by Fetch fence)
    B-->>W: Scope refusal (records server-3xx redirect provenance)

    W->>B: desktop_request(kind: "handoff", postcondition: url_matches)
    B->>Board: glade-desktop.request@1 (delegation thread via board.as(profile), noSync)
    B->>C: Quiesce & dispose upstream MCP backend; passthrough to verified 3xx SSO URL
    W->>B: desktop_wait(requestId, waitMs) (bounded long-poll)
    B-->>UI: Serves broker-derived provenance + untrusted reason
    Note over C,UI: Human completes Touch ID passkey (incl. any OAuth popup) & clicks Resume
    UI->>B: Local IPC { requestMessageId, requestDigest, decision: "resumed", brokerNonce }
    B->>B: fsync local audit WAL (<1ms)
    par Single-writer lease & write-ahead audit
        B->>Board: held.renew() (live lease verification)
        B->>Board: glade-desktop.decision@1 (desktop/control, outbox-backed on partial blip)
    end
    B->>B: Check originating opener postcondition -> satisfied
    B->>C: Rotate clean Page (same cookies) + fresh outputDir & MCP backend
    B-->>W: { status: "satisfied" }

    W->>B: Click Download -> redirects to downloads.example.com
    W->>B: desktop_request(kind: "expand", addOrigins: ["https://downloads.example.com"])
    UI->>B: Local IPC (approved, brokerNonce) -> broker WAL + Board decision audit
    B->>C: Update broker origin allowlist IN PLACE (tab & form state preserved)
    W->>B: Download completes -> executeTurn() exits
    B->>C: Await BrowserContext.close() before checkpoint/verdict
    B->>Board: glade-desktop.grant-end@1 (endReason: "turn_ended")
```

#### Step 1: Ordinary in-scope navigation

The coordinator delegates the task to a worker on `mac:dev-laptop`. `worker.ts` claims the Board task under a fenced lease `{ epoch, token }` and starts renewing it via `held.renew()`. Because `targets.toml` opts into `[desktop]` with a standing `browser-origin` grant for `acme/billing-ops` covering `https://billing.example.com` under persona `profile = "billing"`, the supervisor's desktop broker launches branded Chrome over a private pipe using that persona's dedicated persistent `--userDataDir` behind the broker's CDP `Fetch` document-and-navigation origin fence.

The broker then wraps `@playwright/mcp`'s `createConnection()` behind its in-process filtering proxy, injects a thin attempt-scoped stdio MCP shim into the worker harness, and records `glade-desktop.grant@1` on `desktop/control` bound to `(assignmentId, attemptId, leaseEpoch)`. The worker navigates to `https://billing.example.com/invoices` and inspects the page snapshot cleanly without stealing focus from the user's active window.

#### Step 2: Out-of-scope redirect and blind live-tab handoff

The billing portal's session has expired and returns an HTTP `302` redirect to `https://login.example.com/sso`. Because Playwright's stock `context.route()` auto-continues HTTP redirects inside Chromium rather than re-invoking user route handlers—and a plain HTTPS `CONNECT` proxy cannot distinguish a main-frame navigation from a third-party CDN subresource without TLS MITM—the broker enforces `allowedOrigins` as a **document-and-navigation fence at Chrome's CDP `Fetch` layer** (`requestStage: 'Response'` on `3xx` redirects, plus pre-response main-frame verification), while blocking the permanent non-grantable denylist across **all** requests. That fence stops the out-of-scope `302` hop before Chrome contacts `login.example.com`, records the server-issued redirect provenance (`https://billing.example.com/invoices → https://login.example.com/sso`), and returns a structured scope refusal.

The worker calls `desktop_request(kind: 'handoff', postcondition: { type: 'url_matches', pattern: 'https://billing.example.com/invoices*' }, reason: 'Session expired; redirected to SSO.')` and then polls `desktop_wait` in bounded slices (for example 20–30 seconds per call) so multi-minute human waits never trigger host MCP tool-call timeouts. Notice what does *not* happen: the Board task is **not** released or parked in a new Board task state. It stays `claimed` while `worker.ts` continues renewing its lease normally, preserving RFC 0003's `replay: 'never'` guarantee.

On entering `handoff`, the broker fences admission immediately (rejecting any concurrent or queued browser tool calls without auto-replaying uncertain in-flight actions), **disposes the in-process `@playwright/mcp` `BrowserBackend`** (which tears down upstream's console/network/download listeners without closing the underlying Playwright `BrowserContext`), invalidates all prior generation-bound element refs, and binds the handoff explicitly to the **originating page** and its popup set. It then switches the origin fence into human-passthrough mode while keeping Chrome open for the user. Because the blocked target came from a **server-issued `3xx` redirect originating from an already-allowed origin** (or an explicitly configured `handoff_origins` entry), the broker may auto-navigate the live tab to `https://login.example.com/sso` while rendering the full `source → target` redirect provenance; by contrast, a direct agent-initiated `browser_navigate` to an out-of-scope URL never auto-navigates Chrome during handoff.

Workbench's local handoff inbox, `glade-board`'s built-in projected web inspector, or `glade-board handoff list` (optionally accompanied by an OS notification banner) shows **broker-derived facts** first: the project, persona profile, attempt ID, originating page URL, redirect provenance (`https://billing.example.com/invoices → https://login.example.com/sso`), and requested postcondition (`https://billing.example.com/invoices*`). The worker's `reason` string is visually separated and labeled as untrusted agent text. The human brings Chrome forward, completes the passkey prompt with Touch ID (including any `target="_blank"` OAuth popup that opens and closes back into the opener tab), sees the originating tab land on `/invoices`, and clicks **Resume** locally (or runs `glade-board handoff resume <requestId>`).

The local UI sends `{ requestMessageId, requestDigest, decision: 'resumed', brokerNonce }` **only** to the local broker over mode-`0600` IPC. Acting as the single writer to `desktop/control`, the broker fsyncs the decision into its local audit WAL (`<1ms`), runs `held.renew()` (verifying the live lease) in parallel with posting `glade-desktop.decision@1` (`decision: 'resumed'`) to `desktop/control` (falling back to durable outbox flush if only the decision post transiently blips while `held.renew()` succeeded), verifies that the originating page's canonical origin is neither denylisted nor outside `allowedOrigins`, evaluates the `url_matches` postcondition against that originating page without returning page contents or intermediate SSO URLs, rotates to a **clean Playwright `Page`** on the verified landing URL inside the preserved authenticated `BrowserContext` (avoiding Playwright's retained per-`Page` console buffer), spins up a **fresh `@playwright/mcp` `createConnection()` observation session** with a fresh per-epoch `outputDir`, lifts the freeze, and returns `{ status: 'satisfied' }` to `desktop_wait`.

#### Step 3: In-place scope expansion without losing state

When the worker clicks the PDF link for the latest invoice, the portal redirects the download request to `https://downloads.example.com/files/inv-42.pdf`, which is outside `billing.example.com`. The worker requests an expansion with `desktop_request(kind: 'expand', addOrigins: ['https://downloads.example.com'])` and polls `desktop_wait`.

The human approves locally. Because the broker owns both the `BrowserContext` and its live CDP `Fetch` origin allowlist, it appends `https://downloads.example.com` to the active grant's allowlist **in place**. Chrome stays open, the signed-in tab remains intact, and no open form state or element context is lost to a browser restart.

#### Step 4: Prompt injection hitting the non-grantable denylist

Suppose a malicious vendor note inside the billing portal embeds prompt-injection text instructing the agent to inspect `http://workbench.localhost` or open `chrome://settings` (or navigate to a password manager extension origin). Even if the model complies and calls `desktop_request(kind: 'expand', ...)` or tries to navigate there directly, the broker checks the permanent non-grantable denylist before ever creating a human prompt. The request auto-denies silently, returns `{ status: 'declined' }` to the worker, and never surfaces an approval card to the user.

#### Step 5: Immediate revocation on turn exit, lease loss, or cancellation

Once the invoice finishes downloading, `executeTurn()` completes. Immediately on turn exit—*before* any worktree checkpoint upload, `postVerdictAndHold()`, or `recoverClaim()` runs—the worker synchronously fences further browser admission and explicitly `await`s `brokerSession.revoke('turn_ended')`, which closes the `BrowserContext`, shuts down the attempt's MCP bridge, and posts `glade-desktop.grant-end@1` (`endReason: 'turn_ended'`) to `desktop/control`. If instead `worker.ts`'s lease renewal fails (`claim_lost`), a hung renewal hits the broker's monotonic `expiresAt` watchdog, or an operator cancels the task externally, admission fences synchronously and awaited teardown closes Chrome and records `lease_lost` or `task_canceled`.

By contrast, if the human clicks Revoke in the local UI or runs `glade-board handoff revoke`, the broker tears down the `BrowserContext`, records `endReason: 'human_revoked'`, and **latches revocation for the remainder of that attempt** (auto-declining any further `desktop_request` calls) without aborting `controller.signal`. Any subsequent browser call receives a structured `grant_revoked` error, letting a recoverable worker turn report the denial cleanly rather than forcing an `uncertain` / `needs_reconciliation` hold.

## Reference-Level Explanation

### Process topology and trust boundaries

Runtime execution separates three local processes so worker harnesses never hold owner credentials, raw browser profile paths, or mutable decision state:

1. **Delegated harness and thin stdio MCP shim:** For each claimed attempt on a desktop-enabled machine, `executor.ts` / `glade-worker` injects a thin stdio MCP shim into the harness (`codex`, `claude`, `google`, or `ahp`). That shim holds only an opaque per-attempt bearer token (`GLADE_DESKTOP_ATTEMPT_TOKEN`) and forwards MCP JSON-RPC calls over a local mode-`0600` Unix domain socket (or Windows named pipe).
2. **Supervisor-hosted desktop broker (`glade-board up` / `supervisor.ts`):** The supervisor hosts the long-lived broker that owns the Board client (`raw` for `desktop/control` as the sole writer and each active worker's `board.as(profile)` handle), launches and supervises the dedicated Playwright `BrowserContext` (per named persona or per-project fallback) and CDP `Fetch` origin fence, embeds `@playwright/mcp` (`createConnection()`) behind the in-process filtering proxy, tracks active per-attempt pending requests in memory, and maintains a local fsynced audit WAL / outbox for `desktop/control` frames.
3. **Local confirmation surface:** Workbench, `glade-board`'s built-in projected web inspector (restricted strictly to non-forwarded loopback `127.0.0.1` / `localhost` requests), or `glade-board handoff` CLI talks **only** to the broker's separate mode-`0600` local confirmation socket (never writing `glade-desktop.decision@1` directly to `@vercel/board`).

### Three-layer placement and package boundaries

Responsibilities follow `glade-board`'s established three-layer architecture (`docs/canon/board-mediation.md`):

| Layer | Package / Binary | Desktop Grant & Handoff Responsibilities |
| --- | --- | --- |
| **Pure protocol** | `@gladeai/glade-board-protocol` (`./desktop` subpath, re-exported at `@gladeai/glade-board/protocol`) | Browser-safe, zero-Node.js discriminated grant schemas (`DesktopGrantScope`), `defineProtocol` frames under the separate `glade-desktop` protocol (`glade-desktop.request@1`, `glade-desktop.decision@1`, `glade-desktop.grant@1`, `glade-desktop.grant-end@1`), pure validators for surface no-mix, RFC 8785 (JCS) canonical request digesting, non-grantable denylist checks, rate-limit accounting, and TTL expiry. |
| **Board coordinator & local broker** | `@gladeai/glade-board` (`./desktop` subpath, `worker.ts`, `supervisor.ts`, `cli.ts`) | Single-writer `desktop/control` broker (`records.ts`, `requirePerson: true`, local audit WAL + outbox), local browser broker owning named-persona Playwright `BrowserContext` + CDP `Fetch` document/navigation fence + `@playwright/mcp` `createConnection()`, per-attempt stdio MCP bridge (`desktop_request`, `desktop_wait`, `desktop_cancel`), lease/turn-exit/cancel revocation hooks in `worker.ts`, and `glade-board handoff` CLI fallback. |
| **Native machine engine** | `glade-worker` (`crates/glade-worker/src/config.rs`, `targets.rs`, `doctor.rs`) | Sole authoritative parser for `[desktop]` standing policy in `targets.toml` (`glade-worker config load --json`), verified backend enforcement-feature probing in `glade-worker doctor`, fail-closed `constraint_mismatch` admission, and per-attempt harness MCP config injection. |

`targets.toml` parsing for `[desktop]` MUST live exclusively in `crates/glade-worker/src/config.rs` (with `crates/glade-worker/src/targets.rs`'s `#[serde(deny_unknown_fields)]` `Config` struct updated to permit `[desktop]`), preserving the invariant that TypeScript never duplicates `targets.toml` parsing.

### Discriminated grant model and surface no-mix invariant

`@gladeai/glade-board-protocol/desktop` defines the grant scope as a discriminated union keyed on `surface`:

```ts
export type BrowserProfileTier = 'dedicated' // elevated normal-browser attach deferred out of v1

export interface BrowserOriginGrantScope {
  readonly surface: 'browser-origin'
  readonly profileTier: BrowserProfileTier
  readonly allowedOrigins: readonly string[] // canonical scheme://host[:port]
  readonly downloadPolicy?: 'isolated-dir' | 'disabled' | undefined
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
2. **Single live grant per attempt:** An `(assignmentId, attemptId)` may hold at most one active grant at a time. Switching surfaces (in Phase 2, between `browser-origin` and `desktop`) requires terminating the active grant and emitting `glade-desktop.grant-end@1` (`endReason: 'surface_switch'`) before issuing the replacement grant.

When an attempt starts without a standing grant in `targets.toml`, `desktop_request(kind: 'expand', addOrigins: [...])` may bootstrap an initial `dedicated` `browser-origin` grant from an empty scope under the exact same local confirmation gate (launching the project's dedicated `BrowserContext` and emitting `glade-desktop.grant@1` once approved), unless the human has already revoked desktop authority for that attempt (see revocation latching below).

### Protocol frames, channel isolation, and backward compatibility

Desktop coordination introduces four `noSync: true` frames defined via [RFC 0004](0004-board-protocols.md)'s `defineProtocol` under a **separate protocol name `glade-desktop`** (`name: 'glade-desktop'`, `version: 1`, matching `/^[a-z][a-z0-9-]*$/`). Decision and audit frames live on a dedicated owner-only **`desktop/control`** channel (`DESKTOP_CONTROL_CHANNEL = 'desktop/control'`), completely separate from both `delegation/` and RFC 0006's `sessions/rpc`.

Isolating `desktop/control` from `sessions/rpc` preserves independent default-off opt-in switches (`[sessions].share` versus `[desktop].mode`): enabling remote transcript inspection on a laptop never implicitly enables browser or desktop grants, and delegated workers holding `delegation/` permissions cannot read or forge `desktop/control` frames.

| Schema | Channel | Posted By | `noSync` | Idempotency Key | Authoritative Meaning |
| --- | --- | --- | --- | --- | --- |
| `glade-desktop.request@1` | Delegation thread (`delegation/*`) | Broker via worker's claimed `board.as(profile)` handle | `true` | `<threadId>:<assignmentId>:<attemptId>:desktop:<requestId>` | Lease-fenced request for `handoff`, `expand`, or Phase 2 `foreground`. |
| `glade-desktop.decision@1` | `desktop/control` | Local broker (owner credential, from verified local IPC) | `true` | `<requestMessageId>:decision:<brokerNonce>` | Single-use, digest-bound approval, denial, or handoff resume (`approved` \| `denied` \| `resumed`); for approved `expand`, serves as the durable wire audit record of the expanded origins. |
| `glade-desktop.grant@1` | `desktop/control` | Local broker (owner credential) | `true` | `<grantId>:start` | Single-shot grant-start audit record capturing initial scope, `leaseEpoch`, and verified backend identity/features. |
| `glade-desktop.grant-end@1` | `desktop/control` | Local broker (owner credential) | `true` | `<grantId>:end` | Terminal audit record with `endReason`, action counters, and redacted digests (no screenshots or typed text). |

When the worker invokes `desktop_request` over the stdio MCP shim, the **broker** constructs and posts `glade-desktop.request@1` using the worker's claimed `board.as(profile)` handle, stamping `threadId`, `assignmentId`, `attemptId`, `leaseEpoch`, `requestedAt`, and `expiresAt` authoritatively itself so the model cannot spoof lease epochs or extend TTLs. `glade-desktop.grant@1` remains single-shot per grant at `<grantId>:start`; an approved `glade-desktop.decision@1` bound by `requestDigest` to an `expand` request is the durable wire audit record of the added origins rather than emitting a separate grant-update frame.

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
  /** SHA-256 hex of RFC 8785 (JCS) canonical JSON of GladeDesktopRequestV1. */
  readonly requestDigest: string
  readonly threadId: string
  readonly assignmentId: string
  readonly attemptId: string
  readonly leaseEpoch: number
  readonly decision: 'approved' | 'denied' | 'resumed'
  readonly confirmationSurface:
    | 'workbench-local'
    | 'inspector-local'
    | 'cli-local'
  readonly decidedAt: string // informational only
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
  | 'turn_ended'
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

#### Backward compatibility with `gladeDelegationProtocol` and `selectCurrentRound`

In `packages/protocol/src/protocol.ts`, `reduceProtocolThread()` filters blocks strictly by `${protocol.name}.` (`glade.` for `gladeDelegationProtocol`). Placing desktop frames in the separate **`glade-desktop`** protocol namespace (`glade-desktop.request@1`) means older coordinators and workers reading delegation threads with `gladeDelegationProtocol` ignore `glade-desktop.*` blocks completely—never emitting `unknown_frame`, never marking `round.malformed = true` in `selectCurrentRound()`, and never breaking `decideCancellation()`. There is therefore **no coordinator-first upgrade cliff** before enabling `[desktop].mode = "browser"` on workers. Desktop-aware tools read `glade-desktop.request@1` on delegation threads and `glade-desktop.{decision,grant,grant-end}@1` on `desktop/control` through `gladeDesktopProtocol`.

#### Single-writer local confirmation, local audit WAL, and Board write-ahead

Because Workbench, `glade-board`'s projected web inspector, the broker, and `glade-board mcp` all authenticate to `@vercel/board` as the owner (`profile === null`), `isOwnerRecord()` alone cannot distinguish a human clicking Resume locally from a remote coordinator or MCP tool holding the owner credential. Under v1's `confirmation = "local-only"` mode, **local IPC proof over the broker's mode-`0600` local confirmation socket is the authoritative local gate, and the broker is the single writer to `desktop/control`**:

1. **Per-request broker nonce and full decision binding:** When a request enters the local confirmation inbox, the broker mints an unguessable per-request `brokerNonce` held strictly in broker memory and served only over the local confirmation socket. The local UI or CLI talks **only** to the broker over local IPC, sending `{ requestMessageId, requestDigest, decision, brokerNonce }` (where `requestDigest` is the SHA-256 hex digest of the RFC 8785 JCS canonical encoding of `GladeDesktopRequestV1`). The broker verifies `(threadId, assignmentId, attemptId, leaseEpoch)` matches the currently active attempt and that `decision` is valid for `request.kind` (`resumed` or `denied` for `handoff`; `approved` or `denied` for `expand`).
2. **Loopback-only inspector restriction:** When `confirmationSurface === 'inspector-local'`, the projected web inspector (`packages/glade-board/src/inspect.ts`) MUST accept confirmation requests strictly on non-forwarded loopback (`127.0.0.1` / `localhost`, rejecting forwarded `Host` headers and `--host` non-loopback bindings).
3. **Local audit WAL + parallel `held.renew()` and Board write-ahead:** Once local IPC validates, the broker (a) fsyncs the decision into its local mode-`0600` audit WAL (`<1ms`), and (b) runs `Promise.all([held.renew(), post(glade-desktop.decision@1)])` against `@vercel/board` using the secret-nonce idempotency key `<requestMessageId>:decision:<brokerNonce>`. Because Resume already requires a live `held.renew()` check, running the decision post in parallel gives **strict remote write-ahead audit at zero extra latency** on every healthy click, with zero two-writer crash gaps, zero `duplicate_id` retry traps, and zero remote key-squatting. If `held.renew()` fails, the turn loses its lease and fails closed cleanly; if `held.renew()` succeeds while only the Board decision post hits a transient 5xx/timeout, the broker proceeds from its fsynced local WAL and flushes the decision outbox in the background (and before `grant-end` / on broker restart). Any `glade-desktop.decision@1` frame read from `desktop/control` (for audit or future remote approval) uses `packages/glade-board/src/records.ts` with `requirePerson: true`, `rootOnly: true`, and `allowEdited: false` (`resolveRecordOwner` + `isOwnerRecord`), comparing server timestamps rather than trusting client-supplied `decidedAt`.
4. **In-memory single-use, first-decision-wins:** In `glade-board`, a supervisor crash and restart never resumes an in-flight attempt (`runWorkerTask()` rehydrates already-`started` claims as `skipped_uncertain` under RFC 0003's `replay: 'never'`). Tracking pending requests and first-decision-wins settlement in broker memory (bound to the live attempt and `brokerNonce`) avoids a redundant consumed-decision file while the local WAL/outbox guarantees durable delivery of `glade-desktop.decision@1` and `glade-desktop.grant-end@1` audit frames.
5. **Narrowing honesty:** Rejecting bare remote Board frames without local IPC proof blocks both remote Board credential holders and `glade-board mcp` self-approval. Consistent with v1's labeled-narrowing boundary, preventing a local same-user shell-capable process from invoking `glade-board handoff` directly or touching a mode-`0600` same-user socket requires interactive TTY / `LAContext` checks or the future sandboxed worker tier.

### Broker-owned Playwright `BrowserContext` and upstream `@playwright/mcp` (`0.0.88`)

For v1 `browser-origin` grants, the local broker in `@gladeai/glade-board` embeds upstream `@playwright/mcp` (`0.0.88`, Apache-2.0) directly in-process rather than spawning an unmanaged external MCP server or forking Playwright's snapshot/ref implementation.

#### Named-persona context launch, background driving, and document/navigation origin fence

For `profileTier: 'dedicated'`, the broker launches branded Chrome (`channel: 'chrome'`, stripping `--use-mock-keychain` and `--password-store=basic`—verified to report `PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable() === true`—and stripping `--disable-extensions` when a persona uses a browser password-manager extension such as 1Password) through Playwright's `launchPersistentContext(profileDir, options)` over a private pipe transport (no `--remote-debugging-port` loopback listener).

- **Named browser personas with per-project fallback and kernel-released locking:** `profileDir` resolves under `profile_root` to an explicitly configured **named browser persona** (`profile = "work-dev"`, `"billing"`, `"personal"`, or an optional `[[desktop.profile_rules]]` rule for sibling repos)—letting operators align browser profiles with 1Password vault/collection boundaries and layered cookie jars without repeating Chrome/1Password setup per repository. When no `profile` is configured for a project, the broker falls back automatically to an isolated per-project directory. The broker acquires an exclusive kernel-released per-profile lock before launch (for example a `node:sqlite` `BEGIN EXCLUSIVE` lock so forced crashes release automatically without stale-PID races), rejects concurrent attempts targeting an already-locked profile cleanly, and sweeps orphan Chromium child processes on startup/shutdown. The worker process never receives `profileDir` in its environment or prompt.
- **Background-first driving (zero focus steal on startup and routine turns):** Routine navigation and click turns drive the dedicated Chrome window without stealing window focus (`0/30` focus activations observed empirically on macOS). Default headed launch and `--start-minimized` still activate Chrome once on initial process startup; launching with `--no-startup-window` (with audited explicit profile/pipe flags) and creating the initial window via CDP `Target.createTarget({ url: 'about:blank', newWindow: true, background: true })` eliminates even that one-time startup activation (`0` activations across launch and routine turns) so Chrome only comes forward when the human actively engages a local-security handoff.
- **Document & navigation origin fence via browser-level CDP `Target.setAutoAttach` + `Fetch.enable` + `context.routeWebSocket()`:** Source verification and empirical HTTPS testing confirmed that Playwright's `context.route()` auto-continues HTTP `302`/`307` redirects, per-page CDP attachment (`context.on('page')`) races newly spawned popups and leaks popup first-hop/redirect bytes, and a plain non-MITM HTTPS `CONNECT` forward proxy sees only `host:port` and cannot distinguish a main-frame navigation from a benign third-party CDN asset. Accordingly, v1 enforces `allowedOrigins` inside Chrome's TLS boundary by attaching a **browser-level CDP session** with recursive `Target.setAutoAttach({ autoAttach: true, waitForDebuggerOnStart: true, flatten: true })` so every target (main tabs, `window.open` popups, and committed out-of-process iframes) pauses before its first network request, enables `Fetch.enable` (`Document` at both `Request` and `Response` stages, plus all-resource `Request` patterns for every denylisted origin), and then calls `Runtime.runIfWaitingForDebugger`—paired with `context.routeWebSocket()` to close disallowed `wss://` upgrades:
  1. **Documents, `3xx` redirects, popups, interactive frames, and `wss://` WebSockets** enforce `allowedOrigins` with **zero decrypted HTTP bytes, zero completed TLS handshakes, and zero HTTP requests** across main-frame `302`/`307`, direct popups, `popup → 302`, cross-origin `<iframe> → 302`, and `wss://` probes over real HTTPS, while passive third-party CDN assets (`script`, `stylesheet`, `image`, `font`, `media`) load out of the box without constant `expand` nags.
  2. **The non-grantable denylist blocks every request** across all resource types (`workbench.localhost`, password-manager extensions, broker loopback, and non-HTTP(S) schemes such as `chrome://`, `file://`, `about:`, `chrome-extension://`, and `data:` tool navigation arguments).
  3. **Pre-response main-frame origin verification** runs before returning any observation or tool result to the agent, and **service workers are blocked** at dedicated launch to prevent cached cross-origin escapes.
  4. **Main-frame redirect provenance:** Only blocked main-frame navigations are recorded as handoff candidates, correlated by CDP `networkId` / `redirectedRequestId` over TLS with zero MITM proxy and tagged explicitly as `server-3xx-from-allowed` versus `agent-direct-navigation`.
  5. **Honest wire-level boundary and revisable tightening dial:** On direct non-redirect navigations to a denied host, Chrome can initiate a speculative TCP/TLS ClientHello before `Fetch.failRequest` aborts the connection (`0` completed TLS handshakes, `0` HTTP bytes, `0` cookies or paths transmitted). If a future deployment requires a literal zero-TCP-packet / zero-SNI invariant against hostile internal networks, that belongs at a pre-connect OS or proxy layer paired with a sandboxed worker tier. Likewise, keeping v1 at a document-and-navigation fence prioritizes compatibility across modern web apps; if dogfooding justifies stricter filtering, the same CDP `Fetch` hook can add an optional "Document + Credential/Write Fence" blocking cross-site mutating `fetch`/`XHR` (`POST`/`PUT`/`DELETE`) outside `eTLD+1` or an allowlist.

Do **not** layer upstream `@playwright/mcp`'s `network.allowedOrigins` option over broker hooks: upstream registers its route handler later and calls `continue()`, which bypasses earlier handlers. Because public Playwright `CDPSession.send()` currently lacks a flattened `sessionId` parameter, Stage 2 will evaluate non-flattened `Target.sendMessageToTarget` against a tiny version-pinned Playwright session bridge verified by `glade-worker doctor` and CI tests.

#### Upstream embedding, positive argument filtering, and backend disposal

The broker passes its owned `BrowserContext` into `@playwright/mcp` via `createConnection(config, contextGetter)` (with `browser.isolated` left `false`, because `SimpleBrowser` throws on `newContext()`) and connects to the returned MCP `Server` over `@modelcontextprotocol/sdk`'s `InMemoryTransport.createLinkedPair()` (declared as a direct dependency of `@gladeai/glade-board`):

```ts
const upstreamServer = await createConnection(
  {
    // Upstream capabilities are additive (core* tools are always registered);
    // keep optional categories and WebMCP disabled, and enforce the exact
    // tool + argument allowlist inside the broker's in-process MCP proxy.
    capabilities: ['core'],
    webmcp: false,
  },
  async () => activeBrokerContext,
)
```

Crucially, `BrowserBackend.dispose()` in `@playwright/mcp` disposes listeners and backend state **without closing the broker-owned `BrowserContext`** (allowing the core in-process transport, positive schema filter, suspension barrier, and ref-generation wrapper to stay under ~75 lines of code, verified empirically in the pre-acceptance spike). Two lifecycle invariants follow directly from that design: first, closing the MCP transport invokes `BrowserBackend.dispose()` asynchronously from `onclose` without awaiting it, so the broker MUST explicitly wait for upstream `page`/`download` listeners to drain before switching Chrome into human-passthrough mode; second, the broker MUST explicitly call `await activeBrokerContext.close()` on revocation or turn exit (closing the MCP transport alone does not close Chrome).

The broker's **in-process MCP filtering proxy** (sitting between the linked in-memory transport and the attempt's Unix socket) is the authoritative enforcement gate on every `tools/list` and `tools/call` invocation:

1. **Strict tool and positive argument allowlist:** The proxy explicitly permits only minimal upstream navigation, input, tab, accessibility-snapshot, and screenshot tools (`browser_navigate`, `browser_snapshot`, `browser_take_screenshot`, click/type/fill/press_key/wait/tabs). Dangerous or history-leaking tools—including `browser_evaluate`, `browser_run_code_unsafe`, `browser_file_upload`, `browser_console_messages`, `browser_network_requests`, DevTools tools, and raw storage/cookie-dump tools—are stripped from `tools/list` and rejected on `tools/call`. Because tool-name filtering alone is insufficient, the proxy validates **positive argument schemas** on every allowed call: rejecting `browser_tabs(action: 'new', isolatedContext: true)` (which creates an unfenced context outside broker controls), rejecting arbitrary filesystem `filename` arguments on snapshot/screenshot calls, rejecting raw non-ref CSS/XPath selectors where refs are required, and stripping caller `_meta`.
2. **Broker-issued generation-bound refs and sanitized responses:** Because upstream `Tab` / `Response` can surface cross-tab URLs/titles, closed-tab URLs, console links, and snapshot diffs, the proxy binds returned element refs to an incrementing broker generation counter (invalidated across every handoff) and strips out-of-scope or cross-tab metadata before returning tool outputs.
3. **Grant-state and handoff freeze gate:** When no grant is active yet, upstream browser calls return a structured `no_active_grant` error (prompting the agent to call `desktop_request`). While a `handoff` is active (or after revocation), the proxy rejects **every** upstream tool call—covering both actuation and observation—returning `handoff_suspended` or `grant_revoked`.
4. **Uniform cross-harness control surface:** The same proxy exposes `desktop_request`, `desktop_wait`, and `desktop_cancel` alongside the allowlisted browser tools so every harness sees one coherent stdio MCP server.
5. **In-place expansion:** When an `expand` request is approved locally, the broker mutates its live `allowedOrigins` set enforced by the CDP `Fetch` fence and main-frame verifier without killing Chrome, preserving open tabs, cookies, and in-progress form fields. The approved `glade-desktop.decision@1` bound to that `expand` request serves as the durable wire audit record of the added origins.

### Non-grantable denylist, rate limits, and clock invariants

The following targets form a permanent **non-grantable denylist** compiled into `@gladeai/glade-board-protocol/desktop`. Neither `targets.toml` standing rules nor mid-task `expand` requests can override it:

- Workbench's own local origin(s) (such as `workbench.localhost` and any configured local inspector origin) and every broker loopback or IPC control endpoint.
- Password managers and credential vaults (1Password, Bitwarden, KeePassXC, Apple Passwords, Keychain Access, and their browser extension origins).
- Browser-internal and local-file schemes: `chrome://`, `chrome-untrusted://`, `edge://`, `about:`, `chrome-extension://`, `moz-extension://`, `devtools://`, `view-source:`, and `file://`.
- Reserved for Phase 2 native desktop grants: macOS System Settings, `SecurityAgent` / `coreautha` / `LocalAuthentication` dialogs, the broker's own consent UI, and the harness's terminal or IDE windows.

Any worker request naming a denylisted origin, scheme, or application auto-denies silently: the broker returns `{ status: 'declined' }` (and logs the denial locally) without raising an OS notification or Workbench prompt.

To resist prompt-fatigue attacks where a stuck or prompt-injected agent spams the user with repeated popups, the broker enforces strict per-attempt request budgets:

- At most **1 pending request** at a time per `(assignmentId, attemptId)` (a second concurrent `desktop_request` fails immediately until the first settles or is canceled via `desktop_cancel`).
- At most **8 total requests** across the lifetime of an `(assignmentId, attemptId)`; the 9th request auto-denies silently for the remainder of the attempt.

`desktop_wait` uses a **bounded long-poll** (`{ requestId, waitMs?: number }`, capped at e.g. 25 seconds per call) rather than blocking a single MCP tool invocation for 5 minutes, preventing harness MCP tool timeouts across Codex, Claude Code, Antigravity, and VS Code AHP. Each poll returns `{ status: 'pending', retryAfterMs }` while waiting, or a terminal status: `'satisfied' | 'unsatisfied' | 'timeout' | 'declined' | 'revoked' | 'lease_lost'`.

`desktop_cancel` accepts two explicit targets:

- `{ requestId }`: Cancels a pending `desktop_request`, removes it from the local confirmation inbox, and settles `desktop_wait` as `{ status: 'declined' }`. Canceling a pending `handoff` request never lifts the handoff freeze while the originating page remains on an out-of-scope or denylisted origin.
- `{ grantId }` (or `{ scope: 'grant' }`): Terminates the attempt's active grant immediately, closes the browser surface, and posts `glade-desktop.grant-end@1` with `endReason: 'agent_canceled'`.

Three independent clocks govern timeouts:

- **Request TTL:** **5 minutes** enforced on the broker's **monotonic clock** (`expiresAt` on `glade-desktop.request@1` is recorded for UI countdowns and auditability). Expired requests settle as `timeout` and cannot be approved late.
- **Decision freshness:** **2 minutes** evaluated via server-to-server timestamp comparison (or broker monotonic elapsed time against request creation), never trusting client-supplied `decidedAt` and never breaking under local-vs-server clock skew.
- **Grant TTL:** Enforced on the broker's **monotonic clock** (`process.hrtime.bigint()` / `performance.now()`), bounding total grant lifetime (default 15 minutes per grant unless configured shorter in `targets.toml`) so system wall-clock jumps cannot extend authority.

### Handoff state machine, fencing, and postconditions

`handoff` follows a strict six-step state machine:

1. **Quiescence barrier and admission fence:** When `desktop_request(kind: 'handoff', ...)` is accepted, the broker immediately fences admission on the active grant. No new upstream MCP calls are dispatched. Any upstream call already in flight is marked aborted/uncertain, its response is suppressed from the agent, and it is **never auto-replayed** after resume.
2. **Backend disposal drain, page identity, provenance-gated navigation, and blind suspension:** Because upstream `@playwright/mcp` `Tab` listeners keep recording console messages, network events, and downloads if left attached—and transport `close()` triggers disposal asynchronously from `onclose`—the broker **closes the in-process `@playwright/mcp` `BrowserBackend` and awaits listener drain** (keeping the underlying Playwright `BrowserContext` open) and increments its broker ref generation counter so stale refs cannot be reused after resume. Both actuation and observation proxy tools reject with `handoff_suspended`. The broker binds the handoff explicitly to the **originating page** and tracks any child popups (`target="_blank"` / `window.open`, such as an OAuth popup to `accounts.google.com`) opened during human passthrough. The broker switches its origin fence into human-passthrough mode while keeping Chrome open for the user. Auto-navigation to an out-of-scope URL during handoff is **provenance-gated**: permitted only when the blocked target came from a **server-issued `3xx` redirect originating from an already-allowed origin** (surfaced with full `source → target` provenance) or an explicitly configured `handoff_origins` origin in `targets.toml`. A direct agent-initiated navigation to an out-of-scope URL never auto-navigates Chrome during handoff; Chrome stays on the safe in-scope page while the human decides whether to navigate.
3. **Trusted local presentation:** Workbench's local handoff inbox, `glade-board`'s projected web inspector, and `glade-board handoff list` render broker-derived facts (project, browser persona, colleague profile, attempt ID, originating page URL, verified `source → target` redirect provenance when applicable, requested postcondition) separately from untrusted agent-supplied inputs (`reason`), which carry explicit untrusted-agent-text labels.
4. **Local human resume, WAL + parallel lease/audit check:** The human completes the sensitive interaction (Touch ID, passkey, 1Password autofill, MFA, including any OAuth popup that closes back into the opener) in the browser window and explicitly triggers Resume locally. The broker never infers completion solely from URL heuristics or disappearing prompts. Upon receiving verified local IPC, the broker fsyncs its local audit WAL, runs `Promise.all([held.renew(), post(glade-desktop.decision@1)])` (verifying `leaseEpoch` live and writing the audit frame ahead of unfreezing, backed by the durable outbox on partial post blips), and verifies that the **originating page's** canonical origin is neither denylisted nor outside `allowedOrigins`.
5. **Broker-side postcondition evaluation on the originating page:** The broker evaluates the requested postcondition directly against the **originating page** (after any transient OAuth popups have closed, failing cleanly if the originating page was closed) without leaking intermediate state:
   - `url_matches`: matches the originating page's canonical URL against a restricted glob/prefix pattern whose origin lies inside the active grant's `allowedOrigins` (preventing postcondition probing of out-of-scope origins).
   - `origin_matches`: checks exact canonical origin equality against an origin inside `allowedOrigins`.
   - `ax_present` (Phase 2 native desktop only): checks an accessibility predicate inside an allowlisted `bundleId`.
6. **Clean-page rotation, fresh per-epoch `outputDir`, and minimal return value:** `desktop_wait` returns **only** `{ status: 'satisfied' | 'unsatisfied' | 'timeout' | 'declined' | 'revoked' | 'lease_lost' }` (or `'pending'` between poll slices), never exposing intermediate SSO URLs, page titles, cookies, console logs, downloads, or DOM text from the suspended window. Empirical testing of `@playwright/mcp` `0.0.88` showed that even when `browser_console_messages` and `browser_network_requests` are omitted from the tool allowlist, `Tab` initialization replays Playwright's retained per-`Page` console buffer into `outputDir` on the first `browser_snapshot` if attached directly to a surviving opener tab. Accordingly, the handoff freeze lifts **only** when the postcondition returns `'satisfied'` on an in-scope, non-denylisted origin—at which point the broker returns the CDP `Fetch` fence to strict enforcement, **rotates to a clean Playwright `Page`** on the verified landing URL (`context.newPage()` → navigate to verified GET landing URL → close old `Page`, preserving authenticated context cookies while clearing Playwright's per-`Page` buffers), and recreates a **fresh `@playwright/mcp` `createConnection()` observation session** using a **fresh per-epoch `outputDir`**. (If an operator explicitly opts out of page reload for an unsaved non-GET SPA state, the broker warns that Playwright's retained per-`Page` console buffer cannot be cleared in place.) If the user clicks Resume early (`'unsatisfied'`), or the handoff settles as `'timeout'` or `'declined'`, the grant remains frozen (never silently readmitting agent tool calls without a satisfied Resume).

Throughout the entire wait, the Board task stays `claimed` and `worker.ts` continues renewing its lease on its existing `renewIntervalMs` loop. No new Board task state is introduced, and RFC 0003's `replay: 'never'` invariant remains untouched.

### Lease-bound revocation and cancellation wiring

Every active grant binds to `(taskId, assignmentId, attemptId, proof.epoch)` inside `runWorkerTask()` (`packages/glade-board/src/worker.ts`). Admission fencing is **synchronous** (immediately rejecting any new browser MCP call), while actual browser closure (`BrowserContext.close()`) and `glade-desktop.grant-end@1` publication run through an idempotent, explicitly **`await`ed** `brokerSession.revoke(reason)` barrier across every exit path:

1. **Turn exit (`executeTurn()` completion and `finally` backstop):** Wrapping `executor.executeTurn()` directly—before exception recovery, worktree checkpoint upload, `postVerdictAndHold()`, or `recoverClaim()` runs—and guarded by `runWorkerTask()`'s `finally` backstop, the worker synchronously fences admission and `await`s `brokerSession.revoke('turn_ended' | 'worker_aborted')` (covering all three `TurnExecutionResult` kinds: `terminal`, `uncertain`, and `not_sent`). That ensures Chrome closes cleanly and `glade-desktop.grant-end@1` is recorded (or queued in the durable audit outbox if offline) before the worker exits or publishes a verdict.
2. **Lease loss and hung-renewal watchdog:** In `worker.ts`, `renewInFlight` skips renewal ticks while an earlier `held.renew()` call hangs, so waiting solely on `held.renew()` rejection can miss lease expiry. The broker therefore enforces its own **monotonic deadline derived from the last granted `expiresAt`**. If `held.renew()` throws (`claim_lost`) *or* the monotonic deadline elapses while a renewal hangs, admission fences synchronously, `controller.abort()` fires, and the worker `await`s `brokerSession.revoke('lease_lost')` before returning `lease_lost`.
3. **Cancellation:** In current `glade-board` (`packages/protocol/src/round.ts`), `decideCancellation()` refuses coordinator `glade.cancel@1` on an active `claimed` task (so coordinator cancellation leaves an active handoff running cleanly), while an external Board operator (`board.tasks.cancel`) invalidates the claim immediately (causing the next `held.renew()` to fail with `claim_lost`). Any `glade.cancel@1` already present before dispatch continues to be caught by `checkReplay()` before a grant is ever issued.

   To avoid waiting up to `renewIntervalMs` (up to 60 seconds) when a task is canceled externally, the broker also subscribes to `raw.events()` for the active task thread while a grant is live. Because Board `events()` is cursor-based long polling rather than guaranteed instant push, the broker reconciles task state after feed gaps and applies deterministic single-shot reason precedence (`task_canceled` vs. `lease_lost`) if event polling and renewal race.
4. **Human kill switch, revocation latching, and TTL expiry:** Clicking Revoke in Workbench or the projected web inspector, running `glade-board handoff revoke <grantId>`, or hitting the broker monotonic grant TTL immediately fences admission, closes the browser surface, and records `glade-desktop.grant-end@1` (`'human_revoked'` or `'ttl_expired'`), returning a structured `grant_revoked` error on any subsequent browser tool call without aborting `controller.signal` or crashing an otherwise recoverable worker turn. On `'human_revoked'`, the broker **latches revocation for the remainder of that `(assignmentId, attemptId)`**, auto-declining any subsequent `desktop_request` (including `expand` from empty scope) so the same turn cannot immediately re-prompt the user.

### Machine-local configuration, `glade-worker doctor`, and MCP injection

Desktop brokerage is disabled by default on every machine and opted into explicitly in machine-local `targets.toml`, parsed solely by `crates/glade-worker/src/config.rs`:

```toml
[desktop]
mode = "off" # "off" (default) | "browser" | Phase 2: "desktop"
confirmation = "local-only" # "local-only" (default); remote approval off in v1
default_grant_ttl_seconds = 900
profile_root = "desktop-profiles" # named persona & per-project fallback dirs; never synced
extra_denied_origins = ["https://admin.internal.example"]

# Optional layered defaults mapping repo patterns to named trust/vault personas
[[desktop.profile_rules]]
project = "acme/*"
profile = "work-dev"

[[desktop.standing_grants]]
id = "acme-billing"
project = "acme/billing-ops" # matches logical project pattern
profile = "billing"          # overrides default persona; omit for isolated per-project dir
surface = "browser-origin"
profile_tier = "dedicated"
allowed_origins = ["https://billing.example.com"]
handoff_origins = ["https://login.example.com"] # optional explicit SSO auto-nav allowlist
```

Raw filesystem paths under `profile_root` remain strictly machine-local and are never published to `delegation/workers` or `delegation/policies` (mirroring RFC 0006's wire-redaction rule). Phase 2 `foreground` grants (and any future elevated normal-browser attach tier) are rejected by the config validator if placed inside `[[desktop.standing_grants]]`; elevated tiers always require per-attempt human confirmation.

#### Feature-capability probing in `glade-worker doctor`

`glade-worker doctor` (`crates/glade-worker/src/doctor.rs`) probes **verified enforcement features**, not merely binary presence. For v1 browser brokers, `doctor` checks the installed `@playwright/mcp` version and Playwright runtime and attests a concrete feature vector:

- `playwright-mcp-embed`: `@playwright/mcp` exports programmatic `createConnection(config, contextGetter)` with `BrowserBackend.dispose()` preserving broker-owned contexts.
- `private-pipe-launch`: Playwright launches branded Chrome (`channel: 'chrome'`) over a private pipe without opening a loopback CDP port.
- `cdp-fetch-origin-fence`: Broker-owned browser-level CDP `Target.setAutoAttach` + `Fetch.enable` interceptor, `context.routeWebSocket()`, and main-frame verifier enforce document/navigation origin allowlists, pre-hop `3xx` redirect blocking across tabs/popups/OOPIFs, and all-request denylists dynamically.
- `tool-and-arg-allowlist`: Broker MCP proxy enforces positive tool and argument schemas, disabling `browser_evaluate`, `browser_run_code_unsafe`, `browser_file_upload`, `browser_console_messages`, `browser_network_requests`, `browser_tabs(new, isolatedContext)`, `webmcp`, `devtools`, and `storage` by default.
- `blind-handoff`: Broker awaits upstream MCP disposal drain during `handoff`, enforces generation-bound refs, rotates to a clean `Page` (preserving authenticated context cookies) with a fresh per-epoch `outputDir`, and recreates a clean observation session on verified Resume.

In Phase 2, native desktop adapters must additionally attest `deny-default-manifest`, `no-mix`, `immutable-mode`, and `security-prompt-guard` (for example, rejecting older `cua-driver` builds lacking `0.84.0`'s security-prompt guard). In v1, a failed `doctor` feature probe either disables desktop brokerage on that machine (so `delegation/workers` presence reports the desktop capability unready) or fails assignments whose machine-local project policy requires desktop brokerage with `constraint_mismatch` (`worker.ts`) rather than silently degrading. Once [ideas/capability-targeting-and-top-level-sessions.md](ideas/capability-targeting-and-top-level-sessions.md) adds capability constraints directly to `GladeAssignmentV1`, assignment-level desktop feature mismatches flow through the exact same `constraint_mismatch` verdict and `failed` task path.

#### Per-attempt harness MCP injection and CLI fallback

Whenever `[desktop].mode != "off"` and desktop brokerage is eligible for the project and machine, `executor.ts` / `glade-worker` injects the thin per-attempt stdio MCP shim into the target harness configuration (`codex`, `claude`, `google`, or `ahp`) at turn start, even if the project has no standing grant in `targets.toml`. The shim registers both the allowlisted browser tools and the three control tools (`desktop_request`, `desktop_wait`, `desktop_cancel`) statically from turn start so harnesses that do not dynamically reload on `tools/list_changed` work uniformly; until a standing grant or approved `expand` request activates, browser tools return a structured `no_active_grant` error. The injected shim carries only an opaque per-attempt session token (`GLADE_DESKTOP_ATTEMPT_TOKEN`) bound to `(assignmentId, attemptId, leaseEpoch)` over a local mode-`0600` Unix domain socket or named pipe; neither the owner's Board credential nor the Playwright `--userDataDir` path is exposed in the worker's environment.

For operators working in a terminal or without Workbench or `glade-board`'s projected web inspector open, `packages/glade-board/src/cli.ts` exposes a local CLI fallback backed by the same local confirmation socket (requiring an interactive TTY for confirmation subcommands, while recognizing that stronger isolation against a same-user shell process belongs to `LAContext` or a future sandboxed worker tier):

- `glade-board handoff list`: Lists active grants and pending requests with broker-derived origin/URL facts and untrusted agent reasons.
- `glade-board handoff approve <requestId>` / `deny <requestId>`: Approves or denies an `expand` request.
- `glade-board handoff resume <requestId>`: Resumes a paused `handoff` after local human authentication and triggers postcondition evaluation.
- `glade-board handoff revoke <grantId>`: Immediately tears down an active grant, latches revocation for the attempt, and posts `glade-desktop.grant-end@1` (`endReason: 'human_revoked'`).

## Drawbacks

The most important caveat is the security-boundary tradeoff on ordinary developer workstations. Because today's delegated harnesses (`codex exec`, `claude -p`, VS Code AHP) execute shell commands as the same OS user, a malicious or severely compromised shell turn could still bypass the browser broker by invoking OS binaries directly. Labeling v1 honestly as an explicit narrowing rather than a hard OS sandbox avoids false assurance, but teams adopting the feature still have to understand that real containment against shell escape waits on a future sandboxed or shell-less worker tier.

Using dedicated persistent `--userDataDir` profiles also introduces initial setup friction. The first time an operator uses a site inside a named browser persona (or per-project fallback profile), it starts with an empty cookie jar and requires signing in or selecting 1Password vaults once inside that persona. Named personas (`work-dev`, `billing`, `personal`) amortize that setup across sibling repos while keeping autofill vaults cleanly separated, and deferring overt normal-browser attachment (*"look at this tab I have open"*) out of v1 keeps the security boundary honest, but operators still maintain dedicated automation personas separate from everyday browsing.

Keeping v1 strictly browser-scoped (`browser-origin`) leaves native OS dialogs and non-web desktop apps uncovered until Phase 2. Workflows that trigger native macOS Save panels or require interacting with standalone desktop applications cannot use `desktop` grants in v1; web downloads have to land automatically in the broker's managed download directory instead.

Embedding `@playwright/mcp` (`0.0.88`) via its programmatic `createConnection()` export adds a Node Playwright and branded Chrome dependency on opted-in broker machines and couples the local broker to an upstream API whose package version is still pre-1.0. Pinning tested versions, keeping our wrapper thin over upstream, and verifying `playwright-mcp-embed` in `glade-worker doctor` contains the drift risk, but upstream upgrades will require fixture verification.

Finally, local-only confirmation in v1 means unattended away-from-keyboard delegations that hit a passkey prompt or out-of-scope redirect cannot be approved remotely from a phone or second laptop over `@vercel/board`. They wait up to the 5-minute request TTL and settle cleanly as `timeout` rather than silently weakening the human-presence boundary.

## Rationale and Alternatives

### Building no broker in `glade-board` (direct per-harness MCP configs)

The simplest competing design is keeping desktop and browser automation completely outside `glade-board`. Each operator configures dedicated persistent browser profiles directly inside Claude Code, Codex, Antigravity, and VS Code, wires `@playwright/mcp` or another MCP server per harness, and relies on cookie-jar separation plus whatever confirmation prompt each harness happens to offer.

That alternative has real appeal: zero new protocol frames, zero broker runtime in `@gladeai/glade-board`, and no dependency on Playwright inside the supervisor.

Two concrete forces in `glade-board` tip the decision against it. First, headless delegated workers (`codex exec`, `claude -p`, VS Code AHP) do not have an interactive local consent UI; per-harness configs force a bad binary choice between auto-approving everything (bypassing human gating) or deadlocking whenever a site asks for Touch ID or SSO login. Second, no external MCP server knows `glade-board`'s `(assignmentId, attemptId, leaseEpoch)`, turn-exit status, or task cancellation state. Only `glade-board` can guarantee that broker-mediated browser authority ends the instant a worker finishes its turn, loses its lease, or gets canceled.

### Wrapping `chrome-devtools-mcp` (`1.17.0`) instead of embedding `@playwright/mcp` (`0.0.88`)

A strong technical alternative for the v1 browser backend is supervising Google's `chrome-devtools-mcp` (`1.17.0`) directly, using its built-in hardening flags (`--allowedUrlPattern`, `--no-javascript-evaluation`, `--no-file-navigations`, `--pageIdRouting`, `--redactNetworkHeaders`) behind a thin broker MCP filter. That approach stays closer to raw Chrome DevTools Protocol and leverages first-party startup flags.

Closer inspection of `chrome-devtools-mcp` `1.17.0` reveals four practical liabilities that tip decisively toward a broker-owned Playwright `BrowserContext` feeding `@playwright/mcp`. Even with JavaScript evaluation, file navigation, and network inspection disabled, `chrome-devtools-mcp` `1.17.0` still leaves 34 debugging-oriented tools exposed, including `upload_file` (defaulting to the OS temp directory), `new_page`, DevTools panel controls, heap snapshots, performance tracing, and cross-tab enumeration. Its `--allowedUrlPattern` flag is also fixed at process launch, meaning a mid-task `expand` from `billing.example.com` to `downloads.example.com` requires killing and relaunching the server process, dropping active page handles and transient form state.

Those surface and lifecycle constraints compound with its runtime floor and handoff ergonomics. `--allowedUrlPattern` requires Chrome 149+, Puppeteer's own documentation explicitly disclaims complete network sandboxing at that layer, and suspending observation while keeping a live login tab open for a human requires owning the browser context directly rather than coordinating around a DevTools server attached to the same target. Embedding `@playwright/mcp` (`0.0.88`) via `createConnection(config, contextGetter)` avoids all four traps: the broker updates its CDP `Fetch` origin allowlist in place on `expand`, disposes and recreates the upstream MCP backend across handoffs without closing Chrome, and stays cleanly on upstream snapshots and refs without forking them.

### Shipping native desktop and browser together via `cua-driver` (`0.84.0`) in v1

A third serious alternative is adopting `cua-driver` (`0.84.0`) immediately as a single unified v1 backend covering both browser and native macOS desktop actuation. `cua-driver` brings impressive prior engineering: deny-by-default YAML/Rego capability manifests, a `session_manifest` parser that already enforces surface no-mix, typed browser tools, and a security-prompt guard in `0.84.0`.

Attempting to ship native desktop alongside browser in v1 introduces four operational blockers that would delay the highest-value workflows without improving browser safety. First, native macOS actuation requires host-wide TCC grants (Accessibility, Screen Recording, Input Monitoring) and Apple Developer ID signing/notarization to avoid brittle permission resets across updates. Second, synthetic foreground input on macOS is inherently host-wide once granted, widening the blast radius before the handoff protocol has even been dogfooded. Third, `cua-driver`'s external release distribution creates version-gating hazards (an older `0.34.1` build lacks `0.84.0`'s manifest and security-prompt guard features, requiring strict feature probing before trusting it). Fourth, `cua-driver`'s `existing-profile` browser path includes a programmatic `AXPress` handler for clicking Chrome's remote-debugging consent sheet, which conflicts directly with our invariant that browser permission prompts belong strictly to a physical human.

Starting browser-first in v1 ships zero-TCC local-security workflows immediately while preserving the exact discriminated grant union and feature-gated doctor model needed to bring `cua-driver >= 0.84.0` or `Peekaboo` (`4.9.2`, `PeekabooEmbeddedBridgeRuntime`) online cleanly in Phase 2.

## Prior Art

This proposal builds directly on the protocol and security foundations already established in `glade-board`: [RFC 0003](0003-board-mediation-and-delegation.md)'s lease-fenced worker loop and `replay: 'never'` execution accounting, [RFC 0004](0004-board-protocols.md)'s `defineProtocol` frame validation and protocol-prefix isolation, [RFC 0006](0006-session-providers-and-remoting.md)'s owner-only `sessions/` namespace isolation and `records.ts` `requirePerson: true` checks, and [RFC 0007](0007-read-to-settle-and-delegation-provenance.md)'s delegation provenance model.

In the browser automation ecosystem, `@playwright/mcp` (`0.0.88`) demonstrated programmatic `createConnection(config, contextGetter)` embedding where `BrowserBackend.dispose()` preserves externally owned contexts (while exposing why `extension: true` cannot simply be layered over `contextGetter` and why `context.route()` does not enforce HTTP redirect hops), and `chrome-devtools-mcp` (`1.17.0`) illustrated both the value of declarative URL allowlists and the operational limits of startup-immutable scoping over a debugging-first tool catalog.

In the native desktop space, `cua-driver` (`0.84.0`) established the surface no-mix invariant in `session_manifest` and showed why feature-gated version checks matter when security guards arrive in later releases, while its `existing-profile` consent clicker clarified what our protocol must forbid. `Peekaboo` (`4.9.2`) demonstrated background-only macOS accessibility automation and peer-authenticated native bridges (`PeekabooEmbeddedBridgeRuntime` with `LOCAL_PEERTOKEN` and code-signature allowlists) that inform Phase 2 native adapter design.

## Unresolved Questions

### Pre-acceptance spike outcomes and revisable v1 boundaries

The automated pre-acceptance spike against `@playwright/mcp@0.0.88` and branded Chrome (`159.0.8154.113`) on macOS validated the core broker architecture (~71-line in-process MCP wrapper, `PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable() === true`, `0` focus activations on startup and routine turns via `--no-startup-window` + CDP `Target.createTarget(..., { background: true })`, `0` HTTP request bytes and `0` completed TLS handshakes across all 15 denied HTTPS/WSS probes under browser-level `Target.setAutoAttach` + `Fetch.enable` + `context.routeWebSocket()`, and `0/2` handoff leaks once clean-page rotation and per-epoch `outputDir` are enforced), leaving two scoped verification items and two revisable v1 boundaries:

- **Interactive Touch ID / 1Password check:** Automated platform-authenticator detection passed (`true`), and stripping `--disable-extensions` enables browser extensions in named personas; interactive end-to-end Touch ID and 1Password autofill verification on a real operator Mac remains a manual Stage 1/2 sign-off step.
- **Stage 2 CDP & launch implementation details:** Evaluate non-flattened `Target.sendMessageToTarget` versus a version-pinned Playwright session bridge for recursive child-target `Fetch.enable`, and audit Playwright's omitted default flags before adopting `--no-startup-window` zero-focus startup in production.
- **Revisable origin-fence tightening dial:** v1 defaults to a document-and-navigation fence (with `wss://` gating and all-resource denylist blocking); if dogfooding reveals cross-site mutation or exfiltration issues, the same CDP `Fetch` hook can add an optional "Document + Credential/Write Fence" blocking cross-site mutating `fetch`/`XHR` outside `eTLD+1` or an allowlist.
- **Revisable provenance-gated handoff auto-navigation:** v1 auto-navigates Chrome during `handoff` only for verified server-issued `3xx` redirects from an already-allowed origin (labeled with `source → target` provenance) or explicit `handoff_origins`. If client-side JS redirects (`window.location`) prove awkward in real SSO/OAuth flows, we will revisit whether `handoff_origins` or explicit click-to-open UX handles them more cleanly without reopening phishing risk.

### Deferred: overt normal-browser attachment (`live_tab_attach` / *"look at this tab I have open"*)

Overt attachment to a tab already open in the user's normal browser is intentionally deferred out of v1 because upstream `@playwright/mcp`'s `extension: true` mode bypasses `contextGetter` and drops broker-owned `BrowserContext` origin fencing and handoff suspension. Before bringing this workflow into a future RFC revision, an independent spike must prove broker-owned lifecycle, post-attach origin enforcement, and clean debugger detachment without closing user tabs—and we should evaluate whether *"look at this tab I have open"* is better modeled as an explicit **human-initiated** tab share than an agent-requested escalation.

### Upgrading labeled narrowing to hard containment via a sandboxed worker tier

In v1, ordinary shell-capable harnesses running as the same OS user receive an explicitly labeled narrowing rather than a hard OS sandbox. Before promoting a follow-up containment tier, we need to determine the cleanest way to pair this broker with a sandboxed or shell-less harness profile (for example, containerizing or OS-sandboxing the worker process while passing only the broker's Unix domain socket across the boundary) so organizations that need hard containment against shell escape can require it via target constraints without changing any desktop protocol frames.

### Presence bar upgrades: `LAContext` biometrics and future remote approval

Local confirmation in Workbench, loopback `inspector-local`, or `glade-board handoff` is sufficient for v1 dedicated-profile `handoff` and `expand` flows, with remote `@vercel/board` approval disabled by default because top-level coordinator MCP servers share the owner's Board credential (`profile === null`). Before enabling elevated tiers broadly or ever permitting remote approval for low-risk background expansions, we need to settle two thresholds: whether Phase 2 `foreground` grants (or future normal-browser attach) should require an explicit macOS `LAContext` (Touch ID) biometric check rather than a button click, and what cryptographic or device-bound proof would distinguish a human clicking Approve on a remote phone or laptop from an agent running `glade-board mcp`.

### Phase 2 native desktop broker ownership, signing, and mandatory feature floor

Phase 2 native desktop grants (`surface: 'desktop'`) require a signed native macOS process that holds TCC permissions cleanly across updates and renders trusted native alerts without triggering repeated OS permission prompts. We need to decide whether that signed binary ships as an optional `glade-board` companion app or inside an operator desktop shell such as Workbench, and what mandatory feature floor Phase 2 enforces when choosing between `cua-driver >= 0.84.0` bounded manifests and `Peekaboo`'s `PeekabooEmbeddedBridgeRuntime` (or supporting both behind the same `glade-worker doctor` capability gate).

### Download directory isolation, opt-in `file_upload` roots, and postcondition vocabulary

v1 disables `browser_file_upload` by default and scopes downloads to a broker-managed directory so downloaded invoices can be handed back to the worker without exposing arbitrary host paths. Stage 2 needs to settle the exact lifecycle of that isolated download directory (specifically how downloaded files map into `workspaceMode: 'worktree'` or scratch run directories without leaking into unrelated repositories), whether an explicit project-scoped `allowed_upload_roots` setting should gate opt-in `browser_file_upload`, and whether `url_matches` and `origin_matches` cover real v1 handoffs cleanly without adding brittle DOM-selector postconditions that risk leaking page structure across the blind handoff boundary.

## Future Possibilities

Once v1 dedicated-profile browser grants and human handoffs are proven in daily multi-harness use, four extensions slot directly onto the same wire contract. Companion idea [ideas/capability-targeting-and-top-level-sessions.md](ideas/capability-targeting-and-top-level-sessions.md) lets coordinators target `capability: desktop-broker` dynamically across a fleet rather than pinning machine IDs by hand. Overt normal-browser tab sharing (*"look at this tab I have open"*) can land once an extension-relay or broker-owned CDP attach adapter clears its independent lifecycle and scope-enforcement gate. Phase 2 native desktop adapters (`cua-driver >= 0.84.0` or `PeekabooEmbeddedBridgeRuntime`) plug into the reserved `surface: 'desktop'` variant behind the same `desktop/control` frames, `glade-worker doctor` feature probes, and blind handoff freeze. Finally, pairing the fail-closed broker socket with a sandboxed or shell-less worker tier upgrades the exact same protocol from explicit narrowing into a hard containment boundary for untrusted tasks (and may later revisit bounded persistent Code Mode execution once the container boundary makes in-process JS safe).
