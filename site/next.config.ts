import { createGeistdocs } from '@vercel/geistdocs/next'

const withGeistdocs = createGeistdocs()

export default withGeistdocs({
  // Keep locale rewrites internal when Next is bound to a numeric loopback address.
  skipProxyUrlNormalize: true,
  turbopack: { root: process.cwd() },
  outputFileTracingRoot: process.cwd(),
})
