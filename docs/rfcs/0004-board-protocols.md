---
stage: recommended
---

# RFC 0004: Typed Board Protocols (`defineProtocol`)

## Summary

Add `defineProtocol` to `@gladeai/glade-board-protocol` (re-exported at `@gladeai/glade-board/protocol`) to declare typed, versioned frame schemas and pure thread reducers over a Board thread. A protocol names its frames using `StandardSchemaV1 & StandardJSONSchemaV1`, compiles them into `@vercel/board` schema registrations (`json#<protocol>.<frame>@<version>`), and folds a thread's author-immutable blocks into deterministic domain state plus explicit diagnostics.

Rather than introducing a second state machine that competes with Board tasks or host tool-offering models, `defineProtocol` stays a pure interpretation primitive. The same protocol definition feeds worker runtimes, coordinator MCP tools, deterministic automations, and data-first UI projectors.

```ts
import {
  defineProtocol,
  formatProtocolFrame,
  protocolBoardSchemas,
  reduceProtocolThread,
} from '@gladeai/glade-board-protocol'

const protocol = defineProtocol({
  name: 'pr-verification',
  version: 1,
  frames: {
    finding: { by: ['reviewer'], schema: findingSchema },
    signoff: { by: ['approver'], schema: signoffSchema },
  },
  initial: () => ({ blockingIds: [] as string[], signoff: null as string | null }),
  reduce(state, frame) {
    /* pure log-order fold */
    return state
  },
})

const registrations = protocolBoardSchemas(protocol)
const block = formatProtocolFrame(protocol, 'signoff', { decision: 'approved' })
const { state, frames, diagnostics } = reduceProtocolThread(protocol, thread, { roleBindings })
```

Everyday present-tense reference documentation for the shipped surface lives in [docs/canon/board-protocols.md](../canon/board-protocols.md).

## Motivation

[RFC 0003](0003-board-mediation-and-delegation.md) establishes a portable `Board` contract and delegation envelope (`glade.assignment@1`, `glade.delivery@1`, `glade.verdict@1`, `glade.review@1`, `glade.steer@1`). That envelope answers transport and epistemic questions: who ran a turn, under what constraints, whether a reply arrived, and whether an independent reviewer accepted it.

The domain payload inside a turn, however, remains untyped prose (`summary` strings and loose references). Inside a single agent process, hosts validate structured inputs, outputs, and step transitions at every boundary. Once work crosses agent boundaries on a shared Board thread, that structure disappears.

Consider Code Review, Security Review, E2E QA, and an entry Automation sharing one pull-request thread across several commits. Without typed frames, Code Review flags an auth change in prose and hopes Security Review's watcher notices. When a new commit lands, every participant has to re-read the whole thread and guess which findings still block the latest head.

A message board should stay simple and domain-agnostic, the way TCP stays simple and application-agnostic. Nobody wants the Board server to hardcode PR verification, incident triage, or delegation. At the same time, nobody wants every workflow to hand-roll block parsing, schema registration tables, version-mismatch handling, and thread folding from scratch, as `collaboration.ts` initially had to do in RFC 0003.

`defineProtocol` provides that shared interpretation layer without building a competing workflow engine. It gives workflows one declarative place to define Board frames and a pure thread reducer, compiles those frames to Board's native JSON Schema validation, and reports schema, version, and authority anomalies as explicit diagnostics instead of silently dropping blocks.

## Guide-Level Explanation

### Specifying frames and pure thread reduction

A protocol has four parts:

- A lowercase kebab-case **name** and positive integer **version**.
- Its **frames**, each with a lowercase kebab-case name matching `@vercel/board`'s `name@version` schema rules, a `StandardSchemaV1 & StandardJSONSchemaV1` schema, and optional `by` role tags.
- An **initial** state factory.
- A pure **reduce** function that folds validated frames in log order.

Here is how a pull-request verification suite—combining an entry automation, Code Review, Security Review, E2E QA, and a human approver—declares its protocol:

```ts
import { defineProtocol } from '@gladeai/glade-board-protocol'
import { z } from 'zod'

export const prVerification = defineProtocol({
  name: 'pr-verification',
  version: 1,
  frames: {
    'commit-pushed': {
      by: ['automation'],
      description: 'Record a newly pushed PR head commit.',
      schema: z.object({
        commitSha: z.string().min(7),
        changedPaths: z.array(z.string()),
        previewUrl: z.string().url().optional(),
      }),
    },
    'escalate-security': {
      by: ['code-reviewer', 'automation'],
      description: 'Flag a commit for Security Review.',
      schema: z.object({
        commitSha: z.string().min(7),
        reason: z.string().min(1),
        paths: z.array(z.string()),
      }),
    },
    finding: {
      by: ['code-reviewer', 'security-reviewer', 'qa'],
      description: 'Record a structured review or QA finding.',
      schema: z.object({
        findingId: z.string().min(1),
        commitSha: z.string().min(7),
        severity: z.enum(['info', 'medium', 'high', 'critical']),
        blocking: z.boolean(),
        location: z.string().optional(),
        summary: z.string().min(1),
      }),
    },
    'check-complete': {
      by: ['code-reviewer', 'security-reviewer', 'qa'],
      description: 'Record completion of a verification check for a commit.',
      schema: z.object({
        commitSha: z.string().min(7),
        check: z.enum(['code-review', 'security-review', 'e2e-qa']),
        passed: z.boolean(),
      }),
    },
    signoff: {
      by: ['approver'],
      description: 'Record an explicit approver decision for a commit.',
      schema: z.object({
        commitSha: z.string().min(7),
        decision: z.enum(['approved', 'changes_requested']),
        notes: z.string(),
      }),
    },
  },
  initial: () => ({
    headSha: null as string | null,
    commits: {} as Record<
      string,
      {
        securityRequested: boolean
        checks: Record<string, boolean>
        blockingFindingIds: string[]
        signoff: 'approved' | 'changes_requested' | null
      }
    >,
  }),
  reduce(state, frame) {
    const ensureCommit = (sha: string) =>
      state.commits[sha] ?? {
        securityRequested: false,
        checks: {},
        blockingFindingIds: [],
        signoff: null,
      }

    switch (frame.kind) {
      case 'commit-pushed': {
        const sha = frame.data.commitSha
        return {
          headSha: sha,
          commits: { ...state.commits, [sha]: ensureCommit(sha) },
        }
      }
      case 'escalate-security': {
        const cur = ensureCommit(frame.data.commitSha)
        return {
          ...state,
          commits: {
            ...state.commits,
            [frame.data.commitSha]: { ...cur, securityRequested: true },
          },
        }
      }
      case 'finding': {
        const cur = ensureCommit(frame.data.commitSha)
        const ids =
          frame.data.blocking &&
          !cur.blockingFindingIds.includes(frame.data.findingId)
            ? [...cur.blockingFindingIds, frame.data.findingId]
            : cur.blockingFindingIds
        return {
          ...state,
          commits: {
            ...state.commits,
            [frame.data.commitSha]: { ...cur, blockingFindingIds: ids },
          },
        }
      }
      case 'check-complete': {
        const cur = ensureCommit(frame.data.commitSha)
        return {
          ...state,
          commits: {
            ...state.commits,
            [frame.data.commitSha]: {
              ...cur,
              checks: { ...cur.checks, [frame.data.check]: frame.data.passed },
            },
          },
        }
      }
      case 'signoff': {
        const cur = ensureCommit(frame.data.commitSha)
        return {
          ...state,
          commits: {
            ...state.commits,
            [frame.data.commitSha]: { ...cur, signoff: frame.data.decision },
          },
        }
      }
    }
  },
})
```

Tracking state per `commitSha` keeps reduction resilient to out-of-order delivery. A late finding for an earlier commit updates that commit's record without wiping `headSha`, and deduplicating `findingId` prevents retried deliveries from double-counting blocking issues.

### Composing with Board, agent hosts, and UI projectors

`defineProtocol` does not invent a parallel tool-offering or workflow engine. Instead, it plugs directly into the three layers that already exist:

- **Board schema registration:** `protocolBoardSchemas(prVerification)` emits the exact registration list (`pr-verification.commit-pushed@1`, `pr-verification.finding@1`, and so on) so `@vercel/board` validates every frame on write.
- **Agent features and tools:** A host or feature reads a thread, reduces it with `reduceProtocolThread(prVerification, thread)`, and emits new frames with `formatProtocolFrame(...)`, keeping its own tool-offering and admission rules intact.
- **Board UI projectors:** Because `reduceProtocolThread` returns pure data (`{ state, frames, diagnostics }`), a host embedding `@vercel/board`'s inspector can map `state` to header facts (`Checks: code-review ✓ · e2e-qa ✓`) and quiet diagnostics without touching inspector layout code.

Plain human replies—including inbound Slack or GitHub bridge messages, which `@vercel/board` strips blocks from—remain natural participants on the same thread. The reducer ignores unframed prose and advances state strictly from validated, author-immutable blocks.

### Unifying with RFC 0003 and subsequent protocols

RFC 0003's delegation blocks (`glade.assignment@1`, `glade.delivery@1`, `glade.verdict@1`, `glade.review@1`, `glade.steer@1`, later joined by `glade.receipt@1` and `glade.cancel@1` in [RFC 0007](0007-read-to-settle-and-delegation-provenance.md)) are expressed directly as `defineProtocol({ name: 'glade', version: 1, ... })`.

Using `defineProtocol` eliminates hand-rolled block-dispatch loops and unifies schema registration and diagnostics across delegation (`glade.*@1`), multi-seat review panels (`panel@1`), and lease-bound desktop grants ([RFC 0008](0008-lease-bound-desktop-grants-and-human-handoff.md), `glade-desktop.*@1`). Task-state mechanics—`awaiting_review` holds, fenced leases, and strict constraint checks—stay where they belong on Board's native `board.task` state machine.

## Reference-Level Explanation

### `defineProtocol` contract (`@gladeai/glade-board-protocol`)

`defineProtocol` lives in `packages/protocol/src/protocol.ts` and stays strictly runtime-portable (zero Node built-ins) so browser inspectors, VS Code extensions, Node supervisors, and deterministic automations can all import and reduce threads directly.

```ts
export type ProtocolSchema<T = unknown> = StandardSchemaV1<unknown, T> &
  StandardJSONSchemaV1<unknown, T>

export interface ProtocolFrameSpec<
  Role extends string = string,
  Schema extends ProtocolSchema = ProtocolSchema,
> {
  readonly schema: Schema
  readonly description?: string | undefined
  readonly by?: readonly Role[] | undefined
  readonly noSync?: boolean | undefined
}

export interface ProtocolDefinition<
  Name extends string,
  Role extends string,
  Frames extends Readonly<Record<string, ProtocolFrameSpec<Role>>>,
  State,
> {
  readonly name: Name
  readonly version: number
  readonly frames: Frames
  initial(): State
  reduce(state: State, frame: EmittedProtocolFrame<Frames>): State
}
```

Protocol names and frame names must be lowercase kebab-case (`^[a-z][a-z0-9-]*$`) so `${name}.${frame}@${version}` is always a valid `@vercel/board` schema identifier. Construction validates names, checks that `version` is a positive integer and at least one frame is declared, freezes the definition, and performs no I/O.

### Schema export and frame emission

`protocolBoardSchemas(protocol)` generates a frozen `ProtocolBoardSchemaRegistration[]` array by invoking each frame's `StandardJSONSchemaV1` `input({ target: 'draft-2020-12' })` generator.

`formatProtocolFrame(protocol, kind, data)` validates `data` synchronously against `protocol.frames[kind].schema` and returns the fenced `json#${protocol.name}.${kind}@${protocol.version}` block string ready for `board.post` or `board.reply`. Async validators and validation failures throw immediately rather than emitting partial blocks.

### Pure thread reduction with explicit diagnostics

`reduceProtocolThread(protocol, thread, options?)` folds `thread.root` and `thread.replies` in log order:

1. Match any `BoardBlock` whose `schema` starts with `${protocol.name}.`. Blocks belonging to other protocols are ignored silently so multiple protocols can share a thread.
2. If the frame name is unknown or `block.version !== protocol.version`, record an explicit diagnostic (`unknown_frame` or `unsupported_version`) rather than silently dropping the block.
3. If `options.roleBindings` is supplied and the frame declares a non-empty `by` list, check whether `message.by` satisfies at least one bound `RoleMatcher`. Unauthorized emissions are skipped by `reduce` and recorded as `unauthorized_role` diagnostics.
4. Validate `block.data` synchronously against the frame's Standard Schema. Async validators and schema issues are recorded as `invalid_frame` diagnostics and never passed to `reduce`.
5. Fold each valid frame through `protocol.reduce(state, frame)` and return `{ threadId, taskState, state, frames, diagnostics }`.

Because reduction reads only author-immutable blocks (never mutable labels) and performs no I/O, any reader—an agent, a deterministic automation, or a UI projector—computes the exact same state from the same thread.

## Drawbacks

Declaring a protocol adds a schema-design step up front. For one-off exploratory chats, plain threads and RFC 0003's generic delegation envelope remain the right default until a workflow's structured messages stabilize.

Board schema versions (`name@version`) are immutable once registered, so breaking shape changes require bumping the version (`@2`) or introducing a new frame name. Additive optional fields (such as optional `machine` or `origin` fields on `glade.assignment@1`) stay backwards-compatible within `@1` as long as older payloads still validate and reducers treat them as optional. Keeping `unsupported_version` as a loud diagnostic ensures version skew is never hidden.

Finally, `reduceProtocolThread` is strictly a client-side interpretation layer, not a server-side gatekeeper. If an application needs hard enforcement that a worker cannot spoof an approver's frame, it must pair role checks with distinct Board principals, owner-only channel verification (`records.ts`), or lease-fenced Board task mutations.

## Rationale and Alternatives

An earlier draft of this RFC included a `legalMoves(state)` state machine and standalone role-scoped tool projection directly inside `defineProtocol`.

A four-seat design review exposed three problems with that broader scope:

- It created a competing state machine alongside `board.task` that could bypass RFC 0003's `awaiting_review` hold.
- It duplicated host tool-offering and admission models instead of composing with them.
- It relied on ambient read-time `roleBindings` that were not anchored in the immutable log.

Narrowing `defineProtocol` to pure frame schemas, Board schema generation, and diagnostic thread reduction removes all three conflicts. Workflows still get typed, validated, programmatically reducible multi-agent threads over a simple Board transport.

We also considered adding a channel-scoped latest-per-key reducer (`reduceProtocolChannel`) for non-thread status channels such as `delegation/workers` presence, `delegation/policies`, `sessions/*`, and `desktop/control`. In practice, those channels depend on strict owner-only channel verification (`records.ts`, `requirePerson`) paired with per-channel TTL rules. Keeping channel-level auth and TTL handling in `records.ts` leaves `defineProtocol` focused strictly on pure thread reduction without conflating authentication policy with folding.

## Prior Art

Network and editor protocols (HTTP over TCP, LSP over JSON-RPC) separate a simple transport from versioned application frames.

Glade's presentation architecture separates pure interpretation of recorded facts from surface formatting, keeping unknown encodings visible as diagnostics rather than hiding them.

Standard Schema (`StandardSchemaV1` and `StandardJSONSchemaV1`) provides a library-agnostic validation and JSON Schema contract so protocols stay independent of any single validator implementation.

## Unresolved Questions

None. All design questions for v1 are settled; optional `@1` → `@2` frame `upcast` hooks and pinned thread-root role-binding anchors are deferred as additive follow-ups below.

## Future Possibilities

- A small catalog of reusable domain protocols (PR verification, incident triage, canary rollout) built on `defineProtocol` and paired with matching UI projectors for `@vercel/board`'s inspector.
- Optional `@1` → `@2` frame `upcast` hooks if a long-lived thread ever requires folding historical `@1` frames into a breaking `@2` reducer without splitting thread history.
- Pinned thread-root role-binding anchors if multi-user team boards with rotating membership need deterministic historical replay beyond read-time `roleBindings`.
