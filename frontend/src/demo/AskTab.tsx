// The Fire check tab (/demo/ask): three rule cards run as Pierce queries. The 3D view carries the answer; the panel
// holds the question, its parameters and the plan; everything else (why, citations, footnotes, verifier details,
// the query) sits behind an (i) or in Explain.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { PageIntro } from '../ExplorerHeader'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import { Icon } from '../icons'
import type { Discipline, Element, Floor, Point } from '../ifcModel'
import { floorIndex, floorLabel, kindOf, labels, layerColors, overlapCenter, signalColors } from '../ifcModel'
import { describeError } from './client'
import type { CardId } from './copy'
import { kickoffWorkflow, penetrationRule, ruleCopy, ruleQuestion, ratingTooltip, sources } from './copy'
import type { Highlight, Marker, Outline, Surface } from './DemoScene'
import type { Explanation } from './Explain'
import { pierceMs } from './Explain'
import { AnswerStrip, InfoTip, PlanStrip, SourceDot, usePageLimit, useRovingList } from './kit'
import type { How, Passage } from './FoundBy'
import { FoundBy, boxesScene, overlapBox, raysScene, touchKey, usePassageHits, useTouch } from './FoundBy'
import type { PageLimit, PlanItem } from './kit'
import { runningExample } from './example'
import { Pictogram } from './Pictogram'
import { directionColors, findingColor, findingSelected, ratingColor, ratingColors, usedColor } from './palette'
import type { Provenance } from './SourceTag'
import { SourceTag, dateOf, provenanceText } from './SourceTag'
import type { DemoData, FloorCounts, LegendItem, OpenDrawer, TabOutput } from './tab'
import { contextLayers, emptyScene } from './tab'
import type { SourceChoice } from './LiveControls'
import { SourceSwitch } from './LiveControls'
import type {
  ElementRef, EmbeddedResponse, EmbeddedVerifier, FireChunk, FireManifest, HostGroup, Opening, OpeningRow, OpeningVerifier, PassageRow,
  RuleRequest, RuleResponse, RuleStep, Service, Verifier,
} from './api'
import { demoApi } from './api'
import type { Rating } from './tab'
import { ratings, serviceDisciplines } from './tab'

const debounceMs = 250
// R3 (openings-use) is not offered: the structural model's openings include door and window openings, and the model
// doesn't record what an opening is for, so "no service crosses it" says nothing about its use.
const cards: CardId[] = ['through-rated-no-opening', 'embedded-in-rated']
/** The rule picker's short labels; the full title is the button's tooltip. */
const shortTitle: Record<CardId, string> = { 'through-rated-no-opening': 'Passes through', 'embedded-in-rated': 'Lies inside', 'openings-use': 'Unused opening' }
/** What each rule finds, in a few words under its button: only what the data shows, no intent. */
const shortReason: Record<CardId, string> = {
  'through-rated-no-opening': 'no modelled opening', 'embedded-in-rated': 'inside the element', 'openings-use': 'no pipe, duct or cable crosses it',
}
/** Fire check always asks about every rated element; the rating key then narrows the answer to one rating. */
const minRating: Rating = 20
/** The key's bucket for a recorded rating (90 min counts as 60). */
const ratingBucket = (rating: number): Rating => ([120, 60, 30, 20] as Rating[]).find(value => rating >= value) ?? 20
/** A chip row's choice after toggling `value`: null means All (nothing picked, or every option picked). */
function toggleChoice<T>(options: readonly T[], previous: T[] | null, value: T): T[] | null {
  const next = previous?.includes(value) ? previous.filter(item => item !== value) : options.filter(item => item === value || previous?.includes(item))
  return next.length === 0 || next.length === options.length ? null : next
}
/** "60", "30 or 60", "20, 30 or 60" (minutes). */
const ratingList = (list: Rating[]) => list.length === 1 ? String(list[0]) : list.slice(0, -1).join(', ') + ' or ' + list[list.length - 1]
/** The question in plain words; the full question (with every parameter) is behind the answer's (i). */
const shortQuestion: Record<CardId, string> = {
  'through-rated-no-opening': 'Which pipes, ducts and conduits pass through fire-rated elements with no modelled opening?',
  'embedded-in-rated': 'Which pipes, ducts, conduits and fittings lie inside a fire-rated element?',
  'openings-use': 'Which openings in fire-rated structure does no pipe, duct or cable pass through?',
}
/** A plan step in plain words: the number it produced, then what that number counts. Each rule's steps are fixed
 *  (backend/demo_rules.py); a response with other steps falls back to the step's own label. */
function planWords(rule: CardId, steps: RuleStep[], index: number): { value: ReactNode; label: ReactNode } {
  const step = steps[index]
  const value = count(step.pairs)
  if (rule === 'through-rated-no-opening' && steps.length === 4) {
    return [
      { value, label: 'crossings of a fire-rated element’s face' },
      { value, label: 'cross both faces: they pass through' },
      { value, label: 'crossings of an opening' },
      { value: count(step.dropped ?? 0), label: <>of the {count(steps[1].pairs)} passages also cross an opening in the same host · <strong>{value}</strong> left</> },
    ][index]
  }
  if (rule === 'openings-use' && steps.length === 2) {
    return [
      { value, label: 'crossings of an opening' },
      { value, label: <>openings with no crossing ({count(step.used ?? 0)} with one)</> },
    ][index]
  }
  if (rule === 'embedded-in-rated' && step.host) return { value, label: `inside fire-rated ${labels[step.host].toLowerCase()} elements` }
  return { value, label: step.label }
}
/** Host groups per card: R1 asks about rated plates, R2 about every rated element group. R3 has none. */
const groupOptions: Partial<Record<CardId, { id: HostGroup; label: string }[]>> = {
  'through-rated-no-opening': [{ id: 'wall', label: 'Walls' }, { id: 'slab', label: 'Slabs' }, { id: 'board/cladding', label: 'Boards' }],
  'embedded-in-rated': [
    { id: 'wall', label: 'Walls' }, { id: 'slab', label: 'Slabs' }, { id: 'column', label: 'Columns' }, { id: 'beam', label: 'Beams' },
    { id: 'board/cladding', label: 'Boards' }, { id: 'door', label: 'Doors' }, { id: 'window', label: 'Windows' },
  ],
}
const allGroupsTitle: Partial<Record<CardId, string>> = {
  'through-rated-no-opening': 'All rated plates: walls, slabs and boards, and plate-shaped doors, windows and columns',
  'embedded-in-rated': 'All rated elements',
}
/** The result list renders at most this many rows; R2 alone has about 14,000. Floors narrow it. */
const listLimit = 400
/** Outline of an element without skins (an R2 host that is no plate, or an open element the check skipped). */
const openHostColor = '#c8d1da'
const exampleKey = runningExample.service.discipline + ':' + runningExample.service.id + '|' +
  runningExample.host.discipline + ':' + runningExample.host.id

type R1Item = { key: string; row: PassageRow; service: Element; host: Element; center: Point; floor: number | null; box: [Point, Point] }
type R3Item = {
  key: string; row: OpeningRow; opening: Opening; host: Element | null; center: Point; floor: number | null; size: Point
}
type Item = R1Item | R3Item
/** A card's request: RuleRequest for R1/R3, or R2's (sent by demoApi.embedded). */
type AskRequest = Omit<RuleRequest, 'rule'> & { rule: CardId }
type AskResponse = RuleResponse | EmbeddedResponse
type Result = { request: AskRequest; response: AskResponse }
type R3Filter = 'unused' | 'used' | 'all'
type Dataset = 'skins' | 'openings'

const count = (value: number) => value.toLocaleString('en-US')
const ms = (value: number) => value < 10 ? value.toFixed(2) + '\u00a0ms' : value.toFixed(1) + '\u00a0ms'
const isR1 = (item: Item): item is R1Item => 'service' in item
const isEmbedded = (response: AskResponse | undefined): response is EmbeddedResponse => Boolean(response && 'skipped' in response)
const refKey = (ref: ElementRef) => ref.discipline + ':' + ref.id

function ask({ rule, ...rest }: AskRequest, signal: AbortSignal): Promise<AskResponse> {
  return rule === 'embedded-in-rated' ? demoApi.embedded(rest, signal) : demoApi.rule({ ...rest, rule }, signal)
}

function grow([low, high]: [Point, Point], by: number): [Point, Point] {
  return [low.map(value => value - by) as Point, high.map(value => value + by) as Point]
}

const byPosition = (a: Item, b: Item) =>
  (a.floor ?? -1) - (b.floor ?? -1) || a.center[0] - b.center[0] || a.center[1] - b.center[1] || a.center[2] - b.center[2]
const hostKeyOf = (item: Item) => isR1(item) ? refKey(item.row.host) : item.row.host ? refKey(item.row.host) : 'none'
/** The list's order, which Previous/Next and "N of M" follow too: floor upwards (outside the storeys last), then each
 *  host in order of position, then position. */
function listOrder<T extends Item>(items: T[]): T[] {
  const byFloor = new Map<number | null, Map<string, T[]>>()
  for (const item of [...items].sort(byPosition)) {
    const hosts = byFloor.get(item.floor) ?? new Map<string, T[]>()
    const group = hosts.get(hostKeyOf(item))
    if (group) group.push(item)
    else hosts.set(hostKeyOf(item), [item])
    byFloor.set(item.floor, hosts)
  }
  return [...byFloor].sort(([p], [q]) => (p ?? Infinity) - (q ?? Infinity)).flatMap(([, hosts]) => [...hosts.values()].flat())
}

function useRuleRun(data: DemoData, request: AskRequest, active: boolean) {
  const [result, setResult] = useState<Result | null>(null)
  /** A failure belongs to the request that failed: another question, or the cached answer, does not show it. */
  const [error, setError] = useState<{ key: string; text: string } | null>(null)
  const [pending, setPending] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const key = JSON.stringify(request)
  useEffect(() => {
    if (!active) return
    if (result && JSON.stringify(result.request) === key) { setPending(false); return }
    let stopped = false
    setPending(true)
    const timer = window.setTimeout(() => {
      data.queue.submit('Ask the building', signal => ask(request, signal)).then(outcome => {
        if (stopped || outcome.superseded) return
        setResult({ request, response: outcome.value })
        setError(null)
        setPending(false)
      }).catch(failure => {
        if (stopped) return
        setError({ key, text: describeError(failure) })
        setPending(false)
      })
    }, debounceMs)
    return () => { stopped = true; window.clearTimeout(timer) }
    // The request is captured by its JSON key; a retry runs it again.
  }, [key, active, data.queue, attempt])
  const failed = error?.key === key ? error.text : ''
  const retry = useCallback(() => { setError(null); setAttempt(value => value + 1) }, [])
  return { result, error: failed, pending: pending && !failed, retry }
}

/** "6 joins": every cell of every Pierce step is one join. */
function joinCount(steps: AskResponse['steps']) {
  const joins = steps.filter(item => item.kind === 'pierce').reduce((sum, item) => sum + Math.max(item.cells?.length ?? 1, 1), 0)
  return joins + (joins === 1 ? ' join' : ' joins')
}

/** Skins and openings of the fire datasets by host, and the fire mesh chunk that holds each of them. */
function useFireIndex(fire: DemoData['fire']) {
  return useMemo(() => {
    const byHost: Record<Dataset, Map<string, number[]>> = { skins: new Map(), openings: new Map() }
    const add = (dataset: Dataset, host: ElementRef | null, id: number) => {
      if (!host) return
      const list = byHost[dataset].get(refKey(host)) ?? []
      list.push(id)
      byHost[dataset].set(refKey(host), list)
    }
    for (const skin of fire.datasets.skins.elements) add('skins', skin.host, skin.id)
    for (const opening of fire.datasets.openings.elements) add('openings', opening.host, opening.id)
    const chunkOf: Record<Dataset, Map<number, FireChunk>> = { skins: new Map(), openings: new Map() }
    for (const chunk of fire.chunks) for (const range of chunk.ranges) chunkOf[chunk.discipline].set(range.id, chunk)
    /** The given elements of a dataset as scene surfaces, one per fire mesh chunk. */
    const surfaces = (key: string, dataset: Dataset, ids: number[], color: string, opacity: number, edges = false): Surface[] => {
      const perChunk = new Map<FireChunk, number[]>()
      for (const id of ids) {
        const chunk = chunkOf[dataset].get(id)
        if (chunk) perChunk.set(chunk, [...(perChunk.get(chunk) ?? []), id])
      }
      return [...perChunk].map(([chunk, list]) => ({
        key: key + ' ' + chunk.file, url: demoApi.fireMeshUrl(chunk.file), chunk, ids: list, color, opacity, edges,
      }))
    }
    return { byHost, surfaces }
  }, [fire])
}

/** The Fire check tab. */
export function useAsk(data: DemoData, live: SourceChoice, active: boolean, floor: number | null,
  // The View rail is the only floor control; the tab no longer sets the floor itself.
  setFloor: (floor: number | null) => void, openDrawer: OpenDrawer): TabOutput {
  const { manifest, fire } = data
  const floors = manifest.floors
  const [rule, setRule] = useState<CardId>('through-rated-no-opening')
  /** The rating key's choice: only findings on elements of this rating, or all. */
  const [ratingsShown, setRatingsShown] = useState<Rating[] | null>(null)
  const ratingKept = useCallback((rating: number) => ratingsShown === null || ratingsShown.includes(ratingBucket(rating)), [ratingsShown])
  const [services, setServices] = useState<Service[]>(serviceDisciplines)
  const [groups, setGroups] = useState<HostGroup[] | null>(null)
  const [r3Filter, setR3Filter] = useState<R3Filter>('unused')
  const [selectedKey, setSelectedKey] = useState('')
  const [focusAt, setFocusAt] = useState(0)
  /** Counts explicit activations, so activating the selected item again shows its inspector again. */
  const [opened, setOpened] = useState(0)
  /** The plan step lit up in the scene ('step-<index>'), or none. */
  const [planStep, setPlanStep] = useState<string | null>(null)
  /** An open element from R2's skipped list, shown on request. */
  const [openHost, setOpenHost] = useState<{ discipline: Discipline; id: number } | null>(null)
  /** How the selected passage is found: by TOUCH (boxes) or by Pierce (rays) (R1 only); a TOUCH candidate shown instead. */
  const [how, setHow] = useState<How | null>(null)
  const [candidate, setCandidate] = useState<number | null>(null)
  const [directions, setDirections] = useState({ face: true, service: true })
  const fireIndex = useFireIndex(fire)

  // The View rail's floor filters the request: hosts (R1, R2) or openings (R3) on that floor.
  const request = useMemo((): AskRequest => ({
    rule, minRating, services, source: live.source,
    ...(groupOptions[rule] && groups ? { groups } : {}),
    ...(floor !== null ? { floors: [floor] } : {}),
  }), [rule, minRating, services, groups, live.source, floor])
  // Live questions wait until the demo's joins are resident and the GPU is warm.
  const { result, error, pending, retry } = useRuleRun(data, request, active && services.length > 0 && live.ready)
  // Another card's answer never stands under this card's question, not even dimmed while the new one runs.
  const current = services.length > 0 && result && result.request.rule === request.rule ? result : null
  const response = current?.response
  const shownRule = current?.request.rule
  const requestKey = JSON.stringify(request)
  /** The shown answer belongs to an earlier question, or the new one is still running: it stays readable, labelled with
   *  its own scope, but nothing in it can be inspected until the answer to the current question arrives. */
  const stale = current !== null && (pending || JSON.stringify(current.request) !== requestKey)
  const staleRef = useRef(stale)
  staleRef.current = stale
  /** The floor the shown answer covers (the rail may already show another one). */
  const shownFloor = current?.request.floors?.[0] ?? null
  /** The shown answer's own scope in words, for a previous answer kept on screen: its floor and any narrowed filter. */
  const previousScope = current ? [shownFloor !== null ? floorLabel(floors[shownFloor]) : 'All floors',
    // Ratings narrow the shown rows in the browser, the previous answer's included.
    ratingsShown ? ratingList([...ratingsShown].sort((a, b) => a - b)) + ' min' : '',
    (current.request.services ?? serviceDisciplines).length < serviceDisciplines.length ? (current.request.services ?? []).map(item => labels[item]).join(', ') : '',
    current.request.groups ? current.request.groups.map(group => groupOptions[current.request.rule]?.find(option => option.id === group)?.label ?? group).join(', ') : '',
  ].filter(Boolean).join(' · ') : ''
  /** Why the shown answer is the previous one: the new one is still coming, or its request failed. */
  const staleState: 'pending' | 'failed' | null = !stale ? null : error ? 'failed' : 'pending'
  const askedScope = floor !== null ? floorLabel(floors[floor]) : 'all floors'
  /** Over the kept results and in Explain: why they are the previous ones, and what they cover. */
  const staleNote = staleState && <p className="demo-stale-note" data-state={staleState} role="status">
    {staleState === 'failed' ? <><Icon name="alert" size={16} />Update failed. Retry from the answer.</>
      : <><span className="demo-live-spinner" aria-hidden="true" />Updating results for {askedScope}…</>}
    <small>Previous result · {previousScope}</small></p>
  const stepIndex = planStep ? Number(planStep.slice(5)) : -1
  const pickedStep = response?.steps[stepIndex]

  const element = useCallback((discipline: Discipline, id: number) => manifest.elements[discipline]?.[id], [manifest])
  const items = useMemo((): Item[] => {
    if (!response) return []
    if (shownRule !== 'openings-use') {
      return listOrder((response.rows as PassageRow[]).flatMap(row => {
        const service = element(row.service.discipline, row.service.id)
        const host = element(row.host.discipline, row.host.id)
        if (!service || !host) return []
        const center = overlapCenter(service, host)
        return [{
          key: refKey(row.service) + '|' + refKey(row.host),
          row, service, host, center, floor: row.floor ?? floorIndex(floors, center[2]), box: grow(overlapBox(service, host), 0.3),
        }]
      }))
    }
    return listOrder((response.rows as OpeningRow[]).flatMap(row => {
      const opening = fire.datasets.openings.elements[row.opening]
      if (!opening) return []
      const [low, high] = opening.bounds
      const center = [0, 1, 2].map(axis => (low[axis] + high[axis]) / 2) as Point
      return [{
        key: 'opening:' + row.opening, row, opening, host: row.host ? element(row.host.discipline, row.host.id) ?? null : null,
        center, floor: row.floor ?? floorIndex(floors, center[2]), size: [0, 1, 2].map(axis => high[axis] - low[axis]) as Point,
      }]
    }))
  }, [response, shownRule, element, fire, floors])

  // R2's plan steps are one containment join per host discipline: picking one keeps that discipline's rows.
  const stepHost = shownRule === 'embedded-in-rated' ? pickedStep?.host : undefined
  const unrated = useMemo(() => items.filter(item => isR1(item)
    ? !stepHost || item.row.host.discipline === stepHost
    : r3Filter === 'all' || (r3Filter === 'used') === item.row.used), [items, r3Filter, stepHost])
  const shown = useMemo(() => ratingsShown === null ? unrated
    : unrated.filter(item => ratingKept(isR1(item) ? item.row.rating : item.row.hostRating)), [unrated, ratingsShown, ratingKept])
  /** Findings per rating, for the tiles: the whole answer, whatever plan step is lit. */
  const perRating = useMemo(() => {
    const counts = new Map<Rating, number>()
    for (const item of items) {
      if (!isR1(item) && r3Filter !== 'all' && (r3Filter === 'used') !== item.row.used) continue
      const bucket = ratingBucket(isR1(item) ? item.row.rating : item.row.hostRating)
      counts.set(bucket, (counts.get(bucket) ?? 0) + 1)
    }
    return counts
  }, [items, r3Filter])
  // Only a shown finding can be selected: a filter that hides the selection clears it, its candidate and its rays
  // (audit 01).
  const selected = shown.find(item => item.key === selectedKey)
  useEffect(() => {
    if (selectedKey && !shown.some(item => item.key === selectedKey)) {
      setSelectedKey('')
      setCandidate(null)
      setHow(null)
    }
  }, [shown, selectedKey])
  // A plan step belongs to one card.
  useEffect(() => { setPlanStep(null) }, [shownRule])
  // A new question starts without the previous answer's selection, method, candidate, lit step or open host.
  const askedKey = useRef(requestKey)
  useEffect(() => {
    if (askedKey.current === requestKey) return
    askedKey.current = requestKey
    setSelectedKey('')
    setHow(null)
    setCandidate(null)
    setPlanStep(null)
    setOpenHost(null)
  }, [requestKey])

  const select = useCallback((item: Item | undefined) => {
    // An answer to an earlier question can't be inspected.
    if (item && staleRef.current) return
    setSelectedKey(item?.key ?? '')
    setOpenHost(null)
    setCandidate(null)
    if (item) { setFocusAt(performance.now()); setOpened(value => value + 1) }
  }, [])
  const step = useCallback((delta: number) => {
    if (!shown.length || staleRef.current) return
    const index = shown.findIndex(item => item.key === selectedKey)
    select(shown[index < 0 ? delta > 0 ? 0 : shown.length - 1 : (index + delta + shown.length) % shown.length])
  }, [shown, selectedKey, select])
  const pickStep = useCallback((key: string | null) => {
    if (key && staleRef.current) return
    setPlanStep(key)
    if (shownRule === 'openings-use') {
      // R3: step 1 produced the crossings (used openings), step 2 the openings without one.
      setR3Filter(key === 'step-0' ? 'used' : 'unused')
    }
  }, [shownRule])

  // A selected passage (R1) can show how it is found.
  const passage = useMemo((): Passage | null => shownRule === 'through-rated-no-opening' && selected && isR1(selected)
    ? { key: selected.key, service: selected.service, host: selected.host,
      // Only the reference: the rows' refs also carry names, which the request does not take.
      serviceRef: { discipline: selected.row.service.discipline, id: selected.row.service.id },
      hostRef: { discipline: selected.row.host.discipline, id: selected.row.host.id } }
    : null, [shownRule, selected])
  const touch = useTouch(passage?.hostRef ?? null, passage ? passage.serviceRef.discipline as Service : null, active && how === 'touch')
  const hits = usePassageHits(data, passage, live.source, active && how === 'pierce' && live.ready)
  const howShown = passage && how ? how : null

  const provenance: Provenance = response?.source === 'live' ? { kind: 'live' } : { kind: 'recorded', date: dateOf(response?.recordedAt ?? fire.preparedAt) }
  const openHostElement = openHost ? element(openHost.discipline, openHost.id) : undefined
  const showOpenHost = useCallback((discipline: Discipline, id: number) => {
    // An open element of an earlier answer is not shown against the new one.
    if (staleRef.current) return
    setSelectedKey('')
    setOpenHost({ discipline, id })
    setFocusAt(performance.now())
  }, [])

  const scene = useMemo((): TabOutput['scene'] => {
    // While the answer is for an earlier question, the view shows the building without it rather than findings that
    // don't belong to the floor or filters now chosen.
    if (stale) return { ...emptyScene, layers: contextLayers }
    if (passage && howShown) {
      // How the selected passage is found: only it, its host and its faces; the rest of the building faded.
      const color = ratingColor((selected as R1Item).row.rating)
      const layers = { ...contextLayers, structure: { visible: true, opacity: 0.05 }, architecture: { visible: true, opacity: 0.03 } }
      const hostHighlight: Highlight = { key: 'selected host', color, opacity: 0.05, elements: [[passage.hostRef.discipline, passage.hostRef.id]] }
      const faces = fireIndex.surfaces('host skins', 'skins', fireIndex.byHost.skins.get(refKey(passage.hostRef)) ?? [], color,
        // The rays cross these faces: visible enough to see where.
        howShown === 'pierce' ? 0.22 : 0.12, howShown === 'touch')
      if (howShown === 'touch') {
        const parts = boxesScene(passage, touch, candidate, color, element)
        return { ...emptyScene, layers, highlights: [hostHighlight, ...parts.highlights], outlines: parts.outlines,
          markers: parts.markers, surfaces: faces, activeKey: parts.activeKey, focus: { box: parts.focusBox, at: focusAt } }
      }
      const parts = hits.response ? raysScene(hits.response, directions) : { rays: [], markers: [] }
      return {
        ...emptyScene, layers, rays: parts.rays, markers: parts.markers, surfaces: faces,
        highlights: [hostHighlight, { key: 'selected', color: findingSelected, opacity: parts.rays.length ? 0.25 : 1,
          elements: [[passage.serviceRef.discipline, passage.serviceRef.id]] }],
        focus: { box: (selected as R1Item).box, at: focusAt },
      }
    }
    const highlights: Highlight[] = []
    const markers: Marker[] = []
    const outlines: Outline[] = []
    const surfaces: Surface[] = []
    const hostsByRating = new Map<string, [Discipline, number][]>()
    const addHost = (discipline: Discipline | undefined, id: number | undefined, rating: number) => {
      if (discipline === undefined || id === undefined) return
      const color = ratingColor(rating)
      const list = hostsByRating.get(color) ?? []
      list.push([discipline, id])
      hostsByRating.set(color, list)
    }
    /** Every host once, by rating colour: [colour, host keys]. */
    const hostKeysByColor = () => [...hostsByRating].map(([color, list]) => [color, [...new Set(list.map(([d, id]) => d + ':' + id))]] as const)
    if (shownRule === 'through-rated-no-opening' || shownRule === 'embedded-in-rated') {
      const r1 = shown as R1Item[]
      const embedded = shownRule === 'embedded-in-rated'
      for (const item of r1) addHost(item.row.host.discipline, item.row.host.id, item.row.rating)
      const litSkins = !embedded && planStep === 'step-1'
      const litOpenings = !embedded && planStep === 'step-3'
      if (litSkins) {
        // Step 2 keeps services that cross both skins of a plate: the result hosts' skins, not the hosts.
        for (const [color, keys] of hostKeysByColor()) {
          surfaces.push(...fireIndex.surfaces('skins ' + color, 'skins', keys.flatMap(key => fireIndex.byHost.skins.get(key) ?? []), color, 0.5))
        }
      } else {
        // R2's services lie inside their hosts: the hosts stay faint so the services show through.
        const opacity = embedded ? 0.22 : litOpenings ? 0.15 : 0.7
        for (const [color, elements] of hostsByRating) highlights.push({ key: 'hosts ' + color, color, opacity, elements })
      }
      highlights.push({ key: 'services', color: findingColor, elements: r1.map(item => [item.row.service.discipline, item.service.id]) })
      if (!embedded) {
        const hosts = new Set(r1.map(item => refKey(item.row.host)))
        if (litOpenings) {
          // Step 4 drops services that also cross an opening of the same host: those hosts' openings.
          surfaces.push(...fireIndex.surfaces('openings', 'openings', [...hosts].flatMap(key => fireIndex.byHost.openings.get(key) ?? []), usedColor, 0.75, true))
        } else {
          for (const opening of fire.datasets.openings.elements) {
            if (opening.host && hosts.has(refKey(opening.host))) {
              outlines.push({ key: 'opening:' + opening.id, box: opening.bounds, color: usedColor, opacity: 0.55 })
            }
          }
        }
      }
      for (const item of r1) markers.push({ key: item.key, position: item.center, color: findingColor })
    } else if (shownRule === 'openings-use') {
      const r3 = shown as R3Item[]
      for (const item of r3) addHost(item.row.host?.discipline, item.row.host?.id, item.row.hostRating)
      for (const [color, elements] of hostsByRating) highlights.push({ key: 'hosts ' + color, color, opacity: 0.35, elements })
      if (planStep === 'step-0') {
        // Step 1's pairs: every used opening with the services that cross it.
        highlights.push({ key: 'crossing', color: usedColor, elements: r3.flatMap(item => item.row.services.map(service => [service.discipline, service.id] as [Discipline, number])) })
      }
      for (const item of r3) {
        const color = item.row.used ? usedColor : findingColor
        outlines.push({ key: item.key, box: item.opening.bounds, color, opacity: item.row.used ? 0.45 : 0.95 })
        markers.push({ key: item.key, position: item.center, color })
      }
    }
    if (selected) {
      // The selected finding's host: translucent, with its skins and openings from the fire meshes.
      const hostRef = selected.row.host
      const rating = isR1(selected) ? selected.row.rating : selected.row.hostRating
      const hostElement = isR1(selected) ? selected.host : selected.host
      if (hostRef) {
        const color = ratingColor(rating)
        highlights.push({ key: 'selected host', color, opacity: 0.05, elements: [[hostRef.discipline, hostRef.id]] })
        const skins = fireIndex.byHost.skins.get(refKey(hostRef)) ?? []
        const openings = (fireIndex.byHost.openings.get(refKey(hostRef)) ?? []).filter(id => isR1(selected) || id !== selected.row.opening)
        surfaces.push(...fireIndex.surfaces('host skins', 'skins', skins, color, 0.1, true))
        surfaces.push(...fireIndex.surfaces('host openings', 'openings', openings, usedColor, 0.45, true))
        if (!skins.length && hostElement) outlines.push({ key: 'selected host', box: hostElement.bounds, color: openHostColor, opacity: 0.8 })
      }
      if (isR1(selected)) {
        highlights.push({ key: 'selected', color: findingSelected, elements: [[selected.row.service.discipline, selected.service.id]] })
      } else {
        highlights.push({ key: 'users', color: usedColor, elements: selected.row.services.map(service => [service.discipline, service.id]) })
        surfaces.push(...fireIndex.surfaces('selected opening', 'openings', [selected.row.opening], selected.row.used ? usedColor : findingColor, 0.85, true))
      }
    }
    if (openHostElement) outlines.push({ key: 'open host', box: openHostElement.bounds, color: openHostColor, opacity: 0.95 })
    return {
      ...emptyScene, layers: contextLayers, highlights, markers, outlines, surfaces, activeKey: selectedKey,
      focus: selected ? { box: isR1(selected) ? selected.box : grow(selected.opening.bounds, 0.8), at: focusAt }
        : openHostElement ? { box: grow(openHostElement.bounds, 0.8), at: focusAt } : null,
    }
  }, [stale, shownRule, shown, selected, selectedKey, focusAt, fire, fireIndex, openHostElement, planStep, passage, howShown, touch,
    candidate, hits.response, directions, element])

  // Not shown for now (see flags below). Every action in the check belongs to the answer it was computed for: none of
  // them acts while that answer is the previous one (a new request is running or failed), and each checks again when it runs.
  const verifierNode = response && shownRule ? <VerifierLine verifier={response.verifier} rows={response.rows.length} disabled={stale}
    manifest={manifest} fire={fire} onHost={showOpenHost} onPassage={key => {
      const item = items.find(candidate => candidate.key === key)
      if (!item) return null
      if (shown.includes(item)) return { label: 'Inspect passage', open: () => select(item) }
      return { label: 'Show in all ratings', open: () => {
        if (staleRef.current) return
        setRatingsShown(null)
        setPlanStep(null)
        select(item)
      } }
    }} onOpening={id => {
      if (staleRef.current) return
      setR3Filter('all')
      select(items.find(item => item.key === 'opening:' + id))
    }} /> : null
  // An open element stays shown only while the answer's check still lists it.
  useEffect(() => {
    if (!openHost) return
    const hosts = response?.verifier?.kind === 'embedded' ? response.verifier.openHosts : []
    if (!hosts.some(host => host.discipline === openHost.discipline && host.id === openHost.id)) setOpenHost(null)
  }, [response, openHost])
  // The independent check is not shown for now (18 Dec): the page states Pierce's answer only, so no row carries a
  // check's flag. VerifierShort and VerifierLine below are kept, unused, for when it returns.
  const flags = useMemo(() => new Map<string, string>(), [])

  const total = response ? pierceMs(response.steps) : null
  // The answer's rows on the rating key's choice.
  const rows = !response ? [] : ratingsShown === null ? response.rows
    : (response.rows as (PassageRow | OpeningRow)[]).filter(row => ratingKept('rating' in row ? row.rating : row.hostRating))
  // A row is a (service, host) pair; the headline counts services.
  const embeddedServices = shownRule === 'embedded-in-rated'
    ? new Set((rows as PassageRow[]).map(row => refKey(row.service))).size : null

  // The floor rail: the answer's number on each floor, from the whole building's answer to this question. A floor's
  // answer holds only that floor, so the last whole-building answer is kept while a floor is shown.
  const [whole, setWhole] = useState<{ key: string; rows: (PassageRow | OpeningRow)[] } | null>(null)
  useEffect(() => {
    if (current && !current.request.floors?.length) setWhole({ key: JSON.stringify(current.request), rows: current.response.rows })
  }, [current])
  const wholeKey = JSON.stringify({ ...request, floors: undefined })
  const floorCounts = useMemo((): FloorCounts | null => {
    if (!whole || whole.key !== wholeKey) return null
    // As the answer's number: passages (R1), services inside (R2), unused openings (R3), on the rating key's choice.
    const perFloor = floors.map(() => new Set<string>())
    const all = new Set<string>()
    let placed = false
    for (const row of whole.rows) {
      if (!ratingKept('rating' in row ? row.rating : row.hostRating)) continue
      if ('opening' in row && row.used) continue
      const id = 'opening' in row ? 'opening:' + row.opening
        : request.rule === 'embedded-in-rated' ? refKey(row.service) : refKey(row.service) + '|' + refKey(row.host)
      all.add(id)
      if (row.floor != null && perFloor[row.floor]) { perFloor[row.floor].add(id); placed = true }
    }
    if (!placed && all.size) return null
    return {
      counts: perFloor.map(set => set.size), total: all.size,
      what: request.rule === 'openings-use' ? 'unused openings' : request.rule === 'embedded-in-rated' ? 'services inside' : 'passages',
      one: request.rule === 'openings-use' ? 'unused opening' : request.rule === 'embedded-in-rated' ? 'service inside' : 'passage',
      by: request.rule === 'openings-use' ? 'its host’s IFC storey' : 'the host’s IFC storey',
      unit: (request.rule === 'openings-use' ? 'Unused openings' : request.rule === 'embedded-in-rated' ? 'Services inside' : 'Passages') + ' by host',
    }
  }, [whole, wholeKey, request.rule, ratingKept, floors])
  const r3Counts = shownRule === 'openings-use' ? {
    used: (rows as OpeningRow[]).filter(row => row.used).length,
    unused: (rows as OpeningRow[]).filter(row => !row.used).length,
  } : null

  const toggleService = (service: Service) => setServices(previous => previous.includes(service)
    ? previous.filter(item => item !== service) : serviceDisciplines.filter(item => item === service || previous.includes(item)))
  const toggleGroup = (group: HostGroup) =>
    setGroups(previous => toggleChoice((groupOptions[rule] ?? []).map(option => option.id), previous, group))

  // The answer's number: passages (R1), services (R2) or unused openings (R3), on the rating key's choice.
  const answerCount = shownRule === 'through-rated-no-opening' ? rows.length
    : shownRule === 'embedded-in-rated' ? embeddedServices ?? 0 : r3Counts?.unused ?? 0
  const steps: PlanItem[] = response && shownRule ? response.steps.map((item, index) => {
    const words = planWords(shownRule, response.steps, index)
    // R1's joins return pairs the response doesn't carry (only the rows that remain), so they can't light anything up.
    const pickable = shownRule !== 'through-rated-no-opening' || item.kind !== 'pierce'
    const action = !pickable ? undefined
      : shownRule === 'embedded-in-rated' && item.host ? 'Show ' + labels[item.host]
        : shownRule === 'through-rated-no-opening' ? index === 1 ? 'Show faces' : index === 3 ? 'Show openings' : undefined
          : shownRule === 'openings-use' ? index === 0 ? 'Show crossings' : 'Show unused openings' : undefined
    return {
      key: 'step-' + index, kind: item.kind, ...words, pickable: Boolean(action), action,
      title: item.label + ': ' + count(item.pairs) + (item.kind === 'pierce' ? ' pairs' : ' left') +
        (pickable ? '' : '. Its pairs are not in the answer, so there is nothing to show in the view.'),
    }
  }) : []
  // R2 runs one containment step per host model (structure, architecture); the server merges their pairs and counts
  // each service once. Said as its own line, so the plan reaches the answer's number instead of stopping at the last join.
  const hostSteps = response && shownRule === 'embedded-in-rated' ? response.steps.filter(item => item.kind === 'pierce' && item.host) : []
  const allServices = response && shownRule === 'embedded-in-rated'
    ? new Set((response.rows as PassageRow[]).map(row => refKey(row.service))).size : 0
  const merged: PlanItem[] = hostSteps.length > 1 ? [{
    key: 'union', kind: 'backend', pickable: false, value: count(allServices), label: 'services inside, both models together',
    title: 'The server merges both steps’ pairs; a service inside elements of both models counts once.',
  }] : []
  // Pierce ran once, for every rating from 20 min; the rating key filters its answer here. That filter is the plan's
  // last line, so the plan ends at the answer's number.
  const plan: PlanItem[] = steps.length && ratingsShown !== null ? [...steps, ...merged, {
    key: 'rating', kind: 'browser', pickable: false, value: count(answerCount),
    mark: <>{ratingsShown.map(rating => <i key={rating} className="demo-plan-dot" style={{ background: ratingColors[rating] }} />)}</>,
    label: shownRule === 'embedded-in-rated' ? `services in elements rated ${ratingList(ratingsShown)} min` : `of these rated ${ratingList(ratingsShown)} min`,
    title: `The rating key keeps the elements rated ${ratingList(ratingsShown)} min. Pierce does not run again: its joins covered every rating from 20 min.`,
  }] : [...steps, ...merged]
  // Why R2 has two Pierce steps: the rated elements come from two models, and a join takes two models.
  const serviceModels = current?.request.services?.length ?? serviceDisciplines.length
  const hostModels = hostSteps.map(item => labels[item.host!].toLowerCase())
  const stepsLead = !response || shownRule !== 'embedded-in-rated' || !hostSteps.length ? undefined
    : hostSteps.length > 1
      ? <>The fire-rated elements come from two of the building’s models: {hostModels.join(' and ')}. Pierce joins two
        models at a time, so it runs one containment step per model, each against the {serviceModels === 1 ? 'one service model'
          : serviceModels + ' service models'} ({joinCount(response.steps)} on the GPU). The server then merges the pairs: a service
        counts once, even when it lies inside elements of both models.</>
      : <>The selected fire-rated elements all come from the {hostModels[0]} model, so Pierce runs one containment step, against
        the {serviceModels === 1 ? 'one service model' : serviceModels + ' service models'} ({joinCount(response.steps)} on the GPU).</>

  const explanation: Explanation | null = response && shownRule ? {
    title: ruleCopy[shownRule].title, source: response.source, provenance, steps: response.steps,
    backendMs: response.backendMs, query: response.query, stepsLead,
    // A replayed live answer's filter time is the recording's, like its join times.
    backendProvenance: response.source === 'replay' && response.recordedLive ? provenance : { kind: 'backend' },
    livePairsEqualRecorded: response.source === 'live' ? response.livePairsEqualRecorded ?? undefined : undefined,
    warmup: response.warmup, planShown: true,
    notice: staleNote,
    // The steps with their actions: the server's steps can light up what they produced (audit 32).
    plan: plan.length > 0 ? <div className="fire-plan" data-stale={stale || undefined}>
      <PlanStrip items={plan} active={planStep} onPick={pickStep} label="Query steps" disabled={stale} />
      <p className="demo-muted">A Show button lights up what its step produced in the view.{shownRule === 'through-rated-no-opening'
        ? ' Pierce’s joins return pairs the answer doesn’t carry, so they have nothing to show.' : ''}</p>
    </div> : undefined,
  } : null

  const chooseRule = (id: CardId) => {
    if (id === rule) return
    setRule(id)
    setSelectedKey('')
    setOpenHost(null)
    setPlanStep(null)
    setHow(null)
    // R1 and R2 offer different host groups; a choice from the other card would not fit.
    setGroups(null)
  }
  const ruleKeys = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    const index = cards.indexOf(rule)
    const next = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? index + 1 : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? index - 1 : null
    if (next === null) return
    event.preventDefault()
    const id = cards[(next + cards.length) % cards.length]
    chooseRule(id)
    ;(event.currentTarget.parentElement?.querySelector(`[data-card="${id}"]`) as HTMLElement | null)?.focus()
  }
  const options = groupOptions[rule]
  const intro = <PageIntro id="fire-title" eyebrow="Sixty5 · Eindhoven" title="Fire check" question={shortQuestion[rule]} />
  const hud = <div className="fire-controls">
    <div className="fire-rules" role="radiogroup" aria-label="What to find">
      {cards.map(id => <button key={id} type="button" role="radio" data-card={id} aria-checked={rule === id} tabIndex={rule === id ? 0 : -1}
        title={ruleCopy[id].title} onClick={() => chooseRule(id)} onKeyDown={ruleKeys}>
        <Pictogram rule={id} size={36} /><span>{shortTitle[id]}</span></button>)}
    </div>
    <div className="demo-field" role="group" aria-labelledby="fire-rating-label">
      <div className="demo-field-head">
        <span className="demo-field-label" id="fire-rating-label">{rule === 'embedded-in-rated' ? 'Pairs by rating · min' : 'Recorded rating · min'}</span>
        <InfoTip label="Recorded ratings"><span className="fire-info-line">The fire rating recorded in the model, in minutes.
          The tiles group them: 20, 30, 60 (a recorded 90 counts as 60) and 120. The inspector shows each element’s
          actual value.</span>
          <span className="fire-info-line">Pierce answers once for every rating from 20 min; a tile filters that answer
            here and does not run Pierce again, so the timing and the check stay those of all ratings.</span>
          <span className="fire-info-line">Bouwbesluit sets these requirements between spaces; the model doesn’t say which
            one an element serves.</span></InfoTip>
        <button type="button" className="demo-field-reset" aria-pressed={ratingsShown === null} onClick={() => setRatingsShown(null)}>
          {ratingsShown === null && <Icon name="check" size={15} />}All ratings</button>
      </div>
      <div className="fire-ratings">
        {ratings.map(rating => <button key={rating} type="button" className="fire-rating" aria-pressed={Boolean(ratingsShown?.includes(rating))}
          title={ratingTooltip(rating)} onClick={() => setRatingsShown(previous => toggleChoice(ratings, previous, rating))}>
          <span><i style={{ background: ratingColors[rating] }} />{rating}</span>
          <small className="pe-num">{!services.length ? '–' : response ? count(perRating.get(rating) ?? 0) : '…'}</small></button>)}
      </div>
    </div>
    <div className="demo-field" role="group" aria-labelledby="fire-services-label">
      <div className="demo-field-head">
        <span className="demo-field-label" id="fire-services-label">Services</span>
        <InfoTip label="Services"><span className="fire-info-line">The building’s services: the pipes, ducts, cables and
          their fittings in the ventilation, plumbing and electrical models.</span></InfoTip>
      </div>
      <div className="fire-services">
        {serviceDisciplines.map(service => <button key={service} type="button" className="fire-option"
          aria-pressed={services.includes(service)} onClick={() => toggleService(service)}
          title={service === 'ventilation' ? 'Everything in the ventilation model: ducts, and also 3,045 pipe segments' : undefined}>
          <i style={{ background: layerColors[service] }} />{labels[service]}</button>)}
      </div>
    </div>
    {options && <div className="demo-field" role="group" aria-labelledby="fire-groups-label">
      <div className="demo-field-head">
        <span className="demo-field-label" id="fire-groups-label">Rated elements</span>
        <InfoTip label="Rated elements"><span className="fire-info-line">{allGroupsTitle[rule]}. Pick a group to keep only
          findings in it; a finding’s floor is its host’s storey.</span></InfoTip>
      </div>
      <div className="fire-groups">
        <button type="button" className="fire-option" aria-pressed={!groups} title={allGroupsTitle[rule]} onClick={() => setGroups(null)}>All</button>
        {options.map(option => <button key={option.id} type="button" className="fire-option"
          aria-pressed={Boolean(groups?.includes(option.id))} onClick={() => toggleGroup(option.id)}>{option.label}</button>)}
      </div>
    </div>}
    <button type="button" className="demo-text-link" onClick={() => openDrawer('notes')}><Icon name="book" />Model notes &amp; sources</button>
  </div>

  const shownRequest = current?.request
  const fullQuestion = shownRequest ? ruleQuestion(shownRequest.rule, shownRequest.minRating ?? 60, shownRequest.services ?? serviceDisciplines,
    groupOptions[shownRequest.rule] ? shownRequest.groups ?? null : null,
    shownRequest.floors?.length ? floorLabel(floors[shownRequest.floors[0]]) : null) : ''
  const copy = shownRule ? ruleCopy[shownRule] : null
  // Model notes & sources: the question in full, why it matters, the model's limits and the citations.
  const notes = <div className="demo-notes">
    {fullQuestion && <section><h3>The question</h3><p>{fullQuestion}</p></section>}
    <section><h3>Fire ratings and openings</h3>
      <p><strong>Fire-rated</strong> elements carry a recorded rating of 20 to 120 minutes. Where a pipe, duct or conduit
        passes through one, the models can record an <strong>opening</strong>. Whether a passage is sealed is not in the
        model: a finding says what the model records, not whether the building is safe.</p>
      <p>{penetrationRule} ({sources.bb116.label}).</p>
      <p>{kickoffWorkflow} ({sources.kickoff.label})</p>
      <p>Openings in the models: 1,284 in the structural model, 251 in the architecture model (248 of them hold a door or
        window), none in the installation models.</p>
      <p>The ratings are the values recorded in the model. Bouwbesluit sets its requirements between spaces; the model
        doesn’t say which one an element serves.</p>
    </section>
    {copy && <section><h3>{copy.title}</h3>
      <p>{copy.why}</p>
      {isEmbedded(response) && <p><EmbeddedNotes response={response} /></p>}
      {shownRule === 'through-rated-no-opening' && <p><PassageNotes rows={response?.rows as PassageRow[] | undefined} skinRule={fire.skinRule} /></p>}
      {copy.footnote && <p className="demo-muted">{copy.footnote}</p>}
    </section>}
    {copy && copy.citations.length > 0 && <section><h3>Sources</h3><ul className="demo-notes-cites">
      {copy.citations.map(citation => <li key={citation.label}>
        {citation.href ? <a href={citation.href} target="_blank" rel="noreferrer">{citation.label}</a> : citation.label}</li>)}
    </ul></section>}
    <section><h3>Where the numbers come from</h3>
      <p>{provenanceText(provenance)}. A floor, when chosen, filters the {shownRule === 'openings-use' ? 'openings' : 'rated elements'} by
        the storey they belong to.</p>
    </section>
  </div>

  const timing = response && total !== null
    ? <span className="fire-timing">Pierce <strong>{ms(total)}</strong> · {joinCount(response.steps)}</span>
    : <span className="fire-timing demo-muted">Timing not recorded</span>
  const exampleItem = shownRule === 'through-rated-no-opening' ? shown.find(item => item.key === exampleKey) : undefined
  // The scope is the shown answer's: while a new floor is asked, the old answer keeps its own floor.
  const scope = [ratingsShown !== null ? ratingList(ratingsShown) + ' min' : '', shownFloor !== null ? floorLabel(floors[shownFloor]) : '']
    .filter(Boolean).map(part => ' · ' + part).join('')
  const nounOf = (value: number) => shownRule === 'through-rated-no-opening' ? value === 1 ? 'passage' : 'passages'
    : shownRule === 'embedded-in-rated' ? value === 1 ? 'service inside' : 'services inside' : value === 1 ? 'unused opening' : 'unused openings'
  const narrowed = ratingsShown !== null || groups !== null || services.length < serviceDisciplines.length
  const clearFilters = () => { setRatingsShown(null); setGroups(null); setServices(serviceDisciplines) }
  const listAction = <button type="button" className="pe-btn" onClick={() => openDrawer('results')}><Icon name="list" />List</button>
  const explainAction = <button type="button" className="pe-btn demo-strip-explain" onClick={() => openDrawer('explain')}><Icon name="book" />Explain</button>

  const answer = !services.length
    ? <AnswerStrip state="empty" value="" noun="Choose at least one service." detail={<span className="demo-muted">No service is selected, so there is nothing to ask.</span>}
      actions={<button type="button" className="pe-btn demo-strip-wide" data-variant="primary" onClick={() => { focusAnswer(); setServices(serviceDisciplines) }}>
        Select all services</button>} />
    : error ? <AnswerStrip state="error" value="" noun="Couldn’t load the answer." announce="Couldn’t load the answer."
      detail={<details className="demo-strip-error"><summary>Details</summary><span>{error}</span></details>}
      actions={<button type="button" className="pe-btn demo-strip-wide" data-variant="primary" onClick={() => { focusAnswer(); retry() }}>
        <Icon name="replay" />Retry</button>} />
      : !response || !shownRule ? <AnswerStrip state="pending" value="…" noun="Asking Pierce" />
        : stale ? <AnswerStrip state="pending"
          note={<span className="demo-strip-previous">Previous result · {previousScope}</span>}
          value={count(answerCount)} noun={nounOf(answerCount)} scope={scope}
          detail={<span className="demo-strip-status"><span className="demo-live-spinner" aria-hidden="true" />
            Updating results{floor !== shownFloor ? ' for ' + (floor !== null ? floorLabel(floors[floor]) : 'all floors') : ''}…</span>}
          actions={<>{exampleItem
            ? <button type="button" className="pe-btn demo-strip-wide" data-variant="primary" disabled><Icon name="cube" />Inspect example</button>
            : <button type="button" className="pe-btn demo-strip-wide" data-variant="primary" disabled><Icon name="list" />Browse results</button>}
            {exampleItem && listAction}{explainAction}</>} />
        : <AnswerStrip state={answerCount === 0 ? 'empty' : 'ready'}
          source={provenance} onSource={() => openDrawer('explain', 'timing')}
          value={count(answerCount)}
          noun={<>{nounOf(answerCount)}{shownRule === 'embedded-in-rated' && embeddedServices !== rows.length && <small> · {count(rows.length)} {rows.length === 1 ? 'pair' : 'pairs'}</small>}</>}
          scope={scope}
          announce={`${count(answerCount)} ${nounOf(answerCount)}${scope}`}
          detail={answerCount === 0
            ? <span>No matching {nounOf(0)} {shownFloor !== null ? 'on ' + floorLabel(floors[shownFloor]) : 'here'}.</span>
            : <span className="demo-strip-unit">{ratingsShown !== null && <span className="demo-muted">All ratings · </span>}{timing}</span>}
          actions={answerCount === 0
            ? <>{floor !== null && <button type="button" className="pe-btn" data-variant="primary" onClick={() => setFloor(null)}>All floors</button>}
              {narrowed && <button type="button" className="pe-btn" data-variant={floor === null ? 'primary' : undefined} onClick={clearFilters}>Clear filters</button>}
              {explainAction}</>
            : exampleItem
              ? <><button type="button" className="pe-btn demo-strip-wide" data-variant="primary" aria-pressed={selectedKey === exampleKey}
                title="The running example: a ventilation duct through the roof slab" onClick={() => select(exampleItem)}>
                <Icon name={selectedKey === exampleKey ? 'check' : 'cube'} />{selectedKey === exampleKey ? 'Inspecting example' : 'Inspect example'}</button>{listAction}{explainAction}</>
              : <><button type="button" className="pe-btn demo-strip-wide" data-variant="primary" onClick={() => openDrawer('results')}><Icon name="list" />Browse results</button>{explainAction}</>} />

  // A lit plan step changes what the view (and for R2 the list) shows: said where it shows, with its way back.
  const stepNote = planStep && shownRule && !stale ? {
    text: stepHost ? `Showing ${labels[stepHost]} in the view · ${count(shown.length)} ${shown.length === 1 ? 'pair' : 'pairs'}`
      : planStep === 'step-1' ? 'Showing the rated elements’ faces in the view'
        : planStep === 'step-3' ? 'Showing the hosts’ openings in the view'
          : planStep === 'step-0' ? 'Showing the services that cross an opening' : 'Showing a query step in the view',
    onClear: () => setPlanStep(null),
  } : null
  // The list's pages outlive the list itself (its dock comes back after an inspector, or crosses the breakpoint).
  const pageLimit = usePageLimit(listLimit, [shownRule, shownFloor, r3Filter, shown.length], selectedKey)
  const results = <ResultList items={shown} selected={selected} floors={floors} floor={shownFloor} pageLimit={pageLimit}
    rule={shownRule} flags={flags} selectedKey={selectedKey} r3Filter={r3Filter} onR3Filter={setR3Filter} onSelect={select} status={staleState}
    note={stepNote && <p className="demo-results-step" role="status"><span>{stepNote.text}</span>
      <button type="button" className="pe-btn" data-size="compact" onClick={stepNote.onClear}>Clear step</button></p>}
    pairs={shownRule === 'embedded-in-rated' ? { services: new Set(shown.map(item => isR1(item) ? refKey(item.row.service) : item.key)).size } : undefined} />

  // The selected finding, in the right-hand dock.
  const position = selected ? shown.indexOf(selected) : -1
  const itemWord = shownRule === 'embedded-in-rated' ? 'Pair' : shownRule === 'openings-use' ? 'Opening' : 'Passage'
  const inspector = selected && shownRule ? {
    key: selected.key, opened,
    title: `${itemWord} ${count(position + 1)} of ${count(shown.length)}`,
    // Closing the selection also ends its method and candidate: the next one starts plain.
    onClose: () => { setSelectedKey(''); setOpenHost(null); setHow(null); setCandidate(null) },
    body: <Inspect item={selected} rule={shownRule} floors={floors} flag={flags.get(selected.key)}>
      {passage && <FoundBy how={how} onHow={next => { setHow(next); setCandidate(null); setFocusAt(performance.now()) }}
        passage={passage} live={live} touch={touch} candidate={candidate} hits={hits} directions={directions}
        onCandidate={id => { setCandidate(id); setFocusAt(performance.now()) }}
        onDirection={side => setDirections(previous => ({ ...previous, [side]: !previous[side] }))}
        nameOf={id => elementName(manifest, passage.serviceRef.discipline, id)} />}
    </Inspect>,
  } : null

  // The key under the 3D view follows what the view shows.
  const hostSwatch = ratingColors[60]
  const legend: LegendItem[] = passage && howShown === 'pierce'
    ? [...(directions.service ? [{ key: 'service', label: kindOf(passage.service) + ' edges', color: directionColors.b, shape: 'line' as const }] : []),
      ...(directions.face ? [{ key: 'face', label: kindOf(passage.host) + ' face edges', color: directionColors.a, shape: 'line' as const }] : []),
      ...(directions.service || directions.face ? [{ key: 'hit', label: 'Hit', color: '#ffffff' }] : [])]
    : passage && howShown === 'touch'
      ? [{ key: 'box', label: 'Overlapping box', color: signalColors.candidate, shape: 'outline' },
        { key: 'meet', label: 'Meets', color: usedColor }, { key: 'miss', label: 'Doesn’t meet', color: '#8a9aaa' }]
      : shownRule === 'embedded-in-rated'
        ? [{ key: 'service', label: 'Service inside', color: findingColor }, { key: 'host', label: 'Rated element', color: hostSwatch, shape: 'square' }]
        : shownRule === 'through-rated-no-opening'
          ? [{ key: 'passage', label: 'Passage', color: findingColor },
            { key: 'host', label: planStep === 'step-1' ? 'Rated element face' : 'Rated element', color: hostSwatch, shape: 'square' },
            { key: 'opening', label: 'Opening', color: usedColor, shape: 'outline' }]
          : []

  return {
    scene, intro, hud, answer, results, resultsNote: staleNote, explanation, step, floorCounts, legend, inspector, notes, scope: previousScope || undefined,
    links: [{ key: 'steps', icon: 'steps', label: 'Query steps', value: plan.length ? `${plan.length} steps` : undefined,
      disabled: !plan.length || !services.length, onOpen: () => openDrawer('explain', 'steps') }],
    floorsNote: !services.length ? 'Choose a service to see counts' : undefined,
    sceneNote: stepNote,
    source: <SourceSwitch choice={live} liveTitle="Runs every join on the GPU now, timed (median of the warm passes)." />,
    resultsTitle: shownRule === 'openings-use' ? 'Openings' : shownRule === 'embedded-in-rated' ? 'Services inside' : 'Passages',
    onPick: key => {
      if (key.startsWith('hit ')) return
      if (key.startsWith(touchKey(0).slice(0, -1))) {
        // A TOUCH candidate around the host: its boxes instead of the passage's.
        const id = Number(key.slice('touch:'.length))
        setCandidate(id === passage?.serviceRef.id ? null : id)
        setFocusAt(performance.now())
        return
      }
      // Only what is shown can be picked (audit 01).
      select(shown.find(item => item.key === key))
    },
    onBackground: () => {
      // Escape and a click on the background: the candidate, then the method, then the selection, then a lit step.
      if (candidate !== null) setCandidate(null)
      else if (how) setHow(null)
      else if (selectedKey || openHost) { setSelectedKey(''); setOpenHost(null) }
      else setPlanStep(null)
    },
  }
}

/** Before an answer action whose button goes (or turns into a disabled one) while the answer loads: focus waits on the
 *  answer, which stays. */
function focusAnswer() {
  document.querySelector<HTMLElement>('.demo-answer-slot')?.focus({ preventScroll: true })
}

function elementName(manifest: DemoData['manifest'], discipline: string, id: number) {
  const element = manifest.elements[discipline as Discipline]?.[id]
  return element ? kindOf(element) + ' ' + element.name : discipline + ' #' + id
}

/** The selected finding in the dock: what it is, where, its recorded rating and the elements' full names. Previous and
 *  Next are the dock's (the same order as the list). */
function Inspect({ item, rule, floors, flag, children }: { item: Item; rule: CardId; floors: Floor[]; flag?: string; children?: ReactNode }) {
  const host = item.host
  const rating = isR1(item) ? item.row.rating : item.row.hostRating
  const floorText = item.floor === null ? 'Outside the storeys' : floorLabel(floors[item.floor])
  const title = isR1(item)
    ? `${kindOf(item.service)} ${rule === 'embedded-in-rated' ? 'inside' : 'through'} ${host ? kindOf(host).toLowerCase() : 'element'}`
    : item.row.used ? 'Opening, used by ' + item.row.services.length + (item.row.services.length === 1 ? ' service' : ' services') : 'Unused opening'
  return <div className="fire-inspect">
    <p className="fire-inspect-title"><i style={{ background: isR1(item) ? findingSelected : item.row.used ? usedColor : findingColor }} />{title}</p>
    <dl className="demo-facts-list">
      <div><dt>Floor</dt><dd title={item.row.floor != null ? 'the host’s IFC storey' : 'computed in the browser: from the centre of the overlap'}>{floorText}</dd></div>
      <div><dt>Recorded rating</dt><dd><i style={{ background: ratingColor(rating) }} />{rating} min</dd></div>
      {isR1(item) && <div><dt>Service</dt><dd>{labels[item.row.service.discipline]}</dd></div>}
      {!isR1(item) && <div><dt>Opening box</dt><dd>{item.size.map(value => value.toFixed(2)).join(' × ')} m</dd></div>}
      {flag && <div className="fire-inspect-flag"><dt>Check</dt><dd>{flag === 'Not in the check' ? (rule === 'embedded-in-rated'
        ? 'Not confirmed by the containment check' : 'Not in the CPU check') : flag}</dd></div>}
    </dl>
    <details className="fire-inspect-names">
      <summary><Icon name="cube" />Element names<Icon name="chevronRight" size={16} /></summary>
      <dl>
        {isR1(item) && <><dt>{kindOf(item.service)}</dt><dd>{item.service.name}<small>{labels[item.row.service.discipline]} · #{item.row.service.id}</small></dd></>}
        <dt>{isR1(item) ? 'Host' : 'In'}</dt><dd>{host ? <>{kindOf(host)} {host.name}<small>{item.row.host ? labels[item.row.host.discipline] + ' · #' + item.row.host.id : ''}</small></> : 'No host'}</dd>
      </dl>
    </details>
    {children}
  </div>
}

/** R1's limits, behind the answer's (i): where its hosts come from, and the plates Pierce has no face object for. */
function PassageNotes({ rows, skinRule }: { rows: PassageRow[] | undefined; skinRule: FireManifest['skinRule'] }) {
  const architecture = rows?.filter(row => row.host.discipline === 'architecture').length ?? 0
  const plates = skinRule.summary['rated plates']
  const faceless = skinRule.summary['plates without a flat outer face on one side']
  return <>
    {rows && <span className="fire-info-line">{count(architecture)} of these pass through elements of the architecture model,
      where 248 of the 251 openings hold a door or window. The other {count(rows.length - architecture)} pass through
      structure, whose model has 1,284 openings.</span>}
    {plates !== undefined && faceless !== undefined && <span className="fire-info-line demo-muted">{count(faceless)} of
      the {count(plates)} rated plates have no flat outer face on one side, so Pierce has no face object there. The CPU
      check covers them: no service passes through one of them without a modelled opening.</span>}
  </>
}

/** R2's skipped open hosts (and ambiguous pairs, if any), behind the answer's (i). */
function EmbeddedNotes({ response }: { response: EmbeddedResponse }) {
  const { hostsNotClosed, byDiscipline } = response.skipped
  const parts = (['structure', 'architecture'] as const).filter(key => byDiscipline[key] > 0)
    .map(key => count(byDiscipline[key]) + ' ' + labels[key].toLowerCase())
  return <>
    {hostsNotClosed > 0 && <span className="fire-info-line">
      {count(hostsNotClosed)} rated {hostsNotClosed === 1 ? 'element is not closed and consistently wound' : 'elements are not closed and consistently wound'},
      so they cannot contain anything; skipped{parts.length ? ' (' + parts.join(', ') + ')' : ''}.
    </span>}
    {response.ambiguous.length > 0 && <span className="fire-info-line">
      {count(response.ambiguous.length)} {response.ambiguous.length === 1 ? 'pair is' : 'pairs are'} neither inside nor outside:
      the service’s sample points disagree. They are not counted above.
    </span>}
  </>
}

/** One line on the answer: how far the independent check agrees; its details behind an (i), the full list in Explain. */
function VerifierShort({ response, rule, manifest, fire, onOpen }: {
  response: AskResponse; rule: CardId; manifest: DemoData['manifest']; fire: DemoData['fire']
  /** Opens Explain → Check. */
  onOpen: () => void
}) {
  const verifier = response.verifier
  if (!verifier) return <span className="fire-check" data-state="none">no check</span>
  const differences = verifier.onlyPierce.length + verifier.onlyVerifier.length
  const of = verifier.kind === 'openings' ? verifier.of : response.rows.length
  const name = verifier.kind === 'embedded' ? 'Containment check' : 'CPU check'
  const file = verifier.source
  // No row of Pierce's, but the check has some: that is the news, not "agrees on 0 of 0".
  if (of === 0 && differences > 0) return <span className="fire-check" data-state="differences">
    <button type="button" className="fire-check-open" onClick={onOpen} title="Open the check in Explain">
      <strong>{count(verifier.onlyVerifier.length)}</strong> {verifier.kind === 'openings' ? 'only in the CPU check'
        : (verifier.onlyVerifier.length === 1 ? (verifier.kind === 'embedded' ? 'pair' : 'passage') : verifier.kind === 'embedded' ? 'pairs' : 'passages') + ' only in the ' + name}</button>
  </span>
  const describe = ([service, serviceId, host, hostId]: Verifier['onlyPierce'][number]) =>
    elementName(manifest, service, serviceId) + (rule === 'embedded-in-rated' ? ' inside ' : ' through ') + elementName(manifest, host, hostId)
  const openingName = (id: number) => {
    const opening = fire.datasets.openings.elements[id]
    return 'Opening in ' + (opening?.host ? elementName(manifest, opening.host.discipline, opening.host.id) : 'no host')
  }
  // Inside the answer's <p>: spans shown as blocks.
  const listed = (lines: string[]) => <>{lines.slice(0, 4).map(line => <span key={line} className="fire-info-line fire-info-cite">{line}</span>)}
    {lines.length > 4 && <span className="fire-info-line fire-info-cite">and {count(lines.length - 4)} more, listed in Explain</span>}</>
  return <span className="fire-check" data-state={differences ? 'differences' : 'match'}>
    <button type="button" className="fire-check-open" onClick={onOpen} title="Open the check in Explain">
      {name.replace(' check', '')} agrees on <strong>{count(verifier.matched)} of {count(of)}</strong></button>
    <InfoTip label="The check" side="below">
      <span className="fire-info-line">{verifier.kind === 'embedded'
        ? 'An independent winding-number check on the CPU decides for each pair whether the service lies inside the host.'
        : 'A CPU check classifies the recorded crossing pairs (found by Pierce, confirmed by TOUCH and Face) by the plates’ faces and the openings’ volumes, without Pierce’s face and opening joins. It confirms each passage; it cannot find one that is not among those pairs.'} It ran when the data was prepared ({file}).</span>
      <span className="fire-info-line">It agrees on {count(verifier.matched)} of {count(of)} {verifier.kind === 'openings' ? 'openings' : 'rows'}
        {differences ? `; ${count(differences)} ${differences === 1 ? 'differs' : 'differ'}:` : '.'}</span>
      {verifier.kind === 'openings' ? <>
        {differences > 0 && listed([...verifier.onlyPierce.map(id => 'Used according to Pierce only: ' + openingName(id)),
          ...verifier.onlyVerifier.map(id => 'Used according to the CPU check only: ' + openingName(id))])}
        {differences > 0 && <span className="fire-info-line demo-muted">{verifier.note}</span>}
      </> : differences > 0 && listed([...verifier.onlyPierce.map(key => 'Only Pierce: ' + describe(key)),
        ...verifier.onlyVerifier.map(key => 'Only the check: ' + describe(key))])}
      {verifier.kind === 'embedded' && verifier.openHosts.length > 0 && <span className="fire-info-line demo-muted">
        The check found {count(verifier.openHosts.length)} open {verifier.openHosts.length === 1 ? 'element' : 'elements'}; Pierce
        skips the same. Listed in Explain.</span>}
    </InfoTip>
  </span>
}

/** The full verifier, in Explain. */
function VerifierLine({ verifier, rows, manifest, fire, onOpening, onHost, onPassage, disabled = false }: {
  verifier: Verifier | OpeningVerifier | EmbeddedVerifier | null | undefined; rows: number; manifest: DemoData['manifest']
  fire: DemoData['fire']; onOpening: (id: number) => void; onHost: (discipline: Discipline, id: number) => void
  /** How a row Pierce found can be opened: inspected where it is shown, or shown by widening the ratings first. */
  onPassage: (key: string) => { label: string; open: () => void } | null
  /** The answer is the previous one: its evidence stays readable, its actions don't act. */
  disabled?: boolean
}) {
  if (!verifier) return <p className="demo-verifier" data-state="none">No check is available for this card.</p>
  if (verifier.kind === 'openings') return <OpeningVerifierLine verifier={verifier} manifest={manifest} fire={fire} onOpening={onOpening} disabled={disabled} />
  const embedded = verifier.kind === 'embedded'
  const check = embedded ? 'the independent winding-number check' : 'the CPU check'
  const differences = verifier.onlyPierce.length + verifier.onlyVerifier.length
  const unit = embedded ? (rows === 1 ? 'pair' : 'pairs') : rows === 1 ? 'passage' : 'passages'
  const side = (discipline: string, id: number) => {
    const element = manifest.elements[discipline as Discipline]?.[id]
    return <span className="demo-verifier-side"><strong>{labels[discipline as Discipline] ?? discipline} #{id}</strong>
      {element ? ' · ' + kindOf(element) + ' ' + element.name : ''}</span>
  }
  const entry = (key: Verifier['onlyPierce'][number], who: 'pierce' | 'check') => {
    const [service, serviceId, host, hostId] = key
    const action = who === 'pierce' ? onPassage(service + ':' + serviceId + '|' + host + ':' + hostId) : null
    return <li key={who + key.join(':')}>
      <span className="demo-verifier-who">{who === 'pierce' ? 'Only Pierce' : 'Only the check'}</span>
      {side(service, serviceId)}<span className="demo-muted">{embedded ? 'inside' : 'through'}</span>{side(host, hostId)}
      {action && <button type="button" className="pe-btn" data-size="compact" onClick={action.open} disabled={disabled}>{action.label}</button>}
    </li>
  }
  // Nothing on either side: no agreement to report, and no green "0 of 0".
  if (rows === 0 && differences === 0) return <div className="demo-verifier" data-state="none"><p>No rows to compare.</p></div>
  return <div className="demo-verifier" data-state={differences ? 'differences' : 'match'}>
    <p className="demo-verifier-scope">All ratings · {count(rows)} {unit} checked</p>
    <p>{rows === 0
      ? <>{count(verifier.onlyVerifier.length)} {verifier.onlyVerifier.length === 1 ? (embedded ? 'pair' : 'passage') : unit} only in {check}.</>
      : differences
        ? <>{check[0].toUpperCase() + check.slice(1)} agrees on <strong>{count(verifier.matched)} of {count(rows)}</strong>; {count(differences)} {differences === 1 ? 'difference' : 'differences'}.</>
        : <>Matches {check}: <strong>{count(verifier.matched)} of {count(rows)}</strong></>}</p>
    {differences > 0 && <details open={differences <= 4}><summary>{differences === 1 ? 'The difference' : `The ${count(differences)} differences`}</summary>
      <ul className="demo-verifier-list">
        {verifier.onlyPierce.map(key => entry(key, 'pierce'))}
        {verifier.onlyVerifier.map(key => entry(key, 'check'))}
      </ul>
      {!embedded && <p className="demo-muted">The CPU check classifies the crossing pairs that were recorded (found by
        Pierce, confirmed by TOUCH and Face); it confirms passages but cannot find one that isn’t among them.</p>}
    </details>}
    {embedded && verifier.openHosts.length > 0 && <details>
      <summary>The {count(verifier.openHosts.length)} open {verifier.openHosts.length === 1 ? 'element' : 'elements'} the check found</summary>
      <ul className="demo-open-hosts">{verifier.openHosts.map(host => <li key={host.discipline + host.id}>
        <button type="button" className="demo-link" onClick={() => onHost(host.discipline, host.id)} disabled={disabled}>
          {elementName(manifest, host.discipline, host.id)}</button>
        <small>{labels[host.discipline]} · {host.reasons.join(', ')}</small>
      </li>)}</ul>
    </details>}
  </div>
}

function OpeningVerifierLine({ verifier, manifest, fire, onOpening, disabled }: {
  verifier: OpeningVerifier; manifest: DemoData['manifest']; fire: DemoData['fire']; onOpening: (id: number) => void; disabled: boolean
}) {
  const differences = verifier.onlyPierce.length + verifier.onlyVerifier.length
  const describe = (id: number) => {
    const opening = fire.datasets.openings.elements[id]
    const host = opening?.host ? elementName(manifest, opening.host.discipline, opening.host.id) : 'no host'
    return 'Opening in ' + host
  }
  const entry = (id: number, side: string) => <li key={side + id}>
    <button type="button" className="demo-link" onClick={() => onOpening(id)} disabled={disabled}>{side}: {describe(id)}</button>
  </li>
  return <div className="demo-verifier" data-state={differences ? 'differences' : 'match'}>
    <p>{differences
      ? <>The CPU check agrees on <strong>{count(verifier.matched)} of {count(verifier.of)}</strong> openings; {count(differences)} {differences === 1 ? 'difference' : 'differences'}.</>
      : <>Matches the CPU check: <strong>{count(verifier.matched)} of {count(verifier.of)}</strong> openings</>}</p>
    {differences > 0 && <>
      <p className="demo-verifier-note">{verifier.note}</p>
      <details><summary>Show them</summary><ul>
        {verifier.onlyPierce.map(id => entry(id, 'Used according to Pierce only'))}
        {verifier.onlyVerifier.map(id => entry(id, 'Used according to the CPU check only'))}
      </ul></details>
    </>}
  </div>
}

function ResultList({ items: all, selected, floors, floor, pageLimit, rule, flags, selectedKey, r3Filter, onR3Filter, onSelect, status, note, pairs }: {
  /** In list order (listOrder): grouped by floor, then host. */
  items: Item[]; selected: Item | undefined; floors: Floor[]; floor: number | null; rule: CardId | undefined
  /** Rows shown: pages of listLimit, kept by the tab (usePageLimit). */
  pageLimit: PageLimit
  /** Rows the independent check disagrees on: item key → the words shown on the row. */
  flags: Map<string, string>; selectedKey: string
  r3Filter: R3Filter; onR3Filter: (filter: R3Filter) => void; onSelect: (item: Item) => void
  /** The rows are the previous answer's (a new one is coming, or its request failed): readable, not selectable. The
   *  dock says so above the list (resultsNote). */
  status: 'pending' | 'failed' | null
  /** A lit plan step that narrows the list, with its way back. */
  note?: ReactNode
  /** R2: rows are (service, host) pairs; the headline counts services. */
  pairs?: { services: number }
}) {
  // Pages of listLimit rows, plus the selected row once wherever it falls.
  const { limit, setLimit, kept } = pageLimit
  // The selected row, or the one last inspected, stays shown once beyond the pages (in list order, after them).
  const page = useMemo(() => {
    const head = all.slice(0, limit)
    const extra = selected ?? (kept ? all.find(item => item.key === kept) : undefined)
    return extra && all.indexOf(extra) >= limit ? [...head, extra] : head
  }, [all, limit, selected, kept])
  // Consecutive rows of one floor and host form a group.
  const groups = useMemo(() => {
    const runs: { floor: number | null; host: string; rows: Item[] }[] = []
    for (const item of page) {
      const last = runs[runs.length - 1]
      const host = hostKeyOf(item)
      if (last && last.floor === item.floor && last.host === host) last.rows.push(item)
      else runs.push({ floor: item.floor, host, rows: [item] })
    }
    return runs
  }, [page])
  const list = useRef<HTMLDivElement>(null)
  useRovingList(list)
  useEffect(() => {
    list.current?.querySelector('li button[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [selectedKey])
  // After Show more, focus moves to the first new row.
  const focusNext = useRef('')
  useEffect(() => {
    if (!focusNext.current) return
    list.current?.querySelector<HTMLElement>(`li > button[data-key="${CSS.escape(focusNext.current)}"]`)?.focus()
    focusNext.current = ''
  }, [limit])
  if (!rule) return <p className="demo-muted">No result yet.</p>
  const noun = rule === 'openings-use' ? 'openings' : pairs ? 'pairs' : 'passages'
  // The next page adds the rows not already shown (a selected row from further down is shown once already).
  const shownKeys = new Set(page.map(item => item.key))
  const added = all.slice(limit, limit + listLimit).filter(item => !shownKeys.has(item.key))
  const more = added.length
  const floorName = (id: number | null) => id === null ? 'Outside the storeys' : floorLabel(floors[id])
  return <div className="demo-results" ref={list} data-roving inert={status !== null || undefined} data-stale={status ?? undefined}>
    {note}
    {rule === 'openings-use' && <div className="demo-segmented" role="group" aria-label="Openings shown">
      {(['unused', 'used', 'all'] as R3Filter[]).map(filter => <button key={filter} type="button" aria-pressed={r3Filter === filter}
        onClick={() => onR3Filter(filter)}>{filter === 'unused' ? 'Unused' : filter === 'used' ? 'Used' : 'All'}</button>)}
    </div>}
    <p className="demo-results-summary">
      <span>{pairs && pairs.services !== all.length
        ? <><strong>{count(pairs.services)}</strong> {pairs.services === 1 ? 'service' : 'services'} inside · <strong>{count(all.length)}</strong> {all.length === 1 ? 'pair' : 'pairs'}</>
        : <><strong>{count(all.length)}</strong> {pairs ? all.length === 1 ? 'service inside' : 'services inside' : all.length === 1 ? noun.replace(/s$/, '') : noun}</>}</span>
      <span>{floor !== null ? floorLabel(floors[floor]) : 'All floors'}</span>
    </p>
    {all.length === 0 && <p className="demo-muted">Nothing on this floor with these filters.</p>}
    {groups.map((run, index) => {
      const first = run.rows[0]
      const host = first.host
      const rating = isR1(first) ? first.row.rating : first.row.hostRating
      return <section key={index + ':' + run.host} className="demo-group" aria-label={floorName(run.floor) + ', ' + (host ? kindOf(host) + ' ' + host.name : 'no host')}>
        <h3 className="demo-group-head">
          <span className="demo-group-line">
            <span>{floorName(run.floor)}</span><span aria-hidden="true">/</span><span>{host ? kindOf(host) : 'No host'}</span>
            <span className="demo-group-rating" title={ratingTooltip(([120, 60, 30, 20] as Rating[]).find(value => rating >= value) ?? 20)}>
              <i style={{ background: ratingColor(rating) }} />{rating} min</span>
          </span>
          {host && <span className="demo-group-name">{host.name}</span>}
        </h3>
        <ul className="demo-rows">{run.rows.map(item => {
          const flag = flags.get(item.key)
          return <li key={item.key}>
            <button type="button" className="demo-row" data-key={item.key} aria-pressed={item.key === selectedKey} onClick={() => onSelect(item)}>
              {isR1(item) ? <>
                <span className="demo-row-title"><i style={{ background: findingColor }} />{kindOf(item.service)}</span>
                {flag && <span className="demo-row-status" data-tone="warn">{flag}</span>}
                <span className="demo-row-detail">{labels[item.row.service.discipline]} · {item.service.name}</span>
              </> : <>
                <span className="demo-row-title"><i style={{ background: item.row.used ? usedColor : findingColor }} />
                  {item.row.used ? 'Used opening' : 'Unused opening'}</span>
                <span className="demo-row-status" data-tone={flag ? 'warn' : undefined}>{flag ?? (item.row.used
                  ? count(item.row.services.length) + (item.row.services.length === 1 ? ' service' : ' services') : 'No service')}</span>
                <span className="demo-row-detail" title="computed in the browser: the opening's bounding box">
                  Box {item.size.map(value => value.toFixed(2)).join(' × ')} m</span>
              </>}
            </button>
          </li>
        })}</ul>
      </section>
    })}
    {all.length > listLimit && <div className="demo-results-more">
      <p aria-live="polite">Showing {count(page.length)} of {count(all.length)} {noun}</p>
      {more > 0 && <button type="button" className="pe-btn" onClick={() => { focusNext.current = added[0]?.key ?? ''; setLimit(value => value + listLimit) }}>
        Show {count(more)} more</button>}
    </div>}
    {all.some(item => item.row.floor == null) && <p className="demo-results-note">
      <SourceTag source={{ kind: 'browser', what: 'floor headings from the centre of the bounding-box overlap' }} /></p>}
  </div>
}
