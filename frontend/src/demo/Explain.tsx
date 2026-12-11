import { useState } from 'react'
import type { ReactNode } from 'react'
import type { Provenance } from './SourceTag'
import { SourceTag } from './SourceTag'
import type { RuleStep, Source } from './api'

/** What a tab hands the Explain drawer for its latest result. */
export type Explanation = {
  title: string
  source: Source
  /** The tag for Pierce's numbers in this result. */
  provenance: Provenance
  steps: RuleStep[]
  backendMs?: number
  query?: { sql: string; plan?: string[] }
  verifier?: ReactNode
  livePairsEqualRecorded?: boolean
}

const count = (value: number) => value.toLocaleString('en-US')
const ms = (value: number) => value < 10 ? value.toFixed(2) + ' ms' : value.toFixed(1) + ' ms'
const mib = (bytes: number) => (bytes / 2 ** 20).toFixed(1) + ' MiB'
const datasetWords: Record<string, string> = { skins: 'skins of rated plates', openings: 'openings of rated hosts' }

export const kindLabel = (kind: RuleStep['kind']) =>
  kind === 'pierce' ? 'Pierce' : kind === 'backend' ? 'backend set operation' : 'computed outside Pierce'

function maskText(masks: Record<string, number>) {
  return Object.entries(masks).map(([key, value]) => key === 'fireDampersLeftOut'
    ? count(value) + ' pairs with a fire damper left out'
    : count(value) + ' ' + (datasetWords[key] ?? key) + ' selected').join(' · ')
}

export function pierceMs(steps: RuleStep[]) {
  const timed = steps.filter(step => step.kind === 'pierce')
  return timed.length && timed.every(step => typeof step.ms === 'number')
    ? timed.reduce((sum, step) => sum + (step.ms ?? 0), 0) : null
}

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

/** The step list: each step with its own count, time and source tag. */
export function StepList({ steps, provenance, compact = false }: { steps: RuleStep[]; provenance: Provenance; compact?: boolean }) {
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
        {!compact && step.masks && <p className="demo-step-note">{maskText(step.masks)}</p>}
        {!compact && step.masksAppliedBy && <p className="demo-step-note">Masks applied by: {step.masksAppliedBy}. The
          worker has no query-time masks yet, so each join runs over the whole datasets.</p>}
        {!compact && step.dropped !== undefined && <p className="demo-step-note">{count(step.dropped)} dropped</p>}
        {!compact && step.used !== undefined && <p className="demo-step-note">{count(step.used)} used</p>}
        {!compact && step.cells?.some(cell => cell.metrics?.queryMs !== undefined) && <table className="demo-cells">
          <thead><tr><th>Join</th><th>Pairs</th><th>Native</th><th>Attempts</th></tr></thead>
          <tbody>{step.cells.map(cell => <tr key={cell.a + cell.b}>
            <td>{cell.a} × {cell.b}</td>
            <td>{cell.metrics?.resultCount !== undefined ? count(cell.metrics.resultCount) : '—'}</td>
            <td>{cell.metrics?.queryMs !== undefined ? ms(cell.metrics.queryMs) : '—'}</td>
            <td>{cell.metrics?.hashAttempts ?? '—'}</td>
          </tr>)}</tbody>
        </table>}
      </div>
    </li>)}
    {total !== null && <li className="demo-steps-total"><span />Pierce, all joins: <strong>{ms(total)}</strong> <SourceTag source={provenance} /></li>}
  </ol>
}

/** Share of native time per Pierce step, one thin bar each (live runs only). */
function StepBars({ steps }: { steps: RuleStep[] }) {
  const timed = steps.flatMap((step, index) => step.kind === 'pierce' && typeof step.ms === 'number' ? [{ index, step, value: step.ms }] : [])
  const longest = Math.max(...timed.map(item => item.value), 0)
  if (!timed.length || !longest) return null
  return <figure className="demo-bars" aria-label="Native Pierce time per step">
    {timed.map(({ index, value }) => <div key={index} className="demo-bar-row" title={`Step ${index + 1}: ${ms(value)}`}>
      <span>Step {index + 1}</span>
      <span className="demo-bar-track"><i style={{ width: (100 * value / longest) + '%' }} /></span>
      <span>{ms(value)}</span>
    </div>)}
  </figure>
}

export function ExplainPanel({ explanation }: { explanation: Explanation | null }) {
  if (!explanation) return <p className="demo-muted">Run a card to see how Pierce answered it.</p>
  const { steps, provenance, backendMs, query, verifier, source } = explanation
  const residents = steps.flatMap(step => step.cells ?? []).flatMap(cell => cell.metrics?.residentGpuBytes !== undefined ? [cell.metrics.residentGpuBytes] : [])
  return <div className="demo-explain">
    <section>
      <h3>Plan</h3>
      <p className="demo-muted">{explanation.title}. Each step is either a join Pierce runs on the GPU or a set
        operation the backend runs on the pairs Pierce returned.</p>
      <StepList steps={steps} provenance={provenance} />
    </section>
    {source === 'live' && <section>
      <h3>Time per join</h3>
      <StepBars steps={steps} />
      {explanation.livePairsEqualRecorded !== undefined && <p className="demo-muted">
        {explanation.livePairsEqualRecorded ? 'The live pairs equal the recorded, verified pairs.' : 'The live pairs differ from the recorded pairs.'}
      </p>}
    </section>}
    {backendMs !== undefined && <section>
      <h3>Backend overhead</h3>
      <p>Set operations in Python: <strong>{ms(backendMs)}</strong> <SourceTag source={{ kind: 'backend' }} /></p>
    </section>}
    {residents.length > 0 && <section>
      <h3>GPU memory</h3>
      <p>Resident datasets after the last join: <strong>{mib(Math.max(...residents))}</strong> <SourceTag source={provenance} /></p>
    </section>}
    {verifier && <section><h3>Independent check</h3>{verifier}</section>}
    {query && <section><QueryText sql={query.sql} /></section>}
    <section>
      <h3>Not reported yet</h3>
      <p className="demo-muted">The grid estimate, the table sizing, hash slots and load factor, raw hits and active
        edges per direction, phase times and reads, uploads and builds arrive with the worker's protocol v4.</p>
    </section>
  </div>
}
