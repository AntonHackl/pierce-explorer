// Move & recheck (/demo/what-if): move a whole discipline, or one element, and ask again. Pierce answers on the data
// already on the GPU: the rays move and query-time masks select; nothing is rebuilt. The 3D view carries the answer
// (pairs gained, lost and unchanged against 0 m); the left dock holds the move, its curve and, at the timed offsets,
// what the same move costs Face and TOUCH.
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { PageIntro } from '../ExplorerHeader'
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import type { Discipline, Element, Floor, Point } from '../ifcModel'
import { floorIndex, floorLabel, kindOf, labels } from '../ifcModel'
import { describeError } from './client'
import type { Outcome } from './requestQueue'
import type { Highlight, LayerStyle, Marker, MovedElement } from './DemoScene'
import type { Explanation } from './Explain'
import type { SourceChoice } from './LiveControls'
import { SourceSwitch } from './LiveControls'
import { Icon } from '../icons'
import { findingSelected } from './palette'
import { changeColors as themeChanges, systemColors } from '../theme'
import type { SystemKey } from '../theme'
import type { Provenance } from './SourceTag'
import { dateOf } from './SourceTag'
import type { DemoData, FloorCounts, LegendItem, OpenDrawer, TabOutput } from './tab'
import { emptyScene } from './tab'
import type { ElementRef, QueryRequest, QueryResponse, Side, SweepRequest, SweepResponse, WhatIfBaselines, WhatIfOffset } from './api'
import { demoApi } from './api'
import { AnswerStrip, InfoTip, Placeholder, SourceDot, SourceLabel, formatDay, usePageLimit, useRovingList } from './kit'
import type { PageLimit } from './kit'
import { runningExample } from './example'

type Axis = 'x' | 'y' | 'z'
type Mode = 'discipline' | 'element'
/** The recorded What-if presets (plan E3): replay answers exactly these sweeps, −1 to +1 m in 41 steps. a stays,
 *  b moves. */
type Preset = { id: string; a: Discipline; b: Discipline; axis: Axis }
const presets: Preset[] = [
  { id: 'structure-ventilation-z', a: 'structure', b: 'ventilation', axis: 'z' },
  { id: 'structure-plumbing-x', a: 'structure', b: 'plumbing', axis: 'x' },
  { id: 'architecture-electrical-y', a: 'architecture', b: 'electrical', axis: 'y' },
]
const sweepRange = { from: -1, to: 1, steps: 41 }
const round = (value: number) => Math.round(value * 1000) / 1000
const gridOffsets = Array.from({ length: sweepRange.steps }, (_, i) =>
  round(sweepRange.from + i * (sweepRange.to - sweepRange.from) / (sweepRange.steps - 1)))
const axes: Axis[] = ['x', 'y', 'z']
const axisIndex: Record<Axis, number> = { x: 0, y: 1, z: 2 }
/** How a move along each axis reads in a sentence, and the words at the curve's two ends. */
const axisWords: Record<Axis, string> = { x: 'along x', y: 'along y', z: 'vertically' }
const axisEnds: Record<Axis, [string, string]> = { x: ['−x', '+x'], y: ['−y', '+y'], z: ['down', 'up'] }
const presetLabel = (preset: Preset) => `${labels[preset.b]} · ${preset.axis.toUpperCase()} / ${labels[preset.a]}`
const presetSpoken = (preset: Preset) =>
  `${labels[preset.b]} moves ${axisWords[preset.axis]} (${preset.axis}); ${labels[preset.a].toLowerCase()} stays fixed`
/** The element moved alone when none was chosen: the running example, a duct through a rated roof slab. Moving it
 *  up along z takes it out of the slab. */
const showcase = { ref: runningExample.service as ElementRef, against: runningExample.host.discipline as Discipline, axis: 'z' as Axis }
/** Pairs relative to 0 m: slots 1–3 of the reference palette (blue, orange, aqua), all-pairs in dark mode. */
const changeColors = { unchanged: themeChanges.unchanged, gained: themeChanges.gained, lost: themeChanges.lost } as const
type Change = keyof typeof changeColors
const changeWords: Record<Change, string> = { unchanged: 'Unchanged', gained: 'Gained', lost: 'Lost' }
const restColor = themeChanges.context
const lineColor = themeChanges.unchanged
/** The timing breakdown's segments: building a tree, building the per-element triangle trees, the query or join. */
const costColors = { query: '#338ced', tree: '#e76624', objectTrees: '#00a888' } as const
const listLimit = 300

type Item = { key: string; a: Element; b: Element; center: Point; floor: number | null; box: [Point, Point]; change: Change }
type Target = { ref: ElementRef; against: Discipline }

const count = (value: number) => value.toLocaleString('en-US')
// An amount and its unit never wrap apart (a no-break space between them).
const ms = (value: number) => value < 10 ? value.toFixed(2) + '\u00a0ms' : value < 1000 ? value.toFixed(1) + '\u00a0ms' : (value / 1000).toFixed(2) + '\u00a0s'
const metres = (value: number) => Math.abs(value) < 5e-4 ? '0\u00a0m' : (value > 0 ? '+' : '−') + Math.abs(value).toFixed(2) + '\u00a0m'
const same = (x: number, y: number) => Math.abs(x - y) < 5e-4
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)
/** "a", "a and b", "a, b and c". */
const listWords = (words: string[]) => words.length < 2 ? words.join('') : words.slice(0, -1).join(', ') + ' and ' + words[words.length - 1]
const vectorOf = (axis: Axis, offset: number): Point => {
  const vector: Point = [0, 0, 0]
  vector[axisIndex[axis]] = offset
  return vector
}
/** An element as a list shows it: its short kind and the IFC GlobalId the model supplies (never parsed from its name). */
const shortName = (element: Element) => `${kindOf(element)} · ${element.globalId}`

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

/** One request's answer, whenever `request` changes (by value); null skips. Paused (the tab is away), it starts
 *  nothing new and keeps the answer it has: coming back finds the same pairs, selection and pages. A return to the
 *  request still running (its key again) waits for it rather than sending it twice, also after a detour that was
 *  already submitted (the queue then drops the detour); a failure belongs to its attempt, so leaving the request, or
 *  trying it again, forgets it. */
function useRun<Request, Response>(data: DemoData, label: string, request: Request | null, run: (request: Request, signal: AbortSignal) => Promise<Response>, delayMs = 0, paused = false) {
  const [result, setResult] = useState<{ request: Request; response: Response } | null>(null)
  const [error, setError] = useState<{ key: string; text: string; code: string | null } | null>(null)
  /** Bumped by `retry`: the same request again after a failure. */
  const [attempt, setAttempt] = useState(0)
  /** The latest request sent, while it runs (the queue's newest of this label: the only one that can still answer). */
  const running = useRef<{ key: string; outcome: Promise<Outcome<Response>> } | null>(null)
  const key = request === null ? '' : JSON.stringify(request)
  useEffect(() => {
    if (request === null || paused) return
    if (result && JSON.stringify(result.request) === key) return
    let stopped = false
    const settle = (outcome: Promise<Outcome<Response>>) => outcome.then(answer => {
      if (stopped || answer.superseded) return
      setResult({ request, response: answer.value })
      setError(null)
    }).catch(failure => {
      if (stopped) return
      setError({ key, text: describeError(failure), code: (failure as { code?: string }).code ?? null })
    })
    let timer = 0
    const reuse = running.current?.key === key ? running.current.outcome : null
    if (reuse) void settle(reuse)
    else timer = window.setTimeout(() => {
      const outcome = data.queue.submit(label, signal => run(request, signal), key)
      running.current = { key, outcome }
      const done = () => { if (running.current?.outcome === outcome) running.current = null }
      outcome.then(done, done)
      void settle(outcome)
    }, delayMs)
    return () => {
      stopped = true
      window.clearTimeout(timer)
      // Leaving this request (or trying it again) forgets its failure: a return never shows the old error first.
      setError(current => current?.key === key ? null : current)
    }
    // The request is captured by its JSON key.
  }, [key, data.queue, paused, attempt])
  const current = result !== null && key !== '' && JSON.stringify(result.request) === key
  const currentError = error && error.key === key ? error : null
  /** Waiting: a request to answer, no answer to it yet, and no failure. */
  const pending = key !== '' && !paused && !current && !currentError
  // The failure goes in the same render as the new attempt starts (the list's focus rule reads it).
  const retry = useCallback(() => { setError(null); setAttempt(value => value + 1) }, [])
  return { result, current, response: current ? result.response : undefined, error: currentError, pending, retry }
}

const notRecorded = (error: { code: string | null } | null) => error?.code === 'not_recorded'

export function useWhatIf(data: DemoData, live: SourceChoice, active: boolean, floor: number | null,
  openDrawer: OpenDrawer): TabOutput {
  const { manifest } = data
  const floors = manifest.floors
  const [mode, setMode] = useState<Mode>('discipline')
  const [presetId, setPresetId] = useState(presets[0].id)
  const [target, setTarget] = useState<Target>({ ref: showcase.ref, against: showcase.against })
  const [elementAxis, setElementAxis] = useState<Axis>(showcase.axis)
  const [offset, setOffset] = useState(0)
  /** Said once to screen readers when a choice resets the offset. */
  const [notice, setNotice] = useState('')
  const baselines = useBaselines(active)
  const [selectedKey, setSelectedKey] = useState('')
  /** Where the camera goes: a framing the visitor asked for (Focus on move, an element moved alone), held until the
   *  floor, the mode or the tab changes, and a pair's close-up, held while that pair is selected. The later one leads;
   *  closing the pair returns to the framing, and releasing the framing to the view before it. */
  const [framing, setFraming] = useState<{ box: [Point, Point]; at: number } | null>(null)
  const [closeUp, setCloseUp] = useState<{ box: [Point, Point]; at: number; pair: string } | null>(null)
  const releaseView = useCallback(() => setFraming(null), [])
  useEffect(releaseView, [floor, releaseView])
  // The tab opens on the overview (the shell fits it), so a framing from an earlier visit is not kept.
  useEffect(() => { if (!active) releaseView() }, [active, releaseView])
  const preset = presets.find(item => item.id === presetId) ?? presets[0]
  const elementMode = mode === 'element'
  const axis = elementMode ? elementAxis : preset.axis

  // Request order: a = the fixed side, b = the moved side.
  const sideA: Side = elementMode ? { discipline: target.against } : { discipline: preset.a }
  const wholeB: Side = { discipline: elementMode ? target.ref.discipline : preset.b }
  const sideB: Side = elementMode ? { ...wholeB, ids: [target.ref.id] } : wholeB
  const movedElement = elementMode ? manifest.elements[target.ref.discipline]?.[target.ref.id] : undefined
  /** Whether an element shows on the shown floor: its height overlaps the floor's section (All floors: always). */
  const onFloor = useCallback((element: Element) => floor === null
    || (element.bounds[0][2] < floors[floor].bounds[1] && element.bounds[1][2] > floors[floor].bounds[0]), [floor, floors])

  // Offsets: the 41 sweep offsets, plus (whole discipline) the offsets where TOUCH and Face were timed.
  const recordedOf = useCallback((item: Preset) => baselines?.presets.find(entry =>
    entry.a === item.a && entry.b === item.b && entry.moved === 'b' && entry.axis === item.axis)?.offsets ?? null, [baselines])
  const stopsOf = useCallback((recorded: WhatIfOffset[] | null) =>
    [...new Set([...gridOffsets, ...(recorded ?? []).map(item => round(item.offset))])].sort((x, y) => x - y), [])
  const recorded = elementMode ? null : recordedOf(preset)
  const positions = useMemo(() => stopsOf(recorded), [recorded, stopsOf])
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
  const sweep = useRun(data, 'Move & recheck: sweep', live.ready ? sweepRequest : null, demoApi.sweep, 0, !active)
  const sweepResponse = sweep.response
  const sweepMissing = notRecorded(sweep.error)

  // Pairs at 0 m and at the slider, untimed (timing stays with the sweep, in Explain). Replay serves moved pairs only
  // where a live answer was recorded (python -m backend.demo_record); elsewhere 422 not_recorded and a placeholder.
  const queryAt = (side: Side, at: number): QueryRequest => ({
    a: sideA, b: side, source: live.source, timed: false,
    ...(at !== 0 ? { offset: { side: 'b' as const, vector: vectorOf(axis, at) } } : {}),
  })
  const ready = live.ready
  const zero = useRun(data, 'Move & recheck: pairs at 0 m', ready ? queryAt(sideB, 0) : null, demoApi.query, 0, !active)
  const here = useRun(data, 'Move & recheck: pairs moved',
    ready && offset !== 0 ? queryAt(sideB, offset) : null, demoApi.query, 150, !active)
  // One element: the rest of the building's pairs at 0 m (the whole join minus the element's own pairs).
  const whole = useRun(data, 'Move & recheck: the rest at 0 m', ready && elementMode ? queryAt(wholeB, 0) : null, demoApi.query, 0, !active)
  const hereMissing = offset !== 0 && notRecorded(here.error)
  const zeroMissing = notRecorded(zero.error)
  // A failed request can be tried again; a recording miss cannot.
  const sweepFailed = Boolean(sweep.error) && !sweepMissing
  const zeroFailed = Boolean(zero.error) && !zeroMissing
  const hereFailed = offset !== 0 && Boolean(here.error) && !hereMissing
  /** Try again repeats every request that failed: the curve, the pairs at 0 m and at the offset. */
  const retryFailed = () => { if (sweepFailed) sweep.retry(); if (zeroFailed) zero.retry(); if (hereFailed) here.retry() }
  /** The pair list and the floor counts need both pair sets: one that failed or was not recorded loses them. */
  const listLost = Boolean(zero.error) || hereFailed || hereMissing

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
  const known = offset === 0 ? Boolean(zero.response) : Boolean(zero.response && here.response && here.response.source === zero.response.source)
  /** Both pair sets are here but from different sources: their counts stand, their changes are not inferred. */
  const incompatible = offset !== 0 && Boolean(zero.response && here.response && here.response.source !== zero.response.source)

  // While the pairs at a new offset load, the last ones stay on screen, said to be the previous offset's.
  const question = JSON.stringify([mode, presetId, target, elementAxis, live.source])
  const [kept, setKept] = useState<{ question: string; offset: number; items: Item[] } | null>(null)
  useEffect(() => { if (known) setKept({ question, offset, items }) }, [known, items, offset, question])
  const previous = !known && (zero.pending || here.pending) && kept && kept.question === question && !same(kept.offset, offset) ? kept : null
  const stale = previous !== null
  const viewItems = known ? items : previous ? previous.items : []
  const viewOffset = previous ? previous.offset : offset

  const changes = useMemo(() => {
    const tally = { unchanged: 0, gained: 0, lost: 0 }
    for (const item of viewItems) tally[item.change]++
    return tally
  }, [viewItems])

  // The rest of the building, one element mode: drawn from the same source as the element's pairs.
  const rest = useMemo((): (Marker & { floor: number | null })[] => {
    const wholeResponse = whole.response
    if (!elementMode || !wholeResponse || !zero.response || wholeResponse.source !== zero.response.source) return []
    const mine = new Set(zero.response.pairs.map(([x, y]) => x + ':' + y))
    return wholeResponse.pairs.flatMap(([x, y]) => {
      if (mine.has(x + ':' + y)) return []
      const a = elementOf(sideA.discipline, x), b = elementOf(sideB.discipline, y)
      if (!a || !b) return []
      const [low, high] = overlap(a, b, 0)
      const position = [0, 1, 2].map(i => (low[i] + high[i]) / 2) as Point
      return [{ key: 'rest ' + x + ':' + y, position, color: restColor, faded: true, floor: floorIndex(floors, position[2]) }]
    })
  }, [whole.response, zero.response, elementMode, elementOf, floors, mode, target])

  const shown = useMemo(() => floor === null ? viewItems : viewItems.filter(item => item.floor === floor), [viewItems, floor])
  // The floor rail: the pairs at this offset on each floor (lost ones are not at this offset).
  const floorCounts = useMemo((): FloorCounts | null => {
    if (!known && !stale) return null
    const counts = floors.map(() => 0)
    let total = 0
    for (const item of viewItems) {
      if (item.change === 'lost') continue
      total++
      if (item.floor !== null) counts[item.floor]++
    }
    return { counts, total, what: 'pairs at ' + metres(viewOffset), one: 'pair at ' + metres(viewOffset), by: 'the storey around the centre of the overlap, computed in the browser',
      unit: stale ? 'Previous · at ' + metres(viewOffset) : 'Pairs at ' + metres(viewOffset), stale }
  }, [viewItems, known, stale, floors, viewOffset])
  /** Why the rail has no counts: an answer that was not recorded or failed, two sources, or still counting. The pairs
   *  are always the whole building's, so choosing All floors would not bring them sooner. */
  const floorsNote = known || stale ? undefined
    : hereMissing ? `Pairs at ${metres(offset)} not recorded`
      : zeroMissing ? 'Pairs at 0 m not recorded'
        : listLost ? 'Counts unavailable'
          : incompatible ? 'Not counted: two sources' : 'Counting…'
  // Only a pair on the shown floor can be selected: choosing a floor without it clears it.
  const selected = stale ? undefined : shown.find(item => item.key === selectedKey)
  useEffect(() => {
    if (selectedKey && !stale && !shown.some(item => item.key === selectedKey)) setSelectedKey('')
  }, [shown, selectedKey, stale])
  /** Counts explicit activations, so activating the selected pair again shows its inspector again. */
  const [opened, setOpened] = useState(0)
  const select = useCallback((item: Item | undefined) => {
    setSelectedKey(item?.key ?? '')
    if (item) { setCloseUp({ box: item.box, at: performance.now(), pair: item.key }); setOpened(value => value + 1) }
  }, [])

  /** An element moved alone: fly to it, when it shows on the shown floor (another floor's section would show nothing). */
  const frameElement = (element: Element | undefined) => {
    if (element && onFloor(element)) setFraming({ box: grow(element.bounds, 1.5, 0.8), at: performance.now() })
    else releaseView()
  }
  /** Focus on move: around the element, or where the preset's pairs change (the running example's region, else the
   *  floor that holds most of the pairs at 0 m), on the shown floor. */
  const moveBox = useMemo((): [Point, Point] | null => {
    if (elementMode) return movedElement && onFloor(movedElement) ? grow(movedElement.bounds, 1.5, 0.8) : null
    const example = manifest.elements[showcase.ref.discipline]?.[showcase.ref.id]
    if (preset.id === 'structure-ventilation-z' && example && onFloor(example)) return grow(example.bounds, 6, 2)
    const before = shown.filter(item => item.change !== 'gained')
    if (!before.length) return null
    const byFloor = new Map<number | null, Item[]>()
    for (const item of before) byFloor.set(item.floor, [...(byFloor.get(item.floor) ?? []), item])
    const [, busiest] = [...byFloor].sort((p, q) => q[1].length - p[1].length)[0]
    const low = [0, 1, 2].map(i => Math.min(...busiest.map(item => item.center[i]))) as Point
    const high = [0, 1, 2].map(i => Math.max(...busiest.map(item => item.center[i]))) as Point
    return grow([low, high], 1, 1)
  }, [elementMode, movedElement, onFloor, manifest, preset, shown])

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
  // The 0 m count and the moved count can come from different recordings: then each gets its own dot.
  const zeroSource = zero.response ? sourceOf(zero.response) : undefined
  const hereSource = offset !== 0 && here.response && here.current ? sourceOf(here.response) : undefined
  const splitSources = !!zeroSource && !!hereSource && JSON.stringify(zeroSource) !== JSON.stringify(hereSource)
  const elementCount = offset === 0 ? zero.response?.counts.total : hereSource ? here.response!.counts.total : undefined

  /** What failed or was not recorded, said once (assertively) and shown wherever it matters, with one action that
   *  recovers it: Try again, or Reset to 0 m where the offset was not recorded (it also tries again what failed). Each
   *  part of the answer is shown, gone (its request failed or was not recorded) or still loading; only shown parts are
   *  said to stand, and the alert names only what is gone, so it does not change (or speak again) as the rest arrives. */
  const failure = useMemo(() => {
    const at = metres(offset)
    const failedPairs = zeroFailed && hereFailed ? `pairs at 0 m and at ${at}` : zeroFailed ? 'pairs at 0 m' : hereFailed ? `pairs at ${at}` : ''
    const failed = sweepFailed ? 'the curve' + (failedPairs ? ' and the ' + failedPairs : '') : failedPairs
    const missed = zeroMissing && hereMissing ? `pairs at 0 m and at ${at}` : zeroMissing ? 'pairs at 0 m' : hereMissing ? `pairs at ${at}` : ''
    if (!failed && !missed) return null
    type State = 'shown' | 'gone' | 'loading'
    const total: State = elementMode ? elementCount !== undefined ? 'shown' : (offset === 0 ? zero.error : here.error) ? 'gone' : 'loading'
      : countHere !== undefined ? 'shown' : sweep.error ? 'gone' : 'loading'
    const list: State = listLost ? 'gone' : known ? 'shown' : 'loading'
    const parts: [string, State][] = elementMode ? [['count', total], ['pair list', list]]
      : [['building total', total], ['floor counts', list], ['pair list', list]]
    /** "this element’s count and pair list", "the floor counts and the pair list". */
    const phrase = (names: string[]) => elementMode ? 'this element’s ' + listWords(names) : listWords(names.map(name => 'the ' + name))
    const named = (state: State) => parts.filter(([, value]) => value === state).map(([name]) => name)
    const [stands, gone] = [named('shown'), named('gone')]
    const standsWords = stands.length ? phrase(stands) + (stands.length > 1 ? ' still stand' : ' still stands') : ''
    const goneWords = gone.length ? phrase(gone) + (gone.length > 1 ? ' are unavailable' : ' is unavailable') : ''
    const lost = standsWords || goneWords ? capital([standsWords, goneWords].filter(Boolean).join('; ')) + '.' : ''
    const line = capital([missed && missed + ' were not recorded', failed && failed + ' could not be loaded'].filter(Boolean).join('; ')) + '.'
    const action: 'reset' | 'retry' | null = hereMissing ? 'reset' : failed ? 'retry' : null
    const hint = action === 'retry' ? (listLost ? 'Try again in the answer or the pair list.' : 'Try again in the answer or under the curve.')
      : action === 'reset' && failed ? 'Reset to 0 m tries again.' : ''
    const alert = [line, goneWords && capital(goneWords) + '.', hint].filter(Boolean).join(' ')
    const texts = [sweepFailed && sweep.error!.text, zeroFailed && zero.error!.text, hereFailed && here.error!.text].filter((text): text is string => Boolean(text))
    return { line, lost, alert, failed: Boolean(failed), action, text: [...new Set(texts)].join(' · ') }
  }, [offset, elementMode, elementCount, countHere, known, listLost, sweepFailed, zeroFailed, hereFailed, zeroMissing, hereMissing, sweep.error, zero.error, here.error])
  /** Reset to 0 m where the offset was not recorded: it tries again what failed, as its message says. */
  const resetAndRetry = () => { moveTo(0); retryFailed() }
  // A new failure is a new object (the list's focus rule runs on it); its actions follow from the failure itself.
  const listFailure = useMemo(() => failure && listLost ? { ...failure, recover: failure.action === 'reset' ? resetAndRetry : retryFailed } : null,
    // resetAndRetry and retryFailed act on what the failure names.
    [failure, listLost])

  // A pair's close-up lasts while it is selected; closing it returns the camera to the framing, or where it was.
  const pairView = closeUp && closeUp.pair === selectedKey ? closeUp : null
  const cameraFocus = useMemo(() => pairView && (!framing || pairView.at > framing.at) ? pairView
    : framing ? { ...framing, view: true } : null, [pairView, framing])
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
    // The view draws, and lets you pick, the pairs the list holds: those on the shown floor.
    const restShown = floor === null ? rest : rest.filter(item => item.floor === floor)
    const markers: Marker[] = [...restShown,
      ...shown.map(item => ({ key: item.key, position: item.center, color: changeColors[item.change], ...(stale ? { faded: true } : {}) }))]
    const movedView: MovedElement | null = elementMode && movedElement
      ? { discipline: target.ref.discipline, id: target.ref.id, vector, color: findingSelected } : null
    return {
      ...emptyScene, layers, highlights, markers, activeKey: selectedKey,
      offsets: elementMode ? {} : { [sideB.discipline]: vector } as Partial<Record<Discipline, Point>>,
      focus: cameraFocus, moved: movedView,
    }
    // vector follows from axis and offset; the sides from the mode.
  }, [mode, preset, target, offset, axis, shown, rest, floor, stale, selected, selectedKey, cameraFocus, movedElement])

  const elementName = movedElement ? shortName(movedElement) : `${labels[target.ref.discipline]} ${target.ref.id}`
  const movedKind = movedElement ? kindOf(movedElement) : 'Element'
  const explanation = useExplanation(elementMode, sweepResponse, sweepSource, zero.response, here.response, offset, axis,
    elementMode ? movedKind + ' ' + (movedElement?.globalId ?? target.ref.id) : labels[preset.b], labels[sideA.discipline].toLowerCase())

  const floorName = floor !== null ? floorLabel(floors[floor]) : ''
  const now = (list: Item[]) => list.reduce((sum, item) => sum + (item.change === 'lost' ? 0 : 1), 0)
  const changeLegend = <span className="whatif-legend">{(['gained', 'lost', 'unchanged'] as Change[]).map(change =>
    <span key={change}><i style={{ background: changeColors[change] }} />{count(changes[change])} {change}</span>)}</span>
  const zeroKey = <span className="whatif-legend"><span><i style={{ background: changeColors.unchanged }} />Pairs at 0 m</span></span>
  /** With a floor chosen, the headline stays the building's; the floor's own counts follow. While the pairs at a new
   *  offset load, the last ones stay on screen, said to be the previous offset's ("now" only for a matching answer). */
  const floorLine = floor !== null && known ? <span className="demo-strip-unit">Viewing {floorName}: <strong>{count(now(shown))}</strong>
    {offset !== 0 ? <> now · {count(shown.length)} combined</> : ''}</span> : null
  // A floor's previous counts take their own line (a floor's settled answer has two lines too); on All floors the
  // update names the offset still shown on its one line, so the answer keeps its height.
  const previousLine = stale && floor !== null
    ? <span className="demo-strip-unit" data-stale="">{floorName} · previous at {metres(viewOffset)}: <strong>{count(now(shown))}</strong>
      {viewOffset !== 0 ? <> · {count(shown.length)} combined</> : ''}</span> : null
  const updatingLine = <span className="demo-strip-status"><span className="demo-live-spinner" aria-hidden="true" />Updating {floor !== null ? floorName + ' ' : ''}at {metres(offset)}…
    {stale && floor === null && <span className="demo-strip-was">· showing {metres(viewOffset)}</span>}</span>
  const changesLine = failure ? <span className={failure.failed ? 'demo-error' : undefined}>{failure.line}</span>
      : incompatible ? <span>Gained and lost are not shown: the pairs at 0 m and at {metres(offset)} come from different sources.</span>
      : stale ? updatingLine
        : offset === 0 ? <>{zeroKey}{floor === null && <span className="demo-muted">Move the offset to recheck.</span>}</>
          : known ? changeLegend : updatingLine
  const answerInfo = elementMode
    ? <>
      <p>The {movedKind.toLowerCase()} {movedElement?.globalId} moves alone, {axisWords[axis]}; the rest of the building stays where it is.</p>
      <p>Moving one element rebuilds nothing: the rays shift and the masks select. Pierce still traces the other
        discipline’s edges. TOUCH and Face were not timed for one element, so they are not compared here.</p>
      <p>Grey dots: the rest of the building’s pairs at 0 m, from the same source.</p>
    </>
    : <>
      <p>All {labels[preset.b].toLowerCase()} moves {axisWords[axis]} ({axis}) against {labels[preset.a].toLowerCase()}, which stays fixed.
        Pierce counts the pairs whose surfaces cross or touch at each offset, on the data already on the GPU: the rays move, nothing
        is rebuilt or uploaded.</p>
      <p>The count is the whole building’s. Dots: blue unchanged, orange gained, aqua lost against 0 m, when the pairs at
        both offsets come from the same source. Replay serves recorded live answers at the slider positions.</p>
      {recordedHere && <p>At this offset the count is Pierce’s own query, recorded with the TOUCH and Face timings.</p>}
    </>

  const answerTip = <InfoTip label="About this answer">{answerInfo}</InfoTip>
  /** The answer's third line: the floor's counts (with the info button, where the line has room) and the changes;
   *  while updating, the update and the info button, then on its own line what is still shown. */
  const detailLines = stale ? <>{changesLine}{answerTip}{previousLine}</>
    : floorLine ? <>{floorLine}{answerTip}{changesLine}</> : <>{changesLine}{answerTip}</>

  const resetAction = <button type="button" className="pe-btn demo-strip-wide" data-variant="primary" onClick={resetAndRetry}>
    <Icon name="replay" />Reset to 0 m</button>
  const browseAction = <button type="button" className="pe-btn demo-strip-wide" data-variant="primary" onClick={() => openDrawer('results')}>
    <Icon name="list" />Browse pairs</button>
  const explainAction = <button type="button" className="pe-btn demo-strip-explain" onClick={() => openDrawer('explain')}><Icon name="book" />Explain</button>
  const retryAction = <button type="button" className="pe-btn demo-strip-wide" data-variant="primary"
    onClick={retryFailed}><Icon name="replay" />Try again</button>
  const actions = <>{failure?.action === 'reset' ? resetAction : failure?.action === 'retry' ? retryAction : browseAction}{explainAction}</>
  const moveAlone = selected && !elementMode ? () => {
    setTarget({ ref: { discipline: preset.b, id: selected.b.id }, against: preset.a })
    setElementAxis(preset.axis)
    setMode('element')
    setOffset(0)
    setSelectedKey('')
    frameElement(elementOf(preset.b, selected.b.id))
  } : null
  /** With a floor chosen, the headline still counts every floor: the building's pairs, or the element's. */
  const scopeWords = (base: ReactNode) => <>{base}{floor !== null && <> · {elementMode ? 'all floors' : 'building total'}</>}</>
  const answer = elementMode
    ? <AnswerStrip state={zero.pending || here.pending ? 'pending' : 'ready'} source={splitSources ? null : zeroSource ?? hereSource ?? null}
      onSource={() => openDrawer('explain', 'timing')}
      note={splitSources ? <span className="whatif-split">0 m <SourceLabel source={zeroSource!} /><span aria-hidden="true">·</span>
        {metres(offset)} <SourceLabel source={hereSource!} /></span> : undefined}
      value={elementCount !== undefined ? count(elementCount) : (offset === 0 ? zero.error : here.error) ? '—' : '…'}
      noun={elementCount === 1 ? 'pair' : 'pairs'}
      scope={scopeWords(<>at {metres(offset)}{offset === 0 ? ' · as drawn' : zero.response ? <> · {count(zero.response.counts.total)} at 0 m</>
        : zero.error ? (zeroMissing ? ' · 0 m not recorded' : ' · 0 m unavailable') : ''}</>)}
      announce={elementCount !== undefined ? `${count(elementCount)} ${elementCount === 1 ? 'pair' : 'pairs'} at ${metres(offset)}` + (offset !== 0 && zero.response ? `, ${count(zero.response.counts.total)} at 0 m` : '') : undefined}
      detail={detailLines} alert={failure?.alert ?? ''}
      actions={actions} />
    : <AnswerStrip state={sweep.pending ? 'pending' : sweep.error ? 'error' : 'ready'}
      source={countHere !== undefined ? sourceHere : null}
      onSource={() => openDrawer('explain', 'timing')}
      value={countHere !== undefined ? count(countHere) : sweep.error ? '—' : '…'}
      noun={countHere === 1 ? 'pair' : 'pairs'}
      scope={scopeWords(<>at {metres(offset)}{offset === 0 ? ' · as drawn' : countZero !== undefined
        ? <> · {count(countZero)} at 0 m{recordedHere && <> <SourceDot source={sweepSource} /></>}</> : ''}</>)}
      announce={countHere !== undefined ? `${count(countHere)} ${countHere === 1 ? 'pair' : 'pairs'} at ${metres(offset)}` + (offset !== 0 && countZero !== undefined ? `, ${count(countZero)} at 0 m` : '') : undefined}
      detail={detailLines} alert={failure?.alert ?? ''}
      actions={actions} />

  const switchMode = (next: Mode) => {
    if (next === mode) return
    setMode(next)
    setOffset(0)
    setSelectedKey('')
    if (next === 'element') frameElement(elementOf(target.ref.discipline, target.ref.id))
    else releaseView()
  }
  const choosePreset = (id: string) => {
    const next = presets.find(item => item.id === id) ?? presets[0]
    setPresetId(id)
    setSelectedKey('')
    // A preset keeps the offset where it was recorded; elsewhere the move starts again from 0 m.
    if (!stopsOf(recordedOf(next)).some(value => same(value, offset))) {
      setOffset(0)
      setNotice(`Offset reset to 0 m: ${presetLabel(next)} was not timed at ${metres(offset)}.`)
    } else setNotice('')
  }

  const ids = useId()
  const panel = useRef<HTMLElement>(null)
  const intro = <PageIntro id="move-title" eyebrow="Sixty5 · Eindhoven" title="Move & recheck"
    question={`How many pairs cross or touch when ${elementMode ? 'this ' + movedKind.toLowerCase() : labels[preset.b].toLowerCase()} moves ${axisWords[axis]} against ${labels[sideA.discipline].toLowerCase()}?`} />
  const timedHere = !elementMode && recordedHere && baselines ? recordedHere : null
  const hud = <section className="whatif-panel" aria-label="Move" ref={panel}>
    <div className="demo-segmented whatif-mode" role="group" aria-label="What moves">
      <button type="button" aria-pressed={!elementMode} onClick={() => switchMode('discipline')}>Whole discipline</button>
      <button type="button" aria-pressed={elementMode} onClick={() => switchMode('element')}>One element</button>
    </div>
    {!elementMode ? <div className="demo-field whatif-move-field">
      <label className="demo-field-label" htmlFor={ids + 'preset'}>Move</label>
      <select id={ids + 'preset'} className="whatif-select" value={presetId} aria-describedby={ids + 'preset-said'}
        onChange={event => choosePreset(event.target.value)}>
        {presets.map(item => <option key={item.id} value={item.id} aria-label={presetSpoken(item)}>{presetLabel(item)}</option>)}
      </select>
      <span className="pe-sr" id={ids + 'preset-said'}>{presetSpoken(preset)}</span>
    </div>
      : <div className="demo-field">
        <span className="demo-field-label" id={ids + 'element'}>Move</span>
        <div className="whatif-element" role="group" aria-labelledby={ids + 'element'}>
          <p className="whatif-element-name"><i style={{ background: findingSelected }} /><strong>{movedKind}</strong>
            <span className="whatif-id">{movedElement?.globalId ?? target.ref.id}</span></p>
          {movedElement && <details className="whatif-element-full">
            <summary>Full name<Icon name="chevronRight" size={15} /></summary>
            <p>{labels[target.ref.discipline]} · {movedElement.name || 'no name in the model'}</p>
          </details>}
        </div>
        <div className="whatif-element-controls">
          <label className="whatif-mini"><span>Against</span>
            <select className="whatif-select" data-size="compact" value={target.against} onChange={event => {
              setTarget(value => ({ ...value, against: event.target.value as Discipline }))
              setSelectedKey('')
            }}>
              {partnersOf(data, target.ref.discipline).map(item => <option key={item} value={item}>{labels[item]}</option>)}
            </select></label>
          <div className="whatif-mini" role="group" aria-labelledby={ids + 'axis'}>
            <span id={ids + 'axis'}>Axis</span>
            <div className="demo-segmented">
              {axes.map(item => <button key={item} type="button" aria-pressed={item === elementAxis} aria-label={'Move ' + axisWords[item] + ' (' + item + ')'}
                onClick={() => { setElementAxis(item); setSelectedKey('') }}>{item.toUpperCase()}</button>)}
            </div>
          </div>
        </div>
      </div>}
    <div className="whatif-offset">
      <div className="whatif-offset-head">
        <span className="demo-field-label" aria-hidden="true">Offset</span>
        <strong className="whatif-offset-value pe-num" aria-live="off">{metres(offset)}</strong>
        {offset !== 0 && <button type="button" className="demo-field-reset whatif-reset" onClick={() => {
          // The button goes at 0 m: the slider keeps the focus.
          panel.current?.querySelector<HTMLElement>('.whatif-range')?.focus()
          moveTo(0)
        }}>Reset to 0 m</button>}
      </div>
      <div className="whatif-plot-head">
        <span className="whatif-plot-title">Crossing pairs{sweepResponse && <SourceDot source={sweepSource} />}</span>
        {(recorded?.length ?? 0) > 0 && <span className="whatif-timed-key"><i aria-hidden="true" />Timed move</span>}
        <InfoTip label="The curve and the timed moves" side="below">
          <p>Pairs at each of the {sweepRange.steps} offsets from {metres(sweepRange.from)} to {metres(sweepRange.to)}, one worker sweep:
            the rays move, nothing is rebuilt, one hash table serves every offset. Its time is in Explain.</p>
          {!elementMode && <p>◇ marks an offset where Pierce, Face and TOUCH each answered the moved building, timed in one
            session. An offset between the sweep’s steps is drawn as its own point: Pierce’s recorded count there, not a
            point of the curve.</p>}
          <p>Drag, click the curve, or use the arrow keys (one step), Page Up and Down (five) and Home and End.</p>
        </InfoTip>
      </div>
      <SweepPlot response={sweepResponse} offset={offset} positions={positions} axis={axis}
        timed={recorded?.map(item => ({ offset: item.offset, pairs: item.pairs })) ?? []} onOffset={moveTo} onStep={stepBy}
        failure={sweepFailed ? { text: sweep.error!.text, retry: retryFailed } : null}
        status={sweepResponse ? null : sweepMissing ? <Placeholder what={elementMode ? 'this element’s pairs over 41 offsets' : 'this sweep'} />
          : <span className="demo-muted">Loading the curve…</span>} />
    </div>
    {!elementMode && recorded && recorded.length > 0 && baselines && <div className="whatif-time-slot">
      {timedHere ? <TimeForMove entry={timedHere} baselines={baselines} moved={labels[preset.b]} /> : <>
        <p className="whatif-time-hint"><i aria-hidden="true" />
          Face and TOUCH were timed at the {recorded.length === 1 ? 'offset' : `${recorded.length} offsets`} marked ◇. Choose one to compare their time for the move.</p>
        {/* In a sheet (it grows upwards), the times' height is kept, so the plot stays under the finger at a ◇. */}
        <div className="whatif-time-ghost" aria-hidden="true" inert><TimeForMove entry={recorded[0]} baselines={baselines} moved={labels[preset.b]} /></div>
      </>}
    </div>}
    <p className="pe-sr" role="status">{notice}</p>
  </section>

  const pageLimit = usePageLimit(listLimit, [floor, offset, shown.length], selectedKey)
  const ordered = useMemo(() => byFloorAndHost(shown), [shown])
  const stepItem = useCallback((delta: number) => {
    if (!ordered.length) return
    const index = ordered.findIndex(item => item.key === selectedKey)
    select(ordered[index < 0 ? delta > 0 ? 0 : ordered.length - 1 : (index + delta + ordered.length) % ordered.length])
  }, [ordered, selectedKey, select])
  const results = <PairList items={ordered} all={viewItems} floors={floors} floor={floor} selectedKey={selectedKey} onSelect={select} pageLimit={pageLimit}
    ready={known || stale} stale={stale} failure={listFailure} incompatible={incompatible} offset={viewOffset}
    sides={[labels[sideA.discipline], labels[sideB.discipline]]} />
  const resultsNote = stale ? <p className="demo-stale-note" data-state="pending" role="status">
    <span className="demo-live-spinner" aria-hidden="true" />Updating pairs at {metres(offset)}…
    <small>Previous result · at {metres(viewOffset)}</small></p> : null

  // The picked pair, in the dock: its two elements, and moving the moved discipline's element alone (audit 18).
  const position = selected ? ordered.indexOf(selected) : -1
  const inspector = selected ? {
    key: selected.key, opened, title: `Pair ${count(position + 1)} of ${count(shown.length)}`,
    onClose: () => setSelectedKey(''),
    body: <div className="fire-inspect">
      <p className="fire-inspect-title">{kindOf(selected.a)} × {kindOf(selected.b)}</p>
      <dl className="demo-facts-list">
        <div><dt>Against 0 m</dt><dd><i style={{ background: changeColors[selected.change] }} />{changeWords[selected.change]}</dd></div>
        <div><dt>Offset</dt><dd className="pe-num">{metres(offset)}</dd></div>
        <div><dt>Floor</dt><dd>{selected.floor === null ? 'Outside the storeys' : floorLabel(floors[selected.floor])}</dd></div>
      </dl>
      <details className="fire-inspect-names" open>
        <summary><Icon name="cube" />Elements<Icon name="chevronRight" size={16} /></summary>
        <dl>
          <dt>{labels[sideA.discipline]} · stays</dt><dd>{shortName(selected.a)}<small>{selected.a.name || 'no name in the model'}</small></dd>
          <dt>{labels[sideB.discipline]} · {elementMode ? 'moves alone' : 'moves'}</dt><dd>{shortName(selected.b)}<small>{selected.b.name || 'no name in the model'}</small></dd>
        </dl>
      </details>
      {moveAlone && <button type="button" className="pe-btn" data-variant="primary" onClick={moveAlone}>
        Move this {kindOf(selected.b).toLowerCase()} alone</button>}
    </div>,
  } : null
  const legend: LegendItem[] = (known || stale) && viewOffset !== 0
    ? [{ key: 'gained', label: 'Gained', color: changeColors.gained }, { key: 'lost', label: 'Lost', color: changeColors.lost },
      { key: 'unchanged', label: 'Unchanged', color: changeColors.unchanged },
      ...(elementMode ? [{ key: 'rest', label: 'Rest of the building at 0 m', color: restColor }] : [])]
    : [{ key: 'pair', label: 'Pairs at 0 m', color: changeColors.unchanged },
      ...(elementMode ? [{ key: 'rest', label: 'Rest of the building', color: restColor }] : [])]
  const sceneTools = moveBox ? <button type="button" className="pe-btn demo-glass" data-size="compact"
    title={elementMode ? 'Fly to the element that moves' : 'Fly to where the pairs change'}
    onClick={() => setFraming({ box: moveBox, at: performance.now() })}>
    <Icon name="target" /><span className="demo-fit-label">Focus on move</span></button> : null

  return {
    scene, intro, hud, answer, results, resultsNote, explanation, resultsTitle: 'Crossing pairs', resultsLabel: 'Pairs', controlsLabel: 'Move',
    sceneTools, floorCounts, floorsNote, inspector, legend,
    scope: (floor !== null ? floorName : 'All floors') + ' · at ' + metres(offset),
    source: <SourceSwitch choice={live} liveTitle="Runs the sweep and the moved queries on the GPU now." />,
    step: stepBy,
    stepItem,
    onPick: key => { if (!stale) select(shown.find(item => item.key === key)) },
    onBackground: () => setSelectedKey(''),
  }
}

/** The plot's margins in CSS pixels: the curve and the slider share the x extent between them. */
const plot = { left: 40, right: 15, top: 10, bottom: 4 }

/** The curve and the slider as one plot: pairs per offset over −1 to +1 m, the slider under the same x extent, and
 *  ◇ buttons where TOUCH and Face were timed. The slider snaps to the offsets Pierce answered. */
function SweepPlot({ response, offset, positions, timed, onOffset, onStep, axis, status, failure }: {
  response: SweepResponse | undefined; offset: number; positions: number[]; timed: { offset: number; pairs: number }[]
  onOffset: (offset: number) => void; onStep: (delta: number) => void; axis: Axis
  /** In place of the curve while it is missing or loading; the slider still works. */
  status: ReactNode
  /** The curve's request failed: said in place, with Try again (it repeats every failed request) and the details. */
  failure: { text: string; retry: () => void } | null
}) {
  const chart = useRef<HTMLDivElement>(null)
  /** Try again here leaves focus on the slider (the button goes while the curve loads); another failure returns it. */
  const range = useRef<HTMLInputElement>(null)
  const retryButton = useRef<HTMLButtonElement>(null)
  const retrying = useRef(false)
  useEffect(() => {
    if (failure && retrying.current && document.activeElement === range.current) retryButton.current?.focus()
    if (failure) retrying.current = false
  }, [failure])
  useEffect(() => { if (response) retrying.current = false }, [response])
  const [size, setSize] = useState({ width: 340, height: 92 })
  useLayoutEffect(() => {
    const element = chart.current
    if (!element) return
    const measure = () => setSize(current => current.width === element.clientWidth && current.height === element.clientHeight
      ? current : { width: element.clientWidth || 340, height: element.clientHeight || 92 })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const [hover, setHover] = useState<number | null>(null)
  const [focused, setFocused] = useState(false)
  const { width, height } = size
  const span = sweepRange.to - sweepRange.from
  const at = (value: number) => (value - sweepRange.from) / span
  const x = (value: number) => plot.left + at(value) * (width - plot.left - plot.right)
  const offsets = response?.offsets ?? []
  const counts = response?.counts ?? []
  const most = Math.max(1, ...counts, ...timed.map(item => item.pairs))
  // Whole pairs on the axis: a small count gets an even top (0, 1, 2), a larger one a nice one (0, 2.5k, 5k).
  const top = most < 10 ? Math.max(2, Math.ceil(most / 2) * 2) : niceCeil(most)
  const y = (value: number) => plot.top + (1 - value / top) * (height - plot.top - plot.bottom)
  const path = offsets.map((value, i) => (i ? 'L' : 'M') + x(value).toFixed(1) + ' ' + y(counts[i]).toFixed(1)).join(' ')
  /** The count shown at an offset: Pierce's recorded query at a timed offset, else the sweep's. */
  const countAt = (value: number) => timed.find(item => same(item.offset, value))?.pairs
    ?? (() => { const index = offsets.findIndex(item => same(item, value)); return index >= 0 ? counts[index] : undefined })()
  const snap = (value: number) => positions.reduce((best, item) => Math.abs(item - value) < Math.abs(best - value) ? item : best, positions[0])
  const fromPointer = (clientX: number) => {
    const box = chart.current!.getBoundingClientRect()
    return snap(sweepRange.from + (clientX - box.left - plot.left) / (box.width - plot.left - plot.right) * span)
  }
  const keydown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    const delta = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1, PageUp: 5, PageDown: -5 }[event.key]
    if (delta !== undefined) { event.preventDefault(); onStep(delta) }
    else if (event.key === 'Home' || event.key === 'End') { event.preventDefault(); onOffset(event.key === 'Home' ? positions[0] : positions[positions.length - 1]) }
  }
  const short = (value: number) => value >= 1000 ? (value / 1000).toLocaleString('en-US', { maximumFractionDigits: 1 }) + 'k' : count(value)
  const offGrid = timed.filter(item => !offsets.some(value => same(value, item.offset)))
  const guide = hover ?? (focused ? offset : null)
  const guideCount = guide !== null ? countAt(guide) : undefined
  const label = guide !== null && guideCount !== undefined ? `${metres(guide)} · ${count(guideCount)} ${guideCount === 1 ? 'pair' : 'pairs'}` : ''
  const labelWidth = label.length * 6.2 + 14
  const labelX = guide !== null ? Math.max(plot.left, Math.min(width - plot.right - labelWidth, x(guide) - labelWidth / 2)) : 0
  const currentCount = countAt(offset)
  const fill = { '--lo': Math.min(at(0), at(offset)), '--hi': Math.max(at(0), at(offset)) } as CSSProperties
  const ends = axisEnds[axis]
  return <div className="whatif-plot">
    <div className="whatif-plot-chart" ref={chart} data-failed={!response && failure ? '' : undefined}>
      {response ? <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img"
        aria-label={`Crossing pairs per offset: ${count(Math.min(...counts))} to ${count(Math.max(...counts))} over ${offsets.length} offsets` +
          (currentCount !== undefined ? `; ${count(currentCount)} at ${metres(offset)}` : '')}
        onPointerMove={event => setHover(fromPointer(event.clientX))} onPointerLeave={() => setHover(null)}
        onClick={event => onOffset(fromPointer(event.clientX))}>
        {[0, top / 2, top].map(tick => <g key={tick}>
          <line x1={plot.left} x2={width - plot.right} y1={y(tick)} y2={y(tick)} className="whatif-grid" />
          <text x={plot.left - 8} y={y(tick) + 4} textAnchor="end" className="whatif-axis">{short(tick)}</text>
        </g>)}
        <line x1={x(0)} x2={x(0)} y1={plot.top - 4} y2={height} className="whatif-zero" />
        <path d={path} fill="none" stroke={lineColor} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
        {offset !== 0 && <line x1={x(offset)} x2={x(offset)} y1={plot.top - 4} y2={height} className="whatif-now" />}
        {offGrid.map(item => <rect key={item.offset} x={x(item.offset) - 4} y={y(item.pairs) - 4} width={8} height={8}
          transform={`rotate(45 ${x(item.offset)} ${y(item.pairs)})`} className="whatif-measured" data-current={same(item.offset, offset) || undefined} />)}
        {currentCount !== undefined && !offGrid.some(item => same(item.offset, offset)) &&
          <circle cx={x(offset)} cy={y(currentCount)} r={4.5} fill={lineColor} className="whatif-dot" />}
        {guide !== null && guideCount !== undefined && <g className="whatif-guide" aria-hidden="true">
          <line x1={x(guide)} x2={x(guide)} y1={plot.top - 4} y2={height} />
          {!same(guide, offset) && <circle cx={x(guide)} cy={y(guideCount)} r={3.5} />}
          <rect x={labelX} y={0} width={labelWidth} height={18} rx={4} />
          <text x={labelX + labelWidth / 2} y={13} textAnchor="middle">{label}</text>
        </g>}
      </svg> : failure ? <div className="whatif-plot-status" data-failed="">
        <span className="demo-error">The curve could not be loaded.</span>
        <button type="button" className="pe-btn" data-size="compact" ref={retryButton}
          onClick={() => { retrying.current = true; range.current?.focus(); failure.retry() }}><Icon name="replay" />Try again</button>
        <details className="demo-results-detail"><summary>Details</summary><p>{failure.text}</p></details>
      </div> : <p className="whatif-plot-status">{status}</p>}
    </div>
    <div className="whatif-plot-track" style={{ marginLeft: plot.left - 8, marginRight: plot.right - 8 }}>
      <input type="range" className="whatif-range" ref={range} min={sweepRange.from} max={sweepRange.to} step={0.001} value={offset} style={fill}
        aria-label="Offset" aria-valuetext={metres(offset) + (currentCount !== undefined ? `, ${count(currentCount)} ${currentCount === 1 ? 'pair' : 'pairs'}` : '')}
        onChange={event => onOffset(snap(Number(event.target.value)))} onKeyDown={keydown}
        onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} />
      {timed.length > 0 && <div className="whatif-stops">
        {timed.map(item => {
          const words = `Timed move ${metres(item.offset)}: ${count(item.pairs)} ${item.pairs === 1 ? 'pair' : 'pairs'}`
          return <button key={item.offset} type="button" className="whatif-stop" data-current={same(item.offset, offset) || undefined}
            style={{ left: `calc(8px + (100% - 16px) * ${at(item.offset)})` }} aria-label={words} title={words}
            aria-pressed={same(item.offset, offset)} onClick={() => onOffset(snap(item.offset))}
            onPointerEnter={() => setHover(snap(item.offset))} onPointerLeave={() => setHover(null)}
            onFocus={() => setHover(snap(item.offset))} onBlur={() => setHover(null)} />
        })}
      </div>}
    </div>
    <div className="whatif-plot-x" style={{ marginLeft: plot.left, marginRight: plot.right }} aria-hidden="true">
      <span>{metres(sweepRange.from).replace('.00', '')} · {ends[0]}</span><span>0 · as drawn</span><span>{metres(sweepRange.to).replace('.00', '')} · {ends[1]}</span>
    </div>
  </div>
}

function niceCeil(value: number) {
  const power = 10 ** Math.floor(Math.log10(value))
  for (const step of [1, 2, 2.5, 5, 10]) if (step * power >= value) return step * power
  return 10 * power
}

type Segment = { kind: keyof typeof costColors; label: string; value: number }
type Timed = { key: SystemKey; name: string; does: string; segments: Segment[]; source: Provenance }

/** Each system's answer to the moved building, ordered Pierce, Face, TOUCH, with the phases its total adds up. */
function timedSystems(entry: WhatIfOffset, baselines: WhatIfBaselines): Timed[] {
  const date = dateOf(baselines.measuredAt)
  return [
    { key: 'pierce', name: 'Pierce', does: 'moves its rays over the data already on the GPU', source: { kind: 'recorded', date },
      segments: [{ kind: 'query', label: 'query', value: entry.pierce.medianMs }] },
    { key: 'face', name: 'Face', does: 'rebuilds its triangle tree, then queries', source: { kind: 'baseline', system: 'Face', date },
      segments: [{ kind: 'tree', label: 'triangle tree', value: entry.face.buildMs }, { kind: 'query', label: 'query', value: entry.face.queryMs }] },
    { key: 'touch', name: 'TOUCH', does: `rebuilds its tree on ${labels[entry.touch.treeSide].toLowerCase()} and every element’s triangle tree, then joins`,
      source: { kind: 'baseline', system: 'TOUCH', date },
      segments: [
        { kind: 'tree', label: 'tree', value: entry.touch.treeBuildMs },
        { kind: 'objectTrees', label: 'per-element triangle trees', value: entry.touch.objectTreesMs },
        { kind: 'query', label: 'join', value: entry.touch.joinMs },
      ] },
  ]
}
const totalOf = (row: Timed) => row.segments.reduce((sum, segment) => sum + segment.value, 0)

/** What this move costs each system, at a timed offset: totals on one linear scale from zero, no ratio; the phases
 *  behind "View timing breakdown". */
function TimeForMove({ entry, baselines, moved: movedName }: { entry: WhatIfOffset; baselines: WhatIfBaselines; moved: string }) {
  const rows = timedSystems(entry, baselines)
  const longest = Math.max(...rows.map(totalOf), 1)
  const breakdown = <TimingBreakdown entry={entry} baselines={baselines} rows={rows} />
  return <section className="whatif-time" aria-label="Time for this move">
    <div className="demo-field-head">
      {/* On a short screen the heading itself opens the breakdown, in place of the link under the bars. */}
      <h2 className="demo-field-label"><span className="whatif-time-title">Time for this move</span>
        <span className="whatif-time-title-link"><InfoTip label="Time for this move" heading="Timing breakdown" link side="right">{breakdown}</InfoTip></span></h2>
      <InfoTip label="About these times">
        <p>{movedName} moved {metres(entry.offset)}: each system answers the moved building once. Totals include the
          rebuilds a system performs; Pierce rebuilds nothing.</p>
        <p>Recorded {formatDay(baselines.measuredAt)} in one session on {baselines.hardware.gpu} and {baselines.hardware.cpu};
          TOUCH and Face ran in WSL. Bars share one linear scale from zero.</p>
      </InfoTip>
    </div>
    <ul className="whatif-time-rows">
      {rows.map(row => {
        const share = 100 * totalOf(row) / longest
        return <li key={row.key}>
          <span className="whatif-time-name"><i style={{ background: systemColors[row.key] }} />{row.name}</span>
          <span className="whatif-time-track" aria-hidden="true">
            <i style={{ width: share + '%', background: systemColors[row.key] }} />
            <b style={{ left: share + '%', background: systemColors[row.key] }} />
          </span>
          <span className="whatif-time-value pe-num">{ms(totalOf(row))}</span>
        </li>
      })}
    </ul>
    <div className="whatif-time-more"><InfoTip label="View timing breakdown" heading="Timing breakdown" link side="right">{breakdown}</InfoTip></div>
  </section>
}

/** The phases behind each total: segmented bars (colour, pattern and text) and how each was timed. Whether the
 *  systems return the same pairs is not shown for now (18 Dec). */
function TimingBreakdown({ entry, baselines, rows }: { entry: WhatIfOffset; baselines: WhatIfBaselines; rows: Timed[] }) {
  const longest = Math.max(...rows.map(totalOf), 1)
  return <div className="whatif-breakdown">
    {rows.map(row => <div key={row.key} className="whatif-breakdown-row">
      <p><strong>{row.name}</strong><span className="pe-num">{ms(totalOf(row))}</span></p>
      <div className="whatif-breakdown-bar" role="img" aria-label={`${row.name}: ${row.segments.map(segment => `${segment.label} ${ms(segment.value)}`).join(', ')}`}>
        {row.segments.map(segment => <i key={segment.label} data-kind={segment.kind} title={`${segment.label}: ${ms(segment.value)}`}
          style={{ width: `${100 * segment.value / longest}%`, background: costColors[segment.kind] }} />)}
      </div>
      <p className="whatif-breakdown-parts">{row.segments.map(segment => `${segment.label} ${ms(segment.value)}`).join(' + ')}</p>
      <p className="whatif-breakdown-does">{row.does[0].toUpperCase() + row.does.slice(1)}.</p>
    </div>)}
    <ul className="whatif-breakdown-key" aria-label="Bar segments">
      <li><i data-kind="query" style={{ background: costColors.query }} />Query or join</li>
      <li><i data-kind="tree" style={{ background: costColors.tree }} />Building a tree</li>
      <li><i data-kind="objectTrees" style={{ background: costColors.objectTrees }} />Per-element triangle trees</li>
    </ul>
    <p className="whatif-breakdown-does">Pierce and Face: medians of 5 runs; TOUCH: the run with the median join time. One session,
      recorded {formatDay(baselines.measuredAt)} on {baselines.hardware.gpu} and {baselines.hardware.cpu} ({baselines.hardware.threads} threads);
      TOUCH and Face ran in WSL. The sweep’s own time stays in Explain.</p>
    <details className="whatif-breakdown-notes">
      <summary>How each was timed<Icon name="chevronRight" size={15} /></summary>
      <dl>{rows.filter(row => baselines.method[row.key]).map(row => <div key={row.key}><dt>{row.name}</dt><dd>{baselines.method[row.key]}</dd></div>)}</dl>
    </details>
  </div>
}

/** The list's order, which the inspector's numbering and Previous/Next follow: by floor (upwards, outside the storeys
 *  last), then by the element that stays (a). */
function byFloorAndHost(items: Item[]): Item[] {
  const byFloor = new Map<number | null, Map<number, Item[]>>()
  for (const item of items) {
    const hosts = byFloor.get(item.floor) ?? new Map<number, Item[]>()
    const group = hosts.get(item.a.id)
    if (group) group.push(item)
    else hosts.set(item.a.id, [item])
    byFloor.set(item.floor, hosts)
  }
  return [...byFloor].sort(([p], [q]) => (p ?? Infinity) - (q ?? Infinity)).flatMap(([, hosts]) => [...hosts.values()].flat())
}

function PairList({ items, all, floors, floor, selectedKey, onSelect, pageLimit, ready, stale, failure, incompatible, offset, sides }: {
  /** The shown floor's pairs, in list order (byFloorAndHost); `all` the building's. */
  items: Item[]; all: Item[]; floors: Floor[]; floor: number | null; selectedKey: string; onSelect: (item: Item) => void
  /** Rows shown, kept by the tab (usePageLimit). */
  pageLimit: PageLimit
  ready: boolean; stale: boolean; incompatible: boolean; offset: number
  /** Pairs that will not come (not recorded, or a failed request), said as the answer says it, with its action:
   *  Try again, or Reset to 0 m (where the offset was not recorded); `lost` says what still stands. */
  failure: { line: string; lost: string; text: string; failed: boolean; action: 'retry' | 'reset' | null; recover: () => void } | null
  /** The disciplines' names of a pair's elements a and b. */
  sides: [string, string]
}) {
  const list = useRef<HTMLDivElement>(null)
  useRovingList(list)
  /** Holds focus while the list's own Try again or Reset runs (the button goes, the list may be inert): keys then
   *  stay in the list, and a failure gives the new action its focus back. */
  const root = useRef<HTMLDivElement>(null)
  const actionButton = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (failure?.action && document.activeElement === root.current) actionButton.current?.focus()
  }, [failure])
  useEffect(() => {
    list.current?.querySelector('li button[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [selectedKey])
  // Pages of listLimit, plus the selected pair once.
  const ordered = items
  const { limit, setLimit, kept } = pageLimit
  // The selected pair, or the one last inspected, stays shown once beyond the pages.
  const page = useMemo(() => {
    const head = ordered.slice(0, limit)
    const chosen = ordered.find(item => item.key === (selectedKey || kept))
    return chosen && !head.includes(chosen) ? [...head, chosen] : head
  }, [ordered, limit, selectedKey, kept])
  // After Show more, focus moves to the first new row.
  const focusNext = useRef('')
  useEffect(() => {
    if (!focusNext.current) return
    list.current?.querySelector<HTMLElement>(`li > button[data-key="${CSS.escape(focusNext.current)}"]`)?.focus()
    focusNext.current = ''
  }, [limit])
  const groups = useMemo(() => {
    const byFloor = new Map<number | null, Map<number, Item[]>>()
    for (const item of page) {
      const hosts = byFloor.get(item.floor) ?? new Map<number, Item[]>()
      hosts.set(item.a.id, [...(hosts.get(item.a.id) ?? []), item])
      byFloor.set(item.floor, hosts)
    }
    return [...byFloor]
  }, [page])
  return <div className="whatif-list" ref={root} tabIndex={-1}>{body()}</div>
  function body() {
  if (failure) return <div className="demo-results-failed"><p>{failure.line}</p>{failure.lost && <p className="demo-muted">{failure.lost}</p>}
    {failure.action && <button type="button" className="pe-btn" ref={actionButton} onClick={() => { root.current?.focus(); failure.recover() }}>
      <Icon name="replay" />{failure.action === 'reset' ? 'Reset to 0 m' : 'Try again'}</button>}
    {failure.failed && <details className="demo-results-detail"><summary>Details</summary><p>{failure.text}</p></details>}</div>
  if (incompatible) return <p className="demo-muted">The pairs at 0 m and at {metres(offset)} come from different sources, so they are not compared here.</p>
  if (!ready) return <p className="demo-muted">Loading pairs…</p>
  const shownKeys = new Set(page.map(item => item.key))
  const added = ordered.slice(limit, limit + listLimit).filter(item => !shownKeys.has(item.key))
  const more = added.length
  const now = (list: Item[]) => list.reduce((sum, item) => sum + (item.change === 'lost' ? 0 : 1), 0)
  const rows: [string, number, number][] = offset === 0 ? [['Pairs at 0 m', items.length, all.length]]
    : [['Current pairs', now(items), now(all)], ['Lost since 0 m', items.length - now(items), all.length - now(all)],
      ['Both positions combined', items.length, all.length]]
  const floorName = floor !== null ? floorLabel(floors[floor]) : 'All floors'
  return <div className="demo-results" ref={list} data-roving inert={stale || undefined} data-stale={stale || undefined}>
    <p className="whatif-list-scope"><span>{floorName}</span><span>At {metres(offset)}</span></p>
    <dl className="whatif-summary" data-building={floor !== null || undefined}>
      {floor !== null && <div className="whatif-summary-head"><dt><span className="pe-sr">Pairs</span></dt><dd>{floorName}</dd><dd>Building</dd></div>}
      {rows.map(([label, here, building]) => <div key={label}><dt>{label}</dt><dd className="pe-num">{count(here)}</dd>
        {floor !== null && <dd className="pe-num whatif-summary-building">{count(building)}</dd>}</div>)}
    </dl>
    {items.length === 0 && <p className="demo-muted">No pairs on this floor at this offset.</p>}
    {groups.map(([floorId, hosts]) => [...hosts].map(([hostId, rows]) => {
      const groupFloor = floorId === null ? 'Outside the storeys' : floorLabel(floors[floorId])
      const host = rows[0].a
      return <section key={String(floorId) + ':' + hostId} className="demo-group" aria-label={groupFloor + ', ' + kindOf(host) + ' ' + host.globalId}>
        <h3 className="demo-group-head">
          <span className="demo-group-line"><span>{groupFloor}</span><span aria-hidden="true">/</span><span>{kindOf(host)}</span>
            <span aria-hidden="true">·</span><span className="whatif-id">{host.globalId}</span></span>
        </h3>
        <ul className="demo-rows">{rows.map(item => <li key={item.key}>
          <button type="button" className="demo-row" data-key={item.key} aria-pressed={item.key === selectedKey} onClick={() => onSelect(item)}>
            <span className="demo-row-title">{kindOf(item.a)} × {kindOf(item.b)}</span>
            <span className="demo-row-status"><i style={{ background: changeColors[item.change] }} />{changeWords[item.change]}</span>
            <span className="demo-row-detail">{sides[1]} · <span className="whatif-id">{item.b.globalId}</span></span>
          </button>
        </li>)}</ul>
      </section>
    }))}
    {ordered.length > listLimit && <div className="demo-results-more">
      <p aria-live="polite">{page.length === Math.min(limit, ordered.length) ? `Showing the first ${count(page.length)} of ${count(ordered.length)}`
        : `Showing ${count(page.length)} of ${count(ordered.length)}`}</p>
      {more > 0 && <button type="button" className="pe-btn" onClick={() => { focusNext.current = added[0]?.key ?? ''; setLimit(value => value + listLimit) }}>
        Show {count(more)} more</button>}
    </div>}
    <p className="demo-results-note">
      <SourceDot source={{ kind: 'browser', what: 'floor from the centre of the bounding-box overlap; gained and lost against 0 m' }} /></p>
  </div>
  }
}

/** The Explain drawer: the sweep (its time lives here), or the element's pairs at 0 m before its sweep exists. */
function useExplanation(elementMode: boolean, sweep: SweepResponse | undefined, sweepSource: Provenance,
  zero: QueryResponse | undefined, here: QueryResponse | undefined, offset: number, axis: Axis, moved: string, against: string): Explanation | null {
  const untimed = 'The pairs at 0 m and at the slider come from untimed queries (one pass each, no warm-up): only the sweep is timed.'
  const move = `${moved} moves ${axisWords[axis]} (${axis}) against ${against}`
  if (sweep) {
    const index = sweep.offsets.findIndex(value => same(value, offset))
    // Between the sweep's offsets (a timed offset) the step shows the sweep's count at 0 m, said so in its label.
    const shown = index >= 0 ? index : sweep.offsets.findIndex(value => same(value, 0))
    return {
      title: move, source: sweep.source, provenance: sweepSource,
      steps: [{
        label: `sweep: ${moved}${elementMode ? ' alone (a query-time mask)' : ''} moved ${axisWords[axis]} through ${sweep.offsets.length} offsets` +
          (index < 0 ? ` (pairs at 0 m: ${metres(offset)} lies between its offsets)` : ''),
        kind: 'pierce', pairs: shown >= 0 ? sweep.counts[shown] : 0, ms: sweep.nativeMs, masksAppliedBy: sweep.masksAppliedBy ?? undefined,
      }],
      notes: [
        elementMode ? 'One worker sweep: the rays move, nothing is rebuilt, the element’s mask is uploaded once, and one hash table serves every offset.'
          : 'One worker sweep: the rays move, nothing is rebuilt or uploaded, and one hash table serves every offset.',
        index >= 0 ? `The step’s pairs are the count at ${metres(offset)}; its time is the whole sweep (estimate, allocation and every offset), median of ${sweep.runsMs.length} runs.`
          : `${metres(offset)} lies between the sweep’s offsets: the answer’s count there is Pierce’s own query, recorded with the TOUCH and Face timings. The step’s time is the whole sweep (estimate, allocation and every offset), median of ${sweep.runsMs.length} runs.`,
        ...(index >= 0 ? [`Within the sweep, ${metres(offset)} took ${ms(sweep.queryMs[index])}: clearing the table, the traces and the count. That is not a query’s time: a single query also estimates, allocates its table and downloads its pairs.`] : []),
        `Table sized for ${count(sweep.sizing.pairs)} pairs (${sweep.sizing.source === 'recorded' ? 'recorded count' : 'the largest count seen at a nearby offset'}); ${sweep.attempts.every(value => value === 1) ? 'every offset fit on the first attempt' : 'some offsets needed a second attempt'}.`,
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
    title: move, source: response.source,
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
