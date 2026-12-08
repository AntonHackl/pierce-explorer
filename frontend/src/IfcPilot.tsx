import { ExplorerHeader } from './ExplorerHeader'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { IfcScene } from './IfcScene'
import type { Presentation } from './IfcScene'
import { prepareLive, recordedRun, RunLog, runJoin, runMatrix, unloadLive, warmState } from './IfcLive'
import { IfcLoader, megabytes } from './IfcLoader'
import type { LoadStep } from './IfcLoader'
import { MemoryPanel, useMemory } from './IfcMemory'
import type { LiveRun, MatrixRun, WarmState } from './IfcLive'
import type { DirectionCounts } from './ifcCrossing'
import { CrossingList, Drawer, FloorRail, IconButton, InfoPanel, InspectCard, LayerDock, LensBar, MatrixPanel, Navigator, lensColors } from './IfcHud'
import type { CellStats } from './IfcHud'
import type { Bundle, Cell, CellId, Crossing, DirectionFilter, Discipline, Element, Lens, OverviewItem, Pair, RefineStep, Selection } from './ifcModel'
import { cellId, directionColor, disciplines, makeCrossing, matchesDirection } from './ifcModel'
import './ifc.css'

type Candidate = { pair: Pair; confirmed: boolean }
type DrawerKind = 'log' | 'info' | 'list' | 'memory'

const emptySelection: Selection = { elements: [], rejected: false, fit: false }
// The demo opens on two MEP systems.
const preferredCell: CellId = 'ventilation-electrical'
const fabric: Discipline[] = ['structure', 'architecture']
const defaultOpacity: Record<Discipline, number> = { structure: 0.23, architecture: 0.18, ventilation: 1, plumbing: 1, electrical: 1 }

const nextFrame = () => new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve)))

async function get<T>(url: string, signal: AbortSignal): Promise<T> {
  return check<T>(await fetch(url, { signal }))
}

async function check<T>(response: Response, body?: unknown): Promise<T> {
  if (body === undefined) body = await response.json()
  if (!response.ok) {
    const { detail: raw } = (body ?? {}) as { detail?: unknown }
    const detail = typeof raw === 'string' ? raw
      : Array.isArray(raw) ? raw.map((item: { msg?: string }) => item.msg).filter(Boolean).join('; ') : ''
    throw new Error(detail ? 'IFC data request failed: ' + detail : 'IFC pilot data is unavailable (HTTP ' + response.status + ').')
  }
  return body as T
}

type DataLoad = { stage: 'connect' | 'download' | 'parse'; received: number; total: number }

/** Download a large JSON document, reporting bytes as they arrive, then parse it once a frame has shown the parse step. */
async function getWithProgress<T>(url: string, signal: AbortSignal, onProgress: (load: DataLoad) => void): Promise<T> {
  const response = await fetch(url, { signal })
  if (!response.ok || !response.body) return check<T>(response)
  const total = Number(response.headers.get('Content-Length')) || 0
  const reader = response.body.getReader()
  const parts: Uint8Array<ArrayBuffer>[] = []
  let received = 0
  onProgress({ stage: 'download', received, total })
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
    received += value.byteLength
    onProgress({ stage: 'download', received, total })
  }
  onProgress({ stage: 'parse', received, total: received })
  await nextFrame()
  return check<T>(response, JSON.parse(await new Blob(parts).text()))
}

const pageSize = 1000

/** Fetch every item of a paginated list: the first page reports the total, the rest load in parallel. */
async function getAll<T>(url: string, signal: AbortSignal): Promise<T[]> {
  const page = (offset: number) => get<{ pairs: T[]; total: number }>(url + '?offset=' + offset + '&limit=' + pageSize, signal)
  const first = await page(0)
  const rest = await Promise.all(Array.from({ length: Math.max(0, Math.ceil(first.total / pageSize) - 1) },
    (_, index) => page((index + 1) * pageSize)))
  return [first, ...rest].flatMap(result => result.pairs)
}

function byPosition(a: Crossing, b: Crossing) {
  return (a.floor ?? -1) - (b.floor ?? -1) || a.center[0] - b.center[0] || a.center[1] - b.center[1] || a.center[2] - b.center[2]
}

function crossingsFrom(bundle: Bundle, cell: Cell, entries: Candidate[]) {
  const left = bundle.elements[cell.a]
  const right = bundle.elements[cell.b]
  return entries.flatMap(({ pair, confirmed }) => left[pair[0]] && right[pair[1]]
    ? [makeCrossing(pair, left[pair[0]], right[pair[1]], cell, bundle.floors, confirmed)] : []).sort(byPosition)
}

function directionItem(crossing: Crossing, counts: DirectionCounts | null | undefined, filter: DirectionFilter): OverviewItem {
  const base = { key: crossing.key, position: crossing.center }
  if (!counts) return { ...base, color: lensColors.pending, faded: counts === null }
  if (filter !== 'both') return { ...base, color: directionColor(crossing.disciplines, filter) }
  if (counts.forward && counts.reverse) return { ...base, color: directionColor(crossing.disciplines, 'forward'), split: directionColor(crossing.disciplines, 'reverse') }
  if (counts.forward) return { ...base, color: directionColor(crossing.disciplines, 'forward') }
  if (counts.reverse) return { ...base, color: directionColor(crossing.disciplines, 'reverse') }
  return { ...base, color: lensColors.pending, faded: true }
}

/** Show the two joined disciplines, keep structure as faded context, hide the rest. */
function layersFor(cell: Cell): Record<Discipline, boolean> {
  return Object.fromEntries(disciplines.map(discipline =>
    [discipline, discipline === cell.a || discipline === cell.b || discipline === 'structure'])) as Record<Discipline, boolean>
}

export function IfcPilot() {
  const [bundle, setBundle] = useState<Bundle>()
  const [error, setError] = useState('')
  const [dataLoad, setDataLoad] = useState<DataLoad>({ stage: 'connect', received: 0, total: 0 })
  const [recorded, setRecorded] = useState<Partial<Record<CellId, Pair[]>>>({})
  const [candidates, setCandidates] = useState<Partial<Record<CellId, Candidate[]>>>({})
  const [candidateError, setCandidateError] = useState('')
  const [active, setActive] = useState<CellId>(preferredCell)
  const [liveRuns, setLiveRuns] = useState<Partial<Record<CellId, LiveRun>>>({})
  const [history, setHistory] = useState<MatrixRun[]>([])
  const [busy, setBusy] = useState<false | 'join' | 'matrix' | 'unload'>(false)
  const [liveError, setLiveError] = useState('')
  const [warm, setWarm] = useState<WarmState>({ state: 'cold', error: null })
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
  const [visible, setVisible] = useState<Record<Discipline, boolean>>(
    layersFor({ a: 'ventilation', b: 'electrical', pairCount: 0, file: '' }))
  const [opacity, setOpacity] = useState<Record<Discipline, number>>(defaultOpacity)
  const [reset, setReset] = useState(0)
  const [restore, setRestore] = useState(0)
  const [zoomed, setZoomed] = useState(false)
  const [drawer, setDrawer] = useState<DrawerKind | null>(null)
  const [showStats, setShowStats] = useState(false)
  const memory = useMemory(bundle?.id)

  useEffect(() => {
    const abort = new AbortController()
    getWithProgress<Bundle | null>('/api/ifc/building', abort.signal, setDataLoad).then(result => {
      if (abort.signal.aborted) return
      if (!result) setError('The whole-building bundle has not been prepared yet. Run python -m backend.prepare_ifc_building first.')
      else if (!Array.isArray(result.cells)) setError('The prepared bundle predates the clash matrix. Run python -m backend.prepare_ifc_building again.')
      else {
        setBundle(result)
        const first = result.cells.find(cell => cellId(cell.a, cell.b) === preferredCell) ?? result.cells[0]
        setActive(cellId(first.a, first.b))
        setVisible(layersFor(first))
      }
    }).catch(error => {
      if (!abort.signal.aborted) setError(error.message)
    })
    return () => abort.abort()
  }, [])
  useEffect(() => {
    if (!bundle) return
    const abort = new AbortController()
    for (const cell of bundle.cells) {
      getAll<Pair>('/api/ifc/' + bundle.id + '/pairs/' + cell.a + '/' + cell.b, abort.signal)
        .then(result => { if (!abort.signal.aborted) setRecorded(previous => ({ ...previous, [cellId(cell.a, cell.b)]: result })) })
        .catch(error => { if (!abort.signal.aborted) setLiveError(error.message) })
    }
    return () => abort.abort()
  }, [bundle])

  // Once the building is known, the backend loads the matrix and warms the GPU up in the background, so the
  // first live run is not timed on an idle, slow-clocked GPU. The run buttons wait while it is warming.
  useEffect(() => {
    if (!bundle) return
    let stopped = false
    let timer = 0
    const failed = (error: Error) => { if (!stopped) setWarm({ state: 'error', error: error.message }) }
    const follow = (state: WarmState) => {
      if (stopped) return
      setWarm(state)
      if (state.state === 'warming') timer = window.setTimeout(() => warmState(bundle.id).then(follow).catch(failed), 500)
    }
    prepareLive(bundle.id).then(follow).catch(failed)
    return () => { stopped = true; window.clearTimeout(timer) }
  }, [bundle])

  const cell = bundle?.cells.find(entry => cellId(entry.a, entry.b) === active)
  const needCandidates = Boolean(bundle && cell && lens === 'refine' && !candidates[active])
  useEffect(() => {
    if (!bundle || !cell || !needCandidates) return
    const abort = new AbortController()
    setCandidateError('')
    getAll<Candidate>('/api/ifc/' + bundle.id + '/candidates/' + cell.a + '/' + cell.b, abort.signal)
      .then(result => { if (!abort.signal.aborted) setCandidates(previous => ({ ...previous, [active]: result })) })
      .catch(error => { if (!abort.signal.aborted) setCandidateError(error.message) })
    return () => abort.abort()
  }, [bundle, cell, active, needCandidates])

  const stats = useMemo(() => {
    const result: Partial<Record<CellId, CellStats>> = {}
    for (const entry of bundle?.cells ?? []) {
      const id = cellId(entry.a, entry.b)
      const pairs = liveRuns[id]?.pairs ?? recorded[id]
      if (pairs) result[id] = { crossings: pairs.length }
    }
    return result
  }, [bundle, liveRuns, recorded])

  const live = liveRuns[active]
  const pairs = live?.pairs ?? recorded[active]
  const crossings = useMemo(() => bundle && cell && pairs
    ? crossingsFrom(bundle, cell, pairs.map(pair => ({ pair, confirmed: true }))) : [], [bundle, cell, pairs])
  const cellCandidates = candidates[active]
  const candidateCrossings = useMemo(() => bundle && cell && cellCandidates
    ? crossingsFrom(bundle, cell, cellCandidates) : [], [bundle, cell, cellCandidates])
  const confirmedCandidates = useMemo(() => candidateCrossings.filter(crossing => crossing.confirmed), [candidateCrossings])
  // Filter step: every box-overlap candidate. Refine step: only the pairs that really cross.
  const lensSet = lens !== 'refine' ? crossings
    : refineStep === 'refined' ? confirmedCandidates : candidateCrossings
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
  const selected = activeKey ? lensSet.find(crossing => crossing.key === activeKey) : undefined
  const overview = useMemo((): OverviewItem[] => shown.map(crossing => {
    if (lens === 'directions') return directionItem(crossing, directionCounts[crossing.key], direction)
    if (lens === 'refine') {
      const base = { key: crossing.key, position: crossing.center, scale: 0.7 }
      if (refineStep === 'refined') return { ...base, color: lensColors.confirmed }
      // Filter step: candidates that also have a surface crossing are half orange, half green.
      return { ...base, color: lensColors.candidate, split: crossing.confirmed ? lensColors.confirmed : undefined }
    }
    return { key: crossing.key, position: crossing.center, color: lensColors.crossing }
  }), [shown, lens, directionCounts, direction, refineStep])
  const presentation: Presentation = lens === 'refine' ? refineStep : lens === 'directions'
    ? direction === 'both' ? 'combined' : direction : 'plain'
  const directionCell = useMemo((): [Discipline, Discipline] => cell ? [cell.a, cell.b] : ['structure', 'ventilation'], [cell])
  const directionPairs = useMemo((): [Element, Element][] => lens === 'directions'
    ? crossings.map(crossing => [crossing.a, crossing.b]) : [], [lens, crossings])
  const measured = useMemo(() => crossings.filter(crossing => directionCounts[crossing.key] !== undefined).length,
    [crossings, directionCounts])
  const loadDisciplines = useMemo(() => disciplines.filter(discipline => visible[discipline]), [visible])
  const chunks = bundle?.chunks ?? []
  const elementCount = useMemo(() => bundle
    ? disciplines.reduce((sum, discipline) => sum + (bundle.elements[discipline]?.length ?? 0), 0) : 0, [bundle])
  const { stage, received, total } = dataLoad
  const dataSteps: LoadStep[] = [{
    label: 'Building data', state: bundle || stage === 'parse' ? 'done' : 'active',
    detail: stage === 'connect' ? 'Waiting for the server' : total && stage === 'download' ? megabytes(received) + ' / ' + megabytes(total) : megabytes(received),
    progress: stage === 'download' && total ? received / total : undefined,
  }, {
    label: 'Elements and floors', state: bundle ? 'done' : stage === 'parse' ? 'active' : 'waiting',
    detail: bundle ? elementCount.toLocaleString('en-US') + ' elements · ' + bundle.floors.length + ' floors' : undefined,
  }]
  const lastRun = history.at(-1)
  const recordedTiming = useMemo(() => bundle && recordedRun(bundle.id), [bundle])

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
    const [a, b] = crossing.disciplines
    setActiveKey(crossing.key)
    setVisible(previous => ({ ...previous, [a]: true, [b]: true }))
    setContactFloors([])
    setZoomed(zoom)
    setSelection({
      elements: [[a, crossing.a], [b, crossing.b]],
      rejected: !crossing.confirmed, fit: zoom, started: performance.now(),
    })
  }, [])

  // Drop the selection only once the current view's data has loaded and no longer contains the crossing,
  // e.g. a rejected candidate after switching to the refined step.
  const lensReady = lens === 'refine' ? cellCandidates !== undefined : pairs !== undefined
  useEffect(() => {
    if (activeKey && lensReady && !selected) clear()
  }, [activeKey, lensReady, selected, clear])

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
    const keep = selected && (index === null || selected.floor === index || contactFloors.includes(index))
    if (!keep) clear()
  }

  // The selected crossing stays selected across lenses, directions, refine steps and type filters.
  function changeLens(next: Lens) {
    if (next === lens) return
    setKind(null)
    setLens(next)
  }

  function changeCell(next: CellId) {
    const entry = bundle?.cells.find(item => cellId(item.a, item.b) === next)
    if (!entry || next === active) return
    clear()
    setKind(null)
    setActive(next)
    setVisible(layersFor(entry))
    // The joined fabric discipline is the context the MEP runs through; keep it see-through.
    setOpacity(previous => ({ ...previous, ...Object.fromEntries(fabric.map(discipline => [discipline, defaultOpacity[discipline]])) }))
  }

  async function run() {
    if (!bundle) return
    setBusy('matrix')
    setLiveError('')
    try {
      const { runs, summary } = await runMatrix(bundle.id)
      setHistory(previous => [...previous, summary])
      setLiveRuns(runs)
    } catch (error) {
      setLiveError((error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  // One cell on its own: its result replaces only that cell, and the run log opens on its details.
  async function runOne() {
    if (!bundle || !cell) return
    setBusy('join')
    setLiveError('')
    try {
      const { run, summary } = await runJoin(bundle.id, cell.a, cell.b)
      setHistory(previous => [...previous, summary])
      setLiveRuns(previous => ({ ...previous, [cellId(run.a, run.b)]: run }))
      setDrawer('log')
    } catch (error) {
      setLiveError((error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function unload() {
    setBusy('unload')
    setLiveError('')
    try {
      await unloadLive()
      setLiveRuns({})
      setHistory([])
      setWarm({ state: 'cold', error: null })
    } catch (error) {
      setLiveError((error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const card = bundle && selected ? <InspectCard
    crossing={selected} lens={lens} refineStep={refineStep}
    counts={selected ? directionCounts[selected.key] : undefined} contacts={contacts} floors={bundle.floors}
    contactFloors={contactFloors} zoomed={zoomed} onZoom={zoomed ? zoomOut : zoomIn} onClose={clear} /> : null

  return <main className="ifc-pilot">
    <ExplorerHeader />
    {error ? <div className="ifc-empty" role="alert">{error}</div> : !bundle || !cell ? <div className="ifc-stage">
      <IfcLoader title="Loading the Sixty5 building" since={0}
        steps={[...dataSteps, { label: 'Geometry', state: 'waiting' }, { label: 'Preparing the 3D view', state: 'waiting' }]} />
    </div> : <div className="ifc-stage">
      <IfcScene bundleId={bundle.id} dataSteps={dataSteps} chunks={chunks} floors={bundle.floors} floor={floorFilter} opacity={opacity} visible={visible}
        selection={selection} presentation={presentation} directionCell={directionCell} directionPairs={directionPairs}
        loadDisciplines={loadDisciplines} overview={overview}
        activeKey={activeKey} reset={reset} restore={restore} card={card} showStats={showStats}
        onContactFloors={setContactFloors}
        onDirectionCounts={counts => setDirectionCounts(previous => ({ ...previous, ...counts }))}
        onDirectionAvailability={available => setDirectionUnavailable(!available)}
        onContacts={setContacts}
        onBackgroundClick={clear}
        onOverviewPick={key => { const crossing = shown.find(item => item.key === key); if (crossing) select(crossing) }} />
      <div className="ifc-hud-column">
        <MatrixPanel bundle={bundle} stats={stats} live={liveRuns} recorded={recordedTiming} active={active} busy={busy}
          warming={warm.state === 'warming'} error={liveError || (warm.state === 'error' ? 'GPU warm-up failed: ' + warm.error : '')} lastRun={lastRun}
          memory={memory.measurement} memoryJob={memory.job} memoryOpen={drawer === 'memory'}
          onSelect={changeCell} onRun={() => void run()} onRunJoin={() => void runOne()} onLog={() => setDrawer(drawer === 'log' ? null : 'log')}
          onMemory={() => setDrawer(drawer === 'memory' ? null : 'memory')} />
        <LensBar lens={lens} cell={[cell.a, cell.b]} onLens={changeLens}
          direction={direction} onDirection={setDirection}
          measured={measured} measureTotal={crossings.length} directionUnavailable={directionUnavailable}
          refineStep={refineStep} onRefineStep={setRefineStep}
          candidates={cellCandidates?.length} confirmed={confirmedCandidates.length || cell.pairCount}
          candidateError={candidateError} />
      </div>
      {!drawer && <FloorRail floors={bundle.floors} counts={floorCounts} filter={floorFilter}
        contacts={contactFloors} onChoose={chooseFloor} />}
      {drawer && <Drawer title={drawer === 'log' ? 'Run log' : drawer === 'info' ? 'About this data' : drawer === 'memory' ? 'GPU memory' : 'Results'}
        onClose={() => setDrawer(null)}>
        {drawer === 'log' && <RunLog history={history} recorded={recordedTiming} busy={Boolean(busy)} active={active} onSelect={changeCell}
          onUnload={() => void unload()} />}
        {drawer === 'memory' && <MemoryPanel measurement={memory.measurement} source={memory.source} bundleId={bundle.id}
          job={memory.job} error={memory.error} busy={Boolean(busy)}
          onMeasure={() => void memory.measure()} />}
        {drawer === 'info' && <InfoPanel bundle={bundle} showStats={showStats} onStats={setShowStats} />}
        {drawer === 'list' && <CrossingList crossings={shown} kinds={kinds} kind={kind} activeKey={activeKey} floors={bundle.floors}
          lens={lens} counts={directionCounts} onKind={setKind} onSelect={crossing => select(crossing, zoomed)} />}
      </Drawer>}
      <div className="ifc-hud-bottom">
        <LayerDock layers={bundle.disciplines} visible={visible} opacity={opacity}
          onVisible={(layer, value) => setVisible(previous => ({ ...previous, [layer]: value }))}
          onOpacity={(layer, value) => setOpacity(previous => ({ ...previous, [layer]: value }))} />
        <Navigator index={activeIndex} total={shown.length} kind={kind} onStep={step}
          onList={() => setDrawer(drawer === 'list' ? null : 'list')} onClearKind={() => setKind(null)} />
        <section className="ifc-hud ifc-corner" aria-label="View">
          <IconButton icon="home" label="Fit view (F)" onClick={home} />
          <IconButton icon="info" label="About this data" pressed={drawer === 'info'} onClick={() => setDrawer(drawer === 'info' ? null : 'info')} />
        </section>
      </div>
    </div>}
  </main>
}
