import { useCallback, useEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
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
  /** Pierce's median from the pierce_overlap CLI (5 runs). The race uses the loop's median instead; this stays for the table. */
  pierceCliMs?: number
}
type Axis = 'objects' | 'complexity'
type Recorded = {
  measuredAt: string
  hardware: { gpu: string; cpu: string; threads: number }
  method: { pierce: string; baselines: string; missing: string; pairs?: string; loop?: string }
  points: Point[]
}
const recorded = recordedData as Recorded

// Bar, tile and table order. TOUCH comes last, as on the demo's At scale tab; the colours (style.css) are the
// validated categorical slots 1-4 in this order.
const systems: { key: SystemKey; name: string; where: string; detail: string }[] = [
  { key: 'pierce', name: 'Pierce', where: 'GPU', detail: 'GPU ray tracing' },
  { key: 'tdbase', name: 'TDBase', where: 'CPU + GPU', detail: 'CPU filter, GPU refine' },
  { key: 'face', name: 'Face', where: 'CPU', detail: 'CPU, triangle BVH' },
  { key: 'touch', name: 'TOUCH', where: 'CPU', detail: 'CPU, R-tree join' },
]
const axes: { key: Axis; title: string; caption: string; xTitle: string }[] = [
  { key: 'objects', title: 'More objects', caption: 'Random cubes of size 1–2, 12 triangles each. Only the number of cubes grows.',
    xTitle: 'Cubes per side' },
  { key: 'complexity', title: 'More complex meshes', caption: '500 × 500 spheres at fixed positions. Only the triangles per sphere grow.',
    xTitle: 'Triangles per sphere' },
]

/** Triangles per object. Every sphere of a point is a copy of one template mesh, so the division is exact. */
const perObject = (p: Point) => p.trianglesPerSide / p.objects
/** The point's value on its x axis: cubes per side, or triangles per sphere. */
const tick = (p: Point) => (p.axis === 'objects' ? p.objects : perObject(p)).toLocaleString('en-US')
const pointName = (p: Point) => p.axis === 'objects' ? `${p.objects.toLocaleString('en-US')} cubes per side`
  : `${perObject(p).toLocaleString('en-US')} triangles per sphere`

/**
 * Every Pierce figure in the race comes from one run, so the bar, the ratios and the answer count agree: the median
 * query of the back-to-back loop when the point has one. A live re-run has no loop and keeps the CLI median.
 */
function withPierceBasis(p: Point): Point {
  const cli = p.systems.pierce?.medianMs, loopMedian = p.pierceLoop?.queryMedianMs
  if (loopMedian == null) return { ...p, pierceCliMs: cli }
  return { ...p, pierceCliMs: cli, systems: { ...p.systems, pierce: { ...p.systems.pierce, medianMs: loopMedian } } }
}

// Numbers in English format, like the demo's tabs: 47,088 triangles, 0.52 ms.
const ms = (value: number) => value >= 1000 ? `${(value / 1000).toLocaleString('en-US', { maximumFractionDigits: value >= 10_000 ? 0 : 1 })} s`
  : `${value.toLocaleString('en-US', { maximumFractionDigits: value >= 10 ? 0 : value >= 1 ? 1 : 2 })} ms`
const times = (ratio: number) => `${ratio.toLocaleString('en-US', { maximumFractionDigits: ratio >= 10 ? 0 : 1 })}×`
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
  fast: `Fast-forward · ${Math.round(speed).toLocaleString('en-US')}×` })[speedKind(speed)]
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

function RaceChart({ points, selected, onSelect, run, onReplay, xTitle }: {
  points: Point[]; selected: number; onSelect: (i: number) => void; run: string; onReplay: () => void; xTitle: string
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

  const width = 760, height = 356, left = 80, right = 16, top = 30, bottom = 64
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
  const loop = point.pierceLoop
  // The loop's window is the slowest baseline's median on this point; name that baseline next to Pierce's count.
  const windowSystem = loop && systems.find(s => s.key !== 'pierce' && point.systems[s.key]?.medianMs === loop.windowMs)
  const answered = loop ? answersBy(loop, Math.min(clock, loop.windowMs)) : undefined
  const changeScale = (next: Scale) => {
    if (running) skip()
    setTarget(next)
    animateTo(next === 'linear' ? 1 : 0)
  }
  const onTickKey = (event: KeyboardEvent, i: number) => {
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    onSelect(i)
  }
  const yTitle = `Median query time (${running || target === 'linear' ? 'linear' : 'log'} scale)`

  return <article className="scale-panel" aria-labelledby="race-title">
    <div className="race-head">
      <h2 id="race-title">Query time</h2>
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
        {running ? speedLabel(speed) : morphing ? (target === 'log' ? 'Switching to a log axis' : 'Switching to a linear axis')
          : 'Finished'}</span>
    </div>
    <div className="race-chart">
      <svg viewBox={`0 0 ${width} ${height}`} role="img"
        aria-label={`${yTitle} per system for each workload. ${points.map(p =>
          `${pointName(p)}: ${systems.map(s => `${s.name} ${p.systems[s.key]?.medianMs !== undefined ? ms(p.systems[s.key].medianMs!) : 'not measured'}`).join(', ')}`).join('. ')}`}>
        <rect className="selected-band" x={left + band * selected + 4} y={top - 22} width={band - 8} height={base - top + 22 + 38} rx={10} />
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
        <text className="axis-title" transform={`translate(16 ${(top + base) / 2}) rotate(-90)`} textAnchor="middle">{yTitle}</text>
        <text className="axis-title" x={left + plotWidth / 2} y={height - 6} textAnchor="middle">{xTitle}</text>
        {points.map((p, i) => systems.map((s, k) => <rect key={`hit-${p.id}-${s.key}`} className="hit"
          x={barX(i, k) - gap / 2} y={top} width={barWidth + gap} height={base - top}
          onMouseEnter={() => setHover({ point: i, system: s.key, x: barX(i, k) + barWidth / 2,
            y: Math.min(y(Math.min(p.systems[s.key]?.medianMs ?? 0, clock)), base - 2) })}
          onMouseLeave={() => setHover(null)} onClick={() => onSelect(i)} />))}
        {/* The x-axis labels are the workload selector. */}
        {points.map((p, i) => {
          const label = tick(p), pill = label.length * 7 + 22, middle = left + band * (i + .5)
          return <g key={`tick-${p.id}`} className="x-tick" role="button" tabIndex={0} aria-pressed={i === selected}
            aria-label={`Select ${pointName(p)}`} onClick={() => onSelect(i)} onKeyDown={event => onTickKey(event, i)}>
            <rect className="x-tick-hit" x={left + band * i} y={base} width={band} height={36} />
            <rect className="x-tick-pill" x={middle - pill / 2} y={base + 9} width={pill} height={22} rx={11} />
            <text x={middle} y={base + 24} textAnchor="middle">{label}</text>
          </g>
        })}
      </svg>
      {hover && hovered && <div className="race-tooltip" role="status"
        style={{ left: `${100 * hover.x / width}%`, top: `${100 * hover.y / height}%` }}>
        <strong>{systems.find(s => s.key === hover.system)!.name} · {pointName(hovered)}</strong>
        {hovered.systems[hover.system]?.medianMs !== undefined
          ? <><span>Median query time<b>{ms(hovered.systems[hover.system].medianMs!)}</b></span>
            {hover.system !== 'pierce' && <span>Compared with Pierce<b>{versusPierce(hovered, hover.system)}</b></span>}
            {hovered.systems[hover.system].threads !== undefined &&
              <span>CPU threads<b>{hovered.systems[hover.system].threads}
                {Object.entries(hovered.systems[hover.system].byThreads ?? {})
                  .filter(([n, r]) => Number(n) !== hovered.systems[hover.system].threads && r.medianMs !== undefined)
                  .map(([n, r]) => ` (${n}: ${ms(r.medianMs!)})`).join('')}</b></span>}</>
          : <span>{statusText(hovered.systems[hover.system] ?? { status: 'not-prepared' })}</span>}
      </div>}
    </div>
    <ol className="finish" aria-label={`Results for ${pointName(point)}`}>
      {systems.map(s => {
        const result = point.systems[s.key], value = result?.medianMs
        const done = value !== undefined && clock >= value
        return <li key={s.key} className={done ? 'done' : ''} title={s.detail}>
          <span className="finish-name"><i className={`swatch series-${s.key}`} />{s.name}<small>{s.where}</small></span>
          {value === undefined ? <span className="finish-time muted">{statusText(result ?? { status: 'not-prepared' })}</span>
            : done ? <>
              <span className="finish-time">{ms(value)}</span>
              {s.key !== 'pierce' && <span className="finish-ratio">{versusPierce(point, s.key)}</span>}
            </> : <span className="finish-time muted">running…</span>}
          {s.key === 'pierce' && answered !== undefined && <span className="finish-count"
            title="Measured: Pierce ran this query back to back until its query times added up to the slowest baseline's median">
            <strong className="finish-counter">{answered.toLocaleString('en-US')}</strong>
            {clock < loop!.windowMs ? 'answers so far, back to back'
              : windowSystem ? `answers while ${windowSystem.name} answered once` : `answers in ${ms(loop!.windowMs)}`}</span>}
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
  // A live re-run measures Pierce with its CLI only, so its point drops the recorded loop (another session).
  const points = recorded.points.filter(p => p.axis === axis)
    .map(p => withPierceBasis(live[p.id] ? { ...p, ...live[p.id], pierceLoop: undefined } : p))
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
  return <main className="scale-root">
    <ExplorerHeader />
    <section className="workload" aria-labelledby="scale-title">
      <h1 id="scale-title">Scale experiment</h1>
      <p>Pierce and three baselines on identical inputs, growing one dimension at a time.</p>
      <div className="axis-toggle" role="group" aria-label="What grows">
        {axes.map(a => <button key={a.key} aria-pressed={axis === a.key} disabled={pending} onClick={() => setAxis(a.key)}>{a.title}</button>)}
      </div>
      <p className="axis-caption">{axisInfo.caption}</p>
      <div className="facts">
        {axis === 'objects' ? <span><strong>{point.objects.toLocaleString('en-US')}</strong> cubes per side</span>
          : <span><strong>{perObject(point).toLocaleString('en-US')}</strong> triangles per sphere</span>}
        <span><strong>{point.trianglesPerSide.toLocaleString('en-US')}</strong> triangles per side</span>
        <span><strong>{point.pairs?.toLocaleString('en-US') ?? '—'}</strong> result pairs</span>
      </div>
      <div className="actions">
        <button disabled={pending} onClick={() => void rerun()}>Run this point again</button>
        <p role="status">{pending ? 'Running Pierce, then the baselines in WSL…'
          : isLive ? `Live run · ${measuredAt ? new Date(measuredAt).toLocaleTimeString('en-GB') : ''}. Systems slower than 15 s show their recorded time.`
          : measuredAt ? `Recorded ${measuredAt.slice(0, 10)}.`
          : 'This point has not been measured yet.'}</p>
      </div>
      {error && <p role="alert">{error}</p>}
    </section>
    <RaceChart points={points} selected={selected} onSelect={select} run={`${axis}-${replays}`}
      onReplay={() => setReplays(n => n + 1)} xTitle={axisInfo.xTitle} />
    <details className="scale-panel scale-table">
      <summary>Show values as a table</summary>
      <div className="memory-table-scroll">
        <table>
          <thead><tr><th scope="col">Workload</th><th scope="col">Triangles per side</th><th scope="col">Result pairs</th>
            {systems.map(s => <th scope="col" key={s.key}>{s.key === 'pierce' ? 'Pierce, back to back' : s.name}</th>)}
            <th scope="col">Pierce, 5 runs (CLI)</th><th scope="col">Pierce answers in the slowest baseline’s time</th></tr></thead>
          <tbody>{points.map(p => <tr key={p.id}>
            <th scope="row">{pointName(p)}</th><td className="memory-number">{p.trianglesPerSide.toLocaleString('en-US')}</td>
            <td className="memory-number">{p.pairs?.toLocaleString('en-US') ?? '—'}</td>
            {systems.map(s => { const r = p.systems[s.key]
              return <td key={s.key} className="memory-number">{s.key === 'pierce' && !p.pierceLoop ? '—'
                : r?.medianMs !== undefined ? ms(r.medianMs) : statusText(r ?? { status: 'not-prepared' })}</td> })}
            <td className="memory-number">{p.pierceCliMs !== undefined ? ms(p.pierceCliMs) : '—'}</td>
            <td className="memory-number">{p.pierceLoop ? p.pierceLoop.completedMs.length.toLocaleString('en-US') : '—'}</td>
          </tr>)}</tbody>
        </table>
      </div>
    </details>
    <details className="scale-panel scale-table">
      <summary>How this was measured</summary>
      <ul className="scale-method">
        <li><strong>Pierce:</strong> {recorded.method.loop} The bar, the ratios and the answer count all come from
          this one run; the bar is its median query. The ratios compare medians, while the count includes every query
          of the run, the slower ones too, so the two differ slightly.</li>
        <li><strong>Pierce, 5 runs (table only):</strong> {recorded.method.pierce}</li>
        <li><strong>Baselines:</strong> {recorded.method.baselines}</li>
        {recorded.method.pairs && <li><strong>Pairs:</strong> {recorded.method.pairs}</li>}
        <li><strong>Run this point again:</strong> Pierce runs with its command-line tool (5 runs), so a live point
          has no answer count; systems slower than 15 s keep their recorded time.</li>
      </ul>
    </details>
    <footer>
      <span>Measured on one laptop: {recorded.hardware.gpu} for Pierce; {recorded.hardware.cpu} ({recorded.hardware.threads} threads)
        under WSL for the baselines.</span>
      <span>Spheres finer than {perObject(recorded.points.filter(p => p.axis === 'complexity').at(-1)!).toLocaleString('en-US')} triangles
        exceed the 8 GB GPU.</span>
    </footer>
  </main>
}
