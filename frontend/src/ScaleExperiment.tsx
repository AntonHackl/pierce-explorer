import { useCallback, useEffect, useRef, useState } from 'react'
import { ExplorerHeader } from './ExplorerHeader'
import recordedData from './scale-experiment.json'

type SystemKey = 'pierce' | 'face' | 'touch' | 'tdbase'
type SystemResult = {
  status: 'measured' | 'timeout' | 'not-prepared' | 'missing'
  medianMs?: number; runsMs?: number[]; timeoutS?: number; source?: 'live' | 'recorded'
  pairsRuns?: number[]
  /** Face and TOUCH: the OpenMP thread count whose median is shown, and the median of each count tried. */
  threads?: number; byThreads?: Record<string, { medianMs?: number }>
}
type Point = {
  id: string; axis: Axis; label: string; objects: number; trianglesPerSide: number
  pairs: number | null; measuredAt?: string; systems: Record<SystemKey, SystemResult>
  /** Pierce queried back to back until its measured query times add up to the slowest baseline's time; the running sum at each answer (backend measure_loops). */
  pierceLoop?: { windowMs: number; completedMs: number[]; queryMedianMs: number | null; warmupS: number }
}
type Axis = 'objects' | 'complexity'
type Recorded = {
  measuredAt: string
  hardware: { gpu: string; cpu: string; threads: number }
  method: { pierce: string; baselines: string; missing: string; pairs?: string; loop?: string }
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
/** How a system compares with Pierce on one point, e.g. "50× slower". */
function versusPierce(point: Point, key: SystemKey) {
  const value = point.systems[key]?.medianMs, pierce = point.systems.pierce.medianMs
  if (key === 'pierce' || value === undefined || pierce === undefined) return ''
  return value >= pierce ? `${times(value / pierce)} slower` : `${times(pierce / value)} faster`
}

const medians = (points: Point[]) =>
  points.flatMap(p => systems.map(s => p.systems[s.key]?.medianMs).filter((v): v is number => v !== undefined))
function logDomain(points: Point[]) {
  const values = medians(points)
  if (!values.length) return [1, 1000]
  // Bottom on a whole decade; top just above the slowest bar, leaving room for its value label.
  return [10 ** Math.floor(Math.log10(Math.min(...values))), Math.max(...values) * 2]
}
const decades = ([lo, hi]: number[]) => Array.from({ length: Math.floor(Math.log10(hi / lo) + 1e-9) + 1 }, (_, i) => lo * 10 ** i)

// The replay is a stopwatch: a linear time axis and real time, so bar lengths and waiting times compare truthfully.
// Two exceptions, both named in a badge like a video player's: a race that would be over in under
// SLOW_MOTION_BELOW_MS starts in slow motion, and while systems are still running after SPEED_STEP_MS of
// screen time at one speed, playback speeds up 10×.
const SLOW_MOTION_BELOW_MS = 3000
const SPEED_STEP_MS = 4000

/** Real time, or the slow motion (1/2, 1/5, 1/10, …) that stretches the race to about SLOW_MOTION_BELOW_MS. */
function startSpeed(slowest: number) {
  if (slowest >= SLOW_MOTION_BELOW_MS) return 1
  const wanted = slowest / SLOW_MOTION_BELOW_MS
  const power = 10 ** Math.floor(Math.log10(wanted))
  return [5, 2, 1].map(factor => factor * power).find(speed => speed <= wanted) ?? power
}

/** Stopwatch time and playback speed after `elapsed` ms on screen. */
function playback(elapsed: number, start: number) {
  let clock = 0, speed = start, left = elapsed
  while (left > SPEED_STEP_MS) {
    clock += speed * SPEED_STEP_MS
    left -= SPEED_STEP_MS
    speed *= 10
  }
  return { clock: clock + speed * left, speed }
}

function useStopwatch(slowest: number, run: string) {
  const [state, setState] = useState({ clock: slowest, speed: startSpeed(slowest) })
  const frame = useRef(0)
  useEffect(() => {
    const start = startSpeed(slowest)
    let reduce = false
    try { reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches } catch { /* no matchMedia */ }
    if (reduce || !(slowest > 0)) { setState({ clock: slowest, speed: start }); return }
    const started = performance.now()
    const tick = (now: number) => {
      const next = playback(now - started, start)
      if (next.clock >= slowest) { setState({ clock: slowest, speed: next.speed }); return }
      setState(next)
      frame.current = requestAnimationFrame(tick)
    }
    setState({ clock: 0, speed: start })
    frame.current = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame.current)
  }, [slowest, run])
  const skip = useCallback(() => {
    cancelAnimationFrame(frame.current)
    setState(previous => ({ ...previous, clock: slowest }))
  }, [slowest])
  return { ...state, running: state.clock < slowest, skip }
}

const speedKind = (speed: number) => Math.abs(speed - 1) < 1e-9 ? 'real' : speed < 1 ? 'slow' : 'fast'
const speedLabel = (speed: number) => ({ slow: `Slow motion · 1/${Math.round(1 / speed)} speed`, real: 'Real time',
  fast: `Fast-forward · ${Math.round(speed).toLocaleString()}×` })[speedKind(speed)]
const stopwatch = (value: number) => value < 1000
  ? `${value.toFixed(value < 10 ? 2 : value < 100 ? 1 : 0)} ms` : `${(value / 1000).toFixed(2)} s`
/** Round gridlines (1, 2 or 5 × a power of ten) from 0 to `max`. */
function linearTicks(max: number) {
  const rough = max / 5, power = 10 ** Math.floor(Math.log10(rough)), fraction = rough / power
  const step = power * (fraction < 1.5 ? 1 : fraction < 3.5 ? 2 : fraction < 7.5 ? 5 : 10)
  return Array.from({ length: Math.floor(max / step + 1e-9) + 1 }, (_, i) => i * step)
}

type Hover = { point: number; system: SystemKey; x: number; y: number }
type Scale = 'linear' | 'log'

// After the race the axis morphs from linear into log: through power scales ((v/lo)^λ, λ from 1 to 0),
// so every frame is a proper scale and the bars keep their order.
const MORPH_DELAY_MS = 500
const MORPH_MS = 1400
const clamp01 = (value: number) => Math.min(1, Math.max(0, value))
const ease = (p: number) => p < .5 ? 2 * p * p : 1 - (-2 * p + 2) ** 2 / 2

/** λ = 1 is linear, 0 is logarithmic; animateTo eases between them. */
function useScaleMorph() {
  const [lambda, setLambdaState] = useState(0)
  const current = useRef(0)
  const handles = useRef({ frame: 0, timeout: 0 })
  const set = useCallback((value: number) => { current.current = value; setLambdaState(value) }, [])
  const cancel = useCallback(() => {
    cancelAnimationFrame(handles.current.frame)
    window.clearTimeout(handles.current.timeout)
  }, [])
  const animateTo = useCallback((target: number, delay = 0) => {
    cancel()
    let reduce = false
    try { reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches } catch { /* no matchMedia */ }
    if (reduce) { set(target); return }
    handles.current.timeout = window.setTimeout(() => {
      const from = current.current, started = performance.now()
      const tick = (now: number) => {
        const progress = clamp01((now - started) / MORPH_MS)
        set(from + (target - from) * ease(progress))
        if (progress < 1) handles.current.frame = requestAnimationFrame(tick)
      }
      handles.current.frame = requestAnimationFrame(tick)
    }, delay)
  }, [cancel, set])
  useEffect(() => cancel, [cancel])
  return { lambda, set, cancel, animateTo }
}

/** How many of Pierce's back-to-back answers were ready by `time` (completion times are sorted). */
function answersBy(loop: Point['pierceLoop'], time: number) {
  if (!loop) return undefined
  const times = loop.completedMs
  let low = 0, high = times.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (times[middle] <= time) low = middle + 1
    else high = middle
  }
  return low
}

/** Keep gridlines at least `gap` px apart, from the top down, so bunched ones do not overlap. */
function spaced(ticks: number[], y: (v: number) => number, gap = 14) {
  const kept: number[] = []
  for (const tick of [...ticks].sort((a, b) => b - a)) {
    if (!kept.length || y(tick) - y(kept[kept.length - 1]) >= gap) kept.push(tick)
  }
  return kept
}

function RaceChart({ points, selected, onSelect, run, onReplay }: {
  points: Point[]; selected: number; onSelect: (i: number) => void; run: string; onReplay: () => void
}) {
  const values = medians(points)
  const slowest = values.length ? Math.max(...values) : 0
  const fastest = values.length ? Math.min(...values) : 0
  const { clock, speed, running, skip } = useStopwatch(slowest, run)
  const { lambda, set: setLambda, cancel: cancelMorph, animateTo } = useScaleMorph()
  const [target, setTarget] = useState<Scale>('log')
  const [hover, setHover] = useState<Hover | null>(null)
  const wasRunning = useRef(false)
  // The race runs on a linear axis; half a second after it ends, the axis morphs into log on its own.
  useEffect(() => {
    if (running) {
      cancelMorph()
      setLambda(1)
      setTarget('linear')
    } else if (wasRunning.current) {
      setTarget('log')
      animateTo(0, MORPH_DELAY_MS)
    }
    wasRunning.current = running
  }, [running, cancelMorph, setLambda, animateTo])

  const width = 760, height = 340, left = 64, right = 16, top = 30, bottom = 48
  const plotWidth = width - left - right, base = height - bottom
  // During the race the linear axis zooms out with the stopwatch, so the clock sits at the same height near the top.
  const linearMax = Math.max(fastest * 3, Math.min(clock, slowest) * 1.12)
  const lo = logDomain(points)[0], hi = Math.max(slowest * 1.12, lo * 10)
  const position = (v: number) => {
    if (running) return v / linearMax
    const ratio = Math.max(v, lo) / lo, range = hi / lo
    return lambda < 1e-3 ? Math.log(ratio) / Math.log(range) : (ratio ** lambda - 1) / (range ** lambda - 1)
  }
  const y = (v: number) => base - (base - top) * position(v)
  const morphing = !running && lambda > 1e-3 && lambda < 1 - 1e-3
  // Linear gridlines fade out and the decade gridlines fade in while the axis morphs.
  const gridSets = running ? [{ key: 'linear', ticks: linearTicks(linearMax), opacity: 1 }] : [
    { key: 'linear', ticks: linearTicks(hi), opacity: clamp01((lambda - .3) / .5) },
    { key: 'log', ticks: decades([lo, hi]), opacity: clamp01((.8 - lambda) / .5) },
  ]
  const band = plotWidth / points.length
  const gap = 2
  const barWidth = Math.min(24, (band * 0.72 - gap * (systems.length - 1)) / systems.length)
  const groupWidth = barWidth * systems.length + gap * (systems.length - 1)
  const barX = (i: number, s: number) => left + band * i + (band - groupWidth) / 2 + s * (barWidth + gap)
  // Column with a 4px rounded cap and a square foot on the baseline; at least 2px tall so a finished bar stays visible.
  const column = (x: number, value: number) => {
    const top = Math.min(y(value), base - 2), h = base - top, r = Math.min(4, h, barWidth / 2)
    return `M${x},${base}V${top + r}Q${x},${top} ${x + r},${top}H${x + barWidth - r}Q${x + barWidth},${top} ${x + barWidth},${top + r}V${base}Z`
  }
  const point = points[selected]
  const hovered = hover && points[hover.point]
  const start = startSpeed(slowest)
  const loop = point.pierceLoop
  const changeScale = (next: Scale) => {
    if (running) skip()
    setTarget(next)
    animateTo(next === 'linear' ? 1 : 0)
  }

  return <article className="scale-panel" aria-labelledby="race-title">
    <div className="race-head">
      <div>
        <h2 id="race-title">Query time on a stopwatch</h2>
        <p className="scale-note">All systems start together. A bar stops growing when that system has its answer.</p>
      </div>
      <div className="race-controls">
        <div className="scale-toggle" role="group" aria-label="Time axis">
          {(['linear', 'log'] as Scale[]).map(option => <button key={option} aria-pressed={target === option}
            onClick={() => changeScale(option)}>{option === 'linear' ? 'Linear' : 'Log'}</button>)}
        </div>
        {running ? <button className="secondary-light" onClick={skip}>Skip to end</button>
          : <button className="secondary-light" onClick={onReplay}>Replay</button>}
      </div>
    </div>
    <div className="stopwatch" role="timer" aria-live="off">
      <span className="stopwatch-time">{stopwatch(Math.min(clock, slowest))}</span>
      <span className="speed-badge" data-speed={running ? speedKind(speed) : morphing ? 'scale' : 'done'}>
        {running ? speedLabel(speed) : morphing ? (target === 'log'
          ? 'Switching to a log axis · each gridline 10× the one below' : 'Switching to a linear axis') : 'Finished'}</span>
    </div>
    <ul className="scale-legend" aria-label="Systems">
      {systems.map(s => <li key={s.key}><span className={`swatch series-${s.key}`} />{s.name}<small>{s.where}</small></li>)}
    </ul>
    <div className="race-chart">
      <svg viewBox={`0 0 ${width} ${height}`} role="img"
        aria-label={`Median query time per system for each workload, ${target === 'linear' ? 'linear' : 'logarithmic'} scale. ${points.map(p =>
          `${p.label}: ${systems.map(s => `${s.name} ${p.systems[s.key]?.medianMs !== undefined ? ms(p.systems[s.key].medianMs!) : 'not measured'}`).join(', ')}`).join('. ')}`}>
        <rect className="selected-band" x={left + band * selected + 4} y={top - 22} width={band - 8} height={base - top + 22 + 40} rx={10} />
        {gridSets.map(set => set.opacity > 0 && <g key={set.key} style={{ opacity: set.opacity }}>
          {spaced(set.ticks, y).map(tick => <g key={tick} className="grid">
            <line x1={left} x2={width - right} y1={y(tick)} y2={y(tick)} />
            <text x={left - 10} y={y(tick) + 4} textAnchor="end">{ms(tick)}</text>
          </g>)}
        </g>)}
        {points.map((p, i) => systems.map((s, k) => {
          const value = p.systems[s.key]?.medianMs
          const x = barX(i, k)
          if (value === undefined) return <text key={`${p.id}-${s.key}`} className="bar-missing" x={x + barWidth / 2} y={base - 6}
            textAnchor="middle">–</text>
          const shown = Math.min(value, clock)
          // Values sit in the tiles below and the tooltip: a label wider than a 24px column would hit its neighbours.
          return shown > 0 && <path key={`${p.id}-${s.key}`} className={`bar series-${s.key}`} d={column(x, shown)} />
        }))}
        {running && <g className="clock" aria-hidden="true">
          <line x1={left} x2={width - right} y1={y(clock)} y2={y(clock)} />
          <text x={width - right} y={y(clock) - 6} textAnchor="end">{stopwatch(clock)}</text>
        </g>}
        <line className="baseline" x1={left} x2={width - right} y1={base} y2={base} />
        {points.map((p, i) => <text key={p.id} className={`x-label${i === selected ? ' current' : ''}`} x={left + band * (i + .5)} y={base + 24}
          textAnchor="middle">{p.label.replace(' cubes', '').replace(' spheres', '')}</text>)}
        {points.map((p, i) => systems.map((s, k) => <rect key={`hit-${p.id}-${s.key}`} className="hit"
          x={barX(i, k) - gap / 2} y={top} width={barWidth + gap} height={base - top}
          onMouseEnter={() => setHover({ point: i, system: s.key, x: barX(i, k) + barWidth / 2,
            y: Math.min(y(Math.min(p.systems[s.key]?.medianMs ?? 0, clock)), base - 2) })}
          onMouseLeave={() => setHover(null)} onClick={() => onSelect(i)} />))}
        {points.map((p, i) => <rect key={`group-${p.id}`} className="group-hit" x={left + band * i} y={base} width={band} height={bottom}
          onClick={() => onSelect(i)}><title>Select {p.label}</title></rect>)}
      </svg>
      {hover && hovered && <div className="race-tooltip" role="status"
        style={{ left: `${100 * hover.x / width}%`, top: `${100 * hover.y / height}%` }}>
        <strong>{systems.find(s => s.key === hover.system)!.name} · {hovered.label}</strong>
        {hovered.systems[hover.system]?.medianMs !== undefined
          ? <><span>Median query time<b>{ms(hovered.systems[hover.system].medianMs!)}</b></span>
            {hover.system !== 'pierce' && <span>Compared with Pierce<b>{versusPierce(hovered, hover.system)}</b></span>}
            {hover.system !== 'pierce' && answersBy(hovered.pierceLoop, hovered.systems[hover.system].medianMs!) !== undefined &&
              <span>Pierce answered meanwhile<b>{answersBy(hovered.pierceLoop, hovered.systems[hover.system].medianMs!)!.toLocaleString()}×</b></span>}
            {hovered.systems[hover.system].threads !== undefined &&
              <span>CPU threads<b>{hovered.systems[hover.system].threads}
                {Object.entries(hovered.systems[hover.system].byThreads ?? {})
                  .filter(([n, r]) => Number(n) !== hovered.systems[hover.system].threads && r.medianMs !== undefined)
                  .map(([n, r]) => ` (${n}: ${ms(r.medianMs!)})`).join('')}</b></span>}</>
          : <span>{statusText(hovered.systems[hover.system] ?? { status: 'not-prepared' })}</span>}
      </div>}
    </div>
    <p className="scale-note">{running || target === 'linear'
      ? <>Linear time axis: a bar twice as tall took twice as long. During the race the axis zooms out with the stopwatch,
        so finished bars shrink while slower systems keep going. The race {start < 1 ? `starts in slow motion (1/${Math.round(1 / start)} speed), because it takes only ${ms(slowest)} in total`
          : 'runs in real time'}; when systems are still running after {SPEED_STEP_MS / 1000} seconds it fast-forwards 10× at a time, as the badge says.</>
      : <>Logarithmic time axis: every gridline is 10× the one below, so the small times stay readable. Linear shows the true proportions.</>}
      {' '}Click a workload to select it.</p>
    <ol className="finish" aria-label={`Results for ${point.label}`}>
      {systems.map(s => {
        const result = point.systems[s.key], value = result?.medianMs
        const done = value !== undefined && clock >= value
        const meanwhile = s.key !== 'pierce' && done ? answersBy(loop, value!) : undefined
        const pierceSoFar = s.key === 'pierce' && loop ? answersBy(loop, Math.min(clock, loop.windowMs)) : undefined
        return <li key={s.key} className={done ? 'done' : ''}>
          <span className="finish-name"><i className={`swatch series-${s.key}`} />{s.name}</span>
          {value === undefined ? <span className="finish-time muted">{statusText(result ?? { status: 'not-prepared' })}</span>
            : done ? <>
              <span className="finish-time">{ms(value)}</span>
              <span className="finish-ratio">{s.key === 'pierce' ? 'finished first' : versusPierce(point, s.key)}</span>
              {meanwhile !== undefined && <span className="finish-count" title="Measured: Pierce ran this query back to back; this many answers fit into this time, counting query time only">
                Meanwhile Pierce answered <strong>{meanwhile.toLocaleString()}×</strong></span>}
            </> : <span className="finish-time muted">running…</span>}
          {pierceSoFar !== undefined && <span className="finish-count" title="Measured: Pierce ran this query back to back until its query times added up to the slowest baseline's time">
            {clock < loop!.windowMs ? 'Answers so far, back to back' : `Answers in ${ms(loop!.windowMs)}, back to back`}
            <strong className="finish-counter">{pierceSoFar.toLocaleString()}</strong></span>}
        </li>
      })}
    </ol>
  </article>
}

export function ScaleExperiment() {
  const [axis, setAxis] = useState<Axis>('objects')
  const [index, setIndex] = useState<Record<Axis, number>>({ objects: 3, complexity: 3 })
  const [live, setLive] = useState<Record<string, Point>>({})
  const [replays, setReplays] = useState(0)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const points = recorded.points.filter(p => p.axis === axis).map(p => live[p.id] ? { ...p, ...live[p.id] } : p)
  const selected = Math.min(index[axis], points.length - 1)
  const point = points[selected]
  const axisInfo = axes.find(a => a.key === axis)!
  const select = (i: number) => setIndex(previous => ({ ...previous, [axis]: i }))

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
      setReplays(n => n + 1)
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
          onChange={event => select(Number(event.target.value))}
          aria-valuetext={point.label} />
        <span className="slider-ticks" aria-hidden="true">{points.map((p, i) =>
          <span key={p.id} className={i === selected ? 'current' : ''}>{p.label.replace(' cubes', '').replace(' spheres', '')}</span>)}</span>
      </label>
      <div className="facts">
        <span><strong>{point.objects.toLocaleString()}</strong> objects per side</span>
        <span><strong>{point.trianglesPerSide.toLocaleString()}</strong> triangles per side</span>
        <span><strong>{point.pairs?.toLocaleString() ?? '—'}</strong> result pairs</span>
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
    <RaceChart points={points} selected={selected} onSelect={select} run={`${axis}-${replays}`}
      onReplay={() => setReplays(n => n + 1)} />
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
