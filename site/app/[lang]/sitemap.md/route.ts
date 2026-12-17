import { createSitemapMarkdownRoute } from '@vercel/geistdocs/routes/sitemap'
import { config } from '@/geistdocs'
import { guides } from '@/lib/source'

export const { GET, generateStaticParams } = createSitemapMarkdownRoute({ config, sources: [{ source: guides }] })
