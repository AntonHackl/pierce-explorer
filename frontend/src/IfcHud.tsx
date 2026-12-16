import { useState } from 'react'
import type React from 'react'
import type { ReactNode } from 'react'
import type { DirectionCounts } from './ifcCrossing'
import type { Bundle, CellId, CompareStep, Crossing, DirectionFilter, Discipline, Floor, Lens, Point } from './ifcModel'
import { cellId, directionColor, floorLabel, floorShort, labels, layerColors, showsDirections, signalColors } from './ifcModel'
import { cellName, ms } from './IfcLive'
import type { LiveRun, MatrixRun } from './IfcLive'
import { MemorySection } from './IfcMemory'
import type { Measurement, MemoryJob } from './IfcMemory'
import { PairWork, droppedColor } from './IfcCompare'
import type { PairRow } from './ifcPairHits'

export const lensColors = { crossing: signalColors.crossing, candidate: signalColors.candidate, confirmed: signalColors.crossing, pending: signalColors.pending, dropped: droppedColor }
/** Numbers in English format, like the demo's other tabs. */
const fmt = (value: number) => value.toLocaleString('en-US')

function Icon({ path, label }: { path: string; label?: string }) {
  return <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden={label ? undefined : true} role={label ? 'img' : undefined}
    aria-label={label} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d={path} />
  </svg>
}
export const icons = {
  home: 'M3 11l9-7 9 7M5 10v10h14V10',
  info: 'M12 8h.01M11 12h1v5h1M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z',
  left: 'M15 6l-6 6 6 6',
  right: 'M9 6l6 6-6 6',
  close: 'M6 6l12 12M18 6L6 18',
  list: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
  play: 'M7 5l12 7-12 7z',
  zoomIn: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4M11 8v6M8 11h6',
  zoomOut: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4M8 11h6',
}

export function IconButton({ icon, label, onClick, disabled, pressed }: {
  icon: keyof typeof icons; label: string; onClick: () => void; disabled?: boolean; pressed?: boolean
}) {
  return <button className="ifc-icon-button" aria-label={label} title={label} onClick={onClick} disabled={disabled}
    aria-pressed={pressed}><Icon path={icons[icon]} /></button>
}

function Segmented<T extends string>({ value, options, onChange, label }: {
  value: T; options: { value: T; label: ReactNode; title?: string; disabled?: boolean }[]; onChange: (value: T) => void; label: string
}) {
  return <div className="ifc-segmented" role="group" aria-label={label}>
    {options.map(option => <button key={option.value} aria-pressed={value === option.value} title={option.title}
      disabled={option.disabled} onClick={() => onChange(option.value)}>{option.label}</button>)}
  </div>
}

export type CellStats = { crossings: number }

/** The clash matrix: one cell per discipline pair, showing its surface crossings and query time; clicking a cell inspects it. */
export function MatrixPanel({ bundle, stats, live, recorded, active, busy, runningJoin, tracing, warming, error, lastRun, memory, memoryJob, memoryOpen,
  onSelect, onRun, onRunJoin, onLog, onMemory }: {
  bundle: Bundle; stats: Partial<Record<CellId, CellStats>>; live: Partial<Record<CellId, LiveRun>>; recorded?: MatrixRun
  active: CellId; busy: false | 'join' | 'matrix' | 'unload'; runningJoin?: CellId
  /** A pair's rays are being traced: the GPU runs one thing at a time, so the joins wait for it. */
  tracing: boolean; warming: boolean; error: string; lastRun?: MatrixRun
  memory: Measurement; memoryJob?: MemoryJob; memoryOpen: boolean
  onSelect: (cell: CellId) => void; onRun: () => void; onRunJoin: () => void; onLog: () => void; onMemory: () => void
}) {
  const [hovered, setHovered] = useState<[Discipline, Discipline]>()
  const [hoveredDataset, setHoveredDataset] = useState<Discipline>()
  const activeCell = bundle.cells.find(cell => cellId(cell.a, cell.b) === active) ?? bundle.cells[0]
  const activePair: [Discipline, Discipline] = [activeCell.a, activeCell.b]
  const activeRun = live[active]
  // Only the cells being timed wait for a new number: every cell for the matrix, one for a single join.
  const timing = (id: CellId) => busy === 'matrix' || (busy === 'join' && id === runningJoin)
  const runningCell = runningJoin ? bundle.cells.find(cell => cellId(cell.a, cell.b) === runningJoin) : undefined
  // Recorded query times (backend/ifc_timing.py) stand in for cells that have not run live in this session.
  const recordedMs = new Map(recorded?.cells.map(cell => [cellId(cell.a, cell.b), cell.queryExecutionMs]) ?? [])
  const activeRecorded = recordedMs.get(active)
  const measuring = Boolean(memoryJob?.running)
  const blocked = Boolean(busy) || measuring || warming || tracing
  const blockedTitle = warming ? 'The GPU is getting ready; the joins can run in a moment'
    : measuring ? 'Wait for the memory measurement to finish'
    : tracing ? 'The GPU is tracing the selected pair\'s rays; the joins can run in a moment' : undefined
  const order = bundle.disciplines
  const cells = new Map(bundle.cells.map(cell => [cellId(cell.a, cell.b), cell]))
  const peak = Math.max(1, ...Object.values(stats).map(value => value?.crossings ?? 0))
  const header = (discipline: Discipline) => <span className="ifc-matrix-label"><i style={{ background: layerColors[discipline] }} />
    <span>{labels[discipline]}</span></span>
  return <section className="ifc-hud ifc-query" aria-label="Clash matrix">
    <p className="ifc-eyebrow">Sixty5 · clash matrix</p>
    <table className="ifc-matrix">
      <colgroup><col className="ifc-matrix-rows" />{order.slice(1).map(discipline => <col key={discipline} />)}</colgroup>
      <thead><tr><td />{order.slice(1).map(discipline => <th key={discipline} scope="col">{header(discipline)}</th>)}</tr></thead>
      <tbody>{order.slice(0, -1).map((row, rowIndex) => <tr key={row}>
        <th scope="row">{header(row)}</th>
        {order.slice(1).map((column, columnIndex) => {
          if (columnIndex < rowIndex) return <td key={column} />
          const id = cellId(row, column)
          const cell = cells.get(id)
          if (!cell) return <td key={column}><span className="ifc-matrix-skip" title="Architecture repeats the structural fabric, so this pair only finds duplicates.">–</span></td>
          const value = stats[id]
          const run = live[id]
          return <td key={column}>
            <button aria-pressed={active === id} onClick={() => onSelect(id)}
              data-uses={hoveredDataset && (row === hoveredDataset || column === hoveredDataset) ? 'true' : undefined}
              data-skips={hoveredDataset && row !== hoveredDataset && column !== hoveredDataset ? 'true' : undefined}
              onMouseEnter={() => setHovered([row, column])} onMouseLeave={() => setHovered(undefined)}
              onFocus={() => setHovered([row, column])} onBlur={() => setHovered(undefined)}
              title={labels[row] + ' × ' + labels[column].toLowerCase() + (value ? ': ' + fmt(value.crossings) + ' surface crossings' : '')
                + (run ? ' · live query ' + ms(run.queryExecutionMs)
                  : recordedMs.has(id) ? ' · recorded query ' + ms(recordedMs.get(id)!) + ' (median); run the matrix to time it live'
                  : ' · run the matrix to time this join')}
              style={{ '--heat': value ? Math.sqrt(value.crossings / peak).toFixed(3) : 0 } as React.CSSProperties}>
              <strong>{value ? fmt(value.crossings) : '…'}</strong>
              <small data-source={run ? 'live' : recordedMs.has(id) ? 'recorded' : undefined}>
                {timing(id) ? '…' : run ? ms(run.queryExecutionMs) : recordedMs.has(id) ? ms(recordedMs.get(id)!) : '–'}</small>
            </button>
          </td>
        })}
      </tr>)}</tbody>
    </table>
    <MemorySection measurement={memory} job={memoryJob} highlight={hovered} onOpen={onMemory} open={memoryOpen}
      onHoverDataset={setHoveredDataset} />
    <div className="ifc-query-result">
      <button className="ifc-result-chip" onClick={onLog} title="Open the run log with this join's details">
        {busy ? <span className="ifc-pulse">{busy === 'join' ? 'Warming up the GPU, then timing ' + (runningCell ? cellName(runningCell.a, runningCell.b) : cellName(...activePair)) + '…'
          : busy === 'matrix' ? 'Warming up the GPU, then timing the matrix…' : 'Unloading from the GPU…'}</span>
          : warming ? <span className="ifc-pulse" title="The backend loads the building onto the GPU and runs the joins untimed until the GPU clock has ramped up">
            Getting the GPU ready · the joins can run in a moment</span>
          : activeRun ? <><strong>{fmt(activeRun.resultCount)}</strong> crossing pairs
            <span className="ifc-chip-meta">{cellName(...activePair)} · live · {ms(activeRun.queryExecutionMs)}</span></>
          : <>{stats[active] && <><strong>{fmt(stats[active]!.crossings)}</strong> crossing pairs</>}
            <span className="ifc-chip-meta">{cellName(...activePair)} · recorded{activeRecorded !== undefined ? ' · ' + ms(activeRecorded) : ''}</span></>}
      </button>
      <div className="ifc-run-actions">
        <button className="ifc-run" disabled={blocked} onClick={onRun}
          title={blockedTitle ?? 'Warm the GPU up, then time all ' + bundle.cells.length + ' joins five times and show the median'}>
          <Icon path={icons.play} />Run all {bundle.cells.length} joins
        </button>
        <button className="ifc-run-one" disabled={blocked} onClick={onRunJoin}
          title={blockedTitle ?? 'Warm the GPU up, then time only ' + cellName(...activePair) + ' five times and show its details'}>
          Run this join
        </button>
      </div>
    </div>
    {error && <p className="ifc-error" role="alert">{error}</p>}
  </section>
}

/** Progress of measuring each crossing's direction in the 3D view, wherever directions are shown. */
export function DirectionStatus({ measured, total, unavailable }: { measured: number; total: number; unavailable: boolean }) {
  return unavailable ? <p className="ifc-muted">Direction measurement needs the 3D view.</p>
    : measured < total ? <div className="ifc-progress" role="status">
      <span>Measuring directions · {fmt(measured)} / {fmt(total)}</span>
      <div><i style={{ width: 100 * measured / Math.max(total, 1) + '%' }} /></div>
    </div> : null
}

export function LensBar({ lens, cell, onLens, direction, onDirection, directionStatus, compare }: {
  lens: Lens; cell: [Discipline, Discipline]; onLens: (lens: Lens) => void
  direction: DirectionFilter; onDirection: (filter: DirectionFilter) => void
  /** A DirectionStatus, shared with the compare lens. */
  directionStatus: ReactNode
  /** The compare lens's content: TOUCH and Pierce on this cell. */
  compare: ReactNode
}) {
  const [a, b] = cell
  return <section className="ifc-hud ifc-lens" aria-label="Lens">
    <Segmented label="Lens" value={lens} onChange={onLens} options={[
      { value: 'crossings', label: 'Crossings' },
      { value: 'directions', label: 'Directions' },
      { value: 'compare', label: 'Compare', title: 'How TOUCH and Pierce spend their work on this join' },
    ]} />
    {lens === 'crossings' && <>
      <p className="ifc-lens-copy">Each dot marks a place where {labels[a].toLowerCase()} and {labels[b].toLowerCase()} surfaces cross. Click a dot to inspect it.</p>
    </>}
    {lens === 'directions' && <>
      <p className="ifc-lens-copy">Which mesh pierces which? Pierce shoots each mesh's edges against the other's faces.</p>
      <Segmented label="Direction" value={direction} onChange={onDirection} options={[
        { value: 'both', label: 'Both' },
        { value: 'forward', label: <><i style={{ background: directionColor([a, b], 'forward') }} />{labels[a]} edges</>, title: labels[a] + ' edges through ' + labels[b].toLowerCase() + ' faces' },
        { value: 'reverse', label: <><i style={{ background: directionColor([a, b], 'reverse') }} />{labels[b]} edges</>, title: labels[b] + ' edges through ' + labels[a].toLowerCase() + ' faces' },
      ]} />
      {directionStatus}
    </>}
    {lens === 'compare' && compare}
  </section>
}

export function FloorRail({ floors, counts, filter, contacts, onChoose }: {
  floors: Floor[]; counts: number[]; filter: number | null; contacts: number[]
  onChoose: (floor: number | null) => void
}) {
  const max = Math.max(1, ...counts)
  const total = counts.reduce((sum, count) => sum + count, 0)
  return <nav className="ifc-hud ifc-rail" aria-label="Floors">
    <p className="ifc-eyebrow">Floors</p>
    <ol>
      {floors.map((floor, index) => ({ floor, index })).reverse().map(({ floor, index }) =>
        <li key={index}>
          <button aria-pressed={filter === index}
            data-contact={contacts.includes(index)} title={floor.name + ' · ' + floor.elevation.toFixed(2) + ' m · ' + counts[index] + ' crossings'}
            onClick={() => onChoose(filter === index ? null : index)}>
            <span className="ifc-rail-label">{floorShort(floor, index)}</span>
            <span className="ifc-rail-bar"><i style={{ width: counts[index] ? Math.max(6, 100 * counts[index] / max) + '%' : 0 }} /></span>
            <span className="ifc-rail-count">{counts[index] || ''}</span>
          </button>
        </li>)}
    </ol>
    <button className="ifc-rail-all" aria-pressed={filter === null} onClick={() => onChoose(null)}>
      All <span>{fmt(total)}</span>
    </button>
  </nav>
}

export function LayerDock({ layers, visible, opacity, onVisible, onOpacity }: {
  layers: readonly Discipline[]; visible: Record<Discipline, boolean>; opacity: Record<Discipline, number>
  onVisible: (layer: Discipline, visible: boolean) => void; onOpacity: (layer: Discipline, opacity: number) => void
}) {
  return <section className="ifc-hud ifc-layers" aria-label="Layers">
    {layers.map(layer => <div key={layer} className="ifc-layer" data-off={!visible[layer]}>
      <button aria-pressed={visible[layer]} onClick={() => onVisible(layer, !visible[layer])}
        title={(visible[layer] ? 'Hide ' : 'Show ') + labels[layer].toLowerCase()}>
        <i style={{ background: layerColors[layer] }} />{labels[layer]}
      </button>
      <label className="ifc-layer-opacity">
        <span>Opacity</span>
        <input aria-label={labels[layer] + ' opacity'} type="range" min="0.05" max="1" step="0.01" value={opacity[layer]}
          onChange={event => onOpacity(layer, Number(event.target.value))} />
      </label>
    </div>)}
  </section>
}

export function Navigator({ index, total, kind, onStep, onList, onClearKind }: {
  index: number; total: number; kind: string | null
  onStep: (delta: number) => void; onList: () => void; onClearKind: () => void
}) {
  return <section className="ifc-hud ifc-navigator" aria-label="Crossing navigator">
    <IconButton icon="left" label="Previous crossing (←)" disabled={!total} onClick={() => onStep(-1)} />
    <button className="ifc-navigator-count" onClick={onList} title="Browse all crossings">
      {index >= 0 ? <><strong>{fmt(index + 1)}</strong> of {fmt(total)}</>
        : <><strong>{fmt(total)}</strong> {total === 1 ? 'result' : 'results'}</>}
      <Icon path={icons.list} />
    </button>
    <IconButton icon="right" label="Next crossing (→)" disabled={!total} onClick={() => onStep(1)} />
    {kind && <button className="ifc-filter-chip" onClick={onClearKind} title="Clear type filter">{kind}<Icon path={icons.close} /></button>}
  </section>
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

export function InspectCard({ crossing, lens, compareStep, triangleTests, probe, pairRow, rays, counts, contacts, floors, contactFloors,
  zoomed, onZoom, onClose }: {
  crossing?: Crossing; lens: Lens; compareStep: CompareStep
  /** TOUCH's triangle tests for this candidate pair, in the compare lens's check step. */
  triangleTests?: number
  /** Pierce's recorded hits on this pair and the state of its drawn rays, in the compare lens's Pierce step. */
  pairRow?: PairRow | null; rays?: ReactNode
  /** Box tests TOUCH spent on the candidate's element from the probing discipline, in the find step. */
  probe?: { discipline: Discipline; tests: number }
  counts?: DirectionCounts | null; contacts: number | null; floors: Floor[]; contactFloors: number[]; zoomed: boolean; onZoom: () => void; onClose: () => void
}) {
  let title: string
  let place: string
  let body: ReactNode = null
  if (crossing) {
    title = crossing.label
    const shown = contactFloors.length ? contactFloors : crossing.floor === null ? [] : [crossing.floor]
    const names = shown.map(index => floorShort(floors[index], index))
    place = names.length > 1 ? 'Spans floors ' + names.slice(0, -1).join(', ') + ' and ' + names.at(-1)
      : shown.length ? floorLabel(floors[shown[0]]) : 'Outside the storey sections'
    if (lens === 'compare' && compareStep === 'find') {
      // Finding only knows that the boxes overlap; whether the surfaces cross is step 2's answer.
      body = <><p className="ifc-verdict" data-kind="candidate">Candidate · the boxes overlap</p>
        <p className="ifc-card-metric">Box overlap <strong>{overlapSize(crossing.a.bounds, crossing.b.bounds)}</strong></p>
        {probe && <p className="ifc-muted">Finding the candidates of this {labels[probe.discipline].toLowerCase()} element
          took {fmt(probe.tests)} box {probe.tests === 1 ? 'comparison' : 'comparisons'}.</p>}</>
    } else if (lens === 'compare' && compareStep === 'check') {
      const tests = triangleTests ?? 0
      body = <><p className="ifc-verdict" data-kind={crossing.confirmed ? 'confirmed' : 'rejected'}>
        {crossing.confirmed ? 'Kept · the surfaces cross' : 'Dropped · the surfaces don\u2019t cross'}</p>
        {triangleTests !== undefined && <p className="ifc-card-metric">{crossing.confirmed ? 'Found after' : 'Dropped after'}
          {' '}<strong>{fmt(tests)}</strong> triangle {tests === 1 ? 'test' : 'tests'}</p>}
        {crossing.confirmed && contacts !== null && <p className="ifc-card-metric">{contacts ? <><strong>{contacts}</strong> contact {contacts === 1 ? 'point' : 'points'}</>
          : 'No contact point in this floor section'}</p>}</>
    } else if (lens === 'compare' && compareStep === 'pierce') {
      body = <><PairWork row={pairRow} />
        {pairRow && <DirectionSplit counts={{ forward: pairRow[2], reverse: pairRow[4] }} cell={crossing.disciplines} unit="hits" />}
        {rays}</>
    } else if (showsDirections(lens, compareStep)) {
      body = <DirectionSplit counts={counts} cell={crossing.disciplines} />
    } else {
      body = <>
        {contacts !== null && <p className="ifc-card-metric">{contacts ? <><strong>{contacts}</strong> contact {contacts === 1 ? 'point' : 'points'}</>
          : 'No contact point in this floor section'}</p>}
      </>
    }
  } else return null
  return <div className="ifc-card" role="dialog" aria-label="Inspected crossing">
    <header>
      <div><h2>{title}</h2><p>{place}</p></div>
      <div className="ifc-card-actions">
        <IconButton icon={zoomed ? 'zoomOut' : 'zoomIn'} label={zoomed ? 'Back to previous view' : 'Zoom in'} onClick={onZoom} />
        <IconButton icon="close" label="Close (Esc)" onClick={onClose} />
      </div>
    </header>
    {body}
  </div>
}

export function CrossingList({ crossings, kinds, kind, activeKey, floors, lens, compareStep, counts, onKind, onSelect }: {
  crossings: Crossing[]; kinds: [string, number][]; kind: string | null; activeKey: string; floors: Floor[]; lens: Lens
  /** The find step marks which candidates cross; later steps list only crossings. */
  compareStep: CompareStep
  counts: Record<string, DirectionCounts | null>; onKind: (kind: string | null) => void; onSelect: (crossing: Crossing) => void
}) {
  const [limit, setLimit] = useState(200)
  return <>
    {kinds.length > 1 && <div className="ifc-kinds" role="group" aria-label="Filter by type">
      {kinds.slice(0, 10).map(([label, count]) => <button key={label} aria-pressed={kind === label}
        onClick={() => onKind(kind === label ? null : label)}>{label} <span>{count}</span></button>)}
    </div>}
    {crossings.length === 0 && <p className="ifc-muted">Nothing matches the current floor, type and lens.</p>}
    <ul className="ifc-list">
      {crossings.slice(0, limit).map(crossing => {
        const direction = counts[crossing.key]
        return <li key={crossing.key}>
          <button aria-pressed={crossing.key === activeKey} onClick={() => onSelect(crossing)}>
            <span>{crossing.label}</span>
            <small>{crossing.floor === null ? '–' : floorLabel(floors[crossing.floor])}</small>
            {showsDirections(lens, compareStep) && compareStep !== 'pierce' && direction && <i className="ifc-badge" style={{
              background: direction.forward + direction.reverse
                ? `linear-gradient(to right, ${directionColor(crossing.disciplines, 'forward')} ${100 * direction.forward / (direction.forward + direction.reverse)}%, ${directionColor(crossing.disciplines, 'reverse')} 0)`
                : lensColors.pending,
            }} />}
            {lens === 'compare' && compareStep === 'find' && <i className="ifc-badge" style={{ background: lensColors.candidate }}
              title="Candidate: the boxes overlap" />}
            {lens === 'compare' && compareStep === 'check' && <i className="ifc-badge"
              style={{ background: crossing.confirmed ? lensColors.confirmed : lensColors.dropped }}
              title={crossing.confirmed ? 'Kept: the surfaces cross' : 'Dropped: the surfaces don\u2019t cross'} />}
          </button>
        </li>
      })}
    </ul>
    {crossings.length > limit && <button className="ifc-ghost" onClick={() => setLimit(limit + 500)}>
      Show {fmt(Math.min(500, crossings.length - limit))} more</button>}
  </>
}

export function InfoPanel({ bundle, showStats, onStats }: { bundle: Bundle; showStats: boolean; onStats: (show: boolean) => void }) {
  const layers = bundle.disciplines.filter(layer => bundle.elements[layer])
  return <>
    <p className="ifc-drawer-lead">{bundle.predicate} between every pair of the five discipline models of the Sixty5 tower,
      computed by Pierce on the GPU. Architecture × structure is left out: after removing architectural copies of structural
      elements, those two only touch face to face. {bundle.verified ? 'Every reported object pair was checked by an independent verifier.' : 'Verification pending.'}</p>
    <p className="ifc-muted">The models don't record which crossings are intended, such as conduit cast into a floor, so the
      demo makes no such call: every surface crossing is shown and counted.</p>
    <h3>Geometry audit</h3>
    {layers.map(layer => {
      const excluded = bundle.exclusions[layer] ?? []
      const triangles = bundle.chunks.filter(chunk => chunk.discipline === layer).reduce((sum, chunk) => sum + chunk.triangles, 0)
      return <details key={layer} className="ifc-audit">
        <summary><i style={{ background: layerColors[layer] }} />{labels[layer]}
          <span>{fmt(bundle.elements[layer].length)} elements · {(triangles / 1e6).toFixed(2)} M triangles · {fmt(excluded.length)} excluded</span>
        </summary>
        {excluded.length ? <ul>{excluded.slice(0, 200).map(item => <li key={item.globalId}>{item.name || item.globalId} · {item.reason}</li>)}
          {excluded.length > 200 && <li>…and {fmt(excluded.length - 200)} more</li>}</ul>
          : <p className="ifc-muted">No exclusions.</p>}
      </details>
    })}
    <label className="ifc-check"><input type="checkbox" checked={showStats} onChange={event => onStats(event.target.checked)} />
      Show render statistics</label>
    <p className="ifc-muted"><a href={bundle.source}>{bundle.attribution}</a></p>
  </>
}

export function Drawer({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return <aside className="ifc-hud ifc-drawer" aria-label={title}>
    <header><h2>{title}</h2><IconButton icon="close" label="Close" onClick={onClose} /></header>
    <div className="ifc-drawer-body">{children}</div>
  </aside>
}
