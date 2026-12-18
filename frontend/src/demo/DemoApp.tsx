import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, RefObject } from 'react'
import { ExplorerHeader, keyBelongsElsewhere, scenarios, usePageTitle } from '../ExplorerHeader'
import type { Scenario } from '../ExplorerHeader'
import { floorLabel } from '../ifcModel'
import { megabytes } from '../IfcLoader'
import type { LoadStep } from '../IfcLoader'
import { useAsk } from './AskTab'
import { useWhatIf } from './WhatIfTab'
import { PaperScaleTab } from './PaperScaleTab'
import { useSourceChoice } from './LiveControls'
import type { Download } from './client'
import { describeError, getWithProgress } from './client'
import { DemoScene } from './DemoScene'
import type { SceneState } from './DemoScene'
import { ExplainPanel } from './Explain'
import { RequestQueue, useQueueState } from './requestQueue'
import type { DemoData, DockLink, DrawerKind, ExplainSection, OpenDrawer, TabOutput } from './tab'
import type { BuildingSummary, DemoManifest, ElementRef, FireManifest } from './api'
import { demoApi } from './api'
import { buildingSentence, creditLine } from './copy'
import { InfoTip, LiveHost, revealBelowHeading, rovingKeys } from './kit'
import { DockFoot, FloorRail, Sheet, floorName, useCompact, useModal, wrapTab } from './workspace'
import { Icon } from '../icons'
import type { MemoryState } from './MemoryCard'
import { MemoryDetails, memoryValue, useMemory } from './MemoryCard'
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

type Loaded = { manifest?: DemoManifest; fire?: FireManifest }

/** The building summary (small): whether this backend serves recordings only, and the building tabs' panel facts. */
function useBuildingSummary(attempt: number) {
  const [summary, setSummary] = useState<{ building?: BuildingSummary; error?: string }>({})
  useEffect(() => {
    const abort = new AbortController()
    setSummary(previous => previous.building ? previous : {})
    demoApi.building(abort.signal).then(building => setSummary({ building }))
      .catch(failure => { if (!abort.signal.aborted && failure.name !== 'AbortError') setSummary({ error: describeError(failure) }) })
    return () => abort.abort()
  }, [attempt])
  return summary
}

/** The building's data (about 30 MB), fetched once the first building tab is shown and kept from then on. */
function useDemoData(enabled: boolean, summary: { building?: BuildingSummary; error?: string }, queue: RequestQueue, attempt: number) {
  const [loaded, setLoaded] = useState<Loaded>({})
  const have = useRef<Loaded>({})
  const [download, setDownload] = useState<Download>({ stage: 'connect', received: 0, total: 0 })
  const [error, setError] = useState('')
  useEffect(() => {
    if (!enabled) return
    const abort = new AbortController()
    setError('')
    const fail = (failure: Error) => { if (!abort.signal.aborted && failure.name !== 'AbortError') setError(describeError(failure)) }
    // A retry fetches only what is still missing.
    if (!have.current.manifest) getWithProgress<DemoManifest>('/api/demo/manifest', abort.signal, setDownload).then(manifest => {
      have.current.manifest = manifest
      setLoaded(next => ({ ...next, manifest }))
    }).catch(fail)
    if (!have.current.fire) demoApi.fire(abort.signal).then(fire => {
      have.current.fire = fire
      setLoaded(next => ({ ...next, fire }))
    }).catch(fail)
    return () => abort.abort()
  }, [enabled, attempt])
  const { manifest, fire } = loaded
  const building = summary.building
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
  return { data, steps, error: error || (enabled && summary.error) || '' }
}

export function DemoApp() {
  const [scenario, navigate] = useScenario()
  usePageTitle(scenario)
  // The queue outlives the building: At scale's live run uses it without the building's data.
  const queue = useMemo(() => new RequestQueue(), [])
  const queueState = useQueueState(queue)
  const [attempt, setAttempt] = useState(0)
  const onBuilding = buildingTabs.includes(scenario)
  // The building loads on the first building tab and stays; At scale alone never fetches it.
  const [buildingWanted, setBuildingWanted] = useState(onBuilding)
  useEffect(() => { if (onBuilding) setBuildingWanted(true) }, [onBuilding])
  const summary = useBuildingSummary(attempt)
  const { data, steps, error } = useDemoData(buildingWanted, summary, queue, attempt)
  const [paperSeen, setPaperSeen] = useState(scenario === 'paper-scale')
  useEffect(() => { if (scenario === 'paper-scale') setPaperSeen(true) }, [scenario])
  // Live runs on At scale: unknown until the summary answers, then whether this backend serves recordings only; a
  // failed summary is its own case (live stays off, but nobody confirmed recordings only).
  const liveAvailability: LiveAvailability = summary.building ? summary.building.forcedSource === 'replay' ? 'replay-only' : 'available'
    : summary.error ? 'unknown' : 'checking'
  // The queue is shared; its status belongs to the task whose request runs.
  const runningHere = queueState.running !== null && taskOfLabel(queueState.running) === scenario
  // On the building tabs the answer strip says "Updating results…" itself; only the GPU wait needs a line. At scale's
  // live card reports its own run and wait.
  const status = !runningHere || scenario === 'paper-scale' ? '' : queueState.waitingForGpu ? 'Waiting for the GPU: another run holds it.' : ''
  return <div className="pe-app">
    <ExplorerHeader current={scenario} onScenario={navigate} />
    <main id="main" className="demo" data-scenario={scenario}>
      {buildingWanted && <div className="demo-building" hidden={!onBuilding}>
        {(error || !data) && <h1 className="pe-sr">{scenario === 'what-if' ? 'Move & recheck' : 'Fire check'}</h1>}
        {error ? <BuildingError message={error} onRetry={() => setAttempt(value => value + 1)} onScale={() => navigate('paper-scale')} />
          : !data ? <div className="demo-stage"><LoaderOnly steps={steps} /></div>
            : <DemoStage data={data} scenario={scenario} dataSteps={steps} />}
      </div>}
      {/* At scale stays mounted once shown, so its race and live result survive a tab switch. */}
      {paperSeen && <PaperScaleTab queue={queue} live={liveAvailability} hidden={scenario !== 'paper-scale'} />}
      {status && <p className="demo-status" role="status">{status}</p>}
    </main>
  </div>
}

export type LiveAvailability = 'checking' | 'available' | 'replay-only' | 'unknown'

/** The task a queue label belongs to (labels: AskTab, FoundBy, WhatIfTab, PaperScaleTab). */
function taskOfLabel(label: string): Scenario | null {
  if (label === 'At paper scale') return 'paper-scale'
  if (label.startsWith('Move & recheck')) return 'what-if'
  if (label === 'Ask the building' || label === 'Rays of a passage') return 'ask'
  return null
}

/** The building could not load: what is missing, and the two ways on. */
function BuildingError({ message, onRetry, onScale }: { message: string; onRetry: () => void; onScale: () => void }) {
  return <div className="demo-empty" role="alert">
    <div className="demo-error-card" data-skip-target tabIndex={-1}>
      <h2>Building view unavailable</h2>
      <p>The Sixty5 building data did not load, so Fire check and Move &amp; recheck cannot open. At scale works without it.</p>
      <div className="demo-error-actions">
        <button type="button" className="pe-btn" data-variant="primary" onClick={onRetry}>Retry</button>
        <button type="button" className="pe-btn" onClick={onScale}>Open At scale</button>
      </div>
      <details><summary>Details</summary><p className="demo-error-detail">{message}</p></details>
    </div>
  </div>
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

type Dock = { kind: DrawerKind; section?: ExplainSection }
type Sheet = 'controls' | 'floors'
const dockTitles: Record<DrawerKind, string> = { results: 'Results', explain: 'Explain', memory: 'GPU memory', notes: 'Model notes & sources' }

/** Focus that fell to the page (its element unmounted) goes to the first of these still shown; `force` moves it there
 *  even if something else took it meanwhile (e.g. a heading focused on opening). A forced target that is not shown yet
 *  (its panel opens on the next render) is tried for a few frames. */
function recoverFocus(candidates: (HTMLElement | null | undefined)[], force = false, frames = force ? 6 : 1) {
  requestAnimationFrame(() => {
    const active = document.activeElement
    if (!force && active && active !== document.body && active.isConnected) return
    const target = candidates.find(element => element?.isConnected && element.getClientRects().length > 0)
    if (!target) { if (frames > 1) recoverFocus(candidates, force, frames - 1); return }
    target.scrollIntoView({ block: 'nearest' })
    target.focus({ preventScroll: true })
  })
}
const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches
const answerSlot = () => document.querySelector<HTMLElement>('.demo-answer-slot')

function DemoStage({ data, scenario, dataSteps }: { data: DemoData; scenario: Scenario; dataSteps: LoadStep[] }) {
  const [dock, setDock] = useState<Dock | null>(null)
  /** On a phone the left dock and the floors open as sheets too. */
  const [sheet, setSheet] = useState<Sheet | null>(null)
  /** The open modal sheet's slot for the answer's live regions (the page behind it is inert). */
  const [liveHost, setLiveHost] = useState<HTMLElement | null>(null)
  const [floor, setFloor] = useState<number | null>(null)
  const [reset, setReset] = useState(0)
  const [sceneState, setSceneState] = useState<SceneState>('loading')
  const compact = useCompact()
  /** Per task: its inspector was opened from its results list, so it offers the way back and the list returns on
   *  close. Another task leaves it as it was. */
  const [fromResults, setFromResults] = useState<Partial<Record<Scenario, boolean>>>({})
  const setFromList = useCallback((task: Scenario, value: boolean) =>
    setFromResults(previous => Boolean(previous[task]) === value ? previous : { ...previous, [task]: value }), [])
  /** Per task: where its results list stands (see ListPlace), kept above the dock, which unmounts between tasks and
   *  across the phone breakpoint. */
  const places = useRef<Partial<Record<Scenario, ListPlace>>>({})
  const place = places.current[scenario] ??= { inspected: '', row: '', scroll: 0 }
  /** On a phone, the inspector folded into a bar so the 3D view can be seen and picked in. */
  const [peek, setPeek] = useState(false)
  /** Where focus returns when a dock closes. */
  const returnFocus = useRef<HTMLElement | null>(null)
  const openDrawer = useCallback<OpenDrawer>((kind, section) => {
    returnFocus.current = document.activeElement as HTMLElement | null
    setSheet(null)
    setDock(previous => previous?.kind === kind && !section ? null : { kind, section })
  }, [])

  // Every tab keeps its state while another is shown.
  const live = useSourceChoice(data)
  const memory = useMemory(data.manifest.id)
  const ask = useAsk(data, live, scenario === 'ask', floor, setFloor, openDrawer)
  const whatIf = useWhatIf(data, live, scenario === 'what-if', floor, openDrawer)
  const tab = scenario === 'ask' ? ask : scenario === 'what-if' ? whatIf : null
  const onBuilding = buildingTabs.includes(scenario)

  const restoreFocus = useCallback(() => {
    const target = returnFocus.current
    returnFocus.current = null
    requestAnimationFrame(() => {
      if (target?.isConnected && target.getClientRects().length) target.focus()
      else document.querySelector<HTMLElement>('.demo-answer-slot')?.focus()
    })
  }, [])
  // Closing the results (also while they are on their way back) drops the way back to them: the inspector they reveal
  // no longer returns to a list put away.
  const closeDock = useCallback(() => {
    listReturning.current = false
    setDock(previous => { if (!previous || previous.kind === 'results') setFromList(scenario, false); return null })
    restoreFocus()
  }, [restoreFocus, scenario, setFromList])
  /** Escape on the selection: the tab unwinds one level (candidate, method, selection, lit step). Focus that was in what
   *  disappeared goes to the method's button, the inspector's heading, the control that opened it, or the answer. */
  const escapeSelection = useCallback(() => {
    if (!tab) return
    const method = document.querySelector<HTMLElement>('.demo-side .fire-how-pick button[aria-pressed="true"]')
    tab.onBackground()
    recoverFocus([method, document.querySelector<HTMLElement>('.demo-side[data-kind="inspect"] h2'), invoker.current, answerSlot()])
  }, [tab])

  // A selection shows its inspector in the dock, also when the item already selected is activated again; picked from
  // the results list, it keeps the way back. The control that opened it gets focus back when it closes.
  const selectionKey = tab?.inspector?.key ?? ''
  const activation = selectionKey ? selectionKey + '@' + (tab?.inspector?.opened ?? 0) : ''
  const shownActivation = useRef('')
  const invoker = useRef<HTMLElement | null>(null)
  /** The list is on its way back (set before React shows it): a quick second Escape closes it rather than being lost. */
  const listReturning = useRef(false)
  const effectTask = useRef(scenario)
  // Before the dock moves focus to its heading (a child's effect runs first): the control that made the activation.
  const capturedActivation = useRef('')
  useLayoutEffect(() => {
    if (!activation || activation === capturedActivation.current) return
    capturedActivation.current = activation
    const active = document.activeElement as HTMLElement | null
    if (active?.closest('.demo-strip-actions, .demo-side-results, .demo-results')) invoker.current = active
  }, [activation])
  useEffect(() => {
    if (selectionKey) place.inspected = selectionKey
    // Switching tasks neither opens nor dismisses anything: each task keeps its selection and its way back.
    const switched = effectTask.current !== scenario
    effectTask.current = scenario
    if (switched) { shownActivation.current = activation; return }
    if (activation && activation !== shownActivation.current) {
      // A new activation opens its inspector, never folded into the 3D view.
      setPeek(false)
      setDock(current => {
        if (current?.kind === 'results') setFromList(scenario, true)
        else if (current) setFromList(scenario, false)
        return null
      })
    }
    if (!selectionKey && shownActivation.current) {
      // Closed: an inspector that came from this task's list goes back to it (shown from the same render on, see
      // listReturn), with its row in focus.
      const back = Boolean(fromResults[scenario])
      setFromList(scenario, false)
      setPeek(false)
      if (back) {
        listReturning.current = true
        setDock({ kind: 'results' })
      }
    }
    shownActivation.current = activation
    // (Reads fromResults as committed with this change, so a selection opened and closed in one burst still returns.)
  }, [activation, selectionKey, scenario, place, setFromList, fromResults])
  useLayoutEffect(() => { listReturning.current = false }, [dock])
  // Crossing the phone breakpoint: no sheet survives it, and focus that was in one lands on the answer.
  const wasCompact = useRef(compact)
  useEffect(() => {
    if (wasCompact.current === compact) return
    wasCompact.current = compact
    setSheet(null)
    setPeek(false)
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) document.querySelector<HTMLElement>('.demo-answer-slot')?.focus({ preventScroll: true })
    })
  }, [compact])
  // A task starts without another task's dock (audit 16).
  useEffect(() => { setDock(null); setSheet(null); setPeek(false) }, [scenario])

  // The list that comes back when its inspector closes is shown in the same render, so its dock (and the list's scroll,
  // pages and focused row) never unmounts in between.
  /** A new activation whose inspector the effect below has not shown yet (a key pressed right after Enter). */
  const inspectorOpening = () => activation !== '' && activation !== shownActivation.current
  const fromList = Boolean(fromResults[scenario])
  const listReturn = !dock && !tab?.inspector && fromList
  const side: DrawerKind | 'inspect' | null = dock?.kind ?? (tab?.inspector ? 'inspect' : listReturn ? 'results' : null)

  // The page's keys read the state of the last commit: a key pressed right after another (a quick second Escape) can
  // arrive before an effect would have subscribed a fresh handler.
  const keyHandler = useRef<(event: KeyboardEvent) => void>(() => {})
  useLayoutEffect(() => {
    keyHandler.current = (event: KeyboardEvent) => {
      if (!tab || keyBelongsElsewhere(event)) return
      // Left/Right step only from the surfaces they belong to: the page itself and the 3D view, plus for the Fire check
      // its answer and the inspector (outside its lists). Never from the dock's other views, sheets, help or controls.
      const target = event.target as Element
      // Behind a modal sheet nothing steps: focus lost to the page (a button that went) must not move the question.
      const modal = document.querySelector('[aria-modal="true"]')
      const behindModal = Boolean(modal && !modal.contains(target))
      const surface = !behindModal && (target === document.body || Boolean(target.closest?.('.demo-viewport'))
        || (scenario === 'ask' && Boolean(target.closest?.('.demo-answer-slot, .demo-side[data-kind="inspect"]'))
          && !target.closest?.('[data-roving], .demo-segmented, .fire-evidence-rows, .demo-info-pop')))
      if ((event.key === 'ArrowRight' || event.key === 'ArrowLeft') && surface) {
        event.preventDefault()
        tab.step(event.key === 'ArrowRight' ? 1 : -1)
      } else if (event.key === 'Escape') {
        // The topmost surface first: a sheet, a dock, then the selection, then the tab's own highlight.
        if (sheet) { setSheet(null); restoreFocus() }
        else if (peek) { setPeek(false); recoverFocus([document.querySelector<HTMLElement>('.demo-sheet h2')]) }
        // An inspector just opened (its dock not yet shown) is the topmost surface already.
        else if (inspectorOpening()) escapeSelection()
        else if (dock || listReturn || listReturning.current) closeDock()
        else escapeSelection()
      } else if ((event.key === 'f' || event.key === 'F') && sceneState === 'ready' && !modal) setReset(value => value + 1)
    }
  })
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => keyHandler.current(event)
    window.addEventListener('keydown', keydown)
    return () => window.removeEventListener('keydown', keydown)
  }, [])

  // When the dock or inspector closes with focus inside it, focus lands on the answer rather than on the page.
  const hadSide = useRef(false)
  useEffect(() => {
    if (side !== null) { hadSide.current = true; return }
    if (!hadSide.current) return
    hadSide.current = false
    recoverFocus([invoker.current, answerSlot()])
  }, [side])

  // Retry view: its button goes while the view loads, so focus waits on the answer and then moves to Fit.
  const lastSceneState = useRef(sceneState)
  const retryingView = useRef(false)
  useEffect(() => {
    const previous = lastSceneState.current
    lastSceneState.current = sceneState
    if (previous === 'failed' && sceneState === 'loading') {
      retryingView.current = true
      recoverFocus([answerSlot()])
    } else if (sceneState === 'ready' && retryingView.current) {
      retryingView.current = false
      const active = document.activeElement
      if (!active || active === document.body || active === answerSlot()) recoverFocus([document.querySelector<HTMLElement>('.demo-scene-tools button[aria-keyshortcuts="F"]')], true)
    }
  }, [sceneState])

  // Each tab starts from the whole building, not from where another tab flew the camera, or (a selection kept from
  // before) from the close-up of its selection. A tab that owns its entry camera sets its own focus.
  const entry = buildingTabs.includes(scenario) ? scenario : ''

  const scene = tab?.scene ?? ask.scene
  // The left dock fades at its foot while more of it remains below (DESIGN §3).
  const dockScroll = useRef<HTMLDivElement>(null)
  const markMore = useCallback(() => {
    const element = dockScroll.current
    if (!element) return
    const more = element.scrollHeight - element.scrollTop - element.clientHeight > 2
    if (more !== element.hasAttribute('data-more')) element.toggleAttribute('data-more', more)
  }, [])
  useEffect(() => {
    const element = dockScroll.current
    if (!element) return
    markMore()
    const observer = new ResizeObserver(markMore)
    observer.observe(element)
    for (const child of element.children) observer.observe(child)
    const mutations = new MutationObserver(markMore)
    mutations.observe(element, { childList: true, subtree: true })
    return () => { observer.disconnect(); mutations.disconnect() }
  }, [markMore, scenario, compact])
  const memoryLink: DockLink = { key: 'memory', icon: 'chip', label: 'GPU memory', value: memoryValue(memory), onOpen: () => openDrawer('memory') }
  const links = tab ? [...(tab.links ?? []), memoryLink] : []
  const floorLabelNow = floor === null ? 'All floors' : floorLabel(data.manifest.floors[floor])
  /** The compact floor selector's counts: none while they are the previous answer's (it has no room to say so). */
  const selectCounts = tab?.floorCounts && !tab.floorCounts.stale ? tab.floorCounts : null
  const rail = tab && <FloorRail floors={data.manifest.floors} floor={floor} counts={tab.floorCounts ?? null} onFloor={setFloor}
    note={tab.floorsNote} headless={compact} />
  const peeking = compact && peek && side === 'inspect'
  const sheetOpen = compact && (sheet !== null || (side !== null && !peeking))
  const escapeDock = () => {
    if (!inspectorOpening() && (dock || listReturn || listReturning.current)) closeDock()
    else escapeSelection()
  }
  // The inspector's List link: back to the results, and closing them later still returns focus to what opened them.
  const backToList = () => { setSheet(null); setDock({ kind: 'results' }) }
  return <LiveHost.Provider value={liveHost}><div className="demo-stage" data-scenario={scenario}>
    <div className="demo-work" data-side={side ?? undefined} data-compact={compact || undefined} hidden={!onBuilding}>
      {tab && !compact && <aside className="demo-dock" aria-label="Question and filters">
        <div className="demo-dock-scroll" ref={dockScroll} onScroll={markMore}>
          {tab.intro}
          <div className="demo-dock-controls">{tab.hud}</div>
          <DockFoot links={links} open={dock?.kind ?? null} source={tab.source} />
        </div>
      </aside>}
      <section className="demo-center" aria-label="Answer and 3D view" inert={sheetOpen || undefined}>
        {tab && compact && <div className="demo-compact-intro">{tab.intro}</div>}
        {tab?.answer && <div className="demo-answer-slot" data-skip-target tabIndex={-1}>{tab.answer}</div>}
        <div className="demo-viewport">
          <DemoScene bundleId={data.manifest.id} chunks={data.manifest.chunks} floors={data.manifest.floors} dataSteps={dataSteps}
            {...scene} floor={floor} reset={reset} entry={entry} entryOwned={Boolean(tab?.ownsEntryCamera)} onState={setSceneState} onPick={tab?.onPick ?? (() => {})} onBackground={tab?.onBackground ?? (() => {})}
            label={`Sixty5 3D view, ${floorLabelNow.toLowerCase()}. Use the results list to browse the same items by keyboard.`} />
          {tab && <div className="demo-scene-tools">
            <div className="demo-scene-tools-group">
              <InfoTip label="The building" side="below" trigger={<><Icon name="cube" />Sixty5</>}>
                <span className="fire-info-line">{buildingSentence}</span><span className="fire-info-line">{creditLine}</span>
              </InfoTip>
              {<label className="demo-floor-select">
                <span className="pe-sr">Floor</span>
                <select value={floor ?? ''} onChange={event => setFloor(event.target.value === '' ? null : Number(event.target.value))}>
                  <option value="">All floors{selectCounts ? ` · ${selectCounts.total.toLocaleString('en-US')}` : ''}</option>
                  {data.manifest.floors.map((item, index) => ({ item, index })).reverse().map(({ item, index }) =>
                    <option key={index} value={index}>{floorName(item)}{selectCounts ? ` · ${(selectCounts.counts[index] ?? 0).toLocaleString('en-US')}` : ''}</option>)}
                </select>
              </label>}
            </div>
            {sceneState === 'ready' && tab.sceneTools}
            {sceneState !== 'failed' && <button type="button" className="pe-btn demo-glass" data-size="compact"
              onClick={() => setReset(value => value + 1)} disabled={sceneState !== 'ready'}
              aria-keyshortcuts="F" title={sceneState === 'ready' ? 'Fit the view (F)' : 'Loading 3D view'}><Icon name="fit" />
              <span className="demo-fit-label">Fit view</span><kbd className="pe-key">F</kbd></button>}
          </div>}
          {sceneState !== 'failed' && tab?.sceneNote && <p className="demo-scene-note" role="status"><span>{tab.sceneNote.text}</span>
            <button type="button" className="pe-btn" data-size="compact" onClick={tab.sceneNote.onClear}>Clear step</button></p>}
          {sceneState !== 'failed' && tab?.legend && tab.legend.length > 0 && <ul className="demo-legend" aria-label="Key">
            {tab.legend.map(item => <li key={item.key}><i data-shape={item.shape ?? 'dot'} style={{ '--c': item.color } as CSSProperties} />{item.label}</li>)}
          </ul>}
        </div>
        {tab && peeking && tab.inspector && <div className="demo-peek" role="region" aria-label="Selection">
          <p><strong>{tab.inspector.title}</strong><span>Pick in the view, or open the details.</span></p>
          <button type="button" className="pe-btn" data-variant="primary" onClick={() => setPeek(false)}>Details</button>
          <button type="button" className="pe-btn" onClick={() => { setPeek(false); tab.inspector?.onClose() }}>Clear selection</button>
        </div>}
        {tab && compact && !peeking && <div className="demo-compact-bar" role="group" aria-label="Panels">
          <button type="button" className="pe-btn" onClick={() => { returnFocus.current = document.activeElement as HTMLElement; setDock(null); setSheet('controls') }}><Icon name="layers" />{tab.controlsLabel ?? 'Filters'}</button>
          <button type="button" className="pe-btn" onClick={() => { returnFocus.current = document.activeElement as HTMLElement; setDock(null); setSheet('floors') }}><Icon name="steps" />Floors</button>
          <button type="button" className="pe-btn" onClick={() => openDrawer('results')}><Icon name="list" />{tab.resultsLabel ?? (tab.resultsTitle || 'Results')}</button>
        </div>}
      </section>
      {tab && !compact && (side === null ? rail : <SideDock key={'side ' + scenario} side={side} tab={tab} dock={dock} memory={memory} fromResults={fromList} place={place} opener={invoker}
        onDock={openDrawer} onClose={closeDock} onBack={backToList} />)}
      {tab && compact && sheet !== null && <Sheet title={sheet === 'controls' ? tab.controlsLabel ?? 'Question and filters' : 'Floors'} scope={sheet === 'controls' ? tab.scope : undefined}
        onClose={() => { setSheet(null); restoreFocus() }} liveSlot={setLiveHost}>
        {sheet === 'controls' ? <>{tab.hud}<DockFoot links={links} open={null} source={tab.source} /></> : rail}
      </Sheet>}
      {tab && compact && sheet === null && side !== null && !peeking && <SideDock key={'sheet ' + scenario} side={side} tab={tab} dock={dock} memory={memory} fromResults={fromList} place={place} opener={invoker}
        onDock={openDrawer} onClose={closeDock} onBack={backToList} modal onEscape={escapeDock}
        onPeek={() => {
          setPeek(true)
          // The view comes into sight (at once under reduced motion) and focus waits on Details in the bar.
          requestAnimationFrame(() => {
            document.querySelector('.demo-viewport')?.scrollIntoView({ block: 'center', behavior: reducedMotion() ? 'instant' : 'smooth' })
            document.querySelector<HTMLElement>('.demo-peek .pe-btn[data-variant="primary"]')?.focus({ preventScroll: true })
          })
        }} liveSlot={setLiveHost} />}
    </div>
  </div></LiveHost.Provider>
}

/** The right-hand dock: results, the selected item, Explain, GPU memory or the model notes. Nonmodal on a desk, a
 *  modal bottom sheet on a phone. */
/** Where a task's results list stands, kept above the dock. */
type ListPlace = {
  /** The item last inspected: back on the list, its row gets focus. */
  inspected: string
  /** The row last focused in the list, and the list's scroll offset. */
  row: string
  scroll: number
  /** How the dock looked when it last unmounted: remounted across the phone breakpoint on the same view, it goes on
   *  where it was. */
  left?: { side: DrawerKind | 'inspect' | null; modal: boolean; focused: boolean }
}

function SideDock({ side, tab, dock, memory, fromResults, onDock, onClose, onBack, modal = false, onEscape, onPeek, place, opener, liveSlot }: {
  side: DrawerKind | 'inspect'; tab: TabOutput; dock: Dock | null; memory: MemoryState; fromResults: boolean
  onDock: OpenDrawer; onClose: () => void; onBack: () => void; modal?: boolean
  /** Modal only: Escape from anywhere inside (the topmost surface first). */
  onEscape?: () => void
  /** Modal only: fold the inspector into a bar to see the 3D view. */
  onPeek?: () => void
  /** Modal only: receives the sheet's slot for the answer's live regions (LiveHost). */
  liveSlot?: (element: HTMLElement | null) => void
  /** The task's list position: back from an inspector with nothing selected, the row of the item last inspected gets
   *  focus, else (beside the page) the control that opened the inspector (`opener`). */
  place: ListPlace
  opener?: RefObject<HTMLElement | null>
}) {
  const heading = useRef<HTMLHeadingElement>(null)
  const body = useRef<HTMLDivElement>(null)
  const sheet = useRef<HTMLElement>(null)
  const id = useId()
  const inspector = side === 'inspect' ? tab.inspector : null
  // The results keep their scroll position (in the task's place) while another view uses the same scroller; back on the
  // results, the selected row is in sight and has focus.
  const placeNow = useRef(place)
  placeNow.current = place
  // Null at first: a dock that mounts straight onto the results (back from an inspector) also finds its row.
  const lastSide = useRef<typeof side | null>(null)
  const rowFocused = useRef(false)
  /** The list came back without the inspected item (a floor or filter changed under it): focus stays on that control. */
  const focusStays = useRef(false)
  // Unmounting: remember the view, the layout and whether focus was inside, for a remount across the breakpoint.
  useLayoutEffect(() => () => {
    const active = document.activeElement
    placeNow.current.left = { side: lastSide.current, modal, focused: Boolean(active && body.current?.contains(active)) }
  }, [modal])
  useLayoutEffect(() => {
    const previous = lastSide.current
    lastSide.current = side
    // (A repeated run for the same view, as StrictMode does on mount, keeps what the first run decided.)
    if (previous === side || !body.current) return
    rowFocused.current = false
    focusStays.current = false
    const left = previous === null ? place.left : undefined
    place.left = undefined
    // The same view remounted across the phone breakpoint goes on where it was.
    const resumed = left !== undefined && left.side === side && left.modal !== modal
    // Back from an inspector: switched in place, or remounted after the inspector's sheet gave way to the 3D view.
    const fromInspector = previous === 'inspect' || (previous === null && left?.side === 'inspect')
    if (side !== 'results') { body.current.scrollTop = 0; return }
    body.current.scrollTop = previous === null && !resumed && !fromInspector ? 0 : place.scroll
    // Back from an inspector, the row of the item it showed, else (beside the page) its opener; resumed, the row that
    // had focus; otherwise the selected row.
    const key = fromInspector ? place.inspected : resumed && left.focused ? place.row : ''
    const back = fromInspector && !modal ? opener?.current ?? null : null
    const row = (key ? body.current.querySelector<HTMLElement>(`.demo-side-results li > button[data-key="${CSS.escape(key)}"]`) : null)
      ?? body.current.querySelector<HTMLElement>('.demo-side-results li > button[aria-pressed="true"]')
      ?? (back?.isConnected && back.getClientRects().length && !back.closest('[inert]') ? back : null)
    if (row) {
      row.scrollIntoView({ block: 'nearest' })
      row.focus({ preventScroll: true })
      rowFocused.current = true
      // A sheet that is still settling (just mounted, or the window just changed size) moves the row: reveal it again.
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (document.activeElement !== row) return
        row.scrollIntoView({ block: 'nearest' })
        revealBelowHeading(row)
      }))
    } else if (fromInspector) {
      // A different list now: from its top. Beside the page, the control that changed it keeps focus.
      body.current.scrollTop = 0
      const active = document.activeElement
      focusStays.current = !modal && Boolean(active && active !== document.body && !active.closest('.demo-side'))
    }
  }, [side])
  // The window changing size (a phone turned, a window narrowed) can push the focused row out of the scroller: keep it
  // in view.
  useEffect(() => {
    const scroller = body.current
    if (!scroller) return
    let frame = 0
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const active = document.activeElement as HTMLElement | null
        if (!active || active === scroller || !scroller.contains(active)) return
        active.scrollIntoView({ block: 'nearest' })
        if (active.matches('li > button')) revealBelowHeading(active)
      })
    })
    observer.observe(scroller)
    return () => { observer.disconnect(); cancelAnimationFrame(frame) }
  }, [])
  // A dock the user opened takes focus at its heading; an inspector opened by a button or from the list does too, one
  // opened by picking in the scene does not.
  useEffect(() => {
    if (rowFocused.current || focusStays.current) return
    const fromControl = Boolean(document.activeElement?.closest('.demo-answer-slot, .demo-side, .demo-dock'))
    if (side !== 'inspect' || fromResults || modal || fromControl) heading.current?.focus({ preventScroll: true })
    // Only when the dock's view changes.
  }, [side])
  useModal(modal ? sheet : { current: null })
  const title = inspector ? inspector.title : side === 'results' ? tab.resultsTitle || 'Results' : dockTitles[side as DrawerKind]
  const views: { kind: DrawerKind; label: string }[] = [
    { kind: 'results', label: tab.resultsLabel ?? (tab.resultsTitle || 'Results') }, { kind: 'explain', label: 'Explain' }, { kind: 'memory', label: 'Memory' },
    ...(tab.notes ? [{ kind: 'notes' as const, label: 'Notes' }] : []),
  ]
  const content = <>
    <header className="demo-side-head">
      <div className="demo-side-title">
        <h2 id={id} ref={heading} tabIndex={-1}>{title}</h2>
        {modal && tab.scope && <p className="demo-side-scope">{tab.scope}</p>}
      </div>
      {modal && inspector && onPeek && <button type="button" className="pe-btn" data-size="compact" onClick={onPeek}><Icon name="cube" />View in 3D</button>}
      <button type="button" className="pe-btn" data-variant="plain" data-icon-only aria-label={inspector ? 'Close the selection' : 'Close ' + title}
        title="Close (Esc)" onClick={inspector ? inspector.onClose : onClose}><Icon name="close" /></button>
    </header>
    {!inspector && <div className="demo-segmented demo-side-views" role="group" aria-label="Dock view">
      {views.map(view => <button key={view.kind} type="button" aria-pressed={side === view.kind} onClick={() => onDock(view.kind)}>{view.label}</button>)}
    </div>}
    {inspector && <div className="demo-side-steps">
      <button type="button" className="pe-btn" data-size="compact" onClick={() => (tab.stepItem ?? tab.step)(-1)}
        aria-keyshortcuts={tab.stepItem ? undefined : 'ArrowLeft'}><Icon name="chevronLeft" size={16} />Previous</button>
      <button type="button" className="pe-btn" data-size="compact" onClick={() => (tab.stepItem ?? tab.step)(1)}
        aria-keyshortcuts={tab.stepItem ? undefined : 'ArrowRight'}>Next<Icon name="chevronRight" size={16} /></button>
      {fromResults && <button type="button" className="demo-link demo-side-back" onClick={onBack}
        aria-label={'List of ' + (tab.resultsTitle || 'results').toLowerCase()} title={'Back to the ' + (tab.resultsTitle || 'results').toLowerCase()}>
        <Icon name="list" size={16} />List</button>}
    </div>}
    {side === 'results' && tab.resultsNote && <div className="demo-side-note">{tab.resultsNote}</div>}
    <div className="demo-side-body" ref={body} onKeyDown={rovingKeys}
      onFocus={event => { const key = (event.target as HTMLElement).closest('.demo-side-results li > button')?.getAttribute('data-key'); if (key) place.row = key }}
      onScroll={event => { if (side === 'results') place.scroll = event.currentTarget.scrollTop }}>
      {/* The list stays mounted under the inspector, so its scroll position survives a look at one item. */}
      <div className="demo-side-results" hidden={side !== 'results'}>{tab.results}</div>
      {inspector && inspector.body}
      {side === 'explain' && <ExplainPanel explanation={tab.explanation} section={dock?.section} key={dock?.section ?? ''} />}
      {side === 'memory' && <MemoryDetails memory={memory} />}
      {side === 'notes' && tab.notes}
    </div>
  </>
  return modal
    ? <div className="demo-sheet-backdrop" onClick={event => { if (event.target === event.currentTarget) (inspector ? inspector.onClose : onClose)() }}>
      <section className="demo-side demo-sheet" data-kind={side} role="dialog" aria-modal="true" aria-labelledby={id} ref={sheet}
        onKeyDown={event => {
          wrapTab(event)
          if (event.key === 'Escape' && !event.defaultPrevented && onEscape) { event.preventDefault(); event.stopPropagation(); onEscape() }
        }}>{content}<div className="demo-live-slot" ref={liveSlot} /></section>
    </div>
    : <aside className="demo-side" data-kind={side} aria-labelledby={id}>{content}</aside>
}

