import { createDocsMarkdownRoute } from '@vercel/geistdocs/routes/llms'
import { guides } from '@/lib/source'

export const { GET, generateStaticParams } = createDocsMarkdownRoute({ sources: [guides] })
