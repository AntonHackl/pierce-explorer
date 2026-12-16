// "At paper scale" (plan D7): the paper's vessels × nuclei join at three block sizes, recorded in one session
// (paper-scale.json, plan F4), plus Pierce run live on a block. The live run is another session: it is never put
// next to the recorded baselines or into a ratio with them.
import { useEffect, useState } from 'react'
import type { SourceChoice } from './LiveControls'
import type { RacePoint, RaceSystem } from './Race'
import { RaceChart, answersBy, raceMs, versusPierce } from './Race'
import type { Provenance } from './SourceTag'
import { dateOf } from './SourceTag'
import { InfoTip, Placeholder, SourceDot } from './kit'
import { describeError } from './client'
import type { DemoData } from './tab'
import type { PaperScale, PaperScaleLive } from './api'
import { demoApi } from './api'
import paperScaleData from './paper-scale.json'

const recorded = paperScaleData as unknown as PaperScale
type Point = PaperScale['points'][number]
type SystemKey = 'pierce' | 'tdbase' | 'face' | 'touch'
type LiveBlock = PaperScaleLive['block']

/** Bars and tiles in order of runtime, fastest first, over all three blocks: the medians recorded 2026-12-11 add up to 29 ms
 * (Pierce), 832 ms (Face), 2.5 s (TDBase) and 8.9 s (TOUCH), and the two larger blocks rank them the same way. One
 * order for every block, so a system keeps its place: on the smallest block TOUCH is the fastest baseline.
 * Categorical slots 1–4 in bar order, validated in dark mode on #111d27 (adjacent pairs: worst CVD ΔE 11.1, normal
 * 21.1); the old Scale experiment page uses the same hue per system. */
const systems: (RaceSystem & { key: SystemKey })[] = [
  { key: 'pierce', name: 'Pierce', where: 'GPU ray tracing', color: '#338ced' },
  { key: 'face', name: 'Face', where: 'CPU, triangle BVH', color: '#e76624' },
  { key: 'tdbase', name: 'TDBase', where: 'CPU filter, GPU refine', color: '#00a888' },
  { key: 'touch', name: 'TOUCH', where: 'CPU, R-tree join', color: '#d28e05' },
]
const baselines = ['face', 'tdbase', 'touch'] as const
const tileOrder: SystemKey[] = ['pierce', ...baselines]
const windows = [1000, 3000]

const count = (value: number) => value.toLocaleString('en-US')
/** A triangle count in short form: 268,946 → "269k", 7,261,542 → "7.3M". The exact counts are in the block's
 * details and the table. */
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
const pierceRecorded: Provenance = { kind: 'recorded', date }
const baselineTag = (key: SystemKey): Provenance => key === 'pierce' ? pierceRecorded
  : { kind: 'baseline', system: systems.find(item => item.key === key)!.name, date }

const racePoints: RacePoint[] = recorded.points.map(point => ({
  id: point.id, label: short(point.triangles), name: blockName(point.id), pierceLoop: point.pierceLoop,
  // Every Pierce figure in the race comes from the session's back-to-back loop: its bar is the loop's median query.
  // The five sized queries' median appears only in the table and the footnote.
  systems: Object.fromEntries(systems.map(({ key }) => [key,
    key === 'pierce' ? { ...point.systems.pierce, medianMs: point.pierceLoop.queryMedianMs } : point.systems[key]])),
}))

/** A system's pairs on one block against the agreed set, for the race's (i). */
function pairsText(key: SystemKey, point: Point) {
  const system = point.systems[key]
  const pairs = key === 'face' || key === 'touch' ? point.pairSets[key] : system.pairs
  if (pairs === undefined) return null
  const difference = pairs - point.pairs
  return key === 'tdbase'
    ? `reports ${count(pairs)} pairs${difference ? ` (${difference > 0 ? count(difference) + ' more' : count(-difference) + ' fewer'} than the agreed ${count(point.pairs)})` : ', the agreed count'}`
    : difference === 0 ? `the same ${count(point.pairs)} pairs` : `${count(pairs)} pairs`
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

export function PaperScaleTab({ data, live, hidden }: { data: DemoData; live: SourceChoice; hidden?: boolean }) {
  const [selected, setSelected] = useState(1)
  const [replays, setReplays] = useState(0)
  const [table, setTable] = useState(false)
  const point = recorded.points[selected]
  const liveBlocks = recorded.points.filter(item => item.live).map(item => item.id as LiveBlock)
  const [block, setBlock] = useState<LiveBlock>(liveBlocks.includes(point.id as LiveBlock) ? point.id as LiveBlock : liveBlocks[0])
  const [windowMs, setWindowMs] = useState(3000)
  const liveRun = useLiveRun(data)
  const blockFacts = contents(point)
  const here = `On the block of ${blockName(point.id)}`
  // The loop runs until its query times pass the slowest baseline's median: that baseline is the one Pierce's count names.
  const slowestKey = baselines.find(key => point.systems[key].medianMs === point.pierceLoop.windowMs)

  const raceInfo = <>
    <p>The paper’s join of vessels and nuclei, cut into blocks of 1, 27 and 125 vessels and named by their triangles.
      Pierce and three baselines answer the same join on the same blocks, recorded in one session. Click a block under
      the chart to select it.</p>
    <p>{recorded.method.verified}</p>
    <ul>
      <li><strong>Pierce:</strong> the median query of its back-to-back loop. {recorded.method.loop}
        {' '}{here}: {count(point.pierceLoop.completedMs.length)} queries.</li>
      {baselines.map(key => <li key={key}>
        <strong>{systems.find(item => item.key === key)!.name}:</strong> {recorded.method[key]}
        {pairsText(key, point) && <> {here}: {pairsText(key, point)}.</>}</li>)}
    </ul>
    <p><strong>Ratios:</strong> each baseline’s median against the median query of Pierce’s back-to-back loop, measured in
      the same session. The live run on the right is another session and is never part of a ratio.</p>
    {slowestKey && <p><strong>Pierce’s answers:</strong> its tile counts the loop’s answers while the slowest baseline
      answers once. The ratios compare medians, while the count includes every query of the loop, the slower ones too,
      so the two differ. {here}, {systems.find(item => item.key === slowestKey)!.name} is
      {' '}{versusPierce(racePoints[selected], slowestKey)}, and Pierce answered {count(answersBy(point.pierceLoop, point.pierceLoop.windowMs) ?? 0)} times
      in that time.</p>}
    <p>Recorded {date} on {recorded.hardware.gpu} and {recorded.hardware.cpu} ({recorded.hardware.threads} threads). Data:
      {' '}{recorded.source.dataset}, revision {recorded.source.revision.slice(0, 12)}.</p>
  </>

  return <div className="demo-page demo-scale" hidden={hidden}>
    <RaceChart systems={systems} points={racePoints} selected={selected} onSelect={setSelected} run={String(replays)}
      onReplay={() => setReplays(value => value + 1)} tileOrder={tileOrder} info={raceInfo} xTitle="Triangles in the block"
      tileDetail={key => <SourceDot source={baselineTag(key as SystemKey)} />}
      extra={table ? <ValuesTable /> : undefined} />

    <div className="demo-scale-side">
      <section className="demo-panel" aria-label="The block">
        <p className="demo-eyebrow">Block of {blockName(point.id)} <InfoTip label="The block" side="left">
          <p>{blockFacts}, {count(point.triangles)} triangles, {count(point.pairs)} pairs whose surfaces meet (Pierce, recorded {date}).</p>
          <p><strong>Outside the query time</strong>, Pierce on this block: reading and uploading both .pre files
            {' '}{raceMs(point.pierceLoadMs)}; building both BVHs {raceMs(point.pierceBvhMs)}; peak GPU memory while
            querying {gib(point.peakGpuBytes)}. Loading and building come from one untimed run of Pierce’s command-line
            tool; peak memory is the device’s memory in use at its peak while the worker repeats the query, minus its
            use before the worker started, sampled every 20 ms in a separate untimed run.</p>
        </InfoTip></p>
        <div className="demo-scale-picture"><Placeholder what={`a picture of the block of ${blockName(point.id)}: vessels and nuclei`}><></></Placeholder></div>
        <p className="demo-scale-facts">{blockFacts} <SourceDot source={pierceRecorded} /></p>
        <button type="button" className="demo-link" aria-expanded={table} onClick={() => setTable(value => !value)}>
          {table ? 'Chart' : 'Values'}</button>
      </section>

      <section className="demo-panel" aria-label="Run Pierce live">
        <div className="demo-chips" role="group" aria-label="Block to run live">
          {liveBlocks.map(id => <button key={id} type="button" className="demo-chip" aria-pressed={block === id}
            disabled={Boolean(liveRun.running)} onClick={() => setBlock(id)}>{blockName(id)}</button>)}
        </div>
        <div className="demo-actions">
          <button type="button" className="demo-button" disabled={live.replayOnly || Boolean(liveRun.running)}
            title={live.replayOnly ? 'This backend serves recordings only, so nothing runs live here.' : undefined}
            onClick={() => liveRun.run(block, windowMs)}>{liveRun.running ? 'Running…' : 'Run Pierce live'}</button>
          <InfoTip label="The live run" side="left">
            <p>Loads the block next to the building, warms up for 1 s, then queries back to back until the queries’ own
              time fills the window. Each query is one round trip to the worker, so the run takes longer than its query
              time. A new session: its numbers stand apart from the recorded race and are never part of a ratio.</p>
            <div className="demo-chips" role="group" aria-label="Query time to fill">
              {windows.map(value => <button key={value} type="button" className="demo-chip" aria-pressed={windowMs === value}
                disabled={Boolean(liveRun.running)} onClick={() => setWindowMs(value)}>{value / 1000} s of query time</button>)}
            </div>
            {live.replayOnly && <p>This backend serves recordings only, so nothing runs live here.</p>}
          </InfoTip>
        </div>
        {liveRun.running && <p className="demo-live-notice" role="status">
          <span className="demo-live-spinner" aria-hidden="true" />
          {(liveRun.elapsed / 1000).toFixed(1)} s</p>}
        {liveRun.error && <p className="demo-error" role="alert">{liveRun.error}</p>}
        {liveRun.result && <LiveResult result={liveRun.result} />}
      </section>
    </div>
  </div>
}

function LiveResult({ result }: { result: PaperScaleLive }) {
  const filled = result.completedMs.at(-1) ?? 0
  return <div className="demo-live-result" aria-live="polite">
    <p className="demo-big"><strong>{count(result.answered)}</strong> answers <SourceDot source={{ kind: 'live' }} />
      <InfoTip label="This live run" side="left"><dl className="demo-facts">
        <dt>Block</dt><dd>{blockName(result.block)}: {contents(blocks.get(result.block)!)}</dd>
        <dt>Query time filled</dt><dd>{(filled / 1000).toFixed(2)} s of a {(result.windowMs / 1000).toLocaleString('en-US')} s window, after {result.warmupS} s of warm-up ({count(result.warmupQueries)} queries)</dd>
        {result.queryMedianMs !== null && result.queryMinMs !== null && result.queryMaxMs !== null && <><dt>Range</dt>
          <dd>from {raceMs(result.queryMinMs)} to {raceMs(result.queryMaxMs)}</dd></>}
        <dt>Pairs</dt><dd>{count(result.pairs)}{result.pairsEqualRecorded === true ? <>, the same as recorded{result.recordedAt ? ' on ' + dateOf(result.recordedAt) : ''}</>
          : result.pairsEqualRecorded === false ? <>; recorded: {count(result.recordedPairs ?? 0)}</> : null}</dd>
        <dt>Hash table</dt><dd>sized from the {result.sizing.source === 'recorded' ? 'recorded exact count' : 'grid estimate'} ({count(result.sizing.pairs)} pairs);
          {' '}{result.hashAttempts === 1 ? 'one attempt per query' : `up to ${result.hashAttempts} attempts`}</dd>
        <dt>Loading the block</dt><dd>{raceMs(result.loadMs)}, not in the loop</dd>
      </dl></InfoTip></p>
    {result.queryMedianMs !== null && <p className="demo-muted">median {raceMs(result.queryMedianMs)} per query</p>}
  </div>
}

function ValuesTable() {
  return <div className="demo-table-scroll">
    <table className="demo-cells">
      <thead><tr><th scope="col">Vessels × nuclei</th><th scope="col">Triangles</th><th scope="col">Pairs</th>
        {systems.map(item => <th key={item.key} scope="col">{item.key === 'pierce' ? 'Pierce, back to back' : item.name}</th>)}
        <th scope="col">Pierce, 5 sized queries after 1 s warm-up</th>
        <th scope="col">TDBase pairs</th><th scope="col">Pierce answers in the slowest baseline’s median</th></tr></thead>
      <tbody>{recorded.points.map((point: Point) => <tr key={point.id}>
        <th scope="row">{vesselsAndNuclei(point)}</th><td>{count(point.triangles)}</td><td>{count(point.pairs)}</td>
        {systems.map(item => { const value = item.key === 'pierce' ? point.pierceLoop.queryMedianMs : point.systems[item.key].medianMs
          return <td key={item.key}>{value !== undefined ? raceMs(value) : point.systems[item.key].status}</td> })}
        <td>{point.systems.pierce.medianMs !== undefined ? raceMs(point.systems.pierce.medianMs) : '—'}</td>
        <td>{point.systems.tdbase.pairs !== undefined ? count(point.systems.tdbase.pairs) : '—'}</td>
        <td>{count(answersBy(point.pierceLoop, point.pierceLoop.windowMs) ?? 0)}</td>
      </tr>)}</tbody>
    </table>
    <p className="demo-muted"><SourceDot source={pierceRecorded} label /> Baselines: recorded {date}.</p>
  </div>
}
