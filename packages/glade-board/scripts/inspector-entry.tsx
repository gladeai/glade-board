import { board } from '@vercel/board'
import { createRoot } from 'react-dom/client'
import { App } from '../node_modules/@vercel/board/inspector/App.tsx'
import { delegationProjector } from '../src/projector.ts'

declare const INSPECTOR_STYLE: string

const style = document.createElement('style')
style.textContent = INSPECTOR_STYLE
document.head.append(style)

const meta = (name: string) =>
  document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)?.content ?? ''

const base = meta('inspect-base')
const team = board({
  team: 'local',
  api: `${location.origin}${base}/board`,
  fetch: (input, init) => {
    const headers = new Headers(init?.headers)
    headers.set('x-inspect-token', meta('inspect-token'))
    return fetch(input, { ...init, headers })
  },
})

const PROJECTORS = [delegationProjector] as const

createRoot(document.getElementById('root')!).render(
  <App
    team={team}
    base={base}
    shared={meta('inspect-named') === '1'}
    projectors={PROJECTORS}
  />,
)
