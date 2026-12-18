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
  { key: 'mesh', label: 'Surfaces', color: '#dbe5ea', size: mesh,
    explain: 'the triangles that make up each element',
    detail: (d: DatasetMemory) => `vertices ${bytes(d.vertexBytes)} · triangle indices ${bytes(d.indexBytes)} · triangle object IDs ${bytes(d.triangleObjectBytes)}` },
  { key: 'edges', label: 'Edges', color: '#9fb1bb', size: edges,
    explain: 'the sides of those triangles; Pierce shoots each one as a ray at the other dataset',
    detail: (d: DatasetMemory) => `endpoints ${bytes(d.edgeEndpointBytes)} · edge object IDs ${bytes(d.edgeObjectBytes)}` },
  { key: 'bvh', label: 'Search tree (BVH)', color: '#5c6f7b', size: (d: DatasetMemory) => d.bvhBytes,
    explain: 'nested boxes around the triangles, so a ray only tests the few it can actually hit',
    detail: (d: DatasetMemory) => `OptiX output ${bytes(d.bvhBytes)} · build scratch ${bytes(d.bvhBuildScratchBytes)}, freed after the build` },
] as const

/** Sizes in English format, like the demo's other numbers. */
export function bytes(value: number) {
  if (value >= 2 ** 30) return (value / 2 ** 30).toFixed(2) + ' GiB'
  if (value >= 2 ** 20) return (value / 2 ** 20).toLocaleString('en-US', { maximumFractionDigits: 1, minimumFractionDigits: 1 }) + ' MiB'
  if (value >= 1024) return (value / 1024).toLocaleString('en-US', { maximumFractionDigits: 1 }) + ' KiB'
  return value.toLocaleString('en-US') + ' B'
}
const exact = (value: number) => value.toLocaleString('en-US') + ' bytes'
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
 * The memory section under the clash matrix: resident GPU size per dataset and what sharing saves.
 * The header opens the drawer. Hovering a matrix cell (`highlight`) dims the datasets that join skips;
 * hovering a dataset row reports it through `onHoverDataset` so the matrix can mark the joins using it.
 */
export function MemorySection({ measurement, job, highlight, onOpen, open = false, onHoverDataset }: {
  measurement: Measurement; job?: MemoryJob; highlight?: [Discipline, Discipline]
  /** Opens the full breakdown; without it (inside the breakdown's own dock) the header is a plain line. */
  onOpen?: () => void; open?: boolean
  onHoverDataset: (discipline?: Discipline) => void
}) {
  const shared = measurement.shared
  const datasets = inMatrixOrder(shared.datasets)
  const largest = Math.max(...datasets.map(d => d.allocatedBytes))
  const used = highlight ? datasets.filter(d => highlight.includes(d.discipline)) : undefined
  const separate = 'datasets' in measurement.separate ? measurement.separate : undefined
  let summary: ReactNode
  if (job?.running) summary = <span className="ifc-pulse">Measuring · {job.step} / {job.total || '…'}</span>
  else if (used && highlight) summary = <span><strong>{bytes(used.reduce((sum, d) => sum + d.allocatedBytes, 0))}</strong> for {labels[highlight[0]].toLowerCase()} × {labels[highlight[1]].toLowerCase()}</span>
  else summary = <span><strong>{bytes(shared.residentBytes)}</strong> building data</span>
  return <section className="ifc-memory-section" aria-label="GPU memory">
    {onOpen ? <button className="ifc-memory-header" onClick={onOpen} aria-pressed={open} title="Open the GPU memory details">
      <span className="ifc-memory-label"><GpuIcon />GPU memory</span>{summary}<span className="ifc-memory-more" aria-hidden="true">›</span>
    </button> : <p className="ifc-memory-header"><span className="ifc-memory-label"><GpuIcon />On the GPU now</span>{summary}</p>}
    <ul className="ifc-dataset-sizes">
      {datasets.map(d => <li key={d.discipline} data-dim={highlight && !highlight.includes(d.discipline) ? 'true' : undefined}
        title={labels[d.discipline] + ' dataset on the GPU · ' + exact(d.allocatedBytes)}
        onMouseEnter={() => onHoverDataset(d.discipline)} onMouseLeave={() => onHoverDataset(undefined)}
        tabIndex={0} aria-label={labels[d.discipline] + ' dataset: ' + bytes(d.allocatedBytes) + ' on the GPU. The matrix marks the joins that use it.'}
        onFocus={() => onHoverDataset(d.discipline)} onBlur={() => onHoverDataset(undefined)}>
        <span className="ifc-memory-name"><i style={{ background: layerColors[d.discipline] }} />{labels[d.discipline]}</span>
        <span className="ifc-dataset-track"><i style={{ width: 100 * d.allocatedBytes / largest + '%', background: layerColors[d.discipline] }} /></span>
        <span className="ifc-memory-value">{bytes(d.allocatedBytes)}</span>
      </li>)}
    </ul>
    <p className="ifc-memory-sharing">Loaded once, used by all {shared.cells.length} joins
      {separate && <> · one copy per join would need {bytes(separate.residentBytes)} ({(separate.residentBytes / shared.residentBytes).toFixed(1)}×)</>}</p>
  </section>
}

/** A small graphics card, so the section reads as GPU memory at a glance. */
export function GpuIcon() {
  return <svg className="ifc-gpu-icon" viewBox="0 0 24 24" width="15" height="15" aria-hidden="true" fill="none" stroke="currentColor"
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M2 7h18v10H2zM20 10h2M20 14h2M5 17v3M9 17v3M13 17v3" /><circle cx="11" cy="12" r="2.5" />
  </svg>
}

function ComponentBar({ dataset, scale }: { dataset: DatasetMemory; scale: number }) {
  return <div className="ifc-memory-stack" style={{ width: 100 * dataset.allocatedBytes / scale + '%' }}>
    {components.map(component => <span key={component.key} style={{ flex: component.size(dataset), background: component.color }}
      title={component.label + ' · ' + bytes(component.size(dataset)) + ' — ' + component.detail(dataset)} />)}
  </div>
}

/** Drawer content: when it was measured, the graphics card's memory, and the parts of each dataset. */
export function MemoryPanel({ measurement, source, bundleId, job, error, busy, onMeasure }: {
  measurement: Measurement; source: MemorySource; bundleId: string; job?: MemoryJob; error: string; busy: boolean; onMeasure: () => void
}) {
  const running = Boolean(job?.running)
  const shared = { ...measurement.shared, datasets: inMatrixOrder(measurement.shared.datasets) }
  const scale = Math.max(...shared.datasets.map(d => d.allocatedBytes))
  const totals = components.map(component => ({ ...component, total: shared.datasets.reduce((sum, d) => sum + component.size(d), 0) }))
  const when = new Date(measurement.measuredAt).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })
  const card = measurement.deviceTotalBytes
  const data = shared.residentBytes
  const engine = shared.runtimeDeviceBytes.median
  const queries = Math.max(0, shared.devicePeakBytes.median - shared.deviceResidentBytes.median)
  const free = Math.max(0, card - engine - data - queries)
  return <>
    <div className="ifc-memory-run">
      <p title={(source === 'recorded' ? 'Measurement shipped with the page' : 'Measured by this backend')
        + ` · median of ${measurement.runs} fresh worker processes; every run reproduced all recorded pairs`}>
        Last run: {when} · {measurement.device.replace(/^NVIDIA GeForce /, '')}</p>
      <button className="ifc-ghost" disabled={running || busy} onClick={onMeasure}
        title="Runs fresh worker processes and measures again; about 20 to 30 seconds. Live runs wait until it finishes.">Measure again</button>
    </div>
    {running && job && <Progress job={job} />}
    {error && <p className="ifc-error" role="alert">{error}</p>}
    {measurement.bundleId !== bundleId && <p className="ifc-muted">Measured on an earlier preparation of Sixty5; measure again for this one.</p>}

    <h3>Graphics card</h3>
    <div className="ifc-card-bar" aria-hidden="true">
      <span data-part="engine" style={{ flex: engine }} />
      <span data-part="data" style={{ flex: data }} />
      <span data-part="queries" style={{ flex: queries }} />
      <span data-part="free" style={{ flex: free }} />
    </div>
    <dl className="ifc-memory-explained">
      <div><dt><i data-part="data" />Building data</dt><dd title={exact(data) + ' in Pierce\'s buffers; the card reserves ' + bytes(shared.deviceResidentBytes.median) + ' because it rounds each allocation up'}>{bytes(data)}</dd>
        <p>The five datasets, loaded once and kept for all {shared.cells.length} joins.</p></div>
      <div><dt><i data-part="engine" />Ray-tracing engine</dt><dd title={spread(shared.runtimeDeviceBytes)}>{bytes(engine)}</dd>
        <p>CUDA and OptiX themselves; the same size for any building.</p></div>
      <div><dt><i data-part="queries" />Running a join</dt><dd title={'Peak ' + spread(shared.devicePeakBytes) + ' during ' + shared.peakStage}>{queries ? '+' + bytes(queries) : '+0'}</dd>
        <p>Extra space a join needs while it runs, freed right after.</p></div>
      <div><dt><i data-part="free" />Still free</dt><dd>{bytes(free)}</dd>
        <p>Of {bytes(card)} on this card.</p></div>
    </dl>

    <h3>Dataset breakdown</h3>
    <ul className="ifc-memory-legend-explained">{totals.map(component => <li key={component.key}>
      <i style={{ background: component.color }} /><span><strong>{component.label}</strong> {component.explain}</span>
      <span className="ifc-memory-value">{bytes(component.total)}</span></li>)}</ul>
    <ul className="ifc-memory-rows">
      {shared.datasets.map(d => <li key={d.discipline}>
        <span className="ifc-memory-name"><i style={{ background: layerColors[d.discipline] }} />{labels[d.discipline]}</span>
        <span className="ifc-memory-value" title={exact(d.allocatedBytes) + ' · device ' + spread(d.deviceBytes)}>{bytes(d.allocatedBytes)}</span>
        <ComponentBar dataset={d} scale={scale} />
      </li>)}
    </ul>
    <p className="ifc-muted">Hover a bar for the exact buffers. <a href="/experiments/memory">Full memory experiment</a></p>
  </>
}
