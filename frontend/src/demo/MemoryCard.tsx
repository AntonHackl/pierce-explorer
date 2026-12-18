// GPU memory of the demo building, as in the IFC pilot: a small card under the tab's panel and the details in the
// drawer. The numbers are the bundle's own measurement (python -m backend.ifc_memory_profile --bundle <id>: fresh
// workers, exact buffer sizes, device memory as measured), served by the pilot's /api/ifc/<id>/memory.
import { useEffect, useState } from 'react'
import { disciplines, labels, layerColors } from '../ifcModel'
import type { Measurement } from '../IfcMemory'
import { GpuIcon, bytes } from '../IfcMemory'
import { InfoTip, Placeholder, SourceDot } from './kit'
import type { Provenance } from './SourceTag'
import { dateOf } from './SourceTag'

type Dataset = Measurement['shared']['datasets'][number]
/** The measurement, 'missing' when this bundle has none, null while loading. */
export type MemoryState = Measurement | 'missing' | null

export function useMemory(bundleId: string): MemoryState {
  const [state, setState] = useState<MemoryState>(null)
  useEffect(() => {
    const abort = new AbortController()
    fetch(`/api/ifc/${bundleId}/memory`, { signal: abort.signal })
      .then(response => response.ok ? response.json() : null)
      .then((body: { measurement: Measurement | null } | null) =>
        setState(body?.measurement && body.measurement.bundleId === bundleId ? body.measurement : 'missing'))
      .catch(() => { if (!abort.signal.aborted) setState('missing') })
    return () => abort.abort()
  }, [bundleId])
  return state
}

const inOrder = (datasets: Dataset[]) => [...datasets].sort((a, b) => disciplines.indexOf(a.discipline) - disciplines.indexOf(b.discipline))
const source = (measurement: Measurement): Provenance => ({ kind: 'recorded', date: dateOf(measurement.measuredAt) })
const cardName = (measurement: Measurement) => measurement.device.replace(/^NVIDIA GeForce /, '')
/** "8 GB": the card's size as sold, for the sentence; the exact size is in the details. */
const cardSize = (measurement: Measurement) => Math.round(measurement.deviceTotalBytes / 2 ** 30) + ' GB'
const separateFailed = (measurement: Measurement) => !('datasets' in measurement.separate)

/** The card under the tab's panel: each dataset's size on the GPU, and that the joins share them. */
export function MemoryCard({ memory, open, onOpen }: { memory: MemoryState; open: boolean; onOpen: () => void }) {
  if (memory === null) return null
  if (memory === 'missing') return <section className="demo-panel demo-memory" aria-label="GPU memory">
    <p className="demo-memory-title"><GpuIcon />GPU memory</p>
    <p className="demo-muted"><Placeholder what="the GPU memory of this building" /></p>
  </section>
  const shared = memory.shared
  const datasets = inOrder(shared.datasets)
  const largest = Math.max(...datasets.map(d => d.allocatedBytes))
  const separate = 'datasets' in memory.separate ? memory.separate : null
  return <section className="demo-panel demo-memory" aria-label="GPU memory">
    <button type="button" className="demo-memory-head" aria-pressed={open} onClick={onOpen} title="Open the GPU memory details">
      <span className="demo-memory-title"><GpuIcon />GPU memory</span>
      <span><strong>{bytes(shared.residentBytes)}</strong> building data</span>
      <span aria-hidden="true">›</span>
    </button>
    <ul className="demo-memory-rows">
      {datasets.map(d => <li key={d.discipline} title={`${labels[d.discipline]} on the GPU: ${d.allocatedBytes.toLocaleString('en-US')} bytes`}>
        <span><i style={{ background: layerColors[d.discipline] }} />{labels[d.discipline]}</span>
        <span className="demo-memory-track"><i style={{ width: 100 * d.allocatedBytes / largest + '%', background: layerColors[d.discipline] }} /></span>
        <span className="demo-memory-value">{bytes(d.allocatedBytes)}</span>
      </li>)}
    </ul>
    <p className="demo-memory-line">
      <span>Loaded once, used by all {shared.cells.length} joins of the building
        {separate ? <> · one copy per join: {bytes(separate.residentBytes)}</>
          : separateFailed(memory) ? <> · one copy per join did not fit on this {cardSize(memory)} card</> : null}</span>
      <SourceDot source={source(memory)} />
      <InfoTip label="GPU memory" side="left">
        <p>Each discipline is uploaded to the GPU once: its triangles, their edges (Pierce’s rays) and the search tree
          (BVH). All {shared.cells.length} joins of the building use these same copies. The Fire check’s face and
          opening datasets are not part of this measurement.</p>
        {separateFailed(memory) && <p>Measured the other way too, with each join loading its own copy of both datasets: the
          {' '}{cardName(memory)} ran out of memory before all joins were loaded.</p>}
        <p>Measured {dateOf(memory.measuredAt)} in {memory.runs} fresh worker processes; every run reproduced all recorded
          pairs. The sizes are Pierce’s exact buffers, the same in every run.</p>
      </InfoTip>
    </p>
  </section>
}

const parts = [
  { key: 'mesh', label: 'Surfaces', color: '#dbe5ea', size: (d: Dataset) => d.vertexBytes + d.indexBytes + d.triangleObjectBytes,
    explain: 'the triangles that make up each element' },
  { key: 'edges', label: 'Edges', color: '#9fb1bb', size: (d: Dataset) => d.edgeEndpointBytes + d.edgeObjectBytes,
    explain: 'the sides of those triangles: Pierce traces each one as a ray' },
  { key: 'bvh', label: 'Search tree (BVH)', color: '#5c6f7b', size: (d: Dataset) => d.bvhBytes,
    explain: 'nested boxes around the triangles, so a ray tests only the few it can hit' },
] as const

/** The drawer: the graphics card as measured, and the parts of each dataset. */
export function MemoryDetails({ memory }: { memory: MemoryState }) {
  if (memory === null) return <p className="demo-muted">…</p>
  if (memory === 'missing') return <p><Placeholder what="the GPU memory of this building" /></p>
  const shared = memory.shared
  const datasets = inOrder(shared.datasets)
  const scale = Math.max(...datasets.map(d => d.allocatedBytes))
  const card = memory.deviceTotalBytes
  const engine = shared.runtimeDeviceBytes.median
  const data = shared.deviceResidentBytes.median
  const join = Math.max(0, shared.devicePeakBytes.median - data)
  const rest = Math.max(0, card - engine - data - join)
  const pieces = [
    { key: 'engine', label: 'Ray-tracing engine', value: engine, text: 'CUDA and OptiX themselves, after start-up.' },
    { key: 'data', label: 'Building data', value: data,
      text: `The five datasets, loaded once for all ${shared.cells.length} joins: ${bytes(shared.residentBytes)} of Pierce’s buffers, ${bytes(data)} taken on the device.` },
    { key: 'join', label: 'Running a join', value: join, text: `Extra space while a join runs, freed right after (largest: ${shared.peakStage.replace('the ', '')}).` },
    { key: 'rest', label: 'Rest of the card', value: rest, text: 'Free, or used by other programs.' },
  ]
  const totals = parts.map(part => ({ ...part, total: datasets.reduce((sum, d) => sum + part.size(d), 0) }))
  // Loads that take clearly more on the device than their buffers (more than rounding): shown, not explained away.
  const larger = datasets.filter(d => d.deviceBytes.median - d.allocatedBytes > 64 * 2 ** 20)
  const exact = (value: number) => value.toLocaleString('en-US') + ' bytes'
  const spread = (value: { median: number; min: number; max: number }) => value.min === value.max ? exact(value.median)
    : `${exact(value.median)} (${bytes(value.min)}–${bytes(value.max)})`
  return <div className="demo-memory-details">
    <p className="demo-memory-total"><strong>{bytes(shared.residentBytes)}</strong>
      <span>The {bytes(shared.residentBytes)} covers the five building datasets. Fire-rated faces and openings are excluded.</span></p>
    <p className="demo-muted">{cardName(memory)}, {bytes(card)} · measured {dateOf(memory.measuredAt)}, median of {memory.runs} fresh
      worker processes; every run reproduced all recorded pairs. <SourceDot source={source(memory)} /></p>
    <h3>Graphics card</h3>
    <div className="demo-memory-card" aria-hidden="true">
      {pieces.map(piece => <span key={piece.key} data-part={piece.key} style={{ flex: piece.value }} />)}
    </div>
    <dl className="demo-memory-pieces">
      {pieces.map(piece => <div key={piece.key}>
        <dt><i data-part={piece.key} />{piece.label}</dt><dd>{piece.key === 'join' ? '+' + bytes(piece.value) : bytes(piece.value)}</dd>
        <p>{piece.text}</p>
      </div>)}
    </dl>
    {larger.map(d => <p key={d.discipline} className="demo-muted">Loading {labels[d.discipline].toLowerCase()} takes
      {' '}{bytes(d.deviceBytes.median)} on the device for {bytes(d.allocatedBytes)} of buffers, in every run; not yet explained.</p>)}
    {separateFailed(memory) && <p>With one copy of both datasets per join instead, the card ran out of memory before all
      {' '}{shared.cells.length} joins were loaded.</p>}
    <h3>Dataset breakdown</h3>
    <ul className="demo-memory-legend">{totals.map(part => <li key={part.key}>
      <i style={{ background: part.color }} /><span><strong>{part.label}</strong> {part.explain}</span><span>{bytes(part.total)}</span>
    </li>)}</ul>
    <ul className="demo-memory-stacks">
      {datasets.map(d => <li key={d.discipline}>
        <span><i style={{ background: layerColors[d.discipline] }} />{labels[d.discipline]}</span>
        <span className="demo-memory-value">{bytes(d.allocatedBytes)}</span>
        <div className="demo-memory-stack" style={{ width: 100 * d.allocatedBytes / scale + '%' }}>
          {parts.map(part => <span key={part.key} style={{ flex: part.size(d), background: part.color }}
            title={`${part.label}: ${bytes(part.size(d))}`} />)}
        </div>
      </li>)}
    </ul>
    <details className="demo-memory-exact">
      <summary>Exact sizes per dataset</summary>
      <table>
        <caption className="pe-sr">Each dataset’s buffers and what the device took for them, measured {dateOf(memory.measuredAt)}</caption>
        <thead><tr><th scope="col">Dataset</th><th scope="col">Pierce’s buffers</th><th scope="col">On the device (median, range)</th></tr></thead>
        <tbody>{datasets.map(d => <tr key={d.discipline}>
          <th scope="row">{labels[d.discipline]}</th><td>{exact(d.allocatedBytes)}</td><td>{spread(d.deviceBytes)}</td>
        </tr>)}</tbody>
      </table>
      <p className="demo-muted">Measured {dateOf(memory.measuredAt)} in {memory.runs} fresh worker processes. The IFC pilot’s
        building is measured separately.</p>
    </details>
  </div>
}

/** The GPU memory row's value: the building data's size, or why there is none. */
export function memoryValue(memory: MemoryState) {
  return memory === null ? '…' : memory === 'missing' ? 'Not recorded' : bytes(memory.shared.residentBytes)
}
