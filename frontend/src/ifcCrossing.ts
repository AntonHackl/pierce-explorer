import { Box3, Ray, Vector3 } from 'three'
import type { BufferGeometry } from 'three'

type Triangle = { vertices: [Vector3, Vector3, Vector3]; bounds: Box3 }
export type Direction = 'forward' | 'reverse'
export type DirectionCounts = Record<Direction, number>
export const directionLabels = {
  forward: 'Structure edges → Ventilation faces',
  reverse: 'Ventilation edges → Structure faces',
}
export const directionColors = { forward: '#479dff', reverse: '#ff9838' }
type Edge = [Vector3, Vector3]
export type Contact = { point: Vector3 } & Partial<Record<Direction, Set<Edge>>>

function trianglesIn(geometry: BufferGeometry, region: Box3): Triangle[] {
  const position = geometry.getAttribute('position')
  const result: Triangle[] = []
  for (let i = 0; i < position.count; i += 3) {
    const vertices: Triangle['vertices'] = [
      new Vector3().fromBufferAttribute(position, i),
      new Vector3().fromBufferAttribute(position, i + 1),
      new Vector3().fromBufferAttribute(position, i + 2),
    ]
    const bounds = new Box3().setFromPoints(vertices)
    if (bounds.intersectsBox(region)) result.push({ vertices, bounds })
  }
  return result
}

/** Find the edge–triangle contacts used to locate a confirmed surface-crossing pair. */
export function findCrossingPoints(first: BufferGeometry, second: BufferGeometry, region: Box3) {
  return findDirectionalContacts(first, second, region).map(({ point }) => point)
}

export function findDirectionalContacts(first: BufferGeometry, second: BufferGeometry, region: Box3): Contact[] {
  if (region.isEmpty()) return []
  const contacts = new Map<string, Contact>()
  const edges = { forward: new Map<string, Edge>(), reverse: new Map<string, Edge>() }
  const ray = new Ray()
  const hit = new Vector3()
  const edgesAgainstTriangle = (source: Triangle, target: Triangle, direction: Direction) => {
    const [a, b, c] = target.vertices
    for (let i = 0; i < 3; i++) {
      const from = source.vertices[i]
      const to = source.vertices[(i + 1) % 3]
      ray.origin.copy(from)
      ray.direction.subVectors(to, from)
      const length = ray.direction.length()
      if (length === 0) continue
      ray.direction.divideScalar(length)
      if (!ray.intersectTriangle(a, b, c, false, hit) ||
          hit.distanceToSquared(from) > (length + 1e-7) ** 2 || !region.containsPoint(hit)) continue
      // Use the same location for contacts in the same 0.01 mm grid cell.
      const key = hit.toArray().map(coord => Math.round(coord * 100000)).join(',')
      let contact = contacts.get(key)
      if (!contact) {
        contact = { point: hit.clone() }
        contacts.set(key, contact)
      }
      // Neighboring triangles can share the same source edge in opposite vertex order.
      const start = from.toArray().join(',')
      const end = to.toArray().join(',')
      const edgeKey = start < end ? start + ':' + end : end + ':' + start
      const directionEdges = edges[direction]
      let edge = directionEdges.get(edgeKey)
      if (!edge) {
        edge = [from, to]
        directionEdges.set(edgeKey, edge)
      }
      const contributingEdges = contact[direction] ??= new Set()
      contributingEdges.add(edge)
    }
  }

  const left = trianglesIn(first, region)
  const right = trianglesIn(second, region)
  for (const a of left) {
    for (const b of right) {
      if (!a.bounds.intersectsBox(b.bounds)) continue
      edgesAgainstTriangle(a, b, 'forward')
      edgesAgainstTriangle(b, a, 'reverse')
    }
  }
  return [...contacts.values()]
}

export function countDirections(contacts: Contact[]): DirectionCounts {
  const counts = { forward: 0, reverse: 0 }
  for (const contact of contacts) {
    if (contact.forward) counts.forward++
    if (contact.reverse) counts.reverse++
  }
  return counts
}
