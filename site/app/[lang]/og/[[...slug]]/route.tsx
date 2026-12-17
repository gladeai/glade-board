import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ImageResponse } from 'next/og'
import { description } from '@/geistdocs'
import { getPageImage, source } from '@/lib/source'

export function generateStaticParams({ params }: { params: { lang: string } }) {
  return [{ slug: [] }, ...source.getPages(params.lang).map(page => ({ slug: getPageImage(page).segments }))]
}

export async function GET(_request: Request, { params }: RouteContext<'/[lang]/og/[[...slug]]'>) {
  const { slug, lang } = await params
  const page = slug && source.getPage(slug.slice(0, -1), lang)
  if (slug && (!page || slug.at(-1) !== 'image.png')) return new Response(null, { status: 404 })

  const font = await readFile(join(process.cwd(), 'node_modules/geist/dist/fonts/geist-sans/Geist-Medium.ttf'))
  return new ImageResponse(
    <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', background: '#101112', color: '#fafafa', padding: 80, width: '100%', height: '100%', fontFamily: 'Geist' }}>
      <div style={{ fontSize: 36, color: '#65dfb7' }}>glade-board</div>
      <div style={{ margin: '42px 0 24px', fontSize: 76, letterSpacing: '-3px', lineHeight: 1.05 }}>
        {page?.data.title ?? 'Coordinate Coding Agents'}
      </div>
      <div style={{ fontSize: 32, color: '#bcc3c1' }}>{page?.data.description ?? description}</div>
    </div>,
    { width: 1200, height: 630, fonts: [{ name: 'Geist', data: font }] },
  )
}
