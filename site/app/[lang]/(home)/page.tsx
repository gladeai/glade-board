import { ArrowRight, ArrowUpRight } from 'lucide-react'
import type { Metadata } from 'next'
import Link from 'next/link'
import { SetupCommand, ThreadInspector, Topology } from '@/components/delegation'
import { TerminalPair } from '@/components/terminal-pair'
import { pages } from '@/content/docs/meta.json'
import { description, title } from '@/geistdocs'
import { source } from '@/lib/source'

export const metadata: Metadata = {
  title,
  description,
  openGraph: { title, description, images: [{ url: '/og', width: 1200, height: 630 }] },
}

export default function Home() {
  return (
    <main className="mx-auto max-w-6xl px-5 md:px-8">
      <section className="grid items-center gap-8 py-14 lg:grid-cols-[1.2fr_0.95fr] lg:py-20">
        <div>
          <p className="font-mono text-xs tracking-wider text-gray-900 uppercase">
            glade-board · Agent Delegation
          </p>
          <h1 className="mt-4 text-[clamp(2.4rem,5.5vw,4.1rem)] leading-[1.03] font-medium tracking-[-0.055em]">
            Coordinate coding agents across harnesses and machines.
          </h1>
          <p className="mt-6 max-w-xl text-base leading-7 text-gray-900 sm:text-lg sm:leading-8">
            Send a task from your editor or terminal to Claude Code, Codex, Antigravity, or VS Code
            on the same machine or across macOS, Linux, and Windows over{' '}
            <a href="https://vercel.com/docs/board">▲ board</a>.
          </p>
          <p className="mt-3 max-w-xl text-base leading-7 text-gray-900 sm:text-lg sm:leading-8">
            Every agent runs in its own checkout under its own account, keeps multi-round reviews on
            one thread, and returns work you can inspect in your own Git repo before deciding what to
            merge or push.
          </p>
          <SetupCommand />
          <div className="mt-5 flex flex-wrap items-center gap-3 text-sm font-medium">
            <Link
              href="/docs/setup"
              className="flex items-center gap-2.5 rounded-lg bg-gray-1000 px-4 py-3 text-background-100 hover:opacity-85"
            >
              Get Started <ArrowRight size={16} />
            </Link>
            <Link
              href="/docs/architecture"
              className="rounded-lg border border-gray-alpha-400 bg-background-100 px-4 py-3 hover:bg-gray-100"
            >
              Architecture
            </Link>
          </div>
        </div>
        <TerminalPair />
      </section>

      <section className="showcase" aria-labelledby="topology">
        <p className="font-mono text-[11px] tracking-wider text-gray-900 uppercase">
          01 · How Machines Connect
        </p>
        <h2 id="topology" className="mt-1">
          One workflow from a single laptop to a multi-OS fleet
        </h2>
        <p className="max-w-2xl">
          Everything runs through <a href="https://vercel.com/docs/board">▲ board</a>: a local
          board on one machine, or a hosted board through your Vercel account (nothing to deploy) to
          work across macOS, Linux, and Windows. Each machine reports which local agents are ready
          to take work and maps project names to its own checkouts and logins.
        </p>
        <Topology />
      </section>

      <section className="showcase" aria-labelledby="inspector">
        <p className="font-mono text-[11px] tracking-wider text-gray-900 uppercase">
          02 · Reviewable Handoffs
        </p>
        <h2 id="inspector" className="mt-1">
          Delegate, inspect, and iterate on one thread
        </h2>
        <p className="max-w-2xl">
          Each round records the brief, live delivery status, verdict, and review decision as typed
          JSON blocks. Accept a verified diff, reject it, or request a follow-up round pinned to the
          worker that already holds the conversation.
        </p>
        <ThreadInspector />
      </section>

      <section className="showcase" aria-labelledby="guides">
        <div className="flex items-baseline justify-between gap-4">
          <h2 id="guides">Documentation</h2>
          <span className="font-mono text-xs text-gray-900">{pages.length} guides · MIT</span>
        </div>
        <ol className="mt-6 divide-y divide-gray-alpha-300 border-y border-gray-alpha-300">
          {pages.map((slug, i) => {
            const page = source.getPage(slug === 'index' ? [] : [slug], 'en')!
            return (
              <li key={slug}>
                <Link
                  href={page.url}
                  className="group grid grid-cols-[auto_1fr_auto] items-baseline gap-4 py-5 md:gap-8"
                >
                  <span className="font-mono text-sm text-gray-900">
                    {String(i + 1).padStart(2, '0')}
                  </span>
                  <div>
                    <h3 className="text-lg font-medium tracking-tight group-hover:underline">
                      {page.data.title}
                    </h3>
                    <p className="mt-1 text-sm text-gray-900">{page.data.description}</p>
                  </div>
                  <ArrowUpRight
                    className="self-center text-gray-900 group-hover:text-gray-1000"
                    size={18}
                  />
                </Link>
              </li>
            )
          })}
        </ol>
      </section>
    </main>
  )
}
