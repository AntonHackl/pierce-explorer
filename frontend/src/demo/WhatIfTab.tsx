// Move & recheck (/demo/what-if): move a whole discipline, or one element, and ask again. Pierce answers on the data
// already on the GPU: the rays move and query-time masks select; nothing is rebuilt. The 3D view carries the answer
// (pairs gained, lost and unchanged against 0 m); timing lives in Explain, sources and caveats behind (i).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { Discipline, Element, Floor, Point } from '../ifcModel'
import { floorIndex, floorLabel, kindOf, labels } from '../ifcModel'
import { describeError } from './client'
import type { Highlight, LayerStyle, Marker, MovedElement } from './DemoScene'
import type { Explanation } from './Explain'
import type { SourceChoice } from './LiveControls'
import { SourceToggle } from './LiveControls'
import { findingColor, findingSelected, usedColor } from './palette'
import type { Provenance } from './SourceTag'
import { dateOf } from './SourceTag'
import type { DemoData, DrawerKind, FloorCounts, TabOutput } from './tab'
import { emptyScene } from './tab'
import type { ElementRef, QueryRequest, QueryResponse, Side, SweepRequest, SweepResponse, WhatIfBaselines, WhatIfOffset } from './api'
import { demoApi } from './api'
import { Answer, InfoTip, Placeholder, SourceDot } from './kit'
import { runningExample } from './example'

type Axis = 'x' | 'y' | 'z'
type Mode = 'discipline' | 'element'
/** The recorded What-if presets (plan E3): replay answers exactly these sweeps, −1 to +1 m in 41 steps. */
type Preset = { id: string; a: Discipline; b: Discipline; axis: Axis }
const presets: Preset[] = [
  { id: 'structure-ventilation-z', a: 'structure', b: 'ventilation', axis: 'z' },
  { id: 'structure-plumbing-x', a: 'structure', b: 'plumbing', axis: 'x' },
  { id: 'architecture-electrical-y', a: 'architecture', b: 'electrical', axis: 'y' },
]
const sweepRange = { from: -1, to: 1, steps: 41 }
const gridOffsets = Array.from({ length: sweepRange.steps }, (_, i) =>
  Math.round((sweepRange.from + i * (sweepRange.to - sweepRange.from) / (sweepRange.steps - 1)) * 1000) / 1000)
const axes: Axis[] = ['x', 'y', 'z']
const axisIndex: Record<Axis, number> = { x: 0, y: 1, z: 2 }
const axisArrow: Record<Axis, string> = { x: '↔ x', y: '↔ y', z: '↕ z' }
/** The element moved alone when none was chosen: the running example, a duct through a rated roof slab. Moving it
 *  up along z takes it out of the slab. */
const showcase = { ref: runningExample.service as ElementRef, against: runningExample.host.discipline as Discipline, axis: 'z' as Axis }
/** Pairs relative to 0 m: slots 1–3 of the reference palette (blue, orange, aqua), all-pairs in dark mode. */
const changeColors = { unchanged: '#338ced', gained: findingColor, lost: usedColor } as const
type Change = keyof typeof changeColors
const restColor = '#8a9aa2'
const lineColor = '#338ced'
/** Cost segments: the same three slots. */
const costColors = { query: '#338ced', tree: '#e76624', objectTrees: '#00a888' } as const
const listLimit = 300

type Item = { key: string; a: Element; b: Element; center: Point; floor: number | null; box: [Point, Point]; change: Change }
type Target = { ref: ElementRef; against: Discipline }

const count = (value: number) => value.toLocaleString('en-US')
const ms = (value: number) => value < 10 ? value.toFixed(2) + ' ms' : value < 1000 ? value.toFixed(1) + ' ms' : (value / 1000).toFixed(2) + ' s'
const metres = (value: number) => (value > 0 ? '+' : value < 0 ? '−' : '') + Math.abs(value).toFixed(2) + ' m'
const same = (x: number, y: number) => Math.abs(x - y) < 5e-4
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

function grow(bounds: [Point, Point], across: number, up: number): [Point, Point] {
  const by: Point = [across, across, up]
  return [bounds[0].map((value, i) => value - by[i]) as Point, bounds[1].map((value, i) => value + by[i]) as Point]
}

/** The cells' partners of a discipline (architecture × structure is not a cell). */
function partnersOf(data: DemoData, discipline: Discipline): Discipline[] {
  return data.manifest.cells.flatMap(cell => cell.a === discipline ? [cell.b] : cell.b === discipline ? [cell.a] : [])
}

/** One request through the GPU queue whenever `request` changes (by value); null skips. */
function useRun<Request, Response>(data: DemoData, label: string, request: Request | null, run: (request: Request, signal: AbortSignal) => Promise<Response>, delayMs = 0) {
  const [result, setResult] = useState<{ request: Request; response: Response } | null>(null)
  const [error, setError] = useState<{ key: string; text: string; code: string | null } | null>(null)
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
        setError(null)
        setPending(false)
      }).catch(failure => {
        if (stopped) return
        setError({ key, text: describeError(failure), code: (failure as { code?: string }).code ?? null })
        setPending(false)
      })
    }, delayMs)
    return () => { stopped = true; window.clearTimeout(timer) }
    // The request is captured by its JSON key.
  }, [key, data.queue])
  const current = result !== null && key !== '' && JSON.stringify(result.request) === key
  const currentError = error && error.key === key ? error : null
  return { result, current, response: current ? result.response : undefined, error: currentError, pending: pending && !currentError }
}

const notRecorded = (error: { code: string | null } | null) => error?.code === 'not_recorded'

export function useWhatIf(data: DemoData, live: SourceChoice, active: boolean, floor: number | null,
  openDrawer: (kind: DrawerKind) => void): TabOutput {
  const { manifest } = data
  const floors = manifest.floors
  const [mode, setMode] = useState<Mode>('discipline')
  const [presetId, setPresetId] = useState(presets[0].id)
  const [target, setTarget] = useState<Target>({ ref: showcase.ref, against: showcase.against })
  const [elementAxis, setElementAxis] = useState<Axis>(showcase.axis)
  const [offset, setOffset] = useState(0)
  const baselines = useBaselines(active)
  const [selectedKey, setSelectedKey] = useState('')
  const [focus, setFocus] = useState<{ box: [Point, Point]; at: number } | null>(null)
  /** Fly to the mode's region once it is known: on opening the tab, a new preset or a new element. */
  const [entryPending, setEntryPending] = useState(true)
  const preset = presets.find(item => item.id === presetId) ?? presets[0]
  const elementMode = mode === 'element'
  const axis = elementMode ? elementAxis : preset.axis

  // Request order: a = the fixed side, b = the moved side.
  const sideA: Side = elementMode ? { discipline: target.against } : { discipline: preset.a }
  const wholeB: Side = { discipline: elementMode ? target.ref.discipline : preset.b }
  const sideB: Side = elementMode ? { ...wholeB, ids: [target.ref.id] } : wholeB
  const movedElement = elementMode ? manifest.elements[target.ref.discipline]?.[target.ref.id] : undefined

  useEffect(() => { if (active) setEntryPending(true) }, [active])

  // Offsets: the 41 sweep offsets, plus (whole discipline) the offsets where TOUCH and Face were timed.
  const recorded = elementMode ? null
    : baselines?.presets.find(item => item.a === preset.a && item.b === preset.b && item.moved === 'b' && item.axis === preset.axis)?.offsets ?? null
  const positions = useMemo(() => [...new Set([...gridOffsets, ...(recorded ?? []).map(item => Math.round(item.offset * 1000) / 1000)])]
    .sort((x, y) => x - y), [recorded])
  const recordedHere = recorded?.find(item => same(item.offset, offset)) ?? null
  const vector = vectorOf(axis, offset)
  const moveTo = useCallback((next: number) => { setOffset(next); setSelectedKey('') }, [])
  const stepBy = (delta: number) => {
    const index = positions.findIndex(value => same(value, offset))
    const next = positions[Math.max(0, Math.min(positions.length - 1, (index < 0 ? 0 : index) + delta))]
    if (next !== undefined) moveTo(next)
  }

  // The sweep: pair counts at the 41 offsets, one worker run (the discipline, or the element's mask).
  const sweepRequest = useMemo((): SweepRequest => ({
    a: sideA, b: sideB, moved: 'b', axis, ...sweepRange, source: live.source,
  // The sides follow from the mode, preset and target.
  }), [mode, preset, target, axis, live.source])
  const sweep = useRun(data, 'Move & recheck: sweep', active && live.ready ? sweepRequest : null, demoApi.sweep)
  const sweepResponse = sweep.response
  const sweepMissing = notRecorded(sweep.error)

  // Pairs at 0 m and at the slider, untimed (timing stays with the sweep, in Explain). Replay serves moved pairs only
  // where a live answer was recorded (python -m backend.demo_record); elsewhere 422 not_recorded and a placeholder.
  const queryAt = (side: Side, at: number): QueryRequest => ({
    a: sideA, b: side, source: live.source, timed: false,
    ...(at !== 0 ? { offset: { side: 'b' as const, vector: vectorOf(axis, at) } } : {}),
  })
  const ready = active && live.ready
  const zero = useRun(data, 'Move & recheck: pairs at 0 m', ready ? queryAt(sideB, 0) : null, demoApi.query)
  const here = useRun(data, 'Move & recheck: pairs moved',
    ready && offset !== 0 ? queryAt(sideB, offset) : null, demoApi.query, 150)
  // One element: the rest of the building's pairs at 0 m (the whole join minus the element's own pairs).
  const whole = useRun(data, 'Move & recheck: the rest at 0 m', ready && elementMode ? queryAt(wholeB, 0) : null, demoApi.query)
  const hereMissing = offset !== 0 && notRecorded(here.error)

  const elementOf = useCallback((discipline: Discipline, id: number) => manifest.elements[discipline]?.[id], [manifest])
  const items = useMemo((): Item[] => {
    const zeroResponse = zero.response
    if (!zeroResponse) return []
    const [da, db] = [sideA.discipline, sideB.discipline]
    const make = (idA: number, idB: number, shift: Point, change: Change): Item[] => {
      const a = elementOf(da, idA)
      const raw = elementOf(db, idB)
      if (!a || !raw) return []
      const b = moved(raw, shift)
      const [low, high] = overlap(a, b, 0)
      const center = [0, 1, 2].map(i => (low[i] + high[i]) / 2) as Point
      return [{ key: idA + ':' + idB, a, b, center, floor: floorIndex(floors, center[2]), box: overlap(a, b, 0.6), change }]
    }
    if (offset === 0) return zeroResponse.pairs.flatMap(([x, y]) => make(x, y, [0, 0, 0], 'unchanged'))
    const moving = here.response
    // Gained, lost and unchanged only where both pair sets come from the same source.
    if (!moving || moving.source !== zeroResponse.source) return []
    const before = new Set(zeroResponse.pairs.map(([x, y]) => x + ':' + y))
    const after = new Set(moving.pairs.map(([x, y]) => x + ':' + y))
    return [
      ...moving.pairs.flatMap(([x, y]) => make(x, y, vector, before.has(x + ':' + y) ? 'unchanged' : 'gained')),
      ...zeroResponse.pairs.flatMap(([x, y]) => after.has(x + ':' + y) ? [] : make(x, y, [0, 0, 0], 'lost')),
    ]
    // vector follows from axis and offset; the sides from the mode.
  }, [zero.response, here.response, offset, axis, elementOf, floors, mode])
  const changes = useMemo(() => {
    const tally = { unchanged: 0, gained: 0, lost: 0 }
    for (const item of items) tally[item.change]++
    return tally
  }, [items])
  const known = offset === 0 ? Boolean(zero.response) : Boolean(zero.response && here.response && here.response.source === zero.response.source)

  // The rest of the building, one element mode: drawn from the same source as the element's pairs.
  const rest = useMemo((): Marker[] => {
    const wholeResponse = whole.response
    if (!elementMode || !wholeResponse || !zero.response || wholeResponse.source !== zero.response.source) return []
    const mine = new Set(zero.response.pairs.map(([x, y]) => x + ':' + y))
    return wholeResponse.pairs.flatMap(([x, y]) => {
      if (mine.has(x + ':' + y)) return []
      const a = elementOf(sideA.discipline, x), b = elementOf(sideB.discipline, y)
      if (!a || !b) return []
      const [low, high] = overlap(a, b, 0)
      return [{ key: 'rest ' + x + ':' + y, position: [0, 1, 2].map(i => (low[i] + high[i]) / 2) as Point, color: restColor, faded: true }]
    })
  }, [whole.response, zero.response, elementMode, elementOf, mode, target])

  const shown = useMemo(() => floor === null ? items : items.filter(item => item.floor === floor), [items, floor])
  // The floor rail: the pairs at this offset on each floor (lost ones are not at this offset).
  const floorCounts = useMemo((): FloorCounts | null => {
    if (!known) return null
    const counts = floors.map(() => 0)
    let total = 0
    for (const item of items) {
      if (item.change === 'lost') continue
      total++
      if (item.floor !== null) counts[item.floor]++
    }
    return { counts, total, what: 'pairs at ' + metres(offset), by: 'the storey around the centre of the overlap, computed in the browser' }
  }, [items, known, floors, offset])
  const selected = items.find(item => item.key === selectedKey)
  useEffect(() => {
    if (selectedKey && !items.some(item => item.key === selectedKey)) setSelectedKey('')
  }, [items, selectedKey])
  const select = useCallback((item: Item | undefined) => {
    setSelectedKey(item?.key ?? '')
    if (item) setFocus({ box: item.box, at: performance.now() })
  }, [])

  // Where the camera starts: around the element, or a region where the preset's pairs change.
  const entryBox = useMemo((): [Point, Point] | null => {
    if (elementMode) return movedElement ? grow(movedElement.bounds, 1.5, 0.8) : null
    if (preset.id === 'structure-ventilation-z') {
      const example = manifest.elements[showcase.ref.discipline]?.[showcase.ref.id]
      return example ? grow(example.bounds, 6, 2) : null
    }
    // The other presets: the 0 m pairs on the floor that holds most of them.
    if (!zero.response || offset !== 0 || !items.length) return null
    const byFloor = new Map<number | null, Item[]>()
    for (const item of items) byFloor.set(item.floor, [...(byFloor.get(item.floor) ?? []), item])
    const [, busiest] = [...byFloor].sort((p, q) => q[1].length - p[1].length)[0]
    const low = [0, 1, 2].map(i => Math.min(...busiest.map(item => item.center[i]))) as Point
    const high = [0, 1, 2].map(i => Math.max(...busiest.map(item => item.center[i]))) as Point
    return grow([low, high], 1, 1)
  }, [elementMode, movedElement, preset, manifest, zero.response, items, offset])
  useEffect(() => {
    if (!active || !entryPending || !entryBox) return
    setEntryPending(false)
    setFocus({ box: entryBox, at: performance.now() })
  }, [active, entryPending, entryBox])

  const sourceOf = (response: { source: string; recordedAt?: string | null } | undefined, date?: string | null): Provenance =>
    response?.source === 'live' ? { kind: 'live' } : { kind: 'recorded', date: dateOf(date ?? response?.recordedAt ?? undefined) }
  const sweepSource = sourceOf(sweepResponse)
  const baselineDate = dateOf(baselines?.measuredAt)

  // Counts: the sweep's at grid offsets; at a timed offset, Pierce's query recorded with TOUCH and Face.
  const sweepIndex = sweepResponse ? sweepResponse.offsets.findIndex(value => same(value, offset)) : -1
  const sweepZero = sweepResponse ? sweepResponse.offsets.findIndex(value => same(value, 0)) : -1
  const countHere = recordedHere ? recordedHere.pairs : sweepIndex >= 0 ? sweepResponse!.counts[sweepIndex] : undefined
  const sourceHere: Provenance = recordedHere ? { kind: 'recorded', date: baselineDate } : sweepSource
  const countZero = sweepZero >= 0 ? sweepResponse!.counts[sweepZero] : undefined

  const scene = useMemo((): TabOutput['scene'] => {
    const layers: Record<Discipline, LayerStyle> = {
      structure: { visible: true, opacity: 0.06 }, architecture: { visible: true, opacity: 0.04 },
      ventilation: { visible: false, opacity: 1 }, plumbing: { visible: false, opacity: 1 }, electrical: { visible: false, opacity: 1 },
    }
    layers[sideA.discipline] = { visible: true, opacity: 0.16 }
    layers[sideB.discipline] = { visible: true, opacity: elementMode ? 0.14 : 0.45 }
    const highlights: Highlight[] = selected ? [
      { key: 'selected a', color: findingSelected, opacity: 0.8, elements: [[sideA.discipline, selected.a.id]] },
      ...(elementMode ? [] : [{ key: 'selected b', color: findingSelected, elements: [[sideB.discipline, selected.b.id]] as [Discipline, number][] }]),
    ] : []
    const markers: Marker[] = [...rest, ...items.map(item => ({ key: item.key, position: item.center, color: changeColors[item.change] }))]
    const movedView: MovedElement | null = elementMode && movedElement
      ? { discipline: target.ref.discipline, id: target.ref.id, vector, color: findingSelected } : null
    return {
      ...emptyScene, layers, highlights, markers, activeKey: selectedKey,
      offsets: elementMode ? {} : { [sideB.discipline]: vector } as Partial<Record<Discipline, Point>>,
      focus, moved: movedView,
    }
    // vector follows from axis and offset; the sides from the mode.
  }, [mode, preset, target, offset, axis, items, rest, selected, selectedKey, focus, movedElement])

  const elementName = movedElement ? `${kindOf(movedElement)} ${movedElement.name}` : `${labels[target.ref.discipline]} ${target.ref.id}`
  const explanation = useExplanation(elementMode, sweepResponse, sweepSource, zero.response, here.response, offset, axis,
    elementMode ? elementName : labels[preset.b], labels[sideA.discipline].toLowerCase())

  const changeLegend = known && offset !== 0
    ? <span className="whatif-legend">{(['gained', 'lost', 'unchanged'] as Change[]).map(change =>
      <span key={change}><i style={{ background: changeColors[change] }} />{count(changes[change])} {change}</span>)}</span>
    : null
  const pairsPlaceholder = hereMissing
    ? <Placeholder what={`pairs at ${metres(offset)}`}>{''}</Placeholder> : null
  const answerInfo = elementMode
    ? <>
      <p>{elementName} moves alone, {axisArrow[axis]}; the rest of the building stays where it is.</p>
      <p>Moving one element rebuilds nothing: the rays shift and the masks select. Pierce still traces the other
        discipline’s edges. TOUCH and Face were not timed for one element, so they are not compared here.</p>
      <p>Grey dots: the rest of the building’s pairs at 0 m, from the same source.</p>
    </>
    : <>
      <p>All {labels[preset.b].toLowerCase()} moves {axisArrow[axis]} against {labels[preset.a].toLowerCase()}.
        Pierce counts the pairs whose surfaces cross or touch at each offset, on the data already on the GPU: the rays move, nothing
        is rebuilt or uploaded.</p>
      <p>Dots: blue unchanged, orange gained, aqua lost against 0 m, when the pairs at both offsets come from the
        same source. Replay serves recorded live answers at the slider positions.</p>
      {recordedHere && <p>At this offset the count is Pierce’s own query, recorded with the TOUCH and Face timings.</p>}
    </>

  // The 0 m count and the moved count can come from different recordings: then each gets its own dot.
  const zeroSource = zero.response ? sourceOf(zero.response) : undefined
  const hereSource = offset !== 0 && here.response && known ? sourceOf(here.response) : undefined
  const splitSources = !!zeroSource && !!hereSource && JSON.stringify(zeroSource) !== JSON.stringify(hereSource)
  const answer = elementMode
    ? <Answer pending={zero.pending || here.pending}
      value={zero.response ? <>{count(zero.response.counts.total)}{hereSource ? <> → {count(here.response!.counts.total)}</> : ''}</> : '…'}
      words={!hereSource ? <>crossing pairs at 0 m</>
        : splitSources ? <>crossing pairs, 0 m <SourceDot source={zeroSource!} /> → {metres(offset)} <SourceDot source={hereSource} /></>
        : <>crossing pairs, 0 m → {metres(offset)}</>}
      source={splitSources ? undefined : zeroSource} info={answerInfo}
      sub={offset !== 0 && hereMissing ? <>{metres(offset)}: {pairsPlaceholder}</> : changeLegend}>
      <AnswerActions openDrawer={openDrawer} />
    </Answer>
    : <Answer pending={sweep.pending}
      value={countHere !== undefined ? count(countHere) : sweep.error ? '—' : '…'}
      words={<>pairs at {metres(offset)}{recordedHere && countHere !== undefined && <> <SourceDot source={sourceHere} /></>}
        {offset !== 0 && countZero !== undefined && <>, {count(countZero)} at 0 m{recordedHere && <> <SourceDot source={sweepSource} /></>}</>}</>}
      // Two recordings (the baselines' session, the sweep) get a dot each; one source gets one dot.
      source={countHere !== undefined && !recordedHere ? sourceHere : undefined} info={answerInfo}
      sub={sweep.error && !sweepMissing ? <span className="demo-error">{sweep.error.text}</span>
        : offset !== 0 ? (pairsPlaceholder ?? changeLegend) : null}>
      {selected ? <PairActions item={selected} onMove={() => {
        setTarget({ ref: { discipline: preset.b, id: selected.b.id }, against: preset.a })
        setElementAxis(preset.axis)
        setMode('element')
        setOffset(0)
        setSelectedKey('')
        setEntryPending(true)
      }} /> : <AnswerActions openDrawer={openDrawer} />}
    </Answer>

  const switchMode = (next: Mode) => {
    if (next === mode) return
    setMode(next)
    setOffset(0)
    setSelectedKey('')
    setEntryPending(true)
  }

  const hud = <>
    <section className="demo-panel whatif-panel" aria-label="Move and recheck">
      <div className="demo-segmented" role="group" aria-label="What moves">
        <button type="button" aria-pressed={!elementMode} onClick={() => switchMode('discipline')}>Whole discipline</button>
        <button type="button" aria-pressed={elementMode} onClick={() => switchMode('element')}>One element</button>
      </div>
      {!elementMode ? <select className="demo-select whatif-preset" value={presetId} aria-label="Move" onChange={event => {
        setPresetId(event.target.value)
        setSelectedKey('')
        setEntryPending(true)
      }}>
        {presets.map(item => <option key={item.id} value={item.id}>{labels[item.b]} {axisArrow[item.axis]} · {labels[item.a].toLowerCase()}</option>)}
      </select>
        : <div className="whatif-element">
          <p className="whatif-element-name" title={elementName}><i style={{ background: findingSelected }} />{elementName}</p>
          <div className="whatif-element-controls">
            <select className="demo-select" value={target.against} aria-label="Against" onChange={event => {
              setTarget(value => ({ ...value, against: event.target.value as Discipline }))
              setSelectedKey('')
            }}>
              {partnersOf(data, target.ref.discipline).map(item => <option key={item} value={item}>· {labels[item].toLowerCase()}</option>)}
            </select>
            <div className="demo-segmented" role="group" aria-label="Axis">
              {axes.map(item => <button key={item} type="button" aria-pressed={item === elementAxis}
                onClick={() => { setElementAxis(item); setSelectedKey('') }}>{item}</button>)}
            </div>
          </div>
        </div>}
      <OffsetSlider offset={offset} positions={positions} timed={recorded?.map(item => item.offset) ?? []} onOffset={moveTo}
        onStep={stepBy} />
      {elementMode && sweepMissing ? <p className="whatif-curve-missing"><Placeholder what="this element’s pairs over 41 offsets" /></p>
        : sweepResponse ? <SweepChart response={sweepResponse} offset={offset} onOffset={moveTo} source={sweepSource}
          moved={elementMode ? elementName : labels[preset.b]} axis={axis} />
          : sweep.error ? <p className="demo-error" role="alert">{sweep.error.text}</p> : <p className="demo-muted">…</p>}
      <div className="demo-params"><SourceToggle choice={live} liveTitle="Runs the sweep and the moved queries on the GPU now." /></div>
    </section>
    {recordedHere && baselines && <CostPanel entry={recordedHere} baselines={baselines} moved={labels[preset.b]} />}
  </>

  const results = <PairList items={shown} total={items.length} floors={floors} floor={floor} selectedKey={selectedKey} onSelect={select}
    ready={known} missing={hereMissing} offset={offset} />

  return {
    scene, hud, answer, results, explanation, resultsTitle: 'Pairs', ownsEntryCamera: true, floorCounts,
    step: stepBy,
    onPick: key => select(items.find(item => item.key === key)),
    onBackground: () => setSelectedKey(''),
  }
}

function AnswerActions({ openDrawer }: { openDrawer: (kind: DrawerKind) => void }) {
  return <>
    <button type="button" className="demo-ghost demo-small" onClick={() => openDrawer('results')}>List</button>
    <button type="button" className="demo-ghost demo-small" onClick={() => openDrawer('explain')}>Explain</button>
  </>
}

/** A picked pair: its two elements, and moving the moved discipline's element alone. */
function PairActions({ item, onMove }: { item: Item; onMove: () => void }) {
  return <>
    <span className="whatif-pair">{kindOf(item.a)} × {kindOf(item.b)}</span>
    <button type="button" className="demo-button demo-small" onClick={onMove}>Move this {kindOf(item.b).toLowerCase()} alone</button>
  </>
}

/** −1 to +1 m, snapped to the offsets Pierce answered; ticks mark where TOUCH and Face were timed. */
function OffsetSlider({ offset, positions, timed, onOffset, onStep }: {
  offset: number; positions: number[]; timed: number[]; onOffset: (offset: number) => void; onStep: (delta: number) => void
}) {
  const snap = (value: number) => positions.reduce((best, item) => Math.abs(item - value) < Math.abs(best - value) ? item : best, positions[0])
  const keydown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    const delta = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1, PageUp: 5, PageDown: -5 }[event.key]
    if (delta !== undefined) { event.preventDefault(); onStep(delta) }
    else if (event.key === 'Home' || event.key === 'End') { event.preventDefault(); onOffset(event.key === 'Home' ? positions[0] : positions[positions.length - 1]) }
  }
  const at = (value: number) => (value - sweepRange.from) / (sweepRange.to - sweepRange.from)
  return <div className="demo-slider whatif-slider">
    <span className="demo-param-label"><strong>{metres(offset)}</strong>
      {offset !== 0 && <button type="button" className="demo-link" onClick={() => onOffset(0)}>0 m</button>}</span>
    <div className="whatif-track">
      <input type="range" min={sweepRange.from} max={sweepRange.to} step={0.001} value={offset} aria-label="Offset"
        aria-valuetext={metres(offset)} onChange={event => onOffset(snap(Number(event.target.value)))} onKeyDown={keydown} />
      {timed.map(value => <button key={value} type="button" className="whatif-tick" data-current={same(value, offset) || undefined}
        style={{ left: `calc(8px + (100% - 16px) * ${at(value)})` }} onClick={() => onOffset(snap(value))}
        aria-label={`${metres(value)}: TOUCH and Face timed here`} title={`${metres(value)}: TOUCH and Face timed here`} />)}
    </div>
  </div>
}

/** Which way a move along each axis goes, for the chart's axis title. */
const axisEnds: Record<Axis, [string, string]> = { x: ['← −x', '+x →'], y: ['← −y', '+y →'], z: ['↓ down', 'up ↑'] }

/** Pairs per offset: one series and a crosshair that snaps to the offsets. */
function SweepChart({ response, offset, onOffset, moved: movedName, axis, source }: {
  response: SweepResponse; offset: number; onOffset: (offset: number) => void; moved: string; axis: Axis; source: Provenance
}) {
  const [hover, setHover] = useState<number | null>(null)
  const svg = useRef<SVGSVGElement>(null)
  const width = 360, height = 134, left = 40, right = 8, top = 8, bottom = 32
  const { offsets, counts } = response
  const top_ = niceCeil(Math.max(...counts, 1))
  const x = (value: number) => left + (value - offsets[0]) / (offsets[offsets.length - 1] - offsets[0] || 1) * (width - left - right)
  const y = (value: number) => top + (1 - value / top_) * (height - top - bottom)
  const path = offsets.map((value, i) => (i ? 'L' : 'M') + x(value).toFixed(1) + ' ' + y(counts[i]).toFixed(1)).join(' ')
  const nearest = (clientX: number) => {
    const box = svg.current!.getBoundingClientRect()
    const px = (clientX - box.left) / box.width * width
    let best = 0
    offsets.forEach((value, i) => { if (Math.abs(x(value) - px) < Math.abs(x(offsets[best]) - px)) best = i })
    return best
  }
  const index = offsets.findIndex(value => same(value, offset))
  const shown = hover ?? (index >= 0 ? index : null)
  const short = (value: number) => value >= 10000 ? (value / 1000).toFixed(0) + 'K' : value >= 1000 ? (value / 1000).toFixed(1) + 'K' : count(value)
  return <figure className="demo-sweep whatif-sweep">
    <svg ref={svg} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`Pairs per offset as ${movedName} moves`}
      onPointerMove={event => setHover(nearest(event.clientX))} onPointerLeave={() => setHover(null)}
      onClick={event => onOffset(offsets[nearest(event.clientX)])}>
      {[0, top_].map(tick => <g key={tick}>
        <line x1={left} x2={width - right} y1={y(tick)} y2={y(tick)} className="demo-grid" />
        <text x={left - 5} y={y(tick) + 3.5} textAnchor="end" className="demo-axis">{short(tick)}</text>
      </g>)}
      <text transform={`translate(9 ${(top + height - bottom) / 2}) rotate(-90)`} textAnchor="middle" className="demo-axis demo-axis-title">pairs</text>
      {[-1, 0, 1].map(tick => <text key={tick} x={x(tick)} y={height - bottom + 12} textAnchor={tick < 0 ? 'start' : tick > 0 ? 'end' : 'middle'}
        className="demo-axis">{tick === 0 ? '0 = as drawn' : metres(tick)}</text>)}
      <text x={x(-1)} y={height - 3} className="demo-axis demo-axis-title">{axisEnds[axis][0]}</text>
      <text x={x(0)} y={height - 3} textAnchor="middle" className="demo-axis demo-axis-title">{movedName} moved</text>
      <text x={x(1)} y={height - 3} textAnchor="end" className="demo-axis demo-axis-title">{axisEnds[axis][1]}</text>
      <line x1={x(0)} x2={x(0)} y1={top} y2={height - bottom} className="demo-reference" />
      <path d={path} fill="none" stroke={lineColor} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
      {hover !== null && <line x1={x(offsets[hover])} x2={x(offsets[hover])} y1={top} y2={height - bottom} className="demo-crosshair" />}
      {index >= 0 && <circle cx={x(offsets[index])} cy={y(counts[index])} r={4} fill={lineColor} className="demo-dot" />}
      {hover !== null && hover !== index && <circle cx={x(offsets[hover])} cy={y(counts[hover])} r={4} fill={lineColor} className="demo-dot" />}
    </svg>
    <figcaption className="whatif-sweep-caption">
      {hover !== null ? <>{metres(offsets[hover])}: <strong>{count(counts[hover])}</strong></> : shown !== null ? <>{metres(offsets[shown])}: <strong>{count(counts[shown])}</strong></> : null}
      <SourceDot source={source} />
      <InfoTip label="The curve" side="below">
        <p>Pairs at each of the {offsets.length} offsets, one worker sweep: the rays move, nothing is rebuilt, one
          hash table serves every offset. Its time is in Explain. The ◇ under the slider mark where TOUCH and Face
          were timed.</p>
      </InfoTip>
    </figcaption>
  </figure>
}

function niceCeil(value: number) {
  const power = 10 ** Math.floor(Math.log10(value))
  for (const step of [1, 2, 2.5, 5, 10]) if (step * power >= value) return step * power
  return 10 * power
}

function PairList({ items, total, floors, floor, selectedKey, onSelect, ready, missing, offset }: {
  items: Item[]; total: number; floors: Floor[]; floor: number | null; selectedKey: string; onSelect: (item: Item) => void
  ready: boolean; missing: boolean; offset: number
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
  if (missing) return <p className="demo-muted"><Placeholder what={`pairs at ${metres(offset)}`} /></p>
  if (!ready) return <p className="demo-muted">…</p>
  return <div className="demo-results" ref={list}>
    <p className="demo-muted">
      {count(items.length)}{floor !== null ? ' of ' + count(total) : ''} pairs{floor !== null ? ' on ' + floorLabel(floors[floor]) : ''}
      {items.length > listLimit ? `; the first ${listLimit} are listed` : ''}.{' '}
      <SourceDot source={{ kind: 'browser', what: 'floor from the centre of the bounding-box overlap; gained and lost against 0 m' }} />
    </p>
    {groups.map(([floorId, rows]) => <section key={String(floorId)} className="demo-result-floor">
      <h3>{floorId === null ? 'Outside the storeys' : floorLabel(floors[floorId])}</h3>
      <ul>{rows.map(item => <li key={item.key}>
        <button type="button" aria-pressed={item.key === selectedKey} onClick={() => onSelect(item)}>
          <i style={{ background: changeColors[item.change] }} />
          <span>{kindOf(item.a)} × {kindOf(item.b)}</span><small>{item.a.name} · {item.b.name}{item.change !== 'unchanged' ? ' · ' + item.change : ''}</small>
        </button>
      </li>)}</ul>
    </section>)}
  </div>
}

/** The Explain drawer: the sweep (its time lives here), or the element's pairs at 0 m before its sweep exists. */
function useExplanation(elementMode: boolean, sweep: SweepResponse | undefined, sweepSource: Provenance,
  zero: QueryResponse | undefined, here: QueryResponse | undefined, offset: number, axis: Axis, moved: string, against: string): Explanation | null {
  const untimed = 'The pairs at 0 m and at the slider come from untimed queries (one pass each, no warm-up): only the sweep is timed.'
  if (sweep) {
    const index = sweep.offsets.findIndex(value => same(value, offset))
    return {
      title: `${moved} moves ${axisArrow[axis]} against ${against}`, source: sweep.source, provenance: sweepSource,
      steps: [{
        label: `sweep: ${moved}${elementMode ? ' alone (a query-time mask)' : ''} moved ${axisArrow[axis]} through ${sweep.offsets.length} offsets`,
        kind: 'pierce', pairs: index >= 0 ? sweep.counts[index] : 0, ms: sweep.nativeMs, masksAppliedBy: sweep.masksAppliedBy ?? undefined,
      }],
      notes: [
        elementMode ? 'One worker sweep: the rays move, nothing is rebuilt, the element’s mask is uploaded once, and one hash table serves every offset.'
          : 'One worker sweep: the rays move, nothing is rebuilt or uploaded, and one hash table serves every offset.',
        `The step’s pairs are the count at ${metres(offset)}; its time is the whole sweep (estimate, allocation and every offset), median of ${sweep.runsMs.length} runs.`,
        ...(index >= 0 ? [`Within the sweep, ${metres(offset)} took ${ms(sweep.queryMs[index])}: clearing the table, the traces and the count. That is not a query’s time: a single query also estimates, allocates its table and downloads its pairs.`] : []),
        `Table sized for ${count(sweep.sizing.pairs)} pairs (${sweep.sizing.source === 'recorded' ? 'recorded count' : 'the largest count seen at a nearby offset'}); ${sweep.attempts.every(value => value === 1) ? 'every offset fit on the first attempt' : 'some offsets needed a second attempt'}.`,
        ...(sweep.zeroEqualsRecorded !== null ? [sweep.zeroEqualsRecorded ? 'At 0 the sweep counts exactly the recorded, verified pairs.' : 'At 0 the sweep’s count differs from the recorded pairs.'] : []),
        ...(sweep.device ? [`Recorded on ${sweep.device}${sweep.pierceCommit ? ', Pierce ' + sweep.pierceCommit.slice(0, 7) : ''}.`] : []),
        untimed,
      ],
      backendMs: sweep.backendMs, backendLabel: 'The whole sweep request on the server', query: sweep.query,
      timedWhat: `the whole sweep through ${sweep.offsets.length} offsets`,
      warmup: sweep.warmup ?? null,
    }
  }
  const response = offset !== 0 && here ? here : zero
  if (!response) return null
  return {
    title: `${moved} moves ${axisArrow[axis]} against ${against}`, source: response.source,
    provenance: response.source === 'live' ? { kind: 'live' } : { kind: 'recorded', date: dateOf(response.recordedAt ?? undefined) },
    steps: [{
      label: `${moved}${elementMode ? ' alone (a query-time mask)' : ''} at ${metres(offset !== 0 && here ? offset : 0)}`,
      kind: 'pierce', pairs: response.counts.total, ms: null, masksAppliedBy: response.metrics.masksAppliedBy ?? undefined,
    }],
    notes: [
      ...(elementMode ? ['Moving one element rebuilds nothing: the rays shift and the masks select.'] : []),
      untimed,
    ],
    backendMs: response.metrics.backendMs, backendLabel: 'The whole request on the server', query: response.query,
    livePairsEqualRecorded: response.livePairsEqualRecorded ?? undefined,
  }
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
function CostPanel({ entry, baselines, moved: movedName }: { entry: WhatIfOffset; baselines: WhatIfBaselines; moved: string }) {
  const date = dateOf(baselines.measuredAt)
  const rows: { system: string; note: string; segments: Segment[]; source: Provenance }[] = [
    { system: 'Pierce', note: 'moves its rays over the data already on the GPU', source: { kind: 'recorded', date },
      segments: [{ kind: 'query', label: 'query', value: entry.pierce.medianMs }] },
    { system: 'TOUCH', note: `rebuilds its tree on ${labels[entry.touch.treeSide].toLowerCase()} and every element’s triangle tree, then joins`,
      source: { kind: 'baseline', system: 'TOUCH', date },
      segments: [
        { kind: 'tree', label: 'tree', value: entry.touch.treeBuildMs },
        { kind: 'objectTrees', label: 'per-element triangle trees', value: entry.touch.objectTreesMs },
        { kind: 'query', label: 'join', value: entry.touch.joinMs },
      ] },
    { system: 'Face', note: 'rebuilds its triangle tree, then queries', source: { kind: 'baseline', system: 'Face', date },
      segments: [{ kind: 'tree', label: 'triangle tree', value: entry.face.buildMs }, { kind: 'query', label: 'query', value: entry.face.queryMs }] },
  ]
  const total = (row: typeof rows[number]) => row.segments.reduce((sum, segment) => sum + segment.value, 0)
  const longest = Math.max(...rows.map(total), 1)
  return <section className="demo-panel whatif-cost" aria-label="Cost of this move">
    <p className="demo-eyebrow">This move, timed <InfoTip label="How it was timed">
      <p>{movedName} moved {metres(entry.offset)}: each system answers the moved building once. Pierce and Face: medians of 5 runs; TOUCH: the run with the median join time. Measured
        in one session on {baselines.hardware.gpu} and {baselines.hardware.cpu}; TOUCH and Face ran in WSL.</p>
      <ul>{rows.map(row => <li key={row.system}>{row.system} {row.note}: {row.segments.map(segment => `${segment.label} ${ms(segment.value)}`).join(' + ')}</li>)}</ul>
      <p>Bars: blue a query or join, orange building a tree, aqua building per-element triangle trees.</p>
      <p>{entry.samePairs ? `All three return the same ${count(entry.pairs)} pairs at this offset.`
        : 'The systems’ pairs differ at this offset; the recording lists each difference.'}</p>
    </InfoTip></p>
    <div className="demo-cost">
      {rows.map(row => <div key={row.system} className="demo-cost-row whatif-cost-row">
        <p><strong>{row.system}</strong> <span>{ms(total(row))}</span> <SourceDot source={row.source} /></p>
        <div className="demo-cost-bar" role="img" aria-label={`${row.system}: ${row.segments.map(segment => `${segment.label} ${ms(segment.value)}`).join(', ')}`}>
          {row.segments.map(segment => <i key={segment.label} title={`${segment.label}: ${ms(segment.value)}`}
            style={{ width: `max(2px, ${100 * segment.value / longest}%)`, background: costColors[segment.kind] }} />)}
        </div>
      </div>)}
    </div>
  </section>
}
