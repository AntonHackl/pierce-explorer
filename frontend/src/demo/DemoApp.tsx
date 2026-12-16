import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { ExplorerHeader, scenarios } from '../ExplorerHeader'
import type { Scenario } from '../ExplorerHeader'
import { floorLabel, floorShort } from '../ifcModel'
import { megabytes } from '../IfcLoader'
import type { LoadStep } from '../IfcLoader'
import { useAsk } from './AskTab'
import { useWhatIf } from './WhatIfTab'
import { PaperScaleTab } from './PaperScaleTab'
import { useSourceChoice } from './LiveControls'
import type { Download } from './client'
import { describeError, getWithProgress } from './client'
import { DemoScene } from './DemoScene'
import { ExplainPanel } from './Explain'
import { RequestQueue, useQueueState } from './requestQueue'
import type { DemoData, DrawerKind, FloorCounts, TabOutput } from './tab'
import type { BuildingSummary, DemoManifest, ElementRef, FireManifest } from './api'
import { demoApi } from './api'
import { buildingSentence, creditLine } from './copy'
import { InfoTip } from './kit'
import { MemoryCard, MemoryDetails, useMemory } from './MemoryCard'
import './demo.css'

const scenarioIds = scenarios.map(([id]) => id) as Scenario[]
const buildingTabs: Scenario[] = ['ask', 'what-if']

function scenarioFromPath(): Scenario {
  const name = window.location.pathname.replace(/^\/demo\/?/, '').split('/')[0] as Scenario
  return scenarioIds.includes(name) ? name : 'ask'
}

function useScenario() {
  const [scenario, setScenario] = useState<Scenario>(scenarioFromPath)
  useEffect(() => {
    // An unknown /demo/... path shows the Ask tab under its real address.
    if (window.location.pathname !== '/demo/' + scenario) window.history.replaceState(null, '', '/demo/' + scenario)
    const pop = () => setScenario(scenarioFromPath())
    window.addEventListener('popstate', pop)
    return () => window.removeEventListener('popstate', pop)
    // Only on mount.
  }, [])
  // pushState keeps the page, so the building, the scene and the GPU-resident data never reload.
  const navigate = useCallback((next: Scenario) => {
    if (next === scenarioFromPath()) return
    window.history.pushState(null, '', '/demo/' + next)
    setScenario(next)
  }, [])
  return [scenario, navigate] as const
}

type Loaded = { manifest?: DemoManifest; fire?: FireManifest; building?: BuildingSummary }

function useDemoData() {
  const [loaded, setLoaded] = useState<Loaded>({})
  const [download, setDownload] = useState<Download>({ stage: 'connect', received: 0, total: 0 })
  const [error, setError] = useState('')
  useEffect(() => {
    const abort = new AbortController()
    const fail = (failure: Error) => { if (!abort.signal.aborted && failure.name !== 'AbortError') setError(describeError(failure)) }
    getWithProgress<DemoManifest>('/api/demo/manifest', abort.signal, setDownload)
      .then(manifest => setLoaded(previous => ({ ...previous, manifest }))).catch(fail)
    demoApi.fire(abort.signal)
      .then(fire => setLoaded(previous => ({ ...previous, fire }))).catch(fail)
    demoApi.building(abort.signal)
      .then(building => setLoaded(previous => ({ ...previous, building }))).catch(fail)
    return () => abort.abort()
  }, [])
  const queue = useMemo(() => new RequestQueue(), [])
  const { manifest, fire, building } = loaded
  const data: DemoData | null = manifest && fire && building ? { manifest, fire, building, queue } : null
  const { stage, received, total } = download
  const steps: LoadStep[] = [{
    label: 'Building data', state: manifest || stage === 'parse' || stage === 'done' ? 'done' : 'active',
    detail: stage === 'connect' ? 'Waiting for the server' : total && stage === 'download' ? megabytes(received) + ' / ' + megabytes(total) : megabytes(received),
    progress: stage === 'download' && total ? received / total : undefined,
  }, {
    label: 'Fire ratings and openings', state: fire && building ? 'done' : manifest ? 'active' : 'waiting',
    detail: fire ? fire.datasets.openings.elements.length.toLocaleString('en-US') + ' openings' : undefined,
  }]
  return { data, steps, error }
}

export function DemoApp() {
  const [scenario, navigate] = useScenario()
  const { data, steps, error } = useDemoData()
  return <main className="demo">
    <ExplorerHeader scenario={scenario} onScenario={navigate} />
    {error ? <div className="demo-empty" role="alert"><p>{error}</p></div>
      : !data ? <div className="demo-stage"><LoaderOnly steps={steps} /></div>
        : <DemoStage data={data} scenario={scenario} dataSteps={steps} />}
  </main>
}

function LoaderOnly({ steps }: { steps: LoadStep[] }) {
  // The scene shows the geometry steps once the manifest is in; until then, the same panel without them.
  return <div className="demo-scene"><div className="demo-canvas" />
    <section className="ifc-loader" role="status" aria-live="polite" aria-label="Loading the Sixty5 building">
      <header><span className="ifc-loader-spinner" aria-hidden="true" /><strong>Loading the Sixty5 building</strong></header>
      <ol>{[...steps, { label: 'Geometry', state: 'waiting' }].map(step => <li key={step.label} data-state={step.state}>
        <span className="ifc-loader-mark" aria-hidden="true" />
        <div><p><span>{step.label}</span>{'detail' in step && step.detail && <small>{step.detail}</small>}</p></div>
      </li>)}</ol>
    </section>
  </div>
}

function DemoStage({ data, scenario, dataSteps }: { data: DemoData; scenario: Scenario; dataSteps: LoadStep[] }) {
  const [drawer, setDrawer] = useState<DrawerKind | null>(null)
  const [floor, setFloor] = useState<number | null>(null)
  const [reset, setReset] = useState(0)
  const queueState = useQueueState(data.queue)
  const openDrawer = useCallback((kind: DrawerKind) => setDrawer(previous => previous === kind ? null : kind), [])

  // Every tab keeps its state while another is shown.
  const live = useSourceChoice(data)
  const memory = useMemory(data.manifest.id)
  const ask = useAsk(data, live, scenario === 'ask', floor, setFloor, openDrawer)
  const whatIf = useWhatIf(data, live, scenario === 'what-if', floor, openDrawer)
  const tab = scenario === 'ask' ? ask : scenario === 'what-if' ? whatIf : null

  const onBuilding = buildingTabs.includes(scenario)
  const [paperSeen, setPaperSeen] = useState(scenario === 'paper-scale')
  useEffect(() => { if (scenario === 'paper-scale') setPaperSeen(true) }, [scenario])

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (!tab || event.altKey || event.ctrlKey || event.metaKey) return
      if ((event.target as HTMLElement).closest('input, select, textarea')) return
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown' && drawer === 'results') { event.preventDefault(); tab.step(1) }
      else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp' && drawer === 'results') { event.preventDefault(); tab.step(-1) }
      else if (event.key === 'Escape') { if (drawer) setDrawer(null); else tab.onBackground() }
      else if (event.key === 'f' || event.key === 'F') setReset(value => value + 1)
    }
    window.addEventListener('keydown', keydown)
    return () => window.removeEventListener('keydown', keydown)
  }, [tab, drawer])

  // Each tab starts from the whole building, not from where another tab flew the camera; a tab that wants a
  // close-up sets its own focus.
  const previousScenario = useRef(scenario)
  useEffect(() => {
    if (previousScenario.current !== scenario && buildingTabs.includes(scenario) && !tab?.ownsEntryCamera) setReset(value => value + 1)
    previousScenario.current = scenario
    // Only on a tab switch.
  }, [scenario])

  const scene = tab?.scene ?? ask.scene
  const status = queueState.waitingForGpu ? 'Waiting for the GPU: another run holds it.'
    : queueState.running ? 'Pierce is answering…' : ''
  return <div className="demo-stage" data-scenario={scenario}>
    <div className="demo-scene-slot" hidden={!onBuilding}>
      <DemoScene bundleId={data.manifest.id} chunks={data.manifest.chunks} floors={data.manifest.floors} dataSteps={dataSteps}
        {...scene} floor={floor} reset={reset} onPick={tab?.onPick ?? (() => {})} onBackground={tab?.onBackground ?? (() => {})} />
    </div>
    {tab ? <>
      <div className="demo-hud-column">{tab.hud}<MemoryCard memory={memory} open={drawer === 'memory'} onOpen={() => openDrawer('memory')} /></div>
      {tab.answer && <div className="demo-answer-slot">{tab.answer}</div>}
      <FloorRail floors={data.manifest.floors} floor={floor} counts={tab.floorCounts ?? null} onFloor={setFloor} />
      <p className="demo-scene-credit">Sixty5, Eindhoven <InfoTip label="The building" side="below">
        <p>{buildingSentence}</p><p>{creditLine}</p></InfoTip></p>
      {drawer && <Drawer title={drawer === 'results' ? tab.resultsTitle || 'Results' : drawer === 'memory' ? 'GPU memory' : 'Explain'} onClose={() => setDrawer(null)}
        tabs={<div className="demo-segmented" role="group" aria-label="Drawer">
          <button type="button" aria-pressed={drawer === 'results'} onClick={() => setDrawer('results')}>{tab.resultsTitle || 'Results'}</button>
          <button type="button" aria-pressed={drawer === 'explain'} onClick={() => setDrawer('explain')}>Explain</button>
          <button type="button" aria-pressed={drawer === 'memory'} onClick={() => setDrawer('memory')}>GPU memory</button>
        </div>}>
        {drawer === 'results' ? tab.results : drawer === 'memory' ? <MemoryDetails memory={memory} /> : <ExplainPanel explanation={tab.explanation} />}
      </Drawer>}
      <div className="demo-corner">
        <button type="button" className="demo-ghost" onClick={() => setReset(value => value + 1)} title="Fit the building (F)">Fit view</button>
      </div>
    </> : null}
    {/* At scale stays mounted once shown, so its race and live result survive a tab switch. */}
    {paperSeen && <PaperScaleTab data={data} live={live} hidden={tab !== null} />}
    {status && <p className="demo-status" role="status">{status}</p>}
  </div>
}

function Drawer({ title, tabs, children, onClose }: { title: string; tabs: ReactNode; children: ReactNode; onClose: () => void }) {
  return <aside className="demo-drawer" aria-label={title}>
    <header>{tabs}<button type="button" className="demo-ghost demo-small" onClick={onClose} aria-label="Close">Close</button></header>
    <div className="demo-drawer-body">{children}</div>
  </aside>
}

/** Every floor with a bar of the tab's findings on it (as in the IFC pilot); a click shows only that floor. */
function FloorRail({ floors, floor, counts, onFloor }: {
  floors: DemoManifest['floors']; floor: number | null; counts: FloorCounts | null; onFloor: (floor: number | null) => void
}) {
  const max = Math.max(1, ...(counts?.counts ?? []))
  const number = (value: number) => value.toLocaleString('en-US')
  return <nav className="demo-floor" aria-label="Floors">
    <p className="demo-floor-title">Floors</p>
    <ol>
      {floors.map((item, index) => ({ item, index })).reverse().map(({ item, index }) => {
        const value = counts?.counts[index] ?? 0
        return <li key={index}>
          <button type="button" aria-pressed={floor === index} onClick={() => onFloor(floor === index ? null : index)}
            title={floorLabel(item) + (counts ? ` · ${number(value)} ${counts.what}. A finding’s floor: ${counts.by}.` : '')}>
            <span className="demo-floor-label">{floorShort(item, index)}</span>
            <span className="demo-floor-bar"><i style={{ width: value ? Math.max(6, 100 * value / max) + '%' : 0 }} /></span>
            <span className="demo-floor-count">{counts && value ? number(value) : ''}</span>
          </button>
        </li>
      })}
    </ol>
    <button type="button" className="demo-floor-all" aria-pressed={floor === null} onClick={() => onFloor(null)}>
      Whole building {counts && <span>{number(counts.total)}</span>}
    </button>
  </nav>
}
