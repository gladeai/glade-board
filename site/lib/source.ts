import { createSource } from '@vercel/geistdocs/source'
import { docs } from '@/.source/server'
import { config } from '@/geistdocs'

export const guides = createSource({ config, docs })
export const { source, getPageImage } = guides
