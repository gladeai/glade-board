import { cancellationOrigin } from './cancel.ts'
import { MAX_CANCEL_REASON } from '@gladeai/glade-board-protocol/collaboration'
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
          enum: [
            'active',
            'open',
            'recent',
            'completed',
            'failed',
            'canceled',
            'all',
          ],
          description:
            'Lifecycle filter: "active" (claimed/ready), "open" (default: active + awaiting_review), "recent" (open + recent completed/failed/canceled), "completed", "failed", "canceled", or "all"',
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
      required: ['project', 'colleague', 'summary', 'originLabel'],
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
            'Who is expected to judge the verdict. Defaults to "coordinator" for MCP agent callers (settling automatically when the parent inspects a completed_turn verdict via board_inspect); pass "human" when commissioning work specifically for the user to review in Workbench Inbox.',
        },
        originHost: {
          type: 'string',
          description:
            'Optional calling host identifier matching SessionRef.host (e.g. "antigravity", "codex", "claude", "workbench"). Overridden by GLADE_ORIGIN_HOST when configured.',
        },
        originSessionId: {
          type: 'string',
          description:
            'Optional calling conversation or thread ID matching SessionRef.nativeId (e.g. Antigravity Conversation ID or Codex thread ID). Pass whenever exposed in context so operator UIs can nest this delegation under its parent workstream.',
        },
        originLabel: {
          type: 'string',
          maxLength: 140,
          description:
            'Required concise single-line human-readable description (max 140 chars) of what the calling session is trying to accomplish or why it is delegating (e.g. "Drafting wycats/daily design doc").',
        },
      },
    },
  },
  {
    name: 'board_cancel',
    description:
      'Cancel an outstanding assignment from its originating coordinator session. Does not stop an active claim or record a review. Retry with the same reason.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['threadId', 'assignmentId', 'reason'],
      properties: {
        threadId: { type: 'string' },
        assignmentId: { type: 'string' },
        reason: { type: 'string', minLength: 1, maxLength: MAX_CANCEL_REASON },
        originHost: {
          type: 'string',
          description: 'Required unless GLADE_ORIGIN_HOST is set.',
        },
        originSessionId: {
          type: 'string',
          description: 'Required unless bound by the host environment.',
        },
      },
    },
  },
  {
    name: 'board_inspect',
    description:
      'Inspect a Board delegation thread, returning task state, attested deliveries, immutable verdicts, receipts, reviews, cancellations, disposition, cancellation reason and diagnostics. Pass role="owner" if this session delegated the thread (harmless read while running; records glade.receipt@1 and settles to completed on the first read after a completed_turn verdict for reviewer="coordinator", unless blocked by a host or session mismatch). Pass role="observer" for bystanders, dashboards, or sibling agents inspecting someone else\'s thread.',
    inputSchema: {
      type: 'object',
      required: ['threadId', 'role'],
      properties: {
        threadId: { type: 'string' },
        full: {
          type: 'boolean',
          description:
            'Return complete verified verdict attachments (up to 2 MiB each).',
        },
        maxVerdictChars: {
          type: 'integer',
          minimum: 1,
          description:
            'Character budget per verdict (default 64000; full overrides).',
        },
        role: {
          type: 'string',
          enum: ['owner', 'observer'],
          description:
            'Factual caller relationship to this thread: "owner" if this session delegated the thread (safe on every poll while running; settles once a completed_turn verdict arrives), or "observer" if viewing another session\'s thread read-only.',
        },
        sessionId: {
          type: 'string',
          description:
            'Optional calling session identifier (SessionRef.nativeId) recorded on glade.receipt@1 for audit provenance and used to prevent accidental cross-session settlement.',
        },
      },
    },
  },
  {
    name: 'board_review',
    description:
      'Record an explicit review bound to a specific verdict message (accepted, rejected, or needs_followup with a Round 2 brief). Use for reviewer="human" delegations, failure triage, post-read audit rejections, or launching a Round 2 continuation. Note: needs_followup on an already completed/read-settled thread creates a linked follow-up task and returns nextThreadId to inspect for Round 2.',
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
        originLabel: {
          type: 'string',
          description:
            'Optional provenance label override for linked Round 2 follow-ups (inherits Round 1 label when omitted).',
        },
        originSessionId: {
          type: 'string',
          description:
            'Optional calling session ID (SessionRef.nativeId) override for linked Round 2 follow-ups (inherits Round 1 sessionId when omitted).',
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
        stateArg === 'canceled' ||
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
      const normalizedOriginLabel =
        typeof args.originLabel === 'string'
          ? args.originLabel.replace(/\s+/g, ' ').trim().slice(0, 140)
          : ''
      if (!normalizedOriginLabel) {
        return {
          status: 'refused',
          code: 'missing_origin_label',
          message: 'originLabel is required on MCP board_delegate.',
          remediation:
            'Pass a concise single-line originLabel (max 140 chars) describing what the calling session is trying to accomplish (for example, "Drafting wycats/daily design doc").',
        }
      }
      const originHost =
        process.env.GLADE_ORIGIN_HOST?.trim().toLowerCase() ||
        (typeof args.originHost === 'string' && args.originHost.trim()
          ? args.originHost.trim().toLowerCase()
          : undefined)
      const originSessionId =
        typeof args.originSessionId === 'string' && args.originSessionId.trim()
          ? args.originSessionId.trim()
          : process.env.GLADE_ORIGIN_SESSION_ID?.trim() || undefined
      return coordinator.delegate({
        project: String(args.project ?? ''),
        colleague: String(args.colleague ?? ''),
        summary: String(args.summary ?? ''),
        origin: {
          kind: 'agent',
          ...(originHost ? { host: originHost } : {}),
          ...(originSessionId ? { sessionId: originSessionId } : {}),
          label: normalizedOriginLabel,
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

    case 'board_cancel': {
      if (
        'force' in args ||
        typeof args.threadId !== 'string' ||
        typeof args.assignmentId !== 'string' ||
        typeof args.reason !== 'string'
      )
        throw new Error(
          'board_cancel requires threadId, assignmentId and reason; force is not supported.',
        )
      return coordinator.cancel({
        threadId: args.threadId,
        assignmentId: args.assignmentId,
        reason: args.reason,
        ...cancellationOrigin(args),
      })
    }

    case 'board_inspect': {
      const role = args.role
      if (role !== 'owner' && role !== 'observer') {
        return {
          status: 'refused',
          code: 'invalid_role',
          message:
            'role ("owner" | "observer") is required on MCP board_inspect.',
          remediation:
            'Pass role="owner" if this session delegated the thread, or role="observer" if inspecting another session\'s thread read-only.',
        }
      }
      const host =
        process.env.GLADE_ORIGIN_HOST?.trim().toLowerCase() || undefined
      const sessionId =
        (typeof args.sessionId === 'string' && args.sessionId.trim()) ||
        process.env.GLADE_ORIGIN_SESSION_ID?.trim() ||
        undefined
      return coordinator.inspect(String(args.threadId ?? ''), {
        settle: role === 'owner',
        full: args.full === true,
        maxVerdictChars:
          typeof args.maxVerdictChars === 'number'
            ? args.maxVerdictChars
            : undefined,
        convergeExistingReceipt: true,
        ...(host || sessionId
          ? {
              consumer: {
                ...(host ? { host } : {}),
                ...(sessionId ? { sessionId } : {}),
              },
            }
          : {}),
      })
    }

    case 'board_review': {
      const originHost =
        process.env.GLADE_ORIGIN_HOST?.trim().toLowerCase() || undefined
      const originLabel =
        typeof args.originLabel === 'string' && args.originLabel.trim()
          ? args.originLabel.replace(/\s+/g, ' ').trim().slice(0, 140)
          : undefined
      const originSessionId =
        typeof args.originSessionId === 'string' && args.originSessionId.trim()
          ? args.originSessionId.trim()
          : process.env.GLADE_ORIGIN_SESSION_ID?.trim() || undefined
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
        ...(originHost || originLabel || originSessionId
          ? {
              origin: {
                kind: 'agent',
                ...(originHost ? { host: originHost } : {}),
                ...(originSessionId ? { sessionId: originSessionId } : {}),
                ...(originLabel ? { label: originLabel } : {}),
              },
            }
          : {}),
      })
    }

    default:
      throw new Error(`Unknown tool "${name}".`)
  }
}

/**
 * Run a minimal stdio JSON-RPC 2.0 MCP server exposing the six Board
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
              version: '0.4.0',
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
