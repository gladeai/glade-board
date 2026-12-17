import { GeistdocsDocsLayout } from '@vercel/geistdocs/layout'
import { config } from '@/geistdocs'
import { source } from '@/lib/source'

export default async function Layout({ children, params }: LayoutProps<'/[lang]/docs'>) {
  const { lang } = await params
  return (
    <GeistdocsDocsLayout config={config} tree={source.pageTree[lang]} containerProps={{ className: 'mx-auto max-w-[1448px]' }}>
      {children}
    </GeistdocsDocsLayout>
  )
}
