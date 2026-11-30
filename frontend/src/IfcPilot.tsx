import { ExplorerHeader } from './ExplorerHeader'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { IfcScene } from './IfcScene'
import type { Presentation } from './IfcScene'
import { RunLog, runLive, unloadLive } from './IfcLive'
import type { LiveMetrics, LiveRun } from './IfcLive'
import { directionColors } from './ifcCrossing'
import type { DirectionCounts } from './ifcCrossing'
import { CrossingList, Drawer, FloorRail, IconButton, InfoPanel, InspectCard, LayerDock, LensBar, Navigator, QueryBar, lensColors } from './IfcHud'
import type { Bundle, Crossing, DirectionFilter, Discipline, Element, Lens, OverviewItem, Pair, Point, RefineStep, Selection, Target } from './ifcModel'
import { makeCrossing, matchesDirection } from './ifcModel'
import './ifc.css'

type Candidate = { pair: Pair; confirmed: boolean }
type DrawerKind = 'log' | 'info' | 'list'

const layers = ['structure', 'ventilation', 'electrical'] as const
const emptySelection: Selection = { elements: [], rejected: false, fit: false }

async function get<T>(url: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal })
  const body = await response.json()
  if (!response.ok) throw new Error(typeof body.detail === 'string' ? body.detail : 'IFC pilot data is unavailable.')
  return body as T
}

function byPosition(a: Crossing, b: Crossing) {
  return (a.floor ?? -1) - (b.floor ?? -1) || a.center[0] - b.center[0] || a.center[1] - b.center[1] || a.center[2] - b.center[2]
}

function crossingsFrom(bundle: Bundle, target: Target, entries: Candidate[]) {
  const structure = bundle.elements.structure
  const crossed = bundle.elements[target]
  return entries.flatMap(({ pair, confirmed }) => structure[pair[0]] && crossed[pair[1]]
    ? [makeCrossing(pair, structure[pair[0]], crossed[pair[1]], bundle.floors, confirmed)] : []).sort(byPosition)
}

function overlapBox(a: Element, b: Element): [Point, Point] {
  return [
    [0, 1, 2].map(axis => Math.max(a.bounds[0][axis], b.bounds[0][axis])) as Point,
    [0, 1, 2].map(axis => Math.min(a.bounds[1][axis], b.bounds[1][axis])) as Point,
  ]
}

function directionItem(crossing: Crossing, counts: DirectionCounts | null | undefined, filter: DirectionFilter): OverviewItem {
  const base = { key: crossing.key, position: crossing.center }
  if (!counts) return { ...base, color: lensColors.pending, faded: counts === null }
  if (filter !== 'both') return { ...base, color: directionColors[filter] }
  if (counts.forward && counts.reverse) return { ...base, color: directionColors.forward, split: directionColors.reverse }
  if (counts.forward) return { ...base, color: directionColors.forward }
  if (counts.reverse) return { ...base, color: directionColors.reverse }
  return { ...base, color: lensColors.pending, faded: true }
}

export function IfcPilot() {
  const [bundle, setBundle] = useState<Bundle>()
  const [error, setError] = useState('')
  const [recorded, setRecorded] = useState<Pair[]>()
  const [candidates, setCandidates] = useState<Candidate[]>()
  const [candidateError, setCandidateError] = useState('')
  const [target, setTarget] = useState<Target>('ventilation')
  const [liveRuns, setLiveRuns] = useState<Partial<Record<Target, LiveRun>>>({})
  const [history, setHistory] = useState<LiveMetrics[]>([])
  const [busy, setBusy] = useState(false)
  const [liveError, setLiveError] = useState('')
  const [lens, setLens] = useState<Lens>('crossings')
  const [direction, setDirection] = useState<DirectionFilter>('both')
  const [refineStep, setRefineStep] = useState<RefineStep>('candidates')
  const [directionCounts, setDirectionCounts] = useState<Record<string, DirectionCounts | null>>({})
  const [directionUnavailable, setDirectionUnavailable] = useState(false)
  const [floorFilter, setFloorFilter] = useState<number | null>(null)
  const [contactFloors, setContactFloors] = useState<number[]>([])
  const [kind, setKind] = useState<string | null>(null)
  const [activeKey, setActiveKey] = useState('')
  const [selection, setSelection] = useState<Selection>(emptySelection)
  const [contacts, setContacts] = useState<number | null>(null)
  const [visible, setVisible] = useState<Record<Discipline, boolean>>({ structure: true, ventilation: true, electrical: false })
  const [opacity, setOpacity] = useState<Record<Discipline, number>>({ structure: 0.23, ventilation: 1, electrical: 1 })
  const [reset, setReset] = useState(0)
  const [restore, setRestore] = useState(0)
  const [zoomed, setZoomed] = useState(false)
  const [drawer, setDrawer] = useState<DrawerKind | null>(null)
  const [showStats, setShowStats] = useState(false)

  useEffect(() => {
    const abort = new AbortController()
    get<Bundle | null>('/api/ifc/building', abort.signal).then(result => {
      if (abort.signal.aborted) return
      if (result) setBundle(result)
      else setError('The whole-building bundle has not been prepared yet. Run python -m backend.prepare_ifc_building first.')
    }).catch(error => {
      if (!abort.signal.aborted) setError(error.message)
    })
    return () => abort.abort()
  }, [])
  useEffect(() => {
    if (!bundle) return
    const abort = new AbortController()
    get<{ pairs: Pair[] }>('/api/ifc/' + bundle.id + '/pairs?offset=0&limit=' + Math.max(1, bundle.pairCount), abort.signal)
      .then(result => { if (!abort.signal.aborted) setRecorded(result.pairs) })
      .catch(error => { if (!abort.signal.aborted) setLiveError(error.message) })
    return () => abort.abort()
  }, [bundle])
  const needCandidates = lens === 'refine' && !candidates
  useEffect(() => {
    if (!bundle || !needCandidates) return
    const abort = new AbortController()
    setCandidateError('')
    get<{ pairs: Candidate[] }>('/api/ifc/' + bundle.id + '/ventilation/candidates?offset=0&limit=10000', abort.signal)
      .then(result => { if (!abort.signal.aborted) setCandidates(result.pairs) })
      .catch(error => { if (!abort.signal.aborted) setCandidateError(error.message) })
    return () => abort.abort()
  }, [bundle, needCandidates])

  const live = liveRuns[target]
  const pairs = live?.pairs ?? (target === 'ventilation' ? recorded : undefined)
  const crossings = useMemo(() => bundle && pairs
    ? crossingsFrom(bundle, target, pairs.map(pair => ({ pair, confirmed: true }))) : [], [bundle, target, pairs])
  const candidateCrossings = useMemo(() => bundle && candidates
    ? crossingsFrom(bundle, 'ventilation', candidates) : [], [bundle, candidates])
  const lensSet = lens === 'refine' ? candidateCrossings : crossings
  const directional = useMemo(() => lens === 'directions'
    ? lensSet.filter(crossing => matchesDirection(directionCounts[crossing.key], direction)) : lensSet,
  [lens, lensSet, directionCounts, direction])
  const kinds = useMemo(() => {
    const counts = new Map<string, number>()
    for (const crossing of directional) {
      if (floorFilter === null || crossing.floor === floorFilter) counts.set(crossing.label, (counts.get(crossing.label) ?? 0) + 1)
    }
    return [...counts].sort((a, b) => b[1] - a[1])
  }, [directional, floorFilter])
  const kinded = useMemo(() => kind ? directional.filter(crossing => crossing.label === kind) : directional, [directional, kind])
  const floorCounts = useMemo(() => {
    const counts = (bundle?.floors ?? []).map(() => 0)
    for (const crossing of kinded) if (crossing.floor !== null) counts[crossing.floor]++
    return counts
  }, [bundle, kinded])
  const shown = useMemo(() => floorFilter === null ? kinded : kinded.filter(crossing => crossing.floor === floorFilter), [kinded, floorFilter])
  const activeIndex = shown.findIndex(crossing => crossing.key === activeKey)
  const active = activeKey ? lensSet.find(crossing => crossing.key === activeKey) : undefined
  const overview = useMemo((): OverviewItem[] => shown.map(crossing => {
    if (lens === 'directions') return directionItem(crossing, directionCounts[crossing.key], direction)
    if (lens === 'refine') {
      const box = overlapBox(crossing.a, crossing.b)
      if (refineStep === 'candidates') return { key: crossing.key, position: crossing.center, color: lensColors.candidate, box }
      return crossing.confirmed ? { key: crossing.key, position: crossing.center, color: lensColors.confirmed }
        : { key: crossing.key, position: crossing.center, color: lensColors.candidate, box, faded: true }
    }
    return { key: crossing.key, position: crossing.center, color: lensColors.crossing }
  }), [shown, lens, directionCounts, direction, refineStep])
  const presentation: Presentation = lens === 'refine' ? refineStep : lens === 'directions'
    ? direction === 'both' ? 'combined' : direction : 'plain'
  const directionPairs = useMemo((): [Element, Element][] => lens === 'directions' && target === 'ventilation'
    ? crossings.map(crossing => [crossing.a, crossing.b]) : [], [lens, target, crossings])
  const measured = useMemo(() => crossings.filter(crossing => directionCounts[crossing.key] !== undefined).length,
    [crossings, directionCounts])
  const chunks = bundle?.chunks ?? []
  const total = pairs?.length

  // Deselecting never moves the camera or changes the floor section.
  const clear = useCallback(() => {
    setActiveKey('')
    setSelection(emptySelection)
    setContactFloors([])
    setContacts(null)
    setZoomed(false)
  }, [])

  // Selecting shows the card in place; the camera only moves when `zoom` is set.
  const select = useCallback((crossing: Crossing, zoom = false) => {
    const discipline: Target = lens === 'refine' ? 'ventilation' : target
    setActiveKey(crossing.key)
    setVisible(previous => ({ ...previous, structure: true, [discipline]: true }))
    setContactFloors([])
    setZoomed(zoom)
    setSelection({
      elements: [['structure', crossing.a], [discipline, crossing.b]],
      rejected: !crossing.confirmed, fit: zoom, started: performance.now(),
    })
  }, [lens, target])

  const zoomIn = useCallback(() => {
    if (!activeKey) return
    setZoomed(true)
    setSelection(previous => ({ ...previous, fit: true, started: performance.now() }))
  }, [activeKey])

  const zoomOut = useCallback(() => {
    setZoomed(false)
    setSelection(previous => ({ ...previous, fit: false }))
    setRestore(previous => previous + 1)
  }, [])

  // While zoomed in, stepping follows the camera to the next crossing.
  const step = useCallback((delta: number) => {
    if (!shown.length) return
    const next = activeIndex < 0 ? delta > 0 ? 0 : shown.length - 1 : (activeIndex + delta + shown.length) % shown.length
    select(shown[next], zoomed)
  }, [shown, activeIndex, select, zoomed])

  const home = useCallback(() => {
    clear()
    setReset(previous => previous + 1)
  }, [clear])

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey) return
      const element = event.target as HTMLElement
      if (element.closest('input, select, textarea')) return
      if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
        event.preventDefault()
        step(event.key === 'ArrowRight' ? 1 : -1)
      } else if (event.key === 'Escape') {
        if (drawer) setDrawer(null)
        else clear()
      } else if (event.key === 'f' || event.key === 'F') home()

    }
    window.addEventListener('keydown', keydown)
    return () => window.removeEventListener('keydown', keydown)
  }, [step, clear, home, drawer])

  function chooseFloor(index: number | null) {
    setFloorFilter(index)
    const keep = active && (index === null || active.floor === index || contactFloors.includes(index))
    if (!keep) clear()
  }

  function changeLens(next: Lens) {
    if (next === lens) return
    clear()
    setKind(null)
    setLens(next)
  }

  function changeTarget(next: Target) {
    if (next === target) return
    clear()
    setKind(null)
    setTarget(next)
    if (next === 'electrical') setLens('crossings')
    setVisible(previous => ({ ...previous, [next]: true, [next === 'ventilation' ? 'electrical' : 'ventilation']: false }))
  }

  async function run() {
    if (!bundle) return
    setBusy(true)
    setLiveError('')
    try {
      const result = await runLive(bundle.id, target)
      const { pairs: _, ...metrics } = result
      setHistory(previous => [...previous, metrics])
      setLiveRuns(previous => ({ ...previous, [target]: result }))
      clear()
      setKind(null)
    } catch (error) {
      setLiveError((error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function unload() {
    setBusy(true)
    setLiveError('')
    try {
      await unloadLive()
      setLiveRuns({})
      setHistory([])
      clear()
      setKind(null)
    } catch (error) {
      setLiveError((error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const card = bundle && active ? <InspectCard
    crossing={active} lens={lens} refineStep={refineStep}
    counts={active ? directionCounts[active.key] : undefined} contacts={contacts} floors={bundle.floors}
    contactFloors={contactFloors} zoomed={zoomed} onZoom={zoomed ? zoomOut : zoomIn} onClose={clear} /> : null

  return <main className="ifc-pilot">
    <ExplorerHeader />
    {!bundle ? <div className="ifc-empty" role="status">{error || 'Loading the Sixty5 building…'}</div> : <div className="ifc-stage">
      <IfcScene bundleId={bundle.id} chunks={chunks} floors={bundle.floors} floor={floorFilter} opacity={opacity} visible={visible}
        selection={selection} presentation={presentation} directionPairs={directionPairs} overview={overview}
        activeKey={activeKey} reset={reset} restore={restore} card={card} showStats={showStats}
        onContactFloors={setContactFloors}
        onDirectionCounts={counts => setDirectionCounts(previous => ({ ...previous, ...counts }))}
        onDirectionAvailability={available => setDirectionUnavailable(!available)}
        onContacts={setContacts}
        onBackgroundClick={clear}
        onOverviewPick={key => { const crossing = shown.find(item => item.key === key); if (crossing) select(crossing) }} />
      <div className="ifc-hud-column">
        <QueryBar target={target} live={live} total={total} busy={busy} error={liveError}
          onTarget={changeTarget} onRun={() => void run()} onLog={() => setDrawer(drawer === 'log' ? null : 'log')} />
        <LensBar lens={lens} target={target} onLens={changeLens}
          direction={direction} onDirection={next => { clear(); setDirection(next) }}
          measured={measured} measureTotal={crossings.length} directionUnavailable={directionUnavailable}
          refineStep={refineStep} onRefineStep={next => { if (next !== refineStep) { clear(); setRefineStep(next) } }}
          candidates={candidates?.length} confirmed={candidateCrossings.filter(crossing => crossing.confirmed).length || bundle.pairCount}
          candidateError={candidateError} />
      </div>
      {!drawer && <FloorRail floors={bundle.floors} counts={floorCounts} filter={floorFilter}
        contacts={contactFloors} onChoose={chooseFloor} />}
      {drawer && <Drawer title={drawer === 'log' ? 'Run log' : drawer === 'info' ? 'About this data' : 'Results'} onClose={() => setDrawer(null)}>
        {drawer === 'log' && <RunLog history={history} busy={busy} onUnload={() => void unload()} />}
        {drawer === 'info' && <InfoPanel bundle={bundle} showStats={showStats} onStats={setShowStats} />}
        {drawer === 'list' && <CrossingList crossings={shown} kinds={kinds} kind={kind} activeKey={activeKey} floors={bundle.floors}
          lens={lens} counts={directionCounts} onKind={next => { clear(); setKind(next) }} onSelect={crossing => select(crossing, zoomed)} />}
      </Drawer>}
      <div className="ifc-hud-bottom">
        <LayerDock layers={layers} visible={visible} opacity={opacity}
          onVisible={(layer, value) => setVisible(previous => ({ ...previous, [layer]: value }))}
          onOpacity={(layer, value) => setOpacity(previous => ({ ...previous, [layer]: value }))} />
        <Navigator index={activeIndex} total={shown.length} kind={kind} onStep={step}
          onList={() => setDrawer(drawer === 'list' ? null : 'list')} onClearKind={() => { clear(); setKind(null) }} />
        <section className="ifc-hud ifc-corner" aria-label="View">
          <IconButton icon="home" label="Fit view (F)" onClick={home} />
          <IconButton icon="info" label="About this data" pressed={drawer === 'info'} onClick={() => setDrawer(drawer === 'info' ? null : 'info')} />
        </section>
      </div>
    </div>}
  </main>
}
