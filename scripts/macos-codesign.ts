// macOS code-signing helpers for durable `com.gladeai.glade-board` identity
// across local-dev rebuilds and GitHub Releases.
//
// Why this exists:
//   `cargo build` produces an ad-hoc linker-signed Mach-O binary whose embedded
//   identifier (`glade_board-<hash>`) and CDHash change on every rebuild.
//   macOS TCC keys ad-hoc binaries by CDHash, so any permission prompt or
//   LaunchAgent attribution creates duplicate `glade-board` entries across
//   rebuilds. Signing with a certificate-backed identity and a fixed
//   `com.gladeai.glade-board` identifier gives every build an identical
//   Designated Requirement.
//
// Usage:
//   node scripts/macos-codesign.ts setup-dev-cert [--name <cn>]
//   node scripts/macos-codesign.ts sign <binary> [--identity <id>] [--timestamp]
//   node scripts/macos-codesign.ts inspect <binary>
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const MACOS_BUNDLE_IDENTIFIER = 'com.gladeai.glade-board'
export const DEFAULT_LOCAL_DEV_CERT_NAME = 'glade-board Local Dev'

export interface CodesignIdentity {
  readonly sha1: string
  readonly label: string
}

export interface SelectedSigningIdentity {
  /** Identity passed to `codesign --sign` (`"-"` for ad-hoc). */
  readonly identity: string
  readonly label: string
  readonly mode: 'certificate' | 'adhoc-explicit' | 'adhoc-fallback'
  /** Whether to request a secure Apple TSA timestamp (`--timestamp`). */
  readonly timestamp: boolean
}

export interface MacOsSignatureInfo {
  readonly identifier: string | null
  readonly authorities: readonly string[]
  readonly cdhash: string | null
  readonly teamIdentifier: string | null
  readonly isAdhoc: boolean
  readonly hardenedRuntime: boolean
}

export interface SignMacOsBinaryOptions {
  readonly identity?: string | undefined
  readonly identifier?: string | undefined
  readonly certName?: string | undefined
  readonly timestamp?: boolean | undefined
  readonly hardenedRuntime?: boolean | undefined
  readonly env?: NodeJS.ProcessEnv | undefined
}

export interface SignMacOsBinaryResult {
  readonly binaryPath: string
  readonly selected: SelectedSigningIdentity
  readonly signature: MacOsSignatureInfo
}

function runCmd(
  cmd: string,
  args: readonly string[],
  opts: { readonly allowFailure?: boolean; readonly cwd?: string } = {},
): {
  readonly status: number
  readonly stdout: string
  readonly stderr: string
} {
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (res.error) {
    throw new Error(`Failed to execute ${cmd}: ${res.error.message}`)
  }
  const status = res.status ?? 1
  if (!opts.allowFailure && status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim()
    throw new Error(
      `${cmd} ${args.join(' ')} failed (exit ${String(status)})${detail ? `: ${detail}` : ''}`,
    )
  }
  return {
    status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  }
}

/**
 * Parse `security find-identity -v -p codesigning` stdout into structured
 * SHA-1 + label entries. Deduplicates identical SHA-1 hashes while preserving
 * order.
 */
export function parseCodesignIdentities(stdout: string): CodesignIdentity[] {
  const seen = new Set<string>()
  const out: CodesignIdentity[] = []
  const re = /^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"/
  for (const rawLine of stdout.split(/\r?\n/)) {
    const m = re.exec(rawLine)
    if (!m) continue
    const sha1 = m[1]!.toUpperCase()
    const label = m[2]!
    if (seen.has(sha1)) continue
    seen.add(sha1)
    out.push({ sha1, label })
  }
  return out
}

export function listValidCodesignIdentities(): CodesignIdentity[] {
  if (process.platform !== 'darwin') return []
  const res = runCmd('security', ['find-identity', '-v', '-p', 'codesigning'], {
    allowFailure: true,
  })
  if (res.status !== 0) return []
  return parseCodesignIdentities(res.stdout)
}

/**
 * Resolve which macOS signing identity to use for a build:
 * 1. Explicit `identity` argument or `GLADE_MACOS_SIGN_IDENTITY` env var:
 *    - `"-"` explicitly requests ad-hoc signing with `com.gladeai.glade-board`.
 *    - Any other string must match a valid keychain identity by SHA-1 or label.
 * 2. Auto-detect a valid local development certificate (`glade-board Local Dev`).
 * 3. Fall back to ad-hoc signing (`"-"`) with `com.gladeai.glade-board` so
 *    local installs still work out of the box before `setup-dev-cert` is run.
 */
export function selectSigningIdentity(
  available: readonly CodesignIdentity[],
  opts: {
    readonly explicitIdentity?: string | undefined
    readonly certName?: string | undefined
    readonly timestamp?: boolean | undefined
  } = {},
): SelectedSigningIdentity {
  const certName = opts.certName?.trim() || DEFAULT_LOCAL_DEV_CERT_NAME
  const explicit = opts.explicitIdentity?.trim()

  if (explicit) {
    if (explicit === '-') {
      return {
        identity: '-',
        label: 'ad-hoc',
        mode: 'adhoc-explicit',
        timestamp: false,
      }
    }
    const upper = explicit.toUpperCase()
    const matched =
      available.find((id) => id.sha1 === upper) ??
      available.find((id) => id.label === explicit)
    if (!matched) {
      const foundList =
        available.length > 0
          ? available.map((id) => `${id.label} (${id.sha1})`).join(', ')
          : 'none'
      throw new Error(
        `Requested macOS signing identity "${explicit}" was not found among valid codesigning identities (available: ${foundList}).`,
      )
    }
    const isDeveloperId = matched.label.startsWith('Developer ID Application:')
    return {
      identity: matched.sha1,
      label: matched.label,
      mode: 'certificate',
      timestamp: opts.timestamp ?? isDeveloperId,
    }
  }

  const localDev = available.find((id) => id.label === certName)
  if (localDev) {
    return {
      identity: localDev.sha1,
      label: localDev.label,
      mode: 'certificate',
      timestamp: opts.timestamp ?? false,
    }
  }

  return {
    identity: '-',
    label: 'ad-hoc',
    mode: 'adhoc-fallback',
    timestamp: false,
  }
}

export function buildCodesignArgs(opts: {
  readonly binaryPath: string
  readonly identity: string
  readonly identifier?: string | undefined
  readonly timestamp?: boolean | undefined
  readonly hardenedRuntime?: boolean | undefined
}): string[] {
  const identifier = opts.identifier?.trim() || MACOS_BUNDLE_IDENTIFIER
  const args = ['--force', '--sign', opts.identity, '--identifier', identifier]
  if (opts.identity !== '-') {
    if (opts.hardenedRuntime !== false) {
      args.push('--options', 'runtime')
    }
    args.push(opts.timestamp ? '--timestamp' : '--timestamp=none')
  }
  args.push(opts.binaryPath)
  return args
}

/**
 * Parse `codesign -dvvv <binary>` output (written to stderr by Apple's tool).
 */
export function parseCodesignDetails(output: string): MacOsSignatureInfo {
  let identifier: string | null = null
  const authorities: string[] = []
  let cdhash: string | null = null
  let teamIdentifier: string | null = null
  let isAdhoc = false
  let hardenedRuntime = false

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.startsWith('Identifier=')) {
      identifier = line.slice('Identifier='.length).trim() || null
    } else if (line.startsWith('Authority=')) {
      const auth = line.slice('Authority='.length).trim()
      if (auth) authorities.push(auth)
    } else if (line.startsWith('CDHash=')) {
      cdhash = line.slice('CDHash='.length).trim() || null
    } else if (line.startsWith('TeamIdentifier=')) {
      const val = line.slice('TeamIdentifier='.length).trim()
      teamIdentifier = val && val !== 'not set' ? val : null
    } else if (line === 'Signature=adhoc') {
      isAdhoc = true
    } else if (line.startsWith('CodeDirectory ')) {
      const flagsMatch = /flags=0x[0-9a-fA-F]+\(([^)]+)\)/.exec(line)
      if (flagsMatch) {
        const flags = flagsMatch[1]!.split(',').map((s) => s.trim())
        if (flags.includes('adhoc')) isAdhoc = true
        if (flags.includes('runtime')) hardenedRuntime = true
      }
    }
  }

  return {
    identifier,
    authorities,
    cdhash,
    teamIdentifier,
    isAdhoc,
    hardenedRuntime,
  }
}

export function inspectMacOsSignature(binaryPath: string): MacOsSignatureInfo {
  const res = runCmd('codesign', ['-dvvv', binaryPath], { allowFailure: true })
  if (res.status !== 0) {
    throw new Error(
      `codesign -dvvv ${binaryPath} failed: ${(res.stderr || res.stdout).trim()}`,
    )
  }
  return parseCodesignDetails(`${res.stdout}\n${res.stderr}`)
}

export function signMacOsBinary(
  binaryPath: string,
  opts: SignMacOsBinaryOptions = {},
): SignMacOsBinaryResult {
  if (process.platform !== 'darwin') {
    throw new Error('macOS code signing is only supported on darwin.')
  }
  const env = opts.env ?? process.env
  const explicitIdentity =
    opts.identity ?? env.GLADE_MACOS_SIGN_IDENTITY?.trim() ?? undefined
  const available = listValidCodesignIdentities()
  const selected = selectSigningIdentity(available, {
    explicitIdentity,
    certName: opts.certName,
    timestamp: opts.timestamp,
  })
  const args = buildCodesignArgs({
    binaryPath,
    identity: selected.identity,
    identifier: opts.identifier ?? MACOS_BUNDLE_IDENTIFIER,
    timestamp: selected.timestamp,
    hardenedRuntime: opts.hardenedRuntime,
  })
  runCmd('codesign', args)
  runCmd('codesign', ['--verify', '--strict', binaryPath])
  const signature = inspectMacOsSignature(binaryPath)
  return { binaryPath, selected, signature }
}

function defaultLoginKeychainPath(): string {
  const dbPath = join(homedir(), 'Library', 'Keychains', 'login.keychain-db')
  if (existsSync(dbPath)) return dbPath
  return join(homedir(), 'Library', 'Keychains', 'login.keychain')
}

function preferredMacOsOpenssl(): string {
  // Apple's built-in LibreSSL (/usr/bin/openssl) always emits PKCS#12 archives
  // accepted by `/usr/bin/security import`, avoiding OpenSSL 3/4 PBES2 defaults.
  return existsSync('/usr/bin/openssl') ? '/usr/bin/openssl' : 'openssl'
}

export interface SetupLocalDevCertResult {
  readonly created: boolean
  readonly identity: CodesignIdentity
  readonly keychainPath: string
}

/**
 * Provision a self-signed Code Signing certificate in the user's login
 * keychain and mark it trusted for `codeSign` so local-dev rebuilds keep a
 * durable macOS Designated Requirement across `pnpm install:local` runs.
 *
 * Safe to re-run: returns immediately if a valid identity with `certName` is
 * already present in the keychain.
 */
export async function setupLocalDevCert(
  opts: {
    readonly certName?: string | undefined
    readonly keychainPath?: string | undefined
  } = {},
): Promise<SetupLocalDevCertResult> {
  if (process.platform !== 'darwin') {
    throw new Error('setup-dev-cert is only supported on macOS.')
  }
  const certName = opts.certName?.trim() || DEFAULT_LOCAL_DEV_CERT_NAME
  const keychainPath = opts.keychainPath?.trim() || defaultLoginKeychainPath()

  const existing = listValidCodesignIdentities().find(
    (id) => id.label === certName,
  )
  if (existing) {
    return { created: false, identity: existing, keychainPath }
  }

  const workDir = await mkdtemp(join(tmpdir(), 'glade-board-dev-cert-'))
  try {
    const confPath = join(workDir, 'cert.cnf')
    const keyPath = join(workDir, 'dev.key')
    const certPath = join(workDir, 'dev.crt')
    const p12Path = join(workDir, 'dev.p12')
    const p12Pass = randomBytes(24).toString('hex')

    const opensslConf = [
      '[req]',
      'distinguished_name = req_dn',
      'x509_extensions = codesign_ext',
      'prompt = no',
      '',
      '[req_dn]',
      `CN = ${certName}`,
      '',
      '[codesign_ext]',
      'basicConstraints = critical,CA:FALSE',
      'keyUsage = critical,digitalSignature',
      'extendedKeyUsage = critical,codeSigning',
      'subjectKeyIdentifier = hash',
      '',
    ].join('\n')
    await writeFile(confPath, opensslConf, { encoding: 'utf8', mode: 0o600 })

    const openssl = preferredMacOsOpenssl()
    runCmd(openssl, [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-sha256',
      '-days',
      '3650',
      '-config',
      confPath,
      '-keyout',
      keyPath,
      '-out',
      certPath,
    ])

    runCmd(openssl, [
      'pkcs12',
      '-export',
      '-inkey',
      keyPath,
      '-in',
      certPath,
      '-out',
      p12Path,
      '-passout',
      `pass:${p12Pass}`,
    ])

    runCmd('security', [
      'import',
      p12Path,
      '-k',
      keychainPath,
      '-P',
      p12Pass,
      '-f',
      'pkcs12',
      '-T',
      '/usr/bin/codesign',
      '-T',
      '/usr/bin/security',
    ])

    // Trust the self-signed cert in the current user's trust settings for code
    // signing (macOS prompts once via Touch ID / login password).
    runCmd('security', [
      'add-trusted-cert',
      '-p',
      'codeSign',
      '-k',
      keychainPath,
      certPath,
    ])

    const provisioned = listValidCodesignIdentities().find(
      (id) => id.label === certName,
    )
    if (!provisioned) {
      throw new Error(
        `Imported "${certName}" into ${keychainPath}, but \`security find-identity -v -p codesigning\` still does not list it as valid. Open Keychain Access and set Trust -> Code Signing to "Always Trust".`,
      )
    }
    return { created: true, identity: provisioned, keychainPath }
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

function flagValue(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name)
  if (idx === -1) return undefined
  const next = args[idx + 1]
  if (!next || next.startsWith('--')) {
    throw new Error(`Flag "${name}" requires a value.`)
  }
  return next
}

async function runCli(argv: readonly string[]): Promise<void> {
  const cmd = argv[0]
  const rest = argv.slice(1)

  if (!cmd || cmd === '--help' || cmd === '-h') {
    console.log(
      [
        'Usage:',
        '  node scripts/macos-codesign.ts setup-dev-cert [--name <cn>]',
        '  node scripts/macos-codesign.ts sign <binary> [--identity <id>] [--timestamp]',
        '  node scripts/macos-codesign.ts inspect <binary>',
      ].join('\n'),
    )
    return
  }

  if (cmd === 'setup-dev-cert') {
    const certName = flagValue(rest, '--name')
    const result = await setupLocalDevCert({ certName })
    if (result.created) {
      console.log(
        `Created and trusted local code-signing identity "${result.identity.label}" (${result.identity.sha1}) in ${result.keychainPath}.`,
      )
    } else {
      console.log(
        `Local code-signing identity "${result.identity.label}" (${result.identity.sha1}) is already installed and trusted.`,
      )
    }
    console.log(
      'Future `pnpm install:local` runs will automatically sign `bin/glade-board` with this identity and identifier `com.gladeai.glade-board`.',
    )
    return
  }

  if (cmd === 'sign') {
    const binary = rest[0]
    if (!binary || binary.startsWith('--')) {
      throw new Error('sign requires a <binary> path.')
    }
    const identity = flagValue(rest, '--identity')
    const timestamp = rest.includes('--timestamp') ? true : undefined
    const res = signMacOsBinary(resolve(binary), { identity, timestamp })
    console.log(
      `Signed ${res.binaryPath}: identifier=${res.signature.identifier ?? 'unknown'} authority=${res.selected.label} mode=${res.selected.mode} hardenedRuntime=${String(res.signature.hardenedRuntime)}`,
    )
    return
  }

  if (cmd === 'inspect') {
    const binary = rest[0]
    if (!binary || binary.startsWith('--')) {
      throw new Error('inspect requires a <binary> path.')
    }
    const info = inspectMacOsSignature(resolve(binary))
    console.log(JSON.stringify(info, null, 2))
    return
  }

  throw new Error(`Unknown subcommand "${cmd}".`)
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
) {
  await runCli(process.argv.slice(2))
}
