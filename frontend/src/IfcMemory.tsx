import { useCallback, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import type { Discipline } from './ifcModel'
import { disciplines, labels, layerColors } from './ifcModel'
import recordedMeasurement from './ifc-memory.json'

/** Median and range over the fresh worker runs of one measurement. */
type Spread = { median: number; min: number; max: number }
type DatasetMemory = {
  discipline: Discipline
  vertexBytes: number; indexBytes: number; triangleObjectBytes: number
  edgeEndpointBytes: number; edgeObjectBytes: number
  bvhBytes: number; bvhBuildScratchBytes: number; allocatedBytes: number
  deviceBytes: Spread
}
type CellMemory = {
  a: Discipline; b: Discipline; pairCount: number
  estimationScratchBytes: number; hashTableBytes: number; statsBytes: number; resultBufferBytes: number; hashAttempts: number
  deviceTransientBytes: Spread
}
type ModeMemory = {
  runs: number; residentBytes: number; datasetLoads: number; launcherBytes: number
  runtimeDeviceBytes: Spread; deviceResidentBytes: Spread; devicePeakBytes: Spread; peakStage: string
  sampledPeakAboveIdleBytes: Spread; hostPeakBytes: Spread
  datasets: DatasetMemory[]; cells: CellMemory[]
}
export type Measurement = {
  bundleId: string; measuredAt: string; device: string; deviceTotalBytes: number; engine: string; runs: number
  shared: ModeMemory; separate: ModeMemory | { error: string | null }
}
export type MemoryJob = { running: boolean; step: number; total: number; label: string; error: string | null }
/** Where the shown numbers come from: the measurement shipped with the page, or a newer one from this backend. */
export type MemorySource = 'recorded' | 'measured'

// Shipped with the page so the breakdown is there right after loading, before or without any new measurement.
const recorded = recordedMeasurement as unknown as Measurement

/** Matrix order, not the order the worker happened to load the datasets in. */
const inMatrixOrder = (datasets: DatasetMemory[]) =>
  [...datasets].sort((a, b) => disciplines.indexOf(a.discipline) - disciplines.indexOf(b.discipline))
const mesh = (d: DatasetMemory) => d.vertexBytes + d.indexBytes + d.triangleObjectBytes
const edges = (d: DatasetMemory) => d.edgeEndpointBytes + d.edgeObjectBytes
const components = [
  { key: 'mesh', label: 'Mesh', color: '#f0c869', size: mesh,
    detail: (d: DatasetMemory) => `vertices ${bytes(d.vertexBytes)} · triangle indices ${bytes(d.indexBytes)} · triangle object IDs ${bytes(d.triangleObjectBytes)}` },
  { key: 'edges', label: 'Edges', color: '#f08f6e', size: edges,
    detail: (d: DatasetMemory) => `endpoints ${bytes(d.edgeEndpointBytes)} · edge object IDs ${bytes(d.edgeObjectBytes)}` },
  { key: 'bvh', label: 'BVH', color: '#d9e3e7', size: (d: DatasetMemory) => d.bvhBytes,
    detail: (d: DatasetMemory) => `OptiX output ${bytes(d.bvhBytes)} · build scratch ${bytes(d.bvhBuildScratchBytes)}, freed after the build` },
] as const

export function bytes(value: number) {
  if (value >= 2 ** 30) return (value / 2 ** 30).toFixed(2) + ' GiB'
  if (value >= 2 ** 20) return (value / 2 ** 20).toLocaleString(undefined, { maximumFractionDigits: 1, minimumFractionDigits: 1 }) + ' MiB'
  if (value >= 1024) return (value / 1024).toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' KiB'
  return value.toLocaleString() + ' B'
}
const exact = (value: number) => value.toLocaleString() + ' bytes'
const spread = (value: Spread) => value.min === value.max ? bytes(value.median) : `${bytes(value.median)} (${bytes(value.min)}–${bytes(value.max)})`

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init)
  const body = await response.json().catch(() => ({}))
  if (response.status === 404 && body.detail === 'Not Found')
    throw new Error('The running backend predates memory measurements. Restart it to measure again.')
  if (!response.ok) throw new Error(typeof body.detail === 'string' ? body.detail : 'Memory request failed (HTTP ' + response.status + ').')
  return body as T
}

/**
 * The memory breakdown to show: the recorded one at first, replaced by the bundle's own stored measurement
 * when the backend has a newer one. Also drives the background job that measures again; polls only while it runs.
 */
export function useMemory(bundleId: string | undefined) {
  const [stored, setStored] = useState<Measurement | null>()
  const [job, setJob] = useState<MemoryJob>()
  const [error, setError] = useState('')
  const load = useCallback(async () => {
    if (!bundleId) return
    try {
      const body = await request<{ measurement: Measurement | null; job: MemoryJob }>('/api/ifc/' + bundleId + '/memory')
      setStored(body.measurement)
      setJob(body.job)
    } catch (cause) {
      setError((cause as Error).message)
    }
  }, [bundleId])
  useEffect(() => { void load() }, [load])
  useEffect(() => {
    if (!job?.running) return
    const timer = window.setInterval(() => void load(), 1000)
    return () => window.clearInterval(timer)
  }, [job?.running, load])
  const measure = useCallback(async () => {
    if (!bundleId) return
    setError('')
    try {
      setJob(await request<MemoryJob>('/api/ifc/' + bundleId + '/memory/measure', { method: 'POST' }))
    } catch (cause) {
      setError((cause as Error).message)
    }
  }, [bundleId])
  const source: MemorySource = stored && stored.measuredAt !== recorded.measuredAt ? 'measured' : 'recorded'
  return { measurement: stored ?? recorded, source, job, error: error || job?.error || '', measure }
}

function Progress({ job }: { job: MemoryJob }) {
  return <div className="ifc-progress" role="status">
    <span>{job.total ? `Measuring · ${job.label} (${job.step} / ${job.total})` : 'Starting the measurement…'}</span>
    <div><i style={{ width: 100 * job.step / Math.max(job.total, 1) + '%' }} /></div>
  </div>
}

/**
 * One line under the clash matrix: resident GPU memory as a bar with one segment per discipline.
 * Hovering a matrix cell (`highlight`) dims the datasets that join does not use.
 */
export function MemoryStrip({ measurement, job, highlight, onOpen, open }: {
  measurement: Measurement; job?: MemoryJob; highlight?: [Discipline, Discipline]; onOpen: () => void; open: boolean
}) {
  const shared = measurement.shared
  const used = highlight && shared ? shared.datasets.filter(d => highlight.includes(d.discipline)) : undefined
  let text: ReactNode
  if (job?.running) text = <span className="ifc-pulse">Measuring GPU memory · {job.step} / {job.total || '…'}</span>
  else if (used && highlight) text = <span><strong>{bytes(used.reduce((sum, d) => sum + d.allocatedBytes, 0))}</strong> of it for {labels[highlight[0]].toLowerCase()} × {labels[highlight[1]].toLowerCase()}</span>
  else text = <span><strong>{bytes(shared.residentBytes)}</strong> resident · {shared.datasetLoads} datasets shared by {shared.cells.length} joins</span>
  return <button className="ifc-memory-strip" onClick={onOpen} aria-pressed={open} title="GPU memory of the clash matrix">
    <span className="ifc-memory-line"><span className="ifc-memory-label">GPU</span>{text}<span className="ifc-memory-more" aria-hidden="true">›</span></span>
    <span className="ifc-memory-bar" aria-hidden="true">
      {inMatrixOrder(shared.datasets).map(d => <span key={d.discipline} title={labels[d.discipline] + ' · ' + bytes(d.allocatedBytes)}
        style={{ flex: d.allocatedBytes, background: layerColors[d.discipline], opacity: highlight && !highlight.includes(d.discipline) ? .22 : 1 }} />)}
    </span>
  </button>
}

/**
 * Under the clash matrix: the resident GPU size of each discipline's dataset (mesh, edges, BVH).
 * Hovering a matrix cell (`highlight`) dims the datasets that join does not use.
 */
export function DatasetSizes({ measurement, highlight }: { measurement: Measurement; highlight?: [Discipline, Discipline] }) {
  const datasets = inMatrixOrder(measurement.shared.datasets)
  const largest = Math.max(...datasets.map(d => d.allocatedBytes))
  return <ul className="ifc-dataset-sizes" aria-label="GPU memory per dataset">
    {datasets.map(d => <li key={d.discipline} data-dim={highlight && !highlight.includes(d.discipline) ? 'true' : undefined}
      title={labels[d.discipline] + ' dataset on the GPU · ' + exact(d.allocatedBytes)}>
      <span className="ifc-memory-name"><i style={{ background: layerColors[d.discipline] }} />{labels[d.discipline]}</span>
      <span className="ifc-dataset-track"><i style={{ width: 100 * d.allocatedBytes / largest + '%', background: layerColors[d.discipline] }} /></span>
      <span className="ifc-memory-value">{bytes(d.allocatedBytes)}</span>
    </li>)}
  </ul>
}

function ComponentBar({ dataset, scale }: { dataset: DatasetMemory; scale: number }) {
  return <div className="ifc-memory-stack" style={{ width: 100 * dataset.allocatedBytes / scale + '%' }}>
    {components.map(component => <span key={component.key} style={{ flex: component.size(dataset), background: component.color }}
      title={component.label + ' · ' + bytes(component.size(dataset)) + ' — ' + component.detail(dataset)} />)}
  </div>
}

/** Drawer content: exact allocation sizes first, then what the device measured, sharing and per-query buffers. */
export function MemoryPanel({ measurement, source, bundleId, job, error, busy, onMeasure }: {
  measurement: Measurement; source: MemorySource; bundleId: string; job?: MemoryJob; error: string; busy: boolean; onMeasure: () => void
}) {
  const running = Boolean(job?.running)
  const action = <div className="ifc-memory-action">
    {running && job && <Progress job={job} />}
    {error && <p className="ifc-error" role="alert">{error}</p>}
    <button className="ifc-ghost" disabled={running || busy} onClick={onMeasure}>Measure again</button>
    <p className="ifc-muted">Runs {measurement.runs} fresh workers with and without sharing; about 20 to 30 seconds. Live runs wait until it finishes.</p>
  </div>
  const { separate } = measurement
  const shared = { ...measurement.shared, datasets: inMatrixOrder(measurement.shared.datasets) }
  const scale = Math.max(...shared.datasets.map(d => d.allocatedBytes))
  const totals = components.map(component => ({ ...component, total: shared.datasets.reduce((sum, d) => sum + component.size(d), 0) }))
  const unshared = 'datasets' in separate ? separate : undefined
  const when = new Date(measurement.measuredAt)
  return <>
    <p className="ifc-drawer-lead">{source === 'recorded' ? 'Recorded measurement' : 'Latest measurement'}: {measurement.runs} fresh worker
      processes on the {measurement.device}, {when.toLocaleDateString()} {when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.
      {measurement.bundleId !== bundleId && ' It was taken on an earlier preparation of Sixty5; measure again for this one.'}
      {' '}Every run reproduced all recorded pairs. Buffer sizes are the exact bytes Pierce allocates and were identical in every run;
      device numbers are medians of what the GPU reported.</p>
    {action}
    <dl className="ifc-facts">
      <div><dt>Resident buffers</dt><dd title={exact(shared.residentBytes)}>{bytes(shared.residentBytes)}</dd></div>
      <div><dt>Used on the device</dt><dd title={spread(shared.deviceResidentBytes)}>{bytes(shared.deviceResidentBytes.median)}</dd></div>
      <div><dt>Peak while running</dt><dd title={spread(shared.devicePeakBytes) + ' · ' + shared.peakStage}>{bytes(shared.devicePeakBytes.median)}</dd></div>
      <div><dt>CUDA and OptiX runtime</dt><dd title={spread(shared.runtimeDeviceBytes) + ' · from nvidia-smi, 1 MiB steps'}>{bytes(shared.runtimeDeviceBytes.median)}</dd></div>
    </dl>
    <p className="ifc-muted">The device rounds allocations up, so it gives {bytes(shared.deviceResidentBytes.median - shared.residentBytes)} more than the buffers need.
      The peak happens during {shared.peakStage}. With the runtime, nvidia-smi saw at most {bytes(shared.sampledPeakAboveIdleBytes.median)} above
      idle, out of {bytes(measurement.deviceTotalBytes)} on the card.</p>

    <h3>Resident by discipline</h3>
    <div className="ifc-memory-legend">{totals.map(component => <span key={component.key}>
      <i style={{ background: component.color }} />{component.label} {bytes(component.total)}</span>)}</div>
    <ul className="ifc-memory-rows">
      {shared.datasets.map(d => <li key={d.discipline}>
        <span className="ifc-memory-name"><i style={{ background: layerColors[d.discipline] }} />{labels[d.discipline]}</span>
        <span className="ifc-memory-value" title={exact(d.allocatedBytes) + ' · device ' + spread(d.deviceBytes)}>{bytes(d.allocatedBytes)}</span>
        <ComponentBar dataset={d} scale={scale} />
      </li>)}
    </ul>
    <p className="ifc-muted">Hover a bar for its buffers. Edges are the rays Pierce shoots, so they take more space than the mesh itself.</p>

    <h3>Sharing</h3>
    {unshared ? <>
      <div className="ifc-memory-compare">
        <div><span>Shared · {shared.datasetLoads} loads</span><strong>{bytes(shared.residentBytes)}</strong>
          <span className="ifc-memory-track"><i style={{ width: 100 * shared.residentBytes / unshared.residentBytes + '%' }} /></span></div>
        <div><span>One copy per join · {unshared.datasetLoads} loads</span><strong>{bytes(unshared.residentBytes)}</strong>
          <span className="ifc-memory-track"><i style={{ width: '100%' }} data-kind="separate" /></span></div>
      </div>
      <p className="ifc-muted">Without sharing, the matrix needs {(unshared.residentBytes / shared.residentBytes).toFixed(1)}× the memory.
        Measured too: {bytes(unshared.deviceResidentBytes.median)} on the device instead of {bytes(shared.deviceResidentBytes.median)}.</p>
    </> : <p className="ifc-muted">The run without sharing failed: {'error' in separate && separate.error ? separate.error : 'no result'}.</p>}

    <h3>Per query, freed afterwards</h3>
    <div className="ifc-table"><table>
      <thead><tr><th>Join</th><th>Query buffers</th><th>Device</th></tr></thead>
      <tbody>{shared.cells.map(cell => <tr key={cell.a + cell.b}>
        <td>{labels[cell.a]} × {labels[cell.b].toLowerCase()}</td>
        <td title={`hash table ${exact(cell.hashTableBytes)} · counters ${exact(cell.statsBytes)} · result buffer ${exact(cell.resultBufferBytes)}`
          + (cell.hashAttempts > 1 ? ` · table grown ${cell.hashAttempts - 1}×` : '')
          + ` · estimator scratch ${exact(cell.estimationScratchBytes)}, freed before the hash table`}>
          {bytes(cell.hashTableBytes + cell.statsBytes + cell.resultBufferBytes)}</td>
        <td title={spread(cell.deviceTransientBytes)}>{cell.deviceTransientBytes.median ? '+' + bytes(cell.deviceTransientBytes.median) : '–'}</td>
      </tr>)}</tbody>
    </table></div>
    <p className="ifc-muted">Kilobytes next to hundreds of MiB resident. Most fit into memory the driver already holds, so the device shows no change.
      Host peak: {bytes(shared.hostPeakBytes.median)} for the worker process. <a href="/experiments/memory">Full memory experiment</a></p>
  </>
}
