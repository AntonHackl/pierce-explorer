import { lazy, StrictMode, Suspense } from 'react'
import { createRoot } from 'react-dom/client'
import './theme.css'
import './style.css'
import { ExplorerHeader, scenarios, usePageTitle } from './ExplorerHeader'
import type { RouteId, Scenario } from './ExplorerHeader'
import { ScaleExperiment } from './ScaleExperiment'

const IfcPilot = lazy(() => import('./IfcPilot').then(module => ({ default: module.IfcPilot })))
const DemoApp = lazy(() => import('./demo/DemoApp').then(module => ({ default: module.DemoApp })))

if (window.location.pathname === '/' || window.location.pathname === '/demo' || window.location.pathname === '/demo/') {
  window.history.replaceState(null, '', '/demo/ask')
}
const path = window.location.pathname

/** The header and an empty page while a page's code loads, so the frame never jumps. */
function Frame({ route }: { route: RouteId | null }) {
  usePageTitle(route)
  return <div className="pe-app"><ExplorerHeader current={route} /><main id="main" className="pe-boot" /></div>
}

function NotFound() {
  usePageTitle(null)
  return <div className="pe-app" data-scroll>
    <ExplorerHeader current={null} />
    <main id="main" className="pe-not-found">
      <h1 className="pe-title">This page doesn’t exist.</h1>
      <p className="pe-question">Pierce Explorer has three demo tasks and two experiments.</p>
      <p><a className="pe-btn" data-variant="primary" href="/demo/ask">Open the Fire check</a></p>
    </main>
  </div>
}

function Page() {
  if (path.startsWith('/demo/')) {
    const name = path.slice('/demo/'.length).split('/')[0] as Scenario
    const scenario = scenarios.some(([id]) => id === name) ? name : 'ask'
    return <Suspense fallback={<Frame route={scenario} />}><DemoApp /></Suspense>
  }
  if (path === '/experiments/ifc') return <Suspense fallback={<Frame route="ifc" />}><IfcPilot /></Suspense>
  if (path === '/experiments/scale') return <ScaleExperiment />
  return <NotFound />
}

createRoot(document.getElementById('root')!).render(<StrictMode><Page /></StrictMode>)
