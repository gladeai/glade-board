import { board } from '@vercel/board'
import { createRoot } from 'react-dom/client'
import { App } from '../node_modules/@vercel/board/inspector/App.tsx'
import { createInspectorProxyBackend } from '../src/inspector-proxy-backend.ts'
import { delegationProjector } from '../src/projector.ts'
import { DesktopHandoffBar } from './inspector-handoff.tsx'

declare const INSPECTOR_STYLE: string

const style = document.createElement('style')
style.textContent = INSPECTOR_STYLE
document.head.append(style)

const meta = (name: string) =>
  document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)?.content ?? ''

const base = meta('inspect-base')
const token = meta('inspect-token')
const isLoopbackLocal = meta('inspect-desktop-local') === '1'
const team = board({
  backend: createInspectorProxyBackend({
    baseUrl: `${location.origin}${base}/board`,
    token,
  }),
})

const PROJECTORS = [delegationProjector] as const

createRoot(document.getElementById('root')!).render(
  <>
    <DesktopHandoffBar
      token={token}
      base={base}
      isLoopbackLocal={isLoopbackLocal}
    />
    <App
      team={team}
      base={base}
      shared={meta('inspect-named') === '1'}
      projectors={PROJECTORS}
    />
  </>,
)
