import { useEffect, useState } from 'react'
import { lensPalette } from './theme'
import type { ReactNode } from 'react'
import type { Bundle, Cell, CellId, CompareStep, DirectionFilter, Discipline } from './ifcModel'
import { cellId, directionColor, labels, signalColors } from './ifcModel'
import { ms } from './IfcLive'
import type { PairHitsCell, PairRow } from './ifcPairHits'
import { rowHits, rowRays } from './ifcPairHits'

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
    treeLeaves: number
  }
  face: Runs
  pierce: Runs & {
    edgesTraced: number; rawHitCount: number
    /** a's edges against b's triangles, then b's against a's; recordings before 2026-12-09 lack them. */
    directionEdges?: [number, number]; traceDirectionsMs?: [number, number]
  }
}
export type Baselines = {
  bundleId: string; measuredAt: string; hardware: { gpu: string; cpu: string; threads: number }; cells: BaselineCell[]
}
/** TOUCH's work in one cell: per probe element (indexed by element id) and per candidate pair [a, b, crosses, triangle tests]. */
export type TouchWork = {
  a: Discipline; b: Discipline; treeSide: Discipline; probeSide: Discipline
  /** Box comparisons per probe element: finding its tree node, then leaf boxes and element boxes below it. */
  probe: { descentTests: number[]; leafTests: number[]; objectTests: number[] }
  candidates: [number, number, number, number][]
}
/** TOUCH finding candidates: an orange away from every discipline and signal colour. */
const findColor = '#f28a2e'
const systemColors = { pierce: signalColors.crossing, find: findColor, check: signalColors.candidate, face: '#93a7b0' }
/** Checked candidates: kept ones are crossings; dropped ones a neutral grey, as are Pierce's duplicate hits. */
export const droppedColor = lensPalette.dropped
/** Pierce's hits that only find a pair again: a ray crossing the same element again, or a further ray. */
const duplicateColors = { repeat: '#b8c5cb', further: '#5f707a' }

const count = (value: number) => value.toLocaleString('en-US')
const share = (part: number, whole: number) => Math.round(100 * part / Math.max(whole, 1)) + '%'

/** One row of TOUCH's check: what is kept (crossing purple) against what is dropped (grey). */
function FunnelRow({ label, kept, dropped, legend }: { label: string; kept: number; dropped: number; legend: ReactNode }) {
  return <div className="ifc-funnel-row">
    <span className="ifc-funnel-label">{label}</span>
    <div className="ifc-funnel-bar" role="img" aria-label={label + ': ' + count(kept) + ' kept, ' + count(dropped) + ' dropped'}>
      {kept > 0 && <span style={{ flex: kept, background: signalColors.crossing }} />}
      {dropped > 0 && <span style={{ flex: dropped, background: droppedColor }} />}
    </div>
    <p className="ifc-funnel-legend">{legend}</p>
  </div>
}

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

/**
 * Pierce's two ray directions with their measured times. Each card shows only the crossings its rays found, in that
 * direction's colour, as the Directions lens does; clicking it again shows both.
 */
function PierceSteps({ cell, direction, onDirection }: {
  cell: BaselineCell; direction: DirectionFilter; onDirection: (direction: DirectionFilter) => void
}) {
  const { pierce, a, b } = cell
  const times = pierce.traceDirectionsMs
  const card = (side: 'forward' | 'reverse', index: 0 | 1) => {
    const [from, to] = side === 'forward' ? [a, b] : [b, a]
    const edges = pierce.directionEdges?.[index]
    return <li><button aria-pressed={direction === side} onClick={() => onDirection(direction === side ? 'both' : side)}
      title={'Rays along the edges of ' + labels[from].toLowerCase() + ', tested against the triangles of ' + labels[to].toLowerCase()}>
      <small><i style={{ background: directionColor([a, b], side) }} /> {labels[from]} edges</small>
      <strong>{times ? ms(times[index]) : '–'}</strong>
      <span>{edges === undefined ? '' : count(edges) + ' rays '}→ {labels[to].toLowerCase()}</span></button></li>
  }
  return <>
    <ol className="ifc-steps ifc-compare-steps" data-system="pierce">{card('forward', 0)}{card('reverse', 1)}</ol>
    <p className="ifc-compare-note">{times && <>+ {ms(pierce.medianMs - times[0] - times[1])} estimating the result size and
      collecting the pairs · </>}no candidates, nothing to check</p>
  </>
}

/** A pair's or a join's hits: the first hit of each pair adds it, the rest find it again. */
export function HitsBar({ pairs, hits, rays, label }: { pairs: number; hits: number; rays: number; label: string }) {
  const parts = [
    { key: 'new', value: pairs, color: signalColors.crossing, name: pairs === 1 ? 'adds the pair' : 'add a pair',
      title: 'The first hit of each pair inserts it into the hash table' },
    { key: 'repeat', value: hits - rays, color: duplicateColors.repeat, name: 'same ray again',
      title: 'A ray that crosses the same element again: one ray reports every surface it passes' },
    { key: 'further', value: rays - pairs, color: duplicateColors.further, name: 'another ray',
      title: 'Another ray that finds a pair already in the hash table' },
  ]
  return <div className="ifc-hits">
    <div className="ifc-hits-bar" role="img" aria-label={label + ': ' + parts.map(part => count(part.value) + ' ' + part.name).join(', ')}>
      {parts.map(part => part.value > 0 && <span key={part.key} style={{ flex: part.value, background: part.color }} title={part.title} />)}
    </div>
    <ul className="ifc-hits-legend">{parts.map(part => <li key={part.key} title={part.title}>
      <i style={{ background: part.color }} /><strong>{count(part.value)}</strong> {part.name}</li>)}</ul>
  </div>
}

/** Pierce's work on one join, counted exactly (backend/ifc_pair_hits.py): rays, the rays that hit, their hits and the
 * pairs those hits find. */
function PierceWork({ work }: { work: PairHitsCell }) {
  return <section className="ifc-pierce-work" aria-label="Pierce's rays, hits and pairs">
    <ol className="ifc-flow">
      <li title="One ray per edge of both meshes"><strong>{count(work.raysTraced)}</strong><span>rays</span></li>
      <li title={count(work.raysHit) + ' rays cross at least one surface of the other side; ' + count(work.multiHitRays)
        + ' of them cross 2 or more (one ray reports every surface it passes, it is not traced again)'}>
        <strong>{count(work.raysHit)}</strong><span>hit</span><small>{count(work.multiHitRays)} hit 2+ times</small></li>
      <li><strong>{count(work.hits)}</strong><span>hits</span></li>
      <li><strong>{count(work.pairs)}</strong><span>pairs</span></li>
    </ol>
    <HitsBar pairs={work.pairs} hits={work.hits} rays={work.pairs + work.furtherRays} label="Pierce's hits on this join" />
    <p className="ifc-compare-note"><strong>{count(work.duplicates)}</strong> duplicates ({share(work.duplicates, work.hits)} of
      the hits): work that finds no new pair.</p>
  </section>
}

/** How the pair's rays hit it: one ray reports every surface it passes, so a ray can hit the same element again. */
function raysLine(rays: number, hits: number, multi: number, most: number) {
  const subject = rays === 1 ? '1 ray hits it' : count(rays) + ' rays hit it'
  if (!multi) return subject + (rays === 1 ? ' once.' : ', each once.')
  if (multi === rays && hits === 2 * rays) return subject + (rays === 1 ? ' twice.' : ', each twice.')
  if (multi === rays) return subject + ', each more than once (up to ' + most + ').'
  return subject + '; ' + count(multi) + ' of them more than once (up to ' + most + ').'
}

/** One pair in the inspect card, from Pierce's recorded hits: how many hits found it, and from how many rays. */
export function PairWork({ row }: { row: PairRow | null | undefined }) {
  if (row === undefined) return <p className="ifc-muted">Loading Pierce's hits…</p>
  if (row === null) return <p className="ifc-muted">Pierce's hits per pair are not recorded for this building.</p>
  const hits = rowHits(row)
  const rays = rowRays(row)
  return <>
    <p className="ifc-card-metric"><strong>{count(hits)}</strong> {hits === 1 ? 'hit' : 'hits'} → 1 pair</p>
    <HitsBar pairs={1} hits={hits} rays={rays} label="Pierce's hits on this pair" />
    <p className="ifc-muted">{raysLine(rays, hits, row[6], row[7])}</p>
  </>
}

export function ComparePanel({ bundle, cell, baselines, baselinesError, work, workError, step, onStep, pierceWork, direction,
  onDirection, directionStatus }: {
  bundle: Bundle; cell: Cell; baselines: Baselines | null | undefined; baselinesError: string
  work?: TouchWork; workError: string; step: CompareStep; onStep: (step: CompareStep) => void
  /** Pierce's recorded hits on this cell: undefined while loading, null if not recorded. */
  pierceWork: PairHitsCell | null | undefined
  /** Pierce's side shows directions like the Directions lens, with the same filter and measuring status. */
  direction: DirectionFilter; onDirection: (direction: DirectionFilter) => void; directionStatus: ReactNode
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
    <TimeBars cell={entry} />
    <div className="ifc-segmented" role="group" aria-label="System">
      <button aria-pressed={step !== 'pierce'} onClick={() => onStep(step === 'pierce' ? 'find' : step)}>TOUCH <small>CPU</small></button>
      <button aria-pressed={step === 'pierce'} onClick={() => onStep('pierce')}>Pierce <small>GPU</small></button>
    </div>
    {workError && <p className="ifc-error" role="alert">{workError}</p>}
    {step === 'pierce' ? <>
      <PierceSteps cell={entry} direction={direction} onDirection={onDirection} />
      {pierceWork ? <PierceWork work={pierceWork} /> : pierceWork === null && <p className="ifc-muted">Pierce's hits per pair are not
        recorded for this building yet. Run <code>python -m backend.ifc_pair_hits</code>.</p>}
      {directionStatus}
    </> : <>
      <ol className="ifc-steps ifc-compare-steps">
        <li><button aria-pressed={step === 'find'} onClick={() => onStep('find')}>
          <small>1 · Find candidates</small><strong>{ms(touch.filterMs)}</strong>
          <span>{count(boxes)} box comparisons → {count(touch.candidates)} candidates</span></button></li>
        <li><button aria-pressed={step === 'check'} onClick={() => onStep('check')}>
          <small>2 · Check them</small><strong>{ms(touch.refineMs)}</strong>
          <span>{count(triangles)} triangle tests → {count(touch.accepted)} pairs</span></button></li>
      </ol>
      {step === 'find' ? <p className="ifc-funnel-legend ifc-funnel-only">
        <span><i style={{ background: signalColors.candidate }} /><strong>{count(touch.candidates)}</strong> candidates: their bounding boxes overlap</span>
      </p> : <div className="ifc-funnel">
        <FunnelRow label="Candidates" kept={touch.accepted} dropped={rejected}
          legend={<><span><i style={{ background: signalColors.crossing }} /><strong>{count(touch.accepted)}</strong> cross</span>
            <span><i style={{ background: droppedColor }} /><strong>{count(rejected)}</strong> dropped ({share(rejected, touch.candidates)})</span></>} />
        <FunnelRow label="Triangle tests" kept={touch.acceptedTriangleTests} dropped={touch.rejectedTriangleTests}
          legend={<span><strong>{share(touch.rejectedTriangleTests, triangles)}</strong> spent on dropped candidates</span>} />
      </div>}
    </>}
    <details className="ifc-explain">
      <summary>How it works</summary>
      <dl className="ifc-methods">
        <dt>Pierce</dt><dd>our method, on the graphics card: no candidates, it traces rays along the model's edges.</dd>
        <dt>TOUCH</dt><dd>a published method from research, on the processor: first finds candidate pairs whose bounding
          boxes overlap, then checks each pair's triangles.</dd>
        <dt>Face</dt><dd>on the processor: tests triangles against triangles directly, without candidates.</dd>
      </dl>
      <p className="ifc-lens-copy">To find candidates, TOUCH puts the {count(bundle.elements[treeSide].length)} {tree} elements
        into {count(touch.treeLeaves)} small boxes and nests those in ever larger boxes. A {probe} element goes down as long
        as it fits inside one box and is compared with every small box below the point where it stops. Checking then
        tests each candidate pair one triangle at a time; a pair that never crosses costs every triangle
        ({share(touch.rejectedTriangleTests, triangles)} of them here).</p>
      <p className="ifc-lens-copy">Pierce has no candidate step: it traces each edge of both meshes once, as one of
        {' '}{count(pierce.edgesTraced)} rays on the graphics card's ray-tracing hardware. A ray reports every surface it
        crosses, so one ray can hit several times; it is not traced again. Each hit inserts its pair into a hash table:
        only a pair's first hit adds it, and the other {count(pierce.rawHitCount - entry.pairCount)} of
        the {count(pierce.rawHitCount)} hits are duplicates.</p>
      <p className="ifc-compare-note">Measured {baselines.measuredAt.slice(0, 10)}: TOUCH and Face on {baselines.hardware.threads} threads
        of the {baselines.hardware.cpu}, Pierce on the {baselines.hardware.gpu}. All three return the same {count(entry.pairCount)} pairs.
        TOUCH boxes up the {tree} elements, its faster choice here. Building those boxes
        ({ms(touch.treeBuildMedianMs + touch.objectTreesMedianMs)}) is not counted, just as Pierce's own setup is not.</p>
    </details>
  </>
}
