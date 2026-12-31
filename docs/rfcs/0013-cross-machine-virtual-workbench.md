---
stage: proposal
---

# RFC 0013: Cross-Machine Virtual Workbench

## Summary

This RFC defines the **Single Virtual Workbench** architecture over hosted `@vercel/board`: a personal multi-machine fleet (for example, a primary macOS laptop, a desktop Windows box, and a local Windows VM) where the physical machine an operator sits at no longer dictates which diagnostics they can run, which browser verifications can execute concurrently, or which cross-machine approvals they can confirm.

Four orthogonal layers untangle what earlier single-machine designs left coupled:

1. **Layered hybrid execution:** Native backgrounded `glade-desktop` stays local to every machine so chatty browser loops never pay per-click Board latency or burn shared hosted Board quota (`1,500 req/min`). A new non-blocking **Remote Command RPC** (`glade-exec.*@1` over `exec/rpc`) runs bounded checks against machine-local standing envelopes and escalates out-of-envelope commands with `Approve once` / `Approve & remember`, while opt-in remote `glade-desktop` targeting honestly separates remotely approvable background grants from physical-screen human handoffs.
2. **Concurrent ephemeral browser verification:** Exclusive persistent authenticated personas (`profileTier: 'dedicated'`) stay strictly locked for logged-in state, while a new stateless `profileTier: 'ephemeral'` tier runs concurrent read-only checks without waiting on persistent persona locks.
3. **Unified low-noise Interrupt Tray:** Cross-machine interruptions are reserved strictly for true global or human-only resources—vault unlocks, physical handoffs, time-bounded authority grants, and out-of-envelope command escalations—while routine in-envelope checks and ephemeral verifications execute silently.
4. **Provisional device-signed cross-machine confirmation:** Each supervisor's local confirmation hub (`control.sock`) holds an OS-protected Ed25519 keypair (macOS Keychain / Windows DPAPI) and pins trusted peer public keys locally, closing the `profile === null` human-vs-MCP forgery gap without abandoning hosted `@vercel/board`. Device-signed confirmation is explicitly a **provisional working default** slated for a post-E2E axiom distillation pass after live fleet dogfooding.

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

### North-star axiom and the four-layer split

The design is governed by one north-star axiom:

> **Single Virtual Workbench:** Over hosted `@vercel/board`, the operator works against one coherent personal fleet where the physical machine they sit at does not matter—except where hardware physics genuinely requires a specific screen or authenticator.

Reaching that axiom without sacrificing RFC 0008's security honesty or blowing through hosted Board rate limits requires untangling four distinct concerns that earlier designs left coupled.

#### Layer 1: Layered hybrid execution

Not all remote work has the same interactivity or bandwidth profile, so RFC 0013 splits execution into three complementary tiers rather than forcing every interaction through one transport:

1. **Local-first native `glade-desktop` (default for interactive loops).** Every machine runs its own native, backgrounded `glade-desktop` broker with zero-focus startup (`--no-startup-window` + CDP background window creation) and OS-native handoff window activation (`NSRunningApplication` on macOS, Win32 activation on Windows). Chatty browser loops (`browser_snapshot`, `browser_click`, `browser_type`, `browser_wait_for`) stay local to the machine running the agent, paying sub-millisecond loopback IPC rather than per-click Board round trips and never burning the shared hosted `@vercel/board` team quota (`1,500 req/min`).
2. **Non-blocking Remote Command RPC (`glade-exec.*@1` over `exec/rpc`).** For bounded remote diagnostics and deterministic commands, a lead on Machine A posts a typed request over a dedicated owner-only `noSync` Board channel (`exec/rpc`), modeled directly on `sessions/rpc` ([RFC 0006](0006-session-providers-and-remoting.md) / [RFC 0012](0012-non-linear-session-inspection.md)) and `desktop/control` ([RFC 0008](0008-lease-bound-desktop-grants-and-human-handoff.md)). Machine B's supervisor checks the requested argv against its machine-local standing envelopes in `targets.toml` (honestly labeled `host-narrowed` following [RFC 0011](0011-plans-and-local-automations.md)):
   - **In-envelope commands** execute immediately without spawning an LLM colleague or interrupting the operator, returning scrubbed, byte-bounded stdout/stderr and exit code in seconds.
   - **Out-of-envelope commands** fail closed into an explicit challenge (`glade-exec.challenge@1`) surfaced in the operator's Interrupt Tray with two actions: **`Approve once`** (single-use execution bound to that request digest) or **`Approve & remember`** (execute once and append a validated exact-argv envelope to Machine B's `targets.toml` via `glade-worker`, mirroring how remembered desktop standing grants are persisted today).
3. **Opt-in remote `glade-desktop` targeting.** When a lead on `mac:workstation` specifically needs a browser *on* `win:desktop`—for example, to reproduce a Windows font/ClearType rendering bug, hit a service bound to `win:desktop`'s loopback interface, or inspect an authenticated portal whose dedicated persona lives on `win:desktop`—it explicitly targets `machineId: "win:desktop"`. Remote targeting stays opt-in and draws a hard, honest line between:
   - **Remote-approvable background grants (`expand`, ephemeral checks):** Confirmable from any trusted peer device (`mac:workstation` approving a `win:desktop` grant).
   - **Physical-screen human handoffs (`handoff` for Touch ID, Windows Hello, passkeys, or 1Password autofill):** Hardware-bound authentication physically occurs on the machine displaying Chrome. The Interrupt Tray on `mac:workstation` still alerts the operator immediately, but honestly identifies `win:desktop`'s display as the physical handoff target rather than pretending Touch ID or a local passkey sheet can teleport across machines.

#### Layer 2: Eliminating artificial serialization (persistent vs. ephemeral contexts)

Browser sessions serve two fundamentally different workloads:

| Dimension | Persistent Authenticated Persona (`profileTier: 'dedicated'`) | Ephemeral Read-Only Verification (`profileTier: 'ephemeral'`) |
| --- | --- | --- |
| **Profile storage** | Named or per-project `--userDataDir` under `profile_root` | Fresh `<profile_root>/ephemeral/<grantId>` dir deleted after Chrome exit (with startup orphan sweep) |
| **Locking** | Exclusive `PersonaLockHandle` (`profile-lock.sqlite` `BEGIN EXCLUSIVE`) | **No persona lock**; concurrent across attempts/sessions up to `max_ephemeral_sessions` |
| **Cookies & extensions** | Persistent cookies, platform authenticators, persona extensions (e.g., 1Password) | Clean empty profile (`--use-mock-keychain`, `--disable-extensions`); zero cookies, zero OS keychain access |
| **Origin fence & tools** | CDP `Fetch` `BrowserOriginFence` + 16-tool positive allowlist + non-grantable denylist | Identical CDP `Fetch` `BrowserOriginFence` + 16-tool positive allowlist + non-grantable denylist |
| **Human handoff (`handoff`)** | Supported (blind handoff + clean-page rotation) | **Forbidden** (stateless verification; hitting a login wall returns `auth_required`) |

Separating the two tiers removes artificial serialization immediately. A delegated colleague can hold `win:desktop`'s persistent `billing` persona for an authenticated workflow while a lead on `mac:workstation` runs a concurrent ephemeral check against `http://localhost:3000` on `win:desktop` with zero lock contention and zero risk of leaking or mutating `billing`'s cookies.

#### Layer 3: Unified low-noise Interrupt Tray

[RFC 0011](0011-plans-and-local-automations.md) established Workbench's tiered **Approvals & Plans tray** (`PlanSource` aggregation, Verified Principal Header, Two-Part Seal, and 4-part `Intent` / `Work` / `Access` / `Enforcement` grammar). RFC 0013 extends that same tray across the fleet under a strict attention budget:

> **The Interrupt Tray is reserved exclusively for global or human-only resources.**

Specifically, only four classes of events may interrupt the operator across machines:

1. **Credential / vault unlocks** (e.g., 1Password unlock or `auth_required` reconnect).
2. **Physical human handoffs** (Touch ID, Windows Hello, passkey, MFA, or SSO sign-in walls).
3. **Time-bounded authority grants** (RFC 0008 `expand` origin expansions and new scope requests, plus RFC 0011 single-use `Proposed Plan` escalations).
4. **Out-of-envelope remote command escalations** (`Approve once` / `Approve & remember` on `exec/rpc`).

Routine in-envelope remote commands, read-only ephemeral browser checks against standing origins, and ordinary session reads (`session_list` / `session_read` / `session_search`) execute silently with zero tray badge and zero OS toast. When a cross-machine card *does* appear, its Verified Principal Header explicitly renders the **Target Machine** (`win:desktop`), the **Originating Machine** (`mac:workstation`), and—for browser handoffs—a **Physical Screen** callout naming the machine whose display holds Chrome.

#### Layer 4: Provisional cross-machine trust boundary (device-signed confirmation)

To allow `mac:workstation` to approve a `win:desktop` browser expansion or escalated remote command over hosted `@vercel/board` without re-opening RFC 0008's `profile === null` forgery hole, RFC 0013 separates **Board transport authentication** from **device human-confirmation signing**:

1. **Isolated key custody inside `control.sock`:** Each machine's supervisor confirmation hub (`DesktopHandoffControlHub`, listening on mode-`0600` `control.sock` or per-home Windows named pipe) generates and owns a device-specific **Ed25519 keypair** stored in the OS secret store (macOS Keychain / Windows DPAPI-protected store). Neither `shim.sock`, nor `glade-board mcp`, nor any delegated worker harness ever receives the private key or a handle to `control.sock`.
2. **Explicit local peer pinning:** Each machine pins the public keys of trusted fleet peers in its own machine-local `targets.toml` under `[[devices.trusted_peers]]`, with per-peer scope tags (`desktop-decision`, `remote-exec`), explicit local pairing, key rotation, and one-command local revocation.
3. **Challenge-bound canonical signing:** When `win:desktop` needs confirmation for a browser `expand` or an out-of-envelope remote command, `win:desktop`'s broker mints a fresh single-use `brokerNonce` (`24` random bytes, base64url) and computes the `RFC 8785` JCS SHA-256 `requestDigest`. When the human clicks Approve in Workbench, the loopback inspector, or TTY `glade-board handoff` on `mac:workstation`, `mac:workstation`'s `control.sock` hub signs the canonical confirmation payload `{ scheme, frameSchema, targetMachineId, signerDeviceId, signerMachineId, requestMessageId, requestDigest, brokerNonce, decision, remember, confirmationSurface, decidedAt, expiresAt }` with its OS-protected Ed25519 key and posts the signed decision frame to `@vercel/board`.
4. **Fail-closed verification on the target:** `win:desktop` verifies (a) `isOwnerRecord()` (`by.actor === ownerActor && by.profile === null && from === null && editedAt === null`), (b) `signerDeviceId` is pinned and non-revoked in `win:desktop`'s `targets.toml` with the required scope, (c) the Ed25519 signature validates over the canonical JCS bytes, (d) `brokerNonce` and `requestDigest` match the live pending request (timing-safe, single-use), and (e) `decidedAt` falls within `DESKTOP_DECISION_FRESHNESS_MS` (`2` minutes). Any failure drops the frame with zero execution and writes an audit diagnostic.

**Provisional status:** Device-signed confirmation over hosted `@vercel/board` is intentionally designated a **provisional working default** for Stage 1–2 implementation and live dogfooding. Once all Virtual Workbench slices run end-to-end across a real macOS/Windows fleet, a dedicated post-E2E axiom distillation pass will evaluate whether the trust boundary, Interrupt Tray rules, and remote execution primitives can be distilled into an even smaller set of core axioms (see [Unresolved Questions](#unresolved-questions)).

### Walking through a cross-machine debugging session

Return to the operator sitting at `mac:workstation` in an interactive lead chat debugging a Windows-only layout and service regression in `example/app`. Both `mac:workstation` and `win:desktop` run `glade-board` supervisors connected to the same hosted `@vercel/board`, with `mac:workstation`'s Ed25519 device public key pinned in `win:desktop`'s `targets.toml`.

```mermaid
sequenceDiagram
    participant Lead as Lead Agent (mac:workstation)
    participant MacHub as control.sock Hub + Keychain (mac:workstation)
    participant Board as Hosted @vercel/board (exec/rpc & desktop/control)
    participant WinSup as Supervisor + Broker (win:desktop)
    participant WinUI as Chrome / OS (win:desktop)

    Note over Lead,WinSup: 1. Ordinary in-envelope remote diagnostic (silent, ~300ms)
    Lead->>Board: glade-exec.request@1 (exec/rpc, profile: remote-exec, argv: [glade-worker, doctor, --json])
    WinSup->>WinSup: Match [[remote_exec.envelopes]] "win-doctor" -> allowed
    WinSup->>WinUI: Run bounded argv (no shell interpolation, scrubbed output)
    WinSup->>Board: glade-exec.result@1 (exitCode: 0, stdout)
    Board-->>Lead: Return result (zero LLM colleague, zero Interrupt Tray noise)

    Note over Lead,WinSup: 2. Concurrent ephemeral check + out-of-envelope escalation
    par Ephemeral check while `billing` persona is locked
        Lead->>Board: remote desktop ephemeral check http://localhost:3000
        WinSup->>WinUI: Launch temp-dir Chrome (no PersonaLockHandle) + CDP Fetch fence
        WinSup-->>Lead: Layout snapshot (temp profile deleted on exit)
    and Out-of-envelope service restart
        Lead->>Board: glade-exec.request@1 (argv: [pnpm, run, dev:restart])
        WinSup->>WinSup: No matching envelope -> mint brokerNonce + JCS requestDigest
        WinSup->>Board: glade-exec.challenge@1 (exec/rpc, noSync)
        Board-->>MacHub: Project card into mac:workstation Interrupt Tray
        Note over MacHub: Operator clicks "Approve once" (or "Approve & remember")
        MacHub->>MacHub: Sign JCS payload with OS Keychain Ed25519 device key
        MacHub->>Board: glade-exec.decision@1 (signed, profile === null)
        WinSup->>WinSup: Verify isOwnerRecord + pinned peer Ed25519 + brokerNonce + freshness
        WinSup->>WinUI: Execute once, write WAL audit
        WinSup->>Board: glade-exec.result@1
    end

    Note over Lead,WinSup: 3. Forged MCP approval attempt (fail-closed)
    Lead->>Board: Forged glade-exec.decision@1 (profile === null, unsigned / wrong key)
    WinSup->>WinSup: Ed25519 verification fails -> reject, zero execution, audit diagnostic
```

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

**Prompt-injected MCP forgery attempt.** Suppose a compromised or prompt-injected tool running inside the lead's MCP environment on `mac:workstation` tries to bypass the Interrupt Tray by posting a forged `glade-desktop.decision@1` or `glade-exec.decision@1` directly onto hosted `@vercel/board` using the owner's `profile === null` Board token. Because the MCP process has no access to `control.sock` or `mac:workstation`'s Keychain-protected Ed25519 private key, its frame is either unsigned or signed by an unpinned key. Because decision idempotency keys carry a signer-generated unique suffix, the forged frame cannot even squat the real human's idempotency key: `win:desktop` rejects and audits the invalid frame without consuming `brokerNonce`, executes nothing, and keeps the challenge open for the operator's legitimate signed click.

**Physical-screen SSO / passkey wall.** Suppose the lead later opens an authenticated remote browser session on `win:desktop` (using a `dedicated` persona) that redirects to an SSO passkey prompt. `win:desktop` suspends the broker session and posts `glade-desktop.request@1` (`kind: 'handoff'`). `mac:workstation`'s Interrupt Tray raises the alert immediately so the operator knows why the agent paused, displaying **`Physical screen required on win:desktop`**. Under the default `handoff_resume = "physical-host-only"` policy, remote Resume is disabled: the operator either completes the passkey prompt and clicks Resume locally on `win:desktop`, or clicks **Deny** from `mac:workstation` to end the check cleanly as `declined` without walking over.

## Reference-Level Explanation

Because this is a Stage 1 proposal, the contracts below specify the normative security invariants, protocol topology, config surface, and working defaults; exact JSON Schema field bounds and wire error enums will be finalized during Stage 2 (`accepted`) review.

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

#### Key custody and `control.sock` isolation

- Each machine's signing keypair is an **Ed25519** key generated locally by the supervisor / CLI enrollment command and stored in an OS-protected keystore:
  - **macOS:** Login Keychain item scoped to the user's `glade-board` service (`kSecAttrAccessibleWhenUnlockedThisDeviceOnly`, non-exportable where supported). Because unsigned or frequently rebuilt developer binaries trigger macOS Keychain ACL prompts on every rebuild, Stage 2 implementation must either ship a consistently signed `glade-worker` binary/helper or adopt the macOS Data Protection Keychain strategy so routine upgrades do not degrade into password-prompt fatigue.
  - **Windows:** DPAPI-protected blob (`CryptProtectData` with `CRYPTPROTECT_LOCAL_MACHINE` disabled, i.e., current-user scope) stored under a mode-restricted local state directory.
- Signing runs strictly inside the supervisor's `control.sock` process boundary (`DesktopHandoffControlHub` in `packages/glade-board/src/desktop-ipc.ts`). `shim.sock`, `glade-board mcp`, and delegated worker subprocesses never receive the private key, keystore handles, or `control.sock` access.
- On the signing machine, triggering a signature still requires one of the existing human-facing local confirmation surfaces (`workbench-local`, `inspector-local` with per-server loopback token, or interactive-TTY `cli-local`).

#### Canonical signed payload, anti-squatting idempotency, and fail-closed verification

Any remotely confirmed decision (an additive `glade-desktop.decision@1` / `@2` field or `glade-exec.decision@1`) carries a `deviceProof` object using consistent past-tense decisions (`'approved' | 'denied'` for `expand` and `remote_exec`; `'resumed' | 'denied'` for `handoff`) plus an explicit domain separator and `remember` binding:

```ts
export interface DeviceConfirmationProof {
  readonly scheme: 'ed25519-jcs-v1'
  readonly frameSchema: 'glade-desktop.decision@1' | 'glade-exec.decision@1'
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

**Anti-squatting decision idempotency keys:** Because a compromised `profile === null` MCP process could otherwise post an unsigned or bad-key decision using a predictable key like `exec-dec:<requestMessageId>:<brokerNonce>` and cause `@vercel/board` idempotency deduplication to swallow the real human's later signed decision, peer-signed decision frames MUST include a signer-generated unique `decisionId`:

- Remote command decisions: `exec-dec:<requestMessageId>:<signerDeviceId>:<decisionId>`
- Peer-signed desktop decisions: `desktop-dec:<requestMessageId>:<signerDeviceId>:<decisionId>`

The target supervisor scans candidate decision frames for each pending `requestMessageId`, ignores and audits any frame that fails verification **without consuming `brokerNonce`**, and atomically consumes `brokerNonce` only after all verification steps succeed.

Verification on the target machine executes in strict order and fails closed on the first violation:

1. **Board record authenticity:** Verify `isOwnerRecord(msg, ownerActor)` with `requirePerson: true` (`by.actor === ownerActor && by.profile === null && from === null && editedAt === null && deleted === false`).
2. **Mode & domain-separator gate:** Confirm target `[desktop].confirmation === 'device-signed'` (or `[remote_exec]` allows device-signed escalations) and verify `deviceProof.frameSchema` matches the exact Board block schema being verified (preventing cross-protocol signature replay). When `confirmation === 'local-only'`, remote Board decision frames are ignored completely.
3. **Target binding:** Verify `targetMachineId === localMachineId`.
4. **Live pinned-peer & revocation lookup:** Inspect live/reloaded `targets.toml` state for `signerDeviceId` under `[[devices.trusted_peers]]` so setting `revoked = true` fails closed immediately without restarting `glade-board up`. Reject if absent, `revoked === true`, `machine_id` mismatches `signerMachineId`, or the required scope (`desktop-decision` / `remote-exec`) is missing.
5. **Cryptographic verification:** Recompute `canonicalizeJsonJcs(proofPayloadWithoutSignature)` using `@gladeai/glade-board-protocol/desktop`'s `RFC 8785` serializer and verify the Ed25519 signature against the pinned public key. Also confirm `deviceProof.decision` and `deviceProof.remember` match the outer decision frame fields verbatim (preventing a signed one-time `approved` from being promoted to `Approve & remember`).
6. **Challenge & freshness binding:** Parse `decidedAt` and `expiresAt` as strict ISO-8601 UTC timestamps (rejecting `NaN` or non-UTC formats); verify `0 < (expiresAtMs - decidedAtMs) <= DESKTOP_DECISION_FRESHNESS_MS` (`2` minutes), `nowMs <= expiresAtMs`, and `|nowMs - decidedAtMs| <= DESKTOP_DECISION_FRESHNESS_MS`. Look up the live in-memory pending request by `requestMessageId`; verify timing-safe equality of `brokerNonce` and `requestDigest` and confirm the request has not expired or settled.
7. **Live lease, handoff-resume policy, & atomic consumption:** For lease-bound desktop grants, verify `heldRenew()`. For remote `handoff` `resumed` decisions, enforce `[desktop].handoff_resume` and `evaluateBrowserHandoffPostcondition` **before** consuming `brokerNonce` (see §3). Only once every check passes does the broker atomically consume `brokerNonce` and apply the decision.

Honesty invariant: On a standard same-user developer workstation, `DESKTOP_SAME_USER_NARROWING_NOTICE` still applies on both peers. Device signing closes the **Board credential forgery boundary** (`profile === null` MCP tools or compromised remote peers without a pinned key) and raises the bar against casual secret theft via OS keystores; hard OS containment of same-user shell processes remains the responsibility of RFC 0011's `scb-sandbox` tier.

### 2. Non-blocking Remote Command RPC (`glade-exec.*@1` over `exec/rpc`)

#### Channel isolation, protocol compatibility, and frames

Remote Command RPC uses a dedicated owner-only channel `EXEC_RPC_CHANNEL = 'exec/rpc'` and a separate [RFC 0004](0004-board-protocols.md) `defineProtocol` namespace `glade-exec` (`version: 1`), leaving `glade@1` and `glade-plan@1` untouched. (By contrast, `glade-desktop` receives additive extensions for `deviceProof` and `profileTier: 'ephemeral'`; Stage 2 will check whether existing pre-registered `@vercel/board` `glade-desktop.*@1` schemas with strict `additionalProperties: false` require publishing `glade-desktop.decision@2` / `glade-desktop.grant@2` while keeping `@1` readable in reducers.) Every `glade-exec.*@1` frame is posted with `noSync: true`.

| Frame Schema | Posted By | Idempotency Key | Authoritative Meaning |
| --- | --- | --- | --- |
| `glade-exec.request@1` | Caller lead or owner CLI via `raw.as('remote-exec')` | `exec-req:<requestId>` | Bounded remote command request: `requestId`, `targetMachineId`, `project`, `argv: readonly string[]`, optional `cwdRel` (repo-relative, canonical `is_inside_root` verified), optional `env` (strictly matched against envelope `env_allowlist`), `timeoutSeconds`, `reason` (untrusted prose), `requestedAt`, `expiresAt`. |
| `glade-exec.challenge@1` | Target supervisor (`profile === null`) | `exec-chal:<requestMessageId>` | Emitted when a request does not match a standing envelope and escalation is enabled. Carries `requestMessageId`, `RFC 8785` JCS `requestDigest`, single-use `brokerNonce`, verified target `project`/`argv`/`cwdRel`/`env`/`timeoutSeconds`, `enforcement: 'host-narrowed'`, and `expiresAt` (max `5` minutes). |
| `glade-exec.decision@1` | Confirming peer `control.sock` hub (`profile === null`) | `exec-dec:<requestMessageId>:<signerDeviceId>:<decisionId>` | Locally confirmed or device-signed human decision (`decision: 'approved' \| 'denied'`, `remember: boolean`) carrying `DeviceConfirmationProof`. |
| `glade-exec.result@1` | Target supervisor (`profile === null`) | `exec-res:<requestMessageId>` | Terminal execution outcome: `status` (`ok` \| `non_zero` \| `timed_out` \| `refused` \| `denied` \| `canceled` \| `offline`), optional `exitCode`, `durationMs`, `envelopeId` (`null` if escalated), scrubbed & byte-bounded `stdout`/`stderr`, `truncated` boolean, and `auditDigest`. |
| `glade-exec.cancel@1` | Caller (`raw.as('remote-exec')`) or owner (`profile === null`) | `exec-cancel:<requestMessageId>` | Best-effort fail-safe cancellation of a pending challenge or running process group (`SIGTERM` → `SIGKILL` on Unix; `taskkill /T /F /PID` on Windows, reusing `subprocess.ts`). Requires no `DeviceConfirmationProof` because cancellation only aborts or narrows execution. |

**Canonical `requestDigest` and escalation `env` binding:** For `glade-exec.*@1`, `requestDigest` is the lowercase 64-char SHA-256 hex digest of `canonicalizeJsonJcs({ targetMachineId, project, argv, cwdRel, env, timeoutSeconds })` (omitting untrusted `reason` prose and transport timestamps so the digest binds exact execution semantics). Out-of-envelope escalations either require empty `env` (the recommended default) or must surface every requested `env` key/value verbatim in the Interrupt Tray's Verified Principal Header and bind them inside `requestDigest`.

#### Delegated-worker fencing and rate limits

- **Profile separation:** Both interactive `glade-board mcp` servers and the owner CLI post `glade-exec.request@1` through `raw.as('remote-exec')`, verified on the target via `isOwnerProfileRecord(msg, owner, 'remote-exec')` (paralleling RFC 0010's `session-reader`). `glade-exec.cancel@1` accepts either `isOwnerRecord(msg, ownerActor)` or `isOwnerProfileRecord(msg, owner, 'remote-exec')` so either the caller or a human operator can abort a pending or running command without needing a device signature.
- **Delegated-worker fencing:** Any MCP process matching `detectDelegatedWorkerFence()` hides `remote_exec` from `tools/list` and rejects direct calls with `{ status: 'refused', code: 'delegated_worker_fenced' }`.
- **Serving-side rate limit:** Each target supervisor enforces an in-memory sliding-window rate limit (working default `20 req/60s`, matching `sessions/rpc`) and a concurrency cap (working default `2` concurrent remote commands per machine) so a runaway loop cannot saturate a peer or the shared `1,500 req/min` hosted Board quota.
- **Output scrubbing and bounds:** Both `stdout` and `stderr` pass through `scrubSecretsFromText` (`packages/protocol/src/session-secrets.ts`) before truncation to `max_output_bytes` (working default `16_384` bytes combined, staying safely under MCP host inline spill cliffs).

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

Key safety invariants:

1. **No shell interpolation and normalized denylist:** Envelopes match structured `argv` arrays executed directly via `execFile` (`shell: false`). When `allow_extra_args = true`, `glade-worker` normalizes `argv_prefix[0]` by taking its lowercase basename with directory components and Windows executable suffixes (`.exe`, `.cmd`, `.bat`) stripped, and rejects general shells, inline interpreters, and command wrappers—including `sh`, `bash`, `zsh`, `fish`, `cmd`, `powershell`, `pwsh`, `env`, `wsl`, `node`, `python`, `python3`, `ruby`, `perl`, and `osascript`—to prevent trivial envelope escape via extra arguments.
2. **Exact-argv `Approve & remember`:** Choosing `Approve & remember` (`decision: 'approved', remember: true`, bound inside `DeviceConfirmationProof`) appends a new `[[remote_exec.envelopes]]` entry on the target machine via `glade-worker`'s atomic TOML validator/writer pinning `project`, exact `argv`, exact `cwd_rel`, `allow_extra_args = false`, and `env_allowlist = []`. It never synthesizes wildcard envelopes or persists caller-supplied environment overrides automatically.
3. **Audit WAL:** Every in-envelope run, escalation challenge, decision (including rejected/forged candidates), and result is fsynced to a mode-`0600` local audit WAL on the target machine before returning.

### 3. Local-first & opt-in remote `glade-desktop` and ephemeral verification contexts

#### Extending `BrowserProfileTier` (`'dedicated' | 'ephemeral'`)

Extend `BrowserProfileTier` in `packages/protocol/src/desktop.ts` from `'dedicated'` to:

```ts
export type BrowserProfileTier = 'dedicated' | 'ephemeral'
```

- **`'dedicated'` (existing behavior):** Resolves `<profile_root>/personas/<slug>` (or `projects/<slug>`), acquires `acquirePersonaLock()` (`PersonaLockHandle` SQLite `BEGIN EXCLUSIVE` lock), preserves cookies and persona extensions, and supports blind human handoff (`kind: 'handoff'`).
- **`'ephemeral'` (new concurrent tier):**
  - **Concurrency scope:** Multiple ephemeral sessions may run concurrently **across distinct attempts or lead sessions** alongside active `'dedicated'` persona sessions, while preserving RFC 0008's invariant that any single attempt holds at most one live grant at a time.
  - **Standing policy opt-in:** `[[desktop.standing_grants]]` accepts `profile_tier = "ephemeral"` to authorize silent ephemeral checks against listed `allowed_origins` and **forbids setting `profile`** on ephemeral standing grants (validated fail-closed by `crates/glade-worker/src/config.rs`).
  - **Isolated directory lifecycle & orphan reaping:** Allocates a fresh mode-`0700` directory under `<profile_root>/ephemeral/<grantId>` (recording a diagnostic `owner.json` PID file), does **not** acquire `PersonaLockHandle`, awaits full Chrome process exit with bounded Windows file-handle retry before removing the directory in `finally`, and runs a `supervisor.ts` startup sweep to reap dead-PID orphan directories under `<profile_root>/ephemeral/` after crashes.
  - **Resource cap:** Enforces a machine-local concurrency cap (`[desktop].max_ephemeral_sessions`, working default `2`, max `4`) to protect VM memory and CPU; requests beyond the cap fail fast with `ephemeral_capacity_exceeded`.
  - **Strict credential & extension isolation:** Launches Chrome with `--use-mock-keychain` (on macOS, preventing access to OS Keychain passkeys, passwords, or client TLS certificates), `--disable-extensions`, `downloadPolicy: 'disabled'`, zero inherited cookies, and the exact same browser-level CDP `Fetch` `BrowserOriginFence`, 16-tool positive allowlist, and permanent non-grantable denylist as `'dedicated'`.
  - **No interactive handoff:** Rejects `desktop_request(kind: 'handoff')` with `handoff_unsupported_for_ephemeral` so stateless background verifications never pop sign-in windows; if a page redirects to a login wall, the caller receives the structured `origin_denied` provenance (`server-3xx-from-allowed`) and handles it cleanly as `auth_required`.

#### Local-first default, opt-in remote `desktop/rpc`, and physical-screen handoff rules

- **Default remains local:** An omitted `machineId` always targets the local machine's zero-focus `glade-desktop` broker over loopback `shim.sock`. Interactive multi-step browser loops never consume hosted Board round trips by default.
- **Opt-in remote targeting (`desktop/rpc`):** When a lead passes an explicit remote `machineId` (for example, `win:desktop`), the local supervisor proxies bounded browser tool calls over a dedicated `noSync` channel `DESKTOP_RPC_CHANNEL = 'desktop/rpc'` via `raw.as('remote-desktop')`, isolated from `desktop/control` so browser observation/actuation traffic never shares an audit stream with grant lifecycle frames. Target supervisors enforce `isOwnerProfileRecord(msg, owner, 'remote-desktop')`, `detectDelegatedWorkerFence()`, and strict per-session call/rate caps (protecting the shared `1,500 req/min` hosted Board quota).
- **Physical-screen boundary invariant (`[desktop].handoff_resume`):**
  - `kind: 'expand'` requests on a remote machine **may** be confirmed via `device-signed` from a pinned peer (`mac:workstation` approving `win:desktop`), updating `BrowserOriginFence` in place.
  - `kind: 'handoff'` requests **always** declare `physicalHostMachineId` in the Interrupt Tray snapshot. Any trusted peer may **deny** or **revoke** the grant remotely (`decision: 'denied'`).
  - Remote **Resume** (`decision: 'resumed'`) is governed independently by `[desktop].handoff_resume`:
    - **`"physical-host-only"` (default):** Remote `resumed` frames are rejected fail-closed with `physical_host_required` **without consuming `brokerNonce` or closing the live handoff**; Resume must arrive via local `control.sock` on `physicalHostMachineId`.
    - **`"postcondition-verified-peer"` (explicit opt-in):** A pinned peer may submit a device-signed `resumed` decision only when the pending handoff carries an explicit `postcondition` (a missing `postcondition` fails closed with `postcondition_required_for_remote_resume` and falls back to local `control.sock` only). During the blind handoff, `win:desktop` **never streams live Chrome URLs, titles, or DOM text over `@vercel/board`**; instead, on receipt of the signed remote `resumed` frame, `win:desktop` evaluates `evaluateBrowserHandoffPostcondition` atomically against the originating Chrome page. If the postcondition is unsatisfied, `win:desktop` returns `postcondition_unsatisfied` **without consuming `brokerNonce` or closing the live handoff** so the operator can finish sign-in and retry. Operators enabling `"postcondition-verified-peer"` should prefer `url_matches` over `origin_matches` whenever a login page shares an origin with the authenticated landing route, and the peer UI requires explicit confirmation that sign-in was completed on `physicalHostMachineId`.

### 4. Unified Low-Noise Interrupt Tray projection

Extend Workbench's RFC 0011 `PlanSource` aggregation model with a **Fleet Interrupt Projection** fed by owner-verified `noSync` streams from `desktop/control` and `exec/rpc` (while RFC 0011 `plans/control` stays strictly local-only on `control.sock` in Stage 1; see [Unresolved Questions](#5-convergence-with-stage-0-ideas-and-rfc-0011-plantemplate)). Additive `PlanInboxItem` fields in `@gladeai/glade-board-protocol/plan` extend `kind` with `'exec-challenge'` and `PlanAuthorityKind` (`authorityKind`) with `'peer-device-signed'` alongside `'local-control-sock'` and `'external-link-out'`.

| Event Class | Tray Tier | Badge / Auto-Open | Allowed Actions from Peer Device |
| --- | --- | --- | --- |
| Physical browser `handoff` (Touch ID / passkey / SSO) | Tier 1 (`live-blocking`) | Pinned, auto-opens with **`Physical screen: <machine>`** banner | `Deny` / `Revoke` from any peer; `Resume` local-only on `physicalHostMachineId` by default (opt-in `handoff_resume = "postcondition-verified-peer"` requires verified postcondition) |
| Remote `glade-desktop` `expand` request | Tier 1 (`live-blocking`) | Pinned, calm badge | `Approve` / `Approve & remember` (device-signed) / `Deny` |
| Out-of-envelope `glade-exec.challenge@1` | Tier 1 (`live-blocking`) | Pinned, calm badge | `Approve once` / `Approve & remember` (device-signed) / `Deny` |
| Credential unlock / `auth_required` reconnect | Tier 2 (`pending-plan`) | Calm count badge, never auto-opens | Inspect & reconnect on owning host |
| RFC 0011 `Proposed Plan` / template re-approval | Tier 2 (`pending-plan`) | Calm count badge, never auto-opens | Local `control.sock` confirmation on owning host in Stage 1 (read-only cross-machine visibility) |
| In-envelope `remote_exec` command | None (audit ledger only) | **Zero badge, zero toast** | N/A |
| Ephemeral read-only browser verification (standing origin) | None (active strip only) | **Zero badge, zero toast** | `Stop / Revoke` if inspected |

Every cross-machine card preserves RFC 0011's three visual invariants—**Verified Principal Header** (explicitly naming both originating and target machines), **Two-Part Seal**, and **4-part `Intent` / `Work` / `Access` / `Enforcement` grammar**—with untrusted agent prose visually fenced from broker-verified `argv` or origin lists.

## Drawbacks

- **Key lifecycle and fleet pairing overhead:** Introducing Ed25519 device keys in OS Keychain / Windows DPAPI plus pinned `[[devices.trusted_peers]]` tables adds an enrollment, rotation, and lost-device revocation lifecycle that `local-only` did not need. If pairing is clunky, operators will avoid opting in; if revocation is sloppy, a lost laptop becomes a lingering approval authority.
- **Protocol and supervisor surface area:** Adding `glade-exec.*@1` on `exec/rpc`, cross-machine challenge projection, and `DeviceConfirmationProof` verification increases the state machine complexity in `packages/glade-board/src/supervisor.ts` and `desktop-ipc.ts`.
- **Hosted Board latency and quota ceiling:** Hosted `@vercel/board` is not a low-latency streaming byte pipe. Remote commands return bounded buffered output rather than interactive PTY streams, and opt-in remote `glade-desktop` sessions must be kept coarse and intentional so they never crowd out delegation or session-RPC traffic under the shared `1,500 req/min` team quota.
- **VM resource pressure from ephemeral Chrome instances:** Spawning concurrent temporary Chromium processes on a memory-constrained Windows VM (`win:vm`) can degrade build or test performance if `max_ephemeral_sessions` is set too high or if orphaned temp directories are not reaped cleanly on crashes.
- **Same-user narrowing remains an honest limit:** On standard developer machines, `remote_exec` envelopes and `glade-desktop` remain `host-narrowed` rather than hard OS sandboxes; an approved command running under the operator's OS user can still touch whatever that OS user can access until RFC 0011 Slice 2's `scb-sandbox` tier lands.

## Rationale and Alternatives

Three serious architectural alternatives were weighed before settling on this layered design over hosted `@vercel/board`.

### Alternative 1: Direct peer-to-peer mTLS over Tailscale (or WireGuard mesh)

**Strongest case for it:** Connecting `mac:workstation`, `win:desktop`, and `win:vm` directly over a private Tailscale tailnet with mutual TLS delivers sub-10ms round-trip latency, supports real-time streaming stdout/stderr and high-frame-rate browser screenshots, removes all pressure on hosted `@vercel/board`'s `1,500 req/min` rate limit, and gives strong device identity natively through peer certificates.

**What tips the decision:** Direct peer-to-peer mTLS breaks `glade-board`'s single-fabric symmetry. Every peer would need always-on mesh networking, firewall/port lifecycle management across corporate networks and local VMs, and a second parallel authentication, audit, and presence stack alongside `@vercel/board`. Hosted `@vercel/board` already handles intermittent laptop sleep/wake, NAT traversal, immutable audit trails, and typed protocol reducers across macOS, Linux, and Windows. Adding device-signed confirmation on top of `@vercel/board` preserves one fabric and one audit model while keeping local-first `glade-desktop` fast enough that most browser loops never touch the network at all.

### Alternative 2: Full-colleague-only delegation (`board_delegate`) for every remote action

**Strongest case for it:** Reusing existing `board_delegate` avoids introducing a new `glade-exec.*@1` protocol, `exec/rpc` channel, or `[[remote_exec.envelopes]]` config schema. Every remote action already gets a fenced lease, worktree isolation, and a structured `glade.verdict@1` receipt.

**What tips the decision:** Using an LLM colleague to run `glade-worker doctor --json` or `pnpm test:win` is fundamentally mismatched in both latency and control. Starting a full harness turn takes tens of seconds to minutes, burns LLM tokens on deterministic commands, and lacks a lightweight mid-turn `Approve once` / `Approve & remember` loop when a bounded command needs a quick human nod. `board_delegate` remains the right tool for open-ended remote engineering; non-blocking `remote_exec` fills the missing deterministic rung directly underneath it.

### Alternative 3: Transparent per-tool remote browser proxying by default

**Strongest case for it:** Running one central browser broker on a single machine and transparently proxying every `browser_*` MCP call across the fleet would yield one uniform code path regardless of which machine runs the lead or worker, eliminating per-OS Chrome setup on secondary machines.

**What tips the decision:** Interactive browser automation is intensely chatty—a single debugging pass easily issues 30–100 `browser_snapshot`, `browser_click`, and `browser_wait_for` calls. Routing every click over hosted `@vercel/board` turns a 20ms loopback call into a multi-hundred-millisecond remote round trip and burns shared team quota (`1,500 req/min`), while also failing whenever the operator wants a Windows-native rendering check or a local loopback server on another machine. Local-first native `glade-desktop` on every machine plus explicit opt-in remote targeting gives the fast path by default and cross-machine reachability whenever the task actually needs another host.

### Why device-signed confirmation over hosted Board-side human re-auth

An alternative way to distinguish humans from `profile === null` MCP tools would be requiring hosted `@vercel/board` itself to mint a separate human-only OAuth or WebAuthn session token on every approval click. That would couple `glade-board`'s confirmation loop to server-side Board UI changes and interrupt quick tray clicks with browser redirects. Device-signed confirmation inside `control.sock` ships entirely within `glade-board`'s existing supervisor boundary while remaining easy to simplify or replace during the post-E2E axiom pass if hosted Board later grows native human-only approval tokens.

## Prior Art

- **[RFC 0003](0003-board-mediation-and-delegation.md), [RFC 0004](0004-board-protocols.md), and [RFC 0006](0006-session-providers-and-remoting.md):** Established `@vercel/board` as the sole cross-machine coordination fabric, `defineProtocol` typed frames, and owner-scoped `noSync` RPC (`sessions/rpc`) across macOS and Windows peers.
- **[RFC 0008](0008-lease-bound-desktop-grants-and-human-handoff.md) and [`docs/canon/desktop-grants.md`](../canon/desktop-grants.md):** Established the `DesktopHandoffControlHub` / `control.sock` boundary, `shim.sock` isolation, `PersonaLockHandle`, `RFC 8785` JCS request digesting (`canonicalizeJsonJcs` / `computeDesktopRequestDigest`), single-use `brokerNonce`, and the honest `DESKTOP_SAME_USER_NARROWING_NOTICE` invariant.
- **[RFC 0010](0010-agent-mcp-session-tools.md) and [RFC 0012](0012-non-linear-session-inspection.md):** Established dedicated non-null agent profiles (`raw.as('session-reader')`), `isOwnerProfileRecord()`, serving-side sliding-window rate limits (`20 req/60s`), `scrubSecretsFromText`, and `detectDelegatedWorkerFence()`.
- **[RFC 0011](0011-plans-and-local-automations.md):** Established the tiered Approvals & Plans tray (`PlanSource`), Verified Principal Header, Two-Part Seal, 4-part Plan grammar, and honest three-tier enforcement (`host-narrowed` | `browser-origin` | `scb-sandbox`).
- **WebAuthn / FIDO2 challenge-response and SSH device keys:** Challenge-bound asymmetric signatures (`brokerNonce` + canonical digest) verified against locally pinned peer public keys are a well-understood pattern for proving that a specific hardware/OS-protected confirmation surface—not an ambient API bearer token—authorized an action.
- **JSON Canonicalization Scheme (`RFC 8785` / JCS):** Deterministic canonical JSON serialization already implemented with zero external dependencies in `packages/protocol/src/desktop.ts`.

## Unresolved Questions

### 1. Post-E2E axiom distillation pass

Device-signed confirmation over hosted `@vercel/board`, the four-class Interrupt Tray taxonomy, and the split between `remote_exec`, opt-in remote `glade-desktop`, and `board_delegate` are deliberately concrete **provisional working defaults**. Once all slices are implemented and dogfooded live end-to-end across a macOS + Windows + VM fleet, we should run an explicit axiom distillation pass to test whether the trust boundary, approval primitives, and targeting model can collapse into a smaller, even more orthogonal set of invariants without losing real operational guarantees. Deferring that pass until after E2E validation prevents premature abstraction from erasing constraints discovered only in live cross-OS use.

### 2. Distributed `locald` dev-server routing across machines

In cross-OS debugging, a very common workflow is editing code and running a local development server via `locald` (the repository's local dev-server supervisor configured by `locald.toml`) on `mac:workstation` while verifying the rendered page in `win:desktop`'s Chrome (or vice versa). Today, `http://localhost:3000` on `win:desktop` cannot reach a server bound to `mac:workstation`'s loopback without ad-hoc SSH tunnels or reverse-proxy scripts. Stage 2 or a follow-up RFC needs to decide whether `glade-board` should integrate with `locald` / a bounded origin-scoped tunnel, or keep remote browser checks pointed at preview URLs / target-local dev servers until a clean transport primitive exists.

### 3. Key enrollment UX and lost-device revocation ergonomics

Pinning peer Ed25519 public keys in `targets.toml` is simple to verify fail-closed, but the day-one UX matters: how should an operator pair `mac:workstation`, `win:desktop`, and `win:vm` without copy-pasting raw base64 keys or trusting an unauthenticated Board announcement? Candidates include a short-lived out-of-band SAS (Short Authentication String) pairing flow (`glade-board device pair` displaying a 6-word or 6-digit confirmation code on both local TTYs/Workbench windows) paired with a one-command local revocation (`glade-board device revoke <deviceId>`) that immediately flips `revoked = true` and rotates local trust state. Stage 2 needs to settle the exact pairing UX and whether a revoked device should also broadcast an advisory revocation notice over `@vercel/board`.

### 4. Ephemeral verification cookie isolation and VM resource caps

The Stage 1 working default keeps `profileTier: 'ephemeral'` strictly cookie-free (zero inherited cookies from any persistent persona) and caps concurrency via `max_ephemeral_sessions = 2`. Two questions remain open for Stage 2:

1. Should v1 permanently forbid read-only cookie snapshots cloned from a persistent persona (simplest, zero session-fixation or refresh-token rotation risk), or is there a compelling authenticated read-only verification case that cannot be served by a dedicated secondary persona?
2. What concrete memory, idle-TTL, and crash-orphan cleanup guarantees are needed so `win:vm` (often provisioned with 8–16 GiB RAM) never thrashes under concurrent ephemeral Chrome instances plus a local build?

### 5. Convergence with Stage 0 ideas and RFC 0011 `PlanTemplate`

This proposal intersects two Stage 0 ideas and [RFC 0011](0011-plans-and-local-automations.md):

- **[`ideas/capability-targeting-and-top-level-sessions.md`](ideas/capability-targeting-and-top-level-sessions.md):** Today `remote_exec` and opt-in remote `glade-desktop` take an explicit `machineId` (for example, `win:desktop`). Stage 2 should confirm the clean seam so future capability-based routing (`os: windows`, `capability: browser-ephemeral`) resolves to a concrete `machineId` before posting `exec/rpc` or `desktop/control` frames without changing the wire protocol.
- **[`ideas/plan-board-delegated-approvals.md`](ideas/plan-board-delegated-approvals.md) and [RFC 0011](0011-plans-and-local-automations.md):** Both `[[remote_exec.envelopes]]` and RFC 0011's `PlanTemplate` (`[[pre_steps]]` / `deterministic` actions) express standing, host-narrowed, non-LLM command authorizations. Stage 2 should decide whether `[[remote_exec.envelopes]]` should compile down to the same canonical command-envelope validator and digest rules as RFC 0011 `PlanTemplate` deterministic steps, whether RFC 0011 `plans/control` should later opt into remote device-signed approvals (adding a `"plan-decision"` peer scope and a challenge/nonce frame on `plans/control`, kept strictly local-only in Stage 1), and whether interactive mid-turn `attention-request` notifications from delegated workers should share the exact same `DeviceConfirmationProof` and Interrupt Tray projection.

## Future Possibilities

- **Hard-contained remote execution (`scb-sandbox`):** Once RFC 0011 Slice 2's `vercel-labs/guest-sandbox` microVM and Sandbox Credential Binding (`scb-sandbox`) land, `[[remote_exec.envelopes]]` can declare `enforcement = "scb-sandbox"`, upgrading same-user narrowing into hard OS and network-edge containment without changing the `glade-exec.*@1` wire protocol.
- **Capability-routed Virtual Workbench:** Combining RFC 0013 with [Capability-Based Harness Targeting and Cross-Machine Top-Level Sessions](ideas/capability-targeting-and-top-level-sessions.md) lets leads ask for *"a Windows ephemeral browser"* or *"a machine with the `billing` persona"* rather than hardcoding `win:desktop`, moving even closer to a location-transparent fleet.
- **Optional direct transport acceleration:** If future workloads require live PTY streaming or high-FPS remote browser observation, an optional opportunistic direct transport could accelerate bulk payload streams while keeping `@vercel/board` and device-signed confirmation as the authoritative control and audit plane.
