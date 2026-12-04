import { useState } from 'react'
import { ExplorerHeader } from './ExplorerHeader'
import recordedData from './scale-experiment.json'

type SystemKey = 'pierce' | 'face' | 'touch' | 'tdbase'
type SystemResult = {
  status: 'measured' | 'timeout' | 'not-prepared' | 'missing'
  medianMs?: number; runsMs?: number[]; timeoutS?: number; source?: 'live' | 'recorded'
}
type Point = {
  id: string; axis: Axis; label: string; objects: number; trianglesPerSide: number
  pairs: number | null; measuredAt?: string; systems: Record<SystemKey, SystemResult>
}
type Axis = 'objects' | 'complexity'
type Recorded = {
  measuredAt: string
  hardware: { gpu: string; cpu: string; threads: number }
  method: { pierce: string; baselines: string; missing: string }
  points: Point[]
}
const recorded = recordedData as Recorded

const systems: { key: SystemKey; name: string; where: string }[] = [
  { key: 'pierce', name: 'Pierce', where: 'GPU ray tracing' },
  { key: 'face', name: 'Face', where: 'CPU, triangle BVH' },
  { key: 'touch', name: 'TOUCH', where: 'CPU, R-tree join' },
  { key: 'tdbase', name: 'TDBase', where: 'CPU filter, GPU refine' },
]
const axes: { key: Axis; title: string; caption: string }[] = [
  { key: 'objects', title: 'More objects', caption: 'Random cubes, sizes 1–2, fixed selectivity. The number of objects grows; each mesh stays 12 triangles.' },
  { key: 'complexity', title: 'More complex meshes', caption: '500 × 500 spheres at fixed positions. The tessellation of every sphere grows; the result stays the same.' },
]

const ms = (value: number) => value >= 1000 ? `${(value / 1000).toLocaleString(undefined, { maximumFractionDigits: value >= 10_000 ? 0 : 1 })} s`
  : `${value.toLocaleString(undefined, { maximumFractionDigits: value >= 10 ? 0 : value >= 1 ? 1 : 2 })} ms`
const times = (ratio: number) => `${ratio.toLocaleString(undefined, { maximumFractionDigits: ratio >= 10 ? 0 : 1 })}×`
const statusText = (result: SystemResult) => result.status === 'timeout' ? `Timed out (> ${result.timeoutS} s)`
  : result.status === 'not-prepared' ? 'Not measured' : result.status === 'missing' ? 'Not measured yet' : ''

function logDomain(points: Point[]) {
  const values = points.flatMap(p => systems.map(s => p.systems[s.key]?.medianMs).filter((v): v is number => v !== undefined))
  if (!values.length) return [1, 1000]
  return [10 ** Math.floor(Math.log10(Math.min(...values))), 10 ** Math.ceil(Math.log10(Math.max(...values)))]
}
const decades = ([lo, hi]: number[]) => Array.from({ length: Math.round(Math.log10(hi / lo)) + 1 }, (_, i) => lo * 10 ** i)

function Race({ point, domain }: { point: Point; domain: number[] }) {
  const [lo, hi] = domain
  const share = (value: number) => 100 * Math.log10(value / lo) / Math.log10(hi / lo)
  const pierce = point.systems.pierce.medianMs
  return <article className="scale-panel" aria-labelledby="race-title">
    <h2 id="race-title">Query time · {point.label}</h2>
    <p className="scale-note">Median query time, logarithmic scale. Shorter is faster.</p>
    <div className="race">
      {systems.map(system => {
        const result = point.systems[system.key]
        const value = result?.medianMs
        return <div className="race-row" key={system.key}>
          <div className="race-name"><strong>{system.name}</strong><small>{system.where}</small></div>
          <div className="race-track">
            {value !== undefined
              ? <span className={`race-bar series-${system.key}`} style={{ width: `${Math.max(1, share(value))}%` }} />
              : <em>{statusText(result ?? { status: 'not-prepared' })}</em>}
          </div>
          <div className="race-value">
            {value !== undefined && <><strong>{ms(value)}</strong>
              <small>{system.key === 'pierce' ? 'baseline' : pierce ? `${times(value / pierce)} Pierce` : ''}
                {result.source === 'recorded' && point.systems.pierce.source === 'live' ? ' · recorded' : ''}</small></>}
          </div>
        </div>
      })}
      <div className="race-row race-axis" aria-hidden="true">
        <div />
        <div className="race-ticks">{decades(domain).map(tick =>
          <span key={tick} style={{ left: `${share(tick)}%` }}>{ms(tick)}</span>)}</div>
        <div />
      </div>
    </div>
  </article>
}

function Trend({ points, selected, onSelect, domain }: { points: Point[]; selected: number; onSelect: (i: number) => void; domain: number[] }) {
  const [hover, setHover] = useState<number | null>(null)
  const width = 760, height = 300, left = 64, right = 96, top = 20, bottom = 46
  const [lo, hi] = domain
  const x = (i: number) => left + (points.length === 1 ? 0 : i * (width - left - right) / (points.length - 1))
  const y = (v: number) => top + (height - top - bottom) * (1 - Math.log10(v / lo) / Math.log10(hi / lo))
  const step = (width - left - right) / Math.max(1, points.length - 1)
  const active = hover ?? selected
  return <article className="scale-panel" aria-labelledby="trend-title">
    <h2 id="trend-title">Across the whole axis</h2>
    <ul className="scale-legend" aria-label="Systems">
      {systems.map(s => <li key={s.key}><span className={`swatch series-${s.key}`} />{s.name}</li>)}
    </ul>
    <div className="trend-wrap">
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label="Median query time per system across the axis, logarithmic scale">
        {decades(domain).map(tick => <g key={tick} className="grid">
          <line x1={left} x2={width - right} y1={y(tick)} y2={y(tick)} />
          <text x={left - 10} y={y(tick) + 4} textAnchor="end">{ms(tick)}</text>
        </g>)}
        <line className="selected-rule" x1={x(selected)} x2={x(selected)} y1={top} y2={height - bottom} />
        {points.map((p, i) => <text key={p.id} className="x-label" x={x(i)} y={height - bottom + 22} textAnchor="middle">{p.label.replace(' cubes', '').replace(' spheres', '')}</text>)}
        {systems.map(s => {
          const series = points.map((p, i) => ({ i, v: p.systems[s.key]?.medianMs }))
          const segments: { i: number; v: number }[][] = [[]]
          series.forEach(d => d.v === undefined ? segments.push([]) : segments[segments.length - 1].push(d as { i: number; v: number }))
          const last = [...series].reverse().find(d => d.v !== undefined)
          return <g key={s.key} className={`series series-${s.key}`}>
            {segments.filter(seg => seg.length > 1).map((seg, k) =>
              <polyline key={k} points={seg.map(d => `${x(d.i)},${y(d.v)}`).join(' ')} />)}
            {series.map(d => d.v !== undefined && <circle key={d.i} cx={x(d.i)} cy={y(d.v)} r={d.i === active ? 6 : 4} />)}
            {last && <text className="direct-label" x={x(last.i) + 12} y={y(last.v!) + 4}>{s.name}</text>}
          </g>
        })}
        {points.map((p, i) => <rect key={p.id} className="hit" x={x(i) - step / 2} y={top} width={step} height={height - top - bottom}
          onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)} onClick={() => onSelect(i)}>
          <title>{p.label}</title></rect>)}
      </svg>
      {hover !== null && <div className="trend-tooltip" style={{ left: `${100 * x(hover) / width}%` }} role="status">
        <strong>{points[hover].label}</strong>
        {systems.map(s => {
          const r = points[hover].systems[s.key]
          return <span key={s.key}><i className={`swatch series-${s.key}`} />{s.name}<b>{r?.medianMs !== undefined ? ms(r.medianMs) : statusText(r ?? { status: 'not-prepared' })}</b></span>
        })}
      </div>}
    </div>
    <p className="scale-note">Click a column to select that point. Missing points were not measured or timed out; see the table.</p>
  </article>
}

export function ScaleExperiment() {
  const [axis, setAxis] = useState<Axis>('objects')
  const [index, setIndex] = useState<Record<Axis, number>>({ objects: 3, complexity: 3 })
  const [live, setLive] = useState<Record<string, Point>>({})
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const points = recorded.points.filter(p => p.axis === axis).map(p => live[p.id] ? { ...p, ...live[p.id] } : p)
  const selected = Math.min(index[axis], points.length - 1)
  const point = points[selected]
  const domain = logDomain(points)
  const axisInfo = axes.find(a => a.key === axis)!

  async function rerun() {
    setPending(true)
    setError('')
    try {
      const response = await fetch('/api/experiments/scale', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pointId: point.id }),
      })
      const data = await response.json()
      if (!response.ok) throw new Error(data.detail?.message ?? data.detail ?? 'Scale experiment failed.')
      setLive(previous => ({ ...previous, [point.id]: data }))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setPending(false)
    }
  }

  const isLive = !!live[point.id]
  const measuredAt = isLive ? live[point.id].measuredAt : point.measuredAt
  const when = measuredAt ? new Date(measuredAt).toLocaleString() : ''
  return <main className="scale-root">
    <ExplorerHeader />
    <section className="workload" aria-labelledby="scale-title">
      <h1 id="scale-title">Scale experiment</h1>
      <p>Grow one dimension at a time and compare Pierce with three baselines on identical inputs. Pierce runs on the GPU; Face, TOUCH, and TDBase run under WSL.</p>
      <div className="axis-toggle" role="group" aria-label="What grows">
        {axes.map(a => <button key={a.key} aria-pressed={axis === a.key} disabled={pending} onClick={() => setAxis(a.key)}>{a.title}</button>)}
      </div>
      <p className="axis-caption">{axisInfo.caption}</p>
      <label className="scale-slider">
        <span>Workload size</span>
        <input type="range" min={0} max={points.length - 1} step={1} value={selected} disabled={pending}
          onChange={event => setIndex(previous => ({ ...previous, [axis]: Number(event.target.value) }))}
          aria-valuetext={point.label} />
        <span className="slider-ticks" aria-hidden="true">{points.map((p, i) =>
          <span key={p.id} className={i === selected ? 'current' : ''}>{p.label.replace(' cubes', '').replace(' spheres', '')}</span>)}</span>
      </label>
      <div className="facts">
        <span><strong>{point.objects.toLocaleString()}</strong> objects per side</span>
        <span><strong>{point.trianglesPerSide.toLocaleString()}</strong> triangles per side</span>
        <span><strong>{point.pairs?.toLocaleString() ?? '—'}</strong> result pairs (Pierce)</span>
      </div>
      <div className="actions">
        <button disabled={pending} onClick={() => void rerun()}>Run this point again</button>
        <p role="status">{pending ? 'Running Pierce, then the baselines in WSL…'
          : isLive ? `Live run · ${when}. Systems slower than 15 s show their recorded time.`
          : when ? `Recorded results · ${when} · ${recorded.hardware.gpu} and ${recorded.hardware.cpu}.`
          : 'This point has not been measured yet.'}</p>
      </div>
      {error && <p role="alert">{error}</p>}
    </section>
    <Race point={point} domain={domain} />
    <Trend points={points} selected={selected} domain={domain} onSelect={i => setIndex(previous => ({ ...previous, [axis]: i }))} />
    <details className="scale-panel scale-table">
      <summary>Show values as a table</summary>
      <div className="memory-table-scroll">
        <table>
          <thead><tr><th scope="col">Workload</th><th scope="col">Triangles per side</th>
            {systems.map(s => <th scope="col" key={s.key}>{s.name}</th>)}</tr></thead>
          <tbody>{points.map(p => <tr key={p.id}>
            <th scope="row">{p.label}</th><td className="memory-number">{p.trianglesPerSide.toLocaleString()}</td>
            {systems.map(s => { const r = p.systems[s.key]
              return <td key={s.key} className="memory-number">{r?.medianMs !== undefined ? ms(r.medianMs) : statusText(r ?? { status: 'not-prepared' })}</td> })}
          </tr>)}</tbody>
        </table>
      </div>
    </details>
    <footer>
      <span>Pierce: {recorded.method.pierce} {recorded.method.baselines} {recorded.method.missing}</span>
      <span>Measured on one laptop: {recorded.hardware.gpu} for Pierce; {recorded.hardware.cpu} ({recorded.hardware.threads} threads) under WSL for the baselines. Spheres beyond stage 4 exceed the 8 GB GPU.</span>
    </footer>
  </main>
}
