// The Fire check tab (/demo/ask): three rule cards run as Pierce queries. The 3D view carries the answer; the panel
// holds the question, its parameters and the plan; everything else (why, citations, footnotes, verifier details,
// the query) sits behind an (i) or in Explain.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { Discipline, Element, Floor, Point } from '../ifcModel'
import { floorIndex, floorLabel, kindOf, labels, layerColors, overlapCenter } from '../ifcModel'
import { describeError } from './client'
import type { CardId } from './copy'
import { kickoffWorkflow, penetrationRule, ruleCopy, ruleQuestion, ratingTooltip, sources } from './copy'
import type { Highlight, Marker, Outline, Surface } from './DemoScene'
import type { Explanation } from './Explain'
import { pierceMs } from './Explain'
import { Answer, InfoTip, Placeholder, PlanStrip, SourceDot } from './kit'
import type { How, Passage } from './FoundBy'
import { FoundBy, boxesScene, overlapBox, raysScene, touchKey, usePassageHits, useTouch } from './FoundBy'
import type { PlanItem } from './kit'
import { runningExample } from './example'
import { Pictogram } from './Pictogram'
import { findingColor, findingSelected, ratingColor, ratingColors, usedColor } from './palette'
import type { Provenance } from './SourceTag'
import { SourceTag, dateOf, provenanceText } from './SourceTag'
import type { DemoData, DrawerKind, FloorCounts, TabOutput } from './tab'
import { contextLayers, emptyScene } from './tab'
import type { SourceChoice } from './LiveControls'
import { SourceToggle } from './LiveControls'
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
  'through-rated-no-opening': 'Which pipes, ducts and conduits pass through a fire-rated wall, slab or other flat element with no modelled opening?',
  'embedded-in-rated': 'Which pipes, ducts, conduits and their fittings lie inside a fire-rated element?',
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
      { value: count(step.dropped ?? 0), label: <>of these also cross an opening in it → <strong>{value}</strong> left</> },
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
const ms = (value: number) => value < 10 ? value.toFixed(2) + ' ms' : value.toFixed(1) + ' ms'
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

function useRuleRun(data: DemoData, request: AskRequest, active: boolean) {
  const [result, setResult] = useState<Result | null>(null)
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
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
        setError('')
        setPending(false)
      }).catch(failure => {
        if (stopped) return
        setError(describeError(failure))
        setPending(false)
      })
    }, debounceMs)
    return () => { stopped = true; window.clearTimeout(timer) }
    // The request is captured by its JSON key.
  }, [key, active, data.queue])
  return { result, error, pending: pending && !error }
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
  _setFloor: (floor: number | null) => void, openDrawer: (kind: DrawerKind) => void): TabOutput {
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
  const { result, error, pending } = useRuleRun(data, request, active && services.length > 0 && live.ready)
  // Another card's answer never stands under this card's question, not even dimmed while the new one runs.
  const current = result && result.request.rule === request.rule ? result : null
  const response = current?.response
  const shownRule = current?.request.rule
  const stepIndex = planStep ? Number(planStep.slice(5)) : -1
  const pickedStep = response?.steps[stepIndex]

  const element = useCallback((discipline: Discipline, id: number) => manifest.elements[discipline]?.[id], [manifest])
  const items = useMemo((): Item[] => {
    if (!response) return []
    if (shownRule !== 'openings-use') {
      return (response.rows as PassageRow[]).flatMap(row => {
        const service = element(row.service.discipline, row.service.id)
        const host = element(row.host.discipline, row.host.id)
        if (!service || !host) return []
        const center = overlapCenter(service, host)
        return [{
          key: refKey(row.service) + '|' + refKey(row.host),
          row, service, host, center, floor: row.floor ?? floorIndex(floors, center[2]), box: grow(overlapBox(service, host), 0.6),
        }]
      }).sort(byPosition)
    }
    return (response.rows as OpeningRow[]).flatMap(row => {
      const opening = fire.datasets.openings.elements[row.opening]
      if (!opening) return []
      const [low, high] = opening.bounds
      const center = [0, 1, 2].map(axis => (low[axis] + high[axis]) / 2) as Point
      return [{
        key: 'opening:' + row.opening, row, opening, host: row.host ? element(row.host.discipline, row.host.id) ?? null : null,
        center, floor: row.floor ?? floorIndex(floors, center[2]), size: [0, 1, 2].map(axis => high[axis] - low[axis]) as Point,
      }]
    }).sort(byPosition)
  }, [response, shownRule, element, fire, floors])

  // R2's plan steps are one containment join per host discipline: picking one keeps that discipline's rows.
  const stepHost = shownRule === 'embedded-in-rated' ? pickedStep?.host : undefined
  const unrated = useMemo(() => items.filter(item => isR1(item)
    ? !stepHost || item.row.host.discipline === stepHost
    : r3Filter === 'all' || (r3Filter === 'used') === item.row.used), [items, r3Filter, stepHost])
  const shown = useMemo(() => ratingsShown === null ? unrated
    : unrated.filter(item => ratingKept(isR1(item) ? item.row.rating : item.row.hostRating)), [unrated, ratingsShown, ratingKept])
  /** Findings per rating, for the key. */
  const perRating = useMemo(() => {
    const counts = new Map<Rating, number>()
    for (const item of unrated) {
      const bucket = ratingBucket(isR1(item) ? item.row.rating : item.row.hostRating)
      counts.set(bucket, (counts.get(bucket) ?? 0) + 1)
    }
    return counts
  }, [unrated])
  const selected = shown.find(item => item.key === selectedKey) ?? items.find(item => item.key === selectedKey)

  // A new result drops a selection it no longer contains.
  useEffect(() => {
    if (selectedKey && !items.some(item => item.key === selectedKey)) setSelectedKey('')
  }, [items, selectedKey])
  // A plan step belongs to one card.
  useEffect(() => { setPlanStep(null) }, [shownRule])

  const select = useCallback((item: Item | undefined) => {
    setSelectedKey(item?.key ?? '')
    setOpenHost(null)
    setCandidate(null)
    if (item) setFocusAt(performance.now())
  }, [])
  const step = useCallback((delta: number) => {
    if (!shown.length) return
    const index = shown.findIndex(item => item.key === selectedKey)
    select(shown[index < 0 ? delta > 0 ? 0 : shown.length - 1 : (index + delta + shown.length) % shown.length])
  }, [shown, selectedKey, select])
  const pickStep = useCallback((key: string | null) => {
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
    setSelectedKey('')
    setOpenHost({ discipline, id })
    setFocusAt(performance.now())
  }, [])

  const scene = useMemo((): TabOutput['scene'] => {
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
  }, [shownRule, shown, selected, selectedKey, focusAt, fire, fireIndex, openHostElement, planStep, passage, howShown, touch,
    candidate, hits.response, directions, element])

  const verifierNode = response && shownRule ? <VerifierLine verifier={response.verifier} rows={response.rows.length}
    manifest={manifest} fire={fire} onHost={showOpenHost} onOpening={id => {
      setR3Filter('all')
      select(items.find(item => item.key === 'opening:' + id))
    }} /> : null
  const disputed = useMemo(() => new Set(response?.verifier?.kind === 'openings'
    ? [...response.verifier.onlyPierce, ...response.verifier.onlyVerifier] : []), [response])
  const explanation: Explanation | null = response && shownRule ? {
    title: ruleCopy[shownRule].title, source: response.source, provenance, steps: response.steps,
    backendMs: response.backendMs, query: response.query, verifier: verifierNode,
    // A replayed live answer's filter time is the recording's, like its join times.
    backendProvenance: response.source === 'replay' && response.recordedLive ? provenance : { kind: 'backend' },
    livePairsEqualRecorded: response.source === 'live' ? response.livePairsEqualRecorded ?? undefined : undefined,
    warmup: response.warmup, planShown: true,
  } : null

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
      by: request.rule === 'openings-use' ? 'its host’s IFC storey' : 'the host’s IFC storey',
    }
  }, [whole, wholeKey, request.rule, ratingKept, floors])
  const stale = pending || (current !== null && JSON.stringify(current.request) !== JSON.stringify(request))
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
    return {
      key: 'step-' + index, kind: item.kind, ...words, pickable,
      title: item.label + ': ' + count(item.pairs) + (item.kind === 'pierce' ? ' pairs' : ' left') +
        (pickable ? '' : '. Its pairs are not in the answer, so there is nothing to show in the view.'),
    }
  }) : []
  // Pierce ran once, for every rating from 20 min; the rating key filters its answer here. That filter is the plan's
  // last line, so the plan ends at the answer's number.
  const plan: PlanItem[] = steps.length && ratingsShown !== null ? [...steps, {
    key: 'rating', kind: 'browser', pickable: false, value: count(answerCount),
    mark: <>{ratingsShown.map(rating => <i key={rating} className="demo-plan-dot" style={{ background: ratingColors[rating] }} />)}</>,
    label: shownRule === 'embedded-in-rated' ? `services in elements rated ${ratingList(ratingsShown)} min` : `of these rated ${ratingList(ratingsShown)} min`,
    title: `The rating key keeps the elements rated ${ratingList(ratingsShown)} min. Pierce does not run again: its joins covered every rating from 20 min.`,
  }] : steps

  const hud = <section className="demo-panel fire-panel" aria-label="Fire check">
    <p className="fire-why"><strong>Fire-rated</strong> elements carry a recorded rating of 20 to 120 minutes. Where a pipe,
      duct or conduit passes through one, the models can record an <strong>opening</strong>.{' '}
      <InfoTip label="Fire ratings and openings">
        <span className="fire-info-line">{penetrationRule} ({sources.bb116.label}).</span>
        <span className="fire-info-line">{kickoffWorkflow} ({sources.kickoff.label})</span>
        <span className="fire-info-line">Openings in the models: 1,284 in the structural model, 251 in the architecture model
          (248 of them hold a door or window), none in the installation models.</span>
        <span className="fire-info-line">The ratings are the values recorded in the model. Bouwbesluit sets its requirements
          between spaces; the model doesn’t say which one an element serves.</span>
      </InfoTip></p>
    <div className="demo-segmented fire-rules" role="group" aria-label="Rule card">
      {cards.map(id => <button key={id} type="button" title={ruleCopy[id].title}
        aria-pressed={rule === id} onClick={() => {
          setRule(id)
          setSelectedKey('')
          setOpenHost(null)
          setPlanStep(null)
          setHow(null)
          // R1 and R2 offer different host groups; a choice from the other card would not fit.
          if (id !== rule) setGroups(null)
        }}><Pictogram rule={id} size={36} /><span>{shortTitle[id]}</span><small>{shortReason[id]}</small></button>)}
    </div>
    <p className="fire-question">{shortQuestion[rule]}</p>
    <div className="fire-params">
      <div className="fire-row fire-key" role="group" aria-label="Fire rating: pick the ratings to show">
        <span className="fire-row-label" title="Recorded fire rating, in minutes: the value in the model. Pick the ratings to show.">Fire rating</span>
        <button type="button" className="demo-chip fire-chip" aria-pressed={!ratingsShown} title="Every rating from 20 min"
          onClick={() => setRatingsShown(null)}>All</button>
        {ratings.map(rating => <button key={rating} type="button" className="demo-chip fire-chip" aria-pressed={Boolean(ratingsShown?.includes(rating))}
          title={ratingTooltip(rating)} onClick={() => setRatingsShown(previous => toggleChoice(ratings, previous, rating))}>
          <i style={{ background: ratingColors[rating] }} />{rating} min{response && <small>{count(perRating.get(rating) ?? 0)}</small>}</button>)}
      </div>
      <div className="fire-row" role="group" aria-label="Service disciplines">
        {serviceDisciplines.map(service => <button key={service} type="button" className="demo-chip fire-chip"
          aria-pressed={services.includes(service)} onClick={() => toggleService(service)}
          title={service === 'ventilation' ? 'Everything in the ventilation model: ducts, and also 3,045 pipe segments' : undefined}>
          <i style={{ background: layerColors[service] }} />{labels[service]}</button>)}
      </div>
      {groupOptions[rule] && <div className="fire-row" role="group" aria-label="Element group">
        <button type="button" className="demo-chip fire-chip" aria-pressed={!groups} title={allGroupsTitle[rule]}
          onClick={() => setGroups(null)}>All</button>
        {groupOptions[rule].map(option => <button key={option.id} type="button" className="demo-chip fire-chip"
          aria-pressed={Boolean(groups?.includes(option.id))} onClick={() => toggleGroup(option.id)}>{option.label}</button>)}
      </div>}
      <SourceToggle choice={live} compact liveTitle="Runs every join on the GPU now, timed (median of the warm passes)." />
    </div>
    {plan.length > 0 && <div className="fire-plan" data-stale={stale || undefined}>
      <PlanStrip items={plan} active={planStep} onPick={pickStep} label="Plan: pick a step to light up what it produced" />
      <SourceDot source={provenance} />
    </div>}
  </section>

  const shownRequest = current?.request
  const fullQuestion = shownRequest ? ruleQuestion(shownRequest.rule, shownRequest.minRating ?? 60, shownRequest.services ?? serviceDisciplines,
    groupOptions[shownRequest.rule] ? shownRequest.groups ?? null : null,
    shownRequest.floors?.length ? floorLabel(floors[shownRequest.floors[0]]) : null) : ''
  const copy = shownRule ? ruleCopy[shownRule] : null
  // The (i) sits inside the answer's <p>, so its content is spans shown as blocks.
  const answerInfo = copy && <>
    <span className="fire-info-line fire-info-question">{fullQuestion}</span>
    <span className="fire-info-line">{copy.why}</span>
    {copy.citations.map(citation => <span key={citation.label} className="fire-info-line fire-info-cite">
      {citation.href ? <a href={citation.href} target="_blank" rel="noreferrer">{citation.label}</a> : citation.label}
    </span>)}
    {copy.footnote && <span className="fire-info-line demo-muted">{copy.footnote}</span>}
    {isEmbedded(response) && <EmbeddedNotes response={response} />}
    {shownRule === 'through-rated-no-opening' && <PassageNotes rows={response?.rows as PassageRow[] | undefined} skinRule={fire.skinRule} />}
    <span className="fire-info-line demo-muted">Source: {provenanceText(provenance)}. Floors, when chosen on the floor rail, filter the
      {shownRule === 'openings-use' ? ' openings' : ' rated elements'} by the floor they belong to.</span>
  </>
  // Live, or replayed from a recorded live answer (it carries the query times); else a placeholder.
  const timing = response && total !== null
    ? <span className="fire-timing">Pierce <strong>{ms(total)}</strong> · {joinCount(response.steps)} <SourceDot source={provenance} /></span>
    : <Placeholder what="recorded timing of these joins"><small aria-label="timing">⏱</small></Placeholder>
  const exampleItem = shownRule === 'through-rated-no-opening' ? items.find(item => item.key === exampleKey) : undefined

  const answer = !services.length ? <p className="demo-answer fire-message">Pick at least one service.</p>
    : error ? <p className="demo-answer fire-message demo-error" role="alert">{error}</p>
      : !response || !shownRule ? <Answer value="…" words="asking Pierce" pending />
        : <div className="fire-answer">
          <Answer pending={stale} source={provenance} info={answerInfo}
            value={count(answerCount)}
            words={<>{shownRule === 'through-rated-no-opening' ? 'passages'
              : shownRule === 'embedded-in-rated' ? <>{embeddedServices === 1 ? 'service inside' : 'services inside'}
                {embeddedServices !== rows.length && <> ({count(rows.length)} pairs)</>}</>
                : <>unused openings · {count(r3Counts!.used)} used</>}{ratingsShown !== null && <> · {ratingList(ratingsShown)} min only</>}</>}
            sub={<>{timing}<span className="fire-sep" aria-hidden="true">·</span><VerifierShort response={response} rule={shownRule} manifest={manifest} fire={fire} />{ratingsShown !== null && <small className="demo-muted">&nbsp;(all ratings)</small>}</>}>
            <button type="button" className="demo-button demo-small" onClick={() => openDrawer('results')}>List</button>
            <button type="button" className="demo-ghost demo-small" onClick={() => openDrawer('explain')}>Explain</button>
            {exampleItem && <button type="button" className="demo-ghost demo-small" aria-pressed={selectedKey === exampleKey}
              title="The running example: a ventilation duct through the roof slab" onClick={() => select(exampleItem)}>Example</button>}
          </Answer>
          {selected && <Inspect item={selected} index={shown.indexOf(selected)} total={shown.length} floors={floors}
            onStep={step} onClose={() => setSelectedKey('')}>
            {passage && <FoundBy how={how} onHow={next => { setHow(next); setCandidate(null); setFocusAt(performance.now()) }}
              passage={passage} live={live} touch={touch} candidate={candidate} hits={hits} directions={directions}
              onCandidate={id => { setCandidate(id); setFocusAt(performance.now()) }}
              onDirection={side => setDirections(previous => ({ ...previous, [side]: !previous[side] }))} />}
          </Inspect>}
        </div>

  const results = <ResultList items={shown} selected={selected} floors={floors} floor={current?.request.floors?.[0] ?? null}
    rule={shownRule} disputed={disputed} selectedKey={selectedKey} r3Filter={r3Filter} onR3Filter={setR3Filter} onSelect={select} />

  return {
    scene, hud, answer, results, explanation, step, floorCounts,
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
      select(shown.find(item => item.key === key) ?? items.find(item => item.key === key))
    },
    onBackground: () => { setSelectedKey(''); setOpenHost(null) },
  }
}

function elementName(manifest: DemoData['manifest'], discipline: string, id: number) {
  const element = manifest.elements[discipline as Discipline]?.[id]
  return element ? kindOf(element) + ' ' + element.name : discipline + ' #' + id
}

/** The selected finding: what it is, and ← / → through the shown findings. */
function Inspect({ item, index, total, floors, onStep, onClose, children }: {
  item: Item; index: number; total: number; floors: Floor[]
  onStep: (delta: number) => void; onClose: () => void; children?: ReactNode
}) {
  const host = item.host
  const rating = isR1(item) ? item.row.rating : item.row.hostRating
  const floorText = item.floor === null ? 'outside the storeys' : floorLabel(floors[item.floor])
  return <section className="demo-panel fire-inspect" aria-label="Selected finding">
    <div className="fire-inspect-nav">
      <button type="button" className="demo-ghost demo-small" onClick={() => onStep(-1)} aria-label="Previous (←)" title="Previous (←)">←</button>
      <span className="fire-inspect-count">{index < 0 ? '–' : count(index + 1)} / {count(total)}</span>
      <button type="button" className="demo-ghost demo-small" onClick={() => onStep(1)} aria-label="Next (→)" title="Next (→)">→</button>
      <button type="button" className="demo-ghost demo-small fire-inspect-close" onClick={onClose} aria-label="Close">×</button>
    </div>
    <p className="fire-inspect-title">
      <i style={{ background: isR1(item) ? findingSelected : item.row.used ? usedColor : findingColor }} />
      {isR1(item) ? <>{kindOf(item.service)} <small>{labels[item.row.service.discipline]} · {item.service.name}</small></>
        : <>{item.row.used ? 'Opening, used by ' + item.row.services.length + (item.row.services.length === 1 ? ' service' : ' services') : 'Unused opening'}
          {' '}<small>box {item.size.map(value => value.toFixed(2)).join(' × ')} m</small></>}
    </p>
    <dl className="fire-inspect-facts">
      <dt>{isR1(item) ? 'Host' : 'In'}</dt><dd>{host ? kindOf(host) + ' ' + host.name : 'no host'}</dd>
      <dt>Recorded fire rating</dt><dd><i style={{ background: ratingColor(rating) }} /> {rating} min</dd>
      <dt>Floor</dt><dd title={item.row.floor != null ? 'the host’s IFC storey' : 'computed in the browser: from the centre of the overlap'}>{floorText}</dd>
    </dl>
    {children}
  </section>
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
function VerifierShort({ response, rule, manifest, fire }: {
  response: AskResponse; rule: CardId; manifest: DemoData['manifest']; fire: DemoData['fire']
}) {
  const verifier = response.verifier
  if (!verifier) return <span className="fire-check" data-state="none">no check</span>
  const differences = verifier.onlyPierce.length + verifier.onlyVerifier.length
  const of = verifier.kind === 'openings' ? verifier.of : response.rows.length
  const name = verifier.kind === 'embedded' ? 'Containment check' : 'CPU check'
  const file = verifier.source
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
    {name} agrees: <strong>{count(verifier.matched)} of {count(of)}</strong>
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
function VerifierLine({ verifier, rows, manifest, fire, onOpening, onHost }: {
  verifier: Verifier | OpeningVerifier | EmbeddedVerifier | null | undefined; rows: number; manifest: DemoData['manifest']
  fire: DemoData['fire']; onOpening: (id: number) => void; onHost: (discipline: Discipline, id: number) => void
}) {
  if (!verifier) return <p className="demo-verifier" data-state="none">No check is available for this card.</p>
  if (verifier.kind === 'openings') return <OpeningVerifierLine verifier={verifier} manifest={manifest} fire={fire} onOpening={onOpening} />
  const embedded = verifier.kind === 'embedded'
  const check = embedded ? 'the independent winding-number check' : 'the CPU check'
  const differences = verifier.onlyPierce.length + verifier.onlyVerifier.length
  const describe = ([service, serviceId, host, hostId]: Verifier['onlyPierce'][number]) =>
    elementName(manifest, service, serviceId) + (embedded ? ' inside ' : ' through ') + elementName(manifest, host, hostId)
  return <div className="demo-verifier" data-state={differences ? 'differences' : 'match'}>
    <p>{differences
      ? <>{check[0].toUpperCase() + check.slice(1)} agrees on <strong>{count(verifier.matched)} of {count(rows)}</strong> rows; {count(differences)} {differences === 1 ? 'difference' : 'differences'}.</>
      : <>Matches {check}: <strong>{count(verifier.matched)} of {count(rows)}</strong></>}</p>
    {differences > 0 && <details><summary>Show {differences === 1 ? 'it' : 'them'}</summary><ul>
      {verifier.onlyPierce.map(key => <li key={'p' + key.join(':')}>Only Pierce: {describe(key)}</li>)}
      {verifier.onlyVerifier.map(key => <li key={'v' + key.join(':')}>Only the check: {describe(key)}</li>)}
    </ul></details>}
    {embedded && verifier.openHosts.length > 0 && <details>
      <summary>The {count(verifier.openHosts.length)} open {verifier.openHosts.length === 1 ? 'element' : 'elements'} the check found</summary>
      <ul className="demo-open-hosts">{verifier.openHosts.map(host => <li key={host.discipline + host.id}>
        <button type="button" className="demo-link" onClick={() => onHost(host.discipline, host.id)}>
          {elementName(manifest, host.discipline, host.id)}</button>
        <small>{labels[host.discipline]} · {host.reasons.join(', ')}</small>
      </li>)}</ul>
    </details>}
  </div>
}

function OpeningVerifierLine({ verifier, manifest, fire, onOpening }: {
  verifier: OpeningVerifier; manifest: DemoData['manifest']; fire: DemoData['fire']; onOpening: (id: number) => void
}) {
  const differences = verifier.onlyPierce.length + verifier.onlyVerifier.length
  const describe = (id: number) => {
    const opening = fire.datasets.openings.elements[id]
    const host = opening?.host ? elementName(manifest, opening.host.discipline, opening.host.id) : 'no host'
    return 'Opening in ' + host
  }
  const entry = (id: number, side: string) => <li key={side + id}>
    <button type="button" className="demo-link" onClick={() => onOpening(id)}>{side}: {describe(id)}</button>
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

function ResultList({ items: all, selected, floors, floor, rule, disputed, selectedKey, r3Filter, onR3Filter, onSelect }: {
  items: Item[]; selected: Item | undefined; floors: Floor[]; floor: number | null; rule: CardId | undefined
  disputed: Set<number>; selectedKey: string
  r3Filter: R3Filter; onR3Filter: (filter: R3Filter) => void; onSelect: (item: Item) => void
}) {
  // At most listLimit rows, plus the selected one wherever it falls.
  const items = useMemo(() => all.length <= listLimit ? all
    : selected && all.indexOf(selected) >= listLimit ? [...all.slice(0, listLimit), selected] : all.slice(0, listLimit), [all, selected])
  // Grouped by floor, then host. A finding's floor is its host's IFC storey (the browser's storey around the centre
  // of the overlap if the answer has none).
  const groups = useMemo(() => {
    const byFloor = new Map<number | null, Map<string, Item[]>>()
    for (const item of items) {
      const hosts = byFloor.get(item.floor) ?? new Map<string, Item[]>()
      const host = isR1(item) ? refKey(item.row.host) : item.row.host ? refKey(item.row.host) : 'none'
      hosts.set(host, [...(hosts.get(host) ?? []), item])
      byFloor.set(item.floor, hosts)
    }
    return [...byFloor]
  }, [items])
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => {
    list.current?.querySelector('li button[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [selectedKey])
  if (!rule) return <p className="demo-muted">No result yet.</p>
  return <div className="demo-results" ref={list}>
    {rule === 'openings-use' && <div className="demo-segmented" role="group" aria-label="Openings shown">
      {(['unused', 'used', 'all'] as R3Filter[]).map(filter => <button key={filter} type="button" aria-pressed={r3Filter === filter}
        onClick={() => onR3Filter(filter)}>{filter === 'unused' ? 'Unused' : filter === 'used' ? 'Used' : 'All'}</button>)}
    </div>}
    <p className="demo-muted">
      {count(all.length)}{' '}
      {rule === 'openings-use' ? 'openings' : rule === 'embedded-in-rated' ? 'services inside' : 'passages'}
      {floor !== null ? ' on ' + floorLabel(floors[floor]) : ''}.{' '}
      {all.some(item => item.row.floor == null) && <SourceTag source={{ kind: 'browser', what: 'floor headings from the centre of the bounding-box overlap' }} />}
    </p>
    {all.length > listLimit && <p className="demo-muted">The list shows the first {count(listLimit)}; pick a floor on the Floors rail to narrow it.</p>}
    {groups.map(([floorId, hosts]) => <section key={String(floorId)} className="demo-result-floor">
      <h3>{floorId === null ? 'Outside the storeys' : floorLabel(floors[floorId])}</h3>
      {[...hosts].map(([hostKey, list]) => {
        const first = list[0]
        const host = first.host
        const rating = isR1(first) ? first.row.rating : first.row.hostRating
        return <div key={hostKey} className="demo-result-host">
          <p className="demo-host-line">
            <i style={{ background: ratingColor(rating) }} />
            <span>{host ? kindOf(host) + ' ' + host.name : 'No host'}</span>
            <small title={ratingTooltip(([120, 60, 30, 20] as Rating[]).find(value => rating >= value) ?? 20)}>{rating} min recorded</small>
          </p>
          <ul>{list.map(item => <li key={item.key}>
            <button type="button" aria-pressed={item.key === selectedKey} onClick={() => onSelect(item)}>
              {isR1(item) ? <>
                <i style={{ background: findingColor }} />
                <span>{kindOf(item.service)}</span><small>{labels[item.row.service.discipline]} · {item.service.name}</small>
              </> : <>
                <i style={{ background: item.row.used ? usedColor : findingColor }} />
                <span>{item.row.used ? 'Used by ' + item.row.services.length + (item.row.services.length === 1 ? ' service' : ' services') : 'Unused opening'}</span>
                <small title="computed in the browser: the opening's bounding box">
                  {disputed.has(item.row.opening) && <em className="demo-flag">differs from the CPU check</em>}
                  box {item.size.map(value => value.toFixed(2)).join(' × ')} m</small>
              </>}
            </button>
          </li>)}</ul>
        </div>
      })}
    </section>)}
  </div>
}
