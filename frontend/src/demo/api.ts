// Contract of the demo API (/api/demo, backend/demo_api.py). The backend chat (workstream C) owns this file; if the
// frontend needs a field, add it here in your PR and name it in the description so the backend implements it.
//
// Every question can be answered from recordings ("replay": verified pair files and recorded direction runs, no
// GPU) or by the resident worker ("live"). Each response says which one answered in `source`; a backend started
// with PIERCE_DEMO_SOURCE=replay (scripts/t3-dev.ps1 replay-backend) answers everything from replay.
//
// Fields marked "null until …" exist in the contract but need a part of the native worker that is not built yet.
import type { Bundle, Discipline, Floor, Point } from '../ifcModel'

export type { Discipline, Point }
export type Source = 'live' | 'replay'
export type Service = 'ventilation' | 'plumbing' | 'electrical'

// --- assets --------------------------------------------------------------------------------------------------

/** GET /api/demo/manifest: the demo bundle's manifest. Chunks load from /api/ifc/{bundleId}/mesh/{file}. */
export type DemoManifest = Bundle & {
  /** `storey` is the IFC storey's elevation. Floor indices live in the bundle's floors.json (plan B3), which the
   *  backend uses for floor filters. */
  elements: Record<Discipline, (Bundle['elements'][Discipline][number] & { closed?: boolean; consistentWinding?: boolean })[]>
}

export type ElementRef = { discipline: Discipline; id: number }

export type Skin = {
  id: number; globalId: string; class: 'Skin'; name: string
  host: ElementRef; side: '+n' | '-n'; rating: number; group: string
  thickness: number; normal: Point; storey: number | null; bounds: [Point, Point]
}
export type Opening = {
  id: number; globalId: string; class: 'IfcOpeningElement'; name: string
  host: ElementRef | null; hostClass: string | null; hostRating: number | null
  storey: number | null; bounds: [Point, Point]; convex: boolean
}
export type FireChunk = { file: string; discipline: 'skins' | 'openings'; vertices: number; triangles: number; ranges: { id: number; first: number; count: number }[] }

/** GET /api/demo/fire: ratings and fire dampers recorded in the IFC files, and the skins and openings datasets.
 *  Chunks load from /api/demo/fire/mesh/{file}. */
export type FireManifest = {
  version: number; bundle: string; preparedAt: string
  /** Recorded fire rating in minutes, keyed by element id as a string. */
  ratings: Partial<Record<'structure' | 'architecture', Record<string, number>>>
  fireDampers: number[]
  skinRule: { face: number; cos: number; plate: Record<string, number>; summary: Record<string, number> }
  datasets: { skins: { elements: Skin[] }; openings: { elements: Opening[] } }
  chunks: FireChunk[]
  cells: { a: 'skins' | 'openings'; b: Service; pairCount: number; file: string }[]
  verified: boolean
}

/** GET /api/demo/building: the summary for the building panel. */
export type BuildingSummary = {
  bundleId: string
  /** The credit line; show it as it is. */
  attribution: string
  floors: Floor[]
  fire: { ratedElements: number; fireDampers: number; skins: number; openings: number; skinRule: FireManifest['skinRule'] }
  /** 'replay' when the backend answers everything from recordings. */
  forcedSource: 'replay' | null
}

/** GET /api/demo/state, POST /api/demo/prepare: whether the demo's cells are resident on the GPU and the GPU is
 *  warm. `prepare` starts loading in the background (unloading the IFC pilot's bundle); poll `state` until ready.
 *  A replay-only backend answers 'replay'. */
export type DemoState = { state: 'cold' | 'warming' | 'ready' | 'error' | 'replay'; bundleId: string; error: string | null }

// --- metrics -------------------------------------------------------------------------------------------------

/** Untimed passes before the timed ones, so the GPU clock is up. `kind` follows from how long the GPU had been
 *  idle (`idleMs`, null before its first work): 'none' under 0.25 s, 'short' (the request's own joins until three
 *  passes agree) under 3 s, otherwise 'full' (the whole matrix, at least 0.5 s). */
export type Warmup = {
  kind: 'none' | 'short' | 'full'; passes: number; ms: number; settled: boolean | null; idleMs: number | null
}

export type SourceSelection = 'all' | 'list' | 'mask'

/** One live join, as the worker measured it, in the stored cell's A/B order. Replay answers carry only
 *  { source: 'replay', backendMs }. */
export type DemoMetrics = {
  source: Source
  /** Server time of the whole request, including the set operations. */
  backendMs?: number
  /** Native query time: median of the timed passes. Phases and the other fields come from that median pass.
   *  null on an untimed query (`timed: false`). */
  queryMs?: number | null
  runsMs?: number[] | null
  /** false: the untimed fast path (QueryRequest.timed false); absent on timed queries. */
  timed?: boolean
  /** `masks` (0 without masks): counting the selection, uploading the masks, building a source edge list.
   *  `containment` (0 for overlap): the point-in-solid test of containment and intersection, inside the query. */
  phasesMs?: { estimation: number; trace: number; compaction: number; download: number; masks?: number; containment?: number } | null
  /** The trace's two launches: A's edges against B, B's edges against A. */
  traceDirectionsMs?: [number, number] | null
  rawHits?: number
  /** Raw hits from A's edges and from B's edges. The timed query traces both with one set of counters, so these
   *  come from the two untimed single-direction runs (free queries only); null on rule steps. */
  rawHitsByDirection?: [number, number] | null
  /** Edges that traced a ray: from A (against B), from B (against A). A source mask skips the rest; 0 for a
   *  direction that could find nothing and was not traced. */
  activeEdges?: [number, number] | null
  /** Objects selected on each side (the whole dataset without a mask). */
  selectedObjects?: [number, number] | null
  /** How each direction picked its source edges: all, list (a compacted edge list) or mask (skipped in raygen). */
  sourceSelection?: [SourceSelection, SourceSelection] | null
  /** 'plain' without masks or move (the unrestricted program), 'extended' with them. */
  program?: 'plain' | 'extended' | null
  /** The move the worker applied to the stored cell's A side (float32 values), [0, 0, 0] without one. */
  offset?: Point | null
  resultCount?: number
  /** Pierce's grid estimate of the pair count (whole disciplines; ignores masks and moves). */
  gridEstimate?: number
  /** The count the hash table was sized for, and where it came from: the recorded unmoved count (exact for any
   *  mask), or, for a move, the larger count seen at the nearest offset already run (live, or in the What-if
   *  baselines' recording). A move can find more pairs than either; then hashAttempts > 1. */
  sizing?: { source: 'recorded' | 'nearest-offset'; pairs: number }
  slots?: number; hashAttempts?: number; hashTableBytes?: number; resultBufferBytes?: number
  /** Dataset reads, uploads and index builds this request caused (0 when resident). */
  reads?: number; uploads?: number; builds?: number
  residentGpuBytes?: number
  device?: { totalBytes: number; freeBytes: number; reservedBytes: number } | null
  warmup?: Warmup
  /** Who applied the masks: "worker (query-time masks)" live, "backend filter of the recorded pairs" in replay; null
   *  when nothing is masked. A target mask only filters hits (traversal still visits those triangles): never show
   *  a masked query as proportionally faster. */
  masksAppliedBy?: string | null
  directionRuns?: string
  /** Containment and intersection only (null for overlap): the worker's test, stored cell order. */
  containment?: ContainmentMetrics | null
  /** Bytes of containment data on the GPU (per object a closed flag, a box and three sample points), apart from
   *  the datasets; built once per dataset by its first containment or intersection query, outside the timer. */
  containmentGpuBytes?: number | null
}

/** One tested direction of the containment test: bInA = B's elements inside A's (A contains). */
export type ContainmentDirectionMetrics = {
  /** Selected elements of the inner side that have triangles. */
  containees: number
  /** Selected elements of the outer side that are closed and consistently wound: only these can contain. */
  containers: number
  /** Selected elements of the outer side that are open: skipped, so they contain nothing. Show this count. */
  containersSkipped: number
  inside: number
  /** Pairs whose three sample points disagreed: in no result, listed in ambiguousPairs. */
  ambiguous: number
  /** Containees rerun with 512 container slots instead of 64. */
  reruns: number
  /** Containees with more than 512 candidate containers: their pairs are missing. Show when nonzero. */
  overflow: number
  ms: number
}

export type ContainmentMetrics = {
  direction: 'bInA' | 'aInB' | 'both'
  /** Overlap pairs the query found; in the result for intersection only. */
  overlapPairCount: number
  /** Building the containment module and data before the timer started (0 once built). */
  setupMs: number
  bInA: ContainmentDirectionMetrics | null
  aInB: ContainmentDirectionMetrics | null
  ambiguous: number
  overflow: number
}

// --- free queries --------------------------------------------------------------------------------------------

/** `floors` are indices into the manifest's floors (an element's IFC storey, plan B3). */
/** `ids`: element indices of this discipline (e.g. the one element a What-if moves); with classes or floors the
 *  selection is their intersection. Non-empty, each below the discipline's element count (else 422). */
export type Side = { discipline: Discipline; classes?: string[]; floors?: number[]; ids?: number[] }
export type Predicate = 'overlap' | 'containment' | 'intersection'
/** Moves one side of the request by a vector in metres (bundle frame, z up), each component within ±5 m. Pierce
 *  moves the rays instead of the data: nothing is rebuilt. */
export type Move = { side: 'a' | 'b'; vector: Point }
/** POST /api/demo/query. a.discipline !== b.discipline; architecture × structure is not a cell.
 *  `predicate`: overlap (surfaces cross), containment (one element inside the other, surfaces not crossing) or
 *  intersection (both: the overlap pairs and the inside pairs of both directions). `containment` picks the
 *  direction, in request order: 'bInA' (default) = b's elements inside a's, 'aInB' the other way; only with the
 *  containment predicate. Only closed, consistently wound elements can contain; the others are skipped and counted.
 *  Containment and intersection replay from <bundle>/containment (python -m backend.demo_containment), otherwise
 *  422 not_recorded; live they need a Pierce build with runtime_containment.ptx (else 422 not_available).
 *  A query with `offset` runs live only (replay: 422 not_recorded); its pairs have no recording to compare with
 *  (livePairsEqualRecorded null).
 *  `timed: false` (live): one untimed pass for the pairs alone, no warm-up, timed passes or direction runs; the
 *  metrics then carry `timed: false` and no query time, and the direction counts are null. */
export type QueryRequest = { bundleId?: string; a: Side; b: Side; predicate?: Predicate; containment?: 'bInA' | 'aInB'; offset?: Move; source?: Source; timed?: boolean }

/** Bits of a pair's flags. fromA/fromB: whose edges found an overlap pair (from two extra, untimed single-direction
 *  overlap runs; not on containment queries). aInsideB/bInsideA: an inside pair of containment or intersection
 *  (both bits: coincident elements). */
export const Flag = { fromA: 1, fromB: 2, aInsideB: 4, bInsideA: 8 } as const

export type QueryResponse = {
  bundleId: string
  /** [idA, idB, flags] in the request's A/B order. */
  pairs: [number, number, number][]
  /** fromAOnly/fromBOnly/both: overlap pairs by the side whose edges found them (null without direction runs and
   *  for containment). insideAInB/insideBInA/ambiguous: null for overlap. */
  counts: { total: number; fromAOnly: number | null; fromBOnly: number | null; both: number | null
    insideAInB: number | null; insideBInA: number | null; ambiguous: number | null }
  /** Containment and intersection: [idA, idB, flag] pairs whose sample points disagreed (flag: the direction tested,
   *  4 or 8), request order, inside the masks. In no result. null for overlap. */
  ambiguousPairs: [number, number, number][] | null
  /** Elements selected of each side, in the request's order. `edges`: the side's edges that traced a ray (live;
   *  null in replay). */
  selection: { a: { elements: number; of: number; edges: number | null }; b: { elements: number; of: number; edges: number | null }
    /** Selected elements of each side that are open and so cannot contain (null for a side that was not tested as
     *  a container, and for overlap). */
    containersSkipped: { a: number | null; b: number | null } | null }
  query: { sql: string; plan: string[] }
  metrics: DemoMetrics
  /** The stored cell that answered; swapped when the request names its sides in the other order. */
  cell: { a: Discipline; b: Discipline; swapped: boolean }
  predicate: Predicate
  /** The containment predicate's direction in request order, else null. */
  containment: 'bInA' | 'aInB' | null
  /** The request's move, or null. */
  move: Move | null
  /** Live only: whether the live pairs equal the recorded, verified ones (null for a move: nothing recorded). */
  livePairsEqualRecorded: boolean | null
  /** Replay: when Pierce recorded the pairs and direction bits (the direction runs, which reproduced the verified
   *  pairs exactly), or for containment and intersection the containment recording; null live or without one. */
  recordedAt: string | null
  source: Source
}

// --- how a passage is found ----------------------------------------------------------------------------------

/** POST /api/demo/passage-hits: the rays that find one Fire check passage. The service against each face (skin) of
 *  its host, as the Fire check's first join sees them; one diagnostic run per face: never show a time as a join time.
 *  Replay serves a recording (422 not_recorded without one); live with `record` also writes that recording. */
export type PassageHitsRequest = { bundleId?: string; service: ElementRef; host: ElementRef; source?: Source; record?: boolean }
/** A traced edge: [edge index, x0, y0, z0, x1, y1, z1], scene frame. */
export type Ray = [number, number, number, number, number, number, number]
export type FaceHits = {
  /** The skin's id in the fire datasets, and which face of the host it is ('+n' or '-n'). */
  face: number; side: string | null
  /** Whether the join finds this face with the service. */
  found: boolean
  /** Every traced edge of the face and of the service. */
  rays: { face: Ray[]; service: Ray[] }
  /** Each hit: whose edge crossed the other's triangle, and where (start + t along the edge). */
  hits: { from: 'face' | 'service'; edge: number; point: Point | null }[]
  counts: { fromFace: number; fromService: number }
  hitCount: number; truncated: boolean; limit: number
}
export type PassageHitsResponse = {
  bundleId: string; service: ElementRef; host: ElementRef
  faces: FaceHits[]
  metrics: { source: 'live' | 'replay'; diagnostic: string; backendMs: number }
  source: 'live' | 'replay'
  /** Replay only: when the recorded live run was made. */
  recordedAt?: string
}
/** GET /api/demo/touch/{discipline}/{id}/{service}: TOUCH's recorded work against one element, from the IFC pilot's
 *  TOUCH runs on the element join of the two disciplines. A candidate is a service whose bounding box overlaps the
 *  element's: [service id, crossings accepted (0: the surfaces don't cross), triangle tests]. */
export type TouchCandidates = {
  bundleId: string; host: ElementRef; service: Service; treeSide: Discipline; measuredAt: string
  candidates: [number, number, number][]
  counts: { candidates: number; cross: number }
}

// --- what if -------------------------------------------------------------------------------------------------

/** POST /api/demo/sweep: pair counts while the `moved` side slides along `axis` from `from` to `to` metres in
 *  `steps` offsets (1–201, each within ±5 m). One worker sweep: nothing is rebuilt, one hash table serves every
 *  offset. Live runs it 3 times and reports the median run. Replay answers only the recorded What-if presets
 *  (E3: −1 to +1 m in 41 steps, no masks); anything else is 422 not_recorded. Overlap only: another
 *  `predicate` is 422 not_available (the worker's sweep runs no containment test). */
export type SweepRequest = { bundleId?: string; a: Side; b: Side; predicate?: Predicate; moved: 'a' | 'b'; axis: 'x' | 'y' | 'z'; from: number; to: number; steps: number; source?: Source }
export type SweepResponse = {
  bundleId: string
  cell: { a: Discipline; b: Discipline; swapped: boolean }
  moved: 'a' | 'b'; axis: 'x' | 'y' | 'z'
  /** The moved side's displacement per offset, in metres (the float32 values the worker applied). */
  offsets: number[]
  counts: number[]
  /** Per offset: from its start to its count (clearing the table, the traces, any regrow, counting). Not a
   *  query's queryMs: a single query also estimates, allocates its table and downloads its pairs. */
  queryMs: number[]; traceMs: number[]; attempts: number[]
  /** The whole sweep (estimate, masks, allocation, every offset), median of the runs; runsMs has each run. */
  nativeMs: number; runsMs: number[]
  estimationMs: number; estimateCached: boolean; masksMs: number
  sizing: { source: 'recorded' | 'nearest-offset'; pairs: number }; gridEstimate: number
  /** Stored cell order, as in DemoMetrics. */
  selectedObjects: [number, number]; activeEdges: [number, number]; sourceSelection: [SourceSelection, SourceSelection]
  masksAppliedBy: string | null
  /** Whether the count at offset 0 equals the recorded pairs inside the masks; null when 0 is not an offset. */
  zeroEqualsRecorded: boolean | null
  query: { sql: string; plan: string[] }
  /** Live only. */
  warmup?: Warmup
  /** Replay only: when the answer was recorded live, on which GPU and Pierce commit. */
  recordedAt?: string; device?: string | null; pierceCommit?: string | null
  backendMs: number; source: Source
}

// --- rule cards ----------------------------------------------------------------------------------------------

/** R1 and R3. R2 ('embedded-in-rated', services inside rated elements) has its own response type: EmbeddedResponse,
 *  fetched with demoApi.embedded. */
export type RuleId = 'through-rated-no-opening' | 'openings-use'
export type EmbeddedRuleId = 'embedded-in-rated'
/** Element groups of rated hosts (ifc_fire_check.group). Rated structure: wall, column, beam, slab; rated
 *  architecture: wall, board/cladding, door, window. */
export type HostGroup = 'wall' | 'slab' | 'board/cladding' | 'column' | 'beam' | 'door' | 'window'
/** POST /api/demo/rule. `floors` keeps hosts (R1, R2) or openings (R3) on those floors; `groups` filters the rated
 *  hosts of R1 and R2 (R3 ignores it). */
export type RuleRequest = {
  bundleId?: string; rule: RuleId; minRating?: 20 | 30 | 60 | 120; services?: Service[]
  groups?: HostGroup[]; floors?: number[]; source?: Source
}
/** R2's request: RuleRequest without `rule` (demoApi.embedded sends rule 'embedded-in-rated'). */
export type EmbeddedRequest = Omit<RuleRequest, 'rule'>
/** One join of a step: the outer dataset (skins or openings for R1/R3, the host discipline for R2) × a service. */
export type StepCell = { a: 'skins' | 'openings' | 'structure' | 'architecture'; b: Service; metrics: DemoMetrics | null }
export type RuleStep = {
  label: string; kind: 'pierce' | 'backend' | 'outside-pierce'; pairs: number
  /** Pierce steps, live: the sum of their joins' native times. Otherwise null. */
  ms: number | null
  /** Objects each mask selects, by dataset (skins, openings; for R2 the host discipline). */
  masks?: Record<string, number>
  /** Who applied the masks (see DemoMetrics.masksAppliedBy). */
  masksAppliedBy?: string
  /** R1: fire dampers masked out of the ventilation side before the join (elements, not pairs). */
  fireDampersExcluded?: number
  cells?: StepCell[]
  dropped?: number; used?: number
  /** R2: the step's host discipline (one containment join per service, B inside A). */
  host?: 'structure' | 'architecture'
  /** R2: selected hosts that are open (not closed and consistently wound): skipped, so they contain nothing. */
  hostsNotClosed?: number
  /** R2: pairs whose three sample points disagreed: neither inside nor outside, listed in `ambiguous`. */
  ambiguous?: number
}
export type ElementInfo = ElementRef & { name: string; class: string; storey: number | null }
/** R1 row: a service that crosses both outer skins of a rated host, with no modelled opening of that host. */
export type PassageRow = { service: ElementInfo; host: ElementInfo; rating: number; group: string
  /** The host's IFC storey (floors.json): the floor a `floors` filter selects it by. */
  floor?: number | null }
/** R2 row: a service that lies inside a closed rated host (all three sample points inside); the same shape as
 *  PassageRow. */
export type EmbeddedRow = PassageRow
/** R3 row: an opening in a rated host and the services that cross its surface. */
export type OpeningRow = { opening: number; host: ElementRef; hostRating: number; hostClass: string; services: ElementRef[]; used: boolean
  /** Its host's IFC storey (floors.json): the floor a `floors` filter selects it by. */
  floor?: number | null }
/** R1: agreement of the rows with the CPU check's passages without an opening. */
export type Verifier = {
  source: 'fire-check.json'; kind: 'passages'; matched: number
  /** [service discipline, service id, host discipline, host id] */
  onlyPierce: [Discipline, number, Discipline, number][]
  onlyVerifier: [Discipline, number, Discipline, number][]
}
/** R2: agreement of the rows with the independent winding-number check (containment-check.json, plan B4). */
export type EmbeddedVerifier = {
  source: 'containment-check.json'; kind: 'embedded'; matched: number
  /** [service discipline, service id, host discipline, host id] */
  onlyPierce: [Discipline, number, Discipline, number][]
  onlyVerifier: [Discipline, number, Discipline, number][]
  /** The selected hosts the check found open, with its reasons ("boundary edges", "non-manifold edges",
   *  "inconsistent winding"). Pierce skips the same hosts (step.hostsNotClosed): both use the same rule. */
  openHosts: { discipline: 'structure' | 'architecture'; id: number; class: string; name: string; reasons: string[] }[]
}
/** R3: agreement of each listed opening's used/unused status with the CPU check. */
export type OpeningVerifier = {
  source: 'fire-check.json'; kind: 'openings'
  /** Openings whose status agrees, of all listed. */
  matched: number; of: number
  /** Opening ids used according to Pierce only, and according to the CPU check only. */
  onlyPierce: number[]; onlyVerifier: number[]
  /** Why the two can differ; show it next to the differences. */
  note: string
}
type DefaultVerifier<Row> = Row extends OpeningRow ? OpeningVerifier : Row extends PassageRow ? Verifier
  : Verifier | OpeningVerifier
export type RuleResponse<Row = PassageRow | OpeningRow, V = DefaultVerifier<Row>> = {
  bundleId: string; rows: Row[]; steps: RuleStep[]; query: { sql: string; plan: string[] }
  /** Agreement with the independent CPU check: Verifier for R1, OpeningVerifier for R3; null without fire-check.json. */
  verifier: V | null
  /** Live: the joins equal the recorded joins inside the same masks. */
  source: Source; livePairsEqualRecorded: boolean; backendMs: number
  warmup: Warmup | null
  /** Replay: when Pierce ran and verified the fire joins (the fire datasets' preparation); null live. */
  recordedAt: string | null
  /** Replay of a saved live answer (backend/demo_recordings.py): its times, backendMs included, are from that run. */
  recordedLive?: boolean
}
/** R2 (POST /api/demo/rule with rule 'embedded-in-rated'): services inside rated elements, from one containment join
 *  (B inside A) per host discipline and service. Steps: one per host discipline (structure, architecture). */
export type EmbeddedResponse = Omit<RuleResponse<EmbeddedRow, EmbeddedVerifier>, 'livePairsEqualRecorded'> & {
  /** Agreement with the winding-number check; null without containment-check.json. */
  verifier: EmbeddedVerifier | null
  /** Live: the joins equal the containment recording inside the same masks; null live without a recording. */
  livePairsEqualRecorded: boolean | null
  /** Selected hosts skipped as open, in total and per discipline. Show it next to the count. */
  skipped: { hostsNotClosed: number; byDiscipline: Record<'structure' | 'architecture', number> }
  /** Pairs neither inside nor outside (sample points disagree), in the rows' shape; empty on the demo bundle. */
  ambiguous: EmbeddedRow[]
  /** Replay: when the containment recording was made; null live. */
  recordedAt: string | null
}

// --- what-if baselines --------------------------------------------------------------------------------------

/** One system's pairs against Pierce's at one offset: element pairs [idA, idB] in the preset's order. `touch` and
 *  `crossing` sort the agreed pairs by whether the surfaces only touch or cross. */
export type BaselineDifferences = { missing: [number, number][]; extra: [number, number][]; touch: [number, number][]; crossing: [number, number][] }

/** One recorded offset of a preset: every system ran on the same move in one session (plan E3). */
export type WhatIfOffset = {
  /** The moved discipline's translation along the axis, metres (offsetMeaning). */
  offset: number
  /** Pierce's pair count with the offset. */
  pairs: number
  /** Agreed pairs whose surfaces only touch. */
  touchOnly: number
  /** Pierce's offset query = Pierce on the translated copy = TOUCH = Face. */
  samePairs: boolean
  differences?: { pierce: BaselineDifferences; touch: BaselineDifferences; face: BaselineDifferences }
  /** Pierce's offset query on the resident data (nothing rebuilt): median of 5. offsetSent: the worker's offset
   *  (it moves side A, so a move of B is sent negated); offsetApplied: the float32 values it applied. */
  pierce: { medianMs: number; runsMs: number[]; offsetSent: Point; offsetApplied: Point; program: 'plain' | 'extended'
    firstHashAttempts: number }
  /** TOUCH on the translated copy: its tree, the per-element triangle trees, the join (median of 5 by join time). */
  touch: { treeBuildMs: number; objectTreesMs: number; joinMs: number; treeSide: Discipline
    runs: { queryMs: number; filterMs: number; refineMs: number; treeBuildMs: number; objectTreesMs: number }[] }
  /** Face on the translated copy: building its triangle tree, and the query (median of 5). */
  face: { buildMs: number; queryMs: number; buildRunsMs: number[]; queryRunsMs: number[] }
}

/** GET /api/demo/what-if/baselines: <bundle>/whatif-baselines.json as recorded (404 not_recorded before). Show each
 *  cost with measuredAt, at these offsets only, and never as a ratio against a live number. */
export type WhatIfBaselines = {
  bundleId: string
  measuredAt: string
  hardware: { gpu: string; cpu: string; threads: number }
  units: string
  offsetMeaning: string
  /** How each system was timed, in words, per system (and `pairs`). */
  method: Record<string, string>
  presets: { a: Discipline; b: Discipline; moved: 'a' | 'b'; axis: 'x' | 'y' | 'z'; offsets: WhatIfOffset[] }[]
}

// --- planned (not served yet) --------------------------------------------------------------------------------

/** frontend/src/demo/paper-scale.json (plan F4), written by backend/paper_scale.py. */
export type PaperScaleSystem = {
  medianMs?: number; runsMs?: number[]; pairs?: number; status: string
  /** Pairs each measured run reported (TDBase: as it reports them; it may differ from the agreed set). */
  pairsRuns?: number[]
  /** Face and TOUCH: the OpenMP thread count shown (the faster), and both counts' results. */
  threads?: number; byThreads?: Record<string, { status: string; medianMs?: number; runsMs?: number[] }>
}
export type PaperScale = {
  measuredAt: string
  hardware: { gpu: string; cpu: string; threads: number }
  /** One sentence per system and per derived figure (tdbase, face, touch, pierce, loop, load, memory, verified). */
  method: Record<string, string>
  source: { dataset: string; revision: string; blocks: string
    files: Record<string, Record<'vessels' | 'nuclei', { objects: number; bytes: number }>> }
  points: { id: '1x1x1' | '3x3x3' | '5x5x5'; vessels: number; nuclei: number; triangles: number; pairs: number
    systems: Record<'tdbase' | 'face' | 'touch', PaperScaleSystem> & {
      pierce: PaperScaleSystem & { explicitGpuBytes: number; workerLoadMs: number
        firstQuery: { estimatedPairCount: number; hashAttempts: number; ms: number } } }
    pierceLoop: { windowMs: number; completedMs: number[]; queryMedianMs: number; warmupS: number }
    /** Read + upload of both .pre files, and building both BVHs (one untimed pierce_overlap run). */
    pierceLoadMs: number; pierceBvhMs: number; pierceCli: { readMs: number; uploadMs: number; bvhMs: number }
    peakGpuBytes: number; memory: { peakGpuBytes: number; deviceUsedBeforeBytes: number; samples: number }
    /** The pair sets that equal Pierce's (pierceCli, face, touch), and Face's and TOUCH's pair counts. */
    samePairs: string[]; pairSets: Record<'face' | 'touch', number>
    live: boolean }[]
}

// --- paper scale, live --------------------------------------------------------------------------------------

/** POST /api/demo/paper-scale/pierce: Pierce live on a paper-scale block (5x5x5 is recorded only). */
export type PaperScaleLiveRequest = { block?: '1x1x1' | '3x3x3'; /** 100–10000, default 3000. */ windowMs?: number }
/** One live loop: the block is loaded next to the building, warmed up for `warmupS` with the same loop, then queried
 *  back to back (the paper's mode: closest hit per edge ray) until the queries' own native time fills `windowMs`,
 *  and unloaded. `answered` is counted, not derived. A different session from the recorded race: never put it in a
 *  ratio with the recorded baselines. Errors: 409 busy, 422 not_available (block not prepared), 422 not_recorded
 *  (a replay-only backend). */
export type PaperScaleLive = {
  block: '1x1x1' | '3x3x3'; vessels: number; nuclei: number
  windowMs: number; warmupS: number; warmupQueries: number
  /** When each query finished on the running sum of native query times (ms). */
  completedMs: number[]; answered: number
  queryMedianMs: number | null; queryMinMs: number | null; queryMaxMs: number | null
  pairs: number
  /** Most attempts any timed query took (1 when sized from the recorded exact count). */
  hashAttempts: number
  sizing: { source: 'recorded' | 'grid-estimate'; pairs: number }; gridEstimate: number
  /** The recorded race's exact pairs (Pierce = Face = TOUCH there) and the date; null before it is recorded. */
  recordedPairs: number | null; pairsEqualRecorded: boolean | null; recordedAt: string | null
  /** Reading and uploading both blocks' .pre files plus building their BVHs, in the worker (not in the loop). */
  loadMs: number
  source: 'live'; backendMs: number
}

// --- errors and requests -------------------------------------------------------------------------------------

export type ApiErrorCode = 'busy' | 'memory_budget_exceeded' | 'not_available' | 'not_recorded' | 'stale_bundle'
/** 409 busy (the GPU is in use; retry), 409 stale_bundle (reload), 422 not_available, not_recorded (replay has no
 *  recording of this question; ask live) or memory_budget_exceeded. */
export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly code: ApiErrorCode | null) { super(message) }
}

async function check<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => null)
  if (!response.ok) throw new ApiError(response.status, body?.detail ?? response.statusText, body?.code ?? null)
  return body as T
}

const get = async <T>(path: string, signal?: AbortSignal) => check<T>(await fetch('/api/demo' + path, { signal }))
const post = async <T>(path: string, body: unknown, signal?: AbortSignal) => check<T>(await fetch('/api/demo' + path, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
}))

export const demoApi = {
  building: (signal?: AbortSignal) => get<BuildingSummary>('/building', signal),
  state: (signal?: AbortSignal) => get<DemoState>('/state', signal),
  prepare: (signal?: AbortSignal) => post<DemoState>('/prepare', {}, signal),
  manifest: (signal?: AbortSignal) => get<DemoManifest>('/manifest', signal),
  fire: (signal?: AbortSignal) => get<FireManifest>('/fire', signal),
  meshUrl: (bundleId: string, file: string) => `/api/ifc/${bundleId}/mesh/${file}`,
  fireMeshUrl: (file: string) => `/api/demo/fire/mesh/${file}`,
  query: (request: QueryRequest, signal?: AbortSignal) => post<QueryResponse>('/query', request, signal),
  rule: <Row extends PassageRow | OpeningRow = PassageRow | OpeningRow>(request: RuleRequest, signal?: AbortSignal) =>
    post<RuleResponse<Row>>('/rule', request, signal),
  paperScalePierce: (request: PaperScaleLiveRequest, signal?: AbortSignal) =>
    post<PaperScaleLive>('/paper-scale/pierce', request, signal),
  /** R2: services inside rated elements. */
  embedded: (request: EmbeddedRequest, signal?: AbortSignal) =>
    post<EmbeddedResponse>('/rule', { ...request, rule: 'embedded-in-rated' satisfies EmbeddedRuleId }, signal),
  sweep: (request: SweepRequest, signal?: AbortSignal) => post<SweepResponse>('/sweep', request, signal),
  passageHits: (request: PassageHitsRequest, signal?: AbortSignal) => post<PassageHitsResponse>('/passage-hits', request, signal),
  touch: (host: ElementRef, service: Service, signal?: AbortSignal) =>
    get<TouchCandidates>(`/touch/${host.discipline}/${host.id}/${service}`, signal),
  whatIfBaselines: (signal?: AbortSignal) => get<WhatIfBaselines>('/what-if/baselines', signal),
}
