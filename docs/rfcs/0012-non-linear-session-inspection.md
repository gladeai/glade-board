---
stage: proposal
---

# RFC 0012: Non-Linear Agent Session Inspection

## Summary

This RFC upgrades `glade-board mcp`'s read-only session inspection surface from human-style backward tail paging to a three-tool non-linear workflow: `session_list`, `session_read`, and `session_search`. Building directly on [RFC 0010](0010-agent-mcp-session-tools.md)'s remote authorization boundary (`[sessions].agent_reads`, `raw.as('session-reader')`, parse-time scrubbing, factual `transcriptTaint`, and multi-signal worker fencing), `session_list` adds metadata querying and compact lineage projection, `session_search` locates passages on one explicitly chosen machine, and a bare `session_read` returns a bounded structural outline plus a short conversational tail with one-line tool rollups in one round trip. Follow-up `session_read` calls jump straight to numbered turn ranges or dereference lazy handles for clipped prose, tool output, Antigravity full-log steps, or allowlisted harness Markdown sidecars.

Today, picking up a prior investigation forces an interactive lead into blind backward paging that either hides edited files and failures behind `includeActivity: false` or blows past host inline output limits:

```js
// Before (RFC 0010 baseline): blind tail paging up to 32,000 chars per reply
session_list({ project: "example/app" })
session_read({ machineId: "win:desktop", host: "antigravity", nativeId: "sess-9a3f1c", limit: 20 })
session_read({ machineId: "win:desktop", host: "antigravity", nativeId: "sess-9a3f1c", before: "byte:14208", limit: 20 })
```

After this RFC, the lead discovers or searches first, orients on the full session in one inline-safe reply, and spends a second call only on the turn range or evidence handle that matters:

```js
// After: discover/search -> 1-RTT outline + tail -> numbered range or lazy handle
session_list({ query: "linker", host: "antigravity" })
session_read({ machineId: "win:desktop", host: "antigravity", nativeId: "sess-9a3f1c" })
session_read({ machineId: "win:desktop", host: "antigravity", nativeId: "sess-9a3f1c", turns: "42..55" })
session_read({ machineId: "win:desktop", host: "antigravity", nativeId: "sess-9a3f1c", handle: "h:step:73" })
session_search({ machineId: "win:desktop", query: "linker exited", scope: "errors" })
```

Discovery stays non-tainting at the `summaries` tier. Every inspection mode on `session_read` and every returned foreign hit from `session_search` runs through the same `transcripts`-tier gate, Rust parse-time scrubber, character budget, `{ untrusted: true }` envelope, and in-process taint tracker, carried over an additive `glade.session-inspect-{request,response}@1` frame pair on `sessions/rpc` that leaves Workbench's [RFC 0006](0006-session-providers-and-remoting.md) `TranscriptPage` contract intact.

## Motivation

Suppose a Windows build in `example/app` still fails after yesterday's debugging session on `win:desktop`. A fresh interactive lead on `mac:workstation` needs the operator's original goal, the files the earlier session edited, the first linker error, and the checkpoint summary explaining why the last attempt looked green.

The repository already has a strong foundation for reading that session safely. [RFC 0010](0010-agent-mcp-session-tools.md) established the security perimeter: remote agent reads opt in separately via `[sessions].agent_reads`, post through `raw.as('session-reader')`, face a `20 req/60s` serving-side rate limit, scrub secrets at parse time, stamp factual `transcriptTaint` onto subsequent delegations, and hide session tools behind multi-signal delegated-worker fencing. Subsequent engine work added origin and cross-harness lineage metadata (`originKind`, `nonInteractive`, `lineage`, `lastTurnDurationMs`, `errorRetryCount`) onto `LocalSessionSummary` and replaced whole-window buffering in `crates/glade-worker/src/sessions/jsonl.rs` with a line-by-line streaming `BufReader` (`64 KiB` read buffer, sliding windows growing `×4` up to `64 MiB`, backward byte-cursor windows on `>64 MiB` logs) paired with `IncrementalParser::should_parse_line` fast-skipping in `CopilotParser`.

Even with those safeguards in place, the MCP surface itself remains shaped for a human scrolling backward through a chat UI. `session_list` has no free-text `query` filter, still emits constant `capabilities` boilerplate on every entry, and does not hide `nonInteractive` background rows by default. `session_read` returns only reverse-chronological tail pages up to `32,000` characters (`MAX_MCP_RESPONSE_CHARS`) with a binary `includeActivity: false | true` toggle and no way to jump to a landmark, search within a peer, or dereference a clipped item.

An empirical study of 1,610 top-level (non-delegated) sessions totaling 5.44 GiB across Copilot, Antigravity, Codex, and Claude Code (examining 2,756 reads of foreign sessions) shows how sharply backward tail paging mismatches what coding agents actually do:

| Empirical signal (1,610 sessions, 5.44 GiB) | Observed measurement |
| --- | --- |
| Foreign reads satisfied by linear tail / backward paging | ~18% overall (6.5% on sessions `>= 5 MiB`) |
| Conversation prose share of JSONL bytes | 0.9–4.1% of raw bytes |
| Antigravity `CHECKPOINT` summaries truncated in `transcript.jsonl` | 100% (612 / 612); `transcript_full.jsonl` is 54.5× larger at p99 |
| Real MCP `session_read` replies crossing Copilot CLI's ~20 KB inline spill cliff | 63.6% under RFC 0010's `32,000`-char ceiling |
| Foreign session reads falling back to ad-hoc shell scripts (`jq`, Python, `grep`) | 71–82% (bypassing scrubbing and `transcriptTaint`) |

Those five numbers reinforce one another. Reading the last 20 turns missed 65–92% of user prompts, 55–92% of edited files, and 92.5–95.1% of PR references; on p90 and p99 sessions, tail-20 covered only 1–14% of conversational turns, so walking backward to an early failure would spend 11–54 calls and exhaust `sessions/rpc`'s `20 req/60s` quota. Most of the bytes in between are not conversation at all (in Copilot logs, `permission.requested` took 26.8%, `session.binary_asset` 22.1%, `tool.execution_complete` 18.2%, and `hook.*` 13.0%), yet switching to a compact log leaves Antigravity checkpoints clipped with no handle to dereference them on demand.

The caller's own response budget compounds both problems. When a `32,000`-character reply crosses Copilot CLI's ~20 KB inline threshold, the host spills it to a temp file and forces extra shell commands just to read the response the agent already paid an RPC for. Meanwhile, binary `includeActivity` forces a false choice: `false` hid 25–65% of edited files, 70–100% of PR references, and 1,243 failed commands, whereas `true` flooded context with 18–60% raw tool stdout. Folding each turn's tool activity into one deterministic summary line lost zero conversational turns on 9 of 11 p90/p99 benchmark sessions while keeping stdout out of the first reply.

Because the MCP tools cannot locate landmarks, search by diagnostic string, or dereference clipped checkpoints inline, agents fall back to raw shell scripts against local transcript files, bypassing `glade-worker`'s secret scrubber and leaving zero `transcriptTaint` record if the lead later delegates work. Making the sanctioned MCP path faster and sharper than shelling out is both an ergonomics upgrade and a security requirement.

## Guide-Level Explanation

### The organizing conceptual split

Three distinct jobs were conflated in the initial two-tool surface, and separating them makes both the cost and the trust boundary visible at the call site:

- **Metadata discovery (`session_list`)** searches compact session headers across local and opted-in remote machines. It operates at the `summaries` tier, reads no transcript body, and adds no transcript taint.
- **Single-machine content search (`session_search`)** scans scrubbed transcript content on one explicitly chosen machine (local by default, or one named peer) when the lead knows a symbol, error string, or PR number but not which session or turn contains it. It requires `transcripts`-tier authorization and taints the lead for every foreign hit returned.
- **Non-linear session inspection (`session_read`)** operates on one resolved `(machineId, host, nativeId)` reference. Its default mode spends the first round trip on a bounded structural outline plus a short conversational tail with one-line tool rollups, staying under the host's inline spill cliff. Follow-up calls request an exact numbered turn range, page backward with `before`, or dereference a lazy `handle` (`h:...`) for one specific clipped turn, tool output, full-log step, or allowlisted Markdown sidecar.

### Walking through a cross-machine investigation

Return to the failing Windows build in `example/app`. Yesterday an Antigravity session (`sess-9a3f1c`) on `win:desktop` investigated a linker error, and a VS Code Copilot session later continued that work via a cross-harness continuation command (such as `/bootstrap-antigravity-chat`). Today an interactive Codex lead on `mac:workstation` needs to pick up where those sessions left off.

#### Step 1: Compact discovery with `query` and lineage (`session_list`)

The lead starts with `session_list({ query: "linker", maxAgeHours: 168 })`. Because `session_list` filters out `nonInteractive` background runs (`delegated_worker`, `subagent`, `probe`) by default, drops `local` paths after internal `cwd` matching, and omits constant `capabilities` boilerplate, 25 entries serialize to roughly 5 KB instead of tens of kilobytes.

The returned entries include the compact metadata already emitted by `glade-worker`: `originKind`, `lineage` (`parentRef`, `continuedFromRef`, `forkKind`), `lastTurnDurationMs`, and `errorRetryCount`. Right in the list, the lead sees that `win:desktop`'s VS Code Copilot session has `lineage.continuedFromRef` pointing to `{ machineId: "win:desktop", host: "antigravity", nativeId: "sess-9a3f1c" }` with `forkKind: "bootstrap"`, and that the Antigravity session finished with `errorRetryCount: 2`. Neither discovery call opens a transcript or adds taint.

If `win:desktop` is configured with `agent_reads = "summaries"`, `session_list` still surfaces the redacted `summaries`-tier entry, while calling `session_read` or `session_search` against `win:desktop` returns `{ status: "refused", code: "agent_reads_disabled" }`. Once the operator sets `agent_reads = "transcripts"` on `win:desktop`, inspection proceeds.

#### Step 2: 1-RTT orientation (`session_read(ref)`)

The lead calls `session_read({ machineId: "win:desktop", host: "antigravity", nativeId: "sess-9a3f1c" })` with no range, cursor, or handle. In one remote round trip (sized to `16,000` characters by default so it lands inline without spilling to a temp file), `win:desktop` returns a bounded structural outline together with the last 3–5 conversational turns. A rendered summary of that payload looks like this:

```text
Session   win:desktop / antigravity / sess-9a3f1c   (83 conversational turns)

Outline
  Prompt       2   Make the Windows build use the configured linker.
  Edited      42   src/build/linker.ts (2 edits)
  Error       47   linker exited with status 1                 h:tool:47:1
  Checkpoint  55   Switched the linker search order…           h:step:73
  PR          61   #24
  Sidecar      -   brain/sess-9a3f1c/implementation_plan.md    h:sidecar:plan-a4f9
  Binary      64   image/png (412 KiB, metadata only)

Recent turns (includeActivity: "summary")
  81  assistant   The incremental build passed.
  82  user        Does the clean build pass?
  83  assistant   The clean build passes with the new search order.
                  [tools: editx2 files=[src/build/linker.ts], bashx3 (1 err)]
```

A 20-turn backward page ending at turn 83 would have missed the original prompt at turn 2, the edit at turn 42, the linker failure at turn 47, the checkpoint at turn 55, and PR `#24` at turn 61. Here the lead sees the whole arc immediately, and every file path in the outline and rollup is normalized to a repository-relative path (or `.../a/b/c` outside a repository) so no machine-local root leaks across providers.

#### Step 3: Jumping to a turn range and dereferencing a lazy handle

Because outline landmarks share the same 1-based conversational turn numbers as turn slices, the lead jumps directly to the debugging sequence in chronological order:

```js
session_read({
  machineId: "win:desktop",
  host: "antigravity",
  nativeId: "sess-9a3f1c",
  turns: "42..55"
})
```

Each turn in `42..55` keeps its one-line deterministic tool rollup (`includeActivity: "summary"` by default). If the lead needs the exact compiler stderr from turn 47, it can either pass `includeActivity: "full"` on a narrow range or dereference `h:tool:47:1` directly.

To read the full text of the truncated Antigravity checkpoint at turn 55, which compact `transcript.jsonl` clipped, the lead dereferences its handle:

```js
session_read({
  machineId: "win:desktop",
  host: "antigravity",
  nativeId: "sess-9a3f1c",
  handle: "h:step:73"
})
```

Only this explicit handle call opens Antigravity's `transcript_full.jsonl` on `win:desktop` and locates the record with `step_index == 73`. The worker scrubs secrets before measuring offsets or slicing characters, and if the scrubbed checkpoint exceeds `maxChars`, the response returns `nextOffsetChars` so the lead can request the continuation chunk with `offsetChars`. The allowlisted Markdown sidecar (`h:sidecar:plan-a4f9`) resolves through the same path, verified against the session and canonical `is_inside_root`; sidecar handles are stable per file rather than positional indices, and callers must echo them verbatim rather than synthesizing them. The PNG image at turn 64 carries no content handle; its metadata stub ends the trail there.

#### Step 4: Finding a passage without knowing the session (`session_search`)

Suppose instead the lead remembers only the error message `"linker exited with status 1"` and cannot recall which session on `win:desktop` hit it. It calls:

```js
session_search({
  machineId: "win:desktop",
  query: "linker exited",
  scope: "errors"
})
```

`session_search` scans only readable top-level sessions on `win:desktop` (never fanning out across other peers) and matches against scrubbed error fields before clipping excerpts:

```json
{
  "status": "ok",
  "untrusted": true,
  "truncated": false,
  "hits": [
    {
      "source": {
        "machineId": "win:desktop",
        "host": "antigravity",
        "nativeId": "sess-9a3f1c"
      },
      "turn": 47,
      "excerpt": "linker exited with status 1",
      "handle": "h:tool:47:1"
    }
  ]
}
```

The lead now has the exact `source`, turn number, and handle to follow up with `session_read`. Searching prose (`scope: "prose"`, the default) avoids raw tool stdout unless the caller explicitly asks for `tools`, `errors`, or `all`. Even at `scope: "all"`, `session_search` never scans `transcript_full.jsonl` or sidecar file bodies.

#### Step 5: Provenance, taint, and failure boundaries

Every `session_read` success and every returned foreign `session_search` hit records its `SessionRef` in the stdio server's `McpSessionTaintTracker` (an empty search adds no taint). When the lead later calls `board_delegate` or `board_review`, `glade-board mcp` stamps the deduplicated `transcriptTaint` record onto `glade.assignment@1` and `glade.review@1` without forcing `reviewer: 'human'`, preserving [RFC 0007](0007-read-to-settle-and-delegation-provenance.md) and [RFC 0010](0010-agent-mcp-session-tools.md).

Failure modes stay sharp and uniform: combining mutually exclusive selectors (`turns` + `before` or `handle`) returns `refused / invalid_arguments`; requesting a handle from a session that was archived or became unreadable since discovery returns opaque `not_found / not_found`; calling an un-upgraded peer that does not recognize `glade.session-inspect-request@1` times out fail-closed as `offline / offline` without retrying under the human owner profile; and any process matching `detectDelegatedWorkerFence()` hides all three tools from `tools/list` and refuses direct calls with `refused / delegated_worker_fenced`.

## Reference-Level Explanation

### 1. Session discovery (`session_list`)

`session_list` merges local top-level session metadata from `glade-worker sessions list` with fresh, owner-authored peer presence from `sessions/presence`. Filters compose as a logical conjunction and apply before `limit`:

| Parameter | Type & bounds | Behavior |
| --- | --- | --- |
| `query` | `string` (optional) | Case-insensitive AND of whitespace-delimited tokens across visible session metadata (`title`, `project`, `summary`, `statusDetail`) and, for local sessions only, `local.cwd` prior to stripping `local`. |
| `project` | `string` (optional) | Case-insensitive substring match on `project` (and local `local.cwd` before stripping). |
| `host` | `string` (optional) | Canonicalized via `normalizeOriginHost` (e.g., `"claude"` → `"claude-code"`). |
| `machine` | `string` (optional) | Case-insensitive substring match on `ref.machineId`. |
| `status` | `'running' \| 'awaiting_input' \| 'idle' \| 'failed'` | Exact status filter. |
| `localOnly` | `boolean` (default `false`) | Skip remote `sessions/presence` when `true`. |
| `includeNonInteractive` | `boolean` (default `false`) | When `false`, exclude sessions with `nonInteractive === true` or `originKind` in `['delegated_worker', 'subagent', 'probe']`. |
| `limit` | integer `1..100` (default `25`) | Maximum entries returned after filtering and sorting by `updatedAt` descending. |
| `maxAgeHours` | number `1..8760` (default `72`) | Maximum session age in hours (up to 1 year), applied to each session's `updatedAt` even when a remote presence snapshot itself is fresh. |

On remote peers with `effectiveAgentReads === 'summaries'`, `glade-board mcp` applies `redactSessionSummaryForWire(s, { tier: 'summaries' })` *before* evaluating `query` or `project` (handling peers configured with `share = "transcripts"` for Workbench while capping `agent_reads = "summaries"`) so redacted `summary`, `statusDetail`, or non-repo directory names cannot be probed through filter side channels. Peers whose `glade.sessions@1` `agentReads` tag is `'off'` or absent are omitted.

Each returned entry uses a compact MCP projection derived from `WireSessionSummary`:

- Includes `ref` (`SessionRef`), `hostLabel`, scrubbed `title`, `status`, `updatedAt`, optional `project`, `createdAt`, `model`, `summary`, `statusDetail`, and the additive metadata already carried on `SessionSummary` (`originKind`, `lineage` with `parentRef` / `continuedFromRef` / `forkKind`, `lastTurnDurationMs`, `errorRetryCount`).
- Omits `local` (`cwd`, `workspacePaths`, `nativeHref`) and omits constant `capabilities` boilerplate (`transcript: true, stream: false, ...`) from the MCP response.
- Produces zero transcript taint at every tier.

### 2. Non-linear session inspection (`session_read`)

`session_read` requires `host` (normalized via `normalizeOriginHost`) and `nativeId` (validated against the provider's `is_safe_id` allowlist, permitting `:` for `codex`). An omitted `machineId` resolves to the local machine; an explicit remote `machineId` targets that exact peer and never falls back to another machine seen in presence.

```ts
export type McpIncludeActivity = 'summary' | 'full' | 'none'

export interface McpSessionReadArgs {
  readonly host: string
  readonly nativeId: string
  readonly machineId?: string | undefined
  readonly turns?: string | undefined             // "42..55" or "42" (1-based inclusive, max span 100)
  readonly before?: string | undefined            // opaque start-anchored backward cursor
  readonly handle?: string | undefined            // opaque handle matching ^h:(turn|tool|step|sidecar):...$
  readonly limit?: number | undefined             // 1..100 (orient tail override or backward page size)
  readonly offsetChars?: number | undefined       // nonnegative integer, handle mode only (default 0)
  readonly includeActivity?: McpIncludeActivity | undefined // default 'summary'
  readonly maxChars?: number | undefined          // 4000..32000 (working default 16000)
}
```

#### Mutually exclusive inspection modes and parameter compatibility

| Mode | Selector | `limit` | `includeActivity` | `offsetChars` | `maxChars` |
| --- | --- | --- | --- | --- | --- |
| **`orient` (default)** | None | Optional (`1..100`, overrides default 3–5 tail turns) | Optional (default `'summary'`) | Disallowed | Optional (`4000..32000`, default `16000`) |
| **`turns`** | `turns: "<start>..<end>"` or `"<n>"` | Disallowed | Optional (default `'summary'`) | Disallowed | Optional (`4000..32000`, default `16000`) |
| **`page`** | `before: "<cursor>"` | Optional (`1..100`, default `20`) | Optional (default `'summary'`) | Disallowed | Optional (`4000..32000`, default `16000`) |
| **`handle`** | `handle: "h:..."` | Disallowed | Disallowed | Optional (`>= 0`, default `0`) | Optional (`4000..32000`, default `16000`) |

Passing bare `limit` without `before`, `turns`, or `handle` remains in `orient` mode and overrides the default tail length within `maxChars`, so existing [RFC 0010](0010-agent-mcp-session-tools.md) callers such as `session_read({ host, nativeId, limit: 20 })` stay non-breaking while gaining the structural outline. Keeping `before` alongside `turns` preserves backward compatibility with RFC 0010 callers and lets any reader page sequentially backward from `orient`'s `nextCursor` without computing turn ranges.

Turn ranges are 1-based inclusive with a maximum span of `100` conversational turns, using the exact turn numbers emitted by the outline and `session_search`. A range with `start < 1`, `end < start`, `end - start + 1 > 100`, or non-numeric syntax yields `refused / invalid_arguments`. When `end > totalTurns` (with `start <= totalTurns`), the reader clamps `end` to `totalTurns`; when `start > totalTurns`, it returns `status: 'ok'` with `turns: []` and `totalTurns` populated.

`turns`, `before`, and `handle` are mutually exclusive. Combining any two selectors, passing a disallowed parameter for the chosen mode (such as `offsetChars` without `handle` or `limit` with `turns` or `handle`), passing a malformed cursor or handle syntax, or supplying the retired `after` parameter returns `{ status: 'refused', code: 'invalid_arguments' }`.

#### Structural outline landmarks

The default orient response computes a deterministic structural outline over the session's compact transcript stream without buffering whole oversized lines. Each landmark category has bounded entries and excerpt lengths, and sets an explicit omission indicator when entries were dropped:

- **`stats`**: conversational turn count, user prompt count, tool call count, error count, checkpoint count, binary asset count, and compact source byte length.
- **`prompts`**: bounded sample of user prompts (first and most recent prompts with turn number, timestamp, and scrubbed preview).
- **`editedFiles`**: top modified files normalized through the path sanitizer (Section 4) with edit counts and most recent turn number.
- **`errors`**: provider-recognized errors and failed tool executions with turn number, tool name or error kind, exit code when known, scrubbed preview, and a lazy handle when fuller scrubbed error output exists.
- **`checkpoints`**: compaction and checkpoint landmarks (such as Antigravity `CHECKPOINT` steps) with turn number, scrubbed preview, and a lazy handle (`h:step:<idx>` for Antigravity) when the compact log truncates the full text.
- **`refs`**: best-effort, bounded extraction of deduplicated PR, issue, and commit references from scrubbed prose and tool metadata with turn numbers.
- **`sidecars`**: stubs for allowlisted Markdown sidecars discovered inside the selected session (Section 4), each with an opaque file-stable handle, safe display name, and byte size.
- **`assets`**: metadata-only summary of binary assets (total count, total bytes, and recent stubs carrying turn number, MIME type, and byte size—never base64 payloads and never a content handle).

#### Activity levels (`includeActivity`)

Turn slices (`turns`, `page`, and the `orient` tail) accept `includeActivity: 'summary' | 'full' | 'none'`:

- **`'summary'` (working default):** Projects each contiguous block of tool or activity records onto a conversational turn as a single deterministic rollup line synthesized from structured tool kinds, counts, sanitized edit targets, and error counts—for example `[tools: editx2 files=[src/build/linker.ts], bashx3 (1 err)]`—plus lazy handles for failed or clipped tool outputs. Raw command stdout never enters `'summary'`.
- **`'full'`:** Includes scrubbed, budgeted structured activity (`work` steps and textual tool output) alongside conversational turns, emitting lazy handles whenever individual tool output is clipped to fit the budget.
- **`'none'`:** Returns conversational turns (`user`, `assistant`, `question`, `system`) with tool activity omitted.

Folding follows one deterministic rule: a contiguous tool/activity block attaches to the immediately following `assistant` turn when present, and otherwise attaches to the preceding conversational turn (typically `user`, covering `running` or `failed` sessions whose latest events are trailing tool calls), never inventing an extra turn number. Across all three levels, `role: 'activity'` follows the same folding and filtering policy as `role: 'work'`, and activity projection runs *before* applying turn-range bounds or `before` `limit` counts so a burst of tool calls never consumes conversational turn slots or shifts turn numbers. (See Unresolved Questions for the transition policy if an existing caller sends RFC 0010's legacy boolean `includeActivity`.)

#### Response envelope and paging vs. truncation

Every successful `session_read` returns:

```ts
export interface McpSessionInspectOkBase {
  readonly status: 'ok'
  readonly untrusted: true
  readonly source: SessionRef
  readonly mode: 'orient' | 'turns' | 'page' | 'handle'
  /** True only when requested content was clipped or omitted to fit budgets. */
  readonly truncated: boolean
  readonly updatedAt: string
}
```

Mode-specific fields accompany the base envelope:

- `orient` returns `includeActivity`, `stats`, `outline` (with per-section omission counts), `tail`, `hasMore`, and `nextCursor` (anchored at the first turn in `tail`).
- `turns` and `page` return `includeActivity`, `totalTurns`, `turns` (each carrying its stable 1-based `turnNumber`, scrubbed fields, optional `activitySummary`, and optional `handles`), `hasMore`, and `nextCursor` when earlier history precedes the slice.
- `handle` returns `handle`, `kind`, `totalChars`, `offsetChars`, `hasMore`, optional `nextOffsetChars` (present iff `hasMore === true`), and `content`.

Intentional paging (`hasMore` + `nextCursor` or `nextOffsetChars`) is kept distinct from `truncated: true`, which indicates that items inside the requested view were clipped or omitted to stay within `maxChars` or per-turn caps.

### 3. Single-machine content search (`session_search`)

`session_search` searches scrubbed transcript fields on one machine:

| Parameter | Type & bounds | Behavior |
| --- | --- | --- |
| `query` | nonempty `string` (max 256 chars) | Required search pattern. Literal case-insensitive match by default. |
| `regex` | `boolean` (default `false`) | When `true`, compile `query` with Rust's linear-time `regex` engine (bounded pattern length and compiled NFA size) before scanning; invalid patterns fail immediately with `refused / invalid_arguments`. |
| `machineId` | `string` (optional) | Target machine. Defaults to the local machine; an explicit remote `machineId` targets that single peer. Fleet-wide fan-out is never performed. |
| `host` | `string` (optional) | Restricts search to one normalized canonical provider. |
| `nativeId` | `string` (optional) | Restricts search to one validated session ID. If `host` is omitted and multiple readable providers on the target machine contain `nativeId`, return `refused / invalid_arguments` instructing the caller to pass `host`. |
| `scope` | `'prose' \| 'tools' \| 'errors' \| 'all'` (default `'prose'`) | Selects which scrubbed transcript fields are searched. |
| `limit` | integer `1..50` (default `15`) | Maximum hits returned. |
| `maxAgeHours` | number `1..8760` (default `72`) | Bounds cross-session candidate selection by session `updatedAt` when `nativeId` is omitted. |
| `maxChars` | integer `4000..32000` (working default `16000`) | Hard character ceiling on the serialized response. |

Scope definitions:

- **`'prose'` (default):** Scrubbed conversational text (`user`, `assistant`, `question`, `system`), excluding tool arguments and stdout.
- **`'tools'`:** Scrubbed tool step labels, sanitized paths, commands, and textual tool outputs.
- **`'errors'`:** Provider-recognized error records (`session.error`, `ERROR_MESSAGE`, `turn_aborted`) and failed tool executions.
- **`'all'`:** Union of `'prose'`, `'tools'`, and `'errors'` within the compact transcript store.

Search always executes on scrubbed fields so secrets cannot be exfiltrated via regex probing, and matches against the full scrubbed field *before* clipping the returned excerpt so a match late in a long turn is still discoverable. Cross-session searches scan only readable top-level sessions (`is_readable` parity), silently omitting excluded worker, subagent, or archived sessions. Even when `scope === 'all'`, `session_search` never opens Antigravity's `transcript_full.jsonl` or sidecar Markdown bodies; those require explicit handle dereference.

Responses return `{ status: 'ok', untrusted: true, truncated, hits: [...] }` where each hit carries `source: SessionRef`, `turn` (1-based conversational turn number when applicable), `field`, scrubbed `excerpt`, and an optional lazy `handle`. An empty match set returns `hits: []` and adds no taint; each returned hit whose `source` is foreign is recorded in `McpSessionTaintTracker` even if the lead never calls `session_read` on it.

### 4. Handles, allowlisted sidecars, and path sanitization

#### Handle grammar, semantics, and re-validation

A handle is an opaque token issued by the worker within an orient outline, turn slice, or search hit and echoed verbatim by callers. Every handle MUST match the wire grammar:

```text
^h:(?:turn|tool|step|sidecar):[A-Za-z0-9._:-]{1,96}$   (total length <= 128 chars)
```

Handle syntax is validated at both the MCP and `sessions/rpc` protocol boundaries; malformed tokens fail immediately with `{ status: 'refused', code: 'invalid_arguments' }`. Provider-internal anchors (such as a turn number, a tool call sequence or byte anchor, an Antigravity `step_index`, or a file-stable sidecar token) live strictly inside the opaque suffix matching that grammar and are never constructed by callers.

Every `session_read({ handle, ... })` call resolves a syntactically valid handle strictly against the explicit `(machineId, host, nativeId)` supplied in that request:

1. Verify `agent_reads` policy (for remote calls), `is_safe_id`, and provider `is_readable` for `(host, nativeId)` on the current state of disk and SQLite—never trusting a handle issued before an archive or policy downgrade.
2. Accept only the four provider-defined item kinds (`turn`, `tool`, `step`, `sidecar`) that the selected provider supports.
3. Verify every backing file against its authorized storage root using `glade-worker`'s canonical `is_inside_root` check (`crates/glade-worker/src/sessions/paths.rs`), resolving symlinks before opening.

For Antigravity, `h:step:<idx>` locates the JSONL record whose `step_index` field equals `<idx>` inside `brain/<nativeId>/.system_generated/logs/transcript_full.jsonl`. Because `step_index` is the harness's own record identifier, it stays independent of both the displayed conversational turn number and the raw line number.

#### v1 sidecar allowlist

Only two harness-owned Markdown sidecar families are eligible in v1, strictly limited to **non-recursive, regular `.md` files** relative to each harness's configured storage root for the selected readable session:

- **Antigravity:** `brain/<nativeId>/*.md` (direct children only, explicitly excluding `scratch/` and any nested subdirectory).
- **Copilot / VS Code Copilot:** `session-state/<nativeId>/checkpoints/*.md` (direct children only; top-level session files such as `session-state/<nativeId>/plan.md` are excluded in v1 unless explicitly added to the allowlist).

The worker discovers eligible sidecars during orientation, publishes metadata stubs with file-stable opaque handles (for example `h:sidecar:plan-a4f9`, never positional array indices) and safe display basenames, and maps each handle back to the provider-discovered file before canonicalizing both root and target with `is_inside_root` and re-verifying session ownership, regular-file `.md` status, and exclusion rules (including after symlink resolution). Caller-supplied paths, Markdown links inside a sidecar, and filenames printed in tool stdout can never expand the allowlist. Binary images remain metadata-only stubs with no content handle in every mode, including `includeActivity: 'full'`.

#### Bounded reads, scrub-before-offset, and opaque `not_found`

Before passing a handle item into `scrub.rs`, `glade-worker` enforces a hard item-read cap of `4 MiB` per handle dereference (truncating beyond `4 MiB` and marking `truncated: true`) so an oversized sidecar or tool dump cannot exhaust serving memory. Rust then runs `scrub.rs` over the complete bounded item text *before* measuring `offsetChars` or slicing the response window. `offsetChars` and `nextOffsetChars` count Unicode scalar values (`char` indices in Rust) in the scrubbed text, guaranteeing deterministic continuation boundaries across UTF-8 multibyte characters and preventing secrets whose closing marker sits past the chunk boundary from leaking. Because TypeScript only receives the already-bounded `<= 32,000`-character response chunk, `registry.ts`'s receive-side backstop scrubber (`256 KiB` ceiling) always inspects the entire returned payload without truncating it.

Any syntactically valid handle whose session is absent or excluded (`is_readable === false`), whose target is stale, missing, or non-regular, or whose canonical path fails `is_inside_root` collapses to the opaque `{ status: 'not_found', code: 'not_found' }` response.

#### Structured path sanitization

Today `WorkStepSummary.detail` in `copilot.rs`, `claude_code.rs`, and `antigravity.rs` can retain raw absolute filesystem paths. Across outlines (`editedFiles`, `sidecars`), one-line tool rollups, `session_search` hits, and `includeActivity: 'full'` tool details, `glade-worker` must normalize every structured path field before emission:

1. If the path lies inside the session's known repository root, emit the forward-slash repository-relative path (e.g., `src/build/linker.ts`).
2. Otherwise, strip the drive/root prefix and any user home or machine-specific directory prefix, retain at most the last three safe path components prefixed with `.../` (e.g., `.../build/config/linker.toml`), and omit the path entirely if no safe label can be produced.

This extends [RFC 0010](0010-agent-mcp-session-tools.md)'s local-path hygiene from `session_list.local` into every structured tool-derived field on `session_read` and `session_search`.

### 5. Additive `sessions/rpc` wire contract and worker inspection path

#### Preserving RFC 0006 Workbench frames

`gladeSessionTranscriptPageSchema` in `packages/protocol/src/sessions.ts` strictly validates `TranscriptPage` (`turns[] <= 500`, `additionalProperties: false`) for Workbench's human transcript viewer. Rather than overloading `TranscriptPage` with union fields that break existing Workbench consumers, this RFC leaves `glade.session-transcript-request@1` and `glade.session-transcript-page@1` untouched and adds one new frame pair to `gladeSessionsProtocol` (`noSync: true`):

- **`glade.session-inspect-request@1`**: Carries `requestId`, `targetMachineId`, `requestedAt`, audit-only `requestedBy` (`SessionTranscriptRequesterV1`), and a five-way discriminated `op` union matching MCP `session_read` modes plus `session_search` 1-to-1:
  - `{ kind: 'orient', host, nativeId, limit?, includeActivity?, maxChars? }`
  - `{ kind: 'turns', host, nativeId, turns, includeActivity?, maxChars? }`
  - `{ kind: 'page', host, nativeId, before, limit?, includeActivity?, maxChars? }`
  - `{ kind: 'handle', host, nativeId, handle, offsetChars?, maxChars? }` (validated against the Section 4 handle grammar)
  - `{ kind: 'search', query, regex?, host?, nativeId?, scope?, limit?, maxAgeHours?, maxChars? }`
- **`glade.session-inspect-response@1`**: Carries `requestId`, `machineId`, `status` (`'ok' | 'not_found' | 'refused' | 'error'`), `respondedAt`, optional fixed safe `error` code (including `'agent_reads_disabled'`, `'rate_limited'`, and `'invalid_arguments'` under `status: 'refused'`, which `mcp.ts` forwards directly rather than collapsing unknown refusals to `'refused'`), optional `truncated`, and either inline `result` (matching the requested `op.kind`) or a `GladeSessionTranscriptAttachment` (`gzip+json`) validated with the exact RFC 0006 bounds (`<= 6 KiB` inline, `<= 2 MiB` compressed, `<= 16 MiB` uncompressed, SHA-256 + byte-length + Standard Schema verification).

Because `MAX_INLINE_PAGE_BYTES` in `packages/glade-board/src/sessions/registry.ts` is `6 KiB`, most `16,000`-character remote inspection replies travel as `gzip+json` attachments over RFC 0006's attachment channel (typically compressing to ~3–5 KiB); when attachment upload is unavailable, the responder trims the payload to fit the `6 KiB` inline ceiling with `truncated: true`, or returns `error / read_failed` if even the minimal envelope does not fit. On this new inspection surface, RFC 0010's legacy `invalid_cursor` and `too_large` error codes collapse into `refused / invalid_arguments` and `error / read_failed` while legacy `TranscriptPage` callers remain untouched.

#### Authorization, rate limits, source verification, and mixed-version behavior

Remote `glade.session-inspect-request@1` traffic reuses every serving-side invariant established by [RFC 0010](0010-agent-mcp-session-tools.md):

- `glade-board mcp` posts solely via `raw.as('session-reader')` and verifies owner-authored, null-profile replies matching `requestId`, `machineId`, `op.kind`, and requested source constraints. For remote `session_search` replies, the requester explicitly verifies every returned hit's `source.machineId === targetMachineId` (and requested `host` and `nativeId` when supplied), rejecting the entire reply as `error / read_failed` *before* recording taint if any hit violates those constraints.
- The serving supervisor requires `resolveRecordOwner(raw, { requirePerson: true })`, `isOwnerProfileRecord(msg, owner, 'session-reader')`, `from === null`, unedited/undeleted root message, server-stamped `createdAt` within `120_000 ms`, and `requestId` deduplication.
- Policy (`effectiveAgentReads = min(share, agent_reads) === 'transcripts'`) and the shared serving-side `session-reader` sliding-window rate limit (`20` requests per `60_000 ms`, shared across `session-transcript-request` and `session-inspect-request`) are checked *before* opening any file or scanning any session.
- Un-upgraded peers that do not recognize `glade.session-inspect-request@1` ignore it; the caller times out fail-closed as `offline`. Retrying under the null-profile owner credential is strictly forbidden.

#### Extending `glade-worker`'s streaming engine

`crates/glade-worker/src/sessions/jsonl.rs` already streams `\n`-terminated lines through a `64 KiB` `BufReader` (`stream_lines`) and calls `IncrementalParser::should_parse_line(&raw)` before UTF-8 decoding and JSON parsing, and `CopilotParser` already fast-skips events outside `COPILOT_PARSED_EVENT_TYPES` while parsing `tool.execution_complete` via `CopilotTimestampOnly`.

Unlike `TranscriptPage` reads—which still cap a single loaded window at `64 MiB` (`MAX_FULL_READ_BYTES`)—inspection scans (`orient`, `turns`, `search`) stream from byte `0` line by line while retaining only bounded outline/slice/hit accumulators rather than buffering full turn histories. That design makes 1-based conversational turn numbering work uniformly across `>64 MiB` transcripts, bounded by scan and time budgets rather than a whole-file `64 MiB` cliff.

RFC 0012 extends `glade-worker` with provider-anchored pre-JSON fast-skipping and two new CLI entrypoints:

- **Claude Code:** Fast-skip `api-request*` bulk blobs using JSON key-anchored scanning rather than substring `line.contains(...)` checks, so prose mentioning an event name cannot spoof the skip rule.
- **Codex:** Fast-skip noisy `event_msg:item_completed` payloads via key-anchored matching.
- **Copilot / VS Code Copilot:** Preserve key-anchored `leading_event_type` (`{"type":"...`), skip `permission.requested` and `hook.*`, emit a minimal binary-stub marker (count, MIME type, byte length) for `session.binary_asset` without allocating full base64 payloads, and extend `CopilotTimestampOnly` with minimal failure/exit fields so `tool.execution_complete` error status survives fast-skipping.
- **Antigravity:** Stream compact `transcript.jsonl` for `orient`, `turns`, `page`, and `search`, opening `transcript_full.jsonl` strictly for explicit `h:step:<idx>` handle reads.
- **Native CLI entrypoints:** Add `glade-worker sessions inspect --json ...` and `glade-worker sessions search --json ...` alongside existing `list`, `read`, and `watch`, honoring the same `--machine-id`, `--provider`, `--exclude-*`, and root-override flags so `packages/glade-board` delegates all local parsing, scrubbing, path normalization, and sidecar resolution to Rust.

### 6. Security parity, refusals, taint, and worker fencing

All three tools share [RFC 0010](0010-agent-mcp-session-tools.md)'s fixed status/code contract (`delegated_worker_fenced`, `invalid_arguments`, `agent_reads_disabled`, `rate_limited`, `not_found`, `offline`, `read_failed`) and never forward raw subprocess stderr. Rust `scrub.rs` scrubs every emitted string at parse time before truncation or offset slicing, and TypeScript re-scrubs on send and receive as a backstop.

`McpSessionTaintTracker` records foreign sources across every `session_read` mode (`orient`, `turns`, `page`, `handle`) and across every returned foreign `session_search` hit, deduplicating by full `SessionRef` up to `MAX_TAINT_SOURCES = 8` plus `omittedSources`. A self-read skips taint only when `localMachineId`, normalized `GLADE_ORIGIN_HOST`, and nonempty `GLADE_ORIGIN_SESSION_ID` all match `source`. Stamping `transcriptTaint` onto `glade.assignment@1` and `glade.review@1` remains factual only and never alters `reviewer` or [RFC 0007](0007-read-to-settle-and-delegation-provenance.md) settlement.

`detectDelegatedWorkerFence()` hides **all three tools** (`session_list`, `session_read`, `session_search`) from `tools/list` and refuses direct `tools/call` invocations whenever any fence signal matches (`GLADE_DELEGATED_WORKER=1`, `GLADE_DESKTOP_SHIM_SOCKET`, legacy `GLADE_DESKTOP_BROKER_SOCKET`, managed worktree/run `cwd`, or `glade-worker` ancestor process). As in [RFC 0008](0008-lease-bound-desktop-grants-and-human-handoff.md) and [RFC 0010](0010-agent-mcp-session-tools.md), this is explicitly labeled narrowing on same-user shell-capable workers rather than a hard OS sandbox.

### 7. Working defaults for Stage 2

The following parameters are lightly held Stage 2 bets rather than frozen wire commitments. The three-tool split, explicit single-machine search targeting, sidecar allowlist, and trust boundaries apply regardless of how Stage 2 tunes these numbers:

- **`maxChars`:** Default `16,000` characters for `session_read` and `session_search`, configurable from `4,000` to `32,000`. Budgets the full serialized MCP payload (outline, tail, rollups, hits, and continuation metadata) to stay comfortably below Copilot CLI's ~20 KB inline spill cliff for typical ASCII output while letting callers opt into larger replies when their host allows it.
- **Per-turn preview cap:** `4,000` characters per turn preview (matching RFC 0010's `MAX_MCP_TURN_CHARS`), attaching a lazy handle (`h:turn:<n>`) whenever a turn's scrubbed text is clipped.
- **Default activity & orient tail:** `includeActivity: 'summary'` by default on slices and tails; `3–5` conversational turns reserved in the default `orient` response alongside a `~8–10K`-char outline budget.
- **Serving-side quota:** One shared `20 req/60s` sliding-window limit per serving machine across all `session-reader` requests (`session-transcript-request` plus all five `session-inspect-request` operations).

## Drawbacks

An outline is a lossy map, and a lossy map can create a false sense of completeness. Even with explicit omission counts per section, a lead may need two or three calls (orient, range, and handle) to confirm a detail that a raw dump would have contained in one shot. One-line tool rollups omit command arguments and stdout, and binary stubs cannot answer questions about the pixels of an attached screenshot. Across a remote peer, following several handles spends both round-trip latency and the serving machine's `20 req/60s` quota.

Supporting random-access turn indexing, regex search, full-log step lookup, and Markdown sidecar resolution puts substantially more surface area into each Rust provider. Cross-session `session_search` can scan dozens of multi-megabyte JSONL files on a serving peer, and sidecar dereferencing adds extra canonicalization and `is_inside_root` I/O on every handle call because files may change or become symlinks between orientation and dereference.

Broadening `session_search` also interacts with process-scoped taint. Multiple hits from the same session deduplicate to one `SessionRef`, but one exploratory peer-wide search returning hits across more than eight distinct foreign sessions saturates `MAX_TAINT_SOURCES = 8`, spills the remainder into `omittedSources`, and marks the stdio process for its entire lifetime even if the lead ignores most of those hits. Finally, keeping Workbench's `glade.session-transcript-{request,page}@1` alongside the new `glade.session-inspect-{request,response}@1` means the supervisor maintains two RPC handlers on `sessions/rpc` until Workbench itself opts into inspection primitives.

## Rationale and Alternatives

### Tool topology: 3 flat tools vs. modal 2-tool vs. 4-tool split

Two serious alternatives compete with the proposed three-tool surface (`session_list`, `session_read`, `session_search`).

The first alternative is a **modal 2-tool surface** keeping only `session_list` and `session_read(view: 'overview' | 'turns' | 'search' | 'item')`. Its genuine appeal is catalog compactness: `glade-board mcp` stays at eight total tools, and a bare `session_read(host, nativeId)` still lands on the 1-RTT outline. What tips the decision against a modal `session_read` is parameter cross-talk and search ergonomics. In-session search and cross-session machine search share the exact same query, regex, scope, and hit-list model, yet stuffing cross-session search into `session_read` would either make `host` and `nativeId` optional on a tool meant to read one session or split search across two tools anyway. Meanwhile, collapsing four parameter sets onto one JSON schema produces mutually conditional optional fields that weaker tool-calling models routinely miscombine into `invalid_arguments`.

The second alternative is a **4-tool split** separating `session_overview` from `session_read` (and keeping `session_list` and `session_search`). That gives every tool an ultra-narrow schema, at the cost of charging every caller an extra tool choice before reading a session and encouraging habitual callers to jump straight to `session_read` without orienting first. Combining outline+tail as the default behavior of bare `session_read(ref)` gives lazy callers the 1-RTT map automatically, while giving `session_search` its own verb makes its cost, single-machine scope, and tainting behavior unmistakable at the call site.

### Single-machine `session_search` vs. fleet-wide fan-out

An agent hunting for an error string across laptops and desktops would naturally appreciate a fleet-wide `session_search({ query })` that fans out to every peer in `sessions/presence` and merges hits. That design saves the caller one decision when it has forgotten which machine ran the build.

We reject fleet fan-out for three concrete reasons. First, privacy and blast radius: broadcasting an exploratory grep across every opted-in machine pulls untrusted snippets from peers the operator never intended to consult for the current task, silently multiplying `transcriptTaint` sources. Second, quota and tail latency: one broad search would burn `session-reader` quota across the entire fleet and stall on the slowest or sleeping peer. Third, `session_list` already merges metadata across the fleet at zero RPC cost; once the lead sees which peers are active, targeting `machineId: "win:desktop"` explicitly keeps both work and trust boundaries local to one named machine.

### Compact-by-default + lazy handles + allowlisted sidecars vs. eager full logs or JSONL-only handles

One simpler implementation would always parse Antigravity's `transcript_full.jsonl` and inline complete checkpoints and tool outputs, eliminating handles altogether. The corpus rules that out decisively: at p99 `transcript_full.jsonl` is 54.5× larger than compact `transcript.jsonl`, so every routine "which files changed?" check would pay gigabyte-scale I/O and memory just to recover checkpoint prose that only some follow-ups need.

At the other extreme, restricting handles strictly to transcript JSONL records (excluding `brain/<id>/*.md` and Copilot `checkpoints/*.md`) would shrink the filesystem boundary and avoid per-harness sidecar rules. However, the corpus showed that reading Antigravity and Copilot Markdown handoff artifacts is one of the highest-signal opening moves for cross-session continuity. Without a narrow, session-scoped, `is_inside_root`-verified sidecar allowlist, interactive leads will continue falling back to shell commands to read those Markdown files—reopening the exact unscrubbed, untainted escape hatch this RFC aims to close.

### Additive `glade.session-inspect-{request,response}@1` frames vs. mutating RFC 0006 `TranscriptPage`

Mutating `glade.session-transcript-request@1` and `glade.session-transcript-page@1` in place would avoid defining a second RPC frame pair on `sessions/rpc`. In practice, `gladeSessionTranscriptPageSchema` already ships at `version: 1` with `additionalProperties: false` and strict `validateTranscriptPage` checks consumed by Workbench and existing peers. Widening v1 frames for outlines, search hits, and handle chunks would break mixed-version peers or force an awkward optional-fields union where Workbench UI code has to defend against non-page payloads. An additive frame pair keeps Workbench untouched, lets un-upgraded peers fail closed as `offline`, and shares the exact same `session-reader` profile gate, rate limiter, and attachment transport.

## Prior Art

This RFC builds directly on four settled `glade-board` proposals and two shipped engine increments. [RFC 0006](0006-session-providers-and-remoting.md) provides the native Rust provider architecture, `is_safe_id` / `is_inside_root` / `is_readable` safety invariants, linear-time `scrub.rs`, isolated `sessions/*` channels, and bounded `gzip+json` attachment transport. [RFC 0007](0007-read-to-settle-and-delegation-provenance.md) established that `awaiting_review` stays trustworthy only when routine provenance signals remain factual rather than forcing human review. [RFC 0008](0008-lease-bound-desktop-grants-and-human-handoff.md) set the standard for honest labeled narrowing on same-user workers. [RFC 0010](0010-agent-mcp-session-tools.md) established the remote agent authorization model (`[sessions].agent_reads`, `raw.as('session-reader')`, `20 req/60s` rate limiting), untrusted envelopes, factual `transcriptTaint`, and `detectDelegatedWorkerFence`.

Two already-shipped engine increments clear the runway for this proposal without requiring speculative rewrites: origin and cross-harness lineage fields (`originKind`, `nonInteractive`, `lineage`, `lastTurnDurationMs`, `errorRetryCount`) are already emitted on `SessionSummary` and validated in `glade.sessions@1`, and `crates/glade-worker/src/sessions/jsonl.rs` already streams lines through a `64 KiB` `BufReader` with `IncrementalParser::should_parse_line` fast-skipping in `CopilotParser`.

## Unresolved Questions

### First-response budget calibration under the inline spill cliff

In the empirical simulation, folding tool activity into one-line rollups lost zero turns on 9 of 11 p90/p99 benchmark sessions, but two sessions still shed turns under the outline+tail budget. Before locking Stage 2 defaults, we need to replay those two p90/p99 sessions—plus representative Codex and Claude Code interactive transcripts, which were under-represented in the initial benchmark corpus—against the `16,000`-character default. In particular, `packages/glade-board/src/mcp.ts` currently pretty-prints MCP tool results with `JSON.stringify(result, null, 2)`, adding roughly 15–25% indentation byte overhead on top of non-ASCII text, JSON escaping, and host wrapper bytes. Stage 2 should test compact JSON serialization alongside the `16,000`-character budget, measure actual serialized byte sizes inside Copilot CLI and other MCP hosts below the ~20 KB inline spill cliff, and verify whether the outline-vs-tail split (`~8–10K` outline + `3–5` tail turns) needs dynamic rebalancing for very short or very long sessions.

### Serving-peer scan cost and quota fairness

Under the Stage 2 working default, a quick 5-turn slice, a single handle continuation, a cross-session regex `session_search`, and an Antigravity `h:step:<idx>` scan over a multi-gigabyte `transcript_full.jsonl` all consume 1 unit of the same `20 req/60s` serving-side quota, while remote callers wait against `DEFAULT_SESSION_RPC_TIMEOUT_MS = 10_000` (`10s`). Stage 2 benchmarking needs to measure wall-clock latency, CPU, and peak RSS for cross-session search and full-log step lookup on real multi-hundred-megabyte stores. Introducing a soft server-side scan deadline (for example, `4–6s`) that returns partial hits with `truncated: true` is a concrete candidate so slow searches degrade cleanly instead of timing out as `offline`; if broad searches or full-log scans still prove orders of magnitude heavier than slices, we will also need to weigh separate or weighted quota buckets so exploratory searches cannot starve ordinary reads on a peer.

### Lineage-aware orientation and cross-session follow-through

`SessionSummary` already captures `lineage.continuedFromRef` (for example, a VS Code Copilot session started via a cross-harness continuation command such as `/bootstrap-antigravity-chat` pointing back to its Antigravity origin) and `lineage.parentRef` (for VS Code `side_chat` forks). When a lead calls `session_read` on a child or bootstrapped session, should the default `orient` header include a one-line `lineage` pointer with the related `SessionRef` so the lead can follow up in one explicit call—while strictly refusing to auto-expand the parent transcript silently so we never cross session or taint boundaries without the caller asking? Confirming whether that pointer belongs in `orient` (and whether `session_read` should resolve reverse children like active `side_chat` forks) is an easy Stage 2 ergonomics check.

### Transitioning legacy `includeActivity: boolean` callers

[RFC 0010](0010-agent-mcp-session-tools.md) shipped `session_read` with `includeActivity?: boolean` (default `false`), and existing prompts or tool-call histories may still pass `includeActivity: false` or `includeActivity: true`. Stage 2 needs to choose between two options:

1. **Strict enum cutover:** Accept only `'summary' | 'full' | 'none'` (default `'summary'`) and return `refused / invalid_arguments` with a clear message if a caller passes a boolean. This keeps the JSON schema single-typed and avoids model confusion between booleans and strings.
2. **Transitional boolean alias:** Accept `'summary' | 'full' | 'none'` in the advertised schema while silently mapping legacy `true` → `'full'` and `false` → `'none'` (leaving omitted as `'summary'`) for one release cycle. This avoids breaking in-flight prompts while migrating callers to `'summary'`.

## Future Possibilities

Because `glade.session-inspect-request@1` carries the same server-verified `session-reader` profile and audit-only `requestedBy` metadata as RFC 0010's transcript requests, Workbench can surface a unified agent inspection log showing which outlines, searches, and sidecars a lead consulted alongside the delegations that followed. Experience with that audit view—and real measurements of how often `session_search` triggers `transcriptTaint`—can later inform optional per-project taint policies or narrower review rules without changing the core three-tool contract.
