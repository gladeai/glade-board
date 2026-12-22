# RFC Index

Design proposals for `glade-board` protocols, worktree transport, and cross-machine session remoting. Historical RFCs retain the package names from when they were originally drafted; see [docs/canon/board-mediation.md](../canon/board-mediation.md) for the current consolidated architecture.

| RFC | Title | Status | Summary |
| --- | --- | --- | --- |
| [0003](0003-board-mediation-and-delegation.md) | Board Mediation and Cross-Agent Delegation | Available | Portable `BoardHandle` contract and `glade.*@1` delegation loop with strict constraints, lease fencing, immutable verdicts, independent review, and multi-round threads. |
| [0004](0004-board-protocols.md) | Typed Board Protocols (`defineProtocol`) | Available | Declarative frame schemas and pure thread reducers that compile to [▲ board](https://vercel.com/docs/board) JSON Schema validation and surface anomalies as explicit diagnostics. |
| [0005](0005-worktree-checkpoints.md) | Runtime-Managed Worktrees and Board Checkpoints | Available | Isolated per-attempt Git worktrees, `--dirty` inbound snapshots, thin bundle checkpoints attached to verdicts, and explicit multi-hop `fetch` / `publish` commands without auto-pushing branches. |
| [0006](0006-session-providers-and-remoting.md) | Portable Session Providers and Board-Mediated Remoting | Available | Unified `SessionProvider` / `SessionRegistry` contract (`Antigravity`, `Codex`, `Copilot`, `Claude Code`) and owner-scoped `sessions/` remoting over [▲ board](https://vercel.com/docs/board) for interactive harness transcripts. |
| [0007](0007-read-to-settle-and-delegation-provenance.md) | Read-to-Settle Consumption and Delegation Provenance | Available | Convergent read-to-settle consumption (`glade.receipt@1`) on MCP `board_inspect`, `successorAssignmentId`-guarded linked Round 2 follow-ups, and non-orphan delegation provenance (`GLADE_ORIGIN_HOST`, `originLabel`, `originSessionId`). |
