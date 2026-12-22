---
stage: idea
---

# RFC: Capability-Based Harness Targeting and Cross-Machine Top-Level Sessions

## Summary

Separate **domain/billing**, **model**, and **harness capability tier** in
`glade-board` targeting, and extend the RFC 0006 `SessionProvider` / `sessions/`
remoting model from read-only transcript inspection to owner-authorized
**top-level conversation creation and message delivery** across native app
environments and machines.

## Motivation

### 1. Flat target names conflate billing domain with harness capability

Today, delegation targets typically collapse three independent dimensions into
one flat target name (for example, binding one domain to a headless CLI adapter
and another domain to a different harness). That hides an important
architectural boundary:

- **Headless CLI workers** (such as `codex exec`, Copilot CLI, or `claude -p`)
  provide shell, file, and tool execution, but have no access to interactive
  desktop runtimes.
- **Desktop-hosted interactive harnesses** are a distinct capability tier. For
  example, Codex Desktop owns native computer-control capabilities (such as
  `cua_repl`, desktop automation services, and interactive per-app consent UI)
  that headless CLI runs do not have; Antigravity App owns native workspace UI,
  browser integration, and MCP Apps.

When domain, model, and capability tier are conflated, callers cannot ask for a
harness that actually possesses the capability a task needs (such as desktop
computer control under a given billing domain, or a specific OS/VM environment)
without hardcoding machine- and harness-specific target names.

### 2. Top-level vs. delegated conversations still have a workflow gap

`glade-board` currently handles two halves of multi-host agent work well, but
leaves a seam between them:

- **RFC 0003 (`delegation/`)** runs fenced, headless delegated tasks on
  `@vercel/board`. Those threads coordinate workers cleanly, but they do not
  appear as native top-level conversations in the user's app UI.
- **RFC 0006 (`sessions/`)** discovers native top-level conversations across
  machines and reads their transcripts lazily, but treats them as read-only
  (`reply: false` for most native desktop harnesses).

In practice, operators often want a smoother bridge into top-level
conversations: using `glade-board` to **create a new top-level conversation
that actually shows up inside the relevant native app environment**, or to
**send a follow-up message that appears directly inside an existing top-level
chat**—not only within one harness on one machine (as Codex supports for
intra-Codex threads), but across harnesses and across machines in a Workbench
fleet (for example, routing a personal session onto a dedicated VM while
staying in a primary workstation).

### 3. Workbench already maps the concrete environments

Unlike generic multi-agent abstractions that treat every backend as an opaque
worker endpoint, Workbench already maintains a concrete, machine-local mapping
to the specific app environments that host top-level conversations (named
launchers, workspace resolution, and per-host `SessionProvider` adapters). We
have a direct desire to use those native environments rather than replacing
them with a lowest-common-denominator chat wrapper.

## Guide-Level Explanation

_(Stage 0 sketch — expand in Stage 1 once `0→1` Vision Steering confirms scope.)_

### Separate capability axes in target resolution

Instead of encoding every combination of domain, model, and runtime as a static
name, each participating harness/worker advertises structured descriptors:

- **Domain / billing policy** (e.g. `work`, `personal`)
- **Execution tier** (`headless-cli` vs. `desktop-hosted`)
- **Capabilities** (e.g. `computer-use`, `browser`, `workspace-ui`,
  `spawn-session`, `send-message`)
- **Machine / OS attributes** (e.g. `macos`, `windows`, dedicated VM or
  workstation identity)

A caller can express hard requirements (such as `domain: personal` +
`capability: computer-use`, or `tier: desktop-hosted` + `harness: antigravity`)
plus soft preferences, and `glade-board` selects a matching target across the
connected fleet rather than treating all harnesses as interchangeable model
wrappers.

### Top-level session lifecycle over `sessions/rpc`

RFC 0006 already models per-session `capabilities` (`transcript`, `stream`,
`reply`, `approvals`) over the owner-scoped `sessions/` namespace. This idea
extends that contract with two explicit write/lifecycle operations for
environments that support them:

1. **Create top-level session:** Ask a target machine's supervisor to start a
   new conversation in a mapped native app environment (bound to a logical
   project/workspace) so the thread appears natively in that app's sidebar and
   returns a `SessionRef` immediately visible to `SessionRegistry`.
2. **Send message to top-level session:** Deliver a prompt or follow-up message
   to an existing `SessionRef` so it appears directly inside that native top-level
   chat—whether the session lives on the local machine or on a remote peer in
   the fleet.

### Preserve the RFC 0003 / RFC 0006 security boundary

Top-level session creation and message delivery remain strictly inside the
owner-scoped `sessions/` namespace (never `delegation/`), reusing RFC 0006's
owner-principal attestation and explicit human approval boundaries so a
prompt-injected delegated worker cannot silently spawn or steer top-level chats.
Raw local paths, launcher binaries, and credentials stay machine-local and off
the wire.

## Reference-Level Explanation

_(To be specified in Stage 1/2: capability descriptor schema, target matching
and preference precedence, `sessions/rpc` frame schemas for session creation
and message delivery, idempotency/delivery proofs, and per-harness adapter
contracts.)_

## Drawbacks

- **Per-harness integration fragility:** Native desktop apps differ sharply in
  whether they expose stable programmatic APIs for creating conversations or
  appending messages to an active UI session.
- **Routing complexity:** Introducing capability and preference matching adds a
  selection layer that must remain predictable and explainable (diagnostics
  showing *why* a harness or machine was chosen or rejected).
- **Approval friction vs. safety:** Letting agents propose top-level session
  spawns or messages without letting untrusted workers steer live chats
  requires a crisp approval UX.

## Rationale and Alternatives

- **Keep flat target names and read-only `SessionProvider`:** Leaves desktop
  capabilities like computer control awkwardly bolted onto one billing domain,
  and forces operators to manually copy-paste between machines and apps to
  continue or seed top-level chats.
- **Force everything through headless RFC 0003 workers:** Preserves a uniform
  worker abstraction, but gives up native desktop UI visibility, interactive
  consent flows, and desktop-only capabilities like computer control.

## Prior Art

- **RFC 0003 (`glade-board`):** Fenced cross-agent delegation over `delegation/`.
- **RFC 0006 (`glade-board`):** `SessionProvider`, `SessionCapabilities`, and
  owner-scoped `sessions/` remoting over `@vercel/board`.
- **Workbench RFC 0001 / 0002:** Declarative machine-local open targets and
  launcher probing mapping logical projects and hosts to concrete native apps.
- **Codex intra-host thread steering:** Single-machine creation and messaging
  between Codex sessions, which demonstrates the operator value of steering
  real top-level chats while highlighting the need for a cross-harness,
  cross-machine generalization.

## Unresolved Questions

- **Ownership boundary between `glade-board` and Workbench:** Should the mapping
  from harness capabilities to concrete local app launchers live in
  `glade-board` supervisor config, read Workbench's declarative launcher config,
  or share a small common schema?
- **Per-harness write fidelity:** Which native environments can cleanly support
  `createSession` and `sendMessage` today (e.g., `codex app-server`,
  Antigravity conversation APIs, Claude Code), and what is the honest behavior
  for harnesses that can spawn a new session but not inject into an existing
  one (or only focus/handoff)?
- **Agent-initiated vs. human-initiated top-level steering:** When a delegated
  agent (or coordinator chat) wants to open or message a top-level conversation,
  how does that route through explicit human approval while keeping Workbench
  UI actions low-friction?
- **Minimal capability vocabulary:** What small, durable set of capability flags
  and preferences covers real routing decisions (domain, execution tier,
  `computer-use`, OS/machine affinity) without over-generalizing?
- **Non-interactive gateway auth for headless vs. desktop tiers:** When a work
  gateway routes through an interactive launcher today, how should headless
  workers authenticate cleanly (e.g., loopback keychain proxy) so capability
  tier and billing domain stay genuinely orthogonal?

## Future Possibilities

- Bidirectional promotion: turning an active delegated Board thread into a
  native top-level conversation (or spawning a fenced delegation directly from
  a capability-matched desktop session) while preserving provenance links from
  RFC 0007.
