import { createSearchRoute } from '@vercel/geistdocs/routes/search'
import { config } from '@/geistdocs'
import { guides } from '@/lib/source'

export const GET = createSearchRoute({ config, sources: [guides] })
