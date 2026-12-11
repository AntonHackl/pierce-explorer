// "At paper scale" (plan D7): the paper's vessels × nuclei join at three block sizes, recorded in one session
// (paper-scale.json, plan F4), plus Pierce run live on a block. The live run is another session: it is never put
// next to the recorded baselines or into a ratio with them.
import { useEffect, useState } from 'react'
import type { SourceChoice } from './LiveControls'
import type { RacePoint, RaceSystem } from './Race'
import { RaceChart, answersBy, raceMs } from './Race'
import type { Provenance } from './SourceTag'
import { SourceTag, dateOf } from './SourceTag'
import { describeError } from './client'
import type { DemoData } from './tab'
import type { PaperScale, PaperScaleLive } from './api'
import { demoApi } from './api'
import paperScaleData from './paper-scale.json'

const recorded = paperScaleData as unknown as PaperScale
type Point = PaperScale['points'][number]
type SystemKey = 'pierce' | 'tdbase' | 'face' | 'touch'
type LiveBlock = PaperScaleLive['block']

/** Categorical slots 1–4 in bar order, validated in dark mode on #111d27 (adjacent pairs: worst CVD ΔE 11.1, normal 21.1). */
const systems: (RaceSystem & { key: SystemKey })[] = [
  { key: 'pierce', name: 'Pierce', where: 'GPU ray tracing', color: '#338ced' },
  { key: 'tdbase', name: 'TDBase', where: 'CPU filter, GPU refine', color: '#e76624' },
  { key: 'face', name: 'Face', where: 'CPU, triangle BVH', color: '#00a888' },
  { key: 'touch', name: 'TOUCH', where: 'CPU, R-tree join', color: '#d28e05' },
]
const tileOrder: SystemKey[] = ['pierce', 'tdbase', 'face', 'touch']
const windows = [1000, 3000]

const count = (value: number) => value.toLocaleString('en-US')
const blockLabel = (id: string) => id.split('x')[0] + '³ block'
const gib = (bytes: number) => (bytes / 2 ** 30).toLocaleString('en-US', { maximumFractionDigits: 2 }) + ' GiB'
const date = dateOf(recorded.measuredAt)
const pierceRecorded: Provenance = { kind: 'recorded', date }
const baselineTag = (key: SystemKey): Provenance => key === 'pierce' ? pierceRecorded
  : { kind: 'baseline', system: systems.find(item => item.key === key)!.name, date }

const racePoints: RacePoint[] = recorded.points.map(point => ({
  id: point.id, label: blockLabel(point.id), pierceLoop: point.pierceLoop,
  // Every Pierce figure in the race comes from the session's back-to-back loop: its bar is the loop's median query.
  // The five sized queries' median appears only in the table and the footnote.
  systems: Object.fromEntries(systems.map(({ key }) => [key,
    key === 'pierce' ? { ...point.systems.pierce, medianMs: point.pierceLoop.queryMedianMs } : point.systems[key]])),
}))

/** A system's own lines in its finish tile: its pairs against the agreed set, and its source. */
function tileDetail(key: string, race: RacePoint) {
  const point = recorded.points.find(item => item.id === race.id)!
  const system = point.systems[key as SystemKey]
  const pairs = key === 'face' || key === 'touch' ? point.pairSets[key] : system.pairs
  const difference = pairs === undefined ? null : pairs - point.pairs
  return <>
    {key === 'pierce' && <span className="demo-finish-pairs" title="The bar and the ratios on the other tiles use this median">
      Median of {count(point.pierceLoop.completedMs.length)} queries back to back</span>}
    {pairs !== undefined && <span className="demo-finish-pairs">{key === 'tdbase'
      ? <>Reports {count(pairs)} pairs{difference ? <> ({difference > 0 ? count(difference) + ' more' : count(-difference) + ' fewer'} than the agreed {count(point.pairs)})</> : ', the agreed count'}</>
      : difference === 0 ? <>The same {count(point.pairs)} pairs</> : <>{count(pairs)} pairs</>}</span>}
    <SourceTag source={baselineTag(key as SystemKey)} />
  </>
}

/** Pierce live on one block, through the GPU queue. */
function useLiveRun(data: DemoData) {
  const [running, setRunning] = useState<{ block: LiveBlock; windowMs: number; started: number } | null>(null)
  const [result, setResult] = useState<PaperScaleLive | null>(null)
  const [error, setError] = useState('')
  const [now, setNow] = useState(0)
  useEffect(() => {
    if (!running) return
    const timer = window.setInterval(() => setNow(performance.now()), 200)
    return () => window.clearInterval(timer)
  }, [running])
  const run = (block: LiveBlock, windowMs: number) => {
    const started = performance.now()
    setRunning({ block, windowMs, started })
    setNow(started)
    setError('')
    data.queue.submit('At paper scale', signal => demoApi.paperScalePierce({ block, windowMs }, signal)).then(outcome => {
      if (outcome.superseded) return
      setResult(outcome.value)
      setRunning(null)
    }).catch(failure => {
      setError(describeError(failure))
      setRunning(null)
    })
  }
  return { running, elapsed: running ? now - running.started : 0, result, error, run }
}

export function PaperScaleTab({ data, live }: { data: DemoData; live: SourceChoice }) {
  const [selected, setSelected] = useState(1)
  const [replays, setReplays] = useState(0)
  const [table, setTable] = useState(false)
  const point = recorded.points[selected]
  const liveBlocks = recorded.points.filter(item => item.live).map(item => item.id as LiveBlock)
  const [block, setBlock] = useState<LiveBlock>(liveBlocks.includes(point.id as LiveBlock) ? point.id as LiveBlock : liveBlocks[0])
  const [windowMs, setWindowMs] = useState(3000)
  const liveRun = useLiveRun(data)

  return <div className="demo-page">
    <section className="demo-panel" aria-label="At paper scale">
      <p className="demo-eyebrow">At paper scale</p>
      <p>The paper’s join of vessels and nuclei, cut into blocks of 1, 27 and 125 vessels. Pierce and three baselines
        answer the same join on the same blocks, recorded in one session.</p>
      <div className="demo-segmented demo-block-picker" role="group" aria-label="Block">
        {recorded.points.map((item, index) => <button key={item.id} type="button" aria-pressed={index === selected}
          onClick={() => setSelected(index)}>{blockLabel(item.id)}</button>)}
      </div>
      <p className="demo-facts-line">
        <span><strong>{count(point.vessels)}</strong> {point.vessels === 1 ? 'vessel' : 'vessels'}</span>
        <span><strong>{count(point.nuclei)}</strong> nuclei</span>
        <span><strong>{count(point.triangles)}</strong> triangles</span>
        <span><strong>{count(point.pairs)}</strong> overlapping pairs</span>
        <SourceTag source={pierceRecorded} />
      </p>
      <p className="demo-muted">{recorded.method.verified}</p>
    </section>

    <RaceChart systems={systems} points={racePoints} selected={selected} onSelect={setSelected} run={String(replays)}
      onReplay={() => setReplays(value => value + 1)} tileOrder={tileOrder} tileDetail={tileDetail} />

    <section className="demo-panel" aria-label="Outside the query time">
      <p className="demo-eyebrow">Outside the query time · {blockLabel(point.id)}</p>
      <dl className="demo-facts">
        <dt>Reading and uploading both .pre files</dt><dd>{raceMs(point.pierceLoadMs)}</dd>
        <dt>Building both BVHs</dt><dd>{raceMs(point.pierceBvhMs)}</dd>
        <dt>Peak GPU memory while querying</dt><dd>{gib(point.peakGpuBytes)}</dd>
      </dl>
      <p className="demo-muted">None of these is in the query times above. Loading and building come from one untimed run of
        Pierce’s command-line tool. Peak memory is the device’s memory in use at its peak while the worker repeats the
        query, minus its use before the worker started, sampled every 20 ms in a separate untimed run.{' '}
        <SourceTag source={pierceRecorded} /></p>
    </section>

    <section className="demo-panel" aria-label="Run Pierce live">
      <p className="demo-eyebrow">Run Pierce live</p>
      <p className="demo-muted">Loads a block next to the building, warms up for 1 s, then queries back to back until the
        queries’ own time fills the window. A new session: its numbers stand apart from the race above.</p>
      <div className="demo-params">
        <div className="demo-param">
          <span className="demo-param-label">Block</span>
          <div className="demo-chips" role="group" aria-label="Block to run live">
            {liveBlocks.map(id => <button key={id} type="button" className="demo-chip" aria-pressed={block === id}
              disabled={Boolean(liveRun.running)} onClick={() => setBlock(id)}>{blockLabel(id)}</button>)}
          </div>
        </div>
        <div className="demo-param">
          <span className="demo-param-label">Query time to fill</span>
          <div className="demo-chips" role="group" aria-label="Window">
            {windows.map(value => <button key={value} type="button" className="demo-chip" aria-pressed={windowMs === value}
              disabled={Boolean(liveRun.running)} onClick={() => setWindowMs(value)}>{value / 1000} s</button>)}
          </div>
        </div>
      </div>
      <div className="demo-actions">
        <button type="button" className="demo-button" disabled={live.replayOnly || Boolean(liveRun.running)}
          onClick={() => liveRun.run(block, windowMs)}>{liveRun.running ? 'Running…' : 'Run Pierce live'}</button>
      </div>
      {live.replayOnly && <p className="demo-muted">This backend serves recordings only, so nothing runs live here.</p>}
      {liveRun.running && <p className="demo-live-notice" role="status">
        <span className="demo-live-spinner" aria-hidden="true" />
        Running the {blockLabel(liveRun.running.block)} live: {(liveRun.elapsed / 1000).toFixed(1)} s so far. Each query is
        one round trip to the worker, so the run takes longer than its {liveRun.running.windowMs / 1000} s of query time.
      </p>}
      {liveRun.error && <p className="demo-error" role="alert">{liveRun.error}</p>}
      {liveRun.result && <LiveResult result={liveRun.result} />}
    </section>

    <section className="demo-panel" aria-label="Values">
      <button type="button" className="demo-link" aria-expanded={table} onClick={() => setTable(value => !value)}>
        {table ? 'Hide the values' : 'Show the values as a table'}</button>
      {table && <ValuesTable />}
    </section>

    <footer className="demo-footnote demo-page-foot">
      <p><strong>Pierce in the race:</strong> the median query of its back-to-back loop. {recorded.method.loop}</p>
      {(['tdbase', 'face', 'touch'] as const).map(key => <p key={key}>
        <strong>{systems.find(item => item.key === key)!.name}:</strong> {recorded.method[key]}</p>)}
      <p><strong>Pierce, 5 sized queries after 1 s warm-up</strong> (the table only): {recorded.method.pierce}</p>
      <p><strong>Ratios:</strong> each baseline’s median against the median query of Pierce’s back-to-back loop, measured
        in the same session. The live run below is never part of a ratio.</p>
      <p>Recorded {date} on {recorded.hardware.gpu} and {recorded.hardware.cpu} ({recorded.hardware.threads} threads). Data:
        {' '}{recorded.source.dataset}, revision {recorded.source.revision.slice(0, 12)}.</p>
    </footer>
  </div>
}

function LiveResult({ result }: { result: PaperScaleLive }) {
  const filled = result.completedMs.at(-1) ?? 0
  return <div className="demo-live-result" aria-live="polite">
    <p className="demo-big"><strong>{count(result.answered)}</strong> answers back to back on the {blockLabel(result.block)}</p>
    <p className="demo-step-facts"><SourceTag source={{ kind: 'live' }} /></p>
    <dl className="demo-facts">
      <dt>Query time filled</dt><dd>{(filled / 1000).toFixed(2)} s of a {(result.windowMs / 1000).toLocaleString('en-US')} s window, after {result.warmupS} s of warm-up ({count(result.warmupQueries)} queries)</dd>
      {result.queryMedianMs !== null && <><dt>One query</dt><dd>median {raceMs(result.queryMedianMs)}
        {result.queryMinMs !== null && result.queryMaxMs !== null && <> (from {raceMs(result.queryMinMs)} to {raceMs(result.queryMaxMs)})</>}</dd></>}
      <dt>Pairs</dt><dd>{count(result.pairs)}{result.pairsEqualRecorded === true ? <>, the same as recorded{result.recordedAt ? ' on ' + dateOf(result.recordedAt) : ''}</>
        : result.pairsEqualRecorded === false ? <>; recorded: {count(result.recordedPairs ?? 0)}</> : null}</dd>
      <dt>Hash table</dt><dd>sized from the {result.sizing.source === 'recorded' ? 'recorded exact count' : 'grid estimate'} ({count(result.sizing.pairs)} pairs);
        {' '}{result.hashAttempts === 1 ? 'one attempt per query' : `up to ${result.hashAttempts} attempts`}</dd>
      <dt>Loading the block</dt><dd>{raceMs(result.loadMs)}, not in the loop</dd>
    </dl>
  </div>
}

function ValuesTable() {
  return <div className="demo-table-scroll">
    <table className="demo-cells">
      <thead><tr><th scope="col">Block</th><th scope="col">Triangles</th><th scope="col">Pairs</th>
        {systems.map(item => <th key={item.key} scope="col">{item.key === 'pierce' ? 'Pierce, back to back' : item.name}</th>)}
        <th scope="col">Pierce, 5 sized queries after 1 s warm-up</th>
        <th scope="col">TDBase pairs</th><th scope="col">Pierce answers in the slowest median</th></tr></thead>
      <tbody>{recorded.points.map((point: Point) => <tr key={point.id}>
        <th scope="row">{blockLabel(point.id)}</th><td>{count(point.triangles)}</td><td>{count(point.pairs)}</td>
        {systems.map(item => { const value = item.key === 'pierce' ? point.pierceLoop.queryMedianMs : point.systems[item.key].medianMs
          return <td key={item.key}>{value !== undefined ? raceMs(value) : point.systems[item.key].status}</td> })}
        <td>{point.systems.pierce.medianMs !== undefined ? raceMs(point.systems.pierce.medianMs) : '—'}</td>
        <td>{point.systems.tdbase.pairs !== undefined ? count(point.systems.tdbase.pairs) : '—'}</td>
        <td>{count(answersBy(point.pierceLoop, point.pierceLoop.windowMs) ?? 0)}</td>
      </tr>)}</tbody>
    </table>
    <p className="demo-muted"><SourceTag source={pierceRecorded} /> Baselines: recorded {date}.</p>
  </div>
}
