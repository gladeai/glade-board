import { createMdxComponents } from '@vercel/geistdocs/mdx'
import { MobileDocsBar } from '@vercel/geistdocs/mobile-docs-bar'
import { createDocsPage } from '@vercel/geistdocs/pages/docs'
import { config } from '@/geistdocs'
import { guides } from '@/lib/source'

const docs = createDocsPage({
  config,
  source: guides,
  mdx: ({ link }) => createMdxComponents({ a: link }),
  openGraph: { images: true },
  tableOfContentPopover: { enabled: false },
  renderTop: ({ data }) => <MobileDocsBar toc={data.toc} />,
})

export default docs.Page
export const generateStaticParams = docs.generateStaticParams
export const generateMetadata = docs.generateMetadata
