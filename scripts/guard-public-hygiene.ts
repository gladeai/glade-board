// Repository-wide public OSS hygiene guard.
// Fails CI if any tracked source or doc leaks private/internal repos,
// unlicensed private files, local workstation paths, or internal codenames.
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const tracked = execFileSync('git', ['ls-files'], {
  cwd: repoRoot,
  encoding: 'utf8',
})
  .split('\n')
  .filter(Boolean)

// Files that intentionally contain blocklists of forbidden markers.
const allowlist = new Set([
  'scripts/guard-public-hygiene.ts',
  'packages/agent-plugins/scripts/qualify.ts',
])

const forbiddenPatterns: readonly { readonly label: string; readonly re: RegExp }[] = [
  { label: 'private vercel-labs/glade repo', re: /vercel-labs\/glade\b/i },
  { label: 'internal vscode-vercel repo', re: /vercel-labs\/vscode-vercel\b|\bvscode-vercel\b/i },
  { label: 'private vercel/agents repo', re: /vercel\/agents\b/i },
  { label: 'internal omniagent reference', re: /\bomniagent\b/i },
  { label: 'private @vercel/kit reference', re: /@vercel\/kit\b/i },
  { label: 'private LICENSE.private / UNLICENSED', re: /LICENSE\.private|"license"\s*:\s*"UNLICENSED"/ },
  { label: 'local macOS/Linux user path', re: /\/Users\/[a-z0-9_-]+\/|\/home\/[a-z0-9_-]+\//i },
  { label: 'internal Slack channel', re: /#coord-automations\b/i },
]

const violations: string[] = []

for (const file of tracked) {
  if (allowlist.has(file)) continue
  if (file === 'pnpm-lock.yaml') continue
  if (/\.(?:png|jpg|jpeg|gif|webp|bin|tgz|ico)$/i.test(file)) continue
  const fullPath = join(repoRoot, file)
  if (!existsSync(fullPath)) continue
  const text = await readFile(fullPath, 'utf8')
  for (const { label, re } of forbiddenPatterns) {
    if (re.test(text)) {
      violations.push(`${file}: contains ${label}`)
    }
  }
}

if (violations.length > 0) {
  console.error('Public OSS hygiene guard failed:')
  for (const v of violations) console.error(`  - ${v}`)
  process.exit(1)
}

console.log(`public OSS hygiene guard passed (${tracked.length} tracked files)`)
