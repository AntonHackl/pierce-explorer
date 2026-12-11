import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Discipline, Element, Floor, Point } from '../ifcModel'
import { floorIndex, floorLabel, kindOf, labels, overlapCenter } from '../ifcModel'
import { describeError } from './client'
import type { Highlight, LayerStyle, Marker, Ray } from './DemoScene'
import type { Explanation } from './Explain'
import { QueryText, StepList } from './Explain'
import type { SourceChoice } from './LiveControls'
import { SourceToggle } from './LiveControls'
import { directionColors } from './palette'
import type { Provenance } from './SourceTag'
import { SourceTag, dateOf } from './SourceTag'
import type { DemoData, DrawerKind, TabOutput } from './tab'
import { emptyScene } from './tab'
import type { PairHitsResponse, QueryRequest, QueryResponse } from './api'
import { Flag, demoApi } from './api'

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

const count = (value: number) => value.toLocaleString('en-US')
const listLimit = 300
/** Traced edges that hit nothing, in the close-up: a neutral, so the hitting edges keep the direction colours. */
const missColor = '#5f6b77'
const defaultCell: CellId = 'structure-ventilation'
const foundOf = (flags: number): Found | null =>
  flags & Flag.fromA ? flags & Flag.fromB ? 'both' : 'a' : flags & Flag.fromB ? 'b' : null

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

/** The recorded baselines, once per bundle; null when they are missing or unreadable (the panel then stays hidden). */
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

/** The close-up of one pair: every traced edge and every hit, from /pair-hits (live only). */
function usePairHits(data: DemoData, pair: { key: string; a: Element; b: Element; cell: [Discipline, Discipline] } | null, enabled: boolean) {
  const [result, setResult] = useState<{ key: string; response: PairHitsResponse } | null>(null)
  const [error, setError] = useState<{ key: string; text: string } | null>(null)
  const key = pair?.key ?? ''
  useEffect(() => {
    if (!enabled || !pair || result?.key === pair.key) return
    let stopped = false
    const [da, db] = pair.cell
    data.queue.submit('Pair hits', signal => demoApi.pairHits({
      a: { discipline: da, id: pair.a.id }, b: { discipline: db, id: pair.b.id }, source: 'live',
    }, signal)).then(outcome => {
      if (stopped || outcome.superseded) return
      setResult({ key: pair.key, response: outcome.value })
      setError(null)
    }).catch(failure => {
      if (!stopped) setError({ key: pair.key, text: describeError(failure) })
    })
    return () => { stopped = true }
    // The pair is captured by its key.
  }, [key, enabled, data.queue])
  return {
    response: result && result.key === key ? result.response : null,
    error: error && error.key === key ? error.text : '',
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
  const [cellId, setCellId] = useState<CellId>(cells.some(cell => cell.a + '-' + cell.b === defaultCell) ? defaultCell : `${cells[0].a}-${cells[0].b}`)
  const [filter, setFilter] = useState<Filter>('all')
  const [selectedKey, setSelectedKey] = useState('')
  const [focusAt, setFocusAt] = useState(0)
  const [closeUp, setCloseUp] = useState(false)
  const [directions, setDirections] = useState({ a: true, b: true })
  const cell = cells.find(item => item.a + '-' + item.b === cellId) ?? cells[0]

  // Sides in the stored cell's order, so the response's metrics and pairs need no swapping.
  const request = useMemo((): QueryRequest => ({ a: { discipline: cell.a }, b: { discipline: cell.b }, source: live.source }), [cell, live.source])
  const { result, error, pending } = useQueryRun(data, request, active && live.ready)
  const baselines = useBaselines(manifest.id, active)
  const response = result?.response
  const shownCell = result ? [result.request.a.discipline, result.request.b.discipline] as [Discipline, Discipline] : null
  const stale = pending || (result !== null && JSON.stringify(result.request) !== JSON.stringify(request))

  const items = useMemo((): Item[] => {
    if (!response || !shownCell) return []
    const [da, db] = shownCell
    return response.pairs.flatMap(([idA, idB, flags]) => {
      const a = manifest.elements[da]?.[idA]
      const b = manifest.elements[db]?.[idB]
      if (!a || !b) return []
      const center = overlapCenter(a, b)
      return [{ key: idA + ':' + idB, a, b, found: foundOf(flags), center, floor: floorIndex(floors, center[2]), box: overlapBox(a, b, 0.6) }]
    }).sort((x, y) => (x.floor ?? -1) - (y.floor ?? -1) || x.center[0] - y.center[0] || x.center[1] - y.center[1])
    // shownCell is derived from result.
  }, [response, manifest, floors, result])

  const filtered = useMemo(() => filter === 'all' ? items : items.filter(item => item.found === filter), [items, filter])
  const shown = useMemo(() => floor === null ? filtered : filtered.filter(item => item.floor === floor), [filtered, floor])
  const selected = items.find(item => item.key === selectedKey)

  useEffect(() => {
    if (selectedKey && !items.some(item => item.key === selectedKey)) setSelectedKey('')
  }, [items, selectedKey])

  const closeUpPair = selected && shownCell ? { key: shownCell.join('-') + ':' + selected.key, a: selected.a, b: selected.b, cell: shownCell } : null
  const liveCloseUp = closeUp && live.source === 'live' && live.ready
  const hits = usePairHits(data, closeUpPair, active && liveCloseUp)
  const closeUpShown = liveCloseUp ? hits.response : null

  const select = useCallback((item: Item | undefined) => {
    setSelectedKey(item?.key ?? '')
    if (item) setFocusAt(performance.now())
  }, [])
  const step = useCallback((delta: number) => {
    if (!shown.length) return
    const index = shown.findIndex(item => item.key === selectedKey)
    select(shown[index < 0 ? delta > 0 ? 0 : shown.length - 1 : (index + delta + shown.length) % shown.length])
  }, [shown, selectedKey, select])
  /** The next pair, after the selected one, that only one side's edges find. */
  const jump = (found: Found) => {
    const only = items.filter(item => item.found === found)
    if (!only.length) return
    const index = only.findIndex(item => item.key === selectedKey)
    if (filter !== 'all' && filter !== found) setFilter('all')
    select(only[(index + 1) % only.length])
  }

  const provenance: Provenance = response?.source === 'live' ? { kind: 'live' } : { kind: 'recorded', date: dateOf(response?.recordedAt ?? undefined) }

  const scene = useMemo((): TabOutput['scene'] => {
    const layers: Record<Discipline, LayerStyle> = {
      structure: { visible: true, opacity: 0.06 }, architecture: { visible: true, opacity: 0.04 },
      ventilation: { visible: false, opacity: 1 }, plumbing: { visible: false, opacity: 1 }, electrical: { visible: false, opacity: 1 },
    }
    if (!shownCell) return { ...emptyScene, layers }
    const [da, db] = shownCell
    layers[da] = { visible: true, opacity: 0.18 }
    layers[db] = { visible: true, opacity: 0.3 }
    const highlights: Highlight[] = selected ? [
      { key: 'selected a', color: directionColors.a, elements: [[da, selected.a.id]] },
      { key: 'selected b', color: directionColors.b, elements: [[db, selected.b.id]] },
    ] : []
    if (closeUpShown && selected) {
      // The close-up: the pair's surfaces faint, every traced edge as a line (grey when it hits nothing), the hits as dots.
      for (const highlight of highlights) highlight.opacity = 0.25
      layers[da] = { visible: true, opacity: 0.04 }
      layers[db] = { visible: true, opacity: 0.06 }
      const hitEdges = { a: new Set<number>(), b: new Set<number>() }
      for (const hit of closeUpShown.hits) hitEdges[hit.from].add(hit.edge)
      const rays: Ray[] = (['a', 'b'] as const).filter(side => directions[side]).flatMap(side =>
        closeUpShown.rays[side].map(([edge, x0, y0, z0, x1, y1, z1]) => ({
          from: [x0, y0, z0] as Point, to: [x1, y1, z1] as Point,
          color: hitEdges[side].has(edge) ? directionColors[side] : missColor,
        })))
      const markers: Marker[] = closeUpShown.hits.flatMap((hit, index) => hit.point && directions[hit.from]
        ? [{ key: 'hit ' + index, position: hit.point, color: directionColors[hit.from] }] : [])
      return { ...emptyScene, layers, highlights, markers, rays, activeKey: '', focus: { box: selected.box, at: focusAt } }
    }
    const markers: Marker[] = filtered.map(item => ({
      key: item.key, position: item.center,
      color: item.found === 'b' ? directionColors.b : directionColors.a,
      split: item.found === 'both' ? directionColors.b : undefined,
    }))
    return {
      ...emptyScene, layers, highlights, markers, activeKey: selectedKey,
      focus: selected ? { box: selected.box, at: focusAt } : null,
    }
    // shownCell is derived from result.
  }, [result, filtered, selected, selectedKey, focusAt, closeUpShown, directions])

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
  const [nameA, nameB] = shownCell ? [labels[shownCell[0]], labels[shownCell[1]]] : ['A', 'B']
  const hud = <>
    <section className="demo-panel" aria-label="Inside Pierce">
      <p className="demo-eyebrow">Inside Pierce</p>
      <p>Two surfaces overlap where an edge of one crosses a face of the other. Pierce traces a ray along every triangle
        edge of one side against the other side’s triangles, and then the other way round.</p>
    </section>
    <section className="demo-panel demo-rule" aria-label="Join">
      <div className="demo-params">
        <div className="demo-param">
          <span className="demo-param-label">Join</span>
          <select className="demo-select" value={cellId} aria-label="Join" onChange={event => {
            setCellId(event.target.value as CellId)
            setFilter('all')
            setSelectedKey('')
          }}>
            {cells.map(item => <option key={item.a + item.b} value={item.a + '-' + item.b}>{labels[item.a]} × {labels[item.b]}</option>)}
          </select>
        </div>
      </div>
      <h2 className="demo-question">Whose edges find each overlap of {labels[cell.a].toLowerCase()} and {labels[cell.b].toLowerCase()}?</h2>
      <div className="demo-params"><SourceToggle choice={live} liveTitle="Runs the join on the GPU now, timed, then the two untimed single-direction runs." /></div>
    </section>
    <section className="demo-panel demo-result" aria-label="Direction split" aria-live="polite" aria-busy={stale}>
      {error ? <p className="demo-error" role="alert">{error}</p>
        : !response || !counts || !shownCell ? <p className="demo-muted">Asking Pierce…</p> : <div data-stale={stale || undefined}>
          <div className="demo-result-head">
            <p className="demo-big"><strong>{count(counts.total)}</strong> overlapping pairs</p>
            <SourceTag source={provenance} />
          </div>
          {counts.fromAOnly === null || counts.fromBOnly === null || counts.both === null
            ? <p className="demo-muted">No direction bits for this answer.</p>
            : <DirectionSplit nameA={nameA} nameB={nameB} counts={{ a: counts.fromAOnly, both: counts.both, b: counts.fromBOnly }}
              filter={filter} onFilter={setFilter} />}
          {floor !== null && <p className="demo-muted">On {floorLabel(floors[floor])}: {count(shown.length)} of these {filter === 'all' ? 'pairs' : 'shown pairs'}.{' '}
            <SourceTag source={{ kind: 'browser', what: 'floor from the centre of the bounding-box overlap' }} /></p>}
          <div className="demo-actions">
            <button type="button" className="demo-button" onClick={() => openDrawer('results')}>Show the list</button>
            <button type="button" className="demo-ghost" onClick={() => openDrawer('explain')}>Explain</button>
          </div>
          <details className="demo-details"><summary>Query</summary><QueryText sql={response.query.sql} /></details>
        </div>}
    </section>
    {response && counts && shownCell && counts.fromAOnly !== null && counts.fromBOnly !== null && <section className="demo-panel" aria-label="Why two directions">
      <p className="demo-eyebrow">Why two directions</p>
      <p>Tracing only {nameA.toLowerCase()}’s edges would miss <strong>{count(counts.fromBOnly)}</strong> of these
        {' '}{count(counts.total)} pairs; tracing only {nameB.toLowerCase()}’s edges would miss <strong>{count(counts.fromAOnly)}</strong>.{' '}
        <SourceTag source={provenance} /></p>
      <div className="demo-actions">
        {(['b', 'a'] as Found[]).map(found => {
          const value = found === 'a' ? counts.fromAOnly! : counts.fromBOnly!
          return <button key={found} type="button" className="demo-ghost" disabled={!value} onClick={() => jump(found)}>
            <i className="demo-swatch" style={{ background: swatch(found) }} />
            {value ? `Show a pair only ${(found === 'a' ? nameA : nameB).toLowerCase()}’s edges find` : `No pair only ${(found === 'a' ? nameA : nameB).toLowerCase()}’s edges find`}
          </button>
        })}
      </div>
      {selected && <PairLine item={selected} nameA={nameA} nameB={nameB} />}
    </section>}
    {response && shownCell && <section className="demo-panel" aria-label="Close-up">
      <p className="demo-eyebrow">Close-up of one pair</p>
      {!selected ? <p className="demo-muted">Pick a pair to see the rays its edges trace and where they hit.</p> : <>
        <div className="demo-actions">
          <button type="button" className={closeUp ? 'demo-button' : 'demo-ghost'} aria-pressed={closeUp}
            onClick={() => setCloseUp(value => !value)}>{closeUp ? 'Hide the rays' : 'Show the rays'}</button>
        </div>
        {closeUp && (live.source !== 'live'
          ? <p className="demo-muted">The close-up traces this pair on the GPU now. Choose “Live on the GPU” above.</p>
          : !live.ready ? <p className="demo-muted">Waiting for the GPU…</p>
            : hits.error ? <p className="demo-error" role="alert">{hits.error}</p>
              : !closeUpShown ? <p className="demo-muted">Tracing this pair…</p>
                : <CloseUp response={closeUpShown} nameA={nameA} nameB={nameB} directions={directions}
                  onDirection={side => setDirections(previous => ({ ...previous, [side]: !previous[side] }))} />)}
      </>}
    </section>}
    {response && shownCell && baselines && <TouchFunnel baselines={baselines} cell={shownCell} pairs={response.counts.total} provenance={provenance} />}
  </>

  const results = <PairList items={shown} total={filtered.length} floors={floors} floor={floor} selectedKey={selectedKey}
    nameA={nameA} nameB={nameB} onSelect={select} ready={Boolean(response)} />

  return {
    scene, hud, results, explanation, step, resultsTitle: 'Pairs',
    onPick: key => select(items.find(item => item.key === key)),
    onBackground: () => setSelectedKey(''),
  }
}

/** What the close-up shows: per side, the traced edges, the edges that hit and the hits; a toggle per direction. */
function CloseUp({ response, nameA, nameB, directions, onDirection }: {
  response: PairHitsResponse; nameA: string; nameB: string; directions: { a: boolean; b: boolean }; onDirection: (side: 'a' | 'b') => void
}) {
  if (!response.found) return <p className="demo-muted">The join does not find this pair, so no ray hits. <SourceTag source={{ kind: 'live' }} /></p>
  const sides = (['a', 'b'] as const).map(side => {
    const hits = response.hits.filter(hit => hit.from === side)
    return { side, name: side === 'a' ? nameA : nameB, other: side === 'a' ? nameB : nameA, rays: response.rays[side].length,
      edges: new Set(hits.map(hit => hit.edge)).size, hits: side === 'a' ? response.counts.fromA : response.counts.fromB }
  })
  return <>
    <div className="demo-split-legend" role="group" aria-label="Show the rays of">
      {sides.map(item => <button key={item.side} type="button" aria-pressed={directions[item.side]} onClick={() => onDirection(item.side)}
        title={directions[item.side] ? 'Hide these rays' : 'Show these rays'}>
        <i className="demo-swatch" style={{ background: directionColors[item.side] }} />
        <span>{item.name}’s edges: {count(item.rays)} traced, {count(item.edges)} hit {item.other.toLowerCase()}’s triangles</span>
        <strong>{count(item.hits)} {item.hits === 1 ? 'hit' : 'hits'}</strong>
      </button>)}
    </div>
    <p className="demo-muted">
      Lines are the traced edges, grey where they hit nothing; dots are the hits.
      {response.truncated && <> The first {count(response.limit)} of {count(response.hitCount)} hits are drawn.</>}{' '}
      <SourceTag source={{ kind: 'live' }} />
    </p>
    <p className="demo-muted">This run traces only these two elements and writes every hit, so it is not timed as a join.</p>
  </>
}

const foundText = (found: Found | null, nameA: string, nameB: string) =>
  found === 'both' ? 'both directions' : found === 'a' ? nameA.toLowerCase() + '’s edges only'
    : found === 'b' ? nameB.toLowerCase() + '’s edges only' : 'no direction recorded'

function PairLine({ item, nameA, nameB }: { item: Item; nameA: string; nameB: string }) {
  return <p className="demo-pair-line">
    {item.found && <i className="demo-swatch" style={{ background: swatch(item.found) }} />}
    <span><strong>{kindOf(item.a)} {item.a.name}</strong> × <strong>{kindOf(item.b)} {item.b.name}</strong>: found from {foundText(item.found, nameA, nameB)}.</span>
  </p>
}

/** One bar split by direction, with its legend as the filter. Counts only: no shares, no second scale. */
function DirectionSplit({ nameA, nameB, counts, filter, onFilter }: {
  nameA: string; nameB: string; counts: Record<Found, number>; filter: Filter; onFilter: (filter: Filter) => void
}) {
  const parts: { found: Found; label: string }[] = [
    { found: 'a', label: nameA + '’s edges only' }, { found: 'both', label: 'Both directions' }, { found: 'b', label: nameB + '’s edges only' },
  ]
  return <figure className="demo-split" aria-label="Pairs by the side whose edges found them">
    <div className="demo-split-bar" role="img" aria-label={parts.map(part => `${part.label}: ${count(counts[part.found])}`).join(', ')}>
      {parts.map(part => counts[part.found] > 0 && <i key={part.found} data-found={part.found} title={`${part.label}: ${count(counts[part.found])}`}
        style={{ flexGrow: counts[part.found], background: part.found === 'both' ? stripes : directionColors[part.found] }} />)}
    </div>
    <div className="demo-split-legend" role="group" aria-label="Show pairs found by">
      {parts.map(part => <button key={part.found} type="button" aria-pressed={filter === part.found}
        onClick={() => onFilter(filter === part.found ? 'all' : part.found)}>
        <i className="demo-swatch" style={{ background: swatch(part.found) }} />
        <span>{part.label}</span><strong>{count(counts[part.found])}</strong>
      </button>)}
    </div>
    {filter !== 'all' && <button type="button" className="demo-link" onClick={() => onFilter('all')}>Show all pairs</button>}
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

/** TOUCH's recorded funnel for the cell next to Pierce's pairs: pairs against pairs, one scale, no ratio. */
function TouchFunnel({ baselines, cell, pairs, provenance }: { baselines: Baselines; cell: [Discipline, Discipline]; pairs: number; provenance: Provenance }) {
  const entry = baselines.cells.find(item => item.a === cell[0] && item.b === cell[1])
  if (!entry) return null
  const touch: Provenance = { kind: 'baseline', system: 'TOUCH', date: dateOf(baselines.measuredAt) }
  const rows = [
    { label: 'TOUCH candidates', value: entry.touch.candidates, source: touch, title: 'Pairs TOUCH’s tree proposes, before its triangle tests' },
    { label: 'TOUCH accepted', value: entry.touch.accepted, source: touch, title: 'Candidates whose triangles TOUCH found to meet' },
    { label: 'Pierce pairs', value: pairs, source: provenance, title: 'Pairs Pierce returned; each comes from a ray hit' },
  ]
  const longest = Math.max(...rows.map(row => row.value), 1)
  return <section className="demo-panel" aria-label="TOUCH's candidates">
    <p className="demo-eyebrow">The same pairs, another way</p>
    <p className="demo-muted">TOUCH builds a tree on {labels[entry.treeSide].toLowerCase()}, proposes candidate pairs from it and
      then tests their triangles. Pierce has no candidate pairs: each pair comes from a ray hit.</p>
    <figure className="demo-bars demo-funnel" aria-label="Pairs at each stage">
      {rows.map(row => <div key={row.label} className="demo-bar-row" title={row.title}>
        <span>{row.label}</span>
        <span className="demo-bar-track"><i style={{ width: (100 * row.value / longest) + '%' }} /></span>
        <span>{count(row.value)}</span>
      </div>)}
    </figure>
    <p className="demo-step-facts"><SourceTag source={touch} /><SourceTag source={provenance} /></p>
  </section>
}
