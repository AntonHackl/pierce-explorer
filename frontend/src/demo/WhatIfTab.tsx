import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Discipline, Element, Floor, Point } from '../ifcModel'
import { floorIndex, floorLabel, kindOf, labels } from '../ifcModel'
import { describeError } from './client'
import type { Highlight, LayerStyle, Marker } from './DemoScene'
import type { Explanation } from './Explain'
import { QueryText } from './Explain'
import type { SourceChoice } from './LiveControls'
import { SourceToggle } from './LiveControls'
import { findingColor, findingSelected } from './palette'
import type { Provenance } from './SourceTag'
import { SourceTag, dateOf } from './SourceTag'
import type { DemoData, DrawerKind, TabOutput } from './tab'
import { emptyScene } from './tab'
import type { QueryRequest, QueryResponse, SweepRequest, SweepResponse, WhatIfBaselines, WhatIfOffset } from './api'
import { demoApi } from './api'

type Axis = 'x' | 'y' | 'z'
/** The recorded What-if presets (plan E3): replay answers exactly these sweeps, −1 to +1 m in 41 steps. */
type Preset = { id: string; a: Discipline; b: Discipline; axis: Axis }
const presets: Preset[] = [
  { id: 'structure-ventilation-z', a: 'structure', b: 'ventilation', axis: 'z' },
  { id: 'structure-plumbing-x', a: 'structure', b: 'plumbing', axis: 'x' },
  { id: 'architecture-electrical-y', a: 'architecture', b: 'electrical', axis: 'y' },
]
const sweepRange = { from: -1, to: 1, steps: 41 }
const axisIndex: Record<Axis, number> = { x: 0, y: 1, z: 2 }
const axisWords: Record<Axis, string> = { x: 'along x', y: 'along y', z: 'up and down' }
const lineColor = '#338ced'
/** Cost segments: slots 1–3 of the reference palette (blue, orange, aqua), which pass all-pairs in dark mode. */
const costColors = { query: '#338ced', tree: '#e76624', objectTrees: '#00a888' } as const
type Mode = 'sweep' | 'recorded'
const listLimit = 300

type Item = { key: string; a: Element; b: Element; center: Point; floor: number | null; box: [Point, Point] }

const count = (value: number) => value.toLocaleString('en-US')
const ms = (value: number) => value < 10 ? value.toFixed(2) + ' ms' : value < 1000 ? value.toFixed(1) + ' ms' : (value / 1000).toFixed(2) + ' s'
const metres = (value: number) => (value > 0 ? '+' : value < 0 ? '−' : '') + Math.abs(value).toFixed(2) + ' m'
const vectorOf = (axis: Axis, offset: number): Point => {
  const vector: Point = [0, 0, 0]
  vector[axisIndex[axis]] = offset
  return vector
}

function moved(element: Element, vector: Point): Element {
  return { ...element, bounds: [element.bounds[0].map((value, i) => value + vector[i]) as Point, element.bounds[1].map((value, i) => value + vector[i]) as Point] }
}

function overlap(a: Element, b: Element, by: number): [Point, Point] {
  return [
    [0, 1, 2].map(axis => Math.max(a.bounds[0][axis], b.bounds[0][axis]) - by) as Point,
    [0, 1, 2].map(axis => Math.min(a.bounds[1][axis], b.bounds[1][axis]) + by) as Point,
  ]
}

/** One request through the GPU queue whenever `request` changes (by value); null skips. */
function useRun<Request, Response>(data: DemoData, label: string, request: Request | null, run: (request: Request, signal: AbortSignal) => Promise<Response>, delayMs = 0) {
  const [result, setResult] = useState<{ request: Request; response: Response } | null>(null)
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const key = request === null ? '' : JSON.stringify(request)
  useEffect(() => {
    if (request === null) { setPending(false); return }
    if (result && JSON.stringify(result.request) === key) { setPending(false); return }
    let stopped = false
    setPending(true)
    const timer = window.setTimeout(() => {
      data.queue.submit(label, signal => run(request, signal)).then(outcome => {
        if (stopped || outcome.superseded) return
        setResult({ request, response: outcome.value })
        setError('')
        setPending(false)
      }).catch(failure => {
        if (stopped) return
        setError(describeError(failure))
        setPending(false)
      })
    }, delayMs)
    return () => { stopped = true; window.clearTimeout(timer) }
    // The request is captured by its JSON key.
  }, [key, data.queue])
  return { result, error, pending: pending && !error }
}

export function useWhatIf(data: DemoData, live: SourceChoice, active: boolean, floor: number | null,
  openDrawer: (kind: DrawerKind) => void): TabOutput {
  const { manifest } = data
  const floors = manifest.floors
  const [presetId, setPresetId] = useState(presets[0].id)
  const [index, setIndex] = useState((sweepRange.steps - 1) / 2)
  const [mode, setMode] = useState<Mode>('sweep')
  const baselines = useBaselines(active)
  const [selectedKey, setSelectedKey] = useState('')
  const [focusAt, setFocusAt] = useState(0)
  const preset = presets.find(item => item.id === presetId) ?? presets[0]

  const sweepRequest = useMemo((): SweepRequest => ({
    a: { discipline: preset.a }, b: { discipline: preset.b }, moved: 'b', axis: preset.axis, ...sweepRange, source: live.source,
  }), [preset, live.source])
  const sweep = useRun(data, 'What if: sweep', active && live.ready ? sweepRequest : null, demoApi.sweep)
  const sweepResponse: SweepResponse | undefined = sweep.result?.response
  const sweepOffsets = sweepResponse?.offsets ?? Array.from({ length: sweepRange.steps }, (_, i) => sweepRange.from + i * (sweepRange.to - sweepRange.from) / (sweepRange.steps - 1))
  const recorded = baselines?.presets.find(item => item.a === preset.a && item.b === preset.b && item.moved === 'b' && item.axis === preset.axis)?.offsets ?? null
  const comparing = mode === 'recorded' && recorded !== null
  const offsets = comparing ? recorded.map(item => item.offset) : sweepOffsets
  const offset = Math.round((offsets[Math.min(index, offsets.length - 1)] ?? 0) * 1000) / 1000
  const recordedHere = comparing ? recorded[Math.min(index, recorded.length - 1)] : null
  const switchMode = (next: Mode) => {
    if (next === mode) return
    const target = next === 'recorded' ? recorded?.map(item => item.offset) ?? [] : sweepOffsets
    let best = 0
    target.forEach((value, i) => { if (Math.abs(value - offset) < Math.abs(target[best] - offset)) best = i })
    setMode(next)
    setIndex(best)
  }
  const vector = vectorOf(preset.axis, offset)

  // Pairs at the current offset: the recorded pairs at 0 (replay or live); a moved query live only.
  const pairsRequest = useMemo((): QueryRequest | null => {
    if (!active || !live.ready) return null
    if (offset !== 0 && live.source !== 'live') return null
    return {
      a: { discipline: preset.a }, b: { discipline: preset.b }, source: live.source,
      ...(offset !== 0 ? { offset: { side: 'b' as const, vector } } : {}),
    }
    // vector follows from preset.axis and offset.
  }, [active, live.ready, live.source, preset, offset])
  const pairs = useRun(data, 'What if: pairs', pairsRequest, demoApi.query, 150)
  const pairsResponse: QueryResponse | undefined = pairs.result?.response
  const pairsOffset = pairs.result?.request.offset?.vector[axisIndex[preset.axis]] ?? 0
  const pairsCurrent = Boolean(pairs.result && pairsRequest && JSON.stringify(pairs.result.request) === JSON.stringify(pairsRequest))

  const items = useMemo((): Item[] => {
    if (!pairsResponse || !pairs.result) return []
    const [da, db] = [pairs.result.request.a.discipline, pairs.result.request.b.discipline]
    const shift = pairs.result.request.offset?.vector ?? [0, 0, 0]
    return pairsResponse.pairs.flatMap(([idA, idB]) => {
      const a = manifest.elements[da]?.[idA]
      const raw = manifest.elements[db]?.[idB]
      if (!a || !raw) return []
      const b = moved(raw, shift)
      const [low, high] = overlap(a, b, 0)
      const center = [0, 1, 2].map(axis => (low[axis] + high[axis]) / 2) as Point
      return [{ key: idA + ':' + idB, a, b, center, floor: floorIndex(floors, center[2]), box: overlap(a, b, 0.6) }]
    })
  }, [pairsResponse, pairs.result, manifest, floors])
  const shown = useMemo(() => floor === null ? items : items.filter(item => item.floor === floor), [items, floor])
  const selected = items.find(item => item.key === selectedKey)
  useEffect(() => {
    if (selectedKey && !items.some(item => item.key === selectedKey)) setSelectedKey('')
  }, [items, selectedKey])
  const select = useCallback((item: Item | undefined) => {
    setSelectedKey(item?.key ?? '')
    if (item) setFocusAt(performance.now())
  }, [])

  const sweepSource: Provenance = sweepResponse?.source === 'live' ? { kind: 'live' }
    : { kind: 'recorded', date: dateOf(sweepResponse?.recordedAt) }
  const pairsSource: Provenance = pairsResponse?.source === 'live' ? { kind: 'live' }
    : { kind: 'recorded', date: dateOf(pairsResponse?.recordedAt ?? undefined) }

  const scene = useMemo((): TabOutput['scene'] => {
    const layers: Record<Discipline, LayerStyle> = {
      structure: { visible: true, opacity: 0.06 }, architecture: { visible: true, opacity: 0.04 },
      ventilation: { visible: false, opacity: 1 }, plumbing: { visible: false, opacity: 1 }, electrical: { visible: false, opacity: 1 },
    }
    layers[preset.a] = { visible: true, opacity: 0.16 }
    layers[preset.b] = { visible: true, opacity: 0.45 }
    const showPairs = pairsCurrent
    const highlights: Highlight[] = showPairs && selected ? [
      { key: 'selected a', color: findingSelected, opacity: 0.8, elements: [[preset.a, selected.a.id]] },
      { key: 'selected b', color: findingSelected, elements: [[preset.b, selected.b.id]] },
    ] : []
    const markers: Marker[] = showPairs ? items.map(item => ({ key: item.key, position: item.center, color: findingColor })) : []
    return {
      ...emptyScene, layers, highlights, markers, activeKey: selectedKey, offsets: { [preset.b]: vector } as Partial<Record<Discipline, Point>>,
      focus: showPairs && selected ? { box: selected.box, at: focusAt } : null,
    }
    // vector follows from preset.axis and offset.
  }, [preset, offset, items, pairsCurrent, selected, selectedKey, focusAt])

  const sweepIndex = comparing ? -1 : index
  const countAt = recordedHere ? recordedHere.pairs : sweepResponse?.counts[index]
  const baselineSource: Provenance = { kind: 'recorded', date: dateOf(baselines?.measuredAt) }
  const explanation: Explanation | null = sweepResponse ? {
    title: `What if ${labels[preset.b].toLowerCase()} moves ${axisWords[preset.axis]}`, source: sweepResponse.source, provenance: sweepSource,
    steps: [{
      label: `sweep: ${labels[preset.b].toLowerCase()} moved ${axisWords[preset.axis]} through ${sweepResponse.offsets.length} offsets`,
      kind: 'pierce', pairs: countAt ?? 0, ms: sweepResponse.nativeMs, masksAppliedBy: sweepResponse.masksAppliedBy ?? undefined,
    }],
    notes: [
      'One worker sweep: the rays move, nothing is rebuilt or uploaded, and one hash table serves every offset.',
      `The step’s pairs are the count at ${metres(offset)}${recordedHere ? ' (recorded with the baselines)' : ''}; its time is the whole sweep (estimate, allocation and every offset), median of ${sweepResponse.runsMs.length} runs.`,
      `Table sized for ${count(sweepResponse.sizing.pairs)} pairs (${sweepResponse.sizing.source === 'recorded' ? 'recorded count' : 'the largest count seen at a nearby offset'}); ${sweepResponse.attempts.every(value => value === 1) ? 'every offset fit on the first attempt' : 'some offsets needed a second attempt'}.`,
      ...(sweepResponse.zeroEqualsRecorded !== null ? [sweepResponse.zeroEqualsRecorded ? 'At 0 the sweep counts exactly the recorded, verified pairs.' : 'At 0 the sweep’s count differs from the recorded pairs.'] : []),
      ...(sweepResponse.device ? [`Recorded on ${sweepResponse.device}${sweepResponse.pierceCommit ? ', Pierce ' + sweepResponse.pierceCommit.slice(0, 7) : ''}.`] : []),
    ],
    backendMs: sweepResponse.backendMs, backendLabel: 'The whole request on the server', query: sweepResponse.query,
    warmup: sweepResponse.warmup ?? null,
  } : null

  const hud = <>
    <section className="demo-panel" aria-label="What if">
      <p className="demo-eyebrow">What if</p>
      <p>Move one discipline and ask again. Pierce answers on the data already on the GPU: the rays move, nothing is
        rebuilt or uploaded.</p>
    </section>
    <section className="demo-panel demo-rule" aria-label="Move">
      <div className="demo-params">
        <div className="demo-param">
          <span className="demo-param-label">Move</span>
          <select className="demo-select" value={presetId} aria-label="Move" onChange={event => {
            setPresetId(event.target.value)
            setSelectedKey('')
          }}>
            {presets.map(item => <option key={item.id} value={item.id}>{labels[item.b]} {axisWords[item.axis]}, against {labels[item.a].toLowerCase()}</option>)}
          </select>
        </div>
      </div>
      <h2 className="demo-question">{`Which ${labels[preset.b].toLowerCase()} elements overlap ${labels[preset.a].toLowerCase()} when ${labels[preset.b].toLowerCase()} moves ${metres(offset)} ${preset.axis === 'z' ? 'vertically' : axisWords[preset.axis]}?`}</h2>
      {recorded && <div className="demo-param">
        <span className="demo-param-label">Offsets</span>
        <div className="demo-segmented" role="group" aria-label="Offsets">
          <button type="button" aria-pressed={!comparing} onClick={() => switchMode('sweep')}>Every {Math.round((sweepOffsets[1] - sweepOffsets[0]) * 100)} cm</button>
          <button type="button" aria-pressed={comparing} onClick={() => switchMode('recorded')}>Where TOUCH and Face were timed</button>
        </div>
      </div>}
      <label className="demo-slider">
        <span className="demo-param-label">Offset {preset.axis}: <strong>{metres(offset)}</strong></span>
        <input type="range" min={0} max={offsets.length - 1} step={1} value={index} aria-valuetext={metres(offset)}
          onChange={event => setIndex(Number(event.target.value))} />
        <span className="demo-slider-ends"><span>{metres(offsets[0])}</span>
          <button type="button" className="demo-link" onClick={() => { setMode('sweep'); setIndex(Math.round((sweepOffsets.length - 1) / 2)) }}>Reset to 0</button>
          <span>{metres(offsets[offsets.length - 1])}</span></span>
      </label>
      <div className="demo-params"><SourceToggle choice={live} liveTitle="Runs the sweep and the moved query on the GPU now." /></div>
    </section>
    <section className="demo-panel demo-result" aria-label="Sweep" aria-live="polite" aria-busy={sweep.pending}>
      {sweep.error ? <p className="demo-error" role="alert">{sweep.error}</p>
        : !sweepResponse ? <p className="demo-muted">Asking Pierce…</p> : <div data-stale={sweep.pending || undefined}>
          <div className="demo-result-head">
            <p className="demo-big"><strong>{countAt !== undefined ? count(countAt) : '—'}</strong> pairs at {metres(offset)}</p>
            <SourceTag source={recordedHere ? baselineSource : sweepSource} />
          </div>
          <p className="demo-result-time">{sweepResponse.offsets.length} offsets in <strong>{ms(sweepResponse.nativeMs)}</strong>
            {' '}(median of {sweepResponse.runsMs.length} runs){sweepIndex >= 0 ? <> · {ms(sweepResponse.queryMs[sweepIndex] ?? 0)} for this offset within the sweep</> : ''}
            {/* The count above is the baselines' session; the sweep keeps its own source. */}
            {recordedHere && <>{' '}<SourceTag source={sweepSource} /></>}</p>
          <SweepChart source={sweepSource} response={sweepResponse} index={sweepIndex} onIndex={next => { switchMode('sweep'); setIndex(next) }} moved={labels[preset.b]}
            recorded={recorded?.map(item => [item.offset, item.pairs] as [number, number]) ?? []} recordedIndex={comparing ? index : -1} />
          <div className="demo-actions">
            <button type="button" className="demo-button" onClick={() => openDrawer('results')}>Show the pairs</button>
            <button type="button" className="demo-ghost" onClick={() => openDrawer('explain')}>Explain</button>
          </div>
          <details className="demo-details"><summary>Query</summary><QueryText sql={sweepResponse.query.sql} /></details>
        </div>}
    </section>
    {recordedHere && baselines ? <CostPanel entry={recordedHere} baselines={baselines} moved={labels[preset.b]} source={baselineSource} />
      : recorded && <section className="demo-panel" aria-label="Cost of a move">
        <p className="demo-eyebrow">What a move costs</p>
        <p className="demo-muted">TOUCH and Face were timed on the same moves at {recorded.length} offsets.</p>
        <div className="demo-actions"><button type="button" className="demo-ghost" onClick={() => switchMode('recorded')}>Compare at those offsets</button></div>
      </section>}
    <section className="demo-panel" aria-label="Pairs at this offset">
      <p className="demo-eyebrow">In the building</p>
      {offset !== 0 && live.source !== 'live' ? <p className="demo-muted">The pairs at a moved position are answered live only; their
        recorded count is above. Choose “Live on the GPU” to see where they are.</p>
        : pairs.error ? <p className="demo-error" role="alert">{pairs.error}</p>
          : !pairsResponse || !pairsCurrent ? <p className="demo-muted">Asking Pierce for the pairs at {metres(offset)}…</p>
            : <p>{count(pairsResponse.counts.total)} pairs at {metres(pairsOffset)}
              {pairsResponse.metrics.queryMs != null ? <>, one query in <strong>{ms(pairsResponse.metrics.queryMs)}</strong></> : ''}.{' '}
              <SourceTag source={pairsSource} /></p>}
      {selected && pairsCurrent && <p className="demo-pair-line"><span><strong>{kindOf(selected.a)} {selected.a.name}</strong> × <strong>{kindOf(selected.b)} {selected.b.name}</strong></span></p>}
    </section>
  </>

  const results = <PairList items={shown} total={items.length} floors={floors} floor={floor} selectedKey={selectedKey} onSelect={select}
    ready={pairsCurrent} />

  return {
    scene, hud, results, explanation, resultsTitle: 'Pairs',
    step: delta => setIndex(value => Math.max(0, Math.min(offsets.length - 1, value + delta))),
    onPick: key => select(items.find(item => item.key === key)),
    onBackground: () => setSelectedKey(''),
  }
}

/** Pairs per offset: one series, one axis, a crosshair that snaps to the offsets, and a table view. */
function SweepChart({ response, index, onIndex, moved: movedName, recorded, recordedIndex, source }: {
  response: SweepResponse; index: number; onIndex: (index: number) => void; moved: string; source: Provenance
  /** [offset, pairs] where the baselines were timed; drawn as rings, the current one filled. */
  recorded: [number, number][]; recordedIndex: number
}) {
  const [hover, setHover] = useState<number | null>(null)
  const svg = useRef<SVGSVGElement>(null)
  const width = 360, height = 150, left = 40, right = 10, top = 10, bottom = 24
  const { offsets, counts } = response
  const top_ = niceCeil(Math.max(...counts, ...recorded.map(([, pairs]) => pairs), 1))
  const x = (value: number) => left + (value - offsets[0]) / (offsets[offsets.length - 1] - offsets[0] || 1) * (width - left - right)
  const y = (value: number) => top + (1 - value / top_) * (height - top - bottom)
  const path = offsets.map((offset, i) => (i ? 'L' : 'M') + x(offset).toFixed(1) + ' ' + y(counts[i]).toFixed(1)).join(' ')
  const yTicks = [0, top_ / 2, top_]
  const xTicks = [-1, -0.5, 0, 0.5, 1].filter(value => value >= offsets[0] - 1e-9 && value <= offsets[offsets.length - 1] + 1e-9)
  const nearest = (clientX: number) => {
    const box = svg.current!.getBoundingClientRect()
    const px = (clientX - box.left) / box.width * width
    let best = 0
    offsets.forEach((offset, i) => { if (Math.abs(x(offset) - px) < Math.abs(x(offsets[best]) - px)) best = i })
    return best
  }
  const shown = hover ?? (index >= 0 ? index : null)
  return <figure className="demo-sweep">
    <svg ref={svg} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`Pairs per offset as ${movedName.toLowerCase()} moves`}
      onPointerMove={event => setHover(nearest(event.clientX))} onPointerLeave={() => setHover(null)}
      onClick={event => onIndex(nearest(event.clientX))}>
      {yTicks.map(tick => <g key={tick}>
        <line x1={left} x2={width - right} y1={y(tick)} y2={y(tick)} className="demo-grid" />
        <text x={left - 6} y={y(tick) + 3.5} textAnchor="end" className="demo-axis">{tick >= 10000 ? (tick / 1000).toFixed(0) + 'K' : count(tick)}</text>
      </g>)}
      {xTicks.map(tick => <text key={tick} x={x(tick)} y={height - 6} textAnchor={tick === xTicks[0] ? 'start' : tick === xTicks[xTicks.length - 1] ? 'end' : 'middle'} className="demo-axis">{tick === 0 ? '0' : metres(tick)}</text>)}
      <line x1={x(0)} x2={x(0)} y1={top} y2={height - bottom} className="demo-reference" />
      <text x={x(0) + 4} y={top + 9} className="demo-axis">as modelled</text>
      <path d={path} fill="none" stroke={lineColor} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
      {hover !== null && <line x1={x(offsets[hover])} x2={x(offsets[hover])} y1={top} y2={height - bottom} className="demo-crosshair" />}
      {recorded.map(([offset, pairs], i) => <circle key={offset} cx={x(offset)} cy={y(pairs)} r={i === recordedIndex ? 5 : 3.5}
        fill={i === recordedIndex ? 'var(--hud-text)' : 'var(--hud-bg-solid)'} stroke="var(--hud-text)" strokeWidth={1.5}>
        <title>{`${metres(offset)}: ${count(pairs)} pairs (where TOUCH and Face were timed)`}</title></circle>)}
      {index >= 0 && <circle cx={x(offsets[index])} cy={y(counts[index])} r={4} fill={lineColor} className="demo-dot" />}
      {hover !== null && hover !== index && <circle cx={x(offsets[hover])} cy={y(counts[hover])} r={4} fill={lineColor} className="demo-dot" />}
    </svg>
    {shown !== null ? <p className="demo-sweep-readout" aria-live="polite">{metres(offsets[shown])}: <strong>{count(counts[shown])}</strong> pairs
      · {ms(response.queryMs[shown])} per offset in the sweep{response.attempts[shown] > 1 ? ` · ${response.attempts[shown]} attempts` : ''}{' '}
      <SourceTag source={source} /></p>
      : <p className="demo-sweep-readout">Rings: the offsets where TOUCH and Face were timed.</p>}
    {/* The caveat travels with the per-offset time: shown whenever that time is. */}
    {shown !== null && <p className="demo-muted">The per-offset time covers clearing the table, the traces and the count. It is
      not a query’s time: a single query also estimates, allocates its table and downloads its pairs.</p>}
    <details className="demo-details"><summary>Table</summary>
      <table className="demo-cells">
        <thead><tr><th>Offset</th><th>Pairs</th><th title="Per offset in the sweep: clearing the table, the traces and the count; not a query’s time">Per offset in the sweep</th><th>Attempts</th></tr></thead>
        <tbody>{offsets.map((offset, i) => <tr key={i} data-current={i === index || undefined}>
          <td>{metres(offset)}</td><td>{count(counts[i])}</td><td>{ms(response.queryMs[i])}</td><td>{response.attempts[i]}</td>
        </tr>)}</tbody>
      </table>
      <SourceTag source={source} />
    </details>
  </figure>
}

function niceCeil(value: number) {
  const power = 10 ** Math.floor(Math.log10(value))
  for (const step of [1, 2, 2.5, 5, 10]) if (step * power >= value) return step * power
  return 10 * power
}

function PairList({ items, total, floors, floor, selectedKey, onSelect, ready }: {
  items: Item[]; total: number; floors: Floor[]; floor: number | null; selectedKey: string; onSelect: (item: Item) => void; ready: boolean
}) {
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => {
    list.current?.querySelector('li button[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [selectedKey])
  const visible = useMemo(() => {
    const head = items.slice(0, listLimit)
    const chosen = items.find(item => item.key === selectedKey)
    return chosen && !head.includes(chosen) ? [...head, chosen] : head
  }, [items, selectedKey])
  const groups = useMemo(() => {
    const byFloor = new Map<number | null, Item[]>()
    for (const item of [...visible].sort((p, q) => (p.floor ?? -1) - (q.floor ?? -1))) byFloor.set(item.floor, [...(byFloor.get(item.floor) ?? []), item])
    return [...byFloor]
  }, [visible])
  if (!ready) return <p className="demo-muted">No pairs for this offset yet.</p>
  return <div className="demo-results" ref={list}>
    <p className="demo-muted">
      {count(items.length)}{floor !== null ? ' of ' + count(total) : ''} pairs{floor !== null ? ' on ' + floorLabel(floors[floor]) : ''}
      {items.length > listLimit ? `; the first ${listLimit} are listed` : ''}.{' '}
      <SourceTag source={{ kind: 'browser', what: 'floor from the centre of the moved bounding-box overlap' }} />
    </p>
    {groups.map(([floorId, list]) => <section key={String(floorId)} className="demo-result-floor">
      <h3>{floorId === null ? 'Outside the storeys' : floorLabel(floors[floorId])}</h3>
      <ul>{list.map(item => <li key={item.key}>
        <button type="button" aria-pressed={item.key === selectedKey} onClick={() => onSelect(item)}>
          <i style={{ background: findingColor }} />
          <span>{kindOf(item.a)} × {kindOf(item.b)}</span><small>{item.a.name} · {item.b.name}</small>
        </button>
      </li>)}</ul>
    </section>)}
  </div>
}

/** The recorded What-if baselines (E3), once; null when they are not recorded or unreadable. */
function useBaselines(enabled: boolean) {
  const [baselines, setBaselines] = useState<WhatIfBaselines | null>(null)
  const [asked, setAsked] = useState(false)
  useEffect(() => {
    if (!enabled || asked) return
    setAsked(true)
    demoApi.whatIfBaselines().then(setBaselines).catch(() => setBaselines(null))
  }, [enabled, asked])
  return baselines
}

type Segment = { kind: keyof typeof costColors; label: string; value: number }

/** What one move costs each system, at a recorded offset: one shared linear scale, segments by kind of work, no ratio. */
function CostPanel({ entry, baselines, moved: movedName, source }: { entry: WhatIfOffset; baselines: WhatIfBaselines; moved: string; source: Provenance }) {
  const rows: { system: string; note: string; segments: Segment[]; source: Provenance }[] = [
    { system: 'Pierce', note: 'moves its rays over the data already on the GPU', source: { kind: 'recorded', date: source.kind === 'recorded' ? source.date : '' },
      segments: [{ kind: 'query', label: 'query', value: entry.pierce.medianMs }] },
    { system: 'TOUCH', note: `rebuilds its tree on ${labels[entry.touch.treeSide].toLowerCase()} and every element’s triangle tree, then joins`,
      source: { kind: 'baseline', system: 'TOUCH', date: source.kind === 'recorded' ? source.date : '' },
      segments: [
        { kind: 'tree', label: 'tree', value: entry.touch.treeBuildMs },
        { kind: 'objectTrees', label: 'per-element triangle trees', value: entry.touch.objectTreesMs },
        { kind: 'query', label: 'join', value: entry.touch.joinMs },
      ] },
    { system: 'Face', note: 'rebuilds its triangle tree, then queries', source: { kind: 'baseline', system: 'Face', date: source.kind === 'recorded' ? source.date : '' },
      segments: [{ kind: 'tree', label: 'triangle tree', value: entry.face.buildMs }, { kind: 'query', label: 'query', value: entry.face.queryMs }] },
  ]
  const total = (row: typeof rows[number]) => row.segments.reduce((sum, segment) => sum + segment.value, 0)
  const longest = Math.max(...rows.map(total), 1)
  return <section className="demo-panel" aria-label="Cost of a move">
    <p className="demo-eyebrow">What this move costs</p>
    <p className="demo-muted">{movedName} moved {metres(entry.offset)}: each system answers the moved building once. Median of 5 runs,
      measured in one session on {baselines.hardware.gpu} and {baselines.hardware.cpu}; TOUCH and Face ran in WSL.</p>
    <div className="demo-cost">
      {rows.map(row => <div key={row.system} className="demo-cost-row">
        <p><strong>{row.system}</strong> <span>{ms(total(row))}</span> <SourceTag source={row.source} /></p>
        <div className="demo-cost-bar" role="img" aria-label={`${row.system}: ${row.segments.map(segment => `${segment.label} ${ms(segment.value)}`).join(', ')}`}>
          {row.segments.map(segment => <i key={segment.label} title={`${segment.label}: ${ms(segment.value)}`}
            style={{ width: `max(2px, ${100 * segment.value / longest}%)`, background: costColors[segment.kind] }} />)}
        </div>
        <p className="demo-step-note">{row.note}: {row.segments.map(segment => `${segment.label} ${ms(segment.value)}`).join(' + ')}</p>
      </div>)}
    </div>
    <ul className="demo-cost-legend">
      <li><i style={{ background: costColors.query }} />Query or join</li>
      <li><i style={{ background: costColors.tree }} />Building a tree</li>
      <li><i style={{ background: costColors.objectTrees }} />Building per-element triangle trees</li>
    </ul>
    <p className="demo-muted">{entry.samePairs ? `All three return the same ${count(entry.pairs)} pairs at this offset.`
      : 'The systems’ pairs differ at this offset; the recording lists each difference.'}</p>
  </section>
}
