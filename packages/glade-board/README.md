# @gladeai/agent-plugins-board

`@vercel/board` adapter for `@gladeai/agent-plugins/board` and `@gladeai/agent-plugins/collaboration`.

Projects the runtime-portable `BoardHandle` contract onto hosted Vercel Board, local `vb serve`, or in-process `@vercel/board/backend-local` (`local({ memory: true })`), keeping `@gladeai/agent-plugins` browser-safe (`node=[]`) with zero `@vercel/board` dependency.
