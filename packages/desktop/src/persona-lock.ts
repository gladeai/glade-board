import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DesktopBrokerError } from './errors.ts'

const PERSONA_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/

export interface PersonaPaths {
  readonly persona: string
  readonly isNamedPersona: boolean
  readonly personaDir: string
  readonly userDataDir: string
  readonly lockDbPath: string
  readonly ownerFilePath: string
}

export interface PersonaOwnerMetadata {
  readonly pid: number
  readonly grantId: string
  readonly acquiredAt: string
}

export interface PersonaLockHandle {
  readonly paths: PersonaPaths
  readonly staleOwner: PersonaOwnerMetadata | null
  release(): Promise<void>
}

const inProcessLockedPaths = new Set<string>()

export function validatePersonaSlug(raw: string): string {
  if (
    typeof raw !== 'string' ||
    !PERSONA_SLUG_RE.test(raw) ||
    raw === '.' ||
    raw === '..' ||
    raw.includes('..')
  ) {
    throw new DesktopBrokerError(
      'internal_error',
      `Invalid browser persona slug "${String(raw)}". Must match ${PERSONA_SLUG_RE.source} without "..".`,
    )
  }
  return raw
}

export function deriveFallbackProjectSlug(project: string): string {
  const trimmed = project.trim()
  if (trimmed.length === 0) {
    throw new DesktopBrokerError(
      'internal_error',
      'Project identifier must be non-empty when resolving a fallback browser profile.',
    )
  }
  const hash = createHash('sha256').update(trimmed).digest('hex').slice(0, 12)
  const readable = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  return readable.length > 0 ? `project-${readable}-${hash}` : `project-${hash}`
}

export function resolvePersonaPaths(options: {
  readonly profileRoot: string
  readonly project: string
  readonly persona?: string | undefined
}): PersonaPaths {
  if (
    typeof options.profileRoot !== 'string' ||
    options.profileRoot.trim().length === 0
  ) {
    throw new DesktopBrokerError(
      'internal_error',
      'profileRoot must be a non-empty directory path.',
    )
  }
  const root = resolve(options.profileRoot)
  const isNamedPersona =
    options.persona !== undefined && options.persona.trim().length > 0
  const persona = isNamedPersona
    ? validatePersonaSlug(options.persona!)
    : deriveFallbackProjectSlug(options.project)
  const bucket = isNamedPersona ? 'personas' : 'projects'
  const personaDir = resolve(root, bucket, persona)
  const rel = relative(root, personaDir)
  if (rel.length === 0 || rel.startsWith('..') || isAbsolute(rel)) {
    throw new DesktopBrokerError(
      'internal_error',
      `Resolved persona directory escaped profileRoot.`,
    )
  }
  return {
    persona,
    isNamedPersona,
    personaDir,
    userDataDir: join(personaDir, 'user-data'),
    lockDbPath: join(personaDir, 'profile-lock.sqlite'),
    ownerFilePath: join(personaDir, 'owner.json'),
  }
}

function parseOwnerMetadata(raw: string): PersonaOwnerMetadata | null {
  try {
    const parsed = JSON.parse(raw) as Partial<PersonaOwnerMetadata>
    if (
      typeof parsed.pid === 'number' &&
      typeof parsed.grantId === 'string' &&
      typeof parsed.acquiredAt === 'string'
    ) {
      return {
        pid: parsed.pid,
        grantId: parsed.grantId,
        acquiredAt: parsed.acquiredAt,
      }
    }
  } catch {
    // Diagnostic file only; ignore malformed or torn writes from crashes.
  }
  return null
}

function isSqliteLockContention(error: unknown): boolean {
  const err = error as { code?: unknown; errcode?: unknown; message?: unknown }
  const msg = typeof err?.message === 'string' ? err.message.toLowerCase() : ''
  return (
    err?.errcode === 5 ||
    err?.errcode === 6 ||
    err?.code === 'ERR_SQLITE_ERROR' ||
    msg.includes('database is locked') ||
    msg.includes('database table is locked') ||
    msg.includes('sqlite_busy')
  )
}

/**
 * Acquire an exclusive, kernel-released SQLite lock for a dedicated browser
 * persona profile. On forced process termination (`SIGKILL`), the OS kernel
 * releases the SQLite exclusive lock automatically without stale-PID races.
 * `owner.json` is strictly diagnostic metadata.
 */
export async function acquirePersonaLock(
  paths: PersonaPaths,
  options: { readonly grantId: string },
): Promise<PersonaLockHandle> {
  await mkdir(paths.personaDir, { recursive: true, mode: 0o700 })
  await mkdir(paths.userDataDir, { recursive: true, mode: 0o700 })

  if (inProcessLockedPaths.has(paths.lockDbPath)) {
    throw new DesktopBrokerError(
      'persona_locked',
      `Browser persona "${paths.persona}" is already locked by an active session in this process.`,
      { persona: paths.persona },
    )
  }

  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(paths.lockDbPath, { timeout: 0 })
    db.exec('PRAGMA busy_timeout = 0')
    db.exec('BEGIN EXCLUSIVE')
  } catch (error) {
    try {
      db?.close()
    } catch {
      // Ignore cleanup errors when lock acquisition fails.
    }
    if (isSqliteLockContention(error)) {
      const existingRaw = await readFile(paths.ownerFilePath, 'utf8').catch(
        () => null,
      )
      const existingOwner = existingRaw ? parseOwnerMetadata(existingRaw) : null
      throw new DesktopBrokerError(
        'persona_locked',
        `Browser persona "${paths.persona}" is already locked by another session.`,
        {
          persona: paths.persona,
          ...(existingOwner !== null
            ? {
                holderPid: existingOwner.pid,
                holderGrantId: existingOwner.grantId,
              }
            : {}),
        },
      )
    }
    throw error
  }

  inProcessLockedPaths.add(paths.lockDbPath)

  const staleRaw = await readFile(paths.ownerFilePath, 'utf8').catch(() => null)
  const staleOwner = staleRaw ? parseOwnerMetadata(staleRaw) : null
  const ownerMeta: PersonaOwnerMetadata = {
    pid: process.pid,
    grantId: options.grantId,
    acquiredAt: new Date().toISOString(),
  }

  try {
    await writeFile(
      paths.ownerFilePath,
      `${JSON.stringify(ownerMeta, null, 2)}\n`,
      { encoding: 'utf8', mode: 0o600 },
    )
  } catch (error) {
    inProcessLockedPaths.delete(paths.lockDbPath)
    try {
      db.exec('ROLLBACK')
    } catch {
      // Ignore rollback errors during startup failure cleanup.
    }
    db.close()
    throw error
  }

  let released = false
  return {
    paths,
    staleOwner,
    async release(): Promise<void> {
      if (released) return
      released = true
      try {
        await rm(paths.ownerFilePath, { force: true }).catch(() => {})
      } finally {
        try {
          db.exec('ROLLBACK')
        } catch {
          // Ignore if transaction already ended.
        }
        try {
          db.close()
        } finally {
          inProcessLockedPaths.delete(paths.lockDbPath)
        }
      }
    },
  }
}
