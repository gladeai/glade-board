# Lease-Bound Desktop Grants & Human Handoff

Normative present-tense specification for lease-bound browser grants, blind human handoffs, local confirmation IPC, and cross-harness MCP injection across `@gladeai/glade-board-protocol/desktop`, `@gladeai/glade-board-desktop`, `@gladeai/glade-board`, and `glade-worker`. Companion to [Board Mediation & Cross-Agent Delegation](board-mediation.md).

---

## 1. Security Boundary & Layer Split

On standard developer workstations where coding harnesses (`codex exec`, `claude -p`, Antigravity, VS Code AHP) execute shell commands as the same OS user, desktop brokerage is an **explicit narrowing boundary** rather than a hard OS sandbox. Every local confirmation surface renders `DESKTOP_SAME_USER_NARROWING_NOTICE` so operators see the boundary honestly.

| Layer | Package / Module | Responsibility |
| --- | --- | --- |
| **Pure desktop protocol** | `@gladeai/glade-board-protocol/desktop` | Browser-safe contracts: `gladeDesktopProtocol` (`glade-desktop.*@1`), discriminated `DesktopGrantScope` (`browser-origin` \| reserved Phase 2 `desktop`), non-grantable target denylists, RFC 8785 JCS request digest (`computeDesktopRequestDigest`), postcondition validation/evaluation, attempt request budgets, and `DesktopBroker` / `DesktopBrokerSession` interfaces. |
| **Browser broker** | `@gladeai/glade-board-desktop` | Dynamically loaded Node runtime owning dedicated Chrome profiles (`channel: 'chrome'` over private pipe), per-persona exclusive locks, browser-level CDP `Target.setAutoAttach` + `Fetch.enable` + `context.routeWebSocket()` origin fencing, positive 16-tool + argument allowlist over embedded `@playwright/mcp` (`createConnection`), blind handoff suspension/clean-page rotation, and per-grant audit digests. |
| **Supervisor, shim & confirmation** | `@gladeai/glade-board` (`desktop-runtime.ts`, `desktop-shim.ts`, `desktop-ipc.ts`, `desktop-wal.ts`, `handoff-cli.ts`, `inspect.ts`) | Dynamic loading of `@gladeai/glade-board-desktop`, mode-`0600` local confirmation socket (`control.sock`), mode-`0600` bearer-authenticated per-attempt bridge socket (`shim.sock`), `glade-board desktop-shim` stdio MCP process, mode-`0600` fsynced audit WAL + Board outbox, TTY-gated `glade-board handoff` CLI, loopback-only projected web inspector confirmation routes, and worker revocation barriers. |
| **Machine config, probes & harness injection** | `glade-worker` (`config.rs`, `doctor.rs`, `desktop_mcp.rs`, `claude.rs`, `codex.rs`, `google.rs`, `action/backend.rs`) | Sole parser and validator for `[desktop]` in machine-local `targets.toml`, feature-attesting `glade-worker doctor` desktop probe, and per-attempt MCP descriptor injection across Claude, Codex, Google/Antigravity, and AHP without exposing bearer tokens on argv or durable resume state. |

Desktop brokerage is disabled by default (`mode = "off"`). `@gladeai/glade-board` has no compile-time Playwright dependency; when `[desktop].mode == "off"`, `@gladeai/glade-board-desktop` is never imported.

---

## 2. Channel Isolation & Protocol Frames

Desktop audit and control frames live exclusively on the owner-only `desktop/control` channel under the separate `glade-desktop.*` protocol namespace (`DESKTOP_CONTROL_CHANNEL = 'desktop/control'`), isolated from `delegation/control` and `sessions/rpc`. Every record is verified via `records.ts` with `requirePerson: true` (`by.actor === ownerActor && by.profile === null && from === null && editedAt === null && deleted === false`).

| Schema | Posted By | `noSync` | Idempotency Key | Authoritative Meaning |
| --- | --- | --- | --- | --- |
| `glade-desktop.request@1` | Worker attempt (via supervisor bridge) | `true` | `desktop-req:<assignmentId>:<attemptId>:<requestId>` | Records an agent request (`expand`, `handoff`, or reserved `foreground`) bound to `(threadId, assignmentId, attemptId, leaseEpoch)` with untrusted `reason`, requested `addOrigins`, optional `postcondition`, and bounded `expiresAt` (max 5 minutes). |
| `glade-desktop.decision@1` | Local human confirmation hub (`DesktopHandoffControlHub`) | `true` | `desktop-dec:<requestMessageId>:<decision>` | Records local human approval, denial, or handoff resume (`approved`, `denied`, `resumed`) bound to `requestMessageId`, RFC 8785 JCS `requestDigest`, single-use `brokerNonce`, `confirmationSurface` (`workbench-local`, `inspector-local`, `cli-local`), and freshness window (2 minutes). |
| `glade-desktop.grant@1` | Supervisor broker | `true` | `desktop-grant:<grantId>:start` | Records an issued lease-bound grant (`standing_policy` or `human_decision`), verified backend attestation, scope, persona name (never raw host filesystem path), and `expiresAt`. |
| `glade-desktop.grant-end@1` | Supervisor broker (WAL-backed) | `true` | `desktop-grant:<grantId>:end` | Records grant termination (`turn_ended`, `lease_lost`, `task_canceled`, `human_revoked`, `agent_canceled`, `ttl_expired`, `backend_crashed`, `worker_aborted`), final action counts, and SHA-256 `auditDigest`. |

### Request Budgets & Non-Grantable Targets

- **Per-attempt budgets:** At most 1 pending request (`DESKTOP_MAX_PENDING_REQUESTS_PER_ATTEMPT`) and at most 8 total requests (`DESKTOP_MAX_TOTAL_REQUESTS_PER_ATTEMPT`) per `(assignmentId, attemptId)`. Request TTL is capped at 5 minutes (`DESKTOP_REQUEST_TTL_MS`); default grant TTL is 15 minutes (`DESKTOP_DEFAULT_GRANT_TTL_MS`).
- **Non-grantable targets:** Schemes `file:`, `chrome:`, `chrome-extension:`, `chrome-untrusted:`, `devtools:`, `view-source:`, `about:`, `javascript:`, `data:`, `blob:`, `filesystem:`, `ws:` (plaintext non-loopback), and `ftp:` are rejected outright. Cloud metadata IPs (`169.254.169.254`, `169.254.170.2`, `100.100.100.200`, `fd00:ec2::254`, `metadata.google.internal`) and reserved macOS security bundle IDs (`com.apple.systempreferences`, `com.apple.keychainaccess`, `com.1password.1password`, etc.) cannot be granted or auto-navigated.
- **No-mix scope invariant:** A single grant authorizes exactly one surface (`browser-origin` or reserved `desktop`), never both. Elevated tiers (`foreground`) are rejected in `[[desktop.standing_grants]]` by config validation and fail closed as `surface_unsupported` in v1.

---

## 3. Browser Broker, Origin Fence & Tool Allowlist

`@gladeai/glade-board-desktop` owns the Playwright `BrowserContext` directly and embeds `@playwright/mcp` programmatically via `createConnection(config, () => context)` so `BrowserBackend.dispose()` tears down observation without closing Chrome.

### Profile Isolation & Private Pipe Launch

- Each grant opens a dedicated persistent `--userDataDir` under `[desktop].profile_root` resolved via layered policy: matching `[[desktop.standing_grants]]` `profile` -> most-specific `[[desktop.profile_rules]]` `profile` -> deterministic fallback persona `proj-<slug>-<sha256-8>`.
- `PersonaLockHandle` acquires an exclusive lock on the persona directory before launch so concurrent attempts cannot corrupt or share a live profile.
- Branded Chrome (`channel: 'chrome'`) launches over a private Playwright pipe with no loopback CDP port. Mock-keychain flags and (for headed personas) `--disable-extensions` are omitted so macOS Touch ID / Keychain passkeys and persona extensions (such as 1Password) work during human handoffs, and `--disable-blink-features=AutomationControlled` is passed so interactive Google/SSO human handoffs are not blocked on `navigator.webdriver`.

### Browser-Level CDP Origin Fence

`BrowserOriginFence` attaches at the **browser CDP session** (`Target.setAutoAttach({ autoAttach: true, waitForDebuggerOnStart: true, flatten: true })`) and enables `Fetch.enable` recursively on every page, popup, and OOPIF child target before navigation commits, paired with `context.routeWebSocket()`:

- **Document & navigation allowlist:** Top-level document navigations and `3xx` redirect `Location` targets must match an exact canonical origin in `allowedOrigins`. Blocked server-issued `3xx` redirects from an already-allowed origin record verified provenance (`server-3xx-from-allowed`, `sourceUrl -> targetUrl`, `statusCode`) for display during human handoff.
- **All-request denylist:** Origins in `extra_denied_origins` and non-grantable targets are aborted pre-hop for **all** resource types (documents, XHR/fetch, subresources, and WebSockets), ensuring zero HTTP requests reach denied origins.
- **In-place expansion:** Approving a `desktop_request(kind: "expand")` updates the live fence's `allowedOrigins` immediately without restarting Chrome or dropping page state.

### Positive Tool & Argument Allowlist

Only 16 browser tools are exposed alongside the 3 control tools (`desktop_request`, `desktop_wait`, `desktop_cancel`):

```text
browser_navigate, browser_navigate_back, browser_snapshot, browser_take_screenshot,
browser_click, browser_hover, browser_type, browser_fill_form, browser_select_option,
browser_drag, browser_press_key, browser_wait_for, browser_handle_dialog,
browser_resize, browser_tabs, browser_find
```

- Dangerous or high-leakage tools (`browser_evaluate`, `browser_run_code_unsafe`, `browser_file_upload`, `browser_console_messages`, `browser_network_requests`, `webmcp`, `devtools`, `storage`) are absent from `tools/list` and rejected if invoked directly.
- Argument schemas strip arbitrary host `filename` write parameters and `browser_tabs` `isolatedContext`; `browser_tabs` forbids creating new out-of-scope tabs; snapshots and screenshots rewrite upstream element refs to generation-bound `<epoch>:<ref>` tokens so stale pre-handoff refs cannot execute after resume; tool outputs redact local profile and output paths.

---

## 4. Blind Human Handoff & Clean-Page Rotation

When a page requires Touch ID, passkey, MFA, or an SSO redirect:

1. **Request & suspension:** The agent calls `desktop_request({ kind: 'handoff', postcondition, reason })`. The broker immediately transitions the session to `suspended`, fences all browser tool calls with `handoff_suspended`, awaits upstream `@playwright/mcp` `dispose()` drain (and in-flight call quiescence), relaxes the CDP `Fetch` fence for interactive human authentication while keeping `extra_denied_origins` and non-grantable targets blocked, and opens or focuses the browser window.
2. **Provenance-gated auto-navigation:** Chrome auto-navigates during handoff only for a verified `server-3xx-from-allowed` redirect or an origin explicitly listed in the standing grant's `handoff_origins`. Agent-supplied direct URLs are never auto-navigated.
3. **Local confirmation & postcondition check:** The human completes login in Chrome and triggers **Resume** in a local confirmation surface (`glade-board handoff resume <requestId>`, loopback projected web inspector, or Workbench). Before lifting the freeze, the broker re-verifies the worker lease (`heldRenew`), checks JCS `requestDigest` + single-use `brokerNonce` + freshness, and evaluates `postcondition` (`url_matches` or `origin_matches`, restricted to origins inside `allowedOrigins`) directly against the **originating page**. If unsatisfied, the session stays `suspended`.
4. **Clean-page rotation & blind return:** On satisfied Resume, the broker restores strict CDP `Fetch` enforcement, increments `epoch`, opens a fresh Playwright `Page` at the verified GET landing URL and closes the old `Page` (preserving authenticated context cookies while discarding Playwright's retained per-`Page` console/network buffers), attaches a fresh `@playwright/mcp` connection with a fresh per-epoch `outputDir` (`epoch-<N>`), and returns strictly `{ status: 'satisfied' }` to `desktop_wait`—never leaking intermediate SSO URLs, titles, cookies, console logs, or DOM text.

---

## 5. Per-Attempt Shim, Revocation Barriers & Harness Injection

### Stdio MCP Shim & Dual Mode-`0600` Sockets

`DesktopRuntimeHost` hosts two separate local Unix domain sockets (or Windows named pipes) created with mode `0600`:

- **`control.sock` (`DesktopControlIpcServer`):** Local mode-`0600` supervisor socket hosting human-only confirmation endpoints (`GET /inbox`, `POST /decisions`, `POST /grants/:id/revoke`), native interactive MCP edge RPC (`/v1/mcp/*`, `/v1/desktop/tools`, `/v1/lead/*`), and cooperative upgrade drain (`POST /v1/supervisor/drain`, `GET /v1/health`). Never exposed to the delegated-worker `desktop-shim`.
- **`shim.sock` (`DesktopAttemptBridgeServer`):** Agent-facing per-attempt bridge authenticated with timing-safe `Bearer GLADE_DESKTOP_ATTEMPT_TOKEN`. Serves only the 16 allowlisted browser tools + `desktop_request`, `desktop_wait`, `desktop_cancel` via `glade-board desktop-shim`. All 19 tools are advertised statically from turn start even when a task begins without a standing grant (`no_active_grant` until an `expand` is approved).

### Lease-Bound Revocation Barriers

Every attempt handle (`WorkerDesktopAttemptHandle`) binds to `(threadId, assignmentId, attemptId, leaseEpoch)` in `worker.ts`:

- **Synchronous fencing (`fenceSync`):** Lease loss (`lease_lost`), monotonic renewal-deadline expiry, external task cancellation (`task_canceled`, watched via `raw.events` + reconnect reconciliation), human revoke (`human_revoked`), and turn exit fence admission synchronously before any async teardown begins.
- **Awaited turn-exit barrier:** Every exit branch of `executeTurn()` (`terminal`, `uncertain`, `not_sent`, thrown errors, and `finally`) awaits `desktopAttempt.revoke(...)` (closing Chrome and fsyncing `glade-desktop.grant-end@1` into the mode-`0600` audit WAL + Board outbox) **before** uploading checkpoints, posting `glade.verdict@1`, or running `recoverClaim()`.
- **Human revocation latching:** `human_revoked` closes Chrome and fences future browser tool calls without aborting the worker's `AbortController`, and latches revocation for the remainder of `(assignmentId, attemptId)` so the same turn cannot re-prompt the user via `desktop_request`.

### Harness MCP Injection & Secret Hygiene

`executor.ts` writes an ephemeral mode-`0600` `desktop-mcp.json` descriptor inside the run directory after workspace/worktree resolution and removes it in `finally`. Each harness consumes it without leaking `GLADE_DESKTOP_ATTEMPT_TOKEN` to process argv or durable state:

| Harness | Injection Mechanism | Secret & Resume Isolation |
| --- | --- | --- |
| **Claude Code** (`claude.rs`) | `--desktop-mcp <FILE>` -> mode-`0600` `desktop-mcp-config.json` + `--setting-sources "" --disable-slash-commands --strict-mcp-config --mcp-config` + live `--allowedTools mcp__glade-desktop__*`. | Token stays in mode-`0600` JSON; `mcp__glade-desktop__*` is excluded from persisted `intent["config"]["allowedTools"]` so later `--resume-from` runs do not inherit stale permissions. |
| **Codex** (`codex.rs`) | `--desktop-mcp <FILE>` -> top-level `-c mcp_servers.glade-desktop.command=...`, `args=[...]`, `default_tools_approval_mode="approve"`, `env_vars=["GLADE_DESKTOP_ATTEMPT_TOKEN","GLADE_DESKTOP_SHIM_SOCKET"]`. | Secret values are passed strictly via child process `env`, never on argv. |
| **Google / Antigravity** (`google.rs`) | `--desktop-mcp <FILE>` -> mode-`0600` `agy-settings.json` (`toolPermission: "request-review"`, `mcpServers`) + `--settings`. | Secret values live in mode-`0600` settings and child process `env`. |
| **VS Code AHP** (`action/backend.rs`, `ahp-runner.ts`) | `route.json` stores only `"desktopMcpConfig": "<path>"`; `Ahp` materializes an ephemeral mode-`0700` `desktop-mcp-plugin` (`plugin.json` + mode-`0600` `.mcp.json`) and projects it as a `type: "plugin"` entry in `activeClient.customizations`, served over WebSocket `resourceRead`/`resourceList` and verified loaded before prompt dispatch. | Ephemeral bearer tokens never enter the durable AHP action journal or cloned continuations; missing descriptors fail closed and `desktop-mcp-plugin` is deleted in `executor.ts`'s `finally` block. |

---

## 6. Machine Config, `glade-worker doctor`, CLI & Inspector

### `targets.toml` `[desktop]` Schema

Parsed solely by `crates/glade-worker/src/config.rs` (raw `profile_root` paths are never published to `delegation/workers` or `delegation/policies`):

- `mode`: `"off"` (default) \| `"browser"` (Phase 2 reserves `"desktop"`).
- `confirmation`: `"local-only"` (default; remote approval disabled in v1).
- `default_grant_ttl_seconds`: default `900`.
- `profile_root`: relative to local Glade root or absolute; default `"desktop-profiles"`.
- `extra_denied_origins`: operator-configured origins always blocked across all resource types.
- `[[desktop.profile_rules]]`: `{ project, profile }` layered persona defaults.
- `[[desktop.standing_grants]]`: `{ id, project, profile?, surface = "browser-origin", profile_tier = "dedicated", allowed_origins, handoff_origins?, ttl_seconds?, download_policy? }`.

### `glade-worker doctor` Feature Attestation

When `[desktop].mode == "browser"`, `glade-worker doctor` resolves `@gladeai/glade-board-desktop` (from the self-contained release archive `runtime/node_modules/` or workspace `packages/desktop`), checks pinned `@playwright/mcp` + Playwright runtime + branded Chrome availability, and attests five concrete capabilities:

`playwright-mcp-embed`, `private-pipe-launch`, `cdp-fetch-origin-fence`, `tool-and-arg-allowlist`, `blind-handoff`.

Operators can additionally run `glade-board doctor --verify-desktop-harnesses` (zero LLM tokens) to verify live harness-side MCP injection against the locally installed `codex` (`--strict-config` TOML schema check), `claude` (CLI isolation-flag check without `--safe-mode`), and running VS Code Agent Host (`createSession` -> ephemeral `glade-desktop` plugin load -> `disposeSession`).

Presence snapshots (`delegation/workers`) publish only the redacted `toWorkerDesktopPresence(...)` summary. If a task matches a standing grant while `doctor.desktop.ready === false`, `runWorkerTask` fails closed with a `constraint_mismatch` verdict (`DesktopPreflightError`) rather than silently running without brokerage.

### Local Confirmation Surfaces

- **Terminal CLI (`glade-board handoff`):** `list [--json]` renders broker-derived facts ahead of `[UNTRUSTED AGENT REASON]`; `approve <requestId>`, `deny <requestId>`, `resume <requestId>`, and `revoke <grantId>` require an interactive TTY (`isInteractiveTty`).
- **Projected Web Inspector (`inspect.ts`):** Exposes `/desktop/inbox`, `POST /desktop/decisions`, and `POST /desktop/grants/:id/revoke` exclusively to direct non-forwarded loopback requests (`127.0.0.1` / `localhost`) carrying a valid per-server inspector token and matching loopback `Origin`.
- **Audit WAL & Outbox (`desktop-wal.ts`):** Every decision and grant termination is appended and fsynced to a mode-`0600` local WAL before returning; if `@vercel/board` is temporarily unreachable, frames remain queued in the durable outbox and flush automatically on reconnect.

---

## 7. Direct Interactive Lead-Session MCP (`glade-board desktop-mcp`)

Interactive human chats (VS Code Copilot, Antigravity, Claude Code, Codex) can connect directly to the local supervisor's desktop broker over stdio via `glade-board desktop-mcp [--project <org/repo>] [--origin-host <host>] [--origin-session <id>] [--origin-label <text>]` without going through a Board delegation worker:

- **Same narrowed tool surface & confirmation boundary:** Exposes the exact same 16 allowlisted browser tools + `desktop_request` / `desktop_wait` / `desktop_cancel`, confirmed exclusively through the local mode-`0600` `control.sock` (Workbench, CLI `glade-board handoff`, or loopback inspector). `desktop_request` waits up to `waitSeconds` (default 25s, max 30s; `0` to return immediately) so quick local approvals settle in a single tool call while longer waits continue via bounded `desktop_wait` slices without hitting host MCP timeouts.
- **Connection-bound stdio lease:** Registers lazily on the first `tools/call` (idle editor windows never launch Chrome or clutter Workbench). Standing grants open lazily on the first `browser_*` call. Grants use a **15-minute sliding idle TTL** clamped by a **60-minute hard cap**, tear down immediately on `stdin` EOF / `SIGINT` / `SIGTERM`, and are reaped automatically if the client PID exits abruptly (`SIGKILL`).
- **Human Revoke semantics:** Clicking Stop/Revoke in Workbench closes Chrome immediately and suppresses silent standing-grant auto-open for the rest of the connection, while still allowing a subsequent explicit human-approved `desktop_request(kind: "expand")` later in the same interactive conversation.
- **Lineage provenance:** Active grants, pending requests, and `recentlyEnded` receipts carry `sessionKind: "lead"` alongside `originHost`, `originSessionId`, and `originLabel` so Workbench can attach browser approvals and receipts directly to their owning interactive chat.
- **Native supervisor-backed stdio edge:** Both `glade-board desktop-mcp` and `glade-board mcp` run directly in the native Rust launcher as thin stdio MCP clients of the local supervisor over `control.sock` (no per-chat Node.js process or `hold-lease` pin), reconnecting cleanly across cooperative supervisor upgrades (`POST /v1/supervisor/drain`) and emitting `notifications/tools/list_changed` when the supervisor's tool catalog changes. Pass `--standalone` for daemonless local/test runs.

---

## 8. Durable macOS Code Signing

On macOS, `cargo build` emits an ad-hoc linker-signed Mach-O binary whose embedded identifier (`glade_board-<hash>`) and CDHash change on every rebuild. Because macOS TCC keys ad-hoc binaries by CDHash, rebuilds would otherwise create duplicate `glade-board` entries whenever macOS attributes a permission check to the LaunchAgent binary.

- **Fixed identifier:** All macOS builds are signed with `--identifier com.gladeai.glade-board`. Bundled `runtime/node` is left untouched so Node.js Foundation's official Developer ID signature and V8 JIT entitlements stay intact.
- **Local-dev installs (`scripts/install-local.ts`):** Run `pnpm macos:setup-dev-cert` once to provision and trust a self-signed Code Signing certificate (`glade-board Local Dev`) in the login keychain. Subsequent `pnpm install:local` runs automatically sign `bin/glade-board` with that identity (`--options runtime --timestamp=none`) so the Designated Requirement remains stable across rebuilds. Override with `--sign-identity <id>` or `GLADE_MACOS_SIGN_IDENTITY`, or skip with `--no-sign`.
- **GitHub Releases (`.github/workflows/release.yml`):** When `MACOS_SIGN_P12_BASE64`, `MACOS_SIGN_P12_PASSWORD`, and `MACOS_SIGN_IDENTITY` are configured, macOS release binaries are signed with Developer ID (`--options runtime --timestamp`) and optionally notarized via `xcrun notarytool` when `MACOS_NOTARY_KEY_BASE64`, `MACOS_NOTARY_KEY_ID`, and `MACOS_NOTARY_ISSUER_ID` are also set. Without those secrets, release builds still stamp the fixed `com.gladeai.glade-board` identifier ad-hoc.

