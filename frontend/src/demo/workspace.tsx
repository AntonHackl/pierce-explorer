// The model workspace's shared pieces (DESIGN §3): the left dock's links, the floor rail, the phone's bottom sheets and
// their modal behaviour. Fire check, Move & recheck and the IFC pilot use the same ones.
import { useEffect, useId, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode, RefObject } from 'react'
import { floorLabel, floorShort } from '../ifcModel'
import type { Floor } from '../ifcModel'
import { InfoTip, rovingKeys, useRovingList } from './kit'
import type { DockLink, FloorCounts } from './tab'
import { Icon } from '../icons'

/** A floor's name in selects and labels: the two storeys numbered −1 get their words. */
export function floorName(floor: Floor) {
  const label = floorLabel(floor)
  return label === 'Foundation' ? 'Foundation (F)' : label === 'Floor −1' ? 'Basement (−1)' : label
}

/** Phones, small tablets and short windows: one column that scrolls, with bottom sheets instead of docks. */
export function useCompact() {
  const query = '(max-width: 899px), (max-height: 619px)'
  const [compact, setCompact] = useState(() => window.matchMedia(query).matches)
  useEffect(() => {
    const list = window.matchMedia(query)
    const change = () => setCompact(list.matches)
    list.addEventListener('change', change)
    return () => list.removeEventListener('change', change)
  }, [])
  return compact
}

/** While a modal surface is open, everything outside it is inert (header and skip link included) and Tab wraps inside
 *  it; on close the page comes back as it was. */
export function useModal(surface: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const root = surface.current
    if (!root) return
    const made: Element[] = []
    for (let node: Element | null = root; node && node !== document.body; node = node.parentElement) {
      const parent: Element | null = node.parentElement
      if (!parent) break
      for (const sibling of [...parent.children]) {
        if (sibling === node || sibling.hasAttribute('inert') || sibling.tagName === 'SCRIPT') continue
        sibling.setAttribute('inert', '')
        made.push(sibling)
      }
    }
    return () => { for (const element of made) element.removeAttribute('inert') }
  }, [surface])
}

/** What Tab can reach inside a surface: enabled, shown, not inert, and in the tab order (a heading or a roving row at
 *  tabIndex −1 is not). */
export function tabbables(root: HTMLElement) {
  return [...root.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, summary, [tabindex]')]
    .filter(element => element.tabIndex >= 0 && !(element as HTMLButtonElement).disabled && element.getClientRects().length > 0
      && !element.closest('[inert]'))
}

/** Tab and Shift+Tab wrap inside a modal surface; from its heading (focused on opening) Shift+Tab goes to the last stop. */
export function wrapTab(event: ReactKeyboardEvent<HTMLElement>) {
  if (event.key !== 'Tab' || event.defaultPrevented) return
  const stops = tabbables(event.currentTarget)
  if (!stops.length) return
  const first = stops[0], last = stops[stops.length - 1]
  const active = document.activeElement as HTMLElement | null
  const inside = Boolean(active && event.currentTarget.contains(active))
  const atStop = active ? stops.indexOf(active) : -1
  if (inside && active && atStop < 0 && !active.matches('h2')) {
    // Focus on something that is not a stop (a list row other than the list's one stop): the next or previous stop in
    // page order, past the rest of its own list, wrapping at the ends.
    event.preventDefault()
    const list = active.closest('[data-roving]')
    const others = stops.filter(stop => !(list && list.contains(stop) && stop.matches('li > button')))
    const after = others.find(stop => active.compareDocumentPosition(stop) & Node.DOCUMENT_POSITION_FOLLOWING)
    const before = [...others].reverse().find(stop => active.compareDocumentPosition(stop) & Node.DOCUMENT_POSITION_PRECEDING)
    ;(event.shiftKey ? before ?? others[others.length - 1] ?? last : after ?? others[0] ?? first).focus()
    return
  }
  if (event.shiftKey && (!inside || active === first || atStop < 0)) { event.preventDefault(); last.focus() }
  else if (!event.shiftKey && (!inside || active === last)) { event.preventDefault(); first.focus() }
}

/** A bottom sheet on a phone: the left dock's controls, the floors or a dock. */
export function Sheet({ title, scope, onClose, children, liveSlot, kind }: { title: string; scope?: string; onClose: () => void; children: ReactNode
  /** Receives the sheet's slot for the answer's live regions (LiveHost). */
  liveSlot?: (element: HTMLElement | null) => void
  /** Which panel the sheet shows, for styling. */
  kind?: string }) {
  const heading = useRef<HTMLHeadingElement>(null)
  const sheet = useRef<HTMLElement>(null)
  const id = useId()
  useEffect(() => { heading.current?.focus({ preventScroll: true }) }, [])
  useModal(sheet)
  return <div className="demo-sheet-backdrop" onClick={event => { if (event.target === event.currentTarget) onClose() }}>
    <section className="demo-side demo-sheet" data-kind={kind} role="dialog" aria-modal="true" aria-labelledby={id} ref={sheet}
      onKeyDown={event => {
        wrapTab(event)
        // Escape closes the sheet from any control in it, a checkbox or a select included, once the control is done.
        if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); event.stopPropagation(); onClose() }
      }}>
      <header className="demo-side-head">
        <div className="demo-side-title">
          <h2 id={id} ref={heading} tabIndex={-1}>{title}</h2>
          {scope && <p className="demo-side-scope">{scope}</p>}
        </div>
        <button type="button" className="pe-btn" data-variant="plain" data-icon-only aria-label={'Close ' + title} onClick={onClose}><Icon name="close" /></button>
      </header>
      <div className="demo-side-body" onKeyDown={rovingKeys}>{children}</div>
      {liveSlot && <div className="demo-live-slot" ref={liveSlot} />}
    </section>
  </div>
}

/** The left dock's foot: its links (Query steps, GPU memory, …) and the source switch. `open` names the link whose
 *  dock is open. */
export function DockFoot({ links, open, source }: { links: DockLink[]; open: string | null; source?: ReactNode }) {
  return <div className="demo-dock-foot">
    <ul className="demo-dock-links">{links.map(link => <li key={link.key}>
      <button type="button" className="demo-dock-link" aria-expanded={open === link.key || (link.key === 'steps' && open === 'explain')} onClick={link.onOpen}
        disabled={link.disabled}>
        <Icon name={link.icon} /><span className="demo-dock-link-label">{link.label}</span>
        {link.value !== undefined && <span className="demo-dock-link-value">{link.value}</span>}<Icon name="chevronRight" size={16} />
      </button>
    </li>)}</ul>
    {source && <div className="demo-dock-source">{source}</div>}
  </div>
}

/** The floor rail (DESIGN §3): All floors, then 17 down to −1, each with its exact share of the page's findings. A
 *  click shows only that floor; clicking it again restores All floors. */
export function FloorRail({ floors, floor, counts, onFloor, note, headless = false, marked, markLabel }: {
  floors: Floor[]; floor: number | null; counts: FloorCounts | null; onFloor: (floor: number | null) => void
  /** Why there is nothing to count, e.g. "Choose a service to see counts". */
  note?: string
  /** In a sheet that already says "Floors": no second heading. */
  headless?: boolean
  /** Floors to mark apart from the selection (IFC: the floors the inspected crossing touches), and what the mark means. */
  marked?: number[]; markLabel?: string
}) {
  const max = Math.max(1, ...(counts?.counts ?? []))
  const number = (value: number) => value.toLocaleString('en-US')
  const list = useRef<HTMLOListElement>(null)
  useRovingList(list)
  // Counts need the whole building's answer: with a floor shown and the question changed, they are unavailable.
  const missing = counts === null
  const unit = note ?? (counts ? counts.unit ?? counts.what[0].toUpperCase() + counts.what.slice(1) : floor !== null ? 'Counts need all floors' : 'Counting…')
  const marks = marked && marked.length > 0 ? marked : null
  return <nav className="demo-floor" aria-labelledby={headless ? undefined : 'demo-floor-title'} aria-label={headless ? 'Floors' : undefined}
    data-missing={missing || undefined} data-stale={counts?.stale || undefined} data-headless={headless || undefined}>
    <div className="demo-floor-head">
      {!headless && <h2 id="demo-floor-title">Floors</h2>}
      <InfoTip label="Floors" side="left"><span className="fire-info-line">A click shows only that floor; click it again for all
        floors.{counts ? ` Each count: ${counts.what}, by ${counts.by}.` : ''} F is the foundation, −1 the basement.</span>
        {markLabel && <span className="fire-info-line">A dot beside a floor: {markLabel}.</span>}</InfoTip>
    </div>
    <p className="demo-floor-unit">{unit}</p>
    <button type="button" className="demo-floor-all" aria-pressed={floor === null} onClick={() => onFloor(null)}>
      <span>All floors</span><span className="pe-num">{counts ? number(counts.total) : '—'}</span>
    </button>
    <ol onKeyDown={rovingKeys} ref={list} data-roving>
      {floors.map((item, index) => ({ item, index })).reverse().map(({ item, index }) => {
        const value = counts?.counts[index] ?? 0
        const label = floorShort(item, index)
        const mark = marks?.includes(index) ?? false
        return <li key={index}>
          <button type="button" aria-pressed={floor === index} onClick={() => onFloor(floor === index ? null : index)} data-marked={mark || undefined}
            aria-label={`${floorName(item)} · ${counts ? number(value) + ' ' + (value === 1 && counts.one ? counts.one : counts.what) + ' · assigned by ' + counts.by : note ?? 'count unavailable'}`
              + (item.name && item.name !== floorLabel(item) ? ` · storey ${item.name.trim()}` : '') + ` · at ${item.elevation.toFixed(1)} m`
              + (mark && markLabel ? ' · ' + markLabel : '')}
            title={floorName(item) + ` · storey ${item.name.trim()} at ${item.elevation.toFixed(1)} m` + (counts ? ` · ${number(value)} ${value === 1 && counts.one ? counts.one : counts.what}. A finding’s floor: ${counts.by}.` : '')
              + (mark && markLabel ? ` · ${markLabel[0].toUpperCase() + markLabel.slice(1)}.` : '')}>
            <span className="demo-floor-label">{mark && <span className="demo-floor-mark" aria-hidden="true" />}{label === '-1' ? '−1' : label}</span>
            <span className="demo-floor-bar"><i style={{ width: counts && value ? 100 * value / max + '%' : 0 }} data-some={value > 0 || undefined} /></span>
            <span className="demo-floor-count pe-num">{counts ? number(value) : '—'}</span>
            <span className="demo-floor-check" aria-hidden="true">{floor === index && <Icon name="check" size={14} />}</span>
          </button>
        </li>
      })}
    </ol>
    {missing && floor !== null && !note && <button type="button" className="demo-floor-refresh" onClick={() => onFloor(null)}>All floors to refresh counts</button>}
    <p className="demo-floor-foot"><span><b>F</b> Foundation</span><span><b>−1</b> Basement</span>
      {marks && markLabel && <span className="demo-floor-foot-mark"><span className="demo-floor-mark" aria-hidden="true" />{markLabel[0].toUpperCase() + markLabel.slice(1)}</span>}</p>
  </nav>
}
