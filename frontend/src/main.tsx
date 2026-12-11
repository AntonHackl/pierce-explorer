import { lazy, StrictMode, Suspense } from 'react'
import { createRoot } from 'react-dom/client'
import './style.css'
import { ScaleExperiment } from './ScaleExperiment'

const IfcPilot = lazy(() => import('./IfcPilot').then(module => ({ default: module.IfcPilot })))
const DemoApp = lazy(() => import('./demo/DemoApp').then(module => ({ default: module.DemoApp })))

if (window.location.pathname === '/') window.history.replaceState(null, '', '/demo/ask')
const path = window.location.pathname

function NotFound() {
  return <main className="not-found">
    <h2>This page doesn’t exist.</h2>
    <p><a href="/demo/ask">Open the demo</a></p>
  </main>
}

function Page() {
  if (path === '/demo' || path.startsWith('/demo/')) {
    return <Suspense fallback={<div className="demo-boot" />}><DemoApp /></Suspense>
  }
  if (path === '/experiments/ifc') return <Suspense fallback={<p>Loading IFC pilot…</p>}><IfcPilot /></Suspense>
  if (path === '/experiments/scale') return <ScaleExperiment />
  return <NotFound />
}

createRoot(document.getElementById('root')!).render(<StrictMode><Page /></StrictMode>)
