---
stage: accepted
---

# RFC 0013: Cross-Machine Virtual Workbench

## Summary

This RFC defines the **Single Virtual Workbench** architecture over hosted `@vercel/board`: a personal multi-machine fleet (for example, a primary macOS laptop, a desktop Windows box, and a local Windows VM) where the physical machine an operator sits at no longer dictates which diagnostics they can run, which read-only browser verifications can execute concurrently, or which cross-machine approvals they can confirm.

![Single Virtual Workbench overview: two peer hosts across an open Hosted Board fabric, keeping chatty browser loops local while crossing the fabric only for bounded remote checks, async colleagues, filtered human-only escalations, and device-signed approvals, with hardware authentication kept on the physical screen](assets/0013-virtual-workbench-overview.svg)

Four orthogonal layers untangle what earlier single-machine designs left coupled. Native backgrounded `glade-desktop` stays local-first on every machine so chatty browser loops never pay per-click Board round trips or burn shared hosted Board quota (`1,500 req/min`), while a new non-blocking **Remote Command RPC** (`glade-exec.*@1` over `exec/rpc`) runs bounded checks against machine-local standing envelopes and escalates out-of-envelope commands with `Approve once` or `Approve & remember`. Browser verification separates exclusive persistent authenticated personas (`profileTier: 'dedicated'`) from a new stateless, concurrent tier (`profileTier: 'ephemeral'`) that runs read-only checks without waiting on persistent persona locks.

Across machines, a unified **Interrupt Tray** stays silent for routine in-envelope checks and ephemeral verifications, interrupting the operator only for genuine global or human-only resources such as vault unlocks, physical handoffs, time-bounded authority grants, and out-of-envelope command escalations. To close the `profile === null` human-vs-MCP forgery gap without leaving hosted `@vercel/board`, each supervisor's isolated `control.sock` confirmation hub holds an OS-protected Ed25519 keypair (macOS Keychain or Windows DPAPI) and verifies decisions against locally pinned peer public keys. Device-signed confirmation is explicitly a **provisional working default** slated for a post-E2E axiom distillation pass after live fleet dogfooding.

These layers build directly on [RFC 0004](0004-board-protocols.md), [RFC 0006](0006-session-providers-and-remoting.md), [RFC 0008](0008-lease-bound-desktop-grants-and-human-handoff.md), [RFC 0010](0010-agent-mcp-session-tools.md), and [RFC 0011](0011-plans-and-local-automations.md).

Today, checking a Windows service or approving a browser origin expansion from a macOS laptop forces either walking to the other keyboard or paying minutes of full LLM delegation overhead:

```toml
# Before: confirmation locked to local-only; no lightweight remote command RPC
[desktop]
mode = "browser"
confirmation = "local-only"         # cannot confirm win:desktop from mac:workstation
```

```js
// Before: even a 200ms diagnostic requires spawning an async LLM colleague
board_delegate({
  colleague: "win-codex",
  project: "example/app",
  task: "Run `glade-worker doctor --json` and report the output."
})
```

After this RFC, machine-local policy opts into device-signed peer confirmation, standing ephemeral browser grants, and explicit command envelopes, while leads invoke bounded remote checks and concurrent ephemeral browser verifications directly:

```toml
# After: machine-local policy on win:desktop (parsed solely by glade-worker)
[desktop]
mode = "browser"
confirmation = "device-signed"      # opt-in; defaults to "local-only"
handoff_resume = "physical-host-only"
max_ephemeral_sessions = 2

[[desktop.standing_grants]]
id = "example-local-verify"
project = "example/app"
surface = "browser-origin"
profile_tier = "ephemeral"          # concurrent, cookie-free; no `profile` field allowed
allowed_origins = ["http://localhost:3000"]

[[devices.trusted_peers]]
device_id = "dev-mac-workstation"
machine_id = "mac:workstation"
public_key = "ed25519:<base64-pubkey>"
scopes = ["desktop-decision", "remote-exec"]

[remote_exec]
mode = "envelopes"

[[remote_exec.envelopes]]
id = "win-doctor"
project = "example/app"
argv_prefix = ["glade-worker", "doctor", "--json"]
timeout_seconds = 30
enforcement = "host-narrowed"
```

```js
// After: 200ms in-envelope remote check (silent, no LLM colleague, no Interrupt Tray ping)
remote_exec({
  machineId: "win:desktop",
  project: "example/app",
  argv: ["glade-worker", "doctor", "--json"]
})

// Concurrent ephemeral verification on win:desktop while `billing` persona is locked
// (silent for standing origins, or remotely approvable via `expand` for new origins)
desktop_request({
  machineId: "win:desktop",
  kind: "expand",
  profileTier: "ephemeral",
  addOrigins: ["http://localhost:4000"],
  reason: "Verify Windows layout fix against local preview server."
})
```

## Motivation

Operators increasingly work across a small personal fleet—typically a primary macOS laptop (`mac:workstation`), a desktop Windows box (`win:desktop`), and a local Windows VM (`win:vm`)—connected over hosted `@vercel/board`. Even with reliable cross-machine RPC and native zero-focus `glade-desktop` brokerage on each host, three architectural walls still force the operator to care which physical keyboard they sit at.

### 1. Local-only confirmation traps approvals on the wrong physical machine

In `packages/glade-board/src/targets.ts`, `DesktopConfirmationMode` is locked to `'local-only'`, and `crates/glade-worker/src/config.rs` rejects any other value fail-closed. [RFC 0008](0008-lease-bound-desktop-grants-and-human-handoff.md) drew that line for a sound security reason: while delegated workers post via `board.as(profile)` (`by.profile !== null`), top-level interactive MCP servers (`glade-board mcp`) share the owner's `profile === null` Board credential and therefore satisfy `isOwnerRecord()` in `packages/glade-board/src/records.ts`. Without an independent proof of human confirmation, allowing remote approval over `@vercel/board` would let a prompt-injected top-level MCP tool self-approve a browser origin expansion on another machine.

The operational cost, however, is severe. When an operator sits at `mac:workstation` with Workbench open in front of them and an agent working on `win:desktop` needs a `glade-desktop` origin expansion (`expand`) or a scoped permission grant, `win:desktop` cannot accept confirmation from `mac:workstation`. The operator has to switch screens, open a remote desktop session, or walk over to `win:desktop` just to click Approve.

### 2. No middle ground between zero remote execution and a full LLM colleague

Today, a lead agent on `mac:workstation` has only two options when it needs to verify state on `win:desktop`: ask the operator to run a command by hand in a second terminal, or call `board_delegate` to spin up a full asynchronous LLM colleague (`codex exec`, `claude -p`, Antigravity, or VS Code AHP) on `win:desktop`.

For substantive, multi-step engineering tasks, `board_delegate` is the right abstraction. For bounded checks and deterministic actions—running `glade-worker doctor --json`, inspecting a Windows service status, running `pnpm test:win` on a specific test file, or restarting a local dev server—spawning an LLM colleague pays tens of seconds to minutes of startup latency, burns model tokens to execute one known command, and still has no lightweight mid-turn human approval bridge when a command falls slightly outside standing defaults.

### 3. Artificial serialization and cross-machine alert fatigue

In `packages/desktop/src/persona-lock.ts`, `acquirePersonaLock()` takes a kernel-released SQLite `BEGIN EXCLUSIVE` lock (`PersonaLockHandle` on `profile-lock.sqlite`) for every browser session's persistent `--userDataDir`. That lock is essential for authenticated persistent personas (such as `billing` or `work-dev`) so two concurrent attempts never corrupt Chrome's profile database or race on logged-in cookies.

Yet the same exclusive lock currently serializes *every* browser session for a project, including read-only, unauthenticated layout checks against public docs or `http://localhost:3000`. If a delegated worker holds `win:desktop`'s `billing` persona for an eight-minute investigation, a lead on `mac:workstation` cannot run a quick background DOM check against a local dev server on `win:desktop` without colliding on `persona_locked` or configuring throwaway personas by hand.

Meanwhile, opening cross-machine execution and remote approvals introduces the inverse hazard: notification spam. If every routine remote diagnostic or background check raised a badge or toast across every connected Workbench window, the operator would quickly tune out the tray and miss the rare moments that genuinely require human judgment.

## Guide-Level Explanation

### Organizing axioms

Four axioms hold this architecture together and prevent cross-machine convenience from sliding into either alert fatigue or security theater.

> **Single Virtual Workbench:** Over hosted `@vercel/board`, the operator works against one coherent personal fleet where the physical machine they sit at does not matter, except where hardware physics genuinely requires a specific screen or authenticator.

Everything in this proposal flows from that north star. A diagnostic check, a read-only visual verification, or a scoped origin expansion should behave the same way whether the operator happens to be typing at `mac:workstation`, `win:desktop`, or `win:vm`. At the same time, location transparency stops honestly at hardware boundaries: Touch ID, Windows Hello, passkey sheets, and local autofill prompts occur on the machine displaying Chrome, and the UI names that physical display plainly rather than pretending hardware auth can teleport across machines.

> **The Interrupt Tray is reserved exclusively for global or human-only resources.**

Opening cross-machine execution and approvals works only if the fleet stays quiet by default. Routine in-envelope commands, read-only ephemeral browser checks against standing origins, and ordinary session reads (`session_list`, `session_read`, `session_search`) execute silently with zero tray badge and zero OS toast. Cross-machine interruptions are rationed strictly to vault unlocks, physical browser handoffs, time-bounded authority grants, and out-of-envelope remote command escalations.

Two remaining axioms govern security honesty and evolutionary discipline. First, same-user host narrowing (`host-narrowed`) is never misrepresented as an OS sandbox: an approved command running under the operator's OS user can still touch whatever that OS user can access until RFC 0011's `scb-sandbox` microVM tier lands. Second, **device-signed confirmation over hosted `@vercel/board` is intentionally a provisional working default** for Stage 1–2 implementation and live fleet dogfooding. Once all Virtual Workbench slices run end-to-end across a real macOS and Windows fleet, a dedicated post-E2E axiom distillation pass will test whether the trust boundary, Interrupt Tray rules, and remote execution primitives can collapse into an even smaller, sharper core (see [Unresolved Questions](#unresolved-questions)).

### Layered hybrid execution

Not all remote work has the same interactivity or bandwidth profile, so RFC 0013 splits execution into three tiers rather than forcing every interaction through one transport.

For interactive browser loops, every machine continues to run its own native, backgrounded `glade-desktop` broker with zero-focus startup (`--no-startup-window` plus CDP background window creation) and OS-native handoff window activation (`NSRunningApplication` on macOS, Win32 activation on Windows). Chatty loops (`browser_snapshot`, `browser_click`, `browser_type`, `browser_wait_for`) stay local to the machine running the agent, paying sub-millisecond loopback IPC rather than per-click Board round trips and protecting the shared hosted `@vercel/board` team quota (`1,500 req/min`).

For bounded remote diagnostics and deterministic commands, a lead on Machine A invokes a new non-blocking **Remote Command RPC** (`glade-exec.*@1`) over a dedicated owner-only `noSync` Board channel (`exec/rpc`), modeled on `sessions/rpc` ([RFC 0006](0006-session-providers-and-remoting.md), [RFC 0012](0012-non-linear-session-inspection.md)) and `desktop/control` ([RFC 0008](0008-lease-bound-desktop-grants-and-human-handoff.md)). Machine B's supervisor checks the requested argv against its machine-local standing envelopes in `targets.toml` (honestly labeled `host-narrowed` following [RFC 0011](0011-plans-and-local-automations.md)). In-envelope commands run immediately without spawning an LLM colleague or interrupting the operator, returning scrubbed, byte-bounded output in seconds. Out-of-envelope commands fail closed into an explicit challenge (`glade-exec.challenge@1`) surfaced in the Interrupt Tray with **`Approve once`** (bound to that single request digest) or **`Approve & remember`** (execute once and append a validated exact-argv envelope to Machine B's `targets.toml` via `glade-worker`).

Finally, when a lead on `mac:workstation` specifically needs a browser *on* `win:desktop` (for example, to reproduce a Windows ClearType rendering bug, hit a loopback service bound to `win:desktop`, or inspect an authenticated portal whose dedicated persona lives on `win:desktop`), it opts into remote `glade-desktop` targeting by passing `machineId: "win:desktop"`. Remote targeting draws a sharp line between background grants (`expand` and ephemeral checks), which any pinned peer may confirm remotely, and physical-screen human handoffs (`handoff` for Touch ID, Windows Hello, passkeys, or 1Password autofill). On a physical handoff, `mac:workstation`'s Interrupt Tray alerts the operator immediately so they know why the agent paused, while explicitly identifying `win:desktop`'s display as the physical handoff target. Full `board_delegate` colleagues remain the tier for substantive, open-ended multi-step engineering.

### Persistent personas versus ephemeral verification

Browser sessions serve two fundamentally different workloads, and serializing both behind one exclusive SQLite lock creates unnecessary contention:

| Dimension | Persistent Authenticated Persona (`profileTier: 'dedicated'`) | Ephemeral Read-Only Verification (`profileTier: 'ephemeral'`) |
| --- | --- | --- |
| **Profile storage** | Named or per-project `--userDataDir` under `profile_root` | Fresh `<profile_root>/ephemeral/<grantId>` dir deleted after Chrome exit (with startup orphan sweep) |
| **Locking** | Exclusive `PersonaLockHandle` (`profile-lock.sqlite` `BEGIN EXCLUSIVE`) | **No persona lock**; concurrent across attempts/sessions up to `max_ephemeral_sessions` |
| **Cookies & extensions** | Persistent cookies, platform authenticators, persona extensions (e.g., 1Password) | Clean empty profile (`--use-mock-keychain`, `--disable-extensions`); zero cookies, zero OS keychain access |
| **Origin fence & tools** | CDP `Fetch` `BrowserOriginFence` + 16-tool positive allowlist + non-grantable denylist | Identical CDP `Fetch` `BrowserOriginFence` + 16-tool positive allowlist + non-grantable denylist |
| **Human handoff (`handoff`)** | Supported (blind handoff + clean-page rotation) | **Forbidden** (stateless verification; hitting a login wall returns `auth_required`) |

Separating these two tiers removes artificial serialization immediately. A delegated colleague can hold `win:desktop`'s persistent `billing` persona for an authenticated investigation while a lead on `mac:workstation` runs a concurrent ephemeral check against `http://localhost:3000` on `win:desktop` with zero lock contention and zero risk of leaking or mutating `billing`'s cookies.

### The fleet Interrupt Tray

[RFC 0011](0011-plans-and-local-automations.md) established Workbench's tiered **Approvals & Plans tray** (`PlanSource` aggregation, Verified Principal Header, Two-Part Seal, and 4-part `Intent` / `Work` / `Access` / `Enforcement` grammar). RFC 0013 projects cross-machine `desktop/control` and `exec/rpc` challenges into that same tray under the Zero-Noise Interrupt Budget axiom.

Only four classes of events ever interrupt the operator across machines: credential or vault unlocks (such as 1Password unlock or `auth_required` reconnect), physical human handoffs (Touch ID, Windows Hello, passkeys, MFA, or SSO walls), time-bounded authority grants (RFC 0008 `expand` requests and RFC 0011 single-use `Proposed Plan` escalations), and out-of-envelope remote command escalations (`Approve once` or `Approve & remember` on `exec/rpc`). Whenever a cross-machine card appears, its Verified Principal Header names both the **Target Machine** (`win:desktop`) and the **Originating Machine** (`mac:workstation`), and browser handoffs add a **Physical Screen** callout naming the host whose display holds Chrome.

### Provisional device-signed confirmation

Allowing `mac:workstation` to confirm a `win:desktop` browser expansion or escalated remote command over hosted `@vercel/board` without re-opening RFC 0008's `profile === null` forgery hole requires separating **Board transport authentication** from **device human-confirmation signing**.

Each machine's supervisor confirmation hub (`DesktopHandoffControlHub`, listening on mode-`0600` `control.sock` or a per-home Windows named pipe) generates and owns a device-specific **Ed25519 keypair** stored in the OS secret store (macOS Keychain or Windows DPAPI). Neither `shim.sock`, nor `glade-board mcp`, nor any delegated worker harness ever receives the private key or a handle to `control.sock`. Each host then pins the public keys of trusted peers in its own machine-local `targets.toml` under `[[devices.trusted_peers]]`, tagged with narrow scopes (`desktop-decision`, `remote-exec`) and backed by explicit local pairing and immediate local revocation.

When `win:desktop` needs confirmation for a browser `expand` or an out-of-envelope remote command, its broker mints a fresh single-use `brokerNonce` (`24` random bytes, base64url) and computes the `RFC 8785` JCS SHA-256 `requestDigest`. Clicking Approve in Workbench, the loopback inspector, or TTY `glade-board handoff` on `mac:workstation` causes `mac:workstation`'s `control.sock` hub to sign the canonical confirmation payload `{ scheme, frameSchema, targetMachineId, signerDeviceId, signerMachineId, requestMessageId, requestDigest, brokerNonce, decision, remember, confirmationSurface, decidedAt, expiresAt }` with its OS-protected Ed25519 key and post the signed decision frame to `@vercel/board`.

On receipt, `win:desktop` fails closed unless every check passes in order: `isOwnerRecord()` holds (`by.actor === ownerActor && by.profile === null && from === null && editedAt === null`), `signerDeviceId` is pinned and non-revoked in live `targets.toml` state with the required scope, the Ed25519 signature validates over the canonical JCS bytes, `brokerNonce` and `requestDigest` match the live pending request via timing-safe comparison, and `decidedAt` falls within `DESKTOP_DECISION_FRESHNESS_MS` (`2` minutes). Any failure drops the frame with zero execution, writes an audit diagnostic, and leaves `brokerNonce` unconsumed.

### Walking through a cross-machine debugging session

Return to the operator sitting at `mac:workstation` in an interactive lead chat debugging a Windows-only layout and service regression in `example/app`. Both `mac:workstation` and `win:desktop` run `glade-board` supervisors connected to the same hosted `@vercel/board`, with `mac:workstation`'s Ed25519 device public key pinned in `win:desktop`'s `targets.toml`.

![Protocol flow and trust boundaries between mac:workstation and win:desktop over hosted @vercel/board: silent fast-path in-envelope remote commands and concurrent ephemeral browser checks, out-of-envelope escalation signed inside control.sock, and fail-closed forgery and physical-screen boundaries](assets/0013-device-signed-execution.svg)

#### Step 1: Ordinary use — silent in-envelope diagnostic

The lead on `mac:workstation` needs to check `win:desktop`'s worker health and run a targeted Windows unit test (`pnpm test:win`). It calls `remote_exec` targeting `win:desktop`. `glade-board mcp` posts `glade-exec.request@1` on `exec/rpc` using the dedicated `raw.as('remote-exec')` profile.

`win:desktop`'s supervisor verifies `isOwnerProfileRecord(msg, owner, 'remote-exec')`, checks that the exact argv matches a standing entry in `[[remote_exec.envelopes]]` for `example/app`, executes the process directly with `execFile` (no shell string evaluation), scrubs secrets from stdout/stderr, and replies with `glade-exec.result@1`. The round trip finishes in a few hundred milliseconds. No LLM colleague is spawned, and `mac:workstation`'s Interrupt Tray stays completely quiet.

#### Step 2: Tricky escalation and concurrent persona collision

The test shows a local Windows helper service needs a restart, and the lead also wants a quick visual snapshot of `http://localhost:3000` on `win:desktop` to verify ClearType wrapping—even though a delegated colleague is currently holding `win:desktop`'s persistent `billing` persona lock (`PersonaLockHandle`). Both operations proceed cleanly in parallel.

**Concurrent ephemeral verification.** The lead requests a `profileTier: 'ephemeral'` browser check against `http://localhost:3000` on `win:desktop`, covered by its standing ephemeral grant. `win:desktop`'s broker spawns a backgrounded zero-focus Chrome instance with a fresh temporary `--userDataDir` under its `max_ephemeral_sessions` cap and without touching the persistent persona lock. `billing` keeps running undisturbed, the lead captures the snapshot through the same 16-tool positive allowlist and CDP `Fetch` fence, and the temporary directory is deleted once Chrome exits.

**Out-of-envelope remote command escalation.** Because restarting the helper service is not in `win:desktop`'s standing envelopes, `win:desktop` refuses silent execution, mints a single-use `brokerNonce`, computes the `RFC 8785` JCS `requestDigest`, and posts `glade-exec.challenge@1`. One crisp Tier 1 card surfaces in `mac:workstation`'s Interrupt Tray showing the Verified Principal Header (`Target: win:desktop`, `From: mac:workstation`, exact `argv`, `Enforcement: host-narrowed`), the fenced untrusted agent note, and **`Approve once`** / **`Approve & remember`**.

When the operator clicks **`Approve once`** on `mac:workstation`, `mac:workstation`'s `control.sock` hub signs the challenge payload (binding `remember: false`) with its Keychain-protected Ed25519 key and posts `glade-exec.decision@1`. `win:desktop` verifies the signature against its pinned peer key, confirms `brokerNonce` and freshness, runs the restart once, fsyncs the audit WAL, and returns the bounded result.

#### Step 3: Failure modes and the physical-screen boundary

Two edge cases show where the boundary holds firm instead of pretending magic.

**Prompt-injected MCP forgery attempt.** Suppose a compromised or prompt-injected tool running inside the lead's MCP environment on `mac:workstation` tries to bypass the Interrupt Tray by posting a forged `glade-desktop.decision@2` (or unsigned `@1`) or `glade-exec.decision@1` directly onto hosted `@vercel/board` using the owner's `profile === null` Board token. Because the MCP process has no access to `control.sock` or `mac:workstation`'s Keychain-protected Ed25519 private key, its frame is either unsigned or signed by an unpinned key. Because decision idempotency keys carry a signer-generated unique suffix, the forged frame cannot even squat the real human's idempotency key: `win:desktop` rejects and audits the invalid frame without consuming `brokerNonce`, executes nothing, and keeps the challenge open for the operator's legitimate signed click.

**Physical-screen SSO / passkey wall.** Suppose the lead later opens an authenticated remote browser session on `win:desktop` (using a `dedicated` persona) that redirects to an SSO passkey prompt. `win:desktop` suspends the broker session and posts `glade-desktop.request@1` (`kind: 'handoff'`). `mac:workstation`'s Interrupt Tray raises the alert immediately so the operator knows why the agent paused, displaying **`Physical screen required on win:desktop`**. Under the default `handoff_resume = "physical-host-only"` policy, remote Resume is disabled: the operator either completes the passkey prompt and clicks Resume locally on `win:desktop`, or clicks **Deny** from `mac:workstation` to end the check cleanly as `declined` without walking over.

## Reference-Level Explanation

The contracts below define the normative Stage 2 (`accepted`) security invariants, protocol schemas, config surfaces, field bounds, and wire error codes to be implemented across Slice 2.

### 1. Device identity and provisional device-signed confirmation

#### Config surface (`targets.toml`, parsed solely by `crates/glade-worker/src/config.rs`)

Extend `DesktopConfirmationMode` in `packages/glade-board/src/targets.ts` and `crates/glade-worker/src/config.rs` from `'local-only'` to `'local-only' | 'device-signed'`, and add an explicit orthogonal handoff-resume policy so opting into `confirmation = "device-signed"` never silently enables remote handoff Resume:

```ts
export type DesktopConfirmationMode = 'local-only' | 'device-signed'
export type DesktopHandoffResumeMode =
  | 'physical-host-only'
  | 'postcondition-verified-peer'
```

`confirmation` continues to default to `'local-only'` and `handoff_resume` defaults to `'physical-host-only'`, so existing machines inherit zero new remote attack surface until an operator explicitly opts in.

Add a machine-local `[devices]` table to `targets.toml` (never published to `delegation/workers` or `delegation/policies`):

```toml
[devices]
device_id = "dev-win-desktop"       # stable machine-local device identifier

[[devices.trusted_peers]]
device_id = "dev-mac-workstation"
machine_id = "mac:workstation"
public_key = "ed25519:<base64-raw-32-byte-pubkey>"
scopes = ["desktop-decision", "remote-exec"]
added_at = "2026-12-31T22:00:00Z"
revoked = false                     # optional; true fails closed immediately
```

`glade-worker config` validates `public_key` length and encoding, rejects duplicate `device_id` entries, rejects unknown scopes, and emits a doctor warning if `confirmation = "device-signed"` has an empty active `trusted_peers` list (local `control.sock` confirmation always remains available as a fallback on the host itself).

#### Key custody, pairing, revocation, and `control.sock` isolation

Each machine's signing keypair is an **Ed25519** key generated locally by the supervisor or CLI enrollment command and stored in an OS-protected keystore. On macOS signed release builds (Developer ID signed in `.github/workflows/darwin-release-worker.yml`), the key lives in the Login Keychain scoped to `glade-worker`'s Developer ID and bundle identifier (`kSecAttrAccessibleWhenUnlockedThisDeviceOnly`, non-exportable where supported) and is loaded **once at supervisor startup** into `glade-worker`'s process memory rather than re-read on each approval click. (macOS Data Protection Keychain is intentionally not used because standalone Mach-O CLI binaries lack app-bundle provisioning profiles and `keychain-access-groups` entitlements.) For unsigned or ad-hoc local developer builds (`cargo build`), whose CDHash changes on every rebuild, `glade-worker` supports an explicit dev-mode mode-`0600` keyfile fallback under local state (`device-signing.dev.key`) that signed release builds refuse to read and that `glade-worker doctor --json` and Workbench status surface clearly, avoiding Keychain password-prompt fatigue during local development. On Windows, the key is stored as a DPAPI-protected blob (`CryptProtectData` with `CRYPTPROTECT_LOCAL_MACHINE` disabled, i.e., current-user scope) under a mode-restricted local state directory and likewise loaded once at supervisor startup.

Day-one peer enrollment uses an out-of-band Short Authentication String (SAS) pairing command (`glade-board device pair`) so operators never copy-paste raw base64 keys or trust unauthenticated Board announcements. Both peers exchange their `device_id`, `machine_id`, and Ed25519 public key and render a 6-digit / 6-word confirmation code computed over `SHA-256` of the sorted `(device_id, machine_id, public_key)` pair on both local TTYs or Workbench windows; only after explicit local confirmation on each side does `glade-worker` atomically write the pinned `[[devices.trusted_peers]]` entry to `targets.toml`. Revoking a lost or decommissioned machine runs via one command (`glade-board device revoke <deviceId>`), which atomically flips `revoked = true` in local `targets.toml` (enforced immediately on live reload without restarting `glade-board up`) and posts an optional best-effort advisory revocation notice on `desktop/control` so other Workbench windows flag the revoked peer; local `revoked = true` remains the sole authoritative gate and never depends on Board availability.

Signing runs strictly inside the supervisor's `control.sock` process boundary (`DesktopHandoffControlHub` in `packages/glade-board/src/desktop-ipc.ts`). Neither `shim.sock`, nor `glade-board mcp`, nor any delegated worker subprocess ever receives the private key, keystore handles, or `control.sock` access. On the signing machine, triggering a signature still requires one of the existing human-facing local confirmation surfaces (`workbench-local`, `inspector-local` with its per-server loopback token, or interactive-TTY `cli-local`). Adopting the pattern already landed in `plan-control.ts`, Slice 2 updates `DesktopHandoffControlHub` so confirmation handlers bound their initial Board WAL flush wait (`3` seconds, returning `outboxQueued: true` while the background outbox finishes draining) and transient remote Board latency never trips `control.sock`'s `15`-second IPC timeout.

#### Canonical signed payload, anti-squatting idempotency, and fail-closed verification

Any remotely confirmed decision (`glade-desktop.decision@2` or `glade-exec.decision@1`) carries a `deviceProof` object using consistent past-tense decisions (`'approved' | 'denied'` for `expand` and `remote_exec`; `'resumed' | 'denied'` for `handoff`) plus an explicit domain separator and `remember` binding:

```ts
export interface DeviceConfirmationProof {
  readonly scheme: 'ed25519-jcs-v1'
  readonly frameSchema: 'glade-desktop.decision@2' | 'glade-exec.decision@1'
  readonly signerDeviceId: string
  readonly signerMachineId: string
  readonly targetMachineId: string
  readonly requestMessageId: string
  readonly requestDigest: string      // 64-char SHA-256 hex of RFC 8785 JCS request
  readonly brokerNonce: string        // single-use 24-byte base64url nonce minted by target
  readonly decision: 'approved' | 'denied' | 'resumed'
  readonly remember?: boolean | undefined // bound in signature so approved != approve & remember
  readonly confirmationSurface: 'workbench-local' | 'inspector-local' | 'cli-local'
  readonly decidedAt: string          // strict ISO-8601 UTC
  readonly expiresAt: string          // strict ISO-8601 UTC; 0 < (expiresAt - decidedAt) <= 2m
  readonly signature: string          // base64 Ed25519 signature over canonicalizeJsonJcs(payloadWithoutSignature)
}
```

Because a compromised `profile === null` MCP process could otherwise post an unsigned or bad-key decision under a predictable idempotency key like `exec-dec:<requestMessageId>:<brokerNonce>` and cause `@vercel/board` deduplication to swallow the real human's later signed click, peer-signed decision frames must include a signer-generated unique `decisionId`: `exec-dec:<requestMessageId>:<signerDeviceId>:<decisionId>` for remote commands, and `desktop-dec:<requestMessageId>:<signerDeviceId>:<decisionId>` for peer-signed desktop decisions. The target supervisor scans candidate decision frames for each pending `requestMessageId`, audits and drops any frame that fails verification **without consuming `brokerNonce`**, and atomically consumes `brokerNonce` only once every verification check succeeds.

Verification on the target machine runs fail-closed across three ordered gates.

First, the target checks record, mode, and target binding: `isOwnerRecord(msg, ownerActor)` must hold with `requirePerson: true` (`by.actor === ownerActor && by.profile === null && from === null && editedAt === null && deleted === false`), target policy must opt into remote signing (`[desktop].confirmation === 'device-signed'` or `[remote_exec]` allows device-signed escalations; when `confirmation === 'local-only'`, remote Board decision frames are ignored completely), `deviceProof.frameSchema` must match the exact Board block schema being verified (preventing cross-protocol signature replay), and `targetMachineId` must equal `localMachineId`.

Second, the target checks live peer trust and the Ed25519 signature by inspecting live or reloaded `targets.toml` state for `signerDeviceId` under `[[devices.trusted_peers]]`, so flipping `revoked = true` fails closed immediately without restarting `glade-board up`. Any frame whose signer is absent, revoked, mismatched on `machine_id`, or missing the required scope (`desktop-decision` or `remote-exec`) is rejected. The target then recomputes `canonicalizeJsonJcs(proofPayloadWithoutSignature)` using `@gladeai/glade-board-protocol/desktop`'s `RFC 8785` serializer, verifies the Ed25519 signature against the pinned public key, and confirms that `deviceProof.decision` and `deviceProof.remember` match the outer decision frame verbatim so a signed one-time `approved` decision can never be promoted to `Approve & remember`.

Finally, the target verifies freshness, challenge match, and atomic consumption. It parses `decidedAt` and `expiresAt` as strict ISO-8601 UTC timestamps (rejecting `NaN` or non-UTC formats), requiring `0 < (expiresAtMs - decidedAtMs) <= DESKTOP_DECISION_FRESHNESS_MS` (`2` minutes), `nowMs <= expiresAtMs`, and `|nowMs - decidedAtMs| <= DESKTOP_DECISION_FRESHNESS_MS`. It looks up the live in-memory pending request by `requestMessageId`, checks timing-safe equality of `brokerNonce` and `requestDigest`, and confirms the request has not expired or settled. For lease-bound desktop grants, it also verifies `heldRenew()`, and for remote `handoff` `resumed` decisions it enforces `[desktop].handoff_resume` and `evaluateBrowserHandoffPostcondition` **before** consuming `brokerNonce` (see §3). Only after every gate passes does the broker atomically consume `brokerNonce` and apply the decision.

On a standard same-user developer workstation, `DESKTOP_SAME_USER_NARROWING_NOTICE` still applies on both peers. Device signing closes the **Board credential forgery boundary** (`profile === null` MCP tools or compromised remote peers without a pinned key) and raises the bar against casual secret theft via OS keystores; hard OS containment of same-user shell processes remains the responsibility of RFC 0011's `scb-sandbox` tier.

### 2. Non-blocking Remote Command RPC (`glade-exec.*@1` over `exec/rpc`)

#### Channel isolation, protocol compatibility, and frames

Remote Command RPC uses a dedicated owner-only channel `EXEC_RPC_CHANNEL = 'exec/rpc'` and a separate [RFC 0004](0004-board-protocols.md) `defineProtocol` namespace `glade-exec` (`version: 1`), leaving `glade@1` and `glade-plan@1` / `@2` untouched. Because hosted `@vercel/board` schema registrations are immutable once created and existing `glade-desktop.*@1` schemas in `packages/protocol/src/desktop.ts` enforce strict `additionalProperties: false` (the same constraint addressed for `glade-plan.*@2`), RFC 0013 publishes additive `glade-desktop.request@2`, `glade-desktop.decision@2`, and `glade-desktop.grant@2` schemas carrying `profileTier: 'dedicated' | 'ephemeral'` and optional `deviceProof` while `gladeDesktopProtocol` reducers accept both `@1` and `@2` frames seamlessly. Every `glade-exec.*@1` frame is posted with `noSync: true`.

Wire frames on `exec/rpc` and `desktop/rpc` always carry a resolved, concrete `targetMachineId`. Any future capability-based routing (`os: windows`, `capability: browser-ephemeral` from [`ideas/capability-targeting-and-top-level-sessions.md`](ideas/capability-targeting-and-top-level-sessions.md)) resolves to a concrete `machineId` *before* computing `requestDigest` or posting frames so signatures, nonces, and audit records never depend on dynamic routing.

| Frame Schema | Posted By | Idempotency Key | Authoritative Meaning |
| --- | --- | --- | --- |
| `glade-exec.request@1` | Caller lead or owner CLI via `raw.as('remote-exec')` | `exec-req:<requestId>` | Bounded remote command request: `requestId`, `targetMachineId`, `project`, `argv: readonly string[]`, optional `cwdRel` (repo-relative, canonical `is_inside_root` verified), optional `env` (strictly matched against envelope `env_allowlist`), `timeoutSeconds`, `reason` (untrusted prose), `requestedAt`, `expiresAt`. |
| `glade-exec.challenge@1` | Target supervisor (`profile === null`) | `exec-chal:<requestMessageId>` | Emitted when a request does not match a standing envelope and escalation is enabled. Carries `requestMessageId`, `RFC 8785` JCS `requestDigest`, single-use `brokerNonce`, verified target `project`/`argv`/`cwdRel`/`env`/`timeoutSeconds`, `enforcement: 'host-narrowed'`, and `expiresAt` (max `5` minutes). |
| `glade-exec.decision@1` | Confirming peer `control.sock` hub (`profile === null`) | `exec-dec:<requestMessageId>:<signerDeviceId>:<decisionId>` | Locally confirmed or device-signed human decision (`decision: 'approved' \| 'denied'`, `remember: boolean`) carrying `DeviceConfirmationProof`. |
| `glade-exec.result@1` | Target supervisor (`profile === null`) | `exec-res:<requestMessageId>` | Terminal execution outcome: `status` (`ok` \| `non_zero` \| `timed_out` \| `refused` \| `denied` \| `canceled` \| `offline`), optional `exitCode`, `durationMs`, `envelopeId` (`null` if escalated), scrubbed & byte-bounded `stdout`/`stderr`, `truncated` boolean, and `auditDigest`. |
| `glade-exec.cancel@1` | Caller (`raw.as('remote-exec')`) or owner (`profile === null`) | `exec-cancel:<requestMessageId>` | Best-effort fail-safe cancellation of a pending challenge or running process group (`SIGTERM` → `SIGKILL` on Unix; `taskkill /T /F /PID` on Windows, reusing `subprocess.ts`). Requires no `DeviceConfirmationProof` because cancellation only aborts or narrows execution. |

For `glade-exec.*@1`, `requestDigest` is the lowercase 64-char SHA-256 hex digest of `canonicalizeJsonJcs({ targetMachineId, project, argv, cwdRel, env, timeoutSeconds })`, omitting untrusted `reason` prose and transport timestamps so the digest binds exact execution semantics. Out-of-envelope escalations either require empty `env` (the recommended default) or surface every requested `env` key/value verbatim in the Interrupt Tray's Verified Principal Header and bind them inside `requestDigest`.

#### Delegated-worker fencing and rate limits

Interactive `glade-board mcp` servers and the owner CLI both post `glade-exec.request@1` through `raw.as('remote-exec')`, verified on the target via `isOwnerProfileRecord(msg, owner, 'remote-exec')` (paralleling RFC 0010's `session-reader`). `glade-exec.cancel@1` accepts either `isOwnerRecord(msg, ownerActor)` or `isOwnerProfileRecord(msg, owner, 'remote-exec')` so either the caller or a human operator can abort a pending or running command without needing a device signature. Any MCP process matching `detectDelegatedWorkerFence()` hides `remote_exec` from `tools/list` and rejects direct calls with `{ status: 'refused', code: 'delegated_worker_fenced' }`.

Each target supervisor enforces an in-memory sliding-window rate limit (default `20 req/60s`, matching `sessions/rpc`) and a concurrency cap (default `2` concurrent remote commands per machine) so a runaway loop cannot saturate a peer or the shared `1,500 req/min` hosted Board quota. Both `stdout` and `stderr` pass through `scrubSecretsFromText` (`packages/protocol/src/session-secrets.ts`) before truncation to `max_output_bytes` (default `16_384` bytes combined, staying safely under MCP host inline spill cliffs).

#### Standing envelopes and `Approve & remember`

Standing envelopes live solely in the target machine's `targets.toml` under `[remote_exec]` and `[[remote_exec.envelopes]]`:

```toml
[remote_exec]
mode = "envelopes"                  # "off" (default) | "envelopes"
allow_escalation = true             # surface out-of-envelope requests to Interrupt Tray
max_concurrent = 2
default_timeout_seconds = 60
max_output_bytes = 16384

[[remote_exec.envelopes]]
id = "example-win-tests"
project = "example/app"
argv_prefix = ["pnpm", "test:win"]
allow_extra_args = true             # default false (exact argv match unless opted in)
cwd_rel = "."                       # resolved strictly inside project workspace
env_allowlist = ["CI", "RUST_LOG"]
timeout_seconds = 120
enforcement = "host-narrowed"
```

Envelopes match structured `argv` arrays executed directly via `execFile` (`shell: false`). To keep standing command authorizations aligned with [RFC 0011](0011-plans-and-local-automations.md), `[[remote_exec.envelopes]]` shares RFC 0011's `PlanEnforcementSpec` (`host-narrowed` | `scb-sandbox`) and `PlanAccessSpec` vocabulary, canonical `RFC 8785` JCS digest helper, and non-shell argv validator while preserving the intentional distinction between RFC 0011's exact static step `command` arrays (`[[pre_steps]]` / `[[post_steps]]`) and `[[remote_exec.envelopes]]`'s bounded command-prefix allowlists (`argv_prefix` + opt-in `allow_extra_args`). Whenever `allow_extra_args = true`, `glade-worker` normalizes `argv_prefix[0]` by taking its lowercase basename with directory components and Windows executable suffixes (`.exe`, `.cmd`, `.bat`) stripped, and rejects general shells, inline interpreters, and command wrappers (`sh`, `bash`, `zsh`, `fish`, `cmd`, `powershell`, `pwsh`, `env`, `wsl`, `node`, `python`, `python3`, `ruby`, `perl`, and `osascript`) to prevent trivial envelope escape via extra arguments.

Choosing `Approve & remember` (`decision: 'approved', remember: true`, bound inside `DeviceConfirmationProof`) appends a new `[[remote_exec.envelopes]]` entry on the target machine through `glade-worker`'s atomic TOML validator and writer, pinning `project`, exact `argv`, exact `cwd_rel`, `allow_extra_args = false`, and `env_allowlist = []`. It never synthesizes wildcard envelopes or persists caller-supplied environment overrides automatically. Every in-envelope run, escalation challenge, decision (including rejected or forged candidates), and result is fsynced to a mode-`0600` local audit WAL on the target machine before returning.

#### Wire bounds and error enums (`glade-exec.*@1` and `glade-desktop.*@2`)

All `glade-exec.*@1` and `glade-desktop.*@2` frames enforce strict `additionalProperties: false` and explicit schema bounds so malformed or abusive payloads fail closed at validation time:

| Constraint | Normative Bound / Default |
| --- | --- |
| `argv` length & size | `1..64` non-empty entries, each `1..4096` UTF-8 bytes, total argv bytes `<= 16_384` |
| `cwdRel` | Optional repo-relative path `<= 512` chars; no `..` escape; canonical `is_inside_root` verified |
| `env` map | Optional `<= 32` entries; keys match `/^[A-Z_][A-Z0-9_]*$/` (`<= 128` chars), values `<= 4096` bytes; empty by default on escalations |
| `reason` | Untrusted prose `1..1024` chars, visually fenced from broker-verified fields in UI |
| `timeoutSeconds` / TTLs | `timeoutSeconds`: `1..600` (default `60`); `challenge` TTL: `<= 300s`; `DESKTOP_DECISION_FRESHNESS_MS`: `120_000ms` (`2m`); `brokerNonce`: `24` random bytes base64url (`32` chars) |
| Output, concurrency & rate caps | `max_output_bytes`: `1024..65_536` (default `16_384` combined scrubbed UTF-8); `max_concurrent`: `1..8` (default `2`); sliding-window rate limit: `20 req/60s` |

Normative structured wire error codes are fixed as closed string enums:

- **Shared confirmation & fencing codes:** `delegated_worker_fenced`, `device_proof_required`, `device_proof_invalid`, `signer_not_trusted`, `signer_revoked`, `signer_scope_missing`, `nonce_mismatch`, `decision_expired`, `request_expired`.
- **`glade-exec.*@1` refusal codes:** `remote_exec_disabled`, `envelope_escalation_disabled`, `invalid_argv`, `disallowed_wrapper_with_extra_args`, `cwd_outside_workspace`, `env_key_not_allowed`, `rate_limited`, `concurrency_limit_exceeded`, `target_offline`.
- **`glade-desktop.*@2` & `desktop/rpc` refusal codes:** `ephemeral_capacity_exceeded`, `handoff_unsupported_for_ephemeral`, `ephemeral_profile_forbidden`, `physical_host_required`, `postcondition_required_for_remote_resume`, `postcondition_unsatisfied`, `remote_desktop_rate_limited`.

### 3. Local-first & opt-in remote `glade-desktop` and ephemeral verification contexts

#### Extending `BrowserProfileTier` (`'dedicated' | 'ephemeral'`)

Extend `BrowserProfileTier` in `packages/protocol/src/desktop.ts` from `'dedicated'` to `'dedicated' | 'ephemeral'`:

```ts
export type BrowserProfileTier = 'dedicated' | 'ephemeral'
```

The existing `'dedicated'` tier keeps its current behavior: it resolves `<profile_root>/personas/<slug>` (or `projects/<slug>`), acquires `acquirePersonaLock()` (`PersonaLockHandle` SQLite `BEGIN EXCLUSIVE`), preserves cookies and persona extensions, and supports blind human handoff (`kind: 'handoff'`).

The new `'ephemeral'` tier removes artificial serialization across concurrent read-only checks. Multiple ephemeral sessions may run concurrently **across distinct attempts or lead sessions** alongside active `'dedicated'` persona sessions, while preserving RFC 0008's invariant that any single attempt holds at most one live grant at a time. `[[desktop.standing_grants]]` accepts `profile_tier = "ephemeral"` to authorize silent ephemeral checks against listed `allowed_origins`, and `crates/glade-worker/src/config.rs` rejects setting `profile` on any ephemeral standing grant fail-closed.

Each ephemeral session allocates a fresh mode-`0700` directory under `<profile_root>/ephemeral/<grantId>` (recording a diagnostic `owner.json` PID file), skips `PersonaLockHandle`, and awaits full Chrome process exit with bounded Windows file-handle retry before removing the directory in `finally`. On startup and during periodic maintenance, `supervisor.ts` sweeps `<profile_root>/ephemeral/` to reap dead-PID orphan directories left behind by crashes. Machine-local resource caps protect 8–16 GiB VMs (`win:vm`) from thrashing alongside local builds: `[desktop].max_ephemeral_sessions` defaults to `2` (hard cap `4`, failing fast with `ephemeral_capacity_exceeded` when saturated), `[desktop].ephemeral_idle_ttl_seconds` defaults to `600` (`10` minutes, max `1800`), and `[desktop].ephemeral_max_ttl_seconds` defaults to `1800` (`30` minutes).

Ephemeral Chrome instances are **strictly cookie-free in v1** (cloning read-only cookie snapshots from persistent personas is permanently forbidden so refresh-token rotation and session fixation cannot leak across tiers; authenticated verification workloads use a dedicated secondary persona). Each instance launches with `--use-mock-keychain` (preventing macOS Keychain access to passkeys, passwords, or client TLS certificates), `--disable-extensions`, `downloadPolicy: 'disabled'`, zero inherited cookies, and the exact same CDP `Fetch` `BrowserOriginFence`, 16-tool positive allowlist, and permanent non-grantable denylist as `'dedicated'`. Calling `desktop_request(kind: 'handoff')` against an ephemeral grant fails closed with `handoff_unsupported_for_ephemeral` so stateless background verifications never pop sign-in windows; if a page redirects to a login wall, the caller receives the structured `origin_denied` provenance (`server-3xx-from-allowed`) and handles it cleanly as `auth_required`.

#### Local-first default and opt-in remote `desktop/rpc`

When `machineId` is omitted, browser calls always target the local machine's zero-focus `glade-desktop` broker over loopback `shim.sock`, so interactive multi-step loops never consume hosted Board round trips by default. When a lead passes an explicit remote `machineId` (for example, `win:desktop`), the local supervisor proxies bounded browser tool calls over a dedicated `noSync` channel `DESKTOP_RPC_CHANNEL = 'desktop/rpc'` via `raw.as('remote-desktop')`, isolated from `desktop/control` so browser observation and actuation traffic never shares an audit stream with grant lifecycle frames. Target supervisors enforce `isOwnerProfileRecord(msg, owner, 'remote-desktop')`, `detectDelegatedWorkerFence()`, and strict per-session call and rate caps to protect the shared `1,500 req/min` hosted Board quota.

#### Physical-screen handoff boundary (`[desktop].handoff_resume`)

Remote `kind: 'expand'` requests may be confirmed via `device-signed` from a pinned peer (`mac:workstation` approving `win:desktop`), updating `BrowserOriginFence` in place. Remote `kind: 'handoff'` requests always declare `physicalHostMachineId` in the Interrupt Tray snapshot, and any trusted peer may **deny** or **revoke** the grant remotely (`decision: 'denied'`).

Remote **Resume** (`decision: 'resumed'`) is governed independently by `[desktop].handoff_resume`. Under the default `"physical-host-only"` policy, remote `resumed` frames are rejected fail-closed with `physical_host_required` **without consuming `brokerNonce` or closing the live handoff**; Resume must arrive via local `control.sock` on `physicalHostMachineId`.

Operators who explicitly opt into `"postcondition-verified-peer"` allow a pinned peer to submit a device-signed `resumed` decision only when the pending handoff carries an explicit `postcondition` (a missing `postcondition` fails closed with `postcondition_required_for_remote_resume` and falls back to local `control.sock` only). During the blind handoff, `win:desktop` never streams live Chrome URLs, titles, or DOM text over `@vercel/board`; instead, upon receiving the signed remote `resumed` frame, `win:desktop` evaluates `evaluateBrowserHandoffPostcondition` atomically against the originating Chrome page. If the postcondition is unsatisfied, `win:desktop` returns `postcondition_unsatisfied` **without consuming `brokerNonce` or closing the live handoff** so the operator can finish sign-in and retry. Operators enabling `"postcondition-verified-peer"` should prefer `url_matches` over `origin_matches` whenever a login page shares an origin with the authenticated landing route, and the peer UI requires explicit confirmation that sign-in was completed on `physicalHostMachineId`.

### 4. Unified Low-Noise Interrupt Tray projection

Extend Workbench's RFC 0011 `PlanSource` aggregation model with a **Fleet Interrupt Projection** fed by owner-verified `noSync` streams from `desktop/control` and `exec/rpc` (while RFC 0011 `plans/control` stays strictly local-only on `control.sock` in RFC 0013 v1; remote `"plan-decision"` scope and delegated-worker mid-turn `attention-request` convergence remain follow-up work under [Future Possibilities](#future-possibilities)). Additive `PlanInboxItem` fields in `@gladeai/glade-board-protocol/plan` extend `kind` with `'exec-challenge'` and `PlanAuthorityKind` (`authorityKind`) with `'peer-device-signed'` alongside `'local-control-sock'` and `'external-link-out'`.

| Event Class | Tray Tier | Badge / Auto-Open | Allowed Actions from Peer Device |
| --- | --- | --- | --- |
| Physical browser `handoff` (Touch ID / passkey / SSO) | Tier 1 (`live-blocking`) | Pinned, auto-opens with **`Physical screen: <machine>`** banner | `Deny` / `Revoke` from any peer; `Resume` local-only on `physicalHostMachineId` by default (opt-in `handoff_resume = "postcondition-verified-peer"` requires verified postcondition) |
| Remote `glade-desktop` `expand` request | Tier 1 (`live-blocking`) | Pinned, calm badge | `Approve` / `Approve & remember` (device-signed) / `Deny` |
| Out-of-envelope `glade-exec.challenge@1` | Tier 1 (`live-blocking`) | Pinned, calm badge | `Approve once` / `Approve & remember` (device-signed) / `Deny` |
| Credential unlock / `auth_required` reconnect | Tier 2 (`pending-plan`) | Calm count badge, never auto-opens | Inspect & reconnect on owning host |
| RFC 0011 `Proposed Plan` / template re-approval | Tier 2 (`pending-plan`) | Calm count badge, never auto-opens | Local `control.sock` confirmation on owning host in v1 (read-only cross-machine visibility) |
| In-envelope `remote_exec` command | None (audit ledger only) | **Zero badge, zero toast** | N/A |
| Ephemeral read-only browser verification (standing origin) | None (active strip only) | **Zero badge, zero toast** | `Stop / Revoke` if inspected |

Every cross-machine card preserves RFC 0011's three visual invariants—**Verified Principal Header** (explicitly naming both originating and target machines), **Two-Part Seal**, and **4-part `Intent` / `Work` / `Access` / `Enforcement` grammar**—with untrusted agent prose visually fenced from broker-verified `argv` or origin lists.

## Drawbacks

Introducing Ed25519 device keys in OS Keychain and Windows DPAPI alongside pinned `[[devices.trusted_peers]]` tables adds a real enrollment, rotation, and lost-device revocation lifecycle that `local-only` never needed. If pairing feels clunky, operators will avoid opting in; if revocation is sloppy, a lost laptop remains an approval authority until removed.

The supervisor and protocol state machines also grow meaningfully. Supporting `glade-exec.*@1` on `exec/rpc`, cross-machine challenge projection, and `DeviceConfirmationProof` verification adds surface area inside `packages/glade-board/src/supervisor.ts` and `desktop-ipc.ts` that must remain fail-closed across macOS, Linux, and Windows.

Hosted `@vercel/board` imposes real transport ceilings as well. It is not a low-latency streaming byte pipe, so remote commands return bounded buffered output rather than interactive PTY streams, and opt-in remote `glade-desktop` sessions must stay coarse enough never to crowd out delegation or session-RPC traffic under the shared `1,500 req/min` team quota. On memory-constrained hosts such as a local Windows VM (`win:vm`), spawning concurrent ephemeral Chromium instances can also put pressure on local builds or test runs if `max_ephemeral_sessions` is set too high or if crash-orphaned temporary directories are not reaped reliably.

Finally, on standard developer machines, `remote_exec` envelopes and `glade-desktop` remain honestly `host-narrowed` rather than hard OS sandboxes. An approved command running under the operator's OS user can still touch whatever that OS user can access until RFC 0011 Slice 2's `scb-sandbox` tier lands.

## Rationale and Alternatives

Three serious architectural alternatives were weighed before settling on this layered design over hosted `@vercel/board`.

### Alternative 1: Direct peer-to-peer mTLS over Tailscale (or WireGuard mesh)

Connecting `mac:workstation`, `win:desktop`, and `win:vm` directly over a private Tailscale tailnet with mutual TLS would deliver sub-10ms round-trip latency, support real-time streaming stdout/stderr and high-frame-rate browser screenshots, remove all pressure on hosted `@vercel/board`'s `1,500 req/min` rate limit, and give strong device identity natively through peer certificates.

The problem is that direct peer-to-peer mTLS breaks `glade-board`'s single-fabric symmetry. Every peer would need always-on mesh networking, firewall and port lifecycle management across corporate networks and local VMs, and a second parallel authentication, audit, and presence stack alongside `@vercel/board`. Hosted `@vercel/board` already handles intermittent laptop sleep and wake, NAT traversal, immutable audit trails, and typed protocol reducers across macOS, Linux, and Windows. Adding device-signed confirmation on top of `@vercel/board` preserves one fabric and one audit model while keeping local-first `glade-desktop` fast enough that most browser loops never touch the network at all.

### Alternative 2: Full-colleague-only delegation (`board_delegate`) for every remote action

Reusing existing `board_delegate` avoids introducing a new `glade-exec.*@1` protocol, `exec/rpc` channel, or `[[remote_exec.envelopes]]` config schema. Every remote action already gets a fenced lease, worktree isolation, and a structured `glade.verdict@1` receipt.

Using an LLM colleague to run `glade-worker doctor --json` or `pnpm test:win`, however, is mismatched in both latency and control. Starting a full harness turn takes tens of seconds to minutes, burns model tokens on deterministic commands, and lacks a lightweight mid-turn `Approve once` / `Approve & remember` loop when a bounded command needs a quick human nod. `board_delegate` remains the right tool for open-ended remote engineering; non-blocking `remote_exec` fills the missing deterministic rung directly underneath it.

### Alternative 3: Transparent per-tool remote browser proxying by default

Running one central browser broker on a single machine and transparently proxying every `browser_*` MCP call across the fleet would yield one uniform code path regardless of which machine runs the lead or worker, eliminating per-OS Chrome setup on secondary machines.

Interactive browser automation is simply too chatty for that model: a single debugging pass easily issues 30–100 `browser_snapshot`, `browser_click`, and `browser_wait_for` calls. Routing every click over hosted `@vercel/board` turns a 20ms loopback call into a multi-hundred-millisecond remote round trip and burns shared team quota (`1,500 req/min`), while also failing whenever the operator wants a Windows-native rendering check or a local loopback server on another host. Local-first native `glade-desktop` on every machine plus explicit opt-in remote targeting gives the fast path by default and cross-machine reachability whenever the task actually needs another host.

### Why device-signed confirmation over hosted Board-side human re-auth

An alternative way to distinguish humans from `profile === null` MCP tools would be requiring hosted `@vercel/board` itself to mint a separate human-only OAuth or WebAuthn session token on every approval click. That would couple `glade-board`'s confirmation loop to server-side Board UI changes and interrupt quick tray clicks with browser redirects. Device-signed confirmation inside `control.sock` ships entirely within `glade-board`'s existing supervisor boundary while remaining easy to simplify or replace during the post-E2E axiom pass if hosted Board later grows native human-only approval tokens.

## Prior Art

Within `glade-board`, this design rests directly on four settled layers. [RFC 0003](0003-board-mediation-and-delegation.md), [RFC 0004](0004-board-protocols.md), and [RFC 0006](0006-session-providers-and-remoting.md) established `@vercel/board` as the sole cross-machine coordination fabric, `defineProtocol` typed frames, and owner-scoped `noSync` RPC (`sessions/rpc`) across macOS and Windows peers. [RFC 0008](0008-lease-bound-desktop-grants-and-human-handoff.md) and [`docs/canon/desktop-grants.md`](../canon/desktop-grants.md) contributed the `DesktopHandoffControlHub` / `control.sock` boundary, `shim.sock` isolation, `PersonaLockHandle`, zero-dependency `RFC 8785` JCS request digesting (`canonicalizeJsonJcs` and `computeDesktopRequestDigest` in `packages/protocol/src/desktop.ts`), single-use `brokerNonce`, and the `DESKTOP_SAME_USER_NARROWING_NOTICE` invariant.

The agent-side guardrails and operator tray come straight from [RFC 0010](0010-agent-mcp-session-tools.md), [RFC 0012](0012-non-linear-session-inspection.md), and [RFC 0011](0011-plans-and-local-automations.md): dedicated non-null agent profiles (`raw.as('session-reader')`), `isOwnerProfileRecord()`, serving-side sliding-window rate limits (`20 req/60s`), `scrubSecretsFromText`, `detectDelegatedWorkerFence()`, Workbench's tiered `PlanSource` tray with its Verified Principal Header, Two-Part Seal, and 4-part Plan grammar, and honest three-tier enforcement (`host-narrowed` | `browser-origin` | `scb-sandbox`). Outside this repository, challenge-bound asymmetric signatures verified against locally pinned peer public keys follow the established WebAuthn / FIDO2 and SSH device-key pattern for proving that a hardware- or OS-protected confirmation surface—not an ambient bearer token—authorized an action.

## Unresolved Questions

All Stage 2 (`accepted`) protocol, custody, schema, and convergence decisions are settled above. One deliberate post-implementation question remains open and gates Stage 3 → Stage 4 (`available` → `recommended`):

### 1. Post-E2E axiom distillation pass (Target: post-E2E, before `recommended`)

Device-signed confirmation over hosted `@vercel/board`, the four-class Interrupt Tray taxonomy, and the split between `remote_exec`, opt-in remote `glade-desktop`, and `board_delegate` are concrete working defaults built for live fleet validation. Once all Slice 2 pieces run end-to-end across a macOS, Windows desktop, and Windows VM fleet, we will run an explicit axiom distillation pass to test whether the trust boundary, approval primitives, and targeting model can collapse into a smaller, even more orthogonal set of invariants without losing operational guarantees. Deferring that pass until after E2E dogfooding prevents premature abstraction from erasing constraints discovered only in live cross-OS use.

## Future Possibilities

**Distributed `locald` dev-server routing across machines.** In cross-OS debugging, editing code and running a local dev server via `locald` on `mac:workstation` while verifying the rendered page in `win:desktop`'s Chrome (or vice versa) currently requires preview URLs or target-local dev servers because `http://localhost:3000` on `win:desktop` does not reach `mac:workstation`'s loopback. RFC 0013 v1 keeps remote browser checks pointed at preview URLs and target-local servers, leaving bounded origin-scoped `locald` tunneling across fleet peers to a dedicated follow-up RFC.

**Remote RFC 0011 `plans/control` decisions and worker `attention-request` convergence.** Once `exec/rpc` and device-signed confirmation are proven in live use alongside ongoing RFC 0011 plan work, `plans/control` can opt into a `"plan-decision"` peer scope with challenge/nonce frames, and interactive mid-turn `attention-request` prompts from delegated workers ([`ideas/plan-board-delegated-approvals.md`](ideas/plan-board-delegated-approvals.md)) can share `DeviceConfirmationProof` and the same Interrupt Tray projection.

**MicroVM enforcement (`scb-sandbox`).** Once RFC 0011 Slice 2's `vercel-labs/guest-sandbox` microVM and Sandbox Credential Binding (`scb-sandbox`) land, `[[remote_exec.envelopes]]` can declare `enforcement = "scb-sandbox"`, upgrading same-user narrowing into hard OS and network-edge containment without changing the `glade-exec.*@1` wire protocol.

**Capability-based routing and opportunistic direct streams.** Combining RFC 0013 with [Capability-Based Harness Targeting and Cross-Machine Top-Level Sessions](ideas/capability-targeting-and-top-level-sessions.md) lets leads ask for *"a Windows ephemeral browser"* or *"a machine with the `billing` persona"* rather than hardcoding `win:desktop`, resolving to a concrete `machineId` before posting `exec/rpc` or `desktop/rpc` frames. If future workloads ever demand live PTY streaming or high-FPS remote browser observation, an optional opportunistic direct transport could accelerate bulk payload streams while keeping `@vercel/board` and device-signed confirmation as the authoritative control and audit plane.
