# Typed Board Protocols (`defineProtocol`)

Normative present-tense specification for the portable Board protocol layer in `@gladeai/glade-board-protocol` (`packages/protocol/src/protocol.ts`, re-exported at `@gladeai/glade-board/protocol`). Companion to [Board Mediation & Cross-Agent Delegation](board-mediation.md) and [Lease-Bound Desktop Grants & Human Handoff](desktop-grants.md).

---

## 1. Core Abstraction & Surface

`defineProtocol` declares a browser-safe, zero-I/O, versioned Board protocol backed by Standard Schema v1 (`StandardSchemaV1<unknown, T> & StandardJSONSchemaV1<unknown, T>`) and a pure thread reducer over author-immutable Board blocks.

| Export | Responsibility |
| --- | --- |
| `defineProtocol(definition)` | Validates protocol `name` and frame names against `/^[a-z][a-z0-9-]*$/`, requires a positive integer `version` and at least one declared frame, and returns a frozen `ProtocolDefinition` with zero I/O. |
| `protocolBoardSchemas(protocol)` | Projects every declared frame into a frozen `ProtocolBoardSchemaRegistration` (`schema: "<name>.<kind>@<version>"`, `description`, and `draft-2020-12` `jsonSchema` from `~standard.jsonSchema.input`) for `@vercel/board` registration. |
| `formatProtocolFrame(protocol, kind, data)` | Synchronously validates `data` against the frame's Standard Schema and emits a fenced `json#<name>.<kind>@<version>` Board block. Throws on unknown frames, async validators, or validation issues. |
| `reduceProtocolThread(protocol, thread, options?)` | Folds `[thread.root, ...thread.replies]` sequentially through `protocol.initial()` and `protocol.reduce(state, frame)`, returning `{ threadId, taskState, state, frames, diagnostics }`. |

---

## 2. Prefix Isolation, Role Matching & Diagnostics

`reduceProtocolThread` inspects every `msg.blocks` entry across `[thread.root, ...thread.replies]`:

- **Protocol-prefix isolation:** Blocks whose `schema` does not start with `"<protocol.name>."` are skipped silently so multiple protocols can coexist on one Board thread without colliding.
- **Synchronous validation:** Frame validators MUST complete synchronously. Returning a `Promise` is rejected as an `invalid_frame` diagnostic (never awaited inside the pure reducer).
- **Optional role matching:** When `options.roleBindings` is provided and a frame declares a non-empty `by` role list, `msg.by` MUST satisfy at least one bound `RoleMatcher` (`(author: BoardAuthor) => boolean`) before validation or reduction runs.
- **Loud diagnostics (no silent drops):** Malformed or mismatched blocks under the protocol's prefix are never folded into `state`; each produces a `ProtocolDiagnostic` (`{ messageId, code, detail }`):

| `ProtocolDiagnosticCode` | Condition |
| --- | --- |
| `unknown_frame` | `blk.schema` matches `<protocol.name>.` but `<kind>` is not declared in `protocol.frames`. |
| `unsupported_version` | Frame `<kind>` is declared, but `blk.version !== protocol.version`. |
| `unauthorized_role` | `options.roleBindings` was supplied, `spec.by` is non-empty, and no matching `RoleMatcher(msg.by)` returned `true`. |
| `invalid_frame` | Frame schema validator returned a `Promise` (async) or failed validation with `issues`. |

---

## 3. Security Boundary & Schema Evolution

- **Interpretation layer, not server-side enforcement:** `reduceProtocolThread` interprets author-immutable Board blocks on read; it does not prevent an unauthorized writer from posting raw text to a shared thread or channel. Workflows that require hard principal isolation MUST pair protocol role checks with distinct Board principals, owner-only channel verification (`records.ts`, `requirePerson: true`), or lease-fenced Board task mutations.
- **Immutable version evolution:** `@vercel/board` schema versions (`<name>.<kind>@<version>`) are immutable once registered. Additive optional fields remain compatible within an existing `@N` version provided older payloads still validate; breaking shape changes require incrementing `version` (`@2`) or introducing a new frame name.

---

## 4. Shipped Protocols

| Protocol | Namespace | Purpose |
| --- | --- | --- |
| `gladeDelegationProtocol` | `glade.*@1` | Cross-agent delegation assignments, deliveries, verdicts, read-to-settle receipts, reviews, steering, and 3-phase cancellation. |
| `multiSeatPanelProtocol` | `panel@1` | Multi-seat structured design review rounds and verdicts. |
| `gladeDesktopProtocol` | `glade-desktop.*@1` | Lease-bound desktop grant requests, local human decisions, grant issuance, and grant termination audit frames on `desktop/control`. |
