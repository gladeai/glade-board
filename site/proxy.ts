import { createProxy } from '@vercel/geistdocs/proxy'
import { config as site } from '@/geistdocs'

export default createProxy({ config: site })

export const config = {
  matcher: ['/((?!api(?:/|$)|_next/static|_next/image|favicon.ico|icon.svg|sitemap.xml|robots.txt).*)'],
}
