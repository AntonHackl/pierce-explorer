import type { DirectionCounts } from './ifcCrossing'

export const disciplines = ['structure', 'architecture', 'ventilation', 'plumbing', 'electrical'] as const
export type Discipline = typeof disciplines[number]
export type Point = [number, number, number]
export type Element = { id: number; globalId: string; class: string; name: string; storey?: number; bounds: [Point, Point] }
export type Chunk = { file: string; discipline: Discipline; vertices: number; triangles: number; ranges: { id: number; first: number; count: number }[] }
export type Selection = { elements: [Discipline, Element][]; rejected: boolean; fit: boolean; started?: number }
export type Floor = { name: string; elevation: number; bounds: [number, number] }
export type Pair = [number, number]
/** One join of the clash matrix: elements of `a` against elements of `b`. */
export type Cell = { a: Discipline; b: Discipline; pairCount: number; file: string }
export type CellId = `${Discipline}-${Discipline}`
export type Bundle = {
  id: string; source: string; attribution: string; predicate: string
  disciplines: Discipline[]
  floors: Floor[]
  elements: Record<Discipline, Element[]>
  exclusions: Partial<Record<Discipline, { globalId: string; name: string; reason: string }[]>>
  chunks: Chunk[]; cells: Cell[]; verified: boolean
}
/** Clash: nothing explains the crossing. Embedded and connected crossings are how the building is meant to be built. */
export type Verdict = 'clash' | 'embedded' | 'connected'
export type Crossing = {
  key: string; pair: Pair; a: Element; b: Element; disciplines: [Discipline, Discipline]
  floor: number | null; center: Point; label: string; confirmed: boolean; verdict: Verdict; reason: string
}
export type Lens = 'crossings' | 'directions' | 'refine'
export type Scope = 'clashes' | 'all'
export type DirectionFilter = 'both' | 'forward' | 'reverse'
export type RefineStep = 'candidates' | 'refined'
export type OverviewItem = {
  key: string; position: Point; color: string; split?: string; box?: [Point, Point]; faded?: boolean
  /** Relative dot size. */
  scale?: number
}

export const cellId = (a: Discipline, b: Discipline): CellId => `${a}-${b}`
export const labels: Record<Discipline, string> = {
  structure: 'Structure', architecture: 'Architecture', ventilation: 'Ventilation', plumbing: 'Plumbing', electrical: 'Electrical',
}
export const layerColors: Record<Discipline, string> = {
  structure: '#889ab1', architecture: '#c9a77c', ventilation: '#38b9ad', plumbing: '#5aa6f2', electrical: '#8f93f5',
}
export const verdictLabels: Record<Verdict, string> = { clash: 'Clash', embedded: 'Embedded by design', connected: 'Connection by design' }

// Storey bounds coincide exactly with slab faces (up to float32 rounding of the mesh). Shifting every
// section down by a few millimetres makes clipping, contact filtering and floor assignment agree: a slab top
// face at the storey elevation belongs to that storey, faces on the next storey's elevation do not.
export const sectionBias = 0.005

export function inSection(z: number, bounds: [number, number]) {
  return z >= bounds[0] - sectionBias && z < bounds[1] - sectionBias
}

export function floorIndex(floors: Floor[], z: number) {
  const index = floors.findIndex(floor => inSection(z, floor.bounds))
  return index < 0 ? null : index
}

// The model has two storeys numbered -1: the basement (kelder) and the foundation level (fundering) above it.
const foundation = /fundering|foundation/i

export function floorLabel(floor: Floor) {
  if (foundation.test(floor.name)) return 'Foundation'
  const number = /^\s*(-?\d+)/.exec(floor.name)
  return number ? 'Floor ' + Number(number[1]) : floor.name
}

export function floorShort(floor: Floor, index: number) {
  if (foundation.test(floor.name)) return 'F'
  const number = /^\s*(-?\d+)/.exec(floor.name)
  return number ? String(Number(number[1])) : String(index)
}

const fabricKinds: [RegExp, string][] = [
  [/^IfcSlab/, 'Slab'], [/^IfcBeam/, 'Beam'], [/^IfcColumn/, 'Column'], [/^IfcWall/, 'Wall'], [/^IfcFooting/, 'Footing'],
  [/^IfcPile/, 'Pile'], [/^IfcDoor/, 'Door'], [/^IfcWindow/, 'Window'], [/^IfcStair/, 'Stair'], [/^IfcRailing/, 'Railing'],
]

/** A short, readable element type derived from the IFC class and the authoring tool's family name. */
export function kindOf(element: Element) {
  const text = element.name.toLowerCase()
  if (/fundatie|footing|foundation/.test(text)) return 'Footing'
  if (element.class === 'IfcSlab' && /afwerking|dekvloer|planchet/.test(text)) return /planchet/.test(text) ? 'Sill' : 'Floor finish'
  for (const [pattern, kind] of fabricKinds) if (pattern.test(element.class)) return kind
  if (element.class === 'IfcCovering') return /plafond|ceiling|covering/.test(text) ? 'Ceiling' : 'Wall finish'
  if (element.class === 'IfcFurnishingElement') return sanitary.test(text) ? 'Sanitary fixture' : 'Furniture'
  if (/junction box|doos/.test(text)) return 'Junction box'
  if (wallMounted.test(text)) return 'Wall plate'
  if (/cable tray|kabelgoot/.test(text)) return 'Cable tray'
  if (element.class === 'IfcFlowTerminal') return /led|light|lamp/.test(text) ? 'Light' : 'Terminal'
  if (element.class === 'IfcFlowController') return /damper|klep/.test(text) ? 'Damper' : 'Valve'
  if (element.class === 'IfcFlowMovingDevice') return 'Pump'
  const material = /duct|^ve_|luka|^350_57/.test(text) ? 'duct'
    : /conduit|mantelbuis|^e_|^bu_/.test(text) ? 'conduit'
      : /pipe|mapress|victaulic|^m_|^300_57|buis|leiding/.test(text) ? 'pipe' : ''
  const shape = /bend|bocht/.test(text) ? 'bend'
    : /reducer|verloop/.test(text) ? 'reducer'
      : /koppel|coupling|victaulic|flange/.test(text) ? 'coupling'
        : /tee|tuit|zijaansluiting/.test(text) ? 'branch' : ''
  const kind = material ? material + (shape ? ' ' + shape : '') : element.class === 'IfcFlowSegment' ? 'segment' : shape || 'fitting'
  return kind[0].toUpperCase() + kind.slice(1)
}

const sanitary = /toilet|wc|wastafel|fontein|douche|bad|sink|spoelbak|keuken/
// Families made to be cast into concrete or chased into walls: conduit, boxes, recess cones, cast-in ducts and the
// thin multilayer water pipe (Uponor MLCP) that runs inside floors and turns up to the outlets.
const castIn = /instort|luka|dyka|conduit|mantelbuis|attema|recess|junction box|lightingconductor|inbouw|uponor|mlcp/
// Fittings that are mounted in a wall by design: sanitary wall plates (tap connections).
const wallMounted = /wall plate|wall-mount/
const mep: Discipline[] = ['ventilation', 'plumbing', 'electrical']

/** True when `item` lies in the plane of a wall, slab or finish: it fits within the host's thin dimension. */
function runsInside(item: Element, host: Element) {
  const size = (element: Element, axis: number) => element.bounds[1][axis] - element.bounds[0][axis]
  const thin = [0, 1, 2].reduce((best, axis) => size(host, axis) < size(host, best) ? axis : best, 0)
  const tolerance = 0.02
  return item.bounds[0][thin] >= host.bounds[0][thin] - tolerance && item.bounds[1][thin] <= host.bounds[1][thin] + tolerance
}

/**
 * Decide whether a crossing is a clash or part of the design. MEP against MEP is always a clash. MEP against
 * walls, floors and finishes is embedded when the element is a cast-in family or runs inside the host's
 * thickness, the way Dutch practice casts ducts and conduit into wide-slab floors and chases them into walls.
 */
export function assess(a: Element, b: Element, da: Discipline, db: Discipline): { verdict: Verdict; reason: string } {
  if (!mep.includes(db) || mep.includes(da)) return { verdict: 'clash', reason: '' }
  const host = kindOf(a)
  const text = b.name.toLowerCase()
  if (db === 'plumbing' && host === 'Sanitary fixture') return { verdict: 'connected', reason: 'The pipe connects to the fixture.' }
  if (['Slab', 'Wall', 'Floor finish', 'Wall finish', 'Ceiling', 'Column', 'Sill'].includes(host)) {
    if (castIn.test(text)) return { verdict: 'embedded', reason: 'A cast-in product, made to sit inside the ' + host.toLowerCase() + '.' }
    if (host !== 'Column' && runsInside(b, a)) return { verdict: 'embedded', reason: 'Runs inside the ' + host.toLowerCase() + ' thickness.' }
    if (b.class === 'IfcFlowTerminal' || b.class === 'IfcDistributionControlElement' || /box|doos/.test(text) || wallMounted.test(text)) {
      return { verdict: 'embedded', reason: 'A terminal mounted in the ' + host.toLowerCase() + '.' }
    }
  }
  return { verdict: 'clash', reason: '' }
}

export function overlapCenter(a: Element, b: Element): Point {
  return [0, 1, 2].map(axis => (Math.max(a.bounds[0][axis], b.bounds[0][axis]) +
    Math.min(a.bounds[1][axis], b.bounds[1][axis])) / 2) as Point
}

export function makeCrossing(pair: Pair, a: Element, b: Element, cell: Cell, floors: Floor[], confirmed = true): Crossing {
  const center = overlapCenter(a, b)
  return {
    // Same as the 3D scene's per-cell contact key, so direction counts map back to crossings.
    key: cellId(cell.a, cell.b) + ':' + pair.join(':'), pair, a, b, disciplines: [cell.a, cell.b], center, confirmed,
    floor: floorIndex(floors, center[2]),
    label: kindOf(a) + ' × ' + kindOf(b).toLowerCase(),
    ...assess(a, b, cell.a, cell.b),
  }
}

export function matchesDirection(counts: DirectionCounts | null | undefined, filter: DirectionFilter) {
  if (filter === 'both') return true
  return Boolean(counts && counts[filter] > 0)
}
