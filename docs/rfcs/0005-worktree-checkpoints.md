---
stage: recommended
---

# RFC 0005: Runtime-Managed Worktrees and Board Checkpoints

## Summary

This RFC adds `workspaceMode: 'worktree'` and Board-attached thin Git bundle checkpoints across `@gladeai/glade-board-protocol` (re-exported at `@gladeai/glade-board/protocol`), `@gladeai/glade-board`, and the native `glade-worker` engine.

The worker runtime owns Git preparation and snapshotting. Before a turn starts, `glade-worker` materializes a standalone, detached repository in the attempt directory at the exact base commit, including any inbound `--dirty` checkpoint. After the turn finishes, it exports the final working files as a thin Git bundle (`base..snap`) attached to the verdict alongside a readable diffstat and file manifest.

Explicit `glade-board fetch <thread>` and `glade-board publish <thread> [--pr]` commands then let any machine import or promote a reviewed checkpoint to a remote branch without auto-pushing unreviewed code to public repositories. For the current normative specification, see [Board Mediation canon](../canon/board-mediation.md).

## Motivation

Cross-machine delegation between macOS and Windows runs into four recurring code workflows: asking a remote colleague to review uncommitted local edits, offloading an implementation branch to a sandboxed worker (such as unelevated Codex or Read/Write-only Claude) that cannot run `git fetch`, `git push`, or `gh pr create`, picking up unfinished work on another machine the next morning, and sending a pinned snapshot to another OS for platform-specific verification.

Asking the LLM in prose to create a worktree, fetch `origin/main`, commit, clean up, and export a bundle fails across all four. It burns turns on mechanical plumbing, breaks inside network-restricted sandboxes, and risks mutating the operator's primary checkout.

Automatically pushing draft `glade/*` branches to `origin` on every turn is unsafe on public open-source repositories. Pushed commits become public immediately, trigger push CI workflows, and stay fetchable by SHA even after branch deletion.

Separating **private checkpoint transport** (Board attachments) from **explicit publication** (`glade-board publish`) lets sandboxed workers edit files safely while keeping GitHub history and credentials under host control.

The original materializer checked out files from the bare cache into a directory with no `.git`. A repository script that called `git ls-files` could no longer enumerate its inputs, and an editor could no longer show the worker's diff. Giving the attempt its own object database and index lets both tools work inside the sandbox. The host can still checkpoint the result using only the final files and the base commit it selected.

## Guide-Level Explanation

### The attempt owns its local repository and the host owns its checkpoint

A delegated code task moves through three stages.

![Runtime-managed worktrees and thin Git bundle checkpoints: glade-worker prepares an isolated detached worktree from a bare cache clone, exports hardened thin Git bundles onto Board verdicts, and lets any machine fetch locally or explicitly publish to origin across multi-round checkpoint chains](assets/0005-worktree-checkpoints.svg)

In the **prepare** stage, the caller requests `workspaceMode: 'worktree'`, optionally pins `project.revision` to an exact Git commit OID, and may attach uncommitted local edits with `--dirty`. On the receiving machine, `glade-worker` updates a supervisor-owned bare cache clone, imports any inbound checkpoint, and creates a standalone detached repository at the resulting exact base OID. The attempt has a real `.git/` directory with no remote or hooks and no shared object storage with the cache. Commands such as `git ls-files`, `git diff`, and `git status`, as well as IDE source-control features, can therefore see the repository and its changes without access to the host cache.

In the **checkpoint** stage, the host seeds its temporary index from the base in the external bare cache (`git read-tree`) and stages the final working files (`git add -A`). A colleague can commit an edit and then revise it again. The checkpoint contains the final revision in a single synthetic commit whose parent is the base (`git commit-tree`). If the tree changed, the host exports a thin Git bundle (`base..snap`), attaches it to the `glade.verdict@1` reply, and appends a readable diffstat and file manifest to the verdict summary.

In the **consume or promote** stage, any machine with a checkout of the project can inspect the result locally or publish it explicitly to `origin`:

```bash
# 1. Delegate uncommitted local edits into a remote isolated worktree
glade-board delegate --colleague reviewer --dirty \
  --summary "Implement retry backoff and add unit tests."

# 2. Import the verdict's checkpoint locally without touching your working tree
glade-board fetch msg_01abc...
git diff HEAD..refs/glade/msg_01abc.../r1

# 3. Explicitly promote the reviewed checkpoint to a new remote branch and PR
glade-board publish msg_01abc... --branch feat/retry-backoff --pr
```

### Multi-round continuations and cleanup

The **checkpoint chain** (`base -> input -> r1 -> r2`) is the source of truth instead of any single machine's disk directory. Each attempt runs in an ephemeral detached worktree rebuilt from `project.revision` plus any predecessor checkpoint, so Round 2 continues even after the original checkout moves on or across linked follow-up threads (see [RFC 0007](0007-read-to-settle-and-delegation-provenance.md)).

Attempt worktrees and their host sessions can remain warm across follow-up rounds and are reaped after settlement or expiry. Cold continuations reconstruct the checkpoint chain. The standalone repository replaces the earlier `.git`-free checkout described in RFC 0009. Its retention and cleanup rules still apply. [RFC 0009](0009-host-session-and-local-resource-lifecycle.md) and [resource lifecycle canon](../canon/resource-lifecycle.md).

## Reference-Level Explanation

### 1. Board attachments on `BoardHandle` (`@gladeai/glade-board-protocol/board`)

`BoardHandle` exposes portable attachment primitives backed by `@vercel/board`'s `upload`, `download`, and message `attachments` fields:

```ts
export interface BoardAttachment {
  readonly id: string
  readonly name: string
  readonly contentType: string
  readonly size: number
}

export interface BoardAttachmentUpload {
  readonly name: string
  readonly contentType?: string | undefined
  readonly data: Uint8Array
}

export interface BoardMessage {
  // ...existing message fields
  readonly attachments?: readonly BoardAttachment[] | undefined
}

export interface BoardMessageInput {
  // ...existing input fields (inherited by BoardTaskCreateInput)
  readonly attachments?: readonly BoardAttachment[] | undefined
}

export interface BoardHandle {
  // ...existing board operations
  upload?(input: BoardAttachmentUpload): Promise<BoardAttachment>
  download?(id: string): Promise<Uint8Array>
}
```

Backends without file storage omit `upload` and `download`, causing checkpoint callers to return explicit refusals (such as `upload_unavailable`). Local SQLite and hosted Vercel Boards support checkpoint bundle uploads up to the `4 MiB` (`4 * 1024 * 1024` bytes) v1 cap.

### 2. Assignment and verdict metadata (`@gladeai/glade-board-protocol/collaboration`)

Additive optional fields within `@1` remain compatible with existing open-object registered schemas per [RFC 0004](0004-board-protocols.md):

```ts
export interface GladeCheckpointRef {
  readonly attachmentId: string
  readonly baseOid: string
  readonly commitOid: string
  readonly treeOid?: string | undefined
  readonly sha256: string
  readonly files: readonly string[]
  readonly diffstat?: string | undefined
}

export interface GladeAssignmentV1 {
  readonly project: {
    readonly name: string
    readonly workspace?: string | undefined
    readonly workspaceMode?: 'required' | 'none' | 'worktree' | undefined
    readonly revision?: string | undefined // 40-char or 64-char Git commit OID
    readonly inputCheckpoint?: GladeCheckpointRef | undefined
  }
  // ...existing assignment fields
}

export interface GladeVerdictV1 {
  // ...existing verdict fields
  readonly checkpoint?: GladeCheckpointRef | undefined
}
```

Workers that do not understand `workspaceMode: 'worktree'` reject the task instead of running inside the user's primary checkout.

### 3. Security and Git isolation boundaries (`glade-worker` and `@gladeai/glade-board`)

All Git worktree operations execute in the native Rust engine (`crates/glade-worker/src/worktree.rs`, exposed via `glade-worker worktree ensure-cache|materialize|export|snapshot|import|inspect-head --json`) and are called from `packages/glade-board/src/worktree.ts`:

| Boundary | Enforced behavior |
| --- | --- |
| **Bare cache clone** | Per-project bare clones live under `<glade-board-root>/git-cache/<slug>.git`, outside the worker's writable sandbox. The primary checkout is never modified during worker execution. |
| **Attempt worktrees** | Detached standalone repositories live under `<glade-board-root>/worktrees/` on Unix and `%LOCALAPPDATA%\gbw` on Windows (avoiding `MAX_PATH` failures). Each has a disposable real `.git/`, no remote or hooks, and no shared inodes, object alternates, or cache pointer. Retention follows the resource lifecycle. |
| **Hardened Git configuration** | The attempt repository sets `core.hooksPath=/dev/null` (`NUL` on Windows), `core.fsmonitor=false`, `core.longpaths=true`, and `core.autocrlf=false`. Host Git operations also apply these settings. |
| **Secret file guard** | Hard-refuses inbound and outbound bundles containing `.env`, `.env.*`, `id_rsa`, `id_ed25519`, `id_ecdsa`, `.pem`, `.p12`, `.pfx`, or `.key`. |
| **Bundle size guard** | Hard-refuses bundles exceeding `4 MiB` (`4 * 1024 * 1024` bytes). Outbound worker refusals emit a `failed` verdict (`error: 'checkpoint_export_failed'`) with the refusal details and hold in `awaiting_review`. |
| **Publication policy** | `glade-board publish` is strictly explicit (never run on turn completion) and honors `[projects.*].publish` in `targets.toml`. |

For a bare cache of at most 64 MiB, materialization copies its objects with `--no-hardlinks`, preserving the available history. If the cache itself borrows objects through alternates, Git transfers full history for the selected commit into the attempt's own object store. For a larger cache, it materializes only the selected commit and its tree. Git records that commit in `.git/shallow`, so `git log` initially shows one commit with the original OID.

Export runs `git --git-dir <bare> --work-tree <attempt> add -A` with a host-owned temporary index. Git skips the top-level `.git/`. A nested repository, such as one created by a test, can stage as a gitlink (mode `160000`), which records only the nested commit ID. The host refuses that entry unless the same path was already a gitlink in the base tree.

Per-project publication policy in `targets.toml` defaults to `"on-request"` and can disable remote pushes completely:

```toml
[projects."org/repo"]
workspace = "/path/to/repo"
publish = "on-request" # or "never" to refuse `glade-board publish`
```

### 4. CLI and MCP surface

Both delegation surfaces share the same worktree options:

```ts
// MCP `board_delegate` worktree options (`packages/glade-board/src/mcp.ts`)
{
  workspaceMode?: 'required' | 'none' | 'worktree'
  revision?: string       // defaults to worker checkout HEAD when omitted without `dirty`
  dirty?: boolean         // implies workspaceMode: 'worktree'; attaches inbound bundle
  trackedOnly?: boolean   // when dirty is true, excludes untracked files (default: false)
}
```

```bash
# CLI checkpoint commands (`packages/glade-board/src/cli.ts`)
glade-board delegate [--workspace-mode worktree] [--revision <oid>] [--dirty [--tracked-only]] ...
glade-board fetch <threadId> [--round <n>] [--ref <name>] [--repo <path>]
glade-board publish <threadId> [--round <n>] [--branch <name>] [--pr] [--repo <path>]
```

Passing `dirty` (`--dirty`) snapshots tracked modifications, non-ignored untracked files (unless `trackedOnly` / `--tracked-only` is set), and unpushed commits above `origin` from the caller's checkout without ever stamping the caller's local path onto `project.workspace`. Combining `dirty` with a non-`worktree` `workspaceMode` is refused.

`fetchThreadCheckpoint()` (`packages/glade-board/src/checkpoint-cli.ts`) verifies each bundle's SHA-256 and commit OID, walks ancestor checkpoints within the thread and across linked `predecessor.threadId` threads ([RFC 0007](0007-read-to-settle-and-delegation-provenance.md)), imports any missing prerequisites, and updates `refs/glade/<threadId>/r<n>` (or `--ref`) without touching the active working tree.

`publishThreadCheckpoint()` runs `fetchThreadCheckpoint()`, enforces `[projects.*].publish`, refuses to overwrite an existing remote branch on `origin`, pushes `refs/glade/...` to `refs/heads/<branch>` (default `glade/<threadId>`), and optionally opens a pull request via `gh pr create` when `--pr` is passed.

## Drawbacks

Fresh detached worktrees consume separate object storage and start cold, without `node_modules`, `.env`, or local build caches. Pure code-editing and lightweight unit-test turns are fast, while heavy builds or browser suites may require dependency installation inside the attempt worktree.

Thin `.bundle` files are opaque binary attachments that cannot be read directly in a web view. To mitigate this, the worker appends a readable checkpoint block (commit/base OIDs, file manifest, diffstat, and `glade-board fetch` command) to the verdict summary so reviewers can inspect scope before fetching.

The `4 MiB` v1 attachment cap rejects large binary diffs or generated assets (`checkpoint_export_failed`), requiring callers to split changes or publish from a local branch instead.

## Rationale and Alternatives

### Unified `.patch` files instead of thin Git bundles

Patches are readable as plain text, but `git apply` across macOS and Windows breaks on `core.autocrlf`, executable-bit (`100755`/`100644`), symlink, rename, and binary edge cases, making exact tree-OID verification unreliable. Thin bundles transfer exact Git objects with cryptographic integrity and zero line-ending drift, while the diffstat and manifest in the verdict preserve human readability.

### Automatic `glade/*` draft branch push on every turn

Auto-pushing draft branches integrates directly with GitHub CI, but it is unsafe as a default on public repositories (immediate SHA exposure and noisy push CI runs) and fails when a worker machine has no GitHub push credentials. Keeping `publish` as an explicit promotion step preserves the workflow without the leak risk.

### Letting the LLM run Git commands via prose

Asking the model to run `git worktree`, `git fetch`, and `git push` breaks inside restricted sandboxes (`unelevated` Codex and Read/Write-only Claude cannot push or reliably fetch) and spends turns on mechanical Git plumbing instead of the assigned task.

## Prior Art

This design builds directly on Git's native repository and `git bundle` primitives, paired with `@vercel/board` message attachments (`upload` / `download`) and fenced task leases ([RFC 0003](0003-board-mediation-and-delegation.md)).

## Unresolved Questions

None.

## Future Possibilities

A future iteration could support locally configured (never caller-supplied) `prepare` hooks in `[projects.*]` to link or install dependencies for heavy OS-specific verification turns.

Human-driven cross-machine laptop handoffs (`glade-board park` and `glade-board resume`) can build directly on the same thin-bundle checkpoint primitive without running an LLM turn.

Finally, `[projects.*].publish` could support an opt-in `"auto"` mode strictly for repositories confirmed private via a live visibility check.
