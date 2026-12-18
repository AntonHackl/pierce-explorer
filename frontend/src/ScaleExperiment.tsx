// The Scale experiment (/experiments/scale) on the shared benchmark view (DESIGN "Scale experiment"): two series, more
// objects and more complex meshes, each point recorded in one session. "Rerun this point" measures one point again
// (Pierce's CLI, then the baselines in WSL); the run belongs to its point, and the recording stays beside it.
import { useEffect, useId, useRef, useState } from 'react'
import { ExplorerHeader, usePageTitle } from './ExplorerHeader'
import { InfoTip, SourceLabel, formatDay } from './demo/kit'
import { BenchMethods, BenchSegmented, BenchTable, Benchmark, BenchmarkPage, answersBy, benchSystems } from './benchmark/Benchmark'
import type { BenchKey, BenchPoint, BenchResult } from './benchmark/Benchmark'
import { Icon } from './icons'
import recordedData from './scale-experiment.json'

type SystemKey = BenchKey
type SystemResult = {
  status: 'measured' | 'timeout' | 'not-prepared' | 'missing'
  medianMs?: number; runsMs?: number[]; timeoutS?: number; source?: 'live' | 'recorded'
  pairsRuns?: number[]
  /** Face and TOUCH: the OpenMP thread count whose median is shown, and the median of each count tried. */
  threads?: number; byThreads?: Record<string, { medianMs?: number }>
}
type Axis = 'objects' | 'complexity'
type Point = {
  id: string; axis: Axis; label: string; objects: number; trianglesPerSide: number
  pairs: number | null; measuredAt?: string; systems: Record<SystemKey, SystemResult>
  /** Pierce queried back to back until its measured query times add up to the slowest baseline's time; the running sum at each answer (backend measure_loops). */
  pierceLoop?: { windowMs: number; completedMs: number[]; queryMedianMs: number | null; warmupS: number }
}
/** POST /api/experiments/scale: one point measured again. Each system says whether it ran now or kept its recording. */
type LiveRun = { id: string; pairs: number | null; measuredAt: string; systems: Record<SystemKey, SystemResult> }
type Recorded = {
  measuredAt: string
  hardware: { gpu: string; cpu: string; threads: number }
  method: { pierce: string; baselines: string; missing: string; pairs?: string; loop?: string }
  points: Point[]
}
const recorded = recordedData as Recorded

const axes: { key: Axis; title: string; subtitle: string; xTitle: string }[] = [
  { key: 'objects', title: 'More objects', subtitle: 'Only the number of cubes changes. Each cube has 12 triangles.', xTitle: 'Cubes per side' },
  { key: 'complexity', title: 'More complex meshes', subtitle: '500 × 500 spheres at fixed positions. Only the triangles per sphere change.',
    xTitle: 'Triangles per sphere' },
]

const count = (value: number) => value.toLocaleString('en-US')
/** Triangles per object. Every sphere of a point is a copy of one template mesh, so the division is exact. */
const perObject = (p: Point) => p.trianglesPerSide / p.objects
/** The point's value on its x axis: cubes per side, or triangles per sphere. */
const tick = (p: Point) => count(p.axis === 'objects' ? p.objects : perObject(p))
const pointName = (p: Point) => p.axis === 'objects' ? `${count(p.objects)} cubes per side` : `${count(perObject(p))} triangles per sphere`
// Numbers in English format, like the demo: 47,088 triangles, 0.52 ms, 1.2 s, 105 s.
const ms = (value: number) => value >= 1000 ? `${(value / 1000).toLocaleString('en-US', { maximumFractionDigits: value >= 10_000 ? 0 : 1 })} s`
  : `${value.toLocaleString('en-US', { maximumFractionDigits: value >= 10 ? 0 : value >= 1 ? 1 : 2 })} ms`
const missingText = (key: SystemKey, result: SystemResult) => result.status === 'timeout' ? `Timed out (> ${result.timeoutS} s)`
  : result.status === 'not-prepared' ? key === 'tdbase' ? 'Not measured · tiles not packed' : 'Not measured'
    : result.status === 'missing' ? 'Not measured yet' : 'Not measured'
const clockTime = (iso: string) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
const recordedDay = (p: Point) => formatDay((p.measuredAt ?? recorded.measuredAt).slice(0, 10))
const sourceWords = (p: Point, run: LiveRun, result: SystemResult) =>
  result.source === 'live' ? `Live · ${clockTime(run.measuredAt)}` : `Recorded · ${recordedDay(p)}`
/** A rerun is one session only when every measured system ran in it. */
const oneSession = (run: LiveRun) => benchSystems.every(({ key }) => run.systems[key]?.medianMs === undefined || run.systems[key].source === 'live')

/**
 * Every Pierce figure in a recorded point comes from one run, so the bar, the ratios and the answer count agree: the
 * median query of the back-to-back loop. A rerun has no loop: its Pierce bar is the CLI median, and a ratio stands
 * only when every system ran in that rerun.
 */
function toBench(p: Point, run?: LiveRun): BenchPoint {
  const systems = run ? run.systems : p.systems
  const result = (key: SystemKey): BenchResult => {
    const value = systems[key] ?? { status: 'not-prepared' }
    const median = !run && key === 'pierce' && p.pierceLoop?.queryMedianMs != null ? p.pierceLoop.queryMedianMs : value.medianMs
    return { medianMs: median, missing: median === undefined ? missingText(key, value) : undefined, threads: value.threads,
      byThreads: value.byThreads, source: run ? sourceWords(p, run, value) : undefined, session: run ? value.source ?? 'live' : undefined }
  }
  return { id: p.id, label: tick(p), name: pointName(p), pierceLoop: run ? undefined : p.pierceLoop ?? undefined,
    sameSession: run ? oneSession(run) : true,
    systems: Object.fromEntries(benchSystems.map(({ key }) => [key, result(key)])) as BenchPoint['systems'] }
}

type Run = { pointId: string; axis: Axis; started: number }

export function ScaleExperiment() {
  usePageTitle('scale')
  const [axis, setAxis] = useState<Axis>('objects')
  const [index, setIndex] = useState<Record<Axis, number>>({ objects: 3, complexity: 3 })
  const [live, setLive] = useState<Record<string, LiveRun>>({})
  const [run, setRun] = useState<Run | null>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [now, setNow] = useState(0)
  const [methods, setMethods] = useState(false)
  const methodsButton = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!run) return
    const timer = window.setInterval(() => setNow(performance.now()), 250)
    return () => window.clearInterval(timer)
  }, [run])

  const series = recorded.points.filter(p => p.axis === axis)
  const points = series.map(p => toBench(p, live[p.id]))
  const selected = Math.min(index[axis], points.length - 1)
  const point = series[selected]
  const axisInfo = axes.find(a => a.key === axis)!
  const select = (i: number) => setIndex(previous => ({ ...previous, [axis]: i }))
  const closeMethods = () => { setMethods(false); methodsButton.current?.focus() }

  async function rerun(target: Point) {
    if (run) return
    setRun({ pointId: target.id, axis: target.axis, started: performance.now() })
    setNow(performance.now())
    setErrors(({ [target.id]: _, ...rest }) => rest)
    try {
      const response = await fetch('/api/experiments/scale', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pointId: target.id }),
      })
      const data = await response.json().catch(() => ({}))
      const detail: string = data.detail?.message ?? (typeof data.detail === 'string' ? data.detail : '')
      if (!response.ok) throw new Error(detail || `The server answered ${response.status}.`)
      setLive(previous => ({ ...previous, [target.id]: data as LiveRun }))
    } catch (cause) {
      setErrors(previous => ({ ...previous, [target.id]: cause instanceof Error && cause.message ? cause.message : String(cause) }))
    } finally {
      setRun(null)
    }
  }
  const showRunPoint = () => {
    if (!run) return
    setAxis(run.axis)
    setIndex(previous => ({ ...previous, [run.axis]: recorded.points.filter(p => p.axis === run.axis).findIndex(p => p.id === run.pointId) }))
  }

  const liveHere = live[point.id]
  const finest = perObject(recorded.points.filter(p => p.axis === 'complexity').at(-1)!)
  const info = <p>Pierce and three baselines on identical inputs, growing one dimension at a time. Each point was recorded
    in one session. Choose a workload under the chart; the other series is in the switch above.</p>
  const footnote = liveHere
    ? <>Pierce: median of 5 runs of its command-line tool, live. <InfoTip label="This rerun" side="under">
      <p>A rerun measures Pierce with its command-line tool, so it has no back-to-back answer count. Systems slower than
        15 s keep their recorded time. {oneSession(liveHere) ? 'Every system ran in this rerun, so its ratios compare one session.'
          : 'Systems that kept their recording show no ratio with this run. Values lists the recorded comparison.'}</p></InfoTip></>
    : <>Pierce uses the median of back-to-back queries. <InfoTip label="Pierce’s median" side="under">
      <p>The bar, the ratios and the answer count come from one back-to-back loop. {recorded.method.loop}</p>
      <p>Values also lists the median of Pierce’s command-line tool. {recorded.method.pierce}</p></InfoTip></>

  const values = (current: number, choose: (index: number) => void) => {
    const cells = (p: Point, b: BenchPoint, run?: LiveRun) => [count(p.trianglesPerSide), (run ? run.pairs : p.pairs) != null ? count((run ? run.pairs : p.pairs)!) : '—',
      ...benchSystems.map(({ key }) => {
        const value = b.systems[key]
        if (key === 'pierce' && run) return '—'
        return value?.medianMs !== undefined ? <>{ms(value.medianMs)}{value.source && <span className="bench-tag">{value.source}</span>}</> : value?.missing ?? '—'
      }),
      run ? run.systems.pierce.medianMs !== undefined ? <>{ms(run.systems.pierce.medianMs)}<span className="bench-tag">Live · {clockTime(run.measuredAt)}</span></>
        : missingText('pierce', run.systems.pierce)
        : p.systems.pierce.medianMs !== undefined ? ms(p.systems.pierce.medianMs) : '—',
      !run && p.pierceLoop ? count(answersBy(p.pierceLoop, p.pierceLoop.windowMs) ?? 0) : '—']
    return <BenchTable selected={current} onSelect={choose}
      caption={<>{axisInfo.title}. Recorded {formatDay(recorded.measuredAt.slice(0, 10))}, one session per point; a rerun shows
        its own sources, with the recorded values in the row below it.</>}
      columns={[{ key: 'workload', label: 'Workload' }, { key: 'triangles', label: 'Triangles per side' }, { key: 'pairs', label: 'Result pairs' },
        ...benchSystems.map(s => ({ key: s.key, label: s.key === 'pierce' ? 'Pierce, back to back' : s.name })),
        { key: 'cli', label: 'Pierce, 5 runs (CLI)' }, { key: 'answers', label: 'Pierce answers in the slowest baseline’s time' }]}
      rows={series.flatMap((p, i) => {
        const main = { id: p.id, index: i, name: pointName(p), label: pointName(p), cells: cells(p, points[i], live[p.id]) }
        return live[p.id] ? [main, { id: p.id + '-recorded', index: i, extra: true, label: '', name: <>Recorded values<span className="bench-tag">{recordedDay(p)}</span></>,
          cells: cells(p, toBench(p)) }] : [main]
      })} />
  }

  const methodsCard = <BenchMethods onClose={closeMethods}>
    <h3>The comparison</h3>
    <p>Pierce and three baselines on identical inputs, growing one dimension at a time: more objects (random cubes of
      size 1 to 2, 12 triangles each) or more complex meshes (500 × 500 spheres at fixed positions).</p>
    <h3>Systems</h3>
    <ul>
      <li><strong>Pierce:</strong> {recorded.method.loop} The bar, the ratios and the answer count all come from this
        one run; the bar is its median query. The ratios compare medians, while the count includes every query of the
        run, the slower ones too, so the two differ slightly.</li>
      <li><strong>Pierce, 5 runs (Values only):</strong> {recorded.method.pierce}</li>
      <li><strong>Baselines:</strong> {recorded.method.baselines}</li>
      {recorded.method.pairs && <li><strong>Pairs:</strong> {recorded.method.pairs}</li>}
      <li><strong>Missing values:</strong> {recorded.method.missing}</li>
    </ul>
    <h3>Rerun this point</h3>
    <p>Pierce runs with its command-line tool (5 runs), so a rerun has no answer count. The baselines run in WSL;
      systems slower than 15 s keep their recorded time. Each baseline shows a ratio only when it ran in the same session as
      Pierce.</p>
    <h3>Replay</h3>
    <p>The systems ran one after another. Replay starts them together from zero on a stopwatch: real time, or the slow
      motion or fast-forward its badge names. Its clock covers the whole series.</p>
    <h3>Hardware</h3>
    <p>Measured on one laptop: {recorded.hardware.gpu} for Pierce; {recorded.hardware.cpu} ({recorded.hardware.threads} threads)
      under WSL for the baselines. Spheres finer than {count(finest)} triangles exceed the 8 GB GPU.</p>
  </BenchMethods>

  return <div className="pe-app" data-scroll><ExplorerHeader current="scale" /><main id="main" className="scale-page">
    <BenchmarkPage title="Scale experiment" subtitle={axisInfo.subtitle}
      aside={<BenchSegmented label="Series" value={axis} onChange={setAxis}
        options={axes.map(a => ({ value: a.key, label: a.title }))} />}
      chart={<Benchmark points={points} selected={selected} onSelect={select} format={ms} xTitle={axisInfo.xTitle}
        info={info} values={values} footnote={footnote}
        pierceCaption={() => 'Median of 5 runs · no answer count'}
        tileNote={(key, p) => p.systems[key]?.source ? <span className="bench-tile-note">{p.systems[key]!.source}</span> : null}
        onMethods={() => methods ? closeMethods() : setMethods(true)} methodsOpen={methods} methodsRef={methodsButton} />}
      side={methods ? methodsCard : <>
        <WorkloadCard point={point} run={liveHere} />
        <RerunCard point={point} run={run} elapsed={run ? now - run.started : 0} error={errors[point.id]} done={liveHere}
          onRun={() => void rerun(point)} onShowRun={showRunPoint} />
      </>} />
  </main></div>
}

function WorkloadCard({ point, run }: { point: Point; run?: LiveRun }) {
  const id = useId()
  const pairs = run ? run.pairs : point.pairs
  return <section className="bench-card" aria-labelledby={id}>
    <div className="bench-card-head">
      <p className="bench-cap">Selected workload</p>
      <h2 className="bench-card-title" id={id}>{point.axis === 'objects' ? `${count(point.objects)} cubes` : `${count(perObject(point))} triangles`}</h2>
      <p className="bench-intro">{point.axis === 'objects' ? 'Per side · random sizes from 1 to 2' : `Per sphere · ${count(point.objects)} spheres per side`}</p>
    </div>
    <hr className="bench-rule" />
    <dl className="bench-data">
      <div><dt>Triangles per side</dt><dd>{count(point.trianglesPerSide)}</dd></div>
      <div><dt>Result pairs</dt><dd>{pairs != null ? count(pairs) : '—'}</dd></div>
    </dl>
    <hr className="bench-rule" />
    {run ? <>
      <span className="pe-source" data-kind="live"><Icon name="clock" size={15} />Rerun · {clockTime(run.measuredAt)}</span>
      <p className="bench-note">{oneSession(run) ? 'Every system ran again.' : 'Systems slower than 15 s kept their recording.'} The
        recording of {recordedDay(point)} stays in Values.</p></>
      : point.measuredAt ? <SourceLabel source={{ kind: 'recorded', date: point.measuredAt.slice(0, 10) }} />
        : <p className="bench-note">This point has not been measured yet.</p>}
  </section>
}

function RerunCard({ point, run, elapsed, error, done, onRun, onShowRun }: {
  point: Point; run: Run | null; elapsed: number; error?: string; done?: LiveRun; onRun: () => void; onShowRun: () => void
}) {
  const id = useId(), reasonId = useId()
  const here = run?.pointId === point.id
  const other = run && !here ? recorded.points.find(p => p.id === run.pointId) : undefined
  return <section className="bench-card" aria-labelledby={id}>
    <div className="bench-card-head">
      <h2 className="bench-card-h2" id={id}>Rerun this point</h2>
      <p className="bench-intro">Run Pierce and the baselines. Systems slower than 15 s keep their recorded times.</p>
    </div>
    <button type="button" className="pe-btn" disabled={Boolean(run)} aria-describedby={other ? reasonId : undefined} onClick={onRun}>
      <Icon name="play" size={16} />{here ? 'Running…' : 'Run this point again'}</button>
    {here && <p className="bench-status"><span className="bench-spinner" aria-hidden="true" />
      <span role="status">Running Pierce, then the baselines in WSL…</span>
      <strong aria-hidden="true">{(elapsed / 1000).toFixed(0)} s</strong></p>}
    {other && <p className="bench-note" id={reasonId}>One point at a time. Running{' '}
      <button type="button" className="bench-link" onClick={onShowRun}>{pointName(other)}</button>.</p>}
    {error && !here && <div className="bench-error" role="alert">
      <p>The rerun of {pointName(point)} failed. The recorded values are unchanged.</p>
      <details className="bench-details"><summary>Details</summary><p>{error}</p></details>
      <button type="button" className="pe-btn" data-size="compact" disabled={Boolean(run)} onClick={onRun}>Try again</button>
    </div>}
    {done && !here && <p className="bench-note" aria-live="polite">Rerun finished at {clockTime(done.measuredAt)}. The chart shows it;
      the recording stays in Values.</p>}
    <p className="bench-note">A new Pierce run uses 5 queries and has no back-to-back answer count.</p>
  </section>
}
