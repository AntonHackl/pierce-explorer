// Shared building blocks of the overhauled demo (overhaul step 1). The rule for every tab: the 3D view carries the
// answer, at most ~60 words show before any click, and everything else (why, sources, caveats, footnotes, credits)
// sits behind an (i). Integrity rules stay: every number keeps a reachable source; live and recorded are never mixed
// in one ratio; placeholders never show a made-up number.
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Dispatch, KeyboardEvent as ReactKeyboardEvent, ReactNode, RefObject, SetStateAction } from 'react'
import type { Provenance } from './SourceTag'
import { provenanceText } from './SourceTag'
import { Icon } from '../icons'

/** An (i) button that opens a small popover with the details: why, sources, caveats, footnotes. The popover lives in
 *  an overlay layer (the open modal sheet, else the page), so no scrolling panel cuts it off: it opens beside or under
 *  its button, flips when there is no room and stays 12 px inside the window (DESIGN §3, info). Focus moves into it;
 *  Escape or Close returns focus to the button. */
export function InfoTip({ label = 'Details', heading, children, side = 'right', trigger, link = false, action }: {
  /** What the popover explains, read by screen readers and shown as its heading. */
  label?: string
  /** The popover's heading when it differs from the button's label (e.g. the link "View timing breakdown"). */
  heading?: string
  children: ReactNode
  /** Where the popover prefers to open relative to the button; `under` is below and left-aligned. */
  side?: 'right' | 'left' | 'below' | 'under'
  /** A labelled button (e.g. "Sixty5 ⓘ") instead of the bare (i). */
  trigger?: ReactNode
  /** A text link reading `label` with an arrow, instead of the bare (i). */
  link?: boolean
  /** A link at the popover's foot that closes it and opens something fuller (e.g. "About this data"). */
  action?: { label: string; onClick: () => void }
}) {
  const [host, setHost] = useState<HTMLElement | null>(null)
  const button = useRef<HTMLButtonElement>(null)
  const pop = useRef<HTMLDivElement>(null)
  const id = useId()
  const open = host !== null
  const close = useCallback((refocus: boolean) => {
    setHost(null)
    if (refocus) button.current?.focus()
  }, [])
  const toggle = () => setHost(current => current ? null
    : button.current?.closest<HTMLElement>('[aria-modal="true"]') ?? document.body)
  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => {
      const target = event.target as Node
      if (!pop.current?.contains(target) && !button.current?.contains(target)) close(false)
    }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.stopPropagation(); event.preventDefault(); close(true) } }
    window.addEventListener('pointerdown', outside)
    window.addEventListener('keydown', escape, true)
    return () => { window.removeEventListener('pointerdown', outside); window.removeEventListener('keydown', escape, true) }
  }, [open, close])
  useLayoutEffect(() => {
    if (!open) return
    const place = () => {
      const anchor = button.current?.getBoundingClientRect()
      const panel = pop.current
      if (!anchor || !panel) return
      const margin = 12, gap = 8
      const width = Math.min(344, document.documentElement.clientWidth - 2 * margin)
      const viewWidth = document.documentElement.clientWidth, viewHeight = window.innerHeight
      const maxHeight = Math.min(420, viewHeight - 32)
      panel.style.width = width + 'px'
      panel.style.maxHeight = maxHeight + 'px'
      const height = Math.min(panel.scrollHeight, maxHeight)
      let left: number, top: number
      if (side === 'left' || side === 'right') {
        const right = anchor.right + gap, leftSide = anchor.left - gap - width
        left = side === 'right' ? (right + width <= viewWidth - margin ? right : leftSide) : (leftSide >= margin ? leftSide : right)
        top = anchor.top - 6
      } else {
        left = side === 'under' ? anchor.left : anchor.left + anchor.width / 2 - width / 2
        top = anchor.bottom + gap
        if (top + height > viewHeight - margin && anchor.top - gap - height >= margin) top = anchor.top - gap - height
      }
      panel.style.left = Math.max(margin, Math.min(left, viewWidth - margin - width)) + 'px'
      panel.style.top = Math.max(margin, Math.min(top, viewHeight - margin - height)) + 'px'
    }
    place()
    pop.current?.focus({ preventScroll: true })
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => { window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true) }
  }, [open, side])
  // Tab past either end of the popover leaves it for its button.
  const keys = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Tab') return
    const focusable = [...event.currentTarget.querySelectorAll<HTMLElement>('button, a[href], summary')]
    const first = focusable[0], last = focusable[focusable.length - 1]
    const active = document.activeElement
    if ((event.shiftKey && (active === first || active === event.currentTarget)) || (!event.shiftKey && active === last)) {
      event.preventDefault()
      close(true)
    }
  }
  return <span className="demo-info" data-side={side}>
    {link
      ? <button type="button" ref={button} className="demo-link demo-info-link" aria-expanded={open} aria-controls={open ? id : undefined}
        onClick={toggle}>{label}<Icon name="arrowRight" size={15} /></button>
      : trigger
      ? <button type="button" ref={button} className="pe-btn demo-glass" data-size="compact" aria-expanded={open} aria-controls={open ? id : undefined}
        onClick={toggle}>{trigger}<Icon name="info" size={16} /></button>
      : <button type="button" ref={button} className="demo-info-button" aria-expanded={open} aria-controls={open ? id : undefined} aria-label={label}
        title={label} onClick={toggle}>i</button>}
    {host && createPortal(<div className="demo-info-pop" id={id} role="dialog" aria-label={heading ?? label} ref={pop} tabIndex={-1} onKeyDown={keys}>
      <div className="demo-info-head">
        <strong className="demo-info-title">{heading ?? label}</strong>
        <button type="button" className="demo-info-close" aria-label={'Close ' + (heading ?? label)} onClick={() => close(true)}><Icon name="close" size={16} /></button>
      </div>
      {children}
      {action && <button type="button" className="demo-link demo-info-action" onClick={() => { close(false); action.onClick() }}>
        {action.label}<Icon name="arrowRight" size={15} /></button>}
    </div>, host)}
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
  /** The words on its button, e.g. "Show faces". */
  action?: string
}

const planKind = { pierce: 'Pierce', backend: 'Server', 'outside-pierce': 'CPU', browser: 'Browser' } as const
const planKindTitle = {
  pierce: 'Pierce runs this join on the GPU', backend: 'The server filters the pairs Pierce returned',
  'outside-pierce': 'Computed outside Pierce', browser: 'The page filters the answer: Pierce does not run again',
} as const

/** The plan, one short line per step, read top to bottom: Pierce's joins carry a mark, the server's filters don't.
 *  A step can be picked to light up what it produced in the scene. */
export function PlanStrip({ items, active, onPick, label = 'Plan', disabled = false }: {
  items: PlanItem[]; active?: string | null; onPick?: (key: string | null) => void; label?: string
  /** The answer is for an earlier question: its steps can't light anything up. */
  disabled?: boolean
}) {
  return <ol className="demo-plan" aria-label={label}>
    {items.map(item => <li key={item.key} data-kind={item.kind} data-active={active === item.key || undefined} title={item.title}>
      <span className="demo-plan-kind" data-kind={item.kind} title={planKindTitle[item.kind]}>{planKind[item.kind]}</span>
      <span className="demo-plan-body">
        {item.value != null && <strong className="demo-plan-value">{item.value}</strong>} <span className="demo-plan-label">{item.label}</span>
        {item.mark}
      </span>
      {onPick && item.pickable !== false && item.action && <button type="button" className="pe-btn demo-plan-show" data-size="compact"
        aria-pressed={active === item.key} disabled={disabled} onClick={() => onPick(active === item.key ? null : item.key)}>
        {active === item.key && <Icon name="check" size={15} />}{item.action}</button>}
    </li>)}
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

const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
/** "2026-12-15" → "15 Dec 2026", read as a calendar date (no time zone shift); anything else stays as it is. */
export function formatDay(iso: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso)
  return match ? `${Number(match[3])} ${months[Number(match[2]) - 1]} ${match[1]}` : iso === 'date unknown' ? 'Date unknown' : iso
}

/** Where a result comes from, in words: "Recorded · 15 Dec 2026", "Pierce · Live", "Face · Recorded · 11 Dec 2026". */
export function sourceWords(source: Provenance) {
  switch (source.kind) {
    case 'live': return 'Pierce · Live'
    case 'recorded': return 'Recorded · ' + formatDay(source.date)
    case 'baseline': return source.system + ' · Recorded · ' + formatDay(source.date)
    case 'backend': return 'Server · This request'
    case 'browser': return 'Browser · ' + source.what
  }
}

/** The source of a panel's numbers as a labelled line with a clock. */
export function SourceLabel({ source, className = '' }: { source: Provenance; className?: string }) {
  return <span className={'pe-source ' + className} data-kind={source.kind} title={provenanceText(source)}>
    <Icon name="clock" size={15} />{sourceWords(source)}
  </span>
}

/** Where the answer's live regions go while a modal sheet covers the page (its background is inert, so regions left
 *  in the strip would be hidden): a slot in that sheet. Null: they stay in the strip. */
export const LiveHost = createContext<HTMLElement | null>(null)

/** The answer strip above the 3D view (DESIGN §3): where the numbers come from, the number with its scope, the check
 *  or timing, and the actions. It keeps its height whether the answer is pending, zero or failed. */
export function AnswerStrip({ source, onSource, sourceTitle = 'Where this answer comes from: open Explain', note, value, noun, scope, detail, actions, state = 'ready', announce, alert }: {
  /** Opens the answer's provenance (Explain → Timing). */
  source?: Provenance | null; onSource?: () => void
  /** The source button's tooltip: what it opens. */
  sourceTitle?: string
  /** Stands in the source's line when there is no source, e.g. "Previous result · All floors". */
  note?: ReactNode
  value: ReactNode; noun: ReactNode
  /** The active scope after the noun, e.g. "· 20 min · Floor 17". */
  scope?: ReactNode
  /** Third line: validation, timing or change counts. */
  detail?: ReactNode
  /** Up to three buttons: one primary, two secondary. */
  actions?: ReactNode
  state?: 'ready' | 'pending' | 'empty' | 'error'
  /** The settled answer in words, announced once to screen readers. */
  announce?: string
  /** A failure beside the answer (e.g. its list could not be loaded), said once and assertively; the answer's own
   *  words stay in `announce`. */
  alert?: string
}) {
  const host = useContext(LiveHost)
  // Polite: the answer; assertive: a failure beside it. A status made assertive, not role=alert: moving into a sheet
  // (or back) mounts the regions with their text, and only a change is announced, so an old failure is not said again.
  const regions = <>
    <p className="pe-sr" role="status" aria-atomic="true">{state === 'pending' ? '' : announce ?? ''}</p>
    <p className="pe-sr demo-live-alert" role="status" aria-live="assertive" aria-atomic="true">{alert ?? ''}</p>
  </>
  const live = host ? createPortal(regions, host) : regions
  return <section className="demo-strip" aria-label="Answer" aria-busy={state === 'pending' || undefined} data-state={state}>
    <div className="demo-strip-text">
      {source && (onSource
        ? <button type="button" className="demo-strip-source" onClick={onSource} title={sourceTitle}>
          <SourceLabel source={source} /></button>
        : <SourceLabel source={source} className="demo-strip-source" />)}
      {!source && note}
      <p className="demo-strip-answer"><strong className="demo-strip-value pe-num">{value}</strong>
        <span className="demo-strip-noun">{noun}</span>{scope && <span className="demo-strip-scope">{scope}</span>}</p>
      {detail && <div className="demo-strip-detail">{detail}</div>}
    </div>
    {actions && <div className="demo-strip-actions">{actions}</div>}
    {live}
  </section>
}

/** Arrow keys move focus through a list's rows (Up/Down, Home/End); Enter and Space use the native button. Put it on
 *  an ancestor: `onKeyDown={rovingKeys}`. The rows are the `li > button`s of the nearest `[data-roving]` list around
 *  the focused row, so a hidden list or another list in the same panel is never reached. */
export function rovingKeys(event: ReactKeyboardEvent<HTMLElement>) {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || event.altKey || event.ctrlKey || event.metaKey) return
  const target = event.target as HTMLElement
  if (target.tagName !== 'BUTTON' || !target.matches('li > button')) return
  const scope = target.closest<HTMLElement>('[data-roving]') ?? event.currentTarget
  const buttons = [...scope.querySelectorAll<HTMLButtonElement>('li > button:not(:disabled)')].filter(button => button.getClientRects().length > 0)
  const index = buttons.indexOf(target as HTMLButtonElement)
  if (index < 0) return
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
    : Math.min(buttons.length - 1, Math.max(0, index + (event.key === 'ArrowDown' ? 1 : -1)))
  event.preventDefault()
  buttons[next].focus({ preventScroll: true })
  buttons[next].scrollIntoView({ block: 'nearest' })
  revealBelowHeading(buttons[next])
}

/** The nearest scrolling ancestor. */
function scrollParent(element: HTMLElement) {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY
    if ((overflow === 'auto' || overflow === 'scroll') && node.scrollHeight > node.clientHeight) return node
  }
  return null
}

/** A sticky group heading must not cover the focused row: scroll it down below the heading (plus 4 px). */
export function revealBelowHeading(row: HTMLElement) {
  const head = row.closest('section')?.querySelector<HTMLElement>('.demo-group-head')
  const scroller = scrollParent(row)
  if (!head || !scroller) return
  const clear = head.getBoundingClientRect().bottom + 4 - row.getBoundingClientRect().top
  if (clear > 0) scroller.scrollTop -= clear
}

/** How many rows a paged list shows, kept by the tab rather than the list: the list is mounted again when its dock or
 *  sheet comes back (after an inspector, across the phone breakpoint) and keeps its pages. `kept` is the item last
 *  selected: the list shows its row once beyond the pages, also after the selection clears, so the way back to it
 *  stays. Back to one page, nothing kept, when `reset` changes. */
export type PageLimit = { limit: number; setLimit: Dispatch<SetStateAction<number>>; kept: string }
export function usePageLimit(step: number, reset: unknown[], selectedKey: string): PageLimit {
  const [limit, setLimit] = useState(step)
  const [kept, setKept] = useState('')
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { setLimit(step); setKept('') }, reset)
  useEffect(() => { if (selectedKey) setKept(selectedKey) }, [selectedKey])
  return { limit, setLimit, kept }
}

/** One tab stop per list (DESIGN §3, keys): the focused row, else the pressed one, else the first; the others are
 *  reached with the arrow keys (rovingKeys). Mark the list's container with `data-roving`. */
export function useRovingList(container: RefObject<HTMLElement | null>) {
  // The list may mount after the component (e.g. once its data loads): follow the ref's element.
  const [root, setRoot] = useState<HTMLElement | null>(null)
  useEffect(() => { if (container.current !== root) setRoot(container.current) })
  useEffect(() => {
    if (!root) return
    const rows = () => [...root.querySelectorAll<HTMLElement>('li > button')]
    let current: HTMLElement | null = null
    const settle = () => {
      const list = rows()
      if (!list.length) return
      // A row that already has focus (the dock focused it before this listener was attached) is the stop; else the
      // selected row, else the first.
      const active = document.activeElement as HTMLElement | null
      if (!current || !current.isConnected) current = (active && list.includes(active) ? active : null)
        ?? list.find(row => row.getAttribute('aria-pressed') === 'true') ?? list[0]
      for (const row of list) row.tabIndex = row === current ? 0 : -1
    }
    const onFocus = (event: FocusEvent) => {
      const row = event.target as HTMLElement
      if (!row.matches('li > button')) return
      current = row
      settle()
      requestAnimationFrame(() => revealBelowHeading(row))
    }
    // A new selection becomes the list's tab stop.
    const observer = new MutationObserver(records => {
      const pressed = records.find(record => record.type === 'attributes' && (record.target as HTMLElement).getAttribute('aria-pressed') === 'true')
      if (pressed) current = pressed.target as HTMLElement
      settle()
    })
    settle()
    observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-pressed'] })
    root.addEventListener('focusin', onFocus)
    return () => { observer.disconnect(); root.removeEventListener('focusin', onFocus) }
  }, [root])
}
