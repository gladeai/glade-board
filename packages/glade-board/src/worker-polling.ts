import timers from 'node:timers/promises'

function retryDelay(err: unknown): number | undefined {
  const { status, code, message, retryAfter } = (err ?? {}) as {
    status?: number
    code?: string
    message?: string
    retryAfter?: number
  }
  if (
    status !== 429 &&
    !/^rate[_-]?limit(?:ed)?$/i.test(code ?? '') &&
    !/\b429\b|\brate[-_ ]limit(?:ed)?\b|too many requests/i.test(
      message ?? String(err),
    )
  ) {
    return undefined
  }
  // BoardError.retryAfter is in seconds, including the SDK's post-retry hint.
  return retryAfter && Number.isFinite(retryAfter) ? retryAfter * 1000 : 0
}

// One ready queue per supervisor. Only discovery and new claims wait here:
// lease renewals, cancellation and settlement must keep their own deadlines.
export function createWorkerPoller<T>(list: () => Promise<T>) {
  let cooldownUntil = 0
  let backoff = 1_000
  let nextClaim = 0
  let nextPoll = 0
  let pending: Promise<T> | undefined
  let snapshot: { page: T; until: number } | undefined
  let invalidated = false

  function invalidate() {
    snapshot = undefined
    invalidated = true
  }

  function observe(err: unknown) {
    const hint = retryDelay(err)
    if (hint === undefined) return
    const now = performance.now()
    // Count a burst (including multiple waiters on a failed read) just once.
    if (now >= cooldownUntil) {
      backoff =
        now - cooldownUntil > 60_000 ? 2_000 : Math.min(30_000, backoff * 2)
      cooldownUntil = now + backoff
    }
    cooldownUntil = Math.max(cooldownUntil, now + hint)
    invalidate()
    return Math.ceil(cooldownUntil - now)
  }

  async function ready(signal: AbortSignal): Promise<T> {
    for (;;) {
      signal.throwIfAborted()
      const now = performance.now()
      if (snapshot && now < snapshot.until) return snapshot.page
      if (pending) {
        if (!invalidated) return pending
        // A wake arrived during this read. Join the next one, not the stale page.
        await pending
        continue
      }
      const delay = Math.max(cooldownUntil, nextPoll) - now
      if (delay > 0) {
        await timers.setTimeout(delay, undefined, { signal })
        continue
      }
      invalidated = false
      nextPoll = now + 200 + Math.random() * 100
      pending = list()
        .then((page) => {
          if (!invalidated) {
            snapshot = { page, until: performance.now() + 500 }
          }
          return page
        })
        .finally(() => {
          pending = undefined
        })
      return pending
    }
  }

  async function beforeClaim(signal: AbortSignal) {
    for (;;) {
      signal.throwIfAborted()
      const now = performance.now()
      const delay = Math.max(cooldownUntil, nextClaim) - now
      if (delay <= 0) {
        nextClaim = now + 60 + Math.random() * 40
        return
      }
      await timers.setTimeout(delay, undefined, { signal })
    }
  }

  return { ready, beforeClaim, observe, invalidate }
}
