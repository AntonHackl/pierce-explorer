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
export type Crossing = {
  key: string; pair: Pair; a: Element; b: Element; disciplines: [Discipline, Discipline]
  floor: number | null; center: Point; label: string; confirmed: boolean
}
export type Lens = 'crossings' | 'directions' | 'compare'
export type DirectionFilter = 'both' | 'forward' | 'reverse'
/** Compare lens: TOUCH finding candidates, TOUCH checking them, or Pierce. */
export type CompareStep = 'find' | 'check' | 'pierce'
export type OverviewItem = { key: string; position: Point; color: string; split?: string; box?: [Point, Point]; faded?: boolean }

export const cellId = (a: Discipline, b: Discipline): CellId => `${a}-${b}`
export const labels: Record<Discipline, string> = {
  structure: 'Structure', architecture: 'Architecture', ventilation: 'Ventilation', plumbing: 'Plumbing', electrical: 'Electrical',
}
// Colours come from a search that maximised the smallest CIEDE2000 distance between any two colours shown
// together, for normal vision and simulated deuteranopia/protanopia. Disciplines are muted mid tones; the
// signal colours are reserved and never used for a discipline. Directions reuse the piercing discipline's colour.
export const layerColors: Record<Discipline, string> = {
  structure: '#a59696', architecture: '#a57869', ventilation: '#78c378', plumbing: '#2d78d2', electrical: '#a58700',
}
/** Crossing: a real surface crossing, in every lens. Candidate: bounding boxes overlap. Pending: not measured yet. */
export const signalColors = { crossing: '#d296ff', candidate: '#f0e10f', pending: '#8293a4' }
/** Edges of the first discipline of a cell pierce the second one going forward, and the reverse. */
export const directionColor = (cell: readonly [Discipline, Discipline], direction: 'forward' | 'reverse') =>
  layerColors[direction === 'forward' ? cell[0] : cell[1]]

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
  // A typographic minus: “Floor −1”, never a hyphen.
  return number ? 'Floor ' + String(Number(number[1])).replace('-', '−') : floor.name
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
const wallMounted = /wall plate|wall-mount/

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
  }
}

/** The Directions lens and Pierce's side of the Compare lens both show which mesh's edges pierce the other. */
export const showsDirections = (lens: Lens, step: CompareStep) => lens === 'directions' || (lens === 'compare' && step === 'pierce')

export function matchesDirection(counts: DirectionCounts | null | undefined, filter: DirectionFilter) {
  if (filter === 'both') return true
  return Boolean(counts && counts[filter] > 0)
}
