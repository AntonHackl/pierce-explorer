// The shared benchmark view (DESIGN "Shared benchmark view"): one race presentation for At scale and the Scale
// experiment, with their own data adapters. At rest it shows the finished log view; Replay is optional. Everything in
// one point is one recorded session unless the adapter says otherwise (`sameSession: false`), so ratios and Pierce's
// answer counts compare like with like.
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, ReactNode, RefObject } from 'react'
import { InfoTip } from '../demo/kit'
import { Icon } from '../icons'
import type { IconName } from '../icons'
import { systemColors } from '../theme'
import './benchmark.css'

export type BenchKey = 'pierce' | 'face' | 'tdbase' | 'touch'
export type BenchSystem = { key: BenchKey; name: string; processor: string; detail: string; color: string }
/** Always this order: bars, tiles and table columns. */
export const benchSystems: BenchSystem[] = [
  { key: 'pierce', name: 'Pierce', processor: 'GPU', detail: 'GPU ray tracing', color: systemColors.pierce },
  { key: 'face', name: 'Face', processor: 'CPU', detail: 'CPU, triangle BVH', color: systemColors.face },
  { key: 'tdbase', name: 'TDBase', processor: 'CPU + GPU', detail: 'CPU filter, GPU refine', color: systemColors.tdbase },
  { key: 'touch', name: 'TOUCH', processor: 'CPU', detail: 'CPU, R-tree join', color: systemColors.touch },
]
export type BenchResult = {
  medianMs?: number
  /** Why there is no median: shown in the tile and the table ("Timed out (> 60 s)", "Not measured"). */
  missing?: string
  /** CPU threads of the median shown, and the median of each count tried. */
  threads?: number; byThreads?: Record<string, { medianMs?: number }>
  /** Where this median comes from, when a point mixes sources ("Live · 14:02", "Recorded · 8 Dec 2026"). */
  source?: string
  /** The session this median belongs to, when a point mixes sessions: a ratio needs Pierce's session. */
  session?: string
}
export type BenchPoint = {
  /** `label` is the short tick ("7.3M"); `name` the full workload ("7.3M triangles"). */
  id: string; label: string; name: string; systems: Partial<Record<BenchKey, BenchResult>>
  /** Pierce queried back to back until its query times passed the slowest baseline's median; the running sum at each answer. */
  pierceLoop?: { windowMs: number; completedMs: number[]; queryMedianMs?: number | null }
  /** False when the point mixes sessions (a rerun that kept some recordings): no answer count, and a ratio only for
   *  systems in Pierce's session. */
  sameSession?: boolean
}
export type BenchFormat = (ms: number) => string

const times = (ratio: number) => `${ratio.toLocaleString('en-US', { maximumFractionDigits: ratio >= 10 ? 0 : 1 })}×`

/** Whether a system's median shares Pierce's session on this point, so the two may form a ratio. */
export const sharesSession = (point: BenchPoint, key: BenchKey) => point.sameSession !== false
  || (point.systems[key]?.session !== undefined && point.systems[key]?.session === point.systems.pierce?.session)

/** How a system compares with Pierce on one point, within its session: "26× slower than Pierce". Empty when unsupported. */
export function versusPierce(point: BenchPoint, key: BenchKey) {
  const value = point.systems[key]?.medianMs, pierce = point.systems.pierce?.medianMs
  if (key === 'pierce' || value === undefined || pierce === undefined || !sharesSession(point, key)) return ''
  return value >= pierce ? `${times(value / pierce)} slower than Pierce` : `${times(pierce / value)} faster than Pierce`
}

/** How many of Pierce's back-to-back answers were ready by `time` (completion times are sorted). */
export function answersBy(loop: BenchPoint['pierceLoop'], time: number) {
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

/** The baseline whose median is the loop's window: Pierce's count names it ("221 answers in TOUCH’s time"). */
export function windowSystem(point: BenchPoint) {
  const loop = point.pierceLoop
  return loop ? benchSystems.find(system => system.key !== 'pierce' && point.systems[system.key]?.medianMs === loop.windowMs) : undefined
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
const speedKind = (speed: number) => Math.abs(speed - 1) < 1e-9 ? 'real' : speed < 1 ? 'slow' : 'fast'
const speedLabel = (speed: number) => ({ slow: `Slow motion · 1/${Math.round(1 / speed)} speed`, real: 'Real time',
  fast: `Fast-forward · ${Math.round(speed).toLocaleString('en-US')}×` })[speedKind(speed)]
const stopwatch = (value: number) => value < 1000 ? `${value.toFixed(value < 10 ? 2 : value < 100 ? 1 : 0)} ms` : `${(value / 1000).toFixed(2)} s`

/**
 * The replay's clock. At rest it stands at the end (`slowest`). `start` runs it from zero in real time (or steps it,
 * under reduced motion: `next` jumps to the next finish); `finish` ends it. Hidden, it finishes at once.
 */
function useReplay(slowest: number, finishes: number[], hidden: boolean) {
  const [state, setState] = useState({ clock: slowest, speed: 1, mode: 'rest' as 'rest' | 'running' | 'steps' })
  const frame = useRef(0)
  const finish = useCallback(() => {
    cancelAnimationFrame(frame.current)
    setState(current => ({ ...current, clock: slowest, mode: 'rest' }))
  }, [slowest])
  // New data (another axis, a live rerun) or a hidden page: the finished view.
  useEffect(finish, [finish])
  useEffect(() => { if (hidden) finish() }, [hidden, finish])
  const start = useCallback(() => {
    cancelAnimationFrame(frame.current)
    if (reducedMotion()) { setState({ clock: 0, speed: 1, mode: 'steps' }); return }
    const speed = startSpeed(slowest), started = performance.now()
    const tick = (now: number) => {
      const next = playback(now - started, speed)
      if (next.clock >= slowest) { setState({ clock: slowest, speed: next.speed, mode: 'rest' }); return }
      setState({ ...next, mode: 'running' })
      frame.current = requestAnimationFrame(tick)
    }
    setState({ clock: 0, speed, mode: 'running' })
    frame.current = requestAnimationFrame(tick)
  }, [slowest])
  const next = useCallback(() => setState(current => {
    const after = finishes.find(value => value > current.clock + 1e-9)
    return after === undefined || after >= slowest ? { ...current, clock: slowest, mode: 'rest' } : { ...current, clock: after }
  }), [finishes, slowest])
  useEffect(() => () => cancelAnimationFrame(frame.current), [])
  return { ...state, start, finish, next }
}

/** Round gridlines (1, 2 or 5 × a power of ten) from 0 to `max`. */
function linearTicks(max: number) {
  const rough = max / 5, power = 10 ** Math.floor(Math.log10(rough)), fraction = rough / power
  const step = power * (fraction < 1.5 ? 1 : fraction < 3.5 ? 2 : fraction < 7.5 ? 5 : 10)
  return Array.from({ length: Math.floor(max / step + 1e-9) + 1 }, (_, i) => i * step)
}
const decades = (lo: number, hi: number) => Array.from({ length: Math.floor(Math.log10(hi / lo) + 1e-9) + 1 }, (_, i) => lo * 10 ** i)

type Scale = 'linear' | 'log'
// After a replay the axis morphs from linear into log through power scales ((v/lo)^λ, λ from 1 to 0), so every frame
// is a proper scale and the bars keep their order.
const MORPH_DELAY_MS = 500
const MORPH_MS = 1400
const clamp01 = (value: number) => Math.min(1, Math.max(0, value))
const ease = (p: number) => p < .5 ? 2 * p * p : 1 - (-2 * p + 2) ** 2 / 2
function useScaleMorph(initial: number) {
  const [lambda, setLambdaState] = useState(initial)
  const current = useRef(initial)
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

/** Keep labels at least `gap` px apart, from the top down. */
function spaced(ticks: number[], y: (v: number) => number, gap: number) {
  const kept: number[] = []
  for (const tick of [...ticks].sort((a, b) => b - a)) {
    if (!kept.length || y(tick) - y(kept[kept.length - 1]) >= gap) kept.push(tick)
  }
  return kept
}

/** An element's size in CSS pixels, through a callback ref, so a remounted element (Values → Chart) is measured too. */
function useSize<T extends HTMLElement>(fallback: { width: number; height: number }) {
  const [element, setElement] = useState<T | null>(null)
  const [size, setSize] = useState(fallback)
  useLayoutEffect(() => {
    if (!element) return
    const measure = () => setSize(current => current.width === element.clientWidth && current.height === element.clientHeight
      ? current : element.clientWidth ? { width: element.clientWidth, height: element.clientHeight } : current)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [element])
  return [setElement, size, element] as const
}

/** A system's colour square (a span: the demo styles every <i> as a round dot). */
export const Swatch = ({ color }: { color: string }) =>
  <span className="bench-swatch" aria-hidden="true" style={{ '--swatch': color } as CSSProperties} />

/** One choice among a few (radios): roving focus, arrows move and select (DESIGN §3, segments). */
export function BenchSegmented<T extends string>({ label, options, value, onChange, disabled = false, describedBy }: {
  label: string; options: { value: T; label: ReactNode; name?: string; disabled?: boolean }[]; value: T
  onChange: (value: T) => void; disabled?: boolean; describedBy?: string
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([])
  const usable = (index: number) => !disabled && !options[index].disabled
  const keys = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0
    const order = options.map((_, i) => i).filter(usable)
    let to = -1
    if (event.key === 'Home') to = order[0] ?? -1
    else if (event.key === 'End') to = order.at(-1) ?? -1
    else if (step) {
      for (let k = 1; k <= options.length; k++) {
        const candidate = (index + step * k + options.length * k) % options.length
        if (usable(candidate)) { to = candidate; break }
      }
    }
    if (to < 0) return
    event.preventDefault()
    onChange(options[to].value)
    refs.current[to]?.focus()
  }
  const checked = Math.max(0, options.findIndex(option => option.value === value))
  return <div className="bench-seg" role="radiogroup" aria-label={label} aria-describedby={describedBy}>
    {options.map((option, i) => <button key={option.value} type="button" role="radio" className="bench-seg-option"
      ref={element => { refs.current[i] = element }} aria-checked={option.value === value} aria-label={option.name}
      tabIndex={i === checked ? 0 : -1} disabled={disabled || option.disabled}
      onClick={() => onChange(option.value)} onKeyDown={event => keys(event, i)}>{option.label}</button>)}
  </div>
}

type Tip = { point: number; system: BenchKey | null; x: number; y: number; anchor: 'bar' | 'top' }

export type BenchmarkProps = {
  points: BenchPoint[]; selected: number; onSelect: (index: number) => void
  /** The page's time format (its precision). */
  format: BenchFormat
  /** The x axis's title: what grows ("Triangles per block"). */
  xTitle: string
  /** The method behind the title's (i). */
  info: ReactNode
  /** The values as a table, for the selected point and row choice (Values view). */
  values: (selected: number, onSelect: (index: number) => void) => ReactNode
  /** Under a tile's caption: a system's own note (its source when a point mixes sources). */
  tileNote?: (key: BenchKey, point: BenchPoint) => ReactNode
  /** Pierce's caption when the point has no back-to-back loop ("Median of 5 runs, live"). */
  pierceCaption?: (point: BenchPoint) => ReactNode
  /** Bottom left: how Pierce's median is taken, with its (i). */
  footnote: ReactNode
  /** "How this was measured": opens the methods beside the chart. */
  onMethods: () => void
  methodsOpen?: boolean
  methodsRef?: RefObject<HTMLButtonElement | null>
  /** The page is not shown: no animation. */
  hidden?: boolean
}

/** The chart keeps this width; narrower, it scrolls sideways and the workloads also show as wrapped buttons. */
const NARROW_BELOW = 560

/** The comparison: median query time per system and point, the selected point's four values, Values and Replay. */
export function Benchmark({ points, selected, onSelect, format, xTitle, info, values, tileNote, pierceCaption, footnote, onMethods,
  methodsOpen = false, methodsRef, hidden = false }: BenchmarkProps) {
  const ids = useId()
  const [view, setView] = useState<'chart' | 'values'>('chart')
  const medians = useMemo(() => points.flatMap(p => benchSystems.map(s => p.systems[s.key]?.medianMs)
    .filter((v): v is number => v !== undefined && v > 0)), [points])
  const slowest = medians.length ? Math.max(...medians) : 1
  const fastest = medians.length ? Math.min(...medians) : 1
  const finishes = useMemo(() => [...new Set(medians)].sort((a, b) => a - b), [medians])
  const replay = useReplay(slowest, finishes, hidden || view === 'values')
  const racing = replay.mode !== 'rest'
  const clock = racing ? replay.clock : slowest
  const { lambda, set: setLambda, cancel: cancelMorph, animateTo } = useScaleMorph(0)
  const [scale, setScale] = useState<Scale>('log')
  /** A scale chosen during a replay stays through its end. */
  const chosen = useRef(false)
  const wasRacing = useRef(false)
  useEffect(() => {
    if (racing && !wasRacing.current && !chosen.current) { cancelMorph(); setLambda(1); setScale('linear') }
    if (!racing && wasRacing.current && !chosen.current) { setScale('log'); animateTo(0, MORPH_DELAY_MS) }
    if (!racing) chosen.current = false
    wasRacing.current = racing
  }, [racing, cancelMorph, setLambda, animateTo])
  const chooseScale = (next: Scale) => {
    if (racing) chosen.current = true
    setScale(next)
    animateTo(next === 'linear' ? 1 : 0)
  }

  const [host, size] = useSize<HTMLDivElement>({ width: 760, height: 320 })
  const [plotHost, plotSize] = useSize<HTMLDivElement>({ width: 900, height: 400 })
  const [scrollHost, , scroller] = useSize<HTMLDivElement>({ width: 900, height: 400 })
  const narrow = plotSize.width < NARROW_BELOW
  const width = Math.max(size.width, 320), height = Math.max(size.height, 160)
  const left = 80, right = 12, top = 26, base = height - 6
  const plotWidth = width - left - right
  // Log: powers of ten from at or below the fastest value (one decade lower when it sits exactly on one).
  let lo = 10 ** Math.floor(Math.log10(fastest))
  if (Math.abs(lo - fastest) < 1e-9 * fastest) lo /= 10
  const hi = slowest * 1.15
  // While racing on the linear axis, the axis zooms out with the clock, so the clock line stays near the top.
  const linearTop = racing && lambda > 1 - 1e-3 ? Math.max(fastest * 3, Math.min(clock, slowest) * 1.12) : hi
  const position = (v: number) => {
    if (lambda > 1 - 1e-3) return v / linearTop
    const ratio = Math.max(v, lo) / lo, range = hi / lo
    return lambda < 1e-3 ? Math.log(ratio) / Math.log(range) : (ratio ** lambda - 1) / (range ** lambda - 1)
  }
  const y = (v: number) => base - (base - top) * clamp01(position(v))
  const gridSets = lambda > 1 - 1e-3 ? [{ key: 'linear', ticks: linearTicks(linearTop), opacity: 1 }] : [
    { key: 'linear', ticks: linearTicks(hi), opacity: clamp01((lambda - .3) / .5) },
    { key: 'log', ticks: decades(lo, hi), opacity: clamp01((.8 - lambda) / .5) },
  ]
  const band = plotWidth / points.length
  const gap = 6
  const barWidth = Math.max(6, Math.min(32, (band * .78 - gap * 3) / 4))
  const groupWidth = barWidth * 4 + gap * 3
  const barX = (i: number, s: number) => left + band * i + (band - groupWidth) / 2 + s * (barWidth + gap)
  const column = (x: number, value: number) => {
    const topY = Math.min(y(value), base), h = base - topY, r = Math.min(3, h, barWidth / 2)
    return `M${x},${base}V${topY + r}Q${x},${topY} ${x + r},${topY}H${x + barWidth - r}Q${x + barWidth},${topY} ${x + barWidth},${topY + r}V${base}Z`
  }
  const scaleWords = lambda > .5 ? 'Linear scale · starts at zero' : 'Log scale · each gridline is 10× the one below'

  const [tip, setTip] = useState<Tip | null>(null)
  const tipBox = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const box = tipBox.current
    if (!box || !tip) return
    const half = box.offsetWidth / 2
    box.style.left = Math.max(half + 4, Math.min(width - half - 4, tip.x)) + 'px'
  }, [tip, width])
  useEffect(() => { if (view === 'values' || hidden) setTip(null) }, [view, hidden])

  // The workload buttons: one tab stop, arrows move the selection.
  const buttons = useRef<(HTMLButtonElement | null)[]>([])
  const keys = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    const delta = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
    const to = event.key === 'Home' ? 0 : event.key === 'End' ? points.length - 1 : delta ? Math.max(0, Math.min(points.length - 1, index + delta)) : -1
    if (to < 0) return
    event.preventDefault()
    onSelect(to)
    buttons.current[to]?.focus()
  }
  // On a narrow screen the chart scrolls sideways: keep the selected group in view.
  useEffect(() => {
    const element = scroller
    if (!element || element.scrollWidth <= element.clientWidth + 1) return
    const middle = left + band * (selected + .5)
    if (middle < element.scrollLeft + 40 || middle > element.scrollLeft + element.clientWidth - 40)
      element.scrollTo({ left: middle - element.clientWidth / 2, behavior: reducedMotion() ? 'auto' : 'smooth' })
  }, [selected, band, scroller])

  const point = points[selected]
  const loop = point.sameSession === false ? undefined : point.pierceLoop
  const named = windowSystem(point)
  const tipPoint = tip ? points[tip.point] : null
  const tipId = ids + 'tip'
  const workloadButtons = (placed: boolean) => <div className={placed ? 'bench-groups bench-groups-placed' : 'bench-groups bench-groups-wrapped'} role="group" aria-label="Workload">
    {points.map((p, i) => <button key={p.id} type="button" className="bench-group" ref={element => { buttons.current[i] = element }}
      aria-pressed={i === selected} aria-label={p.name} tabIndex={i === selected ? 0 : -1}
      aria-describedby={tip?.anchor === 'top' && tip.point === i ? tipId : undefined}
      style={placed ? { left: left + band * (i + .5) } : undefined}
      onClick={() => onSelect(i)} onKeyDown={event => keys(event, i)}
      onFocus={event => placed && event.currentTarget.matches(':focus-visible')
        && setTip({ point: i, system: null, x: left + band * (i + .5), y: top, anchor: 'top' })}
      onBlur={() => setTip(current => current?.anchor === 'top' ? null : current)}>
      {p.label}</button>)}
  </div>
  // Narrow: the wrapped buttons choose; the chart's labels only name the groups.
  const placedLabels = <div className="bench-groups bench-groups-placed" aria-hidden="true">
    {points.map((p, i) => <span key={p.id} className="bench-group" data-selected={i === selected || undefined}
      style={{ left: left + band * (i + .5) }}>{p.label}</span>)}
  </div>

  return <section className="bench-panel" aria-labelledby={ids + 'title'}>
    <header className="bench-toolbar">
      <h2 id={ids + 'title'} className="bench-title">Median query time <InfoTip label="About this comparison" side="below">{info}
        <p>Each bar is one system’s recorded median query time. The systems ran one after another, not at the same time;
          Replay starts them together from zero{reducedMotion() ? ', one finish at a time' : ', in real time or in the slow motion or fast-forward its badge names'}.</p>
      </InfoTip></h2>
      <div className="bench-tools">
        <BenchSegmented label="View" value={view} onChange={setView}
          options={[{ value: 'chart', label: 'Chart' }, { value: 'values', label: 'Values' }]} />
        {view === 'chart' && <>
          <span className="bench-sep" aria-hidden="true" />
          <BenchSegmented label="Time axis" value={scale} onChange={chooseScale}
            options={[{ value: 'linear', label: 'Linear' }, { value: 'log', label: 'Log' }]} />
          {replay.mode === 'steps' ? <>
            <button type="button" className="pe-btn" data-size="compact" onClick={replay.next}>Next finish</button>
            <button type="button" className="pe-btn" data-size="compact" onClick={replay.finish}>Show final</button>
          </> : <button type="button" className="pe-btn" data-size="compact" onClick={racing ? replay.finish : replay.start}>
            <Icon name="replay" size={16} />{racing ? 'Skip to end' : 'Replay'}</button>}
        </>}
      </div>
    </header>

    {view === 'values' ? <div className="bench-values">
      {workloadButtons(false)}
      {values(selected, onSelect)}
    </div> : <div className="bench-plot" ref={plotHost}>
      {narrow && workloadButtons(false)}
      {racing && <p className="bench-clock" role="timer" aria-live="off">
        <span className="bench-clock-label">Replay time · all workloads</span>
        <span className="bench-clock-time">{stopwatch(Math.min(clock, slowest))}</span>
        {replay.mode === 'running' && <span className="bench-speed" data-speed={speedKind(replay.speed)}>{speedLabel(replay.speed)}</span>}
      </p>}
      <div className="bench-scroll" ref={scrollHost} role="region" tabIndex={narrow ? 0 : undefined}
        aria-label={narrow ? `Chart by ${xTitle.toLowerCase()}, scrolls sideways` : `Chart by ${xTitle.toLowerCase()}`}>
        <div className="bench-chart">
          {narrow && <svg className="bench-yaxis" width={left} height={height} aria-hidden="true">
            <rect width={left} height={height} />
            {gridSets.map(set => set.opacity > 0 && <g key={set.key} className="bench-grid" style={{ opacity: set.opacity }}>
              {spaced(set.ticks, y, 21).map(tick => <text key={tick} x={left - 14} y={y(tick) + 5} textAnchor="end">{format(tick)}</text>)}
            </g>)}
          </svg>}
          <div className="bench-band" aria-hidden="true" style={{ left: left + band * selected + 4, width: band - 8 }} />
          <div className="bench-svg" ref={host}>
            <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img"
              aria-label={`Median query time per system for ${points.length} workloads, ${scaleWords.toLowerCase()}. The values are in the tiles below and in Values.`}
              onMouseLeave={() => setTip(current => current?.anchor === 'bar' ? null : current)}>
              {points.map((p, i) => <rect key={'group' + p.id} className="bench-hit-group" x={left + band * i} y={top}
                width={band} height={base - top} onClick={() => onSelect(i)} />)}
              {gridSets.map(set => set.opacity > 0 && <g key={set.key} style={{ opacity: set.opacity }}>
                {spaced(set.ticks, y, 21).map(tick => <g key={tick} className="bench-grid">
                  <line x1={left} x2={width - right} y1={y(tick)} y2={y(tick)} />
                  <text x={left - 14} y={y(tick) + 5} textAnchor="end">{format(tick)}</text>
                </g>)}
              </g>)}
              <line className="bench-baseline" x1={left} x2={width - right} y1={base} y2={base} />
              {points.map((p, i) => benchSystems.map((s, k) => {
                const value = p.systems[s.key]?.medianMs, x = barX(i, k)
                if (value === undefined) return <text key={p.id + s.key} className="bench-missing" x={x + barWidth / 2} y={base - 7} textAnchor="middle">–</text>
                const shown = Math.min(value, clock)
                return shown > 0 && <path key={p.id + s.key} d={column(x, shown)} fill={s.color} />
              }))}
              {racing && <g className="bench-clock-line" aria-hidden="true">
                <line x1={left} x2={width - right} y1={y(clock)} y2={y(clock)} />
              </g>}
              {points.map((p, i) => benchSystems.map((s, k) => <rect key={'hit' + p.id + s.key} className="bench-hit"
                x={barX(i, k) - gap / 2} y={top} width={barWidth + gap} height={base - top}
                onMouseEnter={() => setTip({ point: i, system: s.key, x: barX(i, k) + barWidth / 2, anchor: 'bar',
                  y: Math.min(y(Math.min(p.systems[s.key]?.medianMs ?? 0, clock)), base - 2) })}
                onClick={() => onSelect(i)} />))}
            </svg>
          </div>
          {narrow ? placedLabels : workloadButtons(true)}
          {tip && tipPoint && <div className="bench-tip" id={tipId} ref={tipBox} data-anchor={tip.anchor}
            aria-hidden={tip.anchor === 'bar' || undefined} style={{ left: tip.x, top: tip.y }}>
            <strong>{tipPoint.name}</strong>
            {(tip.system ? benchSystems.filter(s => s.key === tip.system) : benchSystems).map(s => {
              const result = tipPoint.systems[s.key]
              return <span key={s.key} className="bench-tip-row"><Swatch color={s.color} />{s.name}
                <b>{result?.medianMs !== undefined ? format(result.medianMs) : result?.missing ?? 'Not measured'}</b>
                {tip.system && <small>{[result?.source, versusPierce(tipPoint, s.key),
                  result?.threads !== undefined ? `${result.threads} CPU threads` + Object.entries(result.byThreads ?? {})
                    .filter(([n, r]) => Number(n) !== result.threads && r.medianMs !== undefined)
                    .map(([n, r]) => ` (${n}: ${format(r.medianMs!)})`).join('') : ''].filter(Boolean).join(' · ')}</small>}
              </span>
            })}
          </div>}
        </div>
      </div>
      <p className="bench-x-title">{xTitle}</p>
    </div>}

    <div className="bench-selected">
      <h3>{point.name}</h3>
      {view === 'chart' && <p className="bench-scale-note">{scaleWords}</p>}
    </div>
    <ul className="bench-tiles" aria-label={`Median query time, ${point.name}`}>
      {benchSystems.map(s => {
        const result = point.systems[s.key], value = result?.medianMs
        const done = value !== undefined && clock >= value
        const answered = s.key === 'pierce' && loop ? answersBy(loop, Math.min(clock, loop.windowMs)) : undefined
        return <li key={s.key} className="bench-tile" data-done={done || undefined}>
          <span className="bench-tile-head"><span><Swatch color={s.color} />{s.name}</span><small title={s.detail}>{s.processor}</small></span>
          {value === undefined ? <><span className="bench-tile-value">—</span><span className="bench-tile-caption">{result?.missing ?? 'Not measured'}</span></>
            : !done ? <><span className="bench-tile-value bench-running">…</span><span className="bench-tile-caption">running</span></>
              : <><span className="bench-tile-value">{format(value)}</span>
                <span className="bench-tile-caption">{s.key === 'pierce'
                  ? answered !== undefined ? <><b>{answered.toLocaleString('en-US')}</b>{clock < loop!.windowMs ? ' answers so far'
                    : named ? ` answers in ${named.name}’s time` : ` answers in ${format(loop!.windowMs)}`}</> : pierceCaption?.(point) ?? 'Median query time'
                  : versusPierce(point, s.key) || (sharesSession(point, s.key) ? '' : 'No ratio: another session')}</span></>}
          {tileNote?.(s.key, point)}
        </li>
      })}
    </ul>
    <footer className="bench-foot">
      <div className="bench-footnote">{footnote}</div>
      <button type="button" className="bench-methods" ref={methodsRef} aria-expanded={methodsOpen} onClick={onMethods}>
        <Icon name="book" size={16} />How this was measured</button>
    </footer>
  </section>
}

/** The values as a table: sticky header and first column, numbers right-aligned, the selected row marked; the row
 *  header chooses the workload. */
export function BenchTable({ caption, columns, rows, selected, onSelect }: {
  caption: ReactNode
  columns: { key: string; label: ReactNode; unit?: string }[]
  rows: { id: string; index: number; name: ReactNode; label: string; cells: ReactNode[]; extra?: boolean }[]
  selected: number; onSelect: (index: number) => void
}) {
  const id = useId()
  return <div className="bench-table-scroll" role="region" aria-labelledby={id} tabIndex={0}>
    <table className="bench-table">
      <caption id={id}>{caption}</caption>
      <thead><tr>{columns.map(column => <th key={column.key} scope="col">{column.label}{column.unit && <small>{column.unit}</small>}</th>)}</tr></thead>
      <tbody>{rows.map(row => <tr key={row.id} data-selected={row.index === selected && !row.extra || undefined} data-extra={row.extra || undefined}>
        <th scope="row">{row.extra ? row.name : <button type="button" className="bench-row-button" aria-pressed={row.index === selected}
          aria-label={row.label} onClick={() => onSelect(row.index)}>{row.name}</button>}</th>
        {row.cells.map((cell, i) => <td key={i} className={cell === '—' ? 'bench-dash' : undefined}>{cell}</td>)}
      </tr>)}</tbody>
    </table>
  </div>
}

/** How this was measured: takes the side column's place (below the chart when stacked) and scrolls on its own. Focus
 *  goes to its heading; Close or Escape returns it to the trigger. */
export function BenchMethods({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null)
  const id = useId()
  useEffect(() => {
    const element = heading.current
    element?.focus({ preventScroll: true })
    element?.closest('.bench-methods-card')?.scrollIntoView({ block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' })
  }, [])
  return <section className="bench-card bench-methods-card" aria-labelledby={id}
    onKeyDown={event => { if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); onClose() } }}>
    <div className="bench-methods-head">
      <h2 id={id} ref={heading} tabIndex={-1}>How this was measured</h2>
      <button type="button" className="pe-btn" data-size="compact" onClick={onClose}><Icon name="close" size={16} />Close</button>
    </div>
    <div className="bench-methods-body" role="region" aria-labelledby={id} tabIndex={0}>{children}</div>
  </section>
}

/** A row that opens more below it (Load, BVHs & memory). */
export function BenchDisclosure({ icon, title, children }: { icon: IconName; title: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const id = useId()
  return <>
    <button type="button" className="bench-disclose" aria-expanded={open} aria-controls={id} onClick={() => setOpen(value => !value)}>
      <Icon name={icon} size={17} /><b>{title}</b><Icon name="chevronRight" size={15} /></button>
    <div className="bench-disclosed" id={id} hidden={!open}>{children}</div>
  </>
}

/** The page around the comparison: title strip (h1, what varies, date or series choice), the comparison, the side cards. */
export function BenchmarkPage({ title, subtitle, aside, chart, side, titleId }: {
  title: string; subtitle: ReactNode; aside: ReactNode; chart: ReactNode; side: ReactNode; titleId?: string
}) {
  return <div className="bench-page">
    <div className="bench-strip">
      <div><h1 className="bench-h1" id={titleId}>{title}</h1><p className="bench-subtitle">{subtitle}</p></div>
      <div className="bench-aside">{aside}</div>
    </div>
    <div className="bench-main">{chart}</div>
    <div className="bench-side">{side}</div>
  </div>
}
