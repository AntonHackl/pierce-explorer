// Inside Pierce (overhaul step 5): one pair in close-up, the rest of the building faded, and the join's direction
// split as the answer over the 3D view. Explanations sit behind (i); the rays come from /pair-hits (live, or a
// recording once one exists); TOUCH's candidate pairs can be laid over the scene, pairs against pairs.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Discipline, Element, Floor, Point } from '../ifcModel'
import { floorIndex, floorLabel, kindOf, labels, overlapCenter } from '../ifcModel'
import { describeError } from './client'
import type { Highlight, LayerStyle, Marker, Outline, Ray } from './DemoScene'
import type { Explanation } from './Explain'
import type { SourceChoice } from './LiveControls'
import { SourceToggle } from './LiveControls'
import { directionColors, usedColor } from './palette'
import type { Provenance } from './SourceTag'
import { SourceTag, dateOf } from './SourceTag'
import type { DemoData, DrawerKind, TabOutput } from './tab'
import { emptyScene } from './tab'
import type { PairHitsResponse, QueryRequest, QueryResponse } from './api'
import { ApiError, Flag, demoApi } from './api'
import { InfoTip, Placeholder, SourceDot } from './kit'
import { runningExample } from './example'

/** Which side's edges found a pair: A's only, B's only, or both (from the two single-direction runs). */
type Found = 'a' | 'both' | 'b'
type Filter = 'all' | Found
type Item = { key: string; a: Element; b: Element; found: Found | null; center: Point; floor: number | null; box: [Point, Point] }
type Result = { request: QueryRequest; response: QueryResponse }
type CellId = `${Discipline}-${Discipline}`
/** The recorded baselines of the demo bundle (GET /api/ifc/{bundle}/baselines, workstream E2); only what this tab shows. */
type Baselines = {
  measuredAt: string
  cells: { a: Discipline; b: Discipline; pairCount: number; treeSide: Discipline; touch: { candidates: number; accepted: number } }[]
}
/** TOUCH's candidate pairs in one cell (GET /api/ifc/{bundle}/baselines/{a}/{b}): [a id, b id, accepted, triangle tests]. */
type TouchWork = { a: Discipline; b: Discipline; treeSide: Discipline; candidates: [number, number, number, number][] }
type Want = { cell: CellId; key: string }

const count = (value: number) => value.toLocaleString('en-US')
const listLimit = 300
/** Traced edges that hit nothing, in the close-up: a neutral, so the hitting edges keep the direction colours. */
const missColor = '#5f6b77'
/** TOUCH's candidates: the ones whose triangles meet (aqua, the palette's slot 3) and the ones that don't (neutral). */
const touchColors = { cross: usedColor, miss: '#8a9aa2' }
const fabric: Discipline[] = ['structure', 'architecture']
const foundOf = (flags: number): Found | null =>
  flags & Flag.fromA ? flags & Flag.fromB ? 'both' : 'a' : flags & Flag.fromB ? 'b' : null

/** The example pairs, in their cell's (a, b) order: the running example (found only from the duct's edges) and a
 *  contrast pair found only from the wall's edges. Both bytes checked against the bundle's direction files. */
const examples: (Want & { label: string; found: Found })[] = [
  {
    cell: `${runningExample.host.discipline}-${runningExample.service.discipline}`,
    key: `${runningExample.host.id}:${runningExample.service.id}`, label: 'Slab × duct', found: 'b',
  },
  { cell: 'architecture-ventilation', key: '4208:5339', label: 'Wall × duct', found: 'a' },
]

function overlapBox(a: Element, b: Element, by: number): [Point, Point] {
  const low = [0, 1, 2].map(axis => Math.max(a.bounds[0][axis], b.bounds[0][axis]) - by) as Point
  const high = [0, 1, 2].map(axis => Math.min(a.bounds[1][axis], b.bounds[1][axis]) + by) as Point
  return [low, high]
}

function swatch(found: Found) {
  return found === 'both'
    ? `linear-gradient(90deg, ${directionColors.a} 50%, ${directionColors.b} 50%)`
    : directionColors[found]
}

/** Pairs found from both sides: the two direction colours in diagonal stripes. */
const stripes = `repeating-linear-gradient(135deg, ${directionColors.a} 0 5px, ${directionColors.b} 5px 10px)`

/** The recorded baselines, once per bundle; null when they are missing or unreadable. */
function useBaselines(bundleId: string, enabled: boolean) {
  const [baselines, setBaselines] = useState<Baselines | null>(null)
  const [asked, setAsked] = useState(false)
  useEffect(() => {
    if (!enabled || asked) return
    setAsked(true)
    fetch(`/api/ifc/${bundleId}/baselines`).then(response => response.ok ? response.json() : null)
      .then((value: Baselines | null) => setBaselines(value?.cells ? value : null)).catch(() => setBaselines(null))
  }, [bundleId, enabled, asked])
  return baselines
}

/** TOUCH's candidate pairs per cell, fetched once each when first shown; null while loading, 'missing' if not recorded. */
function useTouchCandidates(bundleId: string, cell: [Discipline, Discipline] | null, enabled: boolean) {
  const [work, setWork] = useState<Partial<Record<CellId, TouchWork | 'missing'>>>({})
  const id = cell ? `${cell[0]}-${cell[1]}` as CellId : null
  const have = id ? work[id] : undefined
  useEffect(() => {
    if (!enabled || !id || have !== undefined) return
    const abort = new AbortController()
    fetch(`/api/ifc/${bundleId}/baselines/${cell![0]}/${cell![1]}`, { signal: abort.signal })
      .then(response => response.ok ? response.json() : 'missing')
      .then((value: TouchWork | 'missing') => setWork(previous => ({ ...previous, [id]: value === 'missing' || !value?.candidates ? 'missing' : value })))
      .catch(() => { if (!abort.signal.aborted) setWork(previous => ({ ...previous, [id]: 'missing' })) })
    return () => abort.abort()
    // The cell is captured by its id.
  }, [bundleId, id, enabled, have])
  return have ?? null
}

/** The close-up of one pair: every traced edge and every hit, from /pair-hits (live, or replayed from a recording). */
function usePairHits(data: DemoData, pair: { key: string; a: Element; b: Element; cell: [Discipline, Discipline] } | null,
  source: SourceChoice['source'], enabled: boolean) {
  const [result, setResult] = useState<{ key: string; response: PairHitsResponse } | null>(null)
  const [error, setError] = useState<{ key: string; text: string; missing: boolean } | null>(null)
  const key = pair ? source + ':' + pair.key : ''
  useEffect(() => {
    if (!enabled || !pair || result?.key === key || error?.key === key) return
    let stopped = false
    const [da, db] = pair.cell
    data.queue.submit('Pair hits', signal => demoApi.pairHits({
      a: { discipline: da, id: pair.a.id }, b: { discipline: db, id: pair.b.id }, source,
    }, signal)).then(outcome => {
      if (stopped || outcome.superseded) return
      setResult({ key, response: outcome.value })
      setError(null)
    }).catch(failure => {
      if (!stopped) setError({ key, text: describeError(failure), missing: failure instanceof ApiError && failure.code === 'not_recorded' })
    })
    return () => { stopped = true }
    // The pair is captured by its key.
  }, [key, enabled, data.queue])
  return {
    response: result && result.key === key ? result.response : null,
    error: error && error.key === key ? error : null,
  }
}

function useQueryRun(data: DemoData, request: QueryRequest, enabled: boolean) {
  const [result, setResult] = useState<Result | null>(null)
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const key = JSON.stringify(request)
  useEffect(() => {
    if (!enabled) return
    if (result && JSON.stringify(result.request) === key) { setPending(false); return }
    let stopped = false
    setPending(true)
    data.queue.submit('Inside Pierce', signal => demoApi.query(request, signal)).then(outcome => {
      if (stopped || outcome.superseded) return
      setResult({ request, response: outcome.value })
      setError('')
      setPending(false)
    }).catch(failure => {
      if (stopped) return
      setError(describeError(failure))
      setPending(false)
    })
    return () => { stopped = true }
    // The request is captured by its JSON key.
  }, [key, enabled, data.queue])
  return { result, error, pending: pending && !error }
}

export function useInside(data: DemoData, live: SourceChoice, active: boolean, floor: number | null,
  openDrawer: (kind: DrawerKind) => void): TabOutput {
  const { manifest } = data
  const floors = manifest.floors
  const cells = manifest.cells
  const hasCell = (id: string) => cells.some(cell => cell.a + '-' + cell.b === id)
  const [cellId, setCellId] = useState<CellId>(hasCell(examples[0].cell) ? examples[0].cell : `${cells[0].a}-${cells[0].b}`)
  const [filter, setFilter] = useState<Filter>('all')
  const [selectedKey, setSelectedKey] = useState('')
  // The pair to select once its cell's answer is in: the running example on open, or a picked example.
  const [want, setWant] = useState<Want | null>(examples[0])
  const [focusAt, setFocusAt] = useState(0)
  const [closeUp, setCloseUp] = useState(false)
  const [showTouch, setShowTouch] = useState(false)
  const [directions, setDirections] = useState({ a: true, b: true })
  const cell = cells.find(item => item.a + '-' + item.b === cellId) ?? cells[0]

  // Sides in the stored cell's order, so the response's metrics and pairs need no swapping.
  const request = useMemo((): QueryRequest => ({ a: { discipline: cell.a }, b: { discipline: cell.b }, source: live.source }), [cell, live.source])
  const { result, error, pending } = useQueryRun(data, request, active && live.ready)
  const baselines = useBaselines(manifest.id, active)
  const response = result?.response
  const shownCell = result ? [result.request.a.discipline, result.request.b.discipline] as [Discipline, Discipline] : null
  const shownCellId = shownCell ? shownCell.join('-') as CellId : null
  const stale = pending || (result !== null && JSON.stringify(result.request) !== JSON.stringify(request))

  const items = useMemo((): Item[] => {
    if (!response || !shownCell) return []
    const [da, db] = shownCell
    return response.pairs.flatMap(([idA, idB, flags]) => {
      const a = manifest.elements[da]?.[idA]
      const b = manifest.elements[db]?.[idB]
      if (!a || !b) return []
      const center = overlapCenter(a, b)
      return [{ key: idA + ':' + idB, a, b, found: foundOf(flags), center, floor: floorIndex(floors, center[2]), box: overlapBox(a, b, 0.5) }]
    }).sort((x, y) => (x.floor ?? -1) - (y.floor ?? -1) || x.center[0] - y.center[0] || x.center[1] - y.center[1])
    // shownCell is derived from result.
  }, [response, manifest, floors, result])

  const filtered = useMemo(() => filter === 'all' ? items : items.filter(item => item.found === filter), [items, filter])
  const shown = useMemo(() => floor === null ? filtered : filtered.filter(item => item.floor === floor), [filtered, floor])
  const selected = items.find(item => item.key === selectedKey)

  const select = useCallback((item: Item | undefined) => {
    setSelectedKey(item?.key ?? '')
    if (item) setFocusAt(performance.now())
  }, [])

  useEffect(() => {
    if (want && shownCellId === want.cell && !stale) {
      const item = items.find(entry => entry.key === want.key)
      setWant(null)
      if (item) select(item)
    } else if (!want && selectedKey && !items.some(item => item.key === selectedKey)) setSelectedKey('')
  }, [items, selectedKey, want, shownCellId, stale, select])

  // Each tab opens on the whole building (DemoApp fits it on a tab switch); this one then flies back to its pair.
  const wasActive = useRef(active)
  useEffect(() => {
    const became = active && !wasActive.current
    wasActive.current = active
    if (!became || !selectedKey) return
    const timer = window.setTimeout(() => setFocusAt(performance.now()), 80)
    return () => window.clearTimeout(timer)
  }, [active, selectedKey])

  const pickExample = (example: Want) => {
    setFilter('all')
    setSelectedKey('')
    if (example.cell !== cellId) setCellId(example.cell)
    setWant(example)
  }

  const closeUpPair = selected && shownCell ? { key: shownCell.join('-') + ':' + selected.key, a: selected.a, b: selected.b, cell: shownCell } : null
  const hitsWanted = closeUp && live.ready
  const hits = usePairHits(data, closeUpPair, live.source, active && hitsWanted)
  const closeUpShown = hitsWanted ? hits.response : null

  const touchWork = useTouchCandidates(manifest.id, shownCell, active && showTouch)
  const touchSummary = baselines && shownCell ? baselines.cells.find(item => item.a === shownCell[0] && item.b === shownCell[1]) ?? null : null
  const touchCandidates = useMemo(() => {
    if (!showTouch || !touchWork || touchWork === 'missing' || !shownCell || touchWork.a !== shownCell[0] || touchWork.b !== shownCell[1]) return null
    const [da, db] = shownCell
    return touchWork.candidates.flatMap(([idA, idB, accepted]) => {
      const a = manifest.elements[da]?.[idA]
      const b = manifest.elements[db]?.[idB]
      return a && b ? [{ key: 'touch ' + idA + ':' + idB, position: overlapCenter(a, b), cross: accepted > 0 }] : []
    })
    // shownCell is derived from result.
  }, [showTouch, touchWork, manifest, result])

  const step = useCallback((delta: number) => {
    if (!shown.length) return
    const index = shown.findIndex(item => item.key === selectedKey)
    select(shown[index < 0 ? delta > 0 ? 0 : shown.length - 1 : (index + delta + shown.length) % shown.length])
  }, [shown, selectedKey, select])

  const provenance: Provenance = response?.source === 'live' ? { kind: 'live' } : { kind: 'recorded', date: dateOf(response?.recordedAt ?? undefined) }

  const scene = useMemo((): TabOutput['scene'] => {
    const layers: Record<Discipline, LayerStyle> = {
      structure: { visible: true, opacity: 0.06 }, architecture: { visible: true, opacity: 0.04 },
      ventilation: { visible: false, opacity: 1 }, plumbing: { visible: false, opacity: 1 }, electrical: { visible: false, opacity: 1 },
    }
    if (!shownCell) return { ...emptyScene, layers }
    const [da, db] = shownCell
    // One pair selected: the building fades further and the pair stands alone; a fabric side is drawn translucent
    // so the service it holds stays visible through it.
    layers[da] = { visible: true, opacity: selected ? 0.03 : 0.18 }
    layers[db] = { visible: true, opacity: selected ? 0.05 : 0.3 }
    if (selected) for (const discipline of fabric) if (discipline !== da && discipline !== db) layers[discipline] = { visible: true, opacity: 0.025 }
    const highlights: Highlight[] = selected ? [
      { key: 'selected a', color: directionColors.a, opacity: fabric.includes(da) ? 0.12 : 1, elements: [[da, selected.a.id]] },
      { key: 'selected b', color: directionColors.b, opacity: fabric.includes(db) ? 0.12 : 1, elements: [[db, selected.b.id]] },
    ] : []
    const outlines: Outline[] = selected ? [{ key: 'overlap', box: overlapBox(selected.a, selected.b, 0.05), color: '#e6eef0', opacity: 0.55 }] : []
    if (closeUpShown && selected) {
      // The rays: the pair's surfaces fainter, every traced edge as a line (grey when it hits nothing), the hits as dots.
      for (const highlight of highlights) highlight.opacity = 0.2
      const hitEdges = { a: new Set<number>(), b: new Set<number>() }
      for (const hit of closeUpShown.hits) hitEdges[hit.from].add(hit.edge)
      const rays: Ray[] = (['a', 'b'] as const).filter(side => directions[side]).flatMap(side =>
        closeUpShown.rays[side].map(([edge, x0, y0, z0, x1, y1, z1]) => ({
          from: [x0, y0, z0] as Point, to: [x1, y1, z1] as Point,
          color: hitEdges[side].has(edge) ? directionColors[side] : missColor,
        })))
      const markers: Marker[] = closeUpShown.hits.flatMap((hit, index) => hit.point && directions[hit.from]
        ? [{ key: 'hit ' + index, position: hit.point, color: directionColors[hit.from] }] : [])
      return { ...emptyScene, layers, highlights, outlines, markers, rays, activeKey: '', focus: { box: selected.box, at: focusAt } }
    }
    const markers: Marker[] = touchCandidates
      ? touchCandidates.map(item => ({ key: item.key, position: item.position, color: item.cross ? touchColors.cross : touchColors.miss }))
      : filtered.map(item => ({
        key: item.key, position: item.center,
        color: item.found === 'b' ? directionColors.b : directionColors.a,
        split: item.found === 'both' ? directionColors.b : undefined,
      }))
    return {
      ...emptyScene, layers, highlights, outlines, markers, activeKey: touchCandidates ? '' : selectedKey,
      focus: selected ? { box: selected.box, at: focusAt } : null,
    }
    // shownCell is derived from result.
  }, [result, filtered, selected, selectedKey, focusAt, closeUpShown, directions, touchCandidates])

  const metrics = response?.metrics
  const explanation: Explanation | null = response && shownCell ? {
    title: `Overlap of ${labels[shownCell[0]]} and ${labels[shownCell[1]]}`, source: response.source, provenance,
    steps: [{
      label: `overlap(${shownCell[0]}, ${shownCell[1]})`, kind: 'pierce', pairs: response.counts.total,
      ms: metrics?.queryMs ?? null, masksAppliedBy: metrics?.masksAppliedBy ?? undefined,
      cells: [{ a: shownCell[0], b: shownCell[1], metrics: metrics ?? null }],
    }],
    notes: [
      'The timed query traces both directions in one run. Which side’s edges found each pair comes from two extra single-direction runs that are never timed'
        + (response.source === 'live' ? ', run after the timed query.' : '; replay serves the bits those runs recorded.'),
    ],
    backendMs: metrics?.backendMs, query: response.query,
    backendLabel: response.source === 'live'
      ? 'The whole request on the server, including the warm-up, the timed passes and the two direction runs'
      : 'The whole request on the server (reading the recorded pairs and bits)',
    livePairsEqualRecorded: response.source === 'live' ? response.livePairsEqualRecorded ?? undefined : undefined,
    warmup: metrics?.warmup ?? null,
  } : null

  const counts = response?.counts
  const [nameA, nameB] = shownCell ? [labels[shownCell[0]], labels[shownCell[1]]] : [labels[cell.a], labels[cell.b]]
  const hud = <>
    <section className="demo-panel" aria-label="Inside Pierce">
      <p className="demo-eyebrow">Inside Pierce <InfoTip label="How Pierce finds a pair">
        <p>Two surfaces overlap where an edge of one crosses a face of the other. Pierce traces a ray along every
          triangle edge of one side against the other side’s triangles on the GPU, and then the other way round.</p>
        <p>The dots in the building are the pairs of this join, coloured by whose edges found them.</p>
      </InfoTip></p>
      <div className="demo-params demo-inside-params">
        <select className="demo-select" value={cellId} aria-label="Join" onChange={event => {
          setCellId(event.target.value as CellId)
          setFilter('all')
          setSelectedKey('')
          setWant(null)
        }}>
          {cells.map(item => <option key={item.a + item.b} value={item.a + '-' + item.b}>{labels[item.a]} × {labels[item.b]}</option>)}
        </select>
        <SourceToggle choice={live} liveTitle="Runs the join on the GPU now, timed, then the two untimed single-direction runs." />
      </div>
    </section>
    {response && shownCell && <section className="demo-panel" aria-label="One pair">
      <div className="demo-chips" role="group" aria-label="Example pair">
        {examples.filter(example => hasCell(example.cell)).map(example => {
          const on = shownCellId === example.cell && selectedKey === example.key
          return <button key={example.key} type="button" className="demo-chip" aria-pressed={on} onClick={() => pickExample(example)}
            title={example.found === 'b' ? 'Found only from the duct’s edges' : 'Found only from the wall’s edges'}>
            <i className="demo-swatch" style={{ background: swatch(example.found) }} />{example.label}</button>
        })}
      </div>
      {selected ? <PairLine item={selected} nameA={nameA} nameB={nameB} /> : <p className="demo-muted">Click a dot for one pair.</p>}
      <div className="demo-actions">
        <button type="button" className={closeUp ? 'demo-button' : 'demo-ghost'} aria-pressed={closeUp} disabled={!selected}
          onClick={() => setCloseUp(value => !value)}>Rays</button>
        <button type="button" className={showTouch ? 'demo-button' : 'demo-ghost'} aria-pressed={showTouch}
          onClick={() => setShowTouch(value => !value)}>TOUCH’s candidates</button>
      </div>
      {closeUp && selected && <RaysStatus live={live} hits={hits} shown={closeUpShown} nameA={nameA} nameB={nameB}
        directions={directions} onDirection={side => setDirections(previous => ({ ...previous, [side]: !previous[side] }))} />}
      {showTouch && <TouchCandidates summary={touchSummary} work={touchWork} candidates={touchCandidates} baselines={baselines}
        pairs={counts?.total ?? null} provenance={provenance} rays={Boolean(closeUpShown)} />}
    </section>}
  </>

  const answer = error ? <section className="demo-answer"><p className="demo-error" role="alert">{error}</p></section>
    : !response || !counts || !shownCell ? <section className="demo-answer" data-pending><p className="demo-muted">Asking Pierce…</p></section>
      : <section className="demo-answer demo-inside-answer" aria-live="polite" aria-busy={stale || undefined} data-pending={stale || undefined}>
        <p className="demo-answer-main"><strong>{count(counts.total)}</strong> <span>pairs</span>
          <SourceDot source={provenance} />
          {counts.fromAOnly !== null && counts.fromBOnly !== null && <InfoTip label="Why both directions">
            <p>Tracing only {nameA.toLowerCase()}’s edges would miss <strong>{count(counts.fromBOnly)}</strong> of these
              {' '}{count(counts.total)} pairs; tracing only {nameB.toLowerCase()}’s edges would miss <strong>{count(counts.fromAOnly)}</strong>.</p>
            <p>The timed query traces both directions in one run. Which side’s edges found each pair comes from two extra
              single-direction runs that are never timed.</p>
            <p>{provenanceLine(provenance)}</p>
          </InfoTip>}
        </p>
        {counts.fromAOnly === null || counts.fromBOnly === null || counts.both === null
          ? <p className="demo-muted">No direction bits for this answer.</p>
          : <DirectionSplit nameA={nameA} nameB={nameB} counts={{ a: counts.fromAOnly, both: counts.both, b: counts.fromBOnly }}
            filter={filter} onFilter={setFilter} />}
        {floor !== null && <p className="demo-answer-sub">{count(shown.length)} on {floorLabel(floors[floor])}</p>}
        <div className="demo-answer-actions">
          <button type="button" className="demo-ghost demo-small" onClick={() => openDrawer('results')}>List</button>
          <button type="button" className="demo-ghost demo-small" onClick={() => openDrawer('explain')}>Explain</button>
        </div>
      </section>

  const results = <PairList items={shown} total={filtered.length} floors={floors} floor={floor} selectedKey={selectedKey}
    nameA={nameA} nameB={nameB} onSelect={select} ready={Boolean(response)} />

  return {
    scene, hud, answer, results, explanation, step, resultsTitle: 'Pairs',
    onPick: key => select(items.find(item => item.key === key)),
    onBackground: () => { setSelectedKey(''); setCloseUp(false) },
  }
}

const provenanceLine = (source: Provenance) => source.kind === 'live' ? 'Pierce, live on the GPU now.'
  : source.kind === 'recorded' ? `Pierce, recorded ${source.date}.` : ''

/** Under the pair, once its rays are asked for: a placeholder until a recording exists, else a toggle per direction. */
function RaysStatus({ live, hits, shown, nameA, nameB, directions, onDirection }: {
  live: SourceChoice; hits: ReturnType<typeof usePairHits>; shown: PairHitsResponse | null; nameA: string; nameB: string
  directions: { a: boolean; b: boolean }; onDirection: (side: 'a' | 'b') => void
}) {
  if (!live.ready) return <p className="demo-muted">Waiting for the GPU…</p>
  if (hits.error) return hits.error.missing
    ? <p className="demo-inside-placeholder"><Placeholder what="the rays and hits of this pair (/pair-hits)" /></p>
    : <p className="demo-error" role="alert">{hits.error.text}</p>
  if (!shown) return <p className="demo-muted">Tracing this pair…</p>
  return <CloseUp response={shown} nameA={nameA} nameB={nameB} directions={directions} onDirection={onDirection} />
}

/** What the close-up shows: per side, the traced edges and the hits; a toggle per direction. */
function CloseUp({ response, nameA, nameB, directions, onDirection }: {
  response: PairHitsResponse; nameA: string; nameB: string; directions: { a: boolean; b: boolean }; onDirection: (side: 'a' | 'b') => void
}) {
  const source: Provenance = response.source === 'live' ? { kind: 'live' }
    : { kind: 'recorded', date: dateOf(response.recordedAt) }
  if (!response.found) return <p className="demo-muted">The join does not find this pair, so no ray hits. <SourceDot source={source} /></p>
  const sides = (['a', 'b'] as const).map(side => {
    const hits = response.hits.filter(hit => hit.from === side)
    return { side, name: side === 'a' ? nameA : nameB, rays: response.rays[side].length,
      edges: new Set(hits.map(hit => hit.edge)).size, hits: side === 'a' ? response.counts.fromA : response.counts.fromB }
  })
  return <div className="demo-inside-rays">
    <div className="demo-split-legend" role="group" aria-label="Show the rays of">
      {sides.map(item => <button key={item.side} type="button" aria-pressed={directions[item.side]} onClick={() => onDirection(item.side)}
        title={`${item.name}’s edges: ${count(item.rays)} traced, ${count(item.edges)} hit`}>
        <i className="demo-swatch" style={{ background: directionColors[item.side] }} />
        <span>{item.name}’s edges</span>
        <strong>{count(item.hits)} {item.hits === 1 ? 'hit' : 'hits'}</strong>
      </button>)}
    </div>
    <p className="demo-caption">Lines: traced edges · dots: hits <SourceDot source={source} /> <InfoTip label="About the rays">
      <p>Every traced edge is a line, grey where it hits nothing; each dot is a hit.</p>
      {sides.map(item => <p key={item.side}>{item.name}’s edges: {count(item.rays)} traced, {count(item.edges)} hit.</p>)}
      {response.truncated && <p>The first {count(response.limit)} of {count(response.hitCount)} hits are drawn.</p>}
      <p>This run traces only these two elements and writes every hit, so it is not timed as a join.</p>
    </InfoTip></p>
  </div>
}

/** TOUCH's candidate pairs for the shown cell, drawn as dots in place of Pierce's: pairs against pairs, no ratio. */
function TouchCandidates({ summary, work, candidates, baselines, pairs, provenance, rays }: {
  summary: Baselines['cells'][number] | null; work: TouchWork | 'missing' | null
  candidates: { cross: boolean }[] | null; baselines: Baselines | null; pairs: number | null; provenance: Provenance; rays: boolean
}) {
  if (work === 'missing' || (baselines && !summary)) return <p className="demo-inside-placeholder">
    <Placeholder what="TOUCH’s candidate pairs for this join" /></p>
  if (!candidates) return <p className="demo-muted">Loading TOUCH’s candidates…</p>
  const cross = candidates.filter(item => item.cross).length
  const miss = candidates.length - cross
  const touch: Provenance = { kind: 'baseline', system: 'TOUCH', date: dateOf(baselines?.measuredAt) }
  return <div className="demo-inside-touch">
    <p className="demo-inside-touch-line">
      <span><i className="demo-swatch" style={{ background: touchColors.cross }} /><strong>{count(cross)}</strong> cross</span>
      <span><i className="demo-swatch" style={{ background: touchColors.miss }} /><strong>{count(miss)}</strong> don’t
        {candidates.length > 0 && <> ({Math.round(100 * miss / candidates.length)}%)</>}</span>
      <SourceDot source={touch} />
      <InfoTip label="TOUCH’s candidates">
        <p>TOUCH builds a tree on {summary ? labels[summary.treeSide].toLowerCase() : 'one side'}, proposes the pairs whose
          boxes meet as candidates, then tests their triangles. Each dot is one candidate pair; the ones that don’t cross
          are work Pierce never does: it has no candidates, each of its pairs comes from a ray hit.</p>
        <p>TOUCH: {count(candidates.length)} candidate pairs, recorded {touch.kind === 'baseline' ? touch.date : ''}.
          {pairs !== null && <> Pierce: {count(pairs)} pairs ({provenanceLine(provenance).replace(/\.$/, '')}).</>}</p>
      </InfoTip>
    </p>
    {rays && <p className="demo-muted">Hide the rays to see the candidates.</p>}
  </div>
}

const foundText = (found: Found | null, nameA: string, nameB: string) =>
  found === 'both' ? 'both sides' : found === 'a' ? nameA.toLowerCase() + '’s edges only'
    : found === 'b' ? nameB.toLowerCase() + '’s edges only' : 'no direction recorded'

function PairLine({ item, nameA, nameB }: { item: Item; nameA: string; nameB: string }) {
  return <p className="demo-pair-line" title={`${item.a.name} × ${item.b.name}`}>
    {item.found && <i className="demo-swatch" style={{ background: swatch(item.found) }} />}
    <span><strong>{kindOf(item.a)} × {kindOf(item.b)}</strong>: {foundText(item.found, nameA, nameB)}</span>
  </p>
}

/** One bar split by direction, with its legend as the filter. Counts only: no shares, no second scale. */
function DirectionSplit({ nameA, nameB, counts, filter, onFilter }: {
  nameA: string; nameB: string; counts: Record<Found, number>; filter: Filter; onFilter: (filter: Filter) => void
}) {
  const parts: { found: Found; label: string }[] = [
    { found: 'a', label: nameA + '’s edges' }, { found: 'both', label: 'Both' }, { found: 'b', label: nameB + '’s edges' },
  ]
  return <figure className="demo-split demo-inside-split" aria-label="Pairs by the side whose edges found them">
    <div className="demo-split-bar" role="img" aria-label={parts.map(part => `${part.label}: ${count(counts[part.found])}`).join(', ')}>
      {parts.map(part => counts[part.found] > 0 && <i key={part.found} data-found={part.found} title={`${part.label}: ${count(counts[part.found])}`}
        style={{ flexGrow: counts[part.found], background: part.found === 'both' ? stripes : directionColors[part.found] }} />)}
    </div>
    <div className="demo-split-legend" role="group" aria-label="Show pairs found by">
      {parts.map(part => <button key={part.found} type="button" aria-pressed={filter === part.found}
        title={part.found === 'both' ? 'Found from both sides’ edges' : `Found only from ${part.label.toLowerCase()}`}
        onClick={() => onFilter(filter === part.found ? 'all' : part.found)}>
        <i className="demo-swatch" style={{ background: swatch(part.found) }} />
        <span>{part.found === 'both' ? part.label : 'only ' + part.label.toLowerCase()}</span><strong>{count(counts[part.found])}</strong>
      </button>)}
    </div>
  </figure>
}

function PairList({ items, total, floors, floor, selectedKey, nameA, nameB, onSelect, ready }: {
  items: Item[]; total: number; floors: Floor[]; floor: number | null; selectedKey: string
  nameA: string; nameB: string; onSelect: (item: Item) => void; ready: boolean
}) {
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => {
    list.current?.querySelector('li button[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [selectedKey])
  // The selected pair stays in the list even when it lies past the limit.
  const visible = useMemo(() => {
    const head = items.slice(0, listLimit)
    const chosen = items.find(item => item.key === selectedKey)
    return chosen && !head.includes(chosen) ? [...head, chosen] : head
  }, [items, selectedKey])
  const groups = useMemo(() => {
    const byFloor = new Map<number | null, Item[]>()
    for (const item of visible) byFloor.set(item.floor, [...(byFloor.get(item.floor) ?? []), item])
    return [...byFloor]
  }, [visible])
  if (!ready) return <p className="demo-muted">No result yet.</p>
  return <div className="demo-results" ref={list}>
    <p className="demo-muted">
      {count(items.length)}{floor !== null ? ' of ' + count(total) : ''} pairs{floor !== null ? ' on ' + floorLabel(floors[floor]) : ''}
      {items.length > listLimit ? `; the first ${listLimit} are listed. Pick a floor or a direction to narrow them down` : ''}.{' '}
      <SourceTag source={{ kind: 'browser', what: 'floor from the centre of the bounding-box overlap' }} />
    </p>
    {groups.map(([floorId, list]) => <section key={String(floorId)} className="demo-result-floor">
      <h3>{floorId === null ? 'Outside the storeys' : floorLabel(floors[floorId])}</h3>
      <ul>{list.map(item => <li key={item.key}>
        <button type="button" aria-pressed={item.key === selectedKey} onClick={() => onSelect(item)}
          title={'Found from ' + foundText(item.found, nameA, nameB)}>
          {item.found && <i style={{ background: swatch(item.found) }} />}
          <span>{kindOf(item.a)} × {kindOf(item.b)}</span><small>{item.a.name} · {item.b.name}</small>
        </button>
      </li>)}</ul>
    </section>)}
  </div>
}
