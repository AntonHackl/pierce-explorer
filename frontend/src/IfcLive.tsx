import type { CellId, Discipline, Pair } from './ifcModel'
import { cellId, labels } from './ifcModel'

export type LiveMetrics = {
  a: Discipline; b: Discipline; resultCount: number; queryExecutionMs: number; loadMs: number
  runtimeInitializationMs: number; inputReused: boolean
  datasetReads: number; datasetUploads: number; indexBuilds: number; addedGpuBytes: number; residentGpuBytes: number
  phaseTimingsMs: Record<string, number>
}
export type LiveRun = LiveMetrics & { pairs: Pair[] }
/** One click of "Run matrix": every cell, in matrix order, plus the browser-measured request time. */
export type MatrixRun = { cells: LiveMetrics[]; wallMs: number }

async function post<T>(path: string): Promise<T> {
  const response = await fetch(path, { method: 'POST' })
  const payload = await response.json()
  if (!response.ok) throw new Error(typeof payload.detail === 'string' ? payload.detail : 'Live request failed.')
  return payload as T
}

export async function runMatrix(bundleId: string): Promise<{ runs: Partial<Record<CellId, LiveRun>>; summary: MatrixRun }> {
  const start = performance.now()
  const payload = await post<{ cells: LiveRun[] }>('/api/ifc/' + bundleId + '/live/matrix')
  const wallMs = performance.now() - start
  const runs: Partial<Record<CellId, LiveRun>> = {}
  for (const run of payload.cells) runs[cellId(run.a, run.b)] = run
  return { runs, summary: { cells: payload.cells.map(({ pairs: _, ...metrics }) => metrics), wallMs } }
}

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

export function RunLog({ history, busy, onUnload }: { history: MatrixRun[]; busy: boolean; onUnload: () => void }) {
  const last = history.at(-1)
  const sums = last && totals(last)
  return <>
    <p className="ifc-drawer-lead">Each run joins every cell of the matrix on the GPU worker against the full building. The five
      datasets and their BVHs stay resident and are shared between cells, so repeats skip loading.</p>
    {last && sums ? <dl className="ifc-facts">
      <div><dt>Native query, all cells</dt><dd>{ms(sums.query)}</dd></div>
      <div><dt>Setup</dt><dd>{ms(sums.setup)}</dd></div>
      <div><dt>Request</dt><dd>{ms(last.wallMs)}</dd></div>
      <div><dt>Resident on GPU</dt><dd>{(sums.residentGpuBytes / 2 ** 20).toFixed(1)} MiB</dd></div>
      <div><dt>Reads · uploads</dt><dd>{sums.reads} · {sums.uploads}</dd></div>
      <div><dt>BVH builds</dt><dd>{sums.builds}</dd></div>
    </dl> : <p className="ifc-muted">No live run yet. The matrix shows the recorded run.</p>}
    {last && <div className="ifc-table"><table>
      <thead><tr><th>Join</th><th>Data</th><th>Crossings</th><th>Query</th></tr></thead>
      <tbody>{last.cells.map(cell => <tr key={cell.a + cell.b}>
        <td>{cellName(cell.a, cell.b)}</td>
        <td>{cell.inputReused ? 'Reused' : cell.datasetReads ? cell.datasetReads + ' loaded' : 'Shared'}</td>
        <td>{cell.resultCount.toLocaleString()}</td>
        <td title={Object.entries(cell.phaseTimingsMs).map(([key, value]) => key + ' ' + ms(value)).join(' · ')}>{ms(cell.queryExecutionMs)}</td>
      </tr>)}</tbody>
    </table></div>}
    {history.length > 1 && <p className="ifc-muted">{history.length} runs this session · matrix query times {history.map(run => ms(totals(run).query)).join(', ')}</p>}
    <button className="ifc-ghost" disabled={busy} onClick={onUnload}>Unload Sixty5 from the GPU</button>
  </>
}
