const MAX_SCRUB_INPUT_BYTES = 256 * 1024

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]{0,16384}?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g

const PREFIX_KEEP_SECRET_PATTERNS: readonly RegExp[] = [
  /\b(authorization["']?\s*[:=]\s*["']?(?:bearer|basic|token)\s+)[^\s"'`]+/gi,
  /\b(Bearer\s+)[A-Za-z0-9._+/=-]{16,}/gi,
  /\b(aws_secret_access_key["']?\s*[:=]\s*["']?)[A-Za-z0-9/+=]{40,}/gi,
  /\b(AccountKey=)[A-Za-z0-9+/=]{40,}/gi,
  /([?&]sig=)[A-Za-z0-9%+/=_-]{20,}/gi,
  /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@"'`]+:)[^\s@/"'`]+(?=@)/gi,
]

const WHOLE_MATCH_SECRET_PATTERNS: readonly RegExp[] = [
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\bya29\.[0-9A-Za-z._-]{20,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{40,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g,
  /\bnpm_[A-Za-z0-9]{36}\b/g,
  /\bhf_[A-Za-z0-9]{30,}/g,
  /\bvck_[A-Za-z0-9_-]{20,}/g,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}/g,
  /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\bxapp-[A-Za-z0-9-]{10,}/g,
  /hooks\.slack\.com\/services\/[A-Za-z0-9/_-]{16,}/gi,
]

const LABELED_GENERIC_SECRET_RE =
  /\b((?:api[_-]?key|secret|token|passw(?:or)?d)["']?\s*[:=]\s*["']?)([^\s"'`,;})]{12,})/gi

export function scrubSecretsFromText(text: string): string {
  if (!text) return text
  let truncated = false
  let out = text
  // At most three UTF-8 bytes per UTF-16 code unit. Avoid encoding short fields.
  if (out.length * 3 > MAX_SCRUB_INPUT_BYTES) {
    const bytes = new TextEncoder().encode(
      out.slice(0, MAX_SCRUB_INPUT_BYTES + 1),
    )
    if (bytes.length > MAX_SCRUB_INPUT_BYTES) {
      out = new TextDecoder().decode(bytes.subarray(0, MAX_SCRUB_INPUT_BYTES))
      truncated = true
    }
  }

  out = out.replace(PEM_PRIVATE_KEY_RE, '[REDACTED_PRIVATE_KEY]')

  for (const re of PREFIX_KEEP_SECRET_PATTERNS) {
    out = out.replace(re, (match, prefix: string) => {
      if (match.slice(prefix.length) === '[REDACTED]') return match
      return `${prefix}[REDACTED]`
    })
  }

  for (const re of WHOLE_MATCH_SECRET_PATTERNS) {
    out = out.replace(re, '[REDACTED]')
  }

  out = out.replace(
    LABELED_GENERIC_SECRET_RE,
    (match, prefix: string, value: string) => {
      if (
        value === '[REDACTED]' ||
        value === '[REDACTED_PRIVATE_KEY]' ||
        value.includes('(') ||
        value.includes(')')
      ) {
        return match
      }
      return `${prefix}[REDACTED]`
    },
  )

  return truncated ? `${out} [TRUNCATED]` : out
}
