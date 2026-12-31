# `glade-board`

Coordinate coding agents across Claude Code, Codex, Antigravity, and VS Code on one machine or across macOS, Linux, and Windows over [▲ board](https://vercel.com/docs/board).

Send a task from your editor (via MCP) or terminal, run it in an isolated checkout under the right billing account, keep multi-round reviews on one thread, and inspect diffs locally as thin Git bundles before pushing anything to GitHub.

**Documentation:** [glade-board.vercel.app](https://glade-board.vercel.app/)

## Quickstart

Requires Git and at least one coding agent (Claude Code, Codex, Antigravity, or VS Code). **No system Node.js or npm required** — every GitHub Release archive bundles the native `glade-board` binary alongside an unmodified Node.js 24 LTS runtime.

**macOS / Linux:**

```sh
curl -fsSL https://raw.githubusercontent.com/gladeai/glade-board/main/install.sh | sh
glade-board setup
```

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/gladeai/glade-board/main/install.ps1 | iex
glade-board setup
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

> **Upgrading from `0.4.0`:** Run the installer above once to switch from the old npm-prefix install to the self-contained native launcher, then run `glade-board setup` to refresh the background login service. Your existing `targets.toml` is preserved.

## Architecture

`glade-board` splits network coordination from machine-local execution inside one standalone repository:

- **Outer Rust `glade-board` CLI & native engine (`crates/glade-worker`)** owns zero-Node fast-path commands (`--version`, `install`, `update`, `service`, `sessions`, `config`, `worktree`, `doctor`, `action`, provider runners), `targets.toml` billing policy, environment scrubbing, Git worktree checkpoints, and the self-contained GitHub Releases installer/updater.
- **Bundled TypeScript runtime (`@gladeai/glade-board`)** owns [▲ board](https://vercel.com/docs/board) transport and auth, Board CLI commands (`up`, `mcp`, `delegate`, `inspect`, `review`, `fleet`, `setup`, `status`), the background login supervisor, and the projected web inspector.
- **Browser-safe protocol contracts (`@gladeai/glade-board-protocol`)** define `BoardHandle`, `defineProtocol`, `reduceProtocolThread`, `glade.*@1` delegation schemas, and `panel@1`.
- **Self-contained GitHub Releases + library-only npm:** end-user installs download a SHA-256 verified platform archive (`bin/glade-board` + bundled `runtime/node` + `runtime/cli.mjs`) with an install-origin marker (`managed` vs. `package-manager`) so `glade-board update` and `fleet update` self-update managed installs and cleanly skip package-manager installs with an upgrade hint. `@gladeai/glade-board` and `@gladeai/glade-board-protocol` are also published on npm as TypeScript libraries for programmatic consumers.

## Workspace Layout

- [`crates/glade-worker`](crates/glade-worker) — Outer native `glade-board` CLI and `glade-worker` local engine.
- [`packages/protocol`](packages/protocol) — `@gladeai/glade-board-protocol` (MIT, browser-safe TypeScript library).
- [`packages/glade-board`](packages/glade-board) — `@gladeai/glade-board` (MIT, Node >= 24 TypeScript library & runtime).
- [`packages/desktop`](packages/desktop) — `@gladeai/glade-board-desktop` (MIT, optional dynamically loaded Playwright browser broker for lease-bound desktop grants and blind human handoffs).
- [`install.sh`](install.sh) & [`install.ps1`](install.ps1) — Zero-Node self-contained installers for macOS, Linux, and Windows.
- [`site/`](site) — Standalone Geistdocs site deployed to [glade-board.vercel.app](https://glade-board.vercel.app/).
- [`docs/canon/`](docs/canon/board-mediation.md) & [`docs/rfcs/`](docs/rfcs/INDEX.md) — Architecture canon ([board mediation](docs/canon/board-mediation.md), [typed board protocols](docs/canon/board-protocols.md), [portable sessions](docs/canon/sessions.md), [desktop grants & human handoff](docs/canon/desktop-grants.md), [host-session & local resource lifecycle](docs/canon/resource-lifecycle.md)) and design RFCs.

## Development

```sh
pnpm install
pnpm verify   # build, typecheck, public hygiene guard, TS tests, cargo test, oxlint, oxfmt
```

`pnpm build` stages each package alongside its current `dist/` before publishing it. On macOS and Linux with Python 3 and filesystem exchange support, publication is atomic. Other environments use consecutive renames with rollback.

`pnpm test:live-harnesses` runs the real desktop harness probes and a Claude Code automation allowlist probe. These require configured harnesses and may consume model credits. To run just the Claude probe:

```sh
GLADE_LIVE_HARNESS_TESTS=1 pnpm --filter @gladeai/glade-board exec node --test test/plan-live-harnesses.test.ts
```

Preview the docs site locally:

```sh
pnpm --dir site install
pnpm --dir site dev
```

## License

MIT
