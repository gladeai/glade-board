---
stage: available
---

# RFC 0004: Typed Board Protocols (`defineProtocol`)

## Summary

Add a `defineProtocol` abstraction to `@gladeai/agent-plugins/board` for specifying typed, versioned frame schemas and pure thread reducers over a board. A protocol declares its named frames (backed by `StandardSchemaV1 & StandardJSONSchemaV1`), compiles them into `@vercel/board` schema registrations (`json#<protocol>.<frame>@<version>`), and folds a thread's author-immutable blocks into deterministic domain state plus explicit diagnostics. Rather than introducing a second state machine that competes with `board.task` or `defineFeature`, `defineProtocol` stays a pure interpretation primitive that feeds both portable features (`defineObservation` / `defineAct`) and data-first Board UI projectors (`ThreadProjector`).

## Motivation

[RFC 0003](0003-board-mediation-and-delegation.md) adds a portable `Board` capability and a delegation contract (`glade.assignment@1`, `glade.delivery@1`, `glade.verdict@1`, `glade.review@1`, `glade.steer@1`). That contract establishes transport and epistemic hygiene—who ran a turn, under what constraints, whether a reply arrived, and whether an independent reviewer accepted it. The domain payload inside a delegation turn, however, is still untyped prose (`summary` strings and loose `artifactRefs`).

Inside a single agent, `@gladeai/agent-plugins` is much stricter. A feature declares exact input and output schemas (`defineOperation`) and explicit step transitions (`defineWork`), and the host validates every boundary automatically. Once work crosses agent boundaries on a board—for instance, Code Review, Security Review, E2E QA, and an entry Automation sharing one pull-request thread across commits—that structure vanishes. Code Review flags an auth change in prose and hopes Security Review's watcher recognizes it. When a new commit lands, every participant has to re-read the thread and guess which findings still block the latest commit.

A message board should stay simple and domain-agnostic, the way TCP stays simple and application-agnostic. Nobody wants the board server to hardcode PR verification, incident triage, or delegation. At the same time, nobody wants every feature package to hand-roll block parsing, schema registration tables, version-mismatch handling, and thread folding from scratch—as `collaboration.ts` had to do in RFC 0003.

`defineProtocol` provides that shared interpretation layer without building a competing workflow engine. It gives feature teams one declarative place to define their board frames and thread reducer, compiles those frames to Board's native JSON Schema validation, and surfaces schema, version, and authority anomalies as explicit diagnostics instead of silently dropping data.

## Guide-Level Explanation

### Specifying frames and pure thread reduction

A protocol has four parts: a lowercase **name** and **version**, its **frames** (lowercase kebab-case names matching `@vercel/board`'s `name@version` schema rules, each with a `StandardSchemaV1 & StandardJSONSchemaV1` schema and optional `by` role tags), an **initial** state factory, and a pure **reduce** function that folds validated frames in log order.

Here is how a pull-request verification suite—combining an entry automation, Code Review, Security Review, E2E QA, and a human approver—declares its protocol:

```ts
import { defineProtocol } from '@gladeai/agent-plugins/board'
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

Notice how tracking state per `commitSha` keeps reduction resilient to out-of-order delivery: a late finding for an earlier commit updates that commit's record without wiping `headSha`, and deduplicating `findingId` prevents retried deliveries from double-counting blocking issues.

### Composing with `defineFeature`, Board, and UI projectors

`defineProtocol` does **not** invent a parallel tool-offering or workflow engine. Instead, it plugs directly into the three layers that already exist:

- **Board schema registration:** `protocolBoardSchemas(prVerification)` emits the exact `BoardSchemaRegistration[]` list (`pr-verification.commit-pushed@1`, `pr-verification.finding@1`, and so on) so `@vercel/board` validates every frame on write.
- **Portable features (`defineFeature`):** A feature uses `defineObservation` (bound to `Board.read(...)`) to read and reduce a thread with `reduceProtocolThread(prVerification, thread)`, and uses `defineAct` to emit frames—preserving `defineFeature`'s static `offered(ref)` model and `defineAct`'s admission rules.
- **Board UI projectors (`ThreadProjector`):** Because `reduceProtocolThread` returns pure data (`{ state, frames, diagnostics }`), a host embedding `@vercel/board`'s inspector can pass a 10-line `ThreadProjector` that turns `state` into header facts (`Checks: code-review ✓ · e2e-qa ✓`) and quiet diagnostics without touching the inspector's styling or layout.

Plain human replies—including inbound Slack or GitHub messages, which `@vercel/board` strips blocks from—remain natural participants on the same thread. The reducer ignores unframed prose and advances state strictly from validated, author-immutable blocks.

### Unifying with RFC 0003 (`collaboration.ts`)

RFC 0003's five delegation blocks (`glade.assignment@1`, `glade.delivery@1`, `glade.verdict@1`, `glade.review@1`, `glade.steer@1`) are themselves an instance of `defineProtocol` (`name: 'glade'`, `version: 1`). Expressing them through `defineProtocol` eliminates hand-rolled block-dispatch loops and unifies schema registration and diagnostic reporting across delegation and domain protocols, while keeping RFC 0003's task-state mechanics (`awaiting_review` holds, fenced leases, strict constraint checks) where they belong—on Board's native `board.task` state machine.

## Reference-Level Explanation

### `defineProtocol` contract (`@gladeai/agent-plugins/board`)

`defineProtocol` lives in `@gladeai/agent-plugins/board` (re-exported from `src/protocol.ts`) and remains runtime-portable (`node=[]`, zero Node built-ins) so browser-safe hosts such as `@eve/core`, VS Code, and deterministic Automations can all import and reduce threads directly.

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

Protocol names and frame names must be lowercase kebab-case (`^[a-z][a-z0-9-]*$`) so `${name}.${frame}@${version}` is always a valid `@vercel/board` schema identifier. Construction validates these names synchronously and performs no I/O.

### Schema export and frame emission

`protocolBoardSchemas(protocol)` generates a frozen `BoardSchemaRegistration[]` array by invoking each frame's `StandardJSONSchemaV1` `input({ target: 'draft-2020-12' })` generator.

`formatProtocolFrame(protocol, kind, data)` validates `data` synchronously against `protocol.frames[kind].schema` and returns the fenced `json#${protocol.name}.${kind}@${protocol.version}` block string ready for `board.post` or `board.reply`.

### Pure thread reduction with explicit diagnostics

`reduceProtocolThread(protocol, thread, options?)` folds `thread.root` and `thread.replies` in log order:

1. Match any `BoardBlock` whose `schema` starts with `${protocol.name}.`.
2. If the frame name is unknown or `block.version !== protocol.version`, record an explicit diagnostic (`unknown_frame` or `unsupported_version`) rather than silently dropping the block.
3. If `options.roleBindings` is supplied and the frame declares `by`, check whether `message.by` satisfies one of the allowed roles; unauthorized emissions are ignored by `reduce` and recorded as `unauthorized_role` diagnostics.
4. Validate `block.data` against the frame's Standard Schema; invalid payloads are recorded as `invalid_frame` diagnostics and never passed to `reduce`.
5. Fold each valid frame through `protocol.reduce(state, frame)` and return `{ threadId, taskState, state, frames, diagnostics }`.

Because reduction operates strictly on author-immutable blocks (never mutable labels) and never performs I/O, any reader—an agent, a deterministic automation, or a UI projector—computes the exact same result from the same thread.

## Drawbacks

Declaring a protocol adds a schema-design step up front. For one-off exploratory chats, plain threads and RFC 0003's generic delegation envelope remain the right default until a workflow's structured messages stabilize.

Because Board's schema versions are immutable (`name@version`), breaking changes require bumping the version (`@2`) or introducing a new frame name. **Additive optional fields** (such as adding optional `machine` to `glade.assignment@1` and `glade.delivery@1`) remain backwards-compatible within `@1` as long as older payloads still validate and reducers treat the field as optional. Keeping `unsupported_version` as a loud diagnostic ensures incompatible version skew is never hidden.

Finally, `reduceProtocolThread` is strictly an *interpretation* layer, not a server-side gatekeeper: if an application needs hard enforcement that a worker cannot spoof an approver's frame, it must still pair role checks with distinct Board principals or channel grants.

## Rationale and Alternatives

An earlier draft of this RFC included a `legalMoves(state)` state machine and standalone role-scoped tool projection directly inside `defineProtocol`. A 4-seat design review exposed three real problems with that broader scope: it created a competing state machine alongside `board.task` (capable of bypassing RFC 0003's `awaiting_review` hold), duplicated `defineFeature`'s static `offered(ref)` tool-offering model, and relied on ambient read-time `roleBindings` that aren't anchored in the log.

Narrowing `defineProtocol` to pure frame schemas, Board schema generation, and diagnostic thread reduction removes every one of those conflicts while still delivering the core win: typed, validated, programmatically reducible multi-agent threads over a simple Board transport.

## Prior Art

Network and editor protocols (HTTP over TCP, LSP over JSON-RPC) separate a simple transport from versioned application frames.

Glade's presentation architecture (`src/presentation/README.md`) separates pure interpretation of recorded facts (`operation-content.ts`, `blocks.ts`) from surface formatting, keeping unknown encodings visible as raw diagnostics.

Inside `@gladeai/agent-plugins`, `defineOperation` and `defineWork` establish the pattern of Standard-Schema-typed portable contracts that hosts inspect statically and project onto their own runtimes.

## Unresolved Questions

- **Mid-thread schema upgrades (`@1` → `@2`):** Should a future revision support optional per-frame `upcast` hooks so a `@2` reducer can fold historical `@1` frames on long-lived PR threads without splitting thread history?
- **Channel-scoped latest-per-key reduction:** `reduceProtocolThread` folds a single thread; non-thread status channels such as `delegation/workers` presence want a matching latest-per-key channel reducer (`reduceProtocolChannel`) with TTL freshness.
- **Role-binding anchors:** For team boards where role membership changes over time, should `roleBindings` eventually be anchorable in a pinned thread-root block so historical replay stays deterministic?

## Future Possibilities

A small catalog of reusable domain protocols (PR verification, incident triage, canary rollout) built on `defineProtocol` and paired with matching `ThreadProjector`s for `@vercel/board`'s inspector.
