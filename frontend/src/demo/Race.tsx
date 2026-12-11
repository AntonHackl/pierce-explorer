// The recorded race as a stopwatch, on the demo's dark theme. Copied from ScaleExperiment.tsx's RaceChart (which
// stays unchanged) and generalised: the systems, their colours and each tile's extra lines come from the caller.
// Everything in one race is one recorded session, so its ratios and Pierce's answer counts compare like with like.
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'

export type RaceSystem = { key: string; name: string; where: string; color: string }
export type RaceResult = { medianMs?: number; status: string; threads?: number; byThreads?: Record<string, { medianMs?: number }> }
export type RacePoint = {
  id: string; label: string; systems: Record<string, RaceResult>
  /** Pierce queried back to back until its query times passed the slowest baseline's median; the running sum at each answer. */
  pierceLoop?: { windowMs: number; completedMs: number[]; queryMedianMs?: number | null }
}

export const raceMs = (value: number) => value >= 1000
  ? `${(value / 1000).toLocaleString('en-US', { maximumFractionDigits: value >= 10_000 ? 0 : 2 })} s`
  : `${value.toLocaleString('en-US', { maximumFractionDigits: value >= 100 ? 0 : value >= 1 ? 1 : 2 })} ms`
const times = (ratio: number) => `${ratio.toLocaleString('en-US', { maximumFractionDigits: ratio >= 10 ? 0 : 1 })}×`
const statusText = (result: RaceResult | undefined) => !result ? 'Not measured' : result.status === 'timeout' ? 'Timed out' : 'Not measured'

/** Pierce's time a ratio is taken against: the median query of its back-to-back loop when there is one (the loop
 *  also counts the answers meanwhile), else its own median. */
export const pierceBasis = (point: RacePoint) => point.pierceLoop?.queryMedianMs ?? point.systems.pierce?.medianMs

/** How a system compares with Pierce on one point, within the same recorded session, e.g. "50× slower". */
export function versusPierce(point: RacePoint, key: string) {
  const value = point.systems[key]?.medianMs, pierce = pierceBasis(point)
  if (key === 'pierce' || value === undefined || pierce === undefined) return ''
  return value >= pierce ? `${times(value / pierce)} slower` : `${times(pierce / value)} faster`
}

const isFastest = (point: RacePoint) => {
  const pierce = point.systems.pierce?.medianMs
  return pierce !== undefined && Object.values(point.systems).every(result => result.medianMs === undefined || result.medianMs >= pierce)
}

/** How many of Pierce's back-to-back answers were ready by `time` (completion times are sorted). */
export function answersBy(loop: RacePoint['pierceLoop'], time: number) {
  if (!loop) return undefined
  const list = loop.completedMs
  let low = 0, high = list.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (list[middle] <= time) low = middle + 1
    else high = middle
  }
  return low
}

// The replay is a stopwatch: a linear time axis and real time, so bar lengths and waiting times compare truthfully.
// Two exceptions, both named in a badge: a race that would be over in under SLOW_MOTION_BELOW_MS starts in slow
// motion, and while systems are still running after SPEED_STEP_MS of screen time at one speed, playback speeds up 10×.
const SLOW_MOTION_BELOW_MS = 3000
const SPEED_STEP_MS = 4000

function startSpeed(slowest: number) {
  if (slowest >= SLOW_MOTION_BELOW_MS) return 1
  const wanted = slowest / SLOW_MOTION_BELOW_MS
  const power = 10 ** Math.floor(Math.log10(wanted))
  return [5, 2, 1].map(factor => factor * power).find(speed => speed <= wanted) ?? power
}

function playback(elapsed: number, start: number) {
  let clock = 0, speed = start, left = elapsed
  while (left > SPEED_STEP_MS) {
    clock += speed * SPEED_STEP_MS
    left -= SPEED_STEP_MS
    speed *= 10
  }
  return { clock: clock + speed * left, speed }
}

const reducedMotion = () => {
  try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches } catch { return false }
}

function useStopwatch(slowest: number, run: string) {
  const [state, setState] = useState({ clock: slowest, speed: startSpeed(slowest) })
  const frame = useRef(0)
  useEffect(() => {
    const start = startSpeed(slowest)
    if (reducedMotion() || !(slowest > 0)) { setState({ clock: slowest, speed: start }); return }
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
const decades = ([lo, hi]: number[]) => Array.from({ length: Math.floor(Math.log10(hi / lo) + 1e-9) + 1 }, (_, i) => lo * 10 ** i)

type Scale = 'linear' | 'log'
type Hover = { point: number; system: string; x: number; y: number }

// After the race the axis morphs from linear into log through power scales ((v/lo)^λ, λ from 1 to 0), so every
// frame is a proper scale and the bars keep their order.
const MORPH_DELAY_MS = 500
const MORPH_MS = 1400
const clamp01 = (value: number) => Math.min(1, Math.max(0, value))
const ease = (p: number) => p < .5 ? 2 * p * p : 1 - (-2 * p + 2) ** 2 / 2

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
    if (reducedMotion()) { set(target); return }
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

/** Keep gridlines at least `gap` px apart, from the top down, so bunched ones do not overlap. */
function spaced(ticks: number[], y: (v: number) => number, gap = 14) {
  const kept: number[] = []
  for (const tick of [...ticks].sort((a, b) => b - a)) {
    if (!kept.length || y(tick) - y(kept[kept.length - 1]) >= gap) kept.push(tick)
  }
  return kept
}

/**
 * The race. Bars follow `systems`' order; the finish tiles follow `tileOrder`. `tileDetail` adds a system's own
 * lines to its tile (its source tag, a pair count as reported, ...).
 */
export function RaceChart({ systems, points, selected, onSelect, run, onReplay, tileOrder, tileDetail }: {
  systems: RaceSystem[]; points: RacePoint[]; selected: number; onSelect: (index: number) => void; run: string; onReplay: () => void
  tileOrder: string[]; tileDetail: (system: string, point: RacePoint) => ReactNode
}) {
  const values = points.flatMap(p => systems.map(s => p.systems[s.key]?.medianMs).filter((v): v is number => v !== undefined))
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

  const width = 760, height = 320, left = 64, right = 16, top = 30, bottom = 44
  const plotWidth = width - left - right, base = height - bottom
  // During the race the linear axis zooms out with the stopwatch, so the clock sits at the same height near the top.
  const linearMax = Math.max(fastest * 3, Math.min(clock, slowest) * 1.12)
  const lo = values.length ? 10 ** Math.floor(Math.log10(Math.min(...values))) : 1
  const hi = Math.max(slowest * 1.12, lo * 10)
  const position = (v: number) => {
    if (running) return v / linearMax
    const ratio = Math.max(v, lo) / lo, range = hi / lo
    return lambda < 1e-3 ? Math.log(ratio) / Math.log(range) : (ratio ** lambda - 1) / (range ** lambda - 1)
  }
  const y = (v: number) => base - (base - top) * position(v)
  const morphing = !running && lambda > 1e-3 && lambda < 1 - 1e-3
  const gridSets = running ? [{ key: 'linear', ticks: linearTicks(linearMax), opacity: 1 }] : [
    { key: 'linear', ticks: linearTicks(hi), opacity: clamp01((lambda - .3) / .5) },
    { key: 'log', ticks: decades([lo, hi]), opacity: clamp01((.8 - lambda) / .5) },
  ]
  const band = plotWidth / points.length
  const gap = 2
  const barWidth = Math.min(24, (band * 0.72 - gap * (systems.length - 1)) / systems.length)
  const groupWidth = barWidth * systems.length + gap * (systems.length - 1)
  const barX = (i: number, s: number) => left + band * i + (band - groupWidth) / 2 + s * (barWidth + gap)
  // A column with a 4px rounded cap and a square foot on the baseline; at least 2px tall so a finished bar stays visible.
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
  const name = (key: string) => systems.find(s => s.key === key)?.name ?? key
  const color = (key: string) => systems.find(s => s.key === key)?.color ?? 'currentColor'

  return <section className="demo-panel demo-race" aria-labelledby="race-title">
    <div className="demo-race-head">
      <div>
        <h2 id="race-title">Query time on a stopwatch</h2>
        <p className="demo-muted">All systems start together. A bar stops growing when that system has its answer.</p>
      </div>
      <div className="demo-race-controls">
        <div className="demo-segmented" role="group" aria-label="Time axis">
          {(['linear', 'log'] as Scale[]).map(option => <button key={option} type="button" aria-pressed={target === option}
            onClick={() => changeScale(option)}>{option === 'linear' ? 'Linear' : 'Log'}</button>)}
        </div>
        {running ? <button type="button" className="demo-ghost" onClick={skip}>Skip to end</button>
          : <button type="button" className="demo-ghost" onClick={onReplay}>Replay</button>}
      </div>
    </div>
    <div className="demo-stopwatch" role="timer" aria-live="off">
      <span className="demo-stopwatch-time">{stopwatch(Math.min(clock, slowest))}</span>
      <span className="demo-speed" data-speed={running ? speedKind(speed) : morphing ? 'scale' : 'done'}>
        {running ? speedLabel(speed) : morphing ? (target === 'log'
          ? 'Switching to a log axis · each gridline 10× the one below' : 'Switching to a linear axis') : 'Finished'}</span>
    </div>
    <ul className="demo-race-legend" aria-label="Systems">
      {systems.map(s => <li key={s.key}><i style={{ background: s.color }} />{s.name}<small>{s.where}</small></li>)}
    </ul>
    <div className="demo-race-chart">
      <svg viewBox={`0 0 ${width} ${height}`} role="img"
        aria-label={`Median query time per system for each block, ${target === 'linear' ? 'linear' : 'logarithmic'} scale. ${points.map(p =>
          `${p.label}: ${systems.map(s => `${s.name} ${p.systems[s.key]?.medianMs !== undefined ? raceMs(p.systems[s.key].medianMs!) : 'not measured'}`).join(', ')}`).join('. ')}`}>
        <rect className="demo-race-band" x={left + band * selected + 4} y={top - 22} width={band - 8} height={base - top + 22 + 36} rx={10} />
        {gridSets.map(set => set.opacity > 0 && <g key={set.key} style={{ opacity: set.opacity }}>
          {spaced(set.ticks, y).map(tick => <g key={tick} className="demo-race-grid">
            <line x1={left} x2={width - right} y1={y(tick)} y2={y(tick)} />
            <text x={left - 10} y={y(tick) + 4} textAnchor="end">{raceMs(tick)}</text>
          </g>)}
        </g>)}
        {points.map((p, i) => systems.map((s, k) => {
          const value = p.systems[s.key]?.medianMs
          const x = barX(i, k)
          if (value === undefined) return <text key={`${p.id}-${s.key}`} className="demo-race-missing" x={x + barWidth / 2} y={base - 6} textAnchor="middle">–</text>
          const shown = Math.min(value, clock)
          return shown > 0 && <path key={`${p.id}-${s.key}`} d={column(x, shown)} fill={s.color} />
        }))}
        {running && <g className="demo-race-clock" aria-hidden="true">
          <line x1={left} x2={width - right} y1={y(clock)} y2={y(clock)} />
          <text x={width - right} y={y(clock) - 6} textAnchor="end">{stopwatch(clock)}</text>
        </g>}
        <line className="demo-race-baseline" x1={left} x2={width - right} y1={base} y2={base} />
        {points.map((p, i) => <text key={p.id} className="demo-race-x" data-current={i === selected || undefined}
          x={left + band * (i + .5)} y={base + 24} textAnchor="middle">{p.label}</text>)}
        {points.map((p, i) => systems.map((s, k) => <rect key={`hit-${p.id}-${s.key}`} className="demo-race-hit"
          x={barX(i, k) - gap / 2} y={top} width={barWidth + gap} height={base - top}
          onMouseEnter={() => setHover({ point: i, system: s.key, x: barX(i, k) + barWidth / 2,
            y: Math.min(y(Math.min(p.systems[s.key]?.medianMs ?? 0, clock)), base - 2) })}
          onMouseLeave={() => setHover(null)} onClick={() => onSelect(i)} />))}
        {points.map((p, i) => <rect key={`group-${p.id}`} className="demo-race-hit" x={left + band * i} y={base} width={band} height={bottom}
          onClick={() => onSelect(i)}><title>Select {p.label}</title></rect>)}
      </svg>
      {hover && hovered && <div className="demo-race-tooltip" role="status"
        style={{ left: `${100 * hover.x / width}%`, top: `${100 * hover.y / height}%` }}>
        <strong><i style={{ background: color(hover.system) }} />{name(hover.system)} · {hovered.label}</strong>
        {hovered.systems[hover.system]?.medianMs !== undefined
          ? <><span>Median query time<b>{raceMs(hovered.systems[hover.system].medianMs!)}</b></span>
            {hover.system !== 'pierce' && <span>Compared with Pierce<b>{versusPierce(hovered, hover.system)}</b></span>}
            {hover.system !== 'pierce' && answersBy(hovered.pierceLoop, hovered.systems[hover.system].medianMs!) !== undefined &&
              <span>Pierce answered meanwhile<b>{answersBy(hovered.pierceLoop, hovered.systems[hover.system].medianMs!)!.toLocaleString('en-US')}×</b></span>}
            {hovered.systems[hover.system].threads !== undefined &&
              <span>CPU threads<b>{hovered.systems[hover.system].threads}
                {Object.entries(hovered.systems[hover.system].byThreads ?? {})
                  .filter(([n, r]) => Number(n) !== hovered.systems[hover.system].threads && r.medianMs !== undefined)
                  .map(([n, r]) => ` (${n}: ${raceMs(r.medianMs!)})`).join('')}</b></span>}</>
          : <span>{statusText(hovered.systems[hover.system])}</span>}
      </div>}
    </div>
    <p className="demo-muted">{running || target === 'linear'
      ? <>Linear time axis: a bar twice as tall took twice as long. During the race the axis zooms out with the stopwatch,
        so finished bars shrink while slower systems keep going. The race {start < 1 ? `starts in slow motion (1/${Math.round(1 / start)} speed), because it takes only ${raceMs(slowest)} in total`
          : 'runs in real time'}; when systems are still running after {SPEED_STEP_MS / 1000} seconds it fast-forwards 10× at a time, as the badge says.</>
      : <>Logarithmic time axis: every gridline is 10× the one below, so the small times stay readable. Linear shows the true proportions.</>}
      {' '}Click a block to select it.</p>
    <ol className="demo-finish" aria-label={`Results for ${point.label}`}>
      {tileOrder.map(key => {
        const result = point.systems[key], value = result?.medianMs
        const done = value !== undefined && clock >= value
        const meanwhile = key !== 'pierce' && done ? answersBy(loop, value!) : undefined
        const pierceSoFar = key === 'pierce' && loop ? answersBy(loop, Math.min(clock, loop.windowMs)) : undefined
        return <li key={key} data-done={done || undefined}>
          <span className="demo-finish-name"><i style={{ background: color(key) }} />{name(key)}</span>
          {value === undefined ? <span className="demo-muted">{statusText(result)}</span>
            : done ? <>
              <span className="demo-finish-time">{raceMs(value)}</span>
              <span className="demo-finish-ratio">{key === 'pierce' ? (isFastest(point) ? 'finished first' : '') : versusPierce(point, key)}</span>
              {meanwhile !== undefined && <span className="demo-finish-count" title="Measured in the same session: Pierce ran this query back to back; this many answers fit into this time, counting query time only">
                Meanwhile Pierce answered <strong>{meanwhile.toLocaleString('en-US')}×</strong></span>}
            </> : <span className="demo-muted">running…</span>}
          {pierceSoFar !== undefined && <span className="demo-finish-count" title="Measured: Pierce ran this query back to back until its query times passed the slowest baseline's median">
            {clock < loop!.windowMs ? 'Answers so far, back to back' : `Answers in ${raceMs(loop!.windowMs)}, back to back`}
            {' '}<strong>{pierceSoFar.toLocaleString('en-US')}</strong></span>}
          {tileDetail(key, point)}
        </li>
      })}
    </ol>
  </section>
}
