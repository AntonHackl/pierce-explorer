import type { Pair, Target } from './ifcModel'
import { labels } from './ifcModel'

export type LiveMetrics = {
  discipline: Target; resultCount: number; queryExecutionMs: number; loadMs: number
  runtimeInitializationMs: number; wallMs: number; structureReused: boolean; inputReused: boolean
  datasetReads: number; datasetUploads: number; indexBuilds: number; addedGpuBytes: number
  phaseTimingsMs: Record<string, number>
}
export type LiveRun = LiveMetrics & { pairs: Pair[] }

async function post<T>(path: string): Promise<T> {
  const response = await fetch(path, { method: 'POST' })
  const payload = await response.json()
  if (!response.ok) throw new Error(typeof payload.detail === 'string' ? payload.detail : 'Live request failed.')
  return payload as T
}

export async function runLive(bundleId: string, discipline: Target): Promise<LiveRun> {
  const start = performance.now()
  const payload = await post<Omit<LiveRun, 'discipline' | 'wallMs'>>('/api/ifc/' + bundleId + '/live/' + discipline)
  return { ...payload, discipline, wallMs: performance.now() - start }
}

export function unloadLive() {
  return post<{ ok: boolean }>('/api/ifc/live/reset')
}

export const ms = (value: number) => value < 10 ? value.toFixed(2) + ' ms' : value < 1000 ? value.toFixed(1) + ' ms' : (value / 1000).toFixed(2) + ' s'

function loaded(row: LiveMetrics) {
  if (row.inputReused && row.structureReused) return 'Reused'
  if (row.structureReused) return labels[row.discipline] + ' loaded'
  if (row.inputReused) return 'Structure loaded'
  return 'Both loaded'
}

export function RunLog({ history, busy, onUnload }: { history: LiveMetrics[]; busy: boolean; onUnload: () => void }) {
  const last = history.at(-1)
  return <>
    <p className="ifc-drawer-lead">Each live join runs on the GPU worker against the full building. Datasets and BVHs stay resident
      between runs, so repeats skip loading.</p>
    {last ? <dl className="ifc-facts">
      <div><dt>Native query</dt><dd>{ms(last.queryExecutionMs)}</dd></div>
      <div><dt>Setup</dt><dd>{ms(last.loadMs + last.runtimeInitializationMs)}</dd></div>
      <div><dt>Request</dt><dd>{ms(last.wallMs)}</dd></div>
      <div><dt>Added to GPU</dt><dd>{(last.addedGpuBytes / 2 ** 20).toFixed(1)} MiB</dd></div>
      <div><dt>Reads · uploads</dt><dd>{last.datasetReads} · {last.datasetUploads}</dd></div>
      <div><dt>BVH builds</dt><dd>{last.indexBuilds}</dd></div>
    </dl> : <p className="ifc-muted">No live run yet. The view shows the recorded run.</p>}
    {history.length > 0 && <div className="ifc-table"><table>
      <thead><tr><th>Join</th><th>Data</th><th>Crossings</th><th>Query</th><th>Request</th></tr></thead>
      <tbody>{history.map((row, index) => <tr key={index}>
        <td>× {labels[row.discipline].toLowerCase()}</td>
        <td>{loaded(row)}</td>
        <td>{row.resultCount.toLocaleString()}</td>
        <td title={Object.entries(row.phaseTimingsMs).map(([key, value]) => key + ' ' + ms(value)).join(' · ')}>{ms(row.queryExecutionMs)}</td>
        <td>{ms(row.wallMs)}</td>
      </tr>).reverse()}</tbody>
    </table></div>}
    <button className="ifc-ghost" disabled={busy} onClick={onUnload}>Unload Sixty5 from the GPU</button>
  </>
}
