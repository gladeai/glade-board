import { defineConfig } from '@vercel/geistdocs/config'

export const title = 'glade-board — Agent Delegation'
export const description =
  'Coordinate coding agents across Claude Code, Codex, Antigravity, and VS Code on one machine or across macOS, Linux, and Windows over Vercel board.'
const host = process.env.NEXT_PUBLIC_VERCEL_PROJECT_PRODUCTION_URL
export const siteUrl = host ? new URL(host.includes('://') ? host : `https://${host}`).origin : undefined

export const config = defineConfig({
  title,
  siteId: 'glade-board',
  siteUrl,
  defaultLanguage: 'en',
  translations: { en: { displayName: 'English' } },
  language: { enabled: false },
  feedback: { enabled: false },
  ai: { enabled: false },
  github: {
    owner: 'gladeai',
    repo: 'agent-plugins',
    branch: 'main',
    editPath: 'site/content/docs/{path}',
  },
  content: [{ id: 'docs', label: 'Guides', dir: 'content/docs', route: '/docs' }],
  agent: {
    product: { name: 'glade-board', description, category: 'Developer tools' },
    instructions: [
      'Check project billing policy and live worker presence before delegating.',
      'Inspect the verdict and fetched diff before settling a task; push or open a PR only when explicitly asked.',
    ],
    links: [
      { label: 'Overview', href: '/docs' },
      { label: 'Getting started', href: '/docs/setup' },
      { label: 'Delegating & reviewing', href: '/docs/workflows' },
      { label: 'Worktrees & checkpoints', href: '/docs/worktrees' },
      { label: 'Architecture & invariants', href: '/docs/architecture' },
      { label: 'Protocol reference', href: '/docs/protocol' },
    ],
  },
})
