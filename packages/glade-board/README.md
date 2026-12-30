# @gladeai/glade-board

`@vercel/board` adapter, CLI, MCP server, and supervised multi-machine worker runtime for `@gladeai/glade-board-protocol`.

Projects the runtime-portable `BoardHandle` contract onto hosted Vercel Board, local `vb serve`, or in-process `@vercel/board/backend-local` (`local({ memory: true })`), keeping `@gladeai/glade-board-protocol` browser-safe with no runtime dependency on `@vercel/board`.

Each release of `@gladeai/glade-board` ships its matching `glade-worker` native Rust binary via lockstep platform-specific `optionalDependencies` (`@gladeai/glade-board-darwin-arm64`, `@gladeai/glade-board-darwin-x64`, `@gladeai/glade-board-linux-x64`, `@gladeai/glade-board-win32-x64`, `@gladeai/glade-board-win32-arm64`) — no postinstall scripts and no runtime binary downloads.

## Worker polling

Workers in one supervisor share ready-task reads and stagger new claims. A Board
rate limit pauses discovery and new claims across profiles, including event-driven
wakeups. The supervisor honors Board's retry delay and backs off on repeated
throttling. In-flight turns keep renewing their leases and posting results.

## Canceling a delegation

```sh
glade-board cancel <threadId> --assignment-id <id> --reason "Superseded by a new plan" --json
```

Run this from the originating agent session. The CLI uses `GLADE_ORIGIN_HOST`
and the first set of `GLADE_ORIGIN_SESSION_ID`, `ANTIGRAVITY_CONVERSATION_ID`,
or `CODEX_THREAD_ID`. The MCP tool `board_cancel` takes `threadId`, `assignmentId`
and `reason`; supply `originHost` and `originSessionId` when not bound by the
environment. Environment values take precedence. This is a cooperative guard:
the host matches case-insensitively, while the session and Board author must match exactly.

Cancellation is for unclaimed, outstanding coordinator work, including missing
workspaces, uncertain delivery and failed worker turns. It does not interrupt a
claim or reject a verdict. Use a nonempty reason (at most 900 characters after
trimming). If `board_inspect` reports `cancellation_pending`, retry with the
same assignment and reason rather than unblocking. A completed cancellation
appears in `board_list_threads` with `state: "canceled"` or `state: "recent"`.

`board_inspect` also returns verified long verdicts in `verdicts[].body` up to
64,000 characters each. Set `maxVerdictChars` to adjust that limit or `full: true`
to read an entire attached verdict (up to 2 MiB). A download or integrity failure
leaves the inline preview in place with a diagnostic.

## The managed install

`glade-board setup` is usually run through `npx`, so the CLI it starts lives in
npm's `_npx` cache. Handing that path to a LaunchAgent or Scheduled Task produces
a login service that works today and then breaks weeks later, when npm evicts a
directory the service still depends on. `setup` therefore establishes a stable
install first and points the login service at a launcher:

```
~/.local/share/glade-board/          # %LOCALAPPDATA%\glade-board on Windows
  versions/0.14.0/node_modules/…     # one exact published version per directory
  staging/                           # in-progress installs, same filesystem
  current.json                       # which version is active, and which node runs it
  bin/glade-board.cmd                # Windows only: launcher dir, added to user PATH
~/.local/bin/glade-board             # the launcher (POSIX)
```

`GLADE_BOARD_HOME` moves that prefix, and the launcher follows `XDG_BIN_HOME`.

Activating a version writes `current.json` and rewrites the launcher, then
prunes older versions: three are kept in total, and the active one is always
among them. Both writes replace small files atomically, so switching versions
never has to move a directory that a running process holds open — which is what
makes it work on Windows, where renaming such a directory fails with `EBUSY`.

Installs pin an exact version and pass `--ignore-scripts`: installing a package
must not run arbitrary code as a side effect. Each tree is staged, checked for
the expected package name, version, and CLI entrypoint, and only then promoted,
so a truncated or substituted download can never become the running CLI.

The launcher runs the Node binary recorded at activation time. Set
`GLADE_BOARD_NODE` before invoking it to run the managed version under a
different interpreter.

### Updating

```sh
glade-board update                          # latest published version on this machine
glade-board update --version 0.15.0         # an exact version
glade-board update --allow-downgrade        # move backwards deliberately (local only)
glade-board update --no-service             # install only; leave the login service
glade-board update --dir <home>             # update a non-default Board home
```

An update installs into the versioned prefix (atomically bringing the matching
`@gladeai/glade-board-<os>-<arch>` worker binary with it), activates it, and
restarts the login service (migrating legacy direct-`cli.js` / `npx` services
onto the stable launcher automatically).

### Fleet updates across machines

When you have multiple machines (for example, a Mac laptop and a Windows
workstation) connected to the same Vercel `board`, you can roll out an update
to all of them from one terminal:

```sh
glade-board fleet update --wait                     # update all connected machines to latest
glade-board fleet update --version 0.15.0 --wait    # pin an exact version
glade-board fleet update --machine Desktop --wait   # target specific machine(s)
glade-board fleet status <threadId>                 # inspect per-machine rollout replies
```

Each connected supervisor polls `delegation/control` and posts transparent
`noSync` status replies (`seen` / `draining` → `updating` → `restarting`,
`up_to_date`, or `failed`) on the update thread, draining any in-flight worker
turns before restarting onto the newly activated version. During the drain,
`board_list_colleagues` continues to show the machine with `status: "draining"`,
the current and target versions, and active thread IDs and targets. It accepts
no new claims. `board_inspect` explains the delay for ready delegations pinned
to that machine while its heartbeat is fresh.

Fleet updates fail closed on every security boundary:

- **Owner-only principal:** Workers verify `msg.by.principal === (await board.me()).principal` against the Board server's verified identity (never payload text) and require an authenticated `person` principal.
- **No agent-profile impersonation:** Control frames posted through `board.as(<profile>)` (`msg.by.profile !== null`), synced from external platforms (`msg.from !== null`), or edited after posting (`msg.editedAt !== null`) are rejected, so a compromised delegated worker cannot trigger fleet updates on sibling machines.
- **Strict npm supply-chain bounds:** Only strict `major.minor.patch` versions of `@gladeai/glade-board` are accepted, installed with `--ignore-scripts` and `npm_config_ignore_scripts=true`, verified for package name/version and non-symlink CLI entrypoint before promotion, and never downgraded remotely.
- **Replay & freshness protection:** Directives outside the 24-hour freshness window or already recorded in `<rootDir>/fleet-updates.json` are ignored.

`--dir` updates that home only. When it names a different home than the one the
login service runs out of, the service is left alone.

`setup` stays forgiving when it cannot establish an install — a first run on a
machine with no network still produces a working setup. The service then runs
the CLI through `npx`, `setup` says so, and re-running it later fixes the
service in place.

`glade-board status` stays quiet about a healthy managed install, and otherwise
says where it stands: it names the active version and launcher (`--verbose`
always prints them), and when the running CLI came from `npx` it says so and
points at `glade-board update`. A login service that quietly runs out of npm's
cache is the failure this install exists to prevent, so it should be visible
rather than inferred.

## Codex workers on Windows

Put the matching `codex.exe` and `codex-code-mode-host.exe` from the same release of `@openai/codex-win32-x64` together in a directory on the worker's `PATH`, ahead of any npm or mise shims. Run `where.exe codex` to check that `codex.exe` appears first. A `codex.cmd` shim passes the delegated prompt through `cmd.exe`, which can mangle or truncate multiline arguments to `codex exec`.

In the worker account's `%USERPROFILE%\.codex\config.toml`, set `approval_policy` at the top level and `sandbox` under `[windows]` so headless `codex exec` can read and edit files in the sandbox without an approval prompt.

```toml
approval_policy = "never"

[windows]
sandbox = "unelevated"
```

Worker threads, including Vitest's thread pool, run in the unelevated sandbox. Tests that launch nested child processes, such as Playwright starting Chromium or `node --test` spawning test files, hit `spawn EPERM`. Run those tests outside the Codex sandbox on Windows or on macOS.

If the worker uses a plugin with `SessionStart` hooks, grant hook trust once from the worker account. Start `codex -C <repo>`, open `/hooks`, and trust the plugin's `SessionStart` hook. In Codex Desktop, the same control is under **Settings → Hooks** with a local project open. Until trusted, headless runs load the plugin's skills but silently skip the hook. Neither `codex plugin list` nor `codex doctor` reports untrusted hooks.
