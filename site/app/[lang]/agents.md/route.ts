import { createAgentsRoute } from '@vercel/geistdocs/routes/agents'
import { config } from '@/geistdocs'

export const { GET, generateStaticParams } = createAgentsRoute({ config })
