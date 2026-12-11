// Temporary types for the demo API, written against what the backend returns today (backend/demo_api.py) and the
// plan's contract. The coordinator's C0 PR adds frontend/src/demo/api.ts with the authoritative types; once it is
// on main, this file re-exports from there and then goes away.
import type { Bundle, Chunk, Discipline, Floor, Point } from '../ifcModel'

export type DemoManifest = Bundle & { includesOpenSurfaces?: boolean }
export type Service = 'ventilation' | 'plumbing' | 'electrical'
export const serviceDisciplines: Service[] = ['ventilation', 'plumbing', 'electrical']
export type Rating = 20 | 30 | 60 | 120
export const ratings: Rating[] = [20, 30, 60, 120]
export type RuleId = 'through-rated-no-opening' | 'openings-use'
export type SkinGroup = 'wall' | 'slab' | 'board/cladding'
export type Source = 'live' | 'replay'

export type ElementRef = { discipline: Discipline; id: number }
export type ElementInfo = ElementRef & { name: string; class: string; storey?: number }

export type Building = {
  bundleId: string
  attribution: string
  floors: Floor[]
  fire: { ratedElements: number; fireDampers: number; skins: number; openings: number }
}

export type FireSkin = {
  id: number; globalId: string; class: string; name: string; host: ElementRef; side: '+n' | '-n'
  rating: number; group: string; bounds: [Point, Point]
}
export type FireOpening = {
  id: number; globalId: string; class: string; name: string; host: ElementRef | null; hostClass: string
  hostRating: number | null; storey?: number; bounds: [Point, Point]; convex?: boolean
}
export type FireManifest = {
  bundle: string
  preparedAt: string
  /** discipline → element id (as a string key) → recorded rating in minutes */
  ratings: Partial<Record<Discipline, Record<string, number>>>
  fireDampers: number[]
  datasets: { skins: { elements: FireSkin[] }; openings: { elements: FireOpening[] } }
  chunks: (Omit<Chunk, 'discipline'> & { discipline: 'skins' | 'openings' })[]
  cells: { a: string; b: string; pairCount: number; file: string }[]
  verified: boolean
}

export type RuleRequest = {
  rule: RuleId
  minRating: Rating
  services: Service[]
  groups?: SkinGroup[] | null
  source: Source
}

export type CellRun = {
  a: string; b: string
  queryMs?: number; runsMs?: number[]; resultCount?: number; hashAttempts?: number | null
  datasetReads?: number; residentGpuBytes?: number
}

export type RuleStep = {
  label: string
  kind: 'pierce' | 'backend' | 'outside-pierce'
  pairs: number
  /** Native Pierce time over the step's joins; null in replay. */
  ms?: number | null
  masks?: Record<string, number>
  cells?: CellRun[]
  masksAppliedBy?: string
  dropped?: number
  used?: number
}

export type R1Row = { service: ElementInfo; host: ElementInfo; rating: number; group: string }
export type R3Row = {
  opening: number; host: ElementRef | null; hostRating: number; hostClass: string; services: ElementRef[]; used: boolean
}
export type VerifierKey = [string, number, string, number]
export type Verifier = { source: 'fire-check.json'; matched: number; onlyPierce: VerifierKey[]; onlyVerifier: VerifierKey[] }

export type RuleResponse<Row = R1Row | R3Row> = {
  rows: Row[]
  steps: RuleStep[]
  query: { sql: string; plan?: string[] }
  verifier?: Verifier | null
  bundleId: string
  source: Source
  livePairsEqualRecorded: boolean
  backendMs: number
  warmup?: unknown
}

export type ApiError = { detail: string; code?: 'busy' | 'memory_budget_exceeded' | 'not_available' }
