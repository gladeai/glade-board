# @gladeai/agent-plugins-board

`@vercel/board` adapter for `@gladeai/agent-plugins/board` and `@gladeai/agent-plugins/collaboration`.

Projects the runtime-portable `BoardHandle` contract onto hosted Vercel Board, local `vb serve`, or in-process `@vercel/board/backend-local` (`local({ memory: true })`), keeping `@gladeai/agent-plugins` browser-safe (`node=[]`) with zero `@vercel/board` dependency.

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
