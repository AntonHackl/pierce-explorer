import { useState } from 'react'
import type { ReactNode } from 'react'
import type { Provenance } from './SourceTag'
import { SourceTag } from './SourceTag'
import type { DemoMetrics, RuleStep, Source, SourceSelection, Warmup } from './api'

/** One join of a step: a rule step's fire cell, or a free query's discipline pair (sides in the stored cell's order). */
export type ExplainCell = { a: string; b: string; metrics: DemoMetrics | null }
/** A rule step, or a free query shown as one Pierce step. */
export type ExplainStep = Omit<RuleStep, 'cells'> & { cells?: ExplainCell[] }

/** What a tab hands the Explain drawer for its latest result. */
export type Explanation = {
  title: string
  source: Source
  /** The tag for Pierce's numbers in this result. */
  provenance: Provenance
  steps: ExplainStep[]
  /** Extra lines under the plan, e.g. how the direction bits were obtained. */
  notes?: string[]
  backendMs?: number
  /** What backendMs covers; default: the backend's set operations. */
  backendLabel?: string
  /** Where backendMs comes from; default: this request. A replayed live answer carries the recording's. */
  backendProvenance?: Provenance
  /** What the Pierce time covers when it isn't one query per join, e.g. a whole sweep. */
  timedWhat?: string
  query?: { sql: string; plan?: string[] }
  verifier?: ReactNode
  livePairsEqualRecorded?: boolean
  warmup?: Warmup | null
  /** The tab shows the plan on screen (kit.tsx: PlanStrip): Explain then lists only each step's full label and
   *  notes (masks, skipped hosts), not the step list again. */
  planShown?: boolean
}

const count = (value: number) => value.toLocaleString('en-US')
const ms = (value: number) => value < 10 ? value.toFixed(2) + ' ms' : value.toFixed(1) + ' ms'
const mib = (bytes: number) => (bytes / 2 ** 20).toFixed(1) + ' MiB'
const size = (bytes: number) => bytes < 2 ** 20 ? (bytes / 2 ** 10).toFixed(1) + ' KiB' : mib(bytes)
const gib = (bytes: number) => (bytes / 2 ** 30).toFixed(1) + ' GiB'
const duration = (value: number) => value < 1000 ? Math.round(value) + ' ms'
  : value < 60_000 ? (value / 1000).toFixed(1) + ' s' : (value / 60_000).toFixed(1) + ' min'
const datasetWords: Record<string, string> = {
  skins: 'skins of rated plates', openings: 'openings of rated hosts',
  structure: 'rated structure elements', architecture: 'rated architecture elements',
}
const selectionWords: Record<SourceSelection, string> = { all: 'all edges', list: 'edge list', mask: 'mask' }
const phaseNames = ['estimation', 'trace', 'compaction', 'download', 'masks'] as const

export const kindLabel = (kind: RuleStep['kind']) =>
  kind === 'pierce' ? 'Pierce' : kind === 'backend' ? 'backend set operation' : 'computed outside Pierce'

function maskText(masks: Record<string, number>, fireDampersExcluded?: number) {
  return Object.entries(masks).map(([key, value]) => count(value) + ' ' + (datasetWords[key] ?? key) + ' selected')
    .concat(fireDampersExcluded ? [count(fireDampersExcluded) + ' fire dampers left out of ventilation'] : [])
    .join(' · ')
}

/** One line on the untimed passes before the timed ones (DemoMetrics.warmup, RuleResponse.warmup). */
export function warmupText(warmup: Warmup) {
  const idle = warmup.idleMs === null ? 'the GPU’s first work since the backend started' : `the GPU had been idle for ${duration(warmup.idleMs)}`
  if (warmup.kind === 'none') return `No warm-up: ${idle}; after up to 0.25 s idle a pass ran as fast as a warm one (measured 2026-12-11).`
  const passes = `${count(warmup.passes)} untimed ${warmup.passes === 1 ? 'pass' : 'passes'}`
  const settled = warmup.settled === true ? '; the last three agreed' : warmup.settled === false ? '; they had not settled yet' : ''
  return warmup.kind === 'short'
    ? `Short warm-up: ${passes} of this question’s joins (${duration(warmup.ms)}), because ${idle}${settled}.`
    : `Full warm-up: ${passes} of every join (${duration(warmup.ms)}), because ${idle}${settled}.`
}

export function pierceMs(steps: ExplainStep[]) {
  const timed = steps.filter(step => step.kind === 'pierce')
  return timed.length && timed.every(step => typeof step.ms === 'number')
    ? timed.reduce((sum, step) => sum + (step.ms ?? 0), 0) : null
}

const pairText = (pair: [number, number] | null | undefined) => pair ? count(pair[0]) + ' · ' + count(pair[1]) : '—'
const isTimed = (cell: ExplainCell) => cell.metrics?.queryMs != null

export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false)
  return <button type="button" className="demo-ghost demo-small" onClick={() => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    })
  }}>{copied ? 'Copied' : label}</button>
}

export function QueryText({ sql }: { sql: string }) {
  return <div className="demo-query">
    <div className="demo-query-head"><span className="demo-eyebrow">Query</span><CopyButton text={sql} /></div>
    <pre><code>{sql}</code></pre>
  </div>
}

/** The step list: each step with its own count, time and source tag. A join's time stands next to the objects it
 *  selected and the edges that traced a ray, never as a speed-up proportional to the selection. */
export function StepList({ steps, provenance, compact = false }: { steps: ExplainStep[]; provenance: Provenance; compact?: boolean }) {
  const total = pierceMs(steps)
  return <ol className="demo-steps" data-compact={compact || undefined}>
    {steps.map((step, index) => <li key={index} data-kind={step.kind}>
      <span className="demo-step-number">{index + 1}</span>
      <div>
        <p className="demo-step-label"><span className="demo-step-kind" data-kind={step.kind}>{kindLabel(step.kind)}</span>{step.label}</p>
        <p className="demo-step-facts">
          <span><strong>{count(step.pairs)}</strong> {step.kind === 'pierce' ? 'pairs' : 'left'}</span>
          {step.kind === 'pierce' && (typeof step.ms === 'number'
            ? <span><strong>{ms(step.ms)}</strong> native</span>
            : <span className="demo-muted">no timing in replay</span>)}
          <SourceTag source={step.kind === 'pierce' ? provenance : { kind: 'backend' }} />
        </p>
        {!compact && step.masks && <p className="demo-step-note">{maskText(step.masks, step.fireDampersExcluded)}</p>}
        {!compact && step.masksAppliedBy && <p className="demo-step-note">Masks applied by: {step.masksAppliedBy}.</p>}
        {!compact && step.hostsNotClosed !== undefined && <p className="demo-step-note">
          {count(step.hostsNotClosed)} of them {step.hostsNotClosed === 1 ? 'is not closed and consistently wound: skipped, it cannot contain anything' : 'are not closed and consistently wound: skipped, they cannot contain anything'}.</p>}
        {!compact && step.ambiguous ? <p className="demo-step-note">{count(step.ambiguous)} pairs neither inside nor outside.</p> : null}
        {!compact && step.dropped !== undefined && <p className="demo-step-note">{count(step.dropped)} dropped</p>}
        {!compact && step.used !== undefined && <p className="demo-step-note">{count(step.used)} used</p>}
        {!compact && step.cells?.some(isTimed) && <table className="demo-cells">
          <thead><tr><th>Join</th><th>Pairs</th><th>Native</th><th title="Objects selected on each side, in the join’s order">Selected</th>
            <th title="Edges that traced a ray: from the first side against the second, and back">Traced edges</th></tr></thead>
          <tbody>{step.cells.map(cell => <tr key={cell.a + cell.b}>
            <td>{cell.a} × {cell.b}</td>
            <td>{cell.metrics?.resultCount != null ? count(cell.metrics.resultCount) : '—'}</td>
            <td>{cell.metrics?.queryMs != null ? ms(cell.metrics.queryMs) : '—'}</td>
            <td>{pairText(cell.metrics?.selectedObjects)}</td>
            <td>{pairText(cell.metrics?.activeEdges)}</td>
          </tr>)}</tbody>
        </table>}
      </div>
    </li>)}
    {total !== null && <li className="demo-steps-total"><span />Pierce, all joins: <strong>{ms(total)}</strong> <SourceTag source={provenance} /></li>}
  </ol>
}

/** Each step's full label and what isn't on screen: masks, who applied them, skipped and dropped objects. */
function StepNotes({ steps }: { steps: ExplainStep[] }) {
  return <ol className="demo-step-notes">
    {steps.map((step, index) => <li key={index}>
      <p><span className="demo-step-kind" data-kind={step.kind}>{kindLabel(step.kind)}</span>{step.label}</p>
      {step.masks && <p className="demo-step-note">{maskText(step.masks, step.fireDampersExcluded)}</p>}
      {step.masksAppliedBy && <p className="demo-step-note">Masks applied by: {step.masksAppliedBy}.</p>}
      {step.hostsNotClosed !== undefined && <p className="demo-step-note">
        {count(step.hostsNotClosed)} of them {step.hostsNotClosed === 1 ? 'is not closed and consistently wound: skipped, it cannot contain anything' : 'are not closed and consistently wound: skipped, they cannot contain anything'}.</p>}
      {step.ambiguous ? <p className="demo-step-note">{count(step.ambiguous)} pairs neither inside nor outside.</p> : null}
      {step.dropped !== undefined && <p className="demo-step-note">{count(step.dropped)} dropped</p>}
      {step.used !== undefined && <p className="demo-step-note">{count(step.used)} used</p>}
    </li>)}
  </ol>
}

/** The median pass's phases of one join, on a scale shared by every join in the drawer. */
function PhaseBars({ phases, longest, label }: { phases: NonNullable<DemoMetrics['phasesMs']>; longest: number; label: string }) {
  const shown = phaseNames.filter(name => name !== 'masks' || (phases.masks ?? 0) > 0)
  return <figure className="demo-bars demo-phase-bars" aria-label={`Phases of ${label}`}>
    {shown.map(name => {
      const value = phases[name] ?? 0
      return <div key={name} className="demo-bar-row" title={`${name}: ${ms(value)}`}>
        <span>{name}</span>
        <span className="demo-bar-track"><i style={{ width: (longest ? 100 * value / longest : 0) + '%' }} /></span>
        <span>{ms(value)}</span>
      </div>
    })}
  </figure>
}

/** Everything the worker reported for one live join. */
function JoinDetail({ cell, step, longest, provenance }: { cell: ExplainCell; step: number; longest: number; provenance: Provenance }) {
  const m = cell.metrics!
  const label = `${cell.a} × ${cell.b}`
  const sides = (pair: [number, number] | null | undefined, picked?: [SourceSelection, SourceSelection] | null) => pair
    ? `${count(pair[0])} ${cell.a}${picked ? ` (${selectionWords[picked[0]]})` : ''} · ${count(pair[1])} ${cell.b}${picked ? ` (${selectionWords[picked[1]]})` : ''}` : '—'
  return <details className="demo-join">
    <summary>
      <strong>{label}</strong> <span className="demo-muted">step {step}</span>
      <span className="demo-join-facts">{ms(m.queryMs!)} native · {count(m.resultCount ?? 0)} pairs</span>
    </summary>
    <p className="demo-step-note">
      Objects selected: {sides(m.selectedObjects)}. Edges that traced a ray: {sides(m.activeEdges, m.sourceSelection)}.
      {m.program ? ` Program: ${m.program}.` : ''}
    </p>
    {m.phasesMs && <PhaseBars phases={m.phasesMs} longest={longest} label={label} />}
    {m.rawHitsByDirection && <p className="demo-step-note">Raw hits by direction, from the two untimed single-direction runs: {cell.a}’s edges {count(m.rawHitsByDirection[0])}, {cell.b}’s edges {count(m.rawHitsByDirection[1])}.</p>}
    {m.traceDirectionsMs && <p className="demo-step-note">Trace: {cell.a} against {cell.b} {ms(m.traceDirectionsMs[0])}, {cell.b} against {cell.a} {ms(m.traceDirectionsMs[1])}.</p>}
    {m.runsMs && m.runsMs.length > 1 && <p className="demo-step-note">Timed passes: {m.runsMs.map(ms).join(', ')} (median shown).</p>}
    <dl className="demo-facts">
      {m.gridEstimate != null && <><dt>Grid estimate</dt><dd>{count(m.gridEstimate)} pairs <span className="demo-muted">(whole datasets; ignores masks)</span></dd></>}
      {m.sizing && <><dt>Table sized for</dt><dd>{count(m.sizing.pairs)} pairs <span className="demo-muted">({m.sizing.source === 'recorded' ? 'recorded count' : 'nearest recorded offset'})</span></dd></>}
      {m.rawHits != null && <><dt>Raw hits</dt><dd>{count(m.rawHits)} <span className="demo-muted">(before removing duplicates)</span></dd></>}
      {m.resultCount != null && <><dt>Pairs</dt><dd>{count(m.resultCount)}</dd></>}
      {m.slots != null && <><dt>Hash table</dt><dd>{count(m.slots)} slots{m.hashTableBytes != null ? ` · ${size(m.hashTableBytes)}` : ''}
        {m.hashAttempts != null ? ` · ${m.hashAttempts} ${m.hashAttempts === 1 ? 'attempt' : 'attempts'}` : ''}</dd></>}
      {m.resultBufferBytes != null && <><dt>Result buffer</dt><dd>{size(m.resultBufferBytes)}</dd></>}
      {m.reads != null && <><dt>Reads · uploads · builds</dt><dd>{m.reads} · {m.uploads ?? '—'} · {m.builds ?? '—'}
        {!m.reads && !m.uploads && !m.builds ? <span className="demo-muted"> (already resident)</span> : null}</dd></>}
    </dl>
    <SourceTag source={provenance} />
  </details>
}

/** A join's sides in plain words: the fire datasets get their on-screen names. */
const sideWords: Record<string, string> = { skins: 'faces', openings: 'openings' }
const joinWords = (cell: ExplainCell) => `${sideWords[cell.a] ?? cell.a} × ${sideWords[cell.b] ?? cell.b}`
const sameProvenance = (a: Provenance, b: Provenance) =>
  JSON.stringify(a) === JSON.stringify(b) || (a.kind === 'live' && b.kind === 'backend')

/** Where the time went: one bar per timed Pierce join, plus the server's share when it comes from the same run. */
function TimeBars({ cells, filtersMs }: { cells: { cell: ExplainCell; step: number }[]; filtersMs?: number }) {
  const rows = [
    ...cells.map(({ cell, step }) => ({ key: step + cell.a + cell.b, label: joinWords(cell), value: cell.metrics!.queryMs!, kind: 'pierce' })),
    ...(filtersMs !== undefined ? [{ key: 'server', label: 'server', value: filtersMs, kind: 'backend' }] : []),
  ]
  const longest = Math.max(0, ...rows.map(row => row.value))
  if (rows.length < 2 || !longest) return null
  return <figure className="demo-bars demo-time-bars" aria-label="Time per join">
    {rows.map(row => <div key={row.key} className="demo-bar-row" data-kind={row.kind} title={`${row.label}: ${ms(row.value)}`}>
      <span>{row.label}</span>
      <span className="demo-bar-track"><i style={{ width: (100 * row.value / longest) + '%' }} /></span>
      <span>{ms(row.value)}</span>
    </div>)}
  </figure>
}

/** Explain: the time and the check up front, everything else folded under "More detail". */
export function ExplainPanel({ explanation }: { explanation: Explanation | null }) {
  if (!explanation) return <p className="demo-muted">Run a card to see how Pierce answered it.</p>
  const { steps, provenance, backendMs, query, verifier, source, warmup } = explanation
  const cells = steps.flatMap((step, index) => (step.cells ?? []).filter(isTimed).map(cell => ({ cell, step: index + 1 })))
  const metrics = cells.map(item => item.cell.metrics!)
  const longestPhase = Math.max(0, ...metrics.flatMap(m => m.phasesMs ? phaseNames.map(name => m.phasesMs![name] ?? 0) : []))
  const residents = metrics.flatMap(m => m.residentGpuBytes != null ? [m.residentGpuBytes] : [])
  const device = metrics.map(m => m.device).filter(Boolean).at(-1)
  const masked = metrics.some(m => m.program === 'extended')
  const total = pierceMs(steps)
  const joins = steps.reduce((sum, step) => sum + (step.kind === 'pierce' ? Math.max(1, step.cells?.length ?? 1) : 0), 0)
  // backendMs is either the server's own share (set operations and rows; no backendLabel) or the whole request,
  // Pierce included (backendLabel).
  const filters = backendMs !== undefined && !explanation.backendLabel ? backendMs : undefined
  const filtersSource = explanation.backendProvenance ?? { kind: 'backend' }
  // The filters share the joins' chart only when both come from the same run.
  const filtersOnChart = filters !== undefined && total !== null && sameProvenance(provenance, filtersSource)
  const pairsCheck = explanation.livePairsEqualRecorded
  return <div className="demo-explain">
    <p className="demo-explain-title">{explanation.title}</p>
    <section>
      <h3>Time</h3>
      {total !== null
        ? <p>Pierce <strong>{ms(total)}</strong> on the GPU{explanation.timedWhat ? `, ${explanation.timedWhat}` : joins > 1 ? `, ${joins} joins` : ''}
          {filtersOnChart && <> · server <strong>{ms(filters!)}</strong></>} <SourceTag source={provenance} /></p>
        : <p className="demo-muted">{source === 'live' ? 'This answer is not timed (More detail says why).'
          : 'No Pierce timing: these pairs were recorded without one. Run it live to time it.'}</p>}
      <TimeBars cells={cells} filtersMs={filtersOnChart ? filters : undefined} />
      {filters !== undefined && !filtersOnChart && <p>Server: <strong>{ms(filters)}</strong> <SourceTag source={filtersSource} /></p>}
      {filters !== undefined && <p className="demo-muted">Server: the set operations on Pierce’s pairs and building the
        answer’s rows (NumPy).</p>}
    </section>
    {(verifier || pairsCheck !== undefined) && <section>
      <h3>Check</h3>
      {verifier}
      {pairsCheck !== undefined && <p className="demo-muted">
        {pairsCheck ? 'The live pairs equal the recorded, verified pairs.' : 'The live pairs differ from the recorded pairs.'}</p>}
    </section>}
    <details className="demo-explain-more">
      <summary>More detail</summary>
      <section>
        <h3>Steps</h3>
        <p className="demo-muted">Each step is either a join Pierce runs on the GPU or a set operation the server runs on
          the pairs Pierce returned.</p>
        {explanation.planShown ? <StepNotes steps={steps} /> : <StepList steps={steps} provenance={provenance} />}
        {explanation.notes?.map(note => <p key={note} className="demo-muted">{note}</p>)}
        {warmup && <p className="demo-muted">{warmupText(warmup)}</p>}
      </section>
      {cells.length > 0 && <section>
        <h3>Inside each join</h3>
        {masked && <p className="demo-muted">With a mask, only the selected objects’ edges trace rays; the other side’s
          triangles are still traversed and its hits filtered. The time does not shrink in proportion to the selection.</p>}
        {cells.map(({ cell, step }) => <JoinDetail key={step + cell.a + cell.b} cell={cell} step={step} longest={longestPhase} provenance={provenance} />)}
      </section>}
      {backendMs !== undefined && explanation.backendLabel && <section>
        <h3>Server time</h3>
        <p>{explanation.backendLabel}: <strong>{ms(backendMs)}</strong> <SourceTag source={filtersSource} /></p>
      </section>}
      {residents.length > 0 && <section>
        <h3>GPU memory</h3>
        <p>Resident datasets after the last join: <strong>{mib(Math.max(...residents))}</strong> <SourceTag source={provenance} /></p>
        {device && <p className="demo-muted">Device: {gib(device.freeBytes)} free of {gib(device.totalBytes)}, {mib(device.reservedBytes)} reserved.{' '}
          <SourceTag source={provenance} /></p>}
      </section>}
      {query && <section><QueryText sql={query.sql} /></section>}
      {source === 'replay' && cells.length === 0 && <p className="demo-muted">Live on the GPU, each join also reports its
        phases, the objects and edges it traced, its hash table, and its reads, uploads and builds.</p>}
    </details>
  </div>
}
