// The IFC pilot's panels on the shared model workspace (DESIGN "IFC pilot"): the clash matrix, the lens and the run
// controls in the left dock; Layers in the scene tools; the inspector, the crossing list and About this data in the
// right-hand dock.
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { DirectionCounts } from './ifcCrossing'
import type { Bundle, CellId, CompareStep, Crossing, DirectionFilter, Discipline, Floor, Lens, Point } from './ifcModel'
import { cellId, directionColor, floorLabel, labels, layerColors, showsDirections, signalColors } from './ifcModel'
import { cellName, ms } from './IfcLive'
import type { LiveRun, MatrixRun } from './IfcLive'
import { PairWork, droppedColor } from './IfcCompare'
import type { PairRow } from './ifcPairHits'
import { BenchSegmented } from './benchmark/Benchmark'
import { InfoTip, useRovingList } from './demo/kit'
import { Icon } from './icons'

export const lensColors = { crossing: signalColors.crossing, candidate: signalColors.candidate, confirmed: signalColors.crossing, pending: signalColors.pending, dropped: droppedColor }
/** Numbers in English format, like the demo's other pages. */
const fmt = (value: number) => value.toLocaleString('en-US')
/** The matrix's visible headings; the full names stay in the accessible text. */
const short: Record<Discipline, string> = { structure: 'Structure', architecture: 'Arch.', ventilation: 'Vent.', plumbing: 'Plumb.', electrical: 'Elec.' }

export type CellStats = { crossings: number }
export type Busy = false | 'join' | 'matrix' | 'unload'

/** What the answer, the list, the rail and the key count in a lens: crossings, or TOUCH's candidates. */
export function lensNoun(lens: Lens, step: CompareStep, value: number) {
  const touch = lens === 'compare' && step !== 'pierce'
  return touch ? value === 1 ? 'candidate pair' : 'candidate pairs' : value === 1 ? 'crossing pair' : 'crossing pairs'
}

/** The clash matrix (DESIGN "IFC pilot"): a real table, nine cells in the upper triangle, each with its crossing pairs
 *  and median query time. Hovering or focusing a cell previews its two datasets in GPU memory; Enter or a click selects
 *  it. In the Compare lens the matrix folds into "Change cell · pair", which opens it again. */
export function MatrixPanel({ bundle, stats, live, recorded, active, busy, runningJoin, datasetHover, onCellHover, onSelect, folded, onFold, onAbout }: {
  bundle: Bundle; stats: Partial<Record<CellId, CellStats>>; live: Partial<Record<CellId, LiveRun>>; recorded?: MatrixRun
  active: CellId; busy: Busy; runningJoin?: CellId
  /** A dataset hovered in the GPU memory dock: the cells that use it are marked. */
  datasetHover?: Discipline
  onCellHover: (pair?: [Discipline, Discipline]) => void
  onSelect: (cell: CellId) => void
  /** Folded to its "Change cell" bar (Compare lens); `onFold` toggles it. Undefined: never folds. */
  folded?: boolean; onFold?: () => void
  /** Opens About this data from the matrix's (i). */
  onAbout: () => void
}) {
  const titleId = useId(), tableId = useId()
  const activeCell = bundle.cells.find(cell => cellId(cell.a, cell.b) === active) ?? bundle.cells[0]
  // Only the cells being timed wait for a new number: every cell for the matrix, one for a single join.
  const timing = (id: CellId) => busy === 'matrix' || (busy === 'join' && id === runningJoin)
  // Recorded query times (backend/ifc_timing.py) stand in for cells that have not run live in this session.
  const recordedMs = new Map(recorded?.cells.map(cell => [cellId(cell.a, cell.b), cell.queryExecutionMs]) ?? [])
  const order = bundle.disciplines
  const cells = new Map(bundle.cells.map(cell => [cellId(cell.a, cell.b), cell]))
  const peak = Math.max(1, ...Object.values(stats).map(value => value?.crossings ?? 0))
  const heading = (discipline: Discipline) => <span className="ifc-matrix-label"><i style={{ background: layerColors[discipline] }} />
    <span aria-hidden="true">{short[discipline]}</span><span className="pe-sr">{labels[discipline]}</span></span>
  // Arrow keys move between the cells (the empty lower triangle is skipped); the page's crossing keys stay out of it.
  const arrows = (event: ReactKeyboardEvent<HTMLTableElement>) => {
    const from = (event.target as HTMLElement).closest<HTMLButtonElement>('button.ifc-cell')
    const step = ({ ArrowRight: [0, 1], ArrowLeft: [0, -1], ArrowDown: [1, 0], ArrowUp: [-1, 0] } as Record<string, [number, number]>)[event.key]
    if (!from || !step) return
    event.preventDefault()
    const row = Number(from.dataset.row), column = Number(from.dataset.col)
    for (let k = 1; k < order.length; k++) {
      const next = event.currentTarget.querySelector<HTMLButtonElement>(`button.ifc-cell[data-row="${row + step[0] * k}"][data-col="${column + step[1] * k}"]`)
      if (next) { next.focus(); return }
    }
  }
  return <section className="ifc-matrix-panel" aria-labelledby={titleId}>
    <div className="ifc-section-head">
      <h2 className="ifc-section-title" id={titleId}>Clash matrix</h2>
      <InfoTip label="Clash matrix" side="right" action={{ label: 'About this data', onClick: onAbout }}>
        <p>Each cell joins two of the five discipline models of Sixty5 and counts the element pairs whose surfaces cross.
          The time under it is the median native query time.</p>
        <p>Structure × architecture is left out: after removing the architectural copies of structural elements, the two
          only touch face to face.</p>
        <p>The tint grows with the square root of a cell’s pairs. Arrow keys move between cells; Enter selects one.</p>
      </InfoTip>
      <span className="ifc-section-unit">Pairs · median query</span>
    </div>
    {onFold && <button type="button" className="ifc-matrix-change" aria-expanded={!folded} aria-controls={tableId} onClick={onFold}>
      <span className="ifc-matrix-change-label">{folded ? 'Change cell' : 'Hide matrix'}</span>
      <strong>{cellName(activeCell.a, activeCell.b)}</strong><Icon name="chevronDown" size={16} />
    </button>}
    <table className="ifc-matrix" id={tableId} hidden={folded} onKeyDown={arrows}>
      <caption className="pe-sr">Crossing pairs and median query time for each pair of disciplines. Select a cell to inspect its join.</caption>
      <colgroup><col className="ifc-matrix-rows" />{order.slice(1).map(discipline => <col key={discipline} />)}</colgroup>
      <thead><tr><td />{order.slice(1).map(discipline => <th key={discipline} scope="col">{heading(discipline)}</th>)}</tr></thead>
      <tbody>{order.slice(0, -1).map((row, rowIndex) => <tr key={row}>
        <th scope="row">{heading(row)}</th>
        {order.slice(1).map((column, columnIndex) => {
          if (columnIndex < rowIndex) return <td key={column} />
          const id = cellId(row, column)
          const cell = cells.get(id)
          if (!cell) return <td key={column}><span className="ifc-matrix-skip" role="img"
            aria-label={labels[row] + ' × ' + labels[column].toLowerCase() + ': not joined. Architecture repeats the structural fabric, so this pair only finds duplicates.'}
            title="Architecture repeats the structural fabric, so this pair only finds duplicates.">—</span></td>
          const value = stats[id]
          const run = live[id]
          const time = timing(id) ? undefined : run ? run.queryExecutionMs : recordedMs.get(id)
          const timeWords = timing(id) ? 'timing now' : run ? 'live median ' + ms(run.queryExecutionMs)
            : recordedMs.has(id) ? 'recorded median ' + ms(recordedMs.get(id)!) : 'not timed yet'
          return <td key={column}>
            <button type="button" className="ifc-cell" aria-pressed={active === id} onClick={() => onSelect(id)}
              data-row={rowIndex} data-col={columnIndex}
              data-uses={datasetHover && (row === datasetHover || column === datasetHover) ? '' : undefined}
              data-skips={datasetHover && row !== datasetHover && column !== datasetHover ? '' : undefined}
              onMouseEnter={() => onCellHover([row, column])} onMouseLeave={() => onCellHover(undefined)}
              onFocus={() => onCellHover([row, column])} onBlur={() => onCellHover(undefined)}
              title={cellName(row, column) + (value ? ': ' + fmt(value.crossings) + ' crossing pairs' : '') + ' · ' + timeWords}
              style={{ '--heat': value ? Math.sqrt(value.crossings / peak).toFixed(3) : 0 } as CSSProperties}>
              <span className="pe-sr">{cellName(row, column)}: </span>
              <strong className="pe-num">{value ? fmt(value.crossings) : '…'}</strong>
              <span className="pe-sr"> crossing pairs, {timeWords}</span>
              <small className="pe-num" aria-hidden="true" data-source={run ? 'live' : undefined}>{timing(id) ? '…' : time !== undefined ? ms(time) : '–'}</small>
              {active === id && <span className="ifc-cell-check" aria-hidden="true"><Icon name="check" size={12} /></span>}
            </button>
          </td>
        })}
      </tr>)}</tbody>
    </table>
  </section>
}

/** Progress of measuring each crossing's direction in the 3D view, wherever directions are shown. */
export function DirectionStatus({ measured, total, unavailable }: { measured: number; total: number; unavailable: boolean }) {
  return unavailable ? <p className="ifc-muted">Directions need the 3D view, which is unavailable.</p>
    : measured < total ? <div className="ifc-progress" role="status">
      <span>Measuring directions · {fmt(measured)} / {fmt(total)}</span>
      <div><i style={{ width: 100 * measured / Math.max(total, 1) + '%' }} /></div>
    </div> : null
}

/** Crossings / Directions / Compare, right under the matrix, and what each lens shows. */
export function LensControls({ lens, cell, onLens, direction, onDirection, directionStatus, compare }: {
  lens: Lens; cell: [Discipline, Discipline]; onLens: (lens: Lens) => void
  direction: DirectionFilter; onDirection: (filter: DirectionFilter) => void
  /** A DirectionStatus, shared with the compare lens. */
  directionStatus: ReactNode
  /** The compare lens's content: TOUCH and Pierce on this cell. */
  compare: ReactNode
}) {
  const [a, b] = cell
  return <section className="ifc-lens" aria-label="Lens">
    <BenchSegmented label="Lens" value={lens} onChange={onLens} options={[
      { value: 'crossings', label: 'Crossings' },
      { value: 'directions', label: 'Directions' },
      { value: 'compare', label: 'Compare', name: 'Compare: how TOUCH and Pierce spend their work on this join' },
    ]} />
    {lens === 'directions' && <>
      <p className="ifc-lens-copy">Which mesh pierces which? Pierce shoots each mesh’s edges against the other’s faces.</p>
      <BenchSegmented label="Direction" value={direction} onChange={onDirection} options={[
        { value: 'both', label: 'Both' },
        { value: 'forward', label: <><i style={{ background: directionColor([a, b], 'forward') }} />{short[a] === 'Structure' ? 'Struct.' : short[a]} edges</>,
          name: labels[a] + ' edges through ' + labels[b].toLowerCase() + ' faces' },
        { value: 'reverse', label: <><i style={{ background: directionColor([a, b], 'reverse') }} />{short[b]} edges</>,
          name: labels[b] + ' edges through ' + labels[a].toLowerCase() + ' faces' },
      ]} />
      {directionStatus}
    </>}
    {lens === 'compare' && compare}
  </section>
}

export type RunFailure = { scope: string; message: string }

/** Run this join, Run all 9 joins, what a run does, and its state: waiting for the GPU, timing, or why it failed. */
export function RunControls({ cellLabel, cells, busy, runningLabel, warming, tracing, measuring, warmError, failure, onRun, onRunJoin }: {
  cellLabel: string; cells: number; busy: Busy
  /** The cell a single join is timing (it may not be the selected one). */
  runningLabel?: string
  warming: boolean; tracing: boolean; measuring: boolean
  /** The background warm-up's failure, if any. */
  warmError?: string
  /** The last run's failure, with what it ran. */
  failure?: RunFailure
  onRun: () => void; onRunJoin: () => void
}) {
  const reasonId = useId()
  const blocked = Boolean(busy) || measuring || warming || tracing
  const reason = busy ? undefined
    : warming ? 'Getting the GPU ready. The joins can run in a moment.'
    : measuring ? 'A memory measurement holds the GPU. The joins can run when it finishes.'
    : tracing ? 'The GPU is tracing the selected pair’s rays. The joins can run in a moment.' : undefined
  const status = busy === 'join' ? 'Warming up the GPU, then timing ' + (runningLabel ?? cellLabel) + '…'
    : busy === 'matrix' ? 'Warming up the GPU, then timing all ' + cells + ' joins…'
    : busy === 'unload' ? 'Unloading Sixty5 from the GPU…' : ''
  return <section className="ifc-run" aria-label="Run live">
    {failure ? <div className="ifc-notice" role="alert">
      <p><strong>{failure.scope} failed.</strong> Recorded results are still available.</p>
      <details><summary>Details</summary><p className="ifc-notice-detail">{failure.message}</p></details>
    </div> : warmError && <div className="ifc-notice" role="alert">
      <p><strong>GPU warm-up failed.</strong> Recorded results are still available.</p>
      <details><summary>Details</summary><p className="ifc-notice-detail">{warmError}</p></details>
    </div>}
    <div className="ifc-run-actions">
      <button type="button" className="pe-btn" onClick={onRunJoin} disabled={blocked} aria-describedby={reason ? reasonId : undefined}>
        <Icon name="play" size={15} />Run this join</button>
      <button type="button" className="pe-btn" onClick={onRun} disabled={blocked} aria-describedby={reason ? reasonId : undefined}>
        Run all {cells} joins</button>
    </div>
    {status ? <p className="ifc-run-status" role="status"><span className="demo-live-spinner" aria-hidden="true" />{status}</p>
      : reason ? <p className="ifc-run-note" id={reasonId}>{reason}</p>
      : !failure && !warmError && <p className="ifc-run-note">Live on this server’s GPU: warm it up, then time each join five times and keep the median.</p>}
  </section>
}

/** Layers (scene tools): five visibility switches with their opacity, 5 to 100%. Hiding a layer keeps its opacity. */
export function LayersButton({ layers, visible, opacity, onVisible, onOpacity }: {
  layers: readonly Discipline[]; visible: Record<Discipline, boolean>; opacity: Record<Discipline, number>
  onVisible: (layer: Discipline, visible: boolean) => void; onOpacity: (layer: Discipline, opacity: number) => void
}) {
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const pop = useRef<HTMLDivElement>(null)
  const id = useId()
  const close = useCallback((refocus: boolean) => {
    setOpen(false)
    if (refocus) button.current?.focus()
  }, [])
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
      const margin = 12, viewWidth = document.documentElement.clientWidth, viewHeight = window.innerHeight
      const width = Math.min(320, viewWidth - 2 * margin)
      panel.style.width = width + 'px'
      panel.style.maxHeight = Math.min(460, viewHeight - anchor.bottom - 8 - margin) + 'px'
      panel.style.left = Math.max(margin, Math.min(anchor.left, viewWidth - margin - width)) + 'px'
      panel.style.top = anchor.bottom + 8 + 'px'
    }
    place()
    pop.current?.querySelector<HTMLElement>('input')?.focus({ preventScroll: true })
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => { window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true) }
  }, [open])
  // Tab past either end leaves the popover for its button.
  const keys = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Tab') return
    const focusable = [...event.currentTarget.querySelectorAll<HTMLElement>('button, input')]
    const first = focusable[0], last = focusable[focusable.length - 1]
    const active = document.activeElement
    if ((event.shiftKey && active === first) || (!event.shiftKey && active === last)) { event.preventDefault(); close(true) }
  }
  const shown = layers.filter(layer => visible[layer]).length
  return <>
    <button type="button" ref={button} className="pe-btn demo-glass" data-size="compact" aria-expanded={open} aria-controls={open ? id : undefined}
      onClick={() => setOpen(value => !value)}><Icon name="layers" />Layers<span className="ifc-layers-count pe-num">{shown}/{layers.length}</span></button>
    {open && createPortal(<div className="demo-info-pop ifc-layers-pop" id={id} role="dialog" aria-label="Layers" ref={pop} onKeyDown={keys}>
      <div className="demo-info-head">
        <strong className="demo-info-title">Layers</strong>
        <button type="button" className="demo-info-close" aria-label="Close Layers" onClick={() => close(true)}><Icon name="close" size={16} /></button>
      </div>
      <ul className="ifc-layer-list">{layers.map(layer => {
        const percent = Math.round(opacity[layer] * 100)
        return <li key={layer} data-off={!visible[layer] || undefined}>
          <label className="ifc-layer-switch">
            <input type="checkbox" role="switch" checked={visible[layer]} onChange={event => onVisible(layer, event.target.checked)} />
            <span className="ifc-switch" aria-hidden="true" />
            <i style={{ background: layerColors[layer] }} />{labels[layer]}
          </label>
          <label className="ifc-layer-opacity">
            <span className="pe-sr">{labels[layer]} opacity</span>
            <input type="range" min="5" max="100" step="1" value={percent} aria-valuetext={percent + '%'}
              onChange={event => onOpacity(layer, Number(event.target.value) / 100)} />
            <span className="ifc-layer-percent pe-num" aria-hidden="true">{percent}%</span>
          </label>
        </li>
      })}</ul>
      <p className="ifc-layers-note">Hidden layers keep their opacity. Selecting a crossing shows both of its layers.</p>
    </div>, document.body)}
  </>
}

function DirectionSplit({ counts, cell: [a, b], unit }: { counts?: DirectionCounts | null; cell: [Discipline, Discipline]; unit?: string }) {
  if (counts === undefined) return <p className="ifc-muted">Measuring directions…</p>
  if (counts === null) return <p className="ifc-muted">Geometry unavailable for direction measurement.</p>
  const total = counts.forward + counts.reverse
  return <div className="ifc-split">
    <div className="ifc-split-bar" aria-hidden="true">
      <span style={{ flex: counts.forward, background: directionColor([a, b], 'forward') }} />
      <span style={{ flex: counts.reverse, background: directionColor([a, b], 'reverse') }} />
      {!total && <span style={{ flex: 1 }} />}
    </div>
    <dl>
      <div><dt><i style={{ background: directionColor([a, b], 'forward') }} />{labels[a]} edges through {labels[b].toLowerCase()}</dt><dd>{fmt(counts.forward)}{unit && ' ' + unit}</dd></div>
      <div><dt><i style={{ background: directionColor([a, b], 'reverse') }} />{labels[b]} edges through {labels[a].toLowerCase()}</dt><dd>{fmt(counts.reverse)}{unit && ' ' + unit}</dd></div>
    </dl>
  </div>
}

function length(metres: number) {
  return metres >= 1 ? metres.toFixed(2) + ' m' : (metres * 100).toFixed(1) + ' cm'
}

/** Extent of the region two axis-aligned boxes share, per axis (x × y × z). */
function overlapSize([aLow, aHigh]: [Point, Point], [bLow, bHigh]: [Point, Point]) {
  return [0, 1, 2].map(k => length(Math.max(0, Math.min(aHigh[k], bHigh[k]) - Math.max(aLow[k], bLow[k])))).join(' × ')
}

/** Where a crossing is: its floor, or the floors its contact points span once measured. */
export function crossingPlace(crossing: Crossing, floors: Floor[], contactFloors: number[]) {
  const shown = contactFloors.length ? contactFloors : crossing.floor === null ? [] : [crossing.floor]
  const names = shown.map(index => floorLabel(floors[index]).replace('Floor ', ''))
  return names.length > 1 ? 'Spans floors ' + names.slice(0, -1).join(', ') + ' and ' + names.at(-1)
    : shown.length ? floorLabel(floors[shown[0]]) : 'Outside the storey sections'
}

/** The inspector's body: the verdict and numbers for the lens, both elements, and zoom. */
export function InspectBody({ crossing, lens, compareStep, triangleTests, probe, pairRow, rays, counts, contacts, zoomed, onZoom }: {
  crossing: Crossing; lens: Lens; compareStep: CompareStep
  /** TOUCH's triangle tests for this candidate pair, in the compare lens's check step. */
  triangleTests?: number
  /** Pierce's recorded hits on this pair and the state of its drawn rays, in the compare lens's Pierce step. */
  pairRow?: PairRow | null; rays?: ReactNode
  /** Box tests TOUCH spent on the candidate's element from the probing discipline, in the find step. */
  probe?: { discipline: Discipline; tests: number }
  counts?: DirectionCounts | null; contacts: number | null; zoomed: boolean; onZoom: () => void
}) {
  let body: ReactNode = null
  const contactLine = contacts !== null && <p className="ifc-card-metric">{contacts ? <><strong>{fmt(contacts)}</strong> contact {contacts === 1 ? 'point' : 'points'}</>
    : 'No contact point in this floor section'}</p>
  if (lens === 'compare' && compareStep === 'find') {
    // Finding only knows that the boxes overlap; whether the surfaces cross is step 2's answer.
    body = <><p className="ifc-verdict" data-kind="candidate">Candidate · the boxes overlap</p>
      <p className="ifc-card-metric">Box overlap <strong>{overlapSize(crossing.a.bounds, crossing.b.bounds)}</strong></p>
      {probe && <p className="ifc-muted">Finding the candidates of this {labels[probe.discipline].toLowerCase()} element
        took {fmt(probe.tests)} box {probe.tests === 1 ? 'comparison' : 'comparisons'}.</p>}</>
  } else if (lens === 'compare' && compareStep === 'check') {
    const tests = triangleTests ?? 0
    body = <><p className="ifc-verdict" data-kind={crossing.confirmed ? 'confirmed' : 'rejected'}>
      {crossing.confirmed ? 'Kept · the surfaces cross' : 'Dropped · the surfaces don’t cross'}</p>
      {triangleTests !== undefined && <p className="ifc-card-metric">{crossing.confirmed ? 'Found after' : 'Dropped after'}
        {' '}<strong>{fmt(tests)}</strong> triangle {tests === 1 ? 'test' : 'tests'}</p>}
      {crossing.confirmed && contactLine}</>
  } else if (lens === 'compare' && compareStep === 'pierce') {
    body = <><PairWork row={pairRow} />
      {pairRow && <DirectionSplit counts={{ forward: pairRow[2], reverse: pairRow[4] }} cell={crossing.disciplines} unit="hits" />}
      {rays}</>
  } else if (showsDirections(lens, compareStep)) {
    body = <><DirectionSplit counts={counts} cell={crossing.disciplines} />{contactLine}</>
  } else body = contactLine
  const [a, b] = crossing.disciplines
  return <div className="ifc-inspect">
    {body && <div className="ifc-inspect-lens">{body}</div>}
    <dl className="demo-facts-list ifc-elements">
      {([[a, crossing.a], [b, crossing.b]] as const).map(([discipline, element]) => <div key={discipline}>
        <dt><i style={{ background: layerColors[discipline] }} />{labels[discipline]}</dt>
        <dd title={element.name}>{element.name || element.class.replace(/^Ifc/, '')}</dd>
      </div>)}
    </dl>
    <details className="ifc-ids">
      <summary>Model identifiers<Icon name="chevronDown" size={16} /></summary>
      <dl className="demo-facts-list">
        {([[a, crossing.a], [b, crossing.b]] as const).map(([discipline, element]) => <div key={discipline}>
          <dt>{labels[discipline]}</dt><dd><span>{element.class}</span><code>{element.globalId}</code></dd>
        </div>)}
      </dl>
    </details>
    <button type="button" className="pe-btn ifc-zoom" onClick={onZoom}>
      <Icon name={zoomed ? 'zoomOut' : 'zoomIn'} />{zoomed ? 'Back to the previous view' : 'Zoom to this crossing'}</button>
  </div>
}

const listStep = 500

/** The crossing list (Results): type facets, the scope, the pairs grouped by floor, pages of 500. */
export function CrossingList({ crossings, kinds, kind, activeKey, floors, floor, lens, compareStep, counts, onKind, onSelect, onAllFloors }: {
  crossings: Crossing[]; kinds: [string, number][]; kind: string | null; activeKey: string; floors: Floor[]; floor: number | null; lens: Lens
  compareStep: CompareStep
  counts: Record<string, DirectionCounts | null>; onKind: (kind: string | null) => void; onSelect: (crossing: Crossing) => void
  onAllFloors: () => void
}) {
  const [limit, setLimit] = useState(listStep)
  const list = useRef<HTMLDivElement>(null)
  useRovingList(list)
  // A new scope starts at the first page.
  useEffect(() => setLimit(listStep), [kind, floor, lens, compareStep])
  // The selected crossing stays shown once beyond the pages.
  const page = useMemo(() => {
    const head = crossings.slice(0, limit)
    const extra = activeKey ? crossings.find(crossing => crossing.key === activeKey) : undefined
    return extra && crossings.indexOf(extra) >= limit ? [...head, extra] : head
  }, [crossings, limit, activeKey])
  const groups = useMemo(() => {
    const runs: { floor: number | null; rows: Crossing[] }[] = []
    for (const crossing of page) {
      const last = runs[runs.length - 1]
      if (last && last.floor === crossing.floor) last.rows.push(crossing)
      else runs.push({ floor: crossing.floor, rows: [crossing] })
    }
    return runs
  }, [page])
  useEffect(() => {
    list.current?.querySelector('li button[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [activeKey])
  const focusNext = useRef('')
  useEffect(() => {
    if (!focusNext.current) return
    list.current?.querySelector<HTMLElement>(`li > button[data-key="${CSS.escape(focusNext.current)}"]`)?.focus()
    focusNext.current = ''
  }, [limit])
  const noun = lensNoun(lens, compareStep, crossings.length)
  const shownKeys = new Set(page.map(crossing => crossing.key))
  const added = crossings.slice(limit, limit + listStep).filter(crossing => !shownKeys.has(crossing.key))
  const floorName = (index: number | null) => index === null ? 'Outside the storey sections' : floorLabel(floors[index])
  const status = (crossing: Crossing): { text: string; tone?: string; color: string } => {
    if (lens === 'compare' && compareStep === 'find') return { text: 'Candidate', color: lensColors.candidate }
    if (lens === 'compare' && compareStep === 'check') return crossing.confirmed
      ? { text: 'Kept', color: lensColors.confirmed } : { text: 'Dropped', tone: 'muted', color: lensColors.dropped }
    if (showsDirections(lens, compareStep)) {
      const direction = counts[crossing.key]
      const [a, b] = crossing.disciplines
      if (direction === undefined) return { text: 'Measuring…', tone: 'muted', color: lensColors.pending }
      if (direction === null) return { text: 'Not measured', tone: 'muted', color: lensColors.pending }
      const forward = direction.forward > 0, reverse = direction.reverse > 0
      return forward && reverse ? { text: 'Both directions', color: directionColor([a, b], 'forward') }
        : forward ? { text: short[a] + ' edges', color: directionColor([a, b], 'forward') }
        : reverse ? { text: short[b] + ' edges', color: directionColor([a, b], 'reverse') }
        : { text: 'No edge hit', tone: 'muted', color: lensColors.pending }
    }
    return { text: '', color: lensColors.crossing }
  }
  return <div className="demo-results ifc-results" ref={list} data-roving>
    {kinds.length > 1 && <div className="ifc-kinds" role="group" aria-label="Filter by type">
      <button type="button" aria-pressed={kind === null} onClick={() => onKind(null)}>All types</button>
      {kinds.slice(0, 10).map(([label, count]) => <button type="button" key={label} aria-pressed={kind === label}
        onClick={() => onKind(kind === label ? null : label)}>{label}<span className="pe-num">{fmt(count)}</span></button>)}
    </div>}
    <p className="demo-results-summary">
      <span><strong>{fmt(crossings.length)}</strong> {noun}{kind ? ' · ' + kind : ''}</span>
      <span>{floor !== null ? floorLabel(floors[floor]) : 'All floors'}</span>
    </p>
    {crossings.length === 0 && <div className="ifc-empty-list">
      <p className="demo-muted">No {lensNoun(lens, compareStep, 2)} {floor !== null ? 'on ' + floorLabel(floors[floor]) : 'here'}{kind ? ' of this type' : ''}.</p>
      <div className="ifc-empty-actions">
        {floor !== null && <button type="button" className="pe-btn" data-size="compact" onClick={onAllFloors}>All floors</button>}
        {kind && <button type="button" className="pe-btn" data-size="compact" onClick={() => onKind(null)}>All types</button>}
      </div>
    </div>}
    {groups.map((run, index) => <section key={index + ':' + run.floor} className="demo-group" aria-label={floorName(run.floor)}>
      <h3 className="demo-group-head"><span className="demo-group-line"><span>{floorName(run.floor)}</span></span></h3>
      <ul className="demo-rows">{run.rows.map(crossing => {
        const state = status(crossing)
        const [a, b] = crossing.disciplines
        return <li key={crossing.key}>
          <button type="button" className="demo-row" data-key={crossing.key} aria-pressed={crossing.key === activeKey} onClick={() => onSelect(crossing)}>
            <span className="demo-row-title"><i style={{ background: state.color }} />{crossing.label}</span>
            {state.text && <span className="demo-row-status" data-tone={state.tone}>{state.text}</span>}
            <span className="demo-row-detail" title={labels[a] + ': ' + crossing.a.name + ' · ' + labels[b] + ': ' + crossing.b.name}>
              {crossing.a.name || crossing.a.class} · {crossing.b.name || crossing.b.class}</span>
          </button>
        </li>
      })}</ul>
    </section>)}
    {crossings.length > listStep && <div className="demo-results-more">
      <p aria-live="polite">Showing {fmt(page.length)} of {fmt(crossings.length)} {noun}</p>
      {added.length > 0 && <button type="button" className="pe-btn" onClick={() => { focusNext.current = added[0]?.key ?? ''; setLimit(value => value + listStep) }}>
        Show {fmt(added.length)} more</button>}
    </div>}
  </div>
}

/** About this data: the bundle, its credit, what the join reports, the geometry audit and the renderer statistics. */
export function InfoPanel({ bundle, showStats, onStats }: { bundle: Bundle; showStats: boolean; onStats: (show: boolean) => void }) {
  const layers = bundle.disciplines.filter(layer => bundle.elements[layer])
  return <div className="demo-notes ifc-about">
    <section>
      <h3>The data</h3>
      <p>{bundle.predicate} between every pair of the five discipline models of the Sixty5 tower in Eindhoven, computed by
        Pierce on the GPU. Architecture × structure is left out: after removing architectural copies of structural elements,
        those two only touch face to face.</p>
      <p>The models don’t record which crossings are intended, such as conduit cast into a floor, so the demo makes no such
        call: every surface crossing is shown and counted.</p>
      <p><a href={bundle.source} target="_blank" rel="noreferrer">{bundle.attribution}</a></p>
    </section>
    <section>
      <h3>Geometry audit</h3>
      {layers.map(layer => {
        const excluded = bundle.exclusions[layer] ?? []
        const triangles = bundle.chunks.filter(chunk => chunk.discipline === layer).reduce((sum, chunk) => sum + chunk.triangles, 0)
        return <details key={layer} className="ifc-audit">
          <summary><i style={{ background: layerColors[layer] }} /><span className="ifc-audit-name">{labels[layer]}</span>
            <span className="ifc-audit-facts">{fmt(bundle.elements[layer].length)} elements · {(triangles / 1e6).toFixed(2)} M triangles · {fmt(excluded.length)} excluded</span>
          </summary>
          {excluded.length ? <ul>{excluded.slice(0, 200).map(item => <li key={item.globalId}>{item.name || item.globalId} · {item.reason}</li>)}
            {excluded.length > 200 && <li>…and {fmt(excluded.length - 200)} more</li>}</ul>
            : <p className="ifc-muted">No exclusions.</p>}
        </details>
      })}
    </section>
    <label className="ifc-check"><input type="checkbox" checked={showStats} onChange={event => onStats(event.target.checked)} />
      Show render statistics in the 3D view</label>
  </div>
}

export type LegendItem = { key: string; label: string; color: string; shape?: 'dot' | 'square' | 'outline' | 'line' }

/** The 3D view's key for the lens, step and direction. */
export function legendFor(lens: Lens, step: CompareStep, direction: DirectionFilter, cell: [Discipline, Discipline]): LegendItem[] {
  const [a, b] = cell
  if (lens === 'compare' && step === 'find') return [{ key: 'candidate', label: 'Candidate · boxes overlap', color: lensColors.candidate }]
  if (lens === 'compare' && step === 'check') return [
    { key: 'kept', label: 'Kept · surfaces cross', color: lensColors.confirmed },
    { key: 'dropped', label: 'Dropped', color: lensColors.dropped }]
  if (showsDirections(lens, step)) {
    const forward = { key: 'forward', label: labels[a] + ' edges through ' + labels[b].toLowerCase(), color: directionColor(cell, 'forward') }
    const reverse = { key: 'reverse', label: labels[b] + ' edges through ' + labels[a].toLowerCase(), color: directionColor(cell, 'reverse') }
    return direction === 'forward' ? [forward] : direction === 'reverse' ? [reverse] : [forward, reverse]
  }
  return [{ key: 'crossing', label: 'Surface crossing', color: lensColors.crossing }]
}
