import { ExplorerHeader } from './ExplorerHeader'
import { useEffect, useMemo, useState } from 'react'
import { IfcScene } from './IfcScene'
import type { Presentation } from './IfcScene'
import { IfcLive } from './IfcLive'
import type { LiveRun } from './IfcLive'
import { directionColors, directionLabels } from './ifcCrossing'
import type { DirectionCounts } from './ifcCrossing'
import './ifc.css'

export type Discipline = 'structure' | 'ventilation' | 'electrical'
type Point = [number, number, number]
export type Element = { id: number; globalId: string; class: string; name: string; bounds: [Point, Point] }
export type Chunk = { file: string; discipline: Discipline; vertices: number; triangles: number; ranges: { id: number; first: number; count: number }[] }
export type Selection = { elements: [Discipline, Element][]; rejected: boolean; fit: boolean; started?: number }
export type Floor = { name: string; elevation: number; bounds: [number, number] }
type Pair = [number, number]
type Candidate = { pair: Pair; confirmed: boolean }
type Stage = Exclude<Presentation, 'plain'> | 'standard'
type Bundle = {
  id: string; source: string; attribution: string; predicate: string; region: [Point, Point] | null
  scope?: 'building'
  floors?: Floor[]
  inputs: { file: string; storey?: { name: string; elevation: number } }[]
  elements: Record<'structure' | 'ventilation', Element[]> & { electrical?: Element[] }
  floorCounts?: Record<'structure' | 'ventilation', number>
  exclusions: Partial<Record<Discipline, { globalId: string; name: string; reason: string }[]>>
  chunks: Chunk[]; pairCount: number; rejected: Pair[]; verified: boolean; demoReady: boolean
}
const disciplines = ['structure', 'ventilation'] as const
const labels = { structure: 'Structure', ventilation: 'Ventilation', electrical: 'Electrical' }
const allVisible = { structure: true, ventilation: true, electrical: true }
const pageSize = 50

async function get<T>(url: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal })
  const body = await response.json()
  if (!response.ok) throw new Error(typeof body.detail === 'string' ? body.detail : 'IFC pilot data is unavailable.')
  return body as T
}

function name(element: Element) {
  return element.name || element.class
}

function DirectionBadge({ counts }: { counts?: DirectionCounts }) {
  if (!counts) return null
  const total = counts.forward + counts.reverse
  const label = total
    ? directionLabels.forward + ' ' + counts.forward + ' · ' + directionLabels.reverse + ' ' + counts.reverse
    : 'No contact locations reconstructed'
  const split = total ? 100 * counts.forward / total + '%' : undefined
  const background = split ? `linear-gradient(to right, ${directionColors.forward} ${split}, ${directionColors.reverse} ${split})` : undefined
  return <span className="ifc-direction-badge" role="img" aria-label={label} title={label} style={{ background }} />
}

export function IfcPilot() {
  const [scope, setScope] = useState<'current' | 'building'>(
    new URLSearchParams(window.location.search).get('scope') === 'building' ? 'building' : 'current')
  return <IfcWorkspace key={scope} scope={scope} onScope={setScope} />
}

function IfcWorkspace({ scope, onScope }: { scope: 'current' | 'building'; onScope: (scope: 'current' | 'building') => void }) {
  const wholeBuilding = scope === 'building'
  const [bundle, setBundle] = useState<Bundle>()
  const [error, setError] = useState('')
  const [pairError, setPairError] = useState('')
  const [candidateError, setCandidateError] = useState('')
  const [page, setPage] = useState(0)
  const [pairs, setPairs] = useState<Pair[]>([])
  const [stage, setStage] = useState<Stage>('standard')
  const [candidates, setCandidates] = useState<Candidate[]>([])
  const [candidateTotal, setCandidateTotal] = useState<number>()
  const [directionCounts, setDirectionCounts] = useState<Record<string, DirectionCounts>>({})
  const [rejected, setRejected] = useState(false)
  const [active, setActive] = useState('')
  const [selection, setSelection] = useState<Selection>({ elements: [], rejected: false, fit: false })
  const [visible, setVisible] = useState(allVisible)
  const [reset, setReset] = useState(0)
  const [live, setLive] = useState<LiveRun>()
  const [electrical, setElectrical] = useState<LiveRun['scene']>(null)
  const [layerError, setLayerError] = useState('')
  const [floor, setFloor] = useState<number | null>(null)
  const [contactFloors, setContactFloors] = useState<number[]>([])
  const [opacity, setOpacity] = useState({ structure: wholeBuilding ? 0.23 : 1, ventilation: 1, electrical: 1 })
  const [search, setSearch] = useState('')
  const target = live?.discipline ?? 'ventilation'
  const showWalkthroughs = wholeBuilding && target === 'ventilation'
  const showingCandidates = stage === 'candidates'
  const refinement = stage === 'candidates' || stage === 'refined'
  const directionWalkthrough = stage === 'forward' || stage === 'reverse' || stage === 'combined'
  const presentation = showWalkthroughs ? stage === 'standard' ? 'combined' : stage : 'plain'
  const electricalElements = bundle?.elements.electrical ?? electrical?.elements
  const targetElements = target === 'electrical' ? electricalElements ?? [] : bundle?.elements.ventilation ?? []
  const chunks = useMemo(() => [...(bundle?.chunks ?? []), ...(electrical?.chunks ?? [])], [bundle, electrical])
  const total = live?.resultCount ?? bundle?.pairCount ?? 0
  const filtered = useMemo(() => {
    if (!live || !bundle) return []
    const term = search.trim().toLowerCase()
    if (!term) return live.pairs
    return live.pairs.filter(([a, b]) => [bundle.elements.structure[a], targetElements[b]].some(
      element => element && [element.name, element.class, element.globalId].some(value => value.toLowerCase().includes(term))))
  }, [live, bundle, targetElements, search])
  const pageTotal = showingCandidates ? candidateTotal ?? 0 : stage === 'refined'
    ? bundle?.pairCount ?? 0 : live ? filtered.length : total
  const pagePairs = useMemo(() => live && !refinement
    ? filtered.slice(page * pageSize, (page + 1) * pageSize) : pairs, [live, refinement, filtered, page, pairs])
  const directionPairs = useMemo((): [Element, Element][] => showWalkthroughs && bundle && !refinement
    ? pagePairs.map(([a, b]) => [bundle.elements.structure[a], bundle.elements.ventilation[b]]) : [],
  [showWalkthroughs, bundle, refinement, pagePairs])
  useEffect(() => {
    const abort = new AbortController()
    get<Bundle | null>('/api/ifc/' + scope, abort.signal).then(result => {
      if (abort.signal.aborted) return
      if (result) setBundle(result)
      else setError('The whole-building bundle is still being prepared. The one-floor preset is available.')
    }).catch(error => {
      if (!abort.signal.aborted) setError(error.message)
    })
    return () => abort.abort()
  }, [scope])
  useEffect(() => {
    if (!bundle || wholeBuilding) return
    const abort = new AbortController()
    get<LiveRun['scene']>('/api/ifc/' + bundle.id + '/electrical', abort.signal).then(scene => {
      if (!abort.signal.aborted) setElectrical(current => current ?? scene)
    }).catch(error => {
      if (!abort.signal.aborted) setLayerError(error.message)
    })
    return () => abort.abort()
  }, [bundle, wholeBuilding])
  useEffect(() => {
    if (!bundle || (live && !refinement) || showingCandidates) return
    const abort = new AbortController()
    setPairs([])
    setPairError('')
    get<{ pairs: Pair[] }>('/api/ifc/' + bundle.id + '/pairs?offset=' + page * pageSize + '&limit=' + pageSize,
      abort.signal).then(result => {
      if (!abort.signal.aborted) setPairs(result.pairs)
    }).catch(error => {
      if (!abort.signal.aborted) setPairError(error.message)
    })
    return () => abort.abort()
  }, [bundle, page, live, refinement, showingCandidates])
  useEffect(() => {
    if (!bundle || !showingCandidates) return
    const abort = new AbortController()
    setCandidates([])
    setCandidateError('')
    get<{ pairs: Candidate[]; total: number }>(
      '/api/ifc/' + bundle.id + '/ventilation/candidates?offset=' + page * pageSize + '&limit=' + pageSize,
      abort.signal,
    ).then(result => {
      if (!abort.signal.aborted) {
        setCandidates(result.pairs)
        setCandidateTotal(result.total)
      }
    }).catch(error => {
      if (!abort.signal.aborted) setCandidateError(error.message)
    })
    return () => abort.abort()
  }, [bundle, page, showingCandidates])

  function showLive(result?: LiveRun) {
    setLive(result)
    if (result?.scene) {
      const scene = result.scene
      setElectrical(previous => previous?.chunks[0]?.file === scene.chunks[0]?.file ? previous : scene)
      setLayerError('')
    }
    setPage(0)
    setStage('standard')
    setSearch('')
    setPairError('')
    showRejected(false)
  }

  function selectPair(pair: Pair, rejectedPair = rejected) {
    if (!bundle) return
    setActive(pair.join(':'))
    setVisible(previous => ({ ...previous, structure: true, [target]: true }))
    setContactFloors([])
    setSelection({
      elements: [['structure', bundle.elements.structure[pair[0]]], [target, targetElements[pair[1]]]],
      rejected: rejectedPair, fit: true, started: performance.now(),
    })
  }

  function openDirections() {
    if (refinement) {
      showRejected(false)
      setPage(0)
    } else if (selection.elements.length !== 2 && pagePairs.length) {
      const example = pagePairs.find(pair => {
        const counts = directionCounts[pair.join(':')]
        return counts && counts.forward > 0 && counts.reverse > 0
      })
      selectPair(example ?? pagePairs[0])
    }
    setStage('forward')
  }

  function openRefinement() {
    if (refinement) return
    showRejected(false)
    setPage(0)
    setStage('candidates')
  }

  function changeRefinementStage(next: 'candidates' | 'refined') {
    if (stage === next) return
    setPage(0)
    setStage(next)
  }

  function showCrossings() {
    if (refinement) {
      showRejected(false)
      setPage(0)
    }
    setStage('standard')
  }

  function showRejected(next: boolean) {
    setRejected(next)
    setActive('')
    setSelection({ elements: [], rejected: false, fit: false })
    setContactFloors([])
  }

  function chooseFloor(value: number | null) {
    showRejected(false)
    setFloor(value)
    setReset(previous => previous + 1)
  }

  const layers = electricalElements ? (['structure', 'ventilation', 'electrical'] as const) : disciplines

  return <main className={'ifc-pilot' + (wholeBuilding ? ' ifc-building' : '')}>
    <ExplorerHeader />
    <h1>Sixty5 IFC pilot</h1>
    <div className="ifc-controls" aria-label="Dataset scope">
      <button aria-pressed={wholeBuilding} onClick={() => onScope('building')}>Whole-building preset</button>
      <button aria-pressed={!wholeBuilding} onClick={() => onScope('current')}>One-floor preset</button>
    </div>
    {!bundle ? <p role="status">{error || 'Loading recorded experiment…'}</p> : <>
      <p>{wholeBuilding ? 'Whole-building query scope · ' + (bundle.floors?.length ?? 0) + ' sections'
        : bundle.inputs.flatMap(input => input.storey ? [input.storey.name + ' (' + input.storey.elevation.toFixed(2) + ' m)'] : []).join(' · ')}</p>
      <p><strong>{bundle.pairCount.toLocaleString()} surface crossings</strong> · {bundle.verified ? 'Object-pair verification passed' : 'Verification pending'} · Recorded GPU run</p>
      <IfcLive bundleId={bundle.id} scope={wholeBuilding ? 'Whole building' : 'One floor'} onResult={showLive} />
      <h2>{live ? 'Live' : 'Recorded'} structure × {labels[target].toLowerCase()} · {total} crossings</h2>
      {!bundle.demoReady && <p>This bundle lacks a crossing or rejected candidate for side-by-side inspection.</p>}
      {showWalkthroughs && <div className="ifc-controls" aria-label="Result view">
        <button aria-pressed={stage === 'standard'} onClick={showCrossings}>Surface crossings</button>
        <button aria-pressed={directionWalkthrough} onClick={openDirections}>Pierce directions walkthrough</button>
        <button aria-pressed={refinement} onClick={openRefinement}>Filter-and-refine walkthrough</button>
      </div>}
      <div className="ifc-layout">
        <section className="ifc-view" aria-label="Scene">
          <div className="ifc-controls">
            {layers.map(key => <div key={key} className="ifc-layer"><label><input type="checkbox" checked={visible[key]}
              onChange={event => setVisible({ ...visible, [key]: event.target.checked })} /> {labels[key]}</label>
              <input aria-label={labels[key] + ' opacity'} type="range" min="0.05" max="1" step="0.01" value={opacity[key]}
                onChange={event => setOpacity({ ...opacity, [key]: Number(event.target.value) })} />
            </div>)}
            {wholeBuilding && <>
              <label>Floor <select value={floor ?? ''} onChange={event => chooseFloor(event.target.value === '' ? null : Number(event.target.value))}>
                <option value="">Whole building</option>
                {bundle.floors?.map((item, index) => <option key={index} value={index}>{item.name} · {item.elevation.toFixed(2)} m</option>)}
              </select></label>
              <button onClick={() => chooseFloor(null)}>Whole building</button>
            </>}
            {!wholeBuilding && <button onClick={() => chooseFloor(null)}>Reset view</button>}
          </div>
          {layerError && <p role="alert">Electrical layer: {layerError}</p>}
          <IfcScene bundleId={bundle.id} chunks={chunks} selection={selection} visible={visible} reset={reset}
            floors={bundle.floors} floor={floor} opacity={opacity}
            presentation={presentation} directionPairs={directionPairs}
            onDirectionCounts={counts => setDirectionCounts(previous => ({ ...previous, ...counts }))}
            onContactFloors={(affected, activeFloor) => { setContactFloors(affected); setFloor(activeFloor) }}
            floorMin={bundle.elements.structure.reduce((low, element) => Math.min(low, element.bounds[0][2]), Infinity) - 0.1}
            floorMax={bundle.elements.structure.reduce((high, element) => Math.max(high, element.bounds[1][2]), -Infinity) + 0.1}
            onPick={(discipline, id) => {
              const element = discipline === 'electrical' ? electricalElements?.[id] : bundle.elements[discipline][id]
              if (!element) return
              setActive('')
              setContactFloors([])
              setSelection({ elements: [[discipline, element]], fit: false, rejected: false })
            }} />
          <small>{wholeBuilding ? 'Floor sections affect the view. Live queries cover the whole building.' : 'View clipped to the structural floor height.'}</small>
          {contactFloors.length > 1 && <div className="ifc-controls" aria-label="Crossing floors">
            {contactFloors.map(index => <button key={index} aria-pressed={floor === index}
              onClick={() => setFloor(index)}>{bundle.floors?.[index].name}</button>)}
          </div>}
          <div aria-live="polite" className="ifc-selection">
            {selection.elements.map(([discipline, element]) => <div key={discipline}>
              <strong>{labels[discipline]} · {name(element)}</strong>
              <small>{element.class} · {element.globalId}</small>
            </div>)}
          </div>
        </section>
        <section className="ifc-results" aria-label="Pairs">
          {directionWalkthrough && <div className="ifc-controls" aria-label="Pierce directions">
            <button aria-pressed={stage === 'forward'} onClick={() => setStage('forward')}>Structure → Ventilation</button>
            <button aria-pressed={stage === 'reverse'} onClick={() => setStage('reverse')}>Ventilation → Structure</button>
            <button aria-pressed={stage === 'combined'} onClick={() => setStage('combined')}>Combined</button>
          </div>}
          {refinement && <>
            <h3>Recorded filter and refine</h3>
            <p className="ifc-stage-counts">{candidateTotal?.toLocaleString() ?? '…'} box candidates
              {' → '}{bundle.pairCount.toLocaleString()} confirmed crossings</p>
            <div className="ifc-controls" aria-label="Filter and refine stages">
              <button aria-pressed={showingCandidates} onClick={() => changeRefinementStage('candidates')}>Bounding-box candidates</button>
              <button aria-pressed={stage === 'refined'} onClick={() => changeRefinementStage('refined')}>Confirmed crossings</button>
            </div>
            <p aria-live="polite">{showingCandidates
              ? active ? 'Boxes overlap. Choose Confirmed crossings to reveal the meshes.' : 'Select a pair to inspect its bounding boxes.'
              : active ? selection.rejected ? 'Boxes overlap · no surface crossing' : 'Surface crossing confirmed'
                : 'Select a confirmed pair to inspect its crossing.'}</p>
            {showingCandidates && bundle.rejected.length > 0 &&
              <button onClick={() => selectPair(bundle.rejected[0], true)}>Inspect a rejected candidate</button>}
          </>}
          {showWalkthroughs && !refinement && <div className="ifc-direction-legend">
            {(['forward', 'reverse'] as const).map(direction => <span key={direction}>
              <i style={{ backgroundColor: directionColors[direction] }} aria-hidden="true" />{directionLabels[direction]}
            </span>)}
            <small>Distinct contacts reconstructed from the displayed meshes.</small>
          </div>}
          <div className="ifc-controls">
            {!showWalkthroughs && <button aria-pressed={!rejected} onClick={() => showRejected(false)}>Surface crossings</button>}
            {target === 'ventilation' && !showWalkthroughs && <button aria-pressed={rejected} onClick={() => showRejected(true)}>Recorded rejected candidates</button>}
            {live && !rejected && !refinement && <input type="search" aria-label="Search live pairs" placeholder="Search name, class or IFC ID"
              value={search} onChange={event => { setSearch(event.target.value); setPage(0) }} />}
          </div>
          {(showingCandidates ? candidateError : pairError) && <p role="alert">{showingCandidates ? candidateError : pairError}</p>}
          {live && !refinement && total === 0 && <p>No surface crossings in this run.</p>}
          {live && !rejected && !refinement && search.trim() && <p>{pageTotal} of {total} crossings match.</p>}
          <ul>
            {(showingCandidates ? candidates : (rejected ? bundle.rejected : pagePairs)
              .map(pair => ({ pair, confirmed: !rejected }))).map(({ pair, confirmed }) => {
                const key = pair.join(':')
                return <li key={key}>
                  <button className="ifc-result-pair" aria-pressed={active === key} onClick={() => selectPair(pair, !confirmed)}>
                    <span>{name(bundle.elements.structure[pair[0]])}<br />{name(targetElements[pair[1]])}</span>
                    {showWalkthroughs && !refinement && <DirectionBadge counts={directionCounts[key]} />}
                  </button>
                </li>
              })}
          </ul>
          {!rejected && pageTotal > pageSize && <div className="ifc-controls">
            <button disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</button>
            <span>{page + 1} / {Math.ceil(pageTotal / pageSize)}</span>
            <button disabled={(page + 1) * pageSize >= pageTotal} onClick={() => setPage(page + 1)}>Next</button>
          </div>}
        </section>
      </div>
      <section className="ifc-audit" aria-label="Geometry audit">
        <h2>Geometry audit</h2>
        {layers.filter(key => bundle.elements[key]).map(key => <details key={key}>
          <summary>{labels[key]} · {bundle.elements[key]?.length.toLocaleString()} elements · {bundle.chunks.filter(chunk => chunk.discipline === key).reduce((total, chunk) => total + chunk.triangles, 0).toLocaleString()} triangles · {bundle.exclusions[key]?.length ?? 0} excluded</summary>
          {key !== 'electrical' && bundle.region && bundle.floorCounts && <p>{bundle.floorCounts[key] - bundle.elements[key].length} valid elements outside the selected region</p>}
          <ul>{bundle.exclusions[key]?.map(item => <li key={item.globalId}>{item.name || item.globalId} · {item.reason}</li>)}</ul>
        </details>)}
        <a href={bundle.source}>{bundle.attribution}</a>
      </section>
    </>}
  </main>
}
