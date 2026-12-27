import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  buildCodesignArgs,
  DEFAULT_LOCAL_DEV_CERT_NAME,
  MACOS_BUNDLE_IDENTIFIER,
  parseCodesignDetails,
  parseCodesignIdentities,
  selectSigningIdentity,
} from '../../../scripts/macos-codesign.ts'

describe('macos-codesign helpers', () => {
  it('parses valid codesigning identities and deduplicates SHA-1 hashes', () => {
    const sample = [
      '  1) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "glade-board Local Dev"',
      '  2) bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb "Developer ID Application: Example Corp (TEAM123456)"',
      '  3) aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa "glade-board Local Dev"',
      '     2 valid identities found',
    ].join('\n')

    const parsed = parseCodesignIdentities(sample)
    assert.deepEqual(parsed, [
      {
        sha1: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        label: 'glade-board Local Dev',
      },
      {
        sha1: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
        label: 'Developer ID Application: Example Corp (TEAM123456)',
      },
    ])
  })

  it('auto-selects local dev certificate when present and falls back to ad-hoc otherwise', () => {
    const devId = {
      sha1: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      label: DEFAULT_LOCAL_DEV_CERT_NAME,
    }
    const otherId = {
      sha1: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
      label: 'Developer ID Application: Unrelated Org (TEAM999999)',
    }

    // Never silently grabs an unrelated Developer ID cert when local-dev cert is absent.
    const fallback = selectSigningIdentity([otherId])
    assert.equal(fallback.mode, 'adhoc-fallback')
    assert.equal(fallback.identity, '-')
    assert.equal(fallback.timestamp, false)

    // Auto-selects the dedicated local-dev cert when installed.
    const autoLocal = selectSigningIdentity([otherId, devId])
    assert.equal(autoLocal.mode, 'certificate')
    assert.equal(autoLocal.identity, devId.sha1)
    assert.equal(autoLocal.label, DEFAULT_LOCAL_DEV_CERT_NAME)
    assert.equal(autoLocal.timestamp, false)

    // Explicit Developer ID selection enables Apple TSA timestamp by default.
    const explicitDevId = selectSigningIdentity([otherId, devId], {
      explicitIdentity: otherId.label,
    })
    assert.equal(explicitDevId.mode, 'certificate')
    assert.equal(explicitDevId.identity, otherId.sha1)
    assert.equal(explicitDevId.timestamp, true)

    // Explicit "-" forces ad-hoc even when local dev cert is installed.
    const explicitAdhoc = selectSigningIdentity([devId], {
      explicitIdentity: '-',
    })
    assert.equal(explicitAdhoc.mode, 'adhoc-explicit')
    assert.equal(explicitAdhoc.identity, '-')

    // Missing explicit identity fails clearly.
    assert.throws(
      () =>
        selectSigningIdentity([devId], {
          explicitIdentity: 'Developer ID Application: Missing',
        }),
      /not found among valid codesigning identities/,
    )
  })

  it('builds deterministic codesign argv for ad-hoc, local-dev cert, and Developer ID', () => {
    assert.deepEqual(
      buildCodesignArgs({
        binaryPath: '/tmp/glade-board',
        identity: '-',
      }),
      [
        '--force',
        '--sign',
        '-',
        '--identifier',
        MACOS_BUNDLE_IDENTIFIER,
        '/tmp/glade-board',
      ],
    )

    assert.deepEqual(
      buildCodesignArgs({
        binaryPath: '/tmp/glade-board',
        identity: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        timestamp: false,
      }),
      [
        '--force',
        '--sign',
        'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        '--identifier',
        MACOS_BUNDLE_IDENTIFIER,
        '--options',
        'runtime',
        '--timestamp=none',
        '/tmp/glade-board',
      ],
    )

    assert.deepEqual(
      buildCodesignArgs({
        binaryPath: '/tmp/glade-board',
        identity: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
        timestamp: true,
      }),
      [
        '--force',
        '--sign',
        'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
        '--identifier',
        MACOS_BUNDLE_IDENTIFIER,
        '--options',
        'runtime',
        '--timestamp',
        '/tmp/glade-board',
      ],
    )
  })

  it('parses codesign -dvvv output for both ad-hoc and certificate-signed binaries', () => {
    const adhocOut = [
      'Executable=/tmp/glade-board',
      'Identifier=glade_board-f2476b68b7f6fd0c',
      'CodeDirectory v=20400 size=150200 flags=0x20002(adhoc,linker-signed) hashes=4690+0 location=embedded',
      'CDHash=7f2191dd15d0c60883f27199a7afc68964fe3490',
      'Signature=adhoc',
      'TeamIdentifier=not set',
    ].join('\n')

    assert.deepEqual(parseCodesignDetails(adhocOut), {
      identifier: 'glade_board-f2476b68b7f6fd0c',
      authorities: [],
      cdhash: '7f2191dd15d0c60883f27199a7afc68964fe3490',
      teamIdentifier: null,
      isAdhoc: true,
      hardenedRuntime: false,
    })

    const signedOut = [
      'Executable=/tmp/glade-board',
      'Identifier=com.gladeai.glade-board',
      'CodeDirectory v=20500 size=100957 flags=0x10000(runtime) hashes=3149+2 location=embedded',
      'CDHash=8e6e09bbfef9788d621deda32948c34d5f773f79',
      'Authority=glade-board Local Dev',
      'TeamIdentifier=not set',
    ].join('\n')

    assert.deepEqual(parseCodesignDetails(signedOut), {
      identifier: 'com.gladeai.glade-board',
      authorities: ['glade-board Local Dev'],
      cdhash: '8e6e09bbfef9788d621deda32948c34d5f773f79',
      teamIdentifier: null,
      isAdhoc: false,
      hardenedRuntime: true,
    })
  })
})
