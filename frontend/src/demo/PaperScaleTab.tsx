// At scale (DESIGN "At scale"): the paper's vessels × nuclei join at three block sizes, recorded in one session
// (paper-scale.json), on the shared benchmark view; plus Pierce run live on a block. The live run is another session:
// it never enters the recorded bars or a ratio with them.
import { useEffect, useId, useRef, useState } from 'react'
import type { LiveAvailability } from './DemoApp'
import type { Provenance } from './SourceTag'
import { dateOf } from './SourceTag'
import { InfoTip, SourceLabel, formatDay } from './kit'
import { describeError } from './client'
import type { RequestQueue } from './requestQueue'
import { useQueueState } from './requestQueue'
import type { PaperScale, PaperScaleLive, PaperScaleSystem } from './api'
import { demoApi } from './api'
import paperScaleData from './paper-scale.json'
import { BenchDisclosure, BenchMethods, BenchSegmented, BenchTable, Benchmark, BenchmarkPage, answersBy, benchSystems, versusPierce } from '../benchmark/Benchmark'
import type { BenchKey, BenchPoint, BenchResult } from '../benchmark/Benchmark'
import { Icon } from '../icons'

const recorded = paperScaleData as unknown as PaperScale
type Point = PaperScale['points'][number]
type LiveBlock = PaperScaleLive['block']
const baselines = ['face', 'tdbase', 'touch'] as const
const windows = [1000, 3000]

/** Query times on this page: 0.47 ms, 5.5 ms, 143 ms, 1.25 s. */
export const ms = (value: number) => value >= 1000
  ? `${(value / 1000).toLocaleString('en-US', { maximumFractionDigits: value >= 10_000 ? 0 : 2 })} s`
  : `${value.toLocaleString('en-US', { maximumFractionDigits: value >= 100 ? 0 : value >= 1 ? 1 : 2 })} ms`
const count = (value: number) => value.toLocaleString('en-US')
/** A triangle count in short form: 268,946 → "269k", 7,261,542 → "7.3M". The exact counts are in the card and Values. */
const short = (value: number) => value >= 1e6
  ? `${(value / 1e6).toLocaleString('en-US', { maximumFractionDigits: 1 })}M`
  : `${(value / 1e3).toLocaleString('en-US', { maximumFractionDigits: 0 })}k`
const blocks = new Map<string, Point>(recorded.points.map(point => [point.id, point]))
/** A block is named by its size, its triangles (vessels and nuclei together), e.g. "7.3M triangles". */
const blockName = (id: string) => short(blocks.get(id)!.triangles) + ' triangles'
const vesselsAndNuclei = (point: Point) => `${count(point.vessels)} × ${count(point.nuclei)}`
const contents = (point: Point) => `${count(point.vessels)} ${point.vessels === 1 ? 'vessel' : 'vessels'} × ${count(point.nuclei)} nuclei`
const gib = (bytes: number) => (bytes / 2 ** 30).toLocaleString('en-US', { maximumFractionDigits: 2 }) + ' GiB'
const date = dateOf(recorded.measuredAt)
const day = formatDay(date)
const pierceRecorded: Provenance = { kind: 'recorded', date }
const systemName = (key: BenchKey) => benchSystems.find(system => system.key === key)!.name

const result = (system: PaperScaleSystem): BenchResult => ({
  medianMs: system.medianMs, threads: system.threads,
  missing: system.medianMs !== undefined ? undefined : system.status === 'timeout' ? 'Timed out' : 'Not measured',
  byThreads: system.byThreads && Object.fromEntries(Object.entries(system.byThreads).map(([threads, value]) => [threads, { medianMs: value.medianMs }])),
})
const points: BenchPoint[] = recorded.points.map(point => ({
  id: point.id, label: short(point.triangles), name: blockName(point.id), pierceLoop: point.pierceLoop,
  // Every Pierce figure in the race comes from the session's back-to-back loop: its bar is the loop's median query.
  // The five sized queries' median appears only in Values and the footnote's (i).
  systems: { pierce: { medianMs: point.pierceLoop.queryMedianMs }, face: result(point.systems.face),
    tdbase: result(point.systems.tdbase), touch: result(point.systems.touch) },
}))

type LiveRequest = { block: LiveBlock; windowMs: number }

/** Pierce live on one block, through the GPU queue. */
function useLiveRun(queue: RequestQueue) {
  const [running, setRunning] = useState<LiveRequest & { started: number } | null>(null)
  const [result, setResult] = useState<PaperScaleLive | null>(null)
  const [error, setError] = useState<{ request: LiveRequest; text: string } | null>(null)
  const [now, setNow] = useState(0)
  useEffect(() => {
    if (!running) return
    const timer = window.setInterval(() => setNow(performance.now()), 200)
    return () => window.clearInterval(timer)
  }, [running])
  const run = (request: LiveRequest) => {
    const started = performance.now()
    setRunning({ ...request, started })
    setNow(started)
    setError(null)
    queue.submit('At paper scale', signal => demoApi.paperScalePierce(request, signal)).then(outcome => {
      if (outcome.superseded) return
      setResult(outcome.value)
      setRunning(null)
    }).catch(failure => {
      setError({ request, text: describeError(failure) })
      setRunning(null)
    })
  }
  return { running, elapsed: running ? now - running.started : 0, result, error, run }
}

const liveOffReasons: Record<Exclude<LiveAvailability, 'available'>, string> = {
  checking: 'Checking whether this backend can run Pierce live…',
  'replay-only': 'Only recordings are available here.',
  unknown: 'Live availability couldn’t be checked. Recorded results are available.',
}

/** `live`: whether this backend can run Pierce live; live stays off until it is known to. */
export function PaperScaleTab({ queue, live, hidden }: { queue: RequestQueue; live: LiveAvailability; hidden?: boolean }) {
  const [selected, setSelected] = useState(1)
  const [methods, setMethods] = useState(false)
  const methodsButton = useRef<HTMLButtonElement>(null)
  const point = recorded.points[selected]
  const here = `On ${blockName(point.id)}`
  const slowestKey = baselines.find(key => point.systems[key].medianMs === point.pierceLoop.windowMs)
  const closeMethods = () => { setMethods(false); methodsButton.current?.focus() }

  const info = <p>The paper’s join of vessels and nuclei, cut into blocks of 1, 27 and 125 vessels and named by their
    triangles. Pierce and three baselines answer the same join on the same blocks, recorded in one session on {day}.
    Choose a block under the chart.</p>
  const footnote = <>Pierce uses the median of back-to-back queries. <InfoTip label="Pierce’s median" side="under">
    <p>The bar, the ratios and the answer count come from one back-to-back loop. {recorded.method.loop}</p>
    <p>Values also lists the median of five sized queries after 1 s of warm-up ({here}: {point.systems.pierce.medianMs !== undefined
      ? ms(point.systems.pierce.medianMs) : 'not measured'}). {recorded.method.pierce}</p>
  </InfoTip></>

  const values = (current: number, select: (index: number) => void) => <BenchTable selected={current} onSelect={select}
    caption={<>Recorded {day}, one session. Times are medians; Pierce’s answers count its back-to-back loop.</>}
    columns={[{ key: 'block', label: 'Block' }, { key: 'vn', label: 'Vessels × nuclei' }, { key: 'triangles', label: 'Triangles' },
      { key: 'pairs', label: 'Pairs' },
      ...benchSystems.map(system => ({ key: system.key, label: system.key === 'pierce' ? 'Pierce, back to back' : system.name })),
      { key: 'sized', label: 'Pierce, 5 sized queries after 1 s warm-up' },
      { key: 'answers', label: 'Pierce answers in the slowest baseline’s median' }]}
    rows={recorded.points.map((row, index) => ({ id: row.id, index, name: blockName(row.id), label: blockName(row.id),
      cells: [vesselsAndNuclei(row), count(row.triangles), count(row.pairs),
        ...benchSystems.map(system => { const value = points[index].systems[system.key]
          return value?.medianMs !== undefined ? ms(value.medianMs) : value?.missing ?? '—' }),
        row.systems.pierce.medianMs !== undefined ? ms(row.systems.pierce.medianMs) : '—',
        count(answersBy(row.pierceLoop, row.pierceLoop.windowMs) ?? 0)] }))} />

  const methodsCard = <BenchMethods onClose={closeMethods}>
    <h3>The comparison</h3>
    <p>The paper’s join of vessels and nuclei, cut into blocks of 1, 27 and 125 vessels and named by their triangles.
      Pierce and three baselines answer the same join on the same blocks, recorded in one session on {day}.</p>
    <h3>Systems · {blockName(point.id)}</h3>
    <ul>
      <li><strong>Pierce:</strong> the median query of its back-to-back loop. {recorded.method.loop} {here}:
        {' '}{count(point.pierceLoop.completedMs.length)} queries. Values also lists five sized queries: {recorded.method.pierce}</li>
      {baselines.map(key => <li key={key}><strong>{systemName(key)}:</strong> {recorded.method[key]}</li>)}
    </ul>
    <h3>Ratios and answers</h3>
    <p>Each ratio compares a baseline’s median with the median query of Pierce’s back-to-back loop, measured in the
      same session. Pierce’s tile counts the loop’s answers while the slowest baseline answers once. The ratios compare
      medians, while the count includes every query of the loop, the slower ones too, so the two differ.
      {slowestKey && <> {here}, {systemName(slowestKey)} is {versusPierce(points[selected], slowestKey)}, and Pierce
        answered {count(answersBy(point.pierceLoop, point.pierceLoop.windowMs) ?? 0)} times in that time.</>}</p>
    <h3>Replay</h3>
    <p>The systems ran one after another. Replay starts them together from zero on a stopwatch: real time, or the slow
      motion or fast-forward its badge names. Its clock covers all blocks, so it ends with the slowest median shown.</p>
    <h3>Load, BVHs and memory</h3>
    <p>Outside the query time. {recorded.method.load} {recorded.method.memory}</p>
    <h3>Hardware and data</h3>
    <p>{recorded.hardware.gpu} and {recorded.hardware.cpu} ({recorded.hardware.threads} threads). Data: {recorded.source.dataset},
      revision {recorded.source.revision.slice(0, 12)}. Block image not recorded.</p>
    <h3>Run Pierce live</h3>
    <p>A live run is a new session. Its numbers stand apart from the recorded comparison and are never part of a ratio.</p>
  </BenchMethods>

  return <div className="demo-page demo-bench" hidden={hidden}>
    <BenchmarkPage title="At scale" subtitle="Compare the vessels × nuclei join at three block sizes."
      aside={<SourceLabel source={pierceRecorded} />}
      chart={<Benchmark points={points} selected={selected} onSelect={setSelected} format={ms} xTitle="Triangles per block"
        info={info} values={values} footnote={footnote} hidden={hidden}
        onMethods={() => methods ? closeMethods() : setMethods(true)} methodsOpen={methods} methodsRef={methodsButton} />}
      side={<>
        {methods && methodsCard}
        {/* Hidden, not unmounted, under Methods: the live card owns its target, query time and a run that may still be
            in flight, and its result or Retry must be there on return (Astra Y1). */}
        <div className="bench-side-cards" hidden={methods}>
          <BlockCard point={point} />
          <LiveCard queue={queue} live={live} point={point} />
        </div>
      </>} />
  </div>
}

function BlockCard({ point }: { point: Point }) {
  const id = useId()
  return <section className="bench-card" aria-labelledby={id}>
    <div className="bench-card-head">
      <p className="bench-cap">Selected block</p>
      <h2 className="bench-card-title" id={id}>{blockName(point.id)}</h2>
      <p className="bench-intro">{contents(point)}</p>
    </div>
    <hr className="bench-rule" />
    <dl className="bench-data">
      <div><dt>Triangles</dt><dd>{count(point.triangles)}</dd></div>
      <div><dt>Pierce pairs</dt><dd>{count(point.systems.pierce.pairs ?? point.pairs)}</dd></div>
    </dl>
    <hr className="bench-rule" />
    <BenchDisclosure icon="list" title="Load, BVHs & memory">
      <dl className="bench-data" data-compact>
        <div><dt>Read and upload both .pre files</dt><dd>{ms(point.pierceLoadMs)}</dd></div>
        <div><dt>Build both BVHs</dt><dd>{ms(point.pierceBvhMs)}</dd></div>
        <div><dt>Peak GPU memory while querying</dt><dd>{gib(point.peakGpuBytes)}</dd></div>
      </dl>
      <p className="bench-note">Outside the query time. Loading and building come from one untimed run of Pierce’s
        command-line tool. Peak memory is the device’s memory in use at its peak while the worker repeats the query,
        minus its use before the worker started, sampled every 20 ms in a separate untimed run.</p>
    </BenchDisclosure>
  </section>
}

/** Run Pierce live: its own block and query-time choice, its own session and result. */
function LiveCard({ queue, live, point }: { queue: RequestQueue; live: LiveAvailability; point: Point }) {
  const id = useId(), reasonId = useId()
  const liveBlocks = recorded.points.filter(item => item.live).map(item => item.id as LiveBlock)
  const eligible = liveBlocks.includes(point.id as LiveBlock)
  const [block, setBlock] = useState<LiveBlock>(eligible ? point.id as LiveBlock : liveBlocks[0])
  // The live target follows the selected block until the visitor deliberately picks a different one.
  const [pinned, setPinned] = useState(false)
  useEffect(() => { if (!pinned && eligible) setBlock(point.id as LiveBlock) }, [point.id, eligible, pinned])
  const chooseBlock = (value: LiveBlock) => { setBlock(value); setPinned(value !== point.id) }
  const [windowMs, setWindowMs] = useState(3000)
  const liveRun = useLiveRun(queue)
  const queueState = useQueueState(queue)
  const busy = Boolean(liveRun.running)
  const liveOff = live !== 'available'
  const waiting = busy && queueState.running === 'At paper scale' && queueState.waitingForGpu

  return <section className="bench-card" aria-labelledby={id}>
    <div className="bench-card-head">
      <h2 className="bench-card-h2" id={id}>Run Pierce live <InfoTip label="The live run" side="left">
        <p>Loads the block next to the building, warms up for 1 s, then queries back to back until the queries’ own time
          fills the chosen query time. Each query is one round trip to the worker, so the run takes longer than its query
          time. A new session: its numbers stand apart from the recorded comparison and are never part of a ratio.</p>
        <p>{blockName(recorded.points.find(item => !item.live)?.id ?? point.id)} is recorded only.</p>
      </InfoTip></h2>
      <p className="bench-intro">Live results use a separate session.</p>
    </div>
    <div className="bench-field">
      <h3 className="bench-field-label" aria-hidden="true">Block</h3>
      <BenchSegmented label="Block to run live" value={block} onChange={chooseBlock} disabled={busy}
        options={liveBlocks.map(item => ({ value: item, label: short(blocks.get(item)!.triangles), name: blockName(item) }))} />
      {!eligible && <p className="bench-note">{blockName(point.id)} is not available live. Live target <strong>{blockName(block)}</strong>.</p>}
    </div>
    <div className="bench-field">
      <h3 className="bench-field-label" aria-hidden="true">Query time</h3>
      <BenchSegmented label="Query time to fill" value={String(windowMs)} onChange={value => setWindowMs(Number(value))} disabled={busy}
        options={windows.map(value => ({ value: String(value), label: `${value / 1000} s`, name: `${value / 1000} s of query time` }))} />
    </div>
    <button type="button" className="pe-btn" data-variant="primary" disabled={liveOff || busy}
      aria-describedby={liveOff ? reasonId : undefined} onClick={() => liveRun.run({ block, windowMs })}>
      <Icon name="play" size={16} />{busy ? 'Running…' : 'Run Pierce live'}</button>
    {liveOff && <p className="bench-note" id={reasonId}>{liveOffReasons[live as Exclude<LiveAvailability, 'available'>]}</p>}
    {liveRun.running && <p className="bench-status"><span className="bench-spinner" aria-hidden="true" />
      <span role="status">{waiting ? 'Waiting for the GPU: another run holds it.'
        : `Running ${blockName(liveRun.running.block)}, ${liveRun.running.windowMs / 1000} s of query time…`}</span>
      <strong aria-hidden="true">{(liveRun.elapsed / 1000).toFixed(1)} s</strong></p>}
    {liveRun.error && <div className="bench-error" role="alert">
      <p>Live run unavailable. Showing recorded results.</p>
      <details className="bench-details"><summary>Details</summary><p>{liveRun.error.text}</p></details>
      <button type="button" className="pe-btn" data-size="compact" disabled={liveOff || busy}
        onClick={() => liveRun.error && liveRun.run(liveRun.error.request)}>Retry</button>
    </div>}
    {liveRun.result && <LiveResult result={liveRun.result} />}
  </section>
}

function LiveResult({ result }: { result: PaperScaleLive }) {
  const filled = result.completedMs.at(-1) ?? 0
  return <div className="bench-result" aria-live="polite" aria-atomic="true">
    <p className="bench-result-head"><span>Last run · {blockName(result.block)} · {result.windowMs / 1000} s</span>
      <SourceLabel source={{ kind: 'live' }} /></p>
    <p className="bench-result-value">{count(result.answered)} <small>answers</small></p>
    {result.queryMedianMs !== null && <p className="bench-note">Median {ms(result.queryMedianMs)} per query</p>}
    <details className="bench-details"><summary>Details</summary>
      <dl className="bench-data" data-compact>
        <div><dt>Block</dt><dd>{contents(blocks.get(result.block)!)}</dd></div>
        <div><dt>Query time filled</dt><dd>{(filled / 1000).toFixed(2)} s of {(result.windowMs / 1000).toLocaleString('en-US')} s</dd></div>
        <div><dt>Warm-up</dt><dd>{result.warmupS} s, {count(result.warmupQueries)} queries</dd></div>
        {result.queryMinMs !== null && result.queryMaxMs !== null && <div><dt>Range</dt><dd>{ms(result.queryMinMs)} to {ms(result.queryMaxMs)}</dd></div>}
        <div><dt>Pairs</dt><dd>{count(result.pairs)}</dd></div>
        <div><dt>Hash table</dt><dd>{result.sizing.source === 'recorded' ? 'Recorded exact count' : 'Grid estimate'}, {count(result.sizing.pairs)} pairs;
          {' '}{result.hashAttempts === 1 ? 'one attempt per query' : `up to ${result.hashAttempts} attempts`}</dd></div>
        <div><dt>Loading the block</dt><dd>{ms(result.loadMs)}, not in the loop</dd></div>
      </dl>
    </details>
  </div>
}
