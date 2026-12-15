import { createHash, randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import {
  continueOnThread,
  createAssignment,
  readCollaborationThread,
  recordReviewAndSettle,
  type GladeAssignmentV1,
} from '@gladeai/agent-plugins/collaboration'
import { runAgentDelegationDoctor, type DoctorReport } from './executor.ts'
import { createVercelBoardHandle } from './index.ts'
import {
  connectBoardAtUrl,
  localBoardStatus,
  requireBoardUrl,
  type LocalBoardOptions,
} from './local.ts'
import { mergeProjectPolicies, readBoardProjectPolicies } from './policies.ts'
import { readWorkerPresence, type WorkerPresenceRecord } from './presence.ts'
import {
  listBoardThreads,
  projectChannelName,
  type BoardThreadSummary,
} from './threads.ts'
import {
  loadTargetsConfig,
  resolveColleagueForProject,
  resolveTargetsTomlPath,
  type TargetsConfig,
} from './targets.ts'

export interface BoardMcpOptions extends LocalBoardOptions {
  readonly configPath?: string | undefined
  readonly coordinatorProfile?: string | undefined
  readonly binaryPath?: string | undefined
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
          enum: ['required', 'none'],
          description:
            'Set to "none" for self-contained questions, design reviews, or reasoning tasks that do not need a local repository checkout (worker runs in an isolated empty scratch dir while still enforcing project billing policy). Defaults to "required".',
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
  const { raw, inspectorUrl } = connectBoardAtUrl(url)
  return {
    url,
    inspectorUrl,
    raw,
    handle: createVercelBoardHandle(raw),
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
      let config: TargetsConfig = { targets: [], aliases: [], projects: [] }
      let configError: string | undefined
      try {
        config = await loadTargetsConfig(configPath)
      } catch (err) {
        configError = err instanceof Error ? err.message : String(err)
      }

      let doctor: DoctorReport | undefined
      let doctorError: string | undefined
      try {
        doctor = await runAgentDelegationDoctor({
          binaryPath: options.binaryPath,
          configPath,
        })
      } catch (err) {
        doctorError = err instanceof Error ? err.message : String(err)
      }

      let workers: readonly WorkerPresenceRecord[] = []
      let boardPolicies: Awaited<ReturnType<typeof readBoardProjectPolicies>> =
        []
      let activeOnProject: readonly BoardThreadSummary[] = []
      const projectFilter =
        typeof args.project === 'string' && args.project.trim().length > 0
          ? args.project.trim()
          : undefined
      if (boardStatus.running) {
        try {
          const { raw } = connectBoardAtUrl(boardStatus.url)
          ;[workers, boardPolicies, activeOnProject] = await Promise.all([
            readWorkerPresence(raw),
            readBoardProjectPolicies(raw),
            projectFilter
              ? listBoardThreads(raw, {
                  project: projectFilter,
                  state: 'open',
                  limit: 10,
                }).catch(() => [])
              : Promise.resolve([]),
          ])
        } catch {
          workers = []
          boardPolicies = []
          activeOnProject = []
        }
      }

      const mergedProjects = mergeProjectPolicies(
        config.projects,
        boardPolicies,
      )

      return {
        boardStatus,
        configPath,
        targets: [...config.targets],
        aliases: [...config.aliases],
        projects: [...mergedProjects],
        boardPolicies: [...boardPolicies],
        doctor,
        doctorError,
        workers,
        ...(projectFilter ? { activeOnProject } : {}),
        configError,
        ...(configError
          ? {
              remediation:
                'Initialize glade-board in one command: npx -y @gladeai/agent-plugins-board setup',
            }
          : {}),
      }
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
      const { raw, inspectorUrl } = await connectBoard(options)
      const threads = await listBoardThreads(raw, { project, state, limit })
      return {
        project: project ?? null,
        state,
        count: threads.length,
        threads,
        inspectorUrl,
      }
    }

    case 'board_delegate': {
      const project = String(args.project ?? '').trim()
      const requestedColleague = String(args.colleague ?? '').trim()
      const summary = String(args.summary ?? '').trim()
      if (!project || !requestedColleague || !summary) {
        throw new Error('project, colleague, and summary are required.')
      }

      const configPath = resolveTargetsTomlPath(options.configPath)
      let localConfig: TargetsConfig | null = null
      let missingLocalConfig = false

      try {
        localConfig = await loadTargetsConfig(configPath)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code
        if (code !== 'ENOENT') {
          return {
            status: 'refused',
            code: 'invalid_config',
            message: `Failed to load targets.toml (${configPath}): ${err instanceof Error ? err.message : String(err)}`,
            remediation:
              'Fix the syntax or policy error in targets.toml (or re-initialize with glade-board init --force) before delegating.',
          }
        }
        missingLocalConfig = true
      }

      const { handle, raw, inspectorUrl } = await connectBoard(options)

      let resolvedColleague = requestedColleague
      let resolvedViaAlias = false
      let resolvedDomain: string | undefined

      if (localConfig) {
        const boardPolicies = await readBoardProjectPolicies(raw).catch(
          () => [],
        )
        const effectiveConfig: TargetsConfig = {
          ...localConfig,
          projects: mergeProjectPolicies(localConfig.projects, boardPolicies),
        }
        const selection = resolveColleagueForProject(
          effectiveConfig,
          project,
          requestedColleague,
        )
        if (!selection.ok) {
          return {
            status: 'refused',
            code: selection.code,
            message: selection.message,
            remediation: selection.remediation,
          }
        }
        resolvedColleague = selection.targetName
        resolvedViaAlias = selection.resolvedViaAlias
        resolvedDomain = selection.domain
      }

      // When local targets.toml is absent (pure remote caller), preserve
      // explicit remote target names while refusing unresolved role aliases
      // that no live worker advertises (fail-closed).
      if (missingLocalConfig) {
        const liveWorkers = await readWorkerPresence(raw).catch(() => [])
        const knownTargets = new Set(
          liveWorkers.flatMap((w) => w.targets.map((t) => t.name)),
        )
        if (knownTargets.size > 0 && !knownTargets.has(resolvedColleague)) {
          return {
            status: 'refused',
            code: 'unknown_alias',
            message: `No local targets.toml found and "${resolvedColleague}" does not match any live Board worker target (refusing to forward an unresolved alias).`,
            remediation: `Pass an explicit live target name (${[...knownTargets].sort().join(', ')}) or initialize local config with: npx -y @gladeai/agent-plugins-board setup`,
          }
        }
      }
      const assignmentId = `assign-${randomUUID()}`
      const promptHash = `sha256:${createHash('sha256').update(summary).digest('hex')}`
      const workspaceMode =
        args.workspaceMode === 'none' || args.workspaceMode === 'required'
          ? args.workspaceMode
          : undefined
      const assignment: GladeAssignmentV1 = {
        assignmentId,
        project: {
          name: project,
          // Never stamp the caller's machine-local [projects.*].workspace onto
          // the Board assignment; only forward an explicit workspace argument
          // so remote workers resolve their own local checkout.
          ...(typeof args.workspace === 'string' && args.workspace.trim()
            ? { workspace: args.workspace.trim() }
            : {}),
          ...(workspaceMode ? { workspaceMode } : {}),
        },
        target: {
          profile: resolvedColleague,
          constraints: {
            host: typeof args.host === 'string' ? args.host : undefined,
            machine:
              typeof args.machine === 'string' ? args.machine : undefined,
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
      const channel = projectChannelName(project)
      // Surface other active threads on the same project so callers immediately
      // notice concurrent work from another agent or machine.
      const priorActive = await listBoardThreads(raw, {
        project,
        state: 'active',
        limit: 10,
      }).catch(() => [])
      const createOpts = assignment.target.constraints.machine
        ? { labels: { 'glade.machine': assignment.target.constraints.machine } }
        : undefined
      const msg = await createAssignment(
        handle,
        channel,
        assignment,
        createOpts,
      )
      const activeOnProject = priorActive.filter((t) => t.threadId !== msg.id)
      return {
        threadId: msg.id,
        assignmentId,
        channel,
        colleague: resolvedColleague,
        resolvedViaAlias,
        domain: resolvedDomain,
        inspectorUrl,
        ...(activeOnProject.length > 0 ? { activeOnProject } : {}),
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
        const reviewedAssignment = view.assignments.find(
          (a) => a.data.assignmentId === verdict.data.assignmentId,
        )?.data
        if (!reviewedAssignment) {
          throw new Error(
            `Assignment "${verdict.data.assignmentId}" for verdict "${verdictMessageId}" not found on thread "${threadId}".`,
          )
        }
        const nextId = `assign-${randomUUID()}`
        const nextPromptHash = `sha256:${createHash('sha256').update(followUpSummary).digest('hex')}`
        const reviewedDelivery = [...view.deliveries]
          .reverse()
          .find(
            (d) =>
              d.data.assignmentId === verdict.data.assignmentId &&
              d.data.attemptId === verdict.data.attemptId &&
              d.data.conversationRef !== undefined,
          )?.data
        const pinnedMachine =
          reviewedDelivery?.attested.machine ??
          reviewedAssignment.target.constraints.machine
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
            ...reviewedAssignment,
            assignmentId: nextId,
            target: {
              ...reviewedAssignment.target,
              constraints: {
                ...reviewedAssignment.target.constraints,
                ...(pinnedMachine ? { machine: pinnedMachine } : {}),
              },
            },
            brief: { promptHash: nextPromptHash, summary: followUpSummary },
            predecessor: {
              threadId,
              contributionId: verdict.data.contributionId,
              conversationRef: reviewedDelivery?.conversationRef,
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
