import { useState } from 'react'
import type { ReactNode } from 'react'
import type { DirectionCounts } from './ifcCrossing'
import { directionColors } from './ifcCrossing'
import type { Bundle, Crossing, DirectionFilter, Discipline, Floor, Lens, RefineStep, Target } from './ifcModel'
import { floorLabel, floorShort, labels, layerColors } from './ifcModel'
import { ms } from './IfcLive'
import type { LiveRun } from './IfcLive'

export const lensColors = { crossing: '#49f6bc', candidate: '#ffb24c', confirmed: '#2fd39a', pending: '#5d707c' }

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

export function QueryBar({ target, live, total, busy, error, onTarget, onRun, onLog }: {
  target: Target; live?: LiveRun; total?: number; busy: boolean; error: string
  onTarget: (target: Target) => void; onRun: () => void; onLog: () => void
}) {
  return <section className="ifc-hud ifc-query" aria-label="Query">
    <p className="ifc-eyebrow">Sixty5 · whole building</p>
    <div className="ifc-query-line">
      <span className="ifc-query-subject"><i style={{ background: layerColors.structure }} />Structure</span>
      <span className="ifc-times" aria-hidden="true">×</span>
      <Segmented label="Crossed discipline" value={target} onChange={onTarget} options={[
        { value: 'ventilation', label: <><i style={{ background: layerColors.ventilation }} />Ventilation</> },
        { value: 'electrical', label: <><i style={{ background: layerColors.electrical }} />Electrical</> },
      ]} />
    </div>
    <div className="ifc-query-result">
      <button className="ifc-result-chip" onClick={onLog} title="Open the run log">
        {busy ? <span className="ifc-pulse">Running on the GPU…</span> : total === undefined
          ? <span>Not queried yet</span>
          : <><strong>{total.toLocaleString()}</strong> crossings
            <span className="ifc-chip-meta">{live ? <>live · {ms(live.queryExecutionMs)}</> : 'recorded run'}</span></>}
      </button>
      <button className="ifc-run" disabled={busy} onClick={onRun}>
        <Icon path={icons.play} />{live ? 'Run again' : 'Run on GPU'}
      </button>
    </div>
    {error && <p className="ifc-error" role="alert">{error}</p>}
  </section>
}

function RefineFunnel({ candidates, confirmed }: { candidates: number; confirmed: number }) {
  const rejected = candidates - confirmed
  return <div className="ifc-funnel">
    <div className="ifc-funnel-bar" aria-hidden="true"><span style={{ width: 100 * confirmed / Math.max(candidates, 1) + '%' }} /></div>
    <div className="ifc-funnel-legend">
      <span data-kind="confirmed">{confirmed.toLocaleString()} confirmed</span>
      <span data-kind="rejected">{rejected.toLocaleString()} rejected
        ({(rejected / Math.max(candidates, 1)).toLocaleString(undefined, { style: 'percent', maximumFractionDigits: 0 })})</span>
    </div>
  </div>
}

export function LensBar({ lens, target, onLens, direction, onDirection, measured, measureTotal, directionUnavailable,
  refineStep, onRefineStep, candidates, confirmed, candidateError }: {
  lens: Lens; target: Target; onLens: (lens: Lens) => void
  direction: DirectionFilter; onDirection: (filter: DirectionFilter) => void
  measured: number; measureTotal: number; directionUnavailable: boolean
  refineStep: RefineStep; onRefineStep: (step: RefineStep) => void
  candidates?: number; confirmed: number; candidateError: string
}) {
  const walkthroughs = target === 'ventilation'
  return <section className="ifc-hud ifc-lens" aria-label="Lens">
    <Segmented label="Lens" value={lens} onChange={onLens} options={[
      { value: 'crossings', label: 'Crossings' },
      { value: 'directions', label: 'Directions', disabled: !walkthroughs },
      { value: 'refine', label: 'Filter & refine', disabled: !walkthroughs },
    ]} />
    {!walkthroughs && <p className="ifc-muted">Directions and Filter & refine are available for ventilation.</p>}
    {lens === 'crossings' && <p className="ifc-lens-copy">
      Each dot marks a place where a structural surface crosses a {target === 'ventilation' ? 'duct or pipe' : 'conduit or fitting'}.
      Click one to inspect it.</p>}
    {lens === 'directions' && <>
      <p className="ifc-lens-copy">Which mesh pierces which? Pierce shoots each mesh's edges against the other's faces.</p>
      <Segmented label="Direction" value={direction} onChange={onDirection} options={[
        { value: 'both', label: 'Both' },
        { value: 'forward', label: <><i style={{ background: directionColors.forward }} />Structure edges</>, title: 'Structure edges through ventilation faces' },
        { value: 'reverse', label: <><i style={{ background: directionColors.reverse }} />Ventilation edges</>, title: 'Ventilation edges through structure faces' },
      ]} />
      {directionUnavailable ? <p className="ifc-muted">Direction measurement needs the 3D view.</p>
        : measured < measureTotal && <div className="ifc-progress" role="status">
          <span>Measuring directions · {measured.toLocaleString()} / {measureTotal.toLocaleString()}</span>
          <div><i style={{ width: 100 * measured / Math.max(measureTotal, 1) + '%' }} /></div>
        </div>}
    </>}
    {lens === 'refine' && <>
      <ol className="ifc-steps">
        <li><button aria-pressed={refineStep === 'candidates'} onClick={() => onRefineStep('candidates')}>
          <small>1 · Filter</small><strong>{candidates?.toLocaleString() ?? '…'}</strong> box overlaps</button></li>
        <li><button aria-pressed={refineStep === 'refined'} onClick={() => onRefineStep('refined')}>
          <small>2 · Refine</small><strong>{confirmed.toLocaleString()}</strong> surface crossings</button></li>
      </ol>
      <p className="ifc-lens-copy">{refineStep === 'candidates'
        ? 'Bounding boxes are cheap to compare, so they filter candidate pairs first. Many overlap without touching.'
        : 'The surface test keeps only pairs whose meshes really cross. Faded boxes were rejected.'}</p>
      {candidates !== undefined && refineStep === 'refined' && <RefineFunnel candidates={candidates} confirmed={confirmed} />}
      {candidateError && <p className="ifc-error" role="alert">{candidateError}</p>}
    </>}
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
      All <span>{total.toLocaleString()}</span>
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
      {index >= 0 ? <><strong>{index + 1}</strong> of {total.toLocaleString()}</>
        : <><strong>{total.toLocaleString()}</strong> {total === 1 ? 'result' : 'results'}</>}
      <Icon path={icons.list} />
    </button>
    <IconButton icon="right" label="Next crossing (→)" disabled={!total} onClick={() => onStep(1)} />
    {kind && <button className="ifc-filter-chip" onClick={onClearKind} title="Clear type filter">{kind}<Icon path={icons.close} /></button>}
  </section>
}

function DirectionSplit({ counts }: { counts?: DirectionCounts | null }) {
  if (counts === undefined) return <p className="ifc-muted">Measuring directions…</p>
  if (counts === null) return <p className="ifc-muted">Geometry unavailable for direction measurement.</p>
  const total = counts.forward + counts.reverse
  return <div className="ifc-split">
    <div className="ifc-split-bar" aria-hidden="true">
      <span style={{ flex: counts.forward, background: directionColors.forward }} />
      <span style={{ flex: counts.reverse, background: directionColors.reverse }} />
      {!total && <span style={{ flex: 1 }} />}
    </div>
    <dl>
      <div><dt><i style={{ background: directionColors.forward }} />Structure edges through ventilation</dt><dd>{counts.forward}</dd></div>
      <div><dt><i style={{ background: directionColors.reverse }} />Ventilation edges through structure</dt><dd>{counts.reverse}</dd></div>
    </dl>
  </div>
}

export function InspectCard({ crossing, lens, refineStep, counts, contacts, floors, contactFloors, zoomed, onZoom, onClose }: {
  crossing?: Crossing; lens: Lens; refineStep: RefineStep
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
    if (lens === 'refine' && refineStep === 'candidates') {
      body = <p className="ifc-verdict" data-kind="candidate">Bounding boxes overlap</p>
    } else if (lens === 'refine') {
      body = crossing.confirmed
        ? <p className="ifc-verdict" data-kind="confirmed">Surface crossing confirmed</p>
        : <><p className="ifc-verdict" data-kind="rejected">Rejected</p><p className="ifc-muted">The boxes overlap, but the surfaces never touch.</p></>
    } else if (lens === 'directions') {
      body = <DirectionSplit counts={counts} />
    } else if (contacts !== null) {
      body = <p className="ifc-card-metric">{contacts ? <><strong>{contacts}</strong> contact {contacts === 1 ? 'point' : 'points'}</>
        : 'No contact point in this floor section'}</p>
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

export function CrossingList({ crossings, kinds, kind, activeKey, floors, lens, counts, onKind, onSelect }: {
  crossings: Crossing[]; kinds: [string, number][]; kind: string | null; activeKey: string; floors: Floor[]; lens: Lens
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
            {lens === 'directions' && direction && <i className="ifc-badge" style={{
              background: direction.forward + direction.reverse
                ? `linear-gradient(to right, ${directionColors.forward} ${100 * direction.forward / (direction.forward + direction.reverse)}%, ${directionColors.reverse} 0)`
                : lensColors.pending,
            }} />}
            {lens === 'refine' && <i className="ifc-badge" style={{ background: crossing.confirmed ? lensColors.confirmed : lensColors.candidate }}
              title={crossing.confirmed ? 'Confirmed' : 'Rejected'} />}
          </button>
        </li>
      })}
    </ul>
    {crossings.length > limit && <button className="ifc-ghost" onClick={() => setLimit(limit + 500)}>
      Show {Math.min(500, crossings.length - limit).toLocaleString()} more</button>}
  </>
}

export function InfoPanel({ bundle, showStats, onStats }: { bundle: Bundle; showStats: boolean; onStats: (show: boolean) => void }) {
  const layers = (['structure', 'ventilation', 'electrical'] as const).filter(layer => bundle.elements[layer])
  return <>
    <p className="ifc-drawer-lead">{bundle.predicate} between the structural model and each MEP discipline of the Sixty5 tower,
      computed by Pierce on the GPU. {bundle.verified ? 'Every reported object pair was checked by an independent verifier.' : 'Verification pending.'}</p>
    <h3>Geometry audit</h3>
    {layers.map(layer => {
      const excluded = bundle.exclusions[layer] ?? []
      const triangles = bundle.chunks.filter(chunk => chunk.discipline === layer).reduce((sum, chunk) => sum + chunk.triangles, 0)
      return <details key={layer} className="ifc-audit">
        <summary><i style={{ background: layerColors[layer] }} />{labels[layer]}
          <span>{bundle.elements[layer].length.toLocaleString()} elements · {(triangles / 1e6).toFixed(2)} M triangles · {excluded.length.toLocaleString()} excluded</span>
        </summary>
        {excluded.length ? <ul>{excluded.slice(0, 200).map(item => <li key={item.globalId}>{item.name || item.globalId} · {item.reason}</li>)}
          {excluded.length > 200 && <li>…and {(excluded.length - 200).toLocaleString()} more</li>}</ul>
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
