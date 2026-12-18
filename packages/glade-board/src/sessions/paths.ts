import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative } from 'node:path'

const repoSlugCache = new Map<string, string | null>()

export function parseGitHubSlugFromOriginUrl(
  rawUrl: string | undefined,
): string | undefined {
  if (!rawUrl) return undefined
  const trimmed = rawUrl.trim()
  const m = trimmed.match(
    /(?:github\.com[:/]|git@[^:]+:)([^/\s]+\/[^/\s]+?)(?:\.git)?$/i,
  )
  return m?.[1]
}

/**
 * Resolve canonical `org/repo` slug from a local directory's `.git/config`
 * (handles normal clones and `.git` worktree pointer files), cached per dir.
 */
export function resolveGitRepoSlugFromDir(dir: string): string | undefined {
  const cached = repoSlugCache.get(dir)
  if (cached !== undefined) return cached ?? undefined

  let found: string | null = null
  try {
    let cur = dir
    for (let depth = 0; depth < 6; depth++) {
      const dotGit = join(cur, '.git')
      if (existsSync(dotGit)) {
        let configPath: string | null = null
        const st = statSync(dotGit)
        if (st.isDirectory()) {
          configPath = join(dotGit, 'config')
        } else if (st.isFile()) {
          const ptr = readFileSync(dotGit, 'utf8')
            .match(/^gitdir:\s*(.+)$/m)?.[1]
            ?.trim()
          if (ptr) {
            const gitDir = isAbsolute(ptr) ? ptr : join(cur, ptr)
            const commonDirFile = join(gitDir, 'commondir')
            if (existsSync(commonDirFile)) {
              const rel = readFileSync(commonDirFile, 'utf8').trim()
              configPath = join(gitDir, rel, 'config')
            } else {
              configPath = join(gitDir, 'config')
            }
          }
        }
        if (configPath && existsSync(configPath)) {
          const cfg = readFileSync(configPath, 'utf8')
          const originMatch = cfg.match(
            /\[remote "origin"\][\s\S]*?^\s*url\s*=\s*(.+)$/m,
          )
          const slug = parseGitHubSlugFromOriginUrl(originMatch?.[1])
          if (slug) found = slug
        }
        break
      }
      const parent = dirname(cur)
      if (parent === cur) break
      cur = parent
    }
  } catch {
    found = null
  }

  repoSlugCache.set(dir, found)
  return found ?? undefined
}

export function isInsideRoot(
  rootDir: string,
  candidatePath: string,
): string | null {
  try {
    const canonRoot = realpathSync.native(rootDir)
    const canonPath = realpathSync.native(candidatePath)
    const a = process.platform === 'win32' ? canonRoot.toLowerCase() : canonRoot
    const b = process.platform === 'win32' ? canonPath.toLowerCase() : canonPath
    const rel = relative(a, b)
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
      return canonPath
    }
    return null
  } catch {
    return null
  }
}
