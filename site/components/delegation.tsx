'use client'

import { ArrowRight, Check, Copy, Files, GitBranch, Laptop, Monitor, Terminal } from 'lucide-react'
import { useState, type ReactNode } from 'react'

const setup = 'npx -y @gladeai/agent-plugins-board@latest setup'

function Code({ children }: { children: ReactNode }) {
  return <code className="inline-code">{children}</code>
}

export function SetupCommand() {
  const [status, setStatus] = useState('')
  async function copy() {
    try {
      await navigator.clipboard.writeText(setup)
      setStatus('Copied')
    } catch {
      setStatus('Select the command to copy it manually.')
    }
  }
  return (
    <div className="relative mt-8 flex w-fit items-center gap-3 rounded-lg border border-gray-alpha-400 bg-background-100 py-1.5 pr-1.5 pl-4 shadow-xs">
      <Terminal className="hidden shrink-0 text-gray-900 md:block" size={16} />
      <code className="text-[13px] break-all select-all">{setup}</code>
      <button
        className="rounded-md p-2 hover:bg-gray-200"
        aria-label="Copy setup command"
        onClick={copy}
        onBlur={() => setStatus('')}
      >
        {status === 'Copied' ? <Check size={16} /> : <Copy size={16} />}
      </button>
      <span role="status" className="absolute right-0 bottom-full mb-1 bg-background-200 text-xs">
        {status}
      </span>
    </div>
  )
}

interface Scenario {
  label: string
  start: { icon: typeof Laptop; location: string; title: string; detail: string }
  hub: string
  message: string
  end: { icon: typeof Laptop; location: string; title: string; detail: string }
  note: ReactNode
}

const scenarios: Scenario[] = [
  {
    label: 'Single Machine',
    start: {
      icon: Laptop,
      location: 'Mac · coordinator',
      title: 'Delegate via MCP or CLI',
      detail: 'Resolves billing policy and posts the brief',
    },
    hub: 'Local board (SQLite)',
    message: 'assignment → delivery → verdict',
    end: {
      icon: Terminal,
      location: 'Same Mac · worker',
      title: 'Claim and run locally',
      detail: 'Uses local colleague profile and checkout',
    },
    note: (
      <>
        Coordinate multiple local agents (for example, delegating from VS Code to Claude Code,
        Codex, or Antigravity) over a local board backed by SQLite, with the same thread history,
        billing rules, and worktree diffs.
      </>
    ),
  },
  {
    label: 'Cross-Machine',
    start: {
      icon: Laptop,
      location: 'Mac · coordinator',
      title: 'Send a brief',
      detail: 'Project name, colleague alias, optional machine pin',
    },
    hub: 'Hosted board (Vercel)',
    message: 'fenced lease + presence heartbeat',
    end: {
      icon: Monitor,
      location: 'Windows · worker',
      title: 'Run in local checkout',
      detail: 'Uses local checkout, host login, and policy checks',
    },
    note: (
      <>
        Send work in any direction across macOS, Linux, and Windows over a hosted board on Vercel.
        Name the logical project (like <Code>example/app</Code>), and the destination worker
        resolves its own local checkout path and host login automatically.
      </>
    ),
  },
  {
    label: 'Worktree Handoff',
    start: {
      icon: GitBranch,
      location: 'Windows · worker',
      title: 'Edit in isolated worktree',
      detail: 'Snapshots diff into a synthetic commit',
    },
    hub: 'Verdict attachment',
    message: 'base..snap thin Git bundle + SHA-256',
    end: {
      icon: Files,
      location: 'Mac · coordinator',
      title: 'fetch → inspect → publish',
      detail: 'Imports into refs/glade/<thread>/r1',
    },
    note: (
      <>
        The worker edits an isolated checkout and attaches the diff as a verified thin Git bundle.
        Run <Code>glade-board fetch</Code> to inspect it in a local ref, and{' '}
        <Code>glade-board publish</Code> when you are ready to push a branch or open a PR.
      </>
    ),
  },
]

function Machine({ icon: Icon, location, title, detail }: Scenario['start']) {
  return (
    <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-gray-alpha-500 bg-background-200 p-5 text-center">
      <div className="mb-2 flex items-center gap-2 font-mono text-xs text-gray-900">
        <Icon size={16} />
        {location}
      </div>
      <strong className="font-medium tracking-tight">{title}</strong>
      <span className="text-xs text-gray-900">{detail}</span>
    </div>
  )
}

function Connector() {
  return (
    <div aria-hidden="true" className="relative flex h-9 items-center justify-center lg:h-auto">
      <div className="absolute h-full border-l border-dashed border-gray-600 lg:h-px lg:w-full lg:border-t lg:border-l-0" />
      <ArrowRight
        className="relative rotate-90 rounded-full bg-background-100 text-teal-900 lg:rotate-0"
        size={20}
      />
    </div>
  )
}

export function Topology() {
  const [selected, select] = useState(1)
  const scenario = scenarios[selected]
  return (
    <div className="panel">
      <div
        role="group"
        aria-label="Topology"
        className="flex flex-wrap gap-1 border-b border-gray-alpha-300 p-2"
      >
        {scenarios.map(({ label }, i) => (
          <button
            key={label}
            aria-pressed={selected === i}
            onClick={() => select(i)}
            className="grow rounded-md px-3 py-2 text-sm font-medium text-gray-900 hover:bg-gray-100 aria-pressed:bg-gray-200 aria-pressed:text-gray-1000 md:grow-0"
          >
            {label}
          </button>
        ))}
      </div>
      <div aria-live="polite">
        <div className="grid-paper grid items-center p-5 lg:grid-cols-[1fr_7%_1fr_7%_1fr] lg:px-10 lg:py-14">
          <Machine {...scenario.start} />
          <Connector />
          <div className="flex flex-col items-center gap-2 rounded-xl bg-gray-1000 px-3 py-5 text-center text-background-100 shadow-md">
            <span className="mb-2 font-mono text-xs opacity-80">{scenario.hub}</span>
            <a href="https://vercel.com/docs/board" className="font-medium">
              ▲ board
            </a>
            <span className="font-mono text-xs">{scenario.message}</span>
          </div>
          <Connector />
          <Machine {...scenario.end} />
        </div>
        <p className="border-t border-gray-alpha-300 px-5 py-4 text-sm leading-relaxed text-gray-900">
          {scenario.note}
        </p>
      </div>
    </div>
  )
}

interface Frame {
  kind: string
  actor: string
  state: string
  data: Record<string, unknown>
  note: ReactNode
}

const frames: Frame[] = [
  {
    kind: 'assignment',
    actor: 'Coordinator',
    state: 'ready',
    data: {
      assignmentId: 'assign-42',
      project: { name: 'example/app', workspaceMode: 'worktree' },
      target: { profile: 'personal-codex', constraints: { machine: 'win:STUDIO' } },
      brief: { summary: 'Fix path separator handling in src/paths.ts on Windows.' },
      reviewPolicy: 'independent_review',
    },
    note: (
      <>
        The coordinator pins <Code>win:STUDIO</Code> and asks for an isolated worktree. It sends
        only the logical project name. The Windows worker resolves its own checkout path from{' '}
        <Code>targets.toml</Code>.
      </>
    ),
  },
  {
    kind: 'delivery',
    actor: 'Worker',
    state: 'claimed',
    data: {
      assignmentId: 'assign-42',
      attemptId: 'attempt-1',
      transportState: 'started',
      attested: { machine: 'win:STUDIO', host: 'codex', capabilities: { steering: false } },
    },
    note: (
      <>
        Written right before launching the model. If the machine crashes or loses its lease after
        this point, another worker sees <Code>started</Code> and holds the task in{' '}
        <Code>needs_reconciliation</Code> instead of re-sending the prompt.
      </>
    ),
  },
  {
    kind: 'verdict',
    actor: 'Worker',
    state: 'awaiting_review',
    data: {
      assignmentId: 'assign-42',
      attemptId: 'attempt-1',
      contributionId: 'change-1',
      outcome: 'completed_turn',
      hasWrittenReply: true,
      checkpoint: {
        attachmentId: 'bundle-1',
        baseOid: 'bf201ac…',
        commitOid: 'a84812e…',
        files: ['src/paths.ts'],
      },
    },
    note: (
      <>
        The turn finished, attached a thin Git bundle (<Code>bundle-1</Code>) to the verdict reply (
        <Code>msg-3</Code>), and placed an <Code>awaiting_review</Code> hold on the task. A
        completed turn establishes that the agent stopped; you still fetch and read the diff before
        settling.
      </>
    ),
  },
  {
    kind: 'review',
    actor: 'Coordinator',
    state: 'completed',
    data: {
      assignmentId: 'assign-42',
      contributionId: 'change-1',
      verdictMessageId: 'msg-3',
      decision: 'accepted',
      notes: 'Verified the diff and ran the Windows path tests.',
    },
    note: (
      <>
        Accepting settles the task so you can publish on your own schedule. Choosing{' '}
        <Code>needs_followup</Code> appends Round 2 onto the same thread, pinned to the worker that
        already holds the conversation.
      </>
    ),
  },
]

export function ThreadInspector() {
  const [selected, select] = useState(2)
  const frame = frames[selected]
  return (
    <div className="panel grid md:grid-cols-[minmax(200px,30%)_1fr]">
      <div
        className="grid grid-cols-2 gap-1 border-b border-gray-alpha-300 p-2 md:flex md:flex-col md:border-r md:border-b-0 md:p-4"
        role="group"
        aria-label="Example thread messages"
      >
        {frames.map(({ kind, actor }, i) => (
          <button
            key={kind}
            aria-pressed={selected === i}
            onClick={() => select(i)}
            className="flex items-center gap-3 rounded-lg p-3 text-left text-sm hover:bg-gray-100 aria-pressed:bg-teal-100 aria-pressed:text-teal-900"
          >
            <span className="hidden font-mono text-xs md:inline">0{i + 1}</span>
            <span>
              <span className="block font-medium capitalize">{kind}</span>
              <span className="text-xs text-gray-900">{actor}</span>
            </span>
          </button>
        ))}
      </div>
      <div aria-live="polite" className="min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-alpha-300 px-5 py-4 font-mono text-xs">
          <span>
            glade.{frame.kind}@1 <span className="text-gray-900">/ excerpt</span>
          </span>
          <span className="rounded-full bg-teal-100 px-2 py-1 text-teal-900">{frame.state}</span>
        </div>
        <pre className="min-h-80 bg-background-200 p-5 text-[13px] leading-5 break-words whitespace-pre-wrap">
          <code>
            {JSON.stringify(frame.data, null, 2)
              .split(/("\w+":)/)
              .map((part, i) =>
                i % 2 ? (
                  <span key={i} className="text-teal-900">
                    {part}
                  </span>
                ) : (
                  part
                ),
              )}
          </code>
        </pre>
        <p className="border-t border-gray-alpha-300 px-5 py-4 text-sm leading-relaxed text-gray-900">
          {frame.note}
        </p>
      </div>
    </div>
  )
}
