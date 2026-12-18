// The one header of every page: the brand, the three demo tasks, the Experiments menu and Shortcuts. Inside the demo
// the task links navigate client-side (the building and the GPU-resident data stay loaded); everywhere else they are
// plain links. Modified clicks (new tab, new window) always fall through to the browser.
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { FocusEvent as ReactFocusEvent, KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import { Icon } from './icons'

export const scenarios = [
  ['ask', 'Fire check'],
  ['what-if', 'Move & recheck'],
  ['paper-scale', 'At scale'],
] as const
export type Scenario = typeof scenarios[number][0]

export const experiments = [
  { id: 'ifc', path: '/experiments/ifc', label: 'IFC pilot', description: 'Surface crossings in Sixty5' },
  { id: 'scale', path: '/experiments/scale', label: 'Scale experiment', description: 'More objects or more complex meshes' },
] as const
export type ExperimentId = typeof experiments[number]['id']
export type RouteId = Scenario | ExperimentId

const titles: Record<RouteId, string> = {
  ask: 'Fire check', 'what-if': 'Move & recheck', 'paper-scale': 'At scale', ifc: 'IFC pilot', scale: 'Scale experiment',
}

/** "Fire check · Pierce Explorer"; null for a page outside the five. */
export function usePageTitle(route: RouteId | null, fallback = 'Page not found') {
  useEffect(() => {
    document.title = (route ? titles[route] : fallback) + ' · Pierce Explorer'
  }, [route, fallback])
}

/** True when a page's own shortcut must leave this key alone: typing, IME composition, a handled event, a key pressed
 *  in the header (its menus own their keys) or while a dialog is open. */
export function keyBelongsElsewhere(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return true
  const target = event.target
  if (target instanceof Element && target.closest('.pe-header, .pe-skip, dialog, input, select, textarea, [contenteditable="true"]')) return true
  return document.querySelector('dialog[open]') !== null
}

/** The skip link's destination: the page's visible answer (marked data-skip-target), else its h1, else main. */
function skipToContent(event: ReactMouseEvent) {
  event.preventDefault()
  const visible = (element: Element) => (element as HTMLElement).offsetParent !== null || element.getClientRects().length > 0
  const main = document.getElementById('main')
  const target = [...document.querySelectorAll<HTMLElement>('[data-skip-target]')].find(visible)
    ?? [...(main?.querySelectorAll<HTMLElement>('h1') ?? [])].find(visible) ?? main
  if (!target) return
  if (!target.hasAttribute('tabindex') && !target.matches('a[href], button, input, select, textarea')) target.tabIndex = -1
  target.focus()
  target.scrollIntoView?.({ block: 'nearest' })
}

const plainClick = (event: ReactMouseEvent) => event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey

/** A disclosure that closes on Escape (focus back on its trigger), on a click outside and when focus leaves it. */
function useDisclosure() {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false) }
    const history = () => setOpen(false)
    window.addEventListener('pointerdown', outside)
    window.addEventListener('popstate', history)
    return () => { window.removeEventListener('pointerdown', outside); window.removeEventListener('popstate', history) }
  }, [open])
  const onKeyDown = useCallback((event: ReactKeyboardEvent) => {
    if (event.key === 'Escape' && open) {
      // The page's own Escape (close a drawer, clear a selection) must not run as well.
      event.stopPropagation()
      setOpen(false)
      trigger.current?.focus()
    }
  }, [open])
  const onBlur = useCallback((event: ReactFocusEvent) => {
    if (!root.current?.contains(event.relatedTarget as Node | null)) setOpen(false)
  }, [])
  return { open, setOpen, root, trigger, onKeyDown, onBlur }
}

function Menu({ label, accessibleLabel, current, currentPage, children, className = '' }: {
  label: ReactNode; accessibleLabel: string
  /** Drawn as the current destination (the Experiments trigger on an experiment). */
  current: boolean
  /** The current page is one of the menu's links: while the menu is closed its trigger stands for it. */
  currentPage: boolean
  children: ReactNode; className?: string
}) {
  const { open, setOpen, root, trigger, onKeyDown, onBlur } = useDisclosure()
  const id = useId()
  // A link chosen in the panel: a client-side switch (its click was handled) closes the menu and keeps focus on the
  // trigger; a page load replaces everything anyway. Modified clicks are left to the browser.
  const onPanelClick = (event: ReactMouseEvent) => {
    if (!(event.target as Element).closest('a') || !event.defaultPrevented) return
    setOpen(false)
    trigger.current?.focus()
  }
  return <div className={'pe-menu ' + className} ref={root} onKeyDown={onKeyDown} onBlur={onBlur}>
    <button ref={trigger} type="button" className="pe-nav-link" aria-expanded={open} aria-controls={id}
      aria-label={accessibleLabel} aria-current={currentPage && !open ? 'page' : undefined} data-current={current || undefined}
      onClick={() => setOpen(value => !value)}>
      {label}<Icon name="chevronDown" size={15} />
    </button>
    <div className="pe-menu-panel" id={id} hidden={!open} onClick={onPanelClick}>{children}</div>
  </div>
}

type Props = {
  /** The page shown; null outside the five pages. */
  current: RouteId | null
  /** Inside the demo, switching tasks keeps the page (and the loaded building) alive. */
  onScenario?: (scenario: Scenario) => void
}

export function ExplorerHeader({ current, onScenario }: Props) {
  const [shortcuts, setShortcuts] = useState(false)
  /** Where focus goes when Shortcuts closes: the control it was opened from, or its menu's trigger if that link has
   *  since been hidden with its menu. */
  const returnTo = useRef<HTMLElement | null>(null)
  const openShortcuts = useCallback(() => {
    const active = document.activeElement as HTMLElement | null
    returnTo.current = active?.closest('.pe-menu')?.querySelector<HTMLElement>('button[aria-expanded]') ?? active
    setShortcuts(true)
  }, [])
  const closeShortcuts = useCallback(() => {
    setShortcuts(false)
    const target = returnTo.current
    // After the dialog's own focus restore, which lands on BODY when the opener has disappeared.
    if (target) requestAnimationFrame(() => { if (target.isConnected && target.getClientRects().length) target.focus() })
  }, [])
  const demoLink = (id: Scenario) => (event: ReactMouseEvent) => {
    if (!onScenario || !plainClick(event)) return
    event.preventDefault()
    onScenario(id)
  }
  const experiment = experiments.find(item => item.id === current)

  // "?" opens the shortcuts from anywhere outside a text field.
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== '?' || event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented) return
      const target = event.target as HTMLElement
      if (event.isComposing || target.closest('input, select, textarea, [contenteditable="true"], dialog')) return
      event.preventDefault()
      openShortcuts()
    }
    window.addEventListener('keydown', keydown)
    return () => window.removeEventListener('keydown', keydown)
  }, [openShortcuts])

  return <>
    <a className="pe-skip" href="#main" onClick={skipToContent}>Skip to content</a>
    <header className="pe-header">
      <a className="pe-brand" href="/demo/ask" onClick={demoLink('ask')} aria-label="Pierce Explorer, home">
        {/* The mark (icons.tsx: BrandMark) is off for now. */}
        <span>Pierce</span><span className="pe-brand-sub">Explorer</span>
      </a>
      <nav className="pe-nav" aria-label="Pages">
        <ul>
          {scenarios.map(([id, label]) => <li key={id}>
            <a className="pe-nav-link" href={'/demo/' + id} aria-current={current === id ? 'page' : undefined} onClick={demoLink(id)}>{label}</a>
          </li>)}
        </ul>
        <span className="pe-nav-divider" aria-hidden="true" />
        <Menu label={experiment?.label ?? 'Experiments'} accessibleLabel={experiment ? `Experiments: ${experiment.label}` : 'Experiments'}
          current={Boolean(experiment)} currentPage={Boolean(experiment)}>
          <ul>{experiments.map(item => <li key={item.id}>
            <a className="pe-menu-link" href={item.path} aria-current={current === item.id ? 'page' : undefined}>
              <strong>{item.label}</strong><span>{item.description}</span>
            </a>
          </li>)}</ul>
        </Menu>
      </nav>
      <nav className="pe-pages" aria-label="Pages menu">
        <Menu label={current ? titles[current] : 'Pages'} accessibleLabel={'Pages' + (current ? ': ' + titles[current] : '')} current={false}
          currentPage={current !== null}>
          <div className="pe-menu-group">
            <p className="pe-menu-group-title">Demo</p>
            <ul>{scenarios.map(([id, label]) => <li key={id}>
              <a className="pe-menu-link" data-compact href={'/demo/' + id} aria-current={current === id ? 'page' : undefined}
                onClick={demoLink(id)}><strong>{label}</strong></a>
            </li>)}</ul>
          </div>
          <div className="pe-menu-group">
            <p className="pe-menu-group-title">Experiments</p>
            <ul>{experiments.map(item => <li key={item.id}>
              <a className="pe-menu-link" href={item.path} aria-current={current === item.id ? 'page' : undefined}>
                <strong>{item.label}</strong><span>{item.description}</span>
              </a>
            </li>)}</ul>
          </div>
        </Menu>
      </nav>
      <div className="pe-header-tools">
        <button type="button" className="pe-btn" data-variant="plain" onClick={openShortcuts} aria-haspopup="dialog"
          title="Keyboard shortcuts (?)">
          <Icon name="keyboard" /><span className="pe-shortcuts-label">Shortcuts</span>
        </button>
      </div>
    </header>
    <Shortcuts route={current} open={shortcuts} onClose={closeShortcuts} />
  </>
}

type Shortcut = { keys: string[]; what: string }
const common: Shortcut[] = [
  { keys: ['?'], what: 'Show these shortcuts' }, { keys: ['Esc'], what: 'Close this dialog' },
  { keys: ['Tab'], what: 'Move through the controls in order' },
]
const shortcutsFor: Record<RouteId, { title: string; list: Shortcut[] }[]> = {
  ask: [{ title: 'Findings', list: [
    { keys: ['←', '→'], what: 'Previous or next finding' },
    { keys: ['↑', '↓'], what: 'Previous or next finding while the list is open' },
    { keys: ['Esc'], what: 'Close the panel, then clear the selection' },
  ] }, { title: 'View', list: [{ keys: ['F'], what: 'Fit the building in the view' }] }],
  'what-if': [{ title: 'Moving', list: [
    { keys: ['←', '→'], what: 'Move to the previous or next offset' },
    { keys: ['Esc'], what: 'Close the panel, then clear the selection' },
  ] }, { title: 'View', list: [{ keys: ['F'], what: 'Fit the building in the view' }] }],
  'paper-scale': [],
  ifc: [{ title: 'Crossings', list: [
    { keys: ['←', '→'], what: 'Previous or next crossing' },
    { keys: ['Esc'], what: 'Close the panel, then clear the selection' },
  ] }, { title: 'View', list: [{ keys: ['F'], what: 'Fit the building in the view' }] }],
  scale: [],
}

function Shortcuts({ route, open, onClose }: { route: RouteId | null; open: boolean; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  useEffect(() => {
    const element = dialog.current
    if (!element) return
    if (open && !element.open) element.showModal()
    if (!open && element.open) element.close()
  }, [open])
  const groups = route ? shortcutsFor[route] : []
  return <dialog ref={dialog} className="pe-dialog" aria-labelledby={titleId} onClose={onClose}
    onClick={event => { if (event.target === dialog.current) onClose() }}>
    <div className="pe-dialog-head">
      <h2 id={titleId}>Keyboard shortcuts</h2>
      <button type="button" className="pe-btn" data-variant="plain" data-icon-only aria-label="Close" onClick={onClose}><Icon name="close" /></button>
    </div>
    <div className="pe-dialog-body">
      {groups.map(group => <section key={group.title}>
        <h3>{group.title}</h3>
        <ShortcutList list={group.list} />
      </section>)}
      <h3>Everywhere</h3>
      <ShortcutList list={common} />
      {!groups.length && <p className="pe-dialog-note">This page has no additional shortcuts.</p>}
      <p className="pe-dialog-note">Shortcuts pause while you type in a field.</p>
    </div>
  </dialog>
}

function ShortcutList({ list }: { list: Shortcut[] }) {
  return <dl className="pe-shortcuts">
    {list.map(item => <div key={item.what} style={{ display: 'contents' }}>
      <dt>{item.keys.map(key => <kbd key={key} className="pe-key">{key}</kbd>)}</dt>
      <dd>{item.what}</dd>
    </div>)}
  </dl>
}

/** The page's eyebrow, title and question, at the top of its panel. */
export function PageIntro({ eyebrow, title, question, id }: { eyebrow?: ReactNode; title: string; question?: ReactNode; id?: string }) {
  return <div className="pe-intro">
    {eyebrow && <p className="pe-eyebrow">{eyebrow}</p>}
    <h1 className="pe-title" id={id}>{title}</h1>
    {question && <p className="pe-question">{question}</p>}
  </div>
}
