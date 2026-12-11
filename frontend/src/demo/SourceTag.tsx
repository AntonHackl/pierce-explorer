import type { ReactNode } from 'react'

/**
 * Where a number comes from (plan D8). Every number on screen carries one of these:
 * a live Pierce run, a recorded Pierce run (with its date), a recorded baseline, the backend's own set
 * operations in this request, or a value the browser derived.
 */
export type Provenance =
  | { kind: 'live' }
  | { kind: 'recorded'; date: string }
  | { kind: 'baseline'; system: string; date: string }
  | { kind: 'backend' }
  | { kind: 'browser'; what: string }

export function provenanceText(source: Provenance) {
  switch (source.kind) {
    case 'live': return 'Pierce · live'
    case 'recorded': return 'Pierce · recorded ' + source.date
    case 'baseline': return source.system + ' · recorded ' + source.date
    case 'backend': return 'backend · this request'
    case 'browser': return 'computed in the browser: ' + source.what
  }
}

export function SourceTag({ source, children }: { source: Provenance; children?: ReactNode }) {
  return <span className="source-tag" data-kind={source.kind} title={provenanceText(source)}>
    {children ?? provenanceText(source)}
  </span>
}

/** A number with its source tag right after it. */
export function Sourced({ value, source }: { value: ReactNode; source: Provenance }) {
  return <span className="sourced">{value}<SourceTag source={source} /></span>
}

export const dateOf = (iso: string | undefined) => iso ? iso.slice(0, 10) : 'date unknown'
