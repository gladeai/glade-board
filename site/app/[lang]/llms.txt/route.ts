import { createLlmsRoute } from '@vercel/geistdocs/routes/llms'
import { guides } from '@/lib/source'

export const { GET } = createLlmsRoute({ sources: [guides] })
