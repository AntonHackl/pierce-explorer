import type { DirectionCounts } from './ifcCrossing'

export type Discipline = 'structure' | 'ventilation' | 'electrical'
export type Target = Exclude<Discipline, 'structure'>
export type Point = [number, number, number]
export type Element = { id: number; globalId: string; class: string; name: string; storey?: number; bounds: [Point, Point] }
export type Chunk = { file: string; discipline: Discipline; vertices: number; triangles: number; ranges: { id: number; first: number; count: number }[] }
export type Selection = { elements: [Discipline, Element][]; rejected: boolean; fit: boolean; started?: number }
export type Floor = { name: string; elevation: number; bounds: [number, number] }
export type Pair = [number, number]
export type Bundle = {
  id: string; source: string; attribution: string; predicate: string
  floors: Floor[]
  elements: Record<Discipline, Element[]>
  exclusions: Partial<Record<Discipline, { globalId: string; name: string; reason: string }[]>>
  chunks: Chunk[]; pairCount: number; pairCounts?: Partial<Record<Target, number>>; verified: boolean
}
export type Crossing = {
  key: string; pair: Pair; a: Element; b: Element
  floor: number | null; center: Point; label: string; confirmed: boolean
}
export type Lens = 'crossings' | 'directions' | 'refine'
export type DirectionFilter = 'both' | 'forward' | 'reverse'
export type RefineStep = 'candidates' | 'refined'
export type OverviewItem = { key: string; position: Point; color: string; split?: string; box?: [Point, Point]; faded?: boolean }

export const labels: Record<Discipline, string> = { structure: 'Structure', ventilation: 'Ventilation', electrical: 'Electrical' }
export const layerColors: Record<Discipline, string> = { structure: '#889ab1', ventilation: '#38b9ad', electrical: '#8f93f5' }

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

export function floorLabel(floor: Floor) {
  const number = /^\s*(-?\d+)/.exec(floor.name)
  return number ? 'Floor ' + Number(number[1]) : floor.name
}

export function floorShort(floor: Floor, index: number) {
  const number = /^\s*(-?\d+)/.exec(floor.name)
  return number ? String(Number(number[1])) : String(index)
}

const structureKinds: [RegExp, string][] = [[/^IfcSlab/, 'Slab'], [/^IfcBeam/, 'Beam'], [/^IfcColumn/, 'Column'], [/^IfcWall/, 'Wall']]

/** A short, readable element type derived from the IFC class and the authoring tool's family name. */
export function kindOf(element: Element) {
  const text = element.name.toLowerCase()
  if (/fundatie|footing|foundation/.test(text)) return 'Footing'
  for (const [pattern, kind] of structureKinds) if (pattern.test(element.class)) return kind
  if (/junction box/.test(text)) return 'Junction box'
  if (/cable tray/.test(text)) return 'Cable tray'
  if (element.class === 'IfcFlowTerminal') return /led|light|lamp/.test(text) ? 'Light' : 'Terminal'
  const material = /duct|^ve_|luka|^350_57/.test(text) ? 'duct'
    : /conduit|mantelbuis|^e_|^bu_/.test(text) ? 'conduit'
      : /pipe|mapress|victaulic|^m_|^300_57/.test(text) ? 'pipe' : ''
  const shape = /bend|bocht/.test(text) ? 'bend'
    : /reducer|verloop/.test(text) ? 'reducer'
      : /koppel|coupling|victaulic|flange/.test(text) ? 'coupling'
        : /tee|tuit|zijaansluiting/.test(text) ? 'branch' : ''
  const kind = material ? material + (shape ? ' ' + shape : '') : element.class === 'IfcFlowSegment' ? 'segment' : shape || 'fitting'
  return kind[0].toUpperCase() + kind.slice(1)
}

export function overlapCenter(a: Element, b: Element): Point {
  return [0, 1, 2].map(axis => (Math.max(a.bounds[0][axis], b.bounds[0][axis]) +
    Math.min(a.bounds[1][axis], b.bounds[1][axis])) / 2) as Point
}

export function makeCrossing(pair: Pair, a: Element, b: Element, floors: Floor[], confirmed = true): Crossing {
  const center = overlapCenter(a, b)
  return {
    key: pair.join(':'), pair, a, b, center, confirmed,
    floor: floorIndex(floors, center[2]),
    label: kindOf(a) + ' × ' + kindOf(b).toLowerCase(),
  }
}

export function matchesDirection(counts: DirectionCounts | null | undefined, filter: DirectionFilter) {
  if (filter === 'both') return true
  return Boolean(counts && counts[filter] > 0)
}
