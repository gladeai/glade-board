import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { BoardMessage, BoardThread } from '../src/board.ts'
import {
  gladeDelegationProtocol,
  readCollaborationThread,
  selectCurrentRound,
  type GladeAssignmentV1,
} from '../src/collaboration.ts'
import {
  canIssueGrantForAttempt,
  canonicalizeJsonJcs,
  checkNonGrantableDesktopBundleId,
  checkNonGrantableTarget,
  clampDesktopWaitSliceMs,
  computeDesktopRequestDigest,
  DESKTOP_BOARD_SCHEMAS,
  DESKTOP_CONTROL_CHANNEL,
  DESKTOP_MAX_TOTAL_REQUESTS_PER_ATTEMPT,
  DESKTOP_MAX_WAIT_SLICE_MS,
  DESKTOP_MIN_WAIT_SLICE_MS,
  DESKTOP_REQUEST_TTL_MS,
  desktopAttemptKey,
  desktopDecisionIdempotencyKey,
  desktopGrantEndIdempotencyKey,
  desktopGrantStartIdempotencyKey,
  desktopRequestIdempotencyKey,
  evaluateBrowserHandoffPostcondition,
  evaluateDesktopRequestAdmission,
  extractCanonicalOriginFromUrl,
  formatDesktopDecisionBlock,
  formatDesktopGrantBlock,
  formatDesktopGrantEndBlock,
  formatDesktopRequestBlock,
  gladeDesktopDecisionSchema,
  gladeDesktopGrantEndSchema,
  gladeDesktopGrantSchema,
  gladeDesktopProtocol,
  gladeDesktopRequestSchema,
  isDecisionFresh,
  isMonotonicDeadlineExpired,
  isValidDecisionForRequestKind,
  parseCanonicalOrigin,
  validateBrowserPostconditionScope,
  validateDesktopGrantScope,
  verifyDesktopRequestDigest,
  type GladeDesktopDecisionV1,
  type GladeDesktopGrantEndV1,
  type GladeDesktopGrantV1,
  type GladeDesktopRequestV1,
} from '../src/desktop.ts'
import { reduceProtocolThread } from '../src/protocol.ts'

const ownerAuthor = { principal: 'person:owner', actor: 'person:owner' }
const workerAuthor = {
  principal: 'person:owner',
  actor: 'person:owner+work-astra',
  profile: 'work-astra',
}

const sampleRequest: GladeDesktopRequestV1 = {
  threadId: 'msg_1',
  assignmentId: 'assign-1',
  attemptId: 'att-1',
  leaseEpoch: 3,
  requestId: 'req-1',
  kind: 'handoff',
  surface: 'browser-origin',
  reason: 'Billing portal redirected to SSO login for passkey verification.',
  postcondition: {
    type: 'url_matches',
    pattern: 'https://billing.example.com/invoices*',
  },
  requestedAt: '2026-12-22T20:00:00.000Z',
  expiresAt: '2026-12-22T20:05:00.000Z',
}

const sampleExpandRequest: GladeDesktopRequestV1 = {
  threadId: 'msg_1',
  assignmentId: 'assign-1',
  attemptId: 'att-1',
  leaseEpoch: 3,
  requestId: 'req-2',
  kind: 'expand',
  surface: 'browser-origin',
  reason: 'Invoice PDF link redirected to downloads host.',
  addOrigins: ['https://downloads.example.com'],
  requestedAt: '2026-12-22T20:01:00.000Z',
  expiresAt: '2026-12-22T20:06:00.000Z',
}

const sampleGrant: GladeDesktopGrantV1 = {
  grantId: 'grant-1',
  threadId: 'msg_1',
  assignmentId: 'assign-1',
  attemptId: 'att-1',
  leaseEpoch: 3,
  scope: {
    surface: 'browser-origin',
    profileTier: 'dedicated',
    allowedOrigins: ['https://billing.example.com'],
    downloadPolicy: 'isolated-dir',
  },
  backend: {
    name: '@playwright/mcp',
    version: '0.0.88',
    verifiedFeatures: [
      'playwright-mcp-embed',
      'private-pipe-launch',
      'cdp-fetch-origin-fence',
      'tool-and-arg-allowlist',
      'blind-handoff',
    ],
  },
  authorization: { kind: 'standing_policy', policyId: 'acme-billing' },
  issuedAt: '2026-12-22T19:59:50.000Z',
  ttlMs: 900_000,
}

const zeroDigest = '0'.repeat(64)

const sampleGrantEnd: GladeDesktopGrantEndV1 = {
  grantId: 'grant-1',
  threadId: 'msg_1',
  assignmentId: 'assign-1',
  attemptId: 'att-1',
  leaseEpoch: 3,
  endReason: 'turn_ended',
  endedAt: '2026-12-22T20:04:00.000Z',
  actionCounts: { browser_navigate: 2, browser_snapshot: 4 },
  auditDigest: zeroDigest,
}

describe('protocol/desktop', () => {
  it('registers all four glade-desktop@1 schemas and idempotency keys', () => {
    assert.equal(DESKTOP_CONTROL_CHANNEL, 'desktop/control')
    assert.deepEqual(DESKTOP_BOARD_SCHEMAS.map((s) => s.schema).sort(), [
      'glade-desktop.decision@1',
      'glade-desktop.grant-end@1',
      'glade-desktop.grant@1',
      'glade-desktop.request@1',
    ])
    assert.equal(
      desktopRequestIdempotencyKey({
        threadId: 'msg_1',
        assignmentId: 'assign-1',
        attemptId: 'att-1',
        requestId: 'req-1',
      }),
      'msg_1:assign-1:att-1:desktop:req-1',
    )
    assert.equal(
      desktopDecisionIdempotencyKey({
        requestMessageId: 'msg_2',
        brokerNonce: 'nonce-abc',
      }),
      'msg_2:decision:nonce-abc',
    )
    assert.equal(desktopGrantStartIdempotencyKey('grant-1'), 'grant-1:start')
    assert.equal(desktopGrantEndIdempotencyKey('grant-1'), 'grant-1:end')
  })

  it('parses canonical HTTP(S) origins strictly and enforces the permanent denylist', () => {
    assert.equal(
      parseCanonicalOrigin('https://Billing.Example.com:443'),
      'https://billing.example.com',
    )
    assert.equal(
      parseCanonicalOrigin('http://127.0.0.1:8080'),
      'http://127.0.0.1:8080',
    )
    assert.equal(parseCanonicalOrigin('https://billing.example.com/'), null)
    assert.equal(
      parseCanonicalOrigin('https://billing.example.com/invoices'),
      null,
    )
    assert.equal(
      parseCanonicalOrigin('https://user:pass@billing.example.com'),
      null,
    )
    assert.equal(parseCanonicalOrigin('https://@billing.example.com'), null)
    assert.equal(
      parseCanonicalOrigin('https://billing.example.com\\evil'),
      null,
    )
    assert.equal(parseCanonicalOrigin('https://billing.example.com\n'), null)
    assert.equal(parseCanonicalOrigin('chrome://settings'), null)
    assert.equal(
      extractCanonicalOriginFromUrl('https://billing.example.com/a?b=1#c'),
      'https://billing.example.com',
    )
    assert.equal(
      extractCanonicalOriginFromUrl('https://@billing.example.com/a'),
      null,
    )
    assert.equal(
      extractCanonicalOriginFromUrl('https://billing.example.com/a\tb'),
      null,
    )

    for (const denied of [
      'https://workbench.localhost',
      'https://sub.workbench.localhost/handoff',
      'https://workbench.localhost./',
      'https://my.1password.com/signin',
      'https://vault.bitwarden.com/',
      'https://passwords.google.com/',
      'chrome://settings',
      'chrome-untrusted://media-app',
      'chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa/popup.html',
      'moz-extension://abc/index.html',
      'about:blank',
      'file:///etc/passwd',
      'devtools://devtools/bundled/inspector.html',
      'view-source:https://billing.example.com',
      'data:text/html,<script>alert(1)</script>',
      'javascript:void(0)',
      'https://user:pw@billing.example.com',
    ]) {
      const check = checkNonGrantableTarget(denied)
      assert.equal(check.denied, true, `Expected ${denied} to be denied`)
    }

    const extraDeny = checkNonGrantableTarget('http://127.0.0.1:4312/handoff', [
      'http://127.0.0.1:4312',
    ])
    assert.equal(extraDeny.denied, true)

    const ok = checkNonGrantableTarget('https://billing.example.com/invoices', [
      'http://127.0.0.1:4312',
    ])
    assert.deepEqual(ok, {
      denied: false,
      origin: 'https://billing.example.com',
    })

    assert.equal(
      checkNonGrantableDesktopBundleId('com.apple.SecurityAgent').denied,
      true,
    )
    assert.equal(
      checkNonGrantableDesktopBundleId('com.apple.coreautha').denied,
      true,
    )
    assert.equal(
      checkNonGrantableDesktopBundleId('com.1password.1password').denied,
      true,
    )
    assert.equal(
      checkNonGrantableDesktopBundleId('com.example.App', ['com.example.App'])
        .denied,
      true,
    )
    assert.equal(
      checkNonGrantableDesktopBundleId('com.example.App').denied,
      false,
    )
  })

  it('enforces the surface no-mix invariant on DesktopGrantScope', () => {
    const mixed = validateDesktopGrantScope({
      surface: 'browser-origin',
      profileTier: 'dedicated',
      allowedOrigins: ['https://billing.example.com'],
      allowedBundleIds: ['com.example.App'],
    })
    assert.equal(typeof mixed, 'string')
    assert.match(mixed as string, /Unexpected property "allowedBundleIds"/)

    const liveAttach = validateDesktopGrantScope({
      surface: 'browser-origin',
      profileTier: 'live_tab_attach',
      allowedOrigins: ['https://billing.example.com'],
    })
    assert.equal(typeof liveAttach, 'string')

    const denylistedScope = validateDesktopGrantScope({
      surface: 'browser-origin',
      profileTier: 'dedicated',
      allowedOrigins: ['https://workbench.localhost'],
    })
    assert.equal(typeof denylistedScope, 'string')

    const validDesktop = validateDesktopGrantScope({
      surface: 'desktop',
      mode: 'background-ax',
      allowedBundleIds: ['com.example.Calculator'],
      manifestDigest: zeroDigest,
    })
    assert.equal(typeof validDesktop, 'object')

    const mixedDesktop = validateDesktopGrantScope({
      surface: 'desktop',
      mode: 'background-ax',
      allowedBundleIds: ['com.example.Calculator'],
      manifestDigest: zeroDigest,
      allowedOrigins: ['https://billing.example.com'],
    })
    assert.equal(typeof mixedDesktop, 'string')
  })

  it('canonicalizes JSON per RFC 8785 (JCS) and computes stable SHA-256 request digests', async () => {
    // RFC 8785 §3.2.3 UTF-16 code-unit sort vector:
    // '\r' (0x000d) < '1' (0x0031) < '€' (0x20ac) < '😀' (0xd83d 0xde00) < 'דּ' (0xfb33)
    const jcs = canonicalizeJsonJcs({
      '\ufb33': 'hebrew',
      '\ud83d\ude00': 'emoji',
      '\u20ac': 'euro',
      '1': 'one',
      '\r': 'cr',
      omitted: undefined,
      negZero: -0,
    })
    assert.equal(
      jcs,
      '{"\\r":"cr","1":"one","negZero":0,"€":"euro","😀":"emoji","דּ":"hebrew"}',
    )

    assert.throws(() => canonicalizeJsonJcs({ bad: Number.NaN }), TypeError)
    assert.throws(
      () => canonicalizeJsonJcs({ bad: Number.POSITIVE_INFINITY }),
      TypeError,
    )

    // Key insertion order must not change the request digest.
    const reordered: GladeDesktopRequestV1 = {
      expiresAt: sampleRequest.expiresAt,
      requestedAt: sampleRequest.requestedAt,
      postcondition: {
        pattern: 'https://billing.example.com/invoices*',
        type: 'url_matches',
      },
      reason: sampleRequest.reason,
      surface: sampleRequest.surface,
      kind: sampleRequest.kind,
      requestId: sampleRequest.requestId,
      leaseEpoch: sampleRequest.leaseEpoch,
      attemptId: sampleRequest.attemptId,
      assignmentId: sampleRequest.assignmentId,
      threadId: sampleRequest.threadId,
    }
    const digestA = await computeDesktopRequestDigest(sampleRequest)
    const digestB = await computeDesktopRequestDigest(reordered)
    assert.match(digestA, /^[0-9a-f]{64}$/)
    assert.equal(digestA, digestB)
    assert.equal(await verifyDesktopRequestDigest(sampleRequest, digestA), true)
    assert.equal(
      await verifyDesktopRequestDigest(
        { ...sampleRequest, reason: 'Tampered reason' },
        digestA,
      ),
      false,
    )
    assert.equal(await verifyDesktopRequestDigest(sampleRequest, 'bad'), false)
  })

  it('validates all four desktop frames and rejects malformed cross-field payloads', async () => {
    const digest = await computeDesktopRequestDigest(sampleRequest)
    const validDecision: GladeDesktopDecisionV1 = {
      requestMessageId: 'msg_2',
      requestDigest: digest,
      threadId: 'msg_1',
      assignmentId: 'assign-1',
      attemptId: 'att-1',
      leaseEpoch: 3,
      decision: 'resumed',
      confirmationSurface: 'inspector-local',
      decidedAt: '2026-12-22T20:01:00.000Z',
    }

    assert.equal(
      'issues' in
        gladeDesktopRequestSchema['~standard'].validate(sampleRequest),
      false,
    )
    assert.equal(
      'issues' in
        gladeDesktopRequestSchema['~standard'].validate(sampleExpandRequest),
      false,
    )
    assert.equal(
      'issues' in
        gladeDesktopDecisionSchema['~standard'].validate(validDecision),
      false,
    )
    assert.equal(
      'issues' in gladeDesktopGrantSchema['~standard'].validate(sampleGrant),
      false,
    )
    assert.equal(
      'issues' in
        gladeDesktopGrantEndSchema['~standard'].validate(sampleGrantEnd),
      false,
    )

    // TTL > 5 minutes rejected
    const tooLong = gladeDesktopRequestSchema['~standard'].validate({
      ...sampleRequest,
      expiresAt: new Date(
        Date.parse(sampleRequest.requestedAt) + DESKTOP_REQUEST_TTL_MS + 1000,
      ).toISOString(),
    })
    assert.ok('issues' in tooLong)

    // foreground on browser-origin rejected
    const badForeground = gladeDesktopRequestSchema['~standard'].validate({
      ...sampleRequest,
      kind: 'foreground',
      postcondition: undefined,
    })
    assert.ok('issues' in badForeground)

    // expand missing addOrigins or with postcondition rejected
    assert.ok(
      'issues' in
        gladeDesktopRequestSchema['~standard'].validate({
          ...sampleExpandRequest,
          addOrigins: [],
        }),
    )
    assert.ok(
      'issues' in
        gladeDesktopRequestSchema['~standard'].validate({
          ...sampleExpandRequest,
          postcondition: sampleRequest.postcondition,
        }),
    )

    // Wire frames require already-canonical, duplicate-free origins so raw JCS matches digest.
    assert.ok(
      'issues' in
        gladeDesktopRequestSchema['~standard'].validate({
          ...sampleExpandRequest,
          addOrigins: ['https://DOWNLOADS.EXAMPLE.COM:443'],
        }),
    )
    assert.ok(
      'issues' in
        gladeDesktopRequestSchema['~standard'].validate({
          ...sampleExpandRequest,
          addOrigins: [
            'https://downloads.example.com',
            'https://downloads.example.com',
          ],
        }),
    )
    assert.ok(
      'issues' in
        gladeDesktopRequestSchema['~standard'].validate({
          ...sampleRequest,
          postcondition: {
            type: 'url_matches',
            pattern: 'https://BILLING.EXAMPLE.COM:443/invoices*',
          },
        }),
    )
    assert.ok(
      'issues' in
        gladeDesktopRequestSchema['~standard'].validate({
          ...sampleRequest,
          postcondition: {
            type: 'url_matches',
            pattern: 'https://billing.example.com\\invoices*',
          },
        }),
    )

    // handoff with ax_present on browser-origin rejected
    assert.ok(
      'issues' in
        gladeDesktopRequestSchema['~standard'].validate({
          ...sampleRequest,
          postcondition: {
            type: 'ax_present',
            bundleId: 'com.example.App',
            role: 'AXButton',
          },
        }),
    )

    // Decision kind matching helper
    assert.equal(isValidDecisionForRequestKind('handoff', 'resumed'), true)
    assert.equal(isValidDecisionForRequestKind('handoff', 'denied'), true)
    assert.equal(isValidDecisionForRequestKind('handoff', 'approved'), false)
    assert.equal(isValidDecisionForRequestKind('expand', 'approved'), true)
    assert.equal(isValidDecisionForRequestKind('expand', 'resumed'), false)

    // Frame formatters produce fenced glade-desktop.*@1 blocks
    assert.match(
      formatDesktopRequestBlock(sampleRequest),
      /^```json#glade-desktop\.request@1\n/,
    )
    assert.match(
      formatDesktopDecisionBlock(validDecision),
      /^```json#glade-desktop\.decision@1\n/,
    )
    assert.match(
      formatDesktopGrantBlock(sampleGrant),
      /^```json#glade-desktop\.grant@1\n/,
    )
    assert.match(
      formatDesktopGrantEndBlock(sampleGrantEnd),
      /^```json#glade-desktop\.grant-end@1\n/,
    )
  })

  it('evaluates handoff postconditions strictly within allowedOrigins', () => {
    const allowed = new Set(['https://billing.example.com'])

    assert.deepEqual(
      evaluateBrowserHandoffPostcondition(
        {
          type: 'url_matches',
          pattern: 'https://billing.example.com/invoices*',
        },
        'https://billing.example.com/invoices/2026-12?tab=paid',
        allowed,
      ),
      { ok: true },
    )

    // Wrong path fails
    assert.equal(
      evaluateBrowserHandoffPostcondition(
        {
          type: 'url_matches',
          pattern: 'https://billing.example.com/invoices*',
        },
        'https://billing.example.com/settings',
        allowed,
      ).ok,
      false,
    )

    // Out-of-scope postcondition probing rejected
    assert.equal(
      validateBrowserPostconditionScope(
        { type: 'url_matches', pattern: 'https://login.example.com/done*' },
        allowed,
      ).ok,
      false,
    )
    assert.equal(
      validateBrowserPostconditionScope(
        { type: 'origin_matches', origin: 'https://login.example.com' },
        allowed,
      ).ok,
      false,
    )

    // Wildcard in authority rejected
    assert.equal(
      validateBrowserPostconditionScope(
        { type: 'url_matches', pattern: 'https://*.example.com/invoices' },
        allowed,
      ).ok,
      false,
    )

    // Live page on out-of-scope or denylisted origin fails even if pattern matches
    assert.equal(
      evaluateBrowserHandoffPostcondition(
        { type: 'origin_matches', origin: 'https://billing.example.com' },
        'https://login.example.com/sso',
        allowed,
      ).ok,
      false,
    )
    assert.equal(
      evaluateBrowserHandoffPostcondition(
        { type: 'origin_matches', origin: 'https://billing.example.com' },
        'https://billing.example.com/invoices',
        allowed,
        ['https://billing.example.com'],
      ).ok,
      false,
    )
  })

  it('enforces per-attempt rate limits, revocation latching, and clock invariants', () => {
    assert.deepEqual(
      evaluateDesktopRequestAdmission({
        pendingRequestCount: 0,
        totalRequestCount: 0,
        revokedForAttempt: false,
      }),
      { allowed: true },
    )
    assert.equal(
      evaluateDesktopRequestAdmission({
        pendingRequestCount: 1,
        totalRequestCount: 1,
        revokedForAttempt: false,
      }).allowed,
      false,
    )
    assert.equal(
      evaluateDesktopRequestAdmission({
        pendingRequestCount: 0,
        totalRequestCount: DESKTOP_MAX_TOTAL_REQUESTS_PER_ATTEMPT,
        revokedForAttempt: false,
      }).allowed,
      false,
    )
    const latched = evaluateDesktopRequestAdmission({
      pendingRequestCount: 0,
      totalRequestCount: 1,
      revokedForAttempt: true,
    })
    assert.equal(latched.allowed, false)
    if (!latched.allowed) assert.equal(latched.code, 'attempt_revoked')

    assert.equal(isMonotonicDeadlineExpired(1000, 999), false)
    assert.equal(isMonotonicDeadlineExpired(1000, 1000), true)
    assert.equal(isMonotonicDeadlineExpired(Number.NaN, 0), true)

    assert.equal(
      isDecisionFresh('2026-12-22T20:00:00.000Z', '2026-12-22T20:02:00.000Z'),
      true,
    )
    assert.equal(
      isDecisionFresh('2026-12-22T20:00:00.000Z', '2026-12-22T20:02:01.000Z'),
      false,
    )
    assert.equal(
      isDecisionFresh('2026-12-22T20:00:00.000Z', '2026-12-22T19:59:50.000Z'),
      false,
    )

    assert.equal(clampDesktopWaitSliceMs(undefined), DESKTOP_MAX_WAIT_SLICE_MS)
    assert.equal(clampDesktopWaitSliceMs(10), DESKTOP_MIN_WAIT_SLICE_MS)
    assert.equal(clampDesktopWaitSliceMs(90_000), DESKTOP_MAX_WAIT_SLICE_MS)
    assert.equal(clampDesktopWaitSliceMs(5_000), 5_000)
  })

  it('reduces glade-desktop threads with first-decision-wins and stays invisible to gladeDelegationProtocol', async () => {
    const assignment: GladeAssignmentV1 = {
      assignmentId: 'assign-1',
      origin: { kind: 'agent', host: 'antigravity', sessionId: 'sess-1' },
      reviewer: 'coordinator',
      project: { name: 'acme/billing-ops' },
      target: { profile: 'work-astra', constraints: {} },
      guidance: { revision: '1', artifactDigest: 'local' },
      brief: { summary: 'Download invoice', promptHash: 'hash' },
      reviewPolicy: 'independent_review',
    }
    const digest = await computeDesktopRequestDigest(sampleRequest)
    const firstDecision: GladeDesktopDecisionV1 = {
      requestMessageId: 'msg_req_1',
      requestDigest: digest,
      threadId: 'msg_1',
      assignmentId: 'assign-1',
      attemptId: 'att-1',
      leaseEpoch: 3,
      decision: 'resumed',
      confirmationSurface: 'cli-local',
      decidedAt: '2026-12-22T20:01:00.000Z',
    }
    const duplicateDecision: GladeDesktopDecisionV1 = {
      ...firstDecision,
      decision: 'denied',
      decidedAt: '2026-12-22T20:01:05.000Z',
    }
    const revokedEnd: GladeDesktopGrantEndV1 = {
      ...sampleGrantEnd,
      endReason: 'human_revoked',
    }

    const msg = (
      id: string,
      by: BoardMessage['by'],
      schema: string,
      data: unknown,
    ): BoardMessage => ({
      id,
      channel: 'delegation/acme-billing-ops',
      re: id === 'msg_1' ? null : 'msg_1',
      text: '',
      by,
      labels: {},
      createdAt: '2026-12-22T20:00:00.000Z',
      noSync: true,
      blocks: [{ schema, version: 1, data }],
    })

    const thread: BoardThread = {
      root: msg('msg_1', ownerAuthor, 'glade.assignment', assignment),
      replies: [
        msg('msg_req_1', workerAuthor, 'glade-desktop.request', sampleRequest),
      ],
      task: { id: 'msg_1', state: 'claimed', assignee: workerAuthor.actor },
    }

    // Older gladeDelegationProtocol readers ignore glade-desktop.* with zero diagnostics.
    const delegationReduced = reduceProtocolThread(
      gladeDelegationProtocol,
      thread,
    )
    assert.deepEqual(delegationReduced.diagnostics, [])
    const collab = readCollaborationThread(thread)
    const currentRound = selectCurrentRound(collab)
    assert.equal(currentRound.malformed, false)
    assert.equal(currentRound.assignment?.data.assignmentId, 'assign-1')

    // Desktop reducer tracks requests, first-decision-wins, active grant, and human_revoked latching.
    const controlThread: BoardThread = {
      root: msg('msg_grant_1', ownerAuthor, 'glade-desktop.grant', sampleGrant),
      replies: [
        msg('msg_req_1', workerAuthor, 'glade-desktop.request', sampleRequest),
        msg('msg_dec_1', ownerAuthor, 'glade-desktop.decision', firstDecision),
        msg(
          'msg_dec_2',
          ownerAuthor,
          'glade-desktop.decision',
          duplicateDecision,
        ),
      ],
    }
    const reducedOpen = reduceProtocolThread(
      gladeDesktopProtocol,
      controlThread,
      {
        roleBindings: {
          owner: (by) => by.profile === undefined,
          worker: (by) => by.profile !== undefined,
        },
      },
    )
    assert.deepEqual(reducedOpen.diagnostics, [])
    assert.equal(
      reducedOpen.state.settledDecisionsByRequestMessageId.msg_req_1?.data
        .decision,
      'resumed',
    )
    assert.equal(
      reducedOpen.state.activeGrantIdByAttempt[
        desktopAttemptKey('assign-1', 'att-1')
      ],
      'grant-1',
    )
    assert.equal(
      canIssueGrantForAttempt(reducedOpen.state, 'assign-1', 'att-1').allowed,
      false,
    )

    // After human_revoked grant-end, active grant clears and revocation latches.
    const reducedRevoked = reduceProtocolThread(gladeDesktopProtocol, {
      ...controlThread,
      replies: [
        ...controlThread.replies,
        msg('msg_end_1', ownerAuthor, 'glade-desktop.grant-end', revokedEnd),
      ],
    })
    assert.equal(
      reducedRevoked.state.activeGrantIdByAttempt[
        desktopAttemptKey('assign-1', 'att-1')
      ],
      undefined,
    )
    const afterRevoke = canIssueGrantForAttempt(
      reducedRevoked.state,
      'assign-1',
      'att-1',
    )
    assert.equal(afterRevoke.allowed, false)
    if (!afterRevoke.allowed) assert.equal(afterRevoke.code, 'attempt_revoked')
  })
})
