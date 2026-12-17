# `glade-board`

Coordinate coding agents across Claude Code, Codex, Antigravity, and VS Code on one machine or across macOS, Linux, and Windows over [Vercel `board`](https://vercel.com/docs/board).

**Docs:** [glade-board.vercel.app](https://glade-board.vercel.app)

## Repository Layout

- [`crates/glade-worker`](crates/glade-worker) — Rust native local engine (host execution for VS Code AHP, Claude Code, Antigravity, and Codex; `doctor` health probes; environment sanitization; `targets.toml` config & billing policy; Git worktree checkpoints).
- [`packages/protocol`](packages/protocol) — `@gladeai/glade-board-protocol` (MIT, browser-safe). `BoardHandle`, `defineProtocol`, `reduceProtocolThread`, `glade.*@1` delegation schemas, and `panel@1`.
- [`packages/glade-board`](packages/glade-board) — `@gladeai/glade-board` (MIT, Node >= 24). CLI (`glade-board`), stdio MCP server, background login supervisor, managed self-update & fleet update, and projected web inspector.
- [`site/`](site) — Standalone Geistdocs site deployed to [glade-board.vercel.app](https://glade-board.vercel.app).
- [`docs/`](docs) — Architecture canon and RFCs (0003–0006).

## Development

```sh
pnpm install
pnpm verify   # build, tsc, public hygiene guard, TS tests, cargo test, oxlint, oxfmt
```
