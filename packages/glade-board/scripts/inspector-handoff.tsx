import { useCallback, useEffect, useState } from 'react'
import type {
  DesktopDecisionOutcome,
  DesktopHandoffInboxSnapshot,
  DesktopLocalDecisionResult,
  DesktopPendingRequestSnapshot,
} from '@gladeai/glade-board-protocol/desktop'

interface InspectorInboxResponse extends DesktopHandoffInboxSnapshot {
  readonly available: boolean
}

export interface DesktopHandoffBarProps {
  readonly token: string
  readonly base: string
  readonly isLoopbackLocal: boolean
}

const BASE_BUTTON_STYLE = {
  padding: '4px 12px',
  borderRadius: '6px',
  border: '1px solid rgba(127, 127, 127, 0.45)',
  fontSize: '12px',
  fontWeight: 500,
  lineHeight: 1.4,
  cursor: 'pointer',
} as const

const PRIMARY_BUTTON_STYLE = {
  ...BASE_BUTTON_STYLE,
  background: '#111827',
  color: '#ffffff',
  borderColor: '#111827',
} as const

const SECONDARY_BUTTON_STYLE = {
  ...BASE_BUTTON_STYLE,
  background: 'rgba(127, 127, 127, 0.08)',
  color: 'inherit',
} as const

const DANGER_BUTTON_STYLE = {
  ...BASE_BUTTON_STYLE,
  background: 'rgba(185, 28, 28, 0.08)',
  color: '#b91c1c',
  borderColor: 'rgba(185, 28, 28, 0.45)',
} as const

function formatDuration(ms: number): string {
  const secs = Math.max(0, Math.ceil(ms / 1_000))
  if (secs < 60) return `${String(secs)}s`
  const mins = Math.floor(secs / 60)
  const rem = secs % 60
  return rem === 0 ? `${String(mins)}m` : `${String(mins)}m ${String(rem)}s`
}

function formatPostcondition(
  postcondition: DesktopPendingRequestSnapshot['postcondition'],
): string {
  if (!postcondition) return 'none'
  switch (postcondition.type) {
    case 'url_matches':
      return `url_matches ${postcondition.pattern}`
    case 'origin_matches':
      return `origin_matches ${postcondition.origin}`
    case 'ax_present':
      return `ax_present ${postcondition.bundleId} (${postcondition.role})`
  }
}

export function DesktopHandoffBar({
  token,
  base,
  isLoopbackLocal,
}: DesktopHandoffBarProps) {
  const [inbox, setInbox] = useState<InspectorInboxResponse | null>(null)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [feedbackByKey, setFeedbackByKey] = useState<
    Readonly<
      Record<string, { readonly kind: 'info' | 'error'; readonly text: string }>
    >
  >({})

  const fetchInbox = useCallback(async () => {
    if (!isLoopbackLocal) return
    try {
      const res = await fetch(`${location.origin}${base}/desktop/inbox`, {
        headers: { 'x-inspect-token': token },
        cache: 'no-store',
      })
      if (!res.ok) return
      const data = (await res.json()) as InspectorInboxResponse
      setInbox(data)
    } catch {
      // Quietly ignore transient disconnects when polling loopback inbox.
    }
  }, [base, isLoopbackLocal, token])

  useEffect(() => {
    if (!isLoopbackLocal) return
    void fetchInbox()
    const id = window.setInterval(() => {
      if (!document.hidden) void fetchInbox()
    }, 2_500)
    return () => window.clearInterval(id)
  }, [fetchInbox, isLoopbackLocal])

  const submitDecision = useCallback(
    async (
      req: DesktopPendingRequestSnapshot,
      decision: DesktopDecisionOutcome,
      remember?: { readonly scope: 'project'; readonly profile?: string },
    ) => {
      setBusyKey(req.requestMessageId)
      try {
        const res = await fetch(`${location.origin}${base}/desktop/decisions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-inspect-token': token,
          },
          body: JSON.stringify({
            requestMessageId: req.requestMessageId,
            requestDigest: req.requestDigest,
            brokerNonce: req.brokerNonce,
            decision,
            ...(remember ? { remember } : {}),
          }),
        })
        const payload = (await res.json()) as
          | DesktopLocalDecisionResult
          | { readonly error?: { readonly message?: string } }
        if (!res.ok) {
          const msg =
            'error' in payload && payload.error?.message
              ? payload.error.message
              : `Decision failed (${String(res.status)})`
          setFeedbackByKey((prev) => ({
            ...prev,
            [req.requestMessageId]: { kind: 'error', text: msg },
          }))
          return
        }
        const result = payload as DesktopLocalDecisionResult
        if (result.status === 'unsatisfied') {
          setFeedbackByKey((prev) => ({
            ...prev,
            [req.requestMessageId]: {
              kind: 'error',
              text: `Postcondition unsatisfied: ${result.reason}${result.currentOrigin ? ` (current origin: ${result.currentOrigin})` : ''}. Finish in Chrome and click Resume again.`,
            },
          }))
        } else if (result.status === 'provisioning') {
          setFeedbackByKey((prev) => ({
            ...prev,
            [req.requestMessageId]: {
              kind: 'info',
              text:
                result.decision === 'resumed'
                  ? 'Confirmed — rotating to a clean landing page in Chrome…'
                  : `Confirmed${result.remembered ? ` and saved to targets.toml for ${result.remembered.project}` : ''} — launching dedicated Chrome…`,
            },
          }))
        } else {
          setFeedbackByKey((prev) => {
            const next = { ...prev }
            delete next[req.requestMessageId]
            return next
          })
        }
        await fetchInbox()
      } catch (err) {
        setFeedbackByKey((prev) => ({
          ...prev,
          [req.requestMessageId]: {
            kind: 'error',
            text: err instanceof Error ? err.message : String(err),
          },
        }))
      } finally {
        setBusyKey(null)
      }
    },
    [base, fetchInbox, token],
  )

  const focusGrant = useCallback(
    async (grantId: string) => {
      try {
        await fetch(
          `${location.origin}${base}/desktop/grants/${encodeURIComponent(grantId)}/focus`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-inspect-token': token,
            },
            body: '{}',
          },
        )
      } catch {
        // Best-effort foreground focus.
      }
    },
    [base, token],
  )

  const revokeGrant = useCallback(
    async (grantId: string) => {
      setBusyKey(grantId)
      try {
        const res = await fetch(
          `${location.origin}${base}/desktop/grants/${encodeURIComponent(grantId)}/revoke`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-inspect-token': token,
            },
            body: '{}',
          },
        )
        if (!res.ok) {
          const payload = (await res.json().catch(() => ({}))) as {
            readonly error?: { readonly message?: string }
          }
          setFeedbackByKey((prev) => ({
            ...prev,
            [grantId]: {
              kind: 'error',
              text:
                payload.error?.message ??
                `Revoke failed (${String(res.status)})`,
            },
          }))
        }
        await fetchInbox()
      } finally {
        setBusyKey(null)
      }
    },
    [base, fetchInbox, token],
  )

  if (!isLoopbackLocal) {
    return null
  }
  if (!inbox || !inbox.available) {
    return null
  }
  if (inbox.requests.length === 0 && inbox.grants.length === 0) {
    return null
  }

  return (
    <section
      aria-label="Desktop Handoff Inbox"
      style={{
        borderBottom: '1px solid rgba(127, 127, 127, 0.35)',
        padding: '12px 16px',
        fontFamily: 'system-ui, -apple-system, sans-serif',
        fontSize: '13px',
        background: 'Canvas',
        color: 'CanvasText',
      }}
    >
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
          marginBottom: '10px',
        }}
      >
        <strong>Desktop Handoff Inbox</strong>
        <span style={{ opacity: 0.78, fontSize: '12px' }}>
          {inbox.narrowingNotice}
        </span>
      </div>

      {inbox.requests.map((req) => {
        const feedback = feedbackByKey[req.requestMessageId]
        const provisioning = req.provisioning !== undefined
        const busy = busyKey === req.requestMessageId || provisioning
        const matchingGrant = inbox.grants.find(
          (g) =>
            g.assignmentId === req.assignmentId &&
            g.attemptId === req.attemptId,
        )
        return (
          <article
            key={req.requestMessageId}
            style={{
              border: '1px solid rgba(127, 127, 127, 0.4)',
              borderRadius: '8px',
              padding: '10px 12px',
              marginBottom: '10px',
            }}
          >
            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                justifyContent: 'space-between',
                gap: '8px',
                marginBottom: '6px',
              }}
            >
              <div>
                <strong>{req.kind.toUpperCase()}</strong> ·{' '}
                <code>{req.requestId}</code> · project{' '}
                <strong>{req.project}</strong> · persona{' '}
                <code>{req.persona}</code>
              </div>
              <span style={{ opacity: 0.75 }}>
                TTL: {formatDuration(req.remainingMs)}
              </span>
            </div>

            <div style={{ lineHeight: 1.5, marginBottom: '8px' }}>
              <div>
                <strong>Broker facts:</strong> colleague{' '}
                <code>{req.colleague}</code> · attempt{' '}
                <code>{req.attemptId}</code> · leaseEpoch{' '}
                <code>{req.leaseEpoch}</code>
              </div>
              <div>
                <strong>Originating page:</strong>{' '}
                <code>{req.originatingPageUrl ?? '(none)'}</code>
              </div>
              {req.blockedNavigation && (
                <div>
                  <strong>Redirect provenance:</strong>{' '}
                  {req.blockedNavigation.kind === 'server-3xx-from-allowed' ? (
                    <span>
                      verified server{' '}
                      {req.blockedNavigation.statusCode ?? '3xx'} redirect{' '}
                      <code>
                        {req.blockedNavigation.sourceUrl ?? '(allowed)'}
                      </code>{' '}
                      → <code>{req.blockedNavigation.targetUrl}</code>
                    </span>
                  ) : (
                    <span>
                      agent-direct navigation (blocked){' '}
                      <code>{req.blockedNavigation.targetUrl}</code>
                    </span>
                  )}
                </div>
              )}
              {req.addOrigins && req.addOrigins.length > 0 && (
                <div>
                  <strong>Requested origins:</strong>{' '}
                  <code>{req.addOrigins.join(', ')}</code>
                </div>
              )}
              {req.postcondition && (
                <div>
                  <strong>Postcondition:</strong>{' '}
                  <code>{formatPostcondition(req.postcondition)}</code>
                </div>
              )}
            </div>

            <div
              style={{
                border: '1px dashed rgba(127, 127, 127, 0.55)',
                borderRadius: '6px',
                padding: '6px 8px',
                marginBottom: '8px',
              }}
            >
              <div
                style={{
                  fontSize: '11px',
                  textTransform: 'uppercase',
                  letterSpacing: '0.04em',
                  opacity: 0.75,
                  marginBottom: '2px',
                }}
              >
                Untrusted agent text
              </div>
              <div>{req.untrustedAgentReason}</div>
            </div>

            {feedback && (
              <div
                role="alert"
                style={{
                  color: feedback.kind === 'error' ? '#b91c1c' : 'inherit',
                  marginBottom: '8px',
                  fontSize: '12px',
                }}
              >
                {feedback.text}
              </div>
            )}

            <div style={{ display: 'flex', gap: '8px' }}>
              {req.kind === 'handoff' ? (
                <>
                  {matchingGrant && (
                    <button
                      type="button"
                      disabled={busy}
                      style={{
                        ...SECONDARY_BUTTON_STYLE,
                        opacity: busy ? 0.6 : 1,
                      }}
                      onClick={() => void focusGrant(matchingGrant.grantId)}
                    >
                      Focus Chrome
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busy}
                    style={{
                      ...PRIMARY_BUTTON_STYLE,
                      opacity: busy ? 0.6 : 1,
                    }}
                    onClick={() => void submitDecision(req, 'resumed')}
                  >
                    {busy ? 'Working…' : 'Resume'}
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={busy}
                    style={{
                      ...PRIMARY_BUTTON_STYLE,
                      opacity: busy ? 0.6 : 1,
                    }}
                    onClick={() => void submitDecision(req, 'approved')}
                  >
                    {provisioning
                      ? 'Launching Chrome…'
                      : busy
                        ? 'Working…'
                        : 'Allow once'}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    style={{
                      ...SECONDARY_BUTTON_STYLE,
                      opacity: busy ? 0.6 : 1,
                    }}
                    onClick={() =>
                      void submitDecision(req, 'approved', { scope: 'project' })
                    }
                  >
                    Always allow for project
                  </button>
                </>
              )}
              <button
                type="button"
                disabled={busy}
                style={{
                  ...SECONDARY_BUTTON_STYLE,
                  opacity: busy ? 0.6 : 1,
                }}
                onClick={() => void submitDecision(req, 'denied')}
              >
                Deny
              </button>
            </div>
          </article>
        )
      })}

      {inbox.grants.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
          {inbox.grants.map((grant) => {
            const busy = busyKey === grant.grantId
            const feedback = feedbackByKey[grant.grantId]
            return (
              <div
                key={grant.grantId}
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '8px',
                  padding: '6px 8px',
                  border: '1px solid rgba(127, 127, 127, 0.28)',
                  borderRadius: '6px',
                }}
              >
                <div>
                  <strong>Active grant</strong> <code>{grant.grantId}</code> ·{' '}
                  {grant.project} · persona <code>{grant.persona}</code> ·{' '}
                  <span>{grant.state}</span> · epoch {grant.epoch} · origins{' '}
                  <code>{grant.allowedOrigins.join(', ')}</code> · TTL{' '}
                  {formatDuration(grant.remainingMs)}
                  {feedback && (
                    <span style={{ color: '#b91c1c', marginLeft: '8px' }}>
                      {feedback.text}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  disabled={busy}
                  style={{
                    ...DANGER_BUTTON_STYLE,
                    opacity: busy ? 0.6 : 1,
                  }}
                  onClick={() => void revokeGrant(grant.grantId)}
                >
                  {busy ? 'Revoking…' : 'Revoke'}
                </button>
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}
