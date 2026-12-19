---
stage: available
---

# RFC 0005: Runtime-Managed Worktrees and Board Checkpoints

## Summary

Add `workspaceMode: "worktree"` and Board-attached thin Git bundle checkpoints to `@gladeai/agent-plugins/board`, `@gladeai/agent-plugins/collaboration`, and `@gladeai/agent-plugins-board`. The worker runtime—never the sandboxed LLM—owns Git preparation and snapshotting: it materializes an isolated per-attempt worktree from a supervisor-owned cache clone at a pinned `project.revision`, runs the colleague inside it, and attaches a thin Git bundle (`base..snap`) plus human-readable diffstat/manifest to the verdict. Explicit `glade-board fetch <thread>` and `glade-board publish <thread> [--pr]` commands then let any machine import or promote a reviewed checkpoint to a branch without auto-pushing unreviewed code to public repositories.

## Motivation

Real cross-machine delegation between macOS and Windows exposes four workflows that fail or require fragile prose workarounds today:

1. **Same-session colleague reviews** of uncommitted local changes on another machine.
2. **Offloading implementation branches** to a sandboxed worker (such as Codex in an unelevated sandbox or Claude with Read/Write tools only) that cannot run `git fetch`, `git push`, or `gh pr create`.
3. **Picking up across machines** (continuing work started on one laptop from another laptop the next morning).
4. **OS-specific verification** (sending a pinned snapshot to Windows or macOS to run platform checks).

Asking the LLM in prose to create a worktree, fetch `origin/main`, commit, clean up, and export a bundle burns turns, fails inside network-restricted sandboxes, and risks mutating the operator's primary checkout. Meanwhile, automatically pushing draft `glade/*` branches to `origin` on every turn is unsafe on public open-source repositories: pushed commits are immediately public, trigger push CI workflows, and remain fetchable by SHA even after branch deletion.

Separating **private checkpoint transport** (Board attachments) from **explicit publication** (`glade-board publish`) lets sandboxed workers edit files cleanly while keeping GitHub history and credentials under host control.

## Guide-Level Explanation

### The mental model: the worker edits files; `glade-board` owns Git

A delegated code task has three stages:

1. **Prepare (before the LLM starts):** The caller pins `project.revision` (an exact Git commit OID) and sets `workspaceMode: "worktree"`. For uncommitted local edits, the caller may also attach an inbound thin bundle (`--dirty`). On the receiving machine, `glade-board` fetches `project.revision` into a supervisor-owned bare cache clone, checks out a fresh detached worktree for this attempt (applying any inbound checkpoint), and starts the colleague with that worktree as its sole working directory.
2. **Checkpoint (after the LLM finishes):** If the worktree changed, `glade-board` creates a synthetic snapshot commit using a temporary `GIT_INDEX_FILE` (`git add -A` + `git commit-tree`) without touching the user's primary checkout, exports a thin Git bundle (`base..snap`), uploads it as a `noSync` Board attachment on the verdict reply, and includes a human-readable diffstat and file manifest in the verdict text.
3. **Consume or promote (from any machine):**
   - `glade-board fetch <thread>` downloads the verdict's checkpoint bundle and imports it into `refs/glade/<thread>/r<N>` in the local repository without touching the active working tree.
   - `glade-board publish <thread> [--branch <name>] [--pr]` explicitly pushes a verified checkpoint ref to `origin` (creating the remote branch only if absent) and optionally opens a pull request.

### Multi-round continuations and garbage collection

Because the **checkpoint chain** (`base → r1 → r2`) is the source of truth rather than any single machine's disk directory:

- Each attempt gets its own ephemeral worktree rebuilt from `project.revision` plus the predecessor checkpoint.
- Round 2 can continue cleanly even after the original checkout moves on—or on a different machine if starting a fresh runner from the named contribution.
- Idle worktrees can be garbage-collected safely once the verdict attachment is confirmed on the Board.

## Reference-Level Explanation

### 1. Board attachments on `BoardHandle` (`@gladeai/agent-plugins/board`)

Extend `BoardHandle` with portable attachment primitives backed by `@vercel/board`'s `upload`, `download`, and message `attachments` fields:

```ts
export interface BoardAttachment {
  readonly id: string
  readonly name: string
  readonly contentType: string
  readonly size: number
}

export interface BoardAttachmentUpload {
  readonly name: string
  readonly contentType: string
  readonly data: Uint8Array
}
```

- `BoardMessage` exposes `readonly attachments?: readonly BoardAttachment[]`.
- `BoardMessageInput` and `BoardTaskCreateInput` accept `readonly attachments?: readonly BoardAttachment[]`.
- `BoardHandle` exposes optional `upload(input: BoardAttachmentUpload): Promise<BoardAttachment>` and `download(id: string): Promise<Uint8Array>`.
- Backends without file storage return a clear refusal (`no_files`); `local()` and hosted Vercel Boards support uploads up to a 4 MB v1 cap per checkpoint bundle.

### 2. Assignment and verdict metadata (`@gladeai/agent-plugins/collaboration`)

Additive optional fields within `@1` (compatible with existing open-object registered schemas per RFC 0004):

- `GladeAssignmentV1.project`:
  - `workspaceMode?: 'required' | 'none' | 'worktree'`
  - `revision?: string` (exact 40-char or 64-char Git commit OID)
  - `inputCheckpoint?: { attachmentId: string; baseOid: string; commitOid: string; sha256: string; files: readonly string[] }`
- `GladeVerdictV1`:
  - `checkpoint?: { attachmentId: string; baseOid: string; commitOid: string; treeOid: string; sha256: string; files: readonly string[]; diffstat: string }`

Workers that do not understand `workspaceMode: "worktree"` must reject the task rather than silently running inside the user's primary checkout.

### 3. Security and Git isolation boundaries (`@gladeai/agent-plugins-board`)

- **Supervisor-owned bare cache clone:** Per-project bare clones live under `<glade-board-root>/git-cache/<slug>.git` (and on Windows, worktrees use a short root such as `<localAppData>\gbw\<id>` with `core.longpaths=true` to avoid `MAX_PATH` failures). The user's primary checkout is never modified during worker execution.
- **Host Git hardening against sandbox tampering:** Every supervisor Git invocation after the LLM runs must pass explicit `--git-dir` and `--work-tree`, disable hooks (`-c core.hooksPath=/dev/null` / `NUL` on Windows), disable `core.fsmonitor=false`, and keep the bare `.git` directory outside the worker's writable sandbox root.
- **Secret and size guards:** Before uploading a checkpoint bundle, refuse bundles exceeding 4 MB (preserving the local bundle path in the verdict for manual recovery), emit the full included file list in the manifest, and refuse obvious secret files (`.env`, private key files) unless explicitly opted in.
- **Publication policy:** `glade-board publish` is strictly explicit (never automatic on turn completion). Per-project `[projects.*]` may configure `publish = "never" | "on-request"` (default `"on-request"`).

### 4. CLI and MCP surface

- `board_delegate`: accepts `workspaceMode: "worktree"` and optional `revision` (auto-resolved from caller's `HEAD` when omitted with `workspaceMode: "worktree"`).
- `glade-board fetch <threadId> [--round <n>] [--ref <name>]`: downloads the checkpoint bundle and imports it into `refs/glade/<threadId>/r<n>`.
- `glade-board publish <threadId> [--branch <name>] [--pr]`: verifies the checkpoint, pushes to the configured remote (refusing to overwrite an existing remote branch), and optionally creates a PR via `gh pr create`.

## Drawbacks

- **Cold worktrees:** A fresh detached worktree does not contain `node_modules`, `.env`, or build caches. Pure code-editing and unit-test turns are fast, while heavy builds or Playwright runs may require dependency installation or explicit per-project cache configuration.
- **Opaque binary attachment:** Thin `.bundle` files cannot be read directly in a browser; the verdict text carries the diffstat and file manifest so reviewers can inspect scope without fetching first.
- **4 MB attachment cap in v1:** Very large binary diffs or generated assets will fail checkpoint upload cleanly and require explicit branch publication or manual recovery.

## Rationale and Alternatives

- **Unified `.patch` instead of thin Git bundle:** Patches are directly readable as text, but `git apply` across macOS and Windows suffers from `core.autocrlf`, executable-bit (`100755`/`100644`), symlink, rename, and binary edge cases that break exact tree-OID verification. Thin bundles transfer exact Git objects with cryptographic integrity and zero line-ending drift, while diffstat + manifest in the verdict preserves human readability.
- **Automatic `glade/*` draft branch push on every turn:** Convenient for GitHub CI, but unsafe as a default on public repositories (permanent SHA exposure, noisy push CI runs) and unusable when a worker host lacks GitHub push credentials. Keeping `publish` as an explicit promotion step preserves the ergonomic upside without the leak risk.
- **Letting the LLM run Git worktree/push commands via skill prose:** Fragile across sandboxes (`unelevated` Codex and Read/Write-only Claude cannot push or reliably fetch) and wastes turns on mechanical Git plumbing.

## Prior Art

- Git's native `git bundle` and `git worktree` primitives.
- `@vercel/board` message attachments (`upload` / `download`), `noSync` channel messages, and fenced task leases (RFC 0003).

## Unresolved Questions

- **Inbound `--dirty` file selection UX:** Should `--dirty` capture all tracked modifications plus non-ignored untracked files by default (with a confirmation/manifest), or tracked modifications only unless `--include-untracked` is passed?
- **Worktree dependency bootstrapping:** For OS-specific verification (Workflow 4), should a future iteration support locally configured (never caller-supplied) `prepare` commands in `[projects.*]` to link or install `node_modules`?
- **Attachment retention:** Verify hosted `@vercel/board` retention and deletion semantics for `noSync` checkpoint bundles in Stage 2/3.

## Future Possibilities

- **`glade-board park` / `glade-board resume`:** Human-driven cross-machine laptop handoff (no LLM turn) built directly on the same thin-bundle checkpoint primitive.
- **Opt-in `publish = "auto"` for verified-private repositories:** Only after a live visibility check confirms the remote repository is private.
