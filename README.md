# `glade-board`

Coordinate coding agents across Claude Code, Codex, Antigravity, and VS Code on one machine or across macOS, Linux, and Windows over [▲ board](https://vercel.com/docs/board).

Send a task from your editor (via MCP) or terminal, run it in an isolated checkout under the right billing account, keep multi-round reviews on one thread, and inspect diffs locally as thin Git bundles before pushing anything to GitHub.

**Documentation:** [glade-board.vercel.app](https://glade-board.vercel.app/)

## Quickstart

Requires **Node.js 24+**, Git, and at least one coding agent (Claude Code, Codex, Antigravity, or VS Code).

```sh
npx -y @gladeai/glade-board@latest setup
```

Then register a repository and check which colleagues came online:

```sh
cd /projects/app
glade-board project add --personal
glade-board status
```

Connect your editor over stdio MCP (`glade-board mcp`), or delegate directly from the terminal:

```sh
glade-board delegate personal-codex "Summarize this repo's test setup." --workspace-mode none
glade-board inspect THREAD_ID
```

Keep one machine or your entire fleet up to date:

```sh
glade-board update
glade-board fleet update --wait
```

## Architecture

`glade-board` splits network coordination from machine-local execution inside one standalone repository:

- **Rust native engine (`glade-worker`)** owns machine-local mechanics: `targets.toml` config and billing policy, `doctor` and usage probes, environment scrubbing, host execution across VS Code (AHP), Claude Code, Antigravity, and Codex, and Git worktree checkpoints.
- **Thin TypeScript layer (`@gladeai/glade-board`)** owns [▲ board](https://vercel.com/docs/board) transport and auth, the `glade-board` CLI, stdio MCP front door, background login supervisor, fleet updates, and the projected web inspector.
- **Browser-safe protocol contracts (`@gladeai/glade-board/protocol` / `@gladeai/glade-board-protocol`)** define `BoardHandle`, `defineProtocol`, `reduceProtocolThread`, `glade.*@1` delegation schemas, and `panel@1`.
- **Lockstep npm distribution:** each `@gladeai/glade-board` release ships matching platform `optionalDependencies` (`@gladeai/glade-board-<os>-<arch>`), upgrading TypeScript and the native `glade-worker` binary atomically with no separate binary downloads.

## Workspace Layout

- [`crates/glade-worker`](crates/glade-worker) — Rust native local engine (`glade-worker`).
- [`packages/protocol`](packages/protocol) — `@gladeai/glade-board-protocol` (MIT, browser-safe).
- [`packages/glade-board`](packages/glade-board) — `@gladeai/glade-board` (MIT, Node >= 24).
- [`site/`](site) — Standalone Geistdocs site deployed to [glade-board.vercel.app](https://glade-board.vercel.app/).
- [`docs/canon/`](docs/canon/board-mediation.md) & [`docs/rfcs/`](docs/rfcs/INDEX.md) — Architecture canon and design RFCs (0003–0006).

## Development

```sh
pnpm install
pnpm verify   # build, typecheck, public hygiene guard, TS tests, cargo test, oxlint, oxfmt
```

Preview the docs site locally:

```sh
pnpm --dir site install
pnpm --dir site dev
```

## License

MIT
