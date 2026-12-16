// Shared building blocks of the overhauled demo (overhaul step 1). The rule for every tab: the 3D view carries the
// answer, at most ~60 words show before any click, and everything else (why, sources, caveats, footnotes, credits)
// sits behind an (i). Integrity rules stay: every number keeps a reachable source; live and recorded are never mixed
// in one ratio; placeholders never show a made-up number.
import { useEffect, useId, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { Provenance } from './SourceTag'
import { provenanceText } from './SourceTag'

/** An (i) button that opens a small popover with the details: why, sources, caveats, footnotes. */
export function InfoTip({ label = 'Details', children, side = 'right' }: {
  /** What the popover explains, read by screen readers and shown as its heading. */
  label?: string
  children: ReactNode
  /** Where the popover opens relative to the button. */
  side?: 'right' | 'left' | 'below'
}) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLSpanElement>(null)
  const id = useId()
  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false) }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.stopPropagation(); setOpen(false) } }
    window.addEventListener('pointerdown', outside)
    window.addEventListener('keydown', escape, true)
    return () => { window.removeEventListener('pointerdown', outside); window.removeEventListener('keydown', escape, true) }
  }, [open])
  return <span className="demo-info" ref={root} data-side={side}>
    <button type="button" className="demo-info-button" aria-expanded={open} aria-controls={id} aria-label={label}
      title={label} onClick={() => setOpen(value => !value)}>i</button>
    {open && <span className="demo-info-pop" id={id} role="dialog" aria-label={label}>
      <strong className="demo-info-title">{label}</strong>
      {children}
    </span>}
  </span>
}

/** Where a panel's numbers come from, as one small dot: live (accent), recorded (grey), baseline, backend, browser.
 *  Hover shows the full source; use one per panel, and one per number only where a panel mixes sources. */
export function SourceDot({ source, label }: { source: Provenance; label?: boolean }) {
  const text = provenanceText(source)
  return <span className="source-dot" data-kind={source.kind} title={text}>
    <i aria-hidden="true" />{label ? <span>{source.kind === 'live' ? 'live' : source.kind === 'recorded' ? 'recorded' : text}</span>
      : <span className="demo-sr">{text}</span>}
  </span>
}

/** The answer, drawn on top of the 3D view: one big number, a few words, its source, and an optional (i). */
export function Answer({ value, words, source, sub, info, pending, children }: {
  value: ReactNode
  words: ReactNode
  source?: Provenance
  /** One short secondary line, e.g. the time. */
  sub?: ReactNode
  info?: ReactNode
  pending?: boolean
  /** Actions under the answer (e.g. "Show the list"). */
  children?: ReactNode
}) {
  return <section className="demo-answer" aria-live="polite" aria-busy={pending || undefined} data-pending={pending || undefined}>
    <p className="demo-answer-main"><strong>{value}</strong> <span>{words}</span>
      {source && <SourceDot source={source} />}
      {info && <InfoTip label="About this answer">{info}</InfoTip>}
    </p>
    {sub && <p className="demo-answer-sub">{sub}</p>}
    {children && <div className="demo-answer-actions">{children}</div>}
  </section>
}

/** One step of a plan: a Pierce join (GPU) or a backend set operation on the pairs Pierce returned. */
export type PlanItem = {
  /** 'browser': a filter the page applies to the answer (the rating key), after Pierce and the server. */
  key: string; kind: 'pierce' | 'backend' | 'outside-pierce' | 'browser'
  /** Replaces the kind's mark, e.g. the rating's colour dot. */
  mark?: ReactNode
  /** The number the step produced, shown first. */
  value?: ReactNode
  /** What that number counts, in plain words. */
  label: ReactNode
  /** Hover text, e.g. the step's full label. */
  title?: string
  /** False when the response doesn't carry what this step produced: then it can't light anything up. */
  pickable?: boolean
}

const planKind = { pierce: 'Pierce', backend: '', 'outside-pierce': 'CPU', browser: '' } as const
const planKindTitle = {
  pierce: 'Pierce runs this join on the GPU', backend: 'The server filters the pairs Pierce returned',
  'outside-pierce': 'Computed outside Pierce', browser: 'The page filters the answer: Pierce does not run again',
} as const

/** The plan, one short line per step, read top to bottom: Pierce's joins carry a mark, the server's filters don't.
 *  A step can be picked to light up what it produced in the scene. */
export function PlanStrip({ items, active, onPick, label = 'Plan' }: {
  items: PlanItem[]; active?: string | null; onPick?: (key: string | null) => void; label?: string
}) {
  return <ol className="demo-plan" aria-label={label}>
    {items.map(item => {
      const body = <>
        <span className="demo-plan-kind" data-kind={item.kind} title={planKindTitle[item.kind]}>{item.mark ?? planKind[item.kind]}</span>
        {item.value != null && <strong className="demo-plan-value">{item.value}</strong>}
        <span className="demo-plan-label">{item.label}</span>
      </>
      return <li key={item.key} data-kind={item.kind} data-active={active === item.key || undefined} title={item.title}>
        {onPick && item.pickable !== false ? <button type="button" aria-pressed={active === item.key} onClick={() => onPick(active === item.key ? null : item.key)}>{body}</button>
          : <span className="demo-plan-step">{body}</span>}
      </li>
    })}
  </ol>
}

/** A short caption: one line on screen, the rest behind an (i). */
export function Caption({ children, info, infoLabel }: { children: ReactNode; info?: ReactNode; infoLabel?: string }) {
  return <p className="demo-caption">{children}{info && <> <InfoTip label={infoLabel}>{info}</InfoTip></>}</p>
}

/** Stands where a number has no recording for the current choice (the recordings cover the default questions
 *  and the slider presets). Never shows a value. */
export function Placeholder({ what, children }: { what: string; children?: ReactNode }) {
  return <span className="demo-placeholder" title={'No recording for this choice: ' + what + '. Live runs it.'}>
    <span>Not recorded</span>{children ?? <small>{what}</small>}
  </span>
}
