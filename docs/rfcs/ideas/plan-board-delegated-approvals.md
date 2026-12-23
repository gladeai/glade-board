---
stage: idea
---

# RFC: Plan ↔ Board Integration & Delegated Attention / Approvals

**Related:** [RFC 0003: Board Mediation and Cross-Agent Delegation](../0003-board-mediation-and-delegation.md), [RFC 0004: Typed Board Protocols (`defineProtocol`)](../0004-board-protocols.md), [RFC 0006: Portable Session Providers and Board-Mediated Remoting](../0006-session-providers-and-remoting.md), `vercel/board#929` (typed answers on holds)

## Summary

Extend `glade-board`'s delegation loop with host-enforced execution constraints, immutable plan provenance, and a single mid-turn `attention-request` / `attention-answer` protocol so parallel delegated work surfaces human approvals and clarifying questions without turning Board messages into an ambient authority channel.

## Problem Statement

When a coordinator delegates bounded work across agent hosts, especially parallel multi-seat reviews (fanning out independent review perspectives across multiple models and harnesses), two recurring friction points surface in live use:

1. **Repeated host prompts for already-agreed work:** A user approves a plan or review brief (for example, *"read-only audit across repos A and B; do not edit"*), yet the colleague's execution host (such as an editor AHP session) has no structured way to compare the requested execution bounds against its machine-local ceiling. It either stalls on repeated permission prompts or forces overly broad blanket approvals.
2. **Invisible mid-turn stalls:** When a colleague genuinely needs human attention mid-turn (a tool confirmation outside its envelope, a clarifying question, or an auth gate), the prompt sits unseen in an unfocused host window while the Board thread only shows `claimed`.

## Governing Boundary

Extend RFC 0003's architectural split with an explicit consent boundary:

> **Board owns the work; the execution leaf owns provider evidence; the host owns consent. Board carries the question and the answer, never the authority.**

Because any participant with `task` permission can post an assignment on a Board channel, carrying an authority grant inside a Board message would create a confused-deputy vulnerability. Instead:

1. **Scope is a constraint, not a grant.** An assignment (`glade.assignment@1` or a companion protocol frame) requests a bounded execution envelope under `target.constraints`. The executing worker checks that request against its own machine-local ceiling (starting with `[projects.*]` `allowed_domains` and local `workspace` binding alongside local `auto_approve` policy) and either **attests the effective envelope** in `glade.delivery@1` or **refuses with `constraint_mismatch`**.
2. **Envelopes pin at conversation start and to a machine.** Because continuation turns (`kind: "continue"`) inherit the initial session's host configuration and machine-local conversation state, follow-ups pin `constraints.machine` to Round 1's machine and may only **narrow** an envelope, never widen it.
3. **Plan is provenance, not a synchronized state machine.** A Plan surface links to Board threads via an immutable `{ planRef, planDigest }` reference so reviewers and dashboards can trace *why* an assignment exists without coupling Plan and Board into two competing state machines.

## First Deliverable Before Stage 1: Per-Host Enforcement Inventory

The constraint vocabulary must only name what execution hosts can **genuinely enforce**. Mapping a label like *"read-only roots"* onto a host's blanket `autoApprove` flag would silently approve writes under a read-only label. Before specifying schema fields, Stage 1 should inventory real enforcement primitives per host:

| Host / Harness | Enforced Today | Not Enforced / Caveats |
| :--- | :--- | :--- |
| Editor AHP (`copilotcli`) | `autoApprove` (`default` / `assisted` / `autoApprove`), `isolation: "folder"`, single workspace | No per-path read-only vs. write ACL inside `autoApprove` |
| Claude Code CLI | `--tools`, `--allowed-tools`, `--cwd`, `--max-turns`, `--max-budget-usd` | Tool-level allowlist; no OS-level mount sandbox by itself |
| Google CLI (`agy`) | Sandbox + review permission mode, `--cwd` | No live mid-turn steering |
| Codex CLI | `--sandbox read-only \| workspace-write \| danger-full-access`, `-C` | No multi-turn continuation yet |
| Hosted `vercel/eve` workers | Durable `ctx.ask(...)` pause/resume and programmatic `session.answer(...)` | Re-checking authority on resume before write dispatch stays the host's responsibility |

## Mid-Turn Attention & One-Shot Digest-Bound Answers (RFC 0004 Sketch)

Instead of inventing separate protocols for tool approvals vs. clarifying questions, model both as a single **attention / answer** pair in a companion `defineProtocol` (using RFC 0004's lowercase kebab-case frame names, keeping `glade@1` immutable):

- **`attention-request`** (emitted by worker when `pendingApprovals > 0` or `inputNeeded: true`): carries `kind` (`"approval" | "input"`), `attentionDigest` (deduplication & one-shot binding key), human-readable prompt summary, and optional host deep-link.
- **`attention-answer`** (emitted directly by the authorized human owner): bound to a specific `attentionDigest`, recording `decision` (`"approve" | "deny" | "respond"`) and optional response text.

### Two Open Design Costs to Weigh in Stage 1

1. **Start v1 with notify + deep-link:** `agent-delegation action wait` already emits `attention` with an `attentionDigest`, while local execution leaves only *observe* host approvals today. Emitting `attention-request` as a `noSync` notification + host deep-link **while the worker keeps its fenced claim held** solves invisible mid-turn stalls immediately without adding a second dispatching write path into the host or stranding active turns on a `tasks.block` lease drop.
2. **Board-originated `attention-answer` (v2):** Only when a host exposes a clean programmatic approval API should Stage 2+ add Board-originated answers.
   - **Authenticating the approver on existing primitives:** Rather than inventing a new principal layer, v2 can anchor `attention-answer` verification directly on the owner-direct record invariant already enforced in `packages/glade-board/src/records.ts` (`by.actor === ownerActor && by.profile === null`, `from === null`, `editedAt === null`). That rejects delegated worker profiles posting through `board.as(<profile>)`, external bridge syncs, and post-hoc edits.
   - **Cleanest v2 proving ground:** Hosted remote workers (such as `vercel/eve` sessions with native durable `ctx.ask(...)` pause and `session.answer(...)` resume) already have a programmatic answer API and no local unfocused editor window, making them the most natural first host for v2 Board-originated `attention-answer`. Hosts that pause durably across an `attention-request` must still re-check live policy and membership on resume before dispatching a write, and record both requester and responder principals when multiple participants share a thread.

## Motivating Example: Multi-Seat Design Review

1. A user approves a 5-seat review plan (`planRef`, `planDigest`, read-only constraint envelope).
2. The coordinator fans out Seats 1–5 across configured colleagues on the Board in parallel.
3. Each worker verifies the requested constraint against its local ceiling and attests the effective envelope before dispatching.
4. If Seat 2 hits an out-of-scope permission prompt, it emits an `attention-request` keyed by `attentionDigest` so the user sees it immediately in the Board inspector / Plan view rather than hunting through unfocused editor sidebars.
5. Once all 5 immutable verdicts land, the coordinator synthesizes findings and triggers Round 2 rebuttals on the same threads.

## Explicit Non-Goals

- Persistent cross-task capability grants, revocation lists, or delegation inheritance chains.
- RBAC role hierarchies or a universal cross-vendor tool taxonomy.
- Replacing host-native sandboxes or first-party consent dialogs with Board-level trust.
