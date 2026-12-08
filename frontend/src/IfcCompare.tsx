import { useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import type { Bundle, Cell, CellId, CompareStep, Discipline, Element, Floor } from './ifcModel'
import { cellId, floorLabel, kindOf, labels, signalColors } from './ifcModel'
import { ms } from './IfcLive'

type Runs = { medianMs: number; runsMs: number[] }
/** One cell of the recorded comparison (backend/ifc_baselines.py). All counts are exact; times are measured medians. */
export type BaselineCell = {
  a: Discipline; b: Discipline; pairCount: number
  /** TOUCH builds its tree on `treeSide`; every `probeSide` element is then hung into that tree. */
  treeSide: Discipline; probeSide: Discipline
  touch: Runs & {
    /** Parts of the median run, so they add up to its query time. */
    filterMs: number; refineMs: number
    treeBuildMedianMs: number; objectTreesMedianMs: number
    candidates: number; accepted: number
    descentTests: number; leafTests: number; objectTests: number
    acceptedTriangleTests: number; rejectedTriangleTests: number
    treeHeight: number; treeLeaves: number
  }
  face: Runs
  pierce: Runs & { phasesMs: Record<string, number>; edgesTraced: number; rawHitCount: number }
}
export type Baselines = {
  bundleId: string; measuredAt: string; hardware: { gpu: string; cpu: string; threads: number }
  method: Record<string, string>; cells: BaselineCell[]
}
/** TOUCH's work in one cell: per probe element (indexed by element id) and per candidate pair [a, b, crosses, triangle tests]. */
export type TouchWork = {
  a: Discipline; b: Discipline; treeSide: Discipline; probeSide: Discipline; treeHeight: number
  /** Per probe element. It scans the `leafTests` leaves from `firstLeaf` on (depth-first order); -1 if it misses the tree. */
  probe: { level: number[]; descentTests: number[]; leafTests: number[]; objectTests: number[]; firstLeaf: number[] }
  /** TOUCH's leaf boxes [min x, y, z, max x, y, z] in depth-first order, and the leaf of each tree-side element. */
  tree: { leaves: number[][]; leafOf: number[] }
  candidates: [number, number, number, number][]
}
/** The leaf boxes one probe element was compared with, split by whether they hold one of its candidates. */
export type TouchScan = { key: string; scanned: Float32Array; hits: Float32Array }

/** TOUCH finding candidates: an orange away from every discipline and signal colour. */
export const findColor = '#f28a2e'
const systemColors = { pierce: signalColors.crossing, find: findColor, check: signalColors.candidate, face: '#93a7b0' }

const count = (value: number) => value.toLocaleString('en-US')
const share = (part: number, whole: number) => Math.round(100 * part / Math.max(whole, 1)) + '%'
export const boxTests = (work: TouchWork, id: number) =>
  work.probe.descentTests[id] + work.probe.leafTests[id] + work.probe.objectTests[id]

async function getJson<T>(url: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(typeof body.detail === 'string' ? body.detail : 'Comparison data is unavailable (HTTP ' + response.status + ').')
  return body as T
}

/** The recorded comparison for the bundle: undefined while loading, null before the first recording. */
export function useBaselines(bundleId: string | undefined) {
  const [baselines, setBaselines] = useState<Baselines | null>()
  const [error, setError] = useState('')
  useEffect(() => {
    if (!bundleId) return
    const abort = new AbortController()
    getJson<Baselines | null>('/api/ifc/' + bundleId + '/baselines', abort.signal)
      .then(result => { if (!abort.signal.aborted) setBaselines(result) })
      .catch(failure => { if (!abort.signal.aborted) setError(failure.message) })
    return () => abort.abort()
  }, [bundleId])
  return { baselines, error }
}

/** TOUCH's per-element and per-candidate work for one cell, fetched once per cell when `enabled`. */
export function useTouchWork(bundleId: string | undefined, cell: Cell | undefined, enabled: boolean) {
  const [work, setWork] = useState<Partial<Record<CellId, TouchWork>>>({})
  const [error, setError] = useState('')
  const id = cell ? cellId(cell.a, cell.b) : undefined
  const missing = Boolean(bundleId && cell && enabled && !work[id!])
  useEffect(() => {
    if (!missing || !bundleId || !cell) return
    const abort = new AbortController()
    setError('')
    getJson<TouchWork>('/api/ifc/' + bundleId + '/baselines/' + cell.a + '/' + cell.b, abort.signal)
      .then(result => { if (!abort.signal.aborted) setWork(previous => ({ ...previous, [cellId(cell.a, cell.b)]: result })) })
      .catch(failure => { if (!abort.signal.aborted) setError(failure.message) })
    return () => abort.abort()
  }, [missing, bundleId, cell])
  return { work: id ? work[id] : undefined, error }
}

/** The leaves one probe element was compared with; those holding a candidate partner become `hits`. */
export function touchScan(work: TouchWork, id: number): TouchScan & { leaves: number; hitLeaves: number } {
  const first = work.probe.firstLeaf[id]
  const size = first < 0 ? 0 : work.probe.leafTests[id]
  const treeIsA = work.treeSide === work.a
  const hit = new Set<number>()
  for (const [a, b] of work.candidates) {
    if ((treeIsA ? b : a) === id) hit.add(work.tree.leafOf[treeIsA ? a : b])
  }
  const scanned = new Float32Array((size - hit.size) * 6)
  const hits = new Float32Array(hit.size * 6)
  let s = 0
  let h = 0
  for (let leaf = first; leaf < first + size; leaf++) {
    if (hit.has(leaf)) { hits.set(work.tree.leaves[leaf], h); h += 6 } else { scanned.set(work.tree.leaves[leaf], s); s += 6 }
  }
  return { key: work.a + '-' + work.b + ':' + id, scanned, hits, leaves: size, hitLeaves: hit.size }
}

/** Query time of the three systems on one shared linear scale; TOUCH split into finding and checking candidates. */
function TimeBars({ cell }: { cell: BaselineCell }) {
  const scale = Math.max(cell.pierce.medianMs, cell.touch.medianMs, cell.face.medianMs)
  const width = (value: number) => Math.max(0.6, 100 * value / scale) + '%'
  const row = (name: string, total: number, bar: ReactNode, title: string) => <li title={title}>
    <span className="ifc-time-name">{name}</span>
    <span className="ifc-time-track">{bar}</span>
    <span className="ifc-time-value">{ms(total)}</span>
  </li>
  const spread = (runs: number[]) => 'runs ' + Math.min(...runs).toFixed(1) + '–' + Math.max(...runs).toFixed(1) + ' ms'
  return <ol className="ifc-times-chart" aria-label="Query time on this cell">
    {row('Pierce', cell.pierce.medianMs, <i style={{ width: width(cell.pierce.medianMs), background: systemColors.pierce }} />,
      'Pierce, GPU: ' + spread(cell.pierce.runsMs))}
    {row('TOUCH', cell.touch.medianMs, <>
      <i style={{ width: width(cell.touch.filterMs), background: systemColors.find }} />
      <i style={{ width: width(cell.touch.refineMs), background: systemColors.check }} />
    </>, 'TOUCH, CPU: finding candidates ' + ms(cell.touch.filterMs) + ', checking them ' + ms(cell.touch.refineMs) + ' · ' + spread(cell.touch.runsMs))}
    {row('Face', cell.face.medianMs, <i style={{ width: width(cell.face.medianMs), background: systemColors.face }} />,
      'Face, CPU: ' + spread(cell.face.runsMs))}
  </ol>
}

export function ComparePanel({ bundle, cell, baselines, baselinesError, work, workError, step, onStep, racing, onRace, onStopRace }: {
  bundle: Bundle; cell: Cell; baselines: Baselines | null | undefined; baselinesError: string
  work?: TouchWork; workError: string; step: CompareStep; onStep: (step: CompareStep) => void
  racing: boolean; onRace: () => void; onStopRace: () => void
}) {
  if (baselinesError) return <p className="ifc-error" role="alert">{baselinesError}</p>
  if (baselines === undefined) return <p className="ifc-muted">Loading the recorded comparison…</p>
  const entry = baselines?.cells.find(item => item.a === cell.a && item.b === cell.b)
  if (!baselines || !entry) return <p className="ifc-muted">Not recorded for this building yet. Run
    <code> python -m backend.ifc_baselines</code> to measure TOUCH, Face and Pierce on every cell.</p>
  const { touch, pierce, treeSide, probeSide } = entry
  const tree = labels[treeSide].toLowerCase()
  const probe = labels[probeSide].toLowerCase()
  const boxes = touch.descentTests + touch.leafTests + touch.objectTests
  const triangles = touch.acceptedTriangleTests + touch.rejectedTriangleTests
  const rejected = touch.candidates - touch.accepted
  return <>
    <div className="ifc-race-actions">
      <button className="ifc-primary ifc-race-start" disabled={!work} onClick={onRace}>
        {racing ? '↻ Race again' : '▶ Race'}</button>
      {racing && <button onClick={onStopRace}>End</button>}
    </div>
    <TimeBars cell={entry} />
    <div className="ifc-segmented" role="group" aria-label="System">
      <button aria-pressed={step !== 'pierce'} onClick={() => onStep(step === 'pierce' ? 'find' : step)}>TOUCH <small>CPU</small></button>
      <button aria-pressed={step === 'pierce'} onClick={() => onStep('pierce')}>Pierce <small>GPU</small></button>
    </div>
    {workError && <p className="ifc-error" role="alert">{workError}</p>}
    {step === 'pierce' ? null : <>
      <ol className="ifc-steps ifc-compare-steps">
        <li><button aria-pressed={step === 'find'} onClick={() => onStep('find')}>
          <small>1 · Find candidates</small><strong>{ms(touch.filterMs)}</strong>
          <span>{count(boxes)} box comparisons → {count(touch.candidates)} pairs</span></button></li>
        <li><button aria-pressed={step === 'check'} onClick={() => onStep('check')}>
          <small>2 · Check them</small><strong>{ms(touch.refineMs)}</strong>
          <span>{count(triangles)} triangle tests</span></button></li>
      </ol>
      {step === 'find' ? <>
        <div className="ifc-funnel">
          <div className="ifc-funnel-bar" aria-hidden="true"><span style={{ width: 100 * touch.accepted / Math.max(touch.candidates, 1) + '%' }} /></div>
          <div className="ifc-funnel-legend">
            <span data-kind="confirmed">{count(touch.accepted)} cross</span>
            <span data-kind="rejected">{count(rejected)} don't ({share(rejected, touch.candidates)})</span>
          </div>
        </div>
      </> : null}
    </>}
    <details className="ifc-explain">
      <summary>How it works</summary>
    <dl className="ifc-methods">
      <dt>Pierce</dt><dd>our method, on the graphics card: no candidates, it traces rays along the model's edges.</dd>
      <dt>TOUCH</dt><dd>a published method from research, on the processor: first finds candidate pairs whose bounding
        boxes overlap, then checks each pair's triangles.</dd>
      <dt>Face</dt><dd>on the processor: tests triangles against triangles directly, without candidates.</dd>
    </dl>
      <p className="ifc-lens-copy">Race plays both on the same slowed clock, TOUCH left and Pierce right. Click
        a {probe} element during the race: left, the boxes TOUCH compares it with; right, the rays Pierce traces for it.</p>
      <p className="ifc-lens-copy">To find candidates, TOUCH puts the {count(bundle.elements[treeSide].length)} {tree} elements
        into {count(touch.treeLeaves)} small boxes and nests those in ever larger boxes. A {probe} element goes down as long
        as it fits inside one box and is compared with every small box below the point where it stops. Checking then tests each candidate pair one triangle at a time; a pair that never crosses costs every
        triangle ({share(touch.rejectedTriangleTests, triangles)} of them here).</p>
      <p className="ifc-lens-copy">Pierce has no candidate step: it traces {count(pierce.edgesTraced)} rays, one per
        edge of both meshes, on the graphics card's ray-tracing hardware. Its {count(pierce.rawHitCount)} hits reduce to
        the {count(entry.pairCount)} crossing pairs.</p>
      <p className="ifc-compare-note">Measured {baselines.measuredAt.slice(0, 10)}: TOUCH and Face on {baselines.hardware.threads} threads
        of the {baselines.hardware.cpu}, Pierce on the {baselines.hardware.gpu}. All three return the same {count(entry.pairCount)} pairs.
        TOUCH boxes up the {tree} elements, its faster choice here. Building those boxes
        ({ms(touch.treeBuildMedianMs + touch.objectTreesMedianMs)}) is not counted, just as Pierce's own setup is not.
        In the race only the end times and TOUCH's switch from finding to checking are measured; the order
        within each step is illustrative.</p>
    </details>
  </>
}

/** Card for one probe element in TOUCH's find step: where it stops in the nested boxes and what that cost. */
export function ElementWorkCard({ element, work, hitLeaves, floors, zoom, onClose }: {
  element: Element; work: TouchWork
  /** Scanned leaves that hold one of its candidate partners. */
  hitLeaves: number
  floors: Floor[]; zoom: ReactNode; onClose: ReactNode
}) {
  const id = element.id
  const level = work.probe.level[id]
  const tests = boxTests(work, id)
  const own = useMemo(() => work.candidates.filter(entry => (work.probeSide === work.a ? entry[0] : entry[1]) === id), [work, id])
  const crossing = own.filter(entry => entry[2]).length
  const tree = labels[work.treeSide].toLowerCase()
  const leaves = work.probe.leafTests[id]
  const total = work.tree.leaves.length
  const floor = element.storey === undefined ? undefined : floors.find(item => Math.abs(item.elevation - element.storey!) < 0.05)
  return <div className="ifc-card" role="dialog" aria-label="Inspected element">
    <header>
      <div><h2>{kindOf(element)}</h2><p>{labels[work.probeSide]}{floor ? ' · ' + floorLabel(floor) : ''}</p></div>
      <div className="ifc-card-actions">{zoom}{onClose}</div>
    </header>
    <p className="ifc-card-metric"><strong>{count(tests)}</strong> box comparisons</p>
    {level < 0 ? <p className="ifc-muted">It lies outside every {tree} box, so TOUCH skips it after one comparison.</p> : <>
      <p className="ifc-muted">{level === 0 ? 'It already overlaps two boxes at the top'
        : level < work.treeHeight ? 'It fits inside one box for ' + (level === 1 ? 'one step' : level + ' steps') + ', then overlaps two'
          : 'It fits all the way down into one small box'}, so TOUCH compares it
        with {leaves === total ? 'all ' + count(total) : count(leaves) + ' of the ' + count(total)} small {tree} boxes
        (outlined). {count(hitLeaves)} of them hold one of its candidates (yellow).</p>
      <p className="ifc-muted">On top come {count(work.probe.objectTests[id])} comparisons with single {tree} elements in
        the boxes it overlaps, and {count(work.probe.descentTests[id])} on the way down.</p>
    </>}
    <p className="ifc-muted">{own.length ? count(own.length) + ' candidate ' + (own.length === 1 ? 'pair' : 'pairs') + ', ' + count(crossing) + ' of them cross.'
      : 'No candidate pairs.'}</p>
  </div>
}
