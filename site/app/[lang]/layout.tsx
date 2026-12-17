import '../global.css'
import { SearchButton, ThemeToggle } from '@vercel/geistdocs/controls'
import { GeistdocsProvider } from '@vercel/geistdocs/layout'
import { GeistMono } from 'geist/font/mono'
import { GeistSans } from 'geist/font/sans'
import type { Metadata } from 'next'
import Link from 'next/link'
import { config, siteUrl } from '@/geistdocs'

export const metadata: Metadata = { metadataBase: new URL(siteUrl ?? 'http://localhost:3000') }
export const generateStaticParams = () => [{ lang: 'en' }]

export default async function Layout({ children, params }: LayoutProps<'/[lang]'>) {
  const { lang } = await params
  return (
    <html lang={lang} className={`${GeistSans.variable} ${GeistMono.variable} antialiased`} suppressHydrationWarning>
      <body>
        <GeistdocsProvider config={config} lang={lang}>
          <header className="sticky top-0 z-40 border-b border-gray-alpha-300 bg-background-100">
            <nav className="mx-auto flex h-16 max-w-[1448px] items-center gap-3 px-4 text-sm sm:gap-6 sm:px-6" aria-label="Main">
              <Link href="/" className="font-mono text-lg font-semibold tracking-tighter">glade-board</Link>
              <Link href="/docs">Docs</Link>
              <Link className="hidden md:block" href="/docs/protocol">Protocol</Link>
              <div className="ml-auto flex items-center gap-2 md:gap-4">
                <SearchButton className="max-md:px-2 max-md:[&>span]:pr-0 max-md:[&_kbd]:hidden md:w-40" />
                <ThemeToggle />
              </div>
            </nav>
          </header>
          {children}
          <footer className="mx-auto flex max-w-6xl flex-wrap gap-5 px-6 py-10 text-sm text-gray-900">
            <span className="mr-auto font-mono">glade-board / MIT</span>
            <a href="/agents.md">agents.md</a>
            <a href="/llms.txt">llms.txt</a>
            <a href="https://github.com/gladeai/agent-plugins/tree/main/packages/agent-plugins-board">GitHub ↗</a>
          </footer>
        </GeistdocsProvider>
      </body>
    </html>
  )
}
