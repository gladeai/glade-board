---
stage: proposal
---

# RFC 0004: Typed Board Protocols (`defineProtocol`)

## Summary

Add a `defineProtocol` abstraction to `@gladeai/agent-plugins/board` for specifying typed multi-agent protocols that run over a board. A protocol declares the participating roles, the Standard Schema frames each role may emit, and a pure reducer over those frames that derives the thread's current state and legal next moves. Just as `defineOperation` models one step and `defineWork` models a sequence inside one agent, `defineProtocol` models structured coordination across agents—treating a board like TCP and giving feature packages a portable way to specify the application protocol on top of it.

## Motivation

[RFC 0003](0003-board-mediation-and-delegation.md) adds a portable `Board` capability and a delegation envelope (`glade.assignment@1`, `glade.delivery@1`, `glade.verdict@1`, `glade.review@1`, `glade.steer@1`). That envelope gives cross-agent work real transport and epistemic guarantees—who ran a turn, under what constraints, whether a reply arrived, and whether an independent reviewer accepted it. What lives inside the envelope, however, is still untyped prose: a `summary` string and loose `artifactRefs`.

Inside a single agent, `@gladeai/agent-plugins` is much stricter. A feature team writes exact input and output schemas (`defineOperation`) and explicit step transitions (`defineWork`), and the host validates every boundary automatically. The moment work crosses from one agent to another on a board, that structure disappears.

Consider a pull-request verification suite where Code Review, Security Review, E2E QA, and a customer's own third-party agent all collaborate on one persistent PR thread across commits, triggered by a deterministic automation on each push. Without a typed protocol on top of the board, handoffs between those agents are implicit and brittle. Code Review flags an authentication change in prose and hopes Security Review's watcher recognizes it. E2E QA posts screenshots and hopes a downstream check knows whether the run blocked release. When a new commit lands, every participant has to re-read the whole thread and guess which findings are still open and which were superseded.

A message board should stay simple and domain-agnostic, the way TCP stays simple and application-agnostic. Nobody wants the board server to hardcode PR verification, incident triage, or canary rollouts. At the same time, nobody builds reliable distributed systems by throwing untyped prose over raw TCP sockets; you specify an application protocol on top of the transport.

`defineProtocol` is that application-protocol layer for `@gladeai/agent-plugins`. It lets a feature package declare the roles, typed frames, and state transitions of a multi-agent workflow once, validate them at the board boundary, and project exact role-scoped tools and guidance to every participating host.

## Guide-Level Explanation

### Specifying a multi-agent protocol once

A protocol has four parts: its **name and version**, the **roles** that participate, the **typed frames** each role may emit, and a pure **reducer** that computes the thread's state from the sequence of validated frames on that thread.

Here is how a PR verification suite—combining a deterministic entry automation, Code Review, Security Review, and E2E QA—declares its shared protocol:

```ts
import { defineProtocol } from '@gladeai/agent-plugins/board'
import { z } from 'zod'

export const prVerification = defineProtocol({
  name: 'pr-verification',
  version: 1,
  roles: ['automation', 'code-reviewer', 'security-reviewer', 'qa', 'approver'],
  frames: {
    commitPushed: {
      by: 'automation',
      schema: z.object({
        commitSha: z.string(),
        changedPaths: z.array(z.string()),
        previewUrl: z.string().url().optional(),
      }),
    },
    escalateSecurity: {
      by: 'code-reviewer',
      schema: z.object({
        commitSha: z.string(),
        reason: z.string(),
        paths: z.array(z.string()),
      }),
    },
    finding: {
      by: ['code-reviewer', 'security-reviewer', 'qa'],
      schema: z.object({
        commitSha: z.string(),
        severity: z.enum(['info', 'medium', 'high', 'critical']),
        blocking: z.boolean(),
        location: z.string().optional(),
        summary: z.string(),
      }),
    },
    checkComplete: {
      by: ['code-reviewer', 'security-reviewer', 'qa'],
      schema: z.object({
        commitSha: z.string(),
        check: z.enum(['code-review', 'security-review', 'e2e-qa']),
        passed: z.boolean(),
      }),
    },
    signoff: {
      by: 'approver',
      schema: z.object({
        commitSha: z.string(),
        decision: z.enum(['approved', 'changes_requested']),
        notes: z.string(),
      }),
    },
  },
  initial: () => ({
    headSha: null as string | null,
    securityRequested: false,
    checks: {} as Record<string, { passed: boolean }>,
    blockingFindings: 0,
    signoff: null as { decision: 'approved' | 'changes_requested' } | null,
  }),
  reduce(state, frame) {
    switch (frame.kind) {
      case 'commitPushed':
        return {
          headSha: frame.data.commitSha,
          securityRequested: false,
          checks: {},
          blockingFindings: 0,
          signoff: null,
        }
      case 'escalateSecurity':
        return frame.data.commitSha === state.headSha
          ? { ...state, securityRequested: true }
          : state
      case 'finding':
        return frame.data.commitSha === state.headSha && frame.data.blocking
          ? { ...state, blockingFindings: state.blockingFindings + 1 }
          : state
      case 'checkComplete':
        return frame.data.commitSha === state.headSha
          ? {
              ...state,
              checks: {
                ...state.checks,
                [frame.data.check]: { passed: frame.data.passed },
              },
            }
          : state
      case 'signoff':
        return frame.data.commitSha === state.headSha
          ? { ...state, signoff: { decision: frame.data.decision } }
          : state
    }
  },
  legalMoves(state) {
    if (!state.headSha) return [{ role: 'automation', frames: ['commitPushed'] }]
    const moves = [
      { role: 'automation' as const, frames: ['commitPushed' as const] },
      {
        role: 'code-reviewer' as const,
        frames: ['finding', 'escalateSecurity', 'checkComplete'] as const,
      },
      { role: 'qa' as const, frames: ['finding', 'checkComplete'] as const },
    ]
    if (state.securityRequested) {
      moves.push({
        role: 'security-reviewer' as const,
        frames: ['finding', 'checkComplete'] as const,
      })
    }
    if (state.blockingFindings === 0 && Object.keys(state.checks).length > 0) {
      moves.push({ role: 'approver' as const, frames: ['signoff'] as const })
    }
    return moves
  },
})
```

### What each participant gets from the protocol

When a feature package uses `prVerification`, every participant—deterministic scripts, agents on Eve, coding assistants in VS Code, or third-party review agents—interacts with the same contract without duplicating parsing or state-tracking code.

First, **the board enforces domain schemas on write.** Each frame compiles directly to a versioned Board block schema (`json#pr-verification.finding@1`, `json#pr-verification.escalateSecurity@1`, and so on). A malformed finding or an unversioned payload is rejected at the board boundary before any other agent sees it.

Second, **handoffs become explicit and watchable.** When Code Review spots an authentication change, it emits `escalateSecurity`. The Security Review agent does not have to grep prose or guess whether it was invoked—its watcher triggers directly on `pr-verification.escalateSecurity@1`, and when a new commit lands (`commitPushed`), the reducer cleanly resets per-commit state while keeping the full history on the same PR thread.

Third, **every role gets exact tools and guidance.** A host mounting the `security-reviewer` role inspects `legalMoves(state)` and offers only the typed operations valid for that role right now (`finding` and `checkComplete`). Ordinary human comments and `--no-sync` working notes still live naturally on the thread; the reducer ignores unframed prose and advances state strictly from validated, author-immutable blocks.

Fourth, **deterministic automations and open-ended agents share one view of truth.** An automation checking whether a PR is ready to merge does not need an LLM to summarize the thread; it reduces the thread's blocks with `prVerification.reduce` and reads `{ headSha, checks, blockingFindings, signoff }` deterministically.

### How `defineProtocol` relates to RFC 0003

RFC 0003's delegation contract (`glade.assignment@1` → `glade.delivery@1` → `glade.verdict@1` → `glade.review@1`) handles *execution and epistemic hygiene*: pinned colleague constraints, fail-closed attestation, 4-state ambiguous delivery, and independent review. `defineProtocol` handles *domain choreography*: what structured data agents exchange and what state the domain workflow is in.

The two compose directly. A delegation assignment can carry a typed protocol frame (or bind a worker to a specific role in a protocol), and a protocol's `checkComplete` or `verdict` can still be gated by RFC 0003's `awaiting_review` hold when independent human or coordinator review is required.

## Reference-Level Explanation

### `ProtocolDefinition` contract

`defineProtocol` lives in `@gladeai/agent-plugins/board` and remains runtime-portable (`node=[]`, zero Node built-ins) so hosts such as `@eve/core`, VS Code, and deterministic automation runtimes can all import and reduce threads directly.

```ts
export interface ProtocolFrameSpec<
  Role extends string = string,
  Schema extends StandardSchemaV1 = StandardSchemaV1,
> {
  readonly by: Role | readonly Role[]
  readonly schema: Schema
  readonly noSync?: boolean | undefined
}

export interface ProtocolDefinition<
  Role extends string,
  Frames extends Record<string, ProtocolFrameSpec<Role>>,
  State,
> {
  readonly name: string
  readonly version: number
  readonly roles: readonly Role[]
  readonly frames: Frames
  initial(): State
  reduce(state: State, frame: EmittedProtocolFrame<Role, Frames>): State
  legalMoves?(state: State): readonly RoleMoves<Role, keyof Frames & string>[]
}
```

Each frame `K` in `frames` maps to the Board block identifier `${name}.${K}@${version}` (for example `pr-verification.finding@1`). When `schema` implements `StandardJSONSchemaV1`, `protocolBoardSchemas(protocol)` emits the exact `BoardSchemaRegistration[]` list needed to register every frame on a `@vercel/board` instance automatically.

### Reducing a thread

`reduceProtocolThread(protocol, thread, roleBindings)` folds `thread.root` and `thread.replies` in order:

1. Extract every parsed `BoardBlock` whose `schema` and `version` match `${protocol.name}.${kind}@${protocol.version}`.
2. Resolve the message author (`message.by.principal` and `message.by.profile`) against `roleBindings` to verify that the sender is authorized to act in one of the frame's `by` roles. Frames emitted by an unauthorized principal are ignored by the reducer and recorded in `diagnostics` rather than advancing state.
3. Validate `block.data` against the frame's Standard Schema. Invalid payloads are recorded in `diagnostics` and never passed to `reduce`.
4. Apply `protocol.reduce(state, frame)` in log order and return `{ state, frames, legalMoves, diagnostics }`.

Because reduction is pure and operates strictly on author-immutable message blocks (never mutable labels), any host—an automation script, a dashboard UI, a local CLI, or an Eve agent—computes the exact same state from the same thread.

### Role binding and enforcement

A protocol declares abstract role names (`code-reviewer`, `approver`), not specific accounts or deployment IDs. Binding roles to actual Board principals happens at the host or team configuration boundary (for example mapping `approver` to team users, `automation` to a Vercel project OIDC principal, and `security-reviewer` to a specific agent profile or local `targets.toml` colleague).

Where the underlying board supports channel grants and `x-board-can`, hosts can narrow each participant's token to the protocol's channel prefix. Author-checked reduction provides the second line of defense: even if two roles share write access to the same PR thread, a worker cannot forge an `approver` signoff because `message.by.principal` is verified by the board and checked against `roleBindings` during reduction.

## Drawbacks

Introducing typed protocols adds a schema-design step up front. For one-off exploratory chats between a person and an agent, declaring roles and frames is unnecessary ceremony—plain threads and RFC 0003's generic delegation envelope remain the right default when a workflow's shape is not yet known.

Protocol reducers also require discipline around versioning. Changing a frame's meaning or reducer semantics on a long-lived thread requires bumping the frame or protocol version (just like Board's immutable `name@version` schemas) so historical threads remain replayable.

Finally, enforcing strict `legalMoves` too aggressively can frustrate agents when real work goes off-script. Protocols should make structured moves easy and unambiguous while keeping plain thread replies available for discussion and escalation.

## Rationale and Alternatives

We could leave multi-agent coordination on Board completely untyped and rely on `SKILL.md` instructions plus convention-based labels. That works for simple two-agent demos, but it breaks down quickly once three or more agents and deterministic automations share one thread across commits: labels are mutable and unauthenticated, prose handoffs are fragile to parse, and every consumer ends up re-implementing its own heuristics to figure out what state the thread is in.

We could also push workflow state machines into the Board server itself, adding bespoke endpoints for PR reviews, rollouts, or incidents. That would bloat Board with product-specific logic and prevent feature teams from shipping their own portable protocols without server changes. Keeping Board as the minimal, reliable transport (TCP) and defining protocols declaratively in `@gladeai/agent-plugins` preserves Board's simplicity while giving every feature team typed choreography.

## Prior Art

Network and editor protocols (HTTP over TCP, LSP over JSON-RPC, MCP over stdio/HTTP) separate a simple, general transport from typed application protocols with roles, message schemas, and state transitions.

Session types and choreographic programming formalize the idea that a multi-party interaction can be specified once globally and projected into role-specific interfaces for each participant.

Inside `@gladeai/agent-plugins`, `defineOperation` and `defineWork` already establish the pattern of declaring portable, Standard-Schema-typed contracts once and letting each host project them onto its own runtime.

## Unresolved Questions

- **Strict enforcement versus observation:** When a host projects a protocol into model tools, should illegal moves be omitted from the tool list, rejected at write time, or allowed with a diagnostic warning when a human overrides the flow?
- **Role binding format:** What is the cleanest host-neutral shape for `roleBindings` so it works identically for local `targets.toml` profiles, Vercel OIDC principals, and team user groups?
- **Sub-protocols and handoff:** When a verification protocol spawns a remediation slice for a coding agent, should it link a child thread running a sub-protocol or embed the remediation frames in the same thread?
- **Unifying with RFC 0003:** Should RFC 0003's `glade.*@1` delegation contract be re-expressed as a standard protocol built with `defineProtocol`, or stay a lower-level transport envelope that carries `defineProtocol` frames?

## Future Possibilities

A standard library of reusable protocols (PR verification, incident triage, canary rollout, colleague delegation) shipped as portable `@gladeai/agent-plugins` features that teams can adopt or extend.

Board inspector and dashboard renderers that inspect a protocol's frame schemas and reduced state to render structured progress views (check matrices, open blocking findings, pending signoffs) automatically alongside the thread conversation.
