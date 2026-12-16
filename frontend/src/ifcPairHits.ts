// Pierce's own account of how its hits become pairs. The totals and the per-pair rows are exact counts recorded by
// python -m backend.ifc_pair_hits (one untimed pair-hits query per result pair; per join the hits add up to the
// join's raw hit count). The rays of one pair are drawn from a live pair-hits query on the GPU.
import { useEffect, useState } from 'react'
import type { Cell, CellId, Crossing, Discipline, Point } from './ifcModel'
import { cellId } from './ifcModel'

type DirectionTotals = { rays: number; raysHit: number; multiHitRays: number; raysOnSeveralPairs: number; hits: number }
/** One cell's exact totals. Duplicates (hits − pairs) split into a ray crossing the same element again
 * (repeatHitsOneRay) and further rays on a pair that is already found (furtherRays). */
export type PairHitsCell = {
  a: Discipline; b: Discipline; rawHitCount: number
  pairs: number; hits: number; duplicates: number; repeatHitsOneRay: number; furtherRays: number
  raysTraced: number; raysHit: number; multiHitRays: number; raysOnSeveralPairs: number
  /** a's edges against b's triangles, then b's against a's. */
  directions: [DirectionTotals, DirectionTotals]
  /** How many rays hit exactly k times, over the whole join: [k, rays]. */
  hitsPerRay: [number, number][]
}
export type PairHits = { bundleId: string; measuredAt: string; gpu: string; method: string; cells: PairHitsCell[] }
/** [a, b, hits from a's edges, rays of a that hit, hits from b's edges, rays of b that hit, rays with 2+ hits on
 * the pair, most hits of one ray]. */
export type PairRow = [number, number, number, number, number, number, number, number]
/** A traced edge: [edge, x0, y0, z0, x1, y1, z1, its hits on the other element]. */
export type RayRow = [number, number, number, number, number, number, number, number]
export type PairRays = {
  a: Discipline; b: Discipline; pair: [number, number]; found: boolean
  traced: { a: number; b: number }; rays: { a: RayRow[]; b: RayRow[] }
  hits: { from: 'a' | 'b'; edge: number; point: Point | null }[]
  hitCount: number; truncated: boolean; limit: number
}

export const rowHits = (row: PairRow) => row[2] + row[4]
export const rowRays = (row: PairRow) => row[3] + row[5]

async function getJson<T>(url: string, signal: AbortSignal, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, signal })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) throw Object.assign(new Error(typeof body.detail === 'string' ? body.detail : 'HTTP ' + response.status), { status: response.status })
  return body as T
}

/** The recorded totals: undefined while loading, null before the first recording. */
export function usePairHits(bundleId: string | undefined) {
  const [pairHits, setPairHits] = useState<PairHits | null>()
  useEffect(() => {
    if (!bundleId) return
    const abort = new AbortController()
    getJson<PairHits | null>('/api/ifc/' + bundleId + '/pair-hits', abort.signal)
      .then(result => { if (!abort.signal.aborted) setPairHits(result && result.bundleId === bundleId ? result : null) })
      .catch(() => { if (!abort.signal.aborted) setPairHits(null) })
    return () => abort.abort()
  }, [bundleId])
  return pairHits
}

/** One cell's rows by crossing key, fetched once per cell while `enabled`. */
export function usePairRows(bundleId: string | undefined, cell: Cell | undefined, enabled: boolean) {
  const [rows, setRows] = useState<Partial<Record<CellId, Map<string, PairRow> | null>>>({})
  const id = cell ? cellId(cell.a, cell.b) : undefined
  const missing = Boolean(bundleId && cell && enabled && rows[id!] === undefined)
  useEffect(() => {
    if (!missing || !bundleId || !cell) return
    const abort = new AbortController()
    const key = cellId(cell.a, cell.b)
    getJson<{ rows: PairRow[] }>('/api/ifc/' + bundleId + '/pair-hits/' + cell.a + '/' + cell.b, abort.signal)
      .then(result => {
        if (!abort.signal.aborted) setRows(previous => ({ ...previous, [key]: new Map(result.rows.map(row => [key + ':' + row[0] + ':' + row[1], row])) }))
      })
      .catch(() => { if (!abort.signal.aborted) setRows(previous => ({ ...previous, [key]: null })) })
    return () => abort.abort()
  }, [missing, bundleId, cell])
  return id ? rows[id] : undefined
}

export type RaysState = { key: string; attempt: string; rays?: PairRays; error?: string; busy?: boolean }

/** How long to wait before asking again while the GPU is busy (a refused request does no GPU work). */
const BUSY_RETRY_MS = 500

/** Pierce's rays for the inspected crossing, from one live pair-hits query while `enabled`. A failure is asked
 * again when `attempt` changes, a busy GPU every half second. `tracing` is true while the GPU works on a request:
 * the page's other GPU actions wait for it, since the backend runs one at a time and refuses the rest. */
export function usePairRays(bundleId: string | undefined, crossing: Crossing | undefined, enabled: boolean, attempt: string) {
  const [state, setState] = useState<RaysState>()
  const [tracing, setTracing] = useState(false)
  const key = crossing ? crossing.key : ''
  const mine = state?.key === key
  const have = mine && Boolean(state.rays || (state.error && !state.busy && state.attempt === attempt))
  const wait = mine && state.busy ? BUSY_RETRY_MS : 0
  useEffect(() => {
    if (!enabled || !bundleId || !crossing || have || tracing) return
    const [a, b] = crossing.disciplines
    const url = `/api/ifc/${bundleId}/rays/${a}/${b}/${crossing.a.id}/${crossing.b.id}`
    const timer = window.setTimeout(() => {
      setTracing(true)
      // Never aborted: the GPU finishes a query either way, and the run buttons must wait until it has. A late
      // answer for another crossing is kept under its own key and not shown.
      getJson<PairRays>(url, new AbortController().signal, { method: 'POST' })
        .then(rays => setState({ key, attempt, rays }))
        .catch((failure: Error & { status?: number }) =>
          setState({ key, attempt, error: failure.message, busy: failure.status === 409 }))
        .finally(() => setTracing(false))
    }, wait)
    return () => window.clearTimeout(timer)
    // The crossing is captured by its key.
  }, [key, enabled, bundleId, have, tracing, wait, attempt])
  return { state: mine ? state : undefined, tracing }
}
