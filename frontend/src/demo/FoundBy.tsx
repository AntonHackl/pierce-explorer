// TOUCH or Pierce on a Fire check passage (merged from the former Inside Pierce tab): how TOUCH finds it (bounding
// boxes, candidates, triangle tests; recorded TOUCH runs) against how Pierce does (every edge a ray; /passage-hits,
// live or recorded). The scene parts are built here; AskTab places them in its scene.
import { useEffect, useRef, useState } from 'react'
import type { Discipline, Element, Point } from '../ifcModel'
import { kindOf, labels, overlapCenter, signalColors } from '../ifcModel'
import { describeError } from './client'
import type { Highlight, Marker, Outline, Ray } from './DemoScene'
import type { SourceChoice } from './LiveControls'
import { directionColors, findingSelected, usedColor } from './palette'
import type { Provenance } from './SourceTag'
import { dateOf } from './SourceTag'
import type { DemoData } from './tab'
import type { ElementRef, PassageHitsResponse, Service, TouchCandidates } from './api'
import { ApiError, demoApi } from './api'
import { InfoTip, Placeholder, SourceLabel, useRovingList } from './kit'

/** Which system's way of finding the passage is shown. */
export type How = 'touch' | 'pierce'
/** A passage: a service through a rated host. */
export type Passage = { key: string; service: Element; host: Element; serviceRef: ElementRef; hostRef: ElementRef }
type Hits = { response: PassageHitsResponse | null; error: { text: string; missing: boolean } | null }
type Touch = TouchCandidates | 'missing' | null

const count = (value: number) => value.toLocaleString('en-US')
/** The overlap of two bounding boxes: the IFC pilot's candidate yellow. */
const overlapColor = signalColors.candidate
/** Candidates whose surfaces don't cross, and traced edges that hit nothing: neutrals. */
const missColor = '#8a9aa2'
const rayMissColor = '#5f6b77'
/** The services as the models hold them: ducts and terminals, pipes and fittings, conduits, boxes and lights. */
const serviceWord: Record<Service, string> = { ventilation: 'ventilation element', plumbing: 'plumbing element', electrical: 'electrical element' }
export const touchKey = (id: number) => 'touch:' + id

export function overlapBox(a: Element, b: Element): [Point, Point] {
  const low = [0, 1, 2].map(axis => Math.max(a.bounds[0][axis], b.bounds[0][axis])) as Point
  const high = [0, 1, 2].map(axis => Math.min(a.bounds[1][axis], b.bounds[1][axis])) as Point
  return [low, high]
}

/** Pierce's rays for one passage, live or replayed from a recording; only while `enabled`. */
export function usePassageHits(data: DemoData, passage: Passage | null, source: SourceChoice['source'], enabled: boolean): Hits {
  const [result, setResult] = useState<{ key: string; response: PassageHitsResponse } | null>(null)
  const [error, setError] = useState<{ key: string; text: string; missing: boolean } | null>(null)
  const key = passage ? source + ':' + passage.key : ''
  useEffect(() => {
    if (!enabled || !passage || result?.key === key || error?.key === key) return
    let stopped = false
    data.queue.submit('Rays of a passage', signal => demoApi.passageHits({
      service: passage.serviceRef, host: passage.hostRef, source,
    }, signal)).then(outcome => {
      if (stopped || outcome.superseded) return
      setResult({ key, response: outcome.value })
      setError(null)
    }).catch(failure => {
      if (!stopped) setError({ key, text: describeError(failure), missing: failure instanceof ApiError && failure.code === 'not_recorded' })
    })
    return () => { stopped = true }
    // The passage is captured by its key.
  }, [key, enabled, data.queue])
  return { response: result?.key === key ? result.response : null, error: error?.key === key ? error : null }
}

/** TOUCH's recorded candidates against one host for one service discipline; null while loading. */
export function useTouch(host: ElementRef | null, service: Service | null, enabled: boolean): Touch {
  const [cache, setCache] = useState<Record<string, TouchCandidates | 'missing'>>({})
  const key = host && service ? `${host.discipline}:${host.id}|${service}` : ''
  const have = key ? cache[key] : undefined
  useEffect(() => {
    if (!enabled || !key || have !== undefined) return
    const abort = new AbortController()
    demoApi.touch(host!, service!, abort.signal)
      .then(value => setCache(previous => ({ ...previous, [key]: value })))
      .catch(() => { if (!abort.signal.aborted) setCache(previous => ({ ...previous, [key]: 'missing' })) })
    return () => abort.abort()
    // host and service are captured by the key.
  }, [key, enabled, have])
  return have ?? null
}

/** The scene's parts for TOUCH's view: both boxes and their overlap, and every TOUCH candidate around the host. */
export function boxesScene(passage: Passage, touch: Touch, candidate: number | null, hostColor: string,
  element: (discipline: Discipline, id: number) => Element | undefined) {
  const { host, service, serviceRef } = passage
  const other = candidate !== null && candidate !== serviceRef.id ? element(serviceRef.discipline, candidate) : undefined
  const row = other && touch && touch !== 'missing' ? touch.candidates.find(item => item[0] === other.id) : undefined
  const subject = other ?? service
  const subjectColor = other ? row && row[1] > 0 ? usedColor : missColor : findingSelected
  const outlines: Outline[] = [
    { key: 'host box', box: host.bounds, color: hostColor, opacity: 0.95 },
    { key: 'service box', box: subject.bounds, color: subjectColor, opacity: 0.95 },
    { key: 'overlap', box: overlapBox(host, subject), color: overlapColor, opacity: 1, fill: 0.28 },
  ]
  const highlights: Highlight[] = []
  const markers: Marker[] = []
  if (touch && touch !== 'missing') {
    const cross: [Discipline, number][] = []
    const miss: [Discipline, number][] = []
    for (const [id, accepted] of touch.candidates) {
      const item = element(serviceRef.discipline, id)
      if (!item) continue
      if (id !== serviceRef.id) (accepted > 0 ? cross : miss).push([serviceRef.discipline, id])
      markers.push({ key: touchKey(id), position: overlapCenter(host, item),
        color: id === serviceRef.id ? findingSelected : accepted > 0 ? usedColor : missColor })
    }
    highlights.push({ key: 'touch cross', color: usedColor, opacity: 0.45, elements: cross },
      { key: 'touch miss', color: missColor, opacity: 0.3, elements: miss })
  }
  highlights.push({ key: 'subject', color: subjectColor, elements: [[serviceRef.discipline, subject.id]] })
  return { outlines, highlights, markers, activeKey: touchKey(subject.id), focusBox: grow(overlapBox(host, subject), 0.5) }
}

/** The scene's parts for Pierce's view: every traced edge (grey where it hits nothing) and every hit. */
export function raysScene(response: PassageHitsResponse, directions: { face: boolean; service: boolean }) {
  const rays: Ray[] = []
  const markers: Marker[] = []
  const colors = { face: directionColors.a, service: directionColors.b }
  response.faces.forEach((face, index) => {
    const hit = { face: new Set<number>(), service: new Set<number>() }
    for (const item of face.hits) hit[item.from].add(item.edge)
    for (const side of ['face', 'service'] as const) {
      if (!directions[side]) continue
      for (const [edge, x0, y0, z0, x1, y1, z1] of face.rays[side]) {
        const hits = hit[side].has(edge)
        // The faces' edges cover the whole element: the ones that miss stay faint.
        rays.push({ from: [x0, y0, z0], to: [x1, y1, z1], color: hits ? colors[side] : rayMissColor,
          opacity: hits ? 1 : side === 'face' ? 0.25 : 0.6 })
      }
    }
    face.hits.forEach((item, hitIndex) => {
      if (item.point && directions[item.from]) markers.push({ key: `hit ${index} ${hitIndex}`, position: item.point, color: colors[item.from] })
    })
  })
  return { rays, markers }
}

/** How the passage's hits become pairs. Each face the service crosses is one pair of the Fire check's first join:
 * its first hit adds the pair, every other hit finds it again (a duplicate), from another ray or from a ray that
 * crosses the face again. Counted from the listed hits, so only when no face's list is cut off. */
function hitWork(response: PassageHitsResponse) {
  if (response.faces.some(face => face.truncated || face.hits.length !== face.hitCount)) return null
  let hits = 0, pairs = 0, multi = 0
  for (const face of response.faces) {
    if (!face.hitCount) continue
    pairs++
    hits += face.hitCount
    const perRay = new Map<string, number>()
    for (const hit of face.hits) perRay.set(hit.from + ':' + hit.edge, (perRay.get(hit.from + ':' + hit.edge) ?? 0) + 1)
    multi += [...perRay.values()].filter(times => times > 1).length
  }
  return { hits, pairs, multi, duplicates: hits - pairs }
}

function grow([low, high]: [Point, Point], by: number): [Point, Point] {
  return [low.map(value => value - by) as Point, high.map(value => value + by) as Point]
}

/** The inspect card's TOUCH | Pierce switch and the chosen system's few numbers. */
export function FoundBy({ how, onHow, passage, live, touch, candidate, onCandidate, hits, directions, onDirection, nameOf }: {
  how: How | null; onHow: (how: How | null) => void; passage: Passage; live: SourceChoice
  touch: Touch; candidate: number | null; onCandidate: (id: number | null) => void
  hits: Hits; directions: { face: boolean; service: boolean }; onDirection: (side: 'face' | 'service') => void
  /** A service element's name, for TOUCH's candidate list. */
  nameOf: (id: number) => string
}) {
  return <div className="fire-how">
    <h3 className="fire-how-title">How it was found</h3>
    <div className="demo-segmented fire-how-pick" role="group" aria-label="Show how it is found by">
      <button type="button" aria-pressed={how === 'touch'} title="How TOUCH finds this crossing: bounding boxes, then triangle tests"
        onClick={() => onHow(how === 'touch' ? null : 'touch')}>TOUCH</button>
      <button type="button" aria-pressed={how === 'pierce'} title="How Pierce finds this crossing: every edge is a ray"
        onClick={() => onHow(how === 'pierce' ? null : 'pierce')}>Pierce</button>
    </div>
    {how === 'touch' && <TouchView passage={passage} touch={touch} candidate={candidate} onCandidate={onCandidate} nameOf={nameOf} />}
    {how === null && <p className="demo-muted fire-how-line">Pick TOUCH or Pierce to see, on this passage, how each finds it. An
      illustration, not a timed run.</p>}
    {how === 'pierce' && <PierceView passage={passage} live={live} hits={hits} directions={directions} onDirection={onDirection} />}
  </div>
}

/** TOUCH's candidates as a list too, so each one can be picked by keyboard as well as in the view (audit 15). */
const candidateLimit = 60

function TouchView({ passage, touch, candidate, onCandidate, nameOf }: {
  passage: Passage; touch: Touch; candidate: number | null; onCandidate: (id: number | null) => void; nameOf: (id: number) => string
}) {
  const [limit, setLimit] = useState(candidateLimit)
  const list = useRef<HTMLUListElement>(null)
  useRovingList(list)
  // The picked candidate stays in sight as the evidence above it changes height; after Show more, focus moves to the
  // first new candidate; after Back, to the candidate that was shown.
  useEffect(() => {
    if (candidate !== null) requestAnimationFrame(() => list.current?.querySelector('button[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest' }))
  }, [candidate])
  const focusId = useRef<number | null>(null)
  useEffect(() => {
    if (focusId.current === null) return
    list.current?.querySelector<HTMLElement>(`button[data-id="${focusId.current}"]`)?.focus()
    focusId.current = null
  })
  const service = passage.serviceRef.discipline as Service
  const hostWord = kindOf(passage.host).toLowerCase()
  if (touch === 'missing') return <p className="fire-how-line"><Placeholder what="TOUCH’s candidates against this element" /></p>
  if (!touch) return <p className="demo-muted fire-how-line">Loading…</p>
  const source: Provenance = { kind: 'baseline', system: 'TOUCH', date: dateOf(touch.measuredAt) }
  const cross = touch.counts.cross
  const miss = touch.counts.candidates - cross
  const tests = touch.candidates.reduce((sum, row) => sum + row[2], 0)
  const row = candidate !== null && candidate !== passage.serviceRef.id ? touch.candidates.find(item => item[0] === candidate) : undefined
  return <>
    <p className="fire-evidence-source"><SourceLabel source={source} /><span>Illustration · untimed</span></p>
    <dl className="fire-evidence-rows">
      <div title={`${serviceWord[service]}s whose bounding box overlaps the ${hostWord}’s`}>
        <dt><i className="demo-swatch fire-how-box" style={{ borderColor: overlapColor }} />Boxes overlap</dt><dd>{count(touch.counts.candidates)}</dd></div>
      <div title="TOUCH’s triangle test accepts the pair: the surfaces cross or touch">
        <dt><i className="demo-swatch" style={{ background: usedColor }} />Surfaces meet</dt><dd>{count(cross)}</dd></div>
      <div><dt><i className="demo-swatch" style={{ background: missColor }} />Don’t meet</dt><dd>{count(miss)}</dd></div>
    </dl>
    <p className="fire-evidence-total"><strong>{count(touch.counts.candidates)}</strong> candidates → <strong>{count(tests)}</strong> {tests === 1 ? 'test' : 'tests'}</p>
    <p className="fire-evidence-text">Every {serviceWord[service]} whose box overlaps the {hostWord}’s is a candidate; TOUCH then
      tests their triangles. Each dot is a candidate: pick one in the view or below.</p>
    <InfoTip label="How TOUCH tests" side="under" link>
      <p>TOUCH compares bounding boxes first. Every {serviceWord[service]} whose
        box overlaps the {hostWord}’s is a candidate; TOUCH then tests their triangles ({count(tests)} triangle tests
        against this {hostWord}). {count(cross)} of the {count(touch.counts.candidates)} meet it: their surfaces cross or touch.</p>
      <p>Pierce forms no candidate pairs: each of its pairs comes from a ray that hits.</p>
      <p>TOUCH’s run on the {labels[passage.hostRef.discipline].toLowerCase()} × {labels[service].toLowerCase()} join,
        recorded {source.date}.</p>
    </InfoTip>
    {row && <p className="fire-how-line fire-how-candidate">
      <span>This one: {row[1] > 0 ? 'meets it' : 'doesn’t meet it'} · {count(row[2])} triangle {row[2] === 1 ? 'test' : 'tests'}</span>
      <button type="button" className="pe-btn" data-size="compact" onClick={() => { focusId.current = row[0]; onCandidate(null) }}>Back to the passage</button>
    </p>}
    <ul className="fire-how-candidates" aria-label="TOUCH’s candidates" ref={list} data-roving>
      {touch.candidates.slice(0, limit).map(([id, meets, tests]) => <li key={id}>
        <button type="button" data-id={id} aria-pressed={candidate === id} onClick={() => onCandidate(candidate === id ? null : id)}>
          <i style={{ background: meets > 0 ? usedColor : missColor }} /><span>{nameOf(id)}</span>
          <small>{meets > 0 ? 'meets' : 'doesn’t meet'} · {count(tests)} {tests === 1 ? 'test' : 'tests'}</small>
        </button></li>)}
    </ul>
    {touch.candidates.length > limit && <button type="button" className="pe-btn" data-size="compact"
      onClick={() => { focusId.current = touch.candidates[limit]?.[0] ?? null; setLimit(value => value + candidateLimit) }}>
      Show {count(Math.min(candidateLimit, touch.candidates.length - limit))} more of {count(touch.candidates.length)}</button>}
  </>
}

function PierceView({ passage, live, hits, directions, onDirection }: {
  passage: Passage; live: SourceChoice; hits: Hits; directions: { face: boolean; service: boolean }
  onDirection: (side: 'face' | 'service') => void
}) {
  const hostWord = kindOf(passage.host).toLowerCase()
  const serviceWord = kindOf(passage.service).toLowerCase()
  if (!live.ready) return <p className="demo-muted fire-how-line">Waiting for the GPU…</p>
  if (hits.error) return hits.error.missing
    ? <p className="fire-how-line"><Placeholder what="the rays of this passage" /></p>
    : <p className="demo-error fire-how-line" role="alert">{hits.error.text}</p>
  const response = hits.response
  if (!response) return <p className="demo-muted fire-how-line">Tracing…</p>
  const source: Provenance = response.source === 'live' ? { kind: 'live' } : { kind: 'recorded', date: dateOf(response.recordedAt) }
  const total = (side: 'fromFace' | 'fromService') => response.faces.reduce((sum, face) => sum + face.counts[side], 0)
  const sides = [
    { side: 'service' as const, name: serviceWord, of: `the ${serviceWord}`, hits: total('fromService'), color: directionColors.b,
      traced: response.faces[0]?.rays.service.length ?? 0 },
    { side: 'face' as const, name: hostWord + ' face', of: `the ${hostWord}’s faces`, hits: total('fromFace'), color: directionColors.a,
      traced: response.faces.reduce((sum, face) => sum + face.rays.face.length, 0) },
  ]
  const [serviceSide, faceSide] = sides
  const onlyOne = serviceSide.hits > 0 !== faceSide.hits > 0
  const facesHit = response.faces.filter(face => face.hitCount > 0).length
  const truncated = response.faces.some(face => face.truncated)
  const work = hitWork(response)
  const perFace = response.faces.map(face => face.hitCount)
  const subject = serviceSide.hits > 0 && faceSide.hits > 0 ? 'Edges of both'
    : serviceSide.hits > 0 ? `The ${serviceWord}’s edges` : `The ${hostWord} faces’ edges`
  const where = perFace.length === 2 && perFace[0] === perFace[1]
    ? `each face of the ${hostWord} ${count(perFace[0])} ${perFace[0] === 1 ? 'time' : 'times'}`
    : `the ${hostWord}’s faces ${perFace.map(count).join(' and ')} times`
  return <>
    <p className="fire-evidence-source"><SourceLabel source={source} /><span>Illustration · untimed</span></p>
    <div className="fire-evidence-rows" role="group" aria-label="Show the rays from">
      {sides.map(item => <button key={item.side} type="button" aria-pressed={directions[item.side]} onClick={() => onDirection(item.side)}
        title={`Rays from the edges of ${item.of}: ${count(item.traced)} traced. Click to ${directions[item.side] ? 'hide' : 'show'} them.`}>
        <span><i className="demo-swatch" style={{ background: item.color }} />{item.name[0].toUpperCase() + item.name.slice(1)} edges</span>
        <strong>{count(item.hits)} {item.hits === 1 ? 'hit' : 'hits'}</strong>
        <small>{count(item.traced)} {item.traced === 1 ? 'ray' : 'rays'} traced · {directions[item.side] ? 'shown' : 'hidden'}</small>
      </button>)}
    </div>
    {!directions.service && !directions.face && <button type="button" className="pe-btn" data-size="compact"
      onClick={() => { onDirection('service'); onDirection('face') }}>Show both directions</button>}
    {work && work.pairs > 0 && <>
      <p className="fire-evidence-total"><strong>{count(work.hits)}</strong> {work.hits === 1 ? 'hit' : 'hits'} → <strong>{work.pairs}</strong> {work.pairs === 1 ? 'pair' : 'pairs'}</p>
      <p className="fire-evidence-text">{subject} hit {where}. Of the {count(work.hits)} hits, {count(work.duplicates)}
        {work.duplicates === 1 ? ' repeats' : ' repeat'} a pair{work.multi > 0 ? `; ${count(work.multi)} ${work.multi === 1 ? 'ray hits' : 'rays hit'} a face more than once` : ''}.</p>
    </>}
    {!(work && work.pairs > 0) && <p className="fire-evidence-text">{serviceSide.hits + faceSide.hits > 0
      ? `${subject} hit ${where}.` : 'Here no ray hits.'}{truncated ? ' Not every hit is drawn.' : ''}</p>}
    <InfoTip label="How rays are counted" side="under" link>
      <p>Pierce traces every triangle edge of the {serviceWord} and of the {hostWord}’s faces once, as a ray on the GPU.
        A ray reports every triangle of the other side it crosses: each is a hit. The first hit on a face adds the pair;
        every other hit finds it again, a duplicate. The rays search a tree of boxes (the BVH) for triangles, but Pierce
        forms no candidate pairs.</p>
      <p>{onlyOne
        ? serviceSide.hits > 0 ? `Here only the ${serviceWord}’s edges hit: tracing only the ${hostWord} faces’ edges would miss it.`
          : `Here only the ${hostWord} faces’ edges hit: tracing only the ${serviceWord}’s edges would miss it.`
        : serviceSide.hits > 0 ? 'Here both sides’ edges hit.' : 'Here no ray hits.'}</p>
      <p>The Fire check joins the {serviceWord} with each face of the {hostWord}: hits on {facesHit === 2 ? 'both faces' : facesHit + ' of ' + response.faces.length + ' faces'}
        {facesHit === 2 ? ', so it passes through' : ''} ({response.faces.map(face => count(face.hitCount)).join(' and ')} hits).</p>
      <p>Every traced edge is a line, grey where it hits nothing; each dot is a hit.{truncated ? ' Not every hit is drawn.' : ''}</p>
      <p>This run traces only these elements and writes every hit: it shows how, but is not timed as a join.</p>
    </InfoTip>
  </>
}
