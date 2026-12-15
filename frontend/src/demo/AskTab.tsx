// The Fire check tab (/demo/ask): three rule cards run as Pierce queries. The 3D view carries the answer; the panel
// holds the question, its parameters and the plan; everything else (why, citations, footnotes, verifier details,
// the query) sits behind an (i) or in Explain.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Discipline, Element, Floor, Point } from '../ifcModel'
import { floorIndex, floorLabel, kindOf, labels, layerColors, overlapCenter } from '../ifcModel'
import { describeError } from './client'
import type { CardId } from './copy'
import { ruleCopy, ruleQuestion, ratingTooltip } from './copy'
import type { Highlight, Marker, Outline, Surface } from './DemoScene'
import type { Explanation } from './Explain'
import { pierceMs } from './Explain'
import { Answer, InfoTip, Placeholder, PlanStrip, SourceDot } from './kit'
import type { PlanItem } from './kit'
import { runningExample } from './example'
import { findingColor, findingSelected, ratingColor, ratingColors, usedColor } from './palette'
import type { Provenance } from './SourceTag'
import { SourceTag, dateOf, provenanceText } from './SourceTag'
import type { DemoData, DrawerKind, TabOutput } from './tab'
import { contextLayers, emptyScene } from './tab'
import type { SourceChoice } from './LiveControls'
import { SourceToggle } from './LiveControls'
import type {
  ElementRef, EmbeddedResponse, EmbeddedVerifier, FireChunk, HostGroup, Opening, OpeningRow, OpeningVerifier, PassageRow,
  RuleRequest, RuleResponse, Service, Verifier,
} from './api'
import { demoApi } from './api'
import type { Rating } from './tab'
import { ratings, serviceDisciplines } from './tab'

const debounceMs = 250
const cards: CardId[] = ['through-rated-no-opening', 'embedded-in-rated', 'openings-use']
/** The rule picker's short labels; the full title is the button's tooltip. */
const shortTitle: Record<CardId, string> = { 'through-rated-no-opening': 'Through', 'embedded-in-rated': 'Inside', 'openings-use': 'Openings' }
/** The question in one short line; the full question (with every parameter) is behind the answer's (i). */
const shortQuestion: Record<CardId, string> = {
  'through-rated-no-opening': 'Services through rated elements, no modelled opening?',
  'embedded-in-rated': 'Services lying inside rated elements?',
  'openings-use': 'Openings in rated structure no service crosses?',
}
/** Short plan labels per card, in step order; used only when the response has exactly these steps. */
const planLabels: Partial<Record<CardId, string[]>> = {
  'through-rated-no-opening': ['skins', 'both skins', 'openings', 'no opening'],
  'openings-use': ['openings', 'no crossing'],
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
  'through-rated-no-opening': 'All rated plates', 'embedded-in-rated': 'All rated elements',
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

function overlapBox(a: Element, b: Element): [Point, Point] {
  const low = [0, 1, 2].map(axis => Math.max(a.bounds[0][axis], b.bounds[0][axis])) as Point
  const high = [0, 1, 2].map(axis => Math.min(a.bounds[1][axis], b.bounds[1][axis])) as Point
  return [low, high]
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

/** The Fire check tab. `onMove`, when given, adds "Move this" to a selected service (opens Move & recheck). */
export function useAsk(data: DemoData, live: SourceChoice, active: boolean, floor: number | null,
  // The View rail is the only floor control; the tab no longer sets the floor itself.
  _setFloor: (floor: number | null) => void, openDrawer: (kind: DrawerKind) => void,
  onMove?: (ref: ElementRef) => void): TabOutput {
  const { manifest, fire } = data
  const floors = manifest.floors
  const [rule, setRule] = useState<CardId>('through-rated-no-opening')
  const [minRating, setMinRating] = useState<Rating>(60)
  const [services, setServices] = useState<Service[]>(serviceDisciplines)
  const [groups, setGroups] = useState<HostGroup[] | null>(null)
  const [r3Filter, setR3Filter] = useState<R3Filter>('unused')
  const [selectedKey, setSelectedKey] = useState('')
  const [focusAt, setFocusAt] = useState(0)
  /** The plan step lit up in the scene ('step-<index>'), or none. */
  const [planStep, setPlanStep] = useState<string | null>(null)
  /** An open element from R2's skipped list, shown on request. */
  const [openHost, setOpenHost] = useState<{ discipline: Discipline; id: number } | null>(null)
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
          row, service, host, center, floor: floorIndex(floors, center[2]), box: grow(overlapBox(service, host), 0.6),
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
        center, floor: floorIndex(floors, center[2]), size: [0, 1, 2].map(axis => high[axis] - low[axis]) as Point,
      }]
    }).sort(byPosition)
  }, [response, shownRule, element, fire, floors])

  // R2's plan steps are one containment join per host discipline: picking one keeps that discipline's rows.
  const stepHost = shownRule === 'embedded-in-rated' ? pickedStep?.host : undefined
  const shown = useMemo(() => items.filter(item => isR1(item)
    ? !stepHost || item.row.host.discipline === stepHost
    : r3Filter === 'all' || (r3Filter === 'used') === item.row.used), [items, r3Filter, stepHost])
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

  const provenance: Provenance = response?.source === 'live' ? { kind: 'live' } : { kind: 'recorded', date: dateOf(response?.recordedAt ?? fire.preparedAt) }
  const openHostElement = openHost ? element(openHost.discipline, openHost.id) : undefined
  const showOpenHost = useCallback((discipline: Discipline, id: number) => {
    setSelectedKey('')
    setOpenHost({ discipline, id })
    setFocusAt(performance.now())
  }, [])

  const scene = useMemo((): TabOutput['scene'] => {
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
  }, [shownRule, shown, selected, selectedKey, focusAt, fire, fireIndex, openHostElement, planStep])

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
    livePairsEqualRecorded: response.source === 'live' ? response.livePairsEqualRecorded ?? undefined : undefined,
    warmup: response.warmup, planShown: true,
  } : null

  const total = response ? pierceMs(response.steps) : null
  // A row is a (service, host) pair; the headline counts services.
  const embeddedServices = shownRule === 'embedded-in-rated'
    ? new Set((response!.rows as PassageRow[]).map(row => refKey(row.service))).size : null
  const stale = pending || (current !== null && JSON.stringify(current.request) !== JSON.stringify(request))
  const r3Counts = shownRule === 'openings-use' ? {
    used: (response!.rows as OpeningRow[]).filter(row => row.used).length,
    unused: (response!.rows as OpeningRow[]).filter(row => !row.used).length,
  } : null

  const toggleService = (service: Service) => setServices(previous => previous.includes(service)
    ? previous.filter(item => item !== service) : serviceDisciplines.filter(item => item === service || previous.includes(item)))
  const toggleGroup = (group: HostGroup) => setGroups(previous => {
    const next = previous?.includes(group) ? previous.filter(item => item !== group) : [...(previous ?? []), group]
    return next.length ? next : null
  })

  const plan: PlanItem[] = response && shownRule ? response.steps.map((item, index) => {
    const short = planLabels[shownRule]?.length === response.steps.length ? planLabels[shownRule]![index]
      : item.host ? 'in ' + labels[item.host].toLowerCase() : item.label
    // R1's joins return pairs the response doesn't carry (only the rows that remain), so they can't light anything up.
    const pickable = shownRule !== 'through-rated-no-opening' || item.kind !== 'pierce'
    return {
      key: 'step-' + index, kind: item.kind, label: short, value: count(item.pairs), pickable,
      title: item.label + ': ' + count(item.pairs) + (item.kind === 'pierce' ? ' pairs' : ' left') +
        (pickable ? '' : '. Its pairs are not in the answer, so there is nothing to show in the view.'),
    }
  }) : []

  const hud = <section className="demo-panel fire-panel" aria-label="Fire check">
    <div className="demo-segmented fire-rules" role="group" aria-label="Rule card">
      {cards.map(id => <button key={id} type="button" title={ruleCopy[id].title}
        aria-pressed={rule === id} onClick={() => {
          setRule(id)
          setSelectedKey('')
          setOpenHost(null)
          setPlanStep(null)
          // R1 and R2 offer different host groups; a choice from the other card would not fit.
          if (id !== rule) setGroups(null)
        }}>{shortTitle[id]}</button>)}
    </div>
    <p className="fire-question">{shortQuestion[rule]}</p>
    <div className="fire-params">
      <div className="fire-row" role="group" aria-label="Minimum recorded fire rating">
        <span className="fire-row-label" title="Recorded fire rating, at least (minutes)">Rating ≥</span>
        {ratings.map(rating => <button key={rating} type="button" className="demo-chip fire-chip" aria-pressed={minRating === rating}
          title={ratingTooltip(rating)} onClick={() => setMinRating(rating)}>
          <i style={{ background: ratingColors[rating] }} />{rating}</button>)}
      </div>
      <div className="fire-row" role="group" aria-label="Service disciplines">
        {serviceDisciplines.map(service => <button key={service} type="button" className="demo-chip fire-chip"
          aria-pressed={services.includes(service)} onClick={() => toggleService(service)}>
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
      <PlanStrip items={plan} active={planStep} onPick={pickStep} numbered={false} label="Plan: pick a step to light up what it produced" />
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
    <span className="fire-info-line demo-muted">Source: {provenanceText(provenance)}. Floors, when chosen under View, filter the
      {shownRule === 'openings-use' ? ' openings' : ' rated elements'} by the floor they belong to.</span>
  </>
  const timing = response?.source === 'live' && total !== null
    ? <>Pierce <strong>{ms(total)}</strong> · {joinCount(response.steps)} <SourceDot source={provenance} /></>
    : <Placeholder what="recorded timing of these joins"><small aria-label="timing">⏱</small></Placeholder>
  const exampleItem = shownRule === 'through-rated-no-opening' ? items.find(item => item.key === exampleKey) : undefined

  const answer = !services.length ? <p className="demo-answer fire-message">Pick at least one service.</p>
    : error ? <p className="demo-answer fire-message demo-error" role="alert">{error}</p>
      : !response || !shownRule ? <Answer value="…" words="asking Pierce" pending />
        : <div className="fire-answer">
          <Answer pending={stale} source={provenance} info={answerInfo}
            value={count(shownRule === 'through-rated-no-opening' ? response.rows.length : shownRule === 'embedded-in-rated' ? embeddedServices! : r3Counts!.unused)}
            words={<>{shownRule === 'through-rated-no-opening' ? 'passages'
              : shownRule === 'embedded-in-rated' ? <>{embeddedServices === 1 ? 'service inside' : 'services inside'}
                {embeddedServices !== response.rows.length && <> ({count(response.rows.length)} pairs)</>}</>
                : <>unused openings · {count(r3Counts!.used)} used</>} · ≥ {shownRequest?.minRating} min</>}
            sub={<>{timing}<span className="fire-sep" aria-hidden="true">·</span><VerifierShort response={response} rule={shownRule} manifest={manifest} fire={fire} /></>}>
            <button type="button" className="demo-button demo-small" onClick={() => openDrawer('results')}>List</button>
            <button type="button" className="demo-ghost demo-small" onClick={() => openDrawer('explain')}>Explain</button>
            {exampleItem && <button type="button" className="demo-ghost demo-small" aria-pressed={selectedKey === exampleKey}
              title="The running example: a ventilation duct through the roof slab" onClick={() => select(exampleItem)}>Example</button>}
          </Answer>
          {selected && <Inspect item={selected} index={shown.indexOf(selected)} total={shown.length} floors={floors}
            onStep={step} onClose={() => setSelectedKey('')} onMove={onMove} />}
        </div>

  const results = <ResultList items={shown} selected={selected} floors={floors} floor={current?.request.floors?.[0] ?? null}
    rule={shownRule} disputed={disputed} selectedKey={selectedKey} r3Filter={r3Filter} onR3Filter={setR3Filter} onSelect={select} />

  return {
    scene, hud, answer, results, explanation, step,
    resultsTitle: shownRule === 'openings-use' ? 'Openings' : shownRule === 'embedded-in-rated' ? 'Services inside' : 'Passages',
    onPick: key => select(shown.find(item => item.key === key) ?? items.find(item => item.key === key)),
    onBackground: () => { setSelectedKey(''); setOpenHost(null) },
  }
}

function elementName(manifest: DemoData['manifest'], discipline: string, id: number) {
  const element = manifest.elements[discipline as Discipline]?.[id]
  return element ? kindOf(element) + ' ' + element.name : discipline + ' #' + id
}

/** The selected finding: what it is, ← / → through the shown findings, and "Move this" for a service. */
function Inspect({ item, index, total, floors, onStep, onClose, onMove }: {
  item: Item; index: number; total: number; floors: Floor[]
  onStep: (delta: number) => void; onClose: () => void; onMove?: (ref: ElementRef) => void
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
      <dt>Floor</dt><dd title="computed in the browser: from the centre of the overlap">{floorText}</dd>
    </dl>
    {onMove && isR1(item) && <button type="button" className="demo-button demo-small"
      onClick={() => onMove({ discipline: item.row.service.discipline, id: item.row.service.id })}>Move this</button>}
  </section>
}

/** R2's skipped open hosts (and ambiguous pairs, if any), behind the answer's (i). */
function EmbeddedNotes({ response }: { response: EmbeddedResponse }) {
  const { hostsNotClosed, byDiscipline } = response.skipped
  const parts = (['structure', 'architecture'] as const).filter(key => byDiscipline[key] > 0)
    .map(key => count(byDiscipline[key]) + ' ' + labels[key].toLowerCase())
  return <>
    {hostsNotClosed > 0 && <span className="fire-info-line">
      {count(hostsNotClosed)} rated {hostsNotClosed === 1 ? 'element is an open surface' : 'elements are open surfaces'} and
      cannot contain anything; skipped{parts.length ? ' (' + parts.join(', ') + ')' : ''}.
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
  if (!verifier) return <span className="fire-check" data-state="none">no independent check</span>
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
    <InfoTip label="Independent check" side="below">
      <span className="fire-info-line">{verifier.kind === 'embedded'
        ? 'An independent winding-number check on the CPU decides for each pair whether the service lies inside the host.'
        : 'An independent CPU check computes the same answer without Pierce.'} It ran when the data was prepared ({file}).</span>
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
  if (!verifier) return <p className="demo-verifier" data-state="none">No independent check is available for this card.</p>
  if (verifier.kind === 'openings') return <OpeningVerifierLine verifier={verifier} manifest={manifest} fire={fire} onOpening={onOpening} />
  const embedded = verifier.kind === 'embedded'
  const check = embedded ? 'the independent winding-number check' : 'the independent CPU check'
  const differences = verifier.onlyPierce.length + verifier.onlyVerifier.length
  const describe = ([service, serviceId, host, hostId]: Verifier['onlyPierce'][number]) =>
    elementName(manifest, service, serviceId) + (embedded ? ' inside ' : ' through ') + elementName(manifest, host, hostId)
  return <div className="demo-verifier" data-state={differences ? 'differences' : 'match'}>
    <p>{differences
      ? <>{check[0].toUpperCase() + check.slice(1)} agrees on <strong>{count(verifier.matched)} of {count(rows)}</strong> rows; {count(differences)} {differences === 1 ? 'difference' : 'differences'}:</>
      : <>Matches {check}: <strong>{count(verifier.matched)} of {count(rows)}</strong></>}</p>
    {differences > 0 && <ul>
      {verifier.onlyPierce.map(key => <li key={'p' + key.join(':')}>Only Pierce: {describe(key)}</li>)}
      {verifier.onlyVerifier.map(key => <li key={'v' + key.join(':')}>Only the check: {describe(key)}</li>)}
    </ul>}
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
      ? <>The independent CPU check agrees on <strong>{count(verifier.matched)} of {count(verifier.of)}</strong> openings; {count(differences)} {differences === 1 ? 'difference' : 'differences'}.</>
      : <>Matches the independent CPU check: <strong>{count(verifier.matched)} of {count(verifier.of)}</strong> openings</>}</p>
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
  // Grouped by floor, then host. The floor of a passage is the storey around the centre of its bounding-box overlap.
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
      <SourceTag source={{ kind: 'browser', what: 'floor headings from the centre of the bounding-box overlap' }} />
    </p>
    {all.length > listLimit && <p className="demo-muted">The list shows the first {count(listLimit)}; choose a floor under View to narrow it.</p>}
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
