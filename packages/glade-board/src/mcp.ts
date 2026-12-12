import { createHash, randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { board as createVercelBoard } from '@vercel/board'
import {
  continueOnThread,
  createAssignment,
  readCollaborationThread,
  recordReviewAndSettle,
  type GladeAssignmentV1,
} from '@gladeai/agent-plugins/collaboration'
import { createVercelBoardHandle } from './index.ts'
import {
  localBoardStatus,
  requireBoardUrl,
  type LocalBoardOptions,
} from './local.ts'
import { loadTargetsToml, resolveTargetsTomlPath } from './targets.ts'

export interface BoardMcpOptions extends LocalBoardOptions {
  readonly configPath?: string | undefined
  readonly coordinatorProfile?: string | undefined
}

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
      'List configured delegation targets from machine-local targets.toml and check whether the local Board is running.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'board_delegate',
    description:
      'Create a delegated assignment task on the Board (recording intent before dispatch) and return immediately so the caller can move on.',
    inputSchema: {
      type: 'object',
      required: ['project', 'colleague', 'summary'],
      properties: {
        project: { type: 'string', description: 'Explicit project name' },
        workspace: {
          type: 'string',
          description: 'Optional absolute workspace path for the colleague',
        },
        colleague: {
          type: 'string',
          description: 'Target colleague profile name (e.g. neon, work-neon)',
        },
        summary: { type: 'string', description: 'Brief for the colleague' },
        artifactRefs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional file paths or URLs to inspect',
        },
        host: { type: 'string' },
        model: { type: 'string' },
        account: { type: 'string' },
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
      'Record an independent coordinator review bound to a specific verdict message (accepted, rejected, or needs_followup with a Round 2 brief).',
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

async function connectBoard(options: BoardMcpOptions) {
  const url = await requireBoardUrl(options)
  const prevUrl = process.env.BOARD_URL
  process.env.BOARD_URL = url
  try {
    const raw = createVercelBoard()
    return {
      url,
      inspectorUrl: url.replace(/\/api\/board\/?$/, ''),
      handle: createVercelBoardHandle(raw),
    }
  } finally {
    if (prevUrl === undefined) delete process.env.BOARD_URL
    else process.env.BOARD_URL = prevUrl
  }
}

export async function handleBoardMcpToolCall(
  name: string,
  args: Record<string, unknown>,
  options: BoardMcpOptions = {},
): Promise<unknown> {
  switch (name) {
    case 'board_list_colleagues': {
      const boardStatus = await localBoardStatus(options)
      const configPath = resolveTargetsTomlPath(options.configPath)
      let targets: unknown[] = []
      let configError: string | undefined
      try {
        targets = [...(await loadTargetsToml(configPath))]
      } catch (err) {
        configError = err instanceof Error ? err.message : String(err)
      }
      return { boardStatus, configPath, targets, configError }
    }

    case 'board_delegate': {
      const project = String(args.project ?? '').trim()
      const colleague = String(args.colleague ?? '').trim()
      const summary = String(args.summary ?? '').trim()
      if (!project || !colleague || !summary) {
        throw new Error('project, colleague, and summary are required.')
      }
      const { handle, inspectorUrl } = await connectBoard(options)
      const assignmentId = `assign-${randomUUID()}`
      const promptHash = `sha256:${createHash('sha256').update(summary).digest('hex')}`
      const assignment: GladeAssignmentV1 = {
        assignmentId,
        project: {
          name: project,
          workspace:
            typeof args.workspace === 'string' ? args.workspace : undefined,
        },
        target: {
          profile: colleague,
          constraints: {
            host: typeof args.host === 'string' ? args.host : undefined,
            model: typeof args.model === 'string' ? args.model : undefined,
            account:
              typeof args.account === 'string' ? args.account : undefined,
          },
        },
        guidance: { artifactDigest: 'local', revision: 'v1' },
        brief: {
          promptHash,
          summary,
          artifactRefs: Array.isArray(args.artifactRefs)
            ? args.artifactRefs.map(String)
            : undefined,
        },
        reviewPolicy: 'independent_review',
      }
      const channel = `delegation/${project.toLowerCase().replace(/[^a-z0-9_-]/g, '-')}`
      const msg = await createAssignment(handle, channel, assignment)
      return {
        threadId: msg.id,
        assignmentId,
        channel,
        inspectorUrl,
      }
    }

    case 'board_inspect': {
      const threadId = String(args.threadId ?? '').trim()
      if (!threadId) throw new Error('threadId is required.')
      const { handle } = await connectBoard(options)
      const thread = await handle.readThread(threadId)
      return readCollaborationThread(thread)
    }

    case 'board_review': {
      const threadId = String(args.threadId ?? '').trim()
      const verdictMessageId = String(args.verdictMessageId ?? '').trim()
      const decision = String(args.decision ?? '') as
        | 'accepted'
        | 'rejected'
        | 'needs_followup'
      const notes = String(args.notes ?? '')
      if (!threadId || !verdictMessageId) {
        throw new Error('threadId and verdictMessageId are required.')
      }
      const { handle } = await connectBoard(options)
      const view = readCollaborationThread(await handle.readThread(threadId))
      const verdict = view.verdicts.find(
        (v) => v.messageId === verdictMessageId,
      )
      if (!verdict) {
        throw new Error(
          `Verdict message "${verdictMessageId}" not found on thread "${threadId}".`,
        )
      }

      if (decision === 'needs_followup') {
        const followUpSummary = String(args.followUpSummary ?? '').trim()
        if (!followUpSummary) {
          throw new Error(
            'followUpSummary is required when decision is "needs_followup".',
          )
        }
        const prevAssignment = view.assignments.at(-1)?.data
        if (!prevAssignment) {
          throw new Error(`No prior assignment found on thread "${threadId}".`)
        }
        const nextId = `assign-${randomUUID()}`
        const nextPromptHash = `sha256:${createHash('sha256').update(followUpSummary).digest('hex')}`
        const lastDelivery = view.deliveries.at(-1)?.data
        const result = await continueOnThread(
          handle,
          threadId,
          {
            assignmentId: verdict.data.assignmentId,
            contributionId: verdict.data.contributionId,
            verdictMessageId,
            decision: 'needs_followup',
            notes,
          },
          {
            ...prevAssignment,
            assignmentId: nextId,
            brief: { promptHash: nextPromptHash, summary: followUpSummary },
            predecessor: {
              threadId,
              contributionId: verdict.data.contributionId,
              conversationRef: lastDelivery?.conversationRef,
            },
          },
        )
        return {
          status: 'continued',
          reviewMessageId: result.reviewMessage.id,
          nextAssignmentId: nextId,
          assignmentMessageId: result.assignmentMessage.id,
        }
      }

      const reviewMsg = await recordReviewAndSettle(
        handle,
        threadId,
        {
          assignmentId: verdict.data.assignmentId,
          contributionId: verdict.data.contributionId,
          verdictMessageId,
          decision,
          notes,
        },
        { coordinatorProfile: options.coordinatorProfile ?? 'coordinator' },
      )
      return {
        status: decision,
        reviewMessageId: reviewMsg.id,
      }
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
      // Notification (e.g. notifications/initialized)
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
              name: '@gladeai/agent-plugins-board',
              version: '0.1.0',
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
