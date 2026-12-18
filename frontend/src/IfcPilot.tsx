import { ExplorerHeader, PageIntro, keyBelongsElsewhere, usePageTitle } from './ExplorerHeader'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { IfcScene } from './IfcScene'
import type { Presentation, SceneRays } from './IfcScene'
import { cellName, ms, prepareLive, recordedRun, RunLog, runJoin, runMatrix, unloadLive, warmState } from './IfcLive'
import { IfcLoader, megabytes } from './IfcLoader'
import type { LoadStep } from './IfcLoader'
import { MemoryPanel, MemorySection, bytes, useMemory } from './IfcMemory'
import type { LiveRun, MatrixRun, WarmState } from './IfcLive'
import type { DirectionCounts } from './ifcCrossing'
import { CrossingList, DirectionStatus, InfoPanel, InspectBody, LayersButton, LensControls, MatrixPanel, RunControls, crossingPlace,
  legendFor, lensColors, lensNoun } from './IfcPanels'
import type { Busy, CellStats, RunFailure } from './IfcPanels'
import { ComparePanel, boxTests, useBaselines, useTouchWork } from './IfcCompare'
import { usePairHits, usePairRays, usePairRows } from './ifcPairHits'
import type { RaysState } from './ifcPairHits'
import type { Bundle, Cell, CellId, CompareStep, Crossing, DirectionFilter, Discipline, Element, Lens, OverviewItem, Pair, Selection } from './ifcModel'
import { cellId, directionColor, disciplines, floorLabel, labels, makeCrossing, matchesDirection, showsDirections } from './ifcModel'
import { AnswerStrip, LiveHost, rovingKeys } from './demo/kit'
import { DockFoot, FloorRail, Sheet, floorName, useCompact, useModal, wrapTab } from './demo/workspace'
import type { DockLink, FloorCounts } from './demo/tab'
import { Icon } from './icons'
import './demo/demo.css'
import './ifc.css'

type Candidate = { pair: Pair; confirmed: boolean }
/** The right-hand dock: the crossing list, the inspected crossing, the run log, GPU memory, or the notes on the data. */
type Side = 'results' | 'inspect' | 'log' | 'memory' | 'info'
type View = Exclude<Side, 'inspect'>
const sideTitles: Record<View, string> = { results: 'Crossings', log: 'Run log', memory: 'GPU memory', info: 'About this data' }
const views: { kind: View; label: string }[] = [
  { kind: 'results', label: 'Crossings' }, { kind: 'log', label: 'Run log' }, { kind: 'memory', label: 'Memory' }, { kind: 'info', label: 'About' },
]

const emptySelection: Selection = { elements: [], rejected: false, fit: false }

const preferredCell: CellId = 'ventilation-electrical'
const fabric: Discipline[] = ['structure', 'architecture']
const defaultOpacity: Record<Discipline, number> = { structure: 0.23, architecture: 0.18, ventilation: 1, plumbing: 1, electrical: 1 }
const fmt = (value: number) => value.toLocaleString('en-US')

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

/** The inspector's line about Pierce's drawn rays for the selected pair. */
function raysLine(state: RaysState | undefined, loaded: boolean, waiting: boolean): ReactNode {
  if (state?.rays) return <p className="ifc-muted ifc-rays-key">Lines: its rays near the crossing, grey where they miss. Dots: hits.
    {state.rays.truncated ? ' Not every hit is drawn.' : ''}</p>
  if (!loaded && !waiting) return <p className="ifc-muted">Run a join to load Sixty5 onto the GPU; its rays follow.</p>
  if (state?.busy || (waiting && !state?.error)) return <p className="ifc-muted">The rays follow once the GPU is free.</p>
  if (state?.error) return <p className="ifc-muted">Rays unavailable: {state.error}</p>
  return <p className="ifc-muted ifc-pulse">Tracing its rays on the GPU…</p>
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

/** The page's failure: what could not load, in words; the server's message and the fix stay under Details. */
function PilotError({ message, onRetry }: { message: string; onRetry: () => void }) {
  const missing = /not been prepared|predates the clash matrix/.test(message)
  return <div className="demo-empty" role="alert">
    <div className="demo-error-card" data-skip-target tabIndex={-1}>
      <h2>IFC pilot unavailable</h2>
      <p>{missing ? 'The Sixty5 clash-matrix data is not prepared on this server, so the pilot cannot open.'
        : 'The Sixty5 clash-matrix data did not load, so the pilot cannot open.'} The demo’s other pages work without it.</p>
      <div className="demo-error-actions">
        <button type="button" className="pe-btn" data-variant="primary" onClick={onRetry}>Retry</button>
        <a className="pe-btn" href="/demo/ask">Open the Fire check</a>
      </div>
      <details><summary>Details</summary><p className="demo-error-detail">{message}</p></details>
    </div>
  </div>
}

/** The right-hand dock: nonmodal beside the 3D view, a modal bottom sheet on a phone. Its heading takes focus when a
 *  control opened it; the list keeps its scroll position while an inspector replaces it. */
function Dock({ side, title, scope, modal, onClose, onView, inspectBar, focus, children, list }: {
  side: Side; title: string; scope?: string; modal: boolean; onClose: () => void; onView: (view: View) => void
  /** The inspector's Previous / Next / List row. */
  inspectBar?: ReactNode
  /** Where focus goes when the view changes: its heading, a list row (by key), or nowhere (a pick in the scene). */
  focus: { current: string | null }
  children: ReactNode
  /** The crossing list: mounted under the inspector too, so its scroll survives a look at one crossing. */
  list: ReactNode
}) {
  const heading = useRef<HTMLHeadingElement>(null)
  const body = useRef<HTMLDivElement>(null)
  const sheet = useRef<HTMLElement>(null)
  const listScroll = useRef(0)
  const id = useId()
  useModal(modal ? sheet : noSurface)
  useEffect(() => {
    const scroller = body.current
    if (!scroller) return
    scroller.scrollTop = side === 'results' ? listScroll.current : 0
    const target = focus.current
    focus.current = null
    if (target === 'heading' || (modal && target !== 'none')) heading.current?.focus({ preventScroll: true })
    else if (target && target !== 'none') {
      const row = scroller.querySelector<HTMLElement>(`.demo-side-results li > button[data-key="${CSS.escape(target)}"]`)
      if (row) { row.scrollIntoView({ block: 'nearest' }); row.focus({ preventScroll: true }) }
      else heading.current?.focus({ preventScroll: true })
    }
    // Only when the dock's view changes.
  }, [side])
  const content = <>
    <header className="demo-side-head">
      <div className="demo-side-title">
        <h2 id={id} ref={heading} tabIndex={-1}>{title}</h2>
        {scope && <p className="demo-side-scope">{scope}</p>}
      </div>
      <button type="button" className="pe-btn" data-variant="plain" data-icon-only aria-label={side === 'inspect' ? 'Close the selection' : 'Close ' + title}
        title="Close (Esc)" onClick={onClose}><Icon name="close" /></button>
    </header>
    {side === 'inspect' ? inspectBar : <div className="demo-segmented demo-side-views" role="group" aria-label="Dock view">
      {views.map(view => <button key={view.kind} type="button" aria-pressed={side === view.kind} onClick={() => onView(view.kind)}>{view.label}</button>)}
    </div>}
    <div className="demo-side-body" ref={body} onKeyDown={rovingKeys}
      onScroll={event => { if (side === 'results') listScroll.current = event.currentTarget.scrollTop }}>
      <div className="demo-side-results" hidden={side !== 'results'}>{list}</div>
      {side !== 'results' && children}
    </div>
  </>
  return modal
    ? <div className="demo-sheet-backdrop" onClick={event => { if (event.target === event.currentTarget) onClose() }}>
      <section className="demo-side demo-sheet" data-kind={side} role="dialog" aria-modal="true" aria-labelledby={id} ref={sheet}
        onKeyDown={event => {
          wrapTab(event)
          if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); event.stopPropagation(); onClose() }
        }}>{content}</section>
    </div>
    : <aside className="demo-side" data-kind={side} aria-labelledby={id}>{content}</aside>
}
const noSurface = { current: null }

export function IfcPilot() {
  const [attempt, setAttempt] = useState(0)
  const [bundle, setBundle] = useState<Bundle>()
  const [error, setError] = useState('')
  const [dataLoad, setDataLoad] = useState<DataLoad>({ stage: 'connect', received: 0, total: 0 })
  const [recorded, setRecorded] = useState<Partial<Record<CellId, Pair[]>>>({})
  const [pairsError, setPairsError] = useState('')
  const [active, setActive] = useState<CellId>(preferredCell)
  const [liveRuns, setLiveRuns] = useState<Partial<Record<CellId, LiveRun>>>({})
  const [history, setHistory] = useState<MatrixRun[]>([])
  const [busy, setBusy] = useState<Busy>(false)
  // The cell a single join is timing; the user may select another cell meanwhile.
  const [runningJoin, setRunningJoin] = useState<CellId>()
  const [failure, setFailure] = useState<RunFailure>()
  const [warm, setWarm] = useState<WarmState>({ state: 'cold', error: null })
  const [lens, setLens] = useState<Lens>('crossings')
  const [direction, setDirection] = useState<DirectionFilter>('both')
  const [compareStep, setCompareStep] = useState<CompareStep>('find')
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
  const [side, setSide] = useState<Side | null>(null)
  const [fromList, setFromList] = useState(false)
  const [sheet, setSheet] = useState<'matrix' | 'floors' | null>(null)
  const [matrixShown, setMatrixShown] = useState(false)
  const [cellHover, setCellHover] = useState<[Discipline, Discipline]>()
  const [datasetHover, setDatasetHover] = useState<Discipline>()
  const [showStats, setShowStats] = useState(false)
  const [dockMore, setDockMore] = useState(false)
  const compact = useCompact()
  const memory = useMemory(bundle?.id)
  // Where focus goes when the dock's view next changes (Dock reads and clears it), and what to give it back to.
  const dockFocus = useRef<string | null>(null)
  const opener = useRef<HTMLElement | null>(null)
  usePageTitle('ifc')

  useEffect(() => {
    const abort = new AbortController()
    setError('')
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
  }, [attempt])
  useEffect(() => {
    if (!bundle) return
    const abort = new AbortController()
    for (const cell of bundle.cells) {
      getAll<Pair>('/api/ifc/' + bundle.id + '/pairs/' + cell.a + '/' + cell.b, abort.signal)
        .then(result => { if (!abort.signal.aborted) setRecorded(previous => ({ ...previous, [cellId(cell.a, cell.b)]: result })) })
        .catch(error => { if (!abort.signal.aborted) setPairsError(error.message) })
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
  const { baselines, error: baselinesError } = useBaselines(bundle?.id)
  const { work, error: workError } = useTouchWork(bundle?.id, cell, lens === 'compare' && Boolean(baselines))
  const pierceStep = lens === 'compare' && compareStep === 'pierce'
  const pairHits = usePairHits(bundle?.id)
  const pierceWork = pairHits === undefined ? undefined
    : pairHits?.cells.find(entry => cell && entry.a === cell.a && entry.b === cell.b) ?? null
  const pairRows = usePairRows(bundle?.id, cell, pierceStep && Boolean(pairHits))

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
  // TOUCH's own candidate pairs: every pair whose bounding boxes overlap, and whether its surfaces cross.
  const cellCandidates = useMemo(() => work?.candidates.map(([a, b, crosses]): Candidate => ({ pair: [a, b], confirmed: crosses > 0 })), [work])
  const candidateCrossings = useMemo(() => bundle && cell && cellCandidates
    ? crossingsFrom(bundle, cell, cellCandidates) : [], [bundle, cell, cellCandidates])
  const triangleTests = useMemo(() => new Map(work?.candidates.map(([a, b, , tests]) =>
    [cellId(work.a, work.b) + ':' + a + ':' + b, tests])), [work])
  // Both TOUCH steps show all of its candidates: finding only knows that their boxes overlap, checking says which
  // cross (kept) and which don't (dropped).
  const findStep = lens === 'compare' && compareStep === 'find'
  const checkStep = lens === 'compare' && compareStep === 'check'
  const touchStep = findStep || checkStep
  const lensSet = touchStep ? candidateCrossings : crossings
  const directions = showsDirections(lens, compareStep)
  const directional = useMemo(() => directions
    ? lensSet.filter(crossing => matchesDirection(directionCounts[crossing.key], direction)) : lensSet,
  [directions, lensSet, directionCounts, direction])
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
  // Pierce's rays for the selected pair: a live pair-hits query once the matrix is on the GPU and nothing else holds
  // it. The query never loads the matrix itself, so unloading keeps the next live run cold.
  const loaded = warm.state === 'ready'
  const gpuWaiting = warm.state === 'warming' || Boolean(busy) || Boolean(memory.job?.running)
  const { state: raysState, tracing } = usePairRays(bundle?.id, selected, pierceStep && loaded && !gpuWaiting,
    warm.state + ':' + history.length)
  const gpuHeld = Boolean(busy) || tracing
  const sceneRays = useMemo((): SceneRays | undefined => selected && raysState?.rays?.found
    ? { rays: raysState.rays, cell: selected.disciplines, direction } : undefined, [selected, raysState, direction])
  const overview = useMemo((): OverviewItem[] => shown.map(crossing => {
    if (directions) return directionItem(crossing, directionCounts[crossing.key], direction)
    if (findStep) return { key: crossing.key, position: crossing.center, color: lensColors.candidate }
    if (checkStep) return { key: crossing.key, position: crossing.center, color: crossing.confirmed ? lensColors.confirmed : lensColors.dropped }
    return { key: crossing.key, position: crossing.center, color: lensColors.crossing }
  }), [shown, directions, directionCounts, direction, findStep, checkStep])
  const presentation: Presentation = findStep ? 'candidates' : directions
    ? direction === 'both' ? 'combined' : direction : 'plain'
  const directionCell = useMemo((): [Discipline, Discipline] => cell ? [cell.a, cell.b] : ['structure', 'ventilation'], [cell])
  const directionPairs = useMemo((): [Element, Element][] => directions
    ? crossings.map(crossing => [crossing.a, crossing.b]) : [], [directions, crossings])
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
  const recordedTiming = useMemo(() => bundle && recordedRun(bundle.id), [bundle])

  // Deselecting never moves the camera or changes the floor section. The inspector closes with the selection.
  const clear = useCallback(() => {
    setActiveKey('')
    setSelection(emptySelection)
    setContactFloors([])
    setContacts(null)
    setZoomed(false)
    setSide(previous => previous === 'inspect' ? null : previous)
  }, [])

  /** Open a dock view; a control that opens it gets focus back when it closes. */
  const openSide = useCallback((next: View, focus: string = 'heading') => {
    const active = document.activeElement as HTMLElement | null
    if (active && !active.closest('.demo-side')) opener.current = active
    dockFocus.current = focus
    setSheet(null)
    setSide(next)
  }, [])
  const closeSide = useCallback(() => {
    if (side === 'inspect') clear()
    setSide(null)
    const back = opener.current
    opener.current = null
    requestAnimationFrame(() => { if (back?.isConnected && back.getClientRects().length) back.focus({ preventScroll: true }) })
  }, [side, clear])

  // Selecting opens the inspector; the camera only moves when `zoom` is set. `from` says where the pick came from: a
  // list row (List leads back to it), a button (the dock's heading takes focus) or the scene (focus stays).
  const select = useCallback((crossing: Crossing, zoom = false, from: 'list' | 'step' | 'scene' = 'step') => {
    const [a, b] = crossing.disciplines
    if (from !== 'step') setFromList(from === 'list')
    if (from === 'list') opener.current = null
    else if (side !== 'inspect') {
      const active = document.activeElement as HTMLElement | null
      if (active && !active.closest('.demo-side')) opener.current = active
    }
    dockFocus.current = from === 'scene' ? 'none' : side === 'inspect' ? null : 'heading'
    setActiveKey(crossing.key)
    setVisible(previous => ({ ...previous, [a]: true, [b]: true }))
    setContactFloors([])
    setZoomed(zoom)
    setSheet(null)
    setSide('inspect')
    setSelection({
      elements: [[a, crossing.a], [b, crossing.b]],
      rejected: !crossing.confirmed, fit: zoom, started: performance.now(),
    })
  }, [side])

  // Drop the selection only once the current view's data has loaded and no longer contains the crossing,
  // e.g. a candidate that doesn't cross after switching to Pierce.
  const lensReady = touchStep ? cellCandidates !== undefined : pairs !== undefined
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
    select(shown[next], zoomed, 'step')
  }, [shown, activeIndex, select, zoomed])

  const home = useCallback(() => {
    clear()
    setReset(previous => previous + 1)
  }, [clear])

  const backToList = useCallback(() => {
    dockFocus.current = activeKey || 'heading'
    setSide('results')
  }, [activeKey])

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (keyBelongsElsewhere(event)) return
      if (sheet !== null || (compact && side !== null)) return
      if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
        event.preventDefault()
        step(event.key === 'ArrowRight' ? 1 : -1)
      } else if (event.key === 'Escape') {
        if (side && side !== 'inspect') closeSide()
        else if (activeKey) closeSide()
      } else if (event.key === 'f' || event.key === 'F') home()
    }
    window.addEventListener('keydown', keydown)
    return () => window.removeEventListener('keydown', keydown)
  }, [step, home, side, sheet, compact, activeKey, closeSide])

  function chooseFloor(index: number | null) {
    setFloorFilter(index)
    const keep = selected && (index === null || selected.floor === index || contactFloors.includes(index))
    if (!keep) clear()
  }

  // The selected crossing stays selected across lenses, directions, compare steps and type filters.
  function changeLens(next: Lens) {
    if (next === lens) return
    setKind(null)
    setLens(next)
    if (next === 'compare') setMatrixShown(false)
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
    setFailure(undefined)
    try {
      const { runs, summary } = await runMatrix(bundle.id)
      setHistory(previous => [...previous, summary])
      setLiveRuns(runs)
      // A run warms up over the whole matrix, so it is on the GPU again (also after an unload).
      setWarm({ state: 'ready', error: null })
    } catch (error) {
      setFailure({ scope: 'Running all ' + bundle.cells.length + ' joins', message: (error as Error).message })
    } finally {
      setBusy(false)
    }
  }

  // One cell on its own: its result replaces only that cell, and the run log opens on its details.
  async function runOne() {
    if (!bundle || !cell) return
    const name = cellName(cell.a, cell.b)
    setBusy('join')
    setRunningJoin(cellId(cell.a, cell.b))
    setFailure(undefined)
    try {
      const { run, summary } = await runJoin(bundle.id, cell.a, cell.b)
      setHistory(previous => [...previous, summary])
      setLiveRuns(previous => ({ ...previous, [cellId(run.a, run.b)]: run }))
      if (!compact) openSide('log', 'none')
      setWarm({ state: 'ready', error: null })
    } catch (error) {
      setFailure({ scope: 'Running ' + name, message: (error as Error).message })
    } finally {
      setBusy(false)
      setRunningJoin(undefined)
    }
  }

  async function unload() {
    setBusy('unload')
    setFailure(undefined)
    try {
      await unloadLive()
      setLiveRuns({})
      setHistory([])
      setWarm({ state: 'cold', error: null })
    } catch (error) {
      setFailure({ scope: 'Unloading Sixty5', message: (error as Error).message })
    } finally {
      setBusy(false)
    }
  }

  const intro = <PageIntro id="ifc-title" eyebrow="Sixty5 · Eindhoven" title="IFC pilot"
    question="Select a matrix cell to see where two disciplines’ surfaces cross." />

  if (error) return <div className="pe-app"><ExplorerHeader current="ifc" />
    <main id="main" className="demo ifc-pilot" aria-labelledby="ifc-error-title">
      <h1 className="pe-sr" id="ifc-error-title">IFC pilot</h1>
      <PilotError message={error} onRetry={() => { setBundle(undefined); setAttempt(value => value + 1) }} />
    </main></div>

  const ready = bundle && cell
  const name = cell ? cellName(cell.a, cell.b) : ''
  const noun = lensNoun(lens, compareStep, shown.length)
  const directionStatus = <DirectionStatus measured={measured} total={crossings.length} unavailable={directionUnavailable} />
  const runningCell = runningJoin && bundle?.cells.find(entry => cellId(entry.a, entry.b) === runningJoin)

  // The left dock (a sheet on a phone): the matrix, the lens, the runs, and the links to the docks.
  const links: DockLink[] = [
    { key: 'memory', icon: 'chip', label: 'GPU memory', value: bytes(memory.measurement.shared.residentBytes), onOpen: () => side === 'memory' ? closeSide() : openSide('memory') },
    { key: 'log', icon: 'log', label: 'Run log', value: history.length ? 'Live' : 'Recorded', onOpen: () => side === 'log' ? closeSide() : openSide('log') },
  ]
  const controls = ready && <div className="demo-dock-controls ifc-controls">
    <MatrixPanel bundle={bundle} stats={stats} live={liveRuns} recorded={recordedTiming} active={active} busy={busy} runningJoin={runningJoin}
      datasetHover={datasetHover} onCellHover={setCellHover} onSelect={changeCell} onAbout={() => openSide('info')}
      folded={lens === 'compare' ? !matrixShown : undefined} onFold={lens === 'compare' ? () => setMatrixShown(value => !value) : undefined} />
    {pairsError && <p className="ifc-notice" role="alert"><strong>Recorded pairs unavailable.</strong> {pairsError}</p>}
    <LensControls lens={lens} cell={[cell.a, cell.b]} onLens={changeLens}
      direction={direction} onDirection={setDirection} directionStatus={directionStatus}
      compare={<ComparePanel bundle={bundle} cell={cell} baselines={baselines} baselinesError={baselinesError}
        work={work} workError={workError} step={compareStep} onStep={setCompareStep} pierceWork={pierceWork}
        direction={direction} onDirection={setDirection} directionStatus={directionStatus} />} />
    <RunControls cellLabel={name} cells={bundle.cells.length} busy={busy} runningLabel={runningCell ? cellName(runningCell.a, runningCell.b) : undefined}
      warming={warm.state === 'warming'} tracing={tracing} measuring={Boolean(memory.job?.running)}
      warmError={warm.state === 'error' ? warm.error ?? 'Unknown error' : undefined} failure={failure}
      onRun={() => void run()} onRunJoin={() => void runOne()} />
  </div>

  // The answer over the 3D view: where it comes from, how many in the current scope, the join's time; the list and stepping.
  const source = live ? { kind: 'live' as const } : recordedTiming?.recorded ? { kind: 'recorded' as const, date: recordedTiming.recorded.measuredAt.slice(0, 10) } : undefined
  const timeMs = live?.queryExecutionMs ?? recordedTiming?.cells.find(entry => cellId(entry.a, entry.b) === active)?.queryExecutionMs
  const scopeWords = [floorFilter !== null && bundle ? floorLabel(bundle.floors[floorFilter]) : '', kind ?? '',
    directions && direction !== 'both' && cell ? labels[direction === 'forward' ? cell.a : cell.b] + ' edges' : ''].filter(Boolean).join(' · ')
  const kept = checkStep ? shown.filter(crossing => crossing.confirmed).length : 0
  const pending = !ready || !lensReady
  const answer = <AnswerStrip source={source} onSource={() => openSide('log')}
    value={pending ? '' : fmt(shown.length)} noun={pending ? (ready ? 'Loading the pairs…' : 'Loading Sixty5…') : noun}
    scope={!pending && scopeWords ? '· ' + scopeWords : undefined}
    state={pending ? 'pending' : shown.length === 0 ? 'empty' : 'ready'}
    announce={pending ? undefined : `${fmt(shown.length)} ${noun}${scopeWords ? ', ' + scopeWords : ''}, ${name}`}
    detail={!ready ? undefined : <>
      <span className="demo-strip-unit">{name}{touchStep
        ? checkStep ? <> · TOUCH kept <strong>{fmt(kept)}</strong>, dropped <strong>{fmt(shown.length - kept)}</strong></> : ' · TOUCH’s boxes overlap'
        : timeMs !== undefined && <> · Pierce <strong>{ms(timeMs)}</strong>{live ? ' live' : ''}</>}</span>
      {!pending && shown.length === 0 && <span className="demo-strip-unit">None in this scope.</span>}
    </>}
    actions={!pending && shown.length === 0 && (floorFilter !== null || kind)
      ? <button type="button" className="pe-btn demo-strip-wide" data-variant="primary" onClick={() => { setFloorFilter(null); setKind(null) }}>
        {floorFilter !== null ? 'All floors' : 'All types'}</button>
      : <>
        <button type="button" className="pe-btn demo-strip-wide" data-variant="primary" aria-pressed={side === 'results'} disabled={pending}
          onClick={() => side === 'results' ? closeSide() : openSide('results')}><Icon name="list" />{touchStep ? 'Browse candidates' : 'Browse crossings'}</button>
        <button type="button" className="pe-btn" disabled={pending || !shown.length} onClick={() => step(-1)} aria-keyshortcuts="ArrowLeft"
          title="Previous (←)"><Icon name="chevronLeft" size={16} />Previous</button>
        <button type="button" className="pe-btn" disabled={pending || !shown.length} onClick={() => step(1)} aria-keyshortcuts="ArrowRight"
          title="Next (→)">Next<Icon name="chevronRight" size={16} /></button>
      </>} />

  const floorCountsFor: FloorCounts | null = ready && lensReady ? {
    counts: floorCounts, total: kinded.length, what: lensNoun(lens, compareStep, 2), one: lensNoun(lens, compareStep, 1),
    by: 'the centre of the two elements’ overlap', unit: lensNoun(lens, compareStep, 2).replace(/^./, letter => letter.toUpperCase()),
  } : null
  const rail = ready && <FloorRail floors={bundle.floors} floor={floorFilter} counts={floorCountsFor} onFloor={chooseFloor}
    headless={compact} marked={selected ? contactFloors : undefined} markLabel="the inspected crossing’s contact points" />
  const legend = ready ? legendFor(lens, compareStep, direction, [cell.a, cell.b]) : []

  const viewport = <div className="demo-viewport">
    {!ready ? <div className="ifc-scene"><div className="ifc-canvas" />
      <IfcLoader title="Loading the Sixty5 building" since={0}
        steps={[...dataSteps, { label: 'Geometry', state: 'waiting' }, { label: 'Preparing the 3D view', state: 'waiting' }]} /></div>
      : <IfcScene bundleId={bundle.id} dataSteps={dataSteps} chunks={chunks} floors={bundle.floors} floor={floorFilter} opacity={opacity} visible={visible}
        selection={selection} presentation={presentation} directionCell={directionCell} directionPairs={directionPairs}
        loadDisciplines={loadDisciplines} overview={overview} rays={pierceStep ? sceneRays : undefined}
        activeKey={activeKey} reset={reset} restore={restore} card={null} showStats={showStats}
        onContactFloors={setContactFloors}
        onDirectionCounts={counts => setDirectionCounts(previous => ({ ...previous, ...counts }))}
        onDirectionAvailability={available => setDirectionUnavailable(!available)}
        onContacts={setContacts}
        onBackgroundClick={clear}
        onOverviewPick={key => { const crossing = shown.find(item => item.key === key); if (crossing) select(crossing, false, 'scene') }} />}
    {ready && <div className="demo-scene-tools">
      <div className="demo-scene-tools-group">
        <LayersButton layers={bundle.disciplines} visible={visible} opacity={opacity}
          onVisible={(layer, value) => setVisible(previous => ({ ...previous, [layer]: value }))}
          onOpacity={(layer, value) => setOpacity(previous => ({ ...previous, [layer]: value }))} />
        <label className="demo-floor-select">
          <span className="pe-sr">Floor</span>
          <select value={floorFilter ?? ''} onChange={event => chooseFloor(event.target.value === '' ? null : Number(event.target.value))}>
            <option value="">All floors{floorCountsFor ? ` · ${fmt(floorCountsFor.total)}` : ''}</option>
            {bundle.floors.map((item, index) => ({ item, index })).reverse().map(({ item, index }) =>
              <option key={index} value={index}>{floorName(item)}{floorCountsFor ? ` · ${fmt(floorCountsFor.counts[index] ?? 0)}` : ''}</option>)}
          </select>
        </label>
      </div>
      <button type="button" className="pe-btn demo-glass" data-size="compact" onClick={home} aria-keyshortcuts="F" title="Fit the view (F)">
        <Icon name="fit" /><span className="demo-fit-label">Fit view</span><kbd className="pe-key">F</kbd></button>
    </div>}
    {legend.length > 0 && <ul className="demo-legend" aria-label="Key">
      {legend.map(item => <li key={item.key}><i data-shape={item.shape ?? 'dot'} style={{ '--c': item.color } as CSSProperties} />{item.label}</li>)}
      {!activeKey && <li className="ifc-legend-hint">Select a dot to inspect</li>}
    </ul>}
  </div>

  // The right-hand dock's view.
  const inspectBar = selected && <div className="demo-side-steps">
    <button type="button" className="pe-btn" data-size="compact" onClick={() => step(-1)} aria-keyshortcuts="ArrowLeft"><Icon name="chevronLeft" size={16} />Previous</button>
    <button type="button" className="pe-btn" data-size="compact" onClick={() => step(1)} aria-keyshortcuts="ArrowRight">Next<Icon name="chevronRight" size={16} /></button>
    <span className="ifc-step-count pe-num">{activeIndex >= 0 ? `${fmt(activeIndex + 1)} of ${fmt(shown.length)}` : ''}</span>
    {fromList && <button type="button" className="demo-link demo-side-back" onClick={backToList} title={'Back to the ' + (touchStep ? 'candidates' : 'crossings')}>
      <Icon name="list" size={16} />List</button>}
  </div>
  const list = ready && <CrossingList crossings={shown} kinds={kinds} kind={kind} activeKey={activeKey} floors={bundle.floors} floor={floorFilter}
    lens={lens} compareStep={compareStep} counts={directionCounts} onKind={setKind} onAllFloors={() => chooseFloor(null)}
    onSelect={crossing => select(crossing, zoomed, 'list')} />
  const dockBody = !ready || side === null ? null
    : side === 'inspect' ? selected && <InspectBody crossing={selected} lens={lens} compareStep={compareStep} triangleTests={triangleTests.get(selected.key)}
      probe={work && findStep ? { discipline: work.probeSide, tests: boxTests(work, (work.probeSide === work.a ? selected.a : selected.b).id) } : undefined}
      pairRow={pierceStep ? pairRows === undefined ? undefined : pairRows?.get(selected.key) ?? null : undefined}
      rays={pierceStep ? raysLine(raysState, loaded, gpuWaiting) : undefined}
      counts={directionCounts[selected.key]} contacts={contacts} zoomed={zoomed} onZoom={zoomed ? zoomOut : zoomIn} />
    : side === 'log' ? <RunLog history={history} recorded={recordedTiming} busy={gpuHeld} active={active} onSelect={changeCell} onUnload={() => void unload()} />
    : side === 'memory' ? <>
      <MemorySection measurement={memory.measurement} job={memory.job} highlight={cellHover} onHoverDataset={setDatasetHover} />
      <MemoryPanel measurement={memory.measurement} source={memory.source} bundleId={bundle.id} job={memory.job} error={memory.error} busy={gpuHeld}
        onMeasure={() => void memory.measure()} />
    </>
    : side === 'info' ? <InfoPanel bundle={bundle} showStats={showStats} onStats={setShowStats} /> : null
  const dockTitle = side === 'inspect' ? selected?.label ?? 'Crossing' : side ? sideTitles[side] : ''
  const dockScope = side === 'inspect' && selected && bundle ? crossingPlace(selected, bundle.floors, contactFloors)
    : side === 'results' && compact ? `${name}${scopeWords ? ' · ' + scopeWords : ''}` : undefined
  const dock = ready && side !== null && (side !== 'inspect' || selected) && <Dock side={side} title={dockTitle} scope={dockScope} modal={compact}
    onClose={closeSide} onView={view => openSide(view)} inspectBar={inspectBar} focus={dockFocus} list={list}>{dockBody}</Dock>

  return <LiveHost.Provider value={null}><div className="pe-app"><ExplorerHeader current="ifc" />
    <main id="main" className="demo ifc-pilot" aria-labelledby="ifc-title">
      <div className="demo-work ifc-work" data-side={!compact && side ? side : undefined} data-compact={compact || undefined}>
        {!compact && <aside className="demo-dock" aria-label="Clash matrix and lens">
          <div className="demo-dock-scroll" data-more={dockMore || undefined}
            onScroll={event => { const element = event.currentTarget; setDockMore(element.scrollHeight - element.scrollTop - element.clientHeight > 4) }}
            ref={element => { if (element) setDockMore(element.scrollHeight - element.scrollTop - element.clientHeight > 4) }}>
            {intro}
            {controls || <p className="demo-muted ifc-dock-loading">Loading the clash matrix…</p>}
            {ready && <DockFoot links={links} open={side} />}
          </div>
        </aside>}
        <section className="demo-center" aria-label="Answer and 3D view" inert={(compact && (sheet !== null || side !== null)) || undefined}>
          {compact && <div className="demo-compact-intro">{intro}</div>}
          <div className="demo-answer-slot" data-skip-target tabIndex={-1}>{answer}</div>
          {viewport}
          {compact && ready && <div className="demo-compact-bar" role="group" aria-label="Panels">
            <button type="button" className="pe-btn" onClick={() => { opener.current = document.activeElement as HTMLElement; setSide(null); setSheet('matrix') }}>
              <Icon name="layers" />Matrix</button>
            <button type="button" className="pe-btn" onClick={() => { opener.current = document.activeElement as HTMLElement; setSide(null); setSheet('floors') }}>
              <Icon name="steps" />Floors</button>
            <button type="button" className="pe-btn" onClick={() => openSide('results')}><Icon name="list" />{touchStep ? 'Candidates' : 'Crossings'}</button>
          </div>}
        </section>
        {!compact && ready && (side === null ? rail : dock)}
        {compact && sheet !== null && <Sheet kind={sheet} title={sheet === 'matrix' ? 'Clash matrix' : 'Floors'} scope={sheet === 'matrix' ? name : undefined}
          onClose={() => { setSheet(null); const back = opener.current; opener.current = null; requestAnimationFrame(() => back?.focus({ preventScroll: true })) }}>
          {sheet === 'matrix' ? <>{controls}<DockFoot links={links} open={null} /></> : rail}
        </Sheet>}
        {compact && sheet === null && dock}
      </div>
    </main>
  </div></LiveHost.Provider>
}
