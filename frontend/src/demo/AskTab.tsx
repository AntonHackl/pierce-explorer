import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Discipline, Element, Floor, Point } from '../ifcModel'
import { floorIndex, floorLabel, kindOf, labels, layerColors, overlapCenter } from '../ifcModel'
import { describeError } from './client'
import { buildingSentence, ruleCopy, ruleQuestion, ratingTooltip } from './copy'
import type { Highlight, Marker, Outline } from './DemoScene'
import type { Explanation } from './Explain'
import { QueryText, StepList, pierceMs } from './Explain'
import { findingColor, findingSelected, ratingColor, ratingColors, usedColor } from './palette'
import type { Provenance } from './SourceTag'
import { SourceTag, dateOf } from './SourceTag'
import type { DemoData, DrawerKind, TabOutput } from './tab'
import { contextLayers, emptyScene } from './tab'
import type { LiveGate } from './liveState'
import { useLiveGate } from './liveState'
import type { Opening, OpeningRow, OpeningVerifier, PassageRow, RuleId, RuleRequest, RuleResponse, Service, Source, Verifier } from './api'
import { demoApi } from './api'
import type { Rating, SkinGroup } from './tab'
import { ratings, serviceDisciplines } from './tab'

/** Replay serves the recorded, verified pair files and needs no GPU. Live first warms the GPU up (POST /prepare). */
const defaultSource: Source = 'replay'
const debounceMs = 250
const groupOptions: { id: SkinGroup; label: string }[] = [
  { id: 'wall', label: 'Walls' }, { id: 'slab', label: 'Slabs' }, { id: 'board/cladding', label: 'Boards' },
]

type R1Item = { key: string; row: PassageRow; service: Element; host: Element; center: Point; floor: number | null; box: [Point, Point] }
type R3Item = {
  key: string; row: OpeningRow; opening: Opening; host: Element | null; center: Point; floor: number | null; size: Point
}
type Item = R1Item | R3Item
type Result = { request: RuleRequest; response: RuleResponse }
type R3Filter = 'unused' | 'used' | 'all'

const count = (value: number) => value.toLocaleString('en-US')
const ms = (value: number) => value < 10 ? value.toFixed(2) + ' ms' : value.toFixed(1) + ' ms'
const isR1 = (item: Item): item is R1Item => 'service' in item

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

function useRuleRun(data: DemoData, request: RuleRequest, active: boolean) {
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
      data.queue.submit('Ask the building', signal => demoApi.rule(request, signal)).then(outcome => {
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

export function useAsk(data: DemoData, active: boolean, floor: number | null, setFloor: (floor: number | null) => void,
  openDrawer: (kind: DrawerKind) => void): TabOutput {
  const { manifest, fire } = data
  const floors = manifest.floors
  const [rule, setRule] = useState<RuleId>('through-rated-no-opening')
  const [minRating, setMinRating] = useState<Rating>(60)
  const [services, setServices] = useState<Service[]>(serviceDisciplines)
  const [groups, setGroups] = useState<SkinGroup[] | null>(null)
  const [floorParam, setFloorParam] = useState<number | null>(null)
  const [source, setSource] = useState<Source>(defaultSource)
  // /state answers 'replay' when the backend serves recordings only, even if /building did not say so.
  const [stateSaysReplay, setStateSaysReplay] = useState(false)
  const replayOnly = data.building.forcedSource === 'replay' || stateSaysReplay
  const liveWanted = source === 'live' && !replayOnly
  const gate = useLiveGate(liveWanted)
  useEffect(() => {
    if (gate.state === 'replay') { setStateSaysReplay(true); setSource('replay') }
  }, [gate.state])
  const liveReady = !liveWanted || gate.state === 'ready'
  const [r3Filter, setR3Filter] = useState<R3Filter>('unused')
  const [selectedKey, setSelectedKey] = useState('')
  const [focusAt, setFocusAt] = useState(0)

  const request = useMemo((): RuleRequest => ({
    rule, minRating, services, source: liveWanted ? 'live' : 'replay',
    ...(rule === 'through-rated-no-opening' && groups ? { groups } : {}),
    ...(floorParam !== null ? { floors: [floorParam] } : {}),
  }), [rule, minRating, services, groups, liveWanted, floorParam])
  // Live questions wait until the demo's joins are resident and the GPU is warm.
  const { result, error, pending } = useRuleRun(data, request, active && services.length > 0 && liveReady)
  const response = result?.response
  const shownRule = result?.request.rule

  const element = useCallback((discipline: Discipline, id: number) => manifest.elements[discipline]?.[id], [manifest])
  const items = useMemo((): Item[] => {
    if (!response) return []
    if (shownRule === 'through-rated-no-opening') {
      return (response.rows as PassageRow[]).flatMap(row => {
        const service = element(row.service.discipline, row.service.id)
        const host = element(row.host.discipline, row.host.id)
        if (!service || !host) return []
        const center = overlapCenter(service, host)
        return [{
          key: row.service.discipline + ':' + row.service.id + '|' + row.host.discipline + ':' + row.host.id,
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

  const filtered = useMemo(() => items.filter(item =>
    isR1(item) || r3Filter === 'all' || (r3Filter === 'used') === item.row.used), [items, r3Filter])
  const shown = useMemo(() => floor === null ? filtered : filtered.filter(item => item.floor === floor), [filtered, floor])
  const selected = shown.find(item => item.key === selectedKey) ?? items.find(item => item.key === selectedKey)

  // A new result drops a selection it no longer contains.
  useEffect(() => {
    if (selectedKey && !items.some(item => item.key === selectedKey)) setSelectedKey('')
  }, [items, selectedKey])

  const select = useCallback((item: Item | undefined) => {
    setSelectedKey(item?.key ?? '')
    if (item) setFocusAt(performance.now())
  }, [])
  const step = useCallback((delta: number) => {
    if (!shown.length) return
    const index = shown.findIndex(item => item.key === selectedKey)
    select(shown[index < 0 ? delta > 0 ? 0 : shown.length - 1 : (index + delta + shown.length) % shown.length])
  }, [shown, selectedKey, select])

  const provenance: Provenance = response?.source === 'live' ? { kind: 'live' } : { kind: 'recorded', date: dateOf(fire.preparedAt) }

  const scene = useMemo((): TabOutput['scene'] => {
    const highlights: Highlight[] = []
    const markers: Marker[] = []
    const outlines: Outline[] = []
    const hostsByRating = new Map<string, [Discipline, number][]>()
    const addHost = (host: Element | null, discipline: Discipline | undefined, rating: number) => {
      if (!host || !discipline) return
      const color = ratingColor(rating)
      const list = hostsByRating.get(color) ?? []
      list.push([discipline, host.id])
      hostsByRating.set(color, list)
    }
    if (shownRule === 'through-rated-no-opening') {
      const r1 = filtered as R1Item[]
      for (const item of r1) addHost(item.host, item.row.host.discipline, item.row.rating)
      for (const [color, elements] of hostsByRating) highlights.push({ key: 'hosts ' + color, color, opacity: 0.7, elements })
      highlights.push({ key: 'services', color: findingColor, elements: r1.map(item => [item.row.service.discipline, item.service.id]) })
      if (selected && isR1(selected)) highlights.push({ key: 'selected', color: findingSelected, elements: [[selected.row.service.discipline, selected.service.id]] })
      const hosts = new Set(r1.map(item => item.row.host.discipline + ':' + item.row.host.id))
      for (const opening of fire.datasets.openings.elements) {
        if (opening.host && hosts.has(opening.host.discipline + ':' + opening.host.id)) {
          outlines.push({ key: 'opening:' + opening.id, box: opening.bounds, color: usedColor, opacity: 0.55 })
        }
      }
      for (const item of r1) markers.push({ key: item.key, position: item.center, color: findingColor })
    } else if (shownRule === 'openings-use') {
      const r3 = filtered as R3Item[]
      for (const item of r3) addHost(item.host, item.row.host?.discipline, item.row.hostRating)
      for (const [color, elements] of hostsByRating) highlights.push({ key: 'hosts ' + color, color, opacity: 0.35, elements })
      if (selected && !isR1(selected)) {
        highlights.push({ key: 'users', color: usedColor, elements: selected.row.services.map(service => [service.discipline, service.id]) })
      }
      for (const item of r3) {
        const color = item.row.used ? usedColor : findingColor
        outlines.push({ key: item.key, box: item.opening.bounds, color, opacity: item.row.used ? 0.45 : 0.95 })
        markers.push({ key: item.key, position: item.center, color })
      }
    }
    return {
      ...emptyScene, layers: contextLayers, highlights, markers, outlines, activeKey: selectedKey,
      focus: selected ? { box: isR1(selected) ? selected.box : grow(selected.opening.bounds, 0.8), at: focusAt } : null,
    }
  }, [shownRule, filtered, selected, selectedKey, focusAt, fire])

  const verifierNode = response && shownRule ? <VerifierLine verifier={response.verifier} rows={response.rows.length}
    manifest={manifest} fire={fire} onOpening={id => {
      setR3Filter('all')
      select(items.find(item => item.key === 'opening:' + id))
    }} /> : null
  const disputed = useMemo(() => new Set(response?.verifier?.kind === 'openings'
    ? [...response.verifier.onlyPierce, ...response.verifier.onlyVerifier] : []), [response])
  const explanation: Explanation | null = response && shownRule ? {
    title: ruleCopy[shownRule].title, source: response.source, provenance, steps: response.steps,
    backendMs: response.backendMs, query: response.query, verifier: verifierNode,
    livePairsEqualRecorded: response.source === 'live' ? response.livePairsEqualRecorded : undefined,
    warmup: response.warmup,
  } : null

  const copy = ruleCopy[rule]
  const question = ruleQuestion(rule, minRating, services, rule === 'through-rated-no-opening' ? groups : null,
    floorParam === null ? null : floorLabel(floors[floorParam]))
  const total = response ? pierceMs(response.steps) : null
  const stale = pending || (result !== null && JSON.stringify(result.request) !== JSON.stringify(request))
  const r3Counts = shownRule === 'openings-use' ? {
    used: (response!.rows as OpeningRow[]).filter(row => row.used).length,
    unused: (response!.rows as OpeningRow[]).filter(row => !row.used).length,
  } : null

  const toggleService = (service: Service) => setServices(previous => previous.includes(service)
    ? previous.filter(item => item !== service) : serviceDisciplines.filter(item => item === service || previous.includes(item)))
  const toggleGroup = (group: SkinGroup) => setGroups(previous => {
    const next = previous?.includes(group) ? previous.filter(item => item !== group) : [...(previous ?? []), group]
    return next.length ? next : null
  })

  const hud = <>
    <section className="demo-panel demo-building" aria-label="The building">
      <p className="demo-eyebrow">The building</p>
      <p>{buildingSentence}</p>
      <p className="demo-credit">{data.building.attribution}</p>
    </section>
    <section className="demo-panel demo-rule" aria-label="Rule cards">
      <div className="demo-segmented demo-rule-picker" role="group" aria-label="Rule card">
        {(['through-rated-no-opening', 'openings-use'] as RuleId[]).map(id => <button key={id} type="button"
          aria-pressed={rule === id} onClick={() => { setRule(id); setSelectedKey('') }}>{ruleCopy[id].title}</button>)}
      </div>
      <h2 className="demo-question">{question}</h2>
      <p className="demo-why"><span className="demo-eyebrow">Why this question</span> {copy.why}</p>
      <ul className="demo-citations">{copy.citations.map(citation => <li key={citation.label}>
        {citation.href ? <a href={citation.href} target="_blank" rel="noreferrer">{citation.label}</a> : citation.label}
      </li>)}</ul>
      <div className="demo-params">
        <div className="demo-param">
          <span className="demo-param-label">Recorded fire rating at least</span>
          <div className="demo-chips" role="group" aria-label="Minimum recorded fire rating">
            {ratings.map(rating => <button key={rating} type="button" className="demo-chip" aria-pressed={minRating === rating}
              title={ratingTooltip(rating)} onClick={() => setMinRating(rating)}>
              <i style={{ background: ratingColors[rating] }} />{rating} min</button>)}
          </div>
        </div>
        <div className="demo-param">
          <span className="demo-param-label">Services</span>
          <div className="demo-chips" role="group" aria-label="Service disciplines">
            {serviceDisciplines.map(service => <button key={service} type="button" className="demo-chip"
              aria-pressed={services.includes(service)} onClick={() => toggleService(service)}>
              <i style={{ background: layerColors[service] }} />{labels[service]}</button>)}
          </div>
        </div>
        <div className="demo-param">
          <span className="demo-param-label">{rule === 'openings-use' ? 'Openings on' : 'Rated elements on'}</span>
          <select className="demo-select" value={floorParam ?? ''} aria-label="Floor" onChange={event => {
            const next = event.target.value === '' ? null : Number(event.target.value)
            setFloorParam(next)
            setFloor(next)
          }}>
            <option value="">All floors</option>
            {floors.map((item, index) => <option key={index} value={index}>{floorLabel(item)}</option>).reverse()}
          </select>
        </div>
        {rule === 'through-rated-no-opening' && <div className="demo-param">
          <span className="demo-param-label">Elements</span>
          <div className="demo-chips" role="group" aria-label="Element group">
            <button type="button" className="demo-chip" aria-pressed={!groups} onClick={() => setGroups(null)}>All rated plates</button>
            {groupOptions.map(option => <button key={option.id} type="button" className="demo-chip"
              aria-pressed={Boolean(groups?.includes(option.id))} onClick={() => toggleGroup(option.id)}>{option.label}</button>)}
          </div>
        </div>}
        <div className="demo-param">
          <span className="demo-param-label">Pierce runs</span>
          <div className="demo-segmented" role="group" aria-label="Pierce runs">
            <button type="button" aria-pressed={source === 'replay'} onClick={() => setSource('replay')}
              title="Serves the recorded, verified pair files of each join. No GPU.">Recorded pairs</button>
            <button type="button" aria-pressed={liveWanted} onClick={() => setSource('live')} disabled={replayOnly}
              title={replayOnly ? 'This backend answers from recordings only.' : 'Runs every join on the GPU now, timed (median of the warm passes). Loads the joins onto the GPU first.'}>Live on the GPU</button>
          </div>
        </div>
        {liveWanted && !liveReady && <LiveNotice gate={gate} onReplay={() => setSource('replay')} />}
      </div>
      {copy.footnote && <p className="demo-footnote">{copy.footnote}</p>}
    </section>
    <section className="demo-panel demo-result" aria-label="Result" aria-live="polite" aria-busy={stale}>
      {!services.length ? <p className="demo-muted">Pick at least one service discipline.</p>
        : error ? <p className="demo-error" role="alert">{error}</p>
          : !response ? <p className="demo-muted">Asking Pierce…</p> : <div data-stale={stale || undefined}>
            <div className="demo-result-head">
              {shownRule === 'through-rated-no-opening' ? <p className="demo-big">
                <strong>{count(response.rows.length)}</strong> passages: a service passes through a rated element, no modelled opening
              </p> : <p className="demo-big">
                <strong>{count(r3Counts!.unused)}</strong> unused openings · {count(r3Counts!.used)} used
              </p>}
              <SourceTag source={provenance} />
            </div>
            <p className="demo-result-time">
              {total !== null ? <>Pierce: <strong>{ms(total)}</strong> over {response.steps.filter(item => item.kind === 'pierce').length} joins
                {' · '}backend: {ms(response.backendMs)}</>
                : <>Recorded pairs: no timing. Choose “Live on the GPU” to time the joins.</>}
            </p>
            {verifierNode}
            <div className="demo-actions">
              <button type="button" className="demo-button" onClick={() => openDrawer('results')}>Show the list</button>
              <button type="button" className="demo-ghost" onClick={() => openDrawer('explain')}>Explain</button>
            </div>
            <StepList steps={response.steps} provenance={provenance} compact />
            <details className="demo-details"><summary>Query</summary><QueryText sql={response.query.sql} /></details>
          </div>}
      {stale && response && <p className="demo-pending">{pending ? 'Asking Pierce…' : ''}</p>}
    </section>
  </>

  const results = <ResultList items={shown} total={filtered.length} floors={floors} floor={floor} rule={shownRule} disputed={disputed}
    selectedKey={selectedKey} r3Filter={r3Filter} onR3Filter={setR3Filter} onSelect={select} />

  return {
    scene, hud, results, explanation, step,
    resultsTitle: shownRule === 'openings-use' ? 'Openings' : 'Passages',
    onPick: key => select(shown.find(item => item.key === key) ?? items.find(item => item.key === key)),
    onBackground: () => setSelectedKey(''),
  }
}

function elementName(manifest: DemoData['manifest'], discipline: string, id: number) {
  const element = manifest.elements[discipline as Discipline]?.[id]
  return element ? kindOf(element) + ' ' + element.name : discipline + ' #' + id
}

/** Live mode before the GPU is ready: what the backend is doing, and the way back to recorded pairs. */
function LiveNotice({ gate, onReplay }: { gate: LiveGate; onReplay: () => void }) {
  const waited = gate.waitedS >= 1 ? ` · ${Math.round(gate.waitedS)} s` : ''
  if (gate.state === 'error') return <div className="demo-live-notice" role="alert" data-state="error">
    <p className="demo-error">Live mode is unavailable: {gate.error || 'the warm-up failed.'}</p>
    <button type="button" className="demo-ghost demo-small" onClick={onReplay}>Use the recorded pairs</button>
  </div>
  return <div className="demo-live-notice" role="status" data-state={gate.state}>
    <span className="demo-live-spinner" aria-hidden="true" />
    <p>{gate.state === 'cold' ? 'Waiting for the GPU: another run holds it' : 'Warming up: loading the joins onto the GPU and running untimed passes'}
      {waited}. The recorded pairs stay on screen until then.</p>
  </div>
}

function VerifierLine({ verifier, rows, manifest, fire, onOpening }: {
  verifier: Verifier | OpeningVerifier | null | undefined; rows: number; manifest: DemoData['manifest']
  fire: DemoData['fire']; onOpening: (id: number) => void
}) {
  if (!verifier) return <p className="demo-verifier" data-state="none">No independent check is available for this card.</p>
  if (verifier.kind === 'openings') return <OpeningVerifierLine verifier={verifier} manifest={manifest} fire={fire} onOpening={onOpening} />
  const differences = verifier.onlyPierce.length + verifier.onlyVerifier.length
  const describe = ([service, serviceId, host, hostId]: Verifier['onlyPierce'][number]) =>
    elementName(manifest, service, serviceId) + ' through ' + elementName(manifest, host, hostId)
  return <div className="demo-verifier" data-state={differences ? 'differences' : 'match'}>
    <p>{differences
      ? <>The independent CPU check agrees on <strong>{count(verifier.matched)} of {count(rows)}</strong> rows; {count(differences)} {differences === 1 ? 'difference' : 'differences'}:</>
      : <>Matches the independent CPU check: <strong>{count(verifier.matched)} of {count(rows)}</strong></>}</p>
    {differences > 0 && <ul>
      {verifier.onlyPierce.map(key => <li key={'p' + key.join(':')}>Only Pierce: {describe(key)}</li>)}
      {verifier.onlyVerifier.map(key => <li key={'v' + key.join(':')}>Only the CPU check: {describe(key)}</li>)}
    </ul>}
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

function ResultList({ items, total, floors, floor, rule, disputed, selectedKey, r3Filter, onR3Filter, onSelect }: {
  items: Item[]; total: number; floors: Floor[]; floor: number | null; rule: RuleId | undefined; disputed: Set<number>; selectedKey: string
  r3Filter: R3Filter; onR3Filter: (filter: R3Filter) => void; onSelect: (item: Item) => void
}) {
  // Grouped by floor, then host. The floor of a passage is the storey around the centre of its bounding-box overlap.
  const groups = useMemo(() => {
    const byFloor = new Map<number | null, Map<string, Item[]>>()
    for (const item of items) {
      const hosts = byFloor.get(item.floor) ?? new Map<string, Item[]>()
      const host = isR1(item) ? item.row.host.discipline + ':' + item.row.host.id
        : item.row.host ? item.row.host.discipline + ':' + item.row.host.id : 'none'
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
      {count(items.length)}{floor !== null ? ' of ' + count(total) : ''} {rule === 'openings-use' ? 'openings' : 'passages'}
      {floor !== null ? ' on ' + floorLabel(floors[floor]) : ''}.{' '}
      <SourceTag source={{ kind: 'browser', what: 'floor from the centre of the bounding-box overlap' }} />
    </p>
    {groups.map(([floorId, hosts]) => <section key={String(floorId)} className="demo-result-floor">
      <h3>{floorId === null ? 'Outside the storeys' : floorLabel(floors[floorId])}</h3>
      {[...hosts].map(([hostKey, list]) => {
        const first = list[0]
        const host = isR1(first) ? first.host : first.host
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
