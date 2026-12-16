import type { CellId, Discipline, Pair } from './ifcModel'
import { cellId, labels } from './ifcModel'
import recordedTiming from './ifc-timing.json'

export type LiveMetrics = {
  a: Discipline; b: Discipline; resultCount: number; queryExecutionMs: number; loadMs: number
  runtimeInitializationMs: number; inputReused: boolean
  datasetReads: number; datasetUploads: number; indexBuilds: number; addedGpuBytes: number; residentGpuBytes: number
  phaseTimingsMs: Record<string, number>
  rawHitCount: number; estimatedPairCount: number; sizedPairCount: number; hashAttempts: number
  hashTableBytes: number; resultBufferBytes: number; backendMs: number
  /** Recorded runs only: the native query time of every warm run; queryExecutionMs is their median. */
  queryRunsMs?: number[]
}
export type LiveRun = LiveMetrics & { pairs: Pair[] }
/** Untimed passes the backend ran before timing, until three in a row agreed (backend/runner.py). */
export type Warmup = { passes: number; ms: number; settled: boolean; datasetReads: number; loadMs: number }
/** Backend warm-up after the page opens: the run buttons wait while it is "warming". */
export type WarmState = { state: 'cold' | 'warming' | 'ready' | 'error'; error: string | null }
/** Where a recorded matrix run came from (backend/ifc_timing.py). */
export type RecordedInfo = { measuredAt: string; gpu: string; method: string; runs: number; coldWallMs: number; coldLoadMs: number }
/**
 * One click of "Run matrix" (every cell, in matrix order) or "Run this join" (one cell), plus the browser-measured
 * request time. A recorded run carries `recorded`; its wallMs is the backend's time for the whole matrix.
 */
export type MatrixRun = {
  kind: 'matrix' | 'join'; cells: LiveMetrics[]; wallMs: number; warmup?: Warmup; recorded?: RecordedInfo
}

/** The matrix run shipped with the page, if it was recorded on this bundle. */
export function recordedRun(bundleId: string): MatrixRun | undefined {
  if (recordedTiming.bundleId !== bundleId) return undefined
  const { warm, cold } = recordedTiming
  return {
    kind: 'matrix', cells: warm.cells as LiveMetrics[], wallMs: warm.wallMs, warmup: warm.warmup,
    recorded: {
      measuredAt: recordedTiming.measuredAt, gpu: recordedTiming.gpu, method: recordedTiming.method, runs: warm.runs,
      coldWallMs: cold.wallMs, coldLoadMs: cold.cells.reduce((total, cell) => total + cell.loadMs, 0),
    },
  }
}

async function post<T>(path: string): Promise<T> {
  const response = await fetch(path, { method: 'POST' })
  const payload = await response.json()
  if (!response.ok) throw new Error(typeof payload.detail === 'string' ? payload.detail : 'Live request failed.')
  return payload as T
}

export async function runMatrix(bundleId: string): Promise<{ runs: Partial<Record<CellId, LiveRun>>; summary: MatrixRun }> {
  const start = performance.now()
  const payload = await post<{ cells: LiveRun[]; warmup: Warmup }>('/api/ifc/' + bundleId + '/live/matrix')
  const wallMs = performance.now() - start
  const runs: Partial<Record<CellId, LiveRun>> = {}
  for (const run of payload.cells) runs[cellId(run.a, run.b)] = run
  return { runs, summary: { kind: 'matrix', cells: payload.cells.map(({ pairs: _, ...metrics }) => metrics), wallMs, warmup: payload.warmup } }
}

export async function runJoin(bundleId: string, a: Discipline, b: Discipline): Promise<{ run: LiveRun; summary: MatrixRun }> {
  const start = performance.now()
  const { warmup, ...run } = await post<LiveRun & { warmup: Warmup }>('/api/ifc/' + bundleId + '/live/' + a + '/' + b)
  const wallMs = performance.now() - start
  const { pairs: _, ...metrics } = run
  return { run, summary: { kind: 'join', cells: [metrics], wallMs, warmup } }
}

/** Ask the backend to load the matrix and warm the GPU up; it returns at once and works in the background. */
export const prepareLive = (bundleId: string) => post<WarmState>('/api/ifc/' + bundleId + '/live/prepare')

export async function warmState(bundleId: string): Promise<WarmState> {
  const response = await fetch('/api/ifc/' + bundleId + '/live/state')
  if (!response.ok) throw new Error('Could not read the GPU warm-up state.')
  return response.json()
}

/** How the timed numbers were taken, for the run log. */
export const warmupText = (warmup: Warmup) => 'Warm-up ' + warmup.passes + (warmup.passes === 1 ? ' pass' : ' passes') + ' · ' + ms(warmup.ms)
  + (warmup.settled ? '' : ' (times had not settled)')

export function unloadLive() {
  return post<{ ok: boolean }>('/api/ifc/live/reset')
}

export const ms = (value: number) => value < 10 ? value.toFixed(2) + ' ms' : value < 1000 ? value.toFixed(1) + ' ms' : (value / 1000).toFixed(2) + ' s'

export const cellName = (a: Discipline, b: Discipline) => labels[a] + ' × ' + labels[b].toLowerCase()

export function totals(run: MatrixRun) {
  const sum = (pick: (cell: LiveMetrics) => number) => run.cells.reduce((total, cell) => total + pick(cell), 0)
  return {
    query: sum(cell => cell.queryExecutionMs),
    setup: sum(cell => cell.loadMs + cell.runtimeInitializationMs),
    reads: sum(cell => cell.datasetReads),
    uploads: sum(cell => cell.datasetUploads),
    builds: sum(cell => cell.indexBuilds),
    addedGpuBytes: sum(cell => cell.addedGpuBytes),
    residentGpuBytes: run.cells.at(-1)?.residentGpuBytes ?? 0,
  }
}

export const bytes = (value: number) => value >= 2 ** 20 ? (value / 2 ** 20).toFixed(1) + ' MiB'
  : value >= 1024 ? (value / 1024).toFixed(1) + ' KiB' : value + ' B'

const phases = [
  ['estimation', 'Estimate', 'Estimates the pair count to size the GPU hash table.'],
  ['trace', 'Trace', 'Casts triangle edges against the other side’s BVH and inserts each hit pair into the hash table.'],
  ['compaction', 'Compact', 'Gathers the unique element pairs out of the hash table.'],
  ['download', 'Download', 'Copies the pairs and hit counters back to the host.'],
] as const

const recordedDate = (info: RecordedInfo) => new Date(info.measuredAt).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })

function JoinDetail({ cell, kind, wallMs, runs, recorded, warmup }: {
  cell: LiveMetrics; kind: MatrixRun['kind']; wallMs: number; runs: number[]; recorded?: RecordedInfo; warmup?: Warmup
}) {
  const phaseTotal = phases.reduce((total, [key]) => total + (cell.phaseTimingsMs[key] ?? 0), 0)
  return <section className="ifc-join" aria-label={(recorded ? 'Recorded run of ' : 'Last run of ') + cellName(cell.a, cell.b)}>
    <header>
      <h3>{cellName(cell.a, cell.b)}</h3>
      <p>{recorded ? 'Recorded ' + recordedDate(recorded) + ' · run this join to measure it live'
        : kind === 'join' ? 'Last run on its own' : 'Last run as part of the matrix'}</p>
    </header>
    <dl className="ifc-facts">
      <div><dt>Crossing pairs</dt><dd>{cell.resultCount.toLocaleString('en-US')}</dd></div>
      <div title={cell.queryRunsMs ? 'Median of ' + cell.queryRunsMs.length + ' timed runs after the GPU warm-up' : undefined}>
        <dt>Native query{cell.queryRunsMs ? ' (median)' : ''}</dt><dd>{ms(cell.queryExecutionMs)}</dd></div>
      <div title="Every edge–triangle hit before duplicates collapse to element pairs"><dt>Raw hits</dt><dd>{cell.rawHitCount.toLocaleString('en-US')}</dd></div>
      <div title={cell.sizedPairCount === cell.estimatedPairCount ? 'Sized from Pierce’s grid estimate'
        : 'Sized from the pair count recorded when the bundle was prepared; Pierce’s grid estimate was '
          + cell.estimatedPairCount.toLocaleString('en-US') + ' pairs'}>
        <dt>Hash table sized for</dt>
        <dd>{cell.sizedPairCount.toLocaleString('en-US')} pairs{cell.hashAttempts > 1 ? ' · ' + cell.hashAttempts + ' attempts' : ''}</dd>
      </div>
      <div title="Pierce’s grid-based estimate of the pair count; it no longer sizes the table for IFC joins">
        <dt>Grid estimate</dt><dd>{cell.estimatedPairCount.toLocaleString('en-US')} pairs</dd>
      </div>
    </dl>
    {phaseTotal > 0 && <div className="ifc-phases">
      <div className="ifc-phase-bar" aria-hidden="true">{phases.map(([key]) =>
        <span key={key} data-phase={key} style={{ flexGrow: cell.phaseTimingsMs[key] ?? 0 }} />)}</div>
      <ul>{phases.map(([key, label, detail]) => <li key={key} title={detail}>
        <i data-phase={key} />{label}<span>{ms(cell.phaseTimingsMs[key] ?? 0)}</span>
      </li>)}</ul>
    </div>}
    <dl className="ifc-facts">
      <div><dt>Input</dt><dd>{cell.inputReused ? 'Resident, reused'
        : cell.datasetReads ? cell.datasetReads + (cell.datasetReads === 1 ? ' file' : ' files') + ' loaded' : 'Shared with resident joins'}</dd></div>
      <div><dt>Reads · uploads · BVH builds</dt><dd>{cell.datasetReads} · {cell.datasetUploads} · {cell.indexBuilds}</dd></div>
      <div><dt>Load · runtime start</dt><dd>{ms(cell.loadMs)} · {ms(cell.runtimeInitializationMs)}</dd></div>
      <div><dt>GPU added · resident</dt><dd>{bytes(cell.addedGpuBytes)} · {bytes(cell.residentGpuBytes)}</dd></div>
      <div><dt>Hash table · result buffer</dt><dd>{bytes(cell.hashTableBytes)} · {bytes(cell.resultBufferBytes)}</dd></div>
      <div><dt>{recorded ? 'Backend, this join' : kind === 'join' ? 'Request' : 'Backend, this join'}</dt>
        <dd>{ms(kind === 'join' && !recorded ? wallMs : cell.backendMs)}</dd></div>
    </dl>
    {cell.queryRunsMs && cell.queryRunsMs.length > 1 && <p className="ifc-muted">{cell.queryRunsMs.length} timed runs
      {warmup ? ' after ' + warmupText(warmup).toLowerCase() : ''} · native query {cell.queryRunsMs.map(ms).join(', ')}</p>}
    {!recorded && runs.length > 1 && <p className="ifc-muted">{runs.length} clicks this session · median {runs.map(ms).join(', ')}</p>}
  </section>
}

export function RunLog({ history, recorded, busy, active, onSelect, onUnload }: {
  history: MatrixRun[]; recorded?: MatrixRun; busy: boolean; active: CellId; onSelect: (cell: CellId) => void; onUnload: () => void
}) {
  const matrixRuns = history.filter(run => run.kind === 'matrix')
  const last = matrixRuns.at(-1) ?? recorded
  const sums = last && totals(last)
  const activeRuns = history.flatMap(run => run.cells.filter(cell => cellId(cell.a, cell.b) === active)
    .map(cell => ({ cell, kind: run.kind, wallMs: run.wallMs, warmup: run.warmup })))
  const recordedCell = recorded?.cells.find(cell => cellId(cell.a, cell.b) === active)
  const latest = activeRuns.at(-1)
  return <>
    <p className="ifc-drawer-lead">A join runs one cell of the matrix on the GPU worker against the full building; a matrix run
      does every cell in turn. The five datasets and their BVHs stay resident and are shared between cells, so repeats skip loading.</p>
    {latest ? <JoinDetail {...latest} runs={activeRuns.map(run => run.cell.queryExecutionMs)} />
      : recorded && recordedCell ? <JoinDetail cell={recordedCell} kind="matrix" wallMs={recorded.wallMs}
        runs={[]} recorded={recorded.recorded} warmup={recorded.warmup} />
      : <p className="ifc-muted">This join has not run live yet. Use “Run this join” in the matrix panel.</p>}
    <h3 className="ifc-log-heading">Whole matrix{last?.recorded ? ' · recorded' : ''}</h3>
    {last?.recorded && <p className="ifc-muted">Recorded {recordedDate(last.recorded)} on {last.recorded.gpu}. {last.recorded.method} Run
      all joins to replace these numbers with a live run.</p>}
    {last && sums ? <dl className="ifc-facts">
      <div><dt>Native query, all cells</dt><dd>{ms(sums.query)}</dd></div>
      {last.recorded
        ? <div title="The first matrix run in a fresh worker reads, uploads and indexes the five datasets">
          <dt>First run · loading</dt><dd>{ms(last.recorded.coldWallMs)} · {ms(last.recorded.coldLoadMs)}</dd></div>
        : last.warmup?.datasetReads ? <div title="Datasets that were not resident yet loaded during the warm-up">
          <dt>Loaded during warm-up</dt><dd>{last.warmup.datasetReads} files · {ms(last.warmup.loadMs)}</dd></div>
        : <div><dt>Input</dt><dd>Resident, reused</dd></div>}
      {last.warmup && <div title="Untimed passes until three in a row agreed, so the GPU clock had ramped up before timing">
        <dt>GPU warm-up</dt><dd>{last.warmup.passes} passes · {ms(last.warmup.ms)}</dd></div>}
      <div><dt>{last.recorded ? 'Backend, warm-up + timed runs' : 'Request'}</dt><dd>{ms(last.wallMs)}</dd></div>
      <div><dt>Resident on GPU</dt><dd>{(sums.residentGpuBytes / 2 ** 20).toFixed(1)} MiB</dd></div>
    </dl> : <p className="ifc-muted">No matrix run yet. Use “Run all joins” in the matrix panel.</p>}
    {last && <div className="ifc-table"><table>
      <thead><tr><th>Join</th><th>Data</th><th>Crossings</th><th>Query</th></tr></thead>
      <tbody>{last.cells.map(cell => <tr key={cell.a + cell.b} aria-current={cellId(cell.a, cell.b) === active || undefined}>
        <td><button className="ifc-link" onClick={() => onSelect(cellId(cell.a, cell.b))}>{cellName(cell.a, cell.b)}</button></td>
        <td>{cell.inputReused ? 'Reused' : cell.datasetReads ? cell.datasetReads + ' loaded' : 'Shared'}</td>
        <td>{cell.resultCount.toLocaleString('en-US')}</td>
        <td title={Object.entries(cell.phaseTimingsMs).map(([key, value]) => key + ' ' + ms(value)).join(' · ')}>{ms(cell.queryExecutionMs)}</td>
      </tr>)}</tbody>
    </table></div>}
    {matrixRuns.length > 1 && <p className="ifc-muted">{matrixRuns.length} matrix runs this session · query times {matrixRuns.map(run => ms(totals(run).query)).join(', ')}</p>}
    <button className="ifc-ghost" disabled={busy} onClick={onUnload}>Unload Sixty5 from the GPU</button>
  </>
}
