import { createInterface } from 'node:readline'
import {
  createBoardCoordinator,
  type BoardCoordinatorOptions,
} from './coordinator.ts'

export type BoardMcpOptions = BoardCoordinatorOptions

interface JsonRpcRequest {
  readonly jsonrpc: '2.0'
  readonly id?: string | number | null | undefined
  readonly method: string
  readonly params?: Record<string, unknown> | undefined
}

const TOOL_DEFINITIONS = [
  {
    name: 'board_list_colleagues',
    description:
      'List configured delegation targets, role aliases, project policies, local doctor readiness, and live Board worker presence across machines (Mac + Windows). Optionally pass `project` to also see active delegations currently touching that project.',
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description:
            'Optional logical project name (e.g. gladeai/agent-plugins) to surface active/open delegations on that project',
        },
      },
    },
  },
  {
    name: 'board_list_threads',
    description:
      'List active, open, or recent Board delegation threads across machines (optionally filtered to one project) so any agent can see what other agents or machines are working on before editing or delegating.',
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description:
            'Optional logical project name (e.g. gladeai/agent-plugins) to filter threads for one repository',
        },
        state: {
          type: 'string',
          enum: ['active', 'open', 'recent', 'completed', 'failed', 'all'],
          description:
            'Lifecycle filter: "active" (claimed/ready), "open" (default: active + awaiting_review), "recent" (open + recent completed/failed), "completed", "failed", or "all"',
        },
        limit: {
          type: 'number',
          description:
            'Maximum number of threads to return (default 20, max 50)',
        },
      },
    },
  },
  {
    name: 'board_delegate',
    description:
      'Create a delegated assignment task on the Board (resolving short aliases against project domain policy, recording intent before dispatch) and return immediately so the caller can move on.',
    inputSchema: {
      type: 'object',
      required: ['project', 'colleague', 'summary'],
      properties: {
        project: {
          type: 'string',
          description:
            'Logical project name (e.g. gladeai/agent-plugins, example-org/app)',
        },
        workspace: {
          type: 'string',
          description:
            'Optional workspace path for same-machine runs (omit for cross-machine runs so each worker uses its local checkout)',
        },
        workspaceMode: {
          type: 'string',
          enum: ['required', 'none', 'worktree'],
          description:
            'Workspace isolation mode: "required" (default) uses the worker\'s local checkout directly; "none" uses an empty scratch dir for workspace-independent reasoning; "worktree" materializes an isolated per-attempt Git worktree and exports changes as a thin Git bundle checkpoint attached to the Board verdict.',
        },
        revision: {
          type: 'string',
          description:
            'Optional Git commit OID to pin when workspaceMode is "worktree" (defaults to the worker checkout\'s HEAD).',
        },
        dirty: {
          type: 'boolean',
          description:
            'When true, snapshot uncommitted local edits (and any unpushed local commits above origin) as an inbound thin Git bundle checkpoint attached to the assignment (implies workspaceMode: "worktree").',
        },
        trackedOnly: {
          type: 'boolean',
          description:
            'When dirty is true, snapshot tracked modifications only and exclude untracked files (defaults to false).',
        },
        colleague: {
          type: 'string',
          description:
            'Target colleague profile name or alias (e.g. reviewer, work-reviewer, personal-claude, personal-gemini)',
        },
        summary: { type: 'string', description: 'Brief for the colleague' },
        artifactRefs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional repo-relative file paths or URLs to inspect',
        },
        host: { type: 'string' },
        machine: {
          type: 'string',
          description:
            'Optional target machine ID (e.g. mac:Yehudas-MacBook-Pro or win:YEHUDAKATZ4182) to pin execution to a specific machine',
        },
        model: { type: 'string' },
        account: { type: 'string' },
        reviewer: {
          type: 'string',
          enum: ['coordinator', 'human'],
          description:
            'Who is expected to judge the verdict. Defaults to "coordinator" for MCP agent callers (the spawning agent reads and settles via board_review); pass "human" when commissioning work specifically for the user to review in Workbench Inbox.',
        },
        originHost: {
          type: 'string',
          description:
            'Optional calling host label for provenance (e.g. "antigravity", "codex", "claude", "workbench").',
        },
        originSessionId: {
          type: 'string',
          description:
            'Optional calling conversation or lead-chat ID for provenance.',
        },
        originLabel: {
          type: 'string',
          description: 'Optional human-readable label for the calling session.',
        },
      },
    },
  },
  {
    name: 'board_inspect',
    description:
      'Inspect a Board delegation thread, returning task state, attested deliveries, immutable verdicts, reviews, and diagnostics.',
    inputSchema: {
      type: 'object',
      required: ['threadId'],
      properties: {
        threadId: { type: 'string' },
      },
    },
  },
  {
    name: 'board_review',
    description:
      'Record an independent coordinator review bound to a specific verdict message (accepted, rejected, or needs_followup with a Round 2 brief). Coordinator agents MUST call board_review(decision: "accepted" | "rejected") once they have read and incorporated a sub-delegation verdict so the task does not remain dangling in awaiting_review.',
    inputSchema: {
      type: 'object',
      required: ['threadId', 'verdictMessageId', 'decision', 'notes'],
      properties: {
        threadId: { type: 'string' },
        verdictMessageId: { type: 'string' },
        decision: {
          type: 'string',
          enum: ['accepted', 'rejected', 'needs_followup'],
        },
        notes: { type: 'string' },
        followUpSummary: {
          type: 'string',
          description: 'Required when decision is needs_followup',
        },
      },
    },
  },
] as const

export async function handleBoardMcpToolCall(
  name: string,
  args: Record<string, unknown>,
  options: BoardMcpOptions = {},
): Promise<unknown> {
  const coordinator = createBoardCoordinator(options)

  switch (name) {
    case 'board_list_colleagues': {
      const project =
        typeof args.project === 'string' && args.project.trim().length > 0
          ? args.project.trim()
          : undefined
      return coordinator.discover({ project })
    }

    case 'board_list_threads': {
      const project =
        typeof args.project === 'string' && args.project.trim().length > 0
          ? args.project.trim()
          : undefined
      const stateArg =
        typeof args.state === 'string' ? args.state.trim() : undefined
      const state =
        stateArg === 'active' ||
        stateArg === 'open' ||
        stateArg === 'recent' ||
        stateArg === 'completed' ||
        stateArg === 'failed' ||
        stateArg === 'all'
          ? stateArg
          : 'open'
      const limit =
        typeof args.limit === 'number' && Number.isFinite(args.limit)
          ? args.limit
          : 20
      return coordinator.listThreads({ project, state, limit })
    }

    case 'board_delegate': {
      const workspaceMode =
        args.workspaceMode === 'none' ||
        args.workspaceMode === 'required' ||
        args.workspaceMode === 'worktree'
          ? args.workspaceMode
          : undefined
      const reviewer =
        args.reviewer === 'human' || args.reviewer === 'coordinator'
          ? args.reviewer
          : 'coordinator'
      const rawOrigin =
        typeof args.origin === 'object' && args.origin !== null
          ? (args.origin as Record<string, unknown>)
          : null
      const originKind =
        rawOrigin?.kind === 'human' || rawOrigin?.kind === 'agent'
          ? rawOrigin.kind
          : 'agent'
      const originHost =
        typeof rawOrigin?.host === 'string' && rawOrigin.host.trim()
          ? rawOrigin.host.trim()
          : typeof args.originHost === 'string' && args.originHost.trim()
            ? args.originHost.trim()
            : process.env.GLADE_ORIGIN_HOST?.trim() || undefined
      const originSessionId =
        typeof rawOrigin?.sessionId === 'string' && rawOrigin.sessionId.trim()
          ? rawOrigin.sessionId.trim()
          : typeof args.originSessionId === 'string' &&
              args.originSessionId.trim()
            ? args.originSessionId.trim()
            : process.env.GLADE_ORIGIN_SESSION_ID?.trim() || undefined
      const originLabel =
        typeof rawOrigin?.label === 'string' && rawOrigin.label.trim()
          ? rawOrigin.label.trim()
          : typeof args.originLabel === 'string' && args.originLabel.trim()
            ? args.originLabel.trim()
            : process.env.GLADE_ORIGIN_LABEL?.trim() || undefined
      return coordinator.delegate({
        project: String(args.project ?? ''),
        colleague: String(args.colleague ?? ''),
        summary: String(args.summary ?? ''),
        origin: {
          kind: originKind,
          ...(originHost ? { host: originHost } : {}),
          ...(originSessionId ? { sessionId: originSessionId } : {}),
          ...(originLabel ? { label: originLabel } : {}),
        },
        reviewer,
        workspace:
          typeof args.workspace === 'string' ? args.workspace : undefined,
        workspaceMode,
        revision: typeof args.revision === 'string' ? args.revision : undefined,
        dirty: args.dirty === true ? true : undefined,
        trackedOnly: args.trackedOnly === true ? true : undefined,
        artifactRefs: Array.isArray(args.artifactRefs)
          ? args.artifactRefs.map(String)
          : undefined,
        host: typeof args.host === 'string' ? args.host : undefined,
        machine: typeof args.machine === 'string' ? args.machine : undefined,
        model: typeof args.model === 'string' ? args.model : undefined,
        account: typeof args.account === 'string' ? args.account : undefined,
        assignmentId:
          typeof args.assignmentId === 'string' ? args.assignmentId : undefined,
      })
    }

    case 'board_inspect': {
      return coordinator.inspect(String(args.threadId ?? ''))
    }

    case 'board_review': {
      return coordinator.review({
        threadId: String(args.threadId ?? ''),
        verdictMessageId: String(args.verdictMessageId ?? ''),
        decision: String(args.decision ?? '') as
          | 'accepted'
          | 'rejected'
          | 'needs_followup',
        notes: String(args.notes ?? ''),
        followUpSummary:
          typeof args.followUpSummary === 'string'
            ? args.followUpSummary
            : undefined,
        nextAssignmentId:
          typeof args.nextAssignmentId === 'string'
            ? args.nextAssignmentId
            : undefined,
      })
    }

    default:
      throw new Error(`Unknown tool "${name}".`)
  }
}

/**
 * Run a minimal stdio JSON-RPC 2.0 MCP server exposing the four Board
 * delegation tools to Antigravity, Codex, VS Code, or any MCP host.
 */
export async function runBoardMcpServer(
  options: BoardMcpOptions = {},
): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const send = (payload: Record<string, unknown>) => {
    process.stdout.write(`${JSON.stringify(payload)}\n`)
  }

  for await (const line of rl) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let req: JsonRpcRequest
    try {
      req = JSON.parse(trimmed) as JsonRpcRequest
    } catch {
      continue
    }
    if (req.id === undefined || req.id === null) {
      continue
    }
    try {
      if (req.method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: {
              name: '@gladeai/glade-board',
              version: '0.2.1',
            },
          },
        })
      } else if (req.method === 'tools/list') {
        send({
          jsonrpc: '2.0',
          id: req.id,
          result: { tools: TOOL_DEFINITIONS },
        })
      } else if (req.method === 'tools/call') {
        const params = req.params ?? {}
        const toolName = String(params.name ?? '')
        const toolArgs =
          typeof params.arguments === 'object' && params.arguments !== null
            ? (params.arguments as Record<string, unknown>)
            : {}
        const result = await handleBoardMcpToolCall(toolName, toolArgs, options)
        send({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          },
        })
      } else {
        send({
          jsonrpc: '2.0',
          id: req.id,
          error: { code: -32601, message: `Method not found: ${req.method}` },
        })
      }
    } catch (err) {
      send({
        jsonrpc: '2.0',
        id: req.id,
        error: {
          code: -32000,
          message: err instanceof Error ? err.message : String(err),
        },
      })
    }
  }
}
